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

function lenPrefix(value) {
  const s = String(value);
  return s.length + ':' + s + '|';
}

export function encodeBridgeKey(skeletonFingerprint, targetTag, contextFingerprint, mode = 0) {
  return lenPrefix(skeletonFingerprint) + lenPrefix(targetTag) + lenPrefix(contextFingerprint) + 'm' + mode;
}

// Collision-free canonical skeleton string for template literal parts:
// static strings are length-prefixed; dynamic holes become positional slot tokens.
export function skeletonFromParts(strings) {
  if (!Array.isArray(strings)) throw new TypeError('skeletonFromParts: strings must be an array');
  let out = 'S';
  for (let i = 0; i < strings.length; i += 1) {
    out += 'T' + lenPrefix(strings[i]);
    if (i < strings.length - 1) out += 'P' + i + '|';
  }
  return out;
}

function isTemplateStringsArray(value) {
  return Array.isArray(value) && (value.raw !== undefined || value.every((x) => typeof x === 'string'));
}

export function describeInnerHTMLInput(input, slotDataArg, callOptions = {}) {
  if (typeof input === 'symbol') {
    throw new TypeError('DOMString conversion: innerHTML value must not be a Symbol');
  }
  if (input !== null && typeof input === 'object' && !isTemplateStringsArray(input)) {
    if (Array.isArray(input.strings)) {
      const values = input.values || input.slotValues || slotDataArg || [];
      return {
        skeleton: input.skeleton !== undefined ? input.skeleton : skeletonFromParts(input.strings),
        slotData: input.slotData !== undefined ? input.slotData : values,
        slotValues: values,
        mode: callOptions.mode ?? input.mode ?? 0,
      };
    }
    const skeleton = input.skeleton !== undefined ? input.skeleton
      : (input.skeletonKey !== undefined ? input.skeletonKey
        : (input.skeletonFingerprint !== undefined ? input.skeletonFingerprint : undefined));
    if (skeleton !== undefined) {
      const slotData = input.slotData !== undefined ? input.slotData
        : (input.slots !== undefined ? input.slots
          : (input.slotValues !== undefined ? input.slotValues : slotDataArg));
      return {
        skeleton,
        explicitFingerprint: input.skeletonFingerprint,
        slotData,
        slotValues: input.slotValues || (Array.isArray(slotData) ? slotData : undefined),
        slotSpecs: input.slotSpecs || input.slotsSpec,
        mode: callOptions.mode ?? input.mode ?? 0,
        preEscaped: input.preEscaped === true,
      };
    }
  }

  if (isTemplateStringsArray(input) && (input.raw !== undefined || (slotDataArg !== undefined && Array.isArray(slotDataArg)))) {
    const strings = input;
    return {
      skeleton: skeletonFromParts(strings),
      slotData: slotDataArg || [],
      slotValues: slotDataArg || [],
      mode: callOptions.mode ?? 0,
    };
  }

  if (input !== null && typeof input === 'object' && Array.isArray(input.slots) && typeof input.skeleton === 'string') {
    return { skeleton: input.skeleton, slotData: input.slots, slotValues: input.slots, mode: callOptions.mode ?? 0 };
  }

  const stringValue = String(input == null ? '' : input);
  const fast = classifyPlainStringFastPath(input, stringValue, callOptions);
  const base = {
    skeleton: stringValue,
    slotData: slotDataArg !== undefined ? slotDataArg : (callOptions.slotData !== undefined ? callOptions.slotData : {}),
    slotValues: callOptions.slotValues,
    mode: callOptions.mode ?? 0,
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
  const mode = normalizeMode(callOptions.mode);
  if (mode !== 0) return { kind: 'markup', handled: false, text: stringValue, reason: 'non-innerHTML-mode' };
  if (stringValue === '') {
    return { kind: 'emptyClear', handled: true, text: '', reason: null };
  }
  if (stringValue.indexOf('<') !== -1) {
    return { kind: 'markup', handled: false, text: stringValue, reason: 'contains-lt' };
  }
  if (callOptions.trustedPlainText !== true && stringValue.indexOf('&') !== -1) {
    return { kind: 'markup', handled: false, text: stringValue, reason: 'contains-amp' };
  }
  const text = stringValue.indexOf('\r') !== -1 ? stringValue.replace(/\r\n?/g, '\n') : stringValue;
  return { kind: 'textOnly', handled: true, text, reason: null };
}

function skeletonFingerprintOf(desc, options) {
  if (desc.explicitFingerprint !== undefined) return String(desc.explicitFingerprint);
  if (typeof options.fingerprintOf === 'function') return String(options.fingerprintOf(desc.skeleton));
  // Default key is the exact canonical skeleton string — zero hash-collision risk (05 §4.2).
  return String(desc.skeleton);
}

function contextFingerprintOfTarget(contextFingerprintOf, target, callOptions) {
  if (typeof contextFingerprintOf === 'function') {
    const v = contextFingerprintOf(target, callOptions);
    return v === undefined || v === null ? '0' : v;
  }
  return '0';
}

function targetTagOf(element, callOptions) {
  if (callOptions.targetTag !== undefined) return String(callOptions.targetTag).toUpperCase();
  const tag = element && element.tagName !== undefined ? String(element.tagName).toUpperCase() : '';
  return tag;
}

function normalizeMode(mode) {
  if (mode === undefined || mode === null) return 0;
  if (typeof mode === 'number') return mode;
  const map = { innerHTML: 0, beforebegin: 1, afterbegin: 2, beforeend: 3, afterend: 4 };
  return map[String(mode)] !== undefined ? map[String(mode)] : String(mode);
}

function registryLookup(registry, keyMeta) {
  const { skeletonFingerprint, skeleton, targetTag, contextFingerprint, mode, element } = keyMeta;
  if (!registry) return null;

  if (typeof registry.lookup === 'function') {
    const r = registry.lookup({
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
  }
  if (typeof registry.getTemplate === 'function') {
    const r = registry.getTemplate(skeletonFingerprint, targetTag, contextFingerprint);
    if (r) return r;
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

function currentChildrenOf(element) {
  if (!element) return [];
  if (Array.isArray(element._children)) return element._children;
  if (Array.isArray(element.children)) return element.children;
  return [];
}

function directSetText(target, value) {
  const s = value == null ? '' : String(value);
  if (target.nodeType === 3 || target.tagName === '#TEXT') {
    if (target._text !== s) target._text = s;
  } else {
    for (const c of (target._children || []).slice()) {
      unlinkChildDirect(c);
    }
    if (target._children) target._children.length = 0;
    target._text = s;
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
  if (node._id) out.id = node._id;
  return out;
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
    vnode.text = realNode._text !== undefined
      ? String(realNode._text)
      : (typeof realNode.textContent === 'string' ? realNode.textContent : '');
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
    vnode.children = (realNode._children || [])
      .filter((c) => c && !c._pseudo)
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
      if (target && target._text !== undefined) target._text = String(vnode.text || '');
      else if (target) { target.textContent = vnode.text || ''; }
      return target;
    }
    if (!target.attrs) target.attrs = {};
    if (vnode.attrs) {
      for (const k of Object.keys(vnode.attrs)) {
        if (k === 'id' || k === 'class' || k === 'style') continue;
        setOwnAttr(target.attrs, k, String(vnode.attrs[k]));
      }
    }
    if (vnode.attrs && vnode.attrs.id !== undefined) target._id = String(vnode.attrs.id);
    if (Array.isArray(vnode.classes)) {
      if (target._classes instanceof Set) {
        target._classes.clear();
        for (const c of vnode.classes) target._classes.add(c);
      } else {
        target._classes = new Set(vnode.classes);
      }
    }
    if (vnode.style && typeof vnode.style === 'object') {
      if (!target.style || !target.style._values) target.style = { node: target, _values: Object.create(null) };
      for (const k of Object.keys(vnode.style)) target.style._values[k] = vnode.style[k];
    }
    if (!target._children) target._children = [];
    if (Array.isArray(vnode.children)) {
      for (const vc of vnode.children) {
        const realChild = materializeVirtualNode(vc, adapter, options, nodeMap);
        if (realChild) linkChildDirect(target, realChild);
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
      realNode._text = String(vnode.text || '');
    } else if (realNode && vnode.children && vnode.children.length && (!realNode._children || realNode._children.length === 0)) {
      for (const vc of vnode.children) {
        const realChild = materializeVirtualNode(vc, adapter, options, nodeMap);
        if (realChild) linkChildDirect(realNode, realChild);
      }
      if (vnode.attrs) {
        for (const k of Object.keys(vnode.attrs)) {
          if (k !== 'id' && k !== 'class' && k !== 'style') setOwnAttr(realNode.attrs, k, String(vnode.attrs[k]));
        }
      }
      if (vnode.style && realNode.style && realNode.style._values) Object.assign(realNode.style._values, vnode.style);
    }
  } else if (vnode.type === 'text' && typeof createTextNode === 'function') {
    realNode = createTextNode(String(vnode.text || ''));
  } else if (vnode.type !== 'text' && typeof createElement === 'function') {
    realNode = createElement(String(vnode.tag || 'div'));
    if (vnode.type === 'text' && realNode) realNode._text = String(vnode.text || '');
    if (realNode) {
      if (!realNode._children) realNode._children = [];
      if (!realNode.attrs) realNode.attrs = {};
      if (!realNode._classes) realNode._classes = new Set(Array.isArray(vnode.classes) ? vnode.classes : []);
      if (vnode.attrs) for (const k of Object.keys(vnode.attrs)) {
        if (k !== 'id' && k !== 'class' && k !== 'style') setOwnAttr(realNode.attrs, k, String(vnode.attrs[k]));
      }
      if (vnode.style) {
        if (!realNode.style) realNode.style = { _values: {} };
        if (!realNode.style._values) realNode.style._values = {};
        for (const k of Object.keys(vnode.style)) realNode.style._values[k] = vnode.style[k];
      }
      if (Array.isArray(vnode.children)) {
        for (const vc of vnode.children) {
          const rc = materializeVirtualNode(vc, adapter, options, nodeMap);
          if (rc) linkChildDirect(realNode, rc);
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
      if (treeRoot && Array.isArray(treeRoot.children) && options.allowPlanFullReplace === true) {
        for (const c of currentChildrenOf(element).slice()) {
          if (!c || c._pseudo) continue;
          recordRemoved(c, element);
          unlinkChildDirect(c);
        }
        roundIdToReal.clear();
        for (const vc of treeRoot.children) {
          const rn = materializeFresh(vc);
          if (rn) linkChildDirect(element, rn);
        }
        structureChanged = true;
        continue;
      }
      fallbackReason = rawOp.reason || (reconcileMeta && reconcileMeta.reason) || 'reconcile-full-replace';
      break;
    }

    if (type === 'updateText') {
      const target = resolveNodeOrCreate(rawOp.node || rawOp.nodeId);
      if (target) {
        const nextText = String(rawOp.text !== undefined ? rawOp.text : (rawOp.value != null ? rawOp.value : ''));
        const cur = target._text !== undefined ? target._text : '';
        if (cur !== nextText) {
          target._text = nextText;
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
      if (!child || !parentNode || !Array.isArray(parentNode._children)) continue;

      const oldIdx = parentNode._children.indexOf(child);
      const beforeIdx = beforeNode ? parentNode._children.indexOf(beforeNode) : -1;
      if (oldIdx !== -1 && (beforeIdx === oldIdx + 1 || (beforeIdx === -1 && oldIdx === parentNode._children.length - 1))) {
        child.parentElement = parentNode;
        child.parentNode = parentNode;
        continue;
      }
      if (child.parentElement && child.parentElement !== parentNode) {
        recordRemoved(child, child.parentElement);
      }
      unlinkChildDirect(child);
      const at = beforeNode ? parentNode._children.indexOf(beforeNode) : -1;
      if (at === -1) linkChildDirect(parentNode, child);
      else linkChildDirect(parentNode, child, at);
      structureChanged = true;
      recordStructuralParent(parentNode);
      continue;
    }

    if (type === 'moveBefore' || type === 'move') {
      const parentNode = resolveAnchor(rawOp.parent) || element;
      const child = resolveNodeOrCreate(rawOp.node);
      const beforeNode = resolveAnchor(rawOp.before);
      if (!child || !parentNode || !Array.isArray(parentNode._children)) continue;
      const oldIdx = parentNode._children.indexOf(child);
      const beforeIdx = beforeNode ? parentNode._children.indexOf(beforeNode) : -1;
      if (oldIdx !== -1 && (beforeIdx === oldIdx + 1 || (beforeIdx === -1 && oldIdx === parentNode._children.length - 1))) {
        continue;
      }
      unlinkChildDirect(child);
      const at = beforeNode ? parentNode._children.indexOf(beforeNode) : -1;
      if (at === -1) linkChildDirect(parentNode, child);
      else linkChildDirect(parentNode, child, at);
      structureChanged = true;
      recordStructuralParent(parentNode);
      continue;
    }

    if (type === 'remove') {
      const child = resolveOldRef(rawOp.node || rawOp.nodeId);
      if (child) {
        recordRemoved(child, child.parentElement || parentHintForOp(element, rawOp));
        unlinkChildDirect(child);
        structureChanged = true;
      }
      continue;
    }

    if (type === 'replaceNode' || type === 'replace') {
      const parentNode = resolveAnchor(rawOp.parent) || element;
      const oldChild = resolveOldRef(rawOp.oldNode || rawOp.oldNodeId);
      const newChild = resolveNodeOrCreate(rawOp.domNode || rawOp.node);
      if (parentNode && newChild && Array.isArray(parentNode._children)) {
        const idx = oldChild ? parentNode._children.indexOf(oldChild) : -1;
        if (oldChild) {
          recordRemoved(oldChild, oldChild.parentElement || parentNode);
          unlinkChildDirect(oldChild);
        }
        if (idx !== -1) linkChildDirect(parentNode, newChild, idx);
        else linkChildDirect(parentNode, newChild);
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
  const rKids = (realNode._children || []).filter((c) => c && !c._pseudo);
  if (vKids.length === rKids.length) {
    for (let i = 0; i < vKids.length; i += 1) pairTreeNodesByIndex(vKids[i], rKids[i], outMap);
  }
}

function pairTreeNodesCollectKeys(vnode, realNode, keyByReal, vnodeByReal) {
  if (!vnode || !realNode) return;
  if (vnode.key !== undefined && vnode.key !== null && vnode.key !== '') keyByReal.set(realNode, vnode.key);
  vnodeByReal.set(realNode, vnode);
  const vKids = Array.isArray(vnode.children) ? vnode.children : [];
  const rKids = (realNode._children || []).filter((c) => c && !c._pseudo);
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
  const current = currentChildrenOf(element);
  const nodeMap = new Map();
  const indexLiveTree = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.id !== undefined) nodeMap.set(node.id, node);
    nodeMap.set(node, node);
    if (Array.isArray(node._children)) for (const c of node._children) indexLiveTree(c);
  };
  for (const n of current) indexLiveTree(n);
  if (reconcileResult && reconcileResult.tree) {
    const walkPlan = (v) => {
      if (!v || typeof v !== 'object') return;
      if (v.domRef && v.id !== undefined) nodeMap.set(v.id, resolveLiveNode(v.domRef, nodeMap) || v.domRef);
      if (Array.isArray(v.children)) for (const c of v.children) walkPlan(c);
    };
    walkPlan(reconcileResult.tree);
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
  const vgDefault = adapter.valueGuardContext || {};
  const recordTextTarget = (target) => {
    if (!target) return;
    const p = target.nodeType === 3 ? (target.parentElement || element) : target;
    if (p) textChangedParents.add(p);
  };
  const recordRemoved = (node, oldParent) => {
    if (!node || removedNodeSet.has(node)) return;
    removedNodeSet.add(node);
    removedNodes.push({ node, oldParent: oldParent || null });
  };

  const findParentFor = (op, fallback) => resolveLiveNode(op.parent, nodeMap) || op.parentNode || fallback || element;

  for (const rawOp of ops) {
    if (!rawOp) continue;
    const type = rawOp.op || rawOp.type || rawOp.kind;
    if (type === 'reuse' || type === 'noop') continue;

    if (type === 'updateText' || type === 'text' || type === 'setText') {
      const target = resolveLiveNode(rawOp.node || rawOp.target || rawOp.nodeId, nodeMap);
      if (target) {
        const val = rawOp.text !== undefined ? rawOp.text : rawOp.value;
        if (target._text !== String(val == null ? '' : val)) {
          directSetText(target, val);
          textChanged = true;
          recordTextTarget(target);
          if (typeof adapter.markNodeTextDirty === 'function') adapter.markNodeTextDirty(target);
        }
      }
      continue;
    }

    if (type === 'updateAttr' || type === 'attr' || type === 'setAttribute' || type === 'removeAttribute') {
      const target = resolveLiveNode(rawOp.node || rawOp.target || rawOp.nodeId, nodeMap);
      if (!target) continue;
      const name = rawOp.name || rawOp.attribute;
      const removing = rawOp.removed === true || type === 'removeAttribute';
      let res;
      if (removing || (rawOp.removed && rawOp.value === null)) {
        res = removeAttributeGuarded(target, name, vgDefault);
      } else {
        const value = rawOp.value !== undefined ? rawOp.value : rawOp.newValue;
        if (name === 'src' && String(target.tagName || '').toUpperCase() === 'IMG' && adapter.guardImgSrc !== false) {
          res = setSrcGuarded(target, value, vgDefault);
        } else {
          res = setAttributeGuarded(target, name, value, vgDefault);
        }
      }
      if (res && res.changed) {
        if (typeof target.invalidateComputed === 'function' && !res.nativeRecordsPushed) target.invalidateComputed();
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
      const target = resolveLiveNode(rawOp.node || rawOp.target || rawOp.nodeId, nodeMap);
      if (!target) continue;
      const clsVal = Array.isArray(rawOp.classes) ? rawOp.classes.join(' ') : (rawOp.value !== undefined ? rawOp.value : '');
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
      const target = resolveLiveNode(rawOp.node || rawOp.target || rawOp.nodeId, nodeMap);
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
      let child = resolveLiveNode(rawOp.domNode || (rawOp.node && rawOp.node.tagName ? rawOp.node : null), nodeMap);
      if (!child && rawOp.node) child = rawOp.node;
      if (!child) continue;
      const beforeRef = rawOp.before !== undefined ? rawOp.before : (rawOp.reference !== undefined ? rawOp.reference : null);
      const beforeNode = beforeRef ? resolveLiveNode(beforeRef, nodeMap) : null;
      if (child.parentElement === parentNode) {
        // Pure reorder within same parent: move in array in place, never re-append.
        const idx = parentNode._children.indexOf(child);
        if (idx !== -1) parentNode._children.splice(idx, 1);
        const at = beforeNode ? parentNode._children.indexOf(beforeNode) : -1;
        if (at === -1) parentNode._children.push(child);
        else parentNode._children.splice(at, 0, child);
        structureParents.add(parentNode);
      } else {
        if (child.parentElement) recordRemoved(child, child.parentElement);
        unlinkChildDirect(child);
        const at = beforeNode ? parentNode._children.indexOf(beforeNode) : -1;
        if (at === -1) linkChildDirect(parentNode, child);
        else linkChildDirect(parentNode, child, at);
        structureParents.add(parentNode);
      }
      if (child.id !== undefined) nodeMap.set(child.id, child);
      structureChanged = true;
      continue;
    }

    if (type === 'moveBefore' || type === 'move') {
      const parentNode = findParentFor(rawOp, element);
      const child = resolveLiveNode(rawOp.node || rawOp.nodeId, nodeMap);
      if (!child || !parentNode._children) continue;
      const oldIdx = parentNode._children.indexOf(child);
      if (oldIdx !== -1) parentNode._children.splice(oldIdx, 1);
      const beforeRef = rawOp.before !== undefined ? rawOp.before : null;
      const beforeNode = beforeRef ? resolveLiveNode(beforeRef, nodeMap) : null;
      const at = beforeNode ? parentNode._children.indexOf(beforeNode) : -1;
      if (at === -1) parentNode._children.push(child);
      else parentNode._children.splice(at, 0, child);
      child.parentElement = parentNode;
      child.parentNode = parentNode;
      structureChanged = true;
      structureParents.add(parentNode);
      continue;
    }

    if (type === 'remove') {
      const child = resolveLiveNode(rawOp.node || rawOp.nodeId, nodeMap) || rawOp.node;
      if (child) {
        const oldP = child.parentElement || null;
        recordRemoved(child, oldP);
        unlinkChildDirect(child);
        structureChanged = true;
        if (oldP) structureParents.add(oldP);
      }
      continue;
    }

    if (type === 'replaceNode' || type === 'replace') {
      const parentNode = findParentFor(rawOp, element);
      const oldChild = resolveLiveNode(rawOp.oldNode || rawOp.oldNodeId, nodeMap);
      const newChild = resolveLiveNode(rawOp.domNode || (rawOp.node && rawOp.node.tagName ? rawOp.node : null), nodeMap) || rawOp.node;
      if (parentNode && oldChild && newChild && Array.isArray(parentNode._children)) {
        const idx = parentNode._children.indexOf(oldChild);
        if (idx !== -1) {
          recordRemoved(oldChild, parentNode);
          unlinkChildDirect(oldChild);
          linkChildDirect(parentNode, newChild, idx);
          structureChanged = true;
          structureParents.add(parentNode);
        }
      }
      continue;
    }

    if (type === 'fullReplace' || type === 'replaceChildren') {
      if (rawOp.reason && !rawOp.children && !rawOp.nodes) {
        // Planner asked for host fallback instead of producing ops.
        return { applied: false, needsFallback: true, reason: rawOp.reason };
      }
      const newList = rawOp.children || rawOp.nodes || [];
      for (const c of currentChildrenOf(element).slice()) {
        if (c && c._pseudo) continue;
        recordRemoved(c, element);
        unlinkChildDirect(c);
      }
      structureParents.add(element);
      for (const item of newList) {
        const child = resolveLiveNode(item.domRef || item, nodeMap) || item.node;
        if (child) linkChildDirect(element, child);
      }
      structureChanged = true;
      continue;
    }

    // Unknown op kinds are forwarded via adapter hook if one exists; otherwise ignored safely.
    if (typeof adapter.onUnknownOp === 'function') adapter.onUnknownOp(rawOp, element);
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
  const canUseNativeStyle = target && typeof target.invalidateComputed === 'function'
    && target.style && typeof target.style.setProperty === 'function'
    && !(vgCtx && vgCtx.useNativeDomMethods === false);

  const values = (target.style && target.style._values) || null;
  let nativeRecorded = false;
  let anyChanged = false;
  const touchedKeys = [];

  const desired = new Map(); // camel/normalized key -> next value or null (remove)
  if (Array.isArray(rawOp.changes)) {
    for (const ch of rawOp.changes || []) {
      if (!ch || !ch.name) continue;
      const k = String(ch.name).startsWith('--') ? String(ch.name) : kebabToCamelLocal(String(ch.name));
      desired.set(k, ch.removed ? null : ch.value);
    }
  } else if (rawOp.style && typeof rawOp.style === 'object') {
    const nextMap = new Map();
    for (const k of Object.keys(rawOp.style)) {
      const nk = k.startsWith('--') ? k : kebabToCamelLocal(k);
      nextMap.set(nk, rawOp.style[k]);
    }
    if (values) for (const k of Object.keys(values)) if (!nextMap.has(k)) desired.set(k, null);
    for (const [k, v] of nextMap) desired.set(k, v);
  } else if (rawOp.name !== undefined) {
    desired.set(String(rawOp.name).startsWith('--') ? String(rawOp.name) : kebabToCamelLocal(String(rawOp.name)), rawOp.value);
  }

  for (const [k, val] of desired) {
    const prev = values ? values[k] : (target.style ? target.style[k] : undefined);
    const nextStr = val === null ? undefined : String(val);
    if ((prev === undefined || prev === null ? undefined : String(prev)) === nextStr) continue;
    anyChanged = true;
    touchedKeys.push({ key: k, cssName: toKebabProp(k), value: val, removed: val === null });

    if (canUseNativeStyle) {
      if (val === null) target.style.removeProperty(toKebabProp(k));
      else target.style.setProperty(toKebabProp(k), String(val));
      nativeRecorded = true;
    }
  }

  if (!canUseNativeStyle) {
    if (!target.style || !target.style._values) target.style = { node: target, _values: Object.create(null) };
    for (const item of touchedKeys) {
      if (item.removed) delete target.style._values[item.key];
      else target.style._values[item.key] = item.value;
    }
    if (anyChanged) {
      if (typeof target.invalidateComputed === 'function') target.invalidateComputed();
      else if (target._computed !== undefined) target._computed = null;
      if (typeof target.markDirty === 'function') target.markDirty('layout');
      else if (target.dirty) { target.dirty.layout = true; target.dirty.paint = true; }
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
  const {
    element,
    adapter = null,
    structureChanged = false,
    valueChanged = false,
    previous = [],
    afterChildren = [],
    fullRebuild = false,
    reason = null,
    suppressCommitNotifications = false,
    textChangedParents = null,
    structureParents = null,
    removedNodes = null,
    textChangedFlag = false,
    styleChangedFlag = false,
    styleChangedNodes = null,
    styleChangedScopes = null,
    styleRecordedNatively = null,
    ranUnderSuspend = false,
  } = commitInfo || {};

  const result = {
    structureRecordsSent: 0,
    textRecordsSent: 0,
    dirtyMarks: 0,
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

  const adapterObj = adapter || {};
  const hasOfficialPush = typeof adapterObj.pushTreeMutation === 'function';
  const hasRecordStructure = typeof adapterObj.recordStructure === 'function';
  const hasTextHook = typeof adapterObj.recordTextOnly === 'function';

  const markDirtyOnce = () => {
    if (typeof adapterObj.markParentDirty === 'function') {
      adapterObj.markParentDirty(element);
      result.dirtyMarks += 1;
      return;
    }
    if (typeof adapterObj.markDirtyAggregate === 'function') {
      adapterObj.markDirtyAggregate(element, 'layout');
      result.dirtyMarks += 1;
      return;
    }
    // R5-③: walk parent chain via element.markDirtyAggregate('layout') whenever available
    // (real UINode tree.js:5198), regardless of whether adapter is null or an object without
    // markParentDirty (e.g. {} or recordStructure-only) — so root.dirty.layout becomes true
    // and LAYOUT_VERSION increments, preventing boot.js:1756 early-return.
    if (typeof element.markDirtyAggregate === 'function') {
      element.markDirtyAggregate('layout');
      result.dirtyMarks += 1;
      return;
    }
    if (!element.dirty) element.dirty = { layout: true, paint: true };
    element.dirty.layout = true;
    element.dirty.paint = true;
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
        adapterObj.pushTreeMutation('structure', parentTarget, {
          parent: parentTarget,
          child: removedNode,
          op: 'remove',
        });
        result.structureRecordsSent += 1;
      }
      // R5-②: emit structure rebuild on EVERY actual parent container whose children changed
      // (inner div.wrap etc. — not just outer host) so inner new nodes get addDeepEntries and
      // reordered live children get buildShallow (updating orderIndex).
      const parentsToRebuild = effectiveStructureParents.size > 0
        ? Array.from(effectiveStructureParents)
        : [element];
      for (const p of parentsToRebuild) {
        adapterObj.pushTreeMutation('structure', p, {
          parent: p,
          child: null,
          op: 'rebuild',
          previous: previous.slice(),
          children: (p === element ? afterChildren : (p._children || [])).slice(),
        });
        result.structureRecordsSent += 1;
      }
    } else if (hasRecordStructure) {
      result.channel = 'recordStructure';
      adapterObj.recordStructure(element, {
        op: 'reconcile',
        reason: reason || (fullRebuild ? reason : 'structure-changed'),
        children: afterChildren.slice(),
        previous: previous.slice(),
        fullReplace: !!fullRebuild,
        ...extraDetail,
      });
      result.structureRecordsSent += 1;
    } else if (hasTextHook) {
      result.channel = 'recordTextOnly';
      adapterObj.recordTextOnly(element, Object.assign({
        structureChanged: true,
        previous: previous.slice(),
        children: afterChildren.slice(),
      }, extraDetail));
      result.textRecordsSent += 1;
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
      adapterObj.pushTreeMutation('text', p, { node: p, scope: 'self' });
      result.textRecordsSent += 1;
    }
    for (const n of styleNodesArr) {
      // P1-1: when doApply ran inside a suspend wrapper (TREE_MUTATION_SUSPEND > 0),
      // native style/classList setters' recordStyleMutation pushes were swallowed by
      // tree.js:92 — ignore styleRecordedNatively and push style records NOW (outside
      // suspend, where commitReconcileOutcome runs) so they actually enter TREE_MUTATION_RECORDS.
      if (!ranUnderSuspend && styleRecordedNatively && styleRecordedNatively.has(n)) continue;
      const info = (styleChangedScopes && styleChangedScopes.get(n)) || { scope: 'subtree', property: 'style' };
      adapterObj.pushTreeMutation('style', n, { node: n, scope: info.scope || 'subtree', property: info.property || 'style' });
      result.structureRecordsSent += 0; // not a structure record
      result.textRecordsSent += 0;
      result.styleRecordsSent = (result.styleRecordsSent || 0) + 1;
    }
    markDirtyOnce();
  } else if (hasTextHook) {
    result.channel = 'recordTextOnly';
    const honestTextChanged = pureStyleOnly ? false : (hasTextChanges || (!hasStyleChanges && !!textChangedFlag));
    adapterObj.recordTextOnly(element, Object.assign({}, extraDetail, {
      structureChanged: false,
      textChanged: honestTextChanged,
      styleChanged: hasStyleChanges || styleChangedFlag,
      styleChangedNodes: styleNodesArr.slice(),
    }));
    result.textRecordsSent += 1;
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
  return node.nodeType === 3 || node.tagName === '#TEXT' || node.tagName === '#text';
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
  if (typeof node._text === 'string') return node._text;
  if (isTextNodeLike(node)) {
    if (typeof node.data === 'string') return node.data;
    if (typeof node.nodeValue === 'string') return node.nodeValue;
  }
  if (typeof node.textContent === 'string') return node.textContent;
  if (typeof node.text === 'string') return node.text;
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
  if (!parent || !Array.isArray(parent._children)) return;
  const kids = parent._children;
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
  if (Array.isArray(element._children)) {
    const idx = element._children.indexOf(child);
    if (idx !== -1) {
      element._children.splice(idx, 1);
      syncSiblingPointersIfPresent(element);
    }
    clearNodeParentRef(child);
    return idx !== -1;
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
  if (Array.isArray(element._children)) {
    const kids = element._children;
    let afterIdx = -1;
    for (let i = 0; i < kids.length; i += 1) {
      const c = kids[i];
      if (c && (c._pseudo === '::after' || c.pseudo === '::after')) { afterIdx = i; break; }
    }
    const insertAt = afterIdx === -1 ? kids.length : afterIdx;
    linkChildDirect(element, child, insertAt);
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
          get() { return fastPathChildNodesOf(element).filter((c) => c && !c._pseudo); },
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
      const kids = fastPathChildNodesOf(element).filter((c) => c && !c._pseudo);
      if (kids.length) return kids.map((c) => textValueOfNode(c)).join('');
      return '_text' in element ? String(element._text || '') : '';
    },
    set(v) {
      if (typeof v === 'symbol') {
        throw new TypeError('DOMString conversion: textContent value must not be a Symbol');
      }
      const s = v == null ? '' : String(v);
      const kids = fastPathChildNodesOf(element).filter((c) => c && !c._pseudo);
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
  if (Array.isArray(element._children)) return element._children;
  if (element.childNodes && typeof element.childNodes.length === 'number' && typeof element.childNodes !== 'string') {
    return Array.from(element.childNodes);
  }
  return currentChildrenOf(element);
}

function applyPlainStringFastPath(element, kind, text, callOpts, opts, extraMeta = {}) {
  const adapter = callOpts.adapter || opts.adapter || null;
  const hookSources = [callOpts, adapter, opts];
  const nextText = kind === 'emptyClear' ? '' : String(text);
  const prevChildrenAll = fastPathChildNodesOf(element);
  const prevNonPseudo = prevChildrenAll.filter((c) => c && !c._pseudo);
  const elementOwnText = '_text' in element ? String(element._text || '') : '';
  ensureHostTextContentAccessor(element);

  const runDom = (fn) => {
    const suspendFn = opts.suspend || (adapter && (adapter.suspend || adapter.suspendMutations));
    if (typeof suspendFn === 'function') {
      if (adapter && (adapter.suspend || adapter.suspendMutations)) return adapter.suspend(fn);
      return suspendFn(fn);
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
    const soleTextStructure = hostIsText || (!!inPlaceCandidate && prevChildrenAll.every((c) => !c || c._pseudo || c === inPlaceCandidate));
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
    structureChanged = !sameIdentitySequence(prevNonPseudo, fastPathChildNodesOf(element).filter((c) => c && !c._pseudo));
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
    const afterNonPseudo = fastPathChildNodesOf(element).filter((c) => c && !c._pseudo);
    structureChanged = !sameIdentitySequence(prevAllList, afterNonPseudo);
    textChanged = true;
  }

  const afterChildren = fastPathChildNodesOf(element).filter((c) => c && !c._pseudo);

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

export function makeInnerHTMLInterceptor(options = {}) {
  const opts = options || {};
  const templateRegistry = opts.templateRegistry || null;
  const reconcileFn = opts.reconcileFn || opts.reconcile;
  if (typeof reconcileFn !== 'function') {
    throw new TypeError('makeInnerHTMLInterceptor: reconcileFn is required');
  }
  const contextFingerprintOf = opts.contextFingerprintOf;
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
    let callOpts = callOptions;
    if (callOptions === undefined || callOptions === null || Object.keys(callOptions || {}).length === 0) {
      if (htmlString && typeof htmlString === 'object' && htmlString.html !== undefined && htmlString.skeleton === undefined && htmlString.strings === undefined) {
        input = htmlString.html;
        callOpts = Object.assign({}, htmlString, callOptions || {});
      }
    }
    callOpts = callOpts || {};

    if (!element || typeof element !== 'object') {
      return makeMissResult('invalid-target');
    }
    fastPathStats.totalWrites += 1;
    const planCallsBefore = fastPathStats.planReconcileCalls;
    if (callOpts.disablePlainTextFastPath !== true && opts.disablePlainTextFastPath !== true
      && typeof input === 'string') {
      const descFast = describeInnerHTMLInput(input, slotDataArg, callOpts);
      if (descFast.handled === true && (descFast.kind === 'textOnly' || descFast.kind === 'emptyClear')) {
        VIRTUAL_TREE_STATE.delete(element);
        const fastRes = applyPlainStringFastPath(element, descFast.kind, descFast.text, callOpts, opts, {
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
    const skeletonFingerprint = skeletonFingerprintOf(desc, opts);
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
    const prevNonPseudoChildren = currentChildren.filter((c) => !(c && c._pseudo));

    const adapter = callOpts.adapter || opts.adapter || null;
    const prevState = INTERCEPTOR_STATE.get(element) || null;
    const prevVs = VIRTUAL_TREE_STATE.get(element) || null;
    const inputMode = callOpts.reconcileInputMode || opts.reconcileInputMode || 'auto';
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
          if (c && c._pseudo) continue;
          if (c.parentElement) c.parentElement._children.splice(c.parentElement._children.indexOf(c), 1);
          c.parentElement = null;
          c.parentNode = null;
        }
        for (const realNode of realTop) linkChildDirect(targetParent, realNode);
      }
      return { realTop, innerIdToReal };
    };

    const callReconcile = (inArg) => {
      fastPathStats.planReconcileCalls += 1;
      return reconcileFn(inArg, template, slotData, reconcileContext);
    };

    const looksLikePlanReconcile = reconcileFn && (reconcileFn.name === 'planReconcile' || opts.reconcileWorksOnVirtual === true);
    let usedVirtualInput = inputMode === 'virtual'
      || (inputMode === 'auto' && (opts.reconcileWorksOnVirtual === true || reconcileFn && reconcileFn.name === 'planReconcile'));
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

    const mergedOptions = Object.assign({}, opts, callOpts);

    // When planner returns fullReplace due to shape divergence (switching two different
    // registered templates or after native innerHTML fallback / external DOM changes),
    // build a fresh plan from oldTree=null and execute it INSIDE the same unified
    // doApply + suspendFn + post-suspend adapter submission pipeline below — NEVER
    // bypass suspend / adapter recordStructure / dirty marking (review R3 P1).
    let forcedFullReplacePlan = null;
    let fullRebuildReason = null;
    let effectiveMeta = reconcileMeta;
    if (reconcileMeta && reconcileMeta.fullReplace === true) {
      const explicitlyDisallowed = callOpts.allowPlanFullReplace === false || opts.allowPlanFullReplace === false;
      const isDivergedRealShape = prevNonPseudoChildren.length > 0
        && (typeof reconcileMeta.reason !== 'string' || reconcileMeta.reason.startsWith('shape-mismatch') || reconcileMeta.reason.startsWith('template-key-mismatch'));
      if (!explicitlyDisallowed && isDivergedRealShape && usedVirtualInput) {
        const freshPlan = callReconcile(null);
        if (freshPlan && freshPlan.fullReplace !== true && freshPlan.tree && Array.isArray(freshPlan.tree.children)) {
          forcedFullReplacePlan = freshPlan;
          fullRebuildReason = reconcileMeta.reason || 'shape-mismatch-full-rebuild';
          isVirtualPlan = true;
          effectiveMeta = Object.assign({}, freshPlan, { fullReplace: false });
        }
      }
      if (!forcedFullReplacePlan) {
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

    const doApply = () => {
      if (forcedFullReplacePlan) {
        const hasExternalApply = typeof opts.applyOps === 'function'
          || typeof callOpts.applyOps === 'function'
          || (adapter && (typeof adapter.applyOps === 'function' || typeof adapter.applyOp === 'function'));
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
          if (typeof opts.applyOps === 'function') {
            applyOutcome = opts.applyOps(element, fullOps, metaForAdapter, callOpts);
          } else if (typeof callOpts.applyOps === 'function') {
            applyOutcome = callOpts.applyOps(element, fullOps, metaForAdapter);
          } else if (typeof adapter.applyOps === 'function') {
            applyOutcome = adapter.applyOps(element, fullOps, metaForAdapter);
          } else {
            for (const op of fullOps) adapter.applyOp(op, element, metaForAdapter);
            applyOutcome = { applied: true };
          }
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

      const hasExternalApply = typeof opts.applyOps === 'function'
        || typeof callOpts.applyOps === 'function'
        || (adapter && (typeof adapter.applyOps === 'function' || typeof adapter.applyOp === 'function'));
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
        if (typeof opts.applyOps === 'function') {
          applyOutcome = opts.applyOps(element, resolvedOps, effectiveMeta, callOpts);
        } else if (typeof callOpts.applyOps === 'function') {
          applyOutcome = callOpts.applyOps(element, resolvedOps, effectiveMeta);
        } else if (typeof adapter.applyOps === 'function') {
          applyOutcome = adapter.applyOps(element, resolvedOps, effectiveMeta);
        } else {
          for (const op of resolvedOps) adapter.applyOp(op, element, effectiveMeta);
          applyOutcome = { applied: true };
        }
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

    const suspendFn = opts.suspend || (adapter && (adapter.suspend || adapter.suspendMutations));
    const ranUnderSuspend = typeof suspendFn === 'function';
    if (typeof suspendFn === 'function') {
      if (adapter && (adapter.suspend || adapter.suspendMutations)) adapter.suspend(doApply);
      else opts.suspend(doApply);
    } else {
      doApply();
    }

    if (applyOutcome && applyOutcome.needsFallback) {
      return failReturn(applyOutcome.reason || 'op-fallback', { skeletonFingerprint });
    }

    // Unified post-suspend submission notification (identical pipeline for both normal
    // and forced full-rebuild writes — review R3 P1 requirement).
    const afterChildren = currentChildrenOf(element).filter((c) => !(c && c._pseudo));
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
      && !(opts.applyOps || callOpts.applyOps || (adapter && (adapter.applyOps || adapter.applyOp)))) {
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
  writeInnerHTML.options = opts;
  writeInnerHTML.fastPathStats = fastPathStats;
  writeInnerHTML.stateOf = (element) => INTERCEPTOR_STATE.get(element) || null;
  writeInnerHTML.computeKey = (element, htmlString, slotDataArg, callOptions = {}) => {
    const normalizedHtml = typeof htmlString === 'string' && htmlString.indexOf('\r') !== -1
      ? htmlString.replace(/\r\n?/g, '\n')
      : htmlString;
    const desc = describeInnerHTMLInput(normalizedHtml, slotDataArg, callOptions);
    const targetTag = targetTagOf(element, callOptions);
    const contextFingerprint = contextFingerprintOfTarget(contextFingerprintOf, element, callOptions);
    return {
      skeletonFingerprint: skeletonFingerprintOf(desc, opts),
      targetTag,
      contextFingerprint,
      mode: normalizeMode(desc.mode),
      encoded: encodeBridgeKey(skeletonFingerprintOf(desc, opts), targetTag, contextFingerprint, normalizeMode(desc.mode)),
    };
  };
  writeInnerHTML.createCoalescer = (coalesceOpts = {}) => coalesceSameFrameWrites((el, html, slotData, callOpts) => {
    const mergedCallOpts = Object.assign({}, callOpts, { adapter: (callOpts && callOpts.adapter) || opts.adapter });
    return writeInnerHTML(el, html, slotData, mergedCallOpts);
  }, coalesceOpts);
  return writeInnerHTML;
}

// ---------------------------------------------------------------------------
// Same-frame write coalescing with explicit flush boundaries.

function isBarrierWrite(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.type === 'barrier' || entry.kind === 'barrier' || entry.isBarrier === true) return true;
  if (typeof entry.barrier === 'string' && entry.html === undefined && entry.write === undefined && entry.value === undefined && entry.slotData === undefined) return true;
  return false;
}

function barrierReasonOf(entry) {
  if (entry.reason) return String(entry.reason);
  if (entry.barrier && typeof entry.barrier === 'string') return entry.barrier;
  if (typeof entry.type === 'string' && entry.type !== 'barrier') return entry.type;
  if (typeof entry.kind === 'string' && entry.kind !== 'barrier') return entry.kind;
  return 'barrier';
}

function targetOfWriteEntry(entry) {
  if (!entry || typeof entry !== 'object') return ROOT_FALLBACK_KEY;
  if (entry.element !== undefined) return entry.element;
  if (entry.target !== undefined) return entry.target;
  if (entry.container !== undefined) return entry.container;
  if (entry.host !== undefined) return entry.host;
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
  const opts = typeof options === 'function' ? { isBarrierTarget: options } : (options || {});
  const byTarget = new Map(); // target -> { seq, args, entry }
  let seqCounter = 0;
  let flushes = 0;
  let coalescedWrites = 0;
  let flushedCount = 0;
  let barrierCount = 0;

  const invokeOne = (record, reason) => {
    byTarget.delete(record.key);
    flushedCount += 1;
    if (Array.isArray(record.entry)) {
      // push([element, html, slotData]) tuple form
      return writeFn(...record.entry);
    }
    if (record.args) {
      return writeFn(...record.args);
    }
    const e = record.entry;
    const target = targetOfWriteEntry(e);
    const html = e.html !== undefined ? e.html : e.value;
    return writeFn(target, html, e.slotData, Object.assign({}, e.options || {}, { coalesceReason: reason }));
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
      if (target !== null && typeof target === 'object' && rest.length === 0
        && (target.html !== undefined || target.element !== undefined || target.target !== undefined || target.type === 'write')) {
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
        const t = entry[0];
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
          if (isDescendantOrSelf(k, scopeElement) || isDescendantOrSelf(scopeElement, k)) keys.push(k);
        }
      } else {
        keys = Array.from(byTarget.keys());
      }
      const results = flushKeys(keys, 'barrier:' + r);
      if (typeof opts.onBarrier === 'function') opts.onBarrier(r, results);
      return results;
    },
    beforeGeometryRead(scopeElement) { return controller.barrier('geometry-read', scopeElement); },
    beforeFocus(scopeElement) { return controller.barrier('focus', scopeElement); },
    beforeEvent(scopeElement) { return controller.barrier('event-dispatch', scopeElement); },
    beforeQuery(scopeElement) { return controller.barrier('dom-query', scopeElement); },
    runWithBarrier(reason, scopeElement, fn) {
      controller.barrier(reason, scopeElement);
      return fn();
    },
    get stats() {
      return { flushes, coalescedWrites, flushedCount, barrierCount, pendingCount: byTarget.size };
    },
  };

  if (opts.scheduleFlush === true && typeof Promise !== 'undefined') {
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
          controller.flushAll();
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
    const writeFn = arg.write || arg.applyWrite || arg.onWrite || arg.flushWrite;
    if (typeof writeFn !== 'function') {
      throw new TypeError('coalesceSameFrameWrites(options): options.write/onWrite function is required');
    }
    return makeStatefulCoalescer(writeFn.bind(arg.target), arg);
  }
  throw new TypeError('coalesceSameFrameWrites: expected an array of writes, a write function, or options object');
}

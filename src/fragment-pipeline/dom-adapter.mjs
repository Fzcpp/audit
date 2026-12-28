// Browser-safe lightweight DOM adapter for the unified fragment pipeline.
// Pure JS: no Node builtins, no DOM globals, no text codec globals, no dynamic code execution.

import {
  VOID_TAGS,
  RAW_TEXT_TAGS,
  parseHtml,
  parseInlineStyle,
  tokenizeHtml,
} from '../reconcile/skeleton.mjs';

const LAYOUT_STYLE_PROPS = new Set([
  'width', 'height', 'min-width', 'max-width', 'min-height', 'max-height',
  'padding', 'margin', 'display', 'position', 'top', 'left', 'right', 'bottom',
  'flex', 'flex-grow', 'flex-shrink', 'flex-basis', 'font-size', 'line-height',
]);

export function isTextNode(node) {
  if (!node || typeof node !== 'object') return false;
  return node.nodeType === 3 || node.tagName === '#TEXT' || node.tagName === '#text';
}

function childrenArray(node, adapter) {
  if (!node) return [];
  if (adapter && typeof adapter.childrenOf === 'function') {
    const list = adapter.childrenOf(node);
    if (Array.isArray(list)) return list;
    if (list && typeof list.length === 'number') return Array.from(list);
  }
  if (Array.isArray(node._children)) return node._children;
  if (Array.isArray(node.childNodes)) return node.childNodes;
  if (Array.isArray(node.kids)) return node.kids;
  return [];
}

function nodeIsText(node, adapter) {
  if (adapter && typeof adapter.isTextNode === 'function') return Boolean(adapter.isTextNode(node));
  return isTextNode(node);
}

function nodeTextValue(node, adapter) {
  if (!node) return '';
  if (adapter && typeof adapter.getText === 'function') {
    const t = adapter.getText(node);
    if (typeof t === 'string') return t;
  }
  if (node._text !== undefined) return String(node._text);
  if (typeof node.textVal === 'string') return node.textVal;
  if (typeof node.text === 'string') return node.text;
  if (typeof node.textContent === 'string') return node.textContent;
  if (typeof node.nodeValue === 'string') return node.nodeValue;
  if (typeof node.data === 'string') return node.data;
  return '';
}

function escapeText(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r/g, '&#13;');
}

function escapeAttr(value) {
  return escapeText(value).replace(/"/g, '&quot;');
}

function escapeRawText(value, tag) {
  const s = String(value == null ? '' : value).replace(/\r/g, '&#13;');
  if (tag === 'style' || tag === 'script') {
    return s.replace(new RegExp('</' + tag, 'gi'), '</\\' + tag);
  }
  if (tag === 'textarea' || tag === 'title') {
    // RCDATA: '<' stays literal except the matching end tag, and this parser
    // entity-decodes these two tags, so entity-escape the matching closer —
    // reparse then recovers the literal text losslessly without breaking out.
    return s.replace(new RegExp('</(' + tag + ')', 'gi'), '&lt;/$1');
  }
  return s;
}

function serializeTextNodeContent(node, domAdapter, parentTag) {
  const text = nodeTextValue(node, domAdapter);
  if (parentTag) return escapeRawText(text, parentTag);
  return escapeText(text);
}

function isAncestorOf(maybeAncestor, node) {
  if (!maybeAncestor || !node || typeof maybeAncestor !== 'object' || typeof node !== 'object') return false;
  let cur = node.parentNode || node.parentElement || null;
  let guard = 0;
  while (cur && guard++ < 10000) {
    if (cur === maybeAncestor) return true;
    cur = cur.parentNode || cur.parentElement || null;
  }
  return false;
}

function styleObjectToText(style) {
  if (!style || typeof style !== 'object') return '';
  return Object.keys(style)
    .filter((k) => style[k] !== undefined && style[k] !== null && style[k] !== '')
    .map((k) => `${k}: ${style[k]}`)
    .join('; ');
}

function stylePropName(name) {
  const s = String(name == null ? '' : name);
  if (s.startsWith('--')) return s;
  if (s.includes('-')) return s.toLowerCase();
  return s.replace(/[A-Z]/g, (ch) => '-' + ch.toLowerCase());
}

function sortedShallowEqual(a, b) {
  const ao = a || {};
  const bo = b || {};
  const ak = Object.keys(ao).filter((k) => ao[k] !== undefined);
  const bk = Object.keys(bo).filter((k) => bo[k] !== undefined);
  if (ak.length !== bk.length) return false;
  for (const k of ak) {
    if (!Object.prototype.hasOwnProperty.call(bo, k)) return false;
    if (String(ao[k]) !== String(bo[k])) return false;
  }
  return true;
}

function canonicalClassTokens(node, domAdapter) {
  if (node && node._classes instanceof Set) return Array.from(node._classes).map(String);
  if (node && Array.isArray(node.classes)) return node.classes.map(String);
  if (domAdapter && typeof domAdapter.getAttribute === 'function') {
    const cls = domAdapter.getAttribute(node, 'class');
    if (typeof cls === 'string') return cls.split(/[\t\n\f\r ]+/).filter(Boolean);
  }
  if (node && node.attrs && typeof node.attrs.class === 'string') {
    return node.attrs.class.split(/[\t\n\f\r ]+/).filter(Boolean);
  }
  if (typeof node.className === 'string') return node.className.split(/[\t\n\f\r ]+/).filter(Boolean);
  return [];
}

function canonicalStyleMap(node, domAdapter) {
  if (node && node.style && node.style._values && typeof node.style._values === 'object') {
    const out = {};
    for (const k of Object.keys(node.style._values)) {
      const v = node.style._values[k];
      if (v !== undefined && v !== null && v !== '') out[stylePropName(k)] = String(v);
    }
    return out;
  }
  if (domAdapter && typeof domAdapter.getAttribute === 'function') {
    const st = domAdapter.getAttribute(node, 'style');
    if (typeof st === 'string' && st.trim() !== '') return parseInlineStyle(st);
  }
  if (node && node.attrs && typeof node.attrs.style === 'string') return parseInlineStyle(node.attrs.style);
  return {};
}

// Tracks attribute names written through domAdapter.setAttribute on non-enumerable custom nodes
// (e.g. adapters that store attributes in a private WeakMap and only expose get/setAttribute).
const KNOWN_WRITTEN_ATTRS = new WeakMap();
const NODE_KNOWN_ATTRS = new WeakMap();
const ADAPTER_KNOWN_ATTRS = new WeakMap();
const COMMON_ATTR_NAMES = [
  'id', 'data-key', 'title', 'value', 'src', 'href', 'type', 'disabled', 'checked', 'name',
  'alt', 'role', 'hidden', 'placeholder', 'data-id', 'data-v', 'draggable', 'aria-label',
];

function addNamesToWeakSetMap(map, key, names) {
  if (!key || names == null) return;
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  const list = typeof names === 'string' ? [names] : (Array.isArray(names) || names instanceof Set ? names : []);
  for (const raw of list) {
    if (raw === undefined || raw === null || raw === '') continue;
    set.add(String(raw).toLowerCase());
  }
}

export function recordNodeKnownAttrs(node, names) {
  addNamesToWeakSetMap(NODE_KNOWN_ATTRS, node, names);
}

export function recordAdapterKnownAttrs(domAdapter, names) {
  addNamesToWeakSetMap(ADAPTER_KNOWN_ATTRS, domAdapter, names);
}

function recordKnownAttr(node, name, domAdapter) {
  recordNodeKnownAttrs(node, [name]);
  addNamesToWeakSetMap(KNOWN_WRITTEN_ATTRS, node, [name]);
  if (domAdapter) recordAdapterKnownAttrs(domAdapter, [name]);
}

function setAdapterAttr(domAdapter, node, name, value) {
  recordKnownAttr(node, name, domAdapter);
  return domAdapter.setAttribute(node, name, value);
}

function removeAdapterAttr(domAdapter, node, name) {
  recordKnownAttr(node, name, domAdapter);
  return domAdapter.removeAttribute(node, name);
}

export function hasReliableAttrEnumeration(node, domAdapter) {
  if (domAdapter && typeof domAdapter.attributesOf === 'function') return true;
  if (!node || typeof node !== 'object') return false;
  if (node.__fragmentDefaultNode === true) return true;
  if (node.attrs && typeof node.attrs === 'object') return true;
  if (node.attributes && typeof node.attributes === 'object') return true;
  return false;
}

function readAttributeViaInterface(node, name, domAdapter) {
  if (domAdapter && typeof domAdapter.getAttribute === 'function') {
    const v = domAdapter.getAttribute(node, name);
    return v === undefined || v === null ? null : String(v);
  }
  if (typeof node.getAttribute === 'function') {
    const v = node.getAttribute(name);
    return v === undefined || v === null ? null : String(v);
  }
  return null;
}

function collectReadableAttrNames(node, domAdapter, extraAttrNames) {
  const ordered = [];
  const seen = new Set();
  const push = (rawKey) => {
    if (!rawKey) return;
    const k = String(rawKey).toLowerCase();
    if (k === 'class' || k === 'style' || seen.has(k)) return;
    seen.add(k);
    ordered.push(k);
  };
  if (node.attrs && typeof node.attrs === 'object') {
    for (const k of Object.keys(node.attrs)) push(k);
  }
  if (node.attributes && typeof node.attributes === 'object') {
    if (Array.isArray(node.attributes)) {
      for (const a of node.attributes) if (a && a.name) push(a.name);
    } else {
      for (const k of Object.keys(node.attributes)) push(k);
    }
  }
  if (domAdapter && typeof domAdapter.attributesOf === 'function') {
    try {
      const list = domAdapter.attributesOf(node);
      if (Array.isArray(list)) for (const k of list) push(k);
      else if (list && typeof list === 'object') for (const k of Object.keys(list)) push(k);
    } catch { /* adapter attribute listing optional */ }
  }
  const hasInterfaceGet = Boolean((domAdapter && typeof domAdapter.getAttribute === 'function') || typeof node.getAttribute === 'function');
  if (hasInterfaceGet) {
    const extraSet = new Set();
    for (const map of [KNOWN_WRITTEN_ATTRS, NODE_KNOWN_ATTRS]) {
      const written = map.get(node);
      if (written) for (const k of written) extraSet.add(k);
    }
    const adapterKnown = domAdapter ? ADAPTER_KNOWN_ATTRS.get(domAdapter) : null;
    if (adapterKnown) for (const k of adapterKnown) extraSet.add(k);
    for (const k of COMMON_ATTR_NAMES) extraSet.add(k);
    if (Array.isArray(extraAttrNames)) for (const k of extraAttrNames) if (k) extraSet.add(String(k).toLowerCase());
    else if (extraAttrNames instanceof Set) for (const k of extraAttrNames) if (k) extraSet.add(String(k).toLowerCase());
    const extra = Array.from(extraSet).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const k of extra) push(k);
  }
  return ordered;
}

function canonicalAttrMap(node, domAdapter, extraAttrNames) {
  const out = {};
  if (!node) return out;
  const names = collectReadableAttrNames(node, domAdapter, extraAttrNames);
  for (const k of names) {
    const v = readAttributeViaInterface(node, k, domAdapter);
    if (v !== null) out[k] = v;
    else if (node.attrs && node.attrs[k] !== undefined && node.attrs[k] !== null) out[k] = String(node.attrs[k]);
  }
  return out;
}

function classAttrPresent(node, domAdapter) {
  if (!node) return false;
  if (node._classAttrPresent !== undefined) return Boolean(node._classAttrPresent || (node._classes && node._classes.size > 0));
  if (node.attrs && Object.prototype.hasOwnProperty.call(node.attrs, 'class')) return true;
  if (domAdapter && typeof domAdapter.getAttribute === 'function') {
    const v = domAdapter.getAttribute(node, 'class');
    return v !== null && v !== undefined;
  }
  return Boolean(node._classes && node._classes.size) || (typeof node.className === 'string' && node.className !== '');
}

function styleAttrPresent(node, domAdapter) {
  if (!node) return false;
  if (node._styleAttrPresent !== undefined) return Boolean(node._styleAttrPresent || (node.style && node.style._values && Object.keys(node.style._values).length > 0));
  if (node.attrs && Object.prototype.hasOwnProperty.call(node.attrs, 'style')) return true;
  if (domAdapter && typeof domAdapter.getAttribute === 'function') {
    const v = domAdapter.getAttribute(node, 'style');
    return v !== null && v !== undefined;
  }
  return Boolean(node.style && node.style._values && Object.keys(node.style._values).length > 0);
}

function serializeDomNodeInternal(node, domAdapter, attrNamesByTag, parentTag) {
  if (nodeIsText(node, domAdapter)) {
    return serializeTextNodeContent(node, domAdapter, parentTag);
  }
  const tag = String(node.tagName || node.tag || 'div').toLowerCase();
  let out = '<' + tag;
  const hints = attrNamesByTag ? (attrNamesByTag.get(node) || attrNamesByTag.get('*') || null) : null;
  const attrs = canonicalAttrMap(node, domAdapter, hints);
  for (const k of Object.keys(attrs)) out += ` ${k}="${escapeAttr(attrs[k])}"`;
  const classes = canonicalClassTokens(node, domAdapter);
  if (classAttrPresent(node, domAdapter) || classes.length > 0) {
    out += ` class="${escapeAttr(classes.join(' '))}"`;
  }
  const style = canonicalStyleMap(node, domAdapter);
  const styleKeys = Object.keys(style);
  if (styleAttrPresent(node, domAdapter) || styleKeys.length > 0) {
    out += ` style="${escapeAttr(styleObjectToText(style))}"`;
  }
  if (VOID_TAGS.has(tag)) return out + '>';
  out += '>';
  const rawParentTag = RAW_TEXT_TAGS.has(tag) ? tag : null;
  const kids = childrenArray(node, domAdapter);
  for (let i = 0; i < kids.length; i += 1) {
    if (i > 0 && nodeIsText(kids[i - 1], domAdapter) && nodeIsText(kids[i], domAdapter)) out += '<!---->';
    out += serializeDomNodeInternal(kids[i], domAdapter, attrNamesByTag, rawParentTag);
  }
  return out + '</' + tag + '>';
}

export function serializeDomNode(node, domAdapter, attrNamesByTag = null) {
  return serializeDomNodeInternal(node, domAdapter, attrNamesByTag, null);
}

export function serializeDomChildren(rootNode, domAdapter, attrNamesByNode = null) {
  const kids = childrenArray(rootNode, domAdapter);
  const rootTag = rootNode && !nodeIsText(rootNode, domAdapter)
    ? String(rootNode.tagName || rootNode.tag || '').toLowerCase()
    : '';
  const rawParentTag = RAW_TEXT_TAGS.has(rootTag) ? rootTag : null;
  let out = '';
  for (let i = 0; i < kids.length; i += 1) {
    if (i > 0 && nodeIsText(kids[i - 1], domAdapter) && nodeIsText(kids[i], domAdapter)) out += '<!---->';
    out += serializeDomNodeInternal(kids[i], domAdapter, attrNamesByNode, rawParentTag);
  }
  return out;
}

export function snapshotDomNode(node, domAdapter, attrNamesByNode = null) {
  if (nodeIsText(node, domAdapter)) {
    return { type: 'text', text: nodeTextValue(node, domAdapter) };
  }
  const hints = attrNamesByNode ? (attrNamesByNode.get(node) || null) : null;
  return {
    type: 'element',
    tag: String(node.tagName || node.tag || 'div').toLowerCase(),
    attrs: canonicalAttrMap(node, domAdapter, hints),
    classes: canonicalClassTokens(node, domAdapter),
    style: canonicalStyleMap(node, domAdapter),
    children: childrenArray(node, domAdapter).map((c) => snapshotDomNode(c, domAdapter, attrNamesByNode)),
  };
}

export function canonicalTreeFromParseRoot(root) {
  const kids = root && Array.isArray(root.children) ? root.children : [];
  return kids.map(canonicalVNode);
}

export function canonicalVNode(node) {
  if (!node) return null;
  if (node.type === 'text') return { type: 'text', text: String(node.text == null ? '' : node.text) };
  return {
    type: 'element',
    tag: String(node.tag || '').toLowerCase(),
    attrs: Object.assign({}, node.attrs || {}),
    classes: Array.isArray(node.classes) ? node.classes.slice() : [],
    style: Object.assign({}, node.style || {}),
    children: (node.children || []).map(canonicalVNode),
  };
}

export function treesDeepEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || a.type !== b.type) return false;
  if (a.type === 'text') return a.text === b.text;
  if (a.tag !== b.tag) return false;
  if (!sortedShallowEqual(a.attrs, b.attrs)) return false;
  if (!sortedShallowEqual(a.style, b.style)) return false;
  const ac = a.classes || [];
  const bc = b.classes || [];
  if (ac.length !== bc.length) return false;
  for (let i = 0; i < ac.length; i += 1) if (ac[i] !== bc[i]) return false;
  const ak = a.children || [];
  const bk = b.children || [];
  if (ak.length !== bk.length) return false;
  for (let i = 0; i < ak.length; i += 1) {
    if (!treesDeepEqual(ak[i], bk[i])) return false;
  }
  return true;
}

export function virtualTreeFromDom(rootNode, domAdapter, attrNamesByNode = null) {
  let counter = 1;
  const toVirtual = (node) => {
    if (nodeIsText(node, domAdapter)) {
      const text = nodeTextValue(node, domAdapter);
      return { type: 'text', id: `live${counter++}`, text, key: null };
    }
    const hints = attrNamesByNode ? attrNamesByNode.get(node) : null;
    const children = childrenArray(node, domAdapter).map(toVirtual);
    return {
      type: 'element',
      id: `live${counter++}`,
      tag: String(node.tagName || node.tag || 'div').toLowerCase(),
      attrs: canonicalAttrMap(node, domAdapter, hints),
      classes: canonicalClassTokens(node, domAdapter),
      style: canonicalStyleMap(node, domAdapter),
      children,
      key: null,
    };
  };
  return {
    type: 'root',
    id: 'root',
    tag: '#root',
    children: childrenArray(rootNode, domAdapter).map(toVirtual),
  };
}

// Canonical root snapshot ({ type:'root', children:[...] }) safe for ANY domAdapter.
// Always traverses via adapter interface methods with attribute-name hints so pure-interface
// adapters (WeakMap attributes without node.attrs) cannot hide attributes from equality checks.
export function canonicalRootSnapshot(rootNode, domAdapter, attrNamesByNode = null) {
  return {
    type: 'root',
    tag: '#root',
    children: childrenArray(rootNode, domAdapter).map((c) => snapshotDomNode(c, domAdapter, attrNamesByNode)),
  };
}

function createDefaultElement(tagName) {
  const upper = String(tagName || 'div').toUpperCase();
  const kids = [];
  const node = {
    nodeType: 1,
    tagName: upper,
    nodeName: upper,
    localName: String(tagName || 'div').toLowerCase(),
    attrs: {},
    _classes: new Set(),
    _classAttrPresent: false,
    _styleAttrPresent: false,
    _id: '',
    _text: '',
    style: { _values: Object.create(null) },
    _children: kids,
    childNodes: kids,
    parentNode: null,
    parentElement: null,
    dirty: { layout: false, paint: false, style: false },
    _computed: null,
  };
  Object.defineProperty(node, 'className', {
    get() { return Array.from(this._classes).join(' '); },
    set(v) {
      this._classAttrPresent = true;
      this._classes = new Set(String(v == null ? '' : v).split(/[\t\n\f\r ]+/).filter(Boolean));
    },
    configurable: true,
    enumerable: true,
  });
  Object.defineProperty(node, 'id', {
    get() { return this._id || ''; },
    set(v) { this._id = String(v == null ? '' : v); this.attrs.id = this._id; },
    configurable: true,
    enumerable: true,
  });
  Object.defineProperty(node, 'textContent', {
    get() {
      if (kids.length === 0) return '';
      let out = '';
      for (const c of kids) {
        if (!c) continue;
        if (isTextNode(c)) out += c._text;
        else if (typeof c.textContent === 'string') out += c.textContent;
      }
      return out;
    },
    set(v) {
      const s = String(v == null ? '' : v);
      for (const c of kids.slice()) {
        c.parentNode = null;
        c.parentElement = null;
      }
      kids.length = 0;
      if (s !== '') {
        const tn = createDefaultText(s);
        tn.parentNode = node;
        tn.parentElement = node;
        kids.push(tn);
      }
    },
    configurable: true,
    enumerable: true,
  });
  node.markDirty = (kind) => {
    const k = kind === 'layout' ? 'layout' : (kind === 'style' ? 'style' : 'paint');
    node.dirty[k] = true;
    if (k === 'layout') node.dirty.paint = true;
  };
  node.__fragmentDefaultNode = true;
  node.markDirtyAggregate = (kind) => {
    const k = kind === 'layout' ? 'layout' : (kind === 'style' ? 'style' : 'paint');
    let cur = node;
    let guard = 0;
    while (cur && guard++ < 1000) {
      if (!cur.dirty) cur.dirty = {};
      cur.dirty[k] = true;
      if (k === 'layout') cur.dirty.paint = true;
      cur = cur.parentElement || cur.parentNode || null;
    }
  };
  node.invalidateComputed = () => { node._computed = null; };
  node.appendChild = (child) => {
    insertIntoNode(node, child, null);
    return child;
  };
  node.insertBefore = (child, before) => {
    insertIntoNode(node, child, before || null);
    return child;
  };
  node.removeChild = (child) => {
    removeFromNode(node, child);
    return child;
  };
  node.setAttribute = (name, value) => { defaultSetAttribute(node, name, value); };
  node.removeAttribute = (name) => { defaultRemoveAttribute(node, name); };
  node.getAttribute = (name) => {
    const key = String(name).toLowerCase();
    if (key === 'class') return node._classAttrPresent || node._classes.size ? Array.from(node._classes).join(' ') : null;
    if (key === 'style') return node._styleAttrPresent ? styleObjectToText(node.style._values) : null;
    return Object.prototype.hasOwnProperty.call(node.attrs, key) ? node.attrs[key] : null;
  };
  return node;
}

function createDefaultText(initialText) {
  const state = { value: String(initialText == null ? '' : initialText) };
  const node = {
    nodeType: 3,
    tagName: '#TEXT',
    nodeName: '#text',
    _children: [],
    childNodes: [],
    parentNode: null,
    parentElement: null,
  };
  for (const key of ['_text', 'text', 'textContent', 'nodeValue', 'data']) {
    Object.defineProperty(node, key, {
      get() { return state.value; },
      set(v) { state.value = String(v == null ? '' : v); },
      configurable: true,
      enumerable: key === '_text' || key === 'text' || key === 'textContent',
    });
  }
  return node;
}

function insertIntoNode(parent, child, before) {
  if (!parent || !child) return child;
  if (child === parent || isAncestorOf(child, parent)) return false;
  if (before === child) {
    child.parentNode = parent;
    child.parentElement = parent;
    return child;
  }
  const kids = childrenArray(parent);
  // Detach from previous parent (and remove any stale duplicate entries anywhere in old parent).
  const oldParent = child.parentNode || child.parentElement;
  if (oldParent) {
    const oldKids = childrenArray(oldParent);
    for (let i = oldKids.length - 1; i >= 0; i -= 1) {
      if (oldKids[i] === child) oldKids.splice(i, 1);
    }
  }
  // Ensure child never appears twice in target parent's list.
  for (let i = kids.length - 1; i >= 0; i -= 1) {
    if (kids[i] === child) kids.splice(i, 1);
  }
  let idx = -1;
  if (before) idx = kids.indexOf(before);
  if (idx === -1) kids.push(child);
  else kids.splice(idx, 0, child);
  child.parentNode = parent;
  child.parentElement = parent;
  return child;
}

function removeFromNode(parent, child) {
  if (!parent || !child) return false;
  const kids = childrenArray(parent);
  let removed = false;
  for (let i = kids.length - 1; i >= 0; i -= 1) {
    if (kids[i] === child) {
      kids.splice(i, 1);
      removed = true;
    }
  }
  if (removed) {
    child.parentNode = null;
    child.parentElement = null;
  }
  return removed;
}

function findParentInTree(rootNode, target) {
  if (!rootNode || !target) return null;
  const kids = childrenArray(rootNode);
  if (kids.includes(target)) return rootNode;
  for (const kid of kids) {
    if (!kid || isTextNode(kid)) continue;
    const found = findParentInTree(kid, target);
    if (found) return found;
  }
  return null;
}

function defaultSetAttribute(node, name, value) {
  const key = String(name).toLowerCase();
  const str = String(value == null ? '' : value);
  if (!node.attrs) node.attrs = {};
  if (key === 'class') {
    node._classAttrPresent = true;
    node._classes = new Set(str.split(/[\t\n\f\r ]+/).filter(Boolean));
    if (!node.dirty) node.dirty = {};
    node.dirty.paint = true;
    return { changed: true };
  }
  if (key === 'style') {
    node._styleAttrPresent = true;
    if (!node.style) node.style = { _values: Object.create(null) };
    if (!node.style._values) node.style._values = Object.create(null);
    const bag = node.style._values;
    for (const k of Object.keys(bag)) delete bag[k];
    const parsed = parseInlineStyle(str);
    const keys = Object.keys(parsed);
    for (const k of keys) bag[k] = parsed[k];
    let layoutDirty = false;
    for (const k of keys) if (LAYOUT_STYLE_PROPS.has(k) || k.startsWith('--')) layoutDirty = true;
    if (!node.dirty) node.dirty = {};
    if (layoutDirty) node.dirty.layout = true;
    node.dirty.paint = true;
    return { changed: true };
  }
  const prev = Object.prototype.hasOwnProperty.call(node.attrs, key) ? node.attrs[key] : undefined;
  node.attrs[key] = str;
  if (key === 'id') node._id = str;
  if (!node.dirty) node.dirty = {};
  node.dirty.paint = true;
  return { changed: prev !== str };
}

function defaultRemoveAttribute(node, name) {
  const key = String(name).toLowerCase();
  if (key === 'class') {
    const had = Boolean(node._classAttrPresent || (node._classes && node._classes.size > 0));
    node._classAttrPresent = false;
    if (node._classes) node._classes.clear();
    return { changed: had };
  }
  if (key === 'style') {
    const had = Boolean(node._styleAttrPresent || (node.style && node.style._values && Object.keys(node.style._values).length > 0));
    node._styleAttrPresent = false;
    if (node.style && node.style._values) {
      for (const k of Object.keys(node.style._values)) delete node.style._values[k];
    }
    return { changed: had };
  }
  const had = Boolean(node.attrs && Object.prototype.hasOwnProperty.call(node.attrs, key));
  if (node.attrs) delete node.attrs[key];
  if (key === 'id') node._id = '';
  return { changed: had };
}

// Builds DOM nodes from the reference parseHtml() tree so implicit-close rules, entity decoding
// and rawtext semantics are always identical to parseHtml (no separate tag-closure table).
function buildDomChildrenFromHtml(html, adapter, rootNode) {
  const sourceHtml = String(html == null ? '' : html);
  const parsed = parseHtml(sourceHtml);
  let openTokens = [];
  try {
    openTokens = tokenizeHtml(sourceHtml, { interpolate: false, flags: {} }).filter((t) => t && t.type === 'open');
  } catch { openTokens = []; }
  let openCursor = 0;
  const takeOpenToken = (tag) => {
    for (let k = openCursor; k < openTokens.length; k += 1) {
      if (openTokens[k].tag === tag) {
        const tok = openTokens[k];
        openCursor = k + 1;
        return tok;
      }
    }
    return null;
  };
  const kids = rootNode ? ensureChildList(rootNode) : [];
  const attach = (parentNode, list, child) => {
    list.push(child);
    child.parentNode = parentNode;
    child.parentElement = parentNode;
  };

  const buildVNode = (vnode, parentNode) => {
    if (vnode.type === 'text') {
      return adapter.createTextNode(String(vnode.text == null ? '' : vnode.text));
    }
    const el = adapter.createElement(vnode.tag || 'div');
    const openTok = takeOpenToken(vnode.tag);
    const elKids = ensureChildList(el);
    for (const k of Object.keys(vnode.attrs || {})) {
      el.attrs[k] = String(vnode.attrs[k]);
      if (k === 'id') el._id = String(vnode.attrs[k]);
    }
    const tokHasClass = Boolean(openTok && openTok.attrs && openTok.attrs.some((a) => a.nameLower === 'class'));
    const tokHasStyle = Boolean(openTok && openTok.attrs && openTok.attrs.some((a) => a.nameLower === 'style'));
    if (tokHasClass || (vnode.classes && vnode.classes.length > 0)) {
      el._classAttrPresent = true;
      el._classes = new Set(vnode.classes || []);
    }
    if (tokHasStyle || (vnode.style && Object.keys(vnode.style).length > 0)) {
      el._styleAttrPresent = true;
      if (!el.style) el.style = { _values: Object.create(null) };
      if (!el.style._values) el.style._values = Object.create(null);
      for (const k of Object.keys(vnode.style || {})) el.style._values[k] = vnode.style[k];
    }
    for (const vc of vnode.children || []) {
      const childDom = buildVNode(vc, el);
      attach(el, elKids, childDom);
    }
    return el;
  };

  const parent = rootNode || null;
  for (const vnode of parsed.children || []) {
    const childDom = buildVNode(vnode, parent);
    attach(parent, kids, childDom);
  }
  return kids;
}

function ensureChildList(el) {
  if (!Array.isArray(el._children)) {
    const list = Array.isArray(el.childNodes) ? el.childNodes : [];
    el._children = list;
    if (!Array.isArray(el.childNodes)) el.childNodes = list;
  }
  return el._children;
}

export function createDomAdapter(options = {}) {
  const opts = options || {};
  const stats = {
    createElementCalls: 0,
    createTextNodeCalls: 0,
    textWrites: 0,
    attrWrites: 0,
    attrRemoves: 0,
    insertCalls: 0,
    removeCalls: 0,
    setInnerHTMLCalls: 0,
    domCommitCount: 0,
    totalDomMutations: 0,
  };

  const adapter = {
    isDefaultFragmentAdapter: true,
    stats,
    createElement(tag) {
      stats.createElementCalls += 1;
      const custom = opts.createElement ? opts.createElement(tag) : null;
      return custom || createDefaultElement(tag);
    },
    createTextNode(text) {
      stats.createTextNodeCalls += 1;
      const custom = opts.createTextNode ? opts.createTextNode(text) : null;
      return custom || createDefaultText(text);
    },
    isTextNode,
    childrenOf(node) {
      return childrenArray(node);
    },
    getText(node) {
      if (!node) return '';
      if (isTextNode(node)) {
        if (node._text !== undefined) return String(node._text);
        if (typeof node.textContent === 'string') return node.textContent;
      }
      if (typeof node.textContent === 'string') return node.textContent;
      return '';
    },
    setText(target, value) {
      const next = String(value == null ? '' : value);
      if (isTextNode(target)) {
        if (adapter.getText(target) === next) return { changed: false, domWrites: 0 };
        writeTextSurfaces(target, next);
        stats.textWrites += 1;
        stats.totalDomMutations += 1;
        markTextDirty(target);
        return { changed: true, domWrites: 1 };
      }
      const kids = childrenArray(target);
      if (kids.length === 1 && isTextNode(kids[0])) {
        return adapter.setText(kids[0], next);
      }
      if (kids.length === 0 && adapter.getText(target) === next) {
        return { changed: false, domWrites: 0 };
      }
      for (const c of kids.slice()) adapter.removeChild(target, c);
      if (next !== '') {
        const tn = adapter.createTextNode(next);
        adapter.insertBefore(target, tn, null);
      }
      stats.textWrites += 1;
      stats.totalDomMutations += 1;
      return { changed: true, domWrites: 1 };
    },
    setAttribute(node, name, value) {
      const prev = adapter.getAttribute(node, name);
      const str = String(value == null ? '' : value);
      defaultSetAttribute(node, name, str);
      recordKnownAttr(node, name, adapter);
      const changed = prev !== str;
      if (changed) {
        stats.attrWrites += 1;
        stats.totalDomMutations += 1;
      }
      return { changed };
    },
    removeAttribute(node, name) {
      recordKnownAttr(node, name, adapter);
      const res = defaultRemoveAttribute(node, String(name));
      if (res.changed) {
        stats.attrRemoves += 1;
        stats.totalDomMutations += 1;
      }
      return res;
    },
    getAttribute(node, name) {
      const key = String(name).toLowerCase();
      if (key === 'class') return node && (node._classAttrPresent || (node._classes && node._classes.size)) ? Array.from(node._classes || []).join(' ') : null;
      if (key === 'style') return node && node._styleAttrPresent ? styleObjectToText(node.style && node.style._values) : null;
      if (!node || !node.attrs) return null;
      return Object.prototype.hasOwnProperty.call(node.attrs, key) ? node.attrs[key] : null;
    },
    insertBefore(parent, child, before) {
      if (!parent || !child) return false;
      if (child === parent || isAncestorOf(child, parent)) return false;
      const kids = childrenArray(parent);
      const prevIdx = kids.indexOf(child);
      const beforeIdx = before ? kids.indexOf(before) : -1;
      const alreadyThere = child.parentNode === parent
        && prevIdx !== -1
        && prevIdx === (before ? (beforeIdx > prevIdx ? beforeIdx - 1 : beforeIdx) : kids.length - 1);
      const inserted = insertIntoNode(parent, child, before || null);
      if (inserted === false) return false;
      if (!alreadyThere) {
        stats.insertCalls += 1;
        stats.totalDomMutations += 1;
      }
      return true;
    },
    appendChild(parent, child) {
      return adapter.insertBefore(parent, child, null);
    },
    removeChild(parent, child) {
      if (!parent || !child) return false;
      if (!childrenArray(parent).includes(child)) return false;
      const removed = removeFromNode(parent, child);
      if (removed) {
        child.parentNode = null;
        child.parentElement = null;
        stats.removeCalls += 1;
        stats.totalDomMutations += 1;
      }
      return removed;
    },
    setInnerHTML(rootNode, html) {
      stats.setInnerHTMLCalls += 1;
      stats.domCommitCount += 1;
      for (const oldChild of childrenArray(rootNode).slice()) {
        adapter.removeChild(rootNode, oldChild);
        oldChild.parentNode = null;
        oldChild.parentElement = null;
      }
      ensureChildList(rootNode).length = 0;
      buildDomChildrenFromHtml(html, adapter, rootNode);
      const kids = childrenArray(rootNode);
      for (const child of kids) {
        child.parentNode = rootNode;
        child.parentElement = rootNode;
      }
      stats.totalDomMutations += kids.length;
      return { ok: true, childCount: kids.length };
    },
    serialize(rootNode) {
      return serializeDomChildren(rootNode, adapter);
    },
    snapshot(rootNode) {
      return {
        type: 'root',
        tag: '#root',
        children: childrenArray(rootNode).map((c) => snapshotDomNode(c, adapter)),
      };
    },
  };

  return adapter;
}

function writeTextSurfaces(node, value) {
  const desc = Object.getOwnPropertyDescriptor(node, '_text');
  node._text = value;
  if (desc && desc.get) {
    for (const key of ['text', 'textContent', 'nodeValue', 'data']) {
      if (key in node) {
        try { node[key] = value; } catch { /* ignore read-only */ }
      }
    }
  } else {
    if ('text' in node) try { node.text = value; } catch { /* ignore */ }
    if ('textContent' in node && typeof node.textContent !== 'object') {
      try { node.textContent = value; } catch { /* ignore */ }
    }
  }
}

function markTextDirty(textNode) {
  const parent = textNode && (textNode.parentElement || textNode.parentNode);
  if (parent) {
    if (typeof parent.markDirty === 'function') parent.markDirty('layout');
    else if (parent.dirty) parent.dirty.layout = true;
  }
}

function materializeVirtualNode(adapter, vnode, roundCreated) {
  if (!vnode || typeof vnode !== 'object') return null;
  if (vnode.type === 'text') {
    const tn = adapter.createTextNode(vnode.text == null ? '' : String(vnode.text));
    if (vnode.id !== undefined) roundCreated.set(vnode.id, tn);
    return tn;
  }
  const el = adapter.createElement(vnode.tag || 'div');
  if (vnode.id !== undefined) roundCreated.set(vnode.id, el);
  if (vnode.attrs) {
    for (const k of Object.keys(vnode.attrs)) {
      if (k === 'class' || k === 'style') continue;
      setAdapterAttr(adapter, el, k, vnode.attrs[k]);
    }
  }
  if (Array.isArray(vnode.classes) && vnode.classes.length) {
    setAdapterAttr(adapter, el, 'class', vnode.classes.join(' '));
  } else if (vnode.classes && vnode.classes.length === 0 && el._classAttrPresent) {
    setAdapterAttr(adapter, el, 'class', '');
  }
  if (vnode.style && typeof vnode.style === 'object') {
    const styleText = styleObjectToText(vnode.style);
    if (styleText || vnode.style.__present) setAdapterAttr(adapter, el, 'style', styleText);
  }
  for (const child of vnode.children || []) {
    const c = materializeVirtualNode(adapter, child, roundCreated);
    if (c) adapter.insertBefore(el, c, null);
  }
  return el;
}

function applyStyleOp(adapter, target, op) {
  if (!target) return;
  if (Array.isArray(op.changes)) {
    const nextMap = {};
    const curStyle = canonicalStyleMap(target);
    for (const k of Object.keys(curStyle)) nextMap[k] = curStyle[k];
    for (const ch of op.changes) {
      if (!ch || !ch.name) continue;
      const k = stylePropName(ch.name);
      if (ch.removed) delete nextMap[k];
      else nextMap[k] = ch.value;
    }
    setAdapterAttr(adapter, target, 'style', styleObjectToText(nextMap));
    return;
  }
  if (op.style && typeof op.style === 'object') {
    setAdapterAttr(adapter, target, 'style', styleObjectToText(op.style));
    return;
  }
  if (op.name !== undefined) {
    const k = stylePropName(op.name);
    const nextMap = canonicalStyleMap(target);
    if (op.removed || op.value === null || op.value === undefined) delete nextMap[k];
    else nextMap[k] = op.value;
    setAdapterAttr(adapter, target, 'style', styleObjectToText(nextMap));
  }
}

export function applyPlanOps(adapter, rootNode, ops, meta = {}) {
  const getKids = (node) => {
    if (adapter && typeof adapter.childrenOf === 'function') return adapter.childrenOf(node) || [];
    return childrenArray(node);
  };
  const oldTree = meta.oldTree || virtualTreeFromDom(rootNode, adapter);
  const planTree = meta.tree || meta.planTree || null;
  const oldLiveChildren = getKids(rootNode).slice();

  const oldIdToReal = new Map();
  const oldIdSet = new Set();
  const pairOld = (vnode, real) => {
    if (!vnode || !real) return;
    if (vnode.id !== undefined) {
      oldIdToReal.set(vnode.id, real);
      oldIdSet.add(vnode.id);
    }
    const vk = vnode.children || [];
    const rk = getKids(real);
    if (vk.length === rk.length) {
      for (let i = 0; i < vk.length; i += 1) pairOld(vk[i], rk[i]);
    }
  };
  const hasExplicitIdMap = Boolean(meta && meta.idToReal && typeof meta.idToReal === 'object');
  if (oldTree === rootNode || oldTree.__isLiveRoot || hasExplicitIdMap) {
    oldIdToReal.set('root', rootNode);
    if (hasExplicitIdMap) oldIdSet.add('root');
  }
  if (!hasExplicitIdMap) {
    const oldKids = oldTree && Array.isArray(oldTree.children) ? oldTree.children : [];
    if (oldKids.length === oldLiveChildren.length) {
      for (let i = 0; i < oldKids.length; i += 1) pairOld(oldKids[i], oldLiveChildren[i]);
    }
    for (const c of oldLiveChildren) {
      if (c && c.id !== undefined && !oldIdToReal.has(c.id)) oldIdToReal.set(c.id, c);
    }
  }
  if (hasExplicitIdMap) {
    if (meta.idToReal instanceof Map) {
      for (const [id, realNode] of meta.idToReal.entries()) {
        oldIdToReal.set(id, realNode);
        oldIdSet.add(id);
      }
    } else if (typeof meta.idToReal === 'object') {
      for (const k of Object.keys(meta.idToReal)) {
        oldIdToReal.set(k, meta.idToReal[k]);
        oldIdSet.add(k);
      }
    }
  }

  const latestById = new Map();
  const collectLatest = (v) => {
    if (!v || typeof v !== 'object') return;
    if (v.id !== undefined) latestById.set(v.id, v);
    if (Array.isArray(v.children)) for (const c of v.children) collectLatest(c);
  };
  if (planTree && Array.isArray(planTree.children)) for (const c of planTree.children) collectLatest(c);
  for (const op of ops || []) {
    if (op && op.node && typeof op.node === 'object') collectLatest(op.node);
  }

  const roundIdToReal = new Map();
  const refId = (ref) => {
    if (ref === null || ref === undefined) return undefined;
    if (typeof ref === 'string' || typeof ref === 'number') return ref;
    if (typeof ref === 'object' && ref.id !== undefined) return ref.id;
    return undefined;
  };

  const isOldRef = (ref) => {
    if (ref === null || ref === undefined) return false;
    if (ref === oldTree || (ref && ref.__bridgeOldTreeRoot)) return true;
    if (typeof ref === 'object' && (ref.nodeType || ref.tagName) && !ref.type) return true;
    const id = refId(ref);
    return id !== undefined && oldIdSet.has(id);
  };

  const resolveOld = (ref) => {
    if (ref === null || ref === undefined) return null;
    if (ref === oldTree || (ref && ref.__bridgeOldTreeRoot) || ref === 'root' || ref === '#root') return rootNode;
    if (typeof ref === 'object' && (ref.nodeType || ref.tagName) && !ref.type) return ref;
    const id = refId(ref);
    if (id !== undefined) {
      if (roundIdToReal.has(id)) return roundIdToReal.get(id);
      if (oldIdToReal.has(id)) return oldIdToReal.get(id);
    }
    return null;
  };

  const materializeFresh = (ref) => {
    const id = refId(ref);
    if (id !== undefined && roundIdToReal.has(id)) return roundIdToReal.get(id);
    const desc = (id !== undefined && latestById.has(id)) ? latestById.get(id) : ref;
    if (!desc || typeof desc !== 'object') return null;
    return materializeVirtualNode(adapter, desc, roundIdToReal);
  };

  const resolveNodeOrCreate = (ref) => {
    if (ref === null || ref === undefined) return null;
    if (isOldRef(ref)) return resolveOld(ref);
    return materializeFresh(ref);
  };

  const resolveAnchor = (ref) => {
    if (ref === null || ref === undefined || ref === 'root' || ref === '#root') return rootNode;
    if (typeof ref === 'object' && ref.type === 'root') return rootNode;
    return resolveNodeOrCreate(ref);
  };

  let structureChanged = false;
  let textChanged = false;
  let styleChanged = false;
  const appliedOps = [];

  const findInLiveTree = (target) => {
    const walk = (parent) => {
      const kids = getKids(parent);
      if (kids.includes(target)) return parent;
      for (const k of kids) {
        if (k && (adapter.isTextNode ? !adapter.isTextNode(k) : !isTextNode(k))) {
          const found = walk(k);
          if (found) return found;
        }
      }
      return null;
    };
    return walk(rootNode);
  };

  const insertChildAt = (parent, child, before) => {
    if (!parent || !child || child === parent || isAncestorOf(child, parent)) return false;
    if (before === child) {
      if (child.parentNode !== parent) {
        const oldP = child.parentNode || findInLiveTree(child);
        if (oldP) adapter.removeChild(oldP, child);
        adapter.insertBefore(parent, child, before);
      }
      return true;
    }
    adapter.insertBefore(parent, child, before || null);
    // Verify adapter kept single reference and proper parent pointers (custom adapter safety net):
    if (!getKids(parent).includes(child)) {
      adapter.insertBefore(parent, child, before || null);
    }
    return getKids(parent).includes(child);
  };

  for (const rawOp of ops || []) {
    if (!rawOp) continue;
    const type = rawOp.op || rawOp.type || rawOp.kind;
    if (type === 'reuse' || type === 'noop') continue;

    if (type === 'fullReplace') {
      return { applied: false, needsFallback: true, reason: rawOp.reason || meta.reason || 'plan-full-replace' };
    }

    if (type === 'updateText') {
      const target = resolveNodeOrCreate(rawOp.node !== undefined ? rawOp.node : rawOp.nodeId);
      if (target) {
        const next = String(rawOp.text !== undefined ? rawOp.text : '');
        if (adapter.getText(target) !== next) {
          adapter.setText(target, next);
          textChanged = true;
          appliedOps.push(type);
        }
      }
      continue;
    }

    if (type === 'updateAttr') {
      const target = resolveNodeOrCreate(rawOp.node !== undefined ? rawOp.node : rawOp.nodeId);
      if (!target) continue;
      const name = rawOp.name || rawOp.attribute;
      if (name === 'class') {
        if (rawOp.removed) removeAdapterAttr(adapter, target, 'class');
        else setAdapterAttr(adapter, target, 'class', rawOp.value == null ? '' : rawOp.value);
      } else if (name === 'style' && rawOp.value !== undefined && rawOp.value !== null && !rawOp.removed) {
        setAdapterAttr(adapter, target, 'style', rawOp.value);
      } else if (rawOp.removed || rawOp.value === null) {
        removeAdapterAttr(adapter, target, name);
      } else {
        setAdapterAttr(adapter, target, name, rawOp.value);
      }
      styleChanged = true;
      appliedOps.push(type);
      continue;
    }

    if (type === 'updateClass') {
      const target = resolveNodeOrCreate(rawOp.node !== undefined ? rawOp.node : rawOp.nodeId);
      if (!target) continue;
      const classes = Array.isArray(rawOp.classes)
        ? rawOp.classes
        : canonicalClassTokens(target, adapter).filter((c) => !(rawOp.removed || []).includes(c)).concat(rawOp.added || []);
      setAdapterAttr(adapter, target, 'class', classes.join(' '));
      styleChanged = true;
      appliedOps.push(type);
      continue;
    }

    if (type === 'updateStyle') {
      const target = resolveNodeOrCreate(rawOp.node !== undefined ? rawOp.node : rawOp.nodeId);
      if (target) {
        applyStyleOp(adapter, target, rawOp);
        styleChanged = true;
        appliedOps.push(type);
      }
      continue;
    }

    if (type === 'insertBefore' || type === 'insert' || type === 'appendChild' || type === 'append') {
      const parentRef = rawOp.parent !== undefined ? rawOp.parent : rawOp.parentId;
      const parent = parentRef !== undefined && parentRef !== null ? (resolveAnchor(parentRef) || rootNode) : rootNode;
      const child = resolveNodeOrCreate(rawOp.domNode || rawOp.node);
      const before = rawOp.before ? (resolveAnchor(rawOp.before) || null) : null;
      if (!child || !parent || child === parent) continue;
      if (!insertChildAt(parent, child, before)) continue;
      structureChanged = true;
      appliedOps.push('insertBefore');
      continue;
    }

    if (type === 'moveBefore' || type === 'move') {
      const parentRef = rawOp.parent !== undefined ? rawOp.parent : rawOp.parentId;
      const parent = parentRef !== undefined && parentRef !== null ? (resolveAnchor(parentRef) || rootNode) : rootNode;
      const child = resolveNodeOrCreate(rawOp.node);
      const before = rawOp.before ? (resolveAnchor(rawOp.before) || null) : null;
      if (!child || !parent || child === parent) continue;
      if (!insertChildAt(parent, child, before)) continue;
      structureChanged = true;
      appliedOps.push('moveBefore');
      continue;
    }

    if (type === 'remove') {
      const target = resolveOld(rawOp.node !== undefined ? rawOp.node : rawOp.nodeId);
      if (!target) continue;
      const parent = findInLiveTree(target);
      if (!parent) continue;
      adapter.removeChild(parent, target);
      try { target.parentNode = null; target.parentElement = null; } catch { /* read-only on host */ }
      if (roundIdToReal.get(rawOp.nodeId) === target) roundIdToReal.delete(rawOp.nodeId);
      structureChanged = true;
      appliedOps.push('remove');
      continue;
    }

    if (type === 'replaceNode' || type === 'replace') {
      const parentRef = rawOp.parent !== undefined ? rawOp.parent : rawOp.parentId;
      const oldChild = resolveOld(rawOp.oldNode !== undefined ? rawOp.oldNode : rawOp.oldNodeId);
      let parent = parentRef !== undefined && parentRef !== null ? resolveAnchor(parentRef) : null;
      if (oldChild && (!parent || !getKids(parent).includes(oldChild))) {
        parent = oldChild.parentNode || findInLiveTree(oldChild) || parent;
      }
      if (!parent) parent = rootNode;
      const newChild = resolveNodeOrCreate(rawOp.domNode || rawOp.node);
      if (parent && newChild && newChild !== parent && !isAncestorOf(newChild, parent)) {
        if (oldChild && getKids(parent).includes(oldChild)) {
          insertChildAt(parent, newChild, oldChild);
          adapter.removeChild(parent, oldChild);
          try { oldChild.parentNode = null; oldChild.parentElement = null; } catch { /* ignore */ }
        } else {
          insertChildAt(parent, newChild, null);
        }
        structureChanged = true;
        appliedOps.push('replaceNode');
      }
      continue;
    }
  }

  return {
    applied: true,
    needsFallback: false,
    structureChanged,
    textChanged,
    styleChanged,
    appliedOps,
  };
}

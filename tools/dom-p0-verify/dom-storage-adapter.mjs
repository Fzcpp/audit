// Host adapter giving real DOM Elements the UINode-shaped fields (`_children`, `parentElement`,
// `parentNode`, `attrs`, `_classes`, `_id`, `_text`, `style._values`) that src/dom-bridge/*
// expects, backed by live DOM storage (no cached copy):
//  - `_children` is a live Proxy array whose `push`/`splice`/indexed reads/iterators go
//    straight to `element.childNodes` (so `linkChildDirect`/`unlinkChildDirect` mutate DOM)
//  - `attrs` is a Proxy to `getAttribute`/`setAttribute`/`removeAttribute`
//  - `_classes` is a Set-API proxy over `element.classList`
//  - `_id` reads/writes the `id` attribute
//  - `style._values` reads/writes `element.style`
//  - `_listeners` is an own Map (non-enumerable) used by events.mjs add/remove/dispatch
//
// Used ONLY by armMode='bridge-over-dom-adapter' (runs inside Chromium).

import { createGuardedClassList } from '../../src/dom-bridge/value-guards.mjs';

export function createDomStorageAdapter(deps = {}) {
  const win = deps.window || window;
  const doc = deps.document || document;
  const cache = new WeakMap();

  function wrap(domNode) {
    if (!domNode) return null;
    if (domNode.__isDomStorageAdapter) return domNode;
    if (domNode.__domBridgeWrapper) return domNode.__domBridgeWrapper;
    if (cache.has(domNode)) return cache.get(domNode);
    if (domNode.nodeType !== 1 && domNode.nodeType !== 3 && domNode.nodeType !== 8) return wrapAsGeneric(domNode);
    return wrapAsGeneric(domNode);
  }

  function wrapAsGeneric(domNode) {
    const cacheHit = cache.get(domNode);
    if (cacheHit) return cacheHit;
    const isText = domNode.nodeType === 3;
    const isComment = domNode.nodeType === 8;

    let classBatchDepth = 0;
    let batchShadowSet = null;
    const readCurSet = () => new Set(Array.from(domNode.classList || []).map(String));
    const activeSet = () => (classBatchDepth > 0 && batchShadowSet ? batchShadowSet : readCurSet());
    const flushClassBatch = () => {
      if (!domNode.classList || !batchShadowSet) return;
      const curDom = readCurSet();
      const target = batchShadowSet;
      const toRemove = Array.from(curDom).filter((c) => !target.has(c));
      const toAdd = Array.from(target).filter((c) => !curDom.has(c));
      if (toRemove.length) domNode.classList.remove(...toRemove);
      if (toAdd.length) domNode.classList.add(...toAdd);
    };
    const classSetProxy = new Proxy(new Set(), {
      get(_t, prop) {
        if (prop === 'size') return activeSet().size;
        if (prop === 'has') return (v) => activeSet().has(String(v));
        if (prop === 'add') return (...vals) => {
          if (classBatchDepth > 0 && batchShadowSet) {
            for (const v of vals) batchShadowSet.add(String(v));
          } else if (domNode.classList) {
            domNode.classList.add(...vals.map(String));
          }
          return classSetProxy;
        };
        if (prop === 'delete') return (v) => {
          if (classBatchDepth > 0 && batchShadowSet) {
            const had = batchShadowSet.has(String(v));
            batchShadowSet.delete(String(v));
            return had;
          }
          if (!domNode.classList) return false;
          const had = domNode.classList.contains(String(v));
          domNode.classList.remove(String(v));
          return had;
        };
        if (prop === 'clear') return () => {
          if (classBatchDepth > 0 && batchShadowSet) { batchShadowSet.clear(); return; }
          if (domNode.classList && domNode.classList.length) domNode.removeAttribute('class');
        };
        if (prop === Symbol.iterator || prop === 'values' || prop === 'keys') {
          return () => Array.from(activeSet())[Symbol.iterator]();
        }
        if (prop === 'entries') return () => Array.from(activeSet()).map((x) => [x, x])[Symbol.iterator]();
        if (prop === 'forEach') return (fn) => { for (const x of activeSet()) fn(x, x, classSetProxy); };
        return undefined;
      },
    });

    const attrsProxy = new Proxy(Object.create(null), {
      get(_t, prop) {
        if (typeof prop !== 'string' || isText || isComment) return undefined;
        const v = domNode.getAttribute(prop);
        return v === null ? undefined : v;
      },
      set(_t, prop, value) {
        if (typeof prop === 'string' && !isText && !isComment) {
          domNode.setAttribute(prop, String(value));
          if (prop === 'style') styleBag = parseSimpleStyle(String(value));
        }
        return true;
      },
      deleteProperty(_t, prop) {
        if (typeof prop === 'string' && !isText && !isComment) domNode.removeAttribute(prop);
        return true;
      },
      has(_t, prop) {
        return typeof prop === 'string' && !isText && !isComment && domNode.hasAttribute(prop);
      },
      ownKeys() {
        return isText || isComment ? [] : domNode.getAttributeNames().filter((k) => k !== 'id' && k !== 'class');
      },
      getOwnPropertyDescriptor(_t, prop) {
        if (typeof prop !== 'string' || isText || isComment) return undefined;
        if (prop === 'id' || prop === 'class' || !domNode.hasAttribute(prop)) return undefined;
        return { enumerable: true, configurable: true, writable: true, value: domNode.getAttribute(prop) };
      },
    });

    let styleBag = parseSimpleStyle(isText || isComment ? '' : (domNode.getAttribute('style') || ''));

    const w = {
      __isDomStorageAdapter: true,
      __domNode: domNode,
      nodeType: domNode.nodeType,
      tagName: isText ? '#TEXT' : (isComment ? '#COMMENT' : String(domNode.tagName)),
      namespaceURI: domNode.namespaceURI || 'http://www.w3.org/1999/xhtml',
      attrs: attrsProxy,
      _classes: classSetProxy,
      style: { node: null, _values: {} },
      data: {},
      _guardCtx: { useNativeDomMethods: false, deferDomEffectsToBridge: true },
      _computed: null,
    };
    w.style.node = w;
    if (!Object.prototype.hasOwnProperty.call(domNode, '_listeners')) {
      try {
        Object.defineProperty(domNode, '_listeners', { value: new Map(), writable: true, configurable: true, enumerable: false });
      } catch { /* fallback */ }
    }
    Object.defineProperty(w, '_listeners', {
      get() {
        return domNode._listeners;
      },
    });

    Object.defineProperties(w, {
      parentElement: {
        configurable: true,
        get() {
          const p = domNode.parentElement;
          return p ? wrap(p) : null;
        },
        set() {},
      },
      parentNode: {
        configurable: true,
        get() {
          const p = domNode.parentNode;
          return (p && p.nodeType !== 9) ? wrap(p) : null;
        },
        set() {},
      },
      _children: {
        configurable: true,
        get() { return makeLiveChildArray(domNode, wrap, unwrap); },
      },
      _id: {
        configurable: true,
        get() { return isText || isComment ? '' : (domNode.getAttribute('id') || ''); },
        set(v) {
          if (isText || isComment) return;
          const s = String(v);
          if (s === '') domNode.removeAttribute('id');
          else domNode.setAttribute('id', s);
        },
      },
      _text: {
        configurable: true,
        get() { return isText || isComment ? String(domNode.nodeValue || '') : ''; },
        set(v) { if (isText || isComment) domNode.nodeValue = String(v); },
      },
      textContent: {
        configurable: true,
        get() { return domNode.textContent; },
        set(v) { domNode.textContent = v == null ? '' : String(v); },
      },
      className: {
        configurable: true,
        get() { return isText || isComment ? '' : (domNode.getAttribute('class') || ''); },
        set(v) { if (!isText && !isComment) domNode.setAttribute('class', String(v)); },
      },
      classList: {
        configurable: true,
        get() { return domNode.classList; },
      },
      hidden: {
        configurable: true,
        get() { return !isText && domNode.hasAttribute('hidden'); },
        set(v) {
          if (isText || isComment) return;
          if (v) domNode.setAttribute('hidden', '');
          else domNode.removeAttribute('hidden');
        },
      },
      type: {
        configurable: true,
        get() { return isText || domNode.tagName !== 'INPUT' ? '' : (domNode.getAttribute('type') || 'text'); },
        set(v) { if (!isText && !isComment) domNode.setAttribute('type', String(v)); },
      },
      disabled: {
        configurable: true,
        get() { return !isText && !isComment && domNode.hasAttribute('disabled'); },
        set(v) {
          if (isText || isComment) return;
          if (v) domNode.setAttribute('disabled', '');
          else domNode.removeAttribute('disabled');
        },
      },
      checked: {
        configurable: true,
        get() { return !isText && 'checked' in domNode ? !!domNode.checked : false; },
        set(v) { if (!isText && 'checked' in domNode) domNode.checked = !!v; },
      },
      value: {
        configurable: true,
        get() { return !isText && 'value' in domNode ? String(domNode.value) : ''; },
        set(v) { if (!isText && 'value' in domNode) domNode.value = String(v); },
      },
      src: {
        configurable: true,
        get() { return isText || isComment ? '' : (domNode.getAttribute('src') || ''); },
        set(v) { if (!isText && !isComment) domNode.setAttribute('src', String(v)); },
      },
    });

    w.setAttribute = (name, value) => {
      if (isText || isComment) return;
      domNode.setAttribute(String(name), String(value));
      if (String(name).toLowerCase() === 'style') w.style._values = { ...parseSimpleStyle(value) };
    };
    w.removeAttribute = (name) => { if (!isText && !isComment) domNode.removeAttribute(String(name)); };
    w.getAttribute = (name) => (isText || isComment ? null : domNode.getAttribute(String(name)));
    w.hasAttribute = (name) => (!isText && !isComment && domNode.hasAttribute(String(name)));
    w.getAttributeNames = () => (isText || isComment ? [] : domNode.getAttributeNames().slice());
    w.toggleAttribute = (name, force) => domNode.toggleAttribute(String(name), force);
    w.appendChild = (child) => {
      const cd = unwrap(child);
      if (cd) domNode.appendChild(cd);
      return child;
    };
    w.insertBefore = (child, ref) => {
      const cd = unwrap(child);
      const rd = ref ? unwrap(ref) : null;
      if (cd) domNode.insertBefore(cd, rd || null);
      return child;
    };
    w.removeChild = (child) => {
      const cd = unwrap(child);
      if (cd && cd.parentNode === domNode) domNode.removeChild(cd);
      return child;
    };
    w.querySelector = (sel) => {
      if (isText || isComment) return null;
      const f = domNode.querySelector(sel);
      return f ? wrap(f) : null;
    };
    w.querySelectorAll = (sel) => (isText || isComment ? [] : Array.from(domNode.querySelectorAll(sel)).map(wrap));
    w.matches = (sel) => (!isText && !isComment && domNode.matches(sel));
    w.contains = (other) => domNode.contains(unwrap(other));
    w.getBoundingClientRect = () => domNode.getBoundingClientRect();
    w.__runClassBatch = (fn) => {
      classBatchDepth += 1;
      if (classBatchDepth === 1) batchShadowSet = readCurSet();
      try { return fn(); } finally {
        classBatchDepth -= 1;
        if (classBatchDepth === 0) { flushClassBatch(); batchShadowSet = null; }
      }
    };
    w.markDirty = () => {};
    w.markDirtyAggregate = () => {};
    w.invalidateComputed = () => { w._computed = null; };
    w.addEventListener = (type, fn, opts) => domNode.addEventListener(type, fn, opts);
    w.removeEventListener = (type, fn, opts) => domNode.removeEventListener(type, fn, opts);

    cache.set(domNode, w);
    try {
      Object.defineProperty(domNode, '__domBridgeWrapper', { value: w, configurable: true, enumerable: false });
    } catch { /* non-extensible */ }
    return w;
  }

  function unwrap(node) {
    if (!node) return null;
    if (node.__isDomStorageAdapter) return node.__domNode;
    return node;
  }

  return { wrap, unwrap, document: doc, window: win };
}

function makeLiveChildArray(domNode, wrapFn, unwrapFn) {
  const t = [];
  return new Proxy(t, {
    get(_target, prop) {
      const live = Array.from(domNode.childNodes);
      if (prop === 'length') return live.length;
      if (prop === Symbol.iterator) return () => live.map((n) => wrapFn(n))[Symbol.iterator]();
      if (prop === 'slice') return (a, b) => live.slice(a, b).map(wrapFn);
      if (prop === 'map') return (fn) => live.map(wrapFn).map(fn);
      if (prop === 'filter') return (fn) => live.map(wrapFn).filter(fn);
      if (prop === 'indexOf') return (n) => live.indexOf(unwrapFn(n));
      if (prop === 'includes') return (n) => live.includes(unwrapFn(n));
      if (prop === 'push') return (...items) => {
        for (const it of items) {
          const d = unwrapFn(it);
          if (d) domNode.appendChild(d);
        }
        return Array.from(domNode.childNodes).length;
      };
      if (prop === 'splice') return (start, deleteCount, ...items) => {
        const cur = Array.from(domNode.childNodes);
        const len = cur.length;
        const s = start < 0 ? Math.max(len + start, 0) : Math.min(start, len);
        const dc = deleteCount === undefined ? len - s : Math.max(0, Math.min(deleteCount, len - s));
        const removed = cur.slice(s, s + dc);
        const refAfter = cur[s + dc] || null;
        for (const d of removed) {
          if (d.parentNode === domNode) domNode.removeChild(d);
        }
        for (const it of items) {
          const d = unwrapFn(it);
          if (d) domNode.insertBefore(d, refAfter);
        }
        return removed.map(wrapFn);
      };
      if (typeof prop === 'string' && /^\d+$/.test(prop)) {
        const i = Number(prop);
        return i < live.length ? wrapFn(live[i]) : undefined;
      }
      const mapped = live.map(wrapFn);
      const v = mapped[prop];
      return typeof v === 'function' ? v.bind(mapped) : v;
    },
  });
}


function parseSimpleStyle(text) {
  const out = {};
  for (const part of String(text || '').split(';')) {
    const i = part.indexOf(':');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k && v) {
      const camel = k.startsWith('--') ? k : k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      out[camel] = v;
    }
  }
  return out;
}


function toKebab(s) {
  return String(s).startsWith('--') ? String(s) : String(s).replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
}

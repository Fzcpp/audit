import assert from 'node:assert/strict';
import { parseHtml, tokenizeHtml } from '../../src/reconcile/skeleton.mjs';
import {
  createDomAdapter,
  canonicalRootSnapshot,
  canonicalTreeFromParseRoot,
  treesDeepEqual,
} from '../../src/fragment-pipeline/dom-adapter.mjs';

export function createTestDom() {
  return createDomAdapter();
}

export function normalizeVNode(n) {
  if (n.type === 'text') return { type: 'text', text: n.text };
  return {
    type: 'element',
    tag: n.tag,
    attrs: n.attrs || {},
    classes: n.classes || [],
    style: n.style || {},
    children: (n.children || []).map(normalizeVNode),
  };
}

export function referenceTreeOf(html) {
  return {
    type: 'root',
    tag: '#root',
    children: parseHtml(html).children.map(normalizeVNode),
  };
}

export function assertDomMatchesHtml(adapter, rootNode, html, message) {
  assert.deepEqual(adapter.snapshot(rootNode), referenceTreeOf(html), message || `DOM mismatch for ${html.slice(0, 80)}`);
}

// Locate a node by extractFragmentSkeleton `path` syntax (`${parentPath}/${tag}[${childIndex}]`,
// where childIndex is the 0-based index in parent.children). Root of path is host rootNode.
export function nodeByPath(rootNode, path) {
  if (!rootNode || typeof path !== 'string') return null;
  const segs = path.split('/').filter(Boolean);
  let cur = rootNode;
  for (const seg of segs) {
    const m = seg.match(/^(.+)\[(\d+)\]$/);
    if (!m) return null;
    const idx = Number(m[2]);
    const kids = cur._children || [];
    cur = kids[idx] || null;
    if (!cur) return null;
  }
  return cur;
}

// Strict pure-interface adapter: attributes live ONLY in a private WeakMap (never on node.attrs /
// node.attributes), no snapshot(), no attributesOf(). Nodes only expose { nodeType, tagName, parentNode }.
export function createWeakMapAttrAdapter() {
  const attrStore = new WeakMap();
  const kidsStore = new WeakMap();

  const getAttrs = (node) => {
    let m = attrStore.get(node);
    if (!m) {
      m = new Map();
      attrStore.set(node, m);
    }
    return m;
  };
  const getKids = (node) => {
    if (!node || node.nodeType === 3) return [];
    let arr = kidsStore.get(node);
    if (!arr) {
      arr = [];
      kidsStore.set(node, arr);
    }
    return arr;
  };
  const makeEl = (tag) => {
    const n = { nodeType: 1, tagName: String(tag).toUpperCase(), parentNode: null };
    getKids(n);
    getAttrs(n);
    return n;
  };
  const makeText = (t) => {
    const n = { nodeType: 3, tagName: '#TEXT', textVal: String(t), parentNode: null };
    Object.defineProperty(n, 'textContent', {
      get() { return this.textVal; },
      set(v) { this.textVal = String(v == null ? '' : v); },
      configurable: true,
    });
    return n;
  };
  const detach = (child) => {
    if (child.parentNode) {
      const pk = getKids(child.parentNode);
      const idx = pk.indexOf(child);
      if (idx !== -1) pk.splice(idx, 1);
    }
    child.parentNode = null;
  };

  const adapter = {
    createElement: (tag) => makeEl(tag),
    createTextNode: (t) => makeText(t),
    isTextNode: (n) => Boolean(n && n.nodeType === 3),
    childrenOf: (n) => getKids(n),
    getText: (n) => {
      if (!n) return '';
      if (n.nodeType === 3) return n.textVal;
      return getKids(n).map((c) => adapter.getText(c)).join('');
    },
    setText: (target, value) => {
      const v = String(value == null ? '' : value);
      if (target.nodeType === 3) {
        if (target.textVal === v) return { changed: false, domWrites: 0 };
        target.textVal = v;
        return { changed: true, domWrites: 1 };
      }
      for (const c of getKids(target).slice()) adapter.removeChild(target, c);
      if (v !== '') adapter.insertBefore(target, makeText(v), null);
      return { changed: true, domWrites: 1 };
    },
    insertBefore: (parent, child, before) => {
      detach(child);
      const ks = getKids(parent);
      const idx = before ? ks.indexOf(before) : -1;
      if (idx < 0) ks.push(child); else ks.splice(idx, 0, child);
      child.parentNode = parent;
      return true;
    },
    removeChild: (parent, child) => { detach(child); return true; },
    getAttribute: (node, name) => {
      if (!node || node.nodeType === 3) return null;
      const map = attrStore.get(node);
      const v = map && map.get(String(name).toLowerCase());
      return v === undefined ? null : v;
    },
    setAttribute: (node, name, value) => {
      const k = String(name).toLowerCase();
      const map = getAttrs(node);
      const prev = map.get(k);
      map.set(k, String(value == null ? '' : value));
      return { changed: prev !== String(value == null ? '' : value) };
    },
    removeAttribute: (node, name) => {
      const k = String(name).toLowerCase();
      const map = getAttrs(node);
      const had = map.has(k);
      map.delete(k);
      return { changed: had };
    },
    setInnerHTML: (rootNode, html) => {
      const source = String(html == null ? '' : html);
      const parsed = parseHtml(source);
      const openTokens = tokenizeHtml(source, { interpolate: false, flags: {} }).filter((t) => t && t.type === 'open');
      let cursor = 0;
      const takeOpen = (tag) => {
        for (let i = cursor; i < openTokens.length; i += 1) {
          if (openTokens[i].tag === tag) {
            const t = openTokens[i];
            cursor = i + 1;
            return t;
          }
        }
        return null;
      };
      for (const old of getKids(rootNode).slice()) adapter.removeChild(rootNode, old);
      const build = (vn) => {
        if (vn.type === 'text') return makeText(vn.text);
        const el = makeEl(vn.tag);
        const tok = takeOpen(vn.tag);
        for (const [k, v] of Object.entries(vn.attrs || {})) adapter.setAttribute(el, k, v);
        if (tok && Array.isArray(tok.attrs)) {
          for (const a of tok.attrs) {
            if (!a || !a.nameLower) continue;
            if (a.nameLower === 'class') adapter.setAttribute(el, 'class', a.hasValue ? a.value : '');
            else if (a.nameLower === 'style') adapter.setAttribute(el, 'style', a.hasValue ? a.value : '');
          }
        }
        for (const c of vn.children || []) adapter.insertBefore(el, build(c), null);
        return el;
      };
      for (const vn of parsed.children || []) adapter.insertBefore(rootNode, build(vn), null);
      return { ok: true };
    },
  };
  return adapter;
}

// Canonical deep-equality check between a WeakMap-interface adapter's live DOM and parseHtml(html).
// Probes every attribute name in targetHtml plus extraProbeNames so leftover unknown attributes fail.
export function assertWeakDomMatchesHtml(adapter, rootNode, html, extraProbeNames = [], message) {
  const target = parseHtml(html);
  const targetAttrs = new Set(extraProbeNames);
  const visit = (n) => {
    if (!n || n.type !== 'element') return;
    for (const k of Object.keys(n.attrs || {})) targetAttrs.add(k);
    for (const c of n.children || []) visit(c);
  };
  for (const c of target.children || []) visit(c);
  const hints = { get: () => Array.from(targetAttrs).sort() };
  const liveCanon = canonicalRootSnapshot(rootNode, adapter, hints);
  const targetCanon = { type: 'root', tag: '#root', children: canonicalTreeFromParseRoot(target) };
  if (!treesDeepEqual(liveCanon, targetCanon)) {
    assert.fail(message || `WeakMap DOM differs from parseHtml(${html}): live=${JSON.stringify(liveCanon)} target=${JSON.stringify(targetCanon)}`);
  }
}

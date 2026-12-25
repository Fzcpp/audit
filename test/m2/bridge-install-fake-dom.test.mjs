import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { buildM2InitScript } from '../../tools/m2/bundle.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');

// Minimal but faithful fake DOM for the bridge installer. The parts that
// matter for the M265 P1-1 regression are modeled on the REAL browser
// contracts the adapter/internals rely on:
//   - Element.prototype.setAttribute/removeAttribute/getAttribute/
//     getAttributeNames (ordered attr list, case preserved);
//   - classList backed by the 'class' ATTRIBUTE (like the real DOM):
//     reading classList tokenizes the attribute, mutating classList
//     rewrites the attribute, and setAttribute('class', v) updates what
//     classList reads back;
//   - className getter/setter reflecting the 'class' attribute;
//   - dataset on HTMLElement.prototype backed by data-* attributes.
// document.documentElement is null to reproduce the Playwright
// addInitScript document-start environment exactly.
class FakeClassList {
  constructor(el) {
    this._el = el;
  }
  _tokens() {
    const raw = this._el._attrs.get('class') || '';
    return raw.split(/\s+/).filter(Boolean);
  }
  _write(tokens) {
    if (tokens.length) this._el._attrs.set('class', tokens.join(' '));
    else this._el._attrs.delete('class');
  }
  add(...toks) {
    const set = new Set(this._tokens());
    for (const t of toks) set.add(String(t));
    this._write(Array.from(set));
  }
  remove(...toks) {
    const set = new Set(this._tokens());
    for (const t of toks) set.delete(String(t));
    this._write(Array.from(set));
  }
  contains(tok) {
    return this._tokens().includes(String(tok));
  }
  toggle(tok, force) {
    const tokStr = String(tok);
    const has = this.contains(tokStr);
    const on = force === undefined ? !has : !!force;
    if (on === has) return on;
    if (on) this.add(tokStr);
    else this.remove(tokStr);
    return on;
  }
  replace(oldTok, newTok) {
    if (!this.contains(oldTok)) return false;
    this.remove(String(oldTok));
    this.add(String(newTok));
    return true;
  }
  item(i) {
    return this._tokens()[i] ?? null;
  }
  get length() {
    return this._tokens().length;
  }
  get value() {
    return this._el._attrs.get('class') || '';
  }
  set value(v) {
    if (v == null || v === '') this._el._attrs.delete('class');
    else this._el._attrs.set('class', String(v));
  }
  toString() {
    return this.value;
  }
  [Symbol.iterator]() {
    return this._tokens()[Symbol.iterator]();
  }
}

class FakeElement {
  constructor(tagName, nodeType = 1) {
    this.tagName = String(tagName).toUpperCase();
    this.nodeType = nodeType;
    this.namespaceURI = 'http://www.w3.org/1999/xhtml';
    this._attrs = new Map();
    this._innerHTML = '';
    this.childNodes = [];
    this.style = makeFakeCssStyle(this);
    this._proto = null; // set by factory below
  }
  getAttribute(name) {
    const key = String(name);
    return this._attrs.has(key) ? this._attrs.get(key) : null;
  }
  setAttribute(name, value) {
    this._attrs.set(String(name), String(value));
  }
  removeAttribute(name) {
    this._attrs.delete(String(name));
  }
  getAttributeNames() {
    return Array.from(this._attrs.keys());
  }
  hasAttribute(name) {
    return this._attrs.has(String(name));
  }
  toggleAttribute(name, force) {
    const key = String(name);
    const has = this._attrs.has(key);
    const on = force === undefined ? !has : !!force;
    if (on) this._attrs.set(key, '');
    else this._attrs.delete(key);
    return on;
  }
  get classList() {
    if (!this._classList) this._classList = new FakeClassList(this);
    return this._classList;
  }
  get className() {
    const v = this._attrs.get('class');
    return v === undefined ? '' : v;
  }
  set className(v) {
    if (v == null || v === '') this._attrs.delete('class');
    else this._attrs.set('class', String(v));
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    this.childNodes.push(child);
    child.parentNode = this;
    child.parentElement = this.nodeType === 1 ? this : child.parentElement;
    return child;
  }
  insertBefore(child, ref) {
    if (child.parentNode) child.parentNode.removeChild(child);
    const i = ref ? this.childNodes.indexOf(ref) : -1;
    if (i < 0) this.childNodes.push(child);
    else this.childNodes.splice(i, 0, child);
    child.parentNode = this;
    child.parentElement = this.nodeType === 1 ? this : child.parentElement;
    return child;
  }
  removeChild(child) {
    const i = this.childNodes.indexOf(child);
    if (i >= 0) this.childNodes.splice(i, 1);
    if (child.parentNode === this) { child.parentNode = null; child.parentElement = null; }
    return child;
  }
  get firstChild() { return this.childNodes[0] || null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
  get nextSibling() {
    const p = this.parentNode;
    if (!p) return null;
    const i = p.childNodes.indexOf(this);
    return i >= 0 ? (p.childNodes[i + 1] || null) : null;
  }
  get previousSibling() {
    const p = this.parentNode;
    if (!p) return null;
    const i = p.childNodes.indexOf(this);
    return i > 0 ? p.childNodes[i - 1] : null;
  }
  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(v) {
    this._innerHTML = v == null ? '' : String(v);
    // Tiny HTML subset parser (tags, attrs, text) so the native arm
    // and the bridge arm build the same child tree. Not a general
    // parser: test fixtures use well-nested simple markup only.
    for (const c of this.childNodes) { c.parentNode = null; c.parentElement = null; }
    this.childNodes = [];
    if (!this._innerHTML) return;
    const VOID = new Set(['img', 'br', 'hr', 'input', 'meta', 'link']);
    const stack = [this];
    const re = /<[^>]+>|[^<]+/g;
    let m;
    while ((m = re.exec(this._innerHTML)) !== null) {
      const tok = m[0];
      const top = stack[stack.length - 1];
      if (tok.startsWith('</')) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      if (tok.startsWith('<')) {
        const inner = tok.slice(1, -1).trim();
        const selfClose = inner.endsWith('/');
        const tagMatch = inner.match(/^([a-zA-Z][a-zA-Z0-9-]*)/);
        if (!tagMatch) continue;
        const tag = tagMatch[1];
        const el = new FakeElement(tag, 1);
        el.parentNode = top;
        el.parentElement = top;
        for (const am of inner.matchAll(/([a-zA-Z-]+)(?:="([^"]*)")?/g)) {
          if (am[1].toLowerCase() === tag.toLowerCase()) continue;
          el._attrs.set(am[1], am[2] === undefined ? '' : am[2]);
        }
        top.childNodes.push(el);
        if (!selfClose && !VOID.has(tag.toLowerCase())) stack.push(el);
        continue;
      }
      const node = new FakeElement('#text', 3);
      node.nodeValue = tok;
      node.parentNode = top;
      node.parentElement = top;
      top.childNodes.push(node);
    }
  }
  get textContent() {
    if (this.nodeType === 3 || this.nodeType === 8) return String(this.nodeValue || '');
    return (this.childNodes || []).map((c) => c.textContent || '').join('');
  }
  set textContent(v) {
    if (this.nodeType === 3 || this.nodeType === 8) { this.nodeValue = String(v == null ? '' : v); return; }
    for (const c of this.childNodes) { c.parentNode = null; c.parentElement = null; }
    this.childNodes = [];
    this._innerHTML = '';
    const t = v == null ? '' : String(v);
    if (t) {
      const node = new FakeElement('#text', 3);
      node.nodeValue = t;
      node.parentNode = this;
      node.parentElement = this;
      this.childNodes.push(node);
    }
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
  matches() {
    return false;
  }
}

// CSSOM-faithful fake style: the style ATTRIBUTE is the source of
// truth (like a real element). setProperty/removeProperty mutate the
// attribute through host reserialization: rgb() colors expand to
// rgb(r, g, b), declarations are re-emitted sorted with trailing
// ';' — exactly the browser behavior that made the bridge arm's
// attribute text diverge from the native arm in M265 run5. Values
// set through the attribute itself stay byte-verbatim. The adapter
// reads style._values on the WRAPPER (a plain bag), never this
// object, so modeling _values here as a parse of the attribute is
// only used by installer internals that touch the real element.
function makeFakeCssStyle(el) {
  const parse = (text) => {
    const out = {};
    for (const part of String(text || '').split(';')) {
      const i = part.indexOf(':');
      if (i < 0) continue;
      const k = part.slice(0, i).trim();
      const v = part.slice(i + 1).trim();
      if (k && v) out[k] = v;
    }
    return out;
  };
  const reserialize = (decls) => Object.keys(decls).sort()
    .map((k) => {
      let v = String(decls[k]);
      const m = v.match(/^#([0-9a-f]{6})$/i);
      if (m) {
        const n = parseInt(m[1], 16);
        v = `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
      }
      return `${k}: ${v};`;
    })
    .join(' ');
  const style = {
    get _values() { return parse(el._attrs.get('style') || ''); },
    set _values(v) {
      const text = reserialize(v || {});
      if (text) el._attrs.set('style', text);
      else el._attrs.delete('style');
    },
    setProperty(k, v) {
      const decls = parse(el._attrs.get('style') || '');
      decls[String(k)] = String(v);
      el._attrs.set('style', reserialize(decls));
    },
    getPropertyValue(k) {
      return parse(el._attrs.get('style') || '')[String(k)] || '';
    },
    removeProperty(k) {
      const decls = parse(el._attrs.get('style') || '');
      delete decls[String(k)];
      const text = reserialize(decls);
      if (text) el._attrs.set('style', text);
      else el._attrs.delete('style');
      return '';
    },
    get cssText() { return el._attrs.get('style') || ''; },
    set cssText(v) {
      if (v == null || v === '') el._attrs.delete('style');
      else el._attrs.set('style', reserialize(parse(String(v))));
    },
  };
  return style;
}

function makeFakeWindow() {
  class FakeHTMLElement extends FakeElement {}
  Object.defineProperty(FakeHTMLElement.prototype, 'dataset', {
    configurable: true,
    enumerable: true,
    get() {
      const el = this;
      return new Proxy(Object.create(null), {
        get(_t, prop) {
          if (typeof prop !== 'string') return undefined;
          const key = 'data-' + prop.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
          return el._attrs.has(key) ? el._attrs.get(key) : undefined;
        },
        set(_t, prop, value) {
          const key = 'data-' + String(prop).replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
          el._attrs.set(key, String(value));
          return true;
        },
        deleteProperty(_t, prop) {
          const key = 'data-' + String(prop).replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
          el._attrs.delete(key);
          return true;
        },
        has(_t, prop) {
          const key = 'data-' + String(prop).replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
          return el._attrs.has(key);
        },
        ownKeys() {
          return Array.from(el._attrs.keys())
            .filter((k) => k.startsWith('data-'))
            .map((k) => k.slice(5).replace(/-([a-z])/g, (_m, c) => c.toUpperCase()));
        },
        getOwnPropertyDescriptor(_t, prop) {
          const key = 'data-' + String(prop).replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
          if (!el._attrs.has(key)) return undefined;
          return { enumerable: true, configurable: true, writable: true, value: el._attrs.get(key) };
        },
      });
    },
  });

  const document = {
    documentElement: null, // <-- the addInitScript document-start condition
    readyState: 'loading',
    createElement(tag) {
      const el = new FakeHTMLElement(tag);
      el.ownerDocument = document;
      return el;
    },
    createTextNode(text) {
      const node = new FakeElement('#text', 3);
      node.nodeValue = String(text);
      node.textContent = String(text);
      node.ownerDocument = document;
      return node;
    },
  };

  const win = {
    document,
    Element: FakeElement,
    HTMLElement: FakeHTMLElement,
    console,
    Promise,
    setTimeout,
    clearTimeout,
  };
  win.window = win;
  win.globalThis = win;
  return win;
}

// Run the FULL init script (bundle + tail) in a VM whose global IS the
// fake window, exactly as Playwright addInitScript would at
// document-start. Cross-realm note: vm contexts have their own
// intrinsics; vm.createContext(win) makes win the sandbox global so the
// bundle's `globalThis` references land on the fake window.
function runInitScriptInFakeWindow(win) {
  const ctx = vm.createContext(win);
  const src = buildM2InitScript(AUDIT_ROOT);
  vm.runInContext(src, ctx, { timeout: 30000 });
  return ctx;
}

test('P1-1 teeth: init script installs at document-start (documentElement=null) and produces stats', () => {
  const win = makeFakeWindow();
  assert.equal(win.document.documentElement, null, 'fixture must reproduce document-start');
  runInitScriptInFakeWindow(win);
  assert.equal(win.__m2BridgeInstalled, true, 'auto-install must run without documentElement');
  assert.equal(win.__m2InstallError, undefined, 'no install error expected');
  assert.ok(win.__m2BridgeStats && typeof win.__m2BridgeStats === 'object', 'bridgeStats must exist');
  assert.equal(typeof win.__m2InstallBridge, 'function');
});

test('P1-1 teeth: single setAttribute through the guarded path does not recurse and lands natively', () => {
  const win = makeFakeWindow();
  runInitScriptInFakeWindow(win);
  const el = win.document.createElement('div');

  // First call: changed. Pre-fix installer recursed to RangeError here
  // (setAttribute -> guard -> adapter attrs trap -> patched setAttribute).
  el.setAttribute('title', 'hello');
  assert.equal(el.getAttribute('title'), 'hello');
  assert.equal(win.__m2BridgeStats.setAttribute.calls, 1);
  assert.equal(win.__m2BridgeStats.setAttribute.changed, 1);

  // Same-value call: guard classifies sameValue, native value unchanged.
  el.setAttribute('title', 'hello');
  assert.equal(el.getAttribute('title'), 'hello');
  assert.equal(win.__m2BridgeStats.setAttribute.calls, 2);
  assert.equal(win.__m2BridgeStats.setAttribute.sameValue, 1);

  // Changed again (second sync/classList path that also blew up pre-fix).
  el.setAttribute('data-mode', 'battle');
  assert.equal(el.getAttribute('data-mode'), 'battle');

  // removeAttribute round-trip.
  el.removeAttribute('title');
  assert.equal(el.getAttribute('title'), null);
  el.removeAttribute('title');
  assert.equal(win.__m2BridgeStats.removeAttribute.calls, 2);
});

test('P1-1 teeth: classList facade, className and dataset writes land natively without recursion', () => {
  const win = makeFakeWindow();
  runInitScriptInFakeWindow(win);
  const el = win.document.createElement('div');

  el.classList.add('active');
  assert.equal(el.getAttribute('class'), 'active');
  assert.equal(el.classList.contains('active'), true);
  el.classList.add('ready');
  assert.equal(el.getAttribute('class'), 'active ready');
  el.classList.remove('active');
  assert.equal(el.getAttribute('class'), 'ready');
  assert.equal(el.classList.toggle('ready'), false);
  // Native classList.remove/toggle never deletes the attribute: it
  // rewrites it to ''. The bridge arm must match exactly.
  assert.equal(el.getAttribute('class'), '', 'removing the last class leaves class="" like native');

  // className setter routes through the guard and stays byte-identical.
  el.className = 'a  b';
  assert.equal(el.getAttribute('class'), 'a  b');
  assert.equal(el.className, 'a  b');
  el.className = 'a b';
  assert.equal(el.getAttribute('class'), 'a b');
  assert.equal(win.__m2BridgeStats.setAttribute.calls >= 2, true);

  // dataset: guarded proxy writes through to data-* attributes.
  const ds = el.dataset;
  ds.dragged = '1';
  assert.equal(el.getAttribute('data-dragged'), '1');
  assert.equal(el.dataset.dragged, '1');
  delete el.dataset.dragged;
  assert.equal(el.getAttribute('data-dragged'), null);
  assert.ok(win.__m2BridgeStats.datasetWrites >= 2, 'dataset writes counted');
});

test('P1-1 teeth (run3 regression): touchless managed elements never gain class="", touch-then-empty keeps class=""', () => {
  const win = makeFakeWindow();
  runInitScriptInFakeWindow(win);

  // Managed through a non-class attribute only: no class attribute on
  // the real element, and a later non-class write must NOT invent one.
  const el = win.document.createElement('div');
  el.setAttribute('title', 'x');
  assert.equal(el.getAttribute('class'), null, 'unrelated writes must not invent class=""');
  el.setAttribute('data-mode', 'battle');
  assert.equal(el.getAttribute('class'), null);

  // Guarded class path touched, then emptied: native classList.remove
  // leaves class="" (rewrites, never deletes) — bridge must match.
  el.classList.add('only');
  assert.equal(el.getAttribute('class'), 'only');
  el.classList.remove('only');
  assert.equal(el.getAttribute('class'), '', 'touch-then-empty must leave class="" like native');

  // removeAttribute('class') after a touch: native deletes the attribute.
  el.classList.add('again');
  el.removeAttribute('class');
  assert.equal(el.getAttribute('class'), null);

  // No-op classList calls on a classless element must NOT materialize
  // class="" (native DOMTokenList no-ops leave the attribute absent;
  // run4 residual — one invented class="" per game).
  const bare = win.document.createElement('div');
  bare.classList.remove('missing');
  assert.equal(bare.classList.toggle('missing', false), false);
  bare.classList.add();
  assert.equal(bare.getAttribute('class'), null, 'no-op classList writes must not invent class=""');
});

test('P1-1 teeth: repeated mixed writes keep stats consistent (no fallback storm)', () => {
  const win = makeFakeWindow();
  runInitScriptInFakeWindow(win);
  const el = win.document.createElement('section');
  for (let i = 0; i < 25; i += 1) {
    el.setAttribute('data-i', String(i));
    el.classList.add('c' + i);
    if (i % 2 === 0) el.dataset.step = String(i);
    el.setAttribute('class', 'c' + i);
  }
  assert.equal(el.getAttribute('data-i'), '24');
  assert.equal(el.getAttribute('class'), 'c24');
  assert.equal(el.dataset.step, '24');
  const s = win.__m2BridgeStats;
  assert.equal(s.setAttribute.calls, 50);
  assert.equal(s.setAttribute.changed + s.setAttribute.sameValue, s.setAttribute.calls);
});

// ---------------------------------------------------------------------------
// M281 teeth: style writeback (M265 run5 defects).
// The fake CSSOM above reserializes rgb() and reorders declarations
// exactly like Chromium, so any bridge path that still goes through
// el.style.setProperty — or that only mutates the wrapper bag —
// shows up here as attribute text diverging from the game's bytes.
// ---------------------------------------------------------------------------

test('M281 teeth: fresh innerHTML keeps --detail-rarity verbatim (no CSSOM reserialization)', () => {
  const win = makeFakeWindow();
  runInitScriptInFakeWindow(win);
  const host = win.document.createElement('div');

  host.innerHTML = '<div class="detail-hero" style="--detail-rarity:#8cb4d4"><span>骑士</span></div>';
  const hero = host.childNodes[0];
  assert.ok(hero, 'fresh hero element must exist');
  assert.equal(
    hero.getAttribute('style'),
    '--detail-rarity:#8cb4d4',
    'custom property must land byte-identically, not rgb()-expanded by CSSOM',
  );
});

test('M281 teeth: reconcile value change rewrites reused element style attribute', () => {
  const win = makeFakeWindow();
  runInitScriptInFakeWindow(win);
  const host = win.document.createElement('div');

  host.innerHTML = '<div class="detail-hero" style="--detail-rarity:#8cb4d4"><span>骑士</span></div>';
  const first = host.childNodes[0];
  assert.equal(first.getAttribute('style'), '--detail-rarity:#8cb4d4');

  const handledBefore = win.__m2BridgeStats.innerHTML.handled;
  host.innerHTML = '<div class="detail-hero" style="--detail-rarity:#e3344f"><span>法师</span></div>';
  assert.ok(win.__m2BridgeStats.innerHTML.handled > handledBefore, 'second write must go through the reconcile path');
  const second = host.childNodes[0];
  assert.equal(second, first, 'reconcile must REUSE the existing element, not rebuild it');
  assert.equal(second.getAttribute('style'), '--detail-rarity:#e3344f', 'reused element must receive the new custom-property value byte-identically');
  assert.equal(second.textContent.includes('法师'), true);
});

test('M281 teeth: multi-declaration style keeps game order and values', () => {
  const win = makeFakeWindow();
  runInitScriptInFakeWindow(win);
  const host = win.document.createElement('div');

  host.innerHTML = '<div style="opacity:0.5; --detail-rarity:#8cb4d4; color:#fff">x</div>';
  host.innerHTML = '<div style="opacity:0.5; --detail-rarity:#8cb4d4; color:#fff">y</div>';
  const el = host.childNodes[0];
  assert.ok(el, 'element must exist');
  assert.equal(
    el.getAttribute('style'),
    'opacity:0.5; --detail-rarity:#8cb4d4; color:#fff',
    'declaration order and values must match the native parser bytes',
  );
});

test('M281 teeth: setAttribute(style) stays byte-identical; game el.style.setProperty stays native', () => {
  const win = makeFakeWindow();
  runInitScriptInFakeWindow(win);

  const el = win.document.createElement('div');
  el.setAttribute('style', '--blade:#ffd15c');
  assert.equal(el.getAttribute('style'), '--blade:#ffd15c');

  // Game code styling through the real CSSOM is host-owned in both
  // arms: the installer must not patch el.style, so the fake CSSOM
  // reserializes (#ffd15c -> rgb(...)) exactly like Chromium would
  // on the native arm.
  el.style.setProperty('--blade', '#ffd15c');
  assert.equal(el.getAttribute('style'), '--blade: rgb(255, 209, 92);');
});

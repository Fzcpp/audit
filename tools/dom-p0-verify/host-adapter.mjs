// Host adapters used by the bridge arms (zero browser globals in pure-js mode).
//
// mode='memory'       : pure-JS host nodes (`UINode`-shaped fields `_children`, `attrs`,
//                       `_classes`, `_classAttr` (raw class attribute string, undefined =
//                       attribute absent), `_id`, `_text`, `style._values`,
//                       `parentElement`, `parentNode`, `namespaceURI`). Structure, text
//                       and innerHTML serialization come from this pure-JS tree model —
//                       NEVER from a browser DOM. InnerHTML string parsing uses a
//                       self-contained pure-JS HTML fragment parser for generic innerHTML
//                       fallback (with decodeHtmlEntities from src/reconcile/skeleton.mjs).
//                       Event listeners are NOT dispatched by the host — all dispatch
//                       goes through src/dom-bridge/events.mjs `dispatchEventW3C`.
//                       (Only synchronous default activation — checkbox toggle & label
//                       activation, which docs/05 §6.2.1 assigns to the host/input layer
//                       via `tree.js:4888-4964` — lives in the host layer, with the exact
//                       Chromium-verified activation model.)
//
// mode='dom-storage'  : backing store is a real Chromium DOM node (when running inside
//                       Chromium). Bridge guards/events/innerHTML bridge wrap it, and
//                       structure/geometry/serialization may delegate to that native
//                       DOM backing store. armMode='bridge-over-dom-adapter'.

import { linkChildDirect, unlinkChildDirect } from '../../src/dom-bridge/attach-subtree.mjs';
import {
  setAttributeGuarded,
  removeAttributeGuarded,
  createDataset,
  createGuardedClassList,
  parseClassTokens,
  setSrcGuarded,
} from '../../src/dom-bridge/value-guards.mjs';
import {
  addEventListenerW3C,
  removeEventListenerW3C,
  setOnEventHandler,
  dispatchEventW3C,
} from '../../src/dom-bridge/events.mjs';
import {
  makeInnerHTMLInterceptor,
  describeInnerHTMLInput,
  applyBridgeOpsDefault,
  coalesceSameFrameWrites,
} from '../../src/dom-bridge/innerhtml-bridge.mjs';
import { parseTemplate, decodeHtmlEntities, tokenizeHtml } from '../../src/reconcile/skeleton.mjs';
import { planReconcile } from '../../src/reconcile/reconcile.mjs';
import { createSyncReadGuard } from '../../src/event-geometry/sync-read-guard.mjs';
import {
  HTML_VOID_TAGS,
  serializeNodeOuter,
  serializeNodeInner,
  canonicalizeOuterHtml,
  canonicalStyleString,
} from './serializer.mjs';

const VOID_TAGS = HTML_VOID_TAGS;
const RC_TAGS = new Set(['script', 'style']);
const RAW_TEXT_CONTENT_TAGS = new Set(['script', 'style', 'textarea', 'title']);

// ---------------------------------------------------------------------------
// Pure-JS HTML fragment parser for the generic `innerHTML` fallback path.
// Uses src/reconcile/skeleton.mjs's tokenizer + decodeHtmlEntities, with pure-JS
// host DOM rules: NO script execution, comment nodes represented by nodeType 8.
// Scope: generic HTML fragments in normal flow (table foster-parenting and
// script/element `innerHTML` inert-script handling are documented boundary limits).

function createPureHtmlParser(host) {
  const P_CLOSERS = new Set(['address', 'article', 'aside', 'blockquote', 'div', 'dl', 'fieldset', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'ul']);

  function parseFragment(parentTagName, html) {
    const src = String(html == null ? '' : html).replace(/\r\n?/g, '\n');
    const contextTag = String(parentTagName || 'div').toLowerCase();
    const fragmentRoot = host.createElement('div');
    const stack = [{ tag: contextTag, el: fragmentRoot }];

    const topTag = () => stack[stack.length - 1].tag;
    const current = () => stack[stack.length - 1].el;
    const appendText = (text) => {
      if (!text) return;
      const cur = current();
      const last = cur._children[cur._children.length - 1];
      if (last && last.nodeType === 3) last._text += text;
      else host.appendChild(cur, host.createTextNode(text));
    };

    if (contextTag === 'template') {
      // handled generically here
    }

    const tokens = tokenizeHtml(src, { interpolate: false });
    const fosterParent = contextTag === 'table' || contextTag === 'tbody' || contextTag === 'thead' || contextTag === 'tfoot' || contextTag === 'tr';

    for (const tok of tokens) {
      if (tok.type === 'comment') {
        const c = {
          nodeType: 8,
          tagName: '#COMMENT',
          _text: tok.raw.slice(4, -3),
          _children: [],
          attrs: {},
          _classes: new Set(),
          parentElement: null,
          parentNode: null,
        };
        current()._children.push(c);
        c.parentElement = current();
        c.parentNode = current();
        continue;
      }
      if (tok.type === 'decl') continue;
      if (tok.type === 'text') {
        const decoded = decodeHtmlEntities(tok.text);
        if (fosterParent && stack.length === 1 && decoded.trim() !== '') {
          // simple foster parent into previous sibling position if present, else container
          appendText(decoded);
        } else {
          appendText(decoded);
        }
        continue;
      }
      if (tok.type === 'rawtext') {
        const tag = tok.tag;
        const text = tag === 'textarea' || tag === 'title' ? decodeHtmlEntities(tok.text) : tok.text;
        appendText(text);
        continue;
      }
      if (tok.type === 'open') {
        const tag = tok.tag;
        const curOpen = topTag();
        // HTML5 fragment context element parsing modes (inBody vs inTable vs inTableBody vs inRow).
        const inTableScope = ['table', 'tbody', 'thead', 'tfoot', 'tr'].includes(curOpen)
          && !(stack.length === 1 && !['table', 'tbody', 'thead', 'tfoot', 'tr'].includes(contextTag));
        if (!inTableScope && (tag === 'tr' || tag === 'td' || tag === 'th' || tag === 'tbody' || tag === 'thead' || tag === 'tfoot' || tag === 'caption' || tag === 'colgroup')) {
          continue; // HTML5 drops these tags in inBody insertion mode; text inside still parsed
        }
        if (inTableScope && curOpen === 'table') {
          if (tag === 'td' || tag === 'th' || tag === 'tr') {
            const tb = host.createElement('tbody');
            host.appendChild(current(), tb);
            stack.push({ tag: 'tbody', el: tb });
            if (tag === 'td' || tag === 'th') {
              const tr = host.createElement('tr');
              host.appendChild(tb, tr);
              stack.push({ tag: 'tr', el: tr });
            }
          }
        } else if (inTableScope && (curOpen === 'tbody' || curOpen === 'thead' || curOpen === 'tfoot') && (tag === 'td' || tag === 'th')) {
          const tr = host.createElement('tr');
          host.appendChild(current(), tr);
          stack.push({ tag: 'tr', el: tr });
        }

        while (stack.length > 1) {
          const curT = topTag();
          if (impliesCloseSimple(tag, curT)) stack.pop();
          else break;
        }
        if (tag === 'a') {
          for (let i = stack.length - 1; i >= 1; i -= 1) {
            if (stack[i].tag === 'a') { stack.length = i; break; }
          }
        }

        const el = host.createElement(tag);
        const seenAttrs = new Set();
        for (const a of tok.attrs || []) {
          const name = String(a.nameLower || a.name).toLowerCase();
          if (seenAttrs.has(name)) continue;
          seenAttrs.add(name);
          const val = a.hasValue ? decodeHtmlEntities(a.value) : '';
          applyParsedAttribute(host, el, name, val);
        }
        host.appendChild(current(), el);
        if (!tok.selfClosing && !VOID_TAGS.has(tag)) {
          stack.push({ tag, el });
        }
        continue;
      }
      if (tok.type === 'close') {
        const tag = tok.tag;
        if (tag === 'br') {
          const el = host.createElement('br');
          host.appendChild(current(), el);
          continue;
        }
        if (tag === 'p') {
          let hasP = false;
          for (let i = stack.length - 1; i >= 1; i -= 1) {
            if (stack[i].tag === 'p') { hasP = true; break; }
            if (['div', 'table', 'ul', 'ol', 'section'].includes(stack[i].tag)) break;
          }
          if (!hasP) {
            host.appendChild(current(), host.createElement('p'));
          }
        }
        for (let i = stack.length - 1; i >= 1; i -= 1) {
          if (stack[i].tag === tag) {
            stack.length = i;
            break;
          }
        }
        continue;
      }
    }
    void fragmentRoot;
    return fragmentRoot._children.slice();
  }

  function impliesCloseSimple(openTag, topTag) {
    if (openTag === 'li') return topTag === 'li';
    if (openTag === 'dt' || openTag === 'dd') return topTag === 'dt' || topTag === 'dd';
    if (P_CLOSERS.has(openTag) && topTag === 'p') return true;
    if (openTag === 'option') return topTag === 'option';
    if (openTag === 'optgroup') return topTag === 'option' || topTag === 'optgroup';
    if (openTag === 'tr') return topTag === 'tr';
    if (openTag === 'td' || openTag === 'th') return topTag === 'td' || topTag === 'th';
    if (openTag === 'thead' || openTag === 'tbody') return topTag === 'td' || topTag === 'th' || topTag === 'tr' || topTag === 'thead' || topTag === 'tbody';
    return false;
  }

  return { parseFragment };
}

function applyParsedAttribute(host, el, name, val) {
  if (name === 'src' && el.tagName === 'IMG') {
    el.setAttribute(name, val);
    return;
  }
  el.setAttribute(name, val);
}

// ---------------------------------------------------------------------------
// Pure-JS UINode-shaped host factory (never calls browser DOM).

export function createMemoryHostClass(options = {}) {
  class MemoryUINode {
    constructor(tag = 'div') {
      const rawTag = String(tag);
      this.nodeType = rawTag === '#text' || rawTag === '#TEXT' ? 3 : 1;
      this.tagName = this.nodeType === 3 ? '#TEXT' : rawTag.toUpperCase();
      this.namespaceURI = 'http://www.w3.org/1999/xhtml';
      this._id = '';
      this.attrs = {};
      this.data = {};
      this._classes = new Set();
      this._classAttr = undefined;
      this._children = [];
      this.parentElement = null;
      this.parentNode = null;
      this._text = this.nodeType === 3 ? rawTag.replace(/^#text:?/, '') : '';
      this._hidden = false;
      this.dirty = { layout: false, paint: false };
      this.layout = { x: 0, y: 0, w: 0, h: 0 };
      this._listeners = new Map();
      this._computed = null;
      this._computedTouched = false;
      this._selfStyleInvalid = false;
      this._computedInvalid = false;
      this.inheritRev = 0;
      this.style = { node: this, _values: Object.create(null) };
      this._guardCtx = { useNativeDomMethods: false, deferDomEffectsToBridge: true };
      this._geometryOrigin = null;
      this._value = undefined;
      this._checked = undefined;
      this._dirtyObserverRecords = [];
    }

    get ownerDocument() { return options.ownerDocument || null; }
    get nodeValue() { return this.nodeType === 3 || this.nodeType === 8 ? String(this._text || '') : null; }
    set nodeValue(v) { if (this.nodeType === 3 || this.nodeType === 8) this._text = v == null ? '' : String(v); }
    get id() { return this._id || ''; }
    set id(v) { setAttributeGuarded(this, 'id', String(v), this._guardCtx); }

    get className() {
      if (this._classAttr !== undefined) return String(this._classAttr);
      return Array.from(this._classes).join(' ');
    }
    set className(v) {
      setAttributeGuarded(this, 'class', String(v), this._guardCtx);
    }
    get classList() {
      if (!this._guardClassList) {
        const inner = createGuardedClassList(this, this._guardCtx);
        this._guardClassList = {
          add: (...a) => inner.add(...a),
          remove: (...a) => inner.remove(...a),
          toggle: (t, f) => inner.toggle(t, f),
          replace: (a, b) => inner.replace(a, b),
          contains: (t) => inner.contains(t),
          item: (i) => inner.item(i),
          toString: () => inner.toString(),
          [Symbol.iterator]: () => inner[Symbol.iterator](),
          get length() { return inner.length; },
          get value() { return inner.value; },
          set value(v) { inner.value = v; },
        };
      }
      return this._guardClassList;
    }

    get dataset() {
      if (!this._installedDataset) {
        createDataset(this, this._guardCtx);
        this._installedDataset = true;
      }
      return this._datasetProxy;
    }

    get hidden() { return Object.prototype.hasOwnProperty.call(this.attrs, 'hidden'); }
    set hidden(v) {
      if (v) setAttributeGuarded(this, 'hidden', '', this._guardCtx);
      else removeAttributeGuarded(this, 'hidden', this._guardCtx);
    }

    get type() {
      if (this.tagName !== 'INPUT') return this.getAttribute('type') || '';
      return this.getAttribute('type') || 'text';
    }
    set type(v) { this.setAttribute('type', String(v)); }

    get disabled() { return this.hasAttribute('disabled'); }
    set disabled(v) {
      if (v) setAttributeGuarded(this, 'disabled', '', this._guardCtx);
      else removeAttributeGuarded(this, 'disabled', this._guardCtx);
    }

    get checked() {
      if (this._checked !== undefined) return this._checked;
      const type = String(this.type || '').toLowerCase();
      if (type === 'checkbox' || type === 'radio') {
        return this.hasAttribute('checked') && this.getAttribute('checked') !== 'false';
      }
      return false;
    }
    set checked(v) {
      this._checked = !!v;
    }
    get defaultChecked() { return this.hasAttribute('checked'); }
    set defaultChecked(v) {
      if (v) this.setAttribute('checked', '');
      else this.removeAttribute('checked');
    }

    get value() {
      if (this._value !== undefined) return this._value;
      if (this.tagName === 'INPUT') {
        const type = String(this.type || '').toLowerCase();
        if (type === 'checkbox' || type === 'radio') return this.getAttribute('value') || 'on';
      }
      return this.getAttribute('value') || '';
    }
    set value(v) { this._value = String(v); }

    get src() { return this.getAttribute('src') || ''; }
    set src(v) { setSrcGuarded(this, String(v), this._guardCtx); }

    get textContent() {
      if (this.nodeType === 3 || this.nodeType === 8) return String(this._text || '');
      return this._children.filter((c) => !c._pseudo && c.nodeType !== 8).map((c) => c.textContent).join('');
    }
    set textContent(value) {
      const text = value == null ? '' : String(value);
      const prevNonPseudo = this._children.filter((c) => !c._pseudo);
      // Chrome DOM `textContent` setter per HTML spec always replaces all children with a
      // new Text node (or clears them when value is ''), even when the text/data equals the
      // existing single Text node — the previous Text node identity is never preserved.
      if (this.nodeType === 3) { this._text = text; return; }
      for (const c of prevNonPseudo.slice()) {
        unlinkChildDirect(c);
      }
      const pseudoOnly = this._children.filter((c) => c._pseudo);
      this._children.splice(0, this._children.length, ...pseudoOnly);
      if (text !== '') {
        const tn = options.documentLike && typeof options.documentLike.createTextNode === 'function'
          ? options.documentLike.createTextNode(text)
          : new MemoryUINode('#text');
        if (text !== tn._text) tn._text = text;
        linkChildDirect(this, tn);
      }
      this._text = '';
    }

    get innerHTML() {
      if (this.nodeType === 3) return escapeTextRaw(this._text);
      return serializeNodeInner(this);
    }
    set innerHTML(v) {
      // Only used when the harness explicitly exercises host fallback innerHTML
      // (never for trace-producing bridge operations).
      const s = v == null ? '' : String(v);
      this.textContent = '';
      const host = makeHostFacade(options);
      const parser = createPureHtmlParser(host);
      for (const n of parser.parseFragment(this.tagName, s)) linkChildDirect(this, n);
    }

    setAttribute(name, value) { setAttributeGuarded(this, name, value, this._guardCtx); }
    removeAttribute(name) { removeAttributeGuarded(this, name, this._guardCtx); }
    getAttribute(name) {
      const s = String(name);
      if (s === 'id') return this._id !== '' ? String(this._id) : null;
      if (s === 'class') {
        if (this._classAttr !== undefined) return String(this._classAttr);
        if (this._classes.size === 0 && !Object.prototype.hasOwnProperty.call(this.attrs, 'class')) return null;
        return Array.from(this._classes).join(' ');
      }
      const k = s.toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(this.attrs, k)) return null;
      const v = this.attrs[k];
      return v === undefined || v === null ? null : String(v);
    }
    hasAttribute(name) {
      const s = String(name).toLowerCase();
      if (s === 'id') return this._id !== '';
      if (s === 'class') return this._classAttr !== undefined || this._classes.size > 0 || Object.prototype.hasOwnProperty.call(this.attrs, 'class');
      return Object.prototype.hasOwnProperty.call(this.attrs, s);
    }
    getAttributeNames() {
      const out = [];
      if (this._id !== '') out.push('id');
      if (this._classAttr !== undefined) out.push('class');
      for (const k of Object.keys(this.attrs)) {
        if (k !== 'id' && k !== 'class' && this.attrs[k] !== undefined) out.push(k);
      }
      return out.sort();
    }
    toggleAttribute(name, force) {
      const has = this.hasAttribute(name);
      const on = force === undefined ? !has : !!force;
      if (on && !has) this.setAttribute(name, '');
      else if (!on && has) this.removeAttribute(name);
      return on;
    }

    appendChild(child) { return this._hostAppend(child, -1); }
    insertBefore(child, ref) {
      const idx = ref ? this._children.indexOf(ref) : -1;
      return this._hostAppend(child, idx);
    }
    removeChild(child) {
      unlinkChildDirect(child);
      return child;
    }
    _hostAppend(child, index) {
      unlinkChildDirect(child);
      if (index >= 0) linkChildDirect(this, child, index);
      else linkChildDirect(this, child);
      return child;
    }

    matches(selector) {
      return matchesSimpleSelector(this, selector, hostQueryRoot(this));
    }
    querySelector(selector) {
      return hostQueryAll(this, selector)[0] || null;
    }
    querySelectorAll(selector) {
      return hostQueryAll(this, selector);
    }
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode || cur.parentElement;
      }
      return false;
    }

    addEventListener(type, fn, opts) {
      if (typeof this.__domPassthroughAdd === 'function') return this.__domPassthroughAdd(type, fn, opts);
      return addEventListenerW3C(this, type, fn, opts);
    }
    removeEventListener(type, fn, opts) {
      if (typeof this.__domPassthroughRemove === 'function') return this.__domPassthroughRemove(type, fn, opts);
      return removeEventListenerW3C(this, type, fn, opts);
    }
    dispatchEvent(evt) {
      return dispatchEventW3C(this, evt);
    }

    markDirty(kind) { this.dirty[kind] = true; if (kind === 'layout') this.dirty.paint = true; }
    markDirtyAggregate(kind) { this.dirty[kind] = true; }
    invalidateComputed() {
      if (typeof options.invalidateComputedHook === 'function') options.invalidateComputedHook(this);
      else {
        this._computed = null;
        this._computedInvalid = true;
        this._selfStyleInvalid = true;
        for (const c of this._children) if (typeof c.invalidateComputed === 'function') c.invalidateComputed();
      }
    }

    getBoundingClientRect() {
      const r = computePureGeometry(this);
      return r;
    }
    get offsetWidth() { return this.getBoundingClientRect().width; }
    get offsetHeight() { return this.getBoundingClientRect().height; }
    get offsetLeft() { return this.getBoundingClientRect().offsetLeft; }
    get offsetTop() { return this.getBoundingClientRect().offsetTop; }
    get clientWidth() { return Math.round(this.getBoundingClientRect().width); }
    get clientHeight() { return Math.round(this.getBoundingClientRect().height); }

    focus() {}
    blur() {}
  }
  return { MemoryUINode };
}

function escapeTextRaw(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function hostQueryRoot(node) {
  let cur = node;
  while (cur && (cur.parentNode || cur.parentElement)) cur = cur.parentNode || cur.parentElement;
  return cur;
}

export function matchesSimpleSelector(el, selector, rootEl) {
  const s = String(selector || '').trim();
  if (!s || !el || el.nodeType !== 1) return false;
  // Comma list
  if (s.includes(',')) return s.split(',').some((part) => matchesSimpleSelector(el, part.trim(), rootEl));
  // Descendant / child combinator (right-to-left match)
  const tokens = s.split(/\s*>\s*|\s+/);
  const rawParts = s.split(/(\s*>|\s+)/).map((p) => p.trim()).filter(Boolean);
  void tokens;
  return matchComplexRightToLeft(el, rawParts, rootEl);
}

function matchComplexRightToLeft(el, parts, rootEl) {
  const compounds = [];
  let pendingCombinator = null;
  for (const p of parts) {
    if (p === '>') pendingCombinator = '>';
    else if (p === ' ') { if (!pendingCombinator) pendingCombinator = ' '; }
    else {
      compounds.push({ combinator: compounds.length === 0 ? null : (pendingCombinator || ' '), text: p });
      pendingCombinator = null;
    }
  }
  if (!compounds.length) return false;
  const matchChain = (node, idx) => {
    if (!node || node.nodeType !== 1) return false;
    if (!matchCompound(node, compounds[idx].text)) return false;
    if (idx === 0) {
      if (rootEl && node !== rootEl && !nodeIsInside(node, rootEl)) {
        // compound matched above root is fine for context matching
      }
      return true;
    }
    const comb = compounds[idx].combinator;
    let p = node.parentElement || node.parentNode;
    if (comb === '>') return matchChain(p, idx - 1);
    while (p) {
      if (matchChain(p, idx - 1)) return true;
      p = p.parentElement || p.parentNode;
    }
    return false;
  };
  return matchChain(el, compounds.length - 1);
}

function nodeIsInside(node, root) {
  let cur = node;
  while (cur) {
    if (cur === root) return true;
    cur = cur.parentNode || cur.parentElement;
  }
  return false;
}

function matchCompound(el, compound) {
  let s = compound;
  if (!s) return true;
  const tagMatch = s.match(/^[a-zA-Z][a-zA-Z0-9-]*|^\*/);
  if (tagMatch) {
    const t = tagMatch[0];
    if (t !== '*' && String(el.tagName).toLowerCase() !== t.toLowerCase()) return false;
    s = s.slice(t.length);
  }
  const re = /([.#])([A-Za-z0-9_-]+)|\[([^\]=~|^*\s]+)(?:([~|^$*]?=)("?)([^"\]]*)\5)?\]|:([a-zA-Z-]+)(?:\(([^)]*)\))?/g;
  let m;
  while ((m = re.exec(s))) {
    if (m[1] === '.') { if (!el._classes.has(m[2])) return false; }
    else if (m[1] === '#') { if ((el._id || '') !== m[2]) return false; }
    else if (m[3] !== undefined) {
      const name = m[3].toLowerCase();
      const op = m[4] || '';
      const val = m[6] || '';
      const attrVal = typeof el.getAttribute === 'function' ? el.getAttribute(name) : null;
      if (attrVal === null || attrVal === undefined) return false;
      if (op === '=' && String(attrVal) !== val) return false;
      if (op === '~=' && !String(attrVal).split(/\s+/).includes(val)) return false;
      if (op === '*=' && !String(attrVal).includes(val)) return false;
    } else if (m[7]) {
      const pseudo = m[7].toLowerCase();
      if (pseudo === 'not') {
        if (matchesSimpleSelector(el, m[8] || '', hostQueryRoot(el))) return false;
      } else if (pseudo === 'first-child') {
        const p = el.parentElement || el.parentNode;
        if (!p || (p._children || []).filter((c) => c.nodeType === 1)[0] !== el) return false;
      } else if (pseudo === 'checked') {
        if (!el.checked) return false;
      } else if (pseudo === 'disabled') {
        if (!el.disabled) return false;
      }
    }
  }
  return true;
}

function hostQueryAll(rootEl, selector) {
  const out = [];
  const visit = (node) => {
    for (const c of node._children || []) {
      if (c.nodeType === 1) {
        if (matchesSimpleSelector(c, selector, rootEl)) out.push(c);
        visit(c);
      }
    }
  };
  visit(rootEl);
  return out;
}

// Deterministic pure-JS box model for absolutely-positioned & fixed controlled styles
// (matches Chrome DPR=1 integer CSS pixel box geometry for explicit width/height/left/top
// plus padding/border under content-box/border-box and ancestor relative offsets).
function parsePx(v, fallback = 0) {
  if (v === undefined || v === null || v === '') return fallback;
  const n = parseFloat(String(v));
  return Number.isFinite(n) ? n : fallback;
}

function computePureGeometry(node) {
  // Walk ancestors for display:none
  let p = node;
  while (p) {
    const disp = effectiveStyleValue(p, 'display');
    if (disp === 'none') return zeroRect();
    p = p.parentElement || p.parentNode;
  }
  const wCss = parsePx(styleValOf(node, 'width'), 0);
  const hCss = parsePx(styleValOf(node, 'height'), 0);
  const padL = parsePx(styleValOf(node, 'paddingLeft') ?? shortHandPart(styleValOf(node, 'padding'), 3), 0);
  const padR = parsePx(styleValOf(node, 'paddingRight') ?? shortHandPart(styleValOf(node, 'padding'), 1), 0);
  const padT = parsePx(styleValOf(node, 'paddingTop') ?? shortHandPart(styleValOf(node, 'padding'), 0), 0);
  const padB = parsePx(styleValOf(node, 'paddingBottom') ?? shortHandPart(styleValOf(node, 'padding'), 2), 0);
  const bL = borderWidthOf(node, 'Left');
  const bR = borderWidthOf(node, 'Right');
  const bT = borderWidthOf(node, 'Top');
  const bB = borderWidthOf(node, 'Bottom');
  const boxSizing = String(styleValOf(node, 'boxSizing') || 'content-box');
  let borderW = wCss;
  let borderH = hCss;
  if (boxSizing === 'border-box') {
    // width/height already include padding+border
  } else {
    borderW = wCss + padL + padR + bL + bR;
    borderH = hCss + padT + padB + bT + bB;
  }

  const mL = parsePx(styleValOf(node, 'marginLeft') ?? shortHandPart(styleValOf(node, 'margin'), 3), 0);
  const mT = parsePx(styleValOf(node, 'marginTop') ?? shortHandPart(styleValOf(node, 'margin'), 0), 0);
  const position = String(styleValOf(node, 'position') || 'static');
  const left = parsePx(styleValOf(node, 'left'), 0);
  const top = parsePx(styleValOf(node, 'top'), 0);

  // Containing block origin for absolute positioning: nearest positioned ancestor's padding box
  let ox = 0;
  let oy = 0;
  if (position === 'absolute' || position === 'fixed') {
    let anc = node.parentElement || node.parentNode;
    if (position === 'absolute') {
      while (anc) {
        const pos = String(styleValOf(anc, 'position') || 'static');
        if (pos !== 'static') {
          const rAnc = computePureGeometry(anc);
          ox = rAnc.x;
          oy = rAnc.y;
          break;
        }
        anc = anc.parentElement || anc.parentNode;
      }
    }
    const x = ox + mL + left;
    const y = oy + mT + top;
    return makeRectOut(x, y, borderW, borderH, Math.round(mL + left), Math.round(mT + top));
  }

  // In-flow block fallback (used by controlled relative-flow checks): stack vertically
  const flow = computeInFlowPosition(node, 0, 0);
  const fx = flow.x + mL + left;
  const fy = flow.y + mT + top;
  return makeRectOut(fx, fy, borderW, borderH, Math.round(mL + left + bL), Math.round(mT + top + bT));
}

function computeInFlowPosition(node, offsetX, offsetY) {
  const parent = node.parentElement || node.parentNode;
  if (!parent || parent.nodeType !== 1) return { x: offsetX, y: offsetY };
  let prevY = 0;
  for (const c of parent._children || []) {
    if (c === node) break;
    if (c.nodeType !== 1) continue;
    const pos = String(styleValOf(c, 'position') || 'static');
    if (pos === 'absolute' || pos === 'fixed') continue;
    const r = computePureGeometry(c);
    prevY = (r.y - offsetY) + r.height + parsePx(styleValOf(c, 'marginBottom'), 0);
  }
  const pPos = String(styleValOf(parent, 'position') || 'static');
  const pr = computePureGeometry(parent);
  const px = (pPos !== 'static' ? pr.x : offsetX) + parsePx(styleValOf(parent, 'paddingLeft'), 0) + borderWidthOf(parent, 'Left');
  const py = (pPos !== 'static' ? pr.y : offsetY) + parsePx(styleValOf(parent, 'paddingTop'), 0) + borderWidthOf(parent, 'Top');
  return { x: px, y: py + prevY };
}

function shortHandPart(v, idx) {
  if (v === undefined || v === null || v === '') return undefined;
  const parts = String(v).trim().split(/\s+/);
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return idx % 2 === 0 ? parts[0] : parts[1];
  if (parts.length === 3) return idx === 1 || idx === 3 ? parts[1] : parts[idx === 0 ? 0 : 2];
  return parts[idx];
}

function borderWidthOf(node, side) {
  const w = styleValOf(node, 'border' + side + 'Width');
  if (w !== undefined && w !== '') return parsePx(w, 0);
  const sh = styleValOf(node, 'border') ?? styleValOf(node, 'borderWidth');
  if (sh === undefined || sh === null) return 0;
  const m = String(sh).match(/(\d+(?:\.\d+)?)px/);
  return m ? parseFloat(m[1]) : 0;
}

function effectiveStyleValue(node, prop) {
  return styleValOf(node, prop);
}

function styleValOf(node, prop) {
  if (node.style && node.style._values && node.style._values[prop] !== undefined) return node.style._values[prop];
  const inline = node.attrs && node.attrs.style;
  if (inline) {
    for (const decl of inline.split(';')) {
      const [k, ...rest] = decl.split(':');
      if (k && k.trim().toLowerCase() === toKebabLocal(prop)) return rest.join(':').trim();
    }
  }
  return undefined;
}

function toKebabLocal(s) {
  return String(s).replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
}

function makeRectOut(x, y, width, height, offLeft, offTop) {
  return {
    x, y, width, height, top: y, left: x, right: x + width, bottom: y + height,
    offsetWidth: Math.round(width), offsetHeight: Math.round(height),
    offsetLeft: offLeft, offsetTop: offTop,
  };
}

function zeroRect() {
  return makeRectOut(0, 0, 0, 0, 0, 0);
}

function makeHostFacade(options = {}) {
  const { MemoryUINode } = createMemoryHostClass(options);
  return {
    MemoryUINode,
    createElement(tag) {
      return new MemoryUINode(tag);
    },
    createTextNode(text) {
      const n = new MemoryUINode('#text');
      n._text = String(text == null ? '' : text);
      return n;
    },
    appendChild(p, c) { p.appendChild(c); },
    removeChild(p, c) { p.removeChild(c); },
  };
}

export { makeHostFacade, createPureHtmlParser, computePureGeometry as parsePureGeometry };

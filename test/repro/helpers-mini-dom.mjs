import vm from 'node:vm';

function kebabToCamel(k) {
  return String(k).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

function camelToKebab(k) {
  return String(k).replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
}

function normPropName(name) {
  const s = String(name);
  if (s.startsWith('--')) return s;
  return camelToKebab(s);
}

export function parseInlineStyleDeclarations(text) {
  const out = {};
  const src = String(text || '');
  let quote = '';
  let depth = 0;
  let start = 0;
  const parts = [];
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ';' && depth === 0) {
      parts.push(src.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(src.slice(start));
  for (const part of parts) {
    const idx = part.indexOf(':');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim().toLowerCase();
    const val = part.slice(idx + 1).trim();
    if (key && val) out[key] = val;
  }
  return out;
}

function makeStyle(initialText = '') {
  const values = parseInlineStyleDeclarations(initialText);
  const api = {
    getPropertyValue(name) {
      const kebab = normPropName(name);
      return values[kebab] !== undefined ? String(values[kebab]) : '';
    },
    setProperty(name, value) {
      const kebab = normPropName(name);
      if (value === null || value === undefined || value === '') delete values[kebab];
      else values[kebab] = String(value);
    },
    removeProperty(name) {
      const kebab = normPropName(name);
      const prev = values[kebab];
      delete values[kebab];
      return prev === undefined ? '' : prev;
    },
    get cssText() {
      return Object.keys(values).map((k) => `${k}: ${values[k]}`).join('; ');
    },
    set cssText(v) {
      for (const k of Object.keys(values)) delete values[k];
      Object.assign(values, parseInlineStyleDeclarations(v));
    },
  };
  return new Proxy(api, {
    get(target, prop) {
      if (typeof prop === 'symbol' || prop in target) {
        const val = target[prop];
        return typeof val === 'function' ? val.bind(target) : val;
      }
      return target.getPropertyValue(camelToKebab(String(prop)));
    },
    set(target, prop, value) {
      if (typeof prop === 'symbol' || prop in target) { target[prop] = value; return true; }
      target.setProperty(camelToKebab(String(prop)), value);
      return true;
    },
  });
}

function hexToRgbString(hex) {
  const h = String(hex).replace('#', '').trim();
  if (h.length === 3) {
    const r = parseInt(h[0] + h[0], 16);
    const g = parseInt(h[1] + h[1], 16);
    const b = parseInt(h[2] + h[2], 16);
    return `rgb(${r}, ${g}, ${b})`;
  }
  if (h.length === 6 || h.length === 8) {
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    return `rgb(${r}, ${g}, ${b})`;
  }
  return String(hex);
}

function parseColorRgba(str) {
  const s = String(str || '').trim().toLowerCase();
  if (s.startsWith('#')) {
    const h = s.slice(1);
    if (h.length === 3) return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16), 1];
    if (h.length === 6 || h.length === 8) return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1];
  }
  const m = s.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/);
  if (m) return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] !== undefined ? Number(m[4]) : 1];
  if (s === 'red') return [255, 0, 0, 1];
  if (s === 'blue') return [0, 0, 255, 1];
  if (s === 'white') return [255, 255, 255, 1];
  if (s === 'black') return [0, 0, 0, 1];
  return [0, 0, 0, 1];
}

function makeCanvasState(canvas) {
  const w = Math.max(1, Number(canvas.width) || 300);
  const h = Math.max(1, Number(canvas.height) || 150);
  return { width: w, height: h, data: new Float64Array(w * h * 4) };
}

function blendPixel(buf, w, h, x, y, rgba, alphaScale = 1) {
  if (x < 0 || y < 0 || x >= w || y >= h) return;
  const a = Math.max(0, Math.min(1, rgba[3] * alphaScale));
  const i = (y * w + x) * 4;
  const sa = a;
  const da = buf[i + 3];
  const outA = sa + da * (1 - sa);
  const sr = (rgba[0] / 255) * sa;
  const sg = (rgba[1] / 255) * sa;
  const sb = (rgba[2] / 255) * sa;
  buf[i] = sr + buf[i] * (1 - sa);
  buf[i + 1] = sg + buf[i + 1] * (1 - sa);
  buf[i + 2] = sb + buf[i + 2] * (1 - sa);
  buf[i + 3] = outA;
}

function readPixelUnpremul(buf, w, x, y) {
  const i = (y * w + x) * 4;
  const a = buf[i + 3];
  if (a <= 0.0001) return [0, 0, 0, 0];
  return [
    Math.round(Math.max(0, Math.min(1, buf[i] / a)) * 255),
    Math.round(Math.max(0, Math.min(1, buf[i + 1] / a)) * 255),
    Math.round(Math.max(0, Math.min(1, buf[i + 2] / a)) * 255),
    Math.round(Math.max(0, Math.min(1, a)) * 255),
  ];
}

function makeMini2dContext(canvas) {
  const state = makeCanvasState(canvas);
  const origFillRect = function (fx, fy, fw, fh) {
    const color = parseColorRgba(this.fillStyle);
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    const x1 = Math.ceil(fx + fw), y1 = Math.ceil(fy + fh);
    const filter = String(this.filter || 'none').trim();
    if (filter.startsWith('blur(')) {
      const m = filter.match(/blur\(([\d.]+)px\)/);
      const radius = Math.max(1, Math.ceil(Number(m ? m[1] : 4) * 0.65));
      const tmp = new Float64Array(state.data.length);
      tmp.set(state.data);
      for (let y = y0 - radius; y < y1 + radius; y += 1) {
        for (let x = x0 - radius; x < x1 + radius; x += 1) {
          if (x < x0 && x > x0 - 0) { /* keep loop simple */ }
          const insideX = x >= x0 && x < x1 ? 1 : Math.max(0, radius - Math.min(Math.abs(x - x0), Math.abs(x - (x1 - 1)))) / (radius + 1);
          const insideY = y >= y0 && y < y1 ? 1 : Math.max(0, radius - Math.min(Math.abs(y - y0), Math.abs(y - (y1 - 1)))) / (radius + 1);
          blendPixel(state.data, state.width, state.height, x, y, color, this.globalAlpha * insideX * insideY);
        }
      }
      void tmp;
      return;
    }
    if (filter.startsWith('drop-shadow(')) {
      let closeIdx = filter.length - 1;
      let depth = 0;
      for (let k = 'drop-shadow'.length; k < filter.length; k += 1) {
        if (filter[k] === '(') depth += 1;
        else if (filter[k] === ')') { depth -= 1; if (depth === 0) { closeIdx = k; break; } }
      }
      const body = filter.slice('drop-shadow('.length, closeIdx);
      const parts = body.split(/\s+(?![^()]*\))/).filter(Boolean);
      const dx = parseFloat(parts[0]) || 0;
      const dy = parseFloat(parts[1]) || 0;
      const blur = parseFloat(parts[2]) || 0;
      const colorPart = parts.slice(3).join(' ') || 'rgba(0,0,0,1)';
      const shColor = parseColorRgba(colorPart);
      const sx0 = x0 + dx, sy0 = y0 + dy, sx1 = x1 + dx, sy1 = y1 + dy;
      for (let y = sy0 - blur; y <= sy1 + blur; y += 1) {
        for (let x = sx0 - blur; x <= sx1 + blur; x += 1) {
          let coverage = 1;
          if (blur > 0) {
            const dist = x < sx0 ? sx0 - x : (x >= sx1 ? x - sx1 + 1 : 0);
            const distY = y < sy0 ? sy0 - y : (y >= sy1 ? y - sy1 + 1 : 0);
            const d = Math.max(dist, distY);
            coverage = Math.max(0, 1 - d / (blur + 1));
          }
          if (coverage > 0) blendPixel(state.data, state.width, state.height, x, y, shColor, this.globalAlpha * coverage);
        }
      }
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) blendPixel(state.data, state.width, state.height, x, y, color, this.globalAlpha);
      }
      return;
    }
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) blendPixel(state.data, state.width, state.height, x, y, color, this.globalAlpha);
    }
  };
  return {
    canvas,
    fillStyle: '#000',
    strokeStyle: '#000',
    filter: 'none',
    font: '10px sans-serif',
    globalAlpha: 1,
    fillRect: origFillRect,
    clearRect(cx, cy, cw, ch) {
      const x0 = Math.max(0, Math.floor(cx)), y0 = Math.max(0, Math.floor(cy));
      const x1 = Math.min(state.width, Math.ceil(cx + cw)), y1 = Math.min(state.height, Math.ceil(cy + ch));
      for (let y = y0; y < y1; y += 1) for (let x = x0; x < x1; x += 1) {
        const i = (y * state.width + x) * 4;
        state.data[i] = state.data[i + 1] = state.data[i + 2] = state.data[i + 3] = 0;
      }
    },
    drawImage(srcCanvas, dx = 0, dy = 0) {
      const srcCtx = srcCanvas && srcCanvas._ctx;
      if (!srcCtx) return;
      const src = srcCtx._state;
      for (let sy = 0; sy < src.height; sy += 1) {
        for (let sx = 0; sx < src.width; sx += 1) {
          const px = Math.round(dx + sx), py = Math.round(dy + sy);
          const i = (sy * src.width + sx) * 4;
          const a = src.data[i + 3];
          if (a <= 0) continue;
          const rgba = a > 0 ? [
            (src.data[i] / a) * 255,
            (src.data[i + 1] / a) * 255,
            (src.data[i + 2] / a) * 255,
            a,
          ] : [0, 0, 0, 0];
          blendPixel(state.data, state.width, state.height, px, py, rgba, this.globalAlpha);
        }
      }
    },
    getImageData(gx, gy, gw, gh) {
      const data = new Uint8ClampedArray(gw * gh * 4);
      for (let y = 0; y < gh; y += 1) {
        for (let x = 0; x < gw; x += 1) {
          const sx = gx + x, sy = gy + y;
          const px = (sx >= 0 && sy >= 0 && sx < state.width && sy < state.height) ? readPixelUnpremul(state.data, state.width, sx, sy) : [0, 0, 0, 0];
          const di = (y * gw + x) * 4;
          data[di] = px[0]; data[di + 1] = px[1]; data[di + 2] = px[2]; data[di + 3] = px[3];
        }
      }
      return { data, width: gw, height: gh };
    },
    measureText(t) { return { width: String(t).length * 10 }; },
    _state: state,
  };
}

function splitSelectorList(text) {
  return String(text || '').split(',').map((s) => s.trim()).filter(Boolean);
}

function parseCompound(compound) {
  const s = String(compound || '').replace(/::?[\w-]+(?:\([^)]*\))?/g, (m) => (m.startsWith('::') ? m : m));
  const tagMatch = s.match(/^(\*|[a-zA-Z][\w-]*)/);
  const idMatches = [...s.matchAll(/#([\w-]+)/g)].map((m) => m[1]);
  const classes = [...s.matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
  const attrs = [...s.matchAll(/\[([\w-]+)(?:\s*=\s*["']?([^"'\]]*)["']?)?\]/g)].map((m) => ({ name: m[1].toLowerCase(), value: m[2] }));
  return { tag: tagMatch && tagMatch[1] !== '*' ? tagMatch[1].toUpperCase() : null, ids: idMatches, classes, attrs };
}

function selectorSpecificity(sel) {
  const clean = String(sel).replace(/::[\w-]+/g, '');
  const ids = (clean.match(/#[\w-]+/g) || []).length;
  const classes = (clean.match(/\.[\w-]+/g) || []).length + (clean.match(/\[[^\]]+\]/g) || []).length + (clean.match(/:(?!:)[\w-]+/g) || []).length;
  const tags = splitSelectorList(sel).length === 0 ? 0 : sel.trim().split(/\s+/).reduce((acc, compound) => {
    const t = compound.match(/^[a-zA-Z][\w-]*/);
    return acc + (t ? 1 : 0);
  }, 0);
  return [ids, classes, tags];
}

function compareSpecificity(a, b) {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

function matchesCompound(el, compound) {
  if (!el || el.nodeType !== 1) return false;
  const p = parseCompound(compound);
  if (p.tag && el.tagName !== p.tag) return false;
  for (const id of p.ids) if (el.id !== id) return false;
  for (const c of p.classes) if (!el.classList.contains(c)) return false;
  for (const a of p.attrs) {
    if (!el.hasAttribute(a.name)) return false;
    if (a.value !== undefined && String(el.getAttribute(a.name)) !== a.value) return false;
  }
  return true;
}

function matchesComplex(el, selector) {
  if (!el || el.nodeType !== 1) return false;
  const parts = String(selector).trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return false;
  if (!matchesCompound(el, parts[parts.length - 1])) return false;
  let ancestor = el.parentElement;
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    while (ancestor && !matchesCompound(ancestor, parts[i])) ancestor = ancestor.parentElement;
    if (!ancestor) return false;
    ancestor = ancestor.parentElement;
  }
  return true;
}

function matchesAnySelector(el, selector) {
  return splitSelectorList(selector).some((part) => matchesComplex(el, part));
}

function walk(node, fn) {
  for (const child of node.childNodes || []) {
    if (child.nodeType === 1) {
      fn(child);
      walk(child, fn);
    }
  }
}

function findElementById(root, id) {
  if (!root) return null;
  let found = root.id === id ? root : null;
  for (const child of root.childNodes || []) {
    if (found) break;
    if (child.nodeType === 1) found = findElementById(child, id);
  }
  return found;
}

function notifyMutation(doc, kind, target, extra) {
  if (!doc || !doc._moObservers || !doc._moObservers.size) return;
  for (const entry of Array.from(doc._moObservers)) {
    const opts = entry.options || {};
    const isSelf = entry.target === target;
    const isDescendant = isSelf ? false : target && isAncestorNode(entry.target, target);
    if (!isSelf && !(opts.subtree && isDescendant)) continue;
    let record = null;
    if (kind === 'childList' && opts.childList) {
      record = { type: 'childList', target, attributeName: null, addedNodes: extra.addedNodes || [], removedNodes: extra.removedNodes || [] };
    } else if (kind === 'attributes' && opts.attributes) {
      if (opts.attributeFilter && opts.attributeFilter.indexOf(extra.attributeName) === -1) continue;
      record = { type: 'attributes', target, attributeName: extra.attributeName, addedNodes: [], removedNodes: [] };
    }
    if (!record) continue;
    entry.records.push(record);
    if (!entry.scheduled) {
      entry.scheduled = true;
      queueMicrotask(() => {
        entry.scheduled = false;
        if (!doc._moObservers.has(entry)) return;
        const batch = entry.records.splice(0, entry.records.length);
        if (batch.length) entry.callback(batch, entry.publicObj);
      });
    }
  }
}

function isAncestorNode(ancestor, node) {
  let cur = node && node.parentNode;
  while (cur) {
    if (cur === ancestor) return true;
    cur = cur.parentNode;
  }
  return false;
}

function isInsideInert(el) {
  let cur = el;
  while (cur) {
    if (cur.nodeType === 1 && (cur.hasAttribute('inert') || cur._inert === true)) return true;
    cur = cur.parentNode;
  }
  return false;
}

class MiniElement {
  constructor(tag, doc) {
    this.ownerDocument = doc;
    this.tagName = String(tag).toUpperCase();
    this.nodeName = this.tagName;
    this.nodeType = 1;
    this.id = '';
    this._className = '';
    this.attrs = {};
    this.childNodes = [];
    this.parentNode = null;
    this.parentElement = null;
    this._listeners = {};
    this._style = makeStyle('');
    this.style = this._style;
    this.dirty = {};
    this._textDirect = '';
    this.hidden = false;
    if (this.tagName === 'CANVAS') {
      this.width = 300;
      this.height = 150;
    }
    if (this.tagName === 'IMG') {
      this.complete = true;
      this.naturalWidth = 32;
      this.naturalHeight = 32;
      this._src = '';
    }
  }

  get className() { return this._className; }
  set className(v) { this._className = String(v); if (this._className) this.attrs.class = this._className; else delete this.attrs.class; }

  get classList() {
    const self = this;
    const read = () => self._className.split(/\s+/).filter(Boolean);
    const write = (arr) => { self._className = arr.join(' '); if (self._className) self.attrs.class = self._className; else delete self.attrs.class; };
    return {
      contains: (n) => read().includes(String(n)),
      add(...names) { const arr = read(); for (const n of names) if (!arr.includes(String(n))) arr.push(String(n)); write(arr); },
      remove(...names) { const rm = names.map(String); write(read().filter((x) => !rm.includes(x))); },
      toggle(n, force) {
        const on = force === undefined ? !this.contains(n) : !!force;
        if (on) this.add(n); else this.remove(n);
        return on;
      },
      get value() { return self._className; },
      set value(v) { self.className = v; },
    };
  }

  get dataset() {
    const self = this;
    const attrName = (prop) => 'data-' + camelToKebab(String(prop));
    return new Proxy({}, {
      get(_t, prop) {
        if (typeof prop !== 'string') return undefined;
        const v = self.getAttribute(attrName(prop));
        return v === null ? undefined : v;
      },
      set(_t, prop, value) { self.setAttribute(attrName(prop), value); return true; },
      deleteProperty(_t, prop) { self.removeAttribute(attrName(prop)); return true; },
      has(_t, prop) { return self.hasAttribute(attrName(prop)); },
      ownKeys() {
        return Object.keys(self.attrs).filter((k) => k.startsWith('data-')).map((k) => kebabToCamel(k.slice(5)));
      },
      getOwnPropertyDescriptor(_t, prop) {
        const v = self.getAttribute(attrName(prop));
        return v === null ? undefined : { configurable: true, enumerable: true, writable: true, value: v };
      },
    });
  }

  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get firstChild() { return this.childNodes[0] || null; }

  get textContent() {
    if (this.nodeType === 3) return this._textDirect;
    return this.childNodes.map((c) => c.textContent).join('');
  }
  set textContent(value) {
    for (const c of this.childNodes) { c.parentNode = null; c.parentElement = null; }
    this.childNodes = [];
    if (this.tagName !== undefined && value !== '' && value != null) {
      this.appendChild(this.ownerDocument.createTextNode(String(value)));
    }
  }

  get innerHTML() {
    return this.childNodes.map((c) => {
      if (c.nodeType === 3) return c.textContent;
      const attrs = Object.entries(c.attrs).map(([k, v]) => ` ${k}="${v}"`).join('');
      if (['br', 'img', 'input', 'meta', 'hr'].includes(c.tagName.toLowerCase())) return `<${c.tagName.toLowerCase()}${attrs}>`;
      return `<${c.tagName.toLowerCase()}${attrs}>${c.innerHTML}</${c.tagName.toLowerCase()}>`;
    }).join('');
  }
  set innerHTML(html) {
    for (const c of this.childNodes) {
      notifyMutation(this.ownerDocument, 'childList', this, { removedNodes: [c] });
      c.parentNode = null;
      c.parentElement = null;
    }
    this.childNodes = [];
    const nodes = parseHtmlInto(String(html ?? ''), this.ownerDocument);
    for (const n of nodes) this.appendChild(n);
  }

  appendChild(node) {
    if (node.parentNode) node.parentNode.removeChild(node);
    this.childNodes.push(node);
    node.parentNode = this;
    node.parentElement = this.tagName === undefined ? null : this;
    node.ownerDocument = this.ownerDocument;
    notifyMutation(this.ownerDocument, 'childList', this, { addedNodes: [node] });
    return node;
  }
  removeChild(node) {
    const idx = this.childNodes.indexOf(node);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    node.parentNode = null;
    node.parentElement = null;
    notifyMutation(this.ownerDocument, 'childList', this, { removedNodes: [node] });
    return node;
  }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }

  setAttribute(name, value) {
    const key = String(name).toLowerCase();
    const str = String(value);
    this.attrs[key] = str;
    if (key === 'id') this.id = str;
    if (key === 'class') this._className = str;
    if (key === 'style') this._style.cssText = str;
    if (key === 'src' && this.tagName === 'IMG') this._src = str;
    if (this.tagName === 'CANVAS' && (key === 'width' || key === 'height')) {
      this[key] = Math.max(1, parseInt(str, 10) || this[key]);
      if (this._ctx) this._ctx = makeMini2dContext(this);
    }
    notifyMutation(this.ownerDocument, 'attributes', this, { attributeName: key });
  }
  getAttribute(name) {
    const key = String(name).toLowerCase();
    if (key === 'class') return this._className || (this.attrs.class || null);
    if (key === 'style') {
      const css = this._style.cssText;
      return css || (this.attrs.style || null);
    }
    return Object.prototype.hasOwnProperty.call(this.attrs, key) ? this.attrs[key] : null;
  }
  hasAttribute(name) { return this.getAttribute(name) !== null; }
  removeAttribute(name) {
    const key = String(name).toLowerCase();
    delete this.attrs[key];
    if (key === 'class') this._className = '';
    if (key === 'style') this._style.cssText = '';
    notifyMutation(this.ownerDocument, 'attributes', this, { attributeName: key });
  }

  get src() {
    if (this.tagName !== 'IMG') return undefined;
    const raw = this._src || '';
    try { return new URL(raw, this.ownerDocument.baseURI).href; } catch { return raw; }
  }
  set src(v) { this.setAttribute('src', v); }

  get crossOrigin() { return this.getAttribute('crossorigin'); }
  set crossOrigin(v) { if (v === null || v === undefined) this.removeAttribute('crossorigin'); else this.setAttribute('crossorigin', v); }

  get inert() { return this.hasAttribute('inert'); }
  set inert(v) { if (v) this.setAttribute('inert', ''); else this.removeAttribute('inert'); }

  getContext(type) {
    if (this.tagName !== 'CANVAS') return null;
    if (type !== '2d') return null;
    if (!this._ctx) this._ctx = makeMini2dContext(this);
    return this._ctx;
  }

  matches(selector) { return matchesAnySelector(this, selector); }
  closest(selector) { return this.matches(selector) ? this : (this.parentElement && this.parentElement.closest ? this.parentElement.closest(selector) : null); }
  querySelectorAll(selector) {
    const out = [];
    const sels = splitSelectorList(selector);
    walk(this, (el) => { if (sels.some((s) => matchesComplex(el, s))) out.push(el); });
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }

  cloneNode(deep = false) {
    const copy = new MiniElement(this.tagName.toLowerCase(), this.ownerDocument);
    copy.attrs = { ...this.attrs };
    copy.id = this.id;
    copy._className = this._className;
    copy._style.cssText = this._style.cssText;
    if (this.tagName === 'IMG') copy._src = this._src;
    if (this.tagName === 'CANVAS') { copy.width = this.width; copy.height = this.height; }
    if (deep) for (const c of this.childNodes) copy.appendChild(c.cloneNode(true));
    return copy;
  }

  _computedStyleObject() {
    const doc = this.ownerDocument;
    const merged = {};
    const matched = [];
    for (const rule of (doc && doc._styleRules) || []) {
      if (rule.selectorList.some((s) => matchesComplex(this, s))) matched.push(rule);
    }
    matched.sort((a, b) => compareSpecificity(a.specificity, b.specificity) || a.order - b.order);
    for (const rule of matched) Object.assign(merged, rule.style);
    const inlineCss = this._style.cssText;
    Object.assign(merged, parseInlineStyleDeclarations(inlineCss));
    return merged;
  }

  getBoundingClientRect() {
    const cs = this._computedStyleObject();
    const px = (val, fallback) => {
      if (val === undefined || val === null) return fallback;
      const m = String(val).match(/^(-?[\d.]+)px$/);
      return m ? Number(m[1]) : fallback;
    };
    const boxSizing = String(cs['box-sizing'] || 'content-box');
    const paddingX = px(cs['padding-left'], px(cs.padding, 0)) + px(cs['padding-right'], px(cs.padding, 0));
    const paddingY = px(cs['padding-top'], px(cs.padding, 0)) + px(cs['padding-bottom'], px(cs.padding, 0));
    let width = px(cs.width, this.tagName === 'DIV' || this.tagName === 'P' || this.tagName === 'UL' ? 140 : 80);
    let height = px(cs.height, this.tagName === 'DIV' ? 40 : 20);

    const txt = this.textContent.trim();
    const fontPx = px(cs['font-size'], 16);
    const lhRaw = cs['line-height'];
    const lh = lhRaw === 'normal' || !lhRaw ? Math.round(fontPx * 1.4) : px(lhRaw, 24);
    if (!cs.height && cs.width && txt.includes(' ') && this.tagName !== 'INPUT') {
      const words = txt.split(/\s+/).filter(Boolean);
      const wsExtra = px(cs['word-spacing'], 0);
      const charW = fontPx * 0.6;
      const spaceW = charW + wsExtra;
      let lines = 1;
      let lineW = 0;
      for (const word of words) {
        const ww = word.length * charW;
        const addW = lineW > 0 ? spaceW + ww : ww;
        if (lineW > 0 && lineW + addW > width) { lines += 1; lineW = ww; } else { lineW += addW; }
      }
      height = lines * lh;
    }

    if (boxSizing === 'content-box' && (cs.width || cs.height)) {
      return { x: 0, y: 0, left: 0, top: 0, width: width + (cs.width ? paddingX : 0), height: height + (cs.height ? paddingY : 0) };
    }
    return { x: 0, y: 0, left: 0, top: 0, width, height };
  }

  _contentBoxWidth() {
    const cs = this._computedStyleObject();
    const m = String(cs.width || '200px').match(/^(-?[\d.]+)px$/);
    return m ? Number(m[1]) : 200;
  }

  addEventListener(type, fn, options) {
    if (typeof fn !== 'function') return;
    const capture = options === true || !!(options && options.capture);
    const once = !!(options && typeof options === 'object' && options.once);
    if (!this._listeners[type]) this._listeners[type] = [];
    this._listeners[type].push({ fn, capture, once });
  }
  removeEventListener(type, fn, options) {
    if (!this._listeners[type]) return;
    const capture = options === true || !!(options && typeof options === 'object' && options.capture);
    this._listeners[type] = this._listeners[type].filter((r) => !(r.fn === fn && r.capture === capture));
  }
  dispatchEvent(event) {
    const evt = event && typeof event === 'object' ? event : { type: String(event) };
    if (typeof evt.stopPropagation !== 'function') {
      evt.stopPropagation = function () { evt._propStopped = true; };
      evt.stopImmediatePropagation = function () { evt._propStopped = true; evt._immStopped = true; };
      evt.preventDefault = function () { if (evt.cancelable !== false) evt.defaultPrevented = true; };
      evt.defaultPrevented = false;
      evt.bubbles = evt.bubbles !== false;
    }
    const path = [];
    let cur = this;
    while (cur) { path.push(cur); cur = cur.parentNode || null; }
    if (path[path.length - 1] === this.ownerDocument) {
      if (this.ownerDocument.defaultView) path.push(this.ownerDocument.defaultView);
    } else if (path[path.length - 1] && path[path.length - 1].tagName === 'HTML' && this.ownerDocument) {
      path.push(this.ownerDocument);
      if (this.ownerDocument.defaultView) path.push(this.ownerDocument.defaultView);
    }

    const invokeListeners = (target, filterFn) => {
      const list = (target._listeners && target._listeners[evt.type] ? target._listeners[evt.type].slice() : []);
      for (const rec of list) {
        const live = target._listeners[evt.type] && target._listeners[evt.type].includes(rec);
        if (!live) continue;
        if (!filterFn(rec)) continue;
        evt.currentTarget = target;
        rec.fn.call(target, evt);
        if (rec.once) target.removeEventListener(evt.type, rec.fn, { capture: rec.capture });
        if (evt._immStopped) break;
      }
    };

    for (let i = path.length - 1; i >= 1; i -= 1) {
      if (evt._propStopped) return !evt.defaultPrevented;
      invokeListeners(path[i], (r) => r.capture);
    }
    if (!evt._immStopped) {
      invokeListeners(this, () => true);
    }
    if (evt.bubbles && !evt._propStopped) {
      for (let i = 1; i < path.length; i += 1) {
        if (evt._propStopped) break;
        invokeListeners(path[i], (r) => !r.capture);
      }
    }
    return !evt.defaultPrevented;
  }
  click() { this.dispatchEvent(makeMiniEvent('click', { bubbles: true, cancelable: true })); }
  focus() {
    if (!this.ownerDocument || isInsideInert(this)) return;
    if (this.ownerDocument.activeElement && this.ownerDocument.activeElement !== this && typeof this.ownerDocument.activeElement.blur === 'function') {
      this.ownerDocument.activeElement.blur();
    }
    this.ownerDocument.activeElement = this;
  }
  blur() { if (this.ownerDocument && this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body; }
}

class MiniText {
  constructor(text, doc) {
    this.ownerDocument = doc;
    this.nodeType = 3;
    this._textDirect = String(text ?? '');
    this.parentNode = null;
    this.parentElement = null;
  }
  get textContent() { return this._textDirect; }
  set textContent(v) { this._textDirect = String(v ?? ''); }
  cloneNode() { return new MiniText(this._textDirect, this.ownerDocument); }
}

function decodeEntitiesBasic(s) {
  return String(s)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseHtmlInto(html, doc) {
  const src = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '').replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
  const rootNodes = [];
  const stack = [];
  const appendNode = (node) => {
    if (stack.length) stack[stack.length - 1].appendChild(node);
    else rootNodes.push(node);
  };
  const re = /<!--[\s\S]*?-->|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>|([^<]+)/g;
  let m;
  const voidTags = new Set(['br', 'img', 'input', 'meta', 'link', 'hr']);
  while ((m = re.exec(src)) !== null) {
    if (m[0].startsWith('<!--')) continue;
    if (m[1]) {
      const closeTag = m[1].toUpperCase();
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].tagName === closeTag) { stack.length = i; break; }
      }
      continue;
    }
    if (m[2]) {
      const tag = m[2].toLowerCase();
      const el = new MiniElement(tag, doc);
      const attrText = m[3] || '';
      const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*)))?/g;
      let am;
      while ((am = attrRe.exec(attrText)) !== null) {
        const rawVal = am[2] ?? am[3] ?? am[4] ?? '';
        el.setAttribute(am[1], decodeEntitiesBasic(rawVal));
      }
      appendNode(el);
      const selfClosing = /\/\s*$/.test(attrText);
      if (!selfClosing && !voidTags.has(tag)) stack.push(el);
      continue;
    }
    if (m[4]) {
      const text = decodeEntitiesBasic(m[4]);
      if (text) appendNode(new MiniText(text, doc));
    }
  }
  return rootNodes;
}

function parseStylesheetRules(cssText) {
  const clean = String(cssText || '').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];
  let order = 0;
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(clean)) !== null) {
    const selector = m[1].trim();
    if (!selector || selector.startsWith('@')) continue;
    const selectorList = splitSelectorList(selector);
    const style = parseInlineStyleDeclarations(m[2]);
    rules.push({ selector, selectorList, specificity: selectorSpecificity(selectorList[0] || selector), order: order++, style });
  }
  return rules;
}

function makeMiniEvent(type, init = {}) {
  return {
    type: String(type),
    bubbles: !!init.bubbles,
    cancelable: !!init.cancelable,
    detail: init.detail,
    pointerId: init.pointerId !== undefined ? init.pointerId : 1,
    pointerType: init.pointerType || 'touch',
    isPrimary: init.isPrimary !== false,
    button: Number(init.button || 0),
    buttons: Number(init.buttons || 0),
    defaultPrevented: false,
    _propStopped: false,
    _immStopped: false,
    preventDefault() { if (this.cancelable) this.defaultPrevented = true; },
    stopPropagation() { this._propStopped = true; },
    stopImmediatePropagation() { this._immStopped = true; this._propStopped = true; },
  };
}

export function createMiniDomForHtml(html, caseId) {
  const styleCss = [...html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)].map((m) => m[1]).join('\n');
  const doc = {
    nodeType: 9,
    title: caseId,
    baseURI: `http://127.0.0.1:8765/${caseId}/index.html`,
    URL: `http://127.0.0.1:8765/${caseId}/index.html`,
    parentNode: null,
    parentElement: null,
    childNodes: [],
    _listeners: {},
    _styleRules: parseStylesheetRules(styleCss),
    _moObservers: new Set(),
    createElement(tag) { return new MiniElement(tag, doc); },
    createTextNode(text) { return new MiniText(text, doc); },
    getElementById(id) {
      return findElementById(doc.documentElement, String(id));
    },
    querySelector(sel) { return doc.documentElement ? doc.documentElement.querySelector(sel) : null; },
    querySelectorAll(sel) { return doc.documentElement ? doc.documentElement.querySelectorAll(sel) : []; },
    contains(node) {
      let cur = node;
      while (cur) { if (cur === doc.documentElement) return true; cur = cur.parentNode; }
      return false;
    },
    addEventListener(type, fn, opts) { MiniElement.prototype.addEventListener.call(doc, type, fn, opts); },
    removeEventListener(type, fn, opts) { MiniElement.prototype.removeEventListener.call(doc, type, fn, opts); },
    dispatchEvent(evt) { return MiniElement.prototype.dispatchEvent.call(doc, evt); },
  };
  doc.documentElement = new MiniElement('html', doc);
  doc.head = new MiniElement('head', doc);
  doc.body = new MiniElement('body', doc);
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  doc.documentElement.parentNode = doc;
  doc.documentElement.parentElement = null;
  doc.activeElement = doc.body;
  doc.fonts = {
    status: 'loaded',
    size: 0,
    onloadingdone: null,
    onloading: null,
    onloadingerror: null,
    _set: new Set(),
    ready: Promise.resolve([]),
    check: () => true,
    load: () => Promise.resolve([]),
    add(ff) { doc.fonts._set.add(ff); doc.fonts.size = doc.fonts._set.size; },
    delete(ff) { const had = doc.fonts._set.delete(ff); doc.fonts.size = doc.fonts._set.size; return had; },
    has(ff) { return doc.fonts._set.has(ff); },
    clear() { doc.fonts._set.clear(); doc.fonts.size = 0; },
    addEventListener() {},
    removeEventListener() {},
  };

  const htmlMatch = html.match(/<html\b[^>]*>([\s\S]*?)<\/html>/i);
  if (htmlMatch) {
    const headMatch = htmlMatch[1].match(/<head\b[^>]*>([\s\S]*?)<\/head>/i);
    if (headMatch) doc.head.innerHTML = headMatch[1];
    const bodyMatch = htmlMatch[1].match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
    if (bodyMatch) {
      const bodyOpen = html.match(/<body\b([^>]*)>/i);
      if (bodyOpen) doc.body.setAttribute('style', (bodyOpen[1].match(/style="([^"]*)"/) || [])[1] || '');
      for (const c of doc.body.childNodes.slice()) doc.body.removeChild(c);
      for (const n of parseHtmlInto(bodyMatch[1], doc)) doc.body.appendChild(n);
    }
  }

  class MiniFontFace {
    constructor(family, source, descriptors = {}) {
      this.family = String(family);
      this.source = source;
      this.status = 'unloaded';
      Object.assign(this, descriptors);
    }
    load() { this.status = 'loaded'; return Promise.resolve(this); }
  }

  class MiniMutationObserver {
    constructor(cb) {
      if (typeof cb !== 'function') throw new TypeError('MutationObserver callback must be a function');
      this.callback = cb;
      this.publicObj = this;
      this.target = null;
      this.options = null;
      this.records = [];
      this.scheduled = false;
    }
    observe(target, options = {}) {
      if (!target || !target.appendChild) throw new TypeError("Failed to execute 'observe' on 'MutationObserver': parameter 1 is not of type 'Node'");
      if (!options.childList && !options.attributes && !options.characterData) {
        throw new TypeError('MutationObserver observe options must enable childList, attributes, or characterData');
      }
      if (this.target) doc._moObservers.delete(this);
      this.target = target;
      this.options = { ...options };
      this.records = [];
      doc._moObservers.add(this);
    }
    disconnect() {
      doc._moObservers.delete(this);
      this.records = [];
      this.target = null;
    }
    takeRecords() {
      return this.records.splice(0, this.records.length);
    }
  }

  class MiniResizeObserver {
    constructor(cb) {
      if (typeof cb !== 'function') throw new TypeError('ResizeObserver callback must be a function');
      this.cb = cb;
      this.targets = new Map();
      this.closed = false;
      this._timer = null;
      this._deliveryScheduled = false;
    }
    observe(target) {
      if (!target || !target._contentBoxWidth) return;
      if (this.closed) return;
      if (!this.targets.has(target)) {
        // Spec: observing a new target queues an initial observation at its current size.
        this.targets.set(target, null);
        this._scheduleDelivery();
      }
      this._poll();
    }
    _poll() {
      if (this.closed || this._timer || this.targets.size === 0) return;
      this._timer = setTimeout(() => {
        this._timer = null;
        if (this.closed || this.targets.size === 0) return;
        let hasSizeChange = false;
        for (const [target, lastW] of this.targets) {
          if (lastW === null || target._contentBoxWidth() !== lastW) {
            hasSizeChange = true;
            break;
          }
        }
        if (hasSizeChange) this._scheduleDelivery();
        this._poll();
      }, 4);
      if (this._timer && typeof this._timer.unref === 'function') this._timer.unref();
    }
    _scheduleDelivery() {
      if (this.closed || this._deliveryScheduled) return;
      this._deliveryScheduled = true;
      queueMicrotask(() => this._deliver());
    }
    _deliver() {
      this._deliveryScheduled = false;
      if (this.closed) return;
      const entries = [];
      for (const [target, lastW] of this.targets) {
        const w = target._contentBoxWidth();
        if (lastW === null || w !== lastW) {
          this.targets.set(target, w);
          entries.push({
            target,
            contentRect: { x: 0, y: 0, top: 0, left: 0, width: w, height: 40 },
            borderBoxSize: [{ inlineSize: w, blockSize: 40 }],
            contentBoxSize: [{ inlineSize: w, blockSize: 40 }],
          });
        }
      }
      if (entries.length) this.cb(entries, this);
    }
    unobserve(target) {
      this.targets.delete(target);
      if (this.targets.size === 0 && this._timer) {
        clearTimeout(this._timer);
        this._timer = null;
      }
    }
    disconnect() {
      this.closed = true;
      this.targets.clear();
      if (this._timer) clearTimeout(this._timer);
      this._timer = null;
    }
  }

  const winListeners = {};
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    document: doc,
    location: { href: doc.baseURI, origin: 'http://127.0.0.1:8765', pathname: `/${caseId}/index.html` },
    navigator: { userAgent: 'mini-dom' },
    performance: { now: () => Date.now() },
    URL,
    URLSearchParams,
    Promise,
    FontFace: MiniFontFace,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    requestAnimationFrame: (cb) => setTimeout(() => cb(Date.now()), 4),
    cancelAnimationFrame: (id) => clearTimeout(id),
    Event: class {
      constructor(type, init = {}) { return makeMiniEvent(type, init); }
    },
    MouseEvent: class {
      constructor(type, init = {}) { return makeMiniEvent(type, init); }
    },
    PointerEvent: class {
      constructor(type, init = {}) { return makeMiniEvent(type, init); }
    },
    CustomEvent: class {
      constructor(type, init = {}) { return makeMiniEvent(type, init); }
    },
    MutationObserver: MiniMutationObserver,
    ResizeObserver: MiniResizeObserver,
    getComputedStyle(el) {
      const cs = el._computedStyleObject();
      const svgAttr = (name) => (el.attrs && el.attrs[name] !== undefined ? el.attrs[name] : undefined);
      const defaults = {
        zIndex: 'auto',
        color: 'rgb(0, 0, 0)',
        filter: 'none',
        boxShadow: 'none',
        wordSpacing: '0px',
        fontStretch: 'normal',
        fontVariantNumeric: 'normal',
        opacity: '1',
        display: 'block',
      };
      const readProp = (name) => {
        const kebab = normPropName(name);
        const camel = kebabToCamel(kebab);
        if (cs[kebab] !== undefined) return String(cs[kebab]);
        if (cs[camel] !== undefined) return String(cs[camel]);
        if (kebab === 'fill') return svgAttr('fill') ? hexToRgbString(svgAttr('fill')) : 'rgb(0, 0, 0)';
        if (kebab === 'stroke') return svgAttr('stroke') ? hexToRgbString(svgAttr('stroke')) : 'none';
        if (defaults[camel] !== undefined) return defaults[camel];
        return '';
      };
      return new Proxy({}, {
        get(_t, prop) {
          if (prop === 'getPropertyValue') return (name) => readProp(name);
          if (typeof prop === 'string') return readProp(prop);
          return undefined;
        },
      });
    },
    _listeners: winListeners,
    addEventListener(type, fn, opts) { MiniElement.prototype.addEventListener.call(this, type, fn, opts); },
    removeEventListener(type, fn, opts) { MiniElement.prototype.removeEventListener.call(this, type, fn, opts); },
    dispatchEvent(evt) { return MiniElement.prototype.dispatchEvent.call(this, evt); },
  };
  doc.defaultView = sandbox;
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  return { sandbox, doc };
}

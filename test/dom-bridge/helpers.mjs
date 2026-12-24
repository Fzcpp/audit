import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function findTyporaRoot() {
  if (process.env.AUDIT_TYPORA_ROOT && fs.existsSync(path.join(process.env.AUDIT_TYPORA_ROOT, 'compat/src/ui/tree.js'))) {
    return process.env.AUDIT_TYPORA_ROOT;
  }
  // Walk up from worktree to main checkout root via .git file/dir.
  let dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
  for (let i = 0; i < 12; i += 1) {
    const gitEntry = path.join(dir, '.git');
    if (fs.existsSync(gitEntry)) {
      const candidate = path.join(dir, 'typora-wt-audit');
      if (fs.existsSync(path.join(candidate, 'package.json')) && fs.existsSync(path.join(candidate, 'compat/src/ui/tree.js'))) {
        try {
          const pkg = JSON.parse(fs.readFileSync(path.join(candidate, 'package.json'), 'utf8'));
          if (pkg.name === 'typora') return candidate;
        } catch { /* keep walking */ }
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function createFakeDomEnv(options = {}) {
  const calls = {
    appendChild: 0,
    removeChild: 0,
    insertBefore: 0,
    styleSetTrap: 0,
    innerHTMLSet: 0,
    markDirty: 0,
    dirtyKinds: [],
    invalidateComputed: 0,
    startImgLoad: 0,
    srcLoads: [],
    constructorCalls: 0,
  };

  const StyleClass = options.StyleClass || class FakeStyle {
    constructor(node) {
      this.node = node;
      this._values = Object.create(null);
      return new Proxy(this, {
        get(target, prop) {
          if (prop in target) return target[prop];
          return target._values[prop];
        },
        set(target, prop, value) {
          calls.styleSetTrap += 1;
          target._values[String(prop)] = value;
          if (target.node && target.node.markDirty) target.node.markDirty('layout');
          return true;
        },
      });
    }
  };

  const ClassListClass = options.ClassListClass || class FakeClassList {
    constructor(node) { this.node = node; }
    add(...names) { for (const n of names) this.node._classes.add(String(n)); }
    remove(...names) { for (const n of names) this.node._classes.delete(String(n)); }
    contains(name) { return this.node._classes.has(String(name)); }
    get value() { return Array.from(this.node._classes).join(' '); }
    set value(v) {
      this.node._classes = new Set(String(v || '').split(/\s+/).filter(Boolean));
      this.node.markDirty('layout');
    }
    toString() { return this.value; }
  };

  class FakeUINode {
    constructor(tag = 'div') {
      calls.constructorCalls += 1;
      this.tagName = String(tag).toUpperCase();
      this.nodeType = this.tagName === '#TEXT' ? 3 : 1;
      this._id = '';
      this.attrs = {};
      this.data = {};
      this._classes = new Set();
      this.style = new StyleClass(this);
      this.classList = new ClassListClass(this);
      this._children = [];
      this.parentElement = null;
      this.parentNode = null;
      this._text = '';
      this._hidden = false;
      this.dirty = { layout: true, paint: true };
      this.layout = { x: 0, y: 0, w: 0, h: 0 };
      this._listeners = new Map();
      this._computed = null;
      this._computedStale = null;
      this._computedTouched = false;
      this._frame = null;
      this.inheritRev = 0;
    }

    get id() { return this._id; }
    set id(v) { this._id = String(v); this.markDirty('style'); this.markDirty('layout'); }
    get ownerDocument() {
      if (this._ownerDocument) return this._ownerDocument;
      let n = this;
      while (n.parentElement) n = n.parentElement;
      return n._ownerDocument || null;
    }
    get className() { return this.classList.value; }
    set className(v) { this.classList.value = v; }
    get src() { return this.attrs.src || ''; }
    set src(v) {
      this.attrs.src = String(v);
      this.markDirty('layout');
      if (this.tagName === 'IMG') {
        calls.startImgLoad += 1;
        calls.srcLoads.push(String(v));
      }
    }
    get innerHTML() { return this.textContent; }
    set innerHTML(v) {
      calls.innerHTMLSet += 1;
      this.textContent = v;
    }
    get textContent() {
      if (this.nodeType === 3) return this._text;
      return this._children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      for (const c of this._children) c.parentElement = null;
      this._children = [];
      this._text = String(v || '');
    }
    get hidden() { return this._hidden; }
    set hidden(v) { this._hidden = !!v; this.attrs.hidden = v ? '' : undefined; this.markDirty('layout'); }

    appendChild(child) {
      calls.appendChild += 1;
      child.parentElement = this;
      child.parentNode = this;
      this._children.push(child);
      this.markDirty('layout');
      child._paintSource = true;
      if (this._paintSourcesSet) this._paintSourcesSet.add(child);
      return child;
    }
    insertBefore(child, ref) {
      calls.insertBefore += 1;
      child.parentElement = this;
      child.parentNode = this;
      const idx = this._children.indexOf(ref);
      if (idx === -1) this._children.push(child);
      else this._children.splice(idx, 0, child);
      this.markDirty('layout');
      return child;
    }
    removeChild(child) {
      calls.removeChild += 1;
      const idx = this._children.indexOf(child);
      if (idx !== -1) this._children.splice(idx, 1);
      child.parentElement = null;
      child.parentNode = null;
      this.markDirty('layout');
      return child;
    }
    markDirty(kind) {
      calls.markDirty += 1;
      calls.dirtyKinds.push(kind);
      if (this.dirty) {
        this.dirty[kind] = true;
        this.dirty.paint = true;
      }
      if (kind === 'style' || kind === 'layout') this.invalidateComputed();
    }
    invalidateComputed() {
      calls.invalidateComputed += 1;
      this._computed = null;
      for (const c of this._children) c.invalidateComputed();
    }
    setAttribute(name, value) {
      this.attrs[String(name)] = String(value);
      this.markDirty('layout');
    }
    removeAttribute(name) {
      delete this.attrs[String(name)];
      this.markDirty('layout');
    }
    getAttribute(name) { return this.attrs[String(name)]; }
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, String(name)); }
    matches(selector) {
      const s = String(selector).trim();
      if (s.startsWith('.')) return this._classes.has(s.slice(1));
      if (s.startsWith('#')) return this._id === s.slice(1);
      if (s.startsWith('[') && s.endsWith(']')) {
        const eq = s.slice(1, -1).split('=');
        const k = eq[0].trim();
        if (!this.hasAttribute(k)) return false;
        return eq[1] === undefined || String(this.attrs[k]) === eq[1].replace(/^['"]|['"]$/g, '');
      }
      return this.tagName.toLowerCase() === s.toLowerCase();
    }
  }

  function makeNode(tag, extra = {}) {
    const node = new FakeUINode(tag);
    Object.assign(node, extra);
    return node;
  }

  return { UINode: FakeUINode, Style: StyleClass, ClassList: ClassListClass, calls, makeNode };
}

// Lazy UINode factory and atomic compiled-subtree attach (docs/05 §5.1–§5.3, ADR-008).
// Pure JS: no Node builtins, no global document/window, no direct import of tree.js.
//
// Why typora tree.js at c8b2f04 is wrong:
// - `parseFragment` (tree.js:1110-1201) does `new UINode(tag)` plus per-node setters
//   (`node.id`, `node.className`, `node.style[...]` via Style Proxy, `node.src` which
//   fires `startImgLoad` BEFORE `append(node)` at :1191/:1196, `setAttribute` for every
//   other attr), and its internal `append` closure calls `.appendChild(node)` at :1116
//   for EVERY nested node.
// - `appendChild` (tree.js:4529-4546) triggers `recordStructureMutation`,
//   `markDirtyAggregate('layout')` (walks to root, bumps LAYOUT_VERSION),
//   `child.markDirtySource('layout')` (adds EVERY node — including detached offscreen
//   descendants — into module-private `PAINT_SOURCES` and sets `_paintSource = true`,
//   which `TREE_MUTATION_SUSPEND` does NOT suppress because `:5194-5195` runs outside
//   the pushTreeMutation guard!), `invalidateSelectorCache()` per element, and under
//   `APPEND_INVALIDATES_COMPUTED` recursive `invalidateComputed` on self + all
//   ancestors. Later, `takeInvalidations(root)` filters by CURRENT attachment
//   (`rust-backend.js:2185,2191`) so un-drained offscreen records replay onto root.
// - B4 measured skeleton + setter cloning at only 0.82–1.0× speedup, whereas direct
//   field writes reach 3.24–4.91× in detached Node microbenchmarks (05 §5.1).
//
// How this bridge fixes it:
// - `createLazyNodeFactory` uses `Object.create(UINodeClass.prototype)` (real prototype
//   and `instanceof`, so `shim.js:501` sees `.style` and never falls back to `root`) and
//   writes constructor-shaped own fields directly. It never calls `appendChild`, never
//   writes `innerHTML`, never writes through the `style` Proxy set trap (writes
//   `style._values` instead), and avoids `id`/`src`/`className`/`hidden` prototype
//   setters (writes `_id`, `_classes`, `attrs.src`, `_hidden` directly). `ownerDocument`
//   on real UINode is a getter-only accessor (`tree.js:4053`) — plain assignment throws
//   a TypeError in strict mode, so we write `_ownerDocument` (which that getter reads)
//   and define an own data property only when `ownerDocument` is not an accessor.
// - `initHostProxies(node, spec)` hook (or injected `Style` / `ClassList` classes)
//   attaches the real host `new Style(node)` Proxy / `new ClassList(node)` instances.
// - Special tags: `<canvas>` routes through `options.canvasFactory` / `initCanvasNode`
//   hook (`createCanvasNode` in host adapter); `<img>` stores raw relative `src` in
//   `attrs.src` and defers `startImgLoad(node, src, false)` to the post-mount commit
//   step via adapter hooks.
// - `attachCompiledSubtree` runs all offscreen creation + direct `_children`/`parentElement`
//   linking inside injected `adapter.suspend(fn)` (or `adapter.suspendMutations(fn)`),
//   then AFTER suspend exits records ONE merged structure mount via
//   `adapter.recordMount(parent, children)` and ONE parent dirty mark via
//   `adapter.markParentDirty(parent)`. Zero internal nodes are put into PAINT_SOURCES
//   and zero offscreen mutation records are produced during suspended linking.

import { attachComputedCache } from './computed-cache.mjs';
import { stylePropKey, parseClassTokens, setOwnAttr } from './value-guards.mjs';

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
]);

export function setOwnerDocumentSafe(node, doc) {
  if (!node || (typeof node !== 'object' && typeof node !== 'function')) return;
  try { node._ownerDocument = doc || null; } catch { /* frozen/hostile node: never throw */ }
  let proto;
  let desc;
  try {
    proto = Object.getPrototypeOf(node);
    desc = proto ? Object.getOwnPropertyDescriptor(proto, 'ownerDocument') : null;
  } catch {
    return;
  }
  if (desc && desc.get && !desc.set) {
    // Prototype getter-only (real UINode tree.js:4053): never shadow with an own data
    // property — the getter reads _ownerDocument and walks parentElement on its own.
    return;
  }
  if (desc && desc.set) {
    try { node.ownerDocument = doc || null; } catch { /* ignore */ }
  } else if (!desc) {
    // Plain object without an ownerDocument getter: plain field is safe and expected.
    try { node.ownerDocument = doc || null; } catch { /* frozen/hostile node */ }
  }
}

function hierarchyCycleError() {
  const err = new Error('linkChildDirect: cannot insert a node into itself or one of its descendants (cycle)');
  err.name = 'HierarchyRequestError';
  return err;
}

function assertNoHierarchyCycle(parent, child) {
  if (!parent || !child) return;
  let cur = parent;
  // Unreadable/repeating parent links fail closed: a getter that throws or
  // an ancestry that revisits a node cannot be proven acyclic, so refuse
  // the insertion instead of silently linking a possible cycle. The
  // 10000-step cap only bounds work on corrupt (already cyclic) chains —
  // acyclic walks terminate at the root long before it.
  const seen = new Set();
  let guard = 0;
  while (cur) {
    if (cur === child) throw hierarchyCycleError();
    if (seen.has(cur)) throw hierarchyCycleError();
    seen.add(cur);
    if (guard++ >= 10000) throw hierarchyCycleError();
    let next;
    try {
      next = cur.parentElement || cur.parentNode || null;
    } catch {
      throw hierarchyCycleError();
    }
    cur = next;
  }
}

export function linkChildDirect(parent, child, index = -1) {
  if (!parent || (typeof parent !== 'object' && typeof parent !== 'function')) {
    throw new TypeError('linkChildDirect: parent node is required');
  }
  if (!child || (typeof child !== 'object' && typeof child !== 'function')) {
    throw new TypeError('linkChildDirect: child node is required');
  }
  assertNoHierarchyCycle(parent, child);
  if (!Array.isArray(parent._children)) parent._children = [];
  const kids = parent._children;
  const insertAt = typeof index === 'number' && Number.isFinite(index) ? Math.trunc(index) : -1;

  // Already linked under this exact parent: never duplicate in _children.
  if (child.parentElement === parent || child.parentNode === parent) {
    const firstIdx = kids.indexOf(child);
    // Remove any duplicate entries first.
    for (let i = kids.length - 1; i >= 0; i -= 1) {
      if (kids[i] === child && i !== firstIdx) kids.splice(i, 1);
    }
    const currentIdx = kids.indexOf(child);
    if (currentIdx !== -1) {
      if (insertAt < 0 || insertAt >= kids.length) {
        // Append to end: already at end -> no-op; otherwise move to end.
        if (currentIdx === kids.length - 1) {
          child.parentElement = parent;
          child.parentNode = parent;
          return child;
        }
        kids.splice(currentIdx, 1);
        kids.push(child);
      } else {
        if (currentIdx === insertAt) {
          child.parentElement = parent;
          child.parentNode = parent;
          return child;
        }
        kids.splice(currentIdx, 1);
        kids.splice(insertAt, 0, child);
      }
      child.parentElement = parent;
      child.parentNode = parent;
      if (parent._ownerDocument && !child._ownerDocument) child._ownerDocument = parent._ownerDocument;
      return child;
    }
  }

  if (child.parentElement && child.parentElement !== parent) {
    unlinkChildDirect(child);
  } else {
    // Also detach from parentNode if it differs.
    if (child.parentNode && child.parentNode !== parent && child.parentNode._children) {
      const pnKids = child.parentNode._children;
      const pnIdx = pnKids.indexOf(child);
      if (pnIdx !== -1) pnKids.splice(pnIdx, 1);
    }
  }
  // Ensure child isn't already in kids (e.g. stale parentElement pointer).
  const staleIdx = kids.indexOf(child);
  if (staleIdx !== -1) kids.splice(staleIdx, 1);

  if (insertAt < 0 || insertAt >= kids.length) {
    kids.push(child);
  } else {
    kids.splice(insertAt, 0, child);
  }
  child.parentElement = parent;
  child.parentNode = parent;
  if (parent._ownerDocument && !child._ownerDocument) {
    child._ownerDocument = parent._ownerDocument;
  }
  return child;
}

// Detach from BOTH parent pointers: real hosts (dom-storage-adapter) keep
// parentElement and parentNode as distinct live views, so clearing only the
// parentElement list would leave the child visibly linked under parentNode.
function detachChildFromList(child, parent) {
  if (!parent) return;
  let kids;
  try { kids = parent._children; } catch { return; }
  if (!Array.isArray(kids)) return;
  for (let i = kids.length - 1; i >= 0; i -= 1) {
    if (kids[i] === child) kids.splice(i, 1);
  }
}

export function unlinkChildDirect(child) {
  if (!child || (typeof child !== 'object' && typeof child !== 'function')) return;
  let peParent = null;
  let pnParent = null;
  try { peParent = child.parentElement || null; } catch {
    // Unreadable parent link: still try the other pointer and the null writes
    // below (best-effort) instead of leaking the hostile getter.
  }
  try { pnParent = child.parentNode || null; } catch { pnParent = null; }
  detachChildFromList(child, peParent);
  if (pnParent !== peParent) detachChildFromList(child, pnParent);
  try { child.parentElement = null; } catch { /* frozen/hostile child */ }
  try { child.parentNode = null; } catch { /* frozen/hostile child */ }
}

function splitCssDeclarationsSafe(text) {
  const out = [];
  const s = String(text || '');
  let start = 0;
  let depth = 0;
  let quote = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(') { depth += 1; continue; }
    if (ch === ')' && depth > 0) { depth -= 1; continue; }
    if (ch === ';' && depth === 0) {
      out.push(s.slice(start, i));
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out;
}

export function parseInlineStyleSafe(styleInput) {
  const values = Object.create(null);
  if (!styleInput) return values;
  if (typeof styleInput === 'string') {
    for (const part of splitCssDeclarationsSafe(styleInput)) {
      let depth = 0;
      let quote = '';
      let colon = -1;
      for (let i = 0; i < part.length; i += 1) {
        const ch = part[i];
        if (quote) {
          if (ch === quote) quote = '';
          continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; continue; }
        if (ch === '(') depth += 1;
        else if (ch === ')' && depth > 0) depth -= 1;
        else if (ch === ':' && depth === 0) { colon = i; break; }
      }
      if (colon < 0) continue;
      const key = part.slice(0, colon).trim();
      const value = part.slice(colon + 1).trim();
      if (key && value) values[stylePropKey(key)] = value;
    }
    return values;
  }
  if (typeof styleInput === 'object') {
    // A throwing key enumeration or value getter degrades to "property
    // skipped" (same containment as value-guards): the remaining readable
    // declarations still land instead of aborting the whole build.
    let keys;
    try { keys = Object.keys(styleInput); } catch { return values; }
    for (const k of keys) {
      let v;
      try { v = styleInput[k]; } catch { continue; }
      if (v === undefined || v === null || v === '') continue;
      values[stylePropKey(k)] = typeof v === 'string' ? v.trim() : v;
    }
  }
  return values;
}

function isNodeLikeObject(obj, UINodeClass) {
  if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return false;
  if (UINodeClass) {
    let isInstance = false;
    try { isInstance = obj instanceof UINodeClass; } catch { isInstance = false; }
    if (isInstance) return true;
  }
  try {
    return !!(Array.isArray(obj._children) && ('parentElement' in obj || obj.tagName) && obj.tagName !== undefined
      && (obj.nodeType === 1 || obj.nodeType === 3 || obj.nodeType === 11) && !('tag' in obj && !obj.attrs));
  } catch {
    return false;
  }
}

function normalizeSpecKind(spec) {
  const nodeType = spec.nodeType;
  const rawTag = spec.tag ?? spec.tagName ?? spec.name ?? spec.type ?? 'div';
  const rawTagStr = String(rawTag);
  // An empty/whitespace tag is a programmer error, not a nameless element:
  // fall back to the same default the missing-tag path uses.
  const tagStr = rawTagStr.trim() === '' ? 'div' : rawTagStr;
  const isText = nodeType === 3 || spec.type === 'text' || tagStr.toLowerCase() === '#text';
  return {
    isText,
    tagLower: isText ? '#text' : tagStr.toLowerCase(),
    tagUpper: isText ? '#TEXT' : tagStr.toUpperCase(),
    nodeType: isText ? 3 : (nodeType === 11 ? 11 : 1),
  };
}

function collectClassTokens(spec) {
  const out = new Set();
  const pushVal = (v) => {
    if (v == null || v === false) return;
    if (Array.isArray(v)) {
      for (const item of v) pushVal(item);
      return;
    }
    for (const t of parseClassTokens(v)) out.add(t);
  };
  pushVal(spec.class);
  if (spec.classes !== undefined) pushVal(spec.classes);
  if (spec.className !== undefined) pushVal(spec.className);
  if (spec.attrs && typeof spec.attrs === 'object' && spec.attrs.class !== undefined && spec.class === undefined && spec.className === undefined && spec.classes === undefined) {
    pushVal(spec.attrs.class);
  }
  return out;
}

const SVG_CAMEL_ATTRS = Object.freeze({
  viewbox: 'viewBox',
  preserveaspectratio: 'preserveAspectRatio',
  refx: 'refX',
  refy: 'refY',
  gradientunits: 'gradientUnits',
  gradienttransform: 'gradientTransform',
  patternunits: 'patternUnits',
  patterntransform: 'patternTransform',
  patterncontentunits: 'patternContentUnits',
  clippathunits: 'clipPathUnits',
  maskunits: 'maskUnits',
  maskcontentunits: 'maskContentUnits',
  filterunits: 'filterUnits',
  primitiveunits: 'primitiveUnits',
  textlength: 'textLength',
  lengthadjust: 'lengthAdjust',
  startoffset: 'startOffset',
  markerunits: 'markerUnits',
  markerwidth: 'markerWidth',
  markerheight: 'markerHeight',
  stddeviation: 'stdDeviation',
  basefrequency: 'baseFrequency',
  numoctaves: 'numOctaves',
  kernelmatrix: 'kernelMatrix',
  kernelunitlength: 'kernelUnitLength',
  surfacescale: 'surfaceScale',
  specularexponent: 'specularExponent',
  specularconstant: 'specularConstant',
  diffuseconstant: 'diffuseConstant',
  limitingconeangle: 'limitingConeAngle',
  pathlength: 'pathLength',
  keypoints: 'keyPoints',
  keysplines: 'keySplines',
  keytimes: 'keyTimes',
  calcmode: 'calcMode',
  zoomandpan: 'zoomAndPan',
  attributename: 'attributeName',
  attributetype: 'attributeType',
  repeatcount: 'repeatCount',
  repeatdur: 'repeatDur',
});

function attrMapKey(rawKey, preserveCase, isSvg) {
  if (preserveCase) return rawKey;
  const lower = rawKey.toLowerCase();
  if (isSvg) return rawKey;
  const canonical = Object.prototype.hasOwnProperty.call(SVG_CAMEL_ATTRS, lower)
    ? SVG_CAMEL_ATTRS[lower]
    : undefined;
  return canonical !== undefined ? canonical : lower;
}

const FACTORY_META_KEYS = new Set([
  'tag', 'tagName', 'name', 'type', 'nodeType', 'id', 'role', 'class', 'classes', 'className',
  'attrs', 'style', 'styles', 'inlineStyle', 'children', '_children', '_text', 'text', 'textContent',
  'computed', 'computedStyle', 'slot', 'slotIndex', 'templateNodeIndex', 'identity',
  'parentIndex', 'data', 'dataAttrs', 'pseudo', 'box', 'layout', 'contentLayout',
  'ownerDocument', 'canvasRef', 'forceNew', 'slotHandle', 'slotKey',
  'initCanvasNode', 'tagHook',
]);

function collectAttrMap(spec, isText, preserveCase) {
  const attrs = {};
  const isSvg = String(spec.tag || spec.tagName || spec.name || '').toLowerCase() === 'svg'
    || spec.namespaceURI === 'http://www.w3.org/2000/svg'
    || spec._namespace === 'http://www.w3.org/2000/svg';
  const src = spec.attrs;
  if (src && typeof src === 'object') {
    for (const rawKey of Object.keys(src)) {
      const lower = rawKey.toLowerCase();
      if (lower === 'class' || lower === 'classname') continue;
      if (lower === 'id') continue;
      if (lower === 'style') continue;
      const key = attrMapKey(rawKey, preserveCase, isSvg);
      const val = src[rawKey];
      if (val === undefined || val === null) continue;
      if (typeof val !== 'string' && typeof val !== 'number' && typeof val !== 'boolean') continue;
      if (val === false) continue;
      setOwnAttr(attrs, key, String(val));
    }
  }
  for (const key of Object.keys(spec)) {
    if (FACTORY_META_KEYS.has(key)) continue;
    const lower = key.toLowerCase();
    if (lower === 'id' || lower === 'class' || lower === 'classname' || lower === 'style') continue;
    if (lower === 'key' || lower === 'namespaceuri') continue;
    if ((key.startsWith('_') && key !== '__proto__') || key.startsWith('on')) continue;
    if (key === 'hidden' || key === 'src') {
      const val = spec[key];
      if (val === undefined || val === null) continue;
      if (key === 'hidden') {
        if (val === false) continue;
        const attrKey = attrMapKey(key, preserveCase, isSvg);
        setOwnAttr(attrs, attrKey, val === true || val === '' ? '' : String(val));
      } else if (val !== '') {
        const valType = typeof val;
        if (valType === 'string' || valType === 'number' || valType === 'boolean') {
          setOwnAttr(attrs, attrMapKey(key, preserveCase, isSvg), String(val));
        }
      }
      continue;
    }
    const val = spec[key];
    if (val === undefined || val === null) continue;
    const valType = typeof val;
    if (valType !== 'string' && valType !== 'number' && valType !== 'boolean') continue;
    if (val === false) continue;
    const attrKey = attrMapKey(key, preserveCase, isSvg);
    if (attrKey !== undefined) setOwnAttr(attrs, attrKey, String(val));
  }
  if (spec.dataAttrs && typeof spec.dataAttrs === 'object') {
    for (const dk of Object.keys(spec.dataAttrs)) {
      const attrName = 'data-' + dk.replace(/[A-Z]/g, (ch) => '-' + ch.toLowerCase());
      setOwnAttr(attrs, attrName, String(spec.dataAttrs[dk]));
    }
  }
  if (isText) {
    for (const k of Object.keys(attrs)) delete attrs[k];
  }
  if (spec.src !== undefined && spec.src !== null && spec.src !== '') {
    setOwnAttr(attrs, 'src', String(spec.src));
  }
  return attrs;
}

// Elements drained from one-shot child iterables (generators) by the
// attach pre-vetting walk, keyed by the iterable itself. The factory
// reads the snapshot back so vetting never starves its own build.
const iteratedChildrenSnapshots = new WeakMap();

// Hard bound for draining a single iterable children collection. Tens of
// thousands is far above any real children list; an infinite generator
// must fail fast with a named error instead of hanging the vetting gate
// (or a direct factory build) forever.
const MAX_ITERABLE_CHILDREN = 10000;

function oversizedIterableError(context) {
  return new TypeError(`${context}: iterable children exceed the maximum of ${MAX_ITERABLE_CHILDREN} elements`);
}

function drainIterableChildrenWithIterator(iterable, iteratorFn, context) {
  const iterator = iteratorFn.call(iterable);
  const elements = [];
  while (true) {
    const step = iterator.next();
    if (!step || step.done) break;
    if (elements.length >= MAX_ITERABLE_CHILDREN) {
      try { if (typeof iterator.return === 'function') iterator.return(); } catch { /* ignore */ }
      throw oversizedIterableError(context);
    }
    elements.push(step.value);
  }
  return { elements, iterator };
}

function drainIterableChildren(iterable, iteratorFn, context) {
  return drainIterableChildrenWithIterator(iterable, iteratorFn, context).elements;
}

function isOneShotIterable(iterable) {
  if (!iterable || (typeof iterable !== 'object' && typeof iterable !== 'function')) return false;
  try {
    const iteratorFn = iterable[Symbol.iterator];
    if (typeof iteratorFn !== 'function') return false;
    if (Array.isArray(iterable)) return false;
    try {
      const iterator = iteratorFn.call(iterable);
      if (iterator === iterable) return true;
    } catch { return false; }
  } catch { return false; }
  return false;
}

function sharedOneShotIterableError() {
  return new TypeError('attachCompiledSubtree: the same one-shot iterable children collection is reused by more than one spec in a single attach');
}

function isSlotKey(value) {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

export function createLazyNodeFactory(UINodeClass, options = {}) {
  if (typeof UINodeClass !== 'function') {
    throw new TypeError('createLazyNodeFactory: UINodeClass must be a constructor/class');
  }
  const opts = options || {};
  const styleClass = opts.Style || opts.StyleClass || null;
  const classListClass = opts.ClassList || opts.ClassListClass || null;
  const defaultOwnerDocument = opts.ownerDocument !== undefined ? opts.ownerDocument : null;
  const preserveCase = opts.preserveAttrCase === true;
  const slotCache = opts.identityCache instanceof WeakMap ? opts.identityCache : new WeakMap();
  const nodeToSlot = new WeakMap();
  const createdNodesSet = new WeakSet();
  const statsInternal = { totalCreated: 0 };

  function createStyleObject(node) {
    if (typeof opts.createStyle === 'function') {
      return opts.createStyle(node);
    }
    if (styleClass) {
      return new styleClass(node);
    }
    const existing = node.style;
    if (existing && typeof existing === 'object') return existing;
    return { node, _values: Object.create(null) };
  }

  function createClassListObject(node) {
    if (typeof opts.createClassList === 'function') {
      return opts.createClassList(node);
    }
    if (classListClass) {
      return new classListClass(node);
    }
    return {
      node,
      add(...names) {
        for (const n of names) {
          const s = String(n || '').trim();
          if (s) node._classes.add(s);
        }
      },
      remove(...names) {
        for (const n of names) node._classes.delete(String(n || '').trim());
      },
      toggle(name, force) {
        const cls = String(name);
        const on = force === undefined ? !node._classes.has(cls) : !!force;
        if (on) node._classes.add(cls); else node._classes.delete(cls);
        return on;
      },
      replace(oldName, newName) {
        const a = String(oldName);
        const b = String(newName);
        if (!node._classes.has(a)) return false;
        node._classes.delete(a);
        node._classes.add(b);
        return true;
      },
      contains: (name) => node._classes.has(String(name)),
      item(index) { return Array.from(node._classes)[index] ?? null; },
      get length() { return node._classes.size; },
      toString() { return Array.from(node._classes).join(' '); },
      get value() { return Array.from(node._classes).join(' '); },
      set value(v) {
        node._classes = new Set(String(v || '').split(/\s+/).filter(Boolean));
      },
      [Symbol.iterator]() { return node._classes[Symbol.iterator](); },
    };
  }

  function createTextNode(textValue, extra = {}) {
    const node = Object.create(UINodeClass.prototype);
    initializeFields(node, {
      tag: '#text',
      nodeType: 3,
      text: textValue == null ? '' : String(textValue),
      ...extra,
    });
    statsInternal.totalCreated += 1;
    createdNodesSet.add(node);
    return node;
  }

  function initializeFields(node, spec) {
    const kind = normalizeSpecKind(spec);
    const attrs = collectAttrMap(spec, kind.isText, preserveCase);
    const tokens = collectClassTokens(spec);
    const classListInstance = classListClass ? new classListClass(node) : null;

    // Constructor-shaped fields (UINode ctor tree.js:3984-4017) — direct writes only.
    node.tagName = kind.tagUpper;
    node.nodeType = kind.nodeType;
    let idCandidate = '';
    try {
      idCandidate = spec.id !== undefined && spec.id !== null
        ? spec.id
        : (spec.attrs && spec.attrs.id !== undefined && spec.attrs.id !== null ? spec.attrs.id : '');
    } catch { idCandidate = ''; }
    node._id = String(idCandidate || '');
    node.role = spec.role !== undefined ? spec.role : (attrs.role !== undefined ? attrs.role : null);
    node.attrs = attrs;
    node.data = spec.data && typeof spec.data === 'object' ? { ...spec.data } : {};
    node._classes = new Set(tokens); // fresh Set per node — never shared mutable Set
    node._children = [];
    node.parentElement = null;
    node.parentNode = null;
    node._text = kind.isText
      ? String(spec.text !== undefined ? spec.text : (spec._text !== undefined ? spec._text : (spec.textContent !== undefined ? spec.textContent : '')))
      : '';
    node._hidden = spec.hidden === '' || spec.hidden === true
      ? true
      : (spec.hidden !== undefined && spec.hidden !== null && spec.hidden !== false
        ? !!spec.hidden
        : Object.prototype.hasOwnProperty.call(attrs, 'hidden'));
    if (node._hidden) {
      setOwnAttr(attrs, 'hidden', Object.prototype.hasOwnProperty.call(attrs, 'hidden') && attrs.hidden !== '' ? attrs.hidden : '');
    } else if (Object.prototype.hasOwnProperty.call(attrs, 'hidden')) {
      delete attrs.hidden;
    }

    // Host proxies BEFORE computed/style population when initHostProxies supplies them.
    if (typeof opts.initHostProxies === 'function') {
      opts.initHostProxies(node, spec);
    }
    const styleAlreadyInjected = styleClass
      && typeof opts.initHostProxies === 'function'
      && opts.preferStyleClass !== true;
    if (!node.style) {
      node.style = createStyleObject(node);
    } else if (styleClass && !styleAlreadyInjected && !(node.style instanceof styleClass)) {
      node.style = createStyleObject(node);
    }
    if (!node.style || (typeof node.style !== 'object' && typeof node.style !== 'function')) {
      node.style = { node, _values: Object.create(null) };
    }
    if (!node.classList) {
      node.classList = classListInstance || createClassListObject(node);
    }

    node.dirty = { layout: true, paint: true };
    node.layout = { x: 0, y: 0, w: 0, h: 0 };
    node.contentLayout = { x: 0, y: 0, w: 0, h: 0 };
    node._listeners = new Map();
    node._clip = false;
    node._focused = false;
    node._focusVisible = false;
    node._computed = null;
    node._computedStale = null;
    node._computedTouched = false;
    node._bootRuleKeys = null;
    node.baseStyle = null;
    node._frame = null;
    node.inheritRev = 0;
    node._selfStyleInvalid = false;
    node._computedInvalid = false;

    setOwnerDocumentSafe(node, spec.ownerDocument !== undefined ? spec.ownerDocument : defaultOwnerDocument);

    // Inline style: write into style._values directly (never trigger Style Proxy set trap).
    const styleBag = node.style._values && typeof node.style._values === 'object'
      ? node.style._values
      : (node.style._values = Object.create(null));
    const styleInput = spec.style !== undefined ? spec.style : (spec.inlineStyle !== undefined ? spec.inlineStyle : (spec.styles !== undefined ? spec.styles : spec.attrs && spec.attrs.style));
    const parsedStyle = parseInlineStyleSafe(styleInput);
    for (const key of Object.keys(parsedStyle)) {
      const val = parsedStyle[key];
      styleBag[key] = val;
      if (key === 'backgroundImage' || key === 'background') {
        node._inlineBackground = String(val == null ? '' : val).indexOf('url(') !== -1;
      }
      if (typeof opts.noteInlineCssVarUsage === 'function' && String(val).indexOf('var(') !== -1) {
        opts.noteInlineCssVarUsage(key, val);
      }
    }

    // Pre-attached frozen/shared _computed via options.computedFor (reference shared!).
    const computedSource = spec.computed !== undefined ? spec.computed : spec.computedStyle;
    let computedVal = computedSource;
    if (typeof computedSource === 'function') computedVal = computedSource(node, spec);
    else if (computedSource === undefined && typeof opts.computedFor === 'function') {
      computedVal = opts.computedFor(spec, node);
    }
    if ((computedVal === undefined || computedVal === null) && computedSource === undefined && typeof opts.computedFor === 'function') {
      const alt = opts.computedFor(kind.tagUpper, spec, node);
      if (alt !== undefined && alt !== null) computedVal = alt;
    }
    if (computedVal !== undefined && computedVal !== null) {
      const meta = typeof opts.computedMetaFor === 'function' ? (opts.computedMetaFor(spec, node) || {}) : {};
      attachComputedCache(node, Object.assign({}, meta, {
        computed: computedVal,
        freeze: meta.freeze !== undefined ? meta.freeze : opts.freezeComputed === true,
      }));
    }

    // Special-tag initialization: canvas delegates to host hook/factory; img defers load to mount.
    if (!kind.isText && kind.tagLower === 'canvas') {
      if (typeof opts.initCanvasNode === 'function') {
        opts.initCanvasNode(node, spec);
      }
      if (spec.canvasRef !== undefined && !node.attrs.canvasRef) node.attrs.canvasRef = spec.canvasRef;
    }

    if (opts.tagHook && typeof opts.tagHook === 'function') {
      opts.tagHook(node, spec);
    }

    return node;
  }

  const activeSpecs = new Set();

  function createInternal(spec) {
    if (spec === null || spec === undefined) return null;
    if (isNodeLikeObject(spec, UINodeClass)) return spec;
    if (typeof spec === 'string' || typeof spec === 'number') {
      return createTextNode(String(spec));
    }
    if (typeof spec !== 'object') {
      throw new TypeError('createLazyNodeFactory: spec must be an object, string, or number');
    }
    if (Array.isArray(spec)) {
      throw new TypeError('createLazyNodeFactory: spec must be a node spec object, not an array');
    }
    // A spec whose children (transitively) contain itself is a programming
    // error; fail fast instead of overflowing the stack. Shared DAG specs
    // are fine: entries leave the active set when their build completes.
    if (activeSpecs.has(spec)) {
      throw new TypeError('createLazyNodeFactory: cyclic spec (a node spec contains itself in its children)');
    }
    activeSpecs.add(spec);
    try {
      return buildInternal(spec);
    } finally {
      activeSpecs.delete(spec);
    }
  }

  function buildInternal(spec) {
    const kind = normalizeSpecKind(spec);

    // Identity caching ONLY for explicit per-instance slot keys (never tag+class!).
    // Primitive slotHandle/slotKey values cannot key a WeakMap; they are ignored
    // (no caching) rather than leaking the engine's "Invalid value used as
    // weak map key" TypeError.
    const slotKey = spec.slotHandle !== undefined ? spec.slotHandle
      : (spec.slotKey !== undefined ? spec.slotKey
        : (typeof spec.identity !== 'undefined' && isSlotKey(spec.identity) ? spec.identity
          : (isSlotKey(spec.slot) && typeof spec.slot === 'object' ? spec.slot : null)));
    const useCache = opts.cacheIdentity !== false && isSlotKey(slotKey) && spec.forceNew !== true;
    if (useCache && slotCache.has(slotKey)) {
      return slotCache.get(slotKey);
    }

    let node;
    if (!kind.isText && kind.tagLower === 'canvas' && typeof opts.canvasFactory === 'function') {
      const canvasNode = opts.canvasFactory(spec, UINodeClass);
      if (canvasNode && isNodeLikeObject(canvasNode, UINodeClass)) {
        node = canvasNode;
        if (!node._children) node._children = [];
        if (!node.attrs) node.attrs = {};
        if (!node._classes) node._classes = new Set();
        if (!node._listeners) node._listeners = new Map();
        if (node.parentElement === undefined) node.parentElement = null;
        if (!node.data) node.data = {};
        if (node.dirty === undefined) node.dirty = { layout: true, paint: true };
        // Populate common fields on top of host canvas node without setters.
        if (spec.id !== undefined && spec.id !== null) node._id = String(spec.id);
        const tokens = collectClassTokens(spec);
        for (const t of tokens) node._classes.add(t);
        const attrs = collectAttrMap(spec, false, preserveCase);
        for (const ak of Object.keys(attrs)) setOwnAttr(node.attrs, ak, attrs[ak]);
        const canvasStyle = parseInlineStyleSafe(spec.style !== undefined ? spec.style : spec.inlineStyle);
        if (!node.style || !node.style._values) node.style = createStyleObject(node);
        for (const k of Object.keys(canvasStyle)) node.style._values[k] = canvasStyle[k];
        const computedVal = spec.computed !== undefined ? spec.computed : (typeof opts.computedFor === 'function' ? opts.computedFor(spec, node) : null);
        if (computedVal) attachComputedCache(node, { computed: computedVal, freeze: opts.freezeComputed === true });
        setOwnerDocumentSafe(node, spec.ownerDocument !== undefined ? spec.ownerDocument : defaultOwnerDocument);
        if (typeof opts.initCanvasNode === 'function') opts.initCanvasNode(node, spec);
      }
    }

    if (!node) {
      node = Object.create(UINodeClass.prototype);
      initializeFields(node, spec);
      statsInternal.totalCreated += 1;
      createdNodesSet.add(node);
    }

    if (!kind.isText && kind.tagLower !== 'canvas') {
      // Child lists come in three shapes: `children` array (or iterable),
      // `_children` array on host specs, and a single child spec. Strings and
      // non-iterable objects are programmer errors, not char-lists or silent
      // no-ops. The list is snapshotted so a hook mutating it mid-build
      // cannot skip or replay entries.
      const rawChildSpecs = spec.children !== undefined && spec.children !== null
        ? spec.children
        : (spec._children !== undefined && spec._children !== null ? spec._children : []);
      let childSpecs;
      if (Array.isArray(rawChildSpecs)) {
        childSpecs = rawChildSpecs.slice();
      } else if (typeof rawChildSpecs === 'string') {
        throw new TypeError('createLazyNodeFactory: spec.children must be an array or a single spec');
      } else if (typeof rawChildSpecs === 'object' || typeof rawChildSpecs === 'function') {
        let iteratorFn;
        let iteratorErr;
        try { iteratorFn = rawChildSpecs[Symbol.iterator]; } catch (e) { iteratorErr = e; }
        if (iteratorErr) throw iteratorErr;
        const snapshot = iteratedChildrenSnapshots.get(rawChildSpecs);
        if (snapshot !== undefined) {
          childSpecs = snapshot;
        } else if (typeof iteratorFn === 'function') {
          childSpecs = drainIterableChildren(rawChildSpecs, iteratorFn, 'createLazyNodeFactory: spec.children');
        } else if (isNodeLikeObject(rawChildSpecs, UINodeClass) || 'tag' in rawChildSpecs || 'tagName' in rawChildSpecs || 'type' in rawChildSpecs || rawChildSpecs.nodeType !== undefined || 'text' in rawChildSpecs || '_text' in rawChildSpecs || 'textContent' in rawChildSpecs || 'children' in rawChildSpecs || '_children' in rawChildSpecs || 'name' in rawChildSpecs || 'attrs' in rawChildSpecs || 'style' in rawChildSpecs || 'class' in rawChildSpecs || 'id' in rawChildSpecs) {
          childSpecs = [rawChildSpecs];
        } else {
          throw new TypeError('createLazyNodeFactory: spec.children must be an array or a single spec');
        }
      } else {
        throw new TypeError('createLazyNodeFactory: spec.children must be an array or a single spec');
      }
      for (const childSpec of childSpecs) {
        const childNode = createInternal(childSpec);
        if (childNode && childNode !== node) linkChildDirect(node, childNode);
      }
      // A prebuilt child that IS this fresh node (self-referential hostile
      // spec) is skipped above; dropping it means this build detaches
      // nothing and links no cycle.
    }

    if (useCache) {
      try { slotCache.set(slotKey, node); } catch { /* revoked/hostile slot key: skip caching */ }
      try { nodeToSlot.set(node, slotKey); } catch { /* revoked/hostile slot key */ }
    }
    return node;
  }

  function create(specOrTag, extraOptions) {
    if (typeof specOrTag === 'string') {
      if (specOrTag === '#text' || specOrTag === '#TEXT') {
        return createTextNode((extraOptions && extraOptions.text) || '', extraOptions || {});
      }
      const extra = extraOptions && typeof extraOptions === 'object' ? extraOptions : {};
      return createInternal({ ...extra, tag: specOrTag });
    }
    return createInternal(specOrTag);
  }

  create.create = create;
  create.createNode = create;
  create.createTextNode = createTextNode;
  create.UINodeClass = UINodeClass;
  create.cache = slotCache;
  create.stats = statsInternal;
  create.isCreatedByFactory = (n) => createdNodesSet.has(n);
  create.nodeForSlot = (slotKey, specOrFn) => {
    if (!isSlotKey(slotKey)) throw new TypeError('nodeForSlot: slotKey must be an object or function');
    let cached;
    try { cached = slotCache.has(slotKey) ? slotCache.get(slotKey) : undefined; } catch { cached = undefined; }
    if (cached !== undefined) return cached;
    const spec = typeof specOrFn === 'function' ? specOrFn(slotKey) : specOrFn;
    const specObj = typeof spec === 'string' ? { tag: spec } : Object.assign({}, spec || {}, { forceNew: true });
    const node = createInternal(specObj);
    try { slotCache.set(slotKey, node); } catch { /* revoked/hostile slot key: return uncached */ }
    try { nodeToSlot.set(node, slotKey); } catch { /* revoked/hostile slot key */ }
    return node;
  };
  create.peekSlot = (slotKey) => (isSlotKey(slotKey) && slotCache.has(slotKey) ? slotCache.get(slotKey) : undefined);
  create.slotOfNode = (node) => nodeToSlot.get(node);
  return create;
}

export function createNodeIdentityCache() {
  const bySlot = new WeakMap();
  const slotByNode = new WeakMap();
  // WeakMap keys must be objects/functions. Primitive slots degrade to the
  // empty answer / no-op instead of leaking engine TypeErrors; callers keep
  // single-instance semantics for every valid (object/function) slot.
  const usableKey = (k) => (typeof k === 'object' && k !== null) || typeof k === 'function';
  return {
    get(slot) { return usableKey(slot) ? bySlot.get(slot) : undefined; },
    has(slot) { return usableKey(slot) ? bySlot.has(slot) : false; },
    set(slot, node) {
      if (usableKey(slot) && usableKey(node)) {
        try { bySlot.set(slot, node); } catch { /* revoked/hostile key */ }
        try { slotByNode.set(node, slot); } catch { /* revoked/hostile key */ }
      } else if (usableKey(slot)) {
        try { bySlot.set(slot, node); } catch { /* revoked/hostile key */ }
      }
      return node;
    },
    delete(slot) {
      if (!usableKey(slot)) return undefined;
      let node;
      try { node = bySlot.get(slot); } catch { return undefined; }
      try { bySlot.delete(slot); } catch { /* revoked/hostile key */ }
      if (node && usableKey(node)) {
        try {
          if (slotByNode.get(node) === slot) slotByNode.delete(node);
        } catch { /* revoked/hostile key */ }
      }
      return node;
    },
    nodeFor(slot, factoryOrFn, spec) {
      if (usableKey(slot)) {
        try {
          if (bySlot.has(slot)) return bySlot.get(slot);
        } catch { /* revoked/hostile key: fall through to the factory */ }
      }
      const node = typeof factoryOrFn === 'function'
        ? factoryOrFn(spec !== undefined ? spec : { tag: 'div' })
        : factoryOrFn;
      if (usableKey(slot)) {
        try { bySlot.set(slot, node); } catch { /* revoked/hostile key */ }
      }
      if (usableKey(node)) {
        try { slotByNode.set(node, slot); } catch { /* revoked/hostile key */ }
      }
      return node;
    },
    slotOf(node) { return usableKey(node) ? slotByNode.get(node) : undefined; },
  };
}

function isPlainIRSpec(item, UINodeClass) {
  if (typeof item === 'string' || typeof item === 'number') return true;
  if (!item || typeof item !== 'object') return false;
  if (UINodeClass && item instanceof UINodeClass) return false;
  if (item.__lazyIRSpec === true) return true;
  if (isNodeLikeObject(item, UINodeClass) && item._children && (item.parentElement !== undefined || item.nodeType)) {
    // Real nodes have live UINode methods on prototype; IR plans carry plain tag/children.
    const proto = Object.getPrototypeOf(item);
    if (proto && proto !== Object.prototype && typeof item.appendChild === 'function') return false;
    if ('_isPrebuiltUINode' in item || item._listeners instanceof Map) return false;
  }
  return 'tag' in item || 'tagName' in item || 'type' in item || 'nodeType' in item || 'children' in item;
}

function callSuspend(adapter, fn) {
  let suspendFn = null;
  try { suspendFn = adapter && (adapter.suspend || adapter.suspendMutations); } catch { suspendFn = null; }
  if (typeof suspendFn !== 'function') {
    return { result: fn(), usedSuspend: false };
  }
  return { result: suspendFn.call(adapter, fn), usedSuspend: true };
}

function getCountSafe(fn, thisArg) {
  if (typeof fn !== 'function') return null;
  try {
    const v = fn.call(thisArg);
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

function peekSizeSafe(source) {
  if (!source) return null;
  if (typeof source === 'function') {
    try {
      const v = source();
      if (v instanceof Set) return v.size;
      if (Array.isArray(v)) return v.length;
      if (typeof v === 'number') return v;
      return null;
    } catch { return null; }
  }
  try {
    if (typeof source.size === 'number') return source.size;
  } catch { return null; }
  if (Array.isArray(source)) return source.length;
  return null;
}

// Commit hooks are host telemetry/registration: a throwing hook must never
// abort the remaining commit steps after the subtree already linked (the
// "never throw after the value landed" rule from value-guards). Failures are
// collected for the stats bag instead of disappearing or propagating.
function tryCommitHook(errors, name, fn) {
  try {
    fn();
    return true;
  } catch (err) {
    errors.push({ hook: name, error: err });
    return false;
  }
}

export function attachCompiledSubtree(parent, irChildren, adapter = {}) {
  if (!parent || (typeof parent !== 'object' && typeof parent !== 'function')) {
    throw new TypeError('attachCompiledSubtree: parent node is required');
  }
  const adp = adapter && (typeof adapter === 'object' || typeof adapter === 'function') ? adapter : {};
  let childrenInput;
  if (irChildren == null) {
    childrenInput = [];
  } else if (Array.isArray(irChildren)) {
    childrenInput = irChildren.slice();
  } else if (typeof irChildren === 'object' && typeof irChildren[Symbol.iterator] === 'function' && !isNodeLikeObject(irChildren, null)) {
    // Iterable collections (Set/Map values/…) attach element-wise; a single
    // node/spec object (non-iterable in practice) still attaches as one child.
    childrenInput = drainIterableChildren(irChildren, irChildren[Symbol.iterator], 'attachCompiledSubtree: irChildren');
  } else {
    childrenInput = [irChildren];
  }

  let factory = adp.nodeFactory || adp.factory || null;
  if (factory && typeof factory !== 'function') {
    throw new TypeError('attachCompiledSubtree: adapter factory must be a function');
  }
  const UINodeClass = adp.UINodeClass || adp.UINode || (factory && factory.UINodeClass) || null;
  if (!factory) {
    if (!UINodeClass) {
      // No factory/class: attach only works when every input is already a
      // real node. Plain specs fail fast instead of being linked verbatim
      // as fake "nodes" with no tagName/_children shape.
      const allPrebuilt = childrenInput.every((item) => item == null || !isPlainIRSpec(item, UINodeClass));
      if (!allPrebuilt) {
        throw new TypeError('attachCompiledSubtree: UINodeClass or factory required');
      }
      factory = (spec) => spec;
    } else {
      factory = createLazyNodeFactory(UINodeClass, adp.factoryOptions || adp);
    }
  }

  const replaceExisting = adp.replace === true || adp.mode === 'replace' || adp.mode === 'innerHTML';
  const preservePseudo = adp.preservePseudo !== false;

  const paintSourcesBefore = peekSizeSafe(adp.paintSources || adp.peekPaintSources);
  const observerRecordsBefore = getCountSafe(adp.pendingMutationCount || (adp.observer && adp.observer.pendingCount), adp.observer || adp);

  const created = [];
  const reusedPrebuilt = [];
  const newImages = [];
  const prevTopLevel = [];
  const nextTopLevel = [];
  let nodesLinked = 0;
  let linksMadeDirectly = 0;
  let imageLoadsDeferred = 0;

  const collectNewImages = (node) => {
    if (!node) return;
    if (String(node.tagName || '').toUpperCase() === 'IMG' && node.attrs && node.attrs.src) {
      newImages.push(node);
    }
    if (node._children) {
      for (const c of node._children) collectNewImages(c);
    }
  };

  const countLinksInSubtree = (node) => {
    let n = 0;
    if (node && node._children) {
      n += node._children.length;
      for (const c of node._children) n += countLinksInSubtree(c);
    }
    return n;
  };

  let factoryCreatedBefore = null;
  try {
    factoryCreatedBefore = factory.stats && typeof factory.stats.totalCreated === 'number'
      ? factory.stats.totalCreated
      : null;
  } catch { factoryCreatedBefore = null; }

  const commitErrors = [];
  const linkResult = callSuspend(adp, () => {
    // Reject hierarchy cycles (parent itself or any ancestor) before building
    // or linking anything, so a bad call cannot leave a partial cyclic tree.
    for (const item of childrenInput) {
      if (item == null) continue;
      assertNoHierarchyCycle(parent, item);
    }
    // Offscreen prebuild: all children built detached with direct links only.
    // The factory builds each spec detached, but a prebuilt node embedded in
    // a spec gets linked during that build — so every input (spec trees and
    // prebuilt subtrees alike) is vetted against the parent BEFORE building
    // anything, and each built subtree is re-vetted before any attach-level
    // detachment or linking. A bad spec that embeds the parent therefore
    // cannot steal nodes from their previous parents first.
    const subtreeContains = (root, target) => {
      const stack = [root];
      const seen = new Set();
      while (stack.length) {
        const cur = stack.pop();
        if (!cur || (typeof cur !== 'object' && typeof cur !== 'function')) continue;
        if (cur === target) return true;
        if (seen.has(cur)) continue;
        seen.add(cur);
        let kids;
        try { kids = cur._children; } catch { continue; }
        if (Array.isArray(kids)) {
          for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
        }
      }
      return false;
    };
    const claimedOneShotIterables = new Set();
    const iterableDrainClaims = new Map();
    const specTreeContains = (spec) => {
      const stack = [spec];
      const seen = new Set();
      while (stack.length) {
        const cur = stack.pop();
        if (!cur || (typeof cur !== 'object' && typeof cur !== 'function')) continue;
        if (cur === parent) return true;
        if (seen.has(cur)) continue;
        seen.add(cur);
        let rawKids;
        try {
          rawKids = cur.children !== undefined && cur.children !== null
            ? cur.children
            : (cur._children !== undefined && cur._children !== null ? cur._children : []);
        } catch { continue; }
        if (Array.isArray(rawKids)) {
          for (let i = rawKids.length - 1; i >= 0; i -= 1) stack.push(rawKids[i]);
        } else if (rawKids && (typeof rawKids === 'object' || typeof rawKids === 'function')) {
          let iteratorFn = null;
          try { iteratorFn = rawKids[Symbol.iterator]; } catch { iteratorFn = null; }
          if (typeof iteratorFn === 'function') {
            // Iterable children carry the same embedding risk as arrays: the
            // factory drains them element-wise, so a parent hidden inside a
            // Set must be spotted here — before the build links it and
            // steals it from its previous home. One-shot iterables
            // (generators) are snapshotted for the factory build below.
            // A one-shot iterable claimed by two specs in one attach cannot
            // supply both builds (the first drain exhausts it; replaying
            // the snapshot into a second twin would silently duplicate or
            // drop children), so the second claim is a named TypeError.
            // The self-return check (iterator === iterable) alone misses
            // delegated wrappers ({[Symbol.iterator]() { return sharedGen; }})
            // and fresh-iterator/shared-cursor iterables, so every drain in
            // this attach records (iterator, element count) per iterable
            // identity: a second drain whose iterator is identical to the
            // first, or whose length differs, proves the cursor is shared
            // and the second build would silently drop children. Genuinely
            // repeatable collections (Set/array/Map.values(), wrappers over
            // a generator function) hand out a fresh iterator with an
            // equal-length drain and stay allowed.
            const priorClaim = iterableDrainClaims.get(rawKids);
            if (priorClaim === undefined && isOneShotIterable(rawKids)) {
              if (claimedOneShotIterables.has(rawKids)) {
                throw sharedOneShotIterableError();
              }
              claimedOneShotIterables.add(rawKids);
            }
            const drained = drainIterableChildrenWithIterator(rawKids, iteratorFn, 'attachCompiledSubtree: spec children');
            const elements = drained.elements;
            if (priorClaim !== undefined) {
              if (drained.iterator === priorClaim.iterator || elements.length !== priorClaim.length) {
                throw sharedOneShotIterableError();
              }
            } else {
              iterableDrainClaims.set(rawKids, { iterator: drained.iterator, length: elements.length });
            }
            try { iteratedChildrenSnapshots.set(rawKids, elements); } catch { /* revoked/hostile iterable */ }
            for (let i = elements.length - 1; i >= 0; i -= 1) stack.push(elements[i]);
          } else {
            stack.push(rawKids);
          }
        }
      }
      return false;
    };
    for (const item of childrenInput) {
      if (item == null || typeof item !== 'object') continue;
      if (isPlainIRSpec(item, UINodeClass)) {
        if (specTreeContains(item)) throw hierarchyCycleError();
      } else if (subtreeContains(item, parent)) {
        throw hierarchyCycleError();
      }
    }
    const built = [];
    for (const item of childrenInput) {
      if (item == null) continue;
      if (isPlainIRSpec(item, UINodeClass)) {
        const node = factory(item);
        if (node) built.push(node);
      } else {
        reusedPrebuilt.push(item);
        built.push(item);
      }
    }
    const seenTop = new Set();
    const dedupedBuilt = [];
    for (const node of built) {
      if (seenTop.has(node)) continue;
      seenTop.add(node);
      dedupedBuilt.push(node);
    }
    for (const node of dedupedBuilt) {
      if (subtreeContains(node, parent)) throw hierarchyCycleError();
    }

    if (!Array.isArray(parent._children)) parent._children = [];

    if (replaceExisting) {
      const keep = [];
      for (const child of parent._children.slice()) {
        if (preservePseudo && child && child._pseudo) {
          keep.push(child);
        } else {
          prevTopLevel.push(child);
        }
      }
      for (const child of prevTopLevel) {
        child.parentElement = null;
        child.parentNode = null;
      }
      parent._children = keep;
    }

    for (const node of dedupedBuilt) {
      // Avoid double-parenting if a reused prebuilt node already belonged to this parent.
      if (node.parentElement === parent || node.parentNode === parent) {
        for (let i = parent._children.length - 1; i >= 0; i -= 1) {
          if (parent._children[i] === node) parent._children.splice(i, 1);
        }
      } else if (node.parentElement || node.parentNode) {
        unlinkChildDirect(node);
      }
      linkChildDirect(parent, node);
      linksMadeDirectly += 1 + countLinksInSubtree(node);
      nextTopLevel.push(node);
      nodesLinked += 1;
    }
    // Reused-prebuilt accounting counts distinct top-level nodes linked.
    reusedPrebuilt.length = dedupedBuilt.filter((n) => childrenInput.includes(n) && !isPlainIRSpec(n, UINodeClass)).length;

    const allBuiltNodes = [];
    const collectAll = (n) => {
      if (!n) return;
      allBuiltNodes.push(n);
      if (n._children) for (const ch of n._children) collectAll(ch);
    };
    for (const top of dedupedBuilt) collectAll(top);
    for (const n of allBuiltNodes) {
      if (typeof factory.isCreatedByFactory === 'function') {
        if (factory.isCreatedByFactory(n)) created.push(n);
      } else {
        created.push(n);
      }
    }
    for (const node of created) collectNewImages(node);
    imageLoadsDeferred = newImages.length;
    return dedupedBuilt;
  });

  let factoryCreatedDelta = created.length;
  if (factoryCreatedBefore !== null) {
    try {
      if (factory.stats && typeof factory.stats.totalCreated === 'number') {
        factoryCreatedDelta = factory.stats.totalCreated - factoryCreatedBefore;
      }
    } catch { factoryCreatedDelta = created.length; }
  }

  const usedSuspend = linkResult.usedSuspend;
  const builtTopLevel = nextTopLevel;

  const paintSourcesAfterLink = peekSizeSafe(adp.paintSources || adp.peekPaintSources);
  const observerRecordsAfterLink = getCountSafe(adp.pendingMutationCount || (adp.observer && adp.observer.pendingCount), adp.observer || adp);

  // ---- Post-suspend commit: single unified external registration ----
  // Each hook is contained: a failure is recorded in commitErrors and the
  // remaining commit steps (mount record, dirty mark) still run.
  if (typeof adp.invalidateSelectorCache === 'function') {
    tryCommitHook(commitErrors, 'invalidateSelectorCache', () => adp.invalidateSelectorCache());
  }
  if (typeof adp.noteStructureInvalidation === 'function') {
    tryCommitHook(commitErrors, 'noteStructureInvalidation', () => adp.noteStructureInvalidation(parent, builtTopLevel.slice(), prevTopLevel.slice()));
  }

  let imagesStarted = 0;
  if (typeof adp.hydrateImages === 'function') {
    if (tryCommitHook(commitErrors, 'hydrateImages', () => adp.hydrateImages(builtTopLevel.slice()))) {
      imagesStarted = imageLoadsDeferred;
    }
  } else if (typeof adp.startImgLoad === 'function') {
    for (const img of newImages) {
      const ok = tryCommitHook(commitErrors, 'startImgLoad', () => adp.startImgLoad(img, img.attrs.src, false)); // force=false idempotent after mount
      if (ok) imagesStarted += 1;
    }
  }

  let mountRecorded = false;
  if (typeof adp.recordMount === 'function') {
    // Exact 2-arg contract: recordMount(parent, children)
    mountRecorded = tryCommitHook(commitErrors, 'recordMount', () => adp.recordMount(parent, builtTopLevel.slice()));
  }

  // Exactly ONE parent dirty mark, never per-child markDirtySource.
  let parentDirtyMarks = 0;
  if (typeof adp.markParentDirty === 'function') {
    if (tryCommitHook(commitErrors, 'markParentDirty', () => adp.markParentDirty(parent))) parentDirtyMarks += 1;
  } else if (typeof adp.markDirtyAggregate === 'function') {
    if (tryCommitHook(commitErrors, 'markDirtyAggregate', () => adp.markDirtyAggregate(parent, 'layout'))) parentDirtyMarks += 1;
  } else if (adp.markDirtyFallback !== false) {
    try {
      if (!parent.dirty) parent.dirty = { layout: true, paint: true };
      parent.dirty.layout = true;
      parent.dirty.paint = true;
      parentDirtyMarks += 1;
    } catch { /* frozen/hostile parent dirty bag: commit already landed */ }
    if (typeof adp.onParentDirtyFallback === 'function') {
      tryCommitHook(commitErrors, 'onParentDirtyFallback', () => adp.onParentDirtyFallback(parent));
    }
  }

  // Paint-source timing rule (05 §5.5.3): never set/clear _paintSource on internal nodes
  // here. If the host adapter supplies a mount-source hook, it may register ONE mount
  // source that stays alive until scene.paint's clearDirty.
  if (typeof adp.markMountPaintSource === 'function' && builtTopLevel.length > 0) {
    tryCommitHook(commitErrors, 'markMountPaintSource', () => adp.markMountPaintSource(parent, builtTopLevel.slice()));
  }

  const paintSourcesAfterCommit = peekSizeSafe(adp.paintSources || adp.peekPaintSources);

  const stats = {
    nodesCreated: factoryCreatedDelta,
    appendChildCallsAvoided: linksMadeDirectly,
  };
  const extraStats = {
    nodesLinked,
    nodesReused: reusedPrebuilt.length,
    nodesDetached: prevTopLevel.length,
    imagesDeferredUntilMount: imageLoadsDeferred,
    imagesStartedOnCommit: imagesStarted,
    usedSuspend,
    mountRecorded,
    parentDirtyMarks,
    paintSourcesDeltaDuringSuspend: paintSourcesBefore !== null && paintSourcesAfterLink !== null
      ? paintSourcesAfterLink - paintSourcesBefore
      : 0,
    observerRecordsDeltaDuringSuspend: observerRecordsBefore !== null && observerRecordsAfterLink !== null
      ? observerRecordsAfterLink - observerRecordsBefore
      : 0,
    removed: prevTopLevel.slice(),
    children: builtTopLevel.slice(),
    commitErrors,
  };
  for (const key of Object.keys(extraStats)) {
    Object.defineProperty(stats, key, {
      value: extraStats[key],
      writable: true,
      configurable: true,
      enumerable: false,
    });
  }
  return stats;
}

export function makeTyporaTreeSuspend(suspendCounter) {
  if (!suspendCounter || (typeof suspendCounter !== 'object' && typeof suspendCounter !== 'function')) {
    throw new TypeError('makeTyporaTreeSuspend: suspend counter object is required');
  }
  return function suspend(fn) {
    if (typeof fn !== 'function') {
      throw new TypeError('makeTyporaTreeSuspend: suspend callback must be a function');
    }
    const prev = suspendCounter.value;
    suspendCounter.value = prev + 1;
    try {
      return fn();
    } finally {
      suspendCounter.value = prev;
    }
  };
}

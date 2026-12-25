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
  if (!node) return;
  node._ownerDocument = doc || null;
  const proto = Object.getPrototypeOf(node);
  const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'ownerDocument') : null;
  if (desc && desc.get && !desc.set) {
    // Prototype getter-only (real UINode tree.js:4053): never shadow with an own data
    // property — the getter reads _ownerDocument and walks parentElement on its own.
    return;
  }
  if (desc && desc.set) {
    try { node.ownerDocument = doc || null; } catch { /* ignore */ }
  } else if (!desc) {
    // Plain object without an ownerDocument getter: plain field is safe and expected.
    node.ownerDocument = doc || null;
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
  let guard = 0;
  while (cur && guard++ < 10000) {
    if (cur === child) throw hierarchyCycleError();
    cur = cur.parentElement || cur.parentNode || null;
  }
}

export function linkChildDirect(parent, child, index = -1) {
  assertNoHierarchyCycle(parent, child);
  if (!parent._children) parent._children = [];
  const kids = parent._children;

  // Already linked under this exact parent: never duplicate in _children.
  if (child.parentElement === parent || child.parentNode === parent) {
    const firstIdx = kids.indexOf(child);
    // Remove any duplicate entries first.
    for (let i = kids.length - 1; i >= 0; i -= 1) {
      if (kids[i] === child && i !== firstIdx) kids.splice(i, 1);
    }
    const currentIdx = kids.indexOf(child);
    if (currentIdx !== -1) {
      if (index < 0 || index >= kids.length) {
        // Append to end: already at end -> no-op; otherwise move to end.
        if (currentIdx === kids.length - 1) {
          child.parentElement = parent;
          child.parentNode = parent;
          return child;
        }
        kids.splice(currentIdx, 1);
        kids.push(child);
      } else {
        if (currentIdx === index) {
          child.parentElement = parent;
          child.parentNode = parent;
          return child;
        }
        kids.splice(currentIdx, 1);
        kids.splice(index, 0, child);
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

  if (index < 0 || index >= kids.length) {
    kids.push(child);
  } else {
    kids.splice(index, 0, child);
  }
  child.parentElement = parent;
  child.parentNode = parent;
  if (parent._ownerDocument && !child._ownerDocument) {
    child._ownerDocument = parent._ownerDocument;
  }
  return child;
}

export function unlinkChildDirect(child) {
  const parent = child && child.parentElement;
  if (parent && Array.isArray(parent._children)) {
    const idx = parent._children.indexOf(child);
    if (idx !== -1) parent._children.splice(idx, 1);
  }
  if (child) {
    child.parentElement = null;
    child.parentNode = null;
  }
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
    for (const k of Object.keys(styleInput)) {
      const v = styleInput[k];
      if (v === undefined || v === null || v === '') continue;
      values[stylePropKey(k)] = typeof v === 'string' ? v.trim() : v;
    }
  }
  return values;
}

function isNodeLikeObject(obj, UINodeClass) {
  if (!obj || typeof obj !== 'object') return false;
  if (UINodeClass && obj instanceof UINodeClass) return true;
  return !!(Array.isArray(obj._children) && ('parentElement' in obj || obj.tagName) && obj.tagName !== undefined
    && (obj.nodeType === 1 || obj.nodeType === 3 || obj.nodeType === 11) && !('tag' in obj && !obj.attrs));
}

function normalizeSpecKind(spec) {
  const nodeType = spec.nodeType;
  const rawTag = spec.tag ?? spec.tagName ?? spec.name ?? spec.type ?? 'div';
  const tagStr = String(rawTag);
  const isText = nodeType === 3 || spec.type === 'text' || tagStr.toLowerCase() === '#text' || tagStr === '#TEXT';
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
    const idCandidate = spec.id !== undefined && spec.id !== null
      ? spec.id
      : (spec.attrs && spec.attrs.id !== undefined && spec.attrs.id !== null ? spec.attrs.id : '');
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
    if (!node.style || (styleClass && !(node.style instanceof styleClass) && opts.preferStyleClass)) {
      node.style = createStyleObject(node);
    } else if (!node.style) {
      node.style = createStyleObject(node);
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
    const slotKey = spec.slotHandle !== undefined ? spec.slotHandle
      : (spec.slotKey !== undefined ? spec.slotKey
        : (typeof spec.identity !== 'undefined' && isSlotKey(spec.identity) ? spec.identity
          : (isSlotKey(spec.slot) && typeof spec.slot === 'object' ? spec.slot : null)));
    const useCache = opts.cacheIdentity !== false && slotKey !== null && spec.forceNew !== true;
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
      const childSpecs = spec.children || spec._children || [];
      for (const childSpec of childSpecs) {
        const childNode = createInternal(childSpec);
        if (childNode) linkChildDirect(node, childNode);
      }
    }

    if (useCache) {
      slotCache.set(slotKey, node);
      nodeToSlot.set(node, slotKey);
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
    if (slotCache.has(slotKey)) return slotCache.get(slotKey);
    const spec = typeof specOrFn === 'function' ? specOrFn(slotKey) : specOrFn;
    const specObj = typeof spec === 'string' ? { tag: spec } : Object.assign({}, spec || {}, { forceNew: true });
    const node = createInternal(specObj);
    slotCache.set(slotKey, node);
    nodeToSlot.set(node, slotKey);
    return node;
  };
  create.peekSlot = (slotKey) => (isSlotKey(slotKey) && slotCache.has(slotKey) ? slotCache.get(slotKey) : undefined);
  create.slotOfNode = (node) => nodeToSlot.get(node);
  return create;
}

export function createNodeIdentityCache() {
  const bySlot = new WeakMap();
  const slotByNode = new WeakMap();
  return {
    get(slot) { return bySlot.get(slot); },
    has(slot) { return bySlot.has(slot); },
    set(slot, node) { bySlot.set(slot, node); slotByNode.set(node, slot); return node; },
    delete(slot) {
      const node = bySlot.get(slot);
      bySlot.delete(slot);
      if (node) slotByNode.delete(node);
      return node;
    },
    nodeFor(slot, factoryOrFn, spec) {
      if (bySlot.has(slot)) return bySlot.get(slot);
      const node = typeof factoryOrFn === 'function'
        ? factoryOrFn(spec !== undefined ? spec : { tag: 'div' })
        : factoryOrFn;
      bySlot.set(slot, node);
      slotByNode.set(node, slot);
      return node;
    },
    slotOf(node) { return slotByNode.get(node); },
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
  const suspendFn = adapter && (adapter.suspend || adapter.suspendMutations);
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
  if (typeof source.size === 'number') return source.size;
  if (Array.isArray(source)) return source.length;
  return null;
}

export function attachCompiledSubtree(parent, irChildren, adapter = {}) {
  if (!parent || typeof parent !== 'object') {
    throw new TypeError('attachCompiledSubtree: parent node is required');
  }
  const childrenInput = irChildren == null ? [] : (Array.isArray(irChildren) ? irChildren : [irChildren]);

  let factory = adapter.nodeFactory || adapter.factory || null;
  const UINodeClass = adapter.UINodeClass || adapter.UINode || (factory && factory.UINodeClass) || null;
  if (!factory) {
    if (!UINodeClass) {
      // Fallback: only works when all irChildren are already real node instances.
      factory = (spec) => spec;
    } else {
      factory = createLazyNodeFactory(UINodeClass, adapter.factoryOptions || adapter);
    }
  }

  const replaceExisting = adapter.replace === true || adapter.mode === 'replace' || adapter.mode === 'innerHTML';
  const preservePseudo = adapter.preservePseudo !== false;

  const paintSourcesBefore = peekSizeSafe(adapter.paintSources || adapter.peekPaintSources);
  const observerRecordsBefore = getCountSafe(adapter.pendingMutationCount || (adapter.observer && adapter.observer.pendingCount), adapter.observer || adapter);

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

  const factoryCreatedBefore = factory.stats && typeof factory.stats.totalCreated === 'number'
    ? factory.stats.totalCreated
    : null;

  const linkResult = callSuspend(adapter, () => {
    // Reject hierarchy cycles (parent itself or any ancestor) before building
    // or linking anything, so a bad call cannot leave a partial cyclic tree.
    for (const item of childrenInput) {
      if (item == null) continue;
      assertNoHierarchyCycle(parent, item);
    }
    // Offscreen prebuild: all children built detached with direct links only.
    const built = [];
    for (const item of childrenInput) {
      if (item == null) continue;
      if (isPlainIRSpec(item, UINodeClass)) {
        const node = factory(item);
        if (node) {
          assertNoHierarchyCycle(parent, node);
          built.push(node);
        }
      } else {
        reusedPrebuilt.push(item);
        built.push(item);
      }
    }

    if (!parent._children) parent._children = [];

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

    for (const node of built) {
      // Avoid double-parenting if a reused prebuilt node already belonged to this parent.
      if (node.parentElement === parent) {
        const idx = parent._children.indexOf(node);
        if (idx !== -1) parent._children.splice(idx, 1);
      } else if (node.parentElement) {
        unlinkChildDirect(node);
      }
      linkChildDirect(parent, node);
      linksMadeDirectly += 1 + countLinksInSubtree(node);
      nextTopLevel.push(node);
      nodesLinked += 1;
    }

    const allBuiltNodes = [];
    const collectAll = (n) => {
      if (!n) return;
      allBuiltNodes.push(n);
      if (n._children) for (const ch of n._children) collectAll(ch);
    };
    for (const top of built) collectAll(top);
    for (const n of allBuiltNodes) {
      if (typeof factory.isCreatedByFactory === 'function') {
        if (factory.isCreatedByFactory(n)) created.push(n);
      } else {
        created.push(n);
      }
    }
    for (const node of created) collectNewImages(node);
    imageLoadsDeferred = newImages.length;
    return built;
  });

  const factoryCreatedDelta = factoryCreatedBefore !== null && factory.stats && typeof factory.stats.totalCreated === 'number'
    ? factory.stats.totalCreated - factoryCreatedBefore
    : created.length;

  const usedSuspend = linkResult.usedSuspend;
  const builtTopLevel = nextTopLevel;

  const paintSourcesAfterLink = peekSizeSafe(adapter.paintSources || adapter.peekPaintSources);
  const observerRecordsAfterLink = getCountSafe(adapter.pendingMutationCount || (adapter.observer && adapter.observer.pendingCount), adapter.observer || adapter);

  // ---- Post-suspend commit: single unified external registration ----
  if (typeof adapter.invalidateSelectorCache === 'function') {
    adapter.invalidateSelectorCache();
  }
  if (typeof adapter.noteStructureInvalidation === 'function') {
    adapter.noteStructureInvalidation(parent, builtTopLevel, prevTopLevel);
  }

  let imagesStarted = 0;
  if (typeof adapter.hydrateImages === 'function') {
    adapter.hydrateImages(builtTopLevel);
    imagesStarted = imageLoadsDeferred;
  } else if (typeof adapter.startImgLoad === 'function') {
    for (const img of newImages) {
      adapter.startImgLoad(img, img.attrs.src, false); // force=false idempotent after mount
      imagesStarted += 1;
    }
  }

  let mountRecorded = false;
  if (typeof adapter.recordMount === 'function') {
    // Exact 2-arg contract: recordMount(parent, children)
    adapter.recordMount(parent, builtTopLevel.slice());
    mountRecorded = true;
  }

  // Exactly ONE parent dirty mark, never per-child markDirtySource.
  let parentDirtyMarks = 0;
  if (typeof adapter.markParentDirty === 'function') {
    adapter.markParentDirty(parent);
    parentDirtyMarks += 1;
  } else if (typeof adapter.markDirtyAggregate === 'function') {
    adapter.markDirtyAggregate(parent, 'layout');
    parentDirtyMarks += 1;
  } else if (adapter.markDirtyFallback !== false) {
    if (!parent.dirty) parent.dirty = { layout: true, paint: true };
    parent.dirty.layout = true;
    parent.dirty.paint = true;
    if (adapter.onParentDirtyFallback) adapter.onParentDirtyFallback(parent);
    parentDirtyMarks += 1;
  }

  // Paint-source timing rule (05 §5.5.3): never set/clear _paintSource on internal nodes
  // here. If the host adapter supplies a mount-source hook, it may register ONE mount
  // source that stays alive until scene.paint's clearDirty.
  if (typeof adapter.markMountPaintSource === 'function' && builtTopLevel.length > 0) {
    adapter.markMountPaintSource(parent, builtTopLevel.slice());
  }

  const paintSourcesAfterCommit = peekSizeSafe(adapter.paintSources || adapter.peekPaintSources);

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
  return function suspend(fn) {
    const prev = suspendCounter.value;
    suspendCounter.value = prev + 1;
    try {
      return fn();
    } finally {
      suspendCounter.value = prev;
    }
  };
}

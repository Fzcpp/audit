// Attribute/dataset write guards for the DOM bridge (pure JS, no host/Node imports).
//
// Why typora tree.js at c8b2f04 is wrong (05-DOM-BRIDGE §6.3–§6.4):
// - setAttribute (tree.js:4728-4747) never checks same value, stores raw non-string
//   values (dataset.x = 5 leaves attrs['data-x'] as number 5), and unconditionally calls
//   markDirty('style') + markDirty('layout') on every non-data-* attribute (even aria-*
//   and title). removeAttribute (tree.js:4755-4776) marks layout dirty even when the
//   attribute was absent and also misses remove notifications for unreferenced data-*.
// - dataset Proxy (tree.js:4307-4328) has NO deleteProperty trap and is recreated on
//   every access: `delete el.dataset.dragged` only deletes a key on the empty `{}` proxy
//   target, leaving attrs['data-dragged'] = '1' forever and breaking clash-royale's
//   drag-then-click guard (games/clash-royale/src/main.ts:518,575-576).
// - LAYOUT_CLASSES (tree.js:2295-2314) regex-extracts every `.foo` token from any
//   selector containing a layout property (including ancestor classes), so toggling
//   a paint-only class elsewhere falsely marks layout.
// This bridge compares normalized string values (boolean state via attribute presence), writes strings,
// never calls node.markDirty (routes effects through ctx hooks or dirty lists), and
// classifies layout impact from an explicit resolved CSS property dependency table
// (layoutProps set / exact prop mapping / candidate rule matching), never LAYOUT_CLASSES.
//
// removeAttributeGuarded result contract (all branches, incl. class):
// - landed removal: changed:true + applied:true + reason:'changed' +
//   value:undefined (non-enumerable extras via makeResult), oldValue preserved.
// - removal that could not land (frozen/non-configurable storage survived
//   the best-effort delete): changed:false / dirty:'none' / applied:false /
//   reason:'not-applied', and no observer/native hooks fire for it (M1130-22/23).
// - attribute absent before the call: changed:false + reason:'absent' only —
//   the reason-only unchangedResult shape carries no applied key on any branch.

function makeGuardedPropSet(values) {
  // Object.freeze() on a Set does not seal the Set protocol (add/delete/clear
  // still mutate the backing store), so the exported default tables were
  // writable through the global handle. Return a frozen, read-only facade
  // that keeps instanceof Set / .has / iteration / .size working for every
  // existing consumer while rejecting mutation with a TypeError.
  const backing = new Set(values);
  const fail = () => { throw new TypeError('DEFAULT prop tables are immutable'); };
  const facade = new Proxy(backing, {
    get(target, prop) {
      if (prop === 'add' || prop === 'delete' || prop === 'clear') return fail;
      // Receiver must stay the backing Set: Set.prototype brand-checks the
      // receiver, so passing the Proxy (receiver) throws on .size/.has etc.
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    set() { return false; },
    defineProperty() { return false; },
    deleteProperty() { return false; },
  });
  Object.freeze(facade);
  return facade;
}

export const DEFAULT_LAYOUT_PROPS = makeGuardedPropSet([
  'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight',
  'padding', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'margin', 'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
  'borderWidth', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
  'borderSpacing', 'borderCollapse', 'boxSizing', 'aspectRatio',
  'display', 'position', 'top', 'right', 'bottom', 'left', 'inset',
  'topInset', 'insetInline', 'insetBlock', 'insetInlineStart', 'insetInlineEnd', 'insetBlockStart', 'insetBlockEnd',
  'float', 'clear', 'overflow', 'overflowX', 'overflowY', 'visibility',
  'zIndex', 'order', 'boxFlex',
  'flex', 'flexGrow', 'flexShrink', 'flexBasis', 'flexDirection', 'flexWrap', 'flexFlow',
  'alignItems', 'alignSelf', 'alignContent', 'justifyContent', 'justifyItems', 'justifySelf',
  'gap', 'rowGap', 'columnGap', 'placeItems', 'placeContent', 'placeSelf',
  'grid', 'gridTemplate', 'gridTemplateColumns', 'gridTemplateRows', 'gridTemplateAreas',
  'gridAutoColumns', 'gridAutoRows', 'gridAutoFlow',
  'gridColumn', 'gridColumnStart', 'gridColumnEnd', 'gridRow', 'gridRowStart', 'gridRowEnd', 'gridArea',
  'columns', 'columnCount', 'columnWidth', 'columnSpan', 'breakInside', 'breakBefore', 'breakAfter',
  'font', 'fontSize', 'fontFamily', 'fontWeight', 'fontStyle', 'fontStretch',
  'fontVariant', 'fontVariantNumeric', 'fontFeatureSettings', 'fontKerning',
  'lineHeight', 'letterSpacing', 'wordSpacing',
  'textAlign', 'textIndent', 'textTransform', 'textWrap', 'textWrapMode', 'whiteSpace',
  'verticalAlign', 'direction', 'writingMode', 'tabSize',
  'wordBreak', 'overflowWrap', 'wordWrap', 'hyphens', 'lineClamp', 'webkitLineClamp', 'WebkitLineClamp',
  'maxLines', 'containerType', 'containerName',
]);

export const DEFAULT_INHERITED_PROPS = makeGuardedPropSet([
  'color', 'font', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle',
  'fontStretch', 'fontVariant', 'fontVariantNumeric', 'fontFeatureSettings', 'fontKerning',
  'lineHeight', 'letterSpacing', 'wordSpacing', 'textAlign', 'textTransform',
  'textIndent', 'whiteSpace', 'direction', 'visibility', 'cursor', 'pointerEvents',
  'listStyle', 'listStyleType', 'borderCollapse', 'borderSpacing', 'tabSize',
  'hyphens', 'textWrap', 'webkitTextFillColor', 'WebkitTextFillColor',
]);

export const DEFAULT_ATTRIBUTE_CSS_DEPENDENCIES = Object.freeze({
  class: Object.freeze({ kind: 'class', props: Object.freeze([]), layoutProps: Object.freeze([]) }),
  id: Object.freeze({ kind: 'selector', props: Object.freeze([]), layoutProps: Object.freeze([]) }),
  style: Object.freeze({ kind: 'style', props: Object.freeze(['*']), layoutProps: Object.freeze(['*']) }),
  hidden: Object.freeze({ kind: 'display', props: Object.freeze(['display']), layoutProps: Object.freeze(['display']) }),
  inert: Object.freeze({ kind: 'interaction', props: Object.freeze([]), layoutProps: Object.freeze([]) }),
  disabled: Object.freeze({ kind: 'state', props: Object.freeze([]), layoutProps: Object.freeze([]) }),
  checked: Object.freeze({ kind: 'state', props: Object.freeze([]), layoutProps: Object.freeze([]) }),
  selected: Object.freeze({ kind: 'state', props: Object.freeze([]), layoutProps: Object.freeze([]) }),
  readonly: Object.freeze({ kind: 'state', props: Object.freeze([]), layoutProps: Object.freeze([]) }),
  required: Object.freeze({ kind: 'state', props: Object.freeze([]), layoutProps: Object.freeze([]) }),
  src: Object.freeze({ kind: 'intrinsic', props: Object.freeze(['width', 'height']), layoutProps: Object.freeze(['width', 'height']) }),
  width: Object.freeze({ kind: 'intrinsic', props: Object.freeze(['width']), layoutProps: Object.freeze(['width']) }),
  height: Object.freeze({ kind: 'intrinsic', props: Object.freeze(['height']), layoutProps: Object.freeze(['height']) }),
  colspan: Object.freeze({ kind: 'intrinsic', props: Object.freeze(['columnSpan']), layoutProps: Object.freeze(['columnSpan']) }),
  rowspan: Object.freeze({ kind: 'intrinsic', props: Object.freeze(['rowSpan']), layoutProps: Object.freeze(['rowSpan']) }),
  type: Object.freeze({ kind: 'selector', props: Object.freeze([]), layoutProps: Object.freeze([]) }),
  value: Object.freeze({ kind: 'intrinsic', props: Object.freeze([]), layoutProps: Object.freeze([]) }),
  placeholder: Object.freeze({ kind: 'intrinsic', props: Object.freeze([]), layoutProps: Object.freeze([]) }),
  alt: Object.freeze({ kind: 'intrinsic', props: Object.freeze([]), layoutProps: Object.freeze([]) }),
  title: Object.freeze({ kind: 'non-style', props: Object.freeze([]), layoutProps: Object.freeze([]) }),
  tabindex: Object.freeze({ kind: 'non-style', props: Object.freeze([]), layoutProps: Object.freeze([]) }),
  role: Object.freeze({ kind: 'selector', props: Object.freeze([]), layoutProps: Object.freeze([]) }),
  contenteditable: Object.freeze({ kind: 'interaction', props: Object.freeze([]), layoutProps: Object.freeze([]) }),
  draggable: Object.freeze({ kind: 'interaction', props: Object.freeze([]), layoutProps: Object.freeze([]) }),
});

const BOOLEAN_ATTRIBUTES = new Set([
  'allowfullscreen', 'async', 'autofocus', 'autoplay', 'checked', 'controls', 'default',
  'defer', 'disabled', 'formnovalidate', 'hidden', 'inert', 'ismap', 'itemscope', 'loop',
  'multiple', 'muted', 'nomodule', 'novalidate', 'open', 'playsinline', 'readonly',
  'required', 'reversed', 'selected',
]);

const PSEUDO_STATE_CLASSES = new Set(['hover', 'pressed']);

const VALID_PROP_RE = /^-?[a-zA-Z][a-zA-Z0-9-]*$/;
const ASCII_UPPER_TEST_RE = /[A-Z]/;
const ASCII_UPPER_RE = /[A-Z]/g;
const DATASET_UPPER_RE = /[A-Z]/g;
const DATASET_KEBAB_LOWER_RE = /-([a-z])/g;
const HTML_SPACE_RUN_RE = /[\t\n\f\r ]+/;
const JS_SPACE_RE = /\s/;

function asciiLowerChar(ch) {
  return ch.toLowerCase();
}

// WebIDL-style DOMString conversion for names: Symbols are rejected with
// TypeError (String(symbol) would otherwise fabricate 'Symbol(...)' keys),
// and a throwing @@toPrimitive/toString is rethrown as a TypeError that
// keeps the original message (M189-ATTR-03 pins /ts-boom/ visibility).
function toDomStringName(value, what = 'name') {
  if (typeof value === 'symbol') {
    throw new TypeError(`DOMString conversion: ${what} must not be a Symbol`);
  }
  try {
    return String(value);
  } catch (err) {
    throw new TypeError(`DOMString conversion: ${what} failed: ${err && err.message ? err.message : String(err)}`);
  }
}

// Lenient variant for classification metadata: unconvertible entries are
// skipped (null) instead of aborting the whole classification.
function tryString(value) {
  if (typeof value === 'symbol') return null;
  try {
    return String(value);
  } catch {
    return null;
  }
}

function ctxField(ctx, key) {
  if (!ctx || (typeof ctx !== 'object' && typeof ctx !== 'function')) return undefined;
  try {
    return ctx[key];
  } catch {
    return undefined;
  }
}

function tryReadField(obj, key) {
  if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return undefined;
  try {
    return obj[key];
  } catch {
    return undefined;
  }
}

// Host/ctx hooks (markDirty, recordMutation, invalidateComputed, img loaders)
// must never abort a write that already landed or vetoes the guard result
// (M148: never throw after the value landed). Hook failures degrade to a
// no-op; the attribute/class state written by the guard itself stands.
function safeHook(fn) {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

function bumpAttrsRev(node) {
  if (!node || (typeof node !== 'object' && typeof node !== 'function')) return;
  try {
    node._attrsRev = ((node._attrsRev || 0) + 1) | 0;
  } catch {
    // Frozen/hostile node: the attr write itself already landed.
  }
}

// Snapshot a caller-owned list before iterating so a hook/getter that mutates
// the source mid-classification cannot skip or replay entries.
function toArraySnapshot(value) {
  if (value == null) return [];
  let isArr = false;
  try {
    isArr = Array.isArray(value);
  } catch {
    return [];
  }
  if (isArr) {
    try {
      return value.slice();
    } catch {
      return [];
    }
  }
  let iterFn;
  try {
    iterFn = value[Symbol.iterator];
  } catch {
    return [];
  }
  if (typeof iterFn !== 'function') return [];
  const out = [];
  try {
    for (const v of value) out.push(v);
  } catch {
    // Keep whatever was collected before the iterable blew up.
  }
  return out;
}

function objectKeysSafe(obj) {
  if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return [];
  try {
    return Object.keys(obj);
  } catch {
    return [];
  }
}

function asciiLower(value) {
  const s = toDomStringName(value, 'attribute name');
  return ASCII_UPPER_TEST_RE.test(s) ? s.replace(ASCII_UPPER_RE, asciiLowerChar) : s;
}

function datasetUpperToKebab(ch) {
  return '-' + ch.toLowerCase();
}

function datasetKebabToUpper(_m, ch) {
  return ch.toUpperCase();
}

export function kebabToCamel(name) {
  const s = toDomStringName(name, 'property name');
  if (s.startsWith('--')) return s;
  let out = '';
  let upper = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '-') {
      if (i + 1 < s.length) {
        const next = s[i + 1];
        const code = next.charCodeAt(0);
        if (code >= 97 && code <= 122) {
          out += next.toUpperCase();
          i += 1;
          upper = true;
          continue;
        }
      }
      out += '-';
      upper = false;
      continue;
    }
    out += upper ? ch : ch;
    upper = false;
  }
  return out;
}

export function camelToKebab(name) {
  const s = toDomStringName(name, 'property name');
  if (s.startsWith('--')) return s;
  return s.replace(/[A-Z]/g, (ch) => '-' + ch.toLowerCase());
}

export function stylePropKey(name) {
  const s = toDomStringName(name, 'property name');
  return s.startsWith('--') ? s : kebabToCamel(s);
}

export function normalizeAttrName(node, name) {
  const s = toDomStringName(name, 'attribute name');
  const tag = node && typeof tryReadField(node, 'tagName') === 'string' ? tryReadField(node, 'tagName').toLowerCase() : '';
  const svgNs = 'http://www.w3.org/2000/svg';
  const isSvg = tag === 'svg' || tryReadField(node, '_namespace') === svgNs || tryReadField(node, 'namespaceURI') === svgNs;
  return isSvg ? s : asciiLower(s);
}

function isHtmlDocumentNode(node) {
  if (!node) return true;
  const tagName = tryReadField(node, 'tagName');
  const tag = typeof tagName === 'string' ? tagName.toLowerCase() : '';
  if (tag === 'svg') return false;
  const ns = tryReadField(node, 'namespaceURI');
  if (ns && ns !== 'http://www.w3.org/1999/xhtml') return false;
  if (tryReadField(node, '_namespace') === 'http://www.w3.org/2000/svg') return false;
  return true;
}

export function attrKeyFor(node, name) {
  if (typeof name === 'symbol') {
    throw new TypeError('attribute name must not be a Symbol');
  }
  const s = toDomStringName(name, 'attribute name');
  // asciiLower already converted via toDomStringName; pass the string through.
  return isHtmlDocumentNode(node) ? asciiLower(s) : s;
}

function getAttrs(node) {
  if (!node || (typeof node !== 'object' && typeof node !== 'function')) return null;
  let attrs;
  try {
    attrs = node.attrs;
  } catch {
    attrs = undefined;
  }
  if (!attrs || typeof attrs !== 'object') {
    try {
      node.attrs = {};
    } catch {
      return null;
    }
    try {
      attrs = node.attrs;
    } catch {
      return null;
    }
    if (!attrs || typeof attrs !== 'object') return null;
  }
  return attrs;
}

// Plain assignment `attrs['__proto__'] = v` invokes the inherited setter and
// silently drops string values; defineProperty always lands an own entry.
// Ordinary keys go through Reflect.set so host Proxy set traps stay observable
// (mutation-observer shims wrap `attrs` in a Proxy whose set trap is the
// record channel); only '__proto__' needs the defineProperty path because
// the inherited setter would swallow the write.
export function setOwnAttr(attrs, key, value) {
  // Fail closed with the module's established TypeError contract instead of
  // Reflect.set's bare "called on non-object" / silent primitive drops.
  if (!attrs || (typeof attrs !== 'object' && typeof attrs !== 'function')) {
    throw new TypeError('setOwnAttr: attrs must be an object');
  }
  if (typeof key === 'symbol') {
    throw new TypeError('attribute name must not be a Symbol');
  }
  const k = toDomStringName(key, 'attribute name');
  if (k === '__proto__') {
    Object.defineProperty(attrs, k, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    Reflect.set(attrs, k, value);
  }
  return attrs;
}

export function toGuardedString(value, what = 'attribute value') {
  // Hostile conversions (throwing @@toPrimitive/toString) surface as
  // TypeError with the original message preserved (M189-ATTR-03 pins
  // /ts-boom/); the write aborts before anything lands.
  return toDomStringName(value, what);
}

export function hasOwnAttr(node, key) {
  if (!node) return false;
  const attrs = tryReadField(node, 'attrs');
  if (!attrs || (typeof attrs !== 'object' && typeof attrs !== 'function')) return false;
  if (typeof key === 'symbol') return false;
  const k = tryString(key);
  if (k === null) return false;
  return Object.prototype.hasOwnProperty.call(attrs, k);
}

function readAttrRaw(node, key) {
  if (key === 'id') {
    const idVal = tryReadField(node, '_id');
    if (idVal !== undefined && idVal !== null && idVal !== '') {
      const s = tryString(idVal);
      if (s !== null) return s;
    }
  }
  if (!hasOwnAttr(node, key)) return undefined;
  const attrs = tryReadField(node, 'attrs');
  if (!attrs) return undefined;
  try {
    return attrs[key];
  } catch {
    return undefined;
  }
}

function currentClassSet(node) {
  // Hostile _classes (throwing @@iterator / Symbol access, Proxy has traps)
  // degrade to an empty view instead of aborting the read.
  let classes;
  try {
    classes = node ? node._classes : undefined;
  } catch {
    classes = undefined;
  }
  if (classes instanceof Set) {
    try {
      return new Set(classes);
    } catch {
      return new Set();
    }
  }
  if (classes) {
    let iterFn;
    try {
      iterFn = classes[Symbol.iterator];
    } catch {
      iterFn = undefined;
    }
    if (typeof iterFn === 'function') {
      const out = new Set();
      try {
        for (const x of classes) {
          const s = tryString(x);
          if (s !== null) out.add(s);
        }
        return out;
      } catch {
        return out;
      }
    }
  }
  const className = tryReadField(node, 'className');
  if (typeof className === 'string' && className !== '') {
    return new Set(parseClassTokens(className));
  }
  return new Set();
}

export function parseClassTokens(value) {
  // Hostile conversions are contained: an unconvertible class string reads
  // as "no tokens" rather than aborting classification (WebIDL entry points
  // still reject hostile values via toGuardedString before reaching here).
  const str = value == null ? '' : tryString(value);
  const parts = (str === null ? '' : str).split(HTML_SPACE_RUN_RE);
  const tokens = [];
  const seen = new Set();
  for (let i = 0; i < parts.length; i += 1) {
    const t = parts[i];
    if (t !== '' && !seen.has(t)) {
      seen.add(t);
      tokens.push(t);
    }
  }
  return tokens;
}

// Hosts that keep a raw `class` attribute string (Chrome DOM `getAttribute('class')`
// preserves the authored string verbatim; classList is an ordered token view over it)
// opt in by declaring an own `_classAttr` field (`undefined` = attribute absent).
function hasClassAttrStorage(node) {
  return !!(node && typeof node === 'object' && Object.prototype.hasOwnProperty.call(node, '_classAttr'));
}

function writeClassAttrStorage(node, raw) {
  if (!hasClassAttrStorage(node)) return;
  const s = raw === undefined ? undefined : tryString(raw);
  try {
    node._classAttr = s === null ? undefined : s;
  } catch {
    // Frozen/hostile host storage: _classes already carries the token view.
  }
}

function hasClassAttrValue(node) {
  if (hasClassAttrStorage(node)) {
    const raw = tryReadField(node, '_classAttr');
    if (raw !== undefined && raw !== null) return true;
  }
  const attrs = tryReadField(node, 'attrs');
  if (attrs && (typeof attrs === 'object' || typeof attrs === 'function')) {
    let has = false;
    try {
      has = Object.prototype.hasOwnProperty.call(attrs, 'class');
    } catch {
      has = false;
    }
    if (has) {
      const v = tryReadField(attrs, 'class');
      if (v !== undefined && v !== null) return true;
    }
  }
  return false;
}

// Observers (e.g. tools/dom-p0-verify/pure-mo.mjs) install a per-node
// `__runClassRecordScope(fn)` hook. Each guarded class operation (one setAttribute /
// removeAttribute / DOMTokenList call) runs inside it so its intermediate host-storage
// writes (`_classes` clear/add plus the single raw `_classAttr` write) collapse into ONE
// attributes record — matching Chrome, which queues exactly one record per call.
function runClassRecordScope(node, fn) {
  const scope = node && typeof node.__runClassRecordScope === 'function' ? node.__runClassRecordScope : null;
  if (!scope) return fn();
  return scope.call(node, fn);
}

function setsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}

function arraysEqual(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function normalizeEpoch(value) {
  return value === undefined ? null : value;
}

function isLayoutPropKey(propKey, ctx) {
  const custom = ctxField(ctx, 'layoutProps');
  if (custom instanceof Set) {
    try {
      return custom.has(propKey) || custom.has(camelToKebab(propKey));
    } catch {
      return DEFAULT_LAYOUT_PROPS.has(propKey);
    }
  }
  if (Array.isArray(custom)) {
    // Snapshot + per-entry containment: hostile entries / throwing getters
    // are skipped instead of aborting classification.
    const kebab = camelToKebab(propKey);
    const snap = toArraySnapshot(custom);
    for (const entry of snap) {
      const s = tryString(entry);
      if (s === propKey || s === kebab) return true;
    }
    return false;
  }
  return DEFAULT_LAYOUT_PROPS.has(propKey);
}

function classifyProp(prop, ctx) {
  const propStr = tryString(prop);
  if (propStr === null) return null;
  const propKey = stylePropKey(propStr);
  const layoutPropsField = ctxField(ctx, 'layoutProps');
  const layoutProps = layoutPropsField instanceof Set ? layoutPropsField : null;
  if (propKey.startsWith('--')) {
    const inheritedField = ctxField(ctx, 'inheritedProps');
    const inheritedSet = inheritedField instanceof Set ? inheritedField : DEFAULT_INHERITED_PROPS;
    let consumerLayout = false;
    const consumerFn = ctxField(ctx, 'cssVarConsumerLayout');
    if (typeof consumerFn === 'function') {
      try {
        consumerLayout = !!consumerFn(propKey, undefined);
      } catch {
        consumerLayout = true;
      }
    } else if (layoutProps) {
      consumerLayout = true;
    } else {
      consumerLayout = true;
    }
    return {
      prop: propKey,
      dirty: consumerLayout ? 'layout' : 'style',
      layout: consumerLayout,
      inherited: true,
      customVar: true,
      cssPropKey: propKey,
    };
  }
  const layout = isLayoutPropKey(propKey, ctx);
  const inheritedField = ctxField(ctx, 'inheritedProps');
  const inheritedSet = inheritedField instanceof Set ? inheritedField : DEFAULT_INHERITED_PROPS;
  let inherited = false;
  try {
    inherited = inheritedSet.has(propKey);
  } catch {
    inherited = false;
  }
  return {
    prop: propKey,
    dirty: layout ? 'layout' : (inherited ? 'style' : 'paint'),
    layout,
    inherited,
    customVar: false,
    cssPropKey: propKey,
  };
}

function mergeClassifications(list, ctx) {
  let layout = false;
  let paint = false;
  let style = false;
  let inherited = false;
  let hasVar = false;
  const props = [];
  const layoutPropNames = [];
  // Snapshot first (mutation-during-iteration containment), skip
  // null/undefined/sparse holes and unconvertible entries, and normalize
  // pre-classified objects: anything without a readable string .prop is
  // skipped instead of crashing on c.prop.
  for (const item of toArraySnapshot(list)) {
    if (item == null) continue;
    let c;
    if (typeof item === 'string') {
      c = classifyProp(item, ctx);
    } else if (typeof item === 'object' || typeof item === 'function') {
      const rawProp = tryReadField(item, 'prop');
      const propStr = rawProp == null ? null : tryString(rawProp);
      if (propStr === null) continue;
      c = {
        prop: propStr,
        dirty: tryReadField(item, 'dirty'),
        layout: tryReadField(item, 'layout') === true,
        inherited: tryReadField(item, 'inherited') === true,
        customVar: tryReadField(item, 'customVar') === true,
      };
    } else {
      c = classifyProp(item, ctx);
    }
    if (!c || typeof c.prop !== 'string') continue;
    props.push(c.prop);
    if (c.layout) {
      layout = true;
      layoutPropNames.push(c.prop);
    } else if (c.dirty === 'paint') {
      paint = true;
    } else {
      style = true;
    }
    if (c.inherited || c.customVar) inherited = true;
    if (c.customVar) hasVar = true;
  }
  const dirty = layout ? 'layout' : (paint ? 'paint' : (style ? 'style' : 'none'));
  return { dirty, layout, paint, style, inherited, hasVar, props, layoutProps: layoutPropNames };
}

function normalizeAttrDep(raw, ctx) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    return mergeClassifications([raw], ctx);
  }
  if (Array.isArray(raw)) {
    return mergeClassifications(raw, ctx);
  }
  if (typeof raw === 'object') {
    const rawProps = tryReadField(raw, 'props');
    const rawLayout = tryReadField(raw, 'layoutProps');
    const rawDirty = tryReadField(raw, 'dirty');
    if (rawProps || rawLayout || rawDirty) {
      const props = Array.isArray(rawProps) ? toArraySnapshot(rawProps).filter((p) => tryString(p) !== null) : [];
      const explicitLayout = Array.isArray(rawLayout) ? toArraySnapshot(rawLayout).filter((p) => tryString(p) !== null) : [];
      for (const p of explicitLayout) if (!props.includes(p)) props.push(p);
      const merged = mergeClassifications(props.length ? props : (rawDirty ? [rawDirty === 'layout' ? 'width' : 'color'] : []), ctx);
      if (Array.isArray(rawLayout) && rawLayout.length === 0 && rawDirty !== 'layout' && merged.layout && props.length === 0) {
        merged.dirty = 'style';
        merged.layout = false;
      }
      if (explicitLayout.length > 0) {
        for (const p of explicitLayout) {
          const pk = stylePropKey(p);
          if (isLayoutPropKey(pk, ctx) && !merged.layoutProps.includes(pk)) {
            merged.layoutProps.push(pk);
          }
        }
        if (merged.layoutProps.length > 0) {
          merged.layout = true;
          merged.dirty = 'layout';
        }
      }
      return merged;
    }
  }
  return null;
}

function builtinAttrKind(key) {
  return Object.prototype.hasOwnProperty.call(DEFAULT_ATTRIBUTE_CSS_DEPENDENCIES, key)
    ? DEFAULT_ATTRIBUTE_CSS_DEPENDENCIES[key].kind
    : undefined;
}

function lookupAttrDependency(key, ctx, node) {
  // Hostile ctx (throwing getters / throwing get/has) degrades to the
  // builtin table instead of aborting a write that already landed.
  const depSource = ctxField(ctx, 'attrDependencies') || ctxField(ctx, 'attributeDependencies');
  let hasGet = false;
  try {
    hasGet = !!(depSource && typeof depSource.get === 'function' && depSource.has(key));
  } catch {
    hasGet = false;
  }
  if (hasGet) {
    let rawCustom;
    try {
      rawCustom = depSource.get(key);
    } catch {
      rawCustom = undefined;
    }
    const custom = normalizeAttrDep(rawCustom, ctx);
    if (custom) return custom;
  } else if (depSource && typeof depSource === 'object') {
    let hasOwn = false;
    try {
      hasOwn = Object.prototype.hasOwnProperty.call(depSource, key);
    } catch {
      hasOwn = false;
    }
    if (hasOwn) {
      const custom = normalizeAttrDep(tryReadField(depSource, key), ctx);
      if (custom) return custom;
    }
  }
  const builtin = Object.prototype.hasOwnProperty.call(DEFAULT_ATTRIBUTE_CSS_DEPENDENCIES, key)
    ? DEFAULT_ATTRIBUTE_CSS_DEPENDENCIES[key]
    : undefined;
  if (builtin && builtin.props.length === 0 && builtin.kind !== 'style') {
    return { dirty: 'none', layout: false, paint: false, style: false, inherited: false, hasVar: false, props: [], layoutProps: [], kind: builtin.kind, needsMatch: key !== 'title' && key !== 'tabindex' };
  }
  if (builtin) {
    const base = normalizeAttrDep(builtin.props, ctx);
    return { ...base, kind: builtin.kind };
  }
  if (key.startsWith('aria-')) {
    return { dirty: 'none', layout: false, paint: false, style: false, inherited: false, hasVar: false, props: [], layoutProps: [], kind: 'aria', needsMatch: true };
  }
  if (key.startsWith('data-')) {
    return { dirty: 'none', layout: false, paint: false, style: false, inherited: false, hasVar: false, props: [], layoutProps: [], kind: 'data', needsMatch: true };
  }
  return { dirty: 'paint', layout: false, paint: true, style: false, inherited: false, hasVar: false, props: [], layoutProps: [], kind: 'unknown', needsMatch: true };
}

function candidateRulesFor(ctx, key, kind) {
  const lookup = ctxField(ctx, 'candidateRules') || ctxField(ctx, 'candidateRulesByAttr');
  if (!lookup) return null;
  if (typeof lookup === 'function') {
    let out;
    try {
      out = lookup(key, kind);
    } catch {
      return [];
    }
    return out || [];
  }
  if (lookup instanceof Map) {
    try {
      return lookup.get(key) || [];
    } catch {
      return [];
    }
  }
  if (typeof lookup === 'object') {
    const v = tryReadField(lookup, key);
    return v || [];
  }
  return [];
}

function ruleAffectsLayout(rule, ctx) {
  if (!rule || typeof rule !== 'object') return true;
  if (tryReadField(rule, 'layout') === true || tryReadField(rule, 'ruleLayoutMask') === true) return true;
  const ruleStyle = tryReadField(rule, 'style');
  if (tryReadField(rule, 'layout') === false && !ruleStyle) return false;
  const styleObj = ruleStyle || tryReadField(rule, 'styles') || null;
  if (!styleObj) return true;
  for (const prop of objectKeysSafe(styleObj)) {
    const c = classifyProp(prop, ctx);
    if (c && c.layout) return true;
  }
  return false;
}

function matchesSelectorDirect(node, selector, ctx, changedKeys) {
  // Throwing `matches` getters degrade exactly like throwing hooks: the
  // conservative match (true) instead of escaping classification.
  const ctxMatches = ctxField(ctx, 'matches');
  if (typeof ctxMatches === 'function') {
    try { return !!ctxMatches(node, selector, changedKeys); } catch { return true; }
  }
  const nodeMatches = tryReadField(node, 'matches');
  if (typeof nodeMatches === 'function') {
    try { return !!nodeMatches.call(node, selector); } catch { return true; }
  }
  return conservativeSelectorMatch(node, selector, changedKeys);
}

function withTemporaryNodeState(node, override, fn) {
  if (!override || !node) return fn();
  // Hostile node getters / frozen shells: the save/modify/restore cycle is
  // best-effort. A throwing read or write degrades to matching against the
  // live node state instead of escaping classification.
  const savedClasses = tryReadField(node, '_classes');
  const savedAttrs = tryReadField(node, 'attrs');
  const savedId = tryReadField(node, '_id');
  try {
    const classes = tryReadField(override, 'classes');
    if (classes) {
      try { node._classes = new Set(classes); } catch { /* frozen node */ }
    }
    const snapAttrs = tryReadField(override, 'attrs');
    if (snapAttrs) {
      try { node.attrs = snapAttrs; } catch { /* frozen node */ }
    }
    const snapId = tryReadField(override, 'id');
    if (snapId !== undefined) {
      try { node._id = snapId; } catch { /* frozen node */ }
    }
    return fn();
  } finally {
    try { node._classes = savedClasses; } catch { /* frozen node */ }
    try { node.attrs = savedAttrs; } catch { /* frozen node */ }
    try { node._id = savedId; } catch { /* frozen node */ }
  }
}

function ruleMatchesWithSnapshot(node, rule, ctx, changedKeys, snapshot) {
  if (!rule || typeof rule !== 'object') return true;
  const rawSelector = tryReadField(rule, 'selector');
  if (!rawSelector) return true;
  // An unconvertible selector (throwing @@toPrimitive/toString, Symbol)
  // matches conservatively, mirroring matchesSelectorDirect's hook catch.
  const selector = tryString(rawSelector);
  if (selector === null) return true;
  return withTemporaryNodeState(node, snapshot, () => matchesSelectorDirect(node, selector, ctx, changedKeys));
}

function ruleMatches(node, rule, ctx, changedKeys) {
  return ruleMatchesWithSnapshot(node, rule, ctx, changedKeys, null);
}

function conservativeSelectorMatch(node, selector, changedKeys) {
  const changedSet = new Set(toArraySnapshot(changedKeys || []).map((k) => tryString(k) ?? k)
    .filter((k) => typeof k === 'string'));
  const sel = tryString(selector) ?? '';
  const parts = sel.split(/[\s>]+/).filter(Boolean);
  const subject = parts.length ? parts[parts.length - 1] : sel;
  const subjectClasses = [];
  const subjectIdMatch = subject.match(/#([A-Za-z0-9_-]+)/);
  const re = /\.([A-Za-z0-9_-]+)/g;
  let m = re.exec(subject);
  while (m) {
    subjectClasses.push(m[1]);
    m = re.exec(subject);
  }
  const curClasses = currentClassSet(node);
  const changedClassNames = new Set();
  for (const k of changedSet) {
    if (k.startsWith('.')) changedClassNames.add(k.slice(1));
    else if (!k.startsWith('@') && !k.startsWith('[')) changedClassNames.add(k);
  }
  const subjectTouchesChangedClass = subjectClasses.some((c) => changedSet.has('.' + c) || changedSet.has(c) || changedClassNames.has(c));
  if (!subjectTouchesChangedClass) {
    return true;
  }
  const nodeId = tryString(tryReadField(node, '_id') || tryReadField(node, 'id'));
  if (subjectIdMatch && node && nodeId !== subjectIdMatch[1] && !changedSet.has('#' + subjectIdMatch[1]) && !changedSet.has('id')) {
    return false;
  }
  for (const cls of subjectClasses) {
    if (!changedClassNames.has(cls) && !changedSet.has('.' + cls) && !curClasses.has(cls) && !PSEUDO_STATE_CLASSES.has(cls)) {
      if (!changedSet.has('class')) return false;
    }
  }
  return true;
}

function resolveSelectorAwareImpact(key, baseImpact, kind, node, ctx, changedKeyList, beforeSnapshot) {
  const rules = candidateRulesFor(ctx, key, kind);
  // A throwing cssReferencedAttrs getter degrades to "not referenced" via
  // ctxField containment, so it cannot abort a write that already landed
  // (setAttributeGuarded) or escape classifyAttributeChange.
  const cssReferencedAttrs = ctxField(ctx, 'cssReferencedAttrs');
  let attrReferenced = false;
  try {
    attrReferenced = !!(cssReferencedAttrs && (cssReferencedAttrs instanceof Set ? cssReferencedAttrs.has(key)
      : (Array.isArray(cssReferencedAttrs) ? cssReferencedAttrs.includes(key) : false)));
  } catch {
    attrReferenced = false;
  }
  if (!rules && !attrReferenced) {
    if (baseImpact.layout && baseImpact.kind !== 'intrinsic' && baseImpact.kind !== 'display' && baseImpact.kind !== 'style') {
      return { dirty: 'none', layout: false, paint: false, style: false, inherited: false, hasVar: false, props: [], layoutProps: [], kind: baseImpact.kind || kind };
    }
    if (kind === 'data' || kind === 'aria') {
      return { dirty: 'none', layout: false, paint: false, style: false, inherited: false, hasVar: false, props: [], layoutProps: [], kind };
    }
    if (baseImpact.needsMatch) {
      return { dirty: baseImpact.dirty === 'layout' ? 'paint' : baseImpact.dirty, layout: false, paint: baseImpact.dirty === 'paint' || baseImpact.dirty === 'layout', style: false, inherited: false, hasVar: false, props: baseImpact.props, layoutProps: [] };
    }
    return { ...baseImpact, kind: baseImpact.kind || kind };
  }

  if (attrReferenced && (kind === 'data' || kind === 'aria') && (!rules || rules.length === 0)) {
    return { dirty: 'style', layout: false, paint: false, style: true, inherited: false, hasVar: false, props: [], layoutProps: [], kind };
  }

  let layout = false;
  let style = false;
  let paint = false;
  const layoutPropNames = new Set();

  for (const rule of toArraySnapshot(rules || [])) {
    const affectsLayout = ruleAffectsLayout(rule, ctx);
    const beforeMatch = beforeSnapshot ? matchesBeforeSnapshot(node, rule, beforeSnapshot, changedKeyList, kind) : false;
    const afterMatch = ruleMatches(node, rule, ctx, changedKeyList);
    if (beforeMatch || afterMatch) {
      if (affectsLayout) {
        layout = true;
        const ruleStyle = tryReadField(rule, 'style');
        if (ruleStyle) {
          for (const p of objectKeysSafe(ruleStyle)) {
            const c = classifyProp(p, ctx);
            if (c && c.layout) {
              const pk = tryString(stylePropKey(p));
              if (pk !== null) layoutPropNames.add(pk);
            }
          }
        }
      } else {
        style = true;
      }
    }
  }

  if (!layout && !style) {
    return { dirty: 'none', layout: false, paint: false, style: false, inherited: false, hasVar: false, props: [], layoutProps: [], kind };
  }
  const dirty = layout ? 'layout' : (style ? 'style' : (paint ? 'paint' : 'none'));
  return {
    dirty,
    layout,
    paint,
    style,
    inherited: false,
    hasVar: false,
    props: baseImpact.props || [],
    layoutProps: Array.from(layoutPropNames),
    kind,
  };
}

function matchesBeforeSnapshot(node, rule, beforeSnapshot, changedKeyList, kind) {
  if (!rule || !tryReadField(rule, 'selector')) return false;
  const matchedByRule = beforeSnapshot ? tryReadField(beforeSnapshot, 'matchedByRule') : undefined;
  if (matchedByRule) {
    let cached;
    try {
      cached = matchedByRule instanceof Map ? matchedByRule.get(rule) : tryReadField(matchedByRule, rule);
    } catch {
      cached = undefined;
    }
    if (typeof cached === 'boolean') return cached;
  }
  const snapshotMatcher = beforeSnapshot ? tryReadField(beforeSnapshot, 'matchesRule') : undefined;
  if (typeof snapshotMatcher === 'function') {
    try { return !!snapshotMatcher.call(beforeSnapshot, rule, kind, changedKeyList); } catch { return true; }
  }
  if (beforeSnapshot && (tryReadField(beforeSnapshot, 'classes') || tryReadField(beforeSnapshot, 'attrs'))) {
    return ruleMatchesWithSnapshot(node, rule, tryReadField(beforeSnapshot, 'ctx') || null, changedKeyList, beforeSnapshot);
  }
  return ruleMatches(node, rule, {}, changedKeyList);
}

function conservativeMatchWithState(selector, snapshot, kind, changedKeyList) {
  const selStr = tryString(selector);
  if (selStr === null) return true;
  const parts = selStr.split(/[\s>]+/).filter(Boolean);
  const subject = parts.length ? parts[parts.length - 1] : selStr;
  const subjectClasses = [];
  const re = /\.([A-Za-z0-9_-]+)/g;
  let m = re.exec(subject);
  while (m) {
    subjectClasses.push(m[1]);
    m = re.exec(subject);
  }
  const rawOldClasses = snapshot ? tryReadField(snapshot, 'classes') : undefined;
  let oldClasses = rawOldClasses;
  if (oldClasses && typeof oldClasses.has !== 'function') {
    oldClasses = new Set(toArraySnapshot(oldClasses).map((c) => tryString(c)).filter((c) => c !== null));
  }
  if (!oldClasses || typeof oldClasses.has !== 'function') oldClasses = new Set();
  const oldAttrs = (snapshot ? tryReadField(snapshot, 'attrs') : undefined) || {};
  const changedClasses = new Set();
  for (const k of toArraySnapshot(changedKeyList || [])) {
    const s = tryString(k);
    if (s === null) continue;
    if (s.startsWith('.')) changedClasses.add(s.slice(1));
    else if (!s.startsWith('[') && !s.startsWith('@')) changedClasses.add(s);
  }
  const touchesClass = kind === 'class' && subjectClasses.some((c) => changedClasses.has(c));
  if (!touchesClass) {
    for (const cls of subjectClasses) {
      if (!oldClasses.has(cls)) return false;
    }
    const idMatch = subject.match(/#([A-Za-z0-9_-]+)/);
    if (idMatch && tryString(snapshot ? tryReadField(snapshot, 'id') : undefined) !== idMatch[1]) return false;
    const attrRe = /\[([^\]=~|^*\s]+)(?:[~|^$*]?=("[^"]*"|'[^']*'|[^\]]+))?\]/g;
    let am = attrRe.exec(subject);
    while (am) {
      const attrName = am[1].toLowerCase();
      let present = false;
      try {
        present = attrName in oldAttrs;
      } catch {
        present = false;
      }
      if (!present) return false;
      if (am[2]) {
        const expected = am[2].replace(/^['"]|['"]$/g, '');
        if (tryString(tryReadField(oldAttrs, attrName)) !== expected) return false;
      }
      am = attrRe.exec(subject);
    }
    return true;
  }
  for (const cls of subjectClasses) {
    if (!changedClasses.has(cls) && !oldClasses.has(cls) && !PSEUDO_STATE_CLASSES.has(cls)) return false;
  }
  return true;
}

function snapshotBefore(node, key, kind, ctx) {
  if (kind !== 'class' && kind !== 'data' && kind !== 'aria' && kind !== 'selector' && kind !== 'state' && kind !== 'interaction') return null;
  let attrsCopy = {};
  const attrs = tryReadField(node, 'attrs');
  if (attrs && (typeof attrs === 'object' || typeof attrs === 'function')) {
    try {
      attrsCopy = { ...attrs };
    } catch {
      attrsCopy = {};
      for (const ak of objectKeysSafe(attrs)) {
        const v = tryReadField(attrs, ak);
        if (v !== undefined) attrsCopy[ak] = v;
      }
    }
  }
  const idRaw = tryReadField(node, '_id');
  return {
    classes: currentClassSet(node),
    attrs: attrsCopy,
    id: idRaw ? tryString(idRaw) || '' : '',
    matchedByRule: null,
    ctx: ctx || null,
  };
}

export function classifyCssProperties(props, ctx = {}) {
  // A lone string is a single-prop shorthand, not a char list; non-iterable
  // inputs classify as empty instead of throwing TypeError.
  if (typeof props === 'string') return mergeClassifications([props], ctx);
  return mergeClassifications(props || [], ctx);
}

export function classifyAttributeChange(node, name, ctx = {}) {
  const key = attrKeyFor(node, name);
  const kind = key === 'class' ? 'class' : (key.startsWith('data-') ? 'data' : (key.startsWith('aria-') ? 'aria' : (builtinAttrKind(key) || 'attr')));
  const base = lookupAttrDependency(key, ctx, node);
  return resolveSelectorAwareImpact(key, { ...base, kind }, kind, node, ctx, [key, kind === 'class' ? '.class' : `[${key}]`], null);
}

function mergeDirtyLevel(a, b) {
  const rank = { none: 0, paint: 1, style: 2, layout: 3 };
  const ra = rank[a] !== undefined ? rank[a] : 0;
  const rb = rank[b] !== undefined ? rank[b] : 0;
  return rb > ra ? b : a;
}

function styleValuesBag(node, create = true) {
  if (!node || (typeof node !== 'object' && typeof node !== 'function')) return null;
  let style;
  try {
    style = node.style;
  } catch {
    return null;
  }
  if (!style) {
    if (!create) return null;
    try {
      node.style = { node, _values: Object.create(null) };
    } catch {
      return null;
    }
    style = tryReadField(node, 'style');
    if (!style) return null;
  }
  const values = tryReadField(style, '_values');
  if (values && (typeof values === 'object' || typeof values === 'function')) {
    return values;
  }
  return null;
}

function syncInlineStyleValues(node, nextValuesObj) {
  const bag = styleValuesBag(node, true);
  if (bag) {
    for (const k of objectKeysSafe(bag)) {
      try {
        delete bag[k];
      } catch { /* hostile bag: best-effort clear */ }
    }
    for (const k of objectKeysSafe(nextValuesObj)) {
      try {
        bag[k] = nextValuesObj[k];
      } catch { /* hostile bag: best-effort sync */ }
    }
  } else {
    const styleObj = tryReadField(node, 'style');
    if (styleObj) {
      for (const k of objectKeysSafe(nextValuesObj)) {
        try {
          styleObj[k] = nextValuesObj[k];
        } catch { /* hostile style object: best-effort sync */ }
      }
    }
  }
  let bgFlag = false;
  const bgImg = tryReadField(nextValuesObj, 'backgroundImage');
  const bg = bgImg !== undefined ? bgImg : tryReadField(nextValuesObj, 'background');
  if (bg !== undefined) {
    const s = tryString(bg);
    bgFlag = s !== null && s.indexOf('url(') !== -1;
  }
  try {
    node._inlineBackground = bgFlag;
  } catch { /* frozen node: flag write is best-effort */ }
  return nextValuesObj;
}

function inlineStyleImpact(prevValues, nextValues, ctx) {
  const changedProps = [];
  const nextKeys = objectKeysSafe(nextValues);
  const prevKeys = objectKeysSafe(prevValues);
  for (const k of nextKeys) {
    const nextVal = tryString(tryReadField(nextValues, k));
    const prevVal = tryString(tryReadField(prevValues, k));
    if (!(k in (prevValues || {})) || prevVal !== nextVal) changedProps.push(k);
  }
  for (const k of prevKeys) {
    if (!(k in (nextValues || {}))) changedProps.push(k);
  }
  if (changedProps.length === 0) {
    return { dirty: 'none', layout: false, paint: false, style: false, inherited: false, hasVar: false, props: [], layoutProps: [] };
  }
  const items = changedProps.map((p) => classifyProp(p, ctx));
  return mergeClassifications(items, ctx);
}

function parseInlineStyleObject(strValue) {
  const values = Object.create(null);
  const s = String(strValue || '');
  let start = 0;
  let depth = 0;
  let quote = '';
  const parts = [];
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    else if (ch === ';' && depth === 0) {
      parts.push(s.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(s.slice(start));
  for (const part of parts) {
    let d = 0;
    let q = '';
    let colon = -1;
    for (let i = 0; i < part.length; i += 1) {
      const ch = part[i];
      if (q) {
        if (ch === '\\') { i += 1; continue; }
        if (ch === q) q = '';
        continue;
      }
      if (ch === '"' || ch === "'") { q = ch; continue; }
      if (ch === '(') d += 1;
      else if (ch === ')' && d > 0) d -= 1;
      else if (ch === ':' && d === 0) { colon = i; break; }
    }
    if (colon < 0) continue;
    const rawKey = part.slice(0, colon).trim();
    const val = part.slice(colon + 1).trim();
    if (!rawKey || !val) continue;
    const key = rawKey.startsWith('--') ? rawKey : stylePropKey(rawKey);
    values[key] = val;
  }
  return values;
}

const DISABLED_IDL_TAGS = new Set(['button', 'fieldset', 'input', 'optgroup', 'option', 'select', 'textarea']);

function syncDisabledIdlProperty(node) {
  const tag = String(node && node.tagName || '').toLowerCase();
  const isControl = DISABLED_IDL_TAGS.has(tag);
  const ownDesc = Object.getOwnPropertyDescriptor(node, 'disabled');
  if (ownDesc && !ownDesc.configurable) return;
  try {
    if (isControl) {
      if (ownDesc && typeof ownDesc.get === 'function') return;
      Object.defineProperty(node, 'disabled', {
        configurable: true,
        enumerable: ownDesc ? ownDesc.enumerable : true,
        get() { return hasOwnAttr(this, 'disabled'); },
        set(v) {
          if (v) setAttributeGuarded(this, 'disabled', '', this._guardCtx || undefined);
          else removeAttributeGuarded(this, 'disabled', this._guardCtx || undefined);
        },
      });
    } else if (!ownDesc || ownDesc.get) {
      // HTMLDivElement/HTMLSpanElement etc. have no `disabled` IDL reflection; a host
      // base-class getter that treats `disabled` as an IDL boolean on all tags must be
      // shadowed so `el.disabled` stays `undefined` (Chrome `!!div.disabled === false`).
      Object.defineProperty(node, 'disabled', {
        value: undefined,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    }
  } catch {
    // Non-extensible host node: attrs.disabled still reflects presence via hasAttribute.
  }
}

function applyAttributeValue(node, key, strValue, isBooleanAttr, ctx = {}) {
  const attrs = getAttrs(node);
  if (!attrs) return;
  if (key === 'id') {
    try {
      node._id = strValue;
    } catch { /* frozen node: _id stays at its prior value */ }
    return;
  }
  if (key === 'class') {
    applyClassesDirect(node, parseClassTokens(strValue));
    return;
  }
  if (key === 'style') {
    const parsed = parseInlineStyleObject(strValue);
    setOwnAttr(attrs, 'style', strValue);
    const styleObj = tryReadField(node, 'style');
    const setPropertyFn = styleObj ? tryReadField(styleObj, 'setProperty') : undefined;
    if (shouldUseNativeMethods(node, ctx) && styleObj && typeof setPropertyFn === 'function') {
      const prevBag = styleValuesBag(node, false) || {};
      const allKeys = new Set([...objectKeysSafe(prevBag), ...objectKeysSafe(parsed)]);
      const removePropertyFn = tryReadField(styleObj, 'removeProperty');
      let nativePushed = false;
      for (const k of allKeys) {
        const cssName = k.startsWith('--') ? k : camelToKebab(k);
        if (!(k in parsed)) {
          const prevVal = tryReadField(prevBag, k);
          if (prevVal !== undefined && typeof removePropertyFn === 'function') {
            safeHook(() => removePropertyFn.call(styleObj, cssName));
            nativePushed = true;
          }
        } else if (tryString(tryReadField(prevBag, k)) !== tryString(tryReadField(parsed, k))) {
          safeHook(() => setPropertyFn.call(styleObj, cssName, String(parsed[k])));
          nativePushed = true;
        }
      }
      try {
        node._lastStyleRecordsPushedNatively = nativePushed;
      } catch { /* frozen node */ }
      return;
    }
    try {
      node._lastStyleRecordsPushedNatively = false;
    } catch { /* frozen node */ }
    syncInlineStyleValues(node, parsed);
    return;
  }
  if (key === 'hidden') {
    try {
      node._hidden = true;
    } catch { /* frozen node */ }
    setOwnAttr(attrs, 'hidden', strValue);
    return;
  }
  setOwnAttr(attrs, key, strValue);
  if (key === 'disabled') {
    if (isBooleanAttr) {
      try {
        node._disabledAttr = true;
      } catch { /* frozen node */ }
    }
    syncDisabledIdlProperty(node);
  }
}

function applyClassesDirect(node, tokens) {
  if (!node || (typeof node !== 'object' && typeof node !== 'function')) return;
  const current = tryReadField(node, '_classes');
  if (current instanceof Set) {
    try {
      current.clear();
      for (const t of tokens) current.add(t);
      return;
    } catch {
      // Fall through to wholesale replacement below.
    }
  }
  try {
    node._classes = new Set(tokens);
  } catch { /* frozen node: token view cannot be replaced */ }
}

// P2-4 honesty re-read: `changed` on a removal result means the entry is
// actually gone. On a frozen bag/node the best-effort delete silently
// survives, and a result claiming `changed:true` would mislead host-storage
// and mutation-observer consumers into believing a mutation landed.
//
// Landability probe for the class-removal honesty gate (M1130 class arm).
// True when the removal write can move every raw storage the entry lives
// in: a live _classes Set clears in place even when frozen (freeze does
// not seal the Set protocol), a live attrs bag deletes its class key, a
// live node takes _classAttr=undefined, and the native ClassList.value
// path is left to applyClassChange (its own write is the landed effect).
// False only when a raw survivor is already certain: a non-configurable
// own attrs.class, or an entry whose every storage write is frozen out.
function classRemovalCanLand(node, prevSet) {
  // Every storage the class entry can live in, probed INDEPENDENTLY:
  // the removal lands iff each storage that currently HOLDS class state
  // can move. (A single stuck storage that holds nothing is harmless —
  // e.g. a frozen attrs bag without a class key, or a frozen node whose
  // _classAttr is already undefined and whose token Set clears in place.)
  const isFrozenSafe = (o) => {
    try {
      return !!(Object.isFrozen && Object.isFrozen(o));
    } catch {
      return false;
    }
  };
  // 1) attrs.class present and undeletable.
  const attrs = tryReadField(node, 'attrs');
  if (attrs && (typeof attrs === 'object' || typeof attrs === 'function') && hasOwnAttr(node, 'class')) {
    let ownDesc;
    try {
      ownDesc = Object.getOwnPropertyDescriptor(attrs, 'class');
    } catch {
      ownDesc = undefined;
    }
    if (ownDesc && !ownDesc.configurable) return false;
    if (isFrozenSafe(attrs)) return false;
  }
  // 2) Raw _classAttr present and unwritable (accessor/data descriptor or
  //    frozen shell). An accessor WITHOUT a setter is unwritable for our
  //    purposes; a data descriptor needs writable:true. When the node is
  //    frozen the assignment is a no-op in sloppy hosts and swallowed by
  //    writeClassAttrStorage's try/catch in strict ones — either way the
  //    raw value would survive.
  if (hasClassAttrStorage(node)) {
    const rawVal = tryReadField(node, '_classAttr');
    if (rawVal !== undefined && rawVal !== null && tryString(rawVal) !== '') {
      let ownDesc;
      try {
        ownDesc = Object.getOwnPropertyDescriptor(node, '_classAttr');
      } catch {
        ownDesc = undefined;
      }
      if (ownDesc) {
        if ('value' in ownDesc && !ownDesc.writable) return false;
        if ('get' in ownDesc && typeof ownDesc.set !== 'function') return false;
      }
      if (isFrozenSafe(node)) return false;
    }
  }
  // 3) Token view present but neither clearable in place nor replaceable.
  if (prevSet.size > 0) {
    const liveClasses = tryReadField(node, '_classes');
    if (!(liveClasses instanceof Set)) {
      let ownDesc;
      try {
        ownDesc = Object.getOwnPropertyDescriptor(node, '_classes');
      } catch {
        ownDesc = undefined;
      }
      const replaceable = !!(ownDesc && 'value' in ownDesc && ownDesc.writable) || !isFrozenSafe(node);
      if (!replaceable) return false;
    }
  }
  return true;
}

function attrEntryGoneAfterRemove(node, key) {
  if (key === 'class') {
    return currentClassSet(node).size === 0 && !hasClassAttrValue(node);
  }
  if (key === 'style') {
    if (hasOwnAttr(node, 'style')) return false;
    const bag = styleValuesBag(node, false);
    return !bag || objectKeysSafe(bag).length === 0;
  }
  if (key === 'id') {
    const idVal = tryString(tryReadField(node, '_id'));
    return !(idVal !== null && idVal !== '') && !hasOwnAttr(node, 'id');
  }
  if (hasOwnAttr(node, key)) return false;
  if (key === 'tabindex' && hasOwnAttr(node, 'tabIndex')) return false;
  return true;
}

function applyRemoveAttrValue(node, key) {
  const attrs = getAttrs(node);
  if (!attrs) return;
  if (key === 'id') {
    try {
      node._id = '';
    } catch { /* frozen node */ }
    if (tryReadField(attrs, 'id') !== undefined) {
      try {
        delete attrs.id;
      } catch { /* non-configurable entry */ }
    }
  } else if (key === 'class') {
    applyClassesDirect(node, []);
  } else if (key === 'style') {
    const bag = styleValuesBag(node, false);
    if (bag) {
      for (const k of objectKeysSafe(bag)) {
        try {
          delete bag[k];
        } catch { /* hostile bag */ }
      }
    }
    try {
      delete attrs.style;
    } catch { /* non-configurable entry */ }
    try {
      node._inlineBackground = false;
    } catch { /* frozen node */ }
  } else if (key === 'hidden') {
    try {
      delete attrs.hidden;
    } catch { /* non-configurable entry */ }
    try {
      node._hidden = false;
    } catch { /* frozen node */ }
  } else {
    let has = false;
    try {
      has = Object.prototype.hasOwnProperty.call(attrs, key);
    } catch {
      has = false;
    }
    if (has) {
      try {
        delete attrs[key];
      } catch { /* non-configurable entry */ }
    }
    if (key === 'tabindex') {
      try {
        delete attrs.tabIndex;
      } catch { /* non-configurable entry */ }
    }
    if (key === 'disabled') {
      try {
        delete node._disabledAttr;
      } catch { /* frozen node */ }
      const tagName = tryString(tryReadField(node, 'tagName'));
      const tag = (tagName || '').toLowerCase();
      let ownDesc;
      try {
        ownDesc = Object.getOwnPropertyDescriptor(node, 'disabled');
      } catch {
        ownDesc = undefined;
      }
      if (ownDesc && ownDesc.configurable && !DISABLED_IDL_TAGS.has(tag) && 'value' in ownDesc) {
        try {
          delete node.disabled;
        } catch { /* frozen node */ }
      }
    }
  }
}

function invokeObserverHooks(node, key, dirtyInfo, ctx, removed) {
  // All host hooks are safeHook'd: a throwing markDirty/recordMutation/
  // invalidateComputed must not abort a write that already landed (M148).
  const recordMutation = ctxField(ctx, 'recordMutation');
  if (typeof recordMutation === 'function') {
    safeHook(() => {
      if (key === 'class') {
        recordMutation(node, {
          attribute: key,
          dirty: dirtyInfo.dirty,
          removed: !!removed,
          oldValue: dirtyInfo.oldValue !== undefined ? dirtyInfo.oldValue : null,
        });
      } else {
        recordMutation(node, { attribute: key, dirty: dirtyInfo.dirty, removed: !!removed });
      }
    });
  }
  const dirty = dirtyInfo.dirty;
  const invalidate = tryReadField(node, 'invalidateComputed');
  if (dirty === 'none') {
    // Even when dirty classification is 'none' (no layout/paint dirty needed), attribute
    // values changed and may match CSS attribute selectors ([data-mode=...]) — drop this
    // node's _computed lazily via official invalidateComputed (does not mark layout dirty).
    if (node && dirty !== 'layout' && typeof invalidate === 'function') {
      safeHook(() => invalidate.call(node));
    }
    bumpAttrsRev(node);
    return;
  }
  const markDirtyHook = ctxField(ctx, 'markDirty');
  if (typeof markDirtyHook === 'function') {
    // Custom markDirty hook supplied: also ensure _computed is invalidated on real UINodes.
    if (typeof invalidate === 'function' && dirty !== 'paint') safeHook(() => invalidate.call(node));
    safeHook(() => markDirtyHook(node, dirty, { attr: key }));
    bumpAttrsRev(node);
    return;
  }
  // No custom ctx.markDirty: invalidate computed cache & mark real node via its own method
  // (which also pushes official style mutation records into tree.js observer).
  if (dirty === 'layout') {
    if (typeof invalidate === 'function') safeHook(() => invalidate.call(node));
    pushDirtyChannel(ctx, 'layoutDirty', node, 'layout');
  } else if (dirty === 'style') {
    if (typeof invalidate === 'function') safeHook(() => invalidate.call(node));
    pushDirtyChannel(ctx, 'styleDirty', node, 'style');
  } else if (dirty === 'paint') {
    pushDirtyChannel(ctx, 'paintDirty', node, 'paint');
  }
  bumpAttrsRev(node);
}

function pushDirtyChannel(ctx, listName, node, kind) {
  let handledByCtx = false;
  if (ctx) {
    const list = ctxField(ctx, listName);
    if (Array.isArray(list)) {
      safeHook(() => list.push({ node, kind }));
      handledByCtx = true;
    } else if (list && typeof tryReadField(list, 'add') === 'function') {
      safeHook(() => list.add(node));
      handledByCtx = true;
    }
    const onDirty = ctxField(ctx, 'onDirty');
    if (typeof onDirty === 'function') {
      safeHook(() => onDirty(node, kind));
      handledByCtx = true;
    }
  }
  // P1-2 fallback: when no ctx dirty hook/channel handled it, mark the real node dirty
  // directly so node.dirty and TREE_MUTATION_RECORDS reflect the mutation (tree.js markDirty).
  if (!handledByCtx && node) {
    const nodeMarkDirty = tryReadField(node, 'markDirty');
    if (typeof nodeMarkDirty === 'function') {
      safeHook(() => nodeMarkDirty.call(node, kind === 'layout' ? 'layout' : (kind === 'style' ? 'style' : 'paint')));
    }
  }
}

function shouldUseNativeMethods(node, ctx) {
  if (ctxField(ctx, 'useNativeDomMethods') === false) return false;
  if (ctxField(ctx, 'deferDomEffectsToBridge') === true) return false;
  if (!node) return false;
  const classes = tryReadField(node, '_classes');
  const invalidate = tryReadField(node, 'invalidateComputed');
  const classList = tryReadField(node, 'classList');
  return !!(classes instanceof Set && typeof invalidate === 'function' && classList);
}

function notifyVarEdge(ctx, key, oldVal, newVal) {
  const fn = ctxField(ctx, 'noteCssVarUsage');
  if (typeof fn === 'function') {
    safeHook(() => fn(key, newVal === undefined ? '' : newVal));
  }
}

// Successful-removal extras shared by every removeAttributeGuarded branch
// (generic / style / class): applied:true + reason:'changed' + value:undefined
// (+ the old class value for the class branch). The absent-attribute early
// return keeps its reason-only shape on every branch; applied/reason/value
// extras only describe an attempted removal that landed or did not.
function withRemovalExtras(result, name, oldValue) {
  for (const [k, v] of [['applied', true], ['reason', 'changed'], ['value', undefined], ['name', name], ['oldValue', oldValue]]) {
    Object.defineProperty(result, k, { value: v, writable: true, configurable: true, enumerable: false });
  }
  return result;
}

function makeResult(core, extra) {
  const out = { changed: !!core.changed, dirty: core.dirty, reloaded: !!core.reloaded };
  if (extra && typeof extra === 'object') {
    for (const k of Object.keys(extra)) {
      Object.defineProperty(out, k, {
        value: extra[k],
        writable: true,
        configurable: true,
        enumerable: false,
      });
    }
  }
  return out;
}

function unchangedResult(reason) {
  return makeResult({ changed: false, dirty: 'none', reloaded: false }, reason ? { reason } : undefined);
}

export function setAttributeGuarded(node, name, value, ctx = {}) {
  if (!node) throw new TypeError('setAttributeGuarded: node is required');
  const key = attrKeyFor(node, name);
  const strValue = toGuardedString(value);
  const isBooleanAttr = BOOLEAN_ATTRIBUTES.has(key) && isHtmlDocumentNode(node);

  if (key === 'class') {
    return runClassRecordScope(node, () => {
      const prevSet = currentClassSet(node);
      const nextTokens = parseClassTokens(strValue);
      const nextSet = new Set(nextTokens);
      let sameOrder = prevSet.size === nextTokens.length;
      if (sameOrder) {
        let i = 0;
        for (const c of prevSet) {
          if (c !== nextTokens[i]) { sameOrder = false; break; }
          i += 1;
        }
      }
      if (sameOrder) {
        // Raw host storage (Chrome DOM attribute) receives the authored string even for a
        // same raw value (Chrome still queues a class attributes record); the return
        // contract stays the same-value short-circuit (no dirty/mutation hooks).
        if (hasClassAttrStorage(node)) writeClassAttrStorage(node, strValue);
        return unchangedResult('same-value');
      }
      const removed = [];
      const added = [];
      for (const c of prevSet) if (!nextSet.has(c)) removed.push(c);
      for (const c of nextSet) if (!prevSet.has(c)) added.push(c);
      const classRes = applyClassChange(node, nextTokens, nextSet, { added, removed }, ctx);
      if (hasClassAttrStorage(node)) writeClassAttrStorage(node, strValue);
      return classRes;
    });
  }

  const hadKey = key === 'id' ? (!!tryReadField(node, '_id') || hasOwnAttr(node, 'id')) : hasOwnAttr(node, key);
  const prevVal = readAttrRaw(node, key);
  if (hadKey && String(prevVal) === strValue) {
    // Chrome queues an attributes mutation record for same-value setAttribute: write the
    // host attribute storage so the host MutationObserver observes it, while keeping the
    // bridge short-circuit contract (changed:false / dirty:'none' / no dirty or reload hooks).
    applyAttributeValue(node, key, strValue, isBooleanAttr, ctx);
    return unchangedResult('same-value');
  }

  const beforeSnapshot = snapshotBefore(node, key, key.startsWith('data-') ? 'data' : (key.startsWith('aria-') ? 'aria' : (builtinAttrKind(key) || 'attr')), ctx);
  const prevInlineStyle = key === 'style' ? Object.assign(Object.create(null), styleValuesBag(node, false) || {}) : null;
  applyAttributeValue(node, key, strValue, isBooleanAttr, ctx);
  if (key === 'style') {
    const nextValues = Object.assign(Object.create(null), styleValuesBag(node, false) || {});
    const impact = inlineStyleImpact(prevInlineStyle, nextValues, ctx);
    if (impact.dirty !== 'none' && !tryReadField(node, '_lastStyleRecordsPushedNatively')) {
      invokeObserverHooks(node, key, impact, ctx, false);
      // Ensure computed cache is dropped and dirty flags set on real nodes even if a custom
      // ctx.markDirty hook only records telemetry without touching node:
      if (typeof ctxField(ctx, 'markDirty') === 'function') {
        const inv = tryReadField(node, 'invalidateComputed');
        if (typeof inv === 'function') safeHook(() => inv.call(node));
      }
    }
    const nativePushed = !!tryReadField(node, '_lastStyleRecordsPushedNatively');
    try {
      delete node._lastStyleRecordsPushedNatively;
    } catch { /* frozen node */ }
    return makeResult(
      { changed: true, dirty: impact.dirty, reloaded: false },
      {
        value: strValue, name: key, cssProps: impact.props, layoutProps: impact.layoutProps,
        reason: 'changed', nativeRecordsPushed: nativePushed,
      },
    );
  }

  const tagNameForSrc = tryString(tryReadField(node, 'tagName'));
  if (key === 'src' && (tagNameForSrc || '').toUpperCase() === 'IMG') {
    return setSrcGuardedInternal(node, strValue, ctx, { alreadyApplied: true, previousValue: hadKey ? String(prevVal) : undefined, beforeSnapshot });
  }

  const kind = key.startsWith('data-') ? 'data' : (key.startsWith('aria-') ? 'aria' : (builtinAttrKind(key) || 'attr'));
  const baseImpact = lookupAttrDependency(key, ctx, node);
  const impact = resolveSelectorAwareImpact(key, { ...baseImpact, kind }, kind, node, ctx, [key], beforeSnapshot);

  invokeObserverHooks(node, key, impact, ctx, false);
  return makeResult(
    { changed: true, dirty: impact.dirty, reloaded: false },
    {
      oldValue: hadKey ? (tryString(prevVal) ?? null) : null,
      value: strValue,
      name: key,
      cssProps: impact.props,
      layoutProps: impact.layoutProps,
      inherited: impact.inherited,
      reason: 'changed',
    },
  );
}

function applyClassChange(node, nextTokens, nextSet, diff, ctx) {
  const { added, removed } = diff;
  const beforeClasses = currentClassSet(node);
  const beforeClassString = beforeClasses.size > 0 ? Array.from(beforeClasses).join(' ') : null;
  const removedRules = [];
  const classRulesSource = ctxField(ctx, 'classRules');
  if (classRulesSource && typeof classRulesSource === 'object') {
    for (const cls of removed) {
      const list = tryReadField(classRulesSource, cls);
      if (Array.isArray(list)) {
        for (const r of toArraySnapshot(list)) removedRules.push({ cls, rule: r });
      }
    }
  }

  let nativeClassRecordsPushed = false;
  const nodeClassList = tryReadField(node, 'classList');
  let hasNativeClassList = false;
  if (nodeClassList) {
    try {
      hasNativeClassList = typeof nodeClassList.add === 'function' && typeof nodeClassList.remove === 'function' && 'value' in Object(nodeClassList);
    } catch {
      hasNativeClassList = false;
    }
  }
  if (shouldUseNativeMethods(node, ctx) && hasNativeClassList) {
    // Single native classList.value assignment runs notePseudoClassChange,
    // clearRuleCandidateCache, recordStyleMutation (exactly 1 TreeMutationObserver record),
    // markDirty and invalidateSelectorCache once with no intermediate remove/add state.
    // Host ClassList.value setter (tree.js:913-927) splits on /\s+/: safe only when no
    // nextToken contains any JS whitespace (\u00A0, \v, \u2003 etc. would be split/dropped).
    const hasUnsafeToken = nextTokens.some((t) => JS_SPACE_RE.test(t));
    if (!hasUnsafeToken) {
      try {
        nodeClassList.value = nextTokens.join(' ');
      } catch {
        applyClassesDirect(node, nextTokens);
      }
    } else {
      // Stage prevSet + unsafe added tokens in _classes and pass safe next tokens so host
      // computes `changed` containing every real added/removed token verbatim, then write
      // exact ordered nextTokens and drop the intermediate _computed resolved by markDirty.
      const nextSafeTokens = [];
      for (const t of nextTokens) if (!JS_SPACE_RE.test(t)) nextSafeTokens.push(t);
      const prevPlusUnsafeAdded = new Set(beforeClasses);
      for (const t of added) if (JS_SPACE_RE.test(t)) prevPlusUnsafeAdded.add(t);
      try {
        node._classes = prevPlusUnsafeAdded;
      } catch { /* frozen node: staging skipped, exact write below still runs */ }
      try {
        nodeClassList.value = nextSafeTokens.join(' ');
      } catch { /* hostile host value setter: exact write below still runs */ }
      applyClassesDirect(node, nextTokens);
      const inv = tryReadField(node, 'invalidateComputed');
      if (typeof inv === 'function') safeHook(() => inv.call(node));
    }
    nativeClassRecordsPushed = true;
  } else {
    applyClassesDirect(node, nextTokens);
  }
  {
    const attrsNow = tryReadField(node, 'attrs');
    if (attrsNow && hasOwnAttr(node, 'class')) {
      try {
        delete attrsNow.class;
      } catch { /* non-configurable entry */ }
    }
  }

  let dirty = 'none';
  const layoutPropsFound = new Set();
  const candidateProps = [];
  const classifyClassesFn = ctxField(ctx, 'classifyClasses');
  if (typeof classifyClassesFn === 'function') {
    let custom;
    try {
      custom = classifyClassesFn(node, { added: added.slice(), removed: removed.slice(), classes: nextTokens.slice(), previousClasses: Array.from(beforeClasses) });
    } catch {
      custom = undefined;
    }
    if (custom) {
      if (typeof custom === 'string') dirty = custom;
      else if (tryReadField(custom, 'dirty')) dirty = tryReadField(custom, 'dirty');
      const customLayout = tryReadField(custom, 'layoutProps');
      if (Array.isArray(customLayout)) {
        for (const p of toArraySnapshot(customLayout)) {
          const ps = tryString(p);
          if (ps !== null) layoutPropsFound.add(ps);
        }
      }
    }
    if (dirty === 'none') dirty = 'style';
  } else {
    const lookup = ctxField(ctx, 'candidateRulesByClass') || ctxField(ctx, 'candidateRules');
    const getClassRules = (cls) => {
      try {
        if (lookup instanceof Map) return lookup.get(cls) || lookup.get('.' + cls) || [];
      } catch {
        return [];
      }
      if (typeof lookup === 'function') {
        try {
          return lookup(cls, 'class') || [];
        } catch {
          return [];
        }
      }
      const direct = tryReadField(lookup, cls);
      if (Array.isArray(direct)) return direct;
      const dotted = tryReadField(lookup, '.' + cls);
      if (Array.isArray(dotted)) return dotted;
      return null;
    };
    const rulesByAttrField = ctxField(ctx, 'candidateRules');
    const rulesByClassField = ctxField(ctx, 'candidateRulesByClass');
    const allRulesAvailable = rulesByAttrField instanceof Map || typeof rulesByAttrField === 'function'
      || rulesByClassField instanceof Map || (rulesByClassField && typeof rulesByClassField === 'object')
      || !!(lookup && typeof lookup === 'object');

    if (allRulesAvailable) {
      const seen = new Set();
      const candidates = new Set([...added, ...removed]);
      for (const cls of candidates) {
        const rules = getClassRules(cls);
        if (!rules) continue;
        for (const rule of rules) {
          if (!rule || seen.has(rule)) continue;
          seen.add(rule);
          // Do NOT filter by subject-only position: a class on this node (e.g. .panel) can
          // also complete an ancestor compound for `.panel .active` on this node, and
          // descendant rules with this node as subject also matter via selector matching.
          const beforeAttrs = tryReadField(node, 'attrs') || {};
          const beforeId = tryString(tryReadField(node, '_id')) || '';
          const beforeMatch = matchesBeforeSnapshot(node, rule, { classes: beforeClasses, attrs: beforeAttrs, id: beforeId, ctx }, [cls], 'class');
          const afterMatch = ruleMatches(node, rule, ctx, added.map((c) => '.' + c));
          if (!beforeMatch && !afterMatch) continue;
          const ruleStyle = tryReadField(rule, 'style');
          if (ruleAffectsLayout(rule, ctx)) {
            dirty = mergeDirtyLevel(dirty, 'layout');
            if (ruleStyle) {
              for (const p of objectKeysSafe(ruleStyle)) {
                const c = classifyProp(p, ctx);
                if (c && c.layout) layoutPropsFound.add(stylePropKey(p));
              }
            }
          } else {
            dirty = mergeDirtyLevel(dirty, 'style');
          }
          if (ruleStyle) {
            for (const p of toArraySnapshot(Object.keys(ruleStyle))) {
              const pk = tryString(stylePropKey(p));
              if (pk !== null) candidateProps.push(pk);
            }
          }
        }
      }
    } else if (ctxField(ctx, 'layoutClasses') instanceof Set) {
      dirty = 'style';
      const layoutClassesSet = ctxField(ctx, 'layoutClasses');
      for (const c of [...added, ...removed]) {
        let hit = false;
        try {
          hit = layoutClassesSet.has(c);
        } catch {
          hit = false;
        }
        if (hit) dirty = 'layout';
      }
    } else {
      // P2: when no rule index is injected, a real class change must conservatively
      // mark style dirty (never silently skip invalidation with dirty:'none').
      dirty = 'style';
    }
  }

  // Pure order-only rewrite ('a b' -> 'b a') changes the class attribute string even
  // though class token membership diff is empty; [class="..."] selectors can still match
  // differently, so route through normal invalidation + single notification (never 'none').
  if (dirty === 'none' && added.length === 0 && removed.length === 0) dirty = 'style';

  const info = {
    dirty,
    layout: dirty === 'layout',
    style: dirty === 'style',
    paint: dirty === 'paint',
    inherited: false,
    hasVar: false,
    props: candidateProps,
    layoutProps: Array.from(layoutPropsFound),
    oldValue: beforeClassString,
  };
  if (dirty !== 'none' && !nativeClassRecordsPushed) {
    invokeObserverHooks(node, 'class', info, ctx, false);
  } else if (dirty !== 'none' && nativeClassRecordsPushed) {
    // Native ClassList already invalidated computed & recorded style mutations; ensure
    // dirty flags are set (for pure-paint class rules ClassList only marks layout when matched).
    const dirtyObj = tryReadField(node, 'dirty');
    if (dirtyObj) {
      try {
        dirtyObj.paint = true;
      } catch { /* frozen dirty bag */ }
    }
  } else {
    bumpAttrsRev(node);
    const recFn = ctxField(ctx, 'recordMutation');
    if (typeof recFn === 'function') {
      safeHook(() => recFn(node, { attribute: 'class', dirty: 'none', classChange: { added: added.slice(), removed: removed.slice() }, oldValue: beforeClassString }));
    }
  }

  return makeResult(
    { changed: true, dirty, reloaded: false },
    {
      added: added.slice(),
      removed: removed.slice(),
      classes: nextTokens.slice(),
      oldValue: beforeClassString,
      cssProps: info.props,
      layoutProps: info.layoutProps,
      nativeRecordsPushed: nativeClassRecordsPushed,
    },
  );
}

export function removeAttributeGuarded(node, name, ctx = {}) {
  if (!node) throw new TypeError('removeAttributeGuarded: node is required');
  const key = attrKeyFor(node, name);
  if (key === 'class') {
    return runClassRecordScope(node, () => {
      const prevSet = currentClassSet(node);
      if (prevSet.size === 0 && !hasClassAttrValue(node)) {
        return unchangedResult('absent');
      }
      // P2-4 (class arm): the removal write is best-effort. The honesty
      // re-read must precede class observer/native effects, but not by
      // pre-clearing the token set: on the native path the ONE host
      // ClassList.value='' write is the landed mutation that emits the
      // MO/layout records and drops _computed (review-r2 native gate
      // expects removeAttribute('class') === one native value write).
      // So probe landability first on RAW storage only (frozen node /
      // frozen _classAttr / frozen attrs bag / non-configurable
      // attrs.class): those are exactly the surviving-entry variants —
      // a frozen _classes Set still clears in place (Object.freeze does
      // not seal the Set protocol), and a live attrs bag deletes. Only
      // when raw storage cannot move AND tokens/raw state say an entry
      // would survive do we short-circuit before any hook; otherwise
      // the normal applyClassChange write runs (native value write or
      // direct clear), then the post-write honesty re-read guards any
      // residual survivor (e.g. a hostile classList.value setter).
      const prevClassString = prevSet.size > 0 ? Array.from(prevSet).join(' ') : null;
      if (!classRemovalCanLand(node, prevSet) && !attrEntryGoneAfterRemove(node, 'class')) {
        return makeResult(
          { changed: false, dirty: 'none', reloaded: false },
          {
            oldValue: prevClassString,
            value: undefined,
            name: 'class',
            cssProps: [],
            layoutProps: [],
            applied: false,
            reason: 'not-applied',
            added: [],
            removed: [],
            classes: Array.from(currentClassSet(node)),
          },
        );
      }
      const res = applyClassChange(node, [], new Set(), { added: [], removed: Array.from(prevSet) }, ctx);
      writeClassAttrStorage(node, undefined);
      if (!attrEntryGoneAfterRemove(node, 'class')) {
        // Residual survivor (hostile setter/bag left state behind): the
        // write already ran, but the result must not claim a landed
        // removal the caller can immediately observe did not happen.
        return makeResult(
          { changed: false, dirty: 'none', reloaded: false },
          {
            oldValue: prevClassString,
            value: undefined,
            name: 'class',
            cssProps: [],
            layoutProps: [],
            applied: false,
            reason: 'not-applied',
            added: [],
            removed: [],
            classes: Array.from(currentClassSet(node)),
          },
        );
      }
      return withRemovalExtras(res, 'class', prevClassString);
    });
  }

  let hadKey = key === 'id' ? (!!tryReadField(node, '_id') || hasOwnAttr(node, 'id')) : hasOwnAttr(node, key);
  if (key === 'style' && !hadKey) {
    const bag = styleValuesBag(node, false);
    if (bag && objectKeysSafe(bag).length > 0) hadKey = true;
  }
  if (!hadKey) {
    return unchangedResult('absent');
  }

  const prevVal = readAttrRaw(node, key);
  const beforeSnapshot = snapshotBefore(node, key, key.startsWith('data-') ? 'data' : (key.startsWith('aria-') ? 'aria' : (builtinAttrKind(key) || 'attr')), ctx);
  const prevInlineStyle = key === 'style' ? Object.assign(Object.create(null), styleValuesBag(node, false) || {}) : null;
  applyRemoveAttrValue(node, key);
  // The entry may have survived a best-effort delete (frozen bag/node,
  // non-configurable own property). Report honestly (P2-4): applied === false
  // (dirty:'none', no observer/img hooks) instead of a phantom changed:true.
  const applied = attrEntryGoneAfterRemove(node, key);

  if (key === 'style') {
    if (!applied) {
      return makeResult(
        { changed: false, dirty: 'none', reloaded: false },
        { oldValue: prevVal !== undefined ? (tryString(prevVal) ?? null) : null, value: undefined, name: key, cssProps: [], layoutProps: [], applied: false, reason: 'not-applied' },
      );
    }
    const impact = inlineStyleImpact(prevInlineStyle, {}, ctx);
    const nativeBag = styleValuesBag(node, false);
    const styleObjForRemoval = tryReadField(node, 'style');
    const removePropertyFn = styleObjForRemoval ? tryReadField(styleObjForRemoval, 'removeProperty') : undefined;
    const usedNativeRemoval = shouldUseNativeMethods(node, ctx) && !!styleObjForRemoval && typeof removePropertyFn === 'function';
    if (usedNativeRemoval) {
      for (const k of objectKeysSafe(prevInlineStyle)) {
        const cssName = k.startsWith('--') ? k : camelToKebab(k);
        safeHook(() => removePropertyFn.call(styleObjForRemoval, cssName));
      }
      // Ensure bag is empty even if native Style proxy had extra keys:
      if (nativeBag) {
        for (const k of objectKeysSafe(nativeBag)) {
          try {
            delete nativeBag[k];
          } catch { /* hostile bag */ }
        }
      }
      try {
        node._computed = null;
      } catch { /* frozen node */ }
      try {
        if (!tryReadField(node, 'dirty')) node.dirty = { layout: true, paint: true };
        const d = tryReadField(node, 'dirty');
        if (d) d.paint = true;
      } catch { /* frozen node / dirty bag */ }
    } else {
      invokeObserverHooks(node, key, impact.dirty === 'none' ? Object.assign({}, impact, { dirty: 'layout' }) : impact, ctx, true);
    }
    // Guarantee computed invalidation so layoutStyleOf falls back to CSS rules (not old inline width).
    const invFn = tryReadField(node, 'invalidateComputed');
    if (typeof invFn === 'function') safeHook(() => invFn.call(node));
    const outDirty = impact.dirty === 'none' ? 'layout' : impact.dirty;
    if (tryReadField(node, 'dirty') && usedNativeRemoval) {
      try {
        node.dirty.layout = true;
      } catch { /* frozen dirty bag */ }
      const agg = tryReadField(node, 'markDirtyAggregate');
      if (typeof agg === 'function') safeHook(() => agg.call(node, 'layout'));
    }
    return makeResult(
      { changed: true, dirty: outDirty, reloaded: false },
      {
        oldValue: prevVal !== undefined ? (tryString(prevVal) ?? null) : null,
        value: undefined,
        name: key,
        cssProps: impact.props,
        layoutProps: impact.layoutProps,
        applied,
        nativeRecordsPushed: usedNativeRemoval,
      },
    );
  }

  if (!applied) {
    return makeResult(
      { changed: false, dirty: 'none', reloaded: false },
      { oldValue: prevVal !== undefined ? (tryString(prevVal) ?? null) : null, value: undefined, name: key, cssProps: [], layoutProps: [], applied: false, reason: 'not-applied' },
    );
  }
  const kind = key.startsWith('data-') ? 'data' : (key.startsWith('aria-') ? 'aria' : (builtinAttrKind(key) || 'attr'));
  const baseImpact = lookupAttrDependency(key, ctx, node);
  const impact = resolveSelectorAwareImpact(key, { ...baseImpact, kind }, kind, node, ctx, [key], beforeSnapshot);

  invokeObserverHooks(node, key, impact, ctx, true);

  const tagNameForRemove = tryString(tryReadField(node, 'tagName'));
  if (key === 'src' && (tagNameForRemove || '').toUpperCase() === 'IMG') {
    const resetFn = ctxField(ctx, 'resetImgReadback');
    if (typeof resetFn === 'function') safeHook(() => resetFn(node));
    const startFn = ctxField(ctx, 'startImgLoad');
    if (typeof startFn === 'function') safeHook(() => startFn(node, '', false));
  }

  return makeResult(
    { changed: true, dirty: impact.dirty, reloaded: false },
    {
      oldValue: prevVal !== undefined ? (tryString(prevVal) ?? null) : null,
      value: undefined,
      name: key,
      cssProps: impact.props,
      layoutProps: impact.layoutProps,
      applied: true,
      reason: 'changed',
    },
  );
}

export function setSrcGuarded(node, value, ctx = {}) {
  if (!node) throw new TypeError('setSrcGuarded: node is required');
  const strValue = value == null ? '' : toGuardedString(value, 'src value');
  const hadKey = hasOwnAttr(node, 'src');
  const prevRaw = hadKey ? readAttrRaw(node, 'src') : undefined;
  return setSrcGuardedInternal(node, strValue, ctx, { alreadyApplied: false, previousValue: hadKey ? (tryString(prevRaw) ?? undefined) : undefined, hadKey });
}

function setSrcGuardedInternal(node, strValue, ctx, opts) {
  const hadKey = opts.alreadyApplied ? opts.previousValue !== undefined : !!opts.hadKey;
  const prevValue = opts.alreadyApplied ? opts.previousValue : (hasOwnAttr(node, 'src') ? (tryString(readAttrRaw(node, 'src')) ?? undefined) : undefined);
  const tagNameForSrc = tryString(tryReadField(node, 'tagName'));
  const isImg = (tagNameForSrc || '').toUpperCase() === 'IMG';
  const policy = ctxField(ctx, 'srcReloadPolicy') || ctxField(ctx, 'policy') || 'skip-same';

  const compareRaw = ctxField(ctx, 'rawSrcCompare') === true;
  const sameValue = prevValue !== undefined && prevValue === strValue;

  const attrs = getAttrs(node);
  if (!opts.alreadyApplied && attrs) {
    setOwnAttr(attrs, 'src', strValue);
  }

  if (sameValue) {
    const reconcileFn = ctxField(ctx, 'reconcileLoad');
    if (isImg && typeof reconcileFn === 'function') {
      // A throwing reconcile hook means "no reload observed", not a failed write.
      let didReload = false;
      safeHook(() => { didReload = !!reconcileFn(node, strValue, { force: false, changed: false }); });
      return makeResult({ changed: false, dirty: 'none', reloaded: didReload }, { src: strValue, reason: 'same-value' });
    }
    const startFn = ctxField(ctx, 'startImgLoad');
    if (isImg && policy === 'chrome-explicit-reload' && ctxField(ctx, 'explicit') !== false && typeof startFn === 'function') {
      safeHook(() => startFn(node, strValue, true));
      return makeResult({ changed: false, dirty: 'none', reloaded: true }, { src: strValue, reason: 'same-value-policy-reload' });
    }
    return makeResult({ changed: false, dirty: 'none', reloaded: false }, { src: strValue, reason: 'same-value' });
  }

  let reloaded = false;
  if (isImg) {
    // Loader hooks are safeHook'd: a throwing loader must not veto the
    // already-landed src write or its layout dirty (M148).
    const ctxStart = ctxField(ctx, 'startImgLoad');
    const ctxLoad = ctxField(ctx, 'loadImage');
    const nodeStart = tryReadField(node, 'startImgLoad');
    const nodeLoad = tryReadField(node, 'loadImage');
    if (typeof ctxStart === 'function') {
      safeHook(() => ctxStart(node, strValue, ctxField(ctx, 'forceImgLoad') !== false));
      reloaded = true;
    } else if (typeof ctxLoad === 'function') {
      safeHook(() => ctxLoad(node, strValue));
      reloaded = true;
    } else if (typeof nodeStart === 'function') {
      safeHook(() => nodeStart.call(node, strValue));
      reloaded = true;
    } else if (typeof nodeLoad === 'function') {
      safeHook(() => nodeLoad.call(node, strValue));
      reloaded = true;
    } else if (ctxField(ctx, 'deferImgLoad') === true) {
      // Explicit deferred mount-commit loading (05 §4.7/§5.2.3): mark pending so mount step loads once.
      try {
        node._imgSrcLoadPending = true;
      } catch { /* frozen node */ }
      reloaded = false;
    } else {
      // Bridge records that the image source/load must run (mount commit or host loader).
      try {
        node._imgSrcLoadPending = true;
      } catch { /* frozen node */ }
      reloaded = true;
    }
  }
  const recordFn = ctxField(ctx, 'recordMutation');
  if (typeof recordFn === 'function') {
    safeHook(() => recordFn(node, { attribute: 'src', dirty: 'layout', removed: false }));
  }
  const markDirtyFn = ctxField(ctx, 'markDirty');
  if (typeof markDirtyFn === 'function') {
    safeHook(() => markDirtyFn(node, 'layout', { attr: 'src' }));
  } else {
    pushDirtyChannel(ctx, 'layoutDirty', node, 'layout');
  }
  return makeResult(
    { changed: true, dirty: 'layout', reloaded },
    {
      oldValue: prevValue !== undefined ? prevValue : null,
      src: strValue,
      name: 'src',
      reason: 'changed',
    },
  );
}

// Installs the guarded dataset Proxy on `node.dataset` (own accessor on the instance).
// Integration note for typora adapter: tree.js defines `get dataset()` on
// `UINode.prototype` (`tree.js:4307`) WITHOUT `deleteProperty` on its returned Proxy.
// Because an instance own data/accessor property shadows a prototype getter, defining
// `Object.defineProperty(node, 'dataset', { get: () => proxy, configurable: true })`
// on each bridged UINode instance (or `UINode.prototype` once globally) makes both
// `el.dataset.foo` reads AND `delete el.dataset.dragged` go through our proxy.
// Pass `{ install: false }` if the caller only wants the standalone Proxy object.
function tryDefineDatasetAccessor(node, proxy) {
  try {
    Object.defineProperty(node, 'dataset', {
      get() { return proxy; },
      configurable: true,
      enumerable: true,
    });
    return true;
  } catch {
    return false;
  }
}

export function installDataset(node, ctx = {}) {
  if (!node) throw new TypeError('installDataset: node is required');
  const baseCtx = ctx && (typeof ctx === 'object' || typeof ctx === 'function') ? ctx : {};
  let forceNew = false;
  try {
    forceNew = !!baseCtx.forceNew;
  } catch {
    forceNew = false;
  }
  const proxy = createDataset(node, Object.assign({}, baseCtx, { install: false, forceNew }));
  // Non-extensible host node: the returned standalone proxy still works;
  // only the `node.dataset` shadowing install is skipped.
  tryDefineDatasetAccessor(node, proxy);
  return proxy;
}

export function createDataset(node, ctx = {}) {
  if (!node) throw new TypeError('createDataset: node is required');
  const safeCtx = ctx && (typeof ctx === 'object' || typeof ctx === 'function') ? ctx : {};
  const shouldInstall = ctxField(safeCtx, 'install') !== false;
  const cachedProxy = tryReadField(node, '_datasetProxy');
  if (cachedProxy && !ctxField(safeCtx, 'forceNew')) {
    if (shouldInstall) tryDefineDatasetAccessor(node, cachedProxy);
    return cachedProxy;
  }

  const datasetPropToSuffix = (prop) => {
    const s = tryString(prop);
    return s === null ? '' : s.replace(DATASET_UPPER_RE, datasetUpperToKebab);
  };
  const suffixToDatasetProp = (suffix) => {
    const s = tryString(suffix);
    return s === null ? '' : s.replace(DATASET_KEBAB_LOWER_RE, datasetKebabToUpper);
  };
  // Hostile trap *keys* (objects whose @@toPrimitive/toString throws): the
  // engine coerces keys before traps fire, but Reflect.defineProperty traps
  // receive the raw key object — so a trap must never convert or format it
  // unguarded, or the raw Error escapes the trap (P2-3). A key that does
  // not convert reads as the empty suffix (absent) and fails closed on write.
  const datasetKeyToString = (prop) => (typeof prop === 'string' ? prop : tryString(prop));
  const safeAttrKeyFor = (prop) => {
    const s = datasetKeyToString(prop);
    if (s === null) return null;
    try {
      return attrKeyFor(node, 'data-' + s.replace(DATASET_UPPER_RE, datasetUpperToKebab));
    } catch {
      return null;
    }
  };
  const isValidDatasetName = (prop) => {
    const s = datasetKeyToString(prop);
    return s !== null && !/-[a-z]/.test(s);
  };

  const target = Object.create(null);
  Object.defineProperty(target, Symbol.toStringTag, { value: 'DOMStringMap', enumerable: false, configurable: true });

  // Reads are fail-soft: a hostile attrs store (throwing getter/Proxy)
  // reads as "absent" instead of throwing from a trap.
  const readDatasetValue = (key) => {
    if (!hasOwnAttr(node, key)) return undefined;
    const attrs = tryReadField(node, 'attrs');
    if (!attrs) return undefined;
    const raw = tryReadField(attrs, key);
    if (raw === undefined) return undefined;
    return tryString(raw) ?? undefined;
  };

  const proxy = new Proxy(target, {
    get(_t, prop) {
      if (typeof prop === 'symbol') {
        try {
          return target[prop];
        } catch {
          return undefined;
        }
      }
      if (!isValidDatasetName(prop)) return undefined;
      const attrKey = safeAttrKeyFor(prop);
      return attrKey === null ? undefined : readDatasetValue(attrKey);
    },
    set(_t, prop, value) {
      if (typeof prop === 'symbol') return false;
      const strValue = toGuardedString(value, 'dataset value');
      if (!isValidDatasetName(prop)) {
        const shown = datasetKeyToString(prop) ?? '<unconvertible>';
        throwDomException('SyntaxError', `Failed to set a named property on 'DOMStringMap': '${shown}' is not a valid property name because it contains a hyphen ('-').`);
      }
      const attrKey = safeAttrKeyFor(prop);
      if (attrKey !== null) setAttributeGuarded(node, attrKey, strValue, safeCtx);
      return true;
    },
    deleteProperty(_t, prop) {
      if (typeof prop === 'symbol') return true;
      if (!isValidDatasetName(prop)) return true;
      const attrKey = safeAttrKeyFor(prop);
      if (attrKey !== null) safeHook(() => removeAttributeGuarded(node, attrKey, safeCtx));
      return true;
    },
    has(_t, prop) {
      if (typeof prop !== 'string' || !isValidDatasetName(prop)) return false;
      const attrKey = safeAttrKeyFor(prop);
      return attrKey !== null && hasOwnAttr(node, attrKey);
    },
    ownKeys() {
      const attrs = tryReadField(node, 'attrs');
      if (!attrs || (typeof attrs !== 'object' && typeof attrs !== 'function')) return [];
      let rawKeys;
      try {
        rawKeys = Object.keys(attrs);
      } catch {
        return [];
      }
      const out = [];
      for (const rawKey of toArraySnapshot(rawKeys)) {
        let key;
        try {
          key = attrKeyFor(node, rawKey);
        } catch {
          continue;
        }
        if (key.startsWith('data-') && key.length >= 5) {
          const camel = suffixToDatasetProp(key.slice(5));
          if (isValidDatasetName(camel)) out.push(camel);
        }
      }
      return out;
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (typeof prop !== 'string' || !isValidDatasetName(prop)) return undefined;
      const attrKey = safeAttrKeyFor(prop);
      if (attrKey === null) return undefined;
      const value = readDatasetValue(attrKey);
      if (value === undefined) return undefined;
      return {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      };
    },
    defineProperty(_t, prop, descriptor) {
      if (typeof prop === 'symbol') return Reflect.defineProperty(target, prop, descriptor);
      const hasValue = !!(descriptor && 'value' in descriptor);
      const strValue = hasValue ? toGuardedString(descriptor.value, 'dataset value') : undefined;
      if (!isValidDatasetName(prop)) {
        const shown = datasetKeyToString(prop) ?? '<unconvertible>';
        throwDomException('SyntaxError', `Failed to set a named property on 'DOMStringMap': '${shown}' is not a valid property name because it contains a hyphen ('-').`);
      }
      if (hasValue) {
        const attrKey = safeAttrKeyFor(prop);
        if (attrKey !== null) setAttributeGuarded(node, attrKey, strValue, safeCtx);
      }
      return true;
    },
  });

  try {
    Object.defineProperty(node, '_datasetProxy', {
      value: proxy,
      writable: true,
      configurable: true,
      enumerable: false,
    });
  } catch {
    try { node._datasetProxy = proxy; } catch { /* non-extensible: standalone proxy only */ }
  }
  if (shouldInstall) tryDefineDatasetAccessor(node, proxy);
  return proxy;
}

export const datasetFor = createDataset;
export const dataset = Object.assign(
  (node, ctx) => createDataset(node, ctx),
  { forNode: createDataset, get: createDataset, create: createDataset },
);

const ASCII_WHITESPACE_RE = /[\t\n\f\r ]/;

function throwDomException(name, message) {
  if (typeof DOMException !== 'undefined') throw new DOMException(message, name);
  const err = new Error(message);
  err.name = name;
  throw err;
}

function validateTokenArg(token) {
  if (token.length === 0) {
    throwDomException('SyntaxError', "Failed to execute on 'DOMTokenList': The token provided must not be empty.");
  }
  if (ASCII_WHITESPACE_RE.test(token)) {
    throwDomException('InvalidCharacterError', "Failed to execute on 'DOMTokenList': The token provided ('" + token + "') contains HTML space characters, which are not valid in tokens.");
  }
}

function orderedSetEquals(a, b) {
  if (a.size !== b.size) return false;
  const itB = b.values();
  for (const x of a) {
    if (itB.next().value !== x) return false;
  }
  return true;
}

function toUnsignedLongIndex(index) {
  // WebIDL unsigned long: ToNumber (Symbol/BigInt/hostile valueOf throw
  // TypeError; strings like '2' convert), then modulo 2^32. NaN/Infinity
  // become 0; negatives wrap (item(-1) -> 2^32-1 -> null past the end).
  // Number(symbol) throws natively; Number(bigint) silently coerces, so
  // BigInt needs an explicit guard to match the WebIDL rejection.
  if (typeof index === 'bigint') {
    throw new TypeError('DOMTokenList.item: index must not be a BigInt');
  }
  let num;
  try {
    num = Number(index);
  } catch (err) {
    throw new TypeError(`DOMTokenList.item: index conversion failed: ${err && err.message ? err.message : String(err)}`);
  }
  return num >>> 0;
}

export function createGuardedClassList(node, ctx = {}) {
  if (!node) throw new TypeError('createGuardedClassList: node is required');
  const safeCtx = ctx && (typeof ctx === 'object' || typeof ctx === 'function') ? ctx : {};
  const guard = (nextSetFn) => runClassRecordScope(node, () => {
    const prevSet = currentClassSet(node);
    const nextSet = nextSetFn(new Set(prevSet));
    if (setsEqual(prevSet, nextSet) && orderedSetEquals(prevSet, nextSet)) {
      // DOMTokenList update steps re-serialize the ordered token set into the class
      // attribute even when the token set is unchanged (when the attribute exists or the
      // token set is non-empty) — Chrome queues a record even for an unchanged raw value.
      if (hasClassAttrStorage(node)) {
        const curRaw = tryReadField(node, '_classAttr');
        if (curRaw !== undefined || nextSet.size > 0) {
          writeClassAttrStorage(node, Array.from(nextSet).join(' '));
        }
      }
      return unchangedResult('same-value');
    }
    const added = [];
    const removed = [];
    for (const c of prevSet) if (!nextSet.has(c)) removed.push(c);
    for (const c of nextSet) if (!prevSet.has(c)) added.push(c);
    const nextTokens = Array.from(nextSet);
    const res = applyClassChange(node, nextTokens, nextSet, { added, removed }, safeCtx);
    if (hasClassAttrStorage(node)) writeClassAttrStorage(node, nextTokens.join(' '));
    return res;
  });

  const convertTokens = (args) => {
    const tokens = [];
    for (let i = 0; i < args.length; i += 1) tokens.push(toGuardedString(args[i], 'token'));
    for (let i = 0; i < tokens.length; i += 1) validateTokenArg(tokens[i]);
    return tokens;
  };

  const list = {
    add() {
      const tokens = convertTokens(arguments);
      return guard((set) => {
        for (let i = 0; i < tokens.length; i += 1) set.add(tokens[i]);
        return set;
      });
    },
    remove() {
      const tokens = convertTokens(arguments);
      return guard((set) => {
        for (let i = 0; i < tokens.length; i += 1) set.delete(tokens[i]);
        return set;
      });
    },
    toggle(name, force) {
      const cls = toGuardedString(name, 'token');
      validateTokenArg(cls);
      const cur = currentClassSet(node);
      const has = cur.has(cls);
      // WebIDL optional boolean: only `undefined` means "flip"; every other
      // value (null, 0, '', 'false', objects) is ToBoolean-coerced.
      const on = force === undefined ? !has : !!force;
      if (on === has) return on;
      if (on) list.add(cls); else list.remove(cls);
      return on;
    },
    replace(oldName, newName) {
      const a = toGuardedString(oldName, 'token');
      const b = toGuardedString(newName, 'token');
      validateTokenArg(a);
      validateTokenArg(b);
      const cur = currentClassSet(node);
      if (!cur.has(a)) return false;
      guard((set) => {
        if (a !== b) {
          const rebuilt = new Set();
          for (const c of set) {
            rebuilt.add(c === a ? b : c);
          }
          return rebuilt;
        }
        return set;
      });
      return true;
    },
    contains(name) { return currentClassSet(node).has(toGuardedString(name, 'token')); },
    item(index) {
      const ui = toUnsignedLongIndex(index);
      return Array.from(currentClassSet(node))[ui] ?? null;
    },
    get length() { return currentClassSet(node).size; },
    get value() { return Array.from(currentClassSet(node)).join(' '); },
    set value(v) {
      // Chrome's DOMTokenList value setter is a DOMString conversion: null
      // becomes 'null', undefined becomes 'undefined' (no null special-case).
      const str = toGuardedString(v, 'classList.value');
      setAttributeGuarded(node, 'class', str, safeCtx);
    },
    toString() { return this.value; },
    [Symbol.iterator]() { return currentClassSet(node)[Symbol.iterator](); },
  };
  return list;
}

export function applyAttributeDiff(node, targetAttrs, ctx = {}) {
  if (!node) throw new TypeError('applyAttributeDiff: node is required');
  const target = targetAttrs && (typeof targetAttrs === 'object' || typeof targetAttrs === 'function') ? targetAttrs : {};
  const safeCtx = ctx && (typeof ctx === 'object' || typeof ctx === 'function') ? ctx : {};
  // Snapshot the target ONCE (keys + values): a getter/Proxy that mutates
  // the target mid-diff cannot skip entries, replay keys, or change a
  // value between the hasOwn check and the write. '__proto__' / 'constructor'
  // keys land as own attrs entries via setOwnAttr and never pollute.
  const targetValues = new Map();
  for (const k of objectKeysSafe(target)) {
    targetValues.set(k, tryReadField(target, k));
  }
  const results = [];
  const keys = new Set();
  const curAttrs = tryReadField(node, 'attrs');
  if (curAttrs && (typeof curAttrs === 'object' || typeof curAttrs === 'function')) {
    let curKeys = [];
    try {
      curKeys = Object.keys(curAttrs);
    } catch {
      curKeys = [];
    }
    for (const k of toArraySnapshot(curKeys)) keys.add(k);
  }
  if (tryReadField(node, '_id')) keys.add('id');
  const curClasses = tryReadField(node, '_classes');
  let hasClasses = false;
  try {
    hasClasses = !!(curClasses && curClasses.size);
  } catch {
    hasClasses = false;
  }
  if (hasClasses) keys.add('class');
  for (const k of targetValues.keys()) keys.add(k);
  const normalizedTarget = new Map();
  for (const k of keys) {
    normalizedTarget.set(attrKeyFor(node, k), k);
  }
  for (const [normKey, origKey] of normalizedTarget) {
    if (targetValues.has(origKey)) {
      results.push(setAttributeGuarded(node, normKey, targetValues.get(origKey), safeCtx));
    } else {
      results.push(removeAttributeGuarded(node, normKey, safeCtx));
    }
  }
  return results;
}

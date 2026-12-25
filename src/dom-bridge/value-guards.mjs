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

export const DEFAULT_LAYOUT_PROPS = Object.freeze(new Set([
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
]));

export const DEFAULT_INHERITED_PROPS = Object.freeze(new Set([
  'color', 'font', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle',
  'fontStretch', 'fontVariant', 'fontVariantNumeric', 'fontFeatureSettings', 'fontKerning',
  'lineHeight', 'letterSpacing', 'wordSpacing', 'textAlign', 'textTransform',
  'textIndent', 'whiteSpace', 'direction', 'visibility', 'cursor', 'pointerEvents',
  'listStyle', 'listStyleType', 'borderCollapse', 'borderSpacing', 'tabSize',
  'hyphens', 'textWrap', 'webkitTextFillColor', 'WebkitTextFillColor',
]));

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

function asciiLower(value) {
  const s = String(value);
  return ASCII_UPPER_TEST_RE.test(s) ? s.replace(ASCII_UPPER_RE, asciiLowerChar) : s;
}

function datasetUpperToKebab(ch) {
  return '-' + ch.toLowerCase();
}

function datasetKebabToUpper(_m, ch) {
  return ch.toUpperCase();
}

export function kebabToCamel(name) {
  const s = String(name);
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
  const s = String(name);
  if (s.startsWith('--')) return s;
  return s.replace(/[A-Z]/g, (ch) => '-' + ch.toLowerCase());
}

export function stylePropKey(name) {
  const s = String(name);
  return s.startsWith('--') ? s : kebabToCamel(s);
}

export function normalizeAttrName(node, name) {
  const s = String(name);
  const tag = node && typeof node.tagName === 'string' ? node.tagName.toLowerCase() : '';
  const isSvg = tag === 'svg' || !!(node && node._namespace === 'http://www.w3.org/2000/svg') || !!(node && node.namespaceURI === 'http://www.w3.org/2000/svg');
  return isSvg ? s : asciiLower(s);
}

function isHtmlDocumentNode(node) {
  if (!node) return true;
  const tag = typeof node.tagName === 'string' ? node.tagName.toLowerCase() : '';
  if (tag === 'svg') return false;
  if (node.namespaceURI && node.namespaceURI !== 'http://www.w3.org/1999/xhtml') return false;
  if (node._namespace === 'http://www.w3.org/2000/svg') return false;
  return true;
}

export function attrKeyFor(node, name) {
  if (typeof name === 'symbol') {
    throw new TypeError('attribute name must not be a Symbol');
  }
  return isHtmlDocumentNode(node) ? asciiLower(name) : String(name);
}

function getAttrs(node) {
  if (!node) return null;
  if (!node.attrs || typeof node.attrs !== 'object') {
    node.attrs = {};
  }
  return node.attrs;
}

// Plain assignment `attrs['__proto__'] = v` invokes the inherited setter and
// silently drops string values; defineProperty always lands an own entry.
// Ordinary keys go through Reflect.set so host Proxy set traps stay observable
// (mutation-observer shims wrap `attrs` in a Proxy whose set trap is the
// record channel); only '__proto__' needs the defineProperty path because
// the inherited setter would swallow the write.
export function setOwnAttr(attrs, key, value) {
  if (key === '__proto__') {
    Object.defineProperty(attrs, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    Reflect.set(attrs, key, value);
  }
  return attrs;
}

export function toGuardedString(value, what = 'attribute value') {
  if (typeof value === 'symbol') {
    throw new TypeError(`DOMString conversion: ${what} must not be a Symbol`);
  }
  return String(value);
}

export function hasOwnAttr(node, key) {
  if (!node || !node.attrs) return false;
  return Object.prototype.hasOwnProperty.call(node.attrs, key);
}

function readAttrRaw(node, key) {
  if (key === 'id') {
    if (node && node._id !== undefined && node._id !== null && node._id !== '') return String(node._id);
  }
  if (!hasOwnAttr(node, key)) return undefined;
  return node.attrs[key];
}

function currentClassSet(node) {
  if (node && node._classes instanceof Set) return new Set(node._classes);
  if (node && node._classes && typeof node._classes[Symbol.iterator] === 'function') {
    return new Set(Array.from(node._classes, (x) => String(x)));
  }
  if (node && typeof node.className === 'string' && node.className !== '') {
    return new Set(parseClassTokens(node.className));
  }
  return new Set();
}

export function parseClassTokens(value) {
  const parts = String(value == null ? '' : value).split(HTML_SPACE_RUN_RE);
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
  node._classAttr = raw === undefined ? undefined : String(raw);
}

function hasClassAttrValue(node) {
  if (hasClassAttrStorage(node) && node._classAttr !== undefined && node._classAttr !== null) return true;
  if (node && node.attrs && Object.prototype.hasOwnProperty.call(node.attrs, 'class') && node.attrs.class !== undefined && node.attrs.class !== null) return true;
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
  const custom = ctx && ctx.layoutProps;
  if (custom instanceof Set) return custom.has(propKey) || custom.has(camelToKebab(propKey));
  if (Array.isArray(custom)) return custom.includes(propKey) || custom.includes(camelToKebab(propKey));
  return DEFAULT_LAYOUT_PROPS.has(propKey);
}

function classifyProp(prop, ctx) {
  const propKey = stylePropKey(String(prop));
  const layoutProps = ctx && ctx.layoutProps instanceof Set ? ctx.layoutProps : null;
  if (propKey.startsWith('--')) {
    const inheritedSet = ctx && ctx.inheritedProps instanceof Set ? ctx.inheritedProps : DEFAULT_INHERITED_PROPS;
    let consumerLayout = false;
    if (ctx && typeof ctx.cssVarConsumerLayout === 'function') {
      consumerLayout = !!ctx.cssVarConsumerLayout(propKey, undefined);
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
  const inheritedSet = ctx && ctx.inheritedProps instanceof Set ? ctx.inheritedProps : DEFAULT_INHERITED_PROPS;
  const inherited = inheritedSet.has(propKey);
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
  for (const item of list) {
    const c = typeof item === 'string' ? classifyProp(item, ctx) : item;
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
    if (raw.props || raw.layoutProps || raw.dirty) {
      const props = Array.isArray(raw.props) ? raw.props.slice() : [];
      const explicitLayout = Array.isArray(raw.layoutProps) ? raw.layoutProps : [];
      for (const p of explicitLayout) if (!props.includes(p)) props.push(p);
      const merged = mergeClassifications(props.length ? props : (raw.dirty ? [raw.dirty === 'layout' ? 'width' : 'color'] : []), ctx);
      if (Array.isArray(raw.layoutProps) && raw.layoutProps.length === 0 && raw.dirty !== 'layout' && merged.layout && props.length === 0) {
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
  const depSource = ctx && (ctx.attrDependencies || ctx.attributeDependencies);
  if (depSource && typeof depSource.get === 'function' && depSource.has(key)) {
    const custom = normalizeAttrDep(depSource.get(key), ctx);
    if (custom) return custom;
  } else if (depSource && typeof depSource === 'object' && Object.prototype.hasOwnProperty.call(depSource, key)) {
    const custom = normalizeAttrDep(depSource[key], ctx);
    if (custom) return custom;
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
  const lookup = ctx && (ctx.candidateRules || ctx.candidateRulesByAttr);
  if (!lookup) return null;
  if (typeof lookup === 'function') {
    return lookup(key, kind) || [];
  }
  if (lookup instanceof Map) {
    return lookup.get(key) || [];
  }
  if (typeof lookup === 'object') {
    return lookup[key] || [];
  }
  return [];
}

function ruleAffectsLayout(rule, ctx) {
  if (!rule || typeof rule !== 'object') return true;
  if (rule.layout === true || rule.ruleLayoutMask === true) return true;
  if (rule.layout === false && !rule.style) return false;
  const styleObj = rule.style || rule.styles || null;
  if (!styleObj) return true;
  for (const prop of Object.keys(styleObj)) {
    const c = classifyProp(prop, ctx);
    if (c.layout) return true;
  }
  return false;
}

function matchesSelectorDirect(node, selector, ctx, changedKeys) {
  if (ctx && typeof ctx.matches === 'function') {
    try { return !!ctx.matches(node, selector, changedKeys); } catch { return true; }
  }
  if (node && typeof node.matches === 'function') {
    try { return !!node.matches.call(node, selector); } catch { return true; }
  }
  return conservativeSelectorMatch(node, selector, changedKeys);
}

function withTemporaryNodeState(node, override, fn) {
  if (!override) return fn();
  const savedClasses = node._classes;
  const savedAttrs = node.attrs;
  const savedId = node._id;
  try {
    if (override.classes) node._classes = new Set(override.classes);
    if (override.attrs) node.attrs = override.attrs;
    if (override.id !== undefined) node._id = override.id;
    return fn();
  } finally {
    node._classes = savedClasses;
    node.attrs = savedAttrs;
    node._id = savedId;
  }
}

function ruleMatchesWithSnapshot(node, rule, ctx, changedKeys, snapshot) {
  if (!rule || typeof rule !== 'object') return true;
  if (!rule.selector) return true;
  const selector = String(rule.selector);
  return withTemporaryNodeState(node, snapshot, () => matchesSelectorDirect(node, selector, ctx, changedKeys));
}

function ruleMatches(node, rule, ctx, changedKeys) {
  return ruleMatchesWithSnapshot(node, rule, ctx, changedKeys, null);
}

function conservativeSelectorMatch(node, selector, changedKeys) {
  const changedSet = new Set((changedKeys || []).map((k) => String(k)));
  const parts = selector.split(/[\s>]+/).filter(Boolean);
  const subject = parts.length ? parts[parts.length - 1] : selector;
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
  if (subjectIdMatch && node && (node._id || node.id) !== subjectIdMatch[1] && !changedSet.has('#' + subjectIdMatch[1]) && !changedSet.has('id')) {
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
  const attrReferenced = ctx && (ctx.cssReferencedAttrs instanceof Set ? ctx.cssReferencedAttrs.has(key)
    : (Array.isArray(ctx && ctx.cssReferencedAttrs) ? ctx.cssReferencedAttrs.includes(key) : false));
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

  for (const rule of rules || []) {
    const affectsLayout = ruleAffectsLayout(rule, ctx);
    const beforeMatch = beforeSnapshot ? matchesBeforeSnapshot(node, rule, beforeSnapshot, changedKeyList, kind) : false;
    const afterMatch = ruleMatches(node, rule, ctx, changedKeyList);
    if (beforeMatch || afterMatch) {
      if (affectsLayout) {
        layout = true;
        if (rule.style) {
          for (const p of Object.keys(rule.style)) {
            if (classifyProp(p, ctx).layout) layoutPropNames.add(stylePropKey(p));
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
  if (!rule || !rule.selector) return false;
  if (beforeSnapshot && beforeSnapshot.matchedByRule) {
    const cached = beforeSnapshot.matchedByRule.get(rule);
    if (typeof cached === 'boolean') return cached;
  }
  if (beforeSnapshot && typeof beforeSnapshot.matchesRule === 'function') {
    try { return !!beforeSnapshot.matchesRule(rule, kind, changedKeyList); } catch { return true; }
  }
  if (beforeSnapshot && (beforeSnapshot.classes || beforeSnapshot.attrs)) {
    return ruleMatchesWithSnapshot(node, rule, beforeSnapshot.ctx || null, changedKeyList, beforeSnapshot);
  }
  return ruleMatches(node, rule, {}, changedKeyList);
}

function conservativeMatchWithState(selector, snapshot, kind, changedKeyList) {
  const parts = String(selector).split(/[\s>]+/).filter(Boolean);
  const subject = parts.length ? parts[parts.length - 1] : String(selector);
  const subjectClasses = [];
  const re = /\.([A-Za-z0-9_-]+)/g;
  let m = re.exec(subject);
  while (m) {
    subjectClasses.push(m[1]);
    m = re.exec(subject);
  }
  const oldClasses = snapshot.classes || new Set();
  const oldAttrs = snapshot.attrs || {};
  const changedClasses = new Set();
  for (const k of changedKeyList || []) {
    const s = String(k);
    if (s.startsWith('.')) changedClasses.add(s.slice(1));
    else if (!s.startsWith('[') && !s.startsWith('@')) changedClasses.add(s);
  }
  const touchesClass = kind === 'class' && subjectClasses.some((c) => changedClasses.has(c));
  if (!touchesClass) {
    for (const cls of subjectClasses) {
      if (!oldClasses.has(cls)) return false;
    }
    const idMatch = subject.match(/#([A-Za-z0-9_-]+)/);
    if (idMatch && snapshot.id !== idMatch[1]) return false;
    const attrRe = /\[([^\]=~|^*\s]+)(?:[~|^$*]?=("[^"]*"|'[^']*'|[^\]]+))?\]/g;
    let am = attrRe.exec(subject);
    while (am) {
      const attrName = am[1].toLowerCase();
      if (!(attrName in oldAttrs)) return false;
      if (am[2]) {
        const expected = am[2].replace(/^['"]|['"]$/g, '');
        if (String(oldAttrs[attrName]) !== expected) return false;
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
  return {
    classes: currentClassSet(node),
    attrs: node && node.attrs ? { ...node.attrs } : {},
    id: node ? (node._id || '') : '',
    matchedByRule: null,
    ctx: ctx || null,
  };
}

export function classifyCssProperties(props, ctx = {}) {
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
  if (!node) return null;
  if (!node.style) {
    if (!create) return null;
    node.style = { node, _values: Object.create(null) };
  }
  if (node.style._values && typeof node.style._values === 'object') {
    return node.style._values;
  }
  return null;
}

function syncInlineStyleValues(node, nextValuesObj) {
  const bag = styleValuesBag(node, true);
  if (bag) {
    for (const k of Object.keys(bag)) delete bag[k];
    for (const k of Object.keys(nextValuesObj)) bag[k] = nextValuesObj[k];
  } else if (node.style) {
    for (const k of Object.keys(nextValuesObj)) node.style[k] = nextValuesObj[k];
  }
  let bgFlag = false;
  if (nextValuesObj.backgroundImage !== undefined) bgFlag = String(nextValuesObj.backgroundImage).indexOf('url(') !== -1;
  else if (nextValuesObj.background !== undefined) bgFlag = String(nextValuesObj.background).indexOf('url(') !== -1;
  node._inlineBackground = bgFlag;
  return nextValuesObj;
}

function inlineStyleImpact(prevValues, nextValues, ctx) {
  const changedProps = [];
  for (const k of Object.keys(nextValues)) {
    if (!(k in prevValues) || String(prevValues[k]) !== String(nextValues[k])) changedProps.push(k);
  }
  for (const k of Object.keys(prevValues)) {
    if (!(k in nextValues)) changedProps.push(k);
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
  if (key === 'id') {
    node._id = strValue;
    return;
  }
  if (key === 'class') {
    applyClassesDirect(node, parseClassTokens(strValue));
    return;
  }
  if (key === 'style') {
    const parsed = parseInlineStyleObject(strValue);
    setOwnAttr(attrs, 'style', strValue);
    if (shouldUseNativeMethods(node, ctx) && node.style && typeof node.style.setProperty === 'function') {
      const prevBag = styleValuesBag(node, false) || {};
      const allKeys = new Set([...Object.keys(prevBag), ...Object.keys(parsed)]);
      let nativePushed = false;
      for (const k of allKeys) {
        const cssName = k.startsWith('--') ? k : camelToKebab(k);
        if (!(k in parsed)) {
          const prevVal = prevBag[k];
          if (prevVal !== undefined) {
            node.style.removeProperty(cssName);
            nativePushed = true;
          }
        } else if (String(prevBag[k]) !== String(parsed[k])) {
          node.style.setProperty(cssName, String(parsed[k]));
          nativePushed = true;
        }
      }
      node._lastStyleRecordsPushedNatively = nativePushed;
      return;
    }
    node._lastStyleRecordsPushedNatively = false;
    syncInlineStyleValues(node, parsed);
    return;
  }
  if (key === 'hidden') {
    node._hidden = true;
    setOwnAttr(attrs, 'hidden', strValue);
    return;
  }
  setOwnAttr(attrs, key, strValue);
  if (key === 'disabled') {
    if (isBooleanAttr) node._disabledAttr = true;
    syncDisabledIdlProperty(node);
  }
}

function applyClassesDirect(node, tokens) {
  if (node && node._classes instanceof Set) {
    node._classes.clear();
    for (const t of tokens) node._classes.add(t);
  } else {
    node._classes = new Set(tokens);
  }
}

function applyRemoveAttrValue(node, key) {
  const attrs = getAttrs(node);
  if (key === 'id') {
    node._id = '';
    if (attrs.id !== undefined) delete attrs.id;
  } else if (key === 'class') {
    applyClassesDirect(node, []);
  } else if (key === 'style') {
    const bag = styleValuesBag(node, false);
    if (bag) for (const k of Object.keys(bag)) delete bag[k];
    delete attrs.style;
    node._inlineBackground = false;
  } else if (key === 'hidden') {
    delete attrs.hidden;
    node._hidden = false;
  } else {
    if (Object.prototype.hasOwnProperty.call(attrs, key)) delete attrs[key];
    if (key === 'tabindex') {
      delete attrs.tabIndex;
    }
    if (key === 'disabled') {
      delete node._disabledAttr;
      const tag = String(node.tagName || '').toLowerCase();
      const ownDesc = Object.getOwnPropertyDescriptor(node, 'disabled');
      if (ownDesc && ownDesc.configurable && !DISABLED_IDL_TAGS.has(tag) && 'value' in ownDesc) {
        delete node.disabled;
      }
    }
  }
}

function invokeObserverHooks(node, key, dirtyInfo, ctx, removed) {
  if (ctx && typeof ctx.recordMutation === 'function') {
    if (key === 'class') {
      ctx.recordMutation(node, {
        attribute: key,
        dirty: dirtyInfo.dirty,
        removed: !!removed,
        oldValue: dirtyInfo.oldValue !== undefined ? dirtyInfo.oldValue : null,
      });
    } else {
      ctx.recordMutation(node, { attribute: key, dirty: dirtyInfo.dirty, removed: !!removed });
    }
  }
  const dirty = dirtyInfo.dirty;
  if (dirty === 'none') {
    // Even when dirty classification is 'none' (no layout/paint dirty needed), attribute
    // values changed and may match CSS attribute selectors ([data-mode=...]) — drop this
    // node's _computed lazily via official invalidateComputed (does not mark layout dirty).
    if (node && dirty !== 'layout' && typeof node.invalidateComputed === 'function') {
      node.invalidateComputed();
    }
    node._attrsRev = ((node._attrsRev || 0) + 1) | 0;
    return;
  }
  if (ctx && typeof ctx.markDirty === 'function') {
    // Custom markDirty hook supplied: also ensure _computed is invalidated on real UINodes.
    if (typeof node.invalidateComputed === 'function' && dirty !== 'paint') node.invalidateComputed();
    ctx.markDirty(node, dirty, { attr: key });
    node._attrsRev = ((node._attrsRev || 0) + 1) | 0;
    return;
  }
  // No custom ctx.markDirty: invalidate computed cache & mark real node via its own method
  // (which also pushes official style mutation records into tree.js observer).
  if (dirty === 'layout') {
    if (typeof node.invalidateComputed === 'function') node.invalidateComputed();
    pushDirtyChannel(ctx, 'layoutDirty', node, 'layout');
  } else if (dirty === 'style') {
    if (typeof node.invalidateComputed === 'function') node.invalidateComputed();
    pushDirtyChannel(ctx, 'styleDirty', node, 'style');
  } else if (dirty === 'paint') {
    pushDirtyChannel(ctx, 'paintDirty', node, 'paint');
  }
  node._attrsRev = ((node._attrsRev || 0) + 1) | 0;
}

function pushDirtyChannel(ctx, listName, node, kind) {
  let handledByCtx = false;
  if (ctx) {
    const list = ctx[listName];
    if (Array.isArray(list)) {
      list.push({ node, kind });
      handledByCtx = true;
    } else if (list && typeof list.add === 'function') {
      list.add(node);
      handledByCtx = true;
    }
    if (typeof ctx.onDirty === 'function') {
      ctx.onDirty(node, kind);
      handledByCtx = true;
    }
  }
  // P1-2 fallback: when no ctx dirty hook/channel handled it, mark the real node dirty
  // directly so node.dirty and TREE_MUTATION_RECORDS reflect the mutation (tree.js markDirty).
  if (!handledByCtx && node && typeof node.markDirty === 'function') {
    node.markDirty(kind === 'layout' ? 'layout' : (kind === 'style' ? 'style' : 'paint'));
  }
}

function shouldUseNativeMethods(node, ctx) {
  if (ctx && ctx.useNativeDomMethods === false) return false;
  if (ctx && ctx.deferDomEffectsToBridge === true) return false;
  return !!(node && node._classes instanceof Set && typeof node.invalidateComputed === 'function' && node.classList);
}

function notifyVarEdge(ctx, key, oldVal, newVal) {
  if (ctx && typeof ctx.noteCssVarUsage === 'function') {
    ctx.noteCssVarUsage(key, newVal === undefined ? '' : newVal);
  }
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

  const hadKey = key === 'id' ? (!!node._id || hasOwnAttr(node, 'id')) : hasOwnAttr(node, key);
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
    if (impact.dirty !== 'none' && !node._lastStyleRecordsPushedNatively) {
      invokeObserverHooks(node, key, impact, ctx, false);
      // Ensure computed cache is dropped and dirty flags set on real nodes even if a custom
      // ctx.markDirty hook only records telemetry without touching node:
      if (ctx && typeof ctx.markDirty === 'function') {
        if (typeof node.invalidateComputed === 'function') node.invalidateComputed();
      }
    }
    const nativePushed = !!node._lastStyleRecordsPushedNatively;
    delete node._lastStyleRecordsPushedNatively;
    return makeResult(
      { changed: true, dirty: impact.dirty, reloaded: false },
      {
        value: strValue, name: key, cssProps: impact.props, layoutProps: impact.layoutProps,
        reason: 'changed', nativeRecordsPushed: nativePushed,
      },
    );
  }

  if (key === 'src' && String(node.tagName || '').toUpperCase() === 'IMG') {
    return setSrcGuardedInternal(node, strValue, ctx, { alreadyApplied: true, previousValue: hadKey ? String(prevVal) : undefined, beforeSnapshot });
  }

  const kind = key.startsWith('data-') ? 'data' : (key.startsWith('aria-') ? 'aria' : (builtinAttrKind(key) || 'attr'));
  const baseImpact = lookupAttrDependency(key, ctx, node);
  const impact = resolveSelectorAwareImpact(key, { ...baseImpact, kind }, kind, node, ctx, [key], beforeSnapshot);

  invokeObserverHooks(node, key, impact, ctx, false);
  return makeResult(
    { changed: true, dirty: impact.dirty, reloaded: false },
    {
      oldValue: hadKey ? String(prevVal) : null,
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
  if (ctx && ctx.classRules && typeof ctx.classRules === 'object') {
    for (const cls of removed) {
      const list = ctx.classRules[cls];
      if (Array.isArray(list)) for (const r of list) removedRules.push({ cls, rule: r });
    }
  }

  let nativeClassRecordsPushed = false;
  if (shouldUseNativeMethods(node, ctx) && node.classList && typeof node.classList.add === 'function' && typeof node.classList.remove === 'function' && 'value' in Object(node.classList)) {
    // Single native classList.value assignment runs notePseudoClassChange,
    // clearRuleCandidateCache, recordStyleMutation (exactly 1 TreeMutationObserver record),
    // markDirty and invalidateSelectorCache once with no intermediate remove/add state.
    // Host ClassList.value setter (tree.js:913-927) splits on /\s+/: safe only when no
    // nextToken contains any JS whitespace (\u00A0, \v, \u2003 etc. would be split/dropped).
    const hasUnsafeToken = nextTokens.some((t) => JS_SPACE_RE.test(t));
    if (!hasUnsafeToken) {
      node.classList.value = nextTokens.join(' ');
    } else {
      // Stage prevSet + unsafe added tokens in _classes and pass safe next tokens so host
      // computes `changed` containing every real added/removed token verbatim, then write
      // exact ordered nextTokens and drop the intermediate _computed resolved by markDirty.
      const nextSafeTokens = [];
      for (const t of nextTokens) if (!JS_SPACE_RE.test(t)) nextSafeTokens.push(t);
      const prevPlusUnsafeAdded = new Set(beforeClasses);
      for (const t of added) if (JS_SPACE_RE.test(t)) prevPlusUnsafeAdded.add(t);
      node._classes = prevPlusUnsafeAdded;
      node.classList.value = nextSafeTokens.join(' ');
      applyClassesDirect(node, nextTokens);
      if (typeof node.invalidateComputed === 'function') node.invalidateComputed();
    }
    nativeClassRecordsPushed = true;
  } else {
    applyClassesDirect(node, nextTokens);
  }
  if (node.attrs && hasOwnAttr(node, 'class')) delete node.attrs.class;

  let dirty = 'none';
  const layoutPropsFound = new Set();
  const candidateProps = [];
  if (ctx && typeof ctx.classifyClasses === 'function') {
    const custom = ctx.classifyClasses(node, { added, removed, classes: nextTokens.slice(), previousClasses: Array.from(beforeClasses) });
    if (custom) {
      if (typeof custom === 'string') dirty = custom;
      else if (custom.dirty) dirty = custom.dirty;
      if (Array.isArray(custom.layoutProps)) for (const p of custom.layoutProps) layoutPropsFound.add(p);
    }
  } else {
    const lookup = ctx && (ctx.candidateRulesByClass || ctx.candidateRules);
    const getClassRules = (cls) => {
      if (lookup instanceof Map) return lookup.get(cls) || lookup.get('.' + cls) || [];
      if (typeof lookup === 'function') return lookup(cls, 'class') || [];
      if (lookup && typeof lookup === 'object' && Array.isArray(lookup[cls])) return lookup[cls];
      if (lookup && typeof lookup === 'object' && Array.isArray(lookup['.' + cls])) return lookup['.' + cls];
      return null;
    };
    const allRulesAvailable = !!(ctx && ctx.candidateRules instanceof Map) || !!(ctx && typeof ctx.candidateRules === 'function')
      || !!(ctx && (ctx.candidateRulesByClass instanceof Map || (ctx.candidateRulesByClass && typeof ctx.candidateRulesByClass === 'object')))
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
          const beforeMatch = matchesBeforeSnapshot(node, rule, { classes: beforeClasses, attrs: node.attrs || {}, id: node._id || '', ctx }, [cls], 'class');
          const afterMatch = ruleMatches(node, rule, ctx, added.map((c) => '.' + c));
          if (!beforeMatch && !afterMatch) continue;
          if (ruleAffectsLayout(rule, ctx)) {
            dirty = mergeDirtyLevel(dirty, 'layout');
            if (rule.style) {
              for (const p of Object.keys(rule.style)) {
                if (classifyProp(p, ctx).layout) layoutPropsFound.add(stylePropKey(p));
              }
            }
          } else {
            dirty = mergeDirtyLevel(dirty, 'style');
          }
          if (rule.style) for (const p of Object.keys(rule.style)) candidateProps.push(stylePropKey(p));
        }
      }
    } else if (ctx && ctx.layoutClasses instanceof Set) {
      dirty = 'style';
      for (const c of [...added, ...removed]) {
        if (ctx.layoutClasses.has(c)) dirty = 'layout';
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
    if (node.dirty) node.dirty.paint = true;
  } else {
    node._attrsRev = ((node._attrsRev || 0) + 1) | 0;
    if (ctx && typeof ctx.recordMutation === 'function') {
      ctx.recordMutation(node, { attribute: 'class', dirty: 'none', classChange: { added, removed }, oldValue: beforeClassString });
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
      const res = applyClassChange(node, [], new Set(), { added: [], removed: Array.from(prevSet) }, ctx);
      writeClassAttrStorage(node, undefined);
      return res;
    });
  }

  let hadKey = key === 'id' ? (!!node._id || hasOwnAttr(node, 'id')) : hasOwnAttr(node, key);
  if (key === 'style' && !hadKey) {
    const bag = styleValuesBag(node, false);
    if (bag && Object.keys(bag).length > 0) hadKey = true;
  }
  if (!hadKey) {
    return unchangedResult('absent');
  }

  const prevVal = readAttrRaw(node, key);
  const beforeSnapshot = snapshotBefore(node, key, key.startsWith('data-') ? 'data' : (key.startsWith('aria-') ? 'aria' : (builtinAttrKind(key) || 'attr')), ctx);
  const prevInlineStyle = key === 'style' ? Object.assign(Object.create(null), styleValuesBag(node, false) || {}) : null;
  applyRemoveAttrValue(node, key);

  if (key === 'style') {
    const impact = inlineStyleImpact(prevInlineStyle, {}, ctx);
    const nativeBag = styleValuesBag(node, false);
    const usedNativeRemoval = shouldUseNativeMethods(node, ctx) && node.style && typeof node.style.removeProperty === 'function';
    if (usedNativeRemoval) {
      for (const k of Object.keys(prevInlineStyle)) {
        const cssName = k.startsWith('--') ? k : camelToKebab(k);
        node.style.removeProperty(cssName);
      }
      // Ensure bag is empty even if native Style proxy had extra keys:
      if (nativeBag) for (const k of Object.keys(nativeBag)) delete nativeBag[k];
      node._computed = null;
      node.dirty = node.dirty || { layout: true, paint: true };
      node.dirty.paint = true;
    } else {
      invokeObserverHooks(node, key, impact.dirty === 'none' ? Object.assign({}, impact, { dirty: 'layout' }) : impact, ctx, true);
    }
    // Guarantee computed invalidation so layoutStyleOf falls back to CSS rules (not old inline width).
    if (typeof node.invalidateComputed === 'function') node.invalidateComputed();
    const outDirty = impact.dirty === 'none' ? 'layout' : impact.dirty;
    if (node.dirty && usedNativeRemoval) {
      node.dirty.layout = true;
      if (typeof node.markDirtyAggregate === 'function') node.markDirtyAggregate('layout');
    }
    return makeResult(
      { changed: true, dirty: outDirty, reloaded: false },
      {
        oldValue: prevVal !== undefined ? String(prevVal) : null,
        name: key,
        cssProps: impact.props,
        layoutProps: impact.layoutProps,
        nativeRecordsPushed: usedNativeRemoval,
      },
    );
  }

  const kind = key.startsWith('data-') ? 'data' : (key.startsWith('aria-') ? 'aria' : (builtinAttrKind(key) || 'attr'));
  const baseImpact = lookupAttrDependency(key, ctx, node);
  const impact = resolveSelectorAwareImpact(key, { ...baseImpact, kind }, kind, node, ctx, [key], beforeSnapshot);

  invokeObserverHooks(node, key, impact, ctx, true);

  if (key === 'src' && String(node.tagName || '').toUpperCase() === 'IMG') {
    if (ctx && typeof ctx.resetImgReadback === 'function') {
      ctx.resetImgReadback(node);
    }
    if (ctx && typeof ctx.startImgLoad === 'function') {
      ctx.startImgLoad(node, '', false);
    }
  }

  return makeResult(
    { changed: true, dirty: impact.dirty, reloaded: false },
    {
      oldValue: prevVal !== undefined ? String(prevVal) : null,
      name: key,
      cssProps: impact.props,
      layoutProps: impact.layoutProps,
    },
  );
}

export function setSrcGuarded(node, value, ctx = {}) {
  if (!node) throw new TypeError('setSrcGuarded: node is required');
  const strValue = value == null ? '' : toGuardedString(value, 'src value');
  const hadKey = hasOwnAttr(node, 'src');
  const prevRaw = hadKey ? node.attrs.src : undefined;
  const isImg = String(node.tagName || '').toUpperCase() === 'IMG';
  return setSrcGuardedInternal(node, strValue, ctx, { alreadyApplied: false, previousValue: hadKey ? String(prevRaw) : undefined, hadKey });
}

function setSrcGuardedInternal(node, strValue, ctx, opts) {
  const hadKey = opts.alreadyApplied ? opts.previousValue !== undefined : !!opts.hadKey;
  const prevValue = opts.alreadyApplied ? opts.previousValue : (hasOwnAttr(node, 'src') ? String(node.attrs.src) : undefined);
  const isImg = String(node.tagName || '').toUpperCase() === 'IMG';
  const policy = (ctx && ctx.srcReloadPolicy) || (ctx && ctx.policy) || 'skip-same';

  const compareRaw = ctx && ctx.rawSrcCompare === true;
  const sameValue = prevValue !== undefined && (compareRaw ? prevValue === strValue : prevValue === strValue);

  const attrs = getAttrs(node);
  if (!opts.alreadyApplied) {
    setOwnAttr(attrs, 'src', strValue);
  }

  if (sameValue) {
    if (isImg && ctx && typeof ctx.reconcileLoad === 'function') {
      const didReload = !!ctx.reconcileLoad(node, strValue, { force: false, changed: false });
      return makeResult({ changed: false, dirty: 'none', reloaded: didReload }, { src: strValue, reason: 'same-value' });
    }
    if (isImg && policy === 'chrome-explicit-reload' && ctx && ctx.explicit !== false && ctx && typeof ctx.startImgLoad === 'function') {
      ctx.startImgLoad(node, strValue, true);
      return makeResult({ changed: false, dirty: 'none', reloaded: true }, { src: strValue, reason: 'same-value-policy-reload' });
    }
    return makeResult({ changed: false, dirty: 'none', reloaded: false }, { src: strValue, reason: 'same-value' });
  }

  let reloaded = false;
  if (isImg) {
    if (ctx && typeof ctx.startImgLoad === 'function') {
      ctx.startImgLoad(node, strValue, ctx.forceImgLoad !== false);
      reloaded = true;
    } else if (ctx && typeof ctx.loadImage === 'function') {
      ctx.loadImage(node, strValue);
      reloaded = true;
    } else if (typeof node.startImgLoad === 'function') {
      node.startImgLoad(strValue);
      reloaded = true;
    } else if (typeof node.loadImage === 'function') {
      node.loadImage(strValue);
      reloaded = true;
    } else if (ctx && ctx.deferImgLoad === true) {
      // Explicit deferred mount-commit loading (05 §4.7/§5.2.3): mark pending so mount step loads once.
      node._imgSrcLoadPending = true;
      reloaded = false;
    } else {
      // Bridge records that the image source/load must run (mount commit or host loader).
      node._imgSrcLoadPending = true;
      reloaded = true;
    }
  }
  if (ctx && typeof ctx.recordMutation === 'function') {
    ctx.recordMutation(node, { attribute: 'src', dirty: 'layout', removed: false });
  }
  if (ctx && typeof ctx.markDirty === 'function') {
    ctx.markDirty(node, 'layout', { attr: 'src' });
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
  const proxy = createDataset(node, Object.assign({}, ctx, { install: false, forceNew: !!ctx.forceNew }));
  // Non-extensible host node: the returned standalone proxy still works;
  // only the `node.dataset` shadowing install is skipped.
  tryDefineDatasetAccessor(node, proxy);
  return proxy;
}

export function createDataset(node, ctx = {}) {
  if (!node) throw new TypeError('createDataset: node is required');
  const shouldInstall = ctx.install !== false;
  if (node._datasetProxy && !ctx.forceNew) {
    if (shouldInstall) tryDefineDatasetAccessor(node, node._datasetProxy);
    return node._datasetProxy;
  }

  const datasetPropToSuffix = (prop) => String(prop).replace(DATASET_UPPER_RE, datasetUpperToKebab);
  const suffixToDatasetProp = (suffix) => String(suffix).replace(DATASET_KEBAB_LOWER_RE, datasetKebabToUpper);
  const toAttrKey = (prop) => attrKeyFor(node, 'data-' + datasetPropToSuffix(prop));
  const isValidDatasetName = (prop) => !/-[a-z]/.test(String(prop));

  const target = Object.create(null);
  Object.defineProperty(target, Symbol.toStringTag, { value: 'DOMStringMap', enumerable: false, configurable: true });

  const proxy = new Proxy(target, {
    get(_t, prop) {
      if (typeof prop === 'symbol') return target[prop];
      if (!isValidDatasetName(prop)) return undefined;
      const key = toAttrKey(prop);
      if (hasOwnAttr(node, key) && node.attrs[key] !== undefined) {
        return String(node.attrs[key]);
      }
      return undefined;
    },
    set(_t, prop, value) {
      if (typeof prop === 'symbol') return false;
      const strValue = toGuardedString(value, 'dataset value');
      if (!isValidDatasetName(prop)) throwDomException('SyntaxError', `Failed to set a named property on 'DOMStringMap': '${String(prop)}' is not a valid property name because it contains a hyphen ('-').`);
      setAttributeGuarded(node, toAttrKey(prop), strValue, ctx);
      return true;
    },
    deleteProperty(_t, prop) {
      if (typeof prop === 'symbol') return true;
      if (!isValidDatasetName(prop)) return true;
      removeAttributeGuarded(node, toAttrKey(prop), ctx);
      return true;
    },
    has(_t, prop) {
      if (typeof prop !== 'string' || !isValidDatasetName(prop)) return false;
      return hasOwnAttr(node, toAttrKey(prop));
    },
    ownKeys() {
      if (!node.attrs) return [];
      const out = [];
      for (const rawKey of Object.keys(node.attrs)) {
        const key = attrKeyFor(node, rawKey);
        if (key.startsWith('data-') && key.length >= 5) {
          const camel = suffixToDatasetProp(key.slice(5));
          if (isValidDatasetName(camel)) out.push(camel);
        }
      }
      return out;
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (typeof prop !== 'string' || !isValidDatasetName(prop)) return undefined;
      const key = toAttrKey(prop);
      if (!hasOwnAttr(node, key)) return undefined;
      return {
        value: String(node.attrs[key]),
        writable: true,
        enumerable: true,
        configurable: true,
      };
    },
    defineProperty(_t, prop, descriptor) {
      if (typeof prop === 'symbol') return Reflect.defineProperty(target, prop, descriptor);
      const hasValue = !!(descriptor && 'value' in descriptor);
      const strValue = hasValue ? toGuardedString(descriptor.value, 'dataset value') : undefined;
      if (!isValidDatasetName(prop)) throwDomException('SyntaxError', `Failed to set a named property on 'DOMStringMap': '${String(prop)}' is not a valid property name because it contains a hyphen ('-').`);
      if (hasValue) {
        setAttributeGuarded(node, toAttrKey(prop), strValue, ctx);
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

export function createGuardedClassList(node, ctx = {}) {
  const guard = (nextSetFn) => runClassRecordScope(node, () => {
    const prevSet = currentClassSet(node);
    const nextSet = nextSetFn(new Set(prevSet));
    if (setsEqual(prevSet, nextSet) && orderedSetEquals(prevSet, nextSet)) {
      // DOMTokenList update steps re-serialize the ordered token set into the class
      // attribute even when the token set is unchanged (when the attribute exists or the
      // token set is non-empty) — Chrome queues a record even for an unchanged raw value.
      if (hasClassAttrStorage(node)) {
        const curRaw = node._classAttr;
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
    const res = applyClassChange(node, nextTokens, nextSet, { added, removed }, ctx);
    if (hasClassAttrStorage(node)) writeClassAttrStorage(node, nextTokens.join(' '));
    return res;
  });

  const convertTokens = (args) => {
    const tokens = [];
    for (let i = 0; i < args.length; i += 1) tokens.push(toGuardedString(args[i], 'token'));
    for (let i = 0; i < tokens.length; i += 1) validateTokenArg(tokens[i]);
    return tokens;
  };

  return {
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
      const on = force === undefined ? !has : !!force;
      if (on === has) return on;
      if (on) this.add(cls); else this.remove(cls);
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
      const ui = Number(index) >>> 0;
      return Array.from(currentClassSet(node))[ui] ?? null;
    },
    get length() { return currentClassSet(node).size; },
    get value() { return Array.from(currentClassSet(node)).join(' '); },
    set value(v) {
      const str = v == null ? '' : toGuardedString(v, 'classList.value');
      setAttributeGuarded(node, 'class', str, ctx);
    },
    toString() { return this.value; },
    [Symbol.iterator]() { return currentClassSet(node)[Symbol.iterator](); },
  };
}

export function applyAttributeDiff(node, targetAttrs, ctx = {}) {
  const target = targetAttrs || {};
  const results = [];
  const keys = new Set(Object.keys(node && node.attrs ? node.attrs : {}));
  if (node && node._id) keys.add('id');
  if (node && node._classes && node._classes.size) keys.add('class');
  for (const k of Object.keys(target)) keys.add(k);
  const normalizedTarget = new Map();
  for (const k of keys) {
    normalizedTarget.set(attrKeyFor(node, k), k);
  }
  for (const [normKey, origKey] of normalizedTarget) {
    const hasNew = Object.prototype.hasOwnProperty.call(target, origKey);
    if (hasNew) {
      results.push(setAttributeGuarded(node, normKey, target[origKey], ctx));
    } else {
      results.push(removeAttributeGuarded(node, normKey, ctx));
    }
  }
  return results;
}

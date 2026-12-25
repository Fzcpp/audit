import { parseSelector, splitSelectorListText } from '../css-state-compiler/selector-ast.mjs';
import { compileSelectorList } from '../css-state-compiler/state-conditions.mjs';

export const INTRINSIC_WIDTH_PROOF_VERSION = 'intrinsic-width-proof-2';

export const INTRINSIC_WIDTH_REASON_CODES = Object.freeze({
  NOT_TEXT_SLOT: 'not-text-slot',
  NO_STYLE_CONTEXT: 'no-style-context',
  INVALID_STYLE_CONTEXT: 'invalid-style-context',
  FIXED_PX_BLOCK_WIDTH: 'fixed-px-block-width',
  FLEX_FIXED_BASIS_MIN_ZERO: 'flex-fixed-basis-min-zero',
  FLEX_FIXED_PX_WIDTH_LOCKED: 'flex-fixed-px-width-locked',
  ANCESTOR_100_PERCENT_CHAIN: 'ancestor-100-percent-chain',
  MIN_MAX_PX_LOCK: 'min-max-px-lock',
  DISPLAY_CONTENTS: 'display-contents',
  DISPLAY_NONE: 'display-none',
  DISPLAY_UNRESOLVED: 'display-unresolved',
  DISPLAY_UNPROVEN_TYPE: 'display-unproven-type',
  INLINE_NON_BLOCKIFIED: 'inline-non-blockified',
  SHRINK_TO_FIT: 'shrink-to-fit',
  MAX_WIDTH_LESS_THAN_WIDTH: 'max-width-less-than-width',
  FLEX_ITEM_AUTO_MIN_WIDTH: 'flex-item-auto-min-width',
  FLEX_ITEM_SHRINKABLE: 'flex-item-shrinkable',
  FLEX_ITEM_UNPROVEN_FLEX: 'flex-item-unproven-flex',
  FLEX_ITEM_PARENT_UNPROVEN: 'flex-item-parent-unproven',
  FLEX_BASIS_CONTENT_DEPENDENT: 'flex-basis-content-dependent',
  GRID_ITEM_AUTO_MIN_WIDTH: 'grid-item-auto-min-width',
  RUNTIME_PSEUDO_STATE_WIDTH_RULE: 'runtime-pseudo-state-width-rule',
  ALL_SHORTHAND_RESET: 'all-shorthand-reset',
  UNMODELED_LAYOUT_PROPERTY: 'unmodeled-layout-property',
  CONTAINING_BLOCK_WIDTH_UNPROVEN: 'containing-block-width-unproven',
  GRID_TRACK_WIDTH_UNPROVEN: 'grid-track-width-unproven',
  PERCENTAGE_UNPROVEN_CONTAINING_BLOCK: 'percentage-unproven-containing-block',
  WIDTH_AUTO: 'width-auto',
  WIDTH_INTRINSIC_KEYWORD: 'width-intrinsic-keyword',
  WIDTH_NON_PX_LENGTH: 'width-non-px-length',
  WIDTH_UNRESOLVED_EXPRESSION: 'width-unresolved-expression',
  MIN_WIDTH_INTRINSIC_OR_AUTO: 'min-width-intrinsic-or-auto',
  MIN_MAX_CONFLICT: 'min-max-conflict',
  BOX_MODEL_UNPROVEN: 'box-sizing-padding-border-unproven',
  WRITING_MODE_VERTICAL: 'writing-mode-vertical',
  PSEUDO_ELEMENT_SLOT: 'pseudo-element-slot',
  TEXT_STATE_PSEUDO_UNSAFE: 'text-state-pseudo-unsafe',
  WHITE_SPACE_WRAP_UNFIXED_LINES: 'white-space-wrap-unfixed-line-count',
  OVERFLOW_VISIBLE_NO_CONTAIN: 'overflow-visible-no-contain',
  MARGIN_UNSAFE: 'margin-auto-or-negative-unsafe',
  POSITION_CONSTRAINT_UNSAFE: 'position-constraint-unsafe',
  ANCESTOR_CHAIN_UNPROVEN: 'ancestor-chain-unproven',
  ANCESTOR_CYCLE: 'ancestor-chain-cycle',
  CONDITIONAL_CSS_UNRESOLVED: 'conditional-css-unresolved',
  UNSAFE_RULE_SELECTOR: 'unsafe-rule-selector',
  UNSAFE_WIDTH_RULE_SELECTOR: 'unsafe-width-rule-selector',
  SELECTOR_UNCERTAIN_WIDTH_RULE: 'selector-uncertain-width-rule',
  UNPROVEN_WIDTH: 'intrinsic-width-unproven',
  UNPROVEN_VALUE_IN_EFFECT: 'unproven-value-in-effect',
  DIRECTION_RTL_NOT_L1_COMPATIBLE: 'direction-rtl-not-l1-compatible',
  ATTRIBUTE_SOURCE_CONFLICT: 'attribute-source-conflict',
  CONTEXT_SOURCE_CONFLICT: 'context-source-conflict',
});

const PX_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))px$/i;
const NUM_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))$/;
const NON_PX_UNIT_RE = /(?:\d|\.\d)(?:em|rem|vw|vh|vmin|vmax|ch|ex|cap|ic|lh|rlh|cm|mm|q|in|pt|pc|svw|svh|lvw|lvh|dvw|dvh)\b/i;
const INTRINSIC_WIDTH_KEYWORDS = new Set([
  'auto', 'fit-content', 'max-content', 'min-content', 'stretch', 'fill-available',
  '-webkit-fill-available', '-moz-fit-content', '-moz-max-content', '-moz-min-content',
]);
const GLOBAL_KEYWORDS = new Set(['initial', 'unset', 'inherit', 'revert', 'revert-layer']);
const CLIP_OVERFLOW = new Set(['hidden', 'clip', 'scroll', 'auto', 'overlay']);
const NO_WRAP_WHITE_SPACES = new Set(['nowrap', 'pre']);
const CONTAIN_WIDTH_TOKENS = new Set(['strict', 'content', 'size', 'inline-size']);
const ABSOLUTE_POSITIONS = new Set(['absolute', 'fixed']);
const PROVEN_DISPLAY_TYPES = new Set(['block', 'inline-block', 'flow-root', 'flex', 'inline-flex', 'grid', 'inline-grid']);

// Only explicit block-level HTML tags get UA display:block. Everything else (inline elements,
// unknown tags, and custom elements like <score-badge>) defaults to UA display:inline.
const UA_BLOCK_TAGS = new Set([
  'html', 'body', 'div', 'p', 'section', 'article', 'header', 'footer', 'main', 'nav', 'aside',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'form', 'fieldset', 'legend', 'figure', 'figcaption', 'blockquote', 'pre', 'hr',
  'details', 'summary', 'address', 'center', 'dir', 'menu',
]);
const UA_SPECIAL_DISPLAY = Object.freeze({
  table: 'table',
  thead: 'table-header-group',
  tbody: 'table-row-group',
  tfoot: 'table-footer-group',
  tr: 'table-row',
  td: 'table-cell',
  th: 'table-cell',
  caption: 'table-caption',
  colgroup: 'table-column-group',
  col: 'table-column',
  // Form controls (input/button/select/textarea) are replaced elements whose intrinsic sizing is
  // engine-specific: intentionally omitted here so they fall back to conservative UA 'inline'.
});

// Properties that are fully modeled as longhands (their CSS layout/display/containing-block semantics are checked).
const MODELED_LONGHAND_PROPS = new Set([
  'width', 'min-width', 'max-width', 'height', 'min-height', 'max-height',
  'box-sizing', 'display', 'position',
  'flex-grow', 'flex-shrink', 'flex-basis', 'flex-direction', 'flex-wrap',
  'grid-template-columns', 'grid-template-rows', 'grid-template-areas',
  'grid-auto-columns', 'grid-auto-rows', 'grid-auto-flow',
  'grid-column-start', 'grid-column-end', 'grid-row-start', 'grid-row-end',
  'justify-self', 'justify-items', 'align-self', 'align-items',
  'padding-left', 'padding-right', 'padding-top', 'padding-bottom',
  'margin-left', 'margin-right', 'margin-top', 'margin-bottom',
  'border-left-width', 'border-right-width', 'border-top-width', 'border-bottom-width',
  'border-left-style', 'border-right-style', 'border-top-style', 'border-bottom-style',
  'left', 'right',
  'overflow', 'overflow-x', 'overflow-y', 'white-space', 'writing-mode', 'direction', 'float', 'table-layout',
  'transform', 'transform-origin', 'translate', 'scale', 'rotate',
  'filter', 'backdrop-filter', 'perspective', 'will-change',
  'contain', 'container-type',
]);

// Shorthands that are fully expanded into their longhands below (every reset sub-longhand is written, even initial values).
export const SHORTHAND_CHILDREN_MAP = Object.freeze({
  padding: Object.freeze(['padding-top', 'padding-right', 'padding-bottom', 'padding-left']),
  margin: Object.freeze(['margin-top', 'margin-right', 'margin-bottom', 'margin-left']),
  'border-width': Object.freeze(['border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width']),
  'border-style': Object.freeze(['border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style']),
  'border-color': Object.freeze(['border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color']),
  border: Object.freeze([
    'border-top-width', 'border-top-style', 'border-top-color',
    'border-right-width', 'border-right-style', 'border-right-color',
    'border-bottom-width', 'border-bottom-style', 'border-bottom-color',
    'border-left-width', 'border-left-style', 'border-left-color',
  ]),
  'border-left': Object.freeze(['border-left-width', 'border-left-style', 'border-left-color']),
  'border-right': Object.freeze(['border-right-width', 'border-right-style', 'border-right-color']),
  'border-top': Object.freeze(['border-top-width', 'border-top-style', 'border-top-color']),
  'border-bottom': Object.freeze(['border-bottom-width', 'border-bottom-style', 'border-bottom-color']),
  flex: Object.freeze(['flex-grow', 'flex-shrink', 'flex-basis']),
  'flex-flow': Object.freeze(['flex-direction', 'flex-wrap']),
  'grid-template': Object.freeze(['grid-template-rows', 'grid-template-columns', 'grid-template-areas']),
  'grid-area': Object.freeze(['grid-row-start', 'grid-column-start', 'grid-row-end', 'grid-column-end']),
  'grid-row': Object.freeze(['grid-row-start', 'grid-row-end']),
  'grid-column': Object.freeze(['grid-column-start', 'grid-column-end']),
  gap: Object.freeze(['row-gap', 'column-gap']),
  'grid-gap': Object.freeze(['grid-row-gap', 'grid-column-gap']),
  'place-self': Object.freeze(['align-self', 'justify-self']),
  'place-items': Object.freeze(['align-items', 'justify-items']),
  'place-content': Object.freeze(['align-content', 'justify-content']),
  inset: Object.freeze(['top', 'right', 'bottom', 'left']),
});

// Canonical CSS initial values for modeled longhands (used to expand `initial` accurately).
const LONGHAND_INITIAL_VALUES = Object.freeze({
  width: 'auto', 'min-width': 'auto', 'max-width': 'none',
  height: 'auto', 'min-height': '0px', 'max-height': 'none',
  'box-sizing': 'content-box', display: 'inline', position: 'static',
  'flex-grow': '0', 'flex-shrink': '1', 'flex-basis': 'auto',
  'flex-direction': 'row', 'flex-wrap': 'nowrap',
  'grid-template-columns': 'none', 'grid-template-rows': 'none', 'grid-template-areas': 'none',
  'grid-auto-columns': 'auto', 'grid-auto-rows': 'auto', 'grid-auto-flow': 'row',
  'grid-column-start': 'auto', 'grid-column-end': 'auto', 'grid-row-start': 'auto', 'grid-row-end': 'auto',
  'justify-self': 'auto', 'justify-items': 'normal', 'align-self': 'auto', 'align-items': 'normal',
  'padding-top': '0px', 'padding-right': '0px', 'padding-bottom': '0px', 'padding-left': '0px',
  'margin-top': '0px', 'margin-right': '0px', 'margin-bottom': '0px', 'margin-left': '0px',
  'border-top-width': 'medium', 'border-right-width': 'medium', 'border-bottom-width': 'medium', 'border-left-width': 'medium',
  'border-top-style': 'none', 'border-right-style': 'none', 'border-bottom-style': 'none', 'border-left-style': 'none',
  left: 'auto', right: 'auto',
  overflow: 'visible', 'overflow-x': 'visible', 'overflow-y': 'visible',
  'white-space': 'normal', 'writing-mode': 'horizontal-tb', direction: 'ltr', float: 'none', 'table-layout': 'auto',
  transform: 'none', 'transform-origin': '50% 50% 0px', translate: 'none', scale: 'none', rotate: 'none',
  filter: 'none', 'backdrop-filter': 'none', perspective: 'none', 'will-change': 'auto',
  contain: 'none', 'container-type': 'normal',
});

function hasVarOrEnv(value) {
  return hasDeferredCssFunction(value);
}

function hasDeferredCssFunction(value) {
  // CSS Custom Properties (var/env), CSS Values 4 attr(), and CSS Values math functions (calc/min/max/clamp)
  // are all syntactically valid at parse time and participate in cascade — never drop them pre-cascade.
  return /(?:\bvar|\benv|\battr|\bcalc|\bmin|\bmax|\bclamp)\s*\(/i.test(String(value));
}

const SHORTHAND_PROPS = new Set([
  "padding", "margin", "border", "border-left", "border-right", "border-top", "border-bottom",
  "border-width", "border-style", "flex", "flex-flow", "grid-template", "grid-column", "grid-row", "grid-area", "place-self", "place-items",
]);

// Pure non-layout decorative properties: never affect box width, display, layout containing blocks, or box model.
const SAFE_DECORATIVE_PROPS = new Set([
  'color', 'background-color', 'background-image', 'background-repeat', 'background-position', 'background-size',
  'font-family', 'font-weight', 'font-style', 'font-variant', 'font-stretch',
  'text-decoration', 'text-decoration-color', 'text-decoration-style', 'text-decoration-line', 'text-underline-offset',
  'text-transform', 'text-shadow', 'text-align', 'text-indent', 'text-overflow',
  'letter-spacing', 'word-spacing', 'line-height',
  'visibility', 'opacity', 'cursor', 'user-select', '-webkit-user-select', 'pointer-events',
  'outline-color', 'outline-style', 'outline-offset',
  'box-shadow', 'border-left-color', 'border-right-color', 'border-top-color', 'border-bottom-color',
  'border-top-left-radius', 'border-top-right-radius', 'border-bottom-left-radius', 'border-bottom-right-radius',
  'caret-color', 'accent-color', 'fill', 'stroke', 'stroke-width', 'fill-opacity', 'stroke-opacity',
  'list-style-type', 'list-style-position',
  'tab-size', 'hyphens', '-webkit-hyphens', 'overflow-wrap', 'word-break',
  'mix-blend-mode', 'isolation',
  'scroll-behavior', 'scrollbar-color',
  'touch-action', '-webkit-tap-highlight-color',
]);

// NOTE: font-size / background / border-radius / outline-width / border-color shorthand are intentionally
// omitted from SAFE_DECORATIVE_PROPS (font-size changes rem/em units & min-content wrap points; shorthand resets
// must not bypass modeling). Only conservative inert properties are listed above.

const KNOWN_HANDLED_PROPERTIES = new Set([
  ...MODELED_LONGHAND_PROPS,
  ...SHORTHAND_PROPS,
]);

const WIDTH_RELEVANT_PROPS = new Set([
  ...MODELED_LONGHAND_PROPS,
  ...SHORTHAND_PROPS,
  'all',
  'inline-size', 'block-size', 'min-inline-size', 'max-inline-size', 'min-block-size', 'max-block-size',
  'inset', 'inset-inline', 'inset-block', 'inset-inline-start', 'inset-inline-end', 'inset-block-start', 'inset-block-end',
  'top', 'bottom', 'zoom', 'scale', 'content-visibility', 'contain-intrinsic-size', 'contain-intrinsic-width', 'contain-intrinsic-height',
  'grid', 'place-content', 'align-content', 'justify-content',
  'margin-block', 'margin-inline', 'padding-block', 'padding-inline',
  'border-inline', 'border-block', 'border-inline-width', 'border-block-width', 'border-inline-style', 'border-block-style',
]);

const TRACKED_PROPERTIES = MODELED_LONGHAND_PROPS;

const VERTICAL_ONLY_OR_COLOR_PROPS = new Set([
  'height', 'min-height', 'max-height',
  'padding-top', 'padding-bottom', 'margin-top', 'margin-bottom',
  'border-top-width', 'border-bottom-width', 'border-top-style', 'border-bottom-style',
  'border-top-color', 'border-bottom-color', 'border-left-color', 'border-right-color',
  'grid-template-rows', 'grid-auto-rows', 'grid-row-start', 'grid-row-end',
]);

function isPlainObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function normalizePropName(name) {
  const s = String(name).trim();
  if (s.startsWith('--')) return s;
  return s.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

function normVal(v) {
  return String(v).trim().toLowerCase().replace(/\s+/g, ' ');
}

function stripComments(text) {
  return String(text).replace(/\/\*[\s\S]*?\*\//g, ' ');
}

function splitTopLevel(text, sep) {
  const out = [];
  let start = 0;
  let paren = 0;
  let bracket = 0;
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(') paren += 1;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '[') bracket += 1;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === sep && paren === 0 && bracket === 0) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out;
}

function splitWhitespaceTopLevel(text) {
  const out = [];
  let cur = '';
  let paren = 0;
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === '\\') { i += 1; if (i < text.length) cur += text[i]; }
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '(') paren += 1;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    if (paren === 0 && /\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ''; }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function isUnitlessZeroToken(tok) {
  if (typeof tok === 'number') return tok === 0;
  const s = String(tok).trim();
  if (!NUM_RE.test(s)) return false;
  return Number(s) === 0;
}

function parsePxStrict(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'number') return raw === 0 ? 0 : null;
  const s = String(raw).trim().toLowerCase();
  if (s === '') return null;
  if (isUnitlessZeroToken(s)) return 0;
  const m = s.match(PX_RE);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

function isFlexFactorToken(tok) {
  return NUM_RE.test(String(tok).trim()) && Number(tok) >= 0;
}

function isValidBasisToken(tok) {
  const t = normVal(tok);
  if (t === 'auto' || t === 'content' || t === 'max-content' || t === 'min-content' || t === 'fit-content') return true;
  if (/(?:var|env|calc|min|max|clamp)\s*\(/i.test(t)) return true;
  if (t.endsWith('%')) {
    const body = t.slice(0, -1);
    return NUM_RE.test(body) && Number.isFinite(Number(body));
  }
  return parsePxStrict(t) !== null;
}

function expandFlexShorthandValue(rawValue) {
  const v = normVal(rawValue);
  if (v === 'none') return [['flex-grow', '0'], ['flex-shrink', '0'], ['flex-basis', 'auto']];
  if (v === 'auto') return [['flex-grow', '1'], ['flex-shrink', '1'], ['flex-basis', 'auto']];
  if (v === 'initial') return [['flex-grow', '0'], ['flex-shrink', '1'], ['flex-basis', 'auto']];
  if (v === 'inherit' || v === 'unset' || v === 'revert' || v === 'revert-layer') {
    return [['flex-grow', v], ['flex-shrink', v], ['flex-basis', v]];
  }
  const tokens = splitWhitespaceTopLevel(v);
  if (tokens.length < 1 || tokens.length > 3) return null;

  if (isFlexFactorToken(tokens[0])) {
    const grow = tokens[0];
    let shrink = '1';
    let basis = '0%';
    let idx = 1;
    if (idx < tokens.length && isFlexFactorToken(tokens[idx])) {
      shrink = tokens[idx];
      idx += 1;
      if (idx < tokens.length) {
        if (isUnitlessZeroToken(tokens[idx])) basis = '0px';
        else if (isValidBasisToken(tokens[idx])) basis = tokens[idx];
        else return null;
        idx += 1;
      }
    } else if (idx < tokens.length) {
      if (isUnitlessZeroToken(tokens[idx])) basis = '0px';
      else if (isValidBasisToken(tokens[idx])) basis = tokens[idx];
      else return null;
      idx += 1;
    }
    if (idx !== tokens.length) return null;
    return [['flex-grow', grow], ['flex-shrink', shrink], ['flex-basis', basis]];
  }

  if (tokens.length !== 1) return null;
  if (!isValidBasisToken(tokens[0])) return null;
  const basis = isUnitlessZeroToken(tokens[0]) ? '0px' : tokens[0];
  return [['flex-grow', '1'], ['flex-shrink', '1'], ['flex-basis', basis]];
}

function isValidLengthOrPercentOrKeywordValue(value, keywords, allowAutoNegative = false) {
  const v = normVal(value);
  if (keywords && keywords.has(v)) return true;
  if (/(?:var|env|calc|min|max|clamp)\s*\(/i.test(v)) return true;
  if (v.endsWith('%')) {
    const body = v.slice(0, -1);
    if (!NUM_RE.test(body)) return false;
    const num = Number(body);
    return allowAutoNegative ? Number.isFinite(num) : num >= 0;
  }
  const px = parsePxStrict(v);
  if (px === null) return false;
  return allowAutoNegative ? true : px >= 0;
}

function expandFlexFlowShorthand(value, important, emit) {
  const v = normVal(value);
  if (GLOBAL_KEYWORDS.has(v)) {
    emit('flex-direction', v, important);
    emit('flex-wrap', v, important);
    return true;
  }
  const tokens = splitWhitespaceTopLevel(v);
  if (tokens.length < 1 || tokens.length > 2) return false;
  const dirs = new Set(['row', 'row-reverse', 'column', 'column-reverse']);
  const wraps = new Set(['nowrap', 'wrap', 'wrap-reverse']);
  let dir = null;
  let wrap = null;
  for (const t of tokens) {
    if (dirs.has(t) && dir === null) dir = t;
    else if (wraps.has(t) && wrap === null) wrap = t;
    else return false;
  }
  emit('flex-direction', dir || 'row', important);
  emit('flex-wrap', wrap || 'nowrap', important);
  return true;
}

function expandGridTemplateShorthand(value, important, emit) {
  const v = normVal(value);
  if (v === 'none') {
    emit('grid-template-columns', 'none', important);
    emit('grid-template-rows', 'none', important);
    emit('grid-template-areas', 'none', important);
    return true;
  }
  if (GLOBAL_KEYWORDS.has(v)) {
    emit('grid-template-columns', v, important);
    emit('grid-template-rows', v, important);
    emit('grid-template-areas', v, important);
    return true;
  }
  // Named grid-template-areas (quotes) conservatively mark columns/areas unproven so no old track survives.
  if (v.includes('"') || v.includes("'")) {
    const slashParts = splitTopLevel(v, '/');
    if (slashParts.length === 2 && !slashParts[1].includes('"') && !slashParts[1].includes("'")) {
      emit('grid-template-columns', normVal(slashParts[1]), important);
      emit('grid-template-rows', 'unproven', important);
      emit('grid-template-areas', 'named-areas-present', important);
      return true;
    }
    emit('grid-template-columns', 'unproven', important);
    emit('grid-template-rows', 'unproven', important);
    emit('grid-template-areas', 'unproven', important);
    return true;
  }
  const slashParts = splitTopLevel(v, '/');
  if (slashParts.length === 2) {
    const rows = normVal(slashParts[0]);
    const cols = normVal(slashParts[1]);
    if (rows && cols && !rows.includes('/') && !cols.includes('/')) {
      emit('grid-template-columns', cols, important);
      emit('grid-template-rows', rows, important);
      emit('grid-template-areas', 'none', important);
      return true;
    }
  }
  // Unrecognized grid-template form: NEVER leave previous track longhands alive.
  emit('grid-template-columns', 'unproven', important);
  emit('grid-template-rows', 'unproven', important);
  emit('grid-template-areas', 'unproven', important);
  return true;
}

function expandGridLineShorthand(value, baseName, important, emit) {
  const v = normVal(value);
  if (GLOBAL_KEYWORDS.has(v)) {
    emit(`${baseName}-start`, v, important);
    emit(`${baseName}-end`, v, important);
    return true;
  }
  const parts = splitTopLevel(v, '/');
  if (parts.length > 2) return false;
  const startRaw = parts[0].trim();
  const endRaw = parts.length > 1 ? parts[1].trim() : '';
  if (!isValidGridLineToken(startRaw)) return false;
  if (endRaw && !isValidGridLineToken(endRaw)) return false;
  emit(`${baseName}-start`, startRaw, important);
  emit(`${baseName}-end`, endRaw || 'auto', important);
  return true;
}

function isValidGridLineToken(tok) {
  const v = normVal(tok);
  if (!v) return false;
  if (v === 'auto' || GLOBAL_KEYWORDS.has(v)) return true;
  const t = splitWhitespaceTopLevel(v);
  if (t.length === 1) {
    if (/^-?\d+$/.test(t[0])) return Number(t[0]) !== 0;
    return /^[a-z_][\w-]*$/i.test(t[0]) && t[0] !== 'span';
  }
  if (t.length === 2) {
    if (t[0] === 'span') return (/^\d+$/.test(t[1]) && Number(t[1]) > 0) || /^[a-z_][\w-]*$/i.test(t[1]);
    return (/^-?\d+$/.test(t[0]) && Number(t[0]) !== 0) && /^[a-z_][\w-]*$/i.test(t[1]);
  }
  if (t.length === 3) {
    return t[0] === 'span' && /^\d+$/.test(t[1]) && Number(t[1]) > 0 && /^[a-z_][\w-]*$/i.test(t[2]);
  }
  return false;
}

function expandGridAreaShorthand(value, important, emit) {
  const v = normVal(value);
  if (GLOBAL_KEYWORDS.has(v)) {
    for (const p of ['grid-row-start', 'grid-column-start', 'grid-row-end', 'grid-column-end']) emit(p, v, important);
    return true;
  }
  const parts = splitTopLevel(v, '/');
  if (parts.length < 1 || parts.length > 4) return false;
  const vals = parts.map((p) => p.trim());
  for (const val of vals) if (!isValidGridLineToken(val)) return false;
  const rowStart = vals[0];
  const colStart = vals.length > 1 ? vals[1] : 'auto';
  const rowEnd = vals.length > 2 ? vals[2] : 'auto';
  const colEnd = vals.length > 3 ? vals[3] : 'auto';
  emit('grid-row-start', rowStart, important);
  emit('grid-column-start', colStart, important);
  emit('grid-row-end', rowEnd, important);
  emit('grid-column-end', colEnd, important);
  return true;
}

function expandPlaceShorthand(value, kind, important, emit) {
  const v = normVal(value);
  if (GLOBAL_KEYWORDS.has(v)) {
    if (kind === 'place-self') {
      emit('align-self', v, important);
      emit('justify-self', v, important);
    } else {
      emit('align-items', v, important);
      emit('justify-items', v, important);
    }
    return true;
  }
  const tokens = splitWhitespaceTopLevel(v);
  if (tokens.length < 1 || tokens.length > 2) return false;
  const a = tokens[0];
  const b = tokens.length > 1 ? tokens[1] : (a === 'baseline' ? 'self-start' : a);
  if (kind === 'place-self') {
    emit('align-self', a, important);
    emit('justify-self', b, important);
  } else {
    emit('align-items', a, important);
    emit('justify-items', b, important);
  }
  return true;
}

const BORDER_STYLES = new Set(['none', 'hidden', 'dotted', 'dashed', 'solid', 'double', 'groove', 'ridge', 'inset', 'outset']);

function isValidBorderWidthToken(tok) {
  const v = normVal(tok);
  if (v === 'thin' || v === 'medium' || v === 'thick') return true;
  return isValidLengthOrPercentOrKeywordValue(v, new Set());
}

function expandBorderStyleShorthand(value, important, emit) {
  const v = normVal(value);
  if (GLOBAL_KEYWORDS.has(v)) {
    for (const side of ['top', 'right', 'bottom', 'left']) emit(`border-${side}-style`, v, important);
    return true;
  }
  const tokens = splitWhitespaceTopLevel(v);
  if (tokens.length < 1 || tokens.length > 4 || !tokens.every((t) => BORDER_STYLES.has(t))) return false;
  const top = tokens[0];
  const right = tokens.length > 1 ? tokens[1] : top;
  const bottom = tokens.length > 2 ? tokens[2] : top;
  const left = tokens.length > 3 ? tokens[3] : right;
  emit('border-top-style', top, important);
  emit('border-right-style', right, important);
  emit('border-bottom-style', bottom, important);
  emit('border-left-style', left, important);
  return true;
}

function expandBorderSideShorthand(value, sides, important, emit) {
  const v = normVal(value);
  if (GLOBAL_KEYWORDS.has(v)) {
    for (const side of sides) {
      emit(`border-${side}-width`, v, important);
      emit(`border-${side}-style`, v, important);
    }
    return true;
  }
  const tokens = splitWhitespaceTopLevel(v);
  if (tokens.length > 3) return false;
  let widthTok = 'medium';
  let styleTok = 'none'; // CSS initial border-style is none; border:2px without style -> style:none -> used width 0.
  let widthSeen = false;
  let styleSeen = false;
  for (const tok of tokens) {
    const t = normVal(tok);
    if (BORDER_STYLES.has(t)) {
      if (styleSeen) return false;
      styleTok = t;
      styleSeen = true;
    } else if (isValidBorderWidthToken(t)) {
      if (widthSeen) return false;
      widthTok = t;
      widthSeen = true;
    } else {
      // border-color token (hex/rgb/named color): does not affect width, allowed in border shorthand.
      if (!/^(?:#[0-9a-f]{3,8}|rgba?\(|hsla?\(|currentcolor|transparent|red|blue|green|black|white|gray)$/i.test(t)) return false;
    }
  }
  for (const side of sides) {
    emit(`border-${side}-width`, widthTok, important);
    emit(`border-${side}-style`, styleTok, important);
  }
  return true;
}

function expandShorthands(list) {
  const out = [];
  const emit = (prop, value, important) => {
    if (MODELED_LONGHAND_PROPS.has(prop) && value !== undefined && value !== null) {
      out.push({ prop, value: String(value).trim(), important: Boolean(important) });
    }
  };

  for (const item of list) {
    const { prop, value, important } = item;
    if (prop === 'all') {
      // Preserve explicit 'all' marker in output; runSlotProof rejects when winning declaration is 'all'.
      out.push({ prop: 'all', value, important });
      continue;
    }
    if (prop === 'padding' || prop === 'margin') {
      const t = splitWhitespaceTopLevel(value);
      const kws = new Set(['auto']);
      if (t.length >= 1 && t.length <= 4 && t.every((tok) => isValidLengthOrPercentOrKeywordValue(tok, kws, prop === 'margin'))) {
        const top = t[0];
        const right = t.length > 1 ? t[1] : t[0];
        const bottom = t.length > 2 ? t[2] : t[0];
        const left = t.length > 3 ? t[3] : right;
        emit(`${prop}-top`, top, important);
        emit(`${prop}-right`, right, important);
        emit(`${prop}-bottom`, bottom, important);
        emit(`${prop}-left`, left, important);
      }
    } else if (prop === 'border-width') {
      const t = splitWhitespaceTopLevel(value);
      if (t.length >= 1 && t.length <= 4 && t.every((tok) => isValidBorderWidthToken(tok))) {
        const top = t[0];
        const right = t.length > 1 ? t[1] : t[0];
        const bottom = t.length > 2 ? t[2] : t[0];
        const left = t.length > 3 ? t[3] : right;
        emit('border-top-width', top, important);
        emit('border-right-width', right, important);
        emit('border-bottom-width', bottom, important);
        emit('border-left-width', left, important);
      }
    } else if (prop === 'border-style') {
      expandBorderStyleShorthand(value, important, emit);
    } else if (prop === 'border') {
      expandBorderSideShorthand(value, ['top', 'right', 'bottom', 'left'], important, emit);
    } else if (prop === 'border-left' || prop === 'border-right' || prop === 'border-top' || prop === 'border-bottom') {
      expandBorderSideShorthand(value, [prop.slice(7)], important, emit);
    } else if (prop === 'flex') {
      const expanded = expandFlexShorthandValue(value);
      if (expanded) for (const [ep, ev] of expanded) emit(ep, ev, important);
    } else if (prop === 'flex-flow') {
      expandFlexFlowShorthand(value, important, emit);
    } else if (prop === 'grid-template') {
      expandGridTemplateShorthand(value, important, emit);
    } else if (prop === 'grid-column') {
      expandGridLineShorthand(value, 'grid-column', important, emit);
    } else if (prop === 'grid-row') {
      expandGridLineShorthand(value, 'grid-row', important, emit);
    } else if (prop === 'grid-area') {
      expandGridAreaShorthand(value, important, emit);
    } else if (prop === 'place-self' || prop === 'place-items') {
      expandPlaceShorthand(value, prop, important, emit);
    } else if (MODELED_LONGHAND_PROPS.has(prop)) {
      emit(prop, value, important);
    }
  }
  return out;
}

const LENGTH_PROPS_STRICT = new Set([
  'width', 'height', 'max-width', 'max-height', 'padding-left', 'padding-right', 'padding-top', 'padding-bottom', 'padding',
  'margin-left', 'margin-right', 'margin-top', 'margin-bottom', 'margin',
  'border-left-width', 'border-right-width', 'border-top-width', 'border-bottom-width', 'border-width', 'left', 'right',
  'min-width', 'min-height',
]);
const NON_NEGATIVE_LENGTH_PROPS = new Set([
  'width', 'height', 'max-width', 'max-height', 'padding-left', 'padding-right', 'padding-top', 'padding-bottom', 'padding',
  'min-width', 'min-height',
  'border-left-width', 'border-right-width', 'border-top-width', 'border-bottom-width', 'border-width',
]);

function isNegativeLengthOrPercentString(value) {
  const v = normVal(value);
  const m = v.match(/^([+-]?(?:\d+\.?\d*|\.\d+))(px|%)?$/);
  if (m) return Number(m[1]) < 0;
  return false;
}

function collectRawDeclarations(input) {
  const rawList = [];
  const readPair = (propRaw, valRaw) => {
    const prop = normalizePropName(propRaw);
    if (!prop) return;
    let value = stripComments(String(valRaw == null ? '' : valRaw)).trim();
    let important = false;
    if (/!\s*important\s*$/i.test(value)) {
      important = true;
      value = value.replace(/!\s*important\s*$/i, '').trim();
    }
    if (!value) return;
    value = value.replace(/\s+/g, ' ');
    rawList.push({ prop, value, important });
  };

  if (input == null) return rawList;
  if (typeof input === 'string') {
    for (const chunk of splitTopLevel(stripComments(input), ';')) {
      let depth = 0;
      let colon = -1;
      for (let i = 0; i < chunk.length; i += 1) {
        if (chunk[i] === '(') depth += 1;
        else if (chunk[i] === ')') depth = Math.max(0, depth - 1);
        else if (chunk[i] === ':' && depth === 0) { colon = i; break; }
      }
      if (colon > 0) readPair(chunk.slice(0, colon), chunk.slice(colon + 1));
    }
    return rawList;
  }
  if (Array.isArray(input)) {
    for (const item of input) {
      if (Array.isArray(item) && item.length >= 2) readPair(item[0], item[1]);
      else if (isPlainObj(item)) {
        for (const [k, v] of Object.entries(item)) {
          if (v !== undefined && v !== null && (typeof v !== 'object' || v.value !== undefined)) {
            readPair(k, isPlainObj(v) ? v.value : v);
          }
        }
      }
    }
    return rawList;
  }
  if (typeof input.getPropertyValue === 'function') {
    const seen = new Set();
    const len = Number.isInteger(input.length) ? input.length : 0;
    for (let i = 0; i < len; i += 1) {
      const p = input[i];
      if (typeof p === 'string') seen.add(p);
    }
    for (const p of MODELED_LONGHAND_PROPS) seen.add(p);
    for (const p of seen) {
      const v = input.getPropertyValue(p);
      if (v) {
        const imp = typeof input.getPropertyPriority === 'function' && input.getPropertyPriority(p) === 'important';
        readPair(p, imp ? `${v} !important` : v);
      }
    }
    return rawList;
  }
  if (isPlainObj(input)) {
    for (const [k, v] of Object.entries(input)) {
      if (v === undefined || v === null) continue;
      if (isPlainObj(v) && v.value !== undefined) {
        const imp = v.important === true || /!\s*important\s*$/i.test(String(v.value));
        readPair(k, imp && !/!\s*important\s*$/i.test(String(v.value)) ? `${v.value} !important` : String(v.value));
      } else if (typeof v !== 'object') {
        readPair(k, v);
      }
    }
  }
  return rawList;
}

// Expand a single raw declaration into its longhand entries (used for cascade candidate collection
// so that shorthand and longhand compete at their true declaration order, not "all longhands then all shorthands").
function expandSingleRawDeclToLonghands(entry) {
  const { prop, value, important } = entry;
  if (prop === 'all') return [{ prop: 'all', value, important }];

  const children = SHORTHAND_CHILDREN_MAP[prop];
  const isShorthandInMap = Array.isArray(children);
  const vNorm = normVal(value);

  // 1) var() / env() are ALWAYS syntactically valid at CSS parse time and participate in cascade (pending substitution).
  // Never drop them on pre-check failure: emit 'unproven' candidates for ALL affected children/longhands.
  if (hasVarOrEnv(value)) {
    if (isShorthandInMap) {
      return children.map((c) => ({ prop: c, value: 'unproven', important }));
    }
    if (MODELED_LONGHAND_PROPS.has(prop)) {
      return [{ prop, value: 'unproven', important }];
    }
    return [{ prop, value, important }];
  }

  // 2) CSS-wide keywords:
  // - `initial` expands to exact canonical CSS initial values for each child longhand (e.g. padding:initial -> 0px x4, safe).
  // - `inherit`/`unset`/`revert`/`revert-layer` on layout longhands/shorthands (except display/position which are resolved
  //   separately in runSlotProof) are conservatively marked 'unproven' so cascade overwrites earlier longhands and rejects.
  if (vNorm === 'initial') {
    if (prop === 'display' || prop === 'position') {
      return [{ prop, value: 'initial', important }];
    }
    if (isShorthandInMap) {
      return children.map((c) => ({ prop: c, value: LONGHAND_INITIAL_VALUES[c] || 'unproven', important }));
    }
    if (MODELED_LONGHAND_PROPS.has(prop)) {
      return [{ prop, value: LONGHAND_INITIAL_VALUES[prop] || 'unproven', important }];
    }
    return [];
  }
  if (GLOBAL_KEYWORDS.has(vNorm)) {
    // display and position global keywords are resolved via DOM parent chain in runSlotProof; flex-flow etc. are not.
    if (prop === 'display' || prop === 'position') {
      return [{ prop, value: vNorm, important }];
    }
    if (isShorthandInMap) {
      return children.map((c) => ({ prop: c, value: 'unproven', important }));
    }
    if (MODELED_LONGHAND_PROPS.has(prop)) {
      return [{ prop, value: 'unproven', important }];
    }
  }

  // 3) Ordinary value path for known longhands:
  if (isShorthandInMap && !SHORTHAND_PROPS.has(prop)) {
    return children.filter((c) => MODELED_LONGHAND_PROPS.has(c)).map((c) => ({ prop: c, value: "unproven", important }));
  }
  if (!isShorthandInMap) {
    if (!MODELED_LONGHAND_PROPS.has(prop)) return [];

    // CSS Values error recovery: drop syntactically invalid longhands BEFORE cascade (browsers drop them).
    if (LENGTH_PROPS_STRICT.has(prop)) {
      if (NUM_RE.test(value) && Number(value) !== 0) return [];
      if (NON_NEGATIVE_LENGTH_PROPS.has(prop) && isNegativeLengthOrPercentString(value)) return [];
    }
    if (prop === 'flex-grow' || prop === 'flex-shrink') {
      if (!NUM_RE.test(value) || Number(value) < 0) return [];
    }
    if (prop === 'flex-basis') {
      if (!isValidBasisToken(value)) return [];
      if (!value.includes('calc') && isNegativeLengthOrPercentString(value)) return [];
    }
    if (prop === 'border-left-width' || prop === 'border-right-width' || prop === 'border-top-width' || prop === 'border-bottom-width') {
      if (!isValidBorderWidthToken(value)) return [];
    }
    return [{ prop, value, important }];
  }

  // 4) Shorthand expansion via dedicated expanders, then enforce the completeness invariant.
  const res = [];
  const emit = (p, v) => {
    if (typeof p !== 'string' || !p.startsWith('--')) res.push({ prop: p, value: String(v), important });
  };

  if (prop === 'flex') {
    const expanded = expandFlexShorthandValue(value);
    if (expanded) for (const [ep, ev] of expanded) emit(ep, ev);
  } else if (prop === 'flex-flow') {
    expandFlexFlowShorthand(value, important, (p, v) => emit(p, v));
  } else if (prop === 'grid-template') {
    expandGridTemplateShorthand(value, important, (p, v) => emit(p, v));
  } else if (prop === 'grid-column' || prop === 'grid-row') {
    expandGridLineShorthand(value, prop, important, (p, v) => emit(p, v));
  } else if (prop === 'grid-area') {
    expandGridAreaShorthand(value, important, (p, v) => emit(p, v));
  } else if (prop === 'place-self' || prop === 'place-items') {
    expandPlaceShorthand(value, prop, important, (p, v) => emit(p, v));
  } else if (prop === 'padding' || prop === 'margin') {
    const t = splitWhitespaceTopLevel(value);
    const kws = new Set(['auto']);
    if (t.length >= 1 && t.length <= 4 && t.every((tok) => isValidLengthOrPercentOrKeywordValue(tok, kws, prop === 'margin'))) {
      const top = t[0];
      const right = t.length > 1 ? t[1] : t[0];
      const bottom = t.length > 2 ? t[2] : t[0];
      const left = t.length > 3 ? t[3] : right;
      emit(`${prop}-top`, top);
      emit(`${prop}-right`, right);
      emit(`${prop}-bottom`, bottom);
      emit(`${prop}-left`, left);
    }
  } else if (prop === 'border-width') {
    const t = splitWhitespaceTopLevel(value);
    if (t.length >= 1 && t.length <= 4 && t.every((tok) => isValidBorderWidthToken(tok))) {
      const top = t[0];
      const right = t.length > 1 ? t[1] : t[0];
      const bottom = t.length > 2 ? t[2] : t[0];
      const left = t.length > 3 ? t[3] : right;
      emit('border-top-width', top);
      emit('border-right-width', right);
      emit('border-bottom-width', bottom);
      emit('border-left-width', left);
    }
  } else {
    // border, border-left/right/top/bottom, border-style, grid-template-areas self-map, inset/gap/place-content/etc.
    // Use expandShorthands for known ones, or handle generic single-value self-map shorthands directly.
    const expanded = expandShorthands([{ prop, value, important }]);
    for (const e of expanded) emit(e.prop, e.value);
  }

  // 5) INTEGRITY INVARIANT (cannot be bypassed):
  // - Determine which child longhands this shorthand actually controls in the modeled longhand space
  //   (children not in MODELED_LONGHAND_PROPS are handled by unmodeled-property rejection, and here we also ensure
  //    for border shorthands that border-color doesn't spuriously block if expander emitted color 'unproven').
  // - For each controlled child: if the shorthand produced NO entry for it, push { prop: child, value: 'unproven' }.
  // - Special rule: syntactically INVALID shorthand for a property whose grammar rejects var-less garbage is dropped by
  //   browsers (e.g. flex:0 0 150, padding:1px 2px 3px 4px 5px). Distinguish invalid grammar (drop OK) from partial emission
  //   (must fill unproven). To be maximally safe (宁漏勿错): only pure syntax-invalid simple-token cases where browser provably
  //   drops the whole declaration are allowed to return []; for EVERYTHING else (var/inherit already handled above, or partial
  //   output), any missing child gets 'unproven'.
  const producedByProp = new Set(res.map((r) => r.prop));
  const missing = [];
  for (const child of children) {
    // Only fill modeled children or non-decorative relevant children into the candidate stream.
    if (!MODELED_LONGHAND_PROPS.has(child)) continue;
    if (!producedByProp.has(child)) missing.push(child);
  }
  for (const m of missing) {
    res.push({ prop: m, value: 'unproven', important });
  }

  // If shorthand emitted 0 longhand items overall AND it is a shorthand in SHORTHAND_PROPS:
  // For provably syntax-invalid shorthand values browsers drop the whole declaration (tested by existing negative tests
  // such as `flex: 0 0 150`); keep returning [] ONLY in that narrow case where all tokens are static literals (no var/inherit),
  // and for anything else return unproven on all children.
  if (res.length === 0 && SHORTHAND_PROPS.has(prop)) {
    // Return all 'unproven' by default, EXCEPT for narrow provably-invalid literal syntax that existing CSS tests require
    // to behave as browser-dropped declarations (flex:0 0 150, invalid padding token count, invalid flex-flow keywords).
    const isProvablyInvalidLiteralShorthand = isDefinitelyInvalidLiteralShorthand(prop, value);
    if (isProvablyInvalidLiteralShorthand) return [];
    return children.filter((c) => MODELED_LONGHAND_PROPS.has(c)).map((c) => ({ prop: c, value: 'unproven', important }));
  }
  return res;
}

function isDefinitelyInvalidLiteralShorthand(prop, value) {
  const v = normVal(value);
  if (!v || hasVarOrEnv(v) || GLOBAL_KEYWORDS.has(v)) return false;
  if (prop === "flex") {
    const tokens = splitWhitespaceTopLevel(v);
    // Invalid bare unitless non-zero length in basis slot or non-numeric factor:
    for (let i = 0; i < tokens.length; i += 1) {
      const t = tokens[i];
      if (NUM_RE.test(t)) continue; // numbers are flex factors here (valid syntax); flex: 0 0 150 has 3 numbers which is invalid:
    }
    if (tokens.length === 3 && tokens.every((t) => NUM_RE.test(t))) return true;
    if (tokens.length === 1 && /^[a-z-]+$/.test(v) && !["none", "auto", "content", "max-content", "min-content", "fit-content"].includes(v)) return true;
    return false;
  }
  if (prop === "padding" || prop === "margin") {
    const t = splitWhitespaceTopLevel(v);
    if (t.length < 1 || t.length > 4) return true;
    return t.some((tok) => NUM_RE.test(tok) && Number(tok) !== 0);
  }
  if (prop === "flex-flow") {
    const dirs = new Set(["row", "row-reverse", "column", "column-reverse"]);
    const wraps = new Set(["nowrap", "wrap", "wrap-reverse"]);
    const t = splitWhitespaceTopLevel(v);
    return t.length >= 1 && t.every((tok) => /^[a-z-]+$/.test(tok) && !dirs.has(tok) && !wraps.has(tok));
  }
  return false;
}

// Collect all candidate declarations (longhands expanded in true order) plus unmodeled property candidates
// from one declaration source so cascade competition between longhands, shorthands, and unmodeled properties
// is modeled faithfully (never silently dropping an unmodeled shorthand/property and reviving old longhands).
function collectCascadeItemsFromSource(input) {
  const rawList = collectRawDeclarations(input);
  const longhands = [];
  const unmodeled = [];
  for (const entry of rawList) {
    if (entry.prop.startsWith('--')) continue; // custom prop definitions inert unless referenced via var(), which is rejected
    if (KNOWN_HANDLED_PROPERTIES.has(entry.prop)) {
      for (const lh of expandSingleRawDeclToLonghands(entry)) longhands.push(lh);
      continue;
    }
    if (SAFE_DECORATIVE_PROPS.has(entry.prop)) continue;
    // Unmodeled property (inline-size, zoom, inset, border-color shorthand, background shorthand, transform-* etc.):
    // push to unmodeled candidates with value/order/important so cascade can see it.
    unmodeled.push({ prop: entry.prop, value: entry.value, important: entry.important });
  }
  return { longhands, unmodeled };
}

export function parseDeclarations(input) {
  const { longhands } = collectCascadeItemsFromSource(input);
  return longhands;
}

function classifyLength(raw, defaultValue) {
  const v = raw === undefined || raw === '' ? defaultValue : normVal(raw);
  if (v === 'initial' || v === 'unset' || v === 'revert' || v === 'revert-layer') return { kind: 'keyword', value: defaultValue, raw: v };
  if (/(?:var|env|calc|min|max|clamp)\s*\(/i.test(v)) return { kind: 'unresolved', value: v, raw: v };
  if (v.endsWith('%')) {
    const body = v.slice(0, -1);
    const num = Number(body);
    return NUM_RE.test(body) && Number.isFinite(num) ? { kind: 'percent', value: num, raw: v } : { kind: 'unknown', value: v, raw: v };
  }
  if (INTRINSIC_WIDTH_KEYWORDS.has(v)) return { kind: 'keyword', value: v, raw: v };
  if (v === 'none') return { kind: 'none', value: v, raw: v };
  if (NON_PX_UNIT_RE.test(v)) return { kind: 'non-px', value: v, raw: v };
  if (v === 'inherit') return { kind: 'keyword', value: 'inherit', raw: v };
  const px = parsePxStrict(v);
  if (px !== null) return { kind: 'px', value: px, raw: v };
  return { kind: 'unknown', value: v, raw: v };
}

function maxSpecificityList(chains) {
  let best = [0, 0, 0];
  if (!Array.isArray(chains)) return best;
  for (const chain of chains) {
    const s = chainSpecificity(chain);
    if (s[0] > best[0] || (s[0] === best[0] && (s[1] > best[1] || (s[1] === best[1] && s[2] > best[2])))) best = s;
  }
  return best;
}

function compoundSpecificity(comp) {
  let a = 0;
  let b = 0;
  let c = 0;
  if (comp.id) a += 1;
  b += comp.classes.length + comp.attributes.length;
  if (comp.tag && comp.tag !== '*') c += 1;
  c += comp.pseudoElements.length;
  for (const p of comp.pseudoClasses || []) {
    const name = p.name;
    if (name === 'where') continue; // :where() and its arguments contribute zero specificity
    if (name === 'is' || name === 'not' || name === 'has') {
      // Pseudo-class itself does NOT count; specificity is max of argument selector list.
      const s = maxSpecificityList(p.selectors);
      a += s[0]; b += s[1]; c += s[2];
      continue;
    }
    b += 1; // ordinary pseudo-class (:hover, :nth-child(...), etc.)
  }
  return [a, b, c];
}

function chainSpecificity(chain) {
  const out = [0, 0, 0];
  for (let i = 0; i < chain.length; i += 2) {
    const s = compoundSpecificity(chain[i]);
    out[0] += s[0]; out[1] += s[1]; out[2] += s[2];
  }
  return out;
}

function compareCand(a, b) {
  if (a.important !== b.important) return a.important ? 1 : -1;
  if (a.layer !== b.layer) {
    const rank = (l) => (l === 'inline' ? 3 : l === 'computed' ? 2 : 1);
    const ra = rank(a.layer);
    const rb = rank(b.layer);
    if (ra !== rb) return ra - rb;
  }
  for (let i = 0; i < 3; i += 1) {
    if (a.specificity[i] !== b.specificity[i]) return a.specificity[i] - b.specificity[i];
  }
  return a.order - b.order;
}

// Only static, tree-structure pseudo-classes (plus functional combinators over static selectors) are allowed
// in width-affecting rules. EVERY other pseudo-class (hover/active/focus/checked/visited/enabled/disabled/target/
// fullscreen/open/modal/popover-open/empty/first-line/etc. or unknown) is a runtime/text-state pseudo-class.
const STATIC_STRUCTURAL_PSEUDOS = new Set([
  'root', 'first-child', 'last-child', 'only-child', 'nth-child', 'nth-last-child',
  'first-of-type', 'last-of-type', 'only-of-type',
]);

function collectRuntimePseudoNamesFromChain(chain, found) {
  for (let i = 0; i < chain.length; i += 2) {
    const comp = chain[i];
    for (const pe of comp.pseudoElements || []) {
      // Pseudo-elements on the SUBJECT compound mean the rule targets a pseudo-element box, not this element.
      // Pseudo-elements on non-subject compounds are rejected by selector-ast parser anyway.
      found.pseudoElements.push(String(pe).toLowerCase());
    }
    for (const p of comp.pseudoClasses || []) {
      const name = p.name;
      if (name === 'where' || name === 'is' || name === 'not') {
        if (Array.isArray(p.selectors)) {
          for (const subChain of p.selectors) collectRuntimePseudoNamesFromChain(subChain, found);
        }
        continue;
      }
      if (!STATIC_STRUCTURAL_PSEUDOS.has(name)) {
        if (!found.runtimePseudoClasses.includes(name)) found.runtimePseudoClasses.push(name);
      }
    }
  }
}

function parseSingleBranchSelector(branch) {
  try {
    const ast = parseSelector(branch);
    const compiled = compileSelectorList(branch, { collectErrors: true });
    const chainAst = ast.selectors && ast.selectors.length === 1 ? ast.selectors[0] : null;
    const cond = compiled.conditions && compiled.conditions.length === 1 ? compiled.conditions[0] : null;
    if (!chainAst || !cond) {
      return { ok: false, error: 'selector branch did not compile to exactly one plain element condition', unsupportedFeature: compiled.unsupported && compiled.unsupported[0] && compiled.unsupported[0].feature };
    }
    const subjectComp = chainAst[chainAst.length - 1];
    if (subjectComp.pseudoElements && subjectComp.pseudoElements.length > 0) {
      return { ok: true, pseudoElementOnly: true };
    }
    const pseudoScan = { runtimePseudoClasses: [], pseudoElements: [] };
    collectRuntimePseudoNamesFromChain(chainAst, pseudoScan);
    if (pseudoScan.runtimePseudoClasses.length > 0) {
      return {
        ok: true,
        runtimePseudoClasses: pseudoScan.runtimePseudoClasses,
        hasRuntimePseudoClass: true,
        chainAst,
        specificity: chainSpecificity(chainAst),
      };
    }
    if (cond.targetPseudo !== null || (cond.pseudoElements && cond.pseudoElements.length > 0)) {
      return { ok: true, pseudoElementOnly: true };
    }
    return { ok: true, cond, chainAst, specificity: chainSpecificity(chainAst), hasRuntimePseudoClass: false };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}

export function parseStylesheetText(cssText) {
  const clean = stripComments(String(cssText || '').replace(/\r\n?/g, '\n'));
  const rules = [];
  let nonFlat = false;
  let pos = 0;
  const skipWs = (i) => {
    while (i < clean.length && /\s/.test(clean[i])) i += 1;
    return i;
  };
  while (pos < clean.length) {
    pos = skipWs(pos);
    if (pos >= clean.length) break;
    if (clean[pos] === '@') {
      nonFlat = true;
      let i = pos;
      let depth = 0;
      let quote = '';
      while (i < clean.length) {
        const ch = clean[i];
        if (quote) {
          if (ch === '\\') i += 1;
          else if (ch === quote) quote = '';
          i += 1;
          continue;
        }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '{') { depth += 1; break; }
        else if (ch === ';' && depth === 0) break;
        i += 1;
      }
      if (clean[i] === '{') {
        let d = 1;
        i += 1;
        while (i < clean.length && d > 0) {
          if (clean[i] === '{') d += 1;
          else if (clean[i] === '}') d -= 1;
          i += 1;
        }
        pos = i;
      } else {
        pos = i + 1;
      }
      continue;
    }
    const open = clean.indexOf('{', pos);
    if (open === -1) break;
    const selector = clean.slice(pos, open).trim();
    let d = 1;
    let i = open + 1;
    while (i < clean.length && d > 0) {
      if (clean[i] === '{') d += 1;
      else if (clean[i] === '}') d -= 1;
      i += 1;
    }
    const body = clean.slice(open + 1, d === 0 ? i - 1 : i);
    if (selector) rules.push({ selector, declarations: body });
    pos = i;
  }
  return { rules, nonFlat };
}

function hasWidthRelevantDeclarations(declSource) {
  const { longhands, unmodeled } = collectCascadeItemsFromSource(declSource);
  for (const d of longhands) {
    if (d.prop === 'all' || WIDTH_RELEVANT_PROPS.has(d.prop)) return true;
  }
  return unmodeled.length > 0;
}

function normalizeRuleList(ctx, opts) {
  const entries = [];
  let nonFlat = false;
  let sawStyleSheet = false;
  const sources = [];
  const pushSource = (src) => {
    if (src === undefined || src === null) return;
    sources.push(src);
  };
  pushSource(ctx.rules);
  pushSource(ctx.styleRules);
  if (ctx.styleSheet != null) {
    sawStyleSheet = true;
    if (Array.isArray(ctx.styleSheet)) pushSource(ctx.styleSheet);
    else if (isPlainObj(ctx.styleSheet) && Array.isArray(ctx.styleSheet.rules)) pushSource(ctx.styleSheet.rules);
    else nonFlat = true;
  }
  if (ctx.stylesheet != null) {
    sawStyleSheet = true;
    if (Array.isArray(ctx.stylesheet)) pushSource(ctx.stylesheet);
    else if (isPlainObj(ctx.stylesheet) && Array.isArray(ctx.stylesheet.rules)) pushSource(ctx.stylesheet.rules);
    else nonFlat = true;
  }
  if (Array.isArray(ctx.stylesheets)) {
    for (const sh of ctx.stylesheets) {
      sawStyleSheet = true;
      if (Array.isArray(sh)) pushSource(sh);
      else if (isPlainObj(sh) && Array.isArray(sh.rules)) pushSource(sh.rules);
      else nonFlat = true;
    }
  }
  if (typeof ctx.cssText === 'string' && ctx.cssText.trim()) pushSource(ctx.cssText);
  if (typeof ctx.css === 'string' && ctx.css.trim()) pushSource(ctx.css);
  pushSource(opts.rules);
  pushSource(opts.styleRules);
  if (typeof opts.cssText === 'string' && opts.cssText.trim()) pushSource(opts.cssText);

  let order = 0;
  for (const src of sources) {
    if (typeof src === 'string') {
      const parsed = parseStylesheetText(src);
      if (parsed.nonFlat) nonFlat = true;
      for (const r of parsed.rules) entries.push({ ...r, _order: order++ });
    } else if (Array.isArray(src)) {
      for (const r of src) {
        if (!isPlainObj(r)) { nonFlat = true; continue; }
        if ((r.type !== undefined && r.type !== 1 && r.type !== 'style') || r.atRule || r.media || r.supports || r.container || r.conditionText || r.layer) {
          nonFlat = true;
          continue;
        }
        entries.push({ ...r, _order: order++ });
      }
    } else if (isPlainObj(src)) {
      if (src.selector !== undefined || src.selectorText !== undefined) {
        entries.push({ ...src, _order: order++ });
      } else {
        for (const [sel, decls] of Object.entries(src)) {
          entries.push({ selector: sel, declarations: decls, _order: order++ });
        }
      }
    }
  }

  const branchCache = new Map();
  const flatRules = [];
  const unprovenWidthRules = [];
  const runtimePseudoWidthRules = [];
  const unmodeledDeclRules = [];
  const allShorthandRules = [];

  for (const r of entries) {
    const selRaw = r.selector !== undefined ? r.selector : r.selectorText;
    if (selRaw === undefined || selRaw === null) continue;
    const selText = String(selRaw).trim();
    if (!selText) continue;
    const declSource = r.declarations !== undefined ? r.declarations : (r.style !== undefined ? r.style : (r.cssText !== undefined ? r.cssText : null));
    if (declSource == null) continue;
    const affectsWidth = hasWidthRelevantDeclarations(declSource);

    // Scan raw declaration block for `all` shorthand or unmodeled properties in width-bearing rules:
    const items = collectCascadeItemsFromSource(declSource);
    const hasAll = items.longhands.some((d) => d.prop === 'all') || collectRawDeclarations(declSource).some((d) => d.prop === 'all');
    const unmodeledProps = items.unmodeled.map((u) => `${u.prop}:${u.value}`);

    for (const branch of splitSelectorListText(selText)) {
      if (!branch) continue;
      if (!branchCache.has(branch)) branchCache.set(branch, parseSingleBranchSelector(branch));
      const parsed = branchCache.get(branch);
      if (parsed.pseudoElementOnly) {
        continue; // pseudo-element box rules do not style host element box width
      }
      if (!parsed.ok) {
        if (affectsWidth) unprovenWidthRules.push(`${branch} (${parsed.error})`);
        continue;
      }
      if (affectsWidth && hasAll) {
        allShorthandRules.push(`${branch} (all shorthand)`);
      }
      if (affectsWidth && unmodeledProps.length > 0) {
        unmodeledDeclRules.push(`${branch} -> ${unmodeledProps.slice(0, 4).join(', ')}`);
      }
      if (parsed.hasRuntimePseudoClass && affectsWidth) {
        runtimePseudoWidthRules.push(`${branch} (runtime pseudo-class(es): ${parsed.runtimePseudoClasses.join(', ')})`);
      }
      flatRules.push({
        branchSelector: branch,
        declSource,
        order: r._order,
        parsed,
        affectsWidth,
      });
    }
  }

  return {
    flatRules,
    nonFlat: nonFlat && opts.allowNonFlatCss !== true,
    sawStyleSheet: sawStyleSheet || entries.length > 0 || sources.length > 0,
    unprovenWidthRules,
    runtimePseudoWidthRules,
    unmodeledDeclRules,
    allShorthandRules,
  };
}

function readNodeStringsPool(ctx, slot) {
  const raw = ctx && ctx.strings !== undefined ? ctx.strings
    : (slot && slot.strings !== undefined ? slot.strings : null);
  if (!raw) return null;
  if (Array.isArray(raw)) return raw;
  return null;
}

function tagOfNode(node, stringsPool) {
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node) || ArrayBuffer.isView(node)) {
    if (stringsPool && node[1] !== undefined && stringsPool[node[1]] !== undefined) return String(stringsPool[node[1]]).toLowerCase();
    return '';
  }
  let raw;
  if (node.tag !== undefined) raw = node.tag;
  else if (node.tagName !== undefined) raw = node.tagName;
  else if (node.nodeName !== undefined) raw = node.nodeName;
  else if (node.tagStrIdx !== undefined && stringsPool && stringsPool[node.tagStrIdx] !== undefined) raw = stringsPool[node.tagStrIdx];
  if (raw === undefined || raw === null) return '';
  const s = String(raw).toLowerCase().trim();
  if (s === '#text' || s === '#document' || s === '#comment') return '';
  return s;
}

function uaDefaultDisplayForTag(tag) {
  if (!tag) return 'inline';
  if (UA_BLOCK_TAGS.has(tag)) return 'block';
  if (Object.prototype.hasOwnProperty.call(UA_SPECIAL_DISPLAY, tag)) return UA_SPECIAL_DISPLAY[tag];
  return 'inline';
}

function pushUniqueString(arr, v) {
  if (v === undefined || v === null) return;
  if (typeof v !== 'string') return;
  if (!arr.includes(v)) arr.push(v);
}

// Collect distinct class attribute values from all input fields.
// Real DOM has a SINGLE class attribute string; conflicting field values cannot be unioned.
// An explicit '' or '   ' IS a provided class attribute (present in DOM with empty/whitespace value), NOT a missing field.
function collectClassSources(node, stringsPool) {
  const sources = [];
  const add = (raw) => {
    if (raw === undefined || raw === null) return;
    if (Array.isArray(raw)) {
      const joined = raw.map((x) => (x === undefined || x === null ? '' : String(x))).join(' ');
      pushUniqueString(sources, joined);
      return;
    }
    if (raw instanceof Set) {
      const joined = Array.from(raw).map(String).join(' ');
      pushUniqueString(sources, joined);
      return;
    }
    if (typeof raw === 'string') pushUniqueString(sources, raw);
  };
  // Order of priority for authoritative string: staticClasses first (SEC_NODES binary truth), then attrs.class, attributes.class, className/classes:
  if (isPlainObj(node)) {
    add(node.staticClasses);
    if (node.attrs) add(node.attrs.class);
    if (node.attributes) add(node.attributes.class);
    add(node.className);
    add(node.staticClassList);
    add(node.classes);
    if (node.staticClassListStrIdx !== undefined && stringsPool && stringsPool[node.staticClassListStrIdx] !== undefined) add(stringsPool[node.staticClassListStrIdx]);
  } else if (Array.isArray(node) && stringsPool && stringsPool[node[2]] !== undefined) {
    add(stringsPool[node[2]]);
  }
  return sources;
}

function normalizeClasses(node, stringsPool) {
  return resolveClassInfo(node, stringsPool).classes;
}

function normalizeClassAttr(str) {
  return String(str).trim().replace(/\s+/g, ' ');
}

function hasRawStringClassSource(node, stringsPool) {
  if (Array.isArray(node)) return Boolean(stringsPool && typeof stringsPool[node[2]] === 'string');
  if (!node || typeof node !== 'object') return false;
  const candidates = [node.staticClasses, node.className, node.staticClassList, node.classes];
  if (isPlainObj(node.attrs)) candidates.push(node.attrs.class);
  if (isPlainObj(node.attributes)) candidates.push(node.attributes.class);
  if (node.staticClassListStrIdx !== undefined && stringsPool) candidates.push(stringsPool[node.staticClassListStrIdx]);
  return candidates.some((v) => typeof v === 'string');
}

function resolveClassInfo(node, stringsPool) {
  const sources = collectClassSources(node, stringsPool);
  if (sources.length === 0) return { attrString: undefined, classes: [], conflict: false, sources, syntheticString: false };
  const normSources = sources.map(normalizeClassAttr);
  const firstNorm = normSources[0];
  const conflict = normSources.some((s) => s !== firstNorm);
  const authoritative = firstNorm;
  const classes = authoritative.split(' ').filter(Boolean);
  const syntheticString = !hasRawStringClassSource(node, stringsPool);
  return { attrString: authoritative, classes, conflict, sources: normSources, syntheticString };
}

// Strip CSS comments with a quote-aware state machine so comment markers inside strings ('a/*b') are preserved.
function stripCssCommentsLossless(text) {
  const s = String(text);
  let out = '';
  let quote = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < s.length) { out += s[i + 1]; i += 1; }
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; out += ch; continue; }
    if (ch === '/' && s[i + 1] === '*') {
      i += 2;
      while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i += 1;
      i += 1; // skip '*' and '*/' (loop i++ skips closing '/')
      out += ' '; // replace comment with one space so adjacent tokens don't merge
      continue;
    }
    out += ch;
  }
  return out;
}

// Lossless declaration-sequence normalization for multi-source style equivalence comparison:
// - Keeps EVERY declaration (decorations, custom properties, all, unknowns, duplicates — NOTHING dropped);
// - Preserves ORIGINAL declaration order (NO sort — order decides duplicate-property winners in CSS cascade);
// - Only does: strip comments, split top-level ';', trim, lowercase non-custom property names, collapse outer whitespace in values.
function normalizeLosslessDeclarationText(src) {
  if (src == null) return [];
  if (isPlainObj(src)) {
    // Object form declaration map: preserve key insertion order, normalize each entry:
    const items = [];
    for (const [k, rawV] of Object.entries(src)) {
      if (rawV === undefined || rawV === null) continue;
      const propRaw = k.trim();
      const prop = propRaw.startsWith('--') ? propRaw : propRaw.toLowerCase();
      let valStr = String(isPlainObj(rawV) && rawV.value !== undefined ? rawV.value : rawV).trim().replace(/\s+/g, ' ');
      const imp = isPlainObj(rawV) && rawV.important === true;
      if (imp && !/!\s*important\s*$/i.test(valStr)) valStr += '!important';
      items.push(prop + ':' + valStr);
    }
    return items;
  }
  const clean = stripCssCommentsLossless(String(src));
  // Split top-level ';' respecting parentheses and quotes:
  const parts = [];
  let cur = '';
  let depth = 0;
  let quote = '';
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < clean.length) { cur += clean[i + 1]; i += 1; }
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ';' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur);

  const items = [];
  for (const p of parts) {
    const trimmed = p.trim();
    if (!trimmed) continue;
    // Find first ':' outside quotes/parens:
    let colon = -1;
    let d = 0;
    let q = '';
    for (let i = 0; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (q) { if (ch === '\\') i += 1; else if (ch === q) q = ''; continue; }
      if (ch === '"' || ch === "'") { q = ch; continue; }
      if (ch === '(') d += 1;
      else if (ch === ')') d = Math.max(0, d - 1);
      else if (ch === ':' && d === 0) { colon = i; break; }
    }
    if (colon <= 0) { items.push(trimmed); continue; } // malformed fragment preserved verbatim (never silently dropped)
    const propRaw = trimmed.slice(0, colon).trim();
    const prop = propRaw.startsWith('--') ? propRaw : propRaw.toLowerCase();
    const val = trimmed.slice(colon + 1).trim().replace(/\s+/g, ' ');
    items.push(prop + ':' + val);
  }
  return items;
}

// List of child longhand names affected by a single declaration string 'prop:value' (for order-sensitivity analysis only).
function longhandsTargetedByDeclItem(item) {
  const colon = item.indexOf(':');
  if (colon <= 0) return null;
  const prop = item.slice(0, colon).trim();
  if (prop === 'all' || prop === 'flex' || prop === 'border') {
    const map = SHORTHAND_CHILDREN_MAP[prop];
    if (map) return map.slice();
    return null; // complex global reset or unknown -> require strict sequence equality
  }
  if (SHORTHAND_CHILDREN_MAP[prop]) {
    const mapped = SHORTHAND_CHILDREN_MAP[prop].filter((c) => c.indexOf('-color') === -1 || prop === 'border-color');
    // filter out border-color sub-props for width-only shorthands except border-color itself:
    return SHORTHAND_CHILDREN_MAP[prop].slice();
  }
  return [prop];
}

function isOrderInsensitivePairOfLists(arrA, arrB) {
  const seenA = new Set();
  const seenB = new Set();
  for (const item of arrA) {
    const targets = longhandsTargetedByDeclItem(item);
    if (!targets) return false;
    for (const t of targets) {
      if (seenA.has(t)) return false; // duplicate target longhand -> cascade order matters, must compare ordered!
      seenA.add(t);
    }
  }
  for (const item of arrB) {
    const targets = longhandsTargetedByDeclItem(item);
    if (!targets) return false;
    for (const t of targets) {
      if (seenB.has(t)) return false;
      seenB.add(t);
    }
  }
  return true;
}

function losslessStyleArraysEquivalent(arrA, arrB) {
  if (arrA.length !== arrB.length) return false;
  // 1) Exact ordered sequence match is always equivalent:
  let sameOrdered = true;
  for (let i = 0; i < arrA.length; i += 1) {
    if (arrA[i] !== arrB[i]) { sameOrdered = false; break; }
  }
  if (sameOrdered) return true;
  // 2) If neither sequence overwrites the SAME longhand twice (disjoint longhand targets), declaration order
  //    is commutative in CSS cascade — multiset comparison is lossless here. Otherwise require exact order.
  if (!isOrderInsensitivePairOfLists(arrA, arrB)) return false;
  const sortedA = arrA.slice().sort();
  const sortedB = arrB.slice().sort();
  for (let i = 0; i < sortedA.length; i += 1) if (sortedA[i] !== sortedB[i]) return false;
  return true;
}

function resolveInlineStyleInfo(node) {
  const rawSources = [];
  if (!node || typeof node !== 'object') return { conflict: false, singleSource: null, sources: rawSources, normalizedItems: null, normalizedStyleText: '', attrPresent: false };
  const push = (v) => {
    if (v === undefined || v === null) return;
    if (typeof v !== 'string' && !(isPlainObj(v))) return;
    if (isPlainObj(v) && Object.keys(v).length === 0) return;
    rawSources.push(v);
  };
  push(node.style);
  push(node.inlineStyle);
  push(node.cssText);
  if (isPlainObj(node.attrs)) push(node.attrs.style);
  if (isPlainObj(node.attributes)) push(node.attributes.style);
  if (rawSources.length === 0) return { conflict: false, singleSource: null, sources: [], normalizedItems: null, normalizedStyleText: '', attrPresent: false };
  const normArrays = rawSources.map(normalizeLosslessDeclarationText);
  const firstArr = normArrays[0];
  let conflict = false;
  for (let i = 1; i < normArrays.length; i += 1) {
    if (!losslessStyleArraysEquivalent(firstArr, normArrays[i])) { conflict = true; break; }
  }
  return {
    conflict,
    singleSource: rawSources[0],
    sources: rawSources,
    normalizedItems: firstArr,
    normalizedStyleText: firstArr.join('; '),
    attrPresent: true,
  };
}
function resolveDirInfo(node) {
  const vals = [];
  const rawStrs = [];
  const pushRaw = (raw) => {
    if (raw === undefined || raw === null || typeof raw === 'object') return;
    const rs = String(raw);
    if (!rawStrs.includes(rs)) rawStrs.push(rs);
    const v = rs.trim().toLowerCase();
    if (!vals.includes(v)) vals.push(v);
  };
  if (!node || typeof node !== 'object') return { value: undefined, conflict: false, sources: vals, attrPresent: false, rawSources: rawStrs };
  pushRaw(node.dir);
  if (isPlainObj(node.attrs)) pushRaw(node.attrs.dir);
  if (isPlainObj(node.attributes)) pushRaw(node.attributes.dir);
  const conflict = vals.length > 1;
  return { value: vals.length > 0 ? vals[0] : undefined, conflict, sources: vals, attrPresent: vals.length > 0, rawSources: rawStrs };
}

function resolveIdInfo(node) {
  const rawStrs = [];
  if (!node || typeof node !== 'object' || Array.isArray(node)) return { value: undefined, conflict: false, sources: [], attrPresent: false, rawSources: rawStrs };
  const add = (raw) => {
    if (raw === undefined || raw === null) return;
    if (typeof raw === 'object') return;
    const rs = String(raw);
    if (!rawStrs.includes(rs)) rawStrs.push(rs);
  };
  add(node.id);
  if (isPlainObj(node.attrs)) add(node.attrs.id);
  if (isPlainObj(node.attributes)) add(node.attributes.id);
  return { value: rawStrs.length > 0 ? rawStrs[0] : undefined, conflict: rawStrs.length > 1, sources: rawStrs.slice(), attrPresent: rawStrs.length > 0, rawSources: rawStrs.slice() };
}

function hasAnyNodeSourceConflict(node, stringsPool) {
  if (!node || typeof node !== 'object') return false;
  const cls = resolveClassInfo(node, stringsPool);
  const sty = resolveInlineStyleInfo(node);
  const id = resolveIdInfo(node);
  const dir = resolveDirInfo(node);
  return Boolean(cls.conflict || sty.conflict || id.conflict || dir.conflict);
}

function normalizeAttrs(node, stringsPool) {
  const out = {};
  if (node && isPlainObj(node.attributes)) {
    for (const [k, v] of Object.entries(node.attributes)) {
      if (v !== undefined && v !== null && typeof v !== 'object') out[k] = String(v);
    }
  }
  if (node && isPlainObj(node.attrs)) {
    for (const [k, v] of Object.entries(node.attrs)) {
      if (v !== undefined && v !== null && typeof v !== 'object') out[k] = String(v);
    }
  }
  const idInfo = resolveIdInfo(node);
  if (idInfo.attrPresent && idInfo.value !== undefined) out.id = idInfo.value;
  else delete out.id;

  const clsInfo = resolveClassInfo(node, stringsPool);
  if (clsInfo.attrString !== undefined) out.class = clsInfo.attrString;
  else delete out.class;

  const dirInfo = resolveDirInfo(node);
  if (dirInfo.attrPresent && dirInfo.value !== undefined) out.dir = dirInfo.value;
  else delete out.dir;

  const styInfo = resolveInlineStyleInfo(node);
  if (!styInfo.conflict && styInfo.attrPresent) {
    // Attribute selector matching and equivalence check MUST see the exact same normalized string (including ''):
    out.style = styInfo.normalizedStyleText;
  } else {
    delete out.style;
  }

  return out;
}

function readParentIdxFromFields(obj, nodeCount) {
  if (!obj || typeof obj !== 'object') return null;
  let p;
  if (obj.parentLocalIndex !== undefined) p = obj.parentLocalIndex;
  else if (obj.parentIndex !== undefined) p = obj.parentIndex;
  else if (obj.parentLocalIdx !== undefined) p = obj.parentLocalIdx;
  else if (typeof obj.parent === 'number' || obj.parent === null) p = obj.parent;
  else if (Array.isArray(obj) || ArrayBuffer.isView(obj)) p = obj[0];
  else return null;
  if (p === null || p === undefined || p === -1 || p === 0xffffffff) return null;
  if (typeof p === 'string' && /^\d+$/.test(p)) p = Number(p);
  return typeof p === 'number' && Number.isInteger(p) && p >= 0 && p < nodeCount ? p : null;
}

function prepareNodesModel(ctx, slot) {
  const rawNodes = Array.isArray(ctx.nodes) ? ctx.nodes
    : (Array.isArray(ctx.elements) ? ctx.elements : (Array.isArray(slot && slot.nodes) ? slot.nodes : null));
  const stringsPool = readNodeStringsPool(ctx, slot);

  if (!rawNodes) {
    return { hasNodes: false, flat: [], parentIdx: [], childrenOfParent: new Map(), rawIndexOf: new Map(), stringsPool, docRootIndices: new Set(), knowsExternalHostContext: false };
  }

  const flat = [];
  const parentIdx = [];
  const rawIndexOf = new Map();
  let hasNestedObjectChildren = false;
  for (const n of rawNodes) {
    if (isPlainObj(n) && Array.isArray(n.children) && n.children.some((c) => c && typeof c === 'object')) {
      hasNestedObjectChildren = true;
      break;
    }
  }

  if (hasNestedObjectChildren) {
    // Flatten nested `children: [childObj, ...]` tree into parentLocalIndex-linked records (preorder).
    const visit = (nodeObj, parentFlatIdx) => {
      const idx = flat.length;
      flat.push(nodeObj);
      parentIdx.push(parentFlatIdx);
      if (nodeObj && typeof nodeObj === 'object') rawIndexOf.set(nodeObj, idx);
      if (isPlainObj(nodeObj) && Array.isArray(nodeObj.children)) {
        for (const ch of nodeObj.children) {
          if (ch && typeof ch === 'object') visit(ch, idx);
        }
      }
    };
    for (const root of rawNodes) {
      if (root && typeof root === 'object') visit(root, null);
    }
  } else {
    for (let i = 0; i < rawNodes.length; i += 1) {
      flat.push(rawNodes[i]);
      parentIdx.push(readParentIdxFromFields(rawNodes[i], rawNodes.length));
      if (rawNodes[i] && typeof rawNodes[i] === 'object') rawIndexOf.set(rawNodes[i], i);
    }
    // Supplement missing parentLocalIndex from numeric `children: [idx, ...]` arrays if present.
    for (let i = 0; i < flat.length; i += 1) {
      const n = flat[i];
      if (isPlainObj(n) && Array.isArray(n.children)) {
        for (const chIdx of n.children) {
          if (typeof chIdx === 'number' && Number.isInteger(chIdx) && chIdx >= 0 && chIdx < flat.length && parentIdx[chIdx] === null) {
            parentIdx[chIdx] = i;
          }
        }
      }
    }
  }

  const childrenOfParent = new Map();
  for (let i = 0; i < flat.length; i += 1) {
    let p = parentIdx[i];
    if (p !== null && (p === i || p < 0 || p >= flat.length)) { parentIdx[i] = null; p = null; }
    if (!childrenOfParent.has(p)) childrenOfParent.set(p, []);
    childrenOfParent.get(p).push(i);
  }

  const docRootIndices = new Set();
  for (let i = 0; i < flat.length; i += 1) {
    const n = flat[i];
    const explicitDoc = (n && typeof n === 'object' && n.isDocumentRoot === true)
      || ctx.assumeDocumentRoot === true
      || (ctx.documentRootIndex !== undefined && Number(ctx.documentRootIndex) === i && parentIdx[i] === null);
    if (explicitDoc) docRootIndices.add(i);
  }
  const hasExternalAncArray = Boolean(Array.isArray(ctx.ancestors) || (slot && Array.isArray(slot.ancestors)));
  return { hasNodes: true, flat, parentIdx, childrenOfParent, rawIndexOf, stringsPool, docRootIndices, knowsExternalHostContext: hasExternalAncArray, docRootExplicitIndices: docRootIndices };
}

function buildStructuralForFlatIdx(flatIdx, model, explicitStructural) {
  if (explicitStructural && typeof explicitStructural === 'object') {
    return { hasChildren: false, hasText: false, isRoot: false, ...explicitStructural };
  }
  if (!model.hasNodes || flatIdx === null || flatIdx === undefined || flatIdx < 0 || flatIdx >= model.flat.length) return undefined;
  const p = model.parentIdx[flatIdx];
  const isDocRoot = Boolean(model.docRootIndices && model.docRootIndices.has(flatIdx));
  const sibs = model.childrenOfParent.get(p) || [flatIdx];
  const pos = sibs.indexOf(flatIdx);
  const idx1 = pos >= 0 ? pos + 1 : 1;
  const tag = tagOfNode(model.flat[flatIdx], model.stringsPool);
  const typeSibs = sibs.filter((si) => tagOfNode(model.flat[si], model.stringsPool) === tag);
  const typeIdx = typeSibs.indexOf(flatIdx) + 1;
  const kids = model.childrenOfParent.get(flatIdx) || [];
  const nodeObj = model.flat[flatIdx];
  const hasChildren = Array.isArray(nodeObj && nodeObj.children) ? nodeObj.children.length > 0 : kids.length > 0;
  const hasText = Boolean(nodeObj && typeof nodeObj.text === 'string' && nodeObj.text.length > 0);
  if (p === null && !isDocRoot) {
    // Template root (parentLocalIndex null) is NOT the HTML document :root when mounted into a host page:
    // host parent / host siblings above it are unknown unless external ancestors were explicitly supplied.
    if (model.knowsExternalHostContext) {
      return { hasChildren, hasText, isRoot: false };
    }
    return { hasChildren, hasText, isRoot: false };
  }
  return {
    index: idx1,
    prevSiblingCount: Math.max(0, idx1 - 1),
    siblingCount: sibs.length,
    nextSiblingCount: Math.max(0, sibs.length - idx1),
    typeIndex: Math.max(1, typeIdx),
    typeCount: Math.max(1, typeSibs.length),
    hasChildren,
    hasText,
    isRoot: isDocRoot,
    parentCount: isDocRoot ? 0 : 1,
  };
}

function summarizeForSelector(node, stringsPool, structural, prevSiblingsSummary) {
  const pseudoStates = {};
  if (isPlainObj(node.pseudoStates)) Object.assign(pseudoStates, node.pseudoStates);
  const out = {
    tag: tagOfNode(node, stringsPool),
    classes: normalizeClasses(node, stringsPool),
    attrs: normalizeAttrs(node, stringsPool),
    pseudoStates,
  };
  const idInfo = resolveIdInfo(node);
  if (idInfo.value !== undefined) out.id = idInfo.value;
  if (structural) out.structural = structural;
  if (hasAnyNodeSourceConflict(node, stringsPool)) out.hasAttrSourceConflict = true;
  if (prevSiblingsSummary) out.prevSiblings = prevSiblingsSummary;
  return out;
}

function collectInlineStyleText(node) {
  const sources = getInlineStyleSources(node);
  if (sources.length === 0) return null;
  const parts = [];
  for (const src of sources) {
    if (typeof src === 'string') parts.push(src.trim());
    else if (isPlainObj(src)) parts.push(Object.entries(src).map(([k, v]) => String(k) + ':' + String(v)).join(';'));
  }
  return parts.filter(Boolean).join('; ');
}

function getInlineStyleSources(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return [];
  const rawList = [];
  const push = (v) => {
    if (v === undefined || v === null) return;
    if (typeof v === 'string' && v.trim() === '') return;
    if (isPlainObj(v) && Object.keys(v).length === 0) return;
    rawList.push(v);
  };
  push(node.style);
  push(node.inlineStyle);
  push(node.cssText);
  if (isPlainObj(node.attrs)) push(node.attrs.style);
  if (isPlainObj(node.attributes)) push(node.attributes.style);
  const uniq = [];
  for (const s of rawList) {
    if (typeof s === 'string' && uniq.some((u) => typeof u === 'string' && u.trim() === s.trim())) continue;
    uniq.push(s);
  }
  return uniq;
}

function compoundUsesClassOrAttrOrPseudo(chainAst) {
  // Detect if selector contains class/attribute selectors anywhere in chain (including :not/:is/:where args):
  for (let i = 0; i < chainAst.length; i += 2) {
    const comp = chainAst[i];
    if (comp.classes.length > 0 || comp.attributes.length > 0) return true;
    for (const pc of comp.pseudoClasses || []) {
      if (Array.isArray(pc.selectors)) {
        for (const sub of pc.selectors) if (compoundUsesClassOrAttrOrPseudo(sub)) return true;
      }
    }
  }
  return false;
}

function selectorUsesStyleAttr(chainAst) {
  for (let i = 0; i < chainAst.length; i += 2) {
    const comp = chainAst[i];
    for (const a of comp.attributes || []) if (String(a.name).toLowerCase() === 'style') return true;
    for (const pc of comp.pseudoClasses || []) {
      if (Array.isArray(pc.selectors)) {
        for (const sub of pc.selectors) if (selectorUsesStyleAttr(sub)) return true;
      }
    }
  }
  return false;
}

// Attribute selectors on `class` other than presence [class] or token-list ~=[...] compare the literal
// serialized attribute string. When a node's class info comes ONLY from array/Set `classes` sources (no raw
// string source), the serialized string order/spacing is not proven, so such selectors are uncertain.
function selectorUsesClassStringForm(chainAst) {
  if (!Array.isArray(chainAst)) return false;
  for (let i = 0; i < chainAst.length; i += 2) {
    const comp = chainAst[i];
    if (!comp) continue;
    for (const a of comp.attributes || []) {
      if (String(a.name).toLowerCase() !== 'class') continue;
      if (a.op !== null && a.op !== undefined && a.op !== '~=') return true;
    }
    for (const pc of comp.pseudoClasses || []) {
      if (Array.isArray(pc.selectors)) {
        for (const sub of pc.selectors) if (selectorUsesClassStringForm(sub)) return true;
      }
    }
  }
  return false;
}

function selectorReferencesContextEntities(selectorText, chainAst) {
  if (Array.isArray(chainAst)) {
    for (let i = 1; i < chainAst.length; i += 2) {
      if ([' ', '>', '+', '~'].includes(chainAst[i])) return true;
    }
    for (let i = 0; i < chainAst.length; i += 2) {
      for (const pc of chainAst[i].pseudoClasses || []) {
        if (pc.name === 'not') return true;
        if (Array.isArray(pc.selectors)) {
          for (const sub of pc.selectors) if (selectorReferencesContextEntities('', sub)) return true;
        }
      }
    }
  }
  if (typeof selectorText === 'string') {
    if (/[>+~]/.test(selectorText)) return true;
    if (selectorText.includes(':not(') || selectorText.includes(':has(')) return true;
  }
  return false;
}

// Narrow, provably safe exemption for open-boundary r2 on NON-TARGET chain ancestors ONLY:
// Only a rule block consisting of EXACTLY ONE non-negative fixed px width declaration and nothing else
// cannot make a host ancestor's box width text-dependent.
const SELF_CONTAINED_STRUCTURAL_PSEUDOS = new Set([
  'first-child', 'last-child', 'only-child', 'nth-child', 'nth-last-child',
  'first-of-type', 'last-of-type', 'only-of-type', 'nth-of-type', 'nth-last-of-type', 'empty',
]);

function chainUsesRootPseudo(chainAst) {
  if (!Array.isArray(chainAst)) return false;
  for (let i = 0; i < chainAst.length; i += 2) {
    for (const pc of chainAst[i].pseudoClasses || []) {
      if (pc.name === 'root' || pc.name === 'has') return true;
      if (Array.isArray(pc.selectors)) {
        for (const sub of pc.selectors) if (chainUsesRootPseudo(sub)) return true;
      }
    }
  }
  return false;
}

function compoundHasOnlyKnownPositionPseudos(comp, prevKnown) {
  if (!comp || (comp.pseudoElements && comp.pseudoElements.length > 0)) return false;
  for (const pc of comp.pseudoClasses || []) {
    if (pc.name === 'first-child' || pc.name === 'nth-child') {
      if (!prevKnown) return false;
    } else if (SELF_CONTAINED_STRUCTURAL_PSEUDOS.has(pc.name)) {
      if (!prevKnown) return false;
    } else if ((pc.name === 'not' || pc.name === 'is' || pc.name === 'where') && pureSelfSubChainsSafe(pc, prevKnown)) {
      continue;
    } else {
      return false;
    }
  }
  return true;
}

function pureSelfSubChainsSafe(pc, prevKnown) {
  let subs = [];
  if (typeof pc.arg === 'string' && pc.arg.trim()) {
    try {
      subs = splitSelectorListText(pc.arg);
    } catch {
      subs = splitTopLevelCommaList(pc.arg);
    }
  }
  if (subs.length === 0) return false;
  for (const sub of subs) {
    if (typeof sub !== 'string' || !subjectCompoundIsPureSelfText(sub)) return false;
    try {
      const ast = parseSelector(sub);
      if (!ast || !Array.isArray(ast.selectors) || ast.selectors.length !== 1) return false;
      const ch = ast.selectors[0];
      if (!Array.isArray(ch) || ch.length !== 1) return false;
      if (!compoundIsSelfOnly(ch[0], prevKnown)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function splitTopLevelCommaList(text) {
  const out = [];
  let cur = '';
  let depth = 0;
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < text.length) { cur += text[i + 1]; i += 1; }
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '(') depth += 1;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function compoundIsSelfOnly(comp, prevKnown) {
  if (!comp || (comp.pseudoElements && comp.pseudoElements.length > 0)) return false;
  for (const pc of comp.pseudoClasses || []) {
    if (SELF_CONTAINED_STRUCTURAL_PSEUDOS.has(pc.name)) {
      if (!prevKnown) return false;
    } else if (pc.name === 'not' || pc.name === 'is' || pc.name === 'where') {
      if (!pureSelfSubChainsSafe(pc, prevKnown)) return false;
    } else {
      // Runtime pseudo-classes are already rejected for width-affecting rules; non-structural unknown pseudo -> not self-only.
      return false;
    }
  }
  return true;
}

// Returns 'both' (both match and non-match are exact on stateContext), 'positive-only'
// (only a positive match is guaranteed by monotonicity), or 'none'.
function selectorContextCertainty(chainAst, flags) {
  if (!Array.isArray(chainAst) || chainAst.length === 0) return 'none';
  if (chainUsesRootPseudo(chainAst)) return 'none';
  const knownAncCount = flags.knownAncestorCount || 0;
  const aboveOpen = Boolean(flags.externalAboveUnknown);

  if (chainAst.length === 1) {
    if (compoundIsSelfOnly(chainAst[0], !flags.externalPrevUnknown)) return 'both';
    return 'none';
  }

  // Pure child-combinator chain (all '>'): each compound sits at a fixed ancestor index.
  let allChild = true;
  for (let i = 1; i < chainAst.length; i += 2) {
    if (chainAst[i] !== '>') allChild = false;
  }
  if (allChild) {
    const depth = (chainAst.length - 1) / 2;
    const fits = aboveOpen ? depth <= knownAncCount : true;
    if (fits) {
      const subjectPrevOk = compoundHasOnlyKnownPositionPseudos(chainAst[chainAst.length - 1], !flags.externalPrevUnknown);
      // If subject has structural position pseudos they need subject prevSiblings known:
      const subjectHasPosPseudo = (chainAst[chainAst.length - 1].pseudoClasses || []).length > 0;
      const ancPosOk = chainAst.slice(0, chainAst.length - 1).every((c, idx) => {
        if (idx % 2 !== 0) return true;
        const pcs = c.pseudoClasses || [];
        return pcs.every((pc) => pc.name === 'first-child' || pc.name === 'nth-child');
      });
      if ((!subjectHasPosPseudo || subjectPrevOk) && ancPosOk) return 'both';
      if (!subjectHasPosPseudo && ancPosOk) return 'both';
      return isMonotonePositiveChain(chainAst) ? 'positive-only' : 'none';
    }
  }

  if (isMonotonePositiveChain(chainAst)) return 'positive-only';
  return 'none';
}

// Positive chains using ONLY tag/id/class/attribute compounds and ' '/>' combinators are monotone under
// appending MORE ancestors at the far (root) end of the nearest-first ancestors array: a match found on
// the known contiguous ancestor prefix remains true in the real DOM regardless of what lies above chain[0].
function isMonotonePositiveChain(chainAst) {
  if (!Array.isArray(chainAst) || chainAst.length < 1) return false;
  for (let i = 0; i < chainAst.length; i += 1) {
    if (i % 2 === 1) {
      if (chainAst[i] !== ' ' && chainAst[i] !== '>') return false;
    } else {
      const comp = chainAst[i];
      if (!comp) return false;
      if ((comp.pseudoClasses && comp.pseudoClasses.length > 0) || (comp.pseudoElements && comp.pseudoElements.length > 0)) return false;
    }
  }
  return true;
}

function collectRawStringsForAttrVariants(node, kind, stringsPool) {
  if (!node || typeof node !== 'object') return [];
  const vals = [];
  const pushStr = (v) => {
    if (typeof v !== 'string') return;
    if (!vals.includes(v)) vals.push(v);
  };
  if (kind === 'class') {
    for (const s of collectClassSources(node, stringsPool)) {
      pushStr(s);
      pushStr(normalizeClassAttr(s));
    }
    const norm = resolveClassInfo(node, stringsPool);
    if (norm.attrString !== undefined) pushStr(norm.attrString);
  } else if (kind === 'style') {
    const info = resolveInlineStyleInfo(node);
    for (const s of info.sources) {
      if (typeof s === 'string') {
        pushStr(s);
        pushStr(s.trim());
      }
    }
    if (info.attrPresent) pushStr(info.normalizedStyleText || '');
  } else if (kind === 'id') {
    pushStr(node.id);
    if (isPlainObj(node.attrs)) pushStr(node.attrs.id);
    if (isPlainObj(node.attributes)) pushStr(node.attributes.id);
    const info = resolveIdInfo(node);
    for (const rs of info.rawSources || []) pushStr(rs);
    if (info.attrPresent && info.value !== undefined) pushStr(info.value);
  } else if (kind === 'dir') {
    pushStr(node.dir);
    if (isPlainObj(node.attrs)) pushStr(node.attrs.dir);
    if (isPlainObj(node.attributes)) pushStr(node.attributes.dir);
    const info = resolveDirInfo(node);
    for (const rs of info.rawSources || []) pushStr(rs);
    if (info.attrPresent && info.value !== undefined) pushStr(info.value);
  }
  return vals;
}

// Attribute selectors like [style*="blue"] or [class="a  b"] inspect the literal attribute string.
// When multiple non-conflicting sources supply slightly different raw strings (e.g. extra spaces or
// equivalent declaration order), build plausible attribute-map variants so matching is verified across all of them.
// If the attribute is explicitly present (attrPresent), variants never drop the attribute key (empty '' stays present).
function buildSelfAttrVariants(baseSelf, node, stringsPool) {
  if (!baseSelf || !baseSelf.attrs) return [baseSelf];
  const baseAttrs = baseSelf.attrs;
  let variants = [baseAttrs];
  for (const attrName of ['class', 'style', 'id', 'dir']) {
    const vals = collectRawStringsForAttrVariants(node, attrName, stringsPool);
    const hasKey = Object.prototype.hasOwnProperty.call(baseAttrs, attrName);
    const distinctSet = new Set(vals);
    if (hasKey) distinctSet.add(baseAttrs[attrName]);
    const distinct = Array.from(distinctSet);
    if (distinct.length === 0) continue;
    if (distinct.length === 1 && hasKey && baseAttrs[attrName] === distinct[0]) continue;
    const next = [];
    for (const attrs of variants) {
      for (const v of distinct) {
        const copy = { ...attrs };
        if (!hasKey && vals.length === 0) delete copy[attrName];
        else copy[attrName] = v;
        next.push(copy);
      }
    }
    if (next.length > 32) return { tooMany: true };
    variants = next;
  }
  if (variants.length <= 1) return [baseSelf];
  return variants.map((attrs) => {
    const nextSelf = { ...baseSelf, attrs };
    if (Object.prototype.hasOwnProperty.call(attrs, 'id')) nextSelf.id = attrs.id;
    else delete nextSelf.id;
    return nextSelf;
  });
}

function chainHasSiblingCombinator(chainAst) {
  if (!Array.isArray(chainAst)) return false;
  for (let i = 1; i < chainAst.length; i += 2) {
    if (chainAst[i] === '+' || chainAst[i] === '~') return true;
  }
  return false;
}

function selectorUsesSiblingCombinator(chainAst) {
  if (!Array.isArray(chainAst)) return false;
  if (chainHasSiblingCombinator(chainAst)) return true;
  for (let i = 0; i < chainAst.length; i += 2) {
    const comp = chainAst[i];
    if (!comp) continue;
    for (const pc of comp.pseudoClasses || []) {
      if (Array.isArray(pc.selectors)) {
        for (const sub of pc.selectors) if (selectorUsesSiblingCombinator(sub)) return true;
      }
    }
  }
  return false;
}

// Build subject-compound selector text from parsed selector text (text before last top-level combinator outside brackets/parens/quotes):
function extractSubjectSelectorText(selectorText) {
  let depthParen = 0;
  let depthBracket = 0;
  let quote = '';
  let lastCombEnd = 0;
  for (let i = 0; i < selectorText.length; i += 1) {
    const ch = selectorText[i];
    if (quote) { if (ch === '\\') i += 1; else if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(') depthParen += 1;
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
    else if (ch === '[') depthBracket += 1;
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1);
    else if (depthParen === 0 && depthBracket === 0) {
      if (ch === '>' || ch === '+' || ch === '~') lastCombEnd = i + 1;
      else if (/\s/.test(ch)) {
        // Skip whitespace run and check next non-space char is a combinator or part of compound:
        let j = i;
        while (j < selectorText.length && /\s/.test(selectorText[j])) j += 1;
        if (j < selectorText.length && selectorText[j] !== '>' && selectorText[j] !== '+' && selectorText[j] !== '~') {
          lastCombEnd = j; // descendant space ends at j
          i = j - 1;
          continue;
        } else if (j < selectorText.length) {
          lastCombEnd = j + 1;
          i = j;
          continue;
        }
      }
    }
  }
  return selectorText.slice(lastCombEnd).trim();
}

// Scan subject compound text OUTSIDE quotes for any combinator char (whitespace, '>', '+', '~')
// or ':root' (anywhere including inside :is()/:where()/:not() brackets), plus bracket-balanced check.
function subjectCompoundIsPureSelfText(subjText) {
  if (typeof subjText !== 'string' || !subjText) return false;
  let quote = '';
  for (let i = 0; i < subjText.length; i += 1) {
    const ch = subjText[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '\\') { i += 1; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '>' || ch === '+' || ch === '~') {
      return false;
    }
    if (ch === ':') {
      const rest = subjText.slice(i);
      if (/^:root(?![a-zA-Z0-9_-])/i.test(rest)) return false;
    }
  }
  return true;
}

const subjectCondCache = new Map();
// Returns true (subject can/does match), false (subject PROVABLY cannot match in ANY ancestor/sibling context),
// or undefined (unknown — never use as a negative match proof). Callers MUST check `=== false`.
function subjectCompoundMatchesOnSelf(branchSelector, openBoundaryContext) {
  if (!subjectCondCache.has(branchSelector)) {
    const subjText = extractSubjectSelectorText(branchSelector);
    const pureSelf = subjectCompoundIsPureSelfText(subjText);
    let compiled = null;
    if (pureSelf) {
      try {
        compiled = compileSelectorList(subjText);
      } catch {
        compiled = null;
      }
    }
    subjectCondCache.set(branchSelector, { pureSelf, compiled });
  }
  const entry = subjectCondCache.get(branchSelector);
  if (!entry || !entry.pureSelf || !entry.compiled) return undefined;
  try {
    // Evaluate on FULLY open boundary context so external ancestors/prevSiblings can NEVER produce a false NO
    // from exhausting a truncated array:
    const openSelfCtx = { self: openBoundaryContext.self, ancestors: undefined, prevSiblings: undefined };
    const r = entry.compiled.evaluateDetailed(openSelfCtx);
    if (r && r.matched === false && r.uncertain === false) return false;
    if (r && r.matched === true) return true;
    return undefined;
  } catch {
    return undefined;
  }
}

function isSingleFixedPxWidthOnlyRule(declSource) {
  const items = collectCascadeItemsFromSource(declSource);
  if (items.unmodeled && items.unmodeled.length > 0) return false;
  const lhs = items.longhands.filter((d) => d.prop !== 'all');
  if (lhs.length !== 1 || items.longhands.length !== 1) return false;
  if (lhs[0].prop !== 'width') return false;
  const px = parsePxStrict(lhs[0].value);
  return px !== null && px >= 0 && !hasVarOrEnv(lhs[0].value);
}

function computeResolvedStyleMap(info, flatRules, model, opts, contextFlags) {
  const candidates = new Map();
  const uncertainSelectors = [];
  const unmodeledMatchedProps = [];
  const allMatched = [];
  const stringsPool = model.stringsPool;

  const styInfo = info.node ? resolveInlineStyleInfo(info.node) : { conflict: false, singleSource: null };
  const externalAboveUnknown = Boolean(contextFlags.externalAboveUnknown);
  const externalPrevUnknown = Boolean(contextFlags.externalPrevUnknown);

  const stateContext = {
    self: summarizeForSelector(info.node || {}, stringsPool, info.structural),
  };
  if (info.ancestorNodesNearestFirst && (info.ancestorNodesNearestFirst.length > 0 || contextFlags.knowsAncestors)) {
    stateContext.ancestors = info.ancestorNodesNearestFirst.map((n, i) => {
      const summary = summarizeForSelector(n, stringsPool, info.ancestorStructuresNearestFirst ? info.ancestorStructuresNearestFirst[i] : undefined);
      const ancPrev = computeSummaryPrevSiblingsForNode(n, model, stringsPool);
      if (Array.isArray(ancPrev)) {
        summary.prevSiblings = ancPrev.map((sib) => summarizeForSelector(sib, stringsPool));
        summary.prevSiblingsFromNearest = true;
      } else {
        delete summary.prevSiblings;
        delete summary.prevSiblingsFromNearest;
      }
      return summary;
    });
  } else {
    stateContext.ancestors = contextFlags.knowsAncestors ? [] : undefined;
  }
  const selfPrevAmbiguous = Boolean(info.prevOrderAmbiguous);
  if (contextFlags.knowsPrevSiblings && Array.isArray(info.prevSiblingNodes)) {
    stateContext.prevSiblings = info.prevSiblingNodes.map((n) => summarizeForSelector(n, stringsPool));
    stateContext.prevSiblingsFromNearest = true;
  } else {
    delete stateContext.prevSiblings;
    delete stateContext.prevSiblingsFromNearest;
  }

  const openBoundaryContext = { ...stateContext };
  if (externalAboveUnknown) openBoundaryContext.ancestors = undefined;
  if (externalPrevUnknown) openBoundaryContext.prevSiblings = undefined;

  const contextEntitiesHaveConflict = (Array.isArray(stateContext.prevSiblings) && stateContext.prevSiblings.some((s) => s.hasAttrSourceConflict))
    || (Array.isArray(stateContext.ancestors) && stateContext.ancestors.some((s) => s.hasAttrSourceConflict));

  const selfClassSynthetic = Boolean(info.node && resolveClassInfo(info.node, stringsPool).syntheticString);
  const contextClassSynthetic = Boolean(
    (Array.isArray(info.ancestorNodesNearestFirst) && info.ancestorNodesNearestFirst.some((n) => resolveClassInfo(n, stringsPool).syntheticString))
    || (Array.isArray(info.prevSiblingNodes) && info.prevSiblingNodes.some((n) => resolveClassInfo(n, stringsPool).syntheticString)),
  );
  const selfPrevOrderAmbiguous = Boolean(info.prevOrderAmbiguous);
  const contextPrevOrderAmbiguous = Boolean(contextFlags.contextPrevOrderAmbiguous);
  const anyClassSynthetic = selfClassSynthetic || contextClassSynthetic;

  const selfVariants = buildSelfAttrVariants(stateContext.self, info.node || {}, stringsPool);
  const selfVariantList = selfVariants.tooMany ? [stateContext.self] : selfVariants;
  let order = 0;
  for (const r of flatRules) {
    const { parsed, branchSelector } = r;
    if (!parsed || !parsed.cond) continue;
    const riskRelevant = Boolean(r.affectsWidth);
    const exemptFromExternalUncertainty = isSingleFixedPxWidthOnlyRule(r.declSource);

    const evalWith = (ctx) => {
      if (selfVariants.tooMany) {
        try { return [{ matched: false, uncertain: true, reasons: ['too-many-attr-variants'] }]; } catch { return []; }
      }
      return selfVariantList.map((self) => {
        try {
          return parsed.cond.evaluateDetailed({ ...ctx, self });
        } catch {
          return { matched: false, uncertain: true, reasons: ['evaluate-error'] };
        }
      });
    };

    const certainty = selectorContextCertainty(parsed.chainAst, {
      knownAncestorCount: info.ancestorNodesNearestFirst ? info.ancestorNodesNearestFirst.length : 0,
      externalAboveUnknown,
      externalPrevUnknown,
    });
    const resList = evalWith(stateContext);
    const allResMatched = resList.every((x) => x && x.matched && !x.uncertain);
    const allResNotMatched = resList.every((x) => x && !x.matched && !x.uncertain);
    const anyResUncertain = resList.some((x) => !x || x.uncertain);
    const firstResMatchedFlag = Boolean(resList[0] && resList[0].matched);
    const variantSplit = resList.some((x) => !x || Boolean(x.matched) !== firstResMatchedFlag);

    let definitelyMatched = false;
    let definitelyNotMatched = false;
    let isUncertain = false;
    let reasonLabel = '';

    const conflictRelevant = riskRelevant && !exemptFromExternalUncertainty
      && ((contextEntitiesHaveConflict && selectorReferencesContextEntities(branchSelector, parsed.chainAst)) || variantSplit);

    if (certainty === 'both') {
      if (allResMatched) definitelyMatched = true;
      else if (allResNotMatched) definitelyNotMatched = true;
      else {
        definitelyMatched = false;
        isUncertain = true;
        reasonLabel = variantSplit ? 'attribute-source-variant-divergence' : ((resList[0] && resList[0].reasons && resList[0].reasons.join(',')) || 'selector-uncertain');
      }
    } else if (certainty === 'positive-only' && allResMatched && !externalPrevUnknown) {
      definitelyMatched = true;
    } else {
      // Cannot trust r1 non-match (open ancestors above truncated array or unknown prevSiblings).
      // Rule out matching ONLY via open-boundary evaluation or certain subject-compound mismatch.
      let openList;
      try {
        openList = selfVariants.tooMany
          ? [{ matched: false, uncertain: true }]
          : selfVariantList.map((self) => {
            try { return parsed.cond.evaluateDetailed({ ...openBoundaryContext, self }); }
            catch { return { matched: false, uncertain: true }; }
          });
      } catch {
        openList = [{ matched: false, uncertain: true }];
      }
      const openAllNotMatched = openList.every((x) => x && !x.matched && !x.uncertain);
      const subjCanMatch = subjectCompoundMatchesOnSelf(branchSelector, openBoundaryContext);
      if ((openAllNotMatched || subjCanMatch === false) && !variantSplit) {
        definitelyMatched = false;
        definitelyNotMatched = true;
      } else {
        definitelyMatched = false;
        isUncertain = true;
        reasonLabel = (resList[0] && resList[0].reasons && resList[0].reasons.length)
          ? resList[0].reasons.join(',')
          : 'external-host-context-unknown';
      }
    }

    if (conflictRelevant) {
      isUncertain = true;
      definitelyMatched = false;
      definitelyNotMatched = false;
      if (!reasonLabel) reasonLabel = variantSplit ? 'attribute-source-variant-divergence' : 'context-entity-attribute-conflict';
    }

    if (anyClassSynthetic && selectorUsesClassStringForm(parsed.chainAst)) {
      isUncertain = true;
      definitelyMatched = false;
      definitelyNotMatched = false;
      if (!reasonLabel) reasonLabel = 'class-attr-string-from-array-source-unproven';
    }

    if ((selfPrevOrderAmbiguous || contextPrevOrderAmbiguous) && selectorUsesSiblingCombinator(parsed.chainAst)) {
      if (selfPrevOrderAmbiguous || selectorReferencesContextEntities(branchSelector, parsed.chainAst)) {
        isUncertain = true;
        definitelyMatched = false;
        definitelyNotMatched = false;
        reasonLabel = 'prev-siblings-order-direction-unproven';
      }
    }

    if (isUncertain && riskRelevant && !exemptFromExternalUncertainty) {
      uncertainSelectors.push(branchSelector + ' (reasons: ' + (reasonLabel || 'uncertain-selector') + ')');
      continue;
    }

    if (definitelyMatched) {
      const items = collectCascadeItemsFromSource(r.declSource);
      for (const d of items.longhands) {
        const cand = {
          value: d.value,
          important: d.important,
          layer: 'rule',
          specificity: parsed.specificity,
          order: order++,
          originSelector: branchSelector,
        };
        if (d.prop === 'all') {
          allMatched.push(branchSelector + ' (all: ' + d.value + ')');
          continue;
        }
        const prev = candidates.get(d.prop);
        if (!prev || compareCand(cand, prev) >= 0) candidates.set(d.prop, cand);
      }
      for (const u of items.unmodeled) {
        if (!unmodeledMatchedProps.some((x) => x.startsWith(u.prop + ':'))) {
          unmodeledMatchedProps.push(u.prop + ':' + u.value + ' (from rule ' + branchSelector + ')');
        }
      }
    }
  }

  let globalLocalOrder = 0;
  const putLocal = (source, layer, label) => {
    const items = collectCascadeItemsFromSource(source);
    for (const d of items.longhands) {
      const cand = {
        value: d.value,
        important: d.important,
        layer,
        specificity: layer === 'inline' ? [1, 0, 0, 0] : [0, 0, 0],
        order: 1000000 + globalLocalOrder++,
      };
      if (d.prop === 'all') {
        allMatched.push(label + ' (all: ' + d.value + ')');
        continue;
      }
      const prev = candidates.get(d.prop);
      if (!prev || compareCand(cand, prev) >= 0) candidates.set(d.prop, cand);
    }
    for (const u of items.unmodeled) {
      unmodeledMatchedProps.push(u.prop + ':' + u.value + ' (from ' + label + ')');
    }
  };

  if (info.node) {
    if (!styInfo.conflict && styInfo.singleSource !== null) {
      putLocal(styInfo.singleSource, 'inline', 'node inline style (canonical)');
    }
    if (opts.allowComputedStyleOverlay === true) {
      const compSrc = info.node.computedStyle != null ? info.node.computedStyle : info.node.computedStyles;
      if (compSrc != null) putLocal(compSrc, 'computed', 'node computedStyle');
    }
  }

  const values = new Map();
  const meta = new Map();
  for (const [prop, cand] of candidates.entries()) {
    values.set(prop, cand.value);
    meta.set(prop, cand);
  }
  return { values, meta, uncertainSelectors, unmodeledMatchedProps, allMatched };
}

function applySlotStyleOverlay(baseEntry, slot, opts) {
  const merged = new Map(baseEntry.values);
  const meta = new Map(baseEntry.meta);
  const unmodeledMatchedProps = (baseEntry.unmodeledMatchedProps || []).slice();
  const allMatched = (baseEntry.allMatched || []).slice();
  let overlayOrder = 2000000; // strictly above computeResolvedStyleMap local orders so slot.style explicit CSS overrides node style
  const applySource = (src, layer, label, baseOrder) => {
    if (src == null) return;
    const items = collectCascadeItemsFromSource(src);
    for (const d of items.longhands) {
      const cand = {
        value: d.value,
        important: d.important,
        layer,
        specificity: layer === 'inline' ? [1, 0, 0, 0] : [0, 0, 0],
        order: baseOrder + overlayOrder++,
      };
      if (d.prop === 'all') {
        allMatched.push(label + ' (all: ' + d.value + ')');
        continue;
      }
      const prev = meta.get(d.prop);
      if (!prev || compareCand(cand, prev) >= 0) {
        merged.set(d.prop, cand.value);
        meta.set(d.prop, cand);
      }
    }
    for (const u of items.unmodeled) {
      unmodeledMatchedProps.push(u.prop + ':' + u.value + ' (from ' + label + ')');
    }
  };
  applySource(slot && slot.style, 'inline', 'slot.style', 300000);
  if (opts.allowComputedStyleOverlay === true && slot && slot.computedStyle != null) {
    applySource(slot.computedStyle, 'computed', 'slot.computedStyle', 200000);
  }
  return { values: merged, meta, uncertainSelectors: baseEntry.uncertainSelectors || [], unmodeledMatchedProps, allMatched };
}

function computePrevSiblingsForFlatIdx(fIdx, model) {
  if (!model.hasNodes || fIdx === null || fIdx === undefined || fIdx < 0 || fIdx >= model.flat.length) return null;
  const p = model.parentIdx[fIdx];
  if (p === null || p === undefined) return null; // template root's host siblings are external, never read childrenOfParent.get(null)
  const sibs = model.childrenOfParent.get(p) || [];
  const pos = sibs.indexOf(fIdx);
  if (pos < 0) return null;
  // M66 expects nearest-first order when prevSiblingsFromNearest === true (i=0 is immediately preceding sibling):
  const out = [];
  for (let k = pos - 1; k >= 0; k -= 1) out.push(model.flat[sibs[k]]);
  return out;
}

function computePrevSiblingsForAncestorNode(nodeObj, model) {
  if (!nodeObj || typeof nodeObj !== 'object') return null;
  if (Array.isArray(nodeObj.prevSiblings)) return nodeObj.prevSiblings;
  if (!model.hasNodes) return null;
  const fIdx = model.rawIndexOf.has(nodeObj) ? model.rawIndexOf.get(nodeObj) : model.flat.indexOf(nodeObj);
  if (fIdx !== -1 && fIdx !== undefined && model.parentIdx[fIdx] !== null && model.parentIdx[fIdx] !== undefined) {
    return computePrevSiblingsForFlatIdx(fIdx, model);
  }
  return null; // external host ancestors & template roots: prev siblings unknown unless explicitly provided
}

function siblingSignatureForCompare(sib, stringsPool) {
  if (sib === null || sib === undefined) return 'null';
  if (typeof sib !== 'object') return 'primitive:' + String(sib);
  const idInfo = resolveIdInfo(sib);
  return JSON.stringify({
    tag: tagOfNode(sib, stringsPool),
    classes: normalizeClasses(sib, stringsPool),
    id: idInfo.attrPresent ? idInfo.value : null,
    hasConflict: hasAnyNodeSourceConflict(sib, stringsPool),
  });
}

function prevSiblingListsEqual(a, b, stringsPool) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (siblingSignatureForCompare(a[i], stringsPool) !== siblingSignatureForCompare(b[i], stringsPool)) return false;
  }
  return true;
}

function explicitPrevFromNearestFlag(ownerObj) {
  if (ownerObj && typeof ownerObj.prevSiblingsFromNearest === 'boolean') return ownerObj.prevSiblingsFromNearest;
  return null;
}

// Normalize an explicit prevSiblings array to internal nearest-first order.
// Without an explicit prevSiblingsFromNearest flag, a non-palindromic list of >=2 items is ambiguous:
// return the candidate nearest-first list plus prevOrderAmbiguous=true so +/~ combinators never trust one guess.
function normalizeExplicitPrevSiblings(rawList, fromNearestFlag, referenceNearestFirst, stringsPool) {
  const list = Array.isArray(rawList) ? rawList : [];
  const rev = list.slice().reverse();
  const isPalindromic = list.length < 2 || prevSiblingListsEqual(list, rev, stringsPool);
  if (isPalindromic) return { list: list.slice(), prevOrderAmbiguous: false };
  if (fromNearestFlag === true) return { list: list.slice(), prevOrderAmbiguous: false };
  if (fromNearestFlag === false) return { list: rev, prevOrderAmbiguous: false };
  if (Array.isArray(referenceNearestFirst)) {
    const fwdOk = prevSiblingListsEqual(list, referenceNearestFirst, stringsPool);
    const revOk = prevSiblingListsEqual(rev, referenceNearestFirst, stringsPool);
    if (fwdOk && revOk) return { list: list.slice(), prevOrderAmbiguous: false };
    if (fwdOk) return { list: list.slice(), prevOrderAmbiguous: false };
    if (revOk) return { list: rev, prevOrderAmbiguous: false };
    return { list: list.slice(), prevOrderAmbiguous: false, conflictWithReference: true };
  }
  return { list: list.slice(), prevOrderAmbiguous: true };
}

function computeSummaryPrevSiblingsForNode(nodeObj, model, stringsPool) {
  if (!nodeObj || !isPlainObj(nodeObj)) return null;
  const fIdx = model.hasNodes && nodeObj
    ? (model.rawIndexOf.has(nodeObj) ? model.rawIndexOf.get(nodeObj) : model.flat.indexOf(nodeObj))
    : -1;
  const modelPrev = fIdx >= 0 ? computePrevSiblingsForFlatIdx(fIdx, model) : null;
  if (Array.isArray(nodeObj.prevSiblings)) {
    const norm = normalizeExplicitPrevSiblings(nodeObj.prevSiblings, explicitPrevFromNearestFlag(nodeObj), modelPrev, stringsPool);
    if (norm.prevOrderAmbiguous) return null;
    return norm.list;
  }
  return modelPrev;
}

function explicitStructuralConflictsWithPrevCount(nodeObj, prevCount) {
  if (!nodeObj || typeof nodeObj !== 'object' || !isPlainObj(nodeObj.structural)) return false;
  const st = nodeObj.structural;
  if (typeof st.prevSiblingCount === 'number' && st.prevSiblingCount !== prevCount) return true;
  if (typeof st.index === 'number' && st.index !== prevCount + 1) return true;
  if (typeof st.siblingCount === 'number' && st.siblingCount < prevCount + 1) return true;
  return false;
}

function structuralWithKnownPrev(baseStructural, nodeObj, prevList, stringsPool) {
  const out = { ...(baseStructural || {}) };
  const prevCount = prevList.length;
  out.prevSiblingCount = prevCount;
  out.index = prevCount + 1;
  const tag = tagOfNode(nodeObj, stringsPool);
  out.typeIndex = 1 + prevList.filter((sib) => tagOfNode(sib, stringsPool) === tag).length;
  return out;
}

function findTargetAndAncestors(slot, ctx, model) {
  const { flat, parentIdx, childrenOfParent, rawIndexOf } = model;

  let targetNode = null;
  let targetFlatIdx = null;

  if (model.hasNodes) {
    if (slot && slot.ownerNodeLocalIndex !== undefined && slot.ownerNodeLocalIndex !== null) {
      const idx = Number(slot.ownerNodeLocalIndex);
      if (Number.isInteger(idx) && idx >= 0 && idx < flat.length) { targetFlatIdx = idx; targetNode = flat[idx]; }
    } else if (slot && slot.nodeIndex !== undefined && slot.nodeIndex !== null) {
      const idx = Number(slot.nodeIndex);
      if (Number.isInteger(idx) && idx >= 0 && idx < flat.length) { targetFlatIdx = idx; targetNode = flat[idx]; }
    } else if (slot && slot.nodeId !== undefined && slot.nodeId !== null) {
      const idx = flat.findIndex((n) => isPlainObj(n) && (n.id === slot.nodeId || n.nodeId === slot.nodeId || n.key === slot.nodeId));
      if (idx !== -1) { targetFlatIdx = idx; targetNode = flat[idx]; }
    }
  }

  const explicitObj = (slot && isPlainObj(slot.node)) ? slot.node
    : ((slot && isPlainObj(slot.element)) ? slot.element
      : (isPlainObj(ctx.node) ? ctx.node : (isPlainObj(ctx.element) ? ctx.element : null)));

  if (explicitObj && (!model.hasNodes || targetNode === null)) {
    if (model.hasNodes && rawIndexOf.has(explicitObj)) {
      targetFlatIdx = rawIndexOf.get(explicitObj);
      targetNode = flat[targetFlatIdx];
    } else {
      targetNode = explicitObj;
      targetFlatIdx = null;
    }
  } else if (explicitObj && model.hasNodes && slot.ownerNodeLocalIndex === undefined && slot.nodeIndex === undefined && slot.nodeId === undefined) {
    if (rawIndexOf.has(explicitObj)) {
      targetFlatIdx = rawIndexOf.get(explicitObj);
      targetNode = flat[targetFlatIdx];
    } else {
      targetNode = explicitObj;
      targetFlatIdx = null;
    }
  }

  if (!targetNode && slot && typeof slot === 'object' && (slot.tag !== undefined || slot.tagName !== undefined || slot.staticClasses !== undefined || slot.className !== undefined || slot.classes !== undefined || slot.attrs !== undefined || slot.style !== undefined)) {
    targetNode = slot;
  }

  // Explicit external host ancestors (convention: NEAREST FIRST — arr[0] is immediate parent of template root,
  // same convention as M66 and pre-existing ctx.ancestors handling).
  const externalHostAncestorsNearestFirst = (slot && Array.isArray(slot.ancestors)) ? slot.ancestors
    : (Array.isArray(ctx.ancestors) ? ctx.ancestors : null);
  const hasExplicitHostAnc = externalHostAncestorsNearestFirst !== null;

  // Build template-internal ancestor chain first (root-most -> nearest parent), NEVER replaced by ctx.ancestors:
  let internalAncRootFirst = [];
  let cycle = false;
  if (targetFlatIdx !== null) {
    const nearestFirst = [];
    let cur = parentIdx[targetFlatIdx];
    const visited = new Set([targetFlatIdx]);
    while (cur !== null && cur !== undefined) {
      if (visited.has(cur)) { cycle = true; break; }
      visited.add(cur);
      nearestFirst.push(flat[cur]);
      cur = parentIdx[cur];
    }
    internalAncRootFirst = nearestFirst.reverse();
  } else if (targetNode) {
    // Object reference parent chain (parentNode / object parent) when no flat nodes list:
    const nearestFirst = [];
    const seen = new Set([targetNode]);
    let cur = targetNode.parentNode || (isPlainObj(targetNode.parent) ? targetNode.parent : null);
    while (cur && typeof cur === 'object') {
      if (seen.has(cur)) { cycle = true; break; }
      seen.add(cur);
      nearestFirst.push(cur);
      cur = cur.parentNode || (isPlainObj(cur.parent) ? cur.parent : null);
    }
    internalAncRootFirst = nearestFirst.reverse();
  }

  // Root-most internal node (template root if modelled via parentLocalIndex, else root-most supplied ancestor):
  const templateRootNode = internalAncRootFirst.length > 0 ? internalAncRootFirst[0] : targetNode;
  const templateRootFlatIdx = model.hasNodes && templateRootNode ? (rawIndexOf.has(templateRootNode) ? rawIndexOf.get(templateRootNode) : null) : null;
  const isExplicitDocRoot = Boolean(templateRootNode && typeof templateRootNode === 'object' && templateRootNode.isDocumentRoot === true)
    || Boolean(ctx.assumeDocumentRoot === true && templateRootNode)
    || Boolean(templateRootFlatIdx !== null && model.docRootIndices && model.docRootIndices.has(templateRootFlatIdx));

  // Splice external host ancestors ABOVE template-internal ancestors (never dropping .panel etc.):
  const ancestorsRootFirst = [];
  if (hasExplicitHostAnc) {
    // externalHostAncestorsNearestFirst is nearest-first -> reverse gives root-most first for root-first array.
    // Only splice if not object-chain already containing them:
    const extRootFirst = externalHostAncestorsNearestFirst.slice().reverse();
    for (const ea of extRootFirst) ancestorsRootFirst.push(ea);
  }
  for (const ia of internalAncRootFirst) ancestorsRootFirst.push(ia);

  // When template root is an explicit document root, it has no external DOM parent/siblings (full document supplied).
  // When explicit external ancestors supplied, chain above template root IS known (the supplied host ancestors).
  // Otherwise (template root parentLocalIndex === null and not document root and no host ancestors array), external host ancestors/siblings above template root are UNKNOWN.
  // Only an EXPLICIT complete-document declaration closes the external ancestor chain above template root.
  // Partial ancestors arrays (like [{tag:'body'}] or [{tag:'div',class:'app'}]) never prove there is nothing above them
  // (body always has html parent; partial wrappers have outer host containers above them).
  const explicitHostComplete = Boolean(
    (ctx.ancestorsComplete === true || (slot && slot.ancestorsComplete === true))
    && hasExplicitHostAnc
    && externalHostAncestorsNearestFirst.length > 0
    && externalHostAncestorsNearestFirst[externalHostAncestorsNearestFirst.length - 1]
    && externalHostAncestorsNearestFirst[externalHostAncestorsNearestFirst.length - 1].isDocumentRoot === true,
  );
  const knowsExternalAboveTemplateRoot = Boolean(explicitHostComplete || isExplicitDocRoot);
  const externalAboveUnknown = Boolean(templateRootNode && !knowsExternalAboveTemplateRoot);

  // knowsAncestors (full ancestor chain known for viewport fallback etc.) is ONLY true when externalAboveUnknown is false:
  const knowsAncestors = Boolean(!externalAboveUnknown);

  const knowsPrevExplicit = Boolean(
    (slot && Array.isArray(slot.prevSiblings)) || Array.isArray(ctx.prevSiblings) || (targetNode && Array.isArray(targetNode.prevSiblings)),
  );

  const buildStructuralWrapped = (nodeObj, fIdx) => {
    const structural = buildStructuralForFlatIdx(fIdx, model, nodeObj && nodeObj.structural);
    // Template root without explicit document-root status: isRoot must be false for M66 (:not(:root) matches template root in real host):
    const isRootOfTemplate = nodeObj && nodeObj === templateRootNode;
    if (structural && isRootOfTemplate && !isExplicitDocRoot) {
      return { ...structural, isRoot: false, ...(externalAboveUnknown ? { parentCount: undefined } : {}) };
    }
    if (isRootOfTemplate && isExplicitDocRoot) {
      return { hasChildren: Boolean(structural && structural.hasChildren), hasText: Boolean(structural && structural.hasText), isRoot: true, index: 1, siblingCount: 1, prevSiblingCount: 0 };
    }
    return structural;
  };

  const nodeFlatIdxOf = (n) => (model.hasNodes && n ? (rawIndexOf.has(n) ? rawIndexOf.get(n) : (flat.indexOf(n) >= 0 ? flat.indexOf(n) : null)) : null);

  const prevConflictDetails = [];
  const stringsPool = model.stringsPool;
  const reconciledAncByNode = new Map();
  const rootChainInfos = ancestorsRootFirst.map((a, i) => {
    const fIdx = nodeFlatIdxOf(a);
    const higherAncRootFirst = ancestorsRootFirst.slice(0, i);
    const isTemplateRootHere = a && a === templateRootNode;
    const isDocRootHere = Boolean(isExplicitDocRoot && isTemplateRootHere);
    const prevForFlat = computePrevSiblingsForFlatIdx(fIdx, model);
    let prevSibs = prevForFlat || [];
    let knowsPrev = prevForFlat !== null;
    let prevOrderAmbiguous = false;
    const nodeExplicitPrev = a && Array.isArray(a.prevSiblings) ? a.prevSiblings : null;
    if (nodeExplicitPrev !== null) {
      const norm = normalizeExplicitPrevSiblings(nodeExplicitPrev, explicitPrevFromNearestFlag(a), prevForFlat, stringsPool);
      knowsPrev = true;
      prevSibs = norm.list;
      prevOrderAmbiguous = norm.prevOrderAmbiguous;
      if (norm.conflictWithReference) {
        prevConflictDetails.push('chain node prevSiblings array (in either direction) conflicts with model-derived preceding siblings');
      }
    }
    if (isDocRootHere) { knowsPrev = true; prevSibs = []; prevOrderAmbiguous = false; }
    if (isDocRootHere && nodeExplicitPrev !== null && nodeExplicitPrev.length > 0) {
      prevConflictDetails.push('document root node has non-empty explicit prevSiblings');
    }
    let structural = buildStructuralWrapped(a, fIdx);
    if (knowsPrev) {
      if (explicitStructuralConflictsWithPrevCount(a, prevSibs.length)) {
        prevConflictDetails.push('chain node explicit structural index/prevSiblingCount conflicts with known prevSiblings length');
      }
      if (!isDocRootHere) structural = structuralWithKnownPrev(structural, a, prevSibs, stringsPool);
    }
    reconciledAncByNode.set(a, { structural, prevSibs, knowsPrev });
    return {
      node: a,
      flatIdx: fIdx,
      ancestorNodesNearestFirst: higherAncRootFirst.slice().reverse(),
      ancestorStructuresNearestFirst: higherAncRootFirst.slice().reverse().map((ancNode) => {
        const rec = reconciledAncByNode.get(ancNode);
        return rec ? rec.structural : buildStructuralWrapped(ancNode, nodeFlatIdxOf(ancNode));
      }),
      prevSiblingNodes: knowsPrev ? prevSibs : [],
      knowsPrevSiblingsForSelf: knowsPrev,
      prevOrderAmbiguous,
      structural,
      externalAboveUnknown: i === 0 ? externalAboveUnknown : false, // i===0 is root-most chain node
    };
  });

  let targetInfo = null;
  if (targetNode) {
    let prevSiblingNodes = [];
    let knowsPrevSiblings = false;
    let targetPrevOrderAmbiguous = false;
    const isTargetTemplateRoot = targetNode === templateRootNode && targetFlatIdx !== null && parentIdx[targetFlatIdx] === null;
    const isDocRootTarget = Boolean(isExplicitDocRoot && isTargetTemplateRoot);

    const explicitPrevSources = [];
    if (slot && Array.isArray(slot.prevSiblings)) explicitPrevSources.push({ label: 'slot.prevSiblings', list: slot.prevSiblings, owner: slot });
    if (Array.isArray(ctx.prevSiblings)) explicitPrevSources.push({ label: 'ctx.prevSiblings', list: ctx.prevSiblings, owner: ctx });
    if (Array.isArray(targetNode.prevSiblings)) explicitPrevSources.push({ label: 'targetNode.prevSiblings', list: targetNode.prevSiblings, owner: targetNode });

    let modelPrevList = null;
    if (targetFlatIdx !== null && model.hasNodes && !isTargetTemplateRoot) {
      const p = parentIdx[targetFlatIdx];
      if (p !== null && p !== undefined) {
        const sibs = childrenOfParent.get(p) || [];
        const pos = sibs.indexOf(targetFlatIdx);
        if (pos >= 0) {
          modelPrevList = [];
          for (let k = pos - 1; k >= 0; k -= 1) modelPrevList.push(flat[sibs[k]]);
        }
      }
    }

    if (isDocRootTarget) {
      knowsPrevSiblings = true;
      prevSiblingNodes = [];
      for (const src of explicitPrevSources) {
        if (src.list.length !== 0) prevConflictDetails.push(src.label + ' non-empty on explicit document root (expected 0 preceding element siblings)');
      }
    } else if (modelPrevList !== null) {
      knowsPrevSiblings = true;
      prevSiblingNodes = modelPrevList.slice();
      for (const src of explicitPrevSources) {
        const norm = normalizeExplicitPrevSiblings(src.list, explicitPrevFromNearestFlag(src.owner), modelPrevList, stringsPool);
        if (norm.conflictWithReference || !prevSiblingListsEqual(norm.list, modelPrevList, stringsPool)) {
          prevConflictDetails.push(src.label + ' conflicts with model-derived preceding siblings for non-root target');
        }
      }
    } else if (explicitPrevSources.length > 0) {
      const normalizedSources = explicitPrevSources.map((src) => ({
        label: src.label,
        ...normalizeExplicitPrevSiblings(src.list, explicitPrevFromNearestFlag(src.owner), null, stringsPool),
      }));
      for (let k = 1; k < normalizedSources.length; k += 1) {
        const rawA = explicitPrevSources[0].list;
        const rawB = explicitPrevSources[k].list;
        const rawEq = prevSiblingListsEqual(rawA, rawB, stringsPool);
        const revEq = prevSiblingListsEqual(rawA.slice().reverse(), rawB, stringsPool);
        const aExplicitDir = explicitPrevFromNearestFlag(explicitPrevSources[0].owner);
        const bExplicitDir = explicitPrevFromNearestFlag(explicitPrevSources[k].owner);
        const consistent = (aExplicitDir !== null || bExplicitDir !== null)
          ? prevSiblingListsEqual(normalizedSources[0].list, normalizedSources[k].list, stringsPool)
          : (rawEq || revEq);
        if (!consistent) {
          prevConflictDetails.push(normalizedSources[k].label + ' conflicts with ' + normalizedSources[0].label + ' (distinct prevSiblings sources disagree)');
        }
      }
      knowsPrevSiblings = true;
      prevSiblingNodes = normalizedSources[0].list.slice();
      targetPrevOrderAmbiguous = normalizedSources.some((s) => s.prevOrderAmbiguous);
    }

    let targetStructural = buildStructuralWrapped(targetNode, targetFlatIdx !== null ? targetFlatIdx : nodeFlatIdxOf(targetNode));
    if (knowsPrevSiblings) {
      if (explicitStructuralConflictsWithPrevCount(targetNode, prevSiblingNodes.length)) {
        prevConflictDetails.push('targetNode.structural index/prevSiblingCount conflicts with explicit prevSiblings length (' + prevSiblingNodes.length + ')');
      }
      if (!isDocRootTarget) targetStructural = structuralWithKnownPrev(targetStructural, targetNode, prevSiblingNodes, stringsPool);
    }

    targetInfo = {
      node: targetNode,
      flatIdx: targetFlatIdx,
      ancestorNodesNearestFirst: ancestorsRootFirst.slice().reverse(),
      ancestorStructuresNearestFirst: ancestorsRootFirst.slice().reverse().map((ancNode) => {
        const rec = reconciledAncByNode.get(ancNode);
        return rec ? rec.structural : buildStructuralWrapped(ancNode, nodeFlatIdxOf(ancNode));
      }),
      prevSiblingNodes,
      structural: targetStructural,
      knowsAncestorsForSelf: ancestorsRootFirst.length > 0 || Boolean(isExplicitDocRoot),
      knowsPrevSiblingsForSelf: knowsPrevSiblings,
      prevOrderAmbiguous: targetPrevOrderAmbiguous,
      externalAboveUnknown: isTargetTemplateRoot || internalAncRootFirst.length === 0 ? externalAboveUnknown : externalAboveUnknown,
    };
  }

  return {
    rootChainInfos,
    targetInfo,
    targetNode,
    targetFlatIdx,
    cycle,
    knowsAncestors: Boolean(!hasExplicitHostAnc || knowsExternalAboveTemplateRoot),
    knowsPrevExplicit,
    externalAboveUnknown,
    templateRootNode,
    isExplicitDocRoot,
    prevConflictDetails,
  };
}

function isFlexDisplay(d) {
  return d === 'flex' || d === 'inline-flex';
}

function isGridDisplay(d) {
  return d === 'grid' || d === 'inline-grid';
}

function analyzeBoxSizing(map) {
  const bsRaw = map.get('box-sizing');
  let bs = bsRaw ? normVal(bsRaw) : 'content-box';
  if (bs === 'initial' || bs === 'unset' || bs === 'revert' || bs === 'revert-layer') bs = 'content-box';
  if (bs === 'inherit') return { ok: false, reason: 'box-sizing:inherit requires parent computed box-sizing (conservatively rejected)' };
  const borderBox = bs === 'border-box';
  const padL = classifyLength(map.get('padding-left'), '0');
  const padR = classifyLength(map.get('padding-right'), '0');
  const bL = classifyLength(map.get('border-left-width'), '0');
  const bR = classifyLength(map.get('border-right-width'), '0');
  const bStyleL = map.get('border-left-style');
  const bStyleR = map.get('border-right-style');
  const bLEff = bStyleL && /^(none|hidden)$/.test(normVal(bStyleL)) ? { kind: 'px', value: 0 } : bL;
  const bREff = bStyleR && /^(none|hidden)$/.test(normVal(bStyleR)) ? { kind: 'px', value: 0 } : bR;

  // Non-negative FIXED px horizontal padding & border widths: outer size cannot depend on text OR % CB width.
  const fixedPxNonNeg = [padL, padR, bLEff, bREff].every((p) => p.kind === 'px' && p.value >= 0);
  if (fixedPxNonNeg) {
    const extraSum = padL.value + padR.value + bLEff.value + bREff.value;
    return {
      ok: true,
      boxSizing: borderBox ? 'border-box' : (bs === 'content-box' || bs === '' ? 'content-box' : bs),
      horizontalExtrasAllFixedPx: true,
      horizontalExtraPx: extraSum,
      horizontalExtrasHavePercent: false,
      note: `box-sizing:${borderBox ? 'border-box' : 'content-box'} with non-negative fixed px horizontal padding+border (${extraSum}px)`,
    };
  }

  // Allow % horizontal padding/border ONLY when every horizontal extra is non-negative px or % (no unresolved/intrinsic/negative)
  // and mark horizontalExtrasHavePercent=true so caller MUST prove containingBlock width fixed.
  const pxOrPercentNonNeg = [padL, padR, bLEff, bREff].every((p) => (p.kind === 'px' && p.value >= 0) || (p.kind === 'percent' && p.value >= 0));
  const hasPercent = [padL, padR, bLEff, bREff].some((p) => p.kind === 'percent');
  const bsSupported = borderBox || bs === 'content-box' || bs === '';
  if (bsSupported && pxOrPercentNonNeg) {
    return {
      ok: true,
      boxSizing: borderBox ? 'border-box' : 'content-box',
      horizontalExtrasAllFixedPx: false,
      horizontalExtrasHavePercent: hasPercent,
      note: `box-sizing:${borderBox ? 'border-box' : 'content-box'} has percentage horizontal padding/border — requires proven fixed containing block width`,
    };
  }
  return { ok: false, reason: `box-sizing:${bs} with non-px/unresolved/negative horizontal padding or border` };
}

function checkMinMaxForElement(map, opts) {
  const minL = classifyLength(map.get('min-width'), 'auto');
  const maxL = classifyLength(map.get('max-width'), 'none');
  let minKind = minL.kind;
  if (minL.kind === 'keyword') {
    if (minL.value === 'auto') {
      minKind = opts.isFlexOrGridItem ? 'auto-flex-grid' : 'px';
    } else {
      return { ok: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_WIDTH_INTRINSIC_OR_AUTO, detail: `min-width:${minL.raw} is content-dependent or unproven keyword` };
    }
  } else if (minL.kind === 'px') {
    if (minL.value < 0) {
      return { ok: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_MAX_CONFLICT, detail: `negative min-width:${minL.raw} invalid` };
    }
  } else if (minL.kind === 'percent') {
    if (!opts.containingBlockFixed || minL.value < 0) {
      return { ok: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_WIDTH_INTRINSIC_OR_AUTO, detail: `min-width:${minL.raw} (% of unproven containing block)` };
    }
  } else {
    return { ok: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_WIDTH_INTRINSIC_OR_AUTO, detail: `min-width:${minL.raw || minL.value} unresolved` };
  }

  if (maxL.kind !== 'none' && maxL.kind !== 'px' && maxL.kind !== 'percent') {
    return { ok: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_MAX_CONFLICT, detail: `max-width:${maxL.raw || maxL.value} is intrinsic/unresolved` };
  }
  if (maxL.kind === 'percent' && (!opts.containingBlockFixed || maxL.value < 0)) {
    return { ok: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_MAX_CONFLICT, detail: `max-width:${maxL.raw} (% of unproven containing block)` };
  }
  return { ok: true, minL, maxL, minKind, minAutoContent: minKind === 'auto-flex-grid' };
}

function flexInfoOf(map) {
  const fgS = map.get('flex-grow');
  const fsS = map.get('flex-shrink');
  const fbRawExplicit = map.get('flex-basis');
  const fgRaw = fgS !== undefined ? normVal(fgS) : '0';
  const fsRaw = fsS !== undefined ? normVal(fsS) : '1';
  const fbRaw = fbRawExplicit !== undefined ? normVal(fbRawExplicit) : 'auto';
  const fg = NUM_RE.test(fgRaw) ? Number(fgRaw) : NaN;
  const fs = NUM_RE.test(fsRaw) ? Number(fsRaw) : NaN;
  return { fg, fs, fgRaw, fsRaw, fbRaw, fbExplicit: fbRawExplicit !== undefined, fbL: classifyLength(fbRaw, 'auto') };
}

function evaluateElementWidth(map, env) {
  // map already has resolved `display` (global keywords resolved, UA fallback applied, flex/grid blockification applied)
  // and resolved `position` for this node. env: { cbFixed, cbLabel, label, isFlexItem, flexMainAxisHorizontal, isGridItem, gridTrackFixedPx, gridTrackLabel, parentAlignItems }
  const display = map.get('display');
  const position = map.get('position');
  const ev = [];

  if (display === null || display === undefined) {
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.DISPLAY_UNRESOLVED, evidence: [`display:inherit on ${env.label} with unknown parent display (cannot resolve computed display)`] };
  }
  if (display === 'none') return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.DISPLAY_NONE, evidence: [`display:none on ${env.label}`] };
  if (display === 'contents') return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.DISPLAY_CONTENTS, evidence: [`display:contents on ${env.label} has no own principal box`] };
  if (display === 'inline') {
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.INLINE_NON_BLOCKIFIED, evidence: [`display:inline (computed) ignores css width and shrink-wraps text (${env.label})`] };
  }
  if (display === 'table' || display === 'inline-table') {
    const tl = normVal(map.get('table-layout') || 'auto');
    if (tl !== 'fixed') {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.SHRINK_TO_FIT, evidence: [`display:${display} has table-layout:${tl} (auto table layout widens with content); explicit table-layout:fixed required`] };
    }
  } else if (!PROVEN_DISPLAY_TYPES.has(display)) {
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.DISPLAY_UNPROVEN_TYPE, evidence: [`display:${display} is a table-internal/ruby/other display type not proven for fixed width isolation (${env.label})`] };
  }

  const wm = map.get('writing-mode') ? normVal(map.get('writing-mode')) : 'horizontal-tb';
  if (wm === 'inherit') {
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.WRITING_MODE_VERTICAL, evidence: [`writing-mode:inherit not statically resolved (${env.label})`] };
  }
  if (wm !== 'horizontal-tb' && wm !== '' && wm !== 'initial' && wm !== 'unset' && wm !== 'revert' && wm !== 'revert-layer') {
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.WRITING_MODE_VERTICAL, evidence: [`writing-mode:${wm} swaps inline/block axes`] };
  }

  const isOutOfFlow = position === 'absolute' || position === 'fixed';
  const asFlexItem = Boolean(env.isFlexItem) && !isOutOfFlow;
  const asGridItem = Boolean(env.isGridItem) && !isOutOfFlow;

  const mm = checkMinMaxForElement(map, { isFlexOrGridItem: asFlexItem || asGridItem, containingBlockFixed: env.cbFixed });
  if (!mm.ok) return { fixed: false, reasonCode: mm.reasonCode, evidence: [mm.detail] };

  const box = analyzeBoxSizing(map);
  if (!box.ok) return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.BOX_MODEL_UNPROVEN, evidence: [box.reason] };
  if (box.horizontalExtrasHavePercent && !env.cbFixed) {
    return {
      fixed: false,
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.CONTAINING_BLOCK_WIDTH_UNPROVEN,
      evidence: ["horizontal padding/border contains percentage values which resolve against containing block width, and containing block width is not proven fixed (" + env.cbLabel + ")"],
    };
  }

  const wL = classifyLength(map.get('width'), 'auto');
  const maxLessThanPx = (targetPx, sourceLabel) => {
    if (mm.maxL.kind === 'px' && mm.maxL.value < targetPx) {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MAX_WIDTH_LESS_THAN_WIDTH, evidence: [`max-width:${mm.maxL.raw} (${mm.maxL.value}px) < ${sourceLabel} (${targetPx}px) — conservative conflict rejection`] };
    }
    return null;
  };

  // 1) Flex item in horizontal main axis (row / row-reverse): flex-basis and flex-grow/shrink govern main (horizontal) size.
  if (asFlexItem && env.parentWritingMode !== undefined && env.parentWritingMode !== 'horizontal-tb') {
    return {
      fixed: false,
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_UNPROVEN_FLEX,
      evidence: ['flex container parent computed writing-mode is "' + (env.parentWritingMode || 'unknown') + '" (!== horizontal-tb); flex-direction physical axis mapping differs'],
    };
  }
  if (asFlexItem && env.flexMainAxisHorizontal !== false) {
    if (mm.minAutoContent) {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_AUTO_MIN_WIDTH, evidence: [`flex item ${env.label} has min-width:auto (automatic minimum content size can enlarge item on main axis)`] };
    }
    const flex = flexInfoOf(map);

    // Non-auto flex-basis takes precedence over CSS width (CSS Flexbox §9.2).
    // Note: max-content/min-content/fit-content/content classify as keyword/other kinds — only exact 'auto'
    // (and its CSS-wide equivalents initial/unset/revert) means "use width"; EVERY other basis must be fixed px.
    const isAutoBasis = !flex.fbExplicit || flex.fbRaw === 'auto' || flex.fbRaw === 'initial' || flex.fbRaw === 'unset' || flex.fbRaw === 'revert' || flex.fbRaw === 'revert-layer';
    if (!isAutoBasis) {
      if (flex.fbL.kind !== 'px' || flex.fbL.value < 0) {
        return {
          fixed: false,
          reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_BASIS_CONTENT_DEPENDENT,
          evidence: [`flex item ${env.label} flex-basis:${flex.fbRaw} is non-auto and not a fixed px length (percent/content/max-content/min-content/unresolved basis takes precedence over width:${wL.raw || 'auto'})`],
        };
      }
      // Fixed px flex-basis:
      if (!(Number.isFinite(flex.fs) && flex.fs === 0)) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_SHRINKABLE, evidence: [`flex item flex-basis:${flex.fbRaw} has flex-shrink:${flex.fsRaw} (can shrink below basis)`] };
      }
      if (!(Number.isFinite(flex.fg) && flex.fg === 0)) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_UNPROVEN_FLEX, evidence: [`flex item flex-basis:${flex.fbRaw} has flex-grow:${flex.fgRaw} != 0 (can stretch into leftover space affected by sibling text)`] };
      }
      const maxBad = maxLessThanPx(flex.fbL.value, `flex-basis:${flex.fbRaw}`);
      if (maxBad) return maxBad;
      const minPx = mm.minL.kind === 'px' ? Math.max(0, mm.minL.value) : 0;
      const finalPx = Math.max(minPx, flex.fbL.value);
      return {
        fixed: true,
        widthPx: finalPx,
        mode: 'flex-basis-px',
        reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_FIXED_BASIS_MIN_ZERO,
        evidence: [
          `flex item fixed flex-basis:${flex.fbRaw} + flex-grow:0 + flex-shrink:0 + non-auto min-width:${map.get('min-width')} locks main size to ${finalPx}px`,
          box.note,
        ],
      };
    }

    // flex-basis: inherit is unresolvable without parent flex-basis -> conservatively false.
    if (flex.fbExplicit && flex.fbL.kind === 'keyword' && flex.fbL.value === 'inherit') {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_UNPROVEN_FLEX, evidence: [`flex-basis:inherit requires parent computed flex-basis (not statically resolved)`] };
    }

    // flex-basis: auto -> flex base size uses `width` property; if width is also auto, base size is max-content (content-dependent).
    if (wL.kind === 'px' && wL.value >= 0) {
      if (!(Number.isFinite(flex.fs) && flex.fs === 0)) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_SHRINKABLE, evidence: [`flex item width:${wL.raw} has flex-shrink:${flex.fsRaw} (default 1 shrinks item below width)`] };
      }
      if (!(Number.isFinite(flex.fg) && flex.fg === 0)) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_UNPROVEN_FLEX, evidence: [`flex item width:${wL.raw} has flex-grow:${flex.fgRaw} != 0 (stretches into leftover main-axis space)`] };
      }
      const maxBad = maxLessThanPx(wL.value, `width:${wL.raw}`);
      if (maxBad) return maxBad;
      const minPx = mm.minL.kind === 'px' ? Math.max(0, mm.minL.value) : 0;
      const finalPx = Math.max(minPx, wL.value);
      return {
        fixed: true,
        widthPx: finalPx,
        mode: 'flex-fixed-px',
        reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_FIXED_PX_WIDTH_LOCKED,
        evidence: [
          `flex item width:${wL.raw} with flex-basis:auto, flex-shrink:0, flex-grow:0, explicit min-width:${map.get('min-width')} inside fixed-width flex container`,
          box.note,
        ],
      };
    }

    if (wL.kind === 'percent') {
      if (wL.value < 0) return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_MAX_CONFLICT, evidence: [`negative width:${wL.raw}`] };
      if (!(Number.isFinite(flex.fs) && flex.fs === 0)) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_SHRINKABLE, evidence: [`flex item width:${wL.raw} has flex-shrink:${flex.fsRaw} != 0`] };
      }
      if (!(Number.isFinite(flex.fg) && flex.fg === 0)) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_UNPROVEN_FLEX, evidence: [`flex item width:${wL.raw} (basis auto) has flex-grow:${flex.fgRaw} != 0; free-space growth changes item width`] };
      }
      if (!env.cbFixed) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.PERCENTAGE_UNPROVEN_CONTAINING_BLOCK, evidence: [`flex item width:${wL.raw} inside unproven-width flex container (${env.cbLabel})`] };
      }
      return {
        fixed: true,
        widthPx: null,
        percentOfCb: wL.value,
        mode: 'flex-percent-width',
        reasonCode: INTRINSIC_WIDTH_REASON_CODES.ANCESTOR_100_PERCENT_CHAIN,
        evidence: [`flex item width:${wL.raw} (flex-basis:auto) with flex-grow:0 flex-shrink:0 and non-auto min-width resolves against fixed flex container width`],
      };
    }

    // width is auto/intrinsic/keyword inside flex item with auto basis:
    if (wL.kind === 'keyword' && wL.value === 'auto') {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_UNPROVEN_FLEX, evidence: [`flex item width:auto and flex-basis:auto sizes to content (max-content flex base) and flex-grow:${flex.fgRaw}`] };
    }
    // Fall through to common non-px width diagnostics below.
  }

  // 2) Grid item: width:100% (and any % width) is relative to the grid area / track, NOT the container border-box!
  if (asGridItem) {
    if (mm.minAutoContent || normVal(map.get('min-width') || 'auto') === 'auto') {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.GRID_ITEM_AUTO_MIN_WIDTH, evidence: [`grid item ${env.label} has min-width:auto (automatic minimum content size can exceed the track) — require explicit min-width:0px`] };
    }
    if (env.gridTrackFixedPx !== true) {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.GRID_TRACK_WIDTH_UNPROVEN, evidence: [`grid item ${env.label} containing block is its grid area (track width), not container width; track width not proven fixed px (${env.gridTrackLabel || 'unproven grid track'})`] };
    }
    if (wL.kind === 'percent') {
      if (wL.value < 0) return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_MAX_CONFLICT, evidence: [`negative width:${wL.raw}`] };
      if (mm.maxL.kind === 'px' && env.gridTrackWidthPx !== null && mm.maxL.value < (env.gridTrackWidthPx * wL.value / 100)) {
        return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MAX_WIDTH_LESS_THAN_WIDTH, evidence: [`max-width:${mm.maxL.raw} smaller than grid track percentage width`] };
      }
      return {
        fixed: true,
        widthPx: env.gridTrackWidthPx !== null && env.gridTrackWidthPx !== undefined ? (env.gridTrackWidthPx * wL.value) / 100 : null,
        percentOfCb: wL.value,
        mode: 'grid-track-percent',
        reasonCode: INTRINSIC_WIDTH_REASON_CODES.ANCESTOR_100_PERCENT_CHAIN,
        evidence: [`grid item width:${wL.raw} with min-width non-auto resolves against proven fixed px grid track (${env.gridTrackLabel})`],
      };
    }
    if (wL.kind === 'px' && wL.value >= 0) {
      const maxBad = maxLessThanPx(wL.value, `width:${wL.raw}`);
      if (maxBad) return maxBad;
      return {
        fixed: true,
        widthPx: wL.value,
        mode: 'grid-track-fixed-px',
        reasonCode: INTRINSIC_WIDTH_REASON_CODES.FIXED_PX_BLOCK_WIDTH,
        evidence: [`grid item explicit width:${wL.raw} with min-width non-auto inside proven fixed px grid track (${env.gridTrackLabel})`],
      };
    }
  }

  // 3) Normal non-flex-item (or column-direction flex cross-axis non-flex-sized element): css width fixed px.
  if (wL.kind === 'px') {
    const wVal = wL.value;
    if (wVal < 0) return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_MAX_CONFLICT, evidence: [`negative width:${wL.raw}`] };
    const maxBad = maxLessThanPx(wVal, `width:${wL.raw}`);
    if (maxBad) return maxBad;
    const minPx = mm.minL.kind === 'px' ? Math.max(0, mm.minL.value) : 0;
    const finalPx = Math.max(minPx, wVal);
    return {
      fixed: true,
      widthPx: finalPx,
      mode: 'fixed-px',
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.FIXED_PX_BLOCK_WIDTH,
      evidence: [
        `width:${wL.raw} (${wVal}px) is fixed px on non-flex-item (${env.label}, display:${display})`,
        minPx > wVal ? `min-width:${mm.minL.raw} clamps to fixed ${finalPx}px (still text-independent)` : box.note,
      ],
    };
  }

  // Percentage width against fixed containing block.
  if (wL.kind === 'percent') {
    if (wL.value < 0) return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_MAX_CONFLICT, evidence: [`negative width:${wL.raw}`] };
    if (!env.cbFixed) {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.PERCENTAGE_UNPROVEN_CONTAINING_BLOCK, evidence: [`width:${wL.raw} but containing block width is not proven fixed (${env.cbLabel || 'unknown containing block'})`] };
    }
    return {
      fixed: true,
      widthPx: null,
      percentOfCb: wL.value,
      mode: 'percent-of-fixed-cb',
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.ANCESTOR_100_PERCENT_CHAIN,
      evidence: [`width:${wL.raw} resolves against proven fixed containing block (${env.cbLabel}), independent of text length`, box.note],
    };
  }

  // min-width === max-width identical fixed px lock.
  if (wL.kind === 'keyword' && wL.value === 'auto' && mm.minL.kind === 'px' && mm.maxL.kind === 'px' && mm.minL.value >= 0 && mm.minL.value === mm.maxL.value) {
    return {
      fixed: true,
      widthPx: mm.minL.value,
      mode: 'min-max-lock',
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.MIN_MAX_PX_LOCK,
      evidence: [`width:auto locked by min-width:${mm.minL.raw} === max-width:${mm.maxL.raw} (${mm.minL.value}px)`, box.note],
    };
  }

  if (wL.kind === 'unresolved') {
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.WIDTH_UNRESOLVED_EXPRESSION, evidence: [`width:${wL.raw} uses var()/calc()/min()/max()/clamp() — not statically proven`] };
  }
  if (wL.kind === 'non-px') {
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.WIDTH_NON_PX_LENGTH, evidence: [`width:${wL.raw} is a non-px unit (em/rem/vw/ch...) — font/viewport dependent`] };
  }
  if (wL.kind === 'keyword' && wL.value !== 'auto') {
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.WIDTH_INTRINSIC_KEYWORD, evidence: [`width:${wL.raw} is an intrinsic/stretch sizing keyword`] };
  }
  if (wL.kind === 'keyword' && wL.value === 'auto') {
    const floatVal = normVal(map.get('float') || 'none');
    const isShrinkWrapBox = (display === 'inline-block' || display === 'inline-flex' || display === 'inline-grid')
      || floatVal === 'left' || floatVal === 'right'
      || (position === 'absolute' && (normVal(map.get('left') || 'auto') === 'auto' || normVal(map.get('right') || 'auto') === 'auto'));
    if (isShrinkWrapBox) {
      return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.SHRINK_TO_FIT, evidence: [`width:auto on shrink-to-fit box (${display}, float:${floatVal}, position:${position}) sizes to text intrinsic width`] };
    }
    return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.WIDTH_AUTO, evidence: [`width:auto is auto/fill-available width — conservatively not proven without fixed lock (${env.label})`] };
  }
  return { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.UNPROVEN_WIDTH, evidence: [`width:${wL.raw || wL.kind} could not be proven text-independent`] };
}

function parseFixedPxTrackList(rawValue) {
  if (rawValue === undefined || rawValue === null) return null;
  const v = normVal(rawValue);
  if (!v || v === 'none' || v === 'auto' || GLOBAL_KEYWORDS.has(v)) return null;
  if (v.includes('repeat(') || v.includes('minmax(') || v.includes('fit-content(') || v.includes('subgrid') || v.includes('masonry')) return null;
  const tokens = splitWhitespaceTopLevel(v);
  if (tokens.length === 0) return null;
  const out = [];
  for (const t of tokens) {
    const px = parsePxStrict(t);
    if (px === null || px < 0) return null;
    out.push(px);
  }
  return out;
}

function readGridLineStart(map) {
  const raw = map.get('grid-column-start');
  if (raw === undefined) return null;
  const v = normVal(raw);
  if (v === 'auto' || GLOBAL_KEYWORDS.has(v)) return null;
  if (/^\d+$/.test(v)) return Number(v);
  return 'unsupported';
}

function resolveGridTrackWidth(parentMap, childMap, childStructural) {
  void childStructural;
  if (!parentMap) return { fixed: false, label: 'no grid parent map' };
  const colEndRaw = childMap.get('grid-column-end');
  if (colEndRaw !== undefined) {
    const e = normVal(colEndRaw);
    if (e !== 'auto') {
      return { fixed: false, label: `grid-column-end:${e} explicitly set (span/range placement conservatively rejected)` };
    }
  }
  const lineStart = readGridLineStart(childMap);
  if (lineStart === 'unsupported') return { fixed: false, label: 'grid-column-start value not a plain positive integer line number' };

  // Only prove tracks for explicitly positioned positive integer column lines (grid-column-start: N).
  // Auto-placed items conservatively fall back to false (L2 layout) rather than guessing placement.
  if (typeof lineStart !== 'number' || lineStart <= 0) {
    return { fixed: false, label: 'grid item has auto column placement (grid-column-start not an explicit positive integer); pass grid-column-start to prove a specific fixed px track' };
  }

  const areasRaw = parentMap.get('grid-template-areas');
  if (areasRaw !== undefined && normVal(areasRaw) !== "none") {
    return { fixed: false, label: "grid-template-areas is non-none (explicit area grid placement affects track mapping and is conservatively unproven)" };
  }
  const colNumber = lineStart;
  const explicitTracks = parseFixedPxTrackList(parentMap.get('grid-template-columns'));
  if (explicitTracks && colNumber <= explicitTracks.length) {
    return { fixed: true, widthPx: explicitTracks[colNumber - 1], label: `grid-template-columns track #${colNumber} = ${explicitTracks[colNumber - 1]}px` };
  }

  // Beyond explicit tracks: implicit columns only proven when grid-auto-columns is a single fixed px track.
  const autoCols = parseFixedPxTrackList(parentMap.get('grid-auto-columns'));
  if (autoCols && autoCols.length === 1) {
    return { fixed: true, widthPx: autoCols[0], label: `grid-auto-columns single fixed track ${autoCols[0]}px at column ${colNumber}` };
  }
  return { fixed: false, label: `grid-template-columns:${parentMap.get('grid-template-columns') || 'auto (default)'} / grid-auto-columns:${parentMap.get('grid-auto-columns') || 'auto'} do not prove a fixed px track for column ${colNumber}` };
}

function checkNegativeOrAutoMargin(map) {
  for (const k of ['margin-left', 'margin-right']) {
    const raw = map.get(k);
    if (raw === undefined) continue;
    const l = classifyLength(raw, '0');
    if (l.kind === 'px' && l.value < 0) return `${k}:${raw} negative margin shifts outer box position`;
    if (l.kind === 'keyword' && l.value === 'auto') return `${k}:auto margin absorbs leftover space`;
    if (l.kind !== 'px' && l.kind !== 'percent') return `${k}:${raw} unresolved margin`;
  }
  return null;
}

function checkPositionConstraints(map, cbFixed, cbWidthPx) {
  const pos = normVal(map.get('position') || 'static');
  if (pos !== 'absolute' && pos !== 'fixed') return null;

  const lRaw = map.get('left');
  const rRaw = map.get('right');
  const l = lRaw !== undefined ? normVal(lRaw) : 'auto';
  const r = rRaw !== undefined ? normVal(rRaw) : 'auto';
  const lAuto = l === 'auto' || l === 'initial' || l === 'unset';
  const rAuto = r === 'auto' || r === 'initial' || r === 'unset';

  // Left+right both non-auto over-constrains position/width: conservatively refuse.
  if (!lAuto && !rAuto) {
    return `position:${pos} has both left:${lRaw} and right:${rRaw} non-auto (over-constrained horizontal placement/size)`;
  }
  // Percentage left/right requires proven fixed CB width:
  if ((!lAuto && classifyLength(l, 'auto').kind === 'percent' && !cbFixed)
    || (!rAuto && classifyLength(r, 'auto').kind === 'percent' && !cbFixed)) {
    return `position:${pos} uses percentage left/right (${lRaw}/${rRaw}) with unproven containing block width`;
  }
  // Unresolved left/right expressions rejected:
  for (const [label, val, isAuto] of [['left', l, lAuto], ['right', r, rAuto]]) {
    if (isAuto) continue;
    const lInfo = classifyLength(val, 'auto');
    if (lInfo.kind !== 'px' && lInfo.kind !== 'percent') {
      return `position:${pos} has unresolved ${label}:${val} (not fixed px or %)`;
    }
  }
  // Static-position drift: out-of-flow element with BOTH left and right auto positions itself after preceding
  // inline/block siblings whose widths depend on text -> box position changes with text. Refuse conservatively.
  if (pos === 'absolute' && lAuto && rAuto) {
    return 'position:absolute has both left:auto and right:auto (static position depends on preceding content flow)';
  }
  void cbWidthPx;
  return null;
}

function checkSlotTextSideEffects(map, opts, slot, pseudoSelectors) {
  const advisories = [];
  if (slot) {
    if (slot.hasFirstLine === true || slot.hasFirstLineRule === true || slot.hasEmptySelector === true || slot.hasHasSelector === true) {
      return { ok: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.TEXT_STATE_PSEUDO_UNSAFE, detail: "slot declares hasFirstLine/hasEmptySelector/hasHasSelector flag (pen-run.mjs:395-397)" };
    }
  }
  if (pseudoSelectors && pseudoSelectors.length > 0) {
    return { ok: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.TEXT_STATE_PSEUDO_UNSAFE, detail: "slot matches content-sensitive pseudo selector(s)" };
  }
  const dir = normVal(map.get("direction") || "ltr");
  if (dir === "rtl" || dir === "inherit" || dir === "unproven" || dir === "auto") {
    return { ok: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.DIRECTION_RTL_NOT_L1_COMPATIBLE, detail: "computed direction:" + dir + " rejected for L1 by M26 pen-run.mjs:407-409 (needsLayout=true, layoutReason=direction-rtl)" };
  }
  const ws = normVal(map.get("white-space") || "normal");
  const nowrapOk = NO_WRAP_WHITE_SPACES.has(ws);
  if (opts.requireNoWrap === true && !nowrapOk) {
    return { ok: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.WHITE_SPACE_WRAP_UNFIXED_LINES, detail: "white-space:" + ws + " allows wrapping (requireNoWrap:true)" };
  }
  if (!nowrapOk) advisories.push("advisory: white-space:" + ws + " can wrap lines when text exceeds width (gated by pen-run.mjs:410-412)");
  const overflowShorthand = map.get("overflow") !== undefined ? normVal(map.get("overflow")) : "";
  const ox = map.get("overflow-x") !== undefined ? normVal(map.get("overflow-x")) : (overflowShorthand || "visible");
  const pos = normVal(map.get("position") || "static");
  const containRaw = map.get("contain") !== undefined ? normVal(map.get("contain")) : "";
  const hasPaintContain = containRaw !== "" && containRaw.split(/\s+/).some((t) => t === "paint" || t === "strict" || t === "content");
  const clipped = CLIP_OVERFLOW.has(ox) || hasPaintContain || pos === "fixed";
  const requireClip = opts.requireOverflowClip === true || opts.allowOverflowVisible === false;
  if (!clipped && requireClip) {
    return { ok: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.OVERFLOW_VISIBLE_NO_CONTAIN, detail: "overflow-x:" + ox + " has no hidden/clip/scroll/auto or size containment" };
  }
  if (!clipped) advisories.push("advisory: overflow-x:" + ox + " has no overflow clip");
  return { ok: true, advisories };
}

function blockifyDisplayForContainerItem(display) {
  if (display === "inline") return "block";
  if (display === "inline-block") return "block";
  if (display === "inline-flex") return "flex";
  if (display === "inline-grid") return "grid";
  if (display === "inline-table") return "table";
  return display;
}

function resolveGlobalDisplay(rawDisplay, uaDisplay, parentResolvedDisplay, hasKnownDomParent) {
  if (rawDisplay === undefined || rawDisplay === null || rawDisplay === "") return uaDisplay;
  const r = normVal(rawDisplay);
  // CSS Cascading: initial/unset resolve to the property's initial value ('inline'), NOT UA display.
  // Only revert/revert-layer roll back to UA origin (and revert-layer is conservative here since @layer rules are non-flat).
  if (r === "initial" || r === "unset") return LONGHAND_INITIAL_VALUES.display;
  if (r === "revert" || r === "revert-layer") return uaDisplay;
  if (r === "inherit") return hasKnownDomParent ? parentResolvedDisplay : null;
  return r;
}

function resolveGlobalPosition(rawPos, parentResolvedPos, hasKnownDomParent) {
  if (rawPos === undefined || rawPos === null || rawPos === "") return "static";
  const r = normVal(rawPos);
  if (r === "initial" || r === "unset" || r === "revert" || r === "revert-layer") return "static";
  if (r === "inherit") return hasKnownDomParent ? parentResolvedPos : null;
  return r;
}

// CSS containing-block establishment outside position:relative/absolute/sticky/fixed (CSS Transforms 1 §3,
// CSS Filter Effects, CSS Containment, CSS Contain container-type):
function createsContainingBlock(styleMap) {
  if (!styleMap) return true; // missing style info -> assume may create CB (conservative)
  const checkNonNone = (prop) => {
    if (!styleMap.has(prop)) return false;
    const v = normVal(styleMap.get(prop));
    if (v === '' || v === 'none' || v === 'initial' || v === 'unset' || v === 'revert' || v === 'revert-layer') return false;
    return true;
  };
  if (checkNonNone('transform')) return true;
  if (checkNonNone('translate')) return true;
  if (checkNonNone('scale')) return true;
  if (checkNonNone('rotate')) return true;
  if (checkNonNone('filter')) return true;
  if (checkNonNone('backdrop-filter')) return true;
  if (checkNonNone('perspective')) return true;

  if (styleMap.has('will-change')) {
    const wc = normVal(styleMap.get('will-change'));
    if (wc !== 'auto' && wc !== 'initial' && wc !== 'unset' && wc !== '') {
      // will-change:transform/opacity/scroll-position etc. — 'opacity' alone does not create CB, but conservatively
      // accept non-auto will-change only as CB if it mentions transform/filter/perspective or is multi-token unknown;
      // task rule: treat will-change non-'auto' containing transform/filter/perspective OR conservative non-auto as CB.
      if (/transform|filter|perspective|translate|scale|rotate/.test(wc)) return true;
      return true; // conservative per instruction: non-'auto' will-change treated as possible CB
    }
  }

  if (styleMap.has('contain')) {
    const c = normVal(styleMap.get('contain'));
    if (c !== '' && c !== 'none' && c !== 'initial' && c !== 'unset') {
      return true; // layout/paint/strict/content/size contain all create CB (size containment too for descendants box CB rules conservatively)
    }
  }
  if (styleMap.has('container-type')) {
    const ct = normVal(styleMap.get('container-type'));
    if (ct !== '' && ct !== 'normal' && ct !== 'initial' && ct !== 'unset') return true;
  }
  return false;
}

function runSlotProof(slot, ctx, opts, prepared) {
  // 1) Stylesheet-level blockers (independent of strictSelectorCoverage — 宁漏勿错):
  if (prepared.runtimePseudoWidthRules && prepared.runtimePseudoWidthRules.length > 0) {
    return {
      proven: false,
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.RUNTIME_PSEUDO_STATE_WIDTH_RULE,
      evidence: [`width-affecting rules use runtime/state pseudo-class(es) whose match changes with user interaction (hover/focus/etc.): ${prepared.runtimePseudoWidthRules.slice(0, 5).join(' | ')}`],
    };
  }
  if (prepared.allShorthandRules && prepared.allShorthandRules.length > 0) {
    return {
      proven: false,
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.ALL_SHORTHAND_RESET,
      evidence: [`rules contain CSS 'all' shorthand that resets display/width/containing-block properties: ${prepared.allShorthandRules.slice(0, 4).join(' | ')}`],
    };
  }
  if (prepared.unmodeledDeclRules && prepared.unmodeledDeclRules.length > 0) {
    return {
      proven: false,
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.UNMODELED_LAYOUT_PROPERTY,
      evidence: [`rules contain properties/shorthands outside the modeled longhand/shorthand + inert decorative whitelist (cannot rule out width/display/containing-block override): ${prepared.unmodeledDeclRules.slice(0, 5).join(' | ')}`],
    };
  }
  if (prepared.unprovenWidthRules.length > 0) {
    return {
      proven: false,
      reasonCode: opts.strictSelectorCoverage === true ? INTRINSIC_WIDTH_REASON_CODES.UNSAFE_RULE_SELECTOR : INTRINSIC_WIDTH_REASON_CODES.UNSAFE_WIDTH_RULE_SELECTOR,
      evidence: [`width-affecting rule selectors cannot be statically evaluated: ${prepared.unprovenWidthRules.slice(0, 4).join(' | ')}`],
    };
  }

  if (slot && (slot.pseudoElement || slot.pseudo === true || slot.isPseudo === true || slot.isPseudoSlot === true)) {
    return { proven: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.PSEUDO_ELEMENT_SLOT, evidence: ['slot targets a pseudo-element, not a normal element box'] };
  }

  const model = prepareNodesModel(ctx, slot);
  const located = findTargetAndAncestors(slot, ctx, model);
  if (located.cycle) {
    return { proven: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.ANCESTOR_CYCLE, evidence: ['cycle detected in ancestor/parent chain'] };
  }
  if (located.prevConflictDetails && located.prevConflictDetails.length > 0) {
    return {
      proven: false,
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.CONTEXT_SOURCE_CONFLICT,
      evidence: located.prevConflictDetails.slice(0, 6),
    };
  }

  const chainInfos = located.rootChainInfos.slice();
  if (located.targetInfo) {
    chainInfos.push(located.targetInfo);
  } else {
    chainInfos.push({
      node: slot || {},
      flatIdx: null,
      ancestorNodesNearestFirst: located.rootChainInfos.length > 0 ? located.rootChainInfos.slice().reverse().map((r) => r.node) : (Array.isArray(ctx.ancestors) ? ctx.ancestors : []),
      ancestorStructuresNearestFirst: [],
      prevSiblingNodes: [],
      structural: undefined,
      syntheticTarget: true,
      knowsAncestorsForSelf: Array.isArray(ctx.ancestors) || Array.isArray(slot.ancestors),
      knowsPrevSiblingsForSelf: false,
    });
  }

  const attrConflictDetails = [];
  for (let i = 0; i < chainInfos.length; i += 1) {
    const nd = chainInfos[i].node;
    const tagLabel = (i === chainInfos.length - 1 ? 'target' : 'chain[' + i + ']');
    const clsI = resolveClassInfo(nd, model.stringsPool);
    if (clsI.conflict) attrConflictDetails.push(tagLabel + ' class attribute sources conflict: ' + clsI.sources.join(' vs ') + ' (single DOM class attribute required)');
    const styI = resolveInlineStyleInfo(nd);
    if (styI.conflict) attrConflictDetails.push(tagLabel + ' style attribute sources conflict (distinct inline style sources cannot be overlaid into one DOM style attribute)');
    const idI = resolveIdInfo(nd);
    if (idI.conflict) attrConflictDetails.push(tagLabel + ' id attribute sources conflict: ' + idI.sources.join(' vs '));
    const dirI = resolveDirInfo(nd);
    if (dirI.conflict) attrConflictDetails.push(tagLabel + ' dir attribute sources conflict: ' + dirI.sources.join(' vs '));
  }
  if (attrConflictDetails.length > 0) {
    return { proven: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.ATTRIBUTE_SOURCE_CONFLICT, evidence: attrConflictDetails };
  }

  const lastIdx = chainInfos.length - 1;
  const maps = [];
  const allUncertain = [];
  const allUnmodeled = [];
  const allAllReset = [];

  for (let i = 0; i < chainInfos.length; i += 1) {
    const info = chainInfos[i];
    const resolved = computeResolvedStyleMap(info, prepared.flatRules, model, opts, {
      knowsAncestors: (info.ancestorNodesNearestFirst && info.ancestorNodesNearestFirst.length > 0) || Boolean(info.knowsAncestorsForSelf),
      knowsPrevSiblings: Boolean(info.knowsPrevSiblingsForSelf && !info.prevOrderAmbiguous),
      externalAboveUnknown: Boolean(located.externalAboveUnknown),
      externalPrevUnknown: !info.knowsPrevSiblingsForSelf || Boolean(info.prevOrderAmbiguous),
      contextPrevOrderAmbiguous: Array.isArray(info.ancestorNodesNearestFirst)
        && info.ancestorNodesNearestFirst.some((n) => {
          const fIdx = model.hasNodes && n ? (model.rawIndexOf.has(n) ? model.rawIndexOf.get(n) : model.flat.indexOf(n)) : -1;
          if (fIdx >= 0) return false; // internal model-derived siblings are exact nearest-first
          return Boolean(Array.isArray(n && n.prevSiblings) && computeSummaryPrevSiblingsForNode(n, model, model.stringsPool) === null);
        }),
      isTargetNode: i === lastIdx,
    });
    let mapEntry;
    if (i === lastIdx) {
      mapEntry = applySlotStyleOverlay(resolved, slot, opts);
    } else {
      mapEntry = resolved;
    }
    for (const u of mapEntry.uncertainSelectors || []) allUncertain.push(`${i === lastIdx ? 'target' : `chain[${i}]`}: ${u}`);
    for (const u of mapEntry.unmodeledMatchedProps || []) allUnmodeled.push(`${i === lastIdx ? 'target' : `chain[${i}]`}: ${u}`);
    for (const u of mapEntry.allMatched || []) allAllReset.push(`${i === lastIdx ? 'target' : `chain[${i}]`}: ${u}`);
    maps.push(mapEntry);
  }

  if (allAllReset.length > 0) {
    return { proven: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.ALL_SHORTHAND_RESET, evidence: [`'all' shorthand present on matched inline style / rules: ${allAllReset.slice(0, 5).join(' | ')}`] };
  }
  if (allUnmodeled.length > 0) {
    return { proven: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.UNMODELED_LAYOUT_PROPERTY, evidence: [`unmodeled CSS properties present on chain elements (outside safe inert decorative whitelist): ${allUnmodeled.slice(0, 6).join(' | ')}`] };
  }
  const softUncertainBlocker = allUncertain.length > 0
    ? {
      proven: false,
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.SELECTOR_UNCERTAIN_WIDTH_RULE,
      evidence: [`width-affecting CSS rule selectors evaluated with uncertain=true: ${allUncertain.slice(0, 5).join(' | ')}`],
    }
    : null;

  const domParentIndexOf = (idx) => {
    const info = chainInfos[idx];
    if (info.flatIdx !== null && model.hasNodes) {
      const pFlat = model.parentIdx[info.flatIdx];
      if (pFlat !== null && pFlat !== undefined) {
        for (let j = idx - 1; j >= 0; j -= 1) {
          if (chainInfos[j].flatIdx === pFlat) return j;
        }
      }
    }
    const obj = info.node;
    const pObj = obj && (obj.parentNode || (isPlainObj(obj.parent) ? obj.parent : null));
    if (pObj && typeof pObj === 'object') {
      for (let j = idx - 1; j >= 0; j -= 1) if (chainInfos[j].node === pObj) return j;
    }
    if (idx > 0) return idx - 1;
    return -1;
  };

  const resolvedDisplayPreBlock = new Array(chainInfos.length).fill(null);
  const resolvedPositionArr = new Array(chainInfos.length).fill('static');

  for (let i = 0; i < chainInfos.length; i += 1) {
    const rawDisp = maps[i].values.get('display');
    const tag = tagOfNode(chainInfos[i].node, model.stringsPool);
    const uaDisp = uaDefaultDisplayForTag(tag);
    const dp = domParentIndexOf(i);
    const hasKnownParent = dp !== null && dp !== undefined && dp >= 0;
    const parentPreDisp = hasKnownParent ? resolvedDisplayPreBlock[dp] : null;
    resolvedDisplayPreBlock[i] = resolveGlobalDisplay(rawDisp, uaDisp, parentPreDisp, hasKnownParent);
    resolvedPositionArr[i] = resolveGlobalPosition(maps[i].values.get('position'), hasKnownParent ? resolvedPositionArr[dp] : 'static', hasKnownParent);
  }

  // Normal-flow layout parent (skips display:none and display:contents).
  const layoutParentIndexOf = (idx) => {
    for (let p = idx - 1; p >= 0; p -= 1) {
      const pd = resolvedDisplayPreBlock[p];
      if (pd === null || pd === undefined) return null;
      if (pd === 'none' || pd === 'contents') continue;
      return p;
    }
    return -1;
  };

  // Containing-block element index for position:absolute or position:fixed:
  // Returns { cbIndex: <chain index> | -1 (viewport/initial CB) | null (unproven chain), viaTransformOrCbProp: boolean, chainComplete: boolean }
  const positionedContainingBlockOf = (idx) => {
    const pos = resolvedPositionArr[idx] || 'static';
    let chainComplete = true;
    for (let p = idx - 1; p >= 0; p -= 1) {
      const pd = resolvedDisplayPreBlock[p];
      if (pd === null || pd === undefined) { chainComplete = false; break; }
      if (pd === 'none' || pd === 'contents') continue;
      const pp = resolvedPositionArr[p] || 'static';
      if (createsContainingBlock(maps[p].values)) {
        return { cbIndex: p, viaTransformOrCbProp: true, chainComplete };
      }
      if (pos === 'absolute' && pp !== 'static') {
        return { cbIndex: p, viaTransformOrCbProp: false, chainComplete };
      }
      // Task instruction for fixed: also stop at non-static positioned ancestors conservatively if CB-prop not found?
      // Note: in real CSS position:relative does NOT trap position:fixed — fixed CB is only transform/filter/CB-prop or viewport.
      // Stopping at positioned non-static ancestor for fixed is MORE conservative (its width must also be fixed if checked),
      // and NEVER makes a false positive! So follow task wording: fixed checks createsContainingBlock OR pos!==static:
      if (pos === 'fixed' && pp !== 'static') {
        return { cbIndex: p, viaTransformOrCbProp: false, chainComplete };
      }
    }
    return { cbIndex: -1, viaTransformOrCbProp: false, chainComplete };
  };

  const effectiveDisplay = new Array(chainInfos.length).fill('block');
  for (let i = 0; i < chainInfos.length; i += 1) {
    const pre = resolvedDisplayPreBlock[i];
    const pos = resolvedPositionArr[i] || 'static';
    if (pre === null || pre === undefined) { effectiveDisplay[i] = null; continue; }
    const lp = layoutParentIndexOf(i);
    const isFlexItem = lp !== null && lp !== undefined && lp >= 0 && !ABSOLUTE_POSITIONS.has(pos) && isFlexDisplay(resolvedDisplayPreBlock[lp]);
    const isGridItem = lp !== null && lp !== undefined && lp >= 0 && !ABSOLUTE_POSITIONS.has(pos) && isGridDisplay(resolvedDisplayPreBlock[lp]);
    const isOutOfFlowOrFloat = ABSOLUTE_POSITIONS.has(pos) || ['left', 'right'].includes(normVal(maps[i].values.get('float') || 'none'));
    effectiveDisplay[i] = (isFlexItem || isGridItem || isOutOfFlowOrFloat) ? blockifyDisplayForContainerItem(pre) : pre;
  }

  const resolvedFlexDirection = new Array(chainInfos.length).fill('row');
  for (let i = 0; i < chainInfos.length; i += 1) {
    const rawDir = maps[i].values.get('flex-direction');
    const r = rawDir === undefined ? 'row' : normVal(rawDir);
    if (r === 'inherit') {
      const dp = domParentIndexOf(i);
      resolvedFlexDirection[i] = (dp !== null && dp >= 0) ? resolvedFlexDirection[dp] : null;
    } else if (r === 'initial' || r === 'unset' || r === 'revert' || r === 'revert-layer' || r === '') {
      resolvedFlexDirection[i] = 'row';
    } else {
      resolvedFlexDirection[i] = r;
    }
  }

  // Resolve inherited writing-mode and direction along DOM ancestor chain (CSS inherited properties).
  const resolvedWritingMode = new Array(chainInfos.length).fill('horizontal-tb');
  for (let i = 0; i < chainInfos.length; i += 1) {
    const dp = domParentIndexOf(i);
    const parentWm = (dp !== null && dp !== undefined && dp >= 0) ? resolvedWritingMode[dp] : 'horizontal-tb';
    const rawWm = maps[i].values.get('writing-mode');
    const w = rawWm === undefined ? 'inherit' : normVal(rawWm);
    if (w === 'inherit' || w === 'unset') resolvedWritingMode[i] = parentWm;
    else if (w === 'initial' || w === 'revert' || w === 'revert-layer') resolvedWritingMode[i] = 'horizontal-tb';
    else resolvedWritingMode[i] = w;
  }

  const resolvedDirection = new Array(chainInfos.length).fill('ltr');
  for (let i = 0; i < chainInfos.length; i += 1) {
    const dp = domParentIndexOf(i);
    const parentDir = (dp !== null && dp !== undefined && dp >= 0) ? resolvedDirection[dp] : 'ltr';
    const nodeObj = chainInfos[i].node;
    const dirInfoForNode = resolveDirInfo(nodeObj);
    const dirAttrVal = dirInfoForNode.value !== undefined ? dirInfoForNode.value : null;
    let uaDir = parentDir; // default inherited direction when neither CSS direction nor valid dir attribute applies
    if (dirAttrVal === 'rtl') uaDir = 'rtl';
    else if (dirAttrVal === 'ltr') uaDir = 'ltr';
    else if (dirAttrVal !== null) {
      // dir="auto" or invalid non-empty dir attribute value: text-dependent first-strong direction -> cannot prove ltr statically.
      uaDir = 'auto';
    }

    // Author CSS declarations (rules + inline style) on direction override UA [dir] rule regardless of selector specificity:
    // maps[i].values.get('direction') already holds the winning author/inline CSS declaration value after full cascade.
    const rawDirCss = maps[i].values.get('direction');
    if (rawDirCss === undefined || rawDirCss === null || rawDirCss === '') {
      resolvedDirection[i] = uaDir;
    } else {
      const d = normVal(rawDirCss);
      if (d === 'inherit' || d === 'unset') resolvedDirection[i] = d === 'unset' ? parentDir : parentDir;
      else if (d === 'initial' || d === 'revert' || d === 'revert-layer') resolvedDirection[i] = 'ltr';
      else if (d === 'rtl' || d === 'ltr') resolvedDirection[i] = d;
      else resolvedDirection[i] = 'auto';
    }
  }

  for (let i = 0; i < chainInfos.length; i += 1) {
    const mergedVals = new Map(maps[i].values);
    if (effectiveDisplay[i] === null) mergedVals.delete('display');
    else mergedVals.set('display', effectiveDisplay[i]);
    mergedVals.set('position', resolvedPositionArr[i] === null ? 'static' : resolvedPositionArr[i]);
    if (resolvedFlexDirection[i] !== null) mergedVals.set('flex-direction', resolvedFlexDirection[i]);
    else mergedVals.set('flex-direction', 'unproven');
    if (resolvedWritingMode[i] !== null && resolvedWritingMode[i] !== undefined) mergedVals.set('writing-mode', resolvedWritingMode[i]);
    mergedVals.set('direction', resolvedDirection[i]);

    // UNIFIED SHORTHAND/LONGHAND COMPLETENESS INVARIANT CHECK:
    // After full cascade, if ANY surviving value on this element is still 'unproven' (e.g. from an unexpanded
    // var()/inherit shorthand that was NOT overridden later by a valid explicit value), reject immediately.
    const unprovenProps = [];
    for (const [prop, val] of mergedVals.entries()) {
      if (VERTICAL_ONLY_OR_COLOR_PROPS.has(prop)) continue;
      if (typeof val === 'string' && val.toLowerCase().includes('unproven')) unprovenProps.push(prop + '=' + val);
    }
    maps[i] = { ...maps[i], values: mergedVals, unprovenInEffectProps: unprovenProps };
  }

  for (let i = 0; i < chainInfos.length; i += 1) {
    const bad = maps[i].unprovenInEffectProps || [];
    if (bad.length > 0) {
      return {
        proven: false,
        reasonCode: INTRINSIC_WIDTH_REASON_CODES.UNPROVEN_VALUE_IN_EFFECT,
        evidence: ['chain[' + i + ']' + (i === lastIdx ? ' (target)' : '') + ' has final cascaded value(s) marked unproven (from var()/env()/inherit shorthand or longhand not resolved statically): ' + bad.slice(0, 6).join(', ')],
      };
    }
  }

  const externalCbPx = opts.containingBlockWidthPx !== undefined ? opts.containingBlockWidthPx
    : (ctx.containingBlockWidthPx !== undefined ? ctx.containingBlockWidthPx : null);
  const viewportWidthPx = opts.viewportWidthPx !== undefined ? opts.viewportWidthPx
    : (ctx.viewportWidthPx !== undefined ? ctx.viewportWidthPx : null);
  const hasExternalFixedCb = typeof externalCbPx === 'number' && Number.isFinite(externalCbPx) && externalCbPx >= 0;
  const hasFixedViewport = typeof viewportWidthPx === 'number' && Number.isFinite(viewportWidthPx) && viewportWidthPx >= 0;

  const results = new Array(chainInfos.length).fill(null);
  const cbMetaByIndex = new Array(chainInfos.length).fill(null);

  const cbEnvForNode = (idx) => {
    const pos = resolvedPositionArr[idx] || 'static';
    const lp = layoutParentIndexOf(idx);

    if (pos === 'fixed' || pos === 'absolute') {
      const pcb = positionedContainingBlockOf(idx);
      cbMetaByIndex[idx] = { ...pcb, layoutParentIdx: lp };
      if (!pcb.chainComplete) {
        return {
          cbFixed: false,
          cbLabel: `unproven ancestor display state above ${pos} target (missing/inherit display)`,
          isFlexItem: false,
          isGridItem: false,
          cbNodeIndex: null,
        };
      }
      if (pcb.cbIndex >= 0) {
        const pr = results[pcb.cbIndex];
        return {
          cbFixed: Boolean(pr && pr.fixed),
          cbLabel: `${pos} containing block ancestor chain[${pcb.cbIndex}] (${pcb.viaTransformOrCbProp ? 'CB-forming property' : 'positioned'}, width ${pr && pr.fixed ? 'proven fixed' : 'unproven'})`,
          isFlexItem: false,
          isGridItem: false,
          cbNodeIndex: pcb.cbIndex,
        };
      }
      if (!pcb.chainComplete || !located.knowsAncestors) {
        return { cbFixed: false, cbLabel: "incomplete DOM ancestor chain above out-of-flow target (unreported transform ancestors possible)", isFlexItem: false, isGridItem: false, cbNodeIndex: null };
      }
      // Viewport / initial containing block fallback: allowed ONLY because chainComplete && knowsAncestors && no CB-forming ancestor above:
      return {
        cbFixed: hasFixedViewport || (pos === 'absolute' && hasExternalFixedCb),
        cbLabel: pos === 'fixed'
          ? (hasFixedViewport ? `viewport (${viewportWidthPx}px)` : 'viewport (viewportWidthPx not provided)')
          : ((hasFixedViewport || hasExternalFixedCb) ? `initial containing block (${viewportWidthPx || externalCbPx}px)` : 'initial containing block (viewportWidthPx not provided)'),
        isFlexItem: false,
        isGridItem: false,
        cbNodeIndex: -1,
      };
    }

    if (lp !== null && lp !== undefined && lp >= 0) {
      const pDisp = effectiveDisplay[lp];
      const pPos = resolvedPositionArr[lp] || 'static';
      const pr = results[lp];
      const pMap = maps[lp].values;
      const parentFlexDir = resolvedFlexDirection[lp];
      const dirKnown = ['row', 'row-reverse', 'column', 'column-reverse'].includes(parentFlexDir);
      const mainAxisHorizontal = parentFlexDir === 'row' || parentFlexDir === 'row-reverse';
      const trackInfo = isGridDisplay(pDisp) ? resolveGridTrackWidth(pMap, maps[idx].values, chainInfos[idx].structural || buildStructuralForFlatIdx(chainInfos[idx].flatIdx, model, null)) : null;
      return {
        cbFixed: Boolean(pr && pr.fixed),
        cbLabel: `containing block chain[${lp}] (display:${pDisp}, width ${pr && pr.fixed ? 'proven fixed' : 'unproven'})`,
        isFlexItem: isFlexDisplay(pDisp),
        flexDirectionUnproven: isFlexDisplay(pDisp) && (!dirKnown || resolvedWritingMode[lp] !== 'horizontal-tb'),
        flexMainAxisHorizontal: mainAxisHorizontal,
        parentFlexDirection: parentFlexDir,
        parentWritingMode: resolvedWritingMode[lp] || null,
        isGridItem: isGridDisplay(pDisp),
        gridTrackFixedPx: trackInfo ? trackInfo.fixed : false,
        gridTrackWidthPx: trackInfo && trackInfo.widthPx !== undefined ? trackInfo.widthPx : null,
        gridTrackLabel: trackInfo ? trackInfo.label : null,
        cbNodeIndex: lp,
      };
    }

    const isDocRootNode = Boolean((idx === 0 && located.isExplicitDocRoot) || (chainInfos[idx].node && chainInfos[idx].node.isDocumentRoot === true));
    return {
      cbFixed: hasExternalFixedCb || hasFixedViewport,
      cbLabel: hasExternalFixedCb ? `explicit containingBlockWidthPx=${externalCbPx}px` : (hasFixedViewport ? `viewport (${viewportWidthPx}px)` : 'unproven root containing block'),
      isFlexItem: false,
      isGridItem: false,
      layoutParentUnproven: !isDocRootNode,
      cbNodeIndex: -1,
    };
  };

  for (let i = 0; i < chainInfos.length; i += 1) {
    const map = maps[i].values;
    const disp = effectiveDisplay[i];
    if (disp === null || disp === undefined) {
      results[i] = { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.DISPLAY_UNRESOLVED, display: null, evidence: [`chain[${i}] display could not be resolved (display:inherit with unknown parent display)`] };
      continue;
    }
    if (disp === 'none') {
      results[i] = { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.DISPLAY_NONE, display: disp, evidence: [`chain[${i}] display:none`] };
      continue;
    }
    if (disp === 'contents') {
      results[i] = { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.DISPLAY_CONTENTS, display: disp, evidence: [`chain[${i}] display:contents (transparent box, skipped for child containing block)`] };
      continue;
    }
    const env = cbEnvForNode(i);
    const evaluated = evaluateElementWidth(map, { ...env, label: i === lastIdx ? 'slot element' : `chain[${i}]` });
    results[i] = { ...evaluated, display: disp };
    if (i !== lastIdx && env.layoutParentUnproven && results[i].fixed && !ABSOLUTE_POSITIONS.has(resolvedPositionArr[i] || 'static')) {
      results[i] = {
        fixed: false,
        reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_PARENT_UNPROVEN,
        display: disp,
        evidence: [...(results[i].evidence || []), `chain[${i}] in-flow layout parent above known chain is unproven (cannot rule out flex/grid item shrink/auto-min-size changing chain[${i}] width with text)`],
      };
    }

    // For out-of-flow elements, evaluateElementWidth doesn't check % horizontal padding / left+right overconstraint:
    // enforce right here for every chain element (and stricter below for target):
    if (ABSOLUTE_POSITIONS.has(resolvedPositionArr[i] || 'static')) {
      const posIssue = checkPositionConstraints(map, env.cbFixed);
      if (posIssue) {
        results[i] = { fixed: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.POSITION_CONSTRAINT_UNSAFE, display: disp, evidence: [...(evaluated.evidence || []), posIssue] };
      } else {
        const box = analyzeBoxSizing(map);
        const lCls = classifyLength(map.get('width'), 'auto');
        const minCls = classifyLength(map.get('min-width'), 'auto');
        const maxCls = classifyLength(map.get('max-width'), 'none');
        const needsFixedCbForPercent = (box.ok && box.horizontalExtrasHavePercent)
          || lCls.kind === 'percent' || minCls.kind === 'percent' || maxCls.kind === 'percent';
        if (needsFixedCbForPercent && !env.cbFixed) {
          results[i] = {
            fixed: false,
            reasonCode: INTRINSIC_WIDTH_REASON_CODES.CONTAINING_BLOCK_WIDTH_UNPROVEN,
            display: disp,
            evidence: [...(evaluated.evidence || []), `position:${resolvedPositionArr[i]} element uses percentage horizontal padding/width/min/max-width but its containing block (${env.cbLabel}) width is not proven fixed`],
          };
        }
      }
    }
  }

  const targetCbEnv = cbEnvForNode(lastIdx);
  // Flex-item property consistency guard on target:
  {
    const pos = resolvedPositionArr[lastIdx] || 'static';
    const lp = layoutParentIndexOf(lastIdx);
    const parentIsFlex = lp !== null && lp !== undefined && lp >= 0 && !ABSOLUTE_POSITIONS.has(pos) && isFlexDisplay(effectiveDisplay[lp]);
    if (!parentIsFlex && !ABSOLUTE_POSITIONS.has(pos)) {
      const tMap = maps[lastIdx].values;
      const hasFlexItemProp = tMap.get('flex-shrink') !== undefined || tMap.get('flex-grow') !== undefined || tMap.get('flex-basis') !== undefined;
      if (hasFlexItemProp) {
        return {
          proven: false,
          reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_PARENT_UNPROVEN,
          evidence: [`target declares flex item property (flex-shrink:${tMap.get('flex-shrink')}, flex-grow:${tMap.get('flex-grow') || '0'}, flex-basis:${tMap.get('flex-basis') || 'auto'}) but parent layout container is not proven display:flex/inline-flex`],
        };
      }
    }
  }
  if (targetCbEnv.flexDirectionUnproven) {
    return { proven: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_UNPROVEN_FLEX, evidence: [`flex container parent flex-direction:${targetCbEnv.parentFlexDirection} not known — cannot determine main axis`] };
  }

  const targetRes = results[lastIdx];
  if (!targetRes || !targetRes.fixed) {
    return {
      proven: false,
      reasonCode: targetRes ? targetRes.reasonCode : INTRINSIC_WIDTH_REASON_CODES.UNPROVEN_WIDTH,
      evidence: targetRes ? targetRes.evidence : ['no target width resolved'],
    };
  }

  // Verify containing-block chain for ALL positioning modes when width depends on containing block:
  // - normal-flow target: every layout ancestor chain link must have fixed width (proven above).
  // - out-of-flow target: its true containing block must be proven fixed whenever width/padding/min/max/left/right
  //   reference it by percentage (already checked above via env.cbFixed and targetRes.fixed).
  const tMap = maps[lastIdx].values;
  const targetPos = resolvedPositionArr[lastIdx] || 'static';
  if (ABSOLUTE_POSITIONS.has(targetPos)) {
    const metaCb = cbMetaByIndex[lastIdx];
    // Ensure we traced through real DOM ancestors (if target had DOM parent not in chainInfos, domParentIndexOf flags it):
    const directDp = domParentIndexOf(lastIdx);
    if (directDp !== null && directDp >= 0 && metaCb && metaCb.cbIndex === -1) {
      // All ancestors in chain had no CB props; if there are known DOM ancestors they were all visited in chainInfos.
    }
  }

  const marginIssue = checkNegativeOrAutoMargin(tMap);
  if (marginIssue) {
    return { proven: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.MARGIN_UNSAFE, evidence: [...targetRes.evidence, marginIssue] };
  }

  const sideEffects = checkSlotTextSideEffects(tMap, opts, slot, maps[lastIdx].pseudoSelectors || []);
  if (!sideEffects.ok) {
    return { proven: false, reasonCode: sideEffects.reasonCode, evidence: [...targetRes.evidence, sideEffects.detail] };
  }

  if (softUncertainBlocker) return softUncertainBlocker;

  if (targetCbEnv.layoutParentUnproven && !ABSOLUTE_POSITIONS.has(targetPos)) {
    return {
      proven: false,
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.FLEX_ITEM_PARENT_UNPROVEN,
      evidence: [...targetRes.evidence, 'in-flow target direct layout parent is missing from known chain or its display is unresolved (layoutParentIndexOf -1/null); cannot hardcode isFlexItem:false/isGridItem:false because default flex-shrink:1 + min-width:auto or grid auto track/min-width:auto can make used width depend on text'],
    };
  }

  const evidence = [...targetRes.evidence, ...sideEffects.advisories];
  if (opts.allowComputedStyleOverlay !== true && ((slot && slot.computedStyle != null) || (located.targetInfo && located.targetInfo.node && located.targetInfo.node.computedStyle != null))) {
    evidence.push('note: computedStyle fields were present but ignored by default (pass allowComputedStyleOverlay:true only for trusted static precomputed declarations)');
  }

  const out = { proven: true, reasonCode: targetRes.reasonCode, evidence };
  if (targetRes.widthPx !== null && targetRes.widthPx !== undefined) out.provenWidthPx = targetRes.widthPx;
  else if (targetRes.percentOfCb !== undefined) out.widthPercentOfContainingBlock = targetRes.percentOfCb;
  return out;
}

function hasSlotOwnStyles(slot, opts) {
  if (!slot || typeof slot !== 'object') return false;
  if (slot.style != null) return true;
  if (opts && opts.allowComputedStyleOverlay === true && slot.computedStyle != null) return true;
  return false;
}

function normalizeCtx(styleContext) {
  if (styleContext === undefined || styleContext === null) return { ctx: {}, invalid: false };
  if (Array.isArray(styleContext)) return { ctx: { rules: styleContext }, invalid: false };
  if (typeof styleContext === 'string') return { ctx: { cssText: styleContext }, invalid: false };
  if (isPlainObj(styleContext)) return { ctx: styleContext, invalid: false };
  return { ctx: {}, invalid: true };
}

function isTextSlotDescriptor(slot) {
  if (!slot || typeof slot !== 'object') return false;
  const kind = slot.kind !== undefined ? slot.kind : (slot.type !== undefined ? slot.type : slot.slotKind);
  if (kind === 1) return true;
  if (typeof kind === 'string') return kind.toLowerCase().replace(/[_\-\s]/g, '') === 'text';
  return slot.textSlot === true || slot.isTextSlot === true;
}

function slotKindText(slot) {
  if (!slot || typeof slot !== 'object') return String(slot);
  const kind = slot.kind !== undefined ? slot.kind : (slot.type !== undefined ? slot.type : slot.slotKind);
  return String(kind);
}

/**
 * Statically prove that a text slot's CSS box width is independent of its text content length.
 * Conservative "better miss than false-positive" safety contract (see docs/04 §6.2.5 and M26 pen-run.mjs).
 *
 * Pure function, browser-safe (zero node:* imports), never mutates inputs.
 * Only explicit CSS declarations (`node.style` / `slot.style` / matched static CSS rules) are trusted by default;
 * runtime scalar fields like `slot.width` never override CSS, and `computedStyle` is ignored unless
 * `options.allowComputedStyleOverlay === true`.
 */
export function proveIntrinsicWidthIsolation(slot, styleContext, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (!isTextSlotDescriptor(slot)) {
    return {
      proven: false,
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.NOT_TEXT_SLOT,
      evidence: [`slot kind/type '${slotKindText(slot)}' is not a text slot`],
    };
  }

  const norm = normalizeCtx(styleContext);
  if (norm.invalid) {
    return { proven: false, reasonCode: INTRINSIC_WIDTH_REASON_CODES.INVALID_STYLE_CONTEXT, evidence: [`styleContext must be an object, rules array, or CSS string (got ${typeof styleContext})`] };
  }

  const ctx = { ...norm.ctx };
  for (const k of ['containingBlockWidthPx', 'viewportWidthPx']) {
    if (opts[k] !== undefined && ctx[k] === undefined) ctx[k] = opts[k];
  }
  let effSlot = slot;
  if (opts.allowComputedStyleOverlay === true && opts.computedStyle && slot.computedStyle === undefined) {
    effSlot = { ...slot, computedStyle: opts.computedStyle };
  }

  const ruleBag = normalizeRuleList(ctx, opts);
  const hasSlotStyles = hasSlotOwnStyles(effSlot, opts);
  const hasNodeTree = Boolean(
    ctx.node || ctx.element || Array.isArray(ctx.nodes) || Array.isArray(ctx.elements)
    || Array.isArray(ctx.ancestors) || (effSlot && Array.isArray(effSlot.ancestors))
    || (effSlot && isPlainObj(effSlot.node)) || (effSlot && isPlainObj(effSlot.element)),
  );

  if (!ruleBag.sawStyleSheet && !hasSlotStyles && !hasNodeTree) {
    return {
      proven: false,
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.NO_STYLE_CONTEXT,
      evidence: ['no CSS rules, node.style/slot.style, or node/ancestor style chain provided — static prover never guesses without CSS evidence'],
    };
  }

  if (ruleBag.nonFlat) {
    return {
      proven: false,
      reasonCode: INTRINSIC_WIDTH_REASON_CODES.CONDITIONAL_CSS_UNRESOLVED,
      evidence: ['styleContext contains conditional group rules (@media/@supports/@container/@layer or non-style rule.type) whose activation state is not statically known; pre-filter active rules'],
    };
  }

  return runSlotProof(effSlot, ctx, opts, ruleBag);
}

/**
 * Prove intrinsic width isolation for all slots across an array of template descriptors.
 * Pure JS (browser-safe, no node: imports, does not mutate inputs).
 */
export function proveTemplatesIntrinsicWidth(templates, styleContext, options = {}) {
  if (!Array.isArray(templates)) throw new TypeError('proveTemplatesIntrinsicWidth: templates must be an array');
  const opts = options && typeof options === 'object' ? options : {};
  const perTemplate = [];
  const flat = [];
  let slotCount = 0;
  let textSlotCount = 0;
  let provenCount = 0;

  for (let ti = 0; ti < templates.length; ti += 1) {
    const tpl = templates[ti] || {};
    const slots = Array.isArray(tpl.slots) ? tpl.slots : [];
    let baseCtx = styleContext;
    if (isPlainObj(styleContext) && isPlainObj(styleContext.byTemplate)) {
      const key = tpl.templateSourceId !== undefined ? tpl.templateSourceId : (tpl.templateId !== undefined ? tpl.templateId : (tpl.name !== undefined ? tpl.name : ti));
      if (styleContext.byTemplate[key] !== undefined) baseCtx = styleContext.byTemplate[key];
    }
    const tplCtx = isPlainObj(baseCtx) ? { ...baseCtx } : { rules: baseCtx };
    if (!tplCtx.nodes) {
      const tplNodes = Array.isArray(tpl.nodes) ? tpl.nodes : (tpl.layout && Array.isArray(tpl.layout.nodes) ? tpl.layout.nodes : undefined);
      if (tplNodes) tplCtx.nodes = tplNodes;
    }
    if (!tplCtx.rules && !tplCtx.styleRules) {
      if (Array.isArray(tpl.styleRules)) tplCtx.rules = tpl.styleRules;
      else if (Array.isArray(tpl.rules)) tplCtx.rules = tpl.rules;
    }

    const tProofs = [];
    for (let si = 0; si < slots.length; si += 1) {
      const s = slots[si] || {};
      slotCount += 1;
      const isText = isTextSlotDescriptor(s);
      const res = proveIntrinsicWidthIsolation(s, tplCtx, opts);
      const entry = {
        templateIndex: ti,
        templateSourceId: tpl.templateSourceId !== undefined ? String(tpl.templateSourceId) : undefined,
        slotIndex: si,
        name: s.name !== undefined ? String(s.name) : `slot_${si}`,
        slotKind: isText ? 'text' : String(s.kind !== undefined ? s.kind : s.type),
        proven: Boolean(res.proven),
        reasonCode: res.reasonCode,
        evidence: Array.isArray(res.evidence) ? res.evidence.slice() : [],
      };
      if (res.provenWidthPx !== undefined) entry.provenWidthPx = res.provenWidthPx;
      if (res.widthPercentOfContainingBlock !== undefined) entry.widthPercentOfContainingBlock = res.widthPercentOfContainingBlock;
      if (isText) {
        textSlotCount += 1;
        if (entry.proven) provenCount += 1;
      }
      tProofs.push(entry);
      flat.push(entry);
    }
    perTemplate.push({
      templateIndex: ti,
      templateSourceId: tpl.templateSourceId !== undefined ? String(tpl.templateSourceId) : undefined,
      proofs: tProofs,
    });
  }

  return {
    version: INTRINSIC_WIDTH_PROOF_VERSION,
    summary: {
      templateCount: templates.length,
      slotCount,
      textSlotCount,
      provenCount,
      unprovenTextCount: textSlotCount - provenCount,
    },
    proofs: flat,
    templates: perTemplate,
  };
}

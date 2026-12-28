/**
 * Computed-style service for the virtual window: a `getComputedStyle` surface
 * backed by the air-style resolver cascade.
 *
 * Contract (M903):
 * - Each call returns a fresh read-only snapshot declaration captured at call
 *   time. Mutating the document afterwards does not change an already
 *   returned snapshot; call again to poll for new values (the usual game
 *   pattern for animation-restart checks). Writes to the snapshot are
 *   ignored. `getPropertyPriority` always returns the empty string, matching
 *   computed declarations in browsers.
 * - Property access uses camelCase IDL names (`animationName`,
 *   `transitionDuration`, `transform`); `getPropertyValue` accepts kebab-case
 *   or camelCase names. Custom properties (`--name`) keep their case and
 *   return their computed value: the cascaded token stream with `var()`
 *   references substituted. An unresolvable `var()` or the `initial`
 *   keyword makes the property guaranteed-invalid, so it is omitted from
 *   the snapshot and reads return the empty string; `inherit`/`unset`
 *   take the parent's computed value. Unknown camelCase reads return
 *   `undefined`; unknown `getPropertyValue` reads return the empty string.
 * - Animation and transition longhands always serialize from the structured
 *   cascade records (comma lists joined with `, `, times in seconds such as
 *   `0.2s`), falling back to CSS initial values when nothing is declared.
 *   The `animation` and `transition` shorthands return the composed
 *   shorthand text, or the empty string when every longhand is at its
 *   initial value (mirroring the air-style box-extras convention).
 * - `transform` serializes the resolved 2D matrix as `matrix(a, b, c, d, e,
 *   f)`, or `none` when unset. Values the frozen 2D matrix cannot represent
 *   (for example a perspective list) return the declared text verbatim.
 * - Lengths backed by resolver slots serialize in px (em, rem and calc()
 *   already resolve to px in the StyleRecord; vw and vh resolve against the
 *   live viewport). Percentages stay percentages for box lengths because no
 *   containing-block size is available in the bare host. Other declared
 *   length values resolve em, rem, vw, vh and calc() against the computed
 *   font-size context; unresolved values return the declared text.
 * - Pseudo-element queries (`::before` and friends, legacy `before`/`after`)
 *   resolve through the resolver pseudo cascade (including `content`); a
 *   pseudo-element with no matching rule still returns a declaration carrying
 *   values inherited from its originating element and initial values for
 *   non-inherited properties. Unknown or malformed pseudo-element names
 *   throw `TypeError`.
 *
 * Resolver integration: the service either owns a `StyleResolver` fed from
 * document style elements plus injected CSS texts (bare-host mode), or
 * borrows an externally owned resolver (assembly mode). In borrowed mode the
 * service never replaces the owner rule set; `attachResolver` late-binds a
 * resolver plus optional live-to-assembly node mapping after host creation,
 * which is the hook air-web-boot uses once its assembly resolver exists.
 * When a node mapping is supplied, resolution runs against the paired
 * assembly node so selector matching, inheritance and pseudo states reflect
 * the rendered cascade exactly.
 *
 * External stylesheets (M991): games that load all of their CSS through
 * `<link rel="stylesheet">` elements never carry it in `<style>` texts, so
 * the owned resolver also collects fetched link texts — interleaved with
 * `<style>` texts in document order, each wrapped in its `media` attribute
 * query when present — from the link element's own sheet/text carrier or
 * from injected `options.cssTexts` / `options.linkedStylesheets` entries
 * keyed by href. Media queries (attribute and `@media` alike) re-evaluate
 * against the live viewport on every resolve, so a viewport change flips
 * gated rules with no rule rebuild.
 *
 * Pure JS: no host globals, no dynamic code generation and no host builtin
 * imports are used in this module.
 */
import {
  StyleResolver,
  parseTransform,
  resolveTransformPercentMatrix,
} from '../air-style/resolver.mjs';
import {
  ANIMATION_LONGHAND_PROPS,
  TRANSITION_LONGHAND_PROPS,
  parseAnimationShorthand,
  parseAnimationLonghands,
  parseTransitionShorthand,
  parseTransitionLonghands,
  parseColor,
  parseLength,
  parseFontStyle,
  resolveLength,
  resolveVars,
  serializeAnimationShorthand,
  serializeTransitionShorthand,
} from '../air-style/values.mjs';
import { isElementNode, normalizePseudoElement } from '../air-style/selector.mjs';
import { compileCssTextsToRules } from '../air-assembly/css-text.mjs';
import {
  ALIGN,
  AUX_NONE,
  BORDER_STYLE,
  BOX_SIZING,
  DISPLAY,
  FLEX_DIRECTION,
  FLEX_WRAP,
  JUSTIFY,
  OVERFLOW,
  POINTER_EVENTS,
  POSITION,
  STYLE_U32,
  TEXT_ALIGN,
  TEXT_TRANSFORM,
  UNIT,
  VISIBILITY,
  WHITE_SPACE,
  readStyleF32,
  readStyleU32,
} from '../air-contracts/style-contract.mjs';
import { toCamelStyleProp, toKebabStyleProp } from '../air-vnode/helpers.mjs';

function reverseEnum(enumObject, overrides = {}) {
  const out = {};
  for (const key of Object.keys(enumObject)) {
    const value = enumObject[key];
    if (typeof value !== 'number') continue;
    out[value] = overrides[key] || key.toLowerCase().replace(/_/g, '-');
  }
  return Object.freeze(out);
}

const DISPLAY_NAMES = reverseEnum(DISPLAY);
const POSITION_NAMES = reverseEnum(POSITION);
const OVERFLOW_NAMES = reverseEnum(OVERFLOW);
const FLEX_DIRECTION_NAMES = reverseEnum(FLEX_DIRECTION);
const FLEX_WRAP_NAMES = reverseEnum(FLEX_WRAP);
const ALIGN_NAMES = reverseEnum(ALIGN);
const JUSTIFY_NAMES = reverseEnum(JUSTIFY);
const TEXT_ALIGN_NAMES = reverseEnum(TEXT_ALIGN);
const WHITE_SPACE_NAMES = reverseEnum(WHITE_SPACE);
const TEXT_TRANSFORM_NAMES = reverseEnum(TEXT_TRANSFORM);
const VISIBILITY_NAMES = reverseEnum(VISIBILITY);
const POINTER_EVENTS_NAMES = reverseEnum(POINTER_EVENTS);
const BOX_SIZING_NAMES = reverseEnum(BOX_SIZING);
const BORDER_STYLE_NAMES = reverseEnum(BORDER_STYLE);

const LENGTH_UNIT_SLOTS = Object.freeze({
  left: STYLE_U32.LEFT_U,
  top: STYLE_U32.TOP_U,
  right: STYLE_U32.RIGHT_U,
  bottom: STYLE_U32.BOTTOM_U,
  width: STYLE_U32.WIDTH_U,
  height: STYLE_U32.HEIGHT_U,
  'min-width': STYLE_U32.MIN_W_U,
  'max-width': STYLE_U32.MAX_W_U,
  'min-height': STYLE_U32.MIN_H_U,
  'max-height': STYLE_U32.MAX_H_U,
});

const FLOAT_PX_SLOTS = Object.freeze({
  'margin-top': STYLE_U32.MT,
  'margin-left': STYLE_U32.ML,
  'margin-right': STYLE_U32.MR,
  'margin-bottom': STYLE_U32.MB,
  'padding-top': STYLE_U32.PT,
  'padding-left': STYLE_U32.PL,
  'padding-right': STYLE_U32.PR,
  'padding-bottom': STYLE_U32.PB,
  'border-top-width': STYLE_U32.BT,
  'border-left-width': STYLE_U32.BL,
  'border-right-width': STYLE_U32.BR,
  'border-bottom-width': STYLE_U32.BB,
  'border-top-left-radius': STYLE_U32.RADIUS_TL,
  'border-top-right-radius': STYLE_U32.RADIUS_TR,
  'border-bottom-right-radius': STYLE_U32.RADIUS_BR,
  'border-bottom-left-radius': STYLE_U32.RADIUS_BL,
});

const COLOR_PROPS = new Set([
  'color',
  'background-color',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'border-color',
  'outline-color',
  'caret-color',
  'text-stroke-color',
  'column-rule-color',
  'text-decoration-color',
]);

export const COMPUTED_STYLE_PROPERTIES = Object.freeze([
  'display',
  'position',
  'visibility',
  'pointer-events',
  'box-sizing',
  'width',
  'height',
  'min-width',
  'max-width',
  'min-height',
  'max-height',
  'left',
  'top',
  'right',
  'bottom',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'margin',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'padding',
  'border-top-width',
  'border-right-width',
  'border-bottom-width',
  'border-left-width',
  'border-top-style',
  'border-right-style',
  'border-bottom-style',
  'border-left-style',
  'border-style',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'border-color',
  'border-top-left-radius',
  'border-top-right-radius',
  'border-bottom-right-radius',
  'border-bottom-left-radius',
  'border-radius',
  'color',
  'background-color',
  'background-image',
  'background-position',
  'background-size',
  'background-repeat',
  'background-attachment',
  'background-origin',
  'background-clip',
  'opacity',
  'z-index',
  'overflow-x',
  'overflow-y',
  'overflow',
  'flex-direction',
  'flex-wrap',
  'flex-grow',
  'flex-shrink',
  'flex-basis',
  'align-items',
  'justify-content',
  'row-gap',
  'column-gap',
  'gap',
  'font-size',
  'font-weight',
  'font-style',
  'font-family',
  'line-height',
  'letter-spacing',
  'word-spacing',
  'text-align',
  'text-transform',
  'white-space',
  'word-break',
  'overflow-wrap',
  'vertical-align',
  'transform',
  'transform-origin',
  'translate',
  'rotate',
  'scale',
  'perspective',
  'animation',
  'animation-name',
  'animation-duration',
  'animation-delay',
  'animation-timing-function',
  'animation-iteration-count',
  'animation-direction',
  'animation-fill-mode',
  'animation-play-state',
  'transition',
  'transition-property',
  'transition-duration',
  'transition-delay',
  'transition-timing-function',
  'filter',
  'backdrop-filter',
  'clip-path',
  'object-fit',
  'object-position',
  'cursor',
  'direction',
  'writing-mode',
  'text-shadow',
  'box-shadow',
  'font-variant-numeric',
  'text-stroke-width',
  'text-stroke-color',
  'table-layout',
  'border-collapse',
  'border-spacing',
  'caption-side',
  'empty-cells',
  'grid-template-columns',
  'grid-template-rows',
  'grid-auto-flow',
  'content',
]);

const KNOWN_PROP_SET = new Set(COMPUTED_STYLE_PROPERTIES);

const INITIAL_VALUES = Object.freeze({
  content: 'normal',
  position: 'static',
  visibility: 'visible',
  'pointer-events': 'auto',
  'box-sizing': 'content-box',
  width: 'auto',
  height: 'auto',
  'min-width': 'auto',
  'max-width': 'none',
  'min-height': 'auto',
  'max-height': 'none',
  left: 'auto',
  top: 'auto',
  right: 'auto',
  bottom: 'auto',
  'margin-top': '0px',
  'margin-right': '0px',
  'margin-bottom': '0px',
  'margin-left': '0px',
  'margin': '0px',
  'padding-top': '0px',
  'padding-right': '0px',
  'padding-bottom': '0px',
  'padding-left': '0px',
  'padding': '0px',
  'border-top-width': '0px',
  'border-right-width': '0px',
  'border-bottom-width': '0px',
  'border-left-width': '0px',
  'border-top-style': 'none',
  'border-right-style': 'none',
  'border-bottom-style': 'none',
  'border-left-style': 'none',
  'border-style': 'none',
  'border-top-left-radius': '0px',
  'border-top-right-radius': '0px',
  'border-bottom-right-radius': '0px',
  'border-bottom-left-radius': '0px',
  'border-radius': '0px',
  'background-color': 'rgba(0, 0, 0, 0)',
  'background-image': 'none',
  'background-position': '0% 0%',
  'background-size': 'auto',
  'background-repeat': 'repeat',
  'background-attachment': 'scroll',
  'background-origin': 'padding-box',
  'background-clip': 'border-box',
  opacity: '1',
  'z-index': 'auto',
  'overflow-x': 'visible',
  'overflow-y': 'visible',
  'overflow': 'visible',
  'flex-direction': 'row',
  'flex-wrap': 'nowrap',
  'flex-grow': '0',
  'flex-shrink': '1',
  'flex-basis': 'auto',
  'align-items': 'stretch',
  'justify-content': 'flex-start',
  'row-gap': 'normal',
  'column-gap': 'normal',
  'gap': 'normal',
  'font-style': 'normal',
  'font-family': '',
  'word-spacing': 'normal',
  'text-align': 'left',
  'text-transform': 'none',
  'white-space': 'normal',
  'word-break': 'normal',
  'overflow-wrap': 'normal',
  'vertical-align': 'baseline',
  'transform': 'none',
  'transform-origin': '50% 50%',
  'translate': 'none',
  'rotate': 'none',
  'scale': 'none',
  'perspective': 'none',
  'animation': '',
  'animation-name': 'none',
  'animation-duration': '0s',
  'animation-delay': '0s',
  'animation-timing-function': 'ease',
  'animation-iteration-count': '1',
  'animation-direction': 'normal',
  'animation-fill-mode': 'none',
  'animation-play-state': 'running',
  'transition': '',
  'transition-property': 'all',
  'transition-duration': '0s',
  'transition-delay': '0s',
  'transition-timing-function': 'ease',
  'filter': 'none',
  'backdrop-filter': 'none',
  'clip-path': 'none',
  'object-fit': 'fill',
  'object-position': '50% 50%',
  'cursor': 'auto',
  'direction': 'ltr',
  'writing-mode': 'horizontal-tb',
  'text-shadow': 'none',
  'box-shadow': 'none',
  'font-variant-numeric': 'normal',
  'text-stroke-width': '0px',
  'table-layout': 'auto',
  'border-collapse': 'separate',
  'border-spacing': '0px',
  'caption-side': 'top',
  'empty-cells': 'show',
  'grid-template-columns': 'none',
  'grid-template-rows': 'none',
  'grid-auto-flow': 'row',
});

function fmtNum(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  if (n === 0) return '0';
  // StyleRecord numeric slots are float32 (0.3 reads back as
  // 0.30000001192092896, 16 * 1.2 as 19.200000762939453). Keep float32's
  // ~7 significant digits so serialized CSS matches authored values.
  const abs = Math.abs(n);
  const decimals = Math.max(0, Math.min(12, 6 - Math.floor(Math.log10(abs))));
  const rounded = Number(n.toFixed(decimals));
  return String(rounded === 0 ? 0 : rounded);
}

function fmtPx(value) {
  return `${fmtNum(value)}px`;
}

function fmtSeconds(value) {
  return `${fmtNum(value)}s`;
}

function fmtColor(color) {
  if (!color || typeof color !== 'object') return 'rgba(0, 0, 0, 0)';
  const channel = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(255, Math.round(n * 255)));
  };
  const alpha = color.a === undefined ? 1 : Number(color.a);
  const r = channel(color.r);
  const g = channel(color.g);
  const b = channel(color.b);
  if (!Number.isFinite(alpha) || alpha >= 1) return `rgb(${r}, ${g}, ${b})`;
  return `rgba(${r}, ${g}, ${b}, ${fmtNum(Math.max(0, alpha))})`;
}

function isDefaultAnimationRecord(rec) {
  return rec && (rec.name === null || rec.name === undefined || (typeof rec.name === 'string' && rec.name.toLowerCase() === 'none'))
    && rec.duration === 0 && rec.delay === 0
    && rec.timingFunction === 'ease' && rec.iterationCount === 1
    && rec.direction === 'normal' && rec.fillMode === 'none' && rec.playState === 'running';
}

function isDefaultTransitionRecord(rec) {
  return rec && rec.property === 'all' && rec.duration === 0 && rec.delay === 0
    && rec.timingFunction === 'ease';
}

function recordsAllDefault(records, isDefault) {
  const list = Array.isArray(records) ? records : [records];
  return list.length > 0 && list.every((rec) => isDefault(rec));
}

function normalizePropName(input) {
  const text = String(input == null ? '' : input).trim();
  if (!text) return '';
  if (text.startsWith('--')) return text;
  if (text === 'cssFloat') return 'float';
  let kebab;
  if (text.includes('-')) {
    kebab = text.toLowerCase();
  } else if (/^[A-Z0-9_]+$/.test(text) && /[A-Z]/.test(text)) {
    const lowered = text.toLowerCase().replace(/_/g, '-');
    kebab = lowered;
    if (!lowered.includes('-')) {
      const known = COMPUTED_STYLE_PROPERTIES.find((p) => p.replace(/-/g, '') === lowered);
      if (known) kebab = known;
    }
  } else {
    kebab = text
      .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
      .toLowerCase();
  }
  kebab = kebab.replace(/^-webkit-/, '').replace(/^-moz-/, '').replace(/^-ms-/, '').replace(/^-o-/, '');
  if (kebab === 'word-wrap') return 'overflow-wrap';
  return kebab;
}

function collapse4(values) {
  const [a, b, c, d] = values;
  if (a === b && b === c && c === d) return a;
  if (a === c && b === d) return `${a} ${b}`;
  if (b === d) return `${a} ${b} ${c}`;
  return `${a} ${b} ${c} ${d}`;
}

function normalizeRecords(value) {
  if (value === null || value === undefined) return null;
  return Array.isArray(value) ? value.slice() : [value];
}

function deepClonePlain(value) {
  if (value === null || value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

function animationLonghandsFromRecords(records) {
  const list = normalizeRecords(records) || [];
  const join = (fn) => list.map(fn).join(', ');
  return {
    'animation-name': join((r) => (r.name === null || r.name === undefined ? 'none' : String(r.name))),
    'animation-duration': join((r) => fmtSeconds(r.duration === undefined ? 0 : r.duration)),
    'animation-delay': join((r) => fmtSeconds(r.delay === undefined ? 0 : r.delay)),
    'animation-timing-function': join((r) => String(r.timingFunction === undefined ? 'ease' : r.timingFunction)),
    'animation-iteration-count': join((r) => (r.iterationCount === 'infinite' ? 'infinite' : fmtNum(r.iterationCount === undefined ? 1 : r.iterationCount))),
    'animation-direction': join((r) => String(r.direction === undefined ? 'normal' : r.direction)),
    'animation-fill-mode': join((r) => String(r.fillMode === undefined ? 'none' : r.fillMode)),
    'animation-play-state': join((r) => String(r.playState === undefined ? 'running' : r.playState)),
  };
}

function transitionLonghandsFromRecords(records) {
  const list = normalizeRecords(records) || [];
  const join = (fn) => list.map(fn).join(', ');
  return {
    'transition-property': join((r) => String(r.property === undefined ? 'all' : r.property)),
    'transition-duration': join((r) => fmtSeconds(r.duration === undefined ? 0 : r.duration)),
    'transition-delay': join((r) => fmtSeconds(r.delay === undefined ? 0 : r.delay)),
    'transition-timing-function': join((r) => String(r.timingFunction === undefined ? 'ease' : r.timingFunction)),
  };
}

function unitSlotToCss(record, slot, viewport) {
  const unit = readStyleU32(record, slot);
  const value = readStyleF32(record, slot + 1);
  switch (unit) {
    case UNIT.AUTO:
      return 'auto';
    case UNIT.NONE:
      return 'none';
    case UNIT.PCT:
      return `${fmtNum(value)}%`;
    case UNIT.EM:
      return fmtPx(value * readStyleF32(record, STYLE_U32.FONT_SIZE));
    case UNIT.REM:
      return fmtPx(value * 16);
    case UNIT.VW:
      return fmtPx((value / 100) * (viewport ? viewport.width : 0));
    case UNIT.VH:
      return fmtPx((value / 100) * (viewport ? viewport.height : 0));
    case UNIT.PX:
    default:
      return fmtPx(value);
  }
}

function lookupTransformTableEntry(table, ref) {
  if (table === null || table === undefined) return undefined;
  try {
    if (typeof table === 'function') return table(ref);
    if (Array.isArray(table) || ArrayBuffer.isView(table)) return table[ref];
    if (typeof table.get === 'function') return table.get(ref);
    if (typeof table === 'object' && Object.prototype.hasOwnProperty.call(table, ref)) return table[ref];
  } catch {
    return undefined;
  }
  return undefined;
}

function sideTransformMatrix(entry, boxContext) {
  if (!entry || !entry.record) return null;
  let ref;
  try {
    ref = readStyleU32(entry.record, STYLE_U32.TRANSFORM_REF);
  } catch {
    return null;
  }
  if (ref === AUX_NONE || ref === undefined || ref === null || ref === 0xffffffff) return null;
  let raw = null;
  const holders = [entry.sideTables, entry.tables];
  for (const holder of holders) {
    if (!holder || typeof holder !== 'object') continue;
    try {
      raw = lookupTransformTableEntry(holder.transforms, ref);
      if (raw === undefined || raw === null) raw = lookupTransformTableEntry(holder.transform, ref);
    } catch {
      raw = null;
    }
    if (raw !== undefined && raw !== null) break;
    raw = null;
  }
  if (!raw) return null;
  try {
    return resolveTransformPercentMatrix(
      raw,
      boxContext && boxContext.width,
      boxContext && boxContext.height,
    );
  } catch {
    return null;
  }
}

function validMatrixSix(raw) {
  try {
    if (!Array.isArray(raw) && !ArrayBuffer.isView(raw)) return null;
    if (raw.length !== 6) return null;
    const out = [];
    for (let i = 0; i < 6; i += 1) {
      const n = Number(raw[i]);
      if (!Number.isFinite(n)) return null;
      out.push(n);
    }
    return out;
  } catch {
    return null;
  }
}

function boxDimsFromRaw(raw) {
  if (!raw || typeof raw !== 'object') return null;
  try {
    const wRaw = raw.w !== undefined ? raw.w : raw.width;
    const hRaw = raw.h !== undefined ? raw.h : raw.height;
    const w = Number(wRaw);
    const h = Number(hRaw);
    return {
      width: Number.isFinite(w) && w >= 0 ? w : undefined,
      height: Number.isFinite(h) && h >= 0 ? h : undefined,
      resolvedTransform: validMatrixSix(raw.resolvedTransform),
    };
  } catch {
    return null;
  }
}

function resolveElementBoxContext(entry, targetElement, layoutOfFn) {
  const candidates = [];
  if (entry && entry.layoutBox) candidates.push(entry.layoutBox);
  if (entry && entry.box) candidates.push(entry.box);
  const nodes = [];
  if (entry && entry.node && typeof entry.node === 'object') nodes.push(entry.node);
  if (targetElement && typeof targetElement === 'object' && !nodes.includes(targetElement)) {
    nodes.push(targetElement);
  }
  if (typeof layoutOfFn === 'function') {
    for (const node of nodes) {
      try {
        const raw = layoutOfFn(node);
        const dims = boxDimsFromRaw(raw);
        if (dims) candidates.push(raw);
      } catch { /* try next geometry source */ }
    }
  }
  for (const node of nodes) {
    if (typeof node._layoutRect === 'function') {
      try {
        const rawRect = node._layoutRect();
        if (rawRect && typeof rawRect === 'object') candidates.push(rawRect);
      } catch { /* ignore */ }
    }
  }
  // Prefer candidates that carry layout resolvedTransform or non-zero size.
  let fallbackDims = null;
  for (const raw of candidates) {
    const dims = boxDimsFromRaw(raw);
    if (!dims) continue;
    if (dims.resolvedTransform || (dims.width !== undefined && dims.width > 0)) return dims;
    if (!fallbackDims) fallbackDims = dims;
  }
  for (const node of nodes) {
    if (typeof node.getBoundingClientRect === 'function') {
      try {
        const dims = boxDimsFromRaw(node.getBoundingClientRect());
        if (dims && dims.width !== undefined && dims.width > 0) return dims;
      } catch { /* ignore */ }
    }
  }
  return fallbackDims || { width: undefined, height: undefined, resolvedTransform: null };
}

function formatMatrix(matrix) {
  return `matrix(${matrix.map(fmtNum).join(', ')})`;
}

function safeElementAttr(el, name) {
  try {
    if (el && typeof el.getAttribute === 'function') {
      const value = el.getAttribute(name);
      return value === null || value === undefined ? null : String(value);
    }
  } catch {
    return null;
  }
  return null;
}

// Text of one linked stylesheet element, from whichever carrier the host
// populated: an accessor-owned `sheet.cssText` / `sheet.text`, a
// `cssText`/`_cssText`/`sheetText` own field, or the resource text the
// document stashes alongside the link. Returns '' when the stylesheet was
// never fetched (the caller then consults injected cssTexts keyed by href).
function linkedSheetText(el) {
  if (!el || typeof el !== 'object') return '';
  try {
    const sheet = el.sheet;
    if (sheet && typeof sheet === 'object') {
      if (typeof sheet.cssText === 'string' && sheet.cssText.trim()) return sheet.cssText;
      if (typeof sheet.text === 'string' && sheet.text.trim()) return sheet.text;
      if (typeof sheet._cssText === 'string' && sheet._cssText.trim()) return sheet._cssText;
      if (Array.isArray(sheet.cssRules)) {
        const text = sheet.cssRules
          .map((rule) => (rule && typeof rule.cssText === 'string' ? rule.cssText : ''))
          .filter(Boolean)
          .join('\n');
        if (text.trim()) return text;
      }
    }
  } catch {
    // fall through to the element-level carriers below
  }
  for (const key of ['cssText', '_cssText', 'sheetText', '_sheetText', 'resourceText', '_resourceText']) {
    try {
      const value = el[key];
      if (typeof value === 'string' && value.trim()) return value;
    } catch {
      // hostile getter: try the next carrier
    }
  }
  return '';
}

function linkedSheetMedia(el) {
  const media = safeElementAttr(el, 'media');
  return media !== null && media.trim() !== '' ? media.trim() : null;
}

function isStylesheetLink(el) {
  const rel = safeElementAttr(el, 'rel');
  if (rel === null) return false;
  return rel.toLowerCase().split(/\s+/).filter(Boolean).includes('stylesheet');
}

// Wrap one stylesheet text in its `media` attribute query (when present) so
// the compiler attaches the query to every rule it produces; the resolver
// then re-evaluates it against the live viewport on every resolve. Nested
// `@media` blocks inside the text combine with the attribute query in the
// compiler.
function wrapSheetTextWithMedia(text, media) {
  if (typeof text !== 'string' || !text.trim()) return text;
  const query = typeof media === 'string' ? media.trim() : '';
  if (!query) return text;
  return `@media ${query} {\n${text}\n}`;
}

// Flatten one injected linked-stylesheet entry to its CSS text (media
// wrapped). Entries are either bare strings or
// `{ href?, url?, media?, text|cssText }` records (the shape boot's CSS
// source collection produces). Non-string / textless entries yield ''.
function linkedEntryText(entry) {
  if (typeof entry === 'string') return entry.trim() ? entry : '';
  if (!entry || typeof entry !== 'object') return '';
  const raw = typeof entry.text === 'string' && entry.text.trim()
    ? entry.text
    : (typeof entry.cssText === 'string' ? entry.cssText : '');
  if (!raw.trim()) return '';
  return wrapSheetTextWithMedia(raw, entry.media);
}

function collectDocumentStyleTexts(doc) {
  const out = [];
  if (!doc || typeof doc.querySelectorAll !== 'function') return out;
  let styles = [];
  try {
    styles = doc.querySelectorAll('style') || [];
  } catch {
    return out;
  }
  for (const el of styles) {
    const text = el && typeof el.textContent === 'string' ? el.textContent : '';
    if (text.trim()) out.push(text);
  }
  return out;
}

// Document-order stylesheet texts for the owned resolver: `<style>` element
// texts and fetched `<link rel="stylesheet">` texts interleaved in document
// order (cascade order matters when both target the same element). A link
// contributes its own sheet text when available; otherwise the injected
// `linkedTexts` entry keyed by its href/url. A link whose text is nowhere
// available contributes nothing — the resolver then falls back to UA and
// inline values for its rules, exactly as before this collection existed.
function collectDocumentStylesheetTexts(doc, linkedTexts) {
  const out = [];
  if (!doc || typeof doc.querySelectorAll !== 'function') return out;
  const injected = Array.isArray(linkedTexts) ? linkedTexts : [];
  const injectedByKey = new Map();
  for (const entry of injected) {
    if (!entry || typeof entry !== 'object') continue;
    const raw = typeof entry.text === 'string' && entry.text.trim()
      ? entry.text
      : (typeof entry.cssText === 'string' ? entry.cssText : '');
    if (!raw.trim()) continue;
    for (const key of [entry.href, entry.url]) {
      if (typeof key === 'string' && key.trim() !== '' && !injectedByKey.has(key)) {
        injectedByKey.set(key, { text: raw, media: entry.media });
      }
    }
  }
  walkStyleElements(doc, (el) => {
    const tag = el && typeof el.tagName === 'string' ? el.tagName.toLowerCase() : '';
    if (tag === 'style') {
      const text = typeof el.textContent === 'string' ? el.textContent : '';
      if (text.trim()) out.push(wrapSheetTextWithMedia(text, linkedSheetMedia(el)));
      return;
    }
    if (tag !== 'link' || !isStylesheetLink(el)) return;
    if (safeElementAttr(el, 'disabled') !== null) return;
    const href = safeElementAttr(el, 'href');
    const ownText = linkedSheetText(el);
    if (ownText.trim()) {
      out.push(wrapSheetTextWithMedia(ownText, linkedSheetMedia(el)));
      return;
    }
    if (href !== null && injectedByKey.has(href)) {
      const hit = injectedByKey.get(href);
      // The link element's own `media` attribute gates the fetched text;
      // fall back to the entry's media when the element carries none.
      out.push(wrapSheetTextWithMedia(hit.text, linkedSheetMedia(el) || hit.media));
    }
  });
  return out;
}

// Depth-first document-order walk over element nodes. Falls back to a
// tag-union query when the tree shape is unavailable (a bare node without
// childNodes), keeping <style> handling identical to the query-only path.
function walkStyleElements(doc, visit) {
  const root = doc && typeof doc === 'object' ? doc : null;
  if (!root) return;
  const seen = new Set();
  const stack = [root];
  let guard = 0;
  while (stack.length && guard < 100000) {
    guard += 1;
    const node = stack.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    if (node.nodeType === 1) visit(node);
    let children = null;
    try {
      children = node.childNodes;
    } catch {
      children = null;
    }
    if (Array.isArray(children) || ArrayBuffer.isView(children)) {
      for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
    }
  }
  if (guard >= 100000 || seen.size <= 1) {
    // No usable tree (stub document): fall back to tag queries so <style>
    // collection keeps working on query-only documents.
    try {
      for (const el of doc.querySelectorAll('style') || []) {
        if (el && typeof el === 'object' && !seen.has(el)) visit(el);
      }
    } catch {
      // best effort
    }
    try {
      for (const el of doc.querySelectorAll('link') || []) {
        if (el && typeof el === 'object' && !seen.has(el)) visit(el);
      }
    } catch {
      // best effort
    }
  }
}

const SUPPORTED_PSEUDO_ELEMENT_BASES = new Set([
  'before',
  'after',
  'first-line',
  'first-letter',
  'selection',
  'placeholder',
  'marker',
  'backdrop',
  'cue',
  'file-selector-button',
]);
const FUNCTIONAL_PSEUDO_ELEMENT_BASES = new Set(['part', 'slotted']);

function normalizePseudoArgument(pseudoElement) {
  if (pseudoElement === undefined || pseudoElement === null) return null;
  let raw;
  try {
    raw = String(pseudoElement).trim();
  } catch {
    throw new TypeError('getComputedStyle pseudo-element must be a string');
  }
  if (raw === '') return null;
  const normalized = normalizePseudoElement(raw);
  if (normalized === null) {
    throw new TypeError(`getComputedStyle pseudo-element is malformed: ${raw}`);
  }
  const openParen = normalized.indexOf('(');
  const base = openParen === -1 ? normalized.slice(2) : normalized.slice(2, openParen);
  if (openParen === -1) {
    if (!SUPPORTED_PSEUDO_ELEMENT_BASES.has(base)) {
      throw new TypeError(`getComputedStyle unknown pseudo-element: ${raw}`);
    }
  } else if (!FUNCTIONAL_PSEUDO_ELEMENT_BASES.has(base)) {
    throw new TypeError(`getComputedStyle malformed pseudo-element: ${raw}`);
  }
  return normalized;
}

function readEffective(entry) {
  return entry && entry.effective instanceof Map ? entry.effective : null;
}

function readRawCustom(entry) {
  return entry && entry.rawCustom instanceof Map ? entry.rawCustom : null;
}

// Node `style` read that cannot throw on hostile getters/Proxies.
function safeNodeStyle(node) {
  try {
    return node && typeof node === 'object' ? node.style : null;
  } catch {
    return null;
  }
}

function safeNameText(input) {
  if (input === null || input === undefined) return '';
  try {
    return String(input).trim();
  } catch {
    return '';
  }
}

// Computed custom-property value for one entry: cascade winners already won
// in the resolver, so this only substitutes var() chains (with the resolver's
// own resolveVars, same lookup it used internally) and applies the CSS-wide
// keywords. Unresolvable var() / `initial` => guaranteed-invalid (omit);
// `inherit`/`unset` => parent computed value (omit at the root).
// `parentCustomChain` is the ordered list of ancestor computed maps
// (nearest first, root last); a keyword winner walks it until a
// non-keyword computed value is found, so `inherit`/`unset` survive
// through parents that themselves resolved via a keyword.
function computeCustomValues(rawCustom, parentCustom, lookupMap, parentCustomChain) {
  const out = {};
  if (!rawCustom) return out;
  const source = lookupMap || rawCustom;
  const chain = [];
  if (parentCustom !== undefined && parentCustom !== null) chain.push(parentCustom);
  if (Array.isArray(parentCustomChain)) {
    for (const level of parentCustomChain) {
      if (level !== undefined && level !== null) chain.push(level);
    }
  }
  const parentGet = (name) => {
    for (const level of chain) {
      if (level instanceof Map) {
        if (level.has(name)) return level.get(name);
      } else if (Object.prototype.hasOwnProperty.call(level, name)) {
        return level[name];
      }
    }
    return undefined;
  };
  // A var() reference to a property whose winner on this element is a
  // CSS-wide keyword must see the keyword's computed result, not the
  // literal keyword text.
  const lookup = (name) => {
    if (!source.has(name)) return undefined;
    const raw = source.get(name);
    const kw = String(raw).trim().toLowerCase();
    if (kw === 'inherit' || kw === 'unset') return parentGet(name);
    if (kw === 'initial') return undefined;
    return raw;
  };
  for (const [name, rawValue] of rawCustom.entries()) {
    const declared = String(rawValue).trim();
    const keyword = declared.toLowerCase();
    if (keyword === 'initial') continue;
    if (keyword === 'inherit' || keyword === 'unset') {
      const inherited = parentGet(name);
      if (inherited !== undefined) out[name] = inherited;
      continue;
    }
    const resolved = resolveVars(declared, lookup);
    if (resolved === null || resolved === undefined) continue;
    out[name] = String(resolved).trim();
  }
  return out;
}

// Resolve `inherit`/`unset` custom values for a parent entry against its
// whole ancestor chain: walk `parentNode` links upward (cycle/depth
// guarded) and compute each level's map with the level above it as
// parent, nearest first. Returns `[parentComputed, grandparentComputed,
// ...]` ordered nearest-first for `computeCustomValues`. The resolver's
// own `_resolveNodeEntry` already chains `rawCustom` through the
// ancestors, so walking the DOM upward from the parent is the only
// reliable source of per-level keyword winners.
function parentCustomChainFor(parentNode, resolver, resolveOptions, safeResolveEntry) {
  const chain = [];
  const seen = new Set();
  let childComputed = null;
  let cur = parentNode;
  let depth = 0;
  while (cur && typeof cur === 'object' && !seen.has(cur) && depth < 64) {
    seen.add(cur);
    depth += 1;
    let entry = null;
    try {
      entry = safeResolveEntry ? safeResolveEntry(resolver, cur, resolveOptions) : null;
    } catch {
      entry = null;
    }
    // Entries are element records with a rawCustom side map; a compute
    // that yields no map at all stops the walk rather than guessing.
    if (!entry || !readRawCustom(entry)) break;
    const computed = computeCustomValues(readRawCustom(entry), childComputed);
    chain.push(computed);
    childComputed = computed;
    cur = cur.parentNode;
  }
  return chain;
}

function fontSizeOf(entry, fallback) {
  if (entry && Number.isFinite(entry.fontSize)) return entry.fontSize;
  return Number.isFinite(fallback) ? fallback : 16;
}

function rootFontSizeOf(entry, fallback) {
  if (entry && Number.isFinite(entry.rootFontSizeForChildren)) return entry.rootFontSizeForChildren;
  return Number.isFinite(fallback) ? fallback : 16;
}

class ComputedStyleSnapshot {
  constructor(data) {
    const values = new Map();
    for (const [key, value] of Object.entries(data.values)) {
      values.set(key, value === null || value === undefined ? '' : String(value));
    }
    const custom = new Map();
    for (const [key, value] of Object.entries(data.custom)) {
      custom.set(key, value === null || value === undefined ? '' : String(value));
    }
    const camelMap = new Map();
    for (const key of values.keys()) camelMap.set(toCamelStyleProp(key), key);
    for (const key of custom.keys()) camelMap.set(key, key);

    const self = this;
    // Internal stores live on a side object, not on the proxy target, so the
    // ownKeys trap can enumerate only CSS property names (proxy invariants
    // require ownKeys to include every own non-configurable key).
    const store = { values, custom, camelMap };
    Object.defineProperty(this, '_store', {
      value: store, writable: false, enumerable: false, configurable: true,
    });
    const target = this;
    return new Proxy(target, {
      get(obj, prop) {
        if (typeof prop !== 'string') return Reflect.get(obj, prop, obj);
        if (prop === 'cssText') return self._serializeCssText();
        if (prop === 'length') return KNOWN_PROP_SET.size;
        if (/^\d+$/.test(prop)) {
          const kebab = COMPUTED_STYLE_PROPERTIES[Number(prop)];
          return kebab === undefined ? undefined : kebab;
        }
        if (prop === 'getPropertyValue' || prop === 'getPropertyPriority' || prop === 'item') {
          return Reflect.get(obj, prop, obj);
        }
        if (prop.startsWith('--')) {
          return obj._store.custom.has(prop) ? obj._store.custom.get(prop) : undefined;
        }
        if (obj._store.camelMap.has(prop)) {
          const kebab = obj._store.camelMap.get(prop);
          if (kebab.startsWith('--')) return obj._store.custom.get(kebab);
          return obj._store.values.get(kebab);
        }
        return Reflect.get(obj, prop, obj);
      },
      set() {
        return true;
      },
      defineProperty() {
        return true;
      },
      deleteProperty() {
        return true;
      },
      has(obj, prop) {
        if (typeof prop !== 'string') return Reflect.has(obj, prop);
        if (prop === 'cssText' || prop === 'length') return true;
        if (/^\d+$/.test(prop)) return Number(prop) < KNOWN_PROP_SET.size;
        if (prop.startsWith('--')) return obj._store.custom.has(prop);
        return obj._store.values.has(prop) || obj._store.camelMap.has(prop) || Reflect.has(obj, prop);
      },
      ownKeys(obj) {
        const keys = [];
        for (const key of obj._store.values.keys()) keys.push(toCamelStyleProp(key));
        for (const key of obj._store.custom.keys()) keys.push(key);
        return keys;
      },
      getOwnPropertyDescriptor(obj, prop) {
        if (typeof prop === 'string') {
          if (prop === 'cssText') {
            return { value: self._serializeCssText(), writable: false, enumerable: true, configurable: true };
          }
          if (prop.startsWith('--')) {
            if (obj._store.custom.has(prop)) {
              return { value: obj._store.custom.get(prop), writable: false, enumerable: true, configurable: true };
            }
            return undefined;
          }
          if (obj._store.camelMap.has(prop)) {
            const kebab = obj._store.camelMap.get(prop);
            const value = kebab.startsWith('--') ? obj._store.custom.get(kebab) : obj._store.values.get(kebab);
            return { value, writable: false, enumerable: true, configurable: true };
          }
          if (obj._store.values.has(prop)) {
            return { value: obj._store.values.get(prop), writable: false, enumerable: true, configurable: true };
          }
        }
        return Reflect.getOwnPropertyDescriptor(obj, prop);
      },
    });
  }

  _serializeCssText() {
    const parts = [];
    for (const key of COMPUTED_STYLE_PROPERTIES) {
      const value = this._store.values.get(key);
      if (value !== undefined && value !== '') parts.push(`${key}: ${value};`);
    }
    for (const [key, value] of this._store.custom.entries()) {
      parts.push(`${key}: ${value};`);
    }
    return parts.join(' ');
  }

  getPropertyValue(name) {
    const text = safeNameText(name);
    if (!text) return '';
    if (text.startsWith('--')) {
      return this._store.custom.has(text) ? this._store.custom.get(text) : '';
    }
    const kebab = normalizePropName(text);
    if (this._store.values.has(kebab)) return this._store.values.get(kebab);
    return '';
  }

  getPropertyPriority() {
    return '';
  }

  item(index) {
    const kebab = COMPUTED_STYLE_PROPERTIES[Number(index)];
    return kebab === undefined ? '' : kebab;
  }
}

export { ComputedStyleSnapshot };

function buildSnapshotValues(input) {
  const {
    entry,
    originEntry,
    parentEntry,
    pseudoName,
    viewport,
    allStyleTexts,
    ownedResolver,
    targetElement,
    layoutOfFn,
  } = input;
  const values = {};
  for (const [key, value] of Object.entries(INITIAL_VALUES)) values[key] = value;
  values.display = 'block';

  const record = entry && entry.record ? entry.record : null;
  const effective = readEffective(entry);
  const eff = (prop) => (effective && effective.has(prop) ? String(effective.get(prop)) : undefined);
  const effTrim = (prop) => {
    const v = eff(prop);
    return v === undefined ? undefined : v.trim();
  };

  const fontSize = record ? readStyleF32(record, STYLE_U32.FONT_SIZE) : fontSizeOf(entry, 16);
  const rootFontSize = rootFontSizeOf(entry, fontSize);
  const parentFontSize = entry && entry.node && entry.node.parentNode && entry.node.parentNode
    ? fontSizeOf(originEntry, 16)
    : fontSize;
  const color = entry && entry.color && typeof entry.color === 'object'
    ? entry.color
    : (record
      ? {
        r: readStyleF32(record, STYLE_U32.COLOR_R),
        g: readStyleF32(record, STYLE_U32.COLOR_G),
        b: readStyleF32(record, STYLE_U32.COLOR_B),
        a: readStyleF32(record, STYLE_U32.COLOR_A),
      }
      : { r: 0, g: 0, b: 0, a: 1 });

  function declared(prop) {
    const raw = effTrim(prop);
    if (raw === undefined) return undefined;
    const low = raw.toLowerCase();
    if (low === 'initial' || low === 'unset' || low === 'revert' || low === 'revert-layer') {
      return INITIAL_VALUES[prop] !== undefined ? INITIAL_VALUES[prop] : raw;
    }
    if (low === 'inherit') {
      return raw;
    }
    return raw;
  }

  function resolveDeclaredLengthPx(prop) {
    const raw = declared(prop);
    if (raw === undefined) return undefined;
    const low = raw.toLowerCase();
    if (low === 'auto' || low === 'none' || low === 'normal') return raw;
    const len = parseLength(raw);
    if (!len) return raw;
    if (len.unit === '%') return raw;
    const px = resolveLength(len, {
      parentFontSize: fontSize,
      rootFontSize,
      viewport,
      percentBase: viewport.width,
    });
    return px === null ? raw : fmtPx(px);
  }

  function colorCss(prop) {
    const raw = declared(prop);
    if (raw !== undefined) {
      const parsed = parseColor(raw, color);
      if (parsed && raw.toLowerCase() !== 'currentcolor') return fmtColor(parsed);
      if (parsed) return fmtColor(parsed);
      return raw;
    }
    return undefined;
  }

  if (!record) {
    values['font-size'] = fmtPx(fontSize);
    values.color = fmtColor(color);
  }

  if (record) {
    values.display = DISPLAY_NAMES[readStyleU32(record, STYLE_U32.DISPLAY)] || 'block';
    values.position = POSITION_NAMES[readStyleU32(record, STYLE_U32.POSITION)] || 'static';
    for (const prop of Object.keys(LENGTH_UNIT_SLOTS)) {
      values[prop] = unitSlotToCss(record, LENGTH_UNIT_SLOTS[prop], viewport);
    }
    for (const prop of Object.keys(FLOAT_PX_SLOTS)) {
      values[prop] = fmtPx(readStyleF32(record, FLOAT_PX_SLOTS[prop]));
    }
    values['border-style'] = collapse4([
      BORDER_STYLE_NAMES[readStyleU32(record, STYLE_U32.BORDER_STYLE)] || 'none',
      BORDER_STYLE_NAMES[readStyleU32(record, STYLE_U32.BORDER_STYLE)] || 'none',
      BORDER_STYLE_NAMES[readStyleU32(record, STYLE_U32.BORDER_STYLE)] || 'none',
      BORDER_STYLE_NAMES[readStyleU32(record, STYLE_U32.BORDER_STYLE)] || 'none',
    ]);
    const oneStyle = BORDER_STYLE_NAMES[readStyleU32(record, STYLE_U32.BORDER_STYLE)] || 'none';
    values['border-top-style'] = oneStyle;
    values['border-right-style'] = oneStyle;
    values['border-bottom-style'] = oneStyle;
    values['border-left-style'] = oneStyle;
    values['border-style'] = oneStyle;
    values.color = fmtColor(color);
    values['background-color'] = fmtColor({
      r: readStyleF32(record, STYLE_U32.BG_COLOR_R),
      g: readStyleF32(record, STYLE_U32.BG_COLOR_G),
      b: readStyleF32(record, STYLE_U32.BG_COLOR_B),
      a: readStyleF32(record, STYLE_U32.BG_COLOR_A),
    });
    const borderColor = fmtColor({
      r: readStyleF32(record, STYLE_U32.BORDER_COLOR_R),
      g: readStyleF32(record, STYLE_U32.BORDER_COLOR_G),
      b: readStyleF32(record, STYLE_U32.BORDER_COLOR_B),
      a: readStyleF32(record, STYLE_U32.BORDER_COLOR_A),
    });
    values['border-top-color'] = borderColor;
    values['border-right-color'] = borderColor;
    values['border-bottom-color'] = borderColor;
    values['border-left-color'] = borderColor;
    values['border-color'] = borderColor;
    values['border-radius'] = collapse4([
      values['border-top-left-radius'],
      values['border-top-right-radius'],
      values['border-bottom-right-radius'],
      values['border-bottom-left-radius'],
    ]);
    values.margin = collapse4([
      values['margin-top'],
      values['margin-right'],
      values['margin-bottom'],
      values['margin-left'],
    ]);
    values.padding = collapse4([
      values['padding-top'],
      values['padding-right'],
      values['padding-bottom'],
      values['padding-left'],
    ]);
    values.opacity = fmtNum(readStyleF32(record, STYLE_U32.OPACITY));
    // Undeclared/`auto` z-index serializes as the CSS initial `auto`; the
    // record slot stores 0 for both cases, so only an explicit integer
    // declaration may produce a number.
    const zRaw = effTrim('z-index');
    values['z-index'] = zRaw !== undefined && /^[+-]?\d+$/.test(zRaw)
      ? String(parseInt(zRaw, 10))
      : 'auto';
    values['overflow-x'] = OVERFLOW_NAMES[readStyleU32(record, STYLE_U32.OVERFLOW_X)] || 'visible';
    values['overflow-y'] = OVERFLOW_NAMES[readStyleU32(record, STYLE_U32.OVERFLOW_Y)] || 'visible';
    values.overflow = values['overflow-x'] === values['overflow-y']
      ? values['overflow-x']
      : `${values['overflow-x']} ${values['overflow-y']}`;
    values['flex-direction'] = FLEX_DIRECTION_NAMES[readStyleU32(record, STYLE_U32.FLEX_DIR)] || 'row';
    values['flex-wrap'] = FLEX_WRAP_NAMES[readStyleU32(record, STYLE_U32.FLEX_WRAP)] || 'nowrap';
    values['align-items'] = ALIGN_NAMES[readStyleU32(record, STYLE_U32.ALIGN_ITEMS)] || 'stretch';
    values['justify-content'] = JUSTIFY_NAMES[readStyleU32(record, STYLE_U32.JUSTIFY)] || 'flex-start';
    values['flex-grow'] = fmtNum(readStyleF32(record, STYLE_U32.FLEX_GROW));
    values['flex-shrink'] = fmtNum(readStyleF32(record, STYLE_U32.FLEX_SHRINK));
    const gapX = readStyleF32(record, STYLE_U32.GAP_X);
    const gapY = readStyleF32(record, STYLE_U32.GAP_Y);
    values['column-gap'] = gapX === 0 && effTrim('column-gap') === undefined ? 'normal' : fmtPx(gapX);
    values['row-gap'] = gapY === 0 && effTrim('row-gap') === undefined ? 'normal' : fmtPx(gapY);
    if (effTrim('column-gap') !== undefined) {
      const resolved = resolveDeclaredLengthPx('column-gap');
      if (resolved !== undefined) values['column-gap'] = resolved === 'normal' ? 'normal' : resolved;
    }
    if (effTrim('row-gap') !== undefined) {
      const resolved = resolveDeclaredLengthPx('row-gap');
      if (resolved !== undefined) values['row-gap'] = resolved === 'normal' ? 'normal' : resolved;
    }
    values.gap = values['column-gap'] === values['row-gap']
      ? values['row-gap']
      : `${values['row-gap']} ${values['column-gap']}`;
    values['font-size'] = fmtPx(fontSize);
    values['font-weight'] = fmtNum(readStyleF32(record, STYLE_U32.FONT_WEIGHT));
    values['line-height'] = fmtPx(readStyleF32(record, STYLE_U32.LINE_HEIGHT));
    values['letter-spacing'] = fmtPx(readStyleF32(record, STYLE_U32.LETTER_SPACING));
    values['text-align'] = TEXT_ALIGN_NAMES[readStyleU32(record, STYLE_U32.TEXT_ALIGN)] || 'left';
    values['text-transform'] = TEXT_TRANSFORM_NAMES[readStyleU32(record, STYLE_U32.TEXT_TRANSFORM)] || 'none';
    values.visibility = VISIBILITY_NAMES[readStyleU32(record, STYLE_U32.VISIBILITY)] || 'visible';
    values['pointer-events'] = POINTER_EVENTS_NAMES[readStyleU32(record, STYLE_U32.POINTER_EVENTS)] || 'auto';
    values['box-sizing'] = BOX_SIZING_NAMES[readStyleU32(record, STYLE_U32.BOX_SIZING)] || 'content-box';
    values['white-space'] = entry && entry.whiteSpace
      ? String(entry.whiteSpace)
      : (WHITE_SPACE_NAMES[readStyleU32(record, STYLE_U32.WHITE_SPACE)] || 'normal');
    if (entry && entry.wordBreak) values['word-break'] = String(entry.wordBreak);
    if (entry && entry.overflowWrap) values['overflow-wrap'] = String(entry.overflowWrap);
    const blur = readStyleF32(record, STYLE_U32.BACKDROP_BLUR);
    if (blur > 0) values['backdrop-filter'] = `blur(${fmtPx(blur)})`;
  }

  const styleDeclValues = (name) => {
    if (pseudoName) return undefined;
    const entryStyle = safeNodeStyle(entry && entry.node);
    if (!entryStyle || typeof entryStyle.getPropertyValue !== 'function') {
      return undefined;
    }
    try {
      const v = entryStyle.getPropertyValue(name);
      return v === '' || v === null || v === undefined ? undefined : String(v);
    } catch {
      return undefined;
    }
  };

  {
    const info = input.contentInfo && typeof input.contentInfo === 'object'
      ? input.contentInfo
      : (entry && entry.contentInfo && typeof entry.contentInfo === 'object' ? entry.contentInfo : null);
    const rawContent = effTrim('content');
    const lowContent = rawContent !== undefined ? rawContent.toLowerCase() : '';
    const emptyKeyword = pseudoName ? 'none' : 'normal';
    if (lowContent === 'none' || lowContent === 'normal') {
      values.content = lowContent;
    } else if (info && info.kind === 'string') {
      if (typeof info.raw === 'string' && info.raw.trim() !== '') {
        values.content = info.raw.trim();
      } else {
        const text = typeof info.text === 'string' ? info.text : '';
        values.content = `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
      }
    } else if (info && (info.kind === 'none' || info.kind === 'normal')) {
      values.content = info.kind === 'none' ? 'none' : 'normal';
    } else if (rawContent !== undefined && rawContent !== '') {
      values.content = lowContent === 'initial' || lowContent === 'inherit' || lowContent === 'unset'
        ? emptyKeyword
        : rawContent;
    } else {
      values.content = emptyKeyword;
    }
  }

  const colorOverride = colorCss('color');
  if (colorOverride !== undefined) values.color = colorOverride;
  const bgOverride = colorCss('background-color');
  if (bgOverride !== undefined) values['background-color'] = bgOverride;
  for (const side of ['top', 'right', 'bottom', 'left']) {
    const prop = `border-${side}-color`;
    const override = colorCss(prop);
    if (override !== undefined) values[prop] = override;
  }
  const borderColorOverride = colorCss('border-color');
  if (borderColorOverride !== undefined) {
    values['border-top-color'] = borderColorOverride;
    values['border-right-color'] = borderColorOverride;
    values['border-bottom-color'] = borderColorOverride;
    values['border-left-color'] = borderColorOverride;
    values['border-color'] = borderColorOverride;
  }

  for (const prop of [
    'background-image',
    'background-position',
    'background-size',
    'background-repeat',
    'background-attachment',
    'background-origin',
    'background-clip',
    'font-family',
    'word-spacing',
    'vertical-align',
    'translate',
    'rotate',
    'scale',
    'perspective',
    'cursor',
    'direction',
    'writing-mode',
    'caption-side',
    'empty-cells',
    'table-layout',
    'border-collapse',
  ]) {
    const raw = effTrim(prop);
    if (raw !== undefined) {
      const low = raw.toLowerCase();
      values[prop] = low === 'inherit' ? raw : raw;
    }
  }

  const borderSpacingRaw = effTrim('border-spacing');
  if (borderSpacingRaw !== undefined) {
    const tokens = borderSpacingRaw.split(/\s+/).filter(Boolean);
    const resolved = tokens.map((tok) => {
      const len = parseLength(tok);
      if (!len || len.unit === '%' || len.unit === 'auto' || len.unit === 'none') return tok;
      const px = resolveLength(len, { parentFontSize: fontSize, rootFontSize, viewport, percentBase: viewport.width });
      return px === null ? tok : fmtPx(px);
    });
    values['border-spacing'] = resolved.join(' ');
  }

  const wordSpacingRaw = effTrim('word-spacing');
  if (wordSpacingRaw !== undefined && wordSpacingRaw.toLowerCase() !== 'normal' && wordSpacingRaw.toLowerCase() !== 'inherit') {
    const resolved = resolveDeclaredLengthPx('word-spacing');
    if (resolved !== undefined) values['word-spacing'] = resolved;
  }
  const letterSpacingRaw = effTrim('letter-spacing');
  if (letterSpacingRaw !== undefined && letterSpacingRaw.toLowerCase() === 'normal') {
    values['letter-spacing'] = 'normal';
  } else if (letterSpacingRaw !== undefined && record) {
    values['letter-spacing'] = fmtPx(readStyleF32(record, STYLE_U32.LETTER_SPACING));
  }

  const fontStyleRaw = effTrim('font-style');
  if (fontStyleRaw !== undefined) {
    const parsedStyle = parseFontStyle(fontStyleRaw);
    values['font-style'] = parsedStyle || fontStyleRaw;
  } else if (entry && entry.boxExtras && entry.boxExtras.fontStyle) {
    values['font-style'] = String(entry.boxExtras.fontStyle);
  }

  const flexBasisRaw = effTrim('flex-basis');
  if (entry && entry.flexBasis !== null && entry.flexBasis !== undefined) {
    const fb = entry.flexBasis;
    if (typeof fb === 'string') values['flex-basis'] = fb;
    else if (typeof fb === 'number') values['flex-basis'] = fmtPx(fb);
    else if (fb && typeof fb === 'object' && fb.unit === 'calc' && typeof fb.expression === 'string') {
      values['flex-basis'] = fb.expression;
    } else if (fb && typeof fb === 'object' && typeof fb.unit === 'string') {
      if (fb.unit === '%') values['flex-basis'] = `${fmtNum(fb.value)}%`;
      else if (fb.unit === 'px') values['flex-basis'] = fmtPx(fb.value);
      else {
        const px = resolveLength(
          { value: fb.value, unit: fb.unit },
          { parentFontSize: fontSize, rootFontSize, viewport, percentBase: viewport.width },
        );
        values['flex-basis'] = px === null ? `${fmtNum(fb.value)}${fb.unit}` : fmtPx(px);
      }
    }
  } else if (flexBasisRaw !== undefined) {
    values['flex-basis'] = flexBasisRaw.toLowerCase() === 'inherit' ? flexBasisRaw : flexBasisRaw;
  }

  const opacityRaw = effTrim('opacity');
  if (opacityRaw !== undefined && record) {
    values.opacity = fmtNum(readStyleF32(record, STYLE_U32.OPACITY));
  }

  const transformRaw = effTrim('transform');
  const transformBox = resolveElementBoxContext(entry, targetElement, layoutOfFn);
  const boxW = transformBox ? transformBox.width : undefined;
  const boxH = transformBox ? transformBox.height : undefined;
  let matrix = (transformBox && transformBox.resolvedTransform) || sideTransformMatrix(entry, transformBox);
  if (matrix) {
    values.transform = formatMatrix(matrix);
  } else if (transformRaw !== undefined && transformRaw.trim() !== '') {
    const low = transformRaw.toLowerCase();
    if (low === 'none') values.transform = 'none';
    else if (low === 'inherit') values.transform = transformRaw;
    else {
      let parsedMatrix = null;
      try {
        parsedMatrix = parseTransform(transformRaw, {
          parentFontSize,
          rootFontSize,
          viewport,
        });
      } catch {
        parsedMatrix = null;
      }
      if (parsedMatrix) {
        try {
          const resolved = resolveTransformPercentMatrix(parsedMatrix, boxW, boxH);
          values.transform = resolved ? formatMatrix(resolved) : transformRaw;
        } catch {
          values.transform = transformRaw;
        }
      } else {
        values.transform = transformRaw;
      }
    }
  } else {
    values.transform = 'none';
  }

  const transformOriginRaw = effTrim('transform-origin');
  if (transformOriginRaw !== undefined) {
    values['transform-origin'] = transformOriginRaw;
  } else if (entry && entry.boxExtras && entry.boxExtras.transformOrigin) {
    const o = entry.boxExtras.transformOrigin;
    values['transform-origin'] = o.z ? `${o.x} ${o.y} ${o.z}` : `${o.x} ${o.y}`;
  }

  let animations = null;
  let transitions = null;
  let animationText = null;
  let transitionText = null;
  if (entry && entry.animationStyle) {
    animations = entry.animationStyle.animations;
    transitions = entry.animationStyle.transitions;
  }
  if ((animations === null || animations === undefined) && effective) {
    const declsMap = {};
    let relevant = false;
    for (const p of ANIMATION_LONGHAND_PROPS) {
      if (effective.has(p)) {
        relevant = true;
        declsMap[p] = effective.get(p);
      }
    }
    if (relevant) animations = parseAnimationLonghands(declsMap);
  }
  if ((transitions === null || transitions === undefined) && effective) {
    const declsMap = {};
    let relevant = false;
    for (const p of TRANSITION_LONGHAND_PROPS) {
      if (effective.has(p)) {
        relevant = true;
        declsMap[p] = effective.get(p);
      }
    }
    if (relevant) transitions = parseTransitionLonghands(declsMap);
  }
  const animShorthandRaw = effTrim('animation');
  const transShorthandRaw = effTrim('transition');
  if (entry && entry.boxExtras) {
    if (entry.boxExtras.animation !== null && entry.boxExtras.animation !== undefined) {
      animationText = String(entry.boxExtras.animation);
    }
    if (entry.boxExtras.transition !== null && entry.boxExtras.transition !== undefined) {
      transitionText = String(entry.boxExtras.transition);
    }
  }
  if (animationText === null && animations !== null && animShorthandRaw) {
    animationText = animShorthandRaw;
  }
  if (transitionText === null && transitions !== null && transShorthandRaw) {
    transitionText = transShorthandRaw;
  }
  if (animationText === null && animations !== null) {
    if (recordsAllDefault(animations, isDefaultAnimationRecord)) {
      animationText = '';
    } else {
      const serialized = serializeAnimationShorthand(animations);
      animationText = serialized || '';
    }
  }
  if (transitionText === null && transitions !== null) {
    if (recordsAllDefault(transitions, isDefaultTransitionRecord)) {
      transitionText = '';
    } else {
      const serialized = serializeTransitionShorthand(transitions);
      transitionText = serialized || '';
    }
  }
  if (animations === null && animations === undefined) {
    const shorthandText = animShorthandRaw || styleDeclValues('animation');
    if (shorthandText) {
      const parsed = parseAnimationShorthand(shorthandText);
      if (parsed) {
        animations = parsed;
        if (animationText === null) {
          animationText = recordsAllDefault(parsed, isDefaultAnimationRecord) ? '' : shorthandText;
        }
      }
    }
  }
  if (transitions === null && transitions === undefined) {
    const shorthandText = transShorthandRaw || styleDeclValues('transition');
    if (shorthandText) {
      const parsed = parseTransitionShorthand(shorthandText);
      if (parsed) {
        transitions = parsed;
        if (transitionText === null) {
          transitionText = recordsAllDefault(parsed, isDefaultTransitionRecord) ? '' : shorthandText;
        }
      }
    }
  }
  if (animations !== null && animations !== undefined
    && recordsAllDefault(animations, isDefaultAnimationRecord)) {
    animationText = '';
  }
  if (transitions !== null && transitions !== undefined
    && recordsAllDefault(transitions, isDefaultTransitionRecord)) {
    transitionText = '';
  }

  if (animations !== null && animations !== undefined) {
    Object.assign(values, animationLonghandsFromRecords(animations));
    values.animation = animationText || '';
  } else {
    values.animation = '';
  }
  if (transitions !== null && transitions !== undefined) {
    Object.assign(values, transitionLonghandsFromRecords(transitions));
    values.transition = transitionText || '';
  } else {
    values.transition = '';
  }

  if (entry && entry.boxExtras) {
    const extras = entry.boxExtras;
    if (extras.objectFit) values['object-fit'] = String(extras.objectFit);
    if (extras.objectPosition) values['object-position'] = String(extras.objectPosition);
    if (extras.filter && extras.filter.length > 0) {
      values.filter = extras.filter.map((fn) => {
        if (fn && typeof fn.name === 'string') {
          const args = Array.isArray(fn.args) ? fn.args.join(', ') : String(fn.value !== undefined ? fn.value : '');
          return `${fn.name}(${args})`;
        }
        return String(fn);
      }).join(' ');
    }
    if (extras.backdropFilter && extras.backdropFilter.length > 0) {
      values['backdrop-filter'] = extras.backdropFilter.map((fn) => {
        if (fn && typeof fn.name === 'string') {
          const args = Array.isArray(fn.args) ? fn.args.join(', ') : String(fn.value !== undefined ? fn.value : '');
          return `${fn.name}(${args})`;
        }
        return String(fn);
      }).join(' ');
    }
    if (extras.fontVariantNumeric) {
      const fvn = extras.fontVariantNumeric;
      values['font-variant-numeric'] = Array.isArray(fvn) ? fvn.join(' ') : String(fvn);
    }
    if (extras.backgroundClip) values['background-clip'] = String(extras.backgroundClip);
  }

  const tableStyle = entry && entry.tableStyle ? entry.tableStyle : null;
  if (tableStyle) {
    if (tableStyle.tableLayout) values['table-layout'] = String(tableStyle.tableLayout);
    if (tableStyle.borderCollapse) values['border-collapse'] = String(tableStyle.borderCollapse);
    if (tableStyle.borderSpacing !== undefined && tableStyle.borderSpacing !== null && tableStyle.borderSpacing !== '') {
      const raw = String(tableStyle.borderSpacing);
      const tokens = raw.split(/\s+/).filter(Boolean);
      const resolved = tokens.map((tok) => {
        const len = parseLength(tok);
        if (!len || len.unit === '%' || len.unit === 'auto' || len.unit === 'none') return tok;
        const px = resolveLength(len, { parentFontSize: fontSize, rootFontSize, viewport, percentBase: viewport.width });
        return px === null ? tok : fmtPx(px);
      });
      values['border-spacing'] = resolved.join(' ') || raw;
    }
    if (tableStyle.captionSide) values['caption-side'] = String(tableStyle.captionSide);
    if (tableStyle.emptyCells) values['empty-cells'] = String(tableStyle.emptyCells);
  }

  const gridStyle = entry && entry.gridStyle ? entry.gridStyle : null;
  if (gridStyle) {
    if (gridStyle.autoFlow) values['grid-auto-flow'] = String(gridStyle.autoFlow);
  }

  const textStrokeWidthRaw = effTrim('text-stroke-width');
  if (textStrokeWidthRaw !== undefined) {
    const resolved = resolveDeclaredLengthPx('text-stroke-width');
    if (resolved !== undefined) values['text-stroke-width'] = resolved;
  } else if (entry && entry.textStroke && entry.textStroke.width !== undefined) {
    values['text-stroke-width'] = fmtPx(entry.textStroke.width);
  }
  const textStrokeColorRaw = effTrim('text-stroke-color');
  if (textStrokeColorRaw !== undefined) {
    const parsed = parseColor(textStrokeColorRaw, color);
    values['text-stroke-color'] = parsed ? fmtColor(parsed) : textStrokeColorRaw;
  } else if (entry && entry.textStroke && entry.textStroke.color) {
    values['text-stroke-color'] = fmtColor(entry.textStroke.color);
  }

  const filterRaw = effTrim('filter');
  if (filterRaw !== undefined) values.filter = filterRaw;
  const backdropRaw = effTrim('backdrop-filter');
  if (backdropRaw !== undefined && backdropRaw.toLowerCase() !== 'none') {
    values['backdrop-filter'] = backdropRaw;
  }
  const clipPathRaw = effTrim('clip-path');
  if (clipPathRaw !== undefined) values['clip-path'] = clipPathRaw;
  const objectFitRaw = effTrim('object-fit');
  if (objectFitRaw !== undefined) values['object-fit'] = objectFitRaw;
  const objectPositionRaw = effTrim('object-position');
  if (objectPositionRaw !== undefined) values['object-position'] = objectPositionRaw;

  for (const prop of Object.keys(LENGTH_UNIT_SLOTS)) {
    if (effective && effective.has(prop) && record) continue;
    const raw = effTrim(prop);
    if (raw === undefined) continue;
    const low = raw.toLowerCase();
    if (low === 'inherit') continue;
    if (low === 'auto' || low === 'none') {
      values[prop] = low;
      continue;
    }
    const resolved = resolveDeclaredLengthPx(prop);
    if (resolved !== undefined) values[prop] = resolved;
  }
  for (const prop of Object.keys(FLOAT_PX_SLOTS)) {
    const raw = effTrim(prop);
    if (raw === undefined) continue;
    const low = raw.toLowerCase();
    if (low === 'inherit') continue;
    if (prop.startsWith('border-') && prop.endsWith('-width')) {
      const kw = low === 'thin' ? '1' : low === 'medium' ? '3' : low === 'thick' ? '5' : null;
      if (kw !== null) {
        values[prop] = fmtPx(kw);
        continue;
      }
    }
    const resolved = resolveDeclaredLengthPx(prop);
    if (resolved !== undefined) values[prop] = resolved;
  }

  for (const prop of COMPUTED_STYLE_PROPERTIES) {
    if (values[prop] === undefined) {
      values[prop] = INITIAL_VALUES[prop] !== undefined ? INITIAL_VALUES[prop] : '';
    }
  }
  if (values['border-color'] === undefined || values['border-color'] === '') {
    values['border-color'] = values['border-top-color'] || '';
  }
  if (values['border-style'] === undefined || values['border-style'] === '') {
    values['border-style'] = values['border-top-style'] || 'none';
  }
  if (values.margin === undefined || values.margin === '') {
    values.margin = collapse4([
      values['margin-top'] || '0px',
      values['margin-right'] || '0px',
      values['margin-bottom'] || '0px',
      values['margin-left'] || '0px',
    ]);
  }
  if (values.padding === undefined || values.padding === '') {
    values.padding = collapse4([
      values['padding-top'] || '0px',
      values['padding-right'] || '0px',
      values['padding-bottom'] || '0px',
      values['padding-left'] || '0px',
    ]);
  }
  if (!values['border-radius']) {
    values['border-radius'] = collapse4([
      values['border-top-left-radius'] || '0px',
      values['border-top-right-radius'] || '0px',
      values['border-bottom-right-radius'] || '0px',
      values['border-bottom-left-radius'] || '0px',
    ]);
  }

  const rawCustom = readRawCustom(entry);
  const parentCustomComputed = computeCustomValues(
    readRawCustom(parentEntry),
    null,
    undefined,
    Array.isArray(input.parentCustomChain) ? input.parentCustomChain : undefined,
  );
  const custom = computeCustomValues(
    rawCustom,
    parentCustomComputed,
  );
  // A resolver-produced rawCustom map already carries the winning cascade
  // declarations (inline included, with CSS-wide keyword winners already
  // applied). Re-merging inline values into names missing from that map
  // would resurrect declarations that lost to an `!important` keyword
  // winner (`initial`, or `inherit`/`unset` with no inherited value),
  // which the resolver represents by omitting the name. Only synthesize from
  // inline style when the entry carries no winner map at all.
  const nodeForCustom = pseudoName ? originEntry : entry;
  if (!rawCustom && nodeForCustom && nodeForCustom.node && safeNodeStyle(nodeForCustom.node)) {
    try {
      const styleObj = safeNodeStyle(nodeForCustom.node);
      const entries = typeof styleObj._entriesArray === 'function' ? styleObj._entriesArray() : null;
      if (Array.isArray(entries)) {
        const inlineCustom = new Map();
        for (const item of entries) {
          if (item && typeof item[0] === 'string' && item[0].startsWith('--')) {
            inlineCustom.set(item[0], String(item[1]).trim());
          }
        }
        const inlineComputed = computeCustomValues(
          inlineCustom,
          parentCustomComputed,
          inlineCustom,
        );
        for (const name of Object.keys(inlineComputed)) {
          custom[name] = inlineComputed[name];
        }
      }
    } catch {
      // inline custom read is best effort
    }
  }

  void allStyleTexts;
  void ownedResolver;
  void parentFontSize;

  return { values, custom };
}

/**
 * Create the computed-style service bound to a host document and viewport
 * getter. Options:
 * - `doc`: the VirtualDocument (required).
 * - `getViewport()`: live viewport copy supplier (defaults to 0x0).
 * - `getPseudoStates(node)`: optional pseudo-state source forwarded to the
 *   resolver (defaults to reading `node._pseudo` via the resolver default).
 * - `resolver`: externally owned StyleResolver to borrow. When supplied the
 *   service never calls `setRules`/`setKeyframes` on it.
 * - `mapNode(liveNode)`: optional live-to-assembly node mapping used in
 *   borrowed mode (assembly mode). Without it, resolution targets the live
 *   node itself (bare-host mode) and the owned resolver is fed from document
 *   style elements plus `cssTexts`.
 * - `cssTexts`: extra CSS texts appended after document style elements
 *   (owned mode only). String entries join the cascade in order; record
 *   entries (`{ href?, url?, media?, text|cssText }`) act as the fetched
 *   text for the matching `<link>` element (document-order position and
 *   the link's own `media` attribute win), or append at the end when no
 *   link matches.
 * - `linkedStylesheets`: same record entry shape, dedicated to external
 *   link texts (merged into the owned cascade the same way `cssTexts`
 *   records are).
 * - `getResolver()`: optional lazy borrowed-resolver supplier, consulted
 *   when no resolver was injected at construction (boot passes the
 *   assembly handle's `styleResolver` once the assembly exists).
 * - `uaDefaults`: forwarded to the owned resolver (default true).
 *
 * Returned service API (the host getter hook contract):
 * - `getComputedStyle(element, pseudoElement?)` -> snapshot declaration.
 *   Throws TypeError for non-element input and for malformed pseudo names.
 * - `setCssTexts(texts)` / `refresh()` -> rebuild the owned rule set.
 * - `attachResolver(resolver, mapNode?)` -> late-bind a borrowed resolver.
 * - `setNodeMapper(fn)` -> replace the node mapper in borrowed mode.
 * - `detachResolver()` -> restore the pre-attach resolver (or owned mode).
 * - `getResolver()` -> active resolver (owned or borrowed).
 * - `dispose()` -> clears owned-mode caches.
 */
export function createComputedStyleService(options = {}) {
  const doc = options.doc || null;
  if (!doc || typeof doc !== 'object' || doc.nodeType !== 9) {
    throw new TypeError('createComputedStyleService requires doc to be a VirtualDocument (nodeType 9)');
  }
  const getViewportFn = typeof options.getViewport === 'function'
    ? options.getViewport
    : () => ({ width: 0, height: 0 });
  const getPseudoStatesFn = typeof options.getPseudoStates === 'function'
    ? options.getPseudoStates
    : null;
  const layoutOfFn = typeof options.layoutOf === 'function'
    ? options.layoutOf
    : (typeof options.getLayoutBox === 'function' ? options.getLayoutBox : null);

  let borrowedResolver = options.resolver && typeof options.resolver === 'object' ? options.resolver : null;
  let nodeMapper = typeof options.mapNode === 'function' ? options.mapNode : null;
  let cssTexts = Array.isArray(options.cssTexts) ? options.cssTexts.slice() : [];
  let linkedStylesheets = Array.isArray(options.linkedStylesheets) ? options.linkedStylesheets.slice() : [];
  const getResolverFn = typeof options.getResolver === 'function' ? options.getResolver : null;
  const getCssTextsFn = typeof options.getCssTexts === 'function' ? options.getCssTexts : null;
  let ownedResolver = null;
  let ownedSnapshot = '';
  let detachedResolver = null;
  let detachedMapper = null;
  let hasDetached = false;

  // Lazy borrowed mode (M991): boot owns the assembly resolver only after
  // the assembly is created, long after the webhost exists. A resolver
  // supplied through `options.getResolver()` is adopted on first use (and
  // re-checked when it changes identity); the owned rule set is never
  // pushed onto a borrowed resolver.
  function pollBorrowedResolver() {
    if (borrowedResolver || !getResolverFn) return borrowedResolver;
    try {
      const supplied = getResolverFn();
      if (supplied && typeof supplied === 'object') {
        detachedResolver = null;
        detachedMapper = null;
        hasDetached = false;
        borrowedResolver = supplied;
      }
    } catch {
      // supplier failure keeps the owned fallback resolver
    }
    return borrowedResolver;
  }

  function makeOwnedResolver() {
    const resolver = new StyleResolver({
      uaDefaults: options.uaDefaults !== false,
    });
    ownedResolver = resolver;
    refreshOwned();
    return resolver;
  }

  // Lazily supplied cssTexts (boot fetches link sheets after host creation
  // and publishes them on its ordered list): re-polled on every owned-mode
  // collect so the signature check in `ensureOwnedCurrent` rebuilds the
  // owned rule set as soon as the fetched texts land. Explicit
  // `setCssTexts` calls replace the injected list, not the supplier.
  let lazyCssTexts = [];

  function pollLazyCssTexts() {
    if (!getCssTextsFn) return;
    try {
      const supplied = getCssTextsFn();
      if (Array.isArray(supplied)) lazyCssTexts = supplied.slice();
    } catch {
      // supplier failure keeps the last injected list
    }
  }

  // Owned-mode cascade texts in effective order: document `<style>` texts
  // and fetched `<link>` texts interleaved in document order, then any
  // injected entries with no matching link element, then bare string
  // `cssTexts` in their given order.
  function collectOwnedTexts() {
    pollLazyCssTexts();
    const injected = cssTexts.concat(linkedStylesheets).concat(lazyCssTexts);
    const docTexts = collectDocumentStylesheetTexts(doc, injected);
    const docHrefs = new Set();
    walkStyleElements(doc, (el) => {
      if (el && typeof el.tagName === 'string' && el.tagName.toLowerCase() === 'link' && isStylesheetLink(el)) {
        const href = safeElementAttr(el, 'href');
        if (href !== null) docHrefs.add(href);
      }
    });
    const extras = [];
    for (const entry of injected) {
      const text = linkedEntryText(entry);
      if (!text) continue;
      if (typeof entry === 'string') {
        extras.push(text);
        continue;
      }
      const href = typeof entry.href === 'string' ? entry.href : null;
      const url = typeof entry.url === 'string' ? entry.url : null;
      if ((href && docHrefs.has(href)) || (url && docHrefs.has(url))) continue;
      extras.push(text);
    }
    return docTexts.concat(extras);
  }

  function refreshOwned() {
    if (!ownedResolver) ownedResolver = new StyleResolver({ uaDefaults: options.uaDefaults !== false });
    const all = collectOwnedTexts();
    const signature = all.join('\n---\n');
    ownedSnapshot = signature;
    const compiled = compileCssTextsToRules(all);
    ownedResolver.setRules(compiled.rules);
    const keyframes = compiled.keyframes || (compiled.stats && compiled.stats.keyframes);
    ownedResolver.setKeyframes(keyframes || []);
    return ownedResolver;
  }

  function ensureOwnedCurrent() {
    if (pollBorrowedResolver()) return borrowedResolver;
    if (!ownedResolver) return makeOwnedResolver();
    const all = collectOwnedTexts();
    const signature = all.join('\n---\n');
    if (signature !== ownedSnapshot) refreshOwned();
    return ownedResolver;
  }

  function activeResolver() {
    if (pollBorrowedResolver()) return borrowedResolver;
    return ensureOwnedCurrent();
  }

  function resolveTargetNode(liveNode) {
    if (!borrowedResolver) return liveNode;
    if (!nodeMapper) return liveNode;
    try {
      const mapped = nodeMapper(liveNode);
      return mapped && typeof mapped === 'object' ? mapped : liveNode;
    } catch {
      return liveNode;
    }
  }

  function pseudoStatesFor(targetNode, liveNode) {
    if (getPseudoStatesFn) {
      try {
        const value = getPseudoStatesFn(liveNode);
        if (value !== undefined && value !== null) return value;
      } catch {
        // fall through
      }
      try {
        const value = getPseudoStatesFn(targetNode);
        if (value !== undefined && value !== null) return value;
      } catch {
        // fall through
      }
    }
    const livePseudo = liveNode && liveNode._pseudo instanceof Set ? liveNode._pseudo : null;
    if (livePseudo) return livePseudo;
    const targetPseudo = targetNode && targetNode._pseudo instanceof Set ? targetNode._pseudo : null;
    return targetPseudo || undefined;
  }

  function computeStyleFor(element, pseudoElement) {
    if (!isElementNode(element)) {
      throw new TypeError('getComputedStyle requires an Element');
    }
    const pseudoName = normalizePseudoArgument(pseudoElement);
    const resolver = activeResolver();
    const viewport = getViewportFn() || { width: 0, height: 0 };
    const targetNode = resolveTargetNode(element);
    const pseudoStates = pseudoStatesFor(targetNode, element);
    const resolveOptions = { viewport };
    if (pseudoStates !== undefined) resolveOptions.pseudoStates = pseudoStates;
    // Polling contract: every call re-resolves against the live document so
    // inline style, class and attribute mutations since the last call are
    // visible immediately. The resolver cache would otherwise serve the
    // entry computed for an earlier tree state (its dirty flags are only
    // maintained by explicit resolveDirty plumbing). Invalidating the
    // target subtree is cheap relative to a full rebuild and mirrors the
    // forced-reflow semantics browsers apply on computed-style reads.
    try {
      if (typeof resolver.invalidate === 'function') resolver.invalidate(targetNode);
    } catch {
      // best effort: a read-only or foreign resolver keeps its own caching
    }

    let entry = null;
    let originEntry = null;
    try {
      if (pseudoName) {
        originEntry = resolver._resolveNodeEntry
          ? safeResolveEntry(resolver, targetNode, resolveOptions)
          : null;
        entry = resolvePseudoEntryFor(resolver, targetNode, pseudoName, resolveOptions, originEntry);
        if (entry) {
          if (!entry.node) entry = { ...entry, node: targetNode };
          if (originEntry) {
            if (!entry.rawCustom) entry = { ...entry, rawCustom: originEntry.rawCustom };
            if (!Number.isFinite(entry.fontSize)) entry = { ...entry, fontSize: originEntry.fontSize };
            if (!Number.isFinite(entry.rootFontSizeForChildren)) {
              entry = { ...entry, rootFontSizeForChildren: originEntry.rootFontSizeForChildren };
            }
            if (!entry.color) entry = { ...entry, color: originEntry.color };
          }
        }
      } else {
        entry = resolver._resolveNodeEntry
          ? safeResolveEntry(resolver, targetNode, resolveOptions)
          : null;
        if (!entry) {
          const record = typeof resolver.resolveNode === 'function'
            ? resolver.resolveNode(targetNode, resolveOptions)
            : null;
          entry = record ? { node: targetNode, record, effective: null, rawCustom: null } : null;
        }
        originEntry = entry;
      }
    } catch {
      entry = null;
    }

    if (!entry) {
      // Unresolvable node (detached foreign element): element snapshots carry
      // inline declarations plus initial values; pseudo snapshots never copy
      // the originating element's own inline declarations.
      let record = null;
      try {
        record = typeof resolver.resolveNode === 'function'
          ? resolver.resolveNode(targetNode, resolveOptions)
          : null;
      } catch {
        record = null;
      }
      entry = {
        node: targetNode,
        record: pseudoName ? null : record,
        effective: new Map(),
        rawCustom: new Map(),
        fontSize: 16,
        rootFontSizeForChildren: 16,
        color: { r: 0, g: 0, b: 0, a: 1 },
      };
      if (!pseudoName) {
        const inline = readInlineEffective(element);
        entry.effective = inline;
        const rawCustom = new Map();
        for (const [key, value] of inline.entries()) {
          if (key.startsWith('--')) rawCustom.set(key, value);
        }
        entry.rawCustom = rawCustom;
      }
      originEntry = entry;
    }

    const sideTables = resolver._tables
      ? { transforms: resolver._tables.transforms }
      : null;
    const entryView = entry.sideTables
      ? entry
      : { ...entry, sideTables, tables: resolver._tables };
    if (!entryView.effective && entryView.node) {
      const inline = readInlineEffective(entryView.node);
      if (inline.size > 0 && !(entry instanceof Object && entry.effective instanceof Map)) {
        entryView.effective = inline;
      }
    }

    let parentEntry = null;
    let parentCustomChain = null;
    try {
      if (pseudoName && originEntry) {
        // A pseudo-element inherits custom properties from its
        // originating element, whose own keyword winners resolve
        // against the element's parent chain.
        parentEntry = originEntry;
        const originParent = targetNode && targetNode.parentNode ? targetNode.parentNode : null;
        parentCustomChain = originParent
          ? parentCustomChainFor(originParent, resolver, resolveOptions, safeResolveEntry)
          : [];
      } else {
        const parentNode = targetNode && targetNode.parentNode ? targetNode.parentNode : null;
        parentEntry = parentNode
          ? safeResolveEntry(resolver, parentNode, resolveOptions)
          : null;
        parentCustomChain = parentNode && parentNode.parentNode
          ? parentCustomChainFor(parentNode.parentNode, resolver, resolveOptions, safeResolveEntry)
          : [];
      }
    } catch {
      parentEntry = null;
      parentCustomChain = null;
    }

    const data = buildSnapshotValues({
      entry: entryView,
      originEntry: pseudoName ? originEntry : entryView,
      parentEntry,
      parentCustomChain,
      pseudoName,
      contentInfo: pseudoName ? readPseudoContentInfo(resolver, targetNode, pseudoName, resolveOptions, entryView) : null,
      viewport,
      allStyleTexts: null,
      ownedResolver: borrowedResolver ? null : resolver,
      targetElement: element,
      layoutOfFn,
    });
    return new ComputedStyleSnapshot(data);
  }

  function safeResolveEntry(resolver, node, resolveOptions) {
    try {
      const prepared = typeof resolver._prepareContext === 'function'
        ? resolver._prepareContext(resolveOptions)
        : {
          viewport: resolveOptions.viewport || { width: 0, height: 0 },
          pseudoStates: resolveOptions.pseudoStates !== undefined ? resolveOptions.pseudoStates : null,
          contextKey: 'computed-style',
        };
      const styles = resolver._styles || (resolver._styles = new Map());
      const ctx = {
        ...prepared,
        styles,
        counters: { recomputed: 0, cacheHits: 0, recomputedNodes: [] },
        visited: new Set(),
      };
      return resolver._resolveNodeEntry(node, ctx);
    } catch {
      return null;
    }
  }

  function makeResolverCtx(resolver, resolveOptions) {
    const prepared = typeof resolver._prepareContext === 'function'
      ? resolver._prepareContext(resolveOptions)
      : {
        viewport: resolveOptions.viewport || { width: 0, height: 0 },
        pseudoStates: resolveOptions.pseudoStates !== undefined ? resolveOptions.pseudoStates : null,
        contextKey: 'computed-style',
      };
    const styles = resolver._styles || (resolver._styles = new Map());
    return {
      ...prepared,
      styles,
      counters: { recomputed: 0, cacheHits: 0, recomputedNodes: [] },
      visited: new Set(),
    };
  }

  function resolvePseudoEntryFor(resolver, node, pseudoName, resolveOptions, originEntry) {
    let pseudoRecord = null;
    if (typeof resolver.resolvePseudo === 'function') {
      pseudoRecord = resolver.resolvePseudo(node, pseudoName, resolveOptions);
    }
    if (pseudoRecord) {
      const cached = lookupEntry(resolver, node, pseudoName);
      if (cached && cached.record) return cached;
      if (typeof resolver._resolvePseudoEntry === 'function') {
        const viaInternal = resolver._resolvePseudoEntry(node, pseudoName, resolveOptions);
        if (viaInternal) return viaInternal;
      }
      return {
        node,
        pseudoElement: pseudoName,
        record: pseudoRecord,
        effective: null,
        rawCustom: originEntry ? originEntry.rawCustom : null,
        fontSize: originEntry ? originEntry.fontSize : 16,
        rootFontSizeForChildren: originEntry ? originEntry.rootFontSizeForChildren : 16,
        color: originEntry ? originEntry.color : null,
      };
    }
    // No pseudo rule matched this element/pseudo pair: compute an entry that
    // cascades ONLY pseudo rules (none matched) and inherits from the origin
    // element, rather than copying the element's non-inherited styles.
    if (originEntry && typeof resolver._computeEntryMemoized === 'function') {
      try {
        const ctx = makeResolverCtx(resolver, resolveOptions);
        const pseudoKey = typeof originEntry.pseudoKey === 'string' ? originEntry.pseudoKey : '';
        const computed = resolver._computeEntryMemoized(node, originEntry, ctx, pseudoKey, pseudoName, undefined);
        if (computed && computed.record) return computed;
      } catch {
        // fall through to inherited-only synthesis below
      }
    }
    if (originEntry) {
      const inherited = originEntry.inheritedEffective instanceof Map
        ? new Map(originEntry.inheritedEffective)
        : new Map();
      if (!inherited.has('color') && originEntry.color) {
        inherited.set('color', fmtColor(originEntry.color));
      }
      if (!inherited.has('font-size') && Number.isFinite(originEntry.fontSize)) {
        inherited.set('font-size', fmtPx(originEntry.fontSize));
      }
      return {
        node,
        pseudoElement: pseudoName,
        record: null,
        effective: inherited,
        rawCustom: originEntry.rawCustom instanceof Map ? new Map(originEntry.rawCustom) : new Map(),
        fontSize: originEntry.fontSize,
        rootFontSizeForChildren: originEntry.rootFontSizeForChildren,
        color: originEntry.color,
      };
    }
    return null;
  }

  function readPseudoContentInfo(resolver, node, pseudoName, resolveOptions, entry) {
    if (entry && entry.contentInfo && typeof entry.contentInfo === 'object') return entry.contentInfo;
    if (typeof resolver.getPseudoContent === 'function') {
      try {
        const info = resolver.getPseudoContent(node, pseudoName, resolveOptions);
        if (info && typeof info === 'object') return info;
      } catch {
        // best effort
      }
    }
    return null;
  }

  function lookupEntry(resolver, node, pseudoName) {
    try {
      const byPseudo = resolver._pseudoCache ? resolver._pseudoCache.get(node) : null;
      return byPseudo ? (byPseudo.get(pseudoName) || null) : null;
    } catch {
      return null;
    }
  }

  function readInlineEffective(node) {
    const out = new Map();
    const styleObj = safeNodeStyle(node);
    if (!styleObj) return out;
    try {
      if (typeof styleObj._entriesArray === 'function') {
        for (const item of styleObj._entriesArray()) {
          if (item && typeof item[0] === 'string') {
            out.set(normalizePropName(item[0]), String(item[1]));
          }
        }
        return out;
      }
      if (typeof styleObj.getPropertyValue === 'function') {
        for (const prop of COMPUTED_STYLE_PROPERTIES) {
          const value = styleObj.getPropertyValue(prop);
          if (value) out.set(prop, String(value));
        }
      }
    } catch {
      // best effort
    }
    return out;
  }

  function setCssTexts(texts) {
    cssTexts = Array.isArray(texts) ? texts.slice() : [];
    if (!borrowedResolver) refreshOwned();
  }

  function setLinkedStylesheets(entries) {
    linkedStylesheets = Array.isArray(entries) ? entries.slice() : [];
    if (!borrowedResolver) refreshOwned();
  }

  function attachResolver(resolver, mapper) {
    if (!resolver || typeof resolver !== 'object') return false;
    detachedResolver = borrowedResolver;
    detachedMapper = nodeMapper;
    hasDetached = true;
    borrowedResolver = resolver;
    if (typeof mapper === 'function') nodeMapper = mapper;
    else if (mapper === null) nodeMapper = null;
    return true;
  }

  function detachResolver() {
    if (!hasDetached) {
      borrowedResolver = null;
      nodeMapper = null;
      return;
    }
    borrowedResolver = detachedResolver;
    nodeMapper = detachedMapper;
    detachedResolver = null;
    detachedMapper = null;
    hasDetached = false;
    if (!borrowedResolver) ensureOwnedCurrent();
  }

  function setNodeMapper(mapper) {
    nodeMapper = typeof mapper === 'function' ? mapper : null;
  }

  function dispose() {
    if (!borrowedResolver) {
      ownedResolver = null;
      ownedSnapshot = '';
    }
    detachedResolver = null;
    detachedMapper = null;
    hasDetached = false;
    cssTexts = [];
    linkedStylesheets = [];
  }

  if (!borrowedResolver) makeOwnedResolver();

  return {
    getComputedStyle: computeStyleFor,
    setCssTexts,
    setLinkedStylesheets,
    refresh: () => {
      if (!borrowedResolver) refreshOwned();
    },
    attachResolver,
    detachResolver,
    setNodeMapper,
    getResolver: () => activeResolver(),
    get owned() { return !borrowedResolver; },
    dispose,
  };
}

export const COMPUTED_STYLE_INITIAL_VALUES = INITIAL_VALUES;

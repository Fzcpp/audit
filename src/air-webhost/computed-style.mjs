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
 *   or camelCase names. Custom properties (`--name`) keep their case and are
 *   returned with `var()` references substituted when resolvable, otherwise
 *   as the raw declared token stream. Unknown camelCase reads return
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
 * - Pseudo-element queries (`::before` and friends) resolve through the
 *   resolver pseudo cascade; a pseudo-element with no matching rule still
 *   returns a declaration carrying inherited and initial values.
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
  readStyleI32,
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
]);

const KNOWN_PROP_SET = new Set(COMPUTED_STYLE_PROPERTIES);

const INITIAL_VALUES = Object.freeze({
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
  const rounded = Math.round(n * 1e10) / 1e10;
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

function readEffective(entry) {
  return entry && entry.effective instanceof Map ? entry.effective : null;
}

function readRawCustom(entry) {
  return entry && entry.rawCustom instanceof Map ? entry.rawCustom : null;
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
    const text = String(name == null ? '' : name).trim();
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
    const zIndex = readStyleI32(record, STYLE_U32.Z_INDEX);
    const zRaw = effTrim('z-index');
    values['z-index'] = zRaw !== undefined && zRaw.toLowerCase() === 'auto' ? 'auto' : fmtNum(zIndex);
    if (zRaw !== undefined && /^[+-]?\d+$/.test(zRaw)) values['z-index'] = zRaw;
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
    if (!entry || !entry.node || !entry.node.style || typeof entry.node.style.getPropertyValue !== 'function') {
      return undefined;
    }
    try {
      const v = entry.node.style.getPropertyValue(name);
      return v === '' || v === null || v === undefined ? undefined : String(v);
    } catch {
      return undefined;
    }
  };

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

  const custom = {};
  const rawCustom = readRawCustom(entry);
  if (rawCustom) {
    const lookup = (name) => (rawCustom.has(name) ? String(rawCustom.get(name)) : undefined);
    for (const [name, rawValue] of rawCustom.entries()) {
      const rawText = String(rawValue);
      const resolved = resolveVars(rawText, lookup);
      custom[name] = resolved !== null && resolved !== undefined ? String(resolved).trim() : rawText.trim();
    }
  }
  const nodeForCustom = pseudoName ? originEntry : entry;
  if (nodeForCustom && nodeForCustom.node && nodeForCustom.node.style) {
    try {
      const styleObj = nodeForCustom.node.style;
      const entries = typeof styleObj._entriesArray === 'function' ? styleObj._entriesArray() : null;
      if (Array.isArray(entries)) {
        for (const item of entries) {
          if (item && typeof item[0] === 'string' && item[0].startsWith('--')) {
            if (!(item[0] in custom)) custom[item[0]] = String(item[1]).trim();
          }
        }
      } else if (typeof styleObj.getPropertyValue === 'function') {
        for (const name of Object.keys(custom)) {
          // already collected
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
 *   (owned mode only).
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
  let ownedResolver = null;
  let ownedSnapshot = '';
  let detachedResolver = null;
  let detachedMapper = null;
  let hasDetached = false;

  function makeOwnedResolver() {
    const resolver = new StyleResolver({
      uaDefaults: options.uaDefaults !== false,
    });
    ownedResolver = resolver;
    refreshOwned();
    return resolver;
  }

  function refreshOwned() {
    if (!ownedResolver) ownedResolver = new StyleResolver({ uaDefaults: options.uaDefaults !== false });
    const docTexts = collectDocumentStyleTexts(doc);
    const all = docTexts.concat(cssTexts.filter((t) => typeof t === 'string' && t.trim()));
    const signature = all.join('\n---\n');
    ownedSnapshot = signature;
    const compiled = compileCssTextsToRules(all);
    ownedResolver.setRules(compiled.rules);
    const keyframes = compiled.keyframes || (compiled.stats && compiled.stats.keyframes);
    ownedResolver.setKeyframes(keyframes || []);
    return ownedResolver;
  }

  function ensureOwnedCurrent() {
    if (borrowedResolver) return borrowedResolver;
    if (!ownedResolver) return makeOwnedResolver();
    const docTexts = collectDocumentStyleTexts(doc);
    const all = docTexts.concat(cssTexts.filter((t) => typeof t === 'string' && t.trim()));
    const signature = all.join('\n---\n');
    if (signature !== ownedSnapshot) refreshOwned();
    return ownedResolver;
  }

  function activeResolver() {
    if (borrowedResolver) return borrowedResolver;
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
    let pseudoName = null;
    if (pseudoElement !== undefined && pseudoElement !== null && String(pseudoElement).trim() !== '') {
      pseudoName = normalizePseudoElement(String(pseudoElement));
      if (pseudoName === null) {
        throw new TypeError(`getComputedStyle pseudo-element is malformed: ${String(pseudoElement)}`);
      }
    }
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
        const pseudoRecord = typeof resolver.resolvePseudo === 'function'
          ? resolver.resolvePseudo(targetNode, pseudoName, resolveOptions)
          : null;
        originEntry = resolver._resolveNodeEntry
          ? safeResolveEntry(resolver, targetNode, resolveOptions)
          : null;
        if (pseudoRecord) {
          entry = lookupEntry(resolver, targetNode, pseudoName) || {
            node: targetNode,
            record: pseudoRecord,
            effective: null,
            rawCustom: originEntry ? originEntry.rawCustom : null,
            fontSize: originEntry ? originEntry.fontSize : 16,
            rootFontSizeForChildren: originEntry ? originEntry.rootFontSizeForChildren : 16,
            color: originEntry ? originEntry.color : null,
          };
          if (!entry.effective && resolver._pseudoCache) {
            const byPseudo = resolver._pseudoCache.get(targetNode);
            const cached = byPseudo ? byPseudo.get(pseudoName) : null;
            if (cached) entry = cached;
          }
          if (!entry.node) entry = { ...entry, node: targetNode };
        } else {
          entry = originEntry;
          if (entry) {
            entry = {
              ...entry,
              node: targetNode,
              record: entry.record,
            };
          }
          // No matching pseudo rule: carry origin values with pseudo name so
          // custom properties still resolve from the originating element.
          if (originEntry) {
            entry = {
              node: targetNode,
              record: originEntry.record,
              effective: originEntry.effective,
              rawCustom: originEntry.rawCustom,
              fontSize: originEntry.fontSize,
              rootFontSizeForChildren: originEntry.rootFontSizeForChildren,
              color: originEntry.color,
              boxExtras: originEntry.boxExtras,
              animationStyle: originEntry.animationStyle,
              flexBasis: originEntry.flexBasis,
              tableStyle: originEntry.tableStyle,
              gridStyle: originEntry.gridStyle,
              textStroke: originEntry.textStroke,
              whiteSpace: originEntry.whiteSpace,
              wordBreak: originEntry.wordBreak,
              overflowWrap: originEntry.overflowWrap,
              sideTables: originEntry.sideTables,
              tables: resolver._tables,
            };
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
      // Unresolvable node (detached foreign element): snapshot still carries
      // inline declarations plus initial values.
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
        record,
        effective: new Map(),
        rawCustom: new Map(),
        fontSize: 16,
        rootFontSizeForChildren: 16,
        color: { r: 0, g: 0, b: 0, a: 1 },
      };
      originEntry = entry;
      const inline = readInlineEffective(element);
      entry.effective = inline;
      const rawCustom = new Map();
      for (const [key, value] of inline.entries()) {
        if (key.startsWith('--')) rawCustom.set(key, value);
      }
      entry.rawCustom = rawCustom;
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

    const data = buildSnapshotValues({
      entry: entryView,
      originEntry: pseudoName ? originEntry : entryView,
      pseudoName,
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
    const styleObj = node && node.style ? node.style : null;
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
  }

  if (!borrowedResolver) makeOwnedResolver();

  return {
    getComputedStyle: computeStyleFor,
    setCssTexts,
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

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
 * - Visual paint shorthands serialize from the live cascaded resolver
 *   result (structured side-table data first, the cascaded declaration text
 *   only as a fallback): `box-shadow` / `text-shadow` are `none` only with
 *   zero layers, otherwise a comma-separated `inset? offsetXpx offsetYpx
 *   [blurPx [spreadPx]] color` list (`inset` first, blur/spread omitted when
 *   zero and no later length follows, color from the shared `fmtColor`
 *   serializer; text-shadow has no spread/inset). `filter` /
 *   `backdrop-filter` are `none` when empty, otherwise the parsed function
 *   chain space-separated (`blur(4px)`, `brightness(1.2)`, `%` arguments
 *   normalized to unitless, `hue-rotate` in `deg`, `drop-shadow(...)` with
 *   resolved px and color). `clip-path` is `none` when unset, otherwise the
 *   structured polygon/inset/circle/ellipse shape (fill-rule, `round`
 *   radii and `at` positions preserved; lengths keep their authored unit
 *   except em/rem/calc(), which resolve to px).
 * - `border` / `border-top` / `border-right` / `border-bottom` /
 *   `border-left` and `outline` compose `<width> <style> <color>` from the
 *   cascaded longhands (`border` requires uniform sides; per-side values
 *   join only when every side shares them). The `border-color` /
 *   `border-width` / `border-style` shorthands apply CSS 4-value
 *   replication (1→all, 2→vertical/horizontal, 3→top, horizontal, bottom,
 *   4→each side) token-by-token so a multi-token list never leaks verbatim
 *   onto a single side, and each shorthand re-derives from `collapse4` of
 *   its per-side longhands. A side whose computed border style is `none`
 *   or `hidden` computes `border-*-width` to `0px` (CSS 2.1 computed
 *   border-width rule). `outline-width` resolves
 *   thin/medium/thick to px (`outline-style: none|hidden` forces `0px`,
 *   mirroring Chrome), `outline-color` uses the shared color serializer
 *   (`invert`/`currentcolor` preserved), and `outline-offset` resolves to
 *   px. These properties are part of the indexable property list.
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
 * Resolver integration (single tree): the service borrows the one owned
 * `StyleResolver` (boot's assembly resolver on the shared VirtualDocument;
 * or a caller-injected resolver in standalone hosts). It never builds or
 * compiles a second rule set: `getResolver()` / `options.resolver` supply the
 * resolver, `attachResolver(resolver)` late-binds one after host creation,
 * and every query resolves the element directly on the same document nodes.
 * Pseudo states come from the resolver default (`node._pseudo`), and pending
 * document dirty records are flushed through the injected
 * `flushStylesIfDirty` hook (or the resolver's `__airFlushDirty` hook) before
 * resolution so inline/class/attribute edits are visible immediately.
 *
 * Pure JS: no host globals, no dynamic code generation and no host builtin
 * imports are used in this module.
 */
import {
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
  parseClipPath,
  parseFilterList,
  parseLength,
  parseFontStyle,
  parseShadowList,
  resolveLength,
  resolveVars,
  splitValueTokens,
  serializeAnimationShorthand,
  serializeTransitionShorthand,
} from '../air-style/values.mjs';
import { isElementNode, normalizePseudoElement } from '../air-style/selector.mjs';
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
  createStyleRecord,
  readStyleF32,
  readStyleU32,
} from '../air-contracts/style-contract.mjs';
import {
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_V2_ENUM,
  STYLE_V2_KIND,
  STYLE_V2_REV1_DISPLAY_OVERRIDE,
  STYLE_V2_REV1_WORD,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
  decodeStyleRecordV2Strict,
} from '../air-contracts/style-record-v2.mjs';
import { SIDE_TABLE_REF_WORD } from '../air-contracts/style-side-tables-core.mjs';
import { STYLE_V2_PAINT_WORD } from '../air-style/style-record-v2-emit.mjs';
import { toCamelStyleProp } from '../air-vnode/helpers.mjs';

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

const LENGTH_UNIT_SLOT_KEYS = Object.freeze(Object.keys(LENGTH_UNIT_SLOTS));
const FLOAT_PX_SLOT_KEYS = Object.freeze(Object.keys(FLOAT_PX_SLOTS));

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
  'border',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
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
  'outline',
  'outline-width',
  'outline-style',
  'outline-offset',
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
  border: '',
  'border-top': '',
  'border-right': '',
  'border-bottom': '',
  'border-left': '',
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
  outline: '',
  'outline-width': '0px',
  'outline-style': 'none',
  'outline-color': 'rgb(0, 0, 0)',
  'outline-offset': '0px',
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

// Kernel v2 side-table rows store durations as float32 (0.3 reads back as
// 0.30000001192092896); round the ~7 significant digits the same way fmtNum
// does before handing records to the CSS shorthand serializers.
function roundTimeSeconds(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0) return 0;
  const abs = Math.abs(n);
  const decimals = Math.max(0, Math.min(12, 6 - Math.floor(Math.log10(abs))));
  return Number(n.toFixed(decimals));
}

function roundRecordTimes(records) {
  const list = normalizeRecords(records);
  if (!list) return records;
  return list.map((rec) => (rec && typeof rec === 'object'
    ? {
      ...rec,
      duration: roundTimeSeconds(rec.duration === undefined ? 0 : rec.duration),
      delay: roundTimeSeconds(rec.delay === undefined ? 0 : rec.delay),
    }
    : rec));
}

const BORDER_STYLE_ONLY_KEYWORDS = new Set([
  'none', 'hidden', 'solid', 'dashed', 'dotted', 'double', 'groove', 'ridge', 'inset', 'outset',
]);

function shadowLayerToCss(layer, isBox) {
  if (!layer || typeof layer !== 'object') return null;
  const parts = [];
  if (isBox && layer.inset) parts.push('inset');
  parts.push(fmtPx(layer.offsetX === undefined ? 0 : layer.offsetX));
  parts.push(fmtPx(layer.offsetY === undefined ? 0 : layer.offsetY));
  const blur = Number(layer.blur === undefined ? 0 : layer.blur);
  const spread = isBox ? Number(layer.spread === undefined ? 0 : layer.spread) : 0;
  if (spread !== 0) {
    parts.push(fmtPx(blur));
    parts.push(fmtPx(spread));
  } else if (blur !== 0) {
    parts.push(fmtPx(blur));
  }
  parts.push(fmtColor(layer.color));
  return parts.join(' ');
}

function shadowListToCss(layers, isBox) {
  if (!Array.isArray(layers) || layers.length === 0) return 'none';
  const parts = layers.map((layer) => shadowLayerToCss(layer, isBox)).filter((part) => part !== null);
  return parts.length > 0 ? parts.join(', ') : 'none';
}

function filterFunctionToCss(fn) {
  if (!fn || typeof fn !== 'object') return null;
  const type = typeof fn.type === 'string' ? fn.type.toLowerCase() : '';
  if (type === 'url') {
    return typeof fn.url === 'string' && fn.url !== '' ? `url(${fn.url})` : null;
  }
  if (type === 'blur') return `blur(${fmtPx(fn.value === undefined ? 0 : fn.value)})`;
  if (type === 'hue-rotate') return `hue-rotate(${fmtNum(fn.value === undefined ? 0 : fn.value)}deg)`;
  if (type === 'drop-shadow') {
    const parts = [
      fmtPx(fn.offsetX === undefined ? 0 : fn.offsetX),
      fmtPx(fn.offsetY === undefined ? 0 : fn.offsetY),
    ];
    const blur = Number(fn.blur === undefined ? 0 : fn.blur);
    if (blur !== 0) parts.push(fmtPx(blur));
    parts.push(fmtColor(fn.color));
    return `drop-shadow(${parts.join(' ')})`;
  }
  if (type === 'brightness' || type === 'contrast' || type === 'grayscale'
    || type === 'invert' || type === 'opacity' || type === 'saturate' || type === 'sepia') {
    return `${type}(${fmtNum(fn.value === undefined ? 1 : fn.value)})`;
  }
  if (typeof fn.name === 'string') {
    const args = Array.isArray(fn.args) ? fn.args.join(', ') : String(fn.value !== undefined ? fn.value : '');
    return `${fn.name}(${args})`;
  }
  return null;
}

function filterListToCss(fns) {
  if (!Array.isArray(fns) || fns.length === 0) return 'none';
  const parts = fns.map(filterFunctionToCss).filter((part) => part !== null);
  return parts.length > 0 ? parts.join(' ') : 'none';
}

function clipLengthToCss(item, lengthCtx) {
  if (!item || typeof item !== 'object') return null;
  if (item.type === 'keyword') {
    return typeof item.value === 'string' ? item.value : null;
  }
  if (item.type === 'length') {
    const unit = typeof item.unit === 'string' ? item.unit.toLowerCase() : 'px';
    if (unit === 'calc' && typeof item.expression === 'string') {
      const px = lengthCtx ? resolveLength({ value: 0, unit: 'calc', expression: item.expression }, lengthCtx) : null;
      return px === null || px === undefined ? item.expression : fmtPx(px);
    }
    if (unit === 'em' || unit === 'rem' || unit === 'vw' || unit === 'vh' || unit === 'ch') {
      const px = lengthCtx ? resolveLength({ value: item.value, unit }, lengthCtx) : null;
      return px === null || px === undefined ? `${fmtNum(item.value)}${unit}` : fmtPx(px);
    }
    if (unit === '%' || unit === 'px') return `${fmtNum(item.value)}${unit}`;
    return `${fmtNum(item.value)}${unit}`;
  }
  if (item.type === 'offset') {
    const off = clipLengthToCss(item.offset, lengthCtx);
    return off === null ? null : `${String(item.keyword)} ${off}`;
  }
  return null;
}

function clipPositionToCss(position, lengthCtx) {
  if (!position || typeof position !== 'object') return null;
  const xText = clipLengthToCss(position.x, lengthCtx);
  const yText = clipLengthToCss(position.y, lengthCtx);
  if (xText === null || yText === null) return null;
  if (xText === 'center' && yText === 'center') return null;
  return `${xText} ${yText}`;
}

function clipPathToCss(shape, lengthCtx) {
  if (!shape || typeof shape !== 'object') return 'none';
  if (shape.type === 'polygon') {
    if (!Array.isArray(shape.points) || shape.points.length < 3) return 'none';
    const points = [];
    for (const point of shape.points) {
      const xText = clipLengthToCss(point && point.x, lengthCtx);
      const yText = clipLengthToCss(point && point.y, lengthCtx);
      if (xText === null || yText === null) return 'none';
      points.push(`${xText} ${yText}`);
    }
    const fillRule = typeof shape.fillRule === 'string' && shape.fillRule !== '' ? shape.fillRule : 'nonzero';
    const head = fillRule === 'evenodd' ? 'evenodd, ' : '';
    return `polygon(${head}${points.join(', ')})`;
  }
  if (shape.type === 'inset') {
    const top = clipLengthToCss(shape.top, lengthCtx);
    const right = clipLengthToCss(shape.right, lengthCtx);
    const bottom = clipLengthToCss(shape.bottom, lengthCtx);
    const left = clipLengthToCss(shape.left, lengthCtx);
    if (top === null || right === null || bottom === null || left === null) return 'none';
    let text = `inset(${collapse4([top, right, bottom, left])}`;
    if (shape.round && typeof shape.round === 'object') {
      const horizontal = Array.isArray(shape.round.horizontal)
        ? shape.round.horizontal.map((item) => clipLengthToCss(item, lengthCtx))
        : null;
      const vertical = Array.isArray(shape.round.vertical)
        ? shape.round.vertical.map((item) => clipLengthToCss(item, lengthCtx))
        : null;
      if (horizontal && horizontal.every((item) => item !== null)) {
        let roundText = ` round ${collapse4(horizontal)}`;
        if (vertical && vertical.every((item) => item !== null)) {
          roundText += ` / ${collapse4(vertical)}`;
        }
        text += roundText;
      }
    }
    return `${text})`;
  }
  if (shape.type === 'circle') {
    const radius = clipLengthToCss(shape.radius, lengthCtx);
    if (radius === null) return 'none';
    const position = clipPositionToCss(shape.position, lengthCtx);
    const parts = [];
    if (radius !== 'closest-side' && radius !== '') parts.push(radius);
    if (position !== null) parts.push(`at ${position}`);
    return `circle(${parts.join(' ')})`;
  }
  if (shape.type === 'ellipse') {
    const radiusX = clipLengthToCss(shape.radiusX, lengthCtx);
    const radiusY = clipLengthToCss(shape.radiusY, lengthCtx);
    if (radiusX === null || radiusY === null) return 'none';
    const position = clipPositionToCss(shape.position, lengthCtx);
    const parts = [];
    if (!(radiusX === 'closest-side' && radiusY === 'closest-side')) {
      parts.push(radiusX, radiusY);
    }
    if (position !== null) parts.push(`at ${position}`);
    return `ellipse(${parts.join(' ')})`;
  }
  return 'none';
}

function borderSideToCss(width, style, color) {
  const w = width === undefined || width === null || width === '' ? '0px' : String(width);
  const s = style === undefined || style === null || style === '' ? 'none' : String(style).toLowerCase();
  const c = color === undefined || color === null || color === '' ? 'rgba(0, 0, 0, 0)' : String(color);
  return `${w} ${s} ${c}`;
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

const OUTLINE_STYLE_KEYWORDS = new Set([
  'auto', 'none', 'hidden', 'solid', 'dashed', 'dotted', 'double', 'groove', 'ridge', 'inset', 'outset',
]);

function parseOutlineShorthandText(raw, currentColor) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  const lowText = text.toLowerCase();
  if (lowText === 'none') return { width: '0px', style: 'none', color: fmtColor(currentColor) };
  if (lowText === 'initial' || lowText === 'unset' || lowText === 'revert' || lowText === 'revert-layer' || lowText === 'inherit') return null;
  let tokens;
  try {
    tokens = splitValueTokens(text);
  } catch {
    return null;
  }
  if (!Array.isArray(tokens) || tokens.length < 1 || tokens.length > 3) return null;
  let width = null;
  let style = null;
  let color = null;
  for (const tok of tokens) {
    const low = String(tok).toLowerCase();
    if (OUTLINE_STYLE_KEYWORDS.has(low)) {
      if (style !== null) return null;
      style = low;
      continue;
    }
    if (low === 'thin' || low === 'medium' || low === 'thick') {
      if (width !== null) return null;
      width = low;
      continue;
    }
    if (low === 'currentcolor' || low === 'invert' || low === 'auto') {
      if (color !== null) return null;
      color = tok;
      continue;
    }
    const parsedColor = parseColor(tok, currentColor);
    if (parsedColor) {
      if (color !== null) return null;
      color = tok;
      continue;
    }
    const len = parseLength(tok);
    if (len && len.unit !== 'auto' && len.unit !== 'none' && len.unit !== '%') {
      if (width !== null) return null;
      width = tok;
      continue;
    }
    return null;
  }
  return {
    width: width === null ? 'medium' : width,
    style: style === null ? 'none' : style,
    color: color === null ? 'currentcolor' : color,
  };
}

function replicateFourValues(values) {
  if (!Array.isArray(values) || values.length < 1 || values.length > 4) return undefined;
  const [a, b, c, d] = values;
  if (values.length === 1) return [a, a, a, a];
  if (values.length === 2) return [a, b, a, b];
  if (values.length === 3) return [a, b, c, b];
  return [a, b, c, d];
}

function borderKeywordWidthPx(keyword) {
  const low = String(keyword || '').toLowerCase();
  if (low === 'thin') return '1px';
  if (low === 'medium') return '3px';
  if (low === 'thick') return '5px';
  return null;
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
  // Cycle guard without a Set allocation per call: ancestor chains are
  // acyclic in a well-formed vnode tree, so compare against the (short)
  // chain of nodes already walked. The depth cap bounds the scan.
  const walked = [];
  let childComputed = null;
  let cur = parentNode;
  let depth = 0;
  while (cur && typeof cur === 'object' && depth < 64 && !walked.includes(cur)) {
    walked.push(cur);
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

function isNonNegativeIntegerText(text) {
  if (text === '') return false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

// Module-level camel -> kebab lookup for the known property list, built once
// so per-snapshot proxy traps never re-derive the same mapping.
const KEBAB_BY_CAMEL = new Map();
const KEBAB_TO_CAMEL = Object.freeze(COMPUTED_STYLE_PROPERTIES.map((kebab) => toCamelStyleProp(kebab)));
for (const kebab of COMPUTED_STYLE_PROPERTIES) {
  KEBAB_BY_CAMEL.set(toCamelStyleProp(kebab), kebab);
}

// Hot snapshot template (M81): buildSnapshotValues fills every known
// property before the snapshot constructor runs: the indexable property
// list, the 'outline-color' initial value the list omits, and the
// 'border-width' shorthand derived from the four side widths. The gate is
// exact: same-key-count alone is not enough, every own key of values must
// be a template key (the dense Object.keys pass also yields the insertion
// order). Because the template set has no duplicates, equal cardinality
// plus full membership also proves every template key is present. Extra
// or unknown keys, sparse values, inherited/null prototypes and symbol
// keys all fall back to the original per-entry build.
const SNAPSHOT_TEMPLATE_KEYS = (() => {
  const keys = [];
  const seen = new Set();
  const push = (key) => {
    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  };
  for (const key of COMPUTED_STYLE_PROPERTIES) push(key);
  for (const key of Object.keys(INITIAL_VALUES)) push(key);
  push('border-width');
  return Object.freeze(keys);
})();
const SNAPSHOT_TEMPLATE_CAMELS = Object.freeze(
  SNAPSHOT_TEMPLATE_KEYS.map((kebab) => toCamelStyleProp(kebab)),
);
const SNAPSHOT_TEMPLATE_SET = new Set(SNAPSHOT_TEMPLATE_KEYS);
// Template key -> camel form, plus the (few) template keys the shared
// camel table does not know. Precomputed once so adoption never
// re-derives a camel form per snapshot.
const SNAPSHOT_CAMEL_BY_KEBAB = new Map();
const SNAPSHOT_TEMPLATE_UNKNOWN = [];
for (let i = 0; i < SNAPSHOT_TEMPLATE_KEYS.length; i += 1) {
  const kebab = SNAPSHOT_TEMPLATE_KEYS[i];
  const camel = SNAPSHOT_TEMPLATE_CAMELS[i];
  SNAPSHOT_CAMEL_BY_KEBAB.set(kebab, camel);
  if (!KEBAB_BY_CAMEL.has(camel)) SNAPSHOT_TEMPLATE_UNKNOWN.push(Object.freeze([camel, kebab]));
}
Object.freeze(SNAPSHOT_TEMPLATE_UNKNOWN);
// Diagnostic counter for regression tests proving the template path engages;
// the snapshot build itself never reads it.
let snapshotFastPathAdoptions = 0;
export function getSnapshotFastPathAdoptions() { return snapshotFastPathAdoptions; }

class ComputedStyleSnapshot {
  constructor(data) {
    // Hot template fast path (M81): buildSnapshotValues returns a plain
    // values object holding exactly the full known key set, so the common
    // case adopts it without a per-entry rebuild. The gate re-checks the
    // value-object shape exactly: template-sized Object.keys, every key a
    // template key (equal cardinality then implies full coverage), plain
    // prototype and no symbol keys. Any deviation (extra/unknown keys,
    // sparse values, inherited or symbol keys) falls through to the
    // original per-entry build below, which keeps the exotic shapes
    // (direct construction, hostile defines) behaving as before.
    let fastValues = null;
    let valueKeys = null;
    if (data && data.values && data.custom
      && typeof data.values === 'object' && typeof data.custom === 'object'
      && Object.getPrototypeOf(data.values) === Object.prototype
      && Object.getPrototypeOf(data.custom) === Object.prototype) {
      valueKeys = Object.keys(data.values);
      if (valueKeys.length === SNAPSHOT_TEMPLATE_KEYS.length
        && Object.getOwnPropertySymbols(data.values).length === 0
        && Object.getOwnPropertySymbols(data.custom).length === 0) {
        let templateExact = true;
        for (let i = 0; i < valueKeys.length; i += 1) {
          if (!SNAPSHOT_TEMPLATE_SET.has(valueKeys[i])) { templateExact = false; break; }
        }
        if (templateExact) {
          fastValues = data.values;
          snapshotFastPathAdoptions += 1;
        }
      }
    }
    const values = new Map();
    if (fastValues) {
      for (let i = 0; i < valueKeys.length; i += 1) {
        const key = valueKeys[i];
        const value = fastValues[key];
        values.set(key, value === null || value === undefined ? '' : typeof value === 'string' ? value : String(value));
      }
    } else {
      for (const [key, value] of Object.entries(data.values)) {
        values.set(key, value === null || value === undefined ? '' : String(value));
      }
    }
    // Custom values are read exactly once, in the same after-values order as
    // the per-entry Object.entries path, so getter side effects and coercion
    // stay identical on both paths.
    const custom = new Map();
    if (fastValues) {
      const customKeys = Object.keys(data.custom);
      for (let i = 0; i < customKeys.length; i += 1) {
        const key = customKeys[i];
        const value = data.custom[key];
        custom.set(key, value === null || value === undefined ? '' : typeof value === 'string' ? value : String(value));
      }
    } else {
      for (const [key, value] of Object.entries(data.custom)) {
        custom.set(key, value === null || value === undefined ? '' : String(value));
      }
    }
    // Camel names resolve through the shared KEBAB_BY_CAMEL table first;
    // only custom properties (and any non-known key) need a per-snapshot
    // entry, which keeps the per-instance map tiny. The ownKeys list is
    // the camel form of every values key plus every custom key; when
    // there are no custom properties (the overwhelmingly common snapshot)
    // it is fully determined by the shared property table and the
    // presence of each known key in `values`, so the fast path below
    // builds it by walking COMPUTED_STYLE_PROPERTIES instead of mapping
    // every key through toCamelStyleProp again.
    const camelMap = new Map();
    for (const key of custom.keys()) camelMap.set(key, key);
    if (fastValues) {
      // Template adoption: known camel names resolve through the shared
      // KEBAB_BY_CAMEL table before camelMap is consulted, so only the
      // template keys that table does not know (outline-color and
      // border-width) need per-snapshot camel entries.
      for (let i = 0; i < SNAPSHOT_TEMPLATE_UNKNOWN.length; i += 1) {
        const [camel, kebab] = SNAPSHOT_TEMPLATE_UNKNOWN[i];
        camelMap.set(camel, kebab);
      }
    } else {
      for (const key of values.keys()) {
        if (!KEBAB_BY_CAMEL.has(key)) camelMap.set(toCamelStyleProp(key), key);
      }
    }
    const ownKeysCache = [];
    if (fastValues) {
      // Same insertion order the per-entry build produced: values keys
      // in data.values order (template camels), then custom keys.
      for (let i = 0; i < valueKeys.length; i += 1) {
        ownKeysCache.push(SNAPSHOT_CAMEL_BY_KEBAB.get(valueKeys[i]));
      }
      for (const key of custom.keys()) ownKeysCache.push(key);
    } else if (custom.size === 0) {
      let sawUnknownValueKey = false;
      for (const key of values.keys()) {
        if (!KEBAB_BY_CAMEL.has(key)) { sawUnknownValueKey = true; break; }
      }
      if (!sawUnknownValueKey) {
        for (let i = 0; i < COMPUTED_STYLE_PROPERTIES.length; i += 1) {
          const kebab = COMPUTED_STYLE_PROPERTIES[i];
          if (values.has(kebab)) ownKeysCache.push(KEBAB_TO_CAMEL[i]);
        }
      } else {
        for (const key of values.keys()) ownKeysCache.push(toCamelStyleProp(key));
      }
    } else {
      for (const key of values.keys()) ownKeysCache.push(toCamelStyleProp(key));
      for (const key of custom.keys()) ownKeysCache.push(key);
    }

    const self = this;
    // Internal stores live on a side object, not on the proxy target, so the
    // ownKeys trap can enumerate only CSS property names (proxy invariants
    // require ownKeys to include every own non-configurable key).
    const store = { values, custom, camelMap, ownKeysCache };
    Object.defineProperty(this, '_store', {
      value: store, writable: false, enumerable: false, configurable: true,
    });
    const target = this;
    return new Proxy(target, {
      get(obj, prop) {
        if (typeof prop !== 'string') return Reflect.get(obj, prop, obj);
        if (prop === 'cssText') return self._serializeCssText();
        if (prop === 'length') return KNOWN_PROP_SET.size;
        if (isNonNegativeIntegerText(prop)) {
          const kebab = COMPUTED_STYLE_PROPERTIES[Number(prop)];
          return kebab === undefined ? undefined : kebab;
        }
        if (prop === 'getPropertyValue' || prop === 'getPropertyPriority' || prop === 'item') {
          return Reflect.get(obj, prop, obj);
        }
        if (prop.startsWith('--')) return obj._store.custom.get(prop);
        const knownKebab = KEBAB_BY_CAMEL.get(prop);
        if (knownKebab !== undefined) return obj._store.values.get(knownKebab);
        const kebab = obj._store.camelMap.get(prop);
        if (kebab !== undefined) {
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
        if (isNonNegativeIntegerText(prop)) return Number(prop) < KNOWN_PROP_SET.size;
        if (prop.startsWith('--')) return obj._store.custom.has(prop);
        const knownKebab = KEBAB_BY_CAMEL.get(prop);
        if (knownKebab !== undefined) return obj._store.values.has(knownKebab);
        return obj._store.values.has(prop) || obj._store.camelMap.has(prop) || Reflect.has(obj, prop);
      },
      ownKeys(obj) {
        return obj._store.ownKeysCache.slice();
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
          const knownKebab = KEBAB_BY_CAMEL.get(prop);
          if (knownKebab !== undefined) {
            return { value: obj._store.values.get(knownKebab), writable: false, enumerable: true, configurable: true };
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
    if (text.startsWith('--')) return this._store.custom.get(text) ?? '';
    const kebab = normalizePropName(text);
    return this._store.values.get(kebab) ?? '';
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

// ---------------------------------------------------------------------------
// StyleRecord v2 (128-word) support.
//
// Under the default kernel style mode the resolver view's `resolveNode` /
// `resolvePseudo` return 128-word StyleRecord v2 rows (layout words 0..85,
// paint/font words 86..107, side-table refs 108..119). The snapshot builder
// below reads the legacy 80-word layout, so a v2 row is projected once per
// query into an equivalent v1 record, while the v2-native side channels
// (computed box, shadows, animation, grid/table, text extras) feed the entry
// fields the JS resolver used to supply. The JS resolver's effective-map
// path stays authoritative whenever it is present (explicit 'js' mode).
// ---------------------------------------------------------------------------

const V2_F32_SCRATCH = new Float32Array(1);
const V2_U32_SCRATCH = new Uint32Array(V2_F32_SCRATCH.buffer);

function isStyleRecordV2Row(record) {
  return record instanceof Uint32Array && record.length >= STYLE_RECORD_V2_STRIDE_WORDS;
}

function readV2F32Word(words, index) {
  V2_U32_SCRATCH[0] = words[index] >>> 0;
  const value = V2_F32_SCRATCH[0];
  return Number.isFinite(value) ? (value === 0 ? 0 : value) : 0;
}

function reverseV2KeywordTable(table) {
  const out = {};
  for (const key of Object.keys(table)) out[table[key]] = key;
  return out;
}

function legacyKeywordCodeTable(namesByCode) {
  const out = {};
  for (const key of Object.keys(namesByCode)) out[namesByCode[key]] = Number(key);
  return out;
}

const V2_DISPLAY_KEYWORD = reverseV2KeywordTable(STYLE_V2_ENUM.display);
const V2_POSITION_KEYWORD = reverseV2KeywordTable(STYLE_V2_ENUM.position);
const V2_BOX_SIZING_KEYWORD = reverseV2KeywordTable(STYLE_V2_ENUM.boxSizing);
const V2_OVERFLOW_KEYWORD = reverseV2KeywordTable(STYLE_V2_ENUM.overflow);
const V2_FLEX_DIRECTION_KEYWORD = reverseV2KeywordTable(STYLE_V2_ENUM.flexDirection);
const V2_FLEX_WRAP_KEYWORD = reverseV2KeywordTable(STYLE_V2_ENUM.flexWrap);
const V2_ALIGNMENT_KEYWORD = reverseV2KeywordTable(STYLE_V2_ENUM.alignment);
const V2_TEXT_ALIGN_KEYWORD = reverseV2KeywordTable(STYLE_V2_ENUM.textAlign);
const V2_WHITE_SPACE_KEYWORD = reverseV2KeywordTable(STYLE_V2_ENUM.whiteSpace);
const V2_DISPLAY_OVERRIDE_KEYWORD = reverseV2KeywordTable(STYLE_V2_REV1_DISPLAY_OVERRIDE);

const LEGACY_DISPLAY_CODE = legacyKeywordCodeTable(DISPLAY_NAMES);
const LEGACY_POSITION_CODE = legacyKeywordCodeTable(POSITION_NAMES);
const LEGACY_BOX_SIZING_CODE = legacyKeywordCodeTable(BOX_SIZING_NAMES);
const LEGACY_OVERFLOW_CODE = legacyKeywordCodeTable(OVERFLOW_NAMES);
const LEGACY_FLEX_DIRECTION_CODE = legacyKeywordCodeTable(FLEX_DIRECTION_NAMES);
const LEGACY_FLEX_WRAP_CODE = legacyKeywordCodeTable(FLEX_WRAP_NAMES);
const LEGACY_ALIGN_CODE = legacyKeywordCodeTable(ALIGN_NAMES);
const LEGACY_JUSTIFY_CODE = legacyKeywordCodeTable(JUSTIFY_NAMES);
const LEGACY_TEXT_ALIGN_CODE = legacyKeywordCodeTable(TEXT_ALIGN_NAMES);
const LEGACY_WHITE_SPACE_CODE = legacyKeywordCodeTable(WHITE_SPACE_NAMES);

const V2_UNIT_TO_V1_UNIT = Object.freeze({
  [STYLE_V2_UNIT.px]: UNIT.PX,
  [STYLE_V2_UNIT.percent]: UNIT.PCT,
  [STYLE_V2_UNIT.em]: UNIT.EM,
  [STYLE_V2_UNIT.rem]: UNIT.REM,
  [STYLE_V2_UNIT.vw]: UNIT.VW,
  [STYLE_V2_UNIT.vh]: UNIT.VH,
  [STYLE_V2_UNIT.autoKeyword]: UNIT.AUTO,
});

const V2_UNIT_SLOT_SPECS = Object.freeze([
  Object.freeze({ unitWord: STYLE_V2_WORD.LEFT_UNIT, valueWord: STYLE_V2_WORD.LEFT_VALUE, v1Slot: STYLE_U32.LEFT_U, noneDefault: false }),
  Object.freeze({ unitWord: STYLE_V2_WORD.TOP_UNIT, valueWord: STYLE_V2_WORD.TOP_VALUE, v1Slot: STYLE_U32.TOP_U, noneDefault: false }),
  Object.freeze({ unitWord: STYLE_V2_WORD.RIGHT_UNIT, valueWord: STYLE_V2_WORD.RIGHT_VALUE, v1Slot: STYLE_U32.RIGHT_U, noneDefault: false }),
  Object.freeze({ unitWord: STYLE_V2_WORD.BOTTOM_UNIT, valueWord: STYLE_V2_WORD.BOTTOM_VALUE, v1Slot: STYLE_U32.BOTTOM_U, noneDefault: false }),
  Object.freeze({ unitWord: STYLE_V2_WORD.WIDTH_UNIT, valueWord: STYLE_V2_WORD.WIDTH_VALUE, v1Slot: STYLE_U32.WIDTH_U, noneDefault: false }),
  Object.freeze({ unitWord: STYLE_V2_WORD.HEIGHT_UNIT, valueWord: STYLE_V2_WORD.HEIGHT_VALUE, v1Slot: STYLE_U32.HEIGHT_U, noneDefault: false }),
  Object.freeze({ unitWord: STYLE_V2_WORD.MIN_WIDTH_UNIT, valueWord: STYLE_V2_WORD.MIN_WIDTH_VALUE, v1Slot: STYLE_U32.MIN_W_U, noneDefault: false }),
  Object.freeze({ unitWord: STYLE_V2_WORD.MAX_WIDTH_UNIT, valueWord: STYLE_V2_WORD.MAX_WIDTH_VALUE, v1Slot: STYLE_U32.MAX_W_U, noneDefault: true }),
  Object.freeze({ unitWord: STYLE_V2_WORD.MIN_HEIGHT_UNIT, valueWord: STYLE_V2_WORD.MIN_HEIGHT_VALUE, v1Slot: STYLE_U32.MIN_H_U, noneDefault: false }),
  Object.freeze({ unitWord: STYLE_V2_WORD.MAX_HEIGHT_UNIT, valueWord: STYLE_V2_WORD.MAX_HEIGHT_VALUE, v1Slot: STYLE_U32.MAX_H_U, noneDefault: true }),
]);

const V2_PX_SLOT_SPECS = Object.freeze([
  Object.freeze({ unitWord: STYLE_V2_WORD.MARGIN_TOP_UNIT, valueWord: STYLE_V2_WORD.MARGIN_TOP_VALUE, v1Slot: STYLE_U32.MT, percentBase: 'width' }),
  Object.freeze({ unitWord: STYLE_V2_WORD.MARGIN_LEFT_UNIT, valueWord: STYLE_V2_WORD.MARGIN_LEFT_VALUE, v1Slot: STYLE_U32.ML, percentBase: 'width' }),
  Object.freeze({ unitWord: STYLE_V2_WORD.MARGIN_RIGHT_UNIT, valueWord: STYLE_V2_WORD.MARGIN_RIGHT_VALUE, v1Slot: STYLE_U32.MR, percentBase: 'width' }),
  Object.freeze({ unitWord: STYLE_V2_WORD.MARGIN_BOTTOM_UNIT, valueWord: STYLE_V2_WORD.MARGIN_BOTTOM_VALUE, v1Slot: STYLE_U32.MB, percentBase: 'width' }),
  Object.freeze({ unitWord: STYLE_V2_WORD.PADDING_TOP_UNIT, valueWord: STYLE_V2_WORD.PADDING_TOP_VALUE, v1Slot: STYLE_U32.PT, percentBase: 'width' }),
  Object.freeze({ unitWord: STYLE_V2_WORD.PADDING_LEFT_UNIT, valueWord: STYLE_V2_WORD.PADDING_LEFT_VALUE, v1Slot: STYLE_U32.PL, percentBase: 'width' }),
  Object.freeze({ unitWord: STYLE_V2_WORD.PADDING_RIGHT_UNIT, valueWord: STYLE_V2_WORD.PADDING_RIGHT_VALUE, v1Slot: STYLE_U32.PR, percentBase: 'width' }),
  Object.freeze({ unitWord: STYLE_V2_WORD.PADDING_BOTTOM_UNIT, valueWord: STYLE_V2_WORD.PADDING_BOTTOM_VALUE, v1Slot: STYLE_U32.PB, percentBase: 'width' }),
  Object.freeze({ unitWord: STYLE_V2_WORD.BORDER_TOP_WIDTH_UNIT, valueWord: STYLE_V2_WORD.BORDER_TOP_WIDTH_VALUE, v1Slot: STYLE_U32.BT, percentBase: 'width' }),
  Object.freeze({ unitWord: STYLE_V2_WORD.BORDER_LEFT_WIDTH_UNIT, valueWord: STYLE_V2_WORD.BORDER_LEFT_WIDTH_VALUE, v1Slot: STYLE_U32.BL, percentBase: 'width' }),
  Object.freeze({ unitWord: STYLE_V2_WORD.BORDER_RIGHT_WIDTH_UNIT, valueWord: STYLE_V2_WORD.BORDER_RIGHT_WIDTH_VALUE, v1Slot: STYLE_U32.BR, percentBase: 'width' }),
  Object.freeze({ unitWord: STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_UNIT, valueWord: STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_VALUE, v1Slot: STYLE_U32.BB, percentBase: 'width' }),
  Object.freeze({ unitWord: STYLE_V2_WORD.COLUMN_GAP_UNIT, valueWord: STYLE_V2_WORD.COLUMN_GAP_VALUE, v1Slot: STYLE_U32.GAP_X, percentBase: 'width' }),
  Object.freeze({ unitWord: STYLE_V2_WORD.ROW_GAP_UNIT, valueWord: STYLE_V2_WORD.ROW_GAP_VALUE, v1Slot: STYLE_U32.GAP_Y, percentBase: 'height' }),
]);

function v2LengthToPx(words, spec, fontSize, viewport) {
  const unit = words[spec.unitWord] >>> 0;
  if (unit === STYLE_V2_UNIT.autoNone || unit === STYLE_V2_UNIT.autoKeyword) return 0;
  const value = readV2F32Word(words, spec.valueWord);
  switch (unit) {
    case STYLE_V2_UNIT.px: return value;
    case STYLE_V2_UNIT.percent: {
      const base = spec.percentBase === 'height' ? viewport.height : viewport.width;
      return (value / 100) * (Number.isFinite(base) ? base : 0);
    }
    case STYLE_V2_UNIT.em: return value * fontSize;
    case STYLE_V2_UNIT.rem: return value * 16;
    case STYLE_V2_UNIT.vw: return (value / 100) * (Number.isFinite(viewport.width) ? viewport.width : 0);
    case STYLE_V2_UNIT.vh: return (value / 100) * (Number.isFinite(viewport.height) ? viewport.height : 0);
    default: return 0;
  }
}

function v2LengthCssText(words, unitWord, valueWord, fontSize, viewport) {
  const unit = words[unitWord] >>> 0;
  if (unit === STYLE_V2_UNIT.autoNone || unit === STYLE_V2_UNIT.autoKeyword) return undefined;
  const value = readV2F32Word(words, valueWord);
  const vpWidth = Number.isFinite(viewport.width) ? viewport.width : 0;
  const vpHeight = Number.isFinite(viewport.height) ? viewport.height : 0;
  switch (unit) {
    case STYLE_V2_UNIT.px: return fmtPx(value);
    case STYLE_V2_UNIT.percent: return `${fmtNum(value)}%`;
    case STYLE_V2_UNIT.em: return fmtPx(value * fontSize);
    case STYLE_V2_UNIT.rem: return fmtPx(value * 16);
    case STYLE_V2_UNIT.vw: return fmtPx((value / 100) * vpWidth);
    case STYLE_V2_UNIT.vh: return fmtPx((value / 100) * vpHeight);
    default: return undefined;
  }
}

function v2LengthTextMap(words, fontSize, viewport) {
  const out = {};
  const add = (prop, unitWord, valueWord) => {
    const text = v2LengthCssText(words, unitWord, valueWord, fontSize, viewport);
    if (text !== undefined) out[prop] = text;
  };
  add('margin-top', STYLE_V2_WORD.MARGIN_TOP_UNIT, STYLE_V2_WORD.MARGIN_TOP_VALUE);
  add('margin-right', STYLE_V2_WORD.MARGIN_RIGHT_UNIT, STYLE_V2_WORD.MARGIN_RIGHT_VALUE);
  add('margin-bottom', STYLE_V2_WORD.MARGIN_BOTTOM_UNIT, STYLE_V2_WORD.MARGIN_BOTTOM_VALUE);
  add('margin-left', STYLE_V2_WORD.MARGIN_LEFT_UNIT, STYLE_V2_WORD.MARGIN_LEFT_VALUE);
  add('padding-top', STYLE_V2_WORD.PADDING_TOP_UNIT, STYLE_V2_WORD.PADDING_TOP_VALUE);
  add('padding-right', STYLE_V2_WORD.PADDING_RIGHT_UNIT, STYLE_V2_WORD.PADDING_RIGHT_VALUE);
  add('padding-bottom', STYLE_V2_WORD.PADDING_BOTTOM_UNIT, STYLE_V2_WORD.PADDING_BOTTOM_VALUE);
  add('padding-left', STYLE_V2_WORD.PADDING_LEFT_UNIT, STYLE_V2_WORD.PADDING_LEFT_VALUE);
  add('border-top-width', STYLE_V2_WORD.BORDER_TOP_WIDTH_UNIT, STYLE_V2_WORD.BORDER_TOP_WIDTH_VALUE);
  add('border-right-width', STYLE_V2_WORD.BORDER_RIGHT_WIDTH_UNIT, STYLE_V2_WORD.BORDER_RIGHT_WIDTH_VALUE);
  add('border-bottom-width', STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_UNIT, STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_VALUE);
  add('border-left-width', STYLE_V2_WORD.BORDER_LEFT_WIDTH_UNIT, STYLE_V2_WORD.BORDER_LEFT_WIDTH_VALUE);
  // Gaps: the kernel emits px 0 for both unset and explicit 0, and the
  // snapshot's `normal` fallback handles the unset case; only non-px units
  // (percent/em/rem/vw/vh) are lifted here.
  const addNonPx = (prop, unitWord, valueWord) => {
    if ((words[unitWord] >>> 0) === STYLE_V2_UNIT.px) return;
    add(prop, unitWord, valueWord);
  };
  addNonPx('column-gap', STYLE_V2_WORD.COLUMN_GAP_UNIT, STYLE_V2_WORD.COLUMN_GAP_VALUE);
  addNonPx('row-gap', STYLE_V2_WORD.ROW_GAP_UNIT, STYLE_V2_WORD.ROW_GAP_VALUE);
  return out;
}

function projectV2StyleRowToV1(words, viewport) {
  const rec = createStyleRecord();
  const u32 = rec.u32;
  const f32 = rec.f32;
  const vp = viewport && typeof viewport === 'object'
    ? {
      width: Number.isFinite(viewport.width) ? viewport.width : 0,
      height: Number.isFinite(viewport.height) ? viewport.height : 0,
    }
    : { width: 0, height: 0 };

  const fontSizeKind = words[STYLE_V2_WORD.FONT_SIZE_KIND] >>> 0;
  const fontSize = fontSizeKind === STYLE_V2_KIND.scalar.value
    ? readV2F32Word(words, STYLE_V2_WORD.FONT_SIZE_VALUE)
    : 16;
  f32[STYLE_U32.FONT_SIZE] = fontSize;

  let displayCode = null;
  const overrideCode = words[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] >>> 0;
  if (overrideCode !== 0) {
    const keyword = V2_DISPLAY_OVERRIDE_KEYWORD[overrideCode];
    if (keyword !== undefined && LEGACY_DISPLAY_CODE[keyword] !== undefined) {
      displayCode = LEGACY_DISPLAY_CODE[keyword];
    }
  }
  if (displayCode === null) {
    const keyword = V2_DISPLAY_KEYWORD[words[STYLE_V2_WORD.DISPLAY] >>> 0];
    if (keyword !== undefined && LEGACY_DISPLAY_CODE[keyword] !== undefined) {
      displayCode = LEGACY_DISPLAY_CODE[keyword];
    }
  }
  u32[STYLE_U32.DISPLAY] = (displayCode === null ? DISPLAY.BLOCK : displayCode) >>> 0;

  const setEnumSlot = (v2Word, keywordTable, legacyCodes, v1Slot, fallback) => {
    const keyword = keywordTable[words[v2Word] >>> 0];
    const code = keyword !== undefined ? legacyCodes[keyword] : undefined;
    u32[v1Slot] = (code === undefined ? fallback : code) >>> 0;
  };
  setEnumSlot(STYLE_V2_WORD.POSITION, V2_POSITION_KEYWORD, LEGACY_POSITION_CODE, STYLE_U32.POSITION, POSITION.STATIC);
  setEnumSlot(STYLE_V2_WORD.BOX_SIZING, V2_BOX_SIZING_KEYWORD, LEGACY_BOX_SIZING_CODE, STYLE_U32.BOX_SIZING, BOX_SIZING.CONTENT_BOX);
  setEnumSlot(STYLE_V2_WORD.OVERFLOW_X, V2_OVERFLOW_KEYWORD, LEGACY_OVERFLOW_CODE, STYLE_U32.OVERFLOW_X, OVERFLOW.VISIBLE);
  setEnumSlot(STYLE_V2_WORD.OVERFLOW_Y, V2_OVERFLOW_KEYWORD, LEGACY_OVERFLOW_CODE, STYLE_U32.OVERFLOW_Y, OVERFLOW.VISIBLE);
  setEnumSlot(STYLE_V2_WORD.FLEX_DIRECTION, V2_FLEX_DIRECTION_KEYWORD, LEGACY_FLEX_DIRECTION_CODE, STYLE_U32.FLEX_DIR, FLEX_DIRECTION.ROW);
  setEnumSlot(STYLE_V2_WORD.FLEX_WRAP, V2_FLEX_WRAP_KEYWORD, LEGACY_FLEX_WRAP_CODE, STYLE_U32.FLEX_WRAP, FLEX_WRAP.NOWRAP);
  setEnumSlot(STYLE_V2_WORD.ALIGN_ITEMS, V2_ALIGNMENT_KEYWORD, LEGACY_ALIGN_CODE, STYLE_U32.ALIGN_ITEMS, ALIGN.STRETCH);
  setEnumSlot(STYLE_V2_WORD.JUSTIFY_CONTENT, V2_ALIGNMENT_KEYWORD, LEGACY_JUSTIFY_CODE, STYLE_U32.JUSTIFY, JUSTIFY.FLEX_START);
  setEnumSlot(STYLE_V2_WORD.TEXT_ALIGN, V2_TEXT_ALIGN_KEYWORD, LEGACY_TEXT_ALIGN_CODE, STYLE_U32.TEXT_ALIGN, TEXT_ALIGN.LEFT);
  setEnumSlot(STYLE_V2_WORD.WHITE_SPACE, V2_WHITE_SPACE_KEYWORD, LEGACY_WHITE_SPACE_CODE, STYLE_U32.WHITE_SPACE, WHITE_SPACE.NORMAL);

  for (const spec of V2_UNIT_SLOT_SPECS) {
    const unitCode = words[spec.unitWord] >>> 0;
    if (unitCode === STYLE_V2_UNIT.autoNone) {
      u32[spec.v1Slot] = (spec.noneDefault ? UNIT.NONE : UNIT.AUTO) >>> 0;
      f32[spec.v1Slot + 1] = 0;
      continue;
    }
    const legacyUnit = V2_UNIT_TO_V1_UNIT[unitCode];
    if (legacyUnit === undefined) continue;
    u32[spec.v1Slot] = legacyUnit >>> 0;
    f32[spec.v1Slot + 1] = readV2F32Word(words, spec.valueWord);
  }

  for (const spec of V2_PX_SLOT_SPECS) {
    f32[spec.v1Slot] = v2LengthToPx(words, spec, fontSize, vp);
  }

  const flexGrowKind = words[STYLE_V2_WORD.FLEX_GROW_KIND] >>> 0;
  f32[STYLE_U32.FLEX_GROW] = flexGrowKind === STYLE_V2_KIND.scalar.value
    ? readV2F32Word(words, STYLE_V2_WORD.FLEX_GROW_VALUE)
    : 0;
  const flexShrinkKind = words[STYLE_V2_WORD.FLEX_SHRINK_KIND] >>> 0;
  f32[STYLE_U32.FLEX_SHRINK] = flexShrinkKind === STYLE_V2_KIND.scalar.value
    ? readV2F32Word(words, STYLE_V2_WORD.FLEX_SHRINK_VALUE)
    : 1;
  const opacityKind = words[STYLE_V2_WORD.OPACITY_KIND] >>> 0;
  f32[STYLE_U32.OPACITY] = opacityKind === STYLE_V2_KIND.scalar.value
    ? readV2F32Word(words, STYLE_V2_WORD.OPACITY_VALUE)
    : 1;
  const zIndexKind = words[STYLE_V2_WORD.Z_INDEX_KIND] >>> 0;
  rec.i32[STYLE_U32.Z_INDEX] = zIndexKind === STYLE_V2_KIND.zIndex.integer
    ? (words[STYLE_V2_WORD.Z_INDEX_VALUE] | 0)
    : 0;

  const lineHeightKind = words[STYLE_V2_WORD.LINE_HEIGHT_KIND] >>> 0;
  if (lineHeightKind === STYLE_V2_KIND.lineHeight.unitless) {
    f32[STYLE_U32.LINE_HEIGHT] = readV2F32Word(words, STYLE_V2_WORD.LINE_HEIGHT_VALUE) * fontSize;
  } else if (lineHeightKind === STYLE_V2_KIND.lineHeight.px) {
    f32[STYLE_U32.LINE_HEIGHT] = readV2F32Word(words, STYLE_V2_WORD.LINE_HEIGHT_VALUE);
  } else {
    f32[STYLE_U32.LINE_HEIGHT] = fontSize * 1.2;
  }

  f32[STYLE_U32.BG_COLOR_R] = readV2F32Word(words, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R);
  f32[STYLE_U32.BG_COLOR_G] = readV2F32Word(words, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G);
  f32[STYLE_U32.BG_COLOR_B] = readV2F32Word(words, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B);
  f32[STYLE_U32.BG_COLOR_A] = readV2F32Word(words, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A);
  f32[STYLE_U32.COLOR_R] = readV2F32Word(words, STYLE_V2_PAINT_WORD.COLOR_R);
  f32[STYLE_U32.COLOR_G] = readV2F32Word(words, STYLE_V2_PAINT_WORD.COLOR_G);
  f32[STYLE_U32.COLOR_B] = readV2F32Word(words, STYLE_V2_PAINT_WORD.COLOR_B);
  f32[STYLE_U32.COLOR_A] = readV2F32Word(words, STYLE_V2_PAINT_WORD.COLOR_A);
  f32[STYLE_U32.BORDER_COLOR_R] = readV2F32Word(words, STYLE_V2_PAINT_WORD.BORDER_COLOR_R);
  f32[STYLE_U32.BORDER_COLOR_G] = readV2F32Word(words, STYLE_V2_PAINT_WORD.BORDER_COLOR_G);
  f32[STYLE_U32.BORDER_COLOR_B] = readV2F32Word(words, STYLE_V2_PAINT_WORD.BORDER_COLOR_B);
  f32[STYLE_U32.BORDER_COLOR_A] = readV2F32Word(words, STYLE_V2_PAINT_WORD.BORDER_COLOR_A);
  f32[STYLE_U32.RADIUS_TL] = readV2F32Word(words, STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_LEFT);
  f32[STYLE_U32.RADIUS_TR] = readV2F32Word(words, STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_RIGHT);
  f32[STYLE_U32.RADIUS_BR] = readV2F32Word(words, STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_RIGHT);
  f32[STYLE_U32.RADIUS_BL] = readV2F32Word(words, STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_LEFT);
  f32[STYLE_U32.LETTER_SPACING] = readV2F32Word(words, STYLE_V2_PAINT_WORD.LETTER_SPACING);
  f32[STYLE_U32.FONT_WEIGHT] = readV2F32Word(words, STYLE_V2_PAINT_WORD.FONT_WEIGHT);
  u32[STYLE_U32.BORDER_STYLE] = words[STYLE_V2_PAINT_WORD.BORDER_STYLE] >>> 0;
  u32[STYLE_U32.VISIBILITY] = words[STYLE_V2_PAINT_WORD.VISIBILITY] >>> 0;
  u32[STYLE_U32.POINTER_EVENTS] = words[STYLE_V2_PAINT_WORD.POINTER_EVENTS] >>> 0;
  u32[STYLE_U32.TEXT_TRANSFORM] = words[STYLE_V2_PAINT_WORD.TEXT_TRANSFORM] >>> 0;

  const sideRef = (kind, v1Slot) => {
    const id = words[SIDE_TABLE_REF_WORD[kind]] >>> 0;
    u32[v1Slot] = id === 0 ? AUX_NONE : (id - 1) >>> 0;
  };
  sideRef('gradients', STYLE_U32.GRAD_REF);
  sideRef('shadows', STYLE_U32.AUX_SHADOW_REF);
  sideRef('transforms', STYLE_U32.TRANSFORM_REF);
  sideRef('images', STYLE_U32.BG_IMAGE_RES_ID);

  return rec;
}

function inheritedPseudoBoxExtras(boxExtras) {
  if (!boxExtras || typeof boxExtras !== 'object') return null;
  const inherited = {
    fontStyle: boxExtras.fontStyle,
    fontVariantNumeric: boxExtras.fontVariantNumeric,
    whiteSpace: boxExtras.whiteSpace,
    wordBreak: boxExtras.wordBreak,
    overflowWrap: boxExtras.overflowWrap,
  };
  if (Array.isArray(boxExtras.textShadow) && boxExtras.textShadow.length > 0) {
    inherited.textShadow = boxExtras.textShadow;
  }
  return inherited;
}

function inheritedPseudoRecordFrom(originEntry) {
  const rec = createStyleRecord();
  const src = originEntry && originEntry.record;
  if (!src || !src.f32 || !src.u32) return rec;
  const copyF32 = (slot) => {
    const value = src.f32[slot];
    if (Number.isFinite(value)) rec.f32[slot] = value;
  };
  const copyU32 = (slot) => {
    rec.u32[slot] = src.u32[slot] >>> 0;
  };
  copyF32(STYLE_U32.COLOR_R);
  copyF32(STYLE_U32.COLOR_G);
  copyF32(STYLE_U32.COLOR_B);
  copyF32(STYLE_U32.COLOR_A);
  copyF32(STYLE_U32.FONT_SIZE);
  copyF32(STYLE_U32.FONT_WEIGHT);
  copyF32(STYLE_U32.LINE_HEIGHT);
  copyF32(STYLE_U32.LETTER_SPACING);
  copyU32(STYLE_U32.TEXT_ALIGN);
  copyU32(STYLE_U32.TEXT_TRANSFORM);
  copyU32(STYLE_U32.WHITE_SPACE);
  copyU32(STYLE_U32.VISIBILITY);
  copyU32(STYLE_U32.POINTER_EVENTS);
  return rec;
}

function mapV2SideTablesForSnapshot(sideTables) {
  if (!sideTables || typeof sideTables !== 'object') return null;
  if (!Array.isArray(sideTables.transforms)) return sideTables;
  const transforms = sideTables.transforms.map((row) => {
    if (!row || typeof row !== 'object' || !Array.isArray(row.matrix) || row.matrix.length !== 6) return row;
    const tx = Number(row.translatePercentX) || 0;
    const ty = Number(row.translatePercentY) || 0;
    const cx = Number(row.translatePercentCrossX) || 0;
    const cy = Number(row.translatePercentCrossY) || 0;
    if (tx === 0 && ty === 0 && cx === 0 && cy === 0) return row.matrix;
    return { matrix: row.matrix, pctW: [tx, cy], pctH: [cx, ty] };
  });
  return { ...sideTables, transforms };
}

function adaptV2ResolverEntry(entry, resolver, node, pseudoName, resolveOptions, viewport) {
  if (!entry || !isStyleRecordV2Row(entry.record)) return entry;
  const words = entry.record;
  // Strict v2 validation (schema rev 0..3, reserved words, enum/unit ranges)
  // before projecting: the kernel row must satisfy the same contract the
  // decode path enforces.
  let v2DecodeError = null;
  try {
    const row = words.length === STYLE_RECORD_V2_STRIDE_WORDS
      ? words
      : words.subarray(0, STYLE_RECORD_V2_STRIDE_WORDS);
    decodeStyleRecordV2Strict(row);
  } catch (err) {
    v2DecodeError = err;
  }
  if (v2DecodeError !== null) {
    // A row rejected by the strict v2 contract fails closed: drop the record
    // and every word-derived lift so the snapshot reports initial values.
    return { ...entry, record: null, v2DecodeError };
  }
  let rawSideTables = null;
  try {
    if (resolver && typeof resolver.getStyleRecordV2SideTables === 'function') {
      rawSideTables = resolver.getStyleRecordV2SideTables();
    }
  } catch {
    rawSideTables = null;
  }
  const sideTables = mapV2SideTablesForSnapshot(rawSideTables);
  const next = {
    ...entry,
    record: projectV2StyleRowToV1(words, viewport),
    sideTables,
    tables: sideTables,
    v2DecodeError,
  };
  const call = (name, ...args) => {
    if (!resolver || typeof resolver[name] !== 'function') return undefined;
    try {
      return resolver[name](...args);
    } catch {
      return undefined;
    }
  };
  const pseudoArg = pseudoName ? pseudoName : resolveOptions;

  next.color = {
    r: readV2F32Word(words, STYLE_V2_PAINT_WORD.COLOR_R),
    g: readV2F32Word(words, STYLE_V2_PAINT_WORD.COLOR_G),
    b: readV2F32Word(words, STYLE_V2_PAINT_WORD.COLOR_B),
    a: readV2F32Word(words, STYLE_V2_PAINT_WORD.COLOR_A),
  };
  const fontSizeKind = words[STYLE_V2_WORD.FONT_SIZE_KIND] >>> 0;
  if (fontSizeKind === STYLE_V2_KIND.scalar.value) {
    next.fontSize = readV2F32Word(words, STYLE_V2_WORD.FONT_SIZE_VALUE);
  }
  const rootFontSize = call('getRootFontSize', node, resolveOptions);
  if (Number.isFinite(rootFontSize)) next.rootFontSizeForChildren = rootFontSize;

  const textStyle = call('getTextStyle', node, pseudoArg);
  if (textStyle && typeof textStyle === 'object') {
    if (typeof textStyle.whiteSpace === 'string') next.whiteSpace = textStyle.whiteSpace;
    if (typeof textStyle.wordBreak === 'string') next.wordBreak = textStyle.wordBreak;
    if (typeof textStyle.overflowWrap === 'string') next.overflowWrap = textStyle.overflowWrap;
  }

  const shadows = call('getStyleShadows', node, pseudoArg);
  if (shadows && typeof shadows === 'object') {
    if (Array.isArray(shadows.boxShadow)) next.boxShadow = shadows.boxShadow;
    if (Array.isArray(shadows.textShadow)) next.textShadow = shadows.textShadow;
  }

  const marginAuto = call('getMarginAuto', node, pseudoArg);
  if (marginAuto && typeof marginAuto === 'object') next.marginAuto = marginAuto;

  const vp = viewport && typeof viewport === 'object'
    ? {
      width: Number.isFinite(viewport.width) ? viewport.width : 0,
      height: Number.isFinite(viewport.height) ? viewport.height : 0,
    }
    : { width: 0, height: 0 };
  const v2FontSize = fontSizeKind === STYLE_V2_KIND.scalar.value
    ? readV2F32Word(words, STYLE_V2_WORD.FONT_SIZE_VALUE)
    : 16;
  next.v2LengthText = v2LengthTextMap(words, v2FontSize, vp);

  const verticalAlign = call('getVerticalAlign', node, pseudoArg);
  if (typeof verticalAlign === 'string') next.verticalAlign = verticalAlign;
  try {
    const textExtrasId = words[SIDE_TABLE_REF_WORD.textExtras] >>> 0;
    if (textExtrasId !== 0 && sideTables
      && Array.isArray(sideTables.textExtras) && Array.isArray(sideTables.fontFamilies)) {
      const row = sideTables.textExtras[textExtrasId - 1];
      const familyId = row && row.fontFamilyId !== undefined ? row.fontFamilyId >>> 0 : 0;
      if (familyId !== 0 && typeof sideTables.fontFamilies[familyId - 1] === 'string') {
        next.fontFamily = sideTables.fontFamilies[familyId - 1];
      }
    }
  } catch {
    // font-family is best effort (side-table interner shape may vary)
  }

  const zIndexKind = words[STYLE_V2_WORD.Z_INDEX_KIND] >>> 0;
  const zIndexValue = words[STYLE_V2_WORD.Z_INDEX_VALUE] | 0;
  // The style kernel emits integer kind with value 0 for unset/auto, so a
  // zero value is indistinguishable from the CSS initial `auto`; report
  // `auto` there and only trust provably non-zero integers (explicit integer
  // declarations are preserved by the inline effective map path above).
  if (zIndexKind === STYLE_V2_KIND.zIndex.integer && zIndexValue !== 0) {
    next.v2ZIndex = String(zIndexValue);
  } else {
    next.v2ZIndex = 'auto';
  }

  const computedBox = call('getComputedBox', node, pseudoName || undefined);
  const animationStyle = call('getAnimationStyle', node, pseudoName || undefined);
  if (animationStyle && typeof animationStyle === 'object') next.animationStyle = animationStyle;

  if (computedBox && typeof computedBox === 'object') {
    const boxExtras = {
      objectFit: computedBox.objectFit,
      objectPosition: computedBox.objectPosition,
      clipPath: computedBox.clipPath === undefined ? null : computedBox.clipPath,
      filter: Array.isArray(computedBox.filter) ? computedBox.filter : [],
      backdropFilter: Array.isArray(computedBox.backdropFilter) ? computedBox.backdropFilter : [],
      fontVariantNumeric: computedBox.fontVariantNumeric,
      fontStyle: computedBox.fontStyle,
      whiteSpace: computedBox.whiteSpace,
      wordBreak: computedBox.wordBreak,
      overflowWrap: computedBox.overflowWrap,
      animation: animationStyle && animationStyle.animationText !== undefined ? animationStyle.animationText : null,
      transition: animationStyle && animationStyle.transitionText !== undefined ? animationStyle.transitionText : null,
      backgroundClip: computedBox.backgroundClip || null,
      textFillColor: computedBox.textFillColor === undefined ? null : computedBox.textFillColor,
      transformOrigin: computedBox.transformOrigin || null,
      textStroke: computedBox.textStroke || null,
    };
    if (Array.isArray(computedBox.boxShadow) && computedBox.boxShadow.length > 0) boxExtras.boxShadow = computedBox.boxShadow;
    if (Array.isArray(computedBox.textShadow) && computedBox.textShadow.length > 0) boxExtras.textShadow = computedBox.textShadow;
    if (computedBox.textStroke) next.textStroke = computedBox.textStroke;
    const relevant = computedBox.relevant === true
      || boxExtras.clipPath !== null
      || boxExtras.filter.length > 0
      || boxExtras.backdropFilter.length > 0
      || boxExtras.transformOrigin !== null
      || boxExtras.textStroke !== null
      || (Array.isArray(boxExtras.boxShadow) && boxExtras.boxShadow.length > 0)
      || (Array.isArray(boxExtras.textShadow) && boxExtras.textShadow.length > 0)
      || boxExtras.backgroundClip !== null
      || (typeof boxExtras.fontStyle === 'string' && boxExtras.fontStyle !== 'normal');
    next.boxExtras = relevant ? boxExtras : null;
  }

  const tableStyle = call('getTableStyle', node, pseudoArg);
  if (tableStyle && typeof tableStyle === 'object') next.tableStyle = tableStyle;
  const gridStyle = call('getGridStyle', node, pseudoName || undefined);
  if (gridStyle && typeof gridStyle === 'object') next.gridStyle = gridStyle;
  const flexBasis = call('getFlexBasis', node, pseudoArg);
  if (flexBasis !== undefined && flexBasis !== null) next.flexBasis = flexBasis;

  return next;
}

function buildSnapshotValues(input) {
  const {
    entry,
    originEntry,
    parentEntry,
    pseudoName,
    viewport,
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
    for (let i = 0; i < LENGTH_UNIT_SLOT_KEYS.length; i += 1) {
      const prop = LENGTH_UNIT_SLOT_KEYS[i];
      values[prop] = unitSlotToCss(record, LENGTH_UNIT_SLOTS[prop], viewport);
    }
    for (let i = 0; i < FLOAT_PX_SLOT_KEYS.length; i += 1) {
      const prop = FLOAT_PX_SLOT_KEYS[i];
      values[prop] = fmtPx(readStyleF32(record, FLOAT_PX_SLOTS[prop]));
    }
    // Kernel mode: auto margins are a v2 unit tag, not a px value.
    if (entry && entry.marginAuto && typeof entry.marginAuto === 'object') {
      for (const side of ['top', 'right', 'bottom', 'left']) {
        if (entry.marginAuto[side] === true) values[`margin-${side}`] = 'auto';
      }
    }
    // Kernel mode: preserve authored percent/em length units (the projected
    // v1 px slots lose them); the JS oracle keeps percent values verbatim.
    if (entry && entry.v2LengthText && typeof entry.v2LengthText === 'object') {
      for (let i = 0; i < FLOAT_PX_SLOT_KEYS.length; i += 1) {
        const prop = FLOAT_PX_SLOT_KEYS[i];
        const text = entry.v2LengthText[prop];
        if (text !== undefined && effTrim(prop) === undefined) values[prop] = text;
      }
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
      : (entry && typeof entry.v2ZIndex === 'string' ? entry.v2ZIndex : 'auto');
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
    if (entry && entry.v2LengthText && typeof entry.v2LengthText === 'object') {
      if (effTrim('column-gap') === undefined && entry.v2LengthText['column-gap'] !== undefined) {
        values['column-gap'] = entry.v2LengthText['column-gap'];
      }
      if (effTrim('row-gap') === undefined && entry.v2LengthText['row-gap'] !== undefined) {
        values['row-gap'] = entry.v2LengthText['row-gap'];
      }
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
  const borderSides = ['top', 'right', 'bottom', 'left'];
  for (const side of borderSides) {
    const styleProp = `border-${side}-style`;
    const styleRaw = effTrim(styleProp);
    if (styleRaw !== undefined) {
      const lowStyle = styleRaw.toLowerCase().trim();
      if (BORDER_STYLE_ONLY_KEYWORDS.has(lowStyle)) {
        values[styleProp] = lowStyle;
      } else if (lowStyle !== 'inherit' && lowStyle !== 'initial' && lowStyle !== 'unset') {
        values[styleProp] = styleRaw;
      }
    }
  }
  const borderStyleRawAll = effTrim('border-style');
  if (borderStyleRawAll !== undefined) {
    const lowAll = borderStyleRawAll.toLowerCase().trim();
    if (!BORDER_STYLE_ONLY_KEYWORDS.has(lowAll) && lowAll !== 'inherit' && lowAll !== 'initial' && lowAll !== 'unset') {
      let styleTokens = null;
      try {
        styleTokens = splitValueTokens(borderStyleRawAll);
      } catch {
        styleTokens = null;
      }
      const replicatedStyles = styleTokens
        ? replicateFourValues(styleTokens.map((tok) => String(tok).toLowerCase().trim()))
        : undefined;
      if (replicatedStyles && replicatedStyles.every((tok) => BORDER_STYLE_ONLY_KEYWORDS.has(tok))) {
        borderSides.forEach((side, index) => {
          if (effTrim(`border-${side}-style`) === undefined) {
            values[`border-${side}-style`] = replicatedStyles[index];
          }
        });
      }
    }
  }
  values['border-style'] = collapse4([
    values['border-top-style'],
    values['border-right-style'],
    values['border-bottom-style'],
    values['border-left-style'],
  ]);
  const borderColorRawAll = effTrim('border-color');
  if (borderColorRawAll !== undefined) {
    const lowColorAll = borderColorRawAll.toLowerCase().trim();
    if (lowColorAll !== 'inherit' && lowColorAll !== 'initial' && lowColorAll !== 'unset') {
      let colorTokens = null;
      try {
        colorTokens = splitValueTokens(borderColorRawAll);
      } catch {
        colorTokens = null;
      }
      const replicatedColors = colorTokens
        ? replicateFourValues(colorTokens.map((tok) => {
          if (String(tok).toLowerCase().trim() === 'currentcolor') return fmtColor(color);
          const parsedTok = parseColor(tok, color);
          return parsedTok ? fmtColor(parsedTok) : null;
        }))
        : undefined;
      if (replicatedColors && replicatedColors.every((tok) => tok !== null)) {
        borderSides.forEach((side, index) => {
          if (effTrim(`border-${side}-color`) === undefined) {
            values[`border-${side}-color`] = replicatedColors[index];
          }
        });
      }
    }
  }
  values['border-color'] = collapse4([
    values['border-top-color'],
    values['border-right-color'],
    values['border-bottom-color'],
    values['border-left-color'],
  ]);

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
    } else if (entry) {
      // Kernel mode: no effective map; lift the longhands the kernel exposes
      // through its getters / side tables.
      if (prop === 'vertical-align' && typeof entry.verticalAlign === 'string') {
        values[prop] = entry.verticalAlign;
      } else if (prop === 'font-family' && typeof entry.fontFamily === 'string' && entry.fontFamily !== '') {
        values[prop] = entry.fontFamily;
      }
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
      const serialized = serializeAnimationShorthand(roundRecordTimes(animations));
      animationText = serialized || '';
    }
  }
  if (transitionText === null && transitions !== null) {
    if (recordsAllDefault(transitions, isDefaultTransitionRecord)) {
      transitionText = '';
    } else {
      const serialized = serializeTransitionShorthand(roundRecordTimes(transitions));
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
      values.filter = filterListToCss(extras.filter);
    }
    if (extras.backdropFilter && extras.backdropFilter.length > 0) {
      values['backdrop-filter'] = filterListToCss(extras.backdropFilter);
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

  const visualLengthCtx = {
    parentFontSize: fontSize,
    rootFontSize,
    viewport,
    percentBase: viewport && viewport.width,
  };
  const visualFilterOpts = { currentColor: color, lengthCtx: visualLengthCtx };
  const extrasNow = entry && entry.boxExtras && typeof entry.boxExtras === 'object' ? entry.boxExtras : null;
  const pickShadowLayers = (isBox) => {
    if (isBox && Array.isArray(entry && entry.boxShadow)) return entry.boxShadow;
    if (!isBox && Array.isArray(entry && entry.textShadow)) return entry.textShadow;
    if (extrasNow) {
      const fromExtras = isBox ? extrasNow.boxShadow : extrasNow.textShadow;
      if (Array.isArray(fromExtras)) return fromExtras;
    }
    return null;
  };
  const serializeShadowProp = (prop, isBox) => {
    const layers = pickShadowLayers(isBox);
    const raw = effTrim(prop);
    const low = raw !== undefined ? raw.toLowerCase().trim() : '';
    if (Array.isArray(layers)) {
      if (layers.length === 0) {
        if (raw !== undefined && low !== 'none' && low !== 'initial' && low !== 'unset' && low !== 'revert' && low !== 'revert-layer') {
          const parsed = parseShadowList(raw, { currentColor: color, lengthCtx: visualLengthCtx });
          if (parsed && parsed.length > 0) return shadowListToCss(parsed, isBox);
        }
        return 'none';
      }
      return shadowListToCss(layers, isBox);
    }
    if (raw === undefined) return 'none';
    if (low === 'none' || low === 'initial' || low === 'unset' || low === 'revert' || low === 'revert-layer') return 'none';
    const parsed = parseShadowList(raw, { currentColor: color, lengthCtx: visualLengthCtx });
    if (parsed) return shadowListToCss(parsed, isBox);
    return raw;
  };
  values['box-shadow'] = serializeShadowProp('box-shadow', true);
  values['text-shadow'] = serializeShadowProp('text-shadow', false);

  const serializeFilterProp = (prop, extrasList) => {
    const raw = effTrim(prop);
    if (Array.isArray(extrasList) && extrasList.length > 0) {
      return filterListToCss(extrasList);
    }
    if (raw === undefined) return 'none';
    const low = raw.toLowerCase().trim();
    if (low === 'none' || low === 'initial' || low === 'unset' || low === 'revert' || low === 'revert-layer') return 'none';
    const parsed = parseFilterList(raw, visualFilterOpts);
    if (parsed) return filterListToCss(parsed);
    return raw;
  };
  values.filter = serializeFilterProp('filter', extrasNow ? extrasNow.filter : null);
  values['backdrop-filter'] = serializeFilterProp('backdrop-filter', extrasNow ? extrasNow.backdropFilter : null);

  const clipShapeFromExtras = extrasNow && extrasNow.clipPath && typeof extrasNow.clipPath === 'object'
    ? extrasNow.clipPath
    : null;
  const clipPathRaw = effTrim('clip-path');
  if (clipShapeFromExtras) {
    values['clip-path'] = clipPathToCss(clipShapeFromExtras, visualLengthCtx);
  } else if (clipPathRaw !== undefined) {
    const lowClip = clipPathRaw.toLowerCase().trim();
    if (lowClip === 'none' || lowClip === 'initial' || lowClip === 'unset' || lowClip === 'revert' || lowClip === 'revert-layer') {
      values['clip-path'] = 'none';
    } else {
      const parsedClip = parseClipPath(clipPathRaw);
      values['clip-path'] = parsedClip ? clipPathToCss(parsedClip, visualLengthCtx) : clipPathRaw;
    }
  } else {
    values['clip-path'] = 'none';
  }

  const outlineRaw = effTrim('outline');
  const outlineFromShorthand = outlineRaw !== undefined ? parseOutlineShorthandText(outlineRaw, color) : null;
  const outlineStyleRaw = effTrim('outline-style');
  let outlineStyle;
  if (outlineStyleRaw !== undefined) {
    const lowStyle = outlineStyleRaw.toLowerCase().trim();
    outlineStyle = BORDER_STYLE_ONLY_KEYWORDS.has(lowStyle) || lowStyle === 'auto' ? lowStyle : outlineStyleRaw;
  } else if (outlineFromShorthand) {
    outlineStyle = outlineFromShorthand.style;
  } else {
    outlineStyle = 'none';
  }
  values['outline-style'] = outlineStyle;
  const outlineStyleIsNone = outlineStyle === 'none' || outlineStyle === 'hidden';
  const outlineWidthRaw = effTrim('outline-width');
  if (outlineStyleIsNone) {
    values['outline-width'] = '0px';
  } else if (outlineWidthRaw === undefined) {
    if (outlineFromShorthand) {
      const kwShortWidth = borderKeywordWidthPx(outlineFromShorthand.width);
      if (kwShortWidth !== null) {
        values['outline-width'] = kwShortWidth;
      } else {
        const shortLen = parseLength(outlineFromShorthand.width);
        if (shortLen && outlineFromShorthand.width.toLowerCase().trim() !== 'medium') {
          const pxShort = resolveLength(shortLen, visualLengthCtx);
          values['outline-width'] = pxShort === null ? outlineFromShorthand.width : fmtPx(pxShort);
        } else {
          values['outline-width'] = '3px';
        }
      }
    } else {
      values['outline-width'] = '3px';
    }
  } else {
    const kwWidth = borderKeywordWidthPx(outlineWidthRaw);
    if (kwWidth !== null) {
      values['outline-width'] = kwWidth;
    } else {
      const resolvedWidth = resolveDeclaredLengthPx('outline-width');
      values['outline-width'] = resolvedWidth !== undefined ? resolvedWidth : outlineWidthRaw;
    }
  }
  const outlineColorRaw = effTrim('outline-color');
  const effectiveOutlineColorRaw = outlineColorRaw !== undefined
    ? outlineColorRaw
    : (outlineFromShorthand ? outlineFromShorthand.color : undefined);
  if (effectiveOutlineColorRaw === undefined) {
    values['outline-color'] = outlineStyleRaw !== undefined ? fmtColor(color) : 'rgb(0, 0, 0)';
  } else {
    const lowOutlineColor = effectiveOutlineColorRaw.toLowerCase().trim();
    if (lowOutlineColor === 'invert' || lowOutlineColor === 'auto') {
      values['outline-color'] = lowOutlineColor;
    } else if (lowOutlineColor === 'currentcolor') {
      values['outline-color'] = fmtColor(color);
    } else if (lowOutlineColor === 'initial' || lowOutlineColor === 'unset' || lowOutlineColor === 'revert' || lowOutlineColor === 'revert-layer') {
      values['outline-color'] = fmtColor(color);
    } else {
      const parsedOutlineColor = parseColor(effectiveOutlineColorRaw, color);
      values['outline-color'] = parsedOutlineColor ? fmtColor(parsedOutlineColor) : effectiveOutlineColorRaw;
    }
  }
  const outlineOffsetRaw = effTrim('outline-offset');
  if (outlineOffsetRaw === undefined) {
    values['outline-offset'] = '0px';
  } else {
    const resolvedOffset = resolveDeclaredLengthPx('outline-offset');
    values['outline-offset'] = resolvedOffset !== undefined ? resolvedOffset : outlineOffsetRaw;
  }
  if (outlineRaw !== undefined && outlineRaw.toLowerCase().trim() === 'none') {
    values['outline-style'] = 'none';
    values['outline-width'] = '0px';
  }
  values.outline = outlineStyle === 'none' || outlineStyle === 'hidden'
    ? ''
    : `${values['outline-width']} ${outlineStyle} ${values['outline-color']}`;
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

  for (const side of borderSides) {
    const widthProp = `border-${side}-width`;
    const widthRaw = effTrim(widthProp);
    if (widthRaw !== undefined) {
      const kwSideWidth = borderKeywordWidthPx(widthRaw);
      if (kwSideWidth !== null && values[widthProp] !== kwSideWidth) {
        // Slot values already resolve thin/medium/thick; keep the explicit
        // declaration authoritative when a side-table value disagrees.
        const resolvedSideWidth = resolveDeclaredLengthPx(widthProp);
        if (resolvedSideWidth !== undefined && resolvedSideWidth !== widthRaw.toLowerCase()) {
          values[widthProp] = resolvedSideWidth;
        } else if (kwSideWidth !== null) {
          values[widthProp] = kwSideWidth;
        }
      }
    }
  }
  const borderWidthRawAll = effTrim('border-width');
  if (borderWidthRawAll !== undefined) {
    const lowWidthAll = borderWidthRawAll.toLowerCase().trim();
    if (lowWidthAll !== 'inherit' && lowWidthAll !== 'initial' && lowWidthAll !== 'unset') {
      let widthTokens = null;
      try {
        widthTokens = splitValueTokens(borderWidthRawAll);
      } catch {
        widthTokens = null;
      }
      const replicatedWidths = widthTokens
        ? replicateFourValues(widthTokens.map((tok) => {
          const kwTok = borderKeywordWidthPx(tok);
          if (kwTok !== null) return kwTok;
          const lenTok = parseLength(tok);
          if (!lenTok || lenTok.unit === '%' || lenTok.unit === 'auto' || lenTok.unit === 'none') return null;
          const pxTok = resolveLength(lenTok, visualLengthCtx);
          return pxTok === null ? null : fmtPx(pxTok);
        }))
        : undefined;
      if (replicatedWidths && replicatedWidths.every((tok) => tok !== null)) {
        borderSides.forEach((side, index) => {
          if (effTrim(`border-${side}-width`) === undefined) {
            values[`border-${side}-width`] = replicatedWidths[index];
          }
        });
      }
    }
  }
  // CSS 2.1 computed border-width: `border: none` (and any side whose
  // style longhand was explicitly declared none/hidden) computes its
  // width to 0px. A side that merely kept the initial `none` style while
  // declaring only a width (e.g. `border-left-width: 2px` alone) keeps
  // that width — the host's box-size consumers subtract declared border
  // widths regardless of style, and Chrome's used-value path agrees.
  const borderNoneAlone = (effTrim('border') || '').toLowerCase().trim() === 'none';
  for (const side of borderSides) {
    const sideStyle = String(values[`border-${side}-style`] || '').toLowerCase().trim();
    const sideStyleDeclared = effTrim(`border-${side}-style`) !== undefined
      || effTrim('border-style') !== undefined
      || effTrim('border') !== undefined;
    if ((sideStyle === 'none' || sideStyle === 'hidden') && (borderNoneAlone || sideStyleDeclared)) {
      values[`border-${side}-width`] = '0px';
    }
  }
  values['border-width'] = collapse4([
    values['border-top-width'],
    values['border-right-width'],
    values['border-bottom-width'],
    values['border-left-width'],
  ]);
  values['border-top'] = borderSideToCss(
    values['border-top-width'],
    values['border-top-style'],
    values['border-top-color'],
  );
  values['border-right'] = borderSideToCss(
    values['border-right-width'],
    values['border-right-style'],
    values['border-right-color'],
  );
  values['border-bottom'] = borderSideToCss(
    values['border-bottom-width'],
    values['border-bottom-style'],
    values['border-bottom-color'],
  );
  values['border-left'] = borderSideToCss(
    values['border-left-width'],
    values['border-left-style'],
    values['border-left-color'],
  );
  values.border = (
    values['border-top-width'] === values['border-right-width']
    && values['border-top-width'] === values['border-bottom-width']
    && values['border-top-width'] === values['border-left-width']
    && values['border-top-style'] === values['border-right-style']
    && values['border-top-style'] === values['border-bottom-style']
    && values['border-top-style'] === values['border-left-style']
    && values['border-top-color'] === values['border-right-color']
    && values['border-top-color'] === values['border-bottom-color']
    && values['border-top-color'] === values['border-left-color']
  ) ? values['border-top'] : '';

  for (const prop of COMPUTED_STYLE_PROPERTIES) {
    if (values[prop] === undefined) {
      values[prop] = INITIAL_VALUES[prop] !== undefined ? INITIAL_VALUES[prop] : '';
    }
  }
  if (values['border-color'] === undefined || values['border-color'] === '') {
    values['border-color'] = collapse4([
      values['border-top-color'] || 'rgba(0, 0, 0, 0)',
      values['border-right-color'] || 'rgba(0, 0, 0, 0)',
      values['border-bottom-color'] || 'rgba(0, 0, 0, 0)',
      values['border-left-color'] || 'rgba(0, 0, 0, 0)',
    ]);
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

  return { values, custom };
}

/**
 * Create the computed-style service bound to a host document and viewport
 * getter. Options:
 * - `doc`: the VirtualDocument (required).
 * - `getViewport()`: live viewport copy supplier (defaults to 0x0).
 * - `getPseudoStates(node)`: optional pseudo-state source forwarded to the
 *   resolver (defaults to the resolver default, reading `node._pseudo`).
 * - `resolver`: the one StyleResolver to borrow (boot passes the assembly
 *   resolver on the shared VirtualDocument; standalone hosts pass a resolver
 *   they built and own). The service never calls setRules/setKeyframes on it.
 * - `getResolver()`: optional lazy borrowed-resolver supplier, consulted
 *   when no resolver was injected at construction (boot passes the assembly
 *   handle's `styleResolver` once the assembly exists).
 * - `flushStylesIfDirty()`: optional pending-dirty flush callback; falls back
 *   to `resolver.__airFlushDirty` or `doc.flushDirtyBatch({ notify: true })`.
 * - `layoutOf()` / `getLayoutBox()`: optional layout box supplier for
 *   transform percentage resolution.
 *
 * Returned service API (the host getter hook contract):
 * - `getComputedStyle(element, pseudoElement?)` -> snapshot declaration.
 *   Throws TypeError for non-element input and for malformed pseudo names.
 * - `attachResolver(resolver)` -> late-bind a borrowed resolver.
 * - `detachResolver()` -> restore the pre-attach borrowed resolver.
 * - `getResolver()` -> the active borrowed resolver (or null).
 * - `dispose()` -> clears detach state.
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
  const getResolverFn = typeof options.getResolver === 'function' ? options.getResolver : null;
  const flushStylesIfDirtyFn = typeof options.flushStylesIfDirty === 'function' ? options.flushStylesIfDirty : null;
  let manualResolver = null;
  let preAttachResolver = null;
  let hasDetached = false;

  // Lazy borrowed resolver (M991): boot owns the assembly resolver only after
  // the assembly is created, long after the webhost exists. A resolver
  // supplied through `options.getResolver()` is adopted on first use and
  // re-checked whenever its identity changes. The service never builds or
  // replaces a rule set: it resolves on the single shared document through
  // that one resolver. A manually attached resolver (`attachResolver`) wins
  // over the supplier until `detachResolver` restores the pre-attach one.
  function pollBorrowedResolver() {
    if (manualResolver) return manualResolver;
    if (!getResolverFn) return borrowedResolver;
    try {
      const supplied = getResolverFn();
      if (supplied && typeof supplied === 'object' && supplied !== borrowedResolver) {
        borrowedResolver = supplied;
      }
    } catch {
      // supplier failure keeps the current resolver
    }
    return borrowedResolver;
  }

  function activeResolver() {
    return pollBorrowedResolver();
  }

  // Flush pending document dirty records before resolving so inline style,
  // class and attribute mutations between frames are reflected immediately.
  // The optional flushStylesIfDirty hook wins, then a resolver with an
  // attached `__airFlushDirty` hook (boot wires its single-tree dirty flush
  // there), then the document's own `flushDirtyBatch({ notify: true })`.
  // Dirty-probe memo (M81): the clean path probes hasPendingDirty() once
  // instead of twice. A pending document still flushes and is re-probed
  // after the flush for the invalidate gate, so the gate always judges
  // post-flush state (same as before the memo) and mutations landing
  // during the flush are still seen.
  function hasPendingDirty() {
    return !!doc && typeof doc.hasPendingDirty === 'function' && doc.hasPendingDirty();
  }

  function flushPendingDirty(pending) {
    if (!pending) return;
    const resolver = activeResolver();
    let flush = flushStylesIfDirtyFn;
    if (!flush && resolver && typeof resolver.__airFlushDirty === 'function') {
      flush = () => resolver.__airFlushDirty();
    }
    try {
      if (flush) flush();
      else if (typeof doc.flushDirtyBatch === 'function') doc.flushDirtyBatch({ notify: true });
    } catch {
      // best effort: the resolver input validation still sees live node state
    }
  }

  function pseudoStatesFor(node) {
    if (!getPseudoStatesFn) return undefined;
    try {
      const value = getPseudoStatesFn(node);
      if (value !== undefined && value !== null) return value;
    } catch {
      // fall through to resolver default (node._pseudo)
    }
    return undefined;
  }

  function computeStyleFor(element, pseudoElement) {
    if (!isElementNode(element)) {
      throw new TypeError('getComputedStyle requires an Element');
    }
    const pseudoName = normalizePseudoArgument(pseudoElement);
    const pendingDirty = hasPendingDirty();
    flushPendingDirty(pendingDirty);
    const resolver = activeResolver();
    const viewport = getViewportFn() || { width: 0, height: 0 };
    const targetNode = element;
    const pseudoStates = pseudoStatesFor(element);
    const resolveOptions = { viewport };
    if (pseudoStates !== undefined) resolveOptions.pseudoStates = pseudoStates;
    // Polling contract: every call re-resolves against the live document so
    // inline style, class and attribute mutations since the last call are
    // visible immediately. The resolver cache would otherwise serve the
    // entry computed for an earlier tree state (its dirty flags are only
    // maintained by explicit resolveDirty plumbing). Invalidating the
    // target subtree is cheap relative to a full rebuild and mirrors the
    // forced-reflow semantics browsers apply on computed-style reads.
    // Freshness gate (M60): when the document reports no pending dirty
    // records, the target node itself is also unmutated (pending dirty
    // records are exactly the mutation channel for inline style, class
    // and attribute edits, and flushPendingDirty above already delivered
    // any that existed through the single dirty channel), so the
    // resolver's own input snapshots revalidate the cached entry in
    // _resolveElementInternal without a forced invalidation. Any pending
    // dirty record keeps the old unconditional invalidate. The resolver
    // cache also re-checks nodeMatchesInputs on every hit, so a direct
    // node field poke that bypasses the dirty channel still misses the
    // cache and recomputes. When the entry probe already saw a clean
    // document that single probe is conclusive; after a flush the gate
    // re-probes so it judges the post-flush state.
    const docClean = !pendingDirty || !hasPendingDirty();
    try {
      if (resolver && typeof resolver.invalidate === 'function' && !docClean) {
        resolver.invalidate(targetNode);
      }
    } catch {
      // best effort: a read-only or foreign resolver keeps its own caching
    }

    let entry = null;
    let originEntry = null;
    try {
      if (pseudoName) {
        originEntry = resolver && resolver._resolveNodeEntry
          ? safeResolveEntry(resolver, targetNode, resolveOptions)
          : null;
        // Kernel resolver view: no `_resolveNodeEntry`, but `resolveNode`
        // returns the origin element's 128-word v2 row. Adapt it so a pseudo
        // without a matching rule still inherits font-size/color from its
        // originating element.
        if (!originEntry && resolver && typeof resolver.resolveNode === 'function'
          && typeof resolver.getStyleRecordV2 === 'function') {
          try {
            const originRecord = resolver.resolveNode(targetNode, resolveOptions);
            if (originRecord) {
              originEntry = { node: targetNode, record: originRecord, effective: null, rawCustom: null };
            }
          } catch {
            originEntry = null;
          }
        }
        if (originEntry && isStyleRecordV2Row(originEntry.record)) {
          originEntry = adaptV2ResolverEntry(originEntry, resolver, targetNode, null, resolveOptions, viewport);
        }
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
        entry = resolver && resolver._resolveNodeEntry
          ? safeResolveEntry(resolver, targetNode, resolveOptions)
          : null;
        if (!entry) {
          const record = resolver && typeof resolver.resolveNode === 'function'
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
        record = resolver && typeof resolver.resolveNode === 'function'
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

    // Default kernel style mode: the resolver view returns 128-word
    // StyleRecord v2 rows; project them to the legacy v1 record and lift the
    // v2 side channels onto the entry the snapshot builder consumes.
    if (entry && isStyleRecordV2Row(entry.record)) {
      entry = adaptV2ResolverEntry(entry, resolver, targetNode, pseudoName, resolveOptions, viewport);
      if (pseudoName) {
        if (!originEntry || !originEntry.record) {
          let originRecord = null;
          try {
            originRecord = resolver && typeof resolver.resolveNode === 'function'
              ? resolver.resolveNode(targetNode, resolveOptions)
              : null;
          } catch {
            originRecord = null;
          }
          if (originRecord) {
            originEntry = adaptV2ResolverEntry(
              { node: targetNode, record: originRecord, effective: null, rawCustom: null },
              resolver,
              targetNode,
              null,
              resolveOptions,
              viewport,
            );
          }
        } else if (isStyleRecordV2Row(originEntry.record)) {
          originEntry = adaptV2ResolverEntry(originEntry, resolver, targetNode, null, resolveOptions, viewport);
        }
        if (originEntry) {
          if (!entry.rawCustom) entry = { ...entry, rawCustom: originEntry.rawCustom };
          if (!Number.isFinite(entry.fontSize)) entry = { ...entry, fontSize: originEntry.fontSize };
          if (!Number.isFinite(entry.rootFontSizeForChildren)) {
            entry = { ...entry, rootFontSizeForChildren: originEntry.rootFontSizeForChildren };
          }
          if (!entry.color) entry = { ...entry, color: originEntry.color };
        }
      } else {
        originEntry = entry;
      }
    }

    const resolverTables = resolver && resolver._tables ? resolver._tables : null;
    const sideTables = resolverTables
      ? { transforms: resolverTables.transforms }
      : null;
    const entryView = entry.sideTables
      ? entry
      : { ...entry, sideTables, tables: resolverTables };
    if (!pseudoName && !entryView.effective && entryView.node) {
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
      targetElement: element,
      layoutOfFn,
    });
    return new ComputedStyleSnapshot(data);
  }

  // Per-service resolver context pool (M60): the resolver ctx object,
  // counters and visited set are per-call scratch (the resolver reads
  // counters/visited synchronously during _resolveNodeEntry and never
  // retains the ctx), so one stack of ctx objects can be reused across
  // calls on this service. The pool is keyed to the resolver instance:
  // switching resolvers (attach/detach, lazy supplier swap) discards it.
  // `styles` still comes from the resolver itself (resolver._styles), so
  // pooled contexts never mix two resolvers' style maps. A nested
  // getComputedStyle (a hostile getter firing mid-resolve) pops a second
  // ctx from the pool; the stack depth is capped so pathological
  // re-entrancy cannot grow it without bound.
  let pooledResolver = null;
  let pooledCtxs = [];
  function acquireResolverCtx(resolver, resolveOptions) {
    const prepared = typeof resolver._prepareContext === 'function'
      ? resolver._prepareContext(resolveOptions)
      : {
        viewport: resolveOptions.viewport || { width: 0, height: 0 },
        pseudoStates: resolveOptions.pseudoStates !== undefined ? resolveOptions.pseudoStates : null,
        contextKey: 'computed-style',
      };
    const styles = resolver._styles || (resolver._styles = new Map());
    if (pooledResolver !== resolver) {
      pooledResolver = resolver;
      pooledCtxs = [];
    }
    let ctx = pooledCtxs.length > 0 ? pooledCtxs.pop() : null;
    if (!ctx) {
      ctx = {
        ...prepared,
        styles,
        counters: { recomputed: 0, cacheHits: 0, recomputedNodes: [] },
        visited: new Set(),
      };
      return { ctx, pooled: true };
    }
    // Reuse: refresh every field the resolver treats as input. Any extra
    // own fields a previous resolve left on the pooled object (stylesV2,
    // media caches, passThrough...) are dropped so a stale field can
    // never leak into a later resolve.
    for (const key of Object.keys(ctx)) {
      if (!Object.prototype.hasOwnProperty.call(prepared, key)
        && key !== 'styles' && key !== 'counters' && key !== 'visited') {
        delete ctx[key];
      }
    }
    Object.assign(ctx, prepared);
    ctx.styles = styles;
    ctx.counters.recomputed = 0;
    ctx.counters.cacheHits = 0;
    ctx.counters.recomputedNodes.length = 0;
    ctx.visited.clear();
    return { ctx, pooled: true };
  }
  function releaseResolverCtx(resolver, acquired) {
    if (!acquired || !acquired.pooled) return;
    if (pooledResolver !== resolver) return;
    if (pooledCtxs.length < 8) pooledCtxs.push(acquired.ctx);
  }
  function discardPooledCtxs() {
    pooledResolver = null;
    pooledCtxs = [];
  }

  function safeResolveEntry(resolver, node, resolveOptions) {
    if (!resolver) return null;
    let acquired = null;
    try {
      acquired = acquireResolverCtx(resolver, resolveOptions);
      return resolver._resolveNodeEntry(node, acquired.ctx);
    } catch {
      return null;
    } finally {
      if (acquired) releaseResolverCtx(resolver, acquired);
    }
  }

  function makeResolverCtx(resolver, resolveOptions) {
    if (!resolver) return null;
    // Pseudo resolution borrows the same pooled contexts; the caller
    // passes `ctx` straight into the resolver and never returns it, so
    // it must not be released back into the pool: used once and dropped.
    return acquireResolverCtx(resolver, resolveOptions).ctx;
  }

  function resolvePseudoEntryFor(resolver, node, pseudoName, resolveOptions, originEntry) {
    if (!resolver) return null;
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
        // Kernel mode: no `_computeEntryMemoized`; synthesize an
        // inherited-only record (defaults + inherited slots copied from the
        // origin element) so every inherited property matches the JS oracle.
        record: inheritedPseudoRecordFrom(originEntry),
        effective: inherited,
        rawCustom: originEntry.rawCustom instanceof Map ? new Map(originEntry.rawCustom) : new Map(),
        fontSize: originEntry.fontSize,
        rootFontSizeForChildren: originEntry.rootFontSizeForChildren,
        color: originEntry.color,
        whiteSpace: originEntry.whiteSpace,
        wordBreak: originEntry.wordBreak,
        overflowWrap: originEntry.overflowWrap,
        fontFamily: originEntry.fontFamily,
        textShadow: Array.isArray(originEntry.textShadow) ? originEntry.textShadow : undefined,
        boxExtras: inheritedPseudoBoxExtras(originEntry.boxExtras),
      };
    }
    return null;
  }

  function readPseudoContentInfo(resolver, node, pseudoName, resolveOptions, entry) {
    if (entry && entry.contentInfo && typeof entry.contentInfo === 'object') return entry.contentInfo;
    if (resolver && typeof resolver.getPseudoContent === 'function') {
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
      const byPseudo = resolver && resolver._pseudoCache ? resolver._pseudoCache.get(node) : null;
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

  function attachResolver(resolver) {
    if (!resolver || typeof resolver !== 'object') return false;
    preAttachResolver = borrowedResolver;
    hasDetached = true;
    manualResolver = resolver;
    borrowedResolver = resolver;
    discardPooledCtxs();
    return true;
  }

  function detachResolver() {
    manualResolver = null;
    discardPooledCtxs();
    if (!hasDetached) {
      borrowedResolver = null;
      return;
    }
    borrowedResolver = preAttachResolver;
    preAttachResolver = null;
    hasDetached = false;
  }

  function dispose() {
    manualResolver = null;
    preAttachResolver = null;
    hasDetached = false;
  }

  return {
    getComputedStyle: computeStyleFor,
    attachResolver,
    detachResolver,
    getResolver: () => activeResolver(),
    dispose,
  };
}

export const COMPUTED_STYLE_INITIAL_VALUES = INITIAL_VALUES;

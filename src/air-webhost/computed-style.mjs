/**
 * Computed-style service for the virtual window: a `getComputedStyle` surface
 * backed by StyleRecord v2 rows and the resolver's typed v2 side tables.
 *
 * Contract (M493 S6-5d):
 * - Every standard property read is decoded from the 128-word StyleRecord v2
 *   row (`getStyleRecordV2`) plus the resolver's v2 side tables
 *   (`getStyleRecordV2SideTables` / `getComputedBox`). Only the v2 row is
 *   read: there is no v1 80-word slot projection. An element (or pseudo)
 *   without a v2 row returns CSS initial/default values (inherited properties
 *   of a pseudo come from its originating element's row). A row rejected by
 *   the strict v2 decode contract throws its typed decode error, and any
 *   thrown host/kernel/helper failure propagates (kernel errors unchanged,
 *   other errors wrapped as `ComputedStyleError` with `cause`) — never a
 *   fallback snapshot (ADR-037).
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
 *   references substituted. Custom properties have no StyleRecord v2 slot;
 *   they ride the resolver's `rawCustom` cascade map (the only custom-property
 *   channel in the resolver; absent on kernel-mode views, where inline style
 *   is the source), never a v1 record slot. An unresolvable `var()` or the
 *   `initial` keyword makes the property guaranteed-invalid, so it is omitted
 *   from the snapshot and reads return the empty string; `inherit`/`unset`
 *   take the parent's computed value. Unknown camelCase reads return
 *   `undefined`; unknown `getPropertyValue` reads return the empty string.
 * - Animation and transition longhands serialize from the animations side
 *   table (`entries`), comma lists joined with `, `, times in seconds such as
 *   `0.2s`; the `animation` and `transition` shorthands return the composed
 *   shorthand text, or the empty string when every longhand is at its initial
 *   value (mirroring the air-style box-extras convention).
 * - `transform` serializes the transforms side-table matrix (percent translate
 *   coefficients resolved against the live box context) as `matrix(a, b, c,
 *   d, e, f)`, or `none` when unset.
 * - Visual paint shorthands serialize from the v2 side rows: `box-shadow` /
 *   `text-shadow` from the shadows row (`none` only with zero layers, else a
 *   comma-separated `inset? offsetXpx offsetYpx [blurPx [spreadPx]] color`
 *   list; text-shadow has no spread/inset). `filter` / `backdrop-filter` from
 *   the filters / backdropFilters rows (`none` when empty, else the parsed
 *   function chain space-separated; percent arguments normalized to unitless,
 *   `hue-rotate` in `deg`, `drop-shadow(...)` with px and color). `clip-path`
 *   from the clipShapes row (`none` when unset, else the structured
 *   polygon/inset/circle/ellipse shape).
 * - `border` / `border-top` / `border-right` / `border-bottom` /
 *   `border-left` compose `<width> <style> <color>` from the v2 border width
 *   words, the paint border-style word and the paint border-color words; the
 *   `border` shorthand is non-empty only when every side agrees. The v2
 *   contract carries one border style and one border color for all four
 *   sides, so per-side style/color declarations are not representable.
 *   `border-color` / `border-width` / `border-style` apply CSS 4-value
 *   collapse. A side whose computed border style is `none` computes
 *   `border-*-width` to `0px` (CSS 2.1 computed border-width rule) when the
 *   side widths agree. `outline-style` / `outline-width` presence come from
 *   the rev2 extras flags; the exact outline width/color are not in the v2
 *   record contract, so they follow the medium/currentcolor conventions.
 * - `cursor`, `direction`, `writing-mode`, `word-spacing` and `outline-offset`
 *   serialize from the kernel's resolved SCX1 computed-extras row
 *   (`getComputedExtraStyle`, read directly from a kernel view or through the
 *   host bridge's `kernelFacade`): cursor URL-list/keyword text, direction and
 *   writing-mode keyword names, word-spacing as `normal` / px / percent per its
 *   kind code, and outline-offset as px. A host without the extras surface
 *   keeps the CSS initial values.
 * - Grid/flex placement and text-overflow serialize from their v2 words:
 *   `align-self` / `justify-self` / `align-content` / `justify-items` from
 *   the alignment enum words, `order` from the order kind/i32 words,
 *   `aspect-ratio` from the aspect-ratio kind/f32 words (ratio number or
 *   `auto`), and `text-overflow` from the rev1 word 121 enum
 *   (`clip` / `ellipsis`, unset = `clip`).
 * - Lengths serialize in px (`em`/`rem`/`vw`/`vh` resolve against the row's
 *   computed font-size and the live viewport); percentages stay percentages
 *   for box lengths.
 * - Pseudo-element queries (`::before` and friends, single-colon `before`/`after`)
 *   read the pseudo's v2 row when the resolver produced one (including
 *   `content` from `getPseudoContent`); a pseudo without a v2 row returns
 *   initial values plus the inherited properties of its originating
 *   element's v2 row. Unknown or malformed pseudo-element names throw
 *   `TypeError`.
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
import { resolveTransformPercentMatrix } from '../air-style/transform-percent.mjs';
import {
  resolveValueCoreAdapter,
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
} from '../air-style/value-core-adapter.mjs';
import { isElementNode, normalizePseudoElement } from '../air-style/selector.mjs';
import {
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_V2_ENUM,
  STYLE_V2_KIND,
  STYLE_V2_REV1_DISPLAY_OVERRIDE,
  STYLE_V2_REV1_TEXT_OVERFLOW,
  STYLE_V2_REV1_VERTICAL_ALIGN_UNIT,
  STYLE_V2_REV1_WORD,
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV2_OUTLINE_STYLE,
  STYLE_V2_REV2_WORD,
  STYLE_V2_REV3_FLAG,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
  decodeStyleRecordV2Strict,
} from '../air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_REF_WORD,
  SIDE_V2_ANIMATION_DIRECTION,
  SIDE_V2_ANIMATION_ENTRY_KIND,
  SIDE_V2_AXIS_KIND,
  SIDE_V2_BG_ATTACHMENT,
  SIDE_V2_BG_CLIP,
  SIDE_V2_BG_LAYER_KIND,
  SIDE_V2_BG_ORIGIN,
  SIDE_V2_BG_REPEAT,
  SIDE_V2_BG_SIZE_KIND,
  SIDE_V2_BORDER_COLLAPSE,
  SIDE_V2_CAPTION_SIDE,
  SIDE_V2_CLIP_KIND,
  SIDE_V2_CLIP_RADIUS_KEYWORD,
  SIDE_V2_EASING_KEYWORD,
  SIDE_V2_EASING_KIND,
  SIDE_V2_EMPTY_CELLS,
  SIDE_V2_FILL_MODE,
  SIDE_V2_FILL_RULE,
  SIDE_V2_FILTER_KIND,
  SIDE_V2_FONT_STYLE,
  SIDE_V2_FONT_VARIANT_NUMERIC_BITS,
  SIDE_V2_FLEX_BASIS_KIND,
  SIDE_V2_GRADIENT_KIND,
  SIDE_V2_GRID_AUTO_FLOW,
  SIDE_V2_GRID_TRACK_KIND,
  SIDE_V2_ITERATION_KIND,
  SIDE_V2_OBJECT_FIT,
  SIDE_V2_OVERFLOW_WRAP,
  SIDE_V2_PLAY_STATE,
  SIDE_V2_POSITION_KEYWORD,
  SIDE_V2_SHADOW_TARGET,
  SIDE_V2_TABLE_LAYOUT,
  SIDE_V2_UNIT,
  SIDE_V2_WORD_BREAK,
  STYLE_V2_PAINT_WORD,
  getStyleRecordV2Interner,
} from '../air-contracts/style-side-tables-core.mjs';
import { toCamelStyleProp } from '../air-vnode/helpers.mjs';

// Kernel style-resolver failures are never "no row": they fail closed and
// propagate unchanged. Non-kernel exceptions from host getters, resolvers and
// helpers are wrapped in a typed ComputedStyleError with the original on cause
// (ADR-037: zero swallow, zero error-path fallback). CSS initial values apply
// only for CSS cascade semantics or when no v2 row exists.
class ComputedStyleError extends Error {
  constructor(message, code, options) {
    super(message, options);
    this.name = 'ComputedStyleError';
    this.code = code;
  }
}

function isStyleKernelResolverError(error) {
  if (!error || typeof error !== 'object') return false;
  if (error.name === 'StyleKernelResolverError') return true;
  return typeof error.code === 'string' && error.code.startsWith('STYLE_KERNEL_');
}

function wrapComputedStyleFailure(error, message, code) {
  if (isStyleKernelResolverError(error) || error instanceof ComputedStyleError) return error;
  return new ComputedStyleError(message, code, { cause: error });
}

// Value-core operations (var() substitution, clip length resolution, animation
// / transition shorthand serialization) run exclusively through the bound
// kernel adapter (ADR-030/033). An unbound adapter fails closed with a typed
// `ValueCoreAdapterError`; typed kernel faults propagate out of the read.
function requireValueCoreAdapter(operation) {
  const adapter = resolveValueCoreAdapter();
  if (adapter === null || adapter === undefined) {
    throw new ValueCoreAdapterError(
      `${operation} requires a bound value core adapter (no JS fallback)`,
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { operation, reason: 'adapter-unbound' },
    );
  }
  return adapter;
}

function reverseEnum(enumObject) {
  const out = {};
  for (const key of Object.keys(enumObject)) {
    const value = enumObject[key];
    if (typeof value !== 'number') continue;
    out[value] = key;
  }
  return Object.freeze(out);
}

function reverseKeywordTable(table) {
  const out = {};
  for (const key of Object.keys(table)) {
    const value = table[key];
    if (typeof value === 'number' && value !== 0 && out[value] === undefined) out[value] = key;
  }
  return Object.freeze(out);
}

const DISPLAY_BY_CODE = reverseKeywordTable(STYLE_V2_ENUM.display);
const POSITION_BY_CODE = reverseKeywordTable(STYLE_V2_ENUM.position);
const BOX_SIZING_BY_CODE = reverseKeywordTable(STYLE_V2_ENUM.boxSizing);
const OVERFLOW_BY_CODE = reverseKeywordTable(STYLE_V2_ENUM.overflow);
const FLEX_DIRECTION_BY_CODE = reverseKeywordTable(STYLE_V2_ENUM.flexDirection);
const FLEX_WRAP_BY_CODE = reverseKeywordTable(STYLE_V2_ENUM.flexWrap);
const ALIGNMENT_BY_CODE = reverseKeywordTable(STYLE_V2_ENUM.alignment);
const TEXT_ALIGN_BY_CODE = reverseKeywordTable(STYLE_V2_ENUM.textAlign);
const WHITE_SPACE_BY_CODE = reverseKeywordTable(STYLE_V2_ENUM.whiteSpace);
const VERTICAL_ALIGN_BY_CODE = reverseKeywordTable(STYLE_V2_ENUM.verticalAlign);
const DISPLAY_OVERRIDE_BY_CODE = reverseKeywordTable(STYLE_V2_REV1_DISPLAY_OVERRIDE);
const TEXT_OVERFLOW_BY_CODE = reverseKeywordTable(STYLE_V2_REV1_TEXT_OVERFLOW);

const VERTICAL_ALIGN_UNIT_SUFFIX = Object.freeze({
  [STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.px]: 'px',
  [STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.percent]: '%',
  [STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.em]: 'em',
  [STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.rem]: 'rem',
  [STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.vw]: 'vw',
  [STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.vh]: 'vh',
});

const BORDER_STYLE_NAMES = Object.freeze(['none', 'solid', 'dashed', 'dotted']);
const VISIBILITY_NAMES = Object.freeze(['visible', 'hidden', 'collapse']);
const POINTER_EVENTS_NAMES = Object.freeze(['auto', 'none']);
const TEXT_TRANSFORM_NAMES = Object.freeze(['none', 'uppercase', 'lowercase', 'capitalize']);

const OUTLINE_STYLE_BY_CODE = Object.freeze({
  [STYLE_V2_REV2_OUTLINE_STYLE.none]: 'none',
  [STYLE_V2_REV2_OUTLINE_STYLE.auto]: 'auto',
  [STYLE_V2_REV2_OUTLINE_STYLE.dotted]: 'dotted',
  [STYLE_V2_REV2_OUTLINE_STYLE.dashed]: 'dashed',
  [STYLE_V2_REV2_OUTLINE_STYLE.solid]: 'solid',
  [STYLE_V2_REV2_OUTLINE_STYLE.double]: 'double',
  [STYLE_V2_REV2_OUTLINE_STYLE.groove]: 'groove',
  [STYLE_V2_REV2_OUTLINE_STYLE.ridge]: 'ridge',
  [STYLE_V2_REV2_OUTLINE_STYLE.inset]: 'inset',
  [STYLE_V2_REV2_OUTLINE_STYLE.outset]: 'outset',
});

const SIDE_LENGTH_UNIT_NAME = Object.freeze({
  [SIDE_V2_UNIT.px]: 'px',
  [SIDE_V2_UNIT.percent]: '%',
  [SIDE_V2_UNIT.em]: 'em',
  [SIDE_V2_UNIT.rem]: 'rem',
  [SIDE_V2_UNIT.vw]: 'vw',
  [SIDE_V2_UNIT.vh]: 'vh',
  [SIDE_V2_UNIT.ch]: 'ch',
});

const POSITION_KEYWORD_BY_CODE = reverseKeywordTable(SIDE_V2_POSITION_KEYWORD);
const FONT_STYLE_BY_CODE = reverseKeywordTable(SIDE_V2_FONT_STYLE);
const WORD_BREAK_BY_CODE = reverseKeywordTable(SIDE_V2_WORD_BREAK);
const OVERFLOW_WRAP_BY_CODE = reverseKeywordTable(SIDE_V2_OVERFLOW_WRAP);
const TABLE_LAYOUT_BY_CODE = reverseKeywordTable(SIDE_V2_TABLE_LAYOUT);
const BORDER_COLLAPSE_BY_CODE = reverseKeywordTable(SIDE_V2_BORDER_COLLAPSE);
const CAPTION_SIDE_BY_CODE = reverseKeywordTable(SIDE_V2_CAPTION_SIDE);
const EMPTY_CELLS_BY_CODE = reverseKeywordTable(SIDE_V2_EMPTY_CELLS);
const CLIP_FILL_RULE_BY_CODE = reverseKeywordTable(SIDE_V2_FILL_RULE);
const CLIP_RADIUS_KEYWORD_BY_CODE = reverseKeywordTable(SIDE_V2_CLIP_RADIUS_KEYWORD);
const EASING_KEYWORD_BY_CODE = Object.freeze({
  [SIDE_V2_EASING_KEYWORD.linear]: 'linear',
  [SIDE_V2_EASING_KEYWORD.ease]: 'ease',
  [SIDE_V2_EASING_KEYWORD.easeIn]: 'ease-in',
  [SIDE_V2_EASING_KEYWORD.easeOut]: 'ease-out',
  [SIDE_V2_EASING_KEYWORD.easeInOut]: 'ease-in-out',
  [SIDE_V2_EASING_KEYWORD.stepStart]: 'step-start',
  [SIDE_V2_EASING_KEYWORD.stepEnd]: 'step-end',
});
const ANIMATION_DIRECTION_BY_CODE = reverseKeywordTable(SIDE_V2_ANIMATION_DIRECTION);
const FILL_MODE_BY_CODE = reverseKeywordTable(SIDE_V2_FILL_MODE);
const PLAY_STATE_BY_CODE = reverseKeywordTable(SIDE_V2_PLAY_STATE);

const FILTER_TYPE_BY_KIND = Object.freeze({
  [SIDE_V2_FILTER_KIND.blur]: 'blur',
  [SIDE_V2_FILTER_KIND.brightness]: 'brightness',
  [SIDE_V2_FILTER_KIND.contrast]: 'contrast',
  [SIDE_V2_FILTER_KIND.grayscale]: 'grayscale',
  [SIDE_V2_FILTER_KIND.invert]: 'invert',
  [SIDE_V2_FILTER_KIND.opacity]: 'opacity',
  [SIDE_V2_FILTER_KIND.saturate]: 'saturate',
  [SIDE_V2_FILTER_KIND.sepia]: 'sepia',
  [SIDE_V2_FILTER_KIND.hueRotate]: 'hue-rotate',
  [SIDE_V2_FILTER_KIND.url]: 'url',
  [SIDE_V2_FILTER_KIND.dropShadow]: 'drop-shadow',
});

const OBJECT_FIT_BY_CODE = Object.freeze({
  [SIDE_V2_OBJECT_FIT.fill]: 'fill',
  [SIDE_V2_OBJECT_FIT.contain]: 'contain',
  [SIDE_V2_OBJECT_FIT.cover]: 'cover',
  [SIDE_V2_OBJECT_FIT.none]: 'none',
  [SIDE_V2_OBJECT_FIT.scaleDown]: 'scale-down',
});

const BG_CLIP_BY_CODE = Object.freeze({
  [SIDE_V2_BG_CLIP.borderBox]: 'border-box',
  [SIDE_V2_BG_CLIP.paddingBox]: 'padding-box',
  [SIDE_V2_BG_CLIP.contentBox]: 'content-box',
  [SIDE_V2_BG_CLIP.text]: 'text',
});

const BG_ORIGIN_BY_CODE = Object.freeze({
  [SIDE_V2_BG_ORIGIN.borderBox]: 'border-box',
  [SIDE_V2_BG_ORIGIN.paddingBox]: 'padding-box',
  [SIDE_V2_BG_ORIGIN.contentBox]: 'content-box',
});

const BG_ATTACHMENT_BY_CODE = Object.freeze({
  [SIDE_V2_BG_ATTACHMENT.scroll]: 'scroll',
  [SIDE_V2_BG_ATTACHMENT.fixed]: 'fixed',
  [SIDE_V2_BG_ATTACHMENT.local]: 'local',
});

const BG_REPEAT_BY_CODE = Object.freeze({
  [SIDE_V2_BG_REPEAT.repeat]: 'repeat',
  [SIDE_V2_BG_REPEAT.noRepeat]: 'no-repeat',
  [SIDE_V2_BG_REPEAT.space]: 'space',
  [SIDE_V2_BG_REPEAT.round]: 'round',
});

const BG_SIZE_KIND_BY_CODE = Object.freeze({
  [SIDE_V2_BG_SIZE_KIND.auto]: 'auto',
  [SIDE_V2_BG_SIZE_KIND.cover]: 'cover',
  [SIDE_V2_BG_SIZE_KIND.contain]: 'contain',
});

const GRADIENT_KIND_CSS = Object.freeze({
  [SIDE_V2_GRADIENT_KIND.linear]: 'linear-gradient',
  [SIDE_V2_GRADIENT_KIND.radial]: 'radial-gradient',
  [SIDE_V2_GRADIENT_KIND.conic]: 'conic-gradient',
  [SIDE_V2_GRADIENT_KIND.repeatingLinear]: 'repeating-linear-gradient',
  [SIDE_V2_GRADIENT_KIND.repeatingRadial]: 'repeating-radial-gradient',
  [SIDE_V2_GRADIENT_KIND.repeatingConic]: 'repeating-conic-gradient',
});

const FONT_VARIANT_BITS = Object.freeze([
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.normal, 'normal'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.liningNums, 'lining-nums'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.oldstyleNums, 'oldstyle-nums'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.proportionalNums, 'proportional-nums'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.tabularNums, 'tabular-nums'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.diagonalFractions, 'diagonal-fractions'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.stackedFractions, 'stacked-fractions'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.ordinal, 'ordinal'],
  [SIDE_V2_FONT_VARIANT_NUMERIC_BITS.slashedZero, 'slashed-zero'],
]);

const GRID_TRACK_KIND_LENGTH = SIDE_V2_GRID_TRACK_KIND.length;
const GRID_TRACK_KIND_FR = SIDE_V2_GRID_TRACK_KIND.fr;
const GRID_TRACK_KIND_AUTO = SIDE_V2_GRID_TRACK_KIND.auto;
const GRID_TRACK_KIND_MIN_CONTENT = SIDE_V2_GRID_TRACK_KIND.minContent;
const GRID_TRACK_KIND_MAX_CONTENT = SIDE_V2_GRID_TRACK_KIND.maxContent;
const GRID_TRACK_KIND_MINMAX = SIDE_V2_GRID_TRACK_KIND.minmax;
const GRID_TRACK_KIND_FIT_CONTENT = SIDE_V2_GRID_TRACK_KIND.fitContent;
const GRID_TRACK_KIND_REPEAT = SIDE_V2_GRID_TRACK_KIND.repeat;

const STEPS_POSITION_NAMES = Object.freeze({
  1: 'jump-start',
  2: 'jump-end',
  3: 'jump-none',
  4: 'jump-both',
  5: 'start',
  6: 'end',
});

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
  'align-self',
  'justify-content',
  'justify-self',
  'align-content',
  'justify-items',
  'order',
  'aspect-ratio',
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
  'text-overflow',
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
  'align-self': 'auto',
  'justify-content': 'flex-start',
  'justify-self': 'auto',
  'align-content': 'normal',
  'justify-items': 'normal',
  'order': '0',
  'aspect-ratio': 'auto',
  'row-gap': 'normal',
  'column-gap': 'normal',
  'gap': 'normal',
  'font-style': 'normal',
  'font-family': '',
  'word-spacing': 'normal',
  'text-align': 'left',
  'text-transform': 'none',
  'white-space': 'normal',
  'text-overflow': 'clip',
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
  if (Number.isInteger(n)) return String(n);
  // StyleRecord v2 f32 words read back as float32 (0.3 reads back as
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

function fmtColorChannel(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(255, Math.round(n * 255)));
}

function fmtColor(color) {
  if (!color || typeof color !== 'object') return 'rgba(0, 0, 0, 0)';
  const alpha = color.a === undefined ? 1 : Number(color.a);
  const r = fmtColorChannel(color.r);
  const g = fmtColorChannel(color.g);
  const b = fmtColorChannel(color.b);
  if (!Number.isFinite(alpha) || alpha >= 1) return `rgb(${r}, ${g}, ${b})`;
  return `rgba(${r}, ${g}, ${b}, ${fmtNum(Math.max(0, alpha))})`;
}

// SCX1 computed-extras values: keyword names are already CSS strings; the
// word-spacing kind selects `normal`, px (value already resolved to px) or a
// percentage number.
function cursorCss(extra) {
  if (!extra || typeof extra !== 'object') return undefined;
  if (typeof extra.cursor === 'string' && extra.cursor !== '') return extra.cursor;
  const prefix = typeof extra.cursorUrlPrefix === 'string' ? extra.cursorUrlPrefix : '';
  const keyword = typeof extra.cursorKeyword === 'string' ? extra.cursorKeyword : '';
  if (keyword !== '') return `${prefix}${keyword}`;
  return undefined;
}

function wordSpacingCss(extra) {
  if (!extra || typeof extra !== 'object') return undefined;
  const kind = extra.wordSpacingKind;
  if (kind === 0) return 'normal';
  const value = Number(extra.wordSpacingValue);
  if (!Number.isFinite(value)) return undefined;
  if (kind === 1) return fmtPx(value);
  if (kind === 2) return `${fmtNum(value)}%`;
  const kindName = extra.wordSpacingKindName;
  if (kindName === 'normal') return 'normal';
  if (kindName === 'px') return fmtPx(value);
  if (kindName === 'percent') return `${fmtNum(value)}%`;
  return undefined;
}

function outlineOffsetCss(extra) {
  if (!extra || typeof extra !== 'object') return undefined;
  if (extra.outlineOffsetPx === undefined || extra.outlineOffsetPx === null) return undefined;
  const px = Number(extra.outlineOffsetPx);
  return Number.isFinite(px) ? fmtPx(px) : undefined;
}

function collapse4(values) {
  const [a, b, c, d] = values;
  if (a === b && b === c && c === d) return a;
  if (a === c && b === d) return `${a} ${b}`;
  if (b === d) return `${a} ${b} ${c}`;
  return `${a} ${b} ${c} ${d}`;
}

function borderSideToCss(width, style, color) {
  const w = width === undefined || width === null || width === '' ? '0px' : String(width);
  const s = style === undefined || style === null || style === '' ? 'none' : String(style).toLowerCase();
  const c = color === undefined || color === null || color === '' ? 'rgba(0, 0, 0, 0)' : String(color);
  return `${w} ${s} ${c}`;
}

function shadowLayerToCss(layer, isBox) {
  if (!layer || typeof layer !== 'object') return null;
  let text = isBox && layer.inset ? 'inset ' : '';
  text += `${fmtPx(layer.offsetX === undefined ? 0 : layer.offsetX)} ${fmtPx(layer.offsetY === undefined ? 0 : layer.offsetY)}`;
  const blur = Number(layer.blur === undefined ? 0 : layer.blur);
  const spread = isBox ? Number(layer.spread === undefined ? 0 : layer.spread) : 0;
  if (spread !== 0) {
    text += ` ${fmtPx(blur)} ${fmtPx(spread)}`;
  } else if (blur !== 0) {
    text += ` ${fmtPx(blur)}`;
  }
  return `${text} ${fmtColor(layer.color)}`;
}

function shadowListToCss(layers, isBox) {
  if (!Array.isArray(layers) || layers.length === 0) return 'none';
  let out = '';
  for (let i = 0; i < layers.length; i += 1) {
    const part = shadowLayerToCss(layers[i], isBox);
    if (part !== null) out = out === '' ? part : `${out}, ${part}`;
  }
  return out === '' ? 'none' : out;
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
    let text = `${fmtPx(fn.offsetX === undefined ? 0 : fn.offsetX)} ${fmtPx(fn.offsetY === undefined ? 0 : fn.offsetY)}`;
    const blur = Number(fn.blur === undefined ? 0 : fn.blur);
    if (blur !== 0) text += ` ${fmtPx(blur)}`;
    return `drop-shadow(${text} ${fmtColor(fn.color)})`;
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
  let out = '';
  for (let i = 0; i < fns.length; i += 1) {
    const part = filterFunctionToCss(fns[i]);
    if (part !== null) out = out === '' ? part : `${out} ${part}`;
  }
  return out === '' ? 'none' : out;
}

function clipLengthToCss(item, lengthCtx) {
  if (!item || typeof item !== 'object') return null;
  if (item.type === 'keyword') {
    return typeof item.value === 'string' ? item.value : null;
  }
  if (item.type === 'length') {
    const unit = typeof item.unit === 'string' ? item.unit.toLowerCase() : 'px';
    if (unit === 'calc' && typeof item.expression === 'string') {
      const px = lengthCtx
        ? requireValueCoreAdapter('resolveLength')
          .resolveLength({ value: 0, unit: 'calc', expression: item.expression }, lengthCtx)
        : null;
      return px === null || px === undefined ? item.expression : fmtPx(px);
    }
    if (unit === 'em' || unit === 'rem' || unit === 'vw' || unit === 'vh' || unit === 'ch') {
      const numeric = Number(item.value);
      const px = lengthCtx && Number.isFinite(numeric)
        ? requireValueCoreAdapter('resolveLength').resolveLength({ value: numeric, unit }, lengthCtx)
        : null;
      return px === null || px === undefined ? `${fmtNum(item.value)}${unit}` : fmtPx(px);
    }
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
    let points = '';
    for (const point of shape.points) {
      const xText = clipLengthToCss(point && point.x, lengthCtx);
      const yText = clipLengthToCss(point && point.y, lengthCtx);
      if (xText === null || yText === null) return 'none';
      points = points === '' ? `${xText} ${yText}` : `${points}, ${xText} ${yText}`;
    }
    const fillRule = typeof shape.fillRule === 'string' && shape.fillRule !== '' ? shape.fillRule : 'nonzero';
    const head = fillRule === 'evenodd' ? 'evenodd, ' : '';
    return `polygon(${head}${points})`;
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

function normalizeRecords(value) {
  if (value === null || value === undefined) return null;
  return Array.isArray(value) ? value.slice() : [value];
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

function animationLonghandsFromRecords(records) {
  const list = normalizeRecords(records) || [];
  const join = (fn) => {
    let out = '';
    for (let i = 0; i < list.length; i += 1) {
      if (!(i in list)) { if (i !== 0) out += ', '; continue; }
      const part = fn(list[i]);
      out = i === 0 ? part : `${out}, ${part}`;
    }
    return out;
  };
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
  const join = (fn) => {
    let out = '';
    for (let i = 0; i < list.length; i += 1) {
      if (!(i in list)) { if (i !== 0) out += ', '; continue; }
      const part = fn(list[i]);
      out = i === 0 ? part : `${out}, ${part}`;
    }
    return out;
  };
  return {
    'transition-property': join((r) => String(r.property === undefined ? 'all' : r.property)),
    'transition-duration': join((r) => fmtSeconds(r.duration === undefined ? 0 : r.duration)),
    'transition-delay': join((r) => fmtSeconds(r.delay === undefined ? 0 : r.delay)),
    'transition-timing-function': join((r) => String(r.timingFunction === undefined ? 'ease' : r.timingFunction)),
  };
}

function formatMatrix(matrix) {
  let text = 'matrix(';
  for (let i = 0; i < matrix.length; i += 1) {
    text += i === 0 ? fmtNum(matrix[i]) : `, ${fmtNum(matrix[i])}`;
  }
  return `${text})`;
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
    };
  } catch (error) {
    throw wrapComputedStyleFailure(error, 'computed-style box dimension read failed', 'COMPUTED_STYLE_BOX_DIMS_FAILED');
  }
}

function elementBoxDims(targetElement, layoutOfFn) {
  const candidates = [];
  try {
    if (typeof layoutOfFn === 'function') {
      const raw = layoutOfFn(targetElement);
      if (raw && typeof raw === 'object') candidates.push(raw);
    }
    if (targetElement && typeof targetElement === 'object') {
      if (typeof targetElement._layoutRect === 'function') {
        const raw = targetElement._layoutRect();
        if (raw && typeof raw === 'object') candidates.push(raw);
      }
      if (typeof targetElement.getBoundingClientRect === 'function') {
        const raw = targetElement.getBoundingClientRect();
        if (raw && typeof raw === 'object') candidates.push(raw);
      }
    }
  } catch (error) {
    throw wrapComputedStyleFailure(error, 'computed-style layout box source failed', 'COMPUTED_STYLE_LAYOUT_BOX_FAILED');
  }
  let firstDims = null;
  for (const raw of candidates) {
    const dims = boxDimsFromRaw(raw);
    if (!dims) continue;
    if (dims.width !== undefined && dims.width > 0) return dims;
    if (!firstDims) firstDims = dims;
  }
  return firstDims || { width: undefined, height: undefined };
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
  } catch (error) {
    throw new TypeError('getComputedStyle pseudo-element must be a string', { cause: error });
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

function safeNodeStyle(node) {
  return node && typeof node === 'object' ? node.style : null;
}

function safeNameText(input) {
  if (input === null || input === undefined) return '';
  try {
    return String(input).trim();
  } catch (error) {
    throw wrapComputedStyleFailure(error, 'getPropertyValue name conversion failed', 'COMPUTED_STYLE_PROPERTY_NAME_FAILED');
  }
}

function isNonNegativeIntegerText(text) {
  if (text === '') return false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

// Computed custom-property value for one entry: cascade winners already won
// in the resolver, so this only substitutes var() chains (through the bound
// value-core kernel, with the lookup materialized into a Map the adapter
// accepts) and applies the CSS-wide keywords. Unresolvable var() / `initial`
// => guaranteed-invalid (omit); `inherit`/`unset` => parent computed value
// (omit at the root).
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
  // The kernel adapter takes a Map/plain object, not a callback: materialize
  // the lookup result for every name in the source cascade map (the only
  // names the callback can resolve) so resolution stays identical.
  const vars = new Map();
  for (const name of source.keys()) {
    const value = lookup(name);
    if (value !== undefined && value !== null) vars.set(name, String(value));
  }
  for (const [name, rawValue] of rawCustom.entries()) {
    const declared = String(rawValue).trim();
    const keyword = declared.toLowerCase();
    if (keyword === 'initial') continue;
    if (keyword === 'inherit' || keyword === 'unset') {
      const inherited = parentGet(name);
      if (inherited !== undefined) out[name] = inherited;
      continue;
    }
    const resolved = requireValueCoreAdapter('resolveVars').resolveVars(declared, vars);
    if (resolved === null || resolved === undefined) continue;
    out[name] = String(resolved).trim();
  }
  return out;
}

// The resolver's raw custom-property cascade map for a resolved node (or its
// resolved pseudo entry). Custom properties have no StyleRecord v2 slot;
// when the resolver exposes no rawCustom map, inline custom declarations are
// read directly (kernel-mode views expose no rawCustom map).
function peekRawCustom(resolver, node, pseudoName) {
  if (!resolver || typeof resolver !== 'object' || !node || typeof node !== 'object') return null;
  if (pseudoName) {
    const byPseudo = resolver._pseudoCache instanceof Map ? resolver._pseudoCache.get(node) : null;
    const entry = byPseudo instanceof Map ? byPseudo.get(pseudoName) : null;
    return entry && entry.rawCustom instanceof Map ? entry.rawCustom : null;
  }
  const entry = resolver._cache instanceof Map ? resolver._cache.get(node) : null;
  return entry && entry.rawCustom instanceof Map ? entry.rawCustom : null;
}

function readInlineCustomMap(node) {
  const out = new Map();
  try {
    const styleObj = safeNodeStyle(node);
    if (!styleObj) return out;
    const entries = typeof styleObj._entriesArray === 'function' ? styleObj._entriesArray() : null;
    if (Array.isArray(entries)) {
      for (const item of entries) {
        if (item && typeof item[0] === 'string' && item[0].startsWith('--')) {
          out.set(item[0], String(item[1]).trim());
        }
      }
    }
  } catch (error) {
    throw wrapComputedStyleFailure(error, 'inline custom property read failed', 'COMPUTED_STYLE_INLINE_CUSTOM_FAILED');
  }
  return out;
}

// Walk the ancestor chain from `startNode` upward, resolving each level so
// its raw custom map exists, then compute the maps root-down so `inherit`
// keywords resolve against the nearest non-keyword ancestor value. Returns
// `[parentComputed, grandparentComputed, ...]` nearest-first.
function ancestorCustomChain(resolver, startNode, resolveOptions, resolveOne) {
  const nodes = [];
  let cur = startNode;
  let depth = 0;
  while (cur && typeof cur === 'object' && depth < 64 && !nodes.includes(cur)) {
    nodes.push(cur);
    depth += 1;
    cur = cur.parentNode;
  }
  const chain = [];
  let child = null;
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const node = nodes[i];
    resolveOne(resolver, node, null, resolveOptions);
    const raw = peekRawCustom(resolver, node, null);
    if (!raw) break;
    child = computeCustomValues(raw, child);
    chain.unshift(child);
  }
  return chain;
}

// ---------------------------------------------------------------------------
// StyleRecord v2 decode helpers.
// ---------------------------------------------------------------------------

const V2_F32_SCRATCH = new Float32Array(1);
const V2_U32_SCRATCH = new Uint32Array(V2_F32_SCRATCH.buffer);

function readV2F32Word(words, index) {
  V2_U32_SCRATCH[0] = words[index] >>> 0;
  const value = V2_F32_SCRATCH[0];
  return Number.isFinite(value) ? (value === 0 ? 0 : value) : 0;
}

function viewportDims(viewport) {
  const w = viewport && Number.isFinite(Number(viewport.width)) ? Number(viewport.width) : 0;
  const h = viewport && Number.isFinite(Number(viewport.height)) ? Number(viewport.height) : 0;
  return { width: w, height: h };
}

function rowFontSize(words) {
  if ((words[STYLE_V2_WORD.FONT_SIZE_KIND] >>> 0) === STYLE_V2_KIND.scalar.value) {
    const value = readV2F32Word(words, STYLE_V2_WORD.FONT_SIZE_VALUE);
    if (Number.isFinite(value) && value >= 0) return value;
  }
  return 16;
}

function lengthUnitCss(unit, value, ctx) {
  switch (unit) {
    case STYLE_V2_UNIT.px: return fmtPx(value);
    case STYLE_V2_UNIT.percent: return `${fmtNum(value)}%`;
    case STYLE_V2_UNIT.em: return fmtPx(value * ctx.fontSize);
    case STYLE_V2_UNIT.rem: return fmtPx(value * 16);
    case STYLE_V2_UNIT.vw: return fmtPx((value / 100) * ctx.viewport.width);
    case STYLE_V2_UNIT.vh: return fmtPx((value / 100) * ctx.viewport.height);
    default: return undefined;
  }
}

function lengthUnitPx(unit, value, ctx, percentBase) {
  switch (unit) {
    case STYLE_V2_UNIT.px: return value;
    case STYLE_V2_UNIT.percent: return (value / 100) * (percentBase === 'height' ? ctx.viewport.height : ctx.viewport.width);
    case STYLE_V2_UNIT.em: return value * ctx.fontSize;
    case STYLE_V2_UNIT.rem: return value * 16;
    case STYLE_V2_UNIT.vw: return (value / 100) * ctx.viewport.width;
    case STYLE_V2_UNIT.vh: return (value / 100) * ctx.viewport.height;
    default: return 0;
  }
}

function boxLengthCss(words, unitWord, valueWord, ctx, fallback, autoAllowed) {
  const unit = words[unitWord] >>> 0;
  if (unit === STYLE_V2_UNIT.autoNone) return fallback;
  if (unit === STYLE_V2_UNIT.autoKeyword) return autoAllowed ? 'auto' : fallback;
  const text = lengthUnitCss(unit, readV2F32Word(words, valueWord), ctx);
  return text === undefined ? fallback : text;
}

function pxLengthCss(words, unitWord, valueWord, ctx, percentBase, allowAuto) {
  const unit = words[unitWord] >>> 0;
  if (unit === STYLE_V2_UNIT.autoNone) return '0px';
  if (unit === STYLE_V2_UNIT.autoKeyword) return allowAuto ? 'auto' : '0px';
  return fmtPx(lengthUnitPx(unit, readV2F32Word(words, valueWord), ctx, percentBase));
}

function gapCss(words, unitWord, valueWord, ctx, percentBase) {
  const unit = words[unitWord] >>> 0;
  if (unit === STYLE_V2_UNIT.autoNone) return 'normal';
  const value = readV2F32Word(words, valueWord);
  if (unit === STYLE_V2_UNIT.px) return value === 0 ? 'normal' : fmtPx(value);
  const text = lengthUnitCss(unit, value, ctx);
  return text === undefined ? 'normal' : text;
}

function readColorWords(words, baseWord) {
  return {
    r: readV2F32Word(words, baseWord),
    g: readV2F32Word(words, baseWord + 1),
    b: readV2F32Word(words, baseWord + 2),
    a: readV2F32Word(words, baseWord + 3),
  };
}

const INTERNER_REVERSE = new WeakMap();

function internerReverseMap(tables, kind, rebuild) {
  let byTables = INTERNER_REVERSE.get(tables);
  if (!byTables) {
    byTables = new Map();
    INTERNER_REVERSE.set(tables, byTables);
  }
  if (!rebuild && byTables.has(kind)) return byTables.get(kind);
  const rev = new Map();
  try {
    const interner = getStyleRecordV2Interner(tables);
    const map = interner && interner[kind];
    if (map instanceof Map) {
      for (const [text, id] of map) rev.set(id, text);
    }
  } catch (error) {
    throw wrapComputedStyleFailure(error, 'style side-table interner read failed', 'COMPUTED_STYLE_INTERNER_FAILED');
  }
  byTables.set(kind, rev);
  return rev;
}

function resolveInternedString(tables, kind, id) {
  const n = id >>> 0;
  if (n === 0 || !tables || typeof tables !== 'object') return null;
  const pool = tables[kind];
  if (Array.isArray(pool) && n <= pool.length && typeof pool[n - 1] === 'string') return pool[n - 1];
  let hit = internerReverseMap(tables, kind, false).get(n);
  if (typeof hit !== 'string') hit = internerReverseMap(tables, kind, true).get(n);
  return typeof hit === 'string' ? hit : null;
}

function sideRowFor(words, tables, kind) {
  if (!tables || typeof tables !== 'object') return null;
  const refWord = SIDE_TABLE_REF_WORD[kind];
  if (refWord === undefined) return null;
  const id = words[refWord] >>> 0;
  if (id === 0) return null;
  const table = tables[kind];
  if (!Array.isArray(table) || id > table.length) return null;
  const row = table[id - 1];
  return row && typeof row === 'object' ? row : null;
}

function sideLengthToken(length, refBox) {
  if (!length || typeof length !== 'object') return null;
  const unit = length.unit >>> 0;
  if (unit === SIDE_V2_UNIT.unset) return null;
  if (unit === SIDE_V2_UNIT.linear) {
    const value = Number(length.value);
    if (!Number.isFinite(value)) return null;
    const pxTerm = Number(length.pxTerm === undefined ? 0 : length.pxTerm);
    const base = refBox && Number.isFinite(refBox.w) ? refBox.w : 0;
    return { type: 'length', value: (value / 100) * base + (Number.isFinite(pxTerm) ? pxTerm : 0), unit: 'px' };
  }
  const name = SIDE_LENGTH_UNIT_NAME[unit];
  if (name === undefined) return null;
  const value = Number(length.value);
  if (!Number.isFinite(value)) return null;
  return { type: 'length', value: value === 0 ? 0 : value, unit: name };
}

function sideLengthCss(length) {
  if (!length || typeof length !== 'object') return null;
  const unit = length.unit >>> 0;
  if (unit === SIDE_V2_UNIT.unset) return null;
  const name = SIDE_LENGTH_UNIT_NAME[unit];
  if (name === undefined) return null;
  const value = Number(length.value);
  if (!Number.isFinite(value)) return null;
  return `${fmtNum(value)}${name}`;
}

function axisToCss(axis, refBox) {
  if (!axis || typeof axis !== 'object') return null;
  const kind = axis.kind >>> 0;
  if (kind === SIDE_V2_AXIS_KIND.keyword) {
    return POSITION_KEYWORD_BY_CODE[axis.keyword >>> 0] || null;
  }
  if (kind === SIDE_V2_AXIS_KIND.length) return sideLengthCss(axis);
  if (kind === SIDE_V2_AXIS_KIND.edgeOffset) {
    const keyword = POSITION_KEYWORD_BY_CODE[axis.keyword >>> 0];
    const token = sideLengthToken(axis, refBox);
    if (keyword === undefined || token === null) return null;
    return `${keyword} ${fmtNum(token.value)}${token.unit}`;
  }
  return null;
}

function clipRadiusToken(radius, refBox) {
  if (!radius || typeof radius !== 'object') return { type: 'keyword', value: 'closest-side' };
  const kind = radius.kind >>> 0;
  if (kind === 1) {
    const token = sideLengthToken(radius, refBox);
    if (token !== null) return token;
  }
  if (kind === 2) {
    const keyword = CLIP_RADIUS_KEYWORD_BY_CODE[radius.keyword >>> 0];
    if (keyword !== undefined) return { type: 'keyword', value: keyword };
  }
  return { type: 'keyword', value: 'closest-side' };
}

function clipPositionAxis(axis, refBox) {
  if (!axis || typeof axis !== 'object') return { type: 'keyword', value: 'center' };
  const kind = axis.kind >>> 0;
  if (kind === SIDE_V2_AXIS_KIND.keyword) {
    const keyword = POSITION_KEYWORD_BY_CODE[axis.keyword >>> 0];
    if (keyword !== undefined) return { type: 'keyword', value: keyword };
  }
  if (kind === SIDE_V2_AXIS_KIND.length) {
    const token = sideLengthToken(axis, refBox);
    if (token !== null) return token;
  }
  if (kind === SIDE_V2_AXIS_KIND.edgeOffset) {
    const keyword = POSITION_KEYWORD_BY_CODE[axis.keyword >>> 0];
    const offset = sideLengthToken(axis, refBox);
    if (keyword !== undefined && offset !== null) return { type: 'offset', keyword, offset };
  }
  return { type: 'keyword', value: 'center' };
}

function clipShapeFromRow(clipRow) {
  if (!clipRow || typeof clipRow !== 'object') return null;
  const kind = clipRow.kind >>> 0;
  const refBox = {
    x: Number(clipRow.refBoxX) || 0,
    y: Number(clipRow.refBoxY) || 0,
    w: Number(clipRow.refBoxW) || 0,
    h: Number(clipRow.refBoxH) || 0,
  };
  const fillRule = CLIP_FILL_RULE_BY_CODE[clipRow.fillRule >>> 0] || 'nonzero';
  if (kind === SIDE_V2_CLIP_KIND.polygon) {
    return {
      type: 'polygon',
      fillRule,
      points: (Array.isArray(clipRow.points) ? clipRow.points : []).map((point) => ({
        x: sideLengthToken(point && point.x, refBox),
        y: sideLengthToken(point && point.y, refBox),
      })),
    };
  }
  if (kind === SIDE_V2_CLIP_KIND.inset) {
    const horizontal = Array.isArray(clipRow.roundHorizontal) ? clipRow.roundHorizontal : [];
    const vertical = Array.isArray(clipRow.roundVertical) ? clipRow.roundVertical : [];
    return {
      type: 'inset',
      fillRule,
      top: sideLengthToken(clipRow.insetTop, refBox),
      right: sideLengthToken(clipRow.insetRight, refBox),
      bottom: sideLengthToken(clipRow.insetBottom, refBox),
      left: sideLengthToken(clipRow.insetLeft, refBox),
      round: horizontal.length === 0
        ? null
        : {
          horizontal: horizontal.map((len) => sideLengthToken(len, refBox)),
          vertical: vertical.length === 0 ? null : vertical.map((len) => sideLengthToken(len, refBox)),
        },
    };
  }
  if (kind === SIDE_V2_CLIP_KIND.circle) {
    return {
      type: 'circle',
      fillRule,
      radius: clipRadiusToken(clipRow.radius, refBox),
      position: {
        x: clipPositionAxis(clipRow.positionX, refBox),
        y: clipPositionAxis(clipRow.positionY, refBox),
      },
    };
  }
  if (kind === SIDE_V2_CLIP_KIND.ellipse) {
    return {
      type: 'ellipse',
      fillRule,
      radiusX: clipRadiusToken(clipRow.radiusX, refBox),
      radiusY: clipRadiusToken(clipRow.radiusY, refBox),
      position: {
        x: clipPositionAxis(clipRow.positionX, refBox),
        y: clipPositionAxis(clipRow.positionY, refBox),
      },
    };
  }
  return null;
}

function filterChainFromRow(filterRow, tables) {
  if (!filterRow || !Array.isArray(filterRow.steps)) return [];
  const steps = [];
  for (const step of filterRow.steps) {
    if (!step || typeof step !== 'object') continue;
    const kind = step.kind >>> 0;
    const type = FILTER_TYPE_BY_KIND[kind];
    if (type === undefined) continue;
    if (kind === SIDE_V2_FILTER_KIND.url) {
      const id = step.resourceId >>> 0;
      const url = resolveInternedString(tables, 'resources', id);
      steps.push({ type: 'url', url: url === null ? '' : url });
      continue;
    }
    if (kind === SIDE_V2_FILTER_KIND.dropShadow) {
      const color = Array.isArray(step.color) ? step.color : [0, 0, 0, 0];
      steps.push({
        type: 'drop-shadow',
        offsetX: Number(step.offsetX) || 0,
        offsetY: Number(step.offsetY) || 0,
        blur: Number(step.blur) || 0,
        color: { r: color[0], g: color[1], b: color[2], a: color[3] },
      });
      continue;
    }
    steps.push({ type, value: Number(step.value) || 0 });
  }
  return steps;
}

function shadowLayersFromRow(shadowRow) {
  const boxShadow = [];
  const textShadow = [];
  if (!shadowRow || !Array.isArray(shadowRow.layers)) return { boxShadow, textShadow };
  const layers = shadowRow.layers.map((layer) => {
    const color = Array.isArray(layer.color) ? layer.color : [0, 0, 0, 0];
    return {
      offsetX: Number(layer.offsetX) || 0,
      offsetY: Number(layer.offsetY) || 0,
      blur: Number(layer.blur) || 0,
      spread: Number(layer.spread) || 0,
      color: { r: color[0], g: color[1], b: color[2], a: color[3] },
      inset: layer.inset === true,
    };
  });
  const target = shadowRow.target >>> 0;
  if (target === SIDE_V2_SHADOW_TARGET.box) return { boxShadow: layers, textShadow };
  if (target === SIDE_V2_SHADOW_TARGET.text) return { boxShadow, textShadow: layers };
  if (target === SIDE_V2_SHADOW_TARGET.combined) {
    const boxCount = Math.max(0, Math.min(layers.length, shadowRow.boxLayers >>> 0));
    return { boxShadow: layers.slice(0, boxCount), textShadow: layers.slice(boxCount) };
  }
  return { boxShadow, textShadow };
}

function transformRecordFromRow(transformRow) {
  if (!transformRow || !Array.isArray(transformRow.matrix) || transformRow.matrix.length !== 6) return null;
  const matrix = [];
  for (let i = 0; i < 6; i += 1) {
    const n = Number(transformRow.matrix[i]);
    if (!Number.isFinite(n)) return null;
    matrix.push(n);
  }
  return {
    matrix,
    pctW: [Number(transformRow.translatePercentX) || 0, Number(transformRow.translatePercentCrossY) || 0],
    pctH: [Number(transformRow.translatePercentCrossX) || 0, Number(transformRow.translatePercentY) || 0],
  };
}

function transformOriginFromRow(transformRow) {
  if (!transformRow) return null;
  const x = sideLengthCss(transformRow.originX);
  const y = sideLengthCss(transformRow.originY);
  if (x === null && y === null) return null;
  const z = sideLengthCss(transformRow.originZ);
  return { x: x === null ? '0px' : x, y: y === null ? '0px' : y, z };
}

function textExtrasFromRow(extrasRow) {
  if (!extrasRow || typeof extrasRow !== 'object') return null;
  const mask = extrasRow.fontVariantNumericMask >>> 0;
  let fontVariantNumeric = [];
  for (const [bit, keyword] of FONT_VARIANT_BITS) {
    if ((mask & bit) !== 0) fontVariantNumeric.push(keyword);
  }
  if (fontVariantNumeric.length === 0) fontVariantNumeric = ['normal'];
  const strokeColor = Array.isArray(extrasRow.textStrokeColor) ? extrasRow.textStrokeColor : [0, 0, 0, 0];
  const fillColor = Array.isArray(extrasRow.textFillColor) ? extrasRow.textFillColor : [0, 0, 0, 0];
  return {
    fontFamilyId: extrasRow.fontFamilyId >>> 0,
    fontStyle: FONT_STYLE_BY_CODE[extrasRow.fontStyle >>> 0] || 'normal',
    fontVariantNumeric,
    whiteSpace: WHITE_SPACE_BY_CODE[extrasRow.whiteSpace >>> 0] || null,
    wordBreak: WORD_BREAK_BY_CODE[extrasRow.wordBreak >>> 0] || 'normal',
    overflowWrap: OVERFLOW_WRAP_BY_CODE[extrasRow.overflowWrap >>> 0] || 'normal',
    textStroke: extrasRow.hasTextStroke === true
      ? {
        width: Number(extrasRow.textStrokeWidth) || 0,
        color: { r: strokeColor[0], g: strokeColor[1], b: strokeColor[2], a: strokeColor[3] },
      }
      : null,
    textFillColor: extrasRow.hasTextFillColor === true
      ? [fillColor[0], fillColor[1], fillColor[2], fillColor[3]]
      : null,
  };
}

function gradientToCss(gradientRow) {
  if (!gradientRow || typeof gradientRow !== 'object') return 'none';
  const name = GRADIENT_KIND_CSS[gradientRow.kind >>> 0] || 'linear-gradient';
  let parts = '';
  const angle = gradientRow.angle;
  if (angle && (angle.unit >>> 0) === 1 && Number.isFinite(Number(angle.value))) {
    parts = `${fmtNum(angle.value)}deg`;
  }
  const stops = Array.isArray(gradientRow.stops) ? gradientRow.stops : [];
  for (const stop of stops) {
    const color = Array.isArray(stop.color) ? stop.color : [0, 0, 0, 0];
    let text = fmtColor({ r: color[0], g: color[1], b: color[2], a: color[3] });
    const offset = stop.offset;
    if (offset && (offset.unit >>> 0) === SIDE_V2_UNIT.percent && Number.isFinite(Number(offset.value))) {
      text += ` ${fmtNum(offset.value)}%`;
    }
    parts = parts === '' ? text : `${parts}, ${text}`;
  }
  return `${name}(${parts})`;
}

function backgroundLayersFromRow(layersRow, tables) {
  if (!layersRow || !Array.isArray(layersRow.layers)) return { layers: [], boxLayers: null };
  const gradients = tables && Array.isArray(tables.gradients) ? tables.gradients : [];
  const boxLayers = [];
  for (const layer of layersRow.layers) {
    if (!layer || typeof layer !== 'object') continue;
    const kind = layer.kind >>> 0;
    if (kind === SIDE_V2_BG_LAYER_KIND.gradient) {
      const id = layer.gradientRef >>> 0;
      const row = id !== 0 && id <= gradients.length ? gradients[id - 1] : null;
      boxLayers.push({ type: 'gradient', gradient: row });
      continue;
    }
    if (kind === SIDE_V2_BG_LAYER_KIND.image) {
      const imageId = layer.imageRef >>> 0;
      const images = tables && Array.isArray(tables.images) ? tables.images : [];
      const imageRow = imageId !== 0 && imageId <= images.length ? images[imageId - 1] : null;
      const resourceId = imageRow ? imageRow.resourceId >>> 0 : 0;
      const url = resolveInternedString(tables, 'resources', resourceId);
      boxLayers.push({ type: 'url', url: url === null ? '' : url });
    }
  }
  return { layers: layersRow.layers, boxLayers: boxLayers.length > 0 ? boxLayers : null };
}

function decodeComputedBox(words, tables) {
  const shadows = shadowLayersFromRow(sideRowFor(words, tables, 'shadows'));
  const transformRow = sideRowFor(words, tables, 'transforms');
  const clipRow = sideRowFor(words, tables, 'clipShapes');
  const filterRow = sideRowFor(words, tables, 'filters');
  const backdropRow = sideRowFor(words, tables, 'backdropFilters');
  const extras = textExtrasFromRow(sideRowFor(words, tables, 'textExtras'));
  const imageRow = sideRowFor(words, tables, 'images');
  const bg = backgroundLayersFromRow(sideRowFor(words, tables, 'backgroundLayers'), tables);
  const extrasFlags = words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] >>> 0;
  const backgroundClipText = (extrasFlags & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT) !== 0;

  let objectFit = 'fill';
  let objectPosition = '50% 50%';
  if (imageRow) {
    objectFit = OBJECT_FIT_BY_CODE[imageRow.objectFit >>> 0] || 'fill';
    const x = axisToCss(imageRow.objectPositionX);
    const y = axisToCss(imageRow.objectPositionY);
    if (x !== null && y !== null) objectPosition = `${x} ${y}`;
  }
  const clipPath = clipRow ? clipShapeFromRow(clipRow) : null;
  const filter = filterChainFromRow(filterRow, tables);
  const backdropFilter = filterChainFromRow(backdropRow, tables);
  const transformOrigin = transformOriginFromRow(transformRow);
  const whiteSpace = (extras && extras.whiteSpace)
    || WHITE_SPACE_BY_CODE[words[STYLE_V2_WORD.WHITE_SPACE] >>> 0]
    || 'normal';
  const fontStyle = extras ? extras.fontStyle : 'normal';
  const fontVariantNumeric = extras ? extras.fontVariantNumeric : ['normal'];
  const wordBreak = extras ? extras.wordBreak : 'normal';
  const overflowWrap = extras ? extras.overflowWrap : 'normal';
  const textStroke = extras ? extras.textStroke : null;
  const textFillColor = extras ? extras.textFillColor : null;
  const boxShadow = shadows.boxShadow;
  const textShadow = shadows.textShadow;
  const relevant = clipPath !== null
    || filter.length > 0
    || backdropFilter.length > 0
    || transformOrigin !== null
    || textStroke !== null
    || textFillColor !== null
    || boxShadow.length > 0
    || textShadow.length > 0
    || bg.boxLayers !== null
    || backgroundClipText
    || objectFit !== 'fill'
    || objectPosition !== '50% 50%'
    || fontStyle !== 'normal'
    || whiteSpace !== 'normal'
    || wordBreak !== 'normal'
    || overflowWrap !== 'normal'
    || !(fontVariantNumeric.length === 1 && fontVariantNumeric[0] === 'normal');

  return {
    relevant,
    objectFit,
    objectPosition,
    clipPath,
    filter,
    backdropFilter,
    fontVariantNumeric,
    fontStyle,
    whiteSpace,
    wordBreak,
    overflowWrap,
    transformOrigin,
    textStroke,
    textFillColor,
    boxShadow,
    textShadow,
    backgroundLayers: bg.boxLayers,
    backgroundClipText,
    layers: bg.layers,
  };
}

function easingTimingString(entry) {
  const kind = entry.easingKind >>> 0;
  if (kind === SIDE_V2_EASING_KIND.keyword) {
    return EASING_KEYWORD_BY_CODE[entry.easingKeyword >>> 0] || 'ease';
  }
  if (kind === SIDE_V2_EASING_KIND.cubicBezier) {
    return `cubic-bezier(${fmtNum(entry.bezierX1)}, ${fmtNum(entry.bezierY1)}, ${fmtNum(entry.bezierX2)}, ${fmtNum(entry.bezierY2)})`;
  }
  if (kind === SIDE_V2_EASING_KIND.steps) {
    const position = STEPS_POSITION_NAMES[entry.stepsPosition >>> 0] || 'end';
    return `steps(${entry.stepsCount >>> 0}, ${position})`;
  }
  if (kind === SIDE_V2_EASING_KIND.linearStops) {
    const stops = Array.isArray(entry.easingStops) ? entry.easingStops : [];
    return `linear(${stops.map((value) => fmtNum(value)).join(', ')})`;
  }
  return 'ease';
}

function decodeAnimationsRow(animRow, tables) {
  if (!animRow || !Array.isArray(animRow.entries)) return null;
  const animations = [];
  const transitions = [];
  for (const entry of animRow.entries) {
    if (!entry || typeof entry !== 'object') continue;
    const kind = entry.entryKind >>> 0;
    const timingFunction = easingTimingString(entry);
    if (kind === SIDE_V2_ANIMATION_ENTRY_KIND.animation) {
      const name = resolveInternedString(tables, 'keyframes', entry.keyframesRef);
      const iterationKind = entry.iterationKind >>> 0;
      const iterationCount = iterationKind === SIDE_V2_ITERATION_KIND.infinite
        ? 'infinite'
        : (iterationKind === SIDE_V2_ITERATION_KIND.finite ? Number(entry.iterationCount) : 1);
      animations.push({
        name,
        duration: Number(entry.duration) || 0,
        delay: Number(entry.delay) || 0,
        timingFunction,
        iterationCount,
        direction: ANIMATION_DIRECTION_BY_CODE[entry.direction >>> 0] || 'normal',
        fillMode: FILL_MODE_BY_CODE[entry.fillMode >>> 0] || 'none',
        playState: PLAY_STATE_BY_CODE[entry.playState >>> 0] || 'running',
      });
      continue;
    }
    if (kind === SIDE_V2_ANIMATION_ENTRY_KIND.transition) {
      const property = resolveInternedString(tables, 'properties', entry.propertyId);
      transitions.push({
        property: property === null ? 'all' : property,
        duration: Number(entry.duration) || 0,
        delay: Number(entry.delay) || 0,
        timingFunction,
      });
    }
  }
  if (animations.length === 0 && transitions.length === 0) return null;
  return {
    animations: animations.length === 0 ? null : animations,
    transitions: transitions.length === 0 ? null : transitions,
  };
}

const BOX_LENGTH_SLOTS = Object.freeze([
  ['left', STYLE_V2_WORD.LEFT_UNIT, STYLE_V2_WORD.LEFT_VALUE, 'auto', true],
  ['top', STYLE_V2_WORD.TOP_UNIT, STYLE_V2_WORD.TOP_VALUE, 'auto', true],
  ['right', STYLE_V2_WORD.RIGHT_UNIT, STYLE_V2_WORD.RIGHT_VALUE, 'auto', true],
  ['bottom', STYLE_V2_WORD.BOTTOM_UNIT, STYLE_V2_WORD.BOTTOM_VALUE, 'auto', true],
  ['width', STYLE_V2_WORD.WIDTH_UNIT, STYLE_V2_WORD.WIDTH_VALUE, 'auto', true],
  ['height', STYLE_V2_WORD.HEIGHT_UNIT, STYLE_V2_WORD.HEIGHT_VALUE, 'auto', true],
  ['min-width', STYLE_V2_WORD.MIN_WIDTH_UNIT, STYLE_V2_WORD.MIN_WIDTH_VALUE, 'auto', true],
  ['max-width', STYLE_V2_WORD.MAX_WIDTH_UNIT, STYLE_V2_WORD.MAX_WIDTH_VALUE, 'none', false],
  ['min-height', STYLE_V2_WORD.MIN_HEIGHT_UNIT, STYLE_V2_WORD.MIN_HEIGHT_VALUE, 'auto', true],
  ['max-height', STYLE_V2_WORD.MAX_HEIGHT_UNIT, STYLE_V2_WORD.MAX_HEIGHT_VALUE, 'none', false],
]);

const PX_LENGTH_SLOTS = Object.freeze([
  ['margin-top', STYLE_V2_WORD.MARGIN_TOP_UNIT, STYLE_V2_WORD.MARGIN_TOP_VALUE, 'width', true],
  ['margin-right', STYLE_V2_WORD.MARGIN_RIGHT_UNIT, STYLE_V2_WORD.MARGIN_RIGHT_VALUE, 'width', true],
  ['margin-bottom', STYLE_V2_WORD.MARGIN_BOTTOM_UNIT, STYLE_V2_WORD.MARGIN_BOTTOM_VALUE, 'width', true],
  ['margin-left', STYLE_V2_WORD.MARGIN_LEFT_UNIT, STYLE_V2_WORD.MARGIN_LEFT_VALUE, 'width', true],
  ['padding-top', STYLE_V2_WORD.PADDING_TOP_UNIT, STYLE_V2_WORD.PADDING_TOP_VALUE, 'width', false],
  ['padding-right', STYLE_V2_WORD.PADDING_RIGHT_UNIT, STYLE_V2_WORD.PADDING_RIGHT_VALUE, 'width', false],
  ['padding-bottom', STYLE_V2_WORD.PADDING_BOTTOM_UNIT, STYLE_V2_WORD.PADDING_BOTTOM_VALUE, 'width', false],
  ['padding-left', STYLE_V2_WORD.PADDING_LEFT_UNIT, STYLE_V2_WORD.PADDING_LEFT_VALUE, 'width', false],
  ['border-top-width', STYLE_V2_WORD.BORDER_TOP_WIDTH_UNIT, STYLE_V2_WORD.BORDER_TOP_WIDTH_VALUE, 'width', false],
  ['border-right-width', STYLE_V2_WORD.BORDER_RIGHT_WIDTH_UNIT, STYLE_V2_WORD.BORDER_RIGHT_WIDTH_VALUE, 'width', false],
  ['border-bottom-width', STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_UNIT, STYLE_V2_WORD.BORDER_BOTTOM_WIDTH_VALUE, 'width', false],
  ['border-left-width', STYLE_V2_WORD.BORDER_LEFT_WIDTH_UNIT, STYLE_V2_WORD.BORDER_LEFT_WIDTH_VALUE, 'width', false],
]);

const RADIUS_SLOTS = Object.freeze([
  ['border-top-left-radius', STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_LEFT],
  ['border-top-right-radius', STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_RIGHT],
  ['border-bottom-right-radius', STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_RIGHT],
  ['border-bottom-left-radius', STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_LEFT],
]);

const BORDER_SIDES = Object.freeze(['top', 'right', 'bottom', 'left']);

function gridUnitName(code) {
  const unit = code >>> 0;
  if (unit === 1) return 'px';
  if (unit === 2) return '%';
  if (unit === 3) return 'em';
  if (unit === 4) return 'rem';
  if (unit === 5) return 'vw';
  if (unit === 6) return 'vh';
  if (unit === 9) return 'ch';
  return null;
}

function gridTrackToCss(node) {
  if (!node || typeof node !== 'object') return null;
  const kind = node.kind >>> 0;
  if (kind === GRID_TRACK_KIND_AUTO) return 'auto';
  if (kind === GRID_TRACK_KIND_LENGTH) {
    const unit = gridUnitName(node.unit);
    if (unit === null) return null;
    return `${fmtNum(node.value)}${unit}`;
  }
  if (kind === GRID_TRACK_KIND_FR) return `${fmtNum(node.value)}fr`;
  if (kind === GRID_TRACK_KIND_MIN_CONTENT) return 'min-content';
  if (kind === GRID_TRACK_KIND_MAX_CONTENT) return 'max-content';
  if (kind === GRID_TRACK_KIND_MINMAX) {
    const min = gridTrackToCss(node.min);
    const max = gridTrackToCss(node.max);
    return min !== null && max !== null ? `minmax(${min}, ${max})` : null;
  }
  if (kind === GRID_TRACK_KIND_FIT_CONTENT) {
    const value = gridTrackToCss(node.fitValue);
    return value !== null ? `fit-content(${value})` : null;
  }
  if (kind === GRID_TRACK_KIND_REPEAT) {
    const tracks = Array.isArray(node.tracks) ? node.tracks.map(gridTrackToCss) : [];
    if (tracks.length === 0 || tracks.some((item) => item === null)) return null;
    const countKind = node.countKind >>> 0;
    const count = countKind === 2 ? 'auto-fill' : (countKind === 3 ? 'auto-fit' : String(node.count >>> 0));
    return `repeat(${count}, ${tracks.join(' ')})`;
  }
  return null;
}

function trackListCss(list) {
  if (!Array.isArray(list) || list.length === 0) return 'none';
  const parts = list.map(gridTrackToCss);
  if (parts.some((part) => part === null)) return 'none';
  return parts.join(' ');
}

function backgroundAxisCss(axis) {
  if (!axis || typeof axis !== 'object') return null;
  const kind = axis.kind >>> 0;
  if (kind === SIDE_V2_AXIS_KIND.keyword) return POSITION_KEYWORD_BY_CODE[axis.keyword >>> 0] || null;
  if (kind === SIDE_V2_AXIS_KIND.length) return sideLengthCss(axis);
  if (kind === SIDE_V2_AXIS_KIND.edgeOffset) {
    const keyword = POSITION_KEYWORD_BY_CODE[axis.keyword >>> 0];
    const length = sideLengthCss(axis);
    return keyword === undefined || length === null ? null : `${keyword} ${length}`;
  }
  return null;
}

function initialValuesObject() {
  const values = {};
  for (const [key, value] of Object.entries(INITIAL_VALUES)) values[key] = value;
  values.display = 'block';
  values.color = 'rgb(0, 0, 0)';
  values['font-size'] = '16px';
  values['font-weight'] = '400';
  values['line-height'] = 'normal';
  values['letter-spacing'] = 'normal';
  values['text-stroke-color'] = '';
  values['border-width'] = collapse4([
    values['border-top-width'],
    values['border-right-width'],
    values['border-bottom-width'],
    values['border-left-width'],
  ]);
  return values;
}

function buildValuesFromV2(words, tables, viewport, box, extraStyle) {
  const values = {};
  for (const [key, value] of Object.entries(INITIAL_VALUES)) values[key] = value;
  const extra = extraStyle && typeof extraStyle === 'object' ? extraStyle : null;
  const vp = viewportDims(viewport);
  const fontSize = rowFontSize(words);
  const ctx = { fontSize, viewport: vp };

  let display = 'block';
  const displayOverride = words[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] >>> 0;
  if (displayOverride !== 0 && DISPLAY_OVERRIDE_BY_CODE[displayOverride] !== undefined) {
    display = DISPLAY_OVERRIDE_BY_CODE[displayOverride];
  } else {
    const keyword = DISPLAY_BY_CODE[words[STYLE_V2_WORD.DISPLAY] >>> 0];
    if (keyword !== undefined) display = keyword;
  }
  values.display = display;
  values.position = POSITION_BY_CODE[words[STYLE_V2_WORD.POSITION] >>> 0] || 'static';
  values['box-sizing'] = BOX_SIZING_BY_CODE[words[STYLE_V2_WORD.BOX_SIZING] >>> 0] || 'content-box';
  values['overflow-x'] = OVERFLOW_BY_CODE[words[STYLE_V2_WORD.OVERFLOW_X] >>> 0] || 'visible';
  values['overflow-y'] = OVERFLOW_BY_CODE[words[STYLE_V2_WORD.OVERFLOW_Y] >>> 0] || 'visible';
  values.overflow = values['overflow-x'] === values['overflow-y']
    ? values['overflow-x']
    : `${values['overflow-x']} ${values['overflow-y']}`;
  values['flex-direction'] = FLEX_DIRECTION_BY_CODE[words[STYLE_V2_WORD.FLEX_DIRECTION] >>> 0] || 'row';
  values['flex-wrap'] = FLEX_WRAP_BY_CODE[words[STYLE_V2_WORD.FLEX_WRAP] >>> 0] || 'nowrap';
  values['align-items'] = ALIGNMENT_BY_CODE[words[STYLE_V2_WORD.ALIGN_ITEMS] >>> 0] || 'stretch';
  values['align-self'] = ALIGNMENT_BY_CODE[words[STYLE_V2_WORD.ALIGN_SELF] >>> 0] || 'auto';
  values['justify-content'] = ALIGNMENT_BY_CODE[words[STYLE_V2_WORD.JUSTIFY_CONTENT] >>> 0] || 'flex-start';
  values['justify-self'] = ALIGNMENT_BY_CODE[words[STYLE_V2_WORD.JUSTIFY_SELF] >>> 0] || 'auto';
  values['align-content'] = ALIGNMENT_BY_CODE[words[STYLE_V2_WORD.ALIGN_CONTENT] >>> 0] || 'normal';
  values['justify-items'] = ALIGNMENT_BY_CODE[words[STYLE_V2_WORD.JUSTIFY_ITEMS] >>> 0] || 'normal';
  values['text-align'] = TEXT_ALIGN_BY_CODE[words[STYLE_V2_WORD.TEXT_ALIGN] >>> 0] || 'left';
  values['text-transform'] = TEXT_TRANSFORM_NAMES[words[STYLE_V2_PAINT_WORD.TEXT_TRANSFORM] >>> 0] || 'none';
  values.visibility = VISIBILITY_NAMES[words[STYLE_V2_PAINT_WORD.VISIBILITY] >>> 0] || 'visible';
  values['pointer-events'] = POINTER_EVENTS_NAMES[words[STYLE_V2_PAINT_WORD.POINTER_EVENTS] >>> 0] || 'auto';
  if (extra) {
    const cursor = cursorCss(extra);
    if (cursor !== undefined) values.cursor = cursor;
    if (typeof extra.direction === 'string' && extra.direction !== '') values.direction = extra.direction;
    if (typeof extra.writingMode === 'string' && extra.writingMode !== '') values['writing-mode'] = extra.writingMode;
  }

  for (const [prop, unitWord, valueWord, fallback, autoAllowed] of BOX_LENGTH_SLOTS) {
    values[prop] = boxLengthCss(words, unitWord, valueWord, ctx, fallback, autoAllowed);
  }
  for (const [prop, unitWord, valueWord, percentBase, allowAuto] of PX_LENGTH_SLOTS) {
    values[prop] = pxLengthCss(words, unitWord, valueWord, ctx, percentBase, allowAuto);
  }
  for (const [prop, word] of RADIUS_SLOTS) {
    values[prop] = fmtPx(readV2F32Word(words, word));
  }
  values['column-gap'] = gapCss(words, STYLE_V2_WORD.COLUMN_GAP_UNIT, STYLE_V2_WORD.COLUMN_GAP_VALUE, ctx, 'width');
  values['row-gap'] = gapCss(words, STYLE_V2_WORD.ROW_GAP_UNIT, STYLE_V2_WORD.ROW_GAP_VALUE, ctx, 'height');
  values.gap = values['column-gap'] === values['row-gap']
    ? values['row-gap']
    : `${values['row-gap']} ${values['column-gap']}`;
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
  values['border-radius'] = collapse4([
    values['border-top-left-radius'],
    values['border-top-right-radius'],
    values['border-bottom-right-radius'],
    values['border-bottom-left-radius'],
  ]);

  // The v2 paint border-style word carries one computed style for all sides;
  // CSS 2.1 computes border-*-width to 0px while that style is none/hidden.
  // Equal-width sides follow the rule (a single declared width on one side
  // keeps its width, matching the host box-size consumers).
  let borderStyle = BORDER_STYLE_NAMES[words[STYLE_V2_PAINT_WORD.BORDER_STYLE] >>> 0] || 'none';
  const borderWidths = BORDER_SIDES.map((side) => values[`border-${side}-width`]);
  if (borderStyle === 'none' && borderWidths.every((w) => w === borderWidths[0])) {
    for (const side of BORDER_SIDES) values[`border-${side}-width`] = '0px';
  }
  for (const side of BORDER_SIDES) values[`border-${side}-style`] = borderStyle;
  values['border-style'] = borderStyle;
  const borderColor = fmtColor(readColorWords(words, STYLE_V2_PAINT_WORD.BORDER_COLOR_R));
  for (const side of BORDER_SIDES) values[`border-${side}-color`] = borderColor;
  values['border-color'] = borderColor;
  values['border-width'] = collapse4([
    values['border-top-width'],
    values['border-right-width'],
    values['border-bottom-width'],
    values['border-left-width'],
  ]);
  for (const side of BORDER_SIDES) {
    values[`border-${side}`] = borderSideToCss(
      values[`border-${side}-width`],
      values[`border-${side}-style`],
      values[`border-${side}-color`],
    );
  }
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

  const color = readColorWords(words, STYLE_V2_PAINT_WORD.COLOR_R);
  values.color = fmtColor(color);
  values['background-color'] = fmtColor(readColorWords(words, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R));

  values['font-size'] = fmtPx(fontSize);
  const fontWeight = readV2F32Word(words, STYLE_V2_PAINT_WORD.FONT_WEIGHT);
  values['font-weight'] = fontWeight > 0 ? fmtNum(fontWeight) : '400';
  const lineHeightKind = words[STYLE_V2_WORD.LINE_HEIGHT_KIND] >>> 0;
  const lineHeightValue = readV2F32Word(words, STYLE_V2_WORD.LINE_HEIGHT_VALUE);
  if (lineHeightKind === STYLE_V2_KIND.lineHeight.px) values['line-height'] = fmtPx(lineHeightValue);
  else if (lineHeightKind === STYLE_V2_KIND.lineHeight.unitless) values['line-height'] = fmtPx(lineHeightValue * fontSize);
  else values['line-height'] = fmtPx(fontSize * 1.2);
  values['letter-spacing'] = fmtPx(readV2F32Word(words, STYLE_V2_PAINT_WORD.LETTER_SPACING));
  const wordSpacing = wordSpacingCss(extra);
  if (wordSpacing !== undefined) values['word-spacing'] = wordSpacing;

  const extrasRow = sideRowFor(words, tables, 'textExtras');
  const extras = textExtrasFromRow(extrasRow);
  if (extras) {
    values['font-style'] = extras.fontStyle;
    values['font-variant-numeric'] = extras.fontVariantNumeric.join(' ');
    values['white-space'] = extras.whiteSpace || WHITE_SPACE_BY_CODE[words[STYLE_V2_WORD.WHITE_SPACE] >>> 0] || 'normal';
    values['word-break'] = extras.wordBreak;
    values['overflow-wrap'] = extras.overflowWrap;
    const family = resolveInternedString(tables, 'fontFamilies', extras.fontFamilyId);
    if (family !== null) values['font-family'] = family;
    if (extras.textStroke) {
      values['text-stroke-width'] = fmtPx(extras.textStroke.width);
      values['text-stroke-color'] = fmtColor(extras.textStroke.color);
    }
  } else {
    values['white-space'] = WHITE_SPACE_BY_CODE[words[STYLE_V2_WORD.WHITE_SPACE] >>> 0] || 'normal';
    values['text-stroke-color'] = '';
  }

  const opacityKind = words[STYLE_V2_WORD.OPACITY_KIND] >>> 0;
  values.opacity = fmtNum(opacityKind === STYLE_V2_KIND.scalar.value ? readV2F32Word(words, STYLE_V2_WORD.OPACITY_VALUE) : 1);
  const zIndexKind = words[STYLE_V2_WORD.Z_INDEX_KIND] >>> 0;
  values['z-index'] = zIndexKind === STYLE_V2_KIND.zIndex.integer
    ? String(words[STYLE_V2_WORD.Z_INDEX_VALUE] | 0)
    : 'auto';
  values.order = (words[STYLE_V2_WORD.ORDER_KIND] >>> 0) === STYLE_V2_KIND.order.integer
    ? String(words[STYLE_V2_WORD.ORDER_VALUE] | 0)
    : '0';
  values['aspect-ratio'] = (words[STYLE_V2_WORD.ASPECT_RATIO_KIND] >>> 0) === STYLE_V2_KIND.aspectRatio.ratio
    ? fmtNum(readV2F32Word(words, STYLE_V2_WORD.ASPECT_RATIO_VALUE))
    : 'auto';
  values['flex-grow'] = fmtNum(
    (words[STYLE_V2_WORD.FLEX_GROW_KIND] >>> 0) === STYLE_V2_KIND.scalar.value
      ? readV2F32Word(words, STYLE_V2_WORD.FLEX_GROW_VALUE)
      : 0,
  );
  values['flex-shrink'] = fmtNum(
    (words[STYLE_V2_WORD.FLEX_SHRINK_KIND] >>> 0) === STYLE_V2_KIND.scalar.value
      ? readV2F32Word(words, STYLE_V2_WORD.FLEX_SHRINK_VALUE)
      : 1,
  );
  let flexBasis = boxLengthCss(
    words,
    STYLE_V2_WORD.FLEX_BASIS_UNIT,
    STYLE_V2_WORD.FLEX_BASIS_VALUE,
    ctx,
    'auto',
    true,
  );
  if (extrasRow) {
    const flexKind = extrasRow.flexBasisKind >>> 0;
    if (flexKind === SIDE_V2_FLEX_BASIS_KIND.content) flexBasis = 'content';
    else if (flexKind === SIDE_V2_FLEX_BASIS_KIND.ch) flexBasis = `${fmtNum(Number(extrasRow.flexBasisValue) || 0)}ch`;
    else if (flexKind === SIDE_V2_FLEX_BASIS_KIND.linear) {
      const pct = Number(extrasRow.flexBasisValue) || 0;
      const pxTerm = Number(extrasRow.flexBasisPxTerm) || 0;
      flexBasis = `calc(${fmtNum(pct)}% ${pxTerm >= 0 ? '+' : '-'} ${fmtNum(Math.abs(pxTerm))}px)`;
    }
  }
  values['flex-basis'] = flexBasis;

  // vertical-align: keyword enum word, else the rev1 numeric unit/value words.
  let verticalAlign = VERTICAL_ALIGN_BY_CODE[words[STYLE_V2_WORD.VERTICAL_ALIGN] >>> 0];
  if (verticalAlign === undefined) {
    const unit = words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT] >>> 0;
    const suffix = VERTICAL_ALIGN_UNIT_SUFFIX[unit];
    if (suffix !== undefined) {
      verticalAlign = `${fmtNum(readV2F32Word(words, STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE))}${suffix}`;
    }
  }
  values['vertical-align'] = verticalAlign === undefined ? 'baseline' : verticalAlign;
  values['text-overflow'] = TEXT_OVERFLOW_BY_CODE[words[STYLE_V2_REV1_WORD.TEXT_OVERFLOW] >>> 0] || 'clip';

  // Background layers side row.
  const bg = backgroundLayersFromRow(sideRowFor(words, tables, 'backgroundLayers'), tables);
  const firstLayer = bg.layers.length > 0 ? bg.layers[0] : null;
  if (bg.layers.length > 0) {
    const imageParts = [];
    for (const layer of bg.layers) {
      const kind = layer.kind >>> 0;
      if (kind === SIDE_V2_BG_LAYER_KIND.image) {
        const imageId = layer.imageRef >>> 0;
        const images = tables && Array.isArray(tables.images) ? tables.images : [];
        const imageRow = imageId !== 0 && imageId <= images.length ? images[imageId - 1] : null;
        const url = imageRow ? resolveInternedString(tables, 'resources', imageRow.resourceId >>> 0) : null;
        if (url !== null) imageParts.push(`url("${url}")`);
      } else if (kind === SIDE_V2_BG_LAYER_KIND.gradient) {
        const gradients = tables && Array.isArray(tables.gradients) ? tables.gradients : [];
        const id = layer.gradientRef >>> 0;
        const row = id !== 0 && id <= gradients.length ? gradients[id - 1] : null;
        imageParts.push(gradientToCss(row));
      }
    }
    values['background-image'] = imageParts.length > 0 ? imageParts.join(', ') : 'none';
  }
  if (firstLayer) {
    const px = backgroundAxisCss(firstLayer.positionX);
    const py = backgroundAxisCss(firstLayer.positionY);
    if (px !== null && py !== null) values['background-position'] = `${px} ${py}`;
    const sizeKind = firstLayer.sizeKind >>> 0;
    const keywordSize = BG_SIZE_KIND_BY_CODE[sizeKind];
    if (keywordSize !== undefined) {
      values['background-size'] = keywordSize;
    } else if (sizeKind === SIDE_V2_BG_SIZE_KIND.explicit) {
      const sx = sideLengthCss(firstLayer.sizeX);
      const sy = sideLengthCss(firstLayer.sizeY);
      if (sx !== null && sy !== null) values['background-size'] = `${sx} ${sy}`;
      else if (sx !== null) values['background-size'] = sx;
    }
    const rx = BG_REPEAT_BY_CODE[firstLayer.repeatX >>> 0];
    const ry = BG_REPEAT_BY_CODE[firstLayer.repeatY >>> 0];
    if (rx !== undefined && ry !== undefined) {
      values['background-repeat'] = rx === ry ? rx : `${rx} ${ry}`;
    }
    const clip = BG_CLIP_BY_CODE[firstLayer.clip >>> 0];
    if (clip !== undefined) values['background-clip'] = clip;
    const origin = BG_ORIGIN_BY_CODE[firstLayer.origin >>> 0];
    if (origin !== undefined) values['background-origin'] = origin;
    const attachment = BG_ATTACHMENT_BY_CODE[firstLayer.attachment >>> 0];
    if (attachment !== undefined) values['background-attachment'] = attachment;
  }
  const extrasFlags = words[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] >>> 0;
  if ((extrasFlags & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT) !== 0) {
    values['background-clip'] = 'text';
  }

  // Transform + transform-origin from the transforms side row.
  const transformRow = sideRowFor(words, tables, 'transforms');
  const transformRecord = transformRecordFromRow(transformRow);
  if (transformRecord) {
    const dims = elementBoxDims(undefined, undefined);
    const resolved = resolveTransformPercentMatrix(transformRecord, dims.width, dims.height);
    values.transform = resolved ? formatMatrix(resolved) : 'none';
  } else {
    values.transform = 'none';
  }
  const origin = box && box.transformOrigin ? box.transformOrigin : transformOriginFromRow(transformRow);
  if (origin && (origin.x || origin.y)) {
    values['transform-origin'] = origin.z
      ? `${origin.x} ${origin.y} ${origin.z}`
      : `${origin.x} ${origin.y}`;
  }

  // Animation / transition longhands and shorthands from the animations row.
  const anim = decodeAnimationsRow(sideRowFor(words, tables, 'animations'), tables);
  if (anim) {
    if (anim.animations) {
      Object.assign(values, animationLonghandsFromRecords(anim.animations));
      values.animation = recordsAllDefault(anim.animations, isDefaultAnimationRecord)
        ? ''
        : (requireValueCoreAdapter('serializeAnimationShorthand')
          .serializeAnimationShorthand(roundRecordTimes(anim.animations)) || '');
    } else {
      values.animation = '';
    }
    if (anim.transitions) {
      Object.assign(values, transitionLonghandsFromRecords(anim.transitions));
      values.transition = recordsAllDefault(anim.transitions, isDefaultTransitionRecord)
        ? ''
        : (requireValueCoreAdapter('serializeTransitionShorthand')
          .serializeTransitionShorthand(roundRecordTimes(anim.transitions)) || '');
    } else {
      values.transition = '';
    }
  } else {
    values.animation = '';
    values.transition = '';
  }

  // Visual paint shorthands from the box side channel (getComputedBox when
  // the resolver provides it, else the same v2 side rows decoded locally).
  const boxData = box && typeof box === 'object' ? box : decodeComputedBox(words, tables);
  values['box-shadow'] = shadowListToCss(boxData.boxShadow, true);
  values['text-shadow'] = shadowListToCss(boxData.textShadow, false);
  values.filter = filterListToCss(boxData.filter);
  values['backdrop-filter'] = filterListToCss(boxData.backdropFilter);
  values['clip-path'] = clipPathToCss(boxData.clipPath, { parentFontSize: fontSize, rootFontSize: 16, viewport: vp, percentBase: vp.width });
  values['object-fit'] = boxData.objectFit || 'fill';
  values['object-position'] = boxData.objectPosition || '50% 50%';
  if (boxData.fontStyle) values['font-style'] = boxData.fontStyle;
  if (Array.isArray(boxData.fontVariantNumeric) && boxData.fontVariantNumeric.length > 0) {
    values['font-variant-numeric'] = boxData.fontVariantNumeric.join(' ');
  }
  if (boxData.whiteSpace) values['white-space'] = boxData.whiteSpace;
  if (boxData.wordBreak) values['word-break'] = boxData.wordBreak;
  if (boxData.overflowWrap) values['overflow-wrap'] = boxData.overflowWrap;

  // Outline: rev2 extras flags carry the outline style code and a
  // positive-width marker; the exact outline width/color/offset are not in
  // the v2 contract, so they follow the CSS initial/medium conventions.
  const outlineCode = (extrasFlags >>> STYLE_V2_REV2_FLAG.OUTLINE_STYLE_SHIFT) & STYLE_V2_REV2_FLAG.OUTLINE_STYLE_MASK;
  const outlineStyle = OUTLINE_STYLE_BY_CODE[outlineCode] || 'none';
  const outlineNone = outlineStyle === 'none' || outlineStyle === 'hidden';
  values['outline-style'] = outlineStyle;
  values['outline-width'] = outlineNone ? '0px' : '3px';
  values['outline-color'] = outlineNone ? 'rgb(0, 0, 0)' : fmtColor(color);
  const outlineOffset = outlineOffsetCss(extra);
  if (outlineOffset !== undefined) values['outline-offset'] = outlineOffset;
  values.outline = outlineNone ? '' : `${values['outline-width']} ${outlineStyle} ${values['outline-color']}`;

  // Table side row.
  const tableRow = sideRowFor(words, tables, 'tableStyles');
  if (tableRow) {
    const tableLayout = TABLE_LAYOUT_BY_CODE[tableRow.tableLayout >>> 0];
    if (tableLayout !== undefined) values['table-layout'] = tableLayout;
    const borderCollapse = BORDER_COLLAPSE_BY_CODE[tableRow.borderCollapse >>> 0];
    if (borderCollapse !== undefined) values['border-collapse'] = borderCollapse;
    const captionSide = CAPTION_SIDE_BY_CODE[tableRow.captionSide >>> 0];
    if (captionSide !== undefined) values['caption-side'] = captionSide;
    const emptyCells = EMPTY_CELLS_BY_CODE[tableRow.emptyCells >>> 0];
    if (emptyCells !== undefined) values['empty-cells'] = emptyCells;
    const spacingX = sideLengthCss(tableRow.borderSpacingX);
    const spacingY = sideLengthCss(tableRow.borderSpacingY);
    const count = tableRow.borderSpacingCount >>> 0;
    if (spacingX !== null) {
      values['border-spacing'] = count >= 2 && spacingY !== null ? `${spacingX} ${spacingY}` : spacingX;
    }
  }

  // Grid side row.
  const gridRow = sideRowFor(words, tables, 'gridTracks');
  if (gridRow) {
    const autoFlowBits = gridRow.autoFlow >>> 0;
    if (autoFlowBits !== 0) {
      const parts = [(autoFlowBits & SIDE_V2_GRID_AUTO_FLOW.column) !== 0 ? 'column' : 'row'];
      if ((autoFlowBits & SIDE_V2_GRID_AUTO_FLOW.dense) !== 0) parts.push('dense');
      values['grid-auto-flow'] = parts.join(' ');
    }
    const axis = gridRow.axis >>> 0;
    const columns = axis === 2
      ? []
      : (axis === 3 ? (Array.isArray(gridRow.columnTracks) ? gridRow.columnTracks : []) : (Array.isArray(gridRow.tracks) ? gridRow.tracks : []));
    const rows = axis === 1
      ? []
      : (axis === 3 ? (Array.isArray(gridRow.rowTracks) ? gridRow.rowTracks : []) : (Array.isArray(gridRow.tracks) ? gridRow.tracks : []));
    if (columns.length > 0) values['grid-template-columns'] = trackListCss(columns);
    if (rows.length > 0) values['grid-template-rows'] = trackListCss(rows);
  }

  for (const prop of COMPUTED_STYLE_PROPERTIES) {
    if (values[prop] === undefined) {
      values[prop] = INITIAL_VALUES[prop] !== undefined ? INITIAL_VALUES[prop] : '';
    }
  }
  return values;
}

function contentCss(info, pseudoName) {
  const empty = pseudoName ? 'none' : 'normal';
  if (!info || typeof info !== 'object') return empty;
  if (info.kind === 'string') {
    if (typeof info.raw === 'string' && info.raw.trim() !== '') return info.raw.trim();
    const text = typeof info.text === 'string' ? info.text : '';
    return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  if (info.kind === 'none') return 'none';
  if (info.kind === 'normal') return 'normal';
  if (typeof info.raw === 'string' && info.raw.trim() !== '') return info.raw.trim();
  return empty;
}

// Properties that inherit in CSS (mirrors the resolver's inherited set):
// used to synthesize an unmatched pseudo-element's snapshot from the
// originating element's v2 row.
const INHERITED_PROPERTIES = Object.freeze([
  'color',
  'font-size',
  'font-weight',
  'font-family',
  'font-style',
  'line-height',
  'letter-spacing',
  'word-spacing',
  'text-align',
  'white-space',
  'text-transform',
  'visibility',
  'pointer-events',
  'cursor',
  'direction',
  'writing-mode',
  'text-shadow',
  'font-variant-numeric',
  'text-stroke-width',
  'text-stroke-color',
  'word-break',
  'overflow-wrap',
  'border-collapse',
  'border-spacing',
]);

function applyInheritedFromOrigin(values, originValues) {
  for (const prop of INHERITED_PROPERTIES) {
    if (originValues[prop] !== undefined) values[prop] = originValues[prop];
  }
  return values;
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
 * - `flushStylesIfDirty()`: optional pending-dirty flush callback; when
 *   omitted the service uses `resolver.__airFlushDirty` or
 *   `doc.flushDirtyBatch({ notify: true })`.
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
    } catch (error) {
      throw wrapComputedStyleFailure(error, 'getComputedStyle resolver supplier failed', 'COMPUTED_STYLE_RESOLVER_SUPPLIER_FAILED');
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
    } catch (error) {
      throw wrapComputedStyleFailure(error, 'computed-style dirty flush failed', 'COMPUTED_STYLE_DIRTY_FLUSH_FAILED');
    }
  }

  function pseudoStatesFor(node) {
    if (!getPseudoStatesFn) return undefined;
    let value;
    try {
      value = getPseudoStatesFn(node);
    } catch (error) {
      throw wrapComputedStyleFailure(error, 'computed-style pseudo-state read failed', 'COMPUTED_STYLE_PSEUDO_STATES_FAILED');
    }
    if (value !== undefined && value !== null) return value;
    return undefined;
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
    } catch (error) {
      throw wrapComputedStyleFailure(error, 'computed-style _resolveNodeEntry failed', 'COMPUTED_STYLE_RESOLVE_ENTRY_FAILED');
    } finally {
      if (acquired) releaseResolverCtx(resolver, acquired);
    }
  }

  // Resolve the node/pseudo on the borrowed resolver so its v2 row exists in
  // the resolver's cache/snapshot. Exceptions propagate (ADR-037); the v2 row
  // read decides. The JS StyleResolver is driven through its internal entry
  // path with a pooled ctx (the same single-tree path the resolver itself
  // uses); kernel-mode views expose `resolveNode` / `resolvePseudo` instead.
  function resolveOne(resolver, node, pseudoName, resolveOptions) {
    if (!resolver || typeof resolver !== 'object') return;
    try {
      if (pseudoName) {
        if (typeof resolver.resolvePseudo === 'function') {
          resolver.resolvePseudo(node, pseudoName, resolveOptions);
        }
      } else if (typeof resolver._resolveNodeEntry === 'function') {
        safeResolveEntry(resolver, node, resolveOptions);
      } else if (typeof resolver.resolveNode === 'function') {
        resolver.resolveNode(node, resolveOptions);
      }
    } catch (error) {
      throw wrapComputedStyleFailure(error, 'computed-style resolveNode failed', 'COMPUTED_STYLE_RESOLVE_NODE_FAILED');
    }
  }

  // Read and strictly validate the 128-word StyleRecord v2 row. Returns the
  // canonical 128-word view, or null when the resolver has no v2 row or returns
  // no row. A row rejected by the strict decode contract or a throwing
  // `getStyleRecordV2` propagates its error (fail closed, ADR-037).
  function readV2Row(resolver, node, pseudoName) {
    if (!resolver || typeof resolver.getStyleRecordV2 !== 'function') return null;
    let row = null;
    try {
      row = pseudoName ? resolver.getStyleRecordV2(node, pseudoName) : resolver.getStyleRecordV2(node);
    } catch (error) {
      throw wrapComputedStyleFailure(error, 'computed-style getStyleRecordV2 failed', 'COMPUTED_STYLE_V2_ROW_READ_FAILED');
    }
    if (!(row instanceof Uint32Array) || row.length < STYLE_RECORD_V2_STRIDE_WORDS) return null;
    const words = row.length === STYLE_RECORD_V2_STRIDE_WORDS
      ? row
      : row.subarray(0, STYLE_RECORD_V2_STRIDE_WORDS);
    try {
      decodeStyleRecordV2Strict(words);
    } catch (error) {
      throw wrapComputedStyleFailure(error, 'StyleRecord v2 strict decode failed', 'COMPUTED_STYLE_V2_DECODE_FAILED');
    }
    return words;
  }

  function readSideTables(resolver) {
    if (!resolver || typeof resolver.getStyleRecordV2SideTables !== 'function') return null;
    try {
      const tables = resolver.getStyleRecordV2SideTables();
      return tables && typeof tables === 'object' ? tables : null;
    } catch (error) {
      throw wrapComputedStyleFailure(error, 'computed-style side tables read failed', 'COMPUTED_STYLE_SIDE_TABLES_FAILED');
    }
  }

  // The resolved SCX1 computed-extras row (cursor, direction, writing-mode,
  // word-spacing, outline offset) from the kernel resolver view, or from the
  // host bridge's underlying `kernelFacade` when the bridge does not forward
  // the getter. Absent extras surface => null (CSS initial values stay).
  function readExtraStyle(resolver, node, pseudoName) {
    if (!resolver || typeof resolver !== 'object') return null;
    const facade = resolver.kernelFacade && typeof resolver.kernelFacade === 'object'
      ? resolver.kernelFacade
      : null;
    const target = typeof resolver.getComputedExtraStyle === 'function'
      ? resolver
      : (facade && typeof facade.getComputedExtraStyle === 'function' ? facade : null);
    if (!target) return null;
    try {
      const extra = pseudoName
        ? target.getComputedExtraStyle(node, pseudoName)
        : target.getComputedExtraStyle(node);
      return extra && typeof extra === 'object' ? extra : null;
    } catch (error) {
      throw wrapComputedStyleFailure(error, 'computed-style extras read failed', 'COMPUTED_STYLE_EXTRA_STYLE_FAILED');
    }
  }

  function readPseudoContent(resolver, node, pseudoName, resolveOptions) {
    if (!resolver || typeof resolver.getPseudoContent !== 'function') return null;
    try {
      const info = resolver.getPseudoContent(node, pseudoName, resolveOptions);
      return info && typeof info === 'object' ? info : null;
    } catch (error) {
      throw wrapComputedStyleFailure(error, 'computed-style pseudo content read failed', 'COMPUTED_STYLE_PSEUDO_CONTENT_FAILED');
    }
  }

  function computeCustomFor(resolver, element, pseudoName, resolveOptions) {
    const ancestors = resolver
      ? ancestorCustomChain(resolver, element.parentNode, resolveOptions, resolveOne)
      : [];
    let rawCustom = resolver ? peekRawCustom(resolver, element, pseudoName) : null;
    let parentComputed = ancestors[0] || null;
    if (pseudoName) {
      const originRaw = resolver ? peekRawCustom(resolver, element, null) : null;
      if (!rawCustom && originRaw) rawCustom = originRaw;
      if (originRaw) {
        const originComputed = computeCustomValues(originRaw, ancestors[0] || null, undefined, ancestors);
        parentComputed = originComputed;
      }
    }
    const custom = computeCustomValues(rawCustom, parentComputed, undefined, ancestors);
    // A resolver-produced rawCustom map already carries the winning cascade
    // declarations (inline included, with CSS-wide keyword winners already
    // applied). Re-merging inline values into names missing from that map
    // would resurrect declarations that lost to an `!important` keyword
    // winner (`initial`, or `inherit`/`unset` with no inherited value),
    // which the resolver represents by omitting the name. Only synthesize from
    // inline style when the entry carries no winner map at all.
    if (!rawCustom) {
      const inlineNode = pseudoName ? element : element;
      const inlineCustom = readInlineCustomMap(inlineNode);
      if (inlineCustom.size > 0) {
        const inlineComputed = computeCustomValues(inlineCustom, parentComputed, inlineCustom);
        for (const name of Object.keys(inlineComputed)) custom[name] = inlineComputed[name];
      }
    }
    return custom;
  }

  function computeStyleFor(element, pseudoElement) {
    if (!isElementNode(element)) {
      throw new TypeError('getComputedStyle requires an Element');
    }
    const pseudoName = normalizePseudoArgument(pseudoElement);
    const pendingDirty = hasPendingDirty();
    flushPendingDirty(pendingDirty);
    const resolver = activeResolver();
    let rawViewport;
    try {
      rawViewport = getViewportFn();
    } catch (error) {
      throw wrapComputedStyleFailure(error, 'computed-style viewport read failed', 'COMPUTED_STYLE_VIEWPORT_FAILED');
    }
    const viewport = viewportDims(rawViewport);
    const pseudoStates = pseudoStatesFor(element);
    const resolveOptions = { viewport };
    if (pseudoStates !== undefined) resolveOptions.pseudoStates = pseudoStates;
    // Polling contract: every call re-resolves against the live document so
    // inline style, class and attribute mutations since the last call are
    // visible immediately. A clean document skips the forced invalidation
    // (the resolver's own input snapshots revalidate cached entries); any
    // pending dirty record keeps the unconditional invalidate.
    const docClean = !pendingDirty || !hasPendingDirty();
    try {
      if (resolver && typeof resolver.invalidate === 'function' && !docClean) {
        resolver.invalidate(element);
      }
    } catch (error) {
      throw wrapComputedStyleFailure(error, 'computed-style invalidate failed', 'COMPUTED_STYLE_INVALIDATE_FAILED');
    }

    let row = null;
    let originRow = null;
    if (resolver) {
      if (pseudoName) {
        resolveOne(resolver, element, pseudoName, resolveOptions);
        row = readV2Row(resolver, element, pseudoName);
        if (!row) {
          resolveOne(resolver, element, null, resolveOptions);
          originRow = readV2Row(resolver, element, null);
        }
      } else {
        resolveOne(resolver, element, null, resolveOptions);
        row = readV2Row(resolver, element, null);
      }
    }
    const sideTables = resolver ? readSideTables(resolver) : null;

    let values;
    let contentInfo = null;
    if (row) {
      let box = null;
      if (resolver && typeof resolver.getComputedBox === 'function') {
        try {
          box = resolver.getComputedBox(element, pseudoName || undefined);
        } catch (error) {
          throw wrapComputedStyleFailure(error, 'computed-style getComputedBox failed', 'COMPUTED_STYLE_BOX_READ_FAILED');
        }
        if (!box || typeof box !== 'object') box = null;
      }
      if (!box) box = decodeComputedBox(row, sideTables);
      const extraStyle = readExtraStyle(resolver, element, pseudoName);
      values = buildValuesFromV2(row, sideTables, viewport, box, extraStyle);
      if (pseudoName) contentInfo = readPseudoContent(resolver, element, pseudoName, resolveOptions);
    } else {
      // No v2 row (resolver-less host or node without a resolved v2 row):
      // CSS initial/default values.
      values = initialValuesObject();
      if (pseudoName) {
        contentInfo = readPseudoContent(resolver, element, pseudoName, resolveOptions);
        if (originRow) {
          const originBox = decodeComputedBox(originRow, sideTables);
          const originExtra = readExtraStyle(resolver, element, null);
          const originValues = buildValuesFromV2(originRow, sideTables, viewport, originBox, originExtra);
          applyInheritedFromOrigin(values, originValues);
        }
      }
    }
    values.content = contentCss(contentInfo, pseudoName);

    // Transform percent resolution needs the live box context of the target
    // element, which is only known here (layoutOf / node layout rect).
    if (row) {
      const transformRow = sideRowFor(row, sideTables, 'transforms');
      const transformRecord = transformRecordFromRow(transformRow);
      if (transformRecord) {
        const dims = elementBoxDims(element, layoutOfFn);
        const resolved = resolveTransformPercentMatrix(transformRecord, dims.width, dims.height);
        values.transform = resolved ? formatMatrix(resolved) : 'none';
      }
    }

    const custom = computeCustomFor(resolver, element, pseudoName, resolveOptions);
    return new ComputedStyleSnapshot({ values, custom });
  }

  function attachResolver(resolver) {
    if (!resolver || typeof resolver !== 'object') return false;
    preAttachResolver = borrowedResolver;
    hasDetached = true;
    manualResolver = resolver;
    borrowedResolver = resolver;
    return true;
  }

  function detachResolver() {
    manualResolver = null;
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

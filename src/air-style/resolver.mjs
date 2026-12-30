/**
 * Runtime style resolver: rule cascade, inheritance, shorthand expansion,
 * value computation into the frozen StyleRecord (STYLE_STRIDE_U32 = 80) plus
 * side tables for shadows / transforms / gradients / images / font families /
 * background layer metadata and node-keyed side tables for grid layout, box
 * extras, background layers, margin auto markers and pseudo-element content.
 * Phase B: every computed entry also emits a StyleRecord v2 (128 u32 words)
 * plus typed side-table rows at compute time (see `getStyleRecordV2`,
 * `getStyleRecordV2SideTables`, and the `stylesV2` / `sideTablesV2`
 * resolve results) — built directly from the entry's computed-field bag
 * (the resolver's computed values plus side handles), cached with the entry,
 * so cache hits never re-emit and the 80-word record / side getters keep
 * working unchanged.
 *
 * Pure JS (browser / Node compatible): no host builtin module imports, no host global
 * access. Viewport, pseudo states and inline style are passed in via arguments.
 *
 * Cascade priority (low -> high): HTML UA defaults -> author order ->
 * specificity -> inline style -> !important. UA defaults are tagName-keyed
 * rules (`UA_DEFAULT_RULES`) plus the attribute-keyed UA `[hidden]` rule
 * (`UA_HIDDEN_RULE`, `display: none`, M811) and rank below every author
 * declaration (even `*`), so an author `display` rule or inline style
 * correctly overrides `[hidden]` while the attribute alone hides the
 * element; `new StyleResolver({ uaDefaults: false })` disables them
 * (including the `[hidden]` rule). They cover inline
 * vs block display (span/a/b/strong/em/i/kbd/small/code/label/sub/sup/mark and
 * HTML5 blocks; button/input/select/textarea inline-block), M709 table display
 * defaults (table/caption/colgroup/col/thead/tbody/tfoot/tr/td,th -> table-*
 * DISPLAY values; air-layout degrades them to block flow until layoutTable),
 * bold font-weight (b/strong/h1..h6/th), heading font sizes and margins,
 * monospace font-family (kbd/code/pre/samp), and basic margins
 * (p/headings/ul/ol/pre/blockquote/figure/dl/dd/hr). Inherited properties: color, font-size, font-weight,
 * font-family, font-style, line-height, letter-spacing, text-align, white-space,
 * text-transform, visibility, pointer-events, text-shadow,
 * font-variant-numeric, text-stroke-width, text-stroke-color, word-break,
 * overflow-wrap. There is no FONT_STYLE StyleRecord slot (stride is frozen at
 * 80 words); the computed font-style ('normal' | 'italic' | 'oblique') is
 * exposed additively as `getBoxExtras().fontStyle` (`oblique <angle>`
 * normalizes to 'oblique'). `word-break` / `overflow-wrap` likewise have no
 * StyleRecord slot: the computed keyword strings are exposed as M819
 * `getBoxExtras().wordBreak` / `.overflowWrap` / `.whiteSpace` side fields
 * (see below; additive-only, backward-compatible).
 *
 * Media queries: `matchesMedia` supports width/height features plus
 * `prefers-reduced-motion` (`reduce` / `no-preference` / bare feature),
 * read from `viewport.prefersReducedMotion` (also accepting the
 * `prefers-reduced-motion` / `reducedMotion` spellings and booleans; an
 * EnvState-shaped viewport duck-types) and defaulting to `no-preference`;
 * the resolver cache key includes the motion state so flipping it
 * re-resolves media-gated rules (M811). M848 adds `(pointer: ...)`
 * (coarse/fine/none), `(hover: ...)` (hover/none), `(any-pointer: ...)` /
 * `(any-hover: ...)` (valued and bare; a bare pointer/hover feature is
 * true unless the primary value is `none`) and `(aspect-ratio)` /
 * `(min-aspect-ratio)` / `(max-aspect-ratio)` (ratio `a/b` or decimal,
 * compared against `width / height` with a small tolerance for equality;
 * a zero-height viewport fails closed). Discrete state is duck-typed from
 * the viewport-like value — `pointer` (+ boolean `pointerCoarse`),
 * `hover` (booleans accepted), `anyPointer` / `anyHover` and kebab
 * spellings — or, on resolver resolve options, from `env` / `media`
 * duck-types (precedence: viewport > env > media); missing/invalid state
 * defaults to `pointer: fine` / `hover: hover` with `any-*` mirroring
 * the primary values, and fields are read defensively (throwing getters
 * fall through to the next source). The object media form accepts
 * `pointer` / `hover` / `anyPointer` / `anyHover` / `aspectRatio` /
 * `minAspectRatio` / `maxAspectRatio` (camelCase or kebab keys; invalid
 * values fail closed). Unknown features and invalid values fail closed
 * (false). The resolver cache key includes the pointer/hover/any
 * aspect state, so flipping any of them re-resolves media-gated rules.
 *
 * Unit ruling: `em` resolves against the parent font size, `rem` against the
 * root element font size (16px when unset); `%` / `vw` / `vh` stay as UNIT
 * enums for layout. `calc()/clamp()/min()/max()` are evaluated against the
 * viewport and computed font-size context (px result stored in UNIT.PX slots);
 * percentages inside math use the property's viewport axis as base. Invalid
 * math expressions are ignored (fail-safe fallback to inherited/default).
 * Side-table `filter` / `backdrop-filter` / `row-gap` / `column-gap` lengths
 * resolve `em` against the element's own computed font-size.
 *
 * Pseudo-elements: selectors such as `::before`, `::after`, legacy `:before`
 * and `::placeholder` are accepted by the selector parser. Rules containing
 * them are split out of the element cascade and stored as pseudo rules;
 * `resolvePseudo(node, '::before', { viewport })` computes a StyleRecord for
 * the originating element's pseudo-element (null when no rule matches),
 * `getPseudoRules()` lists the captured pseudo rules and
 * `getPseudoContent(node, pseudoElement)` exposes the parsed winning `content`
 * declaration (see below).
 *
 * Node-keyed side tables (StyleRecord stays 80 words; none of these add slots):
 *
 *   resolver.getGridStyle(node, pseudoElement?) -> GridStyle | null
 *     Returns the grid side record for a resolved node (optionally a resolved
 *     pseudo-element of that node), or null when the node is unresolved /
 *     not an element, or has neither display grid/inline-grid nor any grid-*
 *     longhand / `justify-items` / `align-items` / `align-self` / `justify-self`
 *     declaration set on it (explicit initial/inherit resets count). Shape
 *     (every field always present):
 *       {
 *         templateColumns: Track[],   // grid-template-columns; [] for none/unset
 *         templateRows: Track[],      // grid-template-rows; [] for none/unset
 *         autoRows: Track[],          // grid-auto-rows; defaults to [{type:'auto'}]
 *         autoColumns: Track[],       // grid-auto-columns; defaults to [{type:'auto'}]
 *         autoFlow: string,           // 'row' | 'column' | 'row dense' | 'column dense' (default 'row')
 *         columnGap: number,          // px (viewport width base for %), default 0 for normal/unset
 *         rowGap: number,             // px (viewport height base for %), default 0 for normal/unset
 *         justifyItems: string,       // alignment keyword, default 'normal'
 *         alignItems: string,         // alignment keyword, default 'normal'
 *         alignSelf: string,          // alignment/auto keyword, default 'auto'
 *         justifySelf: string,        // alignment/auto keyword, default 'auto'
 *         columnStart: string,        // grid line, default 'auto'
 *         columnEnd: string,
 *         rowStart: string,
 *         rowEnd: string,
 *       }
 *     Track shapes are described on `parseGridTrackList` in values.mjs
 *     (length/fr/auto/min-content/max-content/minmax/fit-content/repeat/line-names).
 *     Named grid areas (`grid-template-areas` / named `grid-area`) are not
 *     parsed or exposed: no CSS producer exists in the pipeline and the
 *     dead `templateAreas`/`area` UST1/ASV2 wire fields were removed
 *     (unknown fields fail closed in both codecs).
 *
 *   resolver.getTableStyle(node, pseudoElement?) -> TableStyle | null
 *     Returns the table style side record for a resolved node (optionally a
 *     resolved pseudo-element of that node), or null when the node is
 *     unresolved / not an element, or has no effective `table-layout` /
 *     `border-collapse` / `border-spacing` / `caption-side` / `empty-cells`
 *     declaration (explicit initial/inherit resets count). Shape (every
 *     field always present):
 *       {
 *         tableLayout: string,      // 'auto' | 'fixed' (initial 'auto')
 *         borderCollapse: string,   // 'separate' | 'collapse' (initial 'separate', inherited)
 *         borderSpacing: string,    // 1-2 non-negative length tokens verbatim, joined with ' ' (initial '0px', inherited)
 *         captionSide: string,      // caption-side keyword (initial 'top')
 *         emptyCells: string,       // 'show' | 'hide' (initial 'show')
 *       }
 *     `border-collapse` / `border-spacing` are inherited properties; the
 *     other three are not (explicit `inherit` copies the parent value).
 *     `border-spacing` tokens are kept verbatim (unit case preserved) so
 *     layout resolves `em`/`rem`/`calc()` against its own context; the
 *     parsers live in `table-style.mjs` (M869).
 *
 *   resolver.getFlexBasis(node, pseudoElementOrOptions?) -> FlexBasis | null
 *     Returns the resolved `flex-basis` of a node (optionally a resolved
 *     pseudo-element of that node) in the air-layout `options.getFlexBasis`
 *     contract shape: number (px) | string ('50%' | 'auto' | 'content') |
 *     `{ unit, value }` | null. It is `{ unit: 'px', value }` when the winning
 *     declaration is a plain px length or a resolvable calc() evaluated to
 *     px, the keyword string for `auto` / `content`, or a normalized
 *     length object (`{ unit: 'px'|'%'|'em'|'rem'|'vw'|'vh', value }`, or
 *     `{ unit: 'calc', value: 0, expression }` for a calc() that cannot be
 *     evaluated against the resolve context). Returns null when the node is
 *     unresolved / not an element, or has no effective `flex-basis` or `flex`
 *     declaration (explicit initial/inherit resets count; `initial` yields
 *     `'auto'`). `flex-basis` is not inherited, so `inherit` copies the
 *     parent's resolved value explicitly. It defaults to null so air-layout
 *     falls back to the item's main-size property / content size. The `flex`
 *     shorthand also feeds the FLEX_GROW / FLEX_SHRINK StyleRecord slots
 *     exactly as before.
 *     The second argument accepts either a pseudo-element string (looked up
 *     in the resolved pseudo cache like `getGridStyle`) or a plain options
 *     object `{ viewport, pseudoStates }` mirroring `getRootFontSize(node,
 *     options)` — the assembly layout bridge calls
 *     `getFlexBasis(node, { viewport })`, which resolves/refreshes the
 *     element entry on demand and returns its flex-basis.
 *     Negative-length rule: literal negative lengths and calc() expressions
 *     that are provably negative are rejected by `parseFlexBasis`, and a
 *     remaining calc() that evaluates to a negative px length in the
 *     element's own resolve context is also treated as an invalid declaration
 *     and ignored by the cascade (a valid lower-priority `flex-basis` wins).
 *     Negative calc() results are never clamped to 0px.
 *
 *   resolver.getBoxExtras(node, pseudoElement?) -> BoxExtras | null
 *     Returns the box-extras side record for a resolved node (optionally a
 *     resolved pseudo-element), or null when unresolved / not an element / no
 *     relevant declaration was set on it (explicit initial/inherit resets
 *     count). Shape (every field always present, plus `textStroke` only when a
 *     text-stroke declaration or inherited stroke is effective):
 *       {
 *         objectFit: string,          // fill|contain|cover|none|scale-down, default 'fill'
 *         objectPosition: string,     // normalized 'x y', default '50% 50%'
 *         clipPath: object|null,      // structured polygon/inset/circle/ellipse; null for none/invalid/unset
 *         filter: FilterFunction[],   // parsed function chain; [] for none/invalid/unset
 *         backdropFilter: FilterFunction[], // parsed function chain; [] for none/invalid/unset
 *         fontVariantNumeric: string[], // validated keywords; ['normal'] default, inherited
 *         fontStyle: string,          // 'normal' | 'italic' | 'oblique'; default 'normal', inherited
 *         whiteSpace: string,         // computed keyword mirror of the WHITE_SPACE u32 slot (break-spaces preserved verbatim); default 'normal', inherited
 *         wordBreak: string,          // computed 'normal'|'break-all'|'keep-all'|'break-word'; default 'normal', inherited
 *         overflowWrap: string,       // computed 'normal'|'break-word'|'anywhere'; default 'normal', inherited
 *         animation: string|null,     // composed `animation` shorthand; verbatim when only the shorthand is set, null when unset / all-default
 *         transition: string|null,    // composed `transition` shorthand; verbatim when only the shorthand is set, null when unset / all-default
 *         transformOrigin?: { x: string, y: string, z: string|null }, // normalized tokens; emitted only when effective
 *         boxShadow?: ShadowLayer[],  // M819: box-shadow layers; emitted only when non-empty effective
 *         textShadow?: ShadowLayer[], // M819: text-shadow layers (inherited); emitted only when non-empty effective
 *         textStroke?: { width: number, color: {r,g,b,a} }, // emitted only when effective
 *       }
 *     The `animation` / `transition` fields are the shorthand + longhand
 *     cascade result: a shorthand-only declaration is kept verbatim, while
 *     any longhand (`animation-duration`, `transition-delay`, ...) composes
 *     through the per-longhand cascade (shorthand sets every longhand, later
 *     longhands override per list item) and serializes back to canonical
 *     shorthand text via `serializeAnimationShorthand` /
 *     `serializeTransitionShorthand`; an all-initial composition yields null.
 *     `resolver.getAnimationStyle(node, pseudoElement?)` exposes the same
 *     result as structured records `{ animations, transitions }` (either
 *     side null when irrelevant; each record serializes to the matching
 *     BoxExtras string).
 *     `text-stroke` / `text-stroke-width` / `text-stroke-color` (and their
 *     `-webkit-` spellings) resolve width to px (em against the element's own
 *     font-size, rem against root, non-negative lengths / calc only) and color
 *     via parseColor with currentColor = element color. Both longhands are
 *     inherited; omitted fields fall back to the inherited stroke (width 0 and
 *     currentColor otherwise). Invalid declarations are ignored by the cascade.
 *     Clip-path and filter shapes are described on `parseClipPath` and
 *     `parseFilterList` in values.mjs. Render consumers resolve symbolic
 *     `calc()` clip coordinates through `resolveClipPath(shape, box)`
 *     (M739: axis percent bases, >=0 radius clamp, corner-overlap scaling)
 *     before stencil/shader use; `getBoxExtras().clipPath` itself stays
 *     symbolic.
 *
 *   resolver.getBackgroundLayers(node, pseudoElement?) -> Layer[] | null
 *     Returns the parsed `background-image` layer list (order preserved, CSS
 *     first layer topmost) from `parseBackgroundImageLayers`: each layer is
 *     `{ type: 'gradient', gradient }` (gradient shape from `parseGradient`,
 *     with `repeating: true` for repeating gradients) or `{ type: 'url', url }`.
 *     `none` yields `[]`; no declaration or an invalid/unsupported value yields
 *     null. The same layer arrays are interned in
 *     `resolveTree(...).sideTables.backgroundLayers`. Single-gradient `GRAD_REF`
 *     behavior is unchanged for representable gradients (including repeating
 *     gradients whose stops are fractional); pixel/length-stop repeating
 *     gradients stay metadata-only because fractional stop slots cannot encode
 *     them. Multi-layer lists never write `GRAD_REF` (metadata only). Single
 *     `url()` keeps `BG_IMAGE_RES_ID`; multi-URL lists stay metadata-only.
 *     M709: conic gradients (`gradient.type === 'conic'`, repeating included)
 *     remain complete metadata here and are never written to `GRAD_REF`; the
 *     frozen gradient record/shader has no conic kind, so paint consumers must
 *     not treat them as linear (air-assembly adapts them to an unsupported
 *     metadata-only layer marker in `background-layers-adapter.mjs`).
 *
 *   resolver.getMarginAuto(node, pseudoElement?) -> { top, right, bottom, left }
 *     Returns a frozen boolean map flagging the sides whose computed margin is
 *     the CSS `auto` keyword, read from the winning `margin` / `margin-*`
 *     cascade: shorthand and longhand declarations, inline style, var(),
 *     !important, `inherit` copying the parent/origin element computed value
 *     and `initial`/`unset` resetting to non-auto. Invalid declarations are
 *     ignored by the cascade, so a valid lower-priority declaration still
 *     wins. The 80-word StyleRecord layout is unchanged: the MT/ML/MR/MB float
 *     slots keep their existing value 0 for `auto` margins. A resolved element
 *     (or a resolved pseudo-element when `pseudoElement` is given, e.g.
 *     `'::before'`) without auto margins yields the shared all-false object;
 *     null is returned when the node is unresolved / not an element or the
 *     pseudo-element name is malformed / not resolved. The second argument
 *     also accepts `{ viewport, pseudoStates }` options to resolve the element
 *     on demand (mirrors `getFlexBasis`).
 *
 *   resolver.getPseudoContent(node, pseudoElement, options?) -> ContentInfo | null
 *     Returns the parsed winning `content` declaration of a pseudo-element as
 *     `{ kind, raw, text, unsupported }`:
 *       - `kind: 'string'`: one or more CSS string literals; `text` is the
 *         decoded concatenation (hex/character escapes, line continuations);
 *       - `kind: 'none'` / `'normal'`: those keywords, with empty `text`;
 *       - `kind: 'unsupported'`: `attr()`, `counter()`, `counters()`, `url()`
 *         or quote keywords (`open-quote`, ...) appear outside strings; `text`
 *         is empty so the runtime treats it as no text and `unsupported` lists
 *         the encountered names. Mixed values (`"x" attr(data-y)`) are
 *         unsupported as a whole.
 *     `raw` is the trimmed winning declaration value. Same cascade, cache
 *     validation and optional `{ viewport, pseudoStates }` context as
 *     `resolvePseudo`; without `options` the cached pseudo entry populated by
 *     `resolvePseudo` is read (null when not resolved). Invalid content
 *     declarations are ignored by the cascade. Returns null when the node is
 *     unresolved / not an element, the pseudo-element has no matching rule or
 *     is not resolved, or no effective content declaration exists (absent or
 *     `content: initial`).
 *
 * Side records are computed with each cached entry from the post-cascade
 * longhand map, so specificity/order/!important/inline priority, var()
 * resolution, explicit `inherit`/`initial`/`unset` keywords, pseudo-element
 * rules and cache revalidation all apply to them exactly as to StyleRecord
 * values. Invalid side-table declarations are ignored by the cascade (a
 * valid lower-priority declaration still wins); absent values fall back to
 * the described defaults.
 */

import {
  ALIGN,
  BOX_SIZING,
  BORDER_STYLE,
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
  readStyleI32,
  readStyleU32,
  writeStyleF32,
  writeStyleI32,
  writeStyleU32,
} from '../air-contracts/style-contract.mjs';
import { DIRTY, DIRTY_MASK, mergeDirtyMask } from '../air-contracts/vnode-contract.mjs';
import { resolveSafeAreaLengthPx } from '../viewport-env/env-state.mjs';
import { beginSafeAreaPass, endSafeAreaPass, getSafeAreaInsets } from '../viewport-env/safe-area.mjs';
import {
  compareSpecificity,
  getAttribute,
  getClassName,
  getId,
  isElementNode,
  matchPseudoElementSelector,
  matchSelector,
  matchSelectorBoolean,
  normalizePseudoElement,
  parseSelectorList,
  resolvePseudoStates,
} from './selector.mjs';
import {
  ANIMATION_LONGHAND_PROPS,
  TRANSITION_LONGHAND_PROPS,
  evaluateCalc,
  expandShorthand,
  isShorthand,
  isValidIsolation,
  isValidMixBlendMode,
  isValidTextDecoration,
  normalizeGridLine,
  parseAlignmentKeyword,
  parseAnimationLonghands,
  parseAnimationShorthand,
  parseBackgroundImageLayers,
  parseClipPath,
  parseColor,
  parseCssContent,
  parseFilterList,
  parseFlexBasis,
  parseFontStyle,
  parseFontVariantNumeric,
  parseGradient,
  parseKeyframes,
  parseGridAutoFlow,
  parseGridTrackList,
  parseLength,
  parseObjectPosition,
  resolveClipPath,
  parseShadowList,
  parseTransitionLonghands,
  parseTransitionShorthand,
  resolveLength,
  resolveVars,
  serializeAnimationShorthand,
  serializeTransitionShorthand,
  shorthandLonghands,
  splitTopLevel,
  OVERFLOW_WRAP_KEYWORDS as CANONICAL_OVERFLOW_WRAP_KEYWORDS,
  WHITE_SPACE_KEYWORDS as CANONICAL_WHITE_SPACE_KEYWORDS,
  WORD_BREAK_KEYWORDS as CANONICAL_WORD_BREAK_KEYWORDS,
  splitValueTokens,
} from './values.mjs';
import {
  TABLE_STYLE_PROPS,
  buildTableStyle,
  isValidTableStyleValue,
} from './table-style.mjs';
import {
  buildStyleRecordV2FromComputed,
  createComputedFieldBag,
  createStyleRecordV2EmitContext,
  extrasRev2FromEffective,
} from './style-record-v2-emit.mjs';

export { readStyleF32, readStyleI32, readStyleU32, resolveClipPath };

const parsedLengthCache = new Map();
const PARSED_LENGTH_CACHE_LIMIT = 512;

// Call sites only read the normalized { value, unit, expression } fields, so
// parsed lengths are safe to share by raw source text.
function parseLengthMemo(text) {
  if (typeof text !== 'string') return parseLength(text);
  const hit = parsedLengthCache.get(text);
  if (hit !== undefined) return hit;
  const parsed = parseLength(text);
  if (parsedLengthCache.size >= PARSED_LENGTH_CACHE_LIMIT) parsedLengthCache.clear();
  parsedLengthCache.set(text, parsed);
  return parsed;
}

const EMPTY_SHADOWS = Object.freeze([]);
// Internal read-only shorthand expansion lists (the public helper returns
// fresh copies every call so callers cannot poison its cache).
const shorthandLonghandListCache = new Map();

function shorthandLonghandList(prop) {
  let list = shorthandLonghandListCache.get(prop);
  if (list === undefined) {
    list = Object.freeze(shorthandLonghands(prop));
    if (shorthandLonghandListCache.size >= 128) shorthandLonghandListCache.clear();
    shorthandLonghandListCache.set(prop, list);
  }
  return list;
}
const NO_MARGIN_AUTO_JSON = '{"top":false,"right":false,"bottom":false,"left":false}';

function jsonNumberValue(value) {
  return typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)
    ? String(value)
    : JSON.stringify(value);
}

function jsonStringValue(value) {
  if (typeof value !== 'string') return JSON.stringify(value);
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c < 0x20 || c === 0x22 || c === 0x5c || (c >= 0xd800 && c <= 0xdfff)) return JSON.stringify(value);
  }
  return '"' + value + '"';
}

const INHERITED_PROPS = Object.freeze([
  'color',
  'font-size',
  'font-weight',
  'font-family',
  'font-style',
  'line-height',
  'letter-spacing',
  'text-align',
  'white-space',
  'text-transform',
  'visibility',
  'pointer-events',
  'text-shadow',
  'font-variant-numeric',
  'text-stroke-width',
  'text-stroke-color',
  'text-fill-color',
  'word-break',
  'overflow-wrap',
  // M869: `border-collapse` / `border-spacing` are inherited (CSS Tables 3);
  // the other three table longhands are not.
  'border-collapse',
  'border-spacing',
]);
const INHERITED_SET = new Set(INHERITED_PROPS);

const UNIT_SLOTS = Object.freeze({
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

const PROP_HEIGHT_BASE = new Set(['top', 'bottom', 'height', 'min-height', 'max-height']);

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

const OVERFLOW_MAP = Object.freeze({
  visible: OVERFLOW.VISIBLE,
  hidden: OVERFLOW.HIDDEN,
  scroll: OVERFLOW.SCROLL,
  auto: OVERFLOW.AUTO,
  clip: OVERFLOW.CLIP,
});

const ENUM_SLOTS = Object.freeze({
  display: [STYLE_U32.DISPLAY, {
    none: DISPLAY.NONE,
    block: DISPLAY.BLOCK,
    inline: DISPLAY.INLINE,
    'inline-block': DISPLAY.INLINE_BLOCK,
    flex: DISPLAY.FLEX,
    'inline-flex': DISPLAY.INLINE_FLEX,
    grid: DISPLAY.GRID,
    'inline-grid': DISPLAY.INLINE_GRID,
    contents: DISPLAY.CONTENTS,
    table: DISPLAY.TABLE,
    'inline-table': DISPLAY.INLINE_TABLE,
    'table-row-group': DISPLAY.TABLE_ROW_GROUP,
    'table-header-group': DISPLAY.TABLE_HEADER_GROUP,
    'table-footer-group': DISPLAY.TABLE_FOOTER_GROUP,
    'table-row': DISPLAY.TABLE_ROW,
    'table-cell': DISPLAY.TABLE_CELL,
    'table-column-group': DISPLAY.TABLE_COLUMN_GROUP,
    'table-column': DISPLAY.TABLE_COLUMN,
    'table-caption': DISPLAY.TABLE_CAPTION,
  }],
  position: [STYLE_U32.POSITION, {
    static: POSITION.STATIC,
    relative: POSITION.RELATIVE,
    absolute: POSITION.ABSOLUTE,
    fixed: POSITION.FIXED,
    sticky: POSITION.STICKY,
  }],
  'box-sizing': [STYLE_U32.BOX_SIZING, {
    'content-box': BOX_SIZING.CONTENT_BOX,
    'border-box': BOX_SIZING.BORDER_BOX,
  }],
  'overflow-x': [STYLE_U32.OVERFLOW_X, OVERFLOW_MAP],
  'overflow-y': [STYLE_U32.OVERFLOW_Y, OVERFLOW_MAP],
  'flex-direction': [STYLE_U32.FLEX_DIR, {
    row: FLEX_DIRECTION.ROW,
    'row-reverse': FLEX_DIRECTION.ROW_REVERSE,
    column: FLEX_DIRECTION.COLUMN,
    'column-reverse': FLEX_DIRECTION.COLUMN_REVERSE,
  }],
  'flex-wrap': [STYLE_U32.FLEX_WRAP, {
    nowrap: FLEX_WRAP.NOWRAP,
    wrap: FLEX_WRAP.WRAP,
    'wrap-reverse': FLEX_WRAP.WRAP_REVERSE,
  }],
  'align-items': [STYLE_U32.ALIGN_ITEMS, {
    stretch: ALIGN.STRETCH,
    'flex-start': ALIGN.FLEX_START,
    'flex-end': ALIGN.FLEX_END,
    center: ALIGN.CENTER,
    baseline: ALIGN.BASELINE,
    start: ALIGN.START,
    end: ALIGN.END,
    normal: ALIGN.NORMAL,
  }],
  'justify-content': [STYLE_U32.JUSTIFY, {
    'flex-start': JUSTIFY.FLEX_START,
    start: JUSTIFY.FLEX_START,
    center: JUSTIFY.CENTER,
    'flex-end': JUSTIFY.FLEX_END,
    end: JUSTIFY.FLEX_END,
    'space-between': JUSTIFY.SPACE_BETWEEN,
    'space-around': JUSTIFY.SPACE_AROUND,
    'space-evenly': JUSTIFY.SPACE_EVENLY,
    normal: JUSTIFY.NORMAL,
  }],
});

const TEXT_ALIGN_MAP = Object.freeze({
  left: TEXT_ALIGN.LEFT,
  center: TEXT_ALIGN.CENTER,
  right: TEXT_ALIGN.RIGHT,
  justify: TEXT_ALIGN.JUSTIFY,
  start: TEXT_ALIGN.START,
  end: TEXT_ALIGN.END,
});

const WHITE_SPACE_MAP = Object.freeze({
  normal: WHITE_SPACE.NORMAL,
  nowrap: WHITE_SPACE.NOWRAP,
  pre: WHITE_SPACE.PRE,
  'pre-wrap': WHITE_SPACE.PRE_WRAP,
  'pre-line': WHITE_SPACE.PRE_LINE,
});

const TEXT_TRANSFORM_MAP = Object.freeze({
  none: TEXT_TRANSFORM.NONE,
  uppercase: TEXT_TRANSFORM.UPPERCASE,
  lowercase: TEXT_TRANSFORM.LOWERCASE,
  capitalize: TEXT_TRANSFORM.CAPITALIZE,
});

const VISIBILITY_MAP = Object.freeze({
  visible: VISIBILITY.VISIBLE,
  hidden: VISIBILITY.HIDDEN,
  collapse: VISIBILITY.COLLAPSE,
});

const POINTER_EVENTS_MAP = Object.freeze({
  auto: POINTER_EVENTS.AUTO,
  none: POINTER_EVENTS.NONE,
});

// M819 typography keywords. `white-space`: the frozen WHITE_SPACE u32 enum has
// no BREAK_SPACES slot, so `break-spaces` keeps the StyleRecord bit at NORMAL
// while the computed string field preserves it verbatim for layout consumers
// (air-layout already branches on the `break-spaces` string). `word-break`
// and `overflow-wrap` have no StyleRecord slot at all (frozen stride 80).
const WHITE_SPACE_BY_ENUM = Object.freeze({
  [WHITE_SPACE.NORMAL]: 'normal',
  [WHITE_SPACE.NOWRAP]: 'nowrap',
  [WHITE_SPACE.PRE]: 'pre',
  [WHITE_SPACE.PRE_WRAP]: 'pre-wrap',
  [WHITE_SPACE.PRE_LINE]: 'pre-line',
});
const WHITE_SPACE_KEYWORDS = new Set(CANONICAL_WHITE_SPACE_KEYWORDS);
const WORD_BREAK_KEYWORDS = new Set(CANONICAL_WORD_BREAK_KEYWORDS);
const OVERFLOW_WRAP_KEYWORDS = new Set(CANONICAL_OVERFLOW_WRAP_KEYWORDS);

function normalizeWhiteSpaceKeyword(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  const low = raw.trim().toLowerCase();
  return WHITE_SPACE_KEYWORDS.has(low) ? low : fallback;
}

function normalizeWordBreakKeyword(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  const low = raw.trim().toLowerCase();
  return WORD_BREAK_KEYWORDS.has(low) ? low : fallback;
}

function normalizeOverflowWrapKeyword(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  const low = raw.trim().toLowerCase();
  return OVERFLOW_WRAP_KEYWORDS.has(low) ? low : fallback;
}

function cloneShadowLayers(layers) {
  if (!layers || layers.length === 0) return layers;
  return layers.map((layer) => {
    if (!layer || typeof layer !== 'object') return layer;
    const cloned = { ...layer };
    if (layer.color && typeof layer.color === 'object') cloned.color = { ...layer.color };
    return cloned;
  });
}

const BORDER_STYLE_MAP = Object.freeze({
  none: BORDER_STYLE.NONE,
  hidden: BORDER_STYLE.NONE,
  solid: BORDER_STYLE.SOLID,
  dashed: BORDER_STYLE.DASHED,
  dotted: BORDER_STYLE.DOTTED,
});

const INHERITED_ENUM_SLOTS = Object.freeze([
  ['text-align', STYLE_U32.TEXT_ALIGN, TEXT_ALIGN_MAP, TEXT_ALIGN.LEFT],
  ['white-space', STYLE_U32.WHITE_SPACE, WHITE_SPACE_MAP, WHITE_SPACE.NORMAL],
  ['text-transform', STYLE_U32.TEXT_TRANSFORM, TEXT_TRANSFORM_MAP, TEXT_TRANSFORM.NONE],
  ['visibility', STYLE_U32.VISIBILITY, VISIBILITY_MAP, VISIBILITY.VISIBLE],
  ['pointer-events', STYLE_U32.POINTER_EVENTS, POINTER_EVENTS_MAP, POINTER_EVENTS.AUTO],
]);

const ENUM_SLOT_PROPS = Object.freeze(Object.keys(ENUM_SLOTS));
const UNIT_SLOT_PROPS = Object.freeze(Object.keys(UNIT_SLOTS));
const FLOAT_PX_SLOT_PROPS = Object.freeze(Object.keys(FLOAT_PX_SLOTS));
const BORDER_COLOR_EFFECTIVE_PROPS = Object.freeze([
  'border-color',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
]);
const BORDER_STYLE_EFFECTIVE_PROPS = Object.freeze([
  'border-style',
  'border-top-style',
  'border-right-style',
  'border-bottom-style',
  'border-left-style',
]);
const FLEX_FACTOR_SLOTS = Object.freeze([
  ['flex-grow', STYLE_U32.FLEX_GROW],
  ['flex-shrink', STYLE_U32.FLEX_SHRINK],
]);

// S6-5b computed-field bag field names for the resolver's slot tables. The
// bag is keyed by semantic field (not by legacy 80-word slot index); these
// maps let the existing write loops populate it alongside the v1 record.
const ENUM_BAG_FIELDS = Object.freeze({
  display: 'display',
  position: 'position',
  'box-sizing': 'boxSizing',
  'overflow-x': 'overflowX',
  'overflow-y': 'overflowY',
  'flex-direction': 'flexDirection',
  'flex-wrap': 'flexWrap',
  'align-items': 'alignItems',
  'justify-content': 'justifyContent',
});
const INHERITED_ENUM_BAG_FIELDS = Object.freeze({
  'text-align': 'textAlign',
  'white-space': 'whiteSpace',
  'text-transform': 'textTransform',
  visibility: 'visibility',
  'pointer-events': 'pointerEvents',
});
const UNIT_BAG_FIELDS = Object.freeze({
  left: 'left',
  top: 'top',
  right: 'right',
  bottom: 'bottom',
  width: 'width',
  height: 'height',
  'min-width': 'minWidth',
  'max-width': 'maxWidth',
  'min-height': 'minHeight',
  'max-height': 'maxHeight',
});
const FLOAT_PX_BAG_FIELDS = Object.freeze({
  'margin-top': 'marginTop',
  'margin-left': 'marginLeft',
  'margin-right': 'marginRight',
  'margin-bottom': 'marginBottom',
  'padding-top': 'paddingTop',
  'padding-left': 'paddingLeft',
  'padding-right': 'paddingRight',
  'padding-bottom': 'paddingBottom',
  'border-top-width': 'borderTopWidth',
  'border-left-width': 'borderLeftWidth',
  'border-right-width': 'borderRightWidth',
  'border-bottom-width': 'borderBottomWidth',
  'border-top-left-radius': 'borderTopLeftRadius',
  'border-top-right-radius': 'borderTopRightRadius',
  'border-bottom-right-radius': 'borderBottomRightRadius',
  'border-bottom-left-radius': 'borderBottomLeftRadius',
});
const FLEX_FACTOR_BAG_FIELDS = Object.freeze({
  'flex-grow': 'flexGrow',
  'flex-shrink': 'flexShrink',
});

function freezeUaRule(selector, declarations) {
  return Object.freeze({ selector, declarations: Object.freeze(declarations) });
}

/**
 * Lowest-priority HTML UA default rules applied by tag name. They rank below
 * every author declaration (including `*` and low-specificity selectors),
 * inline styles and `!important`; only properties the author leaves unset are
 * affected. `StyleResolver({ uaDefaults: false })` disables them.
 */
export const UA_DEFAULT_RULES = Object.freeze([
  freezeUaRule(
    'span, a, b, strong, em, i, kbd, small, code, label, sub, sup, mark, samp, var, abbr, cite, q, u, s, del, ins, time, dfn, font',
    { display: 'inline' },
  ),
  freezeUaRule(
    'div, p, h1, h2, h3, h4, h5, h6, ul, ol, li, body, html, section, article, header, footer, nav, main, aside, figure, figcaption, blockquote, pre, hr, form, fieldset, legend, dl, dt, dd, address, details, summary',
    { display: 'block' },
  ),
  freezeUaRule('button, input, select, textarea', { display: 'inline-block' }),
  // M709: HTML table elements keep their CSS Display table-* types in the
  // StyleRecord; air-layout maps every table-* display to block flow until the
  // layoutTable mission replaces that degradation.
  freezeUaRule('table', { display: 'table' }),
  freezeUaRule('caption', { display: 'table-caption' }),
  freezeUaRule('colgroup', { display: 'table-column-group' }),
  freezeUaRule('col', { display: 'table-column' }),
  freezeUaRule('thead', { display: 'table-header-group' }),
  freezeUaRule('tbody', { display: 'table-row-group' }),
  freezeUaRule('tfoot', { display: 'table-footer-group' }),
  freezeUaRule('tr', { display: 'table-row' }),
  freezeUaRule('td, th', { display: 'table-cell' }),
  freezeUaRule('b, strong, h1, h2, h3, h4, h5, h6, th', { 'font-weight': 'bold' }),
  freezeUaRule('h1', { 'font-size': '2em', margin: '1.34em 0' }),
  freezeUaRule('h2', { 'font-size': '1.5em', margin: '1.245em 0' }),
  freezeUaRule('h3', { 'font-size': '1.17em', margin: '1.17em 0' }),
  freezeUaRule('h4', { 'font-size': '1em', margin: '1.33em 0' }),
  freezeUaRule('h5', { 'font-size': '0.83em', margin: '1.3861em 0' }),
  freezeUaRule('h6', { 'font-size': '0.67em', margin: '1.5611em 0' }),
  freezeUaRule('kbd, code, pre, samp, tt', { 'font-family': 'monospace' }),
  freezeUaRule('em, i', { 'font-style': 'italic' }),
  freezeUaRule('small', { 'font-size': 'smaller' }),
  freezeUaRule('sub, sup', { 'font-size': 'smaller', 'line-height': 'normal' }),
  freezeUaRule('pre', { 'white-space': 'pre' }),
  // `body`/`html` default to display:block only; the browser's 8px body margin is
  // intentionally omitted so existing layout fixtures keep their elements at (0, 0).
  freezeUaRule('p, dl, pre', { margin: '1em 0' }),
  freezeUaRule('ul, ol', { margin: '1em 0', padding: '0 0 0 40px' }),
  freezeUaRule('blockquote, figure', { margin: '1em 40px' }),
  freezeUaRule('dd', { 'margin-left': '40px' }),
  freezeUaRule('hr', { margin: '0.5em 0' }),
]);

/**
 * UA `[hidden]` rule (M811): mirrors the HTML UA stylesheet's
 * `[hidden] { display: none; }` (HTML Standard). Tag-keyed UA defaults
 * cannot express an attribute condition, so this rule is collected
 * separately, keeps UA origin (below every author declaration, so author
 * `display` / inline styles override it) and specificity `[0, 1, 0]`.
 * `StyleResolver({ uaDefaults: false })` disables it together with
 * `UA_DEFAULT_RULES`.
 */
export const UA_HIDDEN_RULE = freezeUaRule('[hidden]', { display: 'none' });

const FONT_SIZE_KEYWORDS = Object.freeze({
  'xx-small': 9,
  'x-small': 10,
  small: 13,
  medium: 16,
  large: 18,
  'x-large': 24,
  'xx-large': 32,
  'xxx-large': 48,
});

const BORDER_WIDTH_KEYWORDS = Object.freeze({ thin: 1, medium: 3, thick: 5 });

const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
const TRANSFORM_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * Normalize the `prefers-reduced-motion` state carried by a viewport-like
 * value (M811): accepts `prefersReducedMotion` / `prefers-reduced-motion` /
 * `reducedMotion` (EnvState getter and plain objects), booleans and the
 * `reduce` / `no-preference` keywords. Anything else defaults to
 * `no-preference`, mirroring `viewport-env/env-state.mjs` readEnvFeature.
 * @param {*} viewport
 * @returns {'reduce'|'no-preference'}
 */
function normalizeReducedMotionValue(raw) {
  if (raw === undefined || raw === null) return 'no-preference';
  if (typeof raw === 'boolean') return raw ? 'reduce' : 'no-preference';
  const v = String(raw).trim().toLowerCase();
  return v === 'reduce' ? 'reduce' : 'no-preference';
}

const POINTER_KEYWORDS = new Set(['coarse', 'fine', 'none']);
const HOVER_KEYWORDS = new Set(['hover', 'none']);

// M848: defensive field read for media duck-types. A throwing getter on
// one source must not crash media evaluation — the read falls through to
// the next source (viewport > env > media) or the sensible default.
function readMediaField(source, camelKey, kebabKey) {
  if (!source || typeof source !== 'object') return undefined;
  try {
    if (camelKey !== kebabKey && source[camelKey] !== undefined) return source[camelKey];
    return source[kebabKey];
  } catch {
    return undefined;
  }
}

function mediaFieldValue(sources, camelKey, kebabKey) {
  for (const source of sources) {
    const v = readMediaField(source, camelKey, kebabKey);
    if (v !== undefined) return v;
  }
  return undefined;
}

function normalizePointerValue(raw) {
  if (raw === undefined || raw === null || typeof raw === 'boolean') return null;
  const v = String(raw).trim().toLowerCase();
  return POINTER_KEYWORDS.has(v) ? v : null;
}

function normalizeHoverValue(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'boolean') return raw ? 'hover' : 'none';
  const v = String(raw).trim().toLowerCase();
  return HOVER_KEYWORDS.has(v) ? v : null;
}

// M848 primary pointer/hover capability for a viewport-like source chain
// (plain `{ width, height }` object, EnvState instance/snapshot, or the
// resolver `{ env, media }` duck-types). Spellings mirror
// `viewport-env/env-state.mjs` readEnvFeature; missing/invalid values
// fail closed to the desktop defaults (`fine` / `hover`).
function normalizePointerFromSources(sources) {
  const direct = normalizePointerValue(mediaFieldValue(sources, 'pointer', 'pointer'));
  if (direct !== null) return direct;
  const coarse = mediaFieldValue(sources, 'pointerCoarse', 'pointer-coarse');
  if (coarse === true) return 'coarse';
  if (coarse === false) return 'fine';
  return 'fine';
}

function normalizeHoverFromSources(sources) {
  const v = normalizeHoverValue(mediaFieldValue(sources, 'hover', 'hover'));
  return v !== null ? v : 'hover';
}

function normalizeReducedMotionFromSources(sources) {
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    let raw;
    try {
      raw = source.prefersReducedMotion;
      if (raw === undefined) raw = source['prefers-reduced-motion'];
      if (raw === undefined) raw = source.reducedMotion;
    } catch {
      continue;
    }
    if (raw !== undefined) return normalizeReducedMotionValue(raw);
  }
  return 'no-preference';
}

/**
 * Parse an aspect-ratio value: a finite non-negative number, a decimal
 * string, or an `a/b` ratio string (denominator > 0). Returns null for
 * anything else (fail-closed at the call site).
 * @param {*} raw
 * @returns {number|null}
 */
function parseAspectRatioValue(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? raw : null;
  if (typeof raw !== 'string') return null;
  const text = raw.trim().toLowerCase();
  if (!text) return null;
  if (text.includes('/')) {
    const parts = text.split('/');
    if (parts.length !== 2) return null;
    const numText = parts[0].trim();
    const denText = parts[1].trim();
    if (!numText || !denText) return null;
    const num = Number(numText);
    const den = Number(denText);
    if (!Number.isFinite(num) || !Number.isFinite(den) || num < 0 || den <= 0) return null;
    return num / den;
  }
  const n = Number(text);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function aspectRatioEquals(actual, target) {
  if (actual === null || target === null) return false;
  return Math.abs(actual - target) <= 1e-9 * Math.max(1, Math.abs(target));
}

const ZERO_SAFE_AREA = Object.freeze({ top: 0, right: 0, bottom: 0, left: 0 });
const normalizeViewportMemo = new WeakMap();

function readMediaScalar(source, camelKey, kebabKey) {
  if (!source || typeof source !== 'object') return undefined;
  try {
    const a = source[camelKey];
    if (a !== undefined) return a;
    return kebabKey !== camelKey ? source[kebabKey] : a;
  } catch {
    return undefined;
  }
}

function readReducedMotionRaw(s) {
  if (!s || typeof s !== 'object') return undefined;
  try {
    let rm = s.prefersReducedMotion;
    if (rm === undefined) rm = s['prefers-reduced-motion'];
    if (rm === undefined) rm = s.reducedMotion;
    return rm;
  } catch {
    return undefined;
  }
}

function snapshotViewportSources(refs) {
  const fields = [];
  for (let i = 0; i < refs.length; i++) {
    const s = refs[i];
    if (!s || typeof s !== 'object') {
      fields.push(undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined);
      continue;
    }
    fields.push(
      s.width,
      s.height,
      readMediaScalar(s, 'pointer', 'pointer'),
      readMediaScalar(s, 'pointerCoarse', 'pointer-coarse'),
      readMediaScalar(s, 'hover', 'hover'),
      readMediaScalar(s, 'anyPointer', 'any-pointer'),
      readMediaScalar(s, 'anyHover', 'any-hover'),
      readMediaScalar(s, 'aspectRatio', 'aspect-ratio'),
      readReducedMotionRaw(s),
    );
  }
  return fields;
}

function viewportSnapshotMatches(refs, fields) {
  for (let i = 0; i < refs.length; i++) {
    const s = refs[i];
    const idx = i * 9;
    if (!s || typeof s !== 'object') continue;
    if (
      s.width !== fields[idx] || s.height !== fields[idx + 1]
      || readMediaScalar(s, 'pointer', 'pointer') !== fields[idx + 2]
      || readMediaScalar(s, 'pointerCoarse', 'pointer-coarse') !== fields[idx + 3]
      || readMediaScalar(s, 'hover', 'hover') !== fields[idx + 4]
      || readMediaScalar(s, 'anyPointer', 'any-pointer') !== fields[idx + 5]
      || readMediaScalar(s, 'anyHover', 'any-hover') !== fields[idx + 6]
      || readMediaScalar(s, 'aspectRatio', 'aspect-ratio') !== fields[idx + 7]
      || readReducedMotionRaw(s) !== fields[idx + 8]
    ) return false;
  }
  return true;
}

function normalizeViewport(viewport, mediaSources) {
  if (!viewport || typeof viewport !== 'object') {
    return buildNormalizedViewport({}, viewport, []);
  }
  const v = viewport;
  let nestedEnv;
  let nestedMedia;
  let envSource;
  let mediaSource;
  try {
    nestedEnv = v.env;
    nestedMedia = v.media;
    envSource = mediaSources && typeof mediaSources === 'object' ? mediaSources.env : undefined;
    mediaSource = mediaSources && typeof mediaSources === 'object' ? mediaSources.media : undefined;
  } catch {
    return buildNormalizedViewport(v, viewport, [v]);
  }
  const cached = normalizeViewportMemo.get(v);
  if (cached && cached.envSource === envSource && cached.mediaSource === mediaSource) {
    if (
      nestedEnv === cached.refs[1] && nestedMedia === cached.refs[2]
      && getSafeAreaInsets(viewport) === cached.saRef
      && viewportSnapshotMatches(cached.refs, cached.fields)
    ) {
      return cached.result;
    }
  }
  const refs = [v, nestedEnv, nestedMedia, envSource, mediaSource];
  const sources = refs.filter((s) => s && typeof s === 'object');
  const result = buildNormalizedViewport(v, viewport, sources);
  normalizeViewportMemo.set(v, {
    envSource,
    mediaSource,
    saRef: result.safeAreaInsets,
    refs,
    fields: snapshotViewportSources(refs),
    result,
  });
  return result;
}

function buildNormalizedViewport(v, viewport, sources) {
  let width = 0;
  let height = 0;
  try { width = Number.isFinite(Number(v.width)) ? Number(v.width) : 0; } catch { width = 0; }
  try { height = Number.isFinite(Number(v.height)) ? Number(v.height) : 0; } catch { height = 0; }
  const safeAreaInsets = viewport && typeof viewport === 'object'
    ? getSafeAreaInsets(viewport)
    : ZERO_SAFE_AREA;
  const pointer = normalizePointerFromSources(sources);
  const hover = normalizeHoverFromSources(sources);
  const anyPointerRaw = normalizePointerValue(mediaFieldValue(sources, 'anyPointer', 'any-pointer'));
  const anyHoverRaw = normalizeHoverValue(mediaFieldValue(sources, 'anyHover', 'any-hover'));
  const aspectRaw = parseAspectRatioValue(mediaFieldValue(sources, 'aspectRatio', 'aspect-ratio'));
  return {
    width,
    height,
    safeAreaInsets,
    prefersReducedMotion: normalizeReducedMotionFromSources(sources),
    pointer,
    hover,
    anyPointer: anyPointerRaw !== null ? anyPointerRaw : pointer,
    anyHover: anyHoverRaw !== null ? anyHoverRaw : hover,
    // M848: an explicit positive `aspectRatio` source field (EnvState
    // getter / snapshot duck-type) wins; otherwise derive from
    // width/height like env-state `aspectValue`. Zero height → null
    // (aspect features fail closed at the call site).
    aspectRatio: aspectRaw !== null && aspectRaw > 0 ? aspectRaw : (height > 0 ? width / height : null),
  };
}

function viewportMediaKey(vp) {
  return `${vp.width}|${vp.height}|${vp.prefersReducedMotion}|${vp.pointer}|${vp.hover}|${vp.anyPointer}|${vp.anyHover}|${vp.aspectRatio}`;
}

const SAFE_AREA_ENV_CALL_RE = /(?:^|[^A-Za-z0-9_-])env\s*\(/i;

function resolveEnvLengthPx(raw, parentFontSize, rootFontSize, viewport, percentBase) {
  if (typeof raw !== 'string' || !SAFE_AREA_ENV_CALL_RE.test(raw)) return null;
  return resolveSafeAreaLengthPx(raw, viewport, {
    evaluateMath: evaluateCalc,
    lengthCtx: { parentFontSize, rootFontSize, viewport, percentBase },
  });
}

/**
 * Evaluate a media query string (or object form) against a viewport.
 * Comma-separated groups are OR; features inside a group are AND.
 * Unknown features and invalid values fail closed (false). Supported:
 * width/height features, `prefers-reduced-motion` (`reduce` /
 * `no-preference` / bare; M811), `(pointer: coarse|fine|none)`,
 * `(hover: hover|none)`, `(any-pointer: ...)` / `(any-hover: ...)` and
 * bare `(pointer)` / `(hover)` / `(any-pointer)` / `(any-hover)`
 * (true unless the value is `none`), and `(aspect-ratio)` /
 * `(min-aspect-ratio)` / `(max-aspect-ratio)` with ratio or decimal
 * values (M848). The viewport may be a plain `{ width, height }`
 * object, an EnvState-shaped duck-type, or carry extra `env` / `media`
 * fields whose pointer/hover/any/aspect fields feed the evaluation
 * (precedence: viewport field > `env` > `media`; missing state defaults
 * to `pointer: fine` / `hover: hover` with `any-*` mirroring them).
 * Bare `(aspect-ratio)` requires a positive height. The object form
 * accepts `{ minWidth, maxWidth, minHeight, maxHeight, width, height,
 * prefersReducedMotion, pointer, hover, anyPointer, anyHover,
 * aspectRatio, minAspectRatio, maxAspectRatio }` (camelCase or kebab
 * keys; booleans accepted where env-state accepts them; invalid values
 * fail closed; `undefined` fields are ignored).
 *
 * @param {string|object|Array|null|undefined} media
 * @param {{width:number,height:number,prefersReducedMotion?:string|boolean,pointer?:string,hover?:string,anyPointer?:string,anyHover?:string,aspectRatio?:number|string,env?:object,media?:object}} [viewport]
 * @returns {boolean}
 */
const MEDIA_RESULT_MEMO_LIMIT = 4096;
const standaloneMediaStringMemo = new Map();
const standaloneMediaObjMemo = new WeakMap();

// M1282: fingerprint of an object-form media query's own fields. Callers
// may mutate the media object in place (live viewport reconfiguration);
// the object memo must key on the current field values, not identity
// alone, or a mutated query keeps serving the stale result at the same
// viewport. Fields mirror `matchesMediaObject`; a throwing getter fails
// closed to a per-call unique value (no memo hit).
const MEDIA_OBJECT_FIELDS = Object.freeze([
  ['minWidth', 'min-width'],
  ['maxWidth', 'max-width'],
  ['minHeight', 'min-height'],
  ['maxHeight', 'max-height'],
  ['width', 'width'],
  ['height', 'height'],
  ['prefersReducedMotion', 'prefers-reduced-motion'],
  ['reducedMotion', 'reduced-motion'],
  ['pointer', 'pointer'],
  ['hover', 'hover'],
  ['anyPointer', 'any-pointer'],
  ['anyHover', 'any-hover'],
  ['aspectRatio', 'aspect-ratio'],
  ['minAspectRatio', 'min-aspect-ratio'],
  ['maxAspectRatio', 'max-aspect-ratio'],
]);

function mediaObjectFingerprint(media) {
  if (!media || typeof media !== 'object' || Array.isArray(media)) return '';
  try {
    let fp = '';
    for (let i = 0; i < MEDIA_OBJECT_FIELDS.length; i++) {
      const [camel, kebab] = MEDIA_OBJECT_FIELDS[i];
      const v = mediaFieldValue([media], camel, kebab);
      fp += `${v === undefined ? '' : typeof v}:${v === undefined ? '' : String(v)}\u0001`;
    }
    return fp;
  } catch {
    return `throw:${Math.random()}`;
  }
}

function matchMediaStringUncached(media, vp) {
  for (const group of media.split(',')) {
    if (matchMediaGroup(group, vp)) return true;
  }
  return false;
}

function matchesMediaResolved(media, vp, vpKey, stringMemo, objMemo) {
  if (media === null || media === undefined || media === '') return true;
  if (Array.isArray(media)) {
    for (let i = 0; i < media.length; i++) {
      if (matchesMediaResolved(media[i], vp, vpKey, stringMemo, objMemo)) return true;
    }
    return false;
  }
  if (typeof media === 'string') {
    if (stringMemo) {
      const key = `${vpKey}|${media}`;
      const hit = stringMemo.get(key);
      if (hit !== undefined) return hit;
      const result = matchMediaStringUncached(media, vp);
      if (stringMemo.size >= MEDIA_RESULT_MEMO_LIMIT) stringMemo.clear();
      stringMemo.set(key, result);
      return result;
    }
    return matchMediaStringUncached(media, vp);
  }
  if (typeof media === 'object') {
    if (objMemo) {
      const hit = objMemo.get(media);
      const fp = mediaObjectFingerprint(media);
      if (hit && hit.vpKey === vpKey && hit.fp === fp) return hit.result;
      const result = matchesMediaObject(media, vp);
      objMemo.set(media, { vpKey, fp, result });
      return result;
    }
    return matchesMediaObject(media, vp);
  }
  return false;
}

export function matchesMedia(media, viewport) {
  if (media === null || media === undefined || media === '') return true;
  const vp = normalizeViewport(viewport);
  return matchesMediaResolved(media, vp, viewportMediaKey(vp), standaloneMediaStringMemo, standaloneMediaObjMemo);
}

function matchesMediaObject(media, vp) {
  const numField = (camel, kebab) => {
    const v = mediaFieldValue([media], camel, kebab);
    return v === undefined ? undefined : Number(v);
  };
  const minWidth = numField('minWidth', 'min-width');
  if (minWidth !== undefined && !(vp.width >= minWidth)) return false;
  const maxWidth = numField('maxWidth', 'max-width');
  if (maxWidth !== undefined && !(vp.width <= maxWidth)) return false;
  const minHeight = numField('minHeight', 'min-height');
  if (minHeight !== undefined && !(vp.height >= minHeight)) return false;
  const maxHeight = numField('maxHeight', 'max-height');
  if (maxHeight !== undefined && !(vp.height <= maxHeight)) return false;
  const width = numField('width', 'width');
  if (width !== undefined && vp.width !== width) return false;
  const height = numField('height', 'height');
  if (height !== undefined && vp.height !== height) return false;
  const motionWanted = mediaFieldValue([media], 'prefersReducedMotion', 'prefers-reduced-motion');
  if (motionWanted === undefined) {
    const reduced = mediaFieldValue([media], 'reducedMotion', 'reduced-motion');
    if (reduced !== undefined
      && normalizeReducedMotionValue(reduced) !== vp.prefersReducedMotion) return false;
  } else if (normalizeReducedMotionValue(motionWanted) !== vp.prefersReducedMotion) return false;
  const pointer = mediaFieldValue([media], 'pointer', 'pointer');
  if (pointer !== undefined && normalizePointerValue(pointer) !== vp.pointer) return false;
  const hover = mediaFieldValue([media], 'hover', 'hover');
  if (hover !== undefined && normalizeHoverValue(hover) !== vp.hover) return false;
  const anyPointer = mediaFieldValue([media], 'anyPointer', 'any-pointer');
  if (anyPointer !== undefined && normalizePointerValue(anyPointer) !== vp.anyPointer) return false;
  const anyHover = mediaFieldValue([media], 'anyHover', 'any-hover');
  if (anyHover !== undefined && normalizeHoverValue(anyHover) !== vp.anyHover) return false;
  const exact = mediaFieldValue([media], 'aspectRatio', 'aspect-ratio');
  if (exact !== undefined) {
    const want = parseAspectRatioValue(exact);
    if (want === null || vp.aspectRatio === null || !aspectRatioEquals(vp.aspectRatio, want)) return false;
  }
  const minAspect = mediaFieldValue([media], 'minAspectRatio', 'min-aspect-ratio');
  if (minAspect !== undefined) {
    const want = parseAspectRatioValue(minAspect);
    if (want === null || vp.aspectRatio === null || !(vp.aspectRatio >= want)) return false;
  }
  const maxAspect = mediaFieldValue([media], 'maxAspectRatio', 'max-aspect-ratio');
  if (maxAspect !== undefined) {
    const want = parseAspectRatioValue(maxAspect);
    if (want === null || vp.aspectRatio === null || !(vp.aspectRatio <= want)) return false;
  }
  return true;
}

const MEDIA_BARE_RE = /^\(\s*(prefers-reduced-motion|pointer|hover|any-pointer|any-hover)\s*\)$/;
const MEDIA_PREFERRED_RE = /^\(\s*prefers-reduced-motion\s*:\s*(reduce|no-preference)\s*\)$/;
const MEDIA_POINTER_RE = /^\(\s*(pointer|any-pointer)\s*:\s*(coarse|fine|none)\s*\)$/;
const MEDIA_HOVER_RE = /^\(\s*(hover|any-hover)\s*:\s*(hover|none)\s*\)$/;
const MEDIA_ASPECT_RE = /^\(\s*(min-aspect-ratio|max-aspect-ratio|aspect-ratio)\s*:\s*([0-9]*\.?[0-9]+\s*(?:\/\s*[0-9]*\.?[0-9]+)?)\s*\)$/;
const MEDIA_DIMENSION_RE = /^\(\s*(min-width|max-width|min-height|max-height|width|height)\s*:\s*([0-9]*\.?[0-9]+)(px)?\s*\)$/;

const matchMediaGroupMemo = new Map();

function matchMediaGroup(group, vp) {
  const key = `${viewportMediaKey(vp)}|${group}`;
  const hit = matchMediaGroupMemo.get(key);
  if (hit !== undefined) return hit;
  const result = matchMediaGroupCompute(group, vp);
  if (matchMediaGroupMemo.size >= 4096) matchMediaGroupMemo.clear();
  matchMediaGroupMemo.set(key, result);
  return result;
}

function matchMediaGroupCompute(group, vp) {
  const trimmed = group.trim();
  if (!trimmed) return false;
  const parts = trimmed.split(/\s+and\s+/i);
  for (const part of parts) {
    const p = part.trim().toLowerCase();
    if (!p) return false;
    if (p === 'all' || p === 'screen' || p === 'only screen') continue;
    const bare = MEDIA_BARE_RE.exec(p);
    if (bare) {
      const feat = bare[1];
      if (feat === 'prefers-reduced-motion') {
        if (vp.prefersReducedMotion !== 'reduce') return false;
      } else if (feat === 'pointer') {
        if (vp.pointer === 'none') return false;
      } else if (feat === 'any-pointer') {
        if (vp.anyPointer === 'none') return false;
      } else if (feat === 'hover') {
        if (vp.hover === 'none') return false;
      } else if (feat === 'any-hover') {
        if (vp.anyHover === 'none') return false;
      }
      continue;
    }
    const motionValued = MEDIA_PREFERRED_RE.exec(p);
    if (motionValued) {
      if (vp.prefersReducedMotion !== motionValued[1]) return false;
      continue;
    }
    const pointerValued = MEDIA_POINTER_RE.exec(p);
    if (pointerValued) {
      const actual = pointerValued[1] === 'pointer' ? vp.pointer : vp.anyPointer;
      if (actual !== pointerValued[2]) return false;
      continue;
    }
    const hoverValued = MEDIA_HOVER_RE.exec(p);
    if (hoverValued) {
      const actual = hoverValued[1] === 'hover' ? vp.hover : vp.anyHover;
      if (actual !== hoverValued[2]) return false;
      continue;
    }
    const aspectValued = MEDIA_ASPECT_RE.exec(p);
    if (aspectValued) {
      const target = parseAspectRatioValue(aspectValued[2]);
      if (target === null || vp.aspectRatio === null) return false;
      if (aspectValued[1] === 'aspect-ratio') {
        if (!aspectRatioEquals(vp.aspectRatio, target)) return false;
      } else if (aspectValued[1] === 'min-aspect-ratio') {
        if (!(vp.aspectRatio >= target)) return false;
      } else if (!(vp.aspectRatio <= target)) return false;
      continue;
    }
    const m = MEDIA_DIMENSION_RE.exec(p);
    if (!m) return false;
    const value = parseFloat(m[2]);
    switch (m[1]) {
      case 'min-width':
        if (!(vp.width >= value)) return false;
        break;
      case 'max-width':
        if (!(vp.width <= value)) return false;
        break;
      case 'min-height':
        if (!(vp.height >= value)) return false;
        break;
      case 'max-height':
        if (!(vp.height <= value)) return false;
        break;
      case 'width':
        if (vp.width !== value) return false;
        break;
      case 'height':
        if (vp.height !== value) return false;
        break;
      default:
        return false;
    }
  }
  return true;
}

/**
 * Stable key describing a pseudoStates source for cache validity. Sources that
 * cannot be enumerated (functions, WeakMap) use a per-object unique id; callers
 * invalidate with DIRTY.PSEUDO_CLASS for those.
 * @param {*} pseudoStates
 * @returns {string}
 */
// M1046 r2 P2-1: state lists are encoded injectively so two different token
// assignments can never share a cache key. Tokens are length-prefixed
// (`len:token`) and parts are joined with \x01, so a token containing spaces
// or \x01 (e.g. one weird token 'active xx' from a function source) cannot
// alias the two-token assignment ['active','xx'], nor can tokens slide
// across part boundaries (`a\x01bzz` vs `a`+`bzz`). Real state names
// (hover/active/focus/…) take the fast path: every token already matches
// /^[a-z-]+$/, the encoding is a plain join, and equal lists still produce
// byte-identical keys.
const STATE_TOKEN_SAFE = /^[a-z-]+$/;

function encodeStateList(list) {
  if (!list || list.length === 0) return '';
  for (let i = 0; i < list.length; i++) {
    if (!STATE_TOKEN_SAFE.test(list[i])) {
      return list.map((t) => `${t.length}:${t}`).join('+');
    }
  }
  return list.join('+');
}

function pseudoStateListKeyJoin(list) {
  return encodeStateList(list);
}

// Single-tree pseudo-state source: when a resolve call does not supply an
// explicit `pseudoStates` source, state pseudo-classes read the live node's
// `_pseudo` Set directly (the only state store on air-vnode nodes). This is
// the one canonical source for runtime, layout, air-input and computed-style
// lookups on the shared VirtualDocument.
export function nodePseudoStatesOf(node) {
  if (node && typeof node === 'object') {
    const ps = node._pseudo;
    if (ps instanceof Set) return ps;
  }
  return null;
}

// M1046: sources whose full per-node contents cannot be enumerated into the
// contextKey fingerprint (function / WeakMap, plus Map / per-node plain object
// where a first-time entry for an absent node leaves no fingerprint trace).
// These rely on per-entry pseudoKey + depPseudoKey checks (and support explicit
// invalidatePseudoState); globally-enumerable sources (Set / Array / string /
// boolean-only object) are fully encoded by pseudoFingerprint into contextKey.
function pseudoUsesOpaqueIdentity(pseudoStates) {
  return typeof pseudoStates === 'function'
    || (typeof WeakMap !== 'undefined' && pseudoStates instanceof WeakMap)
    || pseudoStates instanceof Map
    || (pseudoStates !== null && typeof pseudoStates === 'object'
      && !(pseudoStates instanceof Set) && !Array.isArray(pseudoStates)
      && !(typeof WeakMap !== 'undefined' && pseudoStates instanceof WeakMap));
}

function pseudoFingerprint(pseudoStates) {
  if (pseudoStates === null || pseudoStates === undefined) return 'none';
  if (typeof pseudoStates === 'function') return `fn#${objectId(pseudoStates)}`;
  if (typeof pseudoStates === 'string') return `g:${pseudoStates.toLowerCase()}`;
  if (pseudoStates instanceof Set || Array.isArray(pseudoStates)) {
    return `g:${pseudoStateListKeyJoin(resolvePseudoStates(pseudoStates, null))}`;
  }
  if (pseudoStates instanceof Map) {
    const parts = [];
    for (const [k, v] of pseudoStates) {
      const key = k && typeof k === 'object' ? String(k.nodeId) : String(k);
      parts.push(`${key}=${pseudoStateListKeyJoin(resolvePseudoStates(v, null))}`);
    }
    parts.sort();
    return `m:${parts.join(',')}`;
  }
  if (typeof WeakMap !== 'undefined' && pseudoStates instanceof WeakMap) return `wm#${objectId(pseudoStates)}`;
  if (typeof pseudoStates === 'object') {
    const keys = Object.keys(pseudoStates);
    let booleanOnly = true;
    for (const k of keys) {
      if (typeof pseudoStates[k] !== 'boolean') {
        booleanOnly = false;
        break;
      }
    }
    if (booleanOnly) return `g:${pseudoStateListKeyJoin(resolvePseudoStates(pseudoStates, null))}`;
    keys.sort();
    return `o:${keys.map((k) => `${k}=${pseudoStateListKeyJoin(resolvePseudoStates(pseudoStates[k], null))}`).join(',')}`;
  }
  return 'none';
}

const objectIds = new WeakMap();
let nextObjectId = 1;
function objectId(obj) {
  let id = objectIds.get(obj);
  if (id === undefined) {
    id = nextObjectId;
    nextObjectId += 1;
    objectIds.set(obj, id);
  }
  return id;
}

const PROPERTY_ALIASES = Object.freeze({ 'word-wrap': 'overflow-wrap' });

const normalizedPropNameCache = new Map();
const NORMALIZED_PROP_NAME_CACHE_LIMIT = 512;

function normalizePropertyName(prop) {
  if (typeof prop === 'string') {
    const hit = normalizedPropNameCache.get(prop);
    if (hit !== undefined) return hit;
    const computed = normalizePropertyNameUncached(prop);
    if (normalizedPropNameCache.size >= NORMALIZED_PROP_NAME_CACHE_LIMIT) normalizedPropNameCache.clear();
    normalizedPropNameCache.set(prop, computed);
    return computed;
  }
  return normalizePropertyNameUncached(prop);
}

function normalizePropertyNameUncached(prop) {
  let p = String(prop).trim();
  if (!p) return '';
  if (p.startsWith('--')) return p;
  // Camel split only at real word boundaries (lower/digit -> upper, acronym -> word);
  // a dash per capital would mangle all-caps names like OPACITY into p-a-c-i-t-y.
  // Lowercase afterwards: CSS property names are ASCII case-insensitive.
  p = p.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2').toLowerCase();
  p = p.replace(/^-(webkit|moz|ms|o)-/, '').replace(/^(webkit|moz|ms|o)-/, '');
  return PROPERTY_ALIASES[p] || p;
}

function splitImportant(rawValue, important) {
  let value = rawValue === null || rawValue === undefined ? '' : String(rawValue).trim();
  let imp = important === true || important === 'important';
  const m = /^(.*?)\s*!\s*important\s*$/i.exec(value);
  if (m) {
    value = m[1].trim();
    imp = true;
  }
  return { value, important: imp };
}

function parseStyleText(text, push) {
  if (typeof text !== 'string') return;
  let depth = 0;
  let quote = null;
  let cur = '';
  const flush = () => {
    const entry = cur.trim();
    cur = '';
    if (!entry) return;
    let idx = -1;
    let d = 0;
    let q = null;
    for (let i = 0; i < entry.length; i++) {
      const ch = entry[i];
      if (q) {
        if (ch === q) q = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        q = ch;
        continue;
      }
      if (ch === '(') d += 1;
      else if (ch === ')') d = Math.max(0, d - 1);
      else if (ch === ':' && d === 0) {
        idx = i;
        break;
      }
    }
    if (idx <= 0) return;
    push(entry.slice(0, idx).trim(), entry.slice(idx + 1).trim());
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < text.length) {
        cur += text[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      cur += ch;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      cur += ch;
      continue;
    }
    if (ch === ';' && depth === 0) {
      flush();
      continue;
    }
    cur += ch;
  }
  flush();
}

function normalizeDeclarations(declarations) {
  const out = [];
  const push = (prop, rawValue, important) => {
    if (typeof prop !== 'string') return;
    const name = normalizePropertyName(prop);
    if (!name) return;
    const parsed = splitImportant(rawValue, important);
    if (!parsed.value) return;
    out.push({ prop: name, value: parsed.value, important: parsed.important });
  };
  if (declarations === null || declarations === undefined) return out;
  if (Array.isArray(declarations)) {
    for (const item of declarations) {
      if (Array.isArray(item)) push(item[0], item[1], item[2]);
      else if (item && typeof item === 'object') push(item.property ?? item.prop ?? item.name, item.value, item.important);
      else if (typeof item === 'string') parseStyleText(item, (p, v) => push(p, v, undefined));
    }
    return out;
  }
  if (typeof declarations === 'string') {
    parseStyleText(declarations, (p, v) => push(p, v, undefined));
    return out;
  }
  if (typeof declarations === 'object') {
    for (const key of Object.keys(declarations)) {
      const val = declarations[key];
      if (val && typeof val === 'object' && !Array.isArray(val)) push(key, val.value, val.important);
      else push(key, val, undefined);
    }
    return out;
  }
  throw new TypeError('declarations must be an object, array, or CSS text string');
}

const UA_DECLS_BY_TAG = (() => {
  const byTag = new Map();
  for (let ruleIndex = 0; ruleIndex < UA_DEFAULT_RULES.length; ruleIndex += 1) {
    const rule = UA_DEFAULT_RULES[ruleIndex];
    const declarations = normalizeDeclarations(rule.declarations);
    const tags = rule.selector.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
    for (const tag of tags) {
      let list = byTag.get(tag);
      if (!list) {
        list = [];
        byTag.set(tag, list);
      }
      for (let j = 0; j < declarations.length; j += 1) {
        const d = declarations[j];
        list.push(Object.freeze({
          prop: d.prop,
          value: d.value,
          important: d.important,
          inline: false,
          ua: true,
          specificity: [0, 0, 1],
          order: -1000000 + ruleIndex,
          index: j,
        }));
      }
    }
  }
  return byTag;
})();

const UA_HIDDEN_DECLS = Object.freeze(normalizeDeclarations(UA_HIDDEN_RULE.declarations).map((d) => Object.freeze({
  prop: d.prop,
  value: d.value,
  important: d.important,
  inline: false,
  ua: true,
  specificity: [0, 1, 0],
  order: -999999,
  index: 0,
})));

function collectUaDeclarations(node, out) {
  const tag = typeof node.tagName === 'string' ? node.tagName.toLowerCase() : '';
  if (!tag) return;
  // M811: UA `[hidden] { display: none; }` — attribute-keyed, UA origin
  // (below every author declaration) and attribute specificity, so author
  // `display` rules and inline styles override it (display: inherit reads
  // the parent computed display, initial reads the default block).
  if (getAttribute(node, 'hidden') !== null || node.hidden === true) {
    for (let i = 0; i < UA_HIDDEN_DECLS.length; i += 1) out.push(UA_HIDDEN_DECLS[i]);
  }
  const list = UA_DECLS_BY_TAG.get(tag);
  if (!list) return;
  for (let i = 0; i < list.length; i += 1) out.push(list[i]);
}

function collectInlineDeclarations(node, out) {
  const style = node ? node.style : null;
  if (!style) return;
  const raw = [];
  const addRaw = (prop, value, important) => {
    const name = normalizePropertyName(prop);
    if (!name) return;
    const parsed = splitImportant(value, important);
    if (!parsed.value) return;
    raw.push({ prop: name, value: parsed.value, important: parsed.important });
  };
  if (typeof style === 'string') {
    parseStyleText(style, (p, v) => addRaw(p, v, undefined));
  } else if (typeof style === 'object' && !Array.isArray(style)) {
    if (typeof style.cssText === 'string' && style.cssText) {
      parseStyleText(style.cssText, (p, v) => addRaw(p, v, undefined));
    }
    for (const key of Object.keys(style)) {
      if (key === 'cssText' || key === 'length') continue;
      const val = style[key];
      if (val === null || val === undefined || typeof val === 'function') continue;
      if (typeof val === 'object') {
        if (val.value !== undefined && val.value !== null) addRaw(key, val.value, val.important === true);
        continue;
      }
      addRaw(key, val, false);
    }
  }
  let index = 0;
  for (const d of raw) {
    if (d.prop.startsWith('--')) {
      out.push({ prop: d.prop, value: d.value, important: d.important, inline: true, specificity: [0, 0, 0], order: 0, index });
    } else {
      out.push({ prop: d.prop, value: d.value, important: d.important, inline: true, specificity: [0, 0, 0], order: 0, index });
    }
    index += 1;
  }
}

function compareDeclPriority(a, b) {
  const aUa = a.ua === true;
  const bUa = b.ua === true;
  if (aUa !== bUa) return aUa ? -1 : 1;
  if (a.important !== b.important) return a.important ? 1 : -1;
  if (a.inline !== b.inline) return a.inline ? 1 : -1;
  for (let i = 0; i < 3; i++) {
    if (a.specificity[i] !== b.specificity[i]) return a.specificity[i] - b.specificity[i];
  }
  if (a.order !== b.order) return a.order - b.order;
  return a.index - b.index;
}

function specComponent(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

// Immutable per-rule declaration templates reused across every node match for
// string selectors: a single-complex selector has one fixed specificity, so
// the cascade entry for each declaration is identical for every node. Rules
// authored as raw AST objects keep the per-match allocation path so caller
// mutation of a shared AST still feeds matchSelector's live specificity.
function buildSharedDecls(declarations, order, complex) {
  const s = complex && Array.isArray(complex.specificity) ? complex.specificity : null;
  const spec = s ? [specComponent(s[0]), specComponent(s[1]), specComponent(s[2])] : [0, 0, 0];
  const out = new Array(declarations.length);
  for (let j = 0; j < declarations.length; j++) {
    const d = declarations[j];
    out[j] = Object.freeze({
      prop: d.prop,
      value: d.value,
      important: d.important,
      inline: false,
      specificity: spec,
      order,
      index: j,
    });
  }
  return out;
}

// Custom-property maps are copy-on-write: once an entry is built its map is
// never mutated again, so JSON/var lookups can be cached by map identity.
const rawCustomJsonMemo = new WeakMap();

function rawCustomEntriesJson(rawCustom) {
  const cached = rawCustomJsonMemo.get(rawCustom);
  if (cached !== undefined) return cached;
  const entries = [];
  for (const [k, v] of rawCustom) entries.push([k, v]);
  if (entries.length > 1) entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const json = JSON.stringify(entries);
  rawCustomJsonMemo.set(rawCustom, json);
  return json;
}

const rawCustomVarsMemo = new WeakMap();

function resolveVarsFor(rawCustom, text, lookup) {
  let memo = rawCustomVarsMemo.get(rawCustom);
  if (memo === undefined) {
    memo = new Map();
    rawCustomVarsMemo.set(rawCustom, memo);
  }
  const hit = memo.get(text);
  if (hit !== undefined) return hit;
  const result = resolveVars(text, lookup);
  if (memo.size >= 512) memo.clear();
  memo.set(text, result);
  return result;
}

function buildLonghandMap(sortedWinners, lookup, rawCustom) {
  const longhands = new Map();
  const resetLonghands = new Set();
  for (let i = 0; i < sortedWinners.length; i++) {
    const d = sortedWinners[i];
    const prop = d.prop;
    let value = resolveVarsFor(rawCustom, d.value, lookup);
    if (value === null) continue;
    value = value.trim();
    if (!value) continue;
    let lower = null;
    const vlen = value.length;
    if (vlen === 7 || vlen === 5 || vlen === 6 || vlen === 12) lower = value.toLowerCase();
    if (lower === 'unset' || lower === 'revert' || lower === 'revert-layer') {
      lower = INHERITED_SET.has(prop) ? 'inherit' : 'initial';
    }
    const shorthand = isShorthand(prop);
    if (lower === 'initial') {
      if (shorthand) {
        for (const lp of shorthandLonghandList(prop)) {
          resetLonghands.add(lp);
          if (INHERITED_SET.has(lp)) longhands.set(lp, { value: 'initial', decl: d });
          else longhands.delete(lp);
        }
      } else {
        resetLonghands.add(prop);
        if (INHERITED_SET.has(prop)) longhands.set(prop, { value: 'initial', decl: d });
        else longhands.delete(prop);
      }
      continue;
    }
    if (lower === 'inherit') {
      if (shorthand) {
        for (const lp of shorthandLonghandList(prop)) longhands.set(lp, { value: 'inherit', decl: d });
      } else {
        longhands.set(prop, { value: 'inherit', decl: d });
      }
      continue;
    }
    if (shorthand) {
      const expanded = expandShorthand(prop, value);
      if (!expanded) continue;
      for (const lp of Object.keys(expanded)) longhands.set(lp, { value: expanded[lp], decl: d });
    } else {
      longhands.set(prop, { value, decl: d });
    }
  }
  return { longhands, resetLonghands };
}

// M479: whether a border shorthand value carries an explicit width token
// (`thin`/`medium`/`thick` or a length); mirrors values::expand_border's
// token grammar.
function borderShorthandHasExplicitWidth(value) {
  let tokens;
  try {
    tokens = splitValueTokens(String(value));
  } catch (_e) {
    return false;
  }
  if (!Array.isArray(tokens)) return false;
  for (const tok of tokens) {
    const low = String(tok).trim().toLowerCase();
    if (low === '') continue;
    if (BORDER_WIDTH_KEYWORDS[low] !== undefined) return true;
    const len = parseLengthMemo(low);
    if (len && len.unit !== 'auto' && len.unit !== 'none') return true;
  }
  return false;
}

// M479: CSS 2.1 computed border-width for one side — true when the side style
// is none/hidden and its width was not explicitly declared (longhand,
// border-width, or a border shorthand with an explicit width token).
function borderWidthNoneZeroed(effective, longhands, prop) {
  const side = prop.slice('border-'.length, -'-width'.length);
  const styleRaw = effective.get(`border-${side}-style`) !== undefined
    ? effective.get(`border-${side}-style`)
    : effective.get('border-style');
  const style = typeof styleRaw === 'string' ? styleRaw.trim().toLowerCase() : 'none';
  if (style !== 'none' && style !== 'hidden') return false;
  const info = longhands.get(prop);
  const decl = info && info.decl ? info.decl : null;
  if (!decl) return true;
  const declProp = decl.prop;
  if (declProp === prop || declProp === 'border-width') return false;
  if (declProp === 'border' || declProp === `border-${side}`) {
    return !borderShorthandHasExplicitWidth(decl.value);
  }
  return true;
}

function resolvePxValue(raw, parentFontSize, rootFontSize, viewport, percentBase) {
  const base = percentBase === undefined ? viewport.width : percentBase;
  if (typeof raw === 'string' && SAFE_AREA_ENV_CALL_RE.test(raw)) {
    return resolveEnvLengthPx(raw, parentFontSize, rootFontSize, viewport, base);
  }
  const len = parseLengthMemo(raw);
  if (!len) return null;
  if (len.unit === 'auto' || len.unit === 'none') return null;
  return resolveLength(len, {
    parentFontSize,
    rootFontSize,
    viewport,
    percentBase: base,
  });
}

function parseNumberOrPercent(raw, ctx) {
  const s = String(raw).trim();
  if (!s) return null;
  const lower = s.toLowerCase();
  if (lower.startsWith('calc(') || lower.startsWith('clamp(') || lower.startsWith('min(') || lower.startsWith('max(')) {
    const res = evaluateCalc(s, ctx || {});
    if (!res || res.unit !== 'number') return null;
    return Number.isFinite(res.value) ? res.value : null;
  }
  if (lower.endsWith('%')) {
    const n = parseFloat(lower.slice(0, -1));
    return Number.isFinite(n) ? n / 100 : null;
  }
  if (!NUMBER_RE.test(lower)) return null;
  const n = Number(lower);
  return Number.isFinite(n) ? n : null;
}

function resolveFontSize(raw, parentFontSize, rootFontSize, viewport) {
  const s = String(raw).trim().toLowerCase();
  if (!s) return null;
  if (FONT_SIZE_KEYWORDS[s] !== undefined) return FONT_SIZE_KEYWORDS[s];
  if (s === 'smaller') return parentFontSize * 0.8333333333;
  if (s === 'larger') return parentFontSize * 1.2;
  const len = parseLengthMemo(s);
  if (!len) return null;
  if (len.unit === 'auto' || len.unit === 'none') return null;
  const px = resolveLength(len, {
    parentFontSize,
    rootFontSize,
    viewport,
    percentBase: parentFontSize,
  });
  if (px === null || !Number.isFinite(px)) return null;
  return Math.max(0, px);
}

function resolveFontWeight(raw, parentWeight) {
  const s = String(raw).trim().toLowerCase();
  if (s === 'normal') return 400;
  if (s === 'bold') return 700;
  if (s === 'bolder') {
    if (parentWeight < 600) return 700;
    return 900;
  }
  if (s === 'lighter') {
    if (parentWeight > 500) return 400;
    return 300;
  }
  if (NUMBER_RE.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function resolveLineHeight(raw, fontSize, parentFontSize, rootFontSize, viewport) {
  const s = String(raw).trim().toLowerCase();
  if (!s) return null;
  if (s === 'normal') return fontSize * 1.2;
  if (NUMBER_RE.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? Math.max(0, n * fontSize) : null;
  }
  const len = parseLengthMemo(s);
  if (!len || len.unit === 'auto' || len.unit === 'none') return null;
  if (len.unit === 'calc') {
    const res = evaluateCalc(len.expression, { parentFontSize, rootFontSize, viewport, percentBase: fontSize });
    if (!res || !Number.isFinite(res.value)) return null;
    if (res.unit === 'number') return Math.max(0, res.value * fontSize);
    return Math.max(0, res.value);
  }
  const px = resolveLength(len, {
    parentFontSize,
    rootFontSize,
    viewport,
    percentBase: fontSize,
  });
  return px === null ? null : Math.max(0, px);
}

function firstDefined(effective, props) {
  for (const p of props) {
    if (effective.has(p)) return effective.get(p);
  }
  return undefined;
}

function parseAngleDegrees(raw) {
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|rad|grad|turn)$/i.exec(String(raw).trim());
  if (!m) return null;
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return null;
  switch (m[2].toLowerCase()) {
    case 'deg': return value;
    case 'rad': return (value * 180) / Math.PI;
    case 'grad': return value * 0.9;
    case 'turn': return value * 360;
    default: return null;
  }
}

function parseTransformLength(raw, parentFontSize, rootFontSize, viewport, percentBase) {
  const s = String(raw).trim();
  if (s === '0') return 0;
  const len = parseLengthMemo(s);
  if (!len || len.unit === 'auto' || len.unit === 'none') return null;
  return resolveLength(len, { parentFontSize, rootFontSize, viewport, percentBase });
}

// True when a % term sits inside a min()/max()/clamp() branch (including
// nested spreads), where the result is not affine in the percent base.
function mathHasPercentUnderBranchDecision(expression) {
  if (typeof expression !== 'string') return false;
  const stack = [];
  for (let i = 0; i < expression.length; i += 1) {
    const ch = expression[i];
    if (ch === '(') {
      let start = i - 1;
      while (start >= 0 && /[A-Za-z0-9_-]/.test(expression[start])) start -= 1;
      const name = expression.slice(start + 1, i).toLowerCase();
      const inside = stack.length > 0 && stack[stack.length - 1];
      stack.push(inside || name === 'min' || name === 'max' || name === 'clamp');
    } else if (ch === ')') {
      stack.pop();
    } else if (ch === '%' && stack.length > 0 && stack[stack.length - 1]) {
      return true;
    }
  }
  return false;
}

// M922: percentage lengths inside translate functions reference the
// element's OWN border-box size (CSS Transforms L1 §5.2), which is unknown
// at style-resolve time. A translate length is therefore split into an
// absolute px part (every non-% term, evaluated now) and a percentage
// coefficient part (`pct`, in percent units: px = abs + pct/100 * box).
// `calc()`/`clamp()`/`min()`/`max()` expressions are affine in the percent
// base only when no % term sits under a division or a min/max/clamp branch
// decision, so the coefficient is recovered by evaluating the expression
// twice (percentBase 0 and 100) and requiring linearity at a third probe
// (percentBase 37): a nonlinear result yields null parts (treated as an
// invalid transform, exactly like an unparsable length today). Plain `%`
// tokens resolve algebraically the same way (abs 0, pct = the number).
function parseTransformTranslateParts(raw, parentFontSize, rootFontSize, viewport) {
  const s = String(raw).trim();
  if (s === '0') return { abs: 0, pct: 0 };
  const len = parseLengthMemo(s);
  if (!len || len.unit === 'auto' || len.unit === 'none') return null;
  if (len.unit === 'calc' && mathHasPercentUnderBranchDecision(len.expression)) return null;
  const at = (percentBase) => resolveLength(len, { parentFontSize, rootFontSize, viewport, percentBase });
  const v0 = at(0);
  if (v0 === null || !Number.isFinite(v0)) return null;
  const v100 = at(100);
  if (v100 === null || !Number.isFinite(v100)) return null;
  const pct = v100 - v0;
  const v37 = at(37);
  if (v37 === null || !Number.isFinite(v37)) return null;
  if (Math.abs(v37 - (v0 + (pct * 37) / 100)) > 1e-6 * (1 + Math.abs(v37))) return null;
  return { abs: v0, pct };
}

// M922: resolve a `{ matrix, pctW, pctH }` record (or a plain 6-number
// matrix, optionally carrying non-enumerable `pctW`/`pctH` coefficient
// vectors) against a concrete border-box size. The translation column of
// `matrix` holds only the absolute px parts; the percentage parts enter
// through the same column weighted by the linear prefix preceding each
// translate function, pre-accumulated by parseTransform into `pctW`
// (coefficient vector per unit box width) and `pctH` (per unit box
// height), both in percent units: tx += (pctW[0]*W + pctH[0]*H)/100,
// ty += (pctW[1]*W + pctH[1]*H)/100. A legacy `{ pctX, pctY }` pair is
// accepted as pctW=[pctX,0], pctH=[0,pctY]. Non-finite box sizes and
// coefficients count as 0, mirroring air-input's percent fallback.
export function resolveTransformPercentMatrix(record, boxWidth, boxHeight) {
  if (!record || typeof record !== 'object') return null;
  let matrix = null;
  let wx = 0;
  let wy = 0;
  let hx = 0;
  let hy = 0;
  const pair = (value) => {
    if (!value || typeof value !== 'object') return null;
    const a = Number(value[0]);
    const b = Number(value[1]);
    return Number.isFinite(a) && Number.isFinite(b) ? [a, b] : null;
  };
  try {
    if (Array.isArray(record) || ArrayBuffer.isView(record)) {
      if (record.length !== 6) return null;
      matrix = record;
    } else {
      matrix = record.matrix;
    }
    const pw = pair(record.pctW);
    const ph = pair(record.pctH);
    if (pw) { wx = pw[0]; wy = pw[1]; }
    if (ph) { hx = ph[0]; hy = ph[1]; }
    if (!pw && typeof record.pctX === 'number' && Number.isFinite(record.pctX)) wx = record.pctX;
    if (!ph && typeof record.pctY === 'number' && Number.isFinite(record.pctY)) hy = record.pctY;
  } catch (_recordError) {
    return null;
  }
  if (!matrix || matrix.length !== 6) return null;
  const out = new Array(6);
  for (let i = 0; i < 6; i += 1) {
    const v = Number(matrix[i]);
    if (!Number.isFinite(v)) return null;
    out[i] = v;
  }
  const w = Number.isFinite(Number(boxWidth)) ? Number(boxWidth) : 0;
  const h = Number.isFinite(Number(boxHeight)) ? Number(boxHeight) : 0;
  out[4] += (wx * w + hx * h) / 100;
  out[5] += (wy * w + hy * h) / 100;
  return cleanMatrix(out);
}

function parseScaleFactor(raw, ctx) {
  const s = String(raw).trim();
  if (s.endsWith('%')) {
    const n = parseFloat(s.slice(0, -1));
    return Number.isFinite(n) ? n / 100 : null;
  }
  if (TRANSFORM_NUMBER_RE.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  if (s.toLowerCase().startsWith('calc(') || s.toLowerCase().startsWith('clamp(')
    || s.toLowerCase().startsWith('min(') || s.toLowerCase().startsWith('max(')) {
    const res = evaluateCalc(s, ctx || {});
    if (!res || res.unit !== 'number') return null;
    return Number.isFinite(res.value) ? res.value : null;
  }
  return null;
}

function parseTransformAngle(raw, ctx) {
  const deg = parseAngleDegrees(raw);
  if (deg !== null) return deg;
  const s = String(raw).trim();
  if (s.toLowerCase().startsWith('calc(') || s.toLowerCase().startsWith('clamp(')
    || s.toLowerCase().startsWith('min(') || s.toLowerCase().startsWith('max(')) {
    const res = evaluateCalc(s, ctx || {});
    if (!res || res.unit !== 'number') return null;
    return Number.isFinite(res.value) ? res.value : null;
  }
  return null;
}

function parseTransformNumber(raw, ctx) {
  const parsed = parseScaleFactor(raw, ctx);
  if (parsed !== null) return parsed;
  const s = String(raw).trim();
  if (s.endsWith('%')) {
    const n = parseFloat(s.slice(0, -1));
    return Number.isFinite(n) ? n / 100 : null;
  }
  return null;
}

function identityMatrix() {
  return [1, 0, 0, 1, 0, 0];
}

/**
 * Multiply two 2D affine matrices `[a, b, c, d, tx, ty]` (m1 applied after m2).
 * @param {number[]} m1
 * @param {number[]} m2
 * @returns {number[]}
 */
export function multiplyMatrices(m1, m2) {
  const a = m1[0] * m2[0] + m1[2] * m2[1];
  const b = m1[1] * m2[0] + m1[3] * m2[1];
  const c = m1[0] * m2[2] + m1[2] * m2[3];
  const d = m1[1] * m2[2] + m1[3] * m2[3];
  const tx = m1[0] * m2[4] + m1[2] * m2[5] + m1[4];
  const ty = m1[1] * m2[4] + m1[3] * m2[5] + m1[5];
  return [a, b, c, d, tx, ty];
}

function cleanMatrix(m) {
  return m.map((v) => {
    if (Math.abs(v) < 1e-12) return 0;
    return v;
  });
}

/**
 * Parse a CSS `transform-origin` value into a normalized `{ x, y, z }`
 * record of verbatim length tokens (`z` is null when no third value is
 * present). Keywords map to percentages (`left`/`top` -> `0%`,
 * `center` -> `50%`, `right`/`bottom` -> `100%`); a lone horizontal keyword
 * or length centers the y axis, a lone `top`/`bottom` centers the x axis.
 * Length tokens accept px/em/rem/%/vw/vh and `calc()`/`clamp()`/`min()`/
 * `max()` expressions containing only those units (a bare number must be
 * `0`). More than three tokens, conflicting same-axis keywords, angle
 * tokens and unknown keywords return null. Callers resolve the tokens
 * against a concrete box (see air-input `resolveTransformOrigin`).
 *
 * @param {string} text
 * @returns {{x:string, y:string, z:string|null}|null}
 */
export function parseTransformOrigin(text) {
  if (typeof text !== 'string') return null;
  const s = text.trim();
  if (!s) return null;
  const tokens = splitValueTokens(s);
  if (tokens.length === 0 || tokens.length > 3) return null;
  const keywordAxis = (tok) => {
    const low = tok.toLowerCase();
    if (low === 'left' || low === 'right') return 'x';
    if (low === 'top' || low === 'bottom') return 'y';
    return null;
  };
  const keywordValue = (tok) => {
    const low = tok.toLowerCase();
    if (low === 'left' || low === 'top') return '0%';
    if (low === 'center') return '50%';
    if (low === 'right' || low === 'bottom') return '100%';
    return null;
  };
  const hasSpacedCalcOps = (tok) => {
    let depth = 0;
    for (let i = 0; i < tok.length; i += 1) {
      const ch = tok[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      else if (depth >= 1 && (ch === '+' || ch === '-')) {
        let prevIdx = i - 1;
        while (prevIdx >= 0 && /\s/.test(tok[prevIdx])) prevIdx -= 1;
        if (prevIdx < 0) continue;
        const prevChar = tok[prevIdx];
        if (prevChar === '(' || prevChar === ',' || prevChar === '+' || prevChar === '-' || prevChar === '*' || prevChar === '/') continue;
        if ((prevChar === 'e' || prevChar === 'E') && prevIdx >= 1 && /[0-9.]/.test(tok[prevIdx - 1])) continue;
        if (!/\s/.test(tok[i - 1] || '') || !/\s/.test(tok[i + 1] || '')) return false;
      }
    }
    return true;
  };
  const isLengthToken = (tok) => {
    const len = parseLengthMemo(tok);
    if (!len) return false;
    if (len.unit === 'px' || len.unit === 'em' || len.unit === 'rem' || len.unit === '%' || len.unit === 'vw' || len.unit === 'vh') return true;
    if (len.unit === 'calc') return hasSpacedCalcOps(tok) && checkMathExpressionValid(len.expression);
    return false;
  };
  const classify = (tok) => {
    const kw = keywordValue(tok);
    if (kw !== null) return { kind: 'keyword', axis: keywordAxis(tok), value: kw };
    if (isLengthToken(tok)) return { kind: 'length', axis: null, value: tok };
    return null;
  };
  const parsed = tokens.map(classify);
  if (parsed.some((p) => p === null)) return null;
  let x = null;
  let y = null;
  let z = null;
  if (tokens.length === 1) {
    const only = parsed[0];
    if (only.kind === 'keyword' && only.axis === 'y') {
      x = '50%';
      y = only.value;
    } else if (only.kind === 'keyword') {
      x = only.value;
      y = '50%';
    } else {
      x = only.value;
      y = '50%';
    }
  } else {
    const positional = parsed.slice(0, 2);
    const firstAxis = positional[0].axis;
    const secondAxis = positional[1].axis;
    if (firstAxis === 'y' && secondAxis !== 'y') {
      y = positional[0].value;
      x = positional[1].value;
    } else if (secondAxis === 'x' && firstAxis !== 'x') {
      x = positional[1].value;
      y = positional[0].value;
    } else {
      const axes = positional.map((p) => p.axis);
      if (axes[0] && axes[1] && axes[0] === axes[1]) return null;
      if (axes[0] === 'y' || axes[1] === 'x') return null;
      x = positional[0].value;
      y = positional[1].value;
    }
    if (tokens.length === 3) {
      if (parsed[2].kind !== 'length') return null;
      z = parsed[2].value;
    }
  }
  return { x, y, z };
}

function checkMathExpressionValid(expression) {
  const res = evaluateCalc(expression, {
    parentFontSize: 0,
    rootFontSize: 0,
    viewport: { width: 0, height: 0 },
    percentBase: 0,
  });
  return !!(res && Number.isFinite(res.value));
}

/**
 * Parse a CSS transform list into a 2D affine matrix `[a, b, c, d, tx, ty]`.
 * Supports translate/translateX/translateY, scale/scaleX/scaleY, rotate,
 * skew/skewX/skewY, matrix, plus the exact 2D projections translateZ
 * (identity), scaleZ (identity) and rotateZ (== rotate). 3D functions are
 * accepted only when their exact 2D projection is representable: rotateX/
 * rotateY/rotate3d at 0deg (or full turns), rotate3d about Z (== rotate),
 * translate3d/scale3d by their x/y components, matrix3d whose off-plane
 * terms vanish (column-major, bottom row `[0,0,0,1]`). `perspective()`
 * anywhere in the list and every other true-3D value return null because
 * the frozen 2D matrix shape cannot represent them. `calc()`/`clamp()`/
 * `min()`/`max()` arguments evaluating to unitless numbers are accepted for
 * scale/matrix factors and to unitless degrees for rotate/skew angles
 * (angle-unit calc results such as `calc(45deg)` stay null because the
 * shared calc evaluator has no angle unit). Returns null for
 * `none` or malformed input.
 *
 * Percentage translates (M922): per CSS Transforms L1 §5.2 a percentage in
 * translate/translateX/translateY/translate3d resolves against the
 * element's OWN border-box width/height — a size style resolution cannot
 * know. When the list contains a %-bearing translate length, this function
 * returns a record `{ matrix, pctW, pctH }` instead of a bare matrix:
 * `matrix` carries the fully composed list with every percentage term
 * zeroed (its translation column holds only the absolute px parts), and
 * `pctW`/`pctH` are the translation-column coefficient vectors (percent
 * units) that each percentage translate contributes after the linear
 * prefix preceding it in the list (a `scale(2)` before `translateX(50%)`
 * makes the term contribute [100, 0] — exactly as if the percentage had
 * been resolved to px before composition). `resolveTransformPercentMatrix(
 * record, boxW, boxH)` folds a record (or a plain matrix carrying
 * non-enumerable `pctW`/`pctH`, see below) back into a plain 6-number
 * matrix once the border box is known. Lists without `%` translates keep
 * returning a plain 6-number matrix with non-enumerable zero `pctW`/`pctH`
 * vectors attached, so `Array.isArray` stays true, iteration and
 * serialization see exactly six numbers, and record readers can treat
 * every result uniformly. `matrix()`/`matrix3d()` parameters are unitless
 * numbers per spec — a `%` there is a scale factor (handled by the number
 * parser), never a translate length.
 *
 * @param {string} text
 * @param {{parentFontSize?:number, rootFontSize?:number, viewport?:{width:number,height:number}}} [ctx]
 * @returns {number[]|{matrix:number[], pctW:number[], pctH:number[]}|null}
 */
export function parseTransform(text, ctx = {}) {
  if (typeof text !== 'string') return null;
  const s = text.trim();
  if (!s) return null;
  if (s.toLowerCase() === 'none') return null;
  const viewport = ctx.viewport || { width: 0, height: 0 };
  const parentFontSize = ctx.parentFontSize === undefined ? 16 : ctx.parentFontSize;
  const rootFontSize = ctx.rootFontSize === undefined ? 16 : ctx.rootFontSize;
  const mathCtx = { parentFontSize, rootFontSize, viewport };
  let combined = identityMatrix();
  // M922: translation-column coefficient vectors (percent units) for the
  // %-bearing translate terms, accumulated against the linear prefix
  // composed so far (i.e. the `combined` matrix before this function).
  let pctW = [0, 0];
  let pctH = [0, 0];
  let hasPercent = false;
  let pos = 0;
  let consumed = 0;
  while (pos < s.length) {
    while (pos < s.length && /[\s,]/.test(s[pos])) pos += 1;
    if (pos >= s.length) break;
    const nameMatch = /^([a-zA-Z][a-zA-Z0-9]*)\(/.exec(s.slice(pos));
    if (!nameMatch) return null;
    const fn = nameMatch[1].toLowerCase();
    const open = pos + nameMatch[0].length;
    let depth = 1;
    let i = open;
    while (i < s.length && depth > 0) {
      if (s[i] === '(') depth += 1;
      else if (s[i] === ')') depth -= 1;
      i += 1;
    }
    if (depth !== 0) return null;
    const argsRaw = s.slice(open, i - 1);
    pos = i;
    consumed += 1;
    const args = splitTopLevel(argsRaw, ',').map((a) => a.trim()).filter((a) => a !== '');
    let m;
    if (fn === 'translate' || fn === 'translatex' || fn === 'translatey' || fn === 'translatez' || fn === 'translate3d') {
      if (fn === 'translate') {
        if (args.length < 1 || args.length > 2) return null;
      } else if (fn === 'translate3d') {
        if (args.length !== 3) return null;
      } else if (args.length !== 1) return null;
      if (fn === 'translatez') {
        if (parseTransformLength(args[0], parentFontSize, rootFontSize, viewport, viewport.width) === null) return null;
        m = identityMatrix();
      } else if (fn === 'translate3d') {
        if (parseTransformLength(args[2], parentFontSize, rootFontSize, viewport, viewport.width) === null) return null;
        const txParts = parseTransformTranslateParts(args[0], parentFontSize, rootFontSize, viewport);
        const tyParts = parseTransformTranslateParts(args[1], parentFontSize, rootFontSize, viewport);
        if (txParts === null || tyParts === null) return null;
        m = [1, 0, 0, 1, txParts.abs, tyParts.abs];
        if (txParts.pct !== 0 || tyParts.pct !== 0) {
          hasPercent = true;
          // The composed translation contribution is A_prefix * t_pct,
          // where t_pct = (pctX% * boxW, pctY% * boxH) / 100.
          pctW[0] += combined[0] * txParts.pct;
          pctW[1] += combined[1] * txParts.pct;
          pctH[0] += combined[2] * tyParts.pct;
          pctH[1] += combined[3] * tyParts.pct;
        }
      } else {
        const txRaw = fn === 'translatey' ? '0' : args[0];
        // M712: translateY's single argument is the Y length; the old
        // `args.length > 1 ? args[1] : '0'` always yielded '0', silently
        // dropping e.g. .title-slash `translateY(.05em)`.
        const tyRaw = fn === 'translatey' ? args[0] : (fn === 'translatex' ? '0' : (args.length > 1 ? args[1] : '0'));
        const txParts = parseTransformTranslateParts(txRaw, parentFontSize, rootFontSize, viewport);
        const tyParts = parseTransformTranslateParts(tyRaw, parentFontSize, rootFontSize, viewport);
        if (txParts === null || tyParts === null) return null;
        m = [1, 0, 0, 1, txParts.abs, tyParts.abs];
        if (txParts.pct !== 0 || tyParts.pct !== 0) {
          hasPercent = true;
          pctW[0] += combined[0] * txParts.pct;
          pctW[1] += combined[1] * txParts.pct;
          pctH[0] += combined[2] * tyParts.pct;
          pctH[1] += combined[3] * tyParts.pct;
        }
      }
    } else if (fn === 'scale' || fn === 'scalex' || fn === 'scaley' || fn === 'scalez' || fn === 'scale3d') {
      if (fn === 'scale') {
        if (args.length < 1 || args.length > 2) return null;
      } else if (fn === 'scale3d') {
        if (args.length !== 3) return null;
      } else if (args.length !== 1) return null;
      if (fn === 'scalez') {
        if (parseScaleFactor(args[0], mathCtx) === null && parseTransformNumber(args[0], mathCtx) === null) return null;
        m = identityMatrix();
      } else if (fn === 'scale3d') {
        const sx = parseTransformNumber(args[0], mathCtx);
        const sy = parseTransformNumber(args[1], mathCtx);
        if (sx === null || sy === null || parseTransformNumber(args[2], mathCtx) === null) return null;
        m = [sx, 0, 0, sy, 0, 0];
      } else {
        const sx = parseTransformNumber(fn === 'scaley' ? '1' : args[0], mathCtx);
        const sy = parseTransformNumber(fn === 'scalex' ? '1' : (args.length > 1 ? args[1] : args[0]), mathCtx);
        if (sx === null || sy === null) return null;
        m = [sx, 0, 0, sy, 0, 0];
      }
    } else if (fn === 'rotate' || fn === 'rotatez' || fn === 'rotatex' || fn === 'rotatey' || fn === 'rotate3d') {
      if (fn === 'rotate3d') {
        if (args.length !== 4) return null;
        const axis = args.slice(0, 3).map((a) => parseTransformNumber(a, mathCtx));
        if (axis.some((n) => n === null || !Number.isFinite(n))) return null;
        const deg = parseTransformAngle(args[3], mathCtx);
        if (deg === null) return null;
        const isFullTurn = Math.abs(deg % 360) < 1e-9;
        if (axis[0] === 0 && axis[1] === 0 && axis[2] !== 0) {
          const rad = ((deg * Math.sign(axis[2])) * Math.PI) / 180;
          const cos = Math.cos(rad);
          const sin = Math.sin(rad);
          m = [cos, sin, -sin, cos, 0, 0];
        } else if (isFullTurn) {
          m = identityMatrix();
        } else {
          return null;
        }
      } else {
        if (args.length !== 1) return null;
        const deg = parseTransformAngle(args[0], mathCtx);
        if (deg === null) return null;
        if (fn === 'rotatex' || fn === 'rotatey') {
          if (Math.abs(deg % 360) >= 1e-9) return null;
          m = identityMatrix();
        } else {
          const rad = (deg * Math.PI) / 180;
          const cos = Math.cos(rad);
          const sin = Math.sin(rad);
          m = [cos, sin, -sin, cos, 0, 0];
        }
      }
    } else if (fn === 'matrix3d') {
      if (args.length !== 16) return null;
      const nums = args.map((a) => parseTransformNumber(a, mathCtx));
      if (nums.some((n) => n === null || !Number.isFinite(n))) return null;
      if (nums[2] !== 0 || nums[6] !== 0 || nums[8] !== 0 || nums[9] !== 0
        || nums[10] !== 1 || nums[11] !== 0 || nums[14] !== 0 || nums[15] !== 1
        || nums[3] !== 0 || nums[7] !== 0) return null;
      m = [nums[0], nums[1], nums[4], nums[5], nums[12], nums[13]];
    } else if (fn === 'skew' || fn === 'skewx' || fn === 'skewy') {
      if (fn === 'skew') {
        if (args.length < 1 || args.length > 2) return null;
      } else if (args.length !== 1) return null;
      const ax = fn === 'skewy' ? 0 : parseTransformAngle(args[0], mathCtx);
      const ay = fn === 'skewx' ? 0 : parseTransformAngle(args.length > 1 ? args[1] : '0deg', mathCtx);
      if (ax === null || ay === null) return null;
      m = [1, Math.tan((ay * Math.PI) / 180), Math.tan((ax * Math.PI) / 180), 1, 0, 0];
    } else if (fn === 'matrix') {
      if (args.length !== 6) return null;
      const nums = args.map((a) => parseTransformNumber(a, mathCtx));
      if (nums.some((n) => n === null || !Number.isFinite(n))) return null;
      m = nums;
    } else {
      return null;
    }
    combined = multiplyMatrices(combined, m);
  }
  if (consumed === 0) return null;
  const cleaned = cleanMatrix(combined);
  const cleanVec = (v) => v.map((n) => (Math.abs(n) < 1e-12 ? 0 : n));
  pctW = cleanVec(pctW);
  pctH = cleanVec(pctH);
  if (hasPercent) {
    return { matrix: cleaned, pctW, pctH };
  }
  // M922: keep the uniform record surface on the plain-matrix path without
  // disturbing array consumers — non-enumerable zero vectors ride along;
  // length, indexing, iteration, spread and JSON see a plain 6-matrix.
  Object.defineProperties(cleaned, {
    pctW: { value: pctW, enumerable: false },
    pctH: { value: pctH, enumerable: false },
  });
  return cleaned;
}

function createSideTables() {
  return {
    shadows: [],
    transforms: [],
    gradients: [],
    images: [],
    fontFamilies: [],
    backgroundLayers: [],
    keys: {
      shadows: new Map(),
      transforms: new Map(),
      gradients: new Map(),
      images: new Map(),
      fontFamilies: new Map(),
      backgroundLayers: new Map(),
    },
  };
}

function internIn(table, bucket, key, value) {
  const keyMap = table.keys[bucket];
  if (keyMap.has(key)) return keyMap.get(key);
  const handle = table[bucket].length;
  table[bucket].push(value);
  keyMap.set(key, handle);
  return handle;
}

// M922: intern a parseTransform result. Plain matrices intern exactly as
// before (slice copy, 6-number key). A `{ matrix, pctW, pctH }` record (a
// %-bearing translate list) interns as that record shape under a
// `pct:`-prefixed key that also encodes both coefficient vectors, so
// distinct percentage parts never collide with a plain matrix or with
// each other. Consumers that read a bare 6-matrix keep working: they see
// the absolute-parts matrix and resolve percentages themselves via
// resolveTransformPercentMatrix when a border box is available.
function internTransform(table, parsed) {
  if (Array.isArray(parsed)) {
    const key = parsed.map((v) => v.toFixed(6)).join(',');
    return internIn(table, 'transforms', key, parsed.slice());
  }
  const matrix = parsed.matrix;
  const pctW = parsed.pctW;
  const pctH = parsed.pctH;
  const fmt = (v) => (Array.isArray(v) ? v.map((n) => Number(n).toFixed(6)).join('/') : 'x');
  const key = `pct:${matrix.map((v) => v.toFixed(6)).join(',')}|${fmt(pctW)}|${fmt(pctH)}`;
  return internIn(table, 'transforms', key, {
    matrix: matrix.slice(),
    pctW: pctW.slice(),
    pctH: pctH.slice(),
  });
}

function internShadow(table, group) {
  const key = JSON.stringify(group);
  const handle = table.keys.shadows.get(key);
  if (handle !== undefined) return handle;
  // Deep-copy on intern so the cached side-table record never aliases layer
  // objects held by a resolve entry (which the box-extras/accessor emit path
  // copies from); consumer mutation of any emitted record stays isolated.
  const stored = {
    boxShadow: (group.boxShadow || []).map((layer) => (
      layer && typeof layer === 'object'
        ? { ...layer, color: layer.color && typeof layer.color === 'object' ? { ...layer.color } : layer.color }
        : layer
    )),
    textShadow: (group.textShadow || []).map((layer) => (
      layer && typeof layer === 'object'
        ? { ...layer, color: layer.color && typeof layer.color === 'object' ? { ...layer.color } : layer.color }
        : layer
    )),
  };
  return internIn(table, 'shadows', key, stored);
}

function internGradient(table, gradient) {
  const key = JSON.stringify(gradient);
  return internIn(table, 'gradients', key, gradient);
}

function internImage(table, url) {
  return internIn(table, 'images', url, url);
}

function internFontFamily(table, family) {
  return internIn(table, 'fontFamilies', family, family);
}

function internBackgroundLayers(table, layers) {
  return internIn(table, 'backgroundLayers', JSON.stringify(layers), layers);
}

function sideTablesView(table) {
  return {
    shadows: table.shadows,
    transforms: table.transforms,
    gradients: table.gradients,
    images: table.images,
    fontFamilies: table.fontFamilies,
    backgroundLayers: table.backgroundLayers,
  };
}

const GRID_EXTRA_LONGHANDS = new Set(['justify-items', 'align-items', 'align-self', 'justify-self']);
const GRID_TRACK_PROPS = new Set([
  'grid-template-columns',
  'grid-template-rows',
  'grid-auto-rows',
  'grid-auto-columns',
]);
const GRID_LINE_PROPS = new Set([
  'grid-column-start',
  'grid-column-end',
  'grid-row-start',
  'grid-row-end',
]);
const GRID_AUTO_FLOW_PROPS = new Set(['grid-auto-flow']);
const BOX_EXTRAS_PROPS = Object.freeze([
  'object-fit',
  'object-position',
  'clip-path',
  'background-clip',
  'text-fill-color',
  'filter',
  'backdrop-filter',
  'font-variant-numeric',
  'font-style',
  'white-space',
  'word-break',
  'overflow-wrap',
  'box-shadow',
  'text-shadow',
  'animation',
  'transition',
  'transform-origin',
  ...ANIMATION_LONGHAND_PROPS,
  ...TRANSITION_LONGHAND_PROPS,
]);
const ANIMATION_LONGHAND_SET = new Set(ANIMATION_LONGHAND_PROPS);
const TRANSITION_LONGHAND_SET = new Set(TRANSITION_LONGHAND_PROPS);
const OBJECT_FIT_KEYWORDS = new Set(['fill', 'contain', 'cover', 'none', 'scale-down']);
const BACKGROUND_CLIP_KEYWORDS = new Set(['border-box', 'padding-box', 'content-box', 'text']);
const FLEX_CASCADE_PROPS = Object.freeze(['flex-basis', 'flex']);
const MARGIN_LONGHANDS = Object.freeze(['margin-top', 'margin-right', 'margin-bottom', 'margin-left']);
const MARGIN_LONGHAND_SET = new Set(MARGIN_LONGHANDS);
const NO_MARGIN_AUTO = Object.freeze({ top: false, right: false, bottom: false, left: false });
const EMPTY_DECL_MAP = new Map();

const COUNTER_PROPS = Object.freeze(['counter-reset', 'counter-set', 'counter-increment']);
const COUNTER_PROP_SET = new Set(COUNTER_PROPS);
const COUNTER_STYLES = new Set([
  'decimal', 'decimal-leading-zero', 'lower-roman', 'upper-roman',
  'lower-latin', 'upper-latin', 'lower-alpha', 'upper-alpha',
]);
const SIDE_TABLE_CASCADE_PROPS = new Set([
  ...MARGIN_LONGHANDS,
  'margin',
  'content',
  ...COUNTER_PROPS,
  'background-clip',
  ...GRID_TRACK_PROPS,
  ...GRID_LINE_PROPS,
  ...GRID_AUTO_FLOW_PROPS,
  'column-gap',
  'row-gap',
  'grid-column',
  'grid-row',
  'grid-area',
  'grid-template',
  'place-items',
  'place-self',
  'gap',
  'grid-gap',
  'text-stroke',
  'text-stroke-width',
  'text-stroke-color',
  ...BOX_EXTRAS_PROPS,
  ...FLEX_CASCADE_PROPS,
  ...TABLE_STYLE_PROPS,
  'mix-blend-mode',
  'isolation',
  'text-decoration',
]);

function isSideTableCascadeProp(prop) {
  return SIDE_TABLE_CASCADE_PROPS.has(prop) || GRID_EXTRA_LONGHANDS.has(prop);
}

const MARGIN_LENGTH_UNITS = new Set([
  'px', 'em', 'rem', '%', 'vw', 'vh',
  'in', 'cm', 'mm', 'q', 'pt', 'pc',
  'ch', 'ex', 'cap', 'ic', 'lh', 'rlh',
  'vi', 'vb', 'vmin', 'vmax',
  'svw', 'svh', 'lvw', 'lvh', 'dvw', 'dvh',
]);
const MARGIN_LENGTH_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))([a-zA-Z%]*)$/;

function isCssWideKeyword(lower) {
  return lower === 'inherit' || lower === 'initial' || lower === 'unset'
    || lower === 'revert' || lower === 'revert-layer';
}

const EXTENDED_CALC_UNIT_RE = /([+-]?(?:\d+\.?\d*|\.\d+))(?:svw|svh|lvw|lvh|dvw|dvh|vmin|vmax|vi|vb|in|cm|mm|q|pt|pc|ch|ex|cap|ic|lh|rlh)(?![a-zA-Z%])/gi;

function substituteExtendedLengthUnits(expression) {
  if (typeof expression !== 'string') return null;
  let changed = false;
  const result = expression.replace(EXTENDED_CALC_UNIT_RE, (match, num) => {
    changed = true;
    return `${num}px`;
  });
  return changed ? result : null;
}

function isValidMarginValue(value, filterOpts) {
  const text = typeof value === 'string' ? value.trim() : String(value);
  if (!text) return false;
  if (text.toLowerCase() === 'auto') return true;
  const len = parseLengthMemo(text);
  if (len && len.unit === 'none') return false;
  if (!len) {
    const m = MARGIN_LENGTH_RE.exec(text);
    if (!m) return false;
    const num = Number(m[1]);
    if (!Number.isFinite(num)) return false;
    const unit = m[2].toLowerCase();
    if (unit === '') return num === 0;
    return MARGIN_LENGTH_UNITS.has(unit);
  }
  if (len.unit === 'calc') {
    const baseCtx = filterOpts && filterOpts.lengthCtx ? filterOpts.lengthCtx : {};
    const viewport = baseCtx.viewport && typeof baseCtx.viewport === 'object' ? baseCtx.viewport : {};
    const percentBase = Number.isFinite(Number(viewport.width)) ? Number(viewport.width) : baseCtx.percentBase;
    const res = evaluateCalc(len.expression, { ...baseCtx, percentBase });
    if (res && res.unit === 'px' && Number.isFinite(res.value)) return true;
    const substituted = substituteExtendedLengthUnits(len.expression);
    if (substituted === null) return false;
    const retry = evaluateCalc(substituted, { ...baseCtx, percentBase });
    return !!(retry && retry.unit === 'px' && Number.isFinite(retry.value));
  }
  return Number.isFinite(len.value);
}

function isCounterNameToken(tok) {
  return /^[A-Za-z_][A-Za-z0-9_-]*$/.test(tok);
}

function parseCounterList(raw, prop) {
  if (typeof raw !== 'string') return null;
  const t = raw.trim();
  if (!t) return null;
  const low = t.toLowerCase();
  if (low === 'none') return [];
  if (low === 'initial' || low === 'inherit' || low === 'unset' || low === 'revert' || low === 'revert-layer') return null;
  const defs = prop === 'counter-reset' ? [0, 0] : (prop === 'counter-set' ? [0, 0] : [1, 1]);
  const toks = t.split(/\s+/).filter(Boolean);
  const out = [];
  let i = 0;
  while (i < toks.length) {
    const name = toks[i];
    if (!isCounterNameToken(name)) return null;
    let value = prop === 'counter-increment' ? 1 : 0;
    if (i + 1 < toks.length && /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(toks[i + 1])) {
      value = Number(toks[i + 1]);
      if (!Number.isFinite(value) || !Number.isInteger(value)) return null;
      i += 2;
    } else {
      i += 1;
    }
    out.push({ name, value, def: defs });
  }
  return out.length > 0 ? out : null;
}

function splitCounterArgs(inner) {
  const parts = [];
  let cur = '';
  let quote = null;
  let depth = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && i + 1 < inner.length) { cur += inner[i + 1]; i += 1; }
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur);
  return parts;
}

function decodeCounterSeparator(raw) {
  const t = raw.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    const parsed = parseCssContent(t);
    if (parsed && parsed.kind === 'string') return parsed.text;
    return null;
  }
  return null;
}

function formatCounterValue(value, style) {
  const st = String(style || 'decimal').trim().toLowerCase() || 'decimal';
  let v = Number(value);
  if (!Number.isFinite(v)) v = 0;
  v = Math.trunc(v);
  if (st === 'decimal-leading-zero') {
    const neg = v < 0;
    const digits = String(Math.abs(v)).padStart(2, '0');
    return (neg ? '-' : '') + digits;
  }
  if (st === 'lower-roman' || st === 'upper-roman') {
    if (v < 1 || v > 3999) return String(v);
    const table = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
    let n = v;
    let out = '';
    for (const [num, sym] of table) {
      while (n >= num) { out += sym; n -= num; }
    }
    return st === 'lower-roman' ? out.toLowerCase() : out;
  }
  if (st === 'lower-latin' || st === 'upper-latin' || st === 'lower-alpha' || st === 'upper-alpha') {
    if (v < 1) return String(v);
    let n = v;
    let out = '';
    while (n > 0) {
      n -= 1;
      out = String.fromCharCode(97 + (n % 26)) + out;
      n = Math.floor(n / 26);
    }
    return (st.startsWith('upper')) ? out.toUpperCase() : out;
  }
  return String(v);
}

function resolveCounterContentText(raw, countersOf) {
  const t = String(raw || '').trim();
  if (!t) return null;
  let out = '';
  let i = 0;
  let saw = false;
  while (i < t.length) {
    while (i < t.length && /\s/.test(t[i])) i += 1;
    if (i >= t.length) break;
    const ch = t[i];
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      let closed = false;
      while (j < t.length) {
        if (t[j] === '\\') { j += 2; continue; }
        if (t[j] === ch) { closed = true; break; }
        j += 1;
      }
      if (!closed) return null;
      const parsed = parseCssContent(t.slice(i, j + 1));
      if (!parsed || parsed.kind !== 'string') return null;
      out += parsed.text;
      saw = true;
      i = j + 1;
      while (i < t.length && /\s/.test(t[i])) i += 1;
      continue;
    }
    const m = /^(counter|counters)\s*\(/i.exec(t.slice(i));
    if (!m) return null;
    const fn = m[1].toLowerCase();
    const openIdx = i + m[0].length - 1;
    let depth = 0;
    let close = -1;
    let quote = null;
    for (let k = openIdx; k < t.length; k += 1) {
      const c = t[k];
      if (quote) {
        if (c === '\\') k += 1;
        else if (c === quote) quote = null;
        continue;
      }
      if (c === '"' || c === "'") { quote = c; continue; }
      if (c === '(') depth += 1;
      else if (c === ')') { depth -= 1; if (depth === 0) { close = k; break; } }
    }
    if (close < 0) return null;
    const args = splitCounterArgs(t.slice(openIdx + 1, close)).map((s) => s.trim());
    const name = args[0];
    if (!name || !isCounterNameToken(name)) return null;
    let style = 'decimal';
    if (fn === 'counter') {
      if (args.length === 2) {
        style = args[1].toLowerCase();
        if (!COUNTER_STYLES.has(style)) return null;
      } else if (args.length !== 1) return null;
      const val = countersOf(name, fn);
      out += formatCounterValue(val, style);
    } else {
      if (args.length < 2 || args.length > 3) return null;
      const sep = decodeCounterSeparator(args[1]);
      if (sep === null) return null;
      if (args.length === 3) {
        style = args[2].toLowerCase();
        if (!COUNTER_STYLES.has(style)) return null;
      }
      out += countersOf(name, fn, sep, style);
    }
    saw = true;
    i = close + 1;
  }
  return saw ? out : null;
}

function isValidSideTableValue(prop, value, filterOpts) {
  if (value === undefined || value === null) return false;
  const text = typeof value === 'string' ? value.trim() : String(value);
  if (!text) return false;
  const low = text.toLowerCase();
  if (TABLE_STYLE_PROPS.includes(prop)) {
    const lengthCtx = filterOpts && filterOpts.lengthCtx ? filterOpts.lengthCtx : undefined;
    return isValidTableStyleValue(prop, text, lengthCtx);
  }
  if (GRID_TRACK_PROPS.has(prop)) {
    const kind = prop === 'grid-auto-rows' || prop === 'grid-auto-columns' ? 'auto' : 'template';
    return parseGridTrackList(text, { kind }) !== null;
  }
  if (GRID_LINE_PROPS.has(prop)) return normalizeGridLine(text) !== null;
  if (prop === 'grid-auto-flow') return parseGridAutoFlow(text) !== null;
  if (prop === 'column-gap' || prop === 'row-gap') {
    if (low === 'normal') return true;
    const len = parseLengthMemo(text);
    if (!len || len.unit === 'auto' || len.unit === 'none') return false;
    if (len.unit === 'calc') {
      const baseCtx = filterOpts && filterOpts.lengthCtx ? filterOpts.lengthCtx : {};
      const viewport = baseCtx.viewport && typeof baseCtx.viewport === 'object' ? baseCtx.viewport : {};
      const percentBase = prop === 'row-gap'
        ? (Number.isFinite(Number(viewport.height)) ? Number(viewport.height) : baseCtx.percentBase)
        : (Number.isFinite(Number(viewport.width)) ? Number(viewport.width) : baseCtx.percentBase);
      const res = evaluateCalc(len.expression, { ...baseCtx, percentBase });
      return !!(res && res.unit === 'px' && Number.isFinite(res.value) && res.value >= 0);
    }
    return len.value >= 0;
  }
  if (GRID_EXTRA_LONGHANDS.has(prop)) return parseAlignmentKeyword(prop, text) !== null;
  if (prop === 'object-fit') return OBJECT_FIT_KEYWORDS.has(low);
  if (prop === 'object-position') return parseObjectPosition(text) !== null;
  if (prop === 'clip-path') {
    if (low === 'none') return true;
    return parseClipPath(text) !== null;
  }
  if (prop === 'filter' || prop === 'backdrop-filter') {
    return parseFilterList(text, filterOpts || {}) !== null;
  }
  if (prop === 'background-clip') return BACKGROUND_CLIP_KEYWORDS.has(low);
  if (prop === 'text-fill-color') return low === 'currentcolor' || parseColor(text, filterOpts?.currentColor ?? null) !== null;
  if (prop === 'font-variant-numeric') return parseFontVariantNumeric(text) !== null;
  if (prop === 'font-style') return parseFontStyle(text) !== null;
  if (prop === 'mix-blend-mode') return isValidMixBlendMode(text);
  if (prop === 'isolation') return isValidIsolation(text);
  if (prop === 'text-decoration') return isValidTextDecoration(text);
  if (prop === 'white-space') return WHITE_SPACE_KEYWORDS.has(low);
  if (prop === 'word-break') return WORD_BREAK_KEYWORDS.has(low);
  if (prop === 'overflow-wrap') return OVERFLOW_WRAP_KEYWORDS.has(low);
  if (prop === 'box-shadow' || prop === 'text-shadow') {
    if (low === 'none') return true;
    const ctx = filterOpts && filterOpts.lengthCtx ? filterOpts.lengthCtx : undefined;
    return parseShadowList(text, { currentColor: filterOpts?.currentColor, lengthCtx: ctx }) !== null;
  }
  if (prop === 'transform-origin') return parseTransformOrigin(text) !== null;
  if (prop === 'animation') return parseAnimationShorthand(text) !== null;
  if (prop === 'transition') return parseTransitionShorthand(text) !== null;
  if (ANIMATION_LONGHAND_SET.has(prop)) return parseAnimationLonghands({ [prop]: text }) !== null;
  if (TRANSITION_LONGHAND_SET.has(prop)) return parseTransitionLonghands({ [prop]: text }) !== null;
  if (MARGIN_LONGHAND_SET.has(prop)) return isValidMarginValue(text, filterOpts);
  if (COUNTER_PROP_SET.has(prop)) return parseCounterList(text, prop) !== null;
  if (prop === 'content') return parseCssContent(text) !== null;
  if (prop === 'text-stroke-width') {
    const len = parseLengthMemo(text);
    if (!len || len.unit === 'auto' || len.unit === 'none' || len.unit === '%') return false;
    if (len.unit === 'calc') {
      const baseCtx = filterOpts && filterOpts.lengthCtx ? filterOpts.lengthCtx : {};
      const viewport = baseCtx.viewport && typeof baseCtx.viewport === 'object' ? baseCtx.viewport : {};
      const percentBase = Number.isFinite(Number(viewport.width)) ? Number(viewport.width) : baseCtx.percentBase;
      const res = evaluateCalc(len.expression, { ...baseCtx, percentBase });
      return !!(res && res.unit === 'px' && Number.isFinite(res.value) && res.value >= 0);
    }
    return Number.isFinite(len.value) && len.value >= 0;
  }
  if (prop === 'text-stroke-color') {
    if (low === 'currentcolor') return true;
    const fallback = filterOpts && filterOpts.currentColor ? filterOpts.currentColor : { r: 0, g: 0, b: 0, a: 1 };
    return parseColor(text, fallback) !== null;
  }
  if (prop === 'flex-basis') {
    const parsed = parseFlexBasis(text);
    if (parsed === null) return false;
    if (typeof parsed === 'object' && parsed.unit === 'calc') {
      const baseCtx = filterOpts && filterOpts.lengthCtx ? filterOpts.lengthCtx : {};
      const viewport = baseCtx.viewport && typeof baseCtx.viewport === 'object' ? baseCtx.viewport : {};
      const percentBase = Number.isFinite(Number(viewport.width)) ? Number(viewport.width) : baseCtx.percentBase;
      const res = evaluateCalc(parsed.expression, { ...baseCtx, percentBase });
      return !!(res && res.unit === 'px' && Number.isFinite(res.value) && res.value >= 0);
    }
    return true;
  }
  return true;
}

function isValidSideTableShorthand(prop, value, filterOpts) {
  if (prop === 'margin') {
    const expanded = expandShorthand(prop, value);
    if (!expanded) return false;
    for (const lp of MARGIN_LONGHANDS) {
      if (!isValidSideTableValue(lp, expanded[lp], filterOpts)) return false;
    }
    return true;
  }
  if (prop === 'flex') {
    const expanded = expandShorthand(prop, value);
    if (!expanded) return false;
    return isValidSideTableValue('flex-basis', expanded['flex-basis'], filterOpts);
  }
  if (prop === 'place-items' || prop === 'place-self') return expandShorthand(prop, value) !== null;
  if (prop === 'text-stroke') {
    const expanded = expandShorthand(prop, value);
    if (!expanded) return false;
    return isValidSideTableValue('text-stroke-width', expanded['text-stroke-width'], filterOpts)
      && isValidSideTableValue('text-stroke-color', expanded['text-stroke-color'], filterOpts);
  }
  if (prop === 'grid-column' || prop === 'grid-row' || prop === 'grid-area') return expandShorthand(prop, value) !== null;
  if (prop === 'grid-template') return expandShorthand(prop, value) !== null;
  if (prop === 'animation') return parseAnimationShorthand(value) !== null;
  if (prop === 'transition') return parseTransitionShorthand(value) !== null;
  if (prop === 'gap' || prop === 'grid-gap') {
    const expanded = expandShorthand(prop, value);
    if (!expanded) return false;
    return isValidSideTableValue('row-gap', expanded['row-gap'], filterOpts)
      && isValidSideTableValue('column-gap', expanded['column-gap'], filterOpts);
  }
  return true;
}

const sideTableValidityCache = new Map();
const SIDE_TABLE_VALIDITY_CACHE_LIMIT = 1024;

function sideTableValidityKey(prefix, prop, value, filterOpts) {
  const lc = filterOpts && filterOpts.lengthCtx ? filterOpts.lengthCtx : null;
  const vp = lc && lc.viewport && typeof lc.viewport === 'object' ? lc.viewport : null;
  const sa = vp && vp.safeAreaInsets && typeof vp.safeAreaInsets === 'object' ? vp.safeAreaInsets : null;
  const text = typeof value === 'string' ? value : `V:${String(value)}`;
  return `${prefix}\u0001${prop}\u0001${text}\u0001${lc ? lc.parentFontSize : 'x'}\u0001${lc ? lc.rootFontSize : 'x'}\u0001${vp ? vp.width : 'x'}\u0001${vp ? vp.height : 'x'}\u0001${sa ? sa.top : 'x'}\u0001${sa ? sa.right : 'x'}\u0001${sa ? sa.bottom : 'x'}\u0001${sa ? sa.left : 'x'}\u0001${filterOpts && filterOpts.currentColor ? 1 : 0}`;
}

function isValidSideTableValueCached(prop, value, filterOpts) {
  const key = sideTableValidityKey('V', prop, value, filterOpts);
  const hit = sideTableValidityCache.get(key);
  if (hit !== undefined) return hit;
  const valid = isValidSideTableValue(prop, value, filterOpts);
  if (sideTableValidityCache.size >= SIDE_TABLE_VALIDITY_CACHE_LIMIT) sideTableValidityCache.clear();
  sideTableValidityCache.set(key, valid);
  return valid;
}

function isValidSideTableShorthandCached(prop, value, filterOpts) {
  const key = sideTableValidityKey('S', prop, value, filterOpts);
  const hit = sideTableValidityCache.get(key);
  if (hit !== undefined) return hit;
  const valid = isValidSideTableShorthand(prop, value, filterOpts);
  if (sideTableValidityCache.size >= SIDE_TABLE_VALIDITY_CACHE_LIMIT) sideTableValidityCache.clear();
  sideTableValidityCache.set(key, valid);
  return valid;
}

function isGridRelatedProp(prop) {
  return prop.startsWith('grid-') || GRID_EXTRA_LONGHANDS.has(prop);
}

function readGridTracks(effective, prop, fallbackFactory) {
  const raw = effective.get(prop);
  if (raw === undefined) return fallbackFactory();
  const kind = prop === 'grid-auto-rows' || prop === 'grid-auto-columns' ? 'auto' : 'template';
  const parsed = parseGridTrackList(raw, { kind });
  return parsed === null ? fallbackFactory() : parsed;
}

function readGridGapPx(effective, prop, percentBase, fontSize, rootFontSize, viewport) {
  const raw = effective.get(prop);
  if (raw === undefined) return 0;
  if (raw.trim().toLowerCase() === 'normal') return 0;
  const px = resolvePxValue(raw, fontSize, rootFontSize, viewport, percentBase);
  if (px === null || !Number.isFinite(px) || px < 0) return 0;
  return px;
}

function buildGridStyle(effective, declared, displayEnum, fontSize, rootFontSize, viewport) {
  let relevant = displayEnum === DISPLAY.GRID || displayEnum === DISPLAY.INLINE_GRID;
  if (!relevant) {
    for (const prop of declared) {
      if (isGridRelatedProp(prop)) {
        relevant = true;
        break;
      }
    }
  }
  if (!relevant) return null;
  const readAlign = (prop, fallback) => {
    const raw = effective.get(prop);
    if (raw === undefined) return fallback;
    const parsed = parseAlignmentKeyword(prop, raw);
    return parsed === null ? fallback : parsed;
  };
  const readLine = (prop) => {
    const raw = effective.get(prop);
    if (raw === undefined) return 'auto';
    const parsed = normalizeGridLine(raw);
    return parsed === null ? 'auto' : parsed;
  };
  const autoFlowRaw = effective.get('grid-auto-flow');
  const autoFlow = autoFlowRaw === undefined ? 'row' : (parseGridAutoFlow(autoFlowRaw) || 'row');
  return {
    templateColumns: readGridTracks(effective, 'grid-template-columns', () => []),
    templateRows: readGridTracks(effective, 'grid-template-rows', () => []),
    autoRows: readGridTracks(effective, 'grid-auto-rows', () => [{ type: 'auto' }]),
    autoColumns: readGridTracks(effective, 'grid-auto-columns', () => [{ type: 'auto' }]),
    autoFlow,
    columnGap: readGridGapPx(effective, 'column-gap', viewport.width, fontSize, rootFontSize, viewport),
    rowGap: readGridGapPx(effective, 'row-gap', viewport.height, fontSize, rootFontSize, viewport),
    justifyItems: readAlign('justify-items', 'normal'),
    alignItems: readAlign('align-items', 'normal'),
    alignSelf: readAlign('align-self', 'auto'),
    justifySelf: readAlign('justify-self', 'auto'),
    columnStart: readLine('grid-column-start'),
    columnEnd: readLine('grid-column-end'),
    rowStart: readLine('grid-row-start'),
    rowEnd: readLine('grid-row-end'),
  };
}

function buildTextStroke(widthTouched, colorTouched, widthInherited, effective, parentEntry, fontSize, rootFontSize, viewport, color) {
  const parentStroke = parentEntry ? parentEntry.textStroke : null;
  if (!widthTouched && !colorTouched && !parentStroke) return null;
  let width;
  if (widthTouched && !widthInherited) {
    const raw = effective.get('text-stroke-width');
    if (raw === undefined) {
      width = 0;
    } else {
      const len = parseLengthMemo(raw);
      let px = null;
      if (len && len.unit !== 'auto' && len.unit !== 'none' && len.unit !== '%') {
        px = resolveLength(len, { parentFontSize: fontSize, rootFontSize, viewport, percentBase: viewport.width });
      }
      width = (px !== null && Number.isFinite(px) && px >= 0) ? px : (parentStroke ? parentStroke.width : 0);
    }
  } else {
    width = parentStroke ? parentStroke.width : 0;
  }
  let strokeColor = { r: color.r, g: color.g, b: color.b, a: color.a };
  const rawColor = effective.get('text-stroke-color');
  if (rawColor !== undefined) {
    const parsed = parseColor(rawColor, color);
    if (parsed) strokeColor = parsed;
    else if (parentStroke) strokeColor = { ...parentStroke.color };
  }
  return { width, color: strokeColor };
}

function buildTextPaint(effective, declared, parentEntry, color) {
  const clipTouched = declared.has('background-clip');
  const fillTouched = declared.has('text-fill-color');
  const parentPaint = parentEntry ? parentEntry.textPaint : null;
  if (!clipTouched && !fillTouched && !parentPaint) return null;
  let backgroundClip = null; // background-clip is not inherited (CSS Backgrounds 3)
  const clipRaw = effective.get('background-clip');
  if (clipRaw !== undefined) {
    const low = clipRaw.trim().toLowerCase();
    if (BACKGROUND_CLIP_KEYWORDS.has(low)) backgroundClip = low;
  }
  let textFillColor = parentPaint && parentPaint.textFillColor ? [...parentPaint.textFillColor] : null;
  const fillRaw = effective.get('text-fill-color');
  if (fillRaw !== undefined) {
    const parsed = parseColor(fillRaw, color);
    if (parsed) textFillColor = [parsed.r, parsed.g, parsed.b, parsed.a];
    else if (fillRaw.trim().toLowerCase() === 'currentcolor') textFillColor = [color.r, color.g, color.b, color.a];
  }
  if (backgroundClip === null || backgroundClip === 'border-box') {
    if (textFillColor === null) return null;
    return { backgroundClip: null, textFillColor };
  }
  return { backgroundClip, textFillColor };
}

function isDefaultAnimationRecord(rec) {
  return rec.name === null && rec.duration === 0 && rec.delay === 0
    && rec.timingFunction === 'ease' && rec.iterationCount === 1
    && rec.direction === 'normal' && rec.fillMode === 'none' && rec.playState === 'running';
}

function isDefaultTransitionRecord(rec) {
  return rec.property === 'all' && rec.duration === 0 && rec.delay === 0
    && rec.timingFunction === 'ease';
}

function buildAnimationStyle(effective, declared, shorthandRaws) {
  const recordsFor = (props, parseLonghands) => {
    let relevant = false;
    const declsMap = {};
    for (const p of props) {
      if (declared.has(p) || effective.has(p)) relevant = true;
      if (effective.has(p)) declsMap[p] = effective.get(p);
    }
    if (!relevant || Object.keys(declsMap).length === 0) return null;
    return parseLonghands(declsMap);
  };
  const animations = recordsFor(ANIMATION_LONGHAND_PROPS, parseAnimationLonghands);
  const transitions = recordsFor(TRANSITION_LONGHAND_PROPS, parseTransitionLonghands);
  let animationText = null;
  if (animations !== null) {
    if (shorthandRaws && shorthandRaws.animationRaw) {
      animationText = shorthandRaws.animationRaw;
    } else {
      const list = Array.isArray(animations) ? animations : [animations];
      if (!list.every(isDefaultAnimationRecord)) {
        animationText = serializeAnimationShorthand(animations);
      }
    }
  }
  let transitionText = null;
  if (transitions !== null) {
    if (shorthandRaws && shorthandRaws.transitionRaw) {
      transitionText = shorthandRaws.transitionRaw;
    } else {
      const list = Array.isArray(transitions) ? transitions : [transitions];
      if (!list.every(isDefaultTransitionRecord)) {
        transitionText = serializeTransitionShorthand(transitions);
      }
    }
  }
  return { animations, transitions, animationText, transitionText };
}

// M240: computed box side channel — the single source for the v2 side-row
// emission (StyleRecord v2 transforms/clipShapes/filters/backdropFilters/
// images/textExtras/backgroundLayers rows read these fields instead of the
// legacy BoxExtras record) and for the legacy getBoxExtras record below.
// Relevance mirrors the old getBoxExtras contract: `relevant` is true when any
// box-extras longhand is declared/effective, a transform is declared (CSS
// default origin must ride the transforms row) or text stroke / text paint /
// non-default shadows / word-break / overflow-wrap apply. Irrelevant entries
// keep the computed defaults so the emitter fallbacks stay byte-identical to
// the pre-M240 `boxExtras || {}` path without paying parse cost.
function buildComputedBox(effective, declared, fontSize, rootFontSize, viewport, color, textStroke, animationStyle, textPaint, parentEntry = null, layoutExtras = {}) {
  let relevant = (textStroke !== null && textStroke !== undefined) || (textPaint !== null && textPaint !== undefined)
    || (layoutExtras && ((layoutExtras.boxShadow && layoutExtras.boxShadow.length > 0)
      || (layoutExtras.textShadow && layoutExtras.textShadow.length > 0)
      || (layoutExtras.wordBreak !== undefined && layoutExtras.wordBreak !== null && layoutExtras.wordBreak !== 'normal')
      || (layoutExtras.overflowWrap !== undefined && layoutExtras.overflowWrap !== null && layoutExtras.overflowWrap !== 'normal')));
  if (!relevant && effective.has('transform') && effective.get('transform').trim().toLowerCase() !== 'none') relevant = true;
  if (!relevant) {
    for (const prop of BOX_EXTRAS_PROPS) {
      if (declared.has(prop) || effective.has(prop)) {
        relevant = true;
        break;
      }
    }
  }
  const wsFallback = layoutExtras && layoutExtras.whiteSpace !== undefined ? layoutExtras.whiteSpace : 'normal';
  const wbFallback = layoutExtras && layoutExtras.wordBreak !== undefined ? layoutExtras.wordBreak : 'normal';
  const owFallback = layoutExtras && layoutExtras.overflowWrap !== undefined ? layoutExtras.overflowWrap : 'normal';
  if (!relevant) {
    return {
      relevant: false,
      objectFit: 'fill',
      objectPosition: '50% 50%',
      clipPath: null,
      filter: [],
      backdropFilter: [],
      fontVariantNumeric: ['normal'],
      fontStyle: 'normal',
      whiteSpace: wsFallback,
      wordBreak: wbFallback,
      overflowWrap: owFallback,
      animation: null,
      transition: null,
      backgroundClip: null,
      textFillColor: null,
      transformOrigin: null,
      textStroke: null,
    };
  }
  const fitRaw = effective.get('object-fit');
  let objectFit = 'fill';
  if (fitRaw !== undefined) {
    const low = fitRaw.trim().toLowerCase();
    if (OBJECT_FIT_KEYWORDS.has(low)) objectFit = low;
  }
  const positionRaw = effective.get('object-position');
  let objectPosition = '50% 50%';
  if (positionRaw !== undefined) {
    const parsed = parseObjectPosition(positionRaw);
    if (parsed !== null) objectPosition = parsed;
  }
  const clipRaw = effective.get('clip-path');
  let clipPath = null;
  if (clipRaw !== undefined && clipRaw.trim().toLowerCase() !== 'none') {
    const parsed = parseClipPath(clipRaw);
    if (parsed !== null) clipPath = parsed;
    else if (parentEntry && parentEntry.computedBox && parentEntry.computedBox.clipPath !== null && parentEntry.computedBox.clipPath !== undefined) {
      // M789: `clip-path: inherit` is already copied into `effective` by the
      // generic inherit handling, so a non-none raw value here means the
      // copied parent declaration failed to re-parse (e.g. it was itself
      // inherited `none` or a symbolic calc() shape); fall back to the
      // parent's structured clip. A parent with no clip (clipPath null)
      // yields null (CSS initial), which is the resolved value.
      clipPath = parentEntry.computedBox.clipPath;
    } else if (parentEntry && parentEntry.boxExtras && parentEntry.boxExtras.clipPath !== null && parentEntry.boxExtras.clipPath !== undefined) {
      clipPath = parentEntry.boxExtras.clipPath;
    }
  }
  const filterOpts = {
    currentColor: color,
    lengthCtx: { parentFontSize: fontSize, rootFontSize, viewport, percentBase: viewport.width },
  };
  const filterRaw = effective.get('filter');
  let filter = [];
  if (filterRaw !== undefined) {
    const parsed = parseFilterList(filterRaw, filterOpts);
    if (parsed !== null) filter = parsed;
  }
  const backdropRaw = effective.get('backdrop-filter');
  let backdropFilter = [];
  if (backdropRaw !== undefined) {
    const parsed = parseFilterList(backdropRaw, filterOpts);
    if (parsed !== null) backdropFilter = parsed;
  }
  const fvnRaw = effective.get('font-variant-numeric');
  let fontVariantNumeric = ['normal'];
  if (fvnRaw !== undefined) {
    const parsed = parseFontVariantNumeric(fvnRaw);
    if (parsed !== null) fontVariantNumeric = parsed;
  }
  const fontStyleRaw = effective.get('font-style');
  let fontStyle = 'normal';
  if (fontStyleRaw !== undefined) {
    const parsedStyle = parseFontStyle(fontStyleRaw);
    if (parsedStyle !== null) fontStyle = parsedStyle;
  }
  const originRaw = effective.get('transform-origin');
  let transformOrigin = null;
  if (originRaw !== undefined) {
    const parsedOrigin = parseTransformOrigin(originRaw);
    if (parsedOrigin !== null) transformOrigin = parsedOrigin;
  } else if (effective.has('transform') && effective.get('transform').trim().toLowerCase() !== 'none') {
    // No transform-origin longhand: expose the CSS initial value so side-record
    // consumers resolve the origin against the box center, not (0, 0) (M712).
    transformOrigin = { x: '50%', y: '50%', z: null };
  }
  return {
    relevant: true,
    objectFit,
    objectPosition,
    clipPath,
    filter,
    backdropFilter,
    fontVariantNumeric,
    fontStyle,
    whiteSpace: wsFallback,
    wordBreak: wbFallback,
    overflowWrap: owFallback,
    animation: animationStyle ? animationStyle.animationText : null,
    transition: animationStyle ? animationStyle.transitionText : null,
    backgroundClip: textPaint ? textPaint.backgroundClip : null,
    textFillColor: textPaint ? textPaint.textFillColor : null,
    transformOrigin,
    textStroke: textStroke !== null && textStroke !== undefined ? textStroke : null,
  };
}

// Legacy resolver.getBoxExtras record, derived from the M240 computed box side
// channel. Shape, key presence and value semantics match the pre-M240 builder
// exactly; the record stays for out-of-scope consumers (air-runtime provider,
// air-webhost computed style, air-input) until they move to computedBox/v2 rows.
function buildBoxExtras(computedBox, layoutExtras) {
  if (!computedBox || !computedBox.relevant) return null;
  const extras = {
    objectFit: computedBox.objectFit,
    objectPosition: computedBox.objectPosition,
    clipPath: computedBox.clipPath,
    filter: computedBox.filter,
    backdropFilter: computedBox.backdropFilter,
    fontVariantNumeric: computedBox.fontVariantNumeric,
    fontStyle: computedBox.fontStyle,
    whiteSpace: computedBox.whiteSpace,
    wordBreak: computedBox.wordBreak,
    overflowWrap: computedBox.overflowWrap,
    animation: computedBox.animation,
    transition: computedBox.transition,
    backgroundClip: computedBox.backgroundClip,
    textFillColor: computedBox.textFillColor,
  };
  if (layoutExtras && layoutExtras.boxShadow && layoutExtras.boxShadow.length > 0) extras.boxShadow = cloneShadowLayers(layoutExtras.boxShadow);
  if (layoutExtras && layoutExtras.textShadow && layoutExtras.textShadow.length > 0) extras.textShadow = cloneShadowLayers(layoutExtras.textShadow);
  if (computedBox.transformOrigin !== null) extras.transformOrigin = computedBox.transformOrigin;
  if (computedBox.textStroke !== null) extras.textStroke = computedBox.textStroke;
  return extras;
}

function isAutoMarginRaw(raw) {
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'auto';
}

function buildMarginAuto(effective) {
  const top = isAutoMarginRaw(effective.get('margin-top'));
  const right = isAutoMarginRaw(effective.get('margin-right'));
  const bottom = isAutoMarginRaw(effective.get('margin-bottom'));
  const left = isAutoMarginRaw(effective.get('margin-left'));
  if (!top && !right && !bottom && !left) return NO_MARGIN_AUTO;
  return Object.freeze({ top, right, bottom, left });
}

function buildFlexBasis(effective, hasDeclaration, fontSize, rootFontSize, viewport) {
  if (!hasDeclaration) return null;
  const raw = effective.get('flex-basis');
  if (raw === undefined) return 'auto';
  const parsed = parseFlexBasis(raw);
  if (parsed === null) return 'auto';
  if (typeof parsed === 'string') return parsed;
  if (parsed.unit === 'calc') {
    const px = resolveLength({ value: 0, unit: 'calc', expression: parsed.expression }, {
      parentFontSize: fontSize,
      rootFontSize,
      viewport,
      percentBase: viewport.width,
    });
    if (px === null || !Number.isFinite(px)) return parsed;
    // Negative calc() results are invalid (ignored by the cascade); this only
    // guards inherited raw values re-resolved in a smaller child context.
    if (px < 0) return null;
    return { unit: 'px', value: px };
  }
  return { unit: parsed.unit, value: parsed.value };
}

function writeColor(rec, baseSlot, color) {
  writeStyleF32(rec, baseSlot, color.r);
  writeStyleF32(rec, baseSlot + 1, color.g);
  writeStyleF32(rec, baseSlot + 2, color.b);
  writeStyleF32(rec, baseSlot + 3, color.a);
}

function ruleMatchesMediaForCtx(rule, ctx) {
  const rm = rule.media;
  if (rm === null || rm === undefined || rm === '') return true;
  const vpKey = ctx.vpMediaKey;
  const cache = ctx.ruleMediaMemo;
  // M1282: object-form media may be mutated in place between resolves;
  // the per-rule memo keys on the media fingerprint as well as the
  // viewport so a mutated query re-evaluates at the same viewport.
  const fp = (rm !== null && typeof rm === 'object' && !Array.isArray(rm))
    ? mediaObjectFingerprint(rm)
    : '';
  if (cache) {
    const hit = cache.get(rule);
    if (hit !== undefined && hit.vpKey === vpKey && hit.fp === fp) return hit.matched;
  }
  const matched = matchesMediaResolved(rm, ctx.viewport, vpKey, null, ctx.mediaObjMemo);
  if (cache) cache.set(rule, { vpKey, fp, matched });
  return matched;
}

// Cascade candidate index: for string-parsed selectors, derive one necessary
// subject condition (id > class > type) from each rightmost compound. A
// single-simple compound is an exact matcher, so a bucket hit proves a match;
// any unconstrained complex/AST-object rule stays in `always`, and a replaced
// rule.ast falls back to the unindexed scan. String-parsed selector ASTs are
// frozen in setRules so in-place mutation cannot stale the indexed buckets;
// caller-supplied AST objects stay live-mutable and unindexed (`always`).
const SUBJECT_REQ_ID = 1;
const SUBJECT_REQ_CLASS = 2;
const SUBJECT_REQ_TAG = 3;
const RULE_SUBJECT_REQUIREMENTS = new WeakMap();

function subjectRequirementForComplex(complex) {
  if (!complex || typeof complex !== 'object') return null;
  const parts = complex.parts;
  if (!Array.isArray(parts) || parts.length === 0) return null;
  const part = parts[parts.length - 1];
  const simples = part && part.simples;
  if (!Array.isArray(simples)) return null;
  let id = null;
  let cls = null;
  let tag = null;
  let soleKind = null;
  for (let i = 0; i < simples.length; i++) {
    const s = simples[i];
    if (!s || typeof s !== 'object') continue;
    if (s.kind === 'id') {
      if (id === null && typeof s.name === 'string') id = s.name;
      if (simples.length === 1) soleKind = 'id';
    } else if (s.kind === 'class') {
      if (cls === null && typeof s.name === 'string') cls = s.name;
      if (simples.length === 1) soleKind = 'class';
    } else if (s.kind === 'type') {
      if (tag === null && typeof s.name === 'string') tag = s.name;
      if (simples.length === 1) soleKind = 'type';
    }
  }
  const exact = parts.length === 1 && simples.length === 1 && soleKind !== null
    && !complex.pseudoElement && !(part && part.pseudoElement);
  if (id !== null) return { kind: SUBJECT_REQ_ID, value: id, exact };
  if (cls !== null) return { kind: SUBJECT_REQ_CLASS, value: cls, exact };
  if (tag !== null) return { kind: SUBJECT_REQ_TAG, value: tag, exact };
  return null;
}

function buildRuleIndex(rules) {
  const byId = new Map();
  const byClass = new Map();
  const byTag = new Map();
  const always = [];
  const astRefs = new Array(rules.length);
  const exactSubject = new Uint8Array(rules.length);
  const addIdx = (map, key, idx) => {
    let list = map.get(key);
    if (list === undefined) {
      list = [];
      map.set(key, list);
    }
    list.push(idx);
  };
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    astRefs[i] = rule.ast;
    const reqs = RULE_SUBJECT_REQUIREMENTS.get(rule);
    if (!reqs || reqs.length === 0) {
      always.push(i);
      continue;
    }
    let constrained = true;
    let allExact = true;
    for (let j = 0; j < reqs.length; j++) {
      const req = reqs[j];
      if (req === null || req === undefined) {
        constrained = false;
        break;
      }
      if (req.exact !== true) allExact = false;
    }
    if (!constrained) {
      always.push(i);
      continue;
    }
    if (allExact) exactSubject[i] = 1;
    for (let j = 0; j < reqs.length; j++) {
      const req = reqs[j];
      if (req.kind === SUBJECT_REQ_ID) addIdx(byId, req.value, i);
      else if (req.kind === SUBJECT_REQ_CLASS) addIdx(byClass, req.value, i);
      else addIdx(byTag, req.value, i);
    }
  }
  return {
    byId,
    byClass,
    byTag,
    always,
    astRefs,
    exactSubject,
    stamps: new Uint32Array(rules.length),
    stampGen: 0,
    ruleCount: rules.length,
  };
}

function collectIndexedCandidateIndices(node, index, rules) {
  const asts = index.astRefs;
  // Callers may replace a rule's ast after setRules; the index is only valid
  // for the selector objects it was built from (string-parsed selector ASTs
  // are frozen, so in-place mutation is rejected rather than going stale).
  for (let i = asts.length - 1; i >= 0; i--) {
    if (rules[i].ast !== asts[i]) return null;
  }
  const out = [];
  let gen = index.stampGen + 1;
  if (gen >= 0xffffffff) {
    index.stamps.fill(0);
    gen = 1;
  }
  index.stampGen = gen;
  const stamps = index.stamps;
  const push = (i) => {
    if (stamps[i] !== gen) {
      stamps[i] = gen;
      out.push(i);
    }
  };
  const always = index.always;
  for (let i = 0; i < always.length; i++) push(always[i]);
  if (index.byId.size > 0) {
    const id = getId(node);
    if (id) {
      const list = index.byId.get(id);
      if (list) for (let i = 0; i < list.length; i++) push(list[i]);
    }
  }
  if (index.byClass.size > 0) {
    const raw = getAttribute(node, 'class');
    if (raw) {
      const len = raw.length;
      let start = -1;
      for (let pos = 0; pos <= len; pos++) {
        const c = pos < len ? raw.charCodeAt(pos) : 32;
        const ws = c === 32 || c === 9 || c === 10 || c === 12 || c === 13;
        if (ws) {
          if (start >= 0) {
            const tok = raw.slice(start, pos);
            const list = index.byClass.get(tok);
            if (list) for (let i = 0; i < list.length; i++) push(list[i]);
            start = -1;
          }
        } else if (start < 0) {
          start = pos;
        }
      }
    } else {
      let hasContains = false;
      try {
        const list = node.classList;
        hasContains = !!(list && (typeof list === 'object' || typeof list === 'function') && typeof list.contains === 'function');
      } catch {
        hasContains = true;
      }
      if (hasContains) return null;
    }
  }
  if (index.byTag.size > 0) {
    const tn = node.tagName;
    const tag = typeof tn === 'string' ? tn.toUpperCase() : String(tn).toUpperCase();
    const list = index.byTag.get(tag);
    if (list) for (let i = 0; i < list.length; i++) push(list[i]);
  }
  if (out.length > 1) out.sort((a, b) => a - b);
  return out;
}

function collectMatchingDeclarations(resolver, node, ctx, out) {
  const rules = resolver._rules;
  const pseudoStates = ctx.pseudoStates;
  const index = resolver._ruleIndex;
  if (index && index.ruleCount === rules.length) {
    let candidates = null;
    try {
      candidates = collectIndexedCandidateIndices(node, index, rules);
    } catch {
      candidates = null;
    }
    if (candidates !== null) {
      const count = candidates.length;
      for (let k = 0; k < count; k++) {
        const rule = rules[candidates[k]];
        if (rule.media !== null && !ruleMatchesMediaForCtx(rule, ctx)) continue;
        const shared = rule.sharedDecls;
        if (shared !== null && shared !== undefined) {
          if (index.exactSubject[candidates[k]] !== 1 && !matchSelectorBoolean(rule.ast, node, pseudoStates)) continue;
          for (let j = 0; j < shared.length; j++) out.push(shared[j]);
          continue;
        }
        const m = matchSelector(rule.ast, node, pseudoStates);
        if (!m.matched) continue;
        const spec = m.specificity;
        for (let j = 0; j < rule.declarations.length; j++) {
          const d = rule.declarations[j];
          out.push({
            prop: d.prop,
            value: d.value,
            important: d.important,
            inline: false,
            specificity: spec,
            order: rule.order,
            index: j,
          });
        }
      }
      return;
    }
  }
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (rule.media !== null && !ruleMatchesMediaForCtx(rule, ctx)) continue;
    const m = matchSelector(rule.ast, node, pseudoStates);
    if (!m.matched) continue;
    const shared = rule.sharedDecls;
    if (shared !== null && shared !== undefined) {
      for (let j = 0; j < shared.length; j++) out.push(shared[j]);
      continue;
    }
    const spec = m.specificity;
    for (let j = 0; j < rule.declarations.length; j++) {
      const d = rule.declarations[j];
      out.push({
        prop: d.prop,
        value: d.value,
        important: d.important,
        inline: false,
        specificity: spec,
        order: rule.order,
        index: j,
      });
    }
  }
}

function collectPseudoDeclarations(resolver, node, pseudoElement, ctx, out) {
  const rules = resolver._pseudoRules;
  const pseudoStates = ctx.pseudoStates;
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (rule.pseudoElement !== pseudoElement) continue;
    if (rule.media !== null && !ruleMatchesMediaForCtx(rule, ctx)) continue;
    const m = matchPseudoElementSelector(rule.ast, node, pseudoElement, pseudoStates);
    if (!m.matched) continue;
    const shared = rule.sharedDecls;
    if (shared !== null && shared !== undefined) {
      for (let j = 0; j < shared.length; j++) out.push(shared[j]);
      continue;
    }
    const spec = m.specificity;
    for (let j = 0; j < rule.declarations.length; j++) {
      const d = rule.declarations[j];
      out.push({
        prop: d.prop,
        value: d.value,
        important: d.important,
        inline: false,
        specificity: spec,
        order: rule.order,
        index: j,
      });
    }
  }
}

const CALC_INSET_PROPS = new Set(['left', 'right', 'top', 'bottom']);

// M1441: min/max-width and min/max-height math expressions keep their
// percentage terms for layout instead of folding them against the viewport.
// The decomposition travels on the typed side channel: `entry.mathLengthDecomps`
// (read through `getMathLengthDecomps`) mirrored as the declared, frozen
// `record.mathLengthDecomps` field consumed by air-layout's mathDecompForRow,
// and is folded against the containing block in clampWidthConstraint /
// clampHeightConstraint and the flex main-size paths. The plain PX slot still
// carries the viewport-folded value for every other reader.
const MATH_CONSTRAINT_KEYS = Object.freeze({
  'min-width': 'minWidth',
  'max-width': 'maxWidth',
  'min-height': 'minHeight',
  'max-height': 'maxHeight',
});

function splitMathFunctionArgs(inner) {
  const args = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === ',' && depth === 0) {
      args.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  args.push(inner.slice(start).trim());
  return args.filter((a) => a !== '');
}

function decomposeConstraintMath(expression, baseCtx) {
  if (typeof expression !== 'string') return null;
  const text = expression.trim();
  const head = /^(min|max|clamp|calc)\s*\(/i.exec(text);
  if (!head) return null;
  const type = head[1].toLowerCase();
  const evalAt = (expr, percentBase) => {
    try {
      const res = evaluateCalc(expr, { ...baseCtx, percentBase });
      return res && res.unit === 'px' && Number.isFinite(res.value) ? res.value : null;
    } catch (_mathEvalError) {
      return null;
    }
  };
  const affineBranch = (expr) => {
    const b0 = evalAt(expr, 0);
    const b100 = evalAt(expr, 100);
    if (b0 === null || b100 === null) return null;
    const b200 = evalAt(expr, 200);
    const pct = b100 - b0;
    if (b200 === null || Math.abs(b200 - (b0 + 2 * pct)) > 1e-6 * (1 + Math.abs(b0) + Math.abs(b100))) return null;
    return { pct, px: b0 };
  };
  if (type === 'calc') {
    const branch = affineBranch(text);
    if (!branch) return null;
    const out = { type: 'calc', expression: text, px: branch.px };
    if (branch.pct !== 0) out.pct = branch.pct;
    return out;
  }
  const open = text.indexOf('(');
  let depth = 0;
  let close = -1;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')') {
      depth -= 1;
      if (depth === 0) { close = i; break; }
    }
  }
  if (close <= open) return null;
  const args = splitMathFunctionArgs(text.slice(open + 1, close));
  const expected = type === 'clamp' ? 3 : 2;
  if (args.length !== expected) return null;
  const branches = [];
  for (let i = 0; i < args.length; i += 1) {
    const branch = affineBranch(args[i]);
    if (!branch) return null;
    branches.push(branch);
  }
  const out = { type, expression: text, branches };
  const v0 = evalAt(text, 0);
  if (v0 !== null && Number.isFinite(v0)) out.px = v0;
  return out;
}

function decomposeLinearCalc(expression, baseCtx) {
  if (typeof expression !== 'string') return null;
  if (/(?:^|[^A-Za-z0-9_-])env\s*\(/i.test(expression)) return null;
  if (/\b(?:min|max|clamp)\s*\(/i.test(expression)) return null;
  const evalAt = (percentBase) => {
    const res = evaluateCalc(expression, { ...baseCtx, percentBase });
    return res && res.unit === 'px' && Number.isFinite(res.value) ? res.value : null;
  };
  const v0 = evalAt(0);
  if (v0 === null) return null;
  const v100 = evalAt(100);
  if (v100 === null) return null;
  const v200 = evalAt(200);
  if (v200 === null) return null;
  const pct = v100 - v0;
  if (Math.abs(v200 - (v0 + 2 * pct)) > 1e-6) return null;
  return { pct, px: v0 };
}

const ENUM_PROTO_CLEAN = Object.keys(Object.prototype).length === 0;
const hasOwnPropFn = Object.prototype.hasOwnProperty;

function captureBagSnap(bag) {
  if (!bag || typeof bag !== 'object') return null;
  const keys = [];
  const vals = [];
  for (const k in bag) {
    if (!ENUM_PROTO_CLEAN && !hasOwnPropFn.call(bag, k)) continue;
    const val = bag[k];
    if (val === null || val === undefined || typeof val === 'function' || typeof val === 'object') continue;
    keys.push(k);
    vals.push(val);
  }
  return { keys, vals };
}

function bagSnapMatches(bag, snap) {
  if (!snap) return true;
  if (!bag || typeof bag !== 'object') return false;
  let i = 0;
  for (const k in bag) {
    if (!ENUM_PROTO_CLEAN && !hasOwnPropFn.call(bag, k)) continue;
    const val = bag[k];
    if (val === null || val === undefined || typeof val === 'function' || typeof val === 'object') continue;
    if (i >= snap.keys.length || snap.keys[i] !== k || snap.vals[i] !== val) return false;
    i += 1;
  }
  return i === snap.keys.length;
}

function isArrayLikeKids(v) {
  return !!v && (typeof v === 'object' || typeof v === 'function')
    && typeof v.length === 'number' && Number.isFinite(v.length) && v.length >= 0;
}

function kidListOf(node) {
  try {
    if (isArrayLikeKids(node.childNodes)) return node.childNodes;
    if (isArrayLikeKids(node.children)) return node.children;
  } catch { /* snapshot fails closed in caller */ }
  return null;
}

function captureSiblingFingerprint(node, after) {
  const out = [];
  try {
    const parent = node.parentNode;
    if (!parent || typeof parent !== 'object') return out;
    const kids = kidListOf(parent);
    if (!kids) return out;
    const len = Math.min(kids.length, 1000000);
    let idx = -1;
    for (let i = 0; i < len; i++) {
      if (kids[i] === node) { idx = i; break; }
    }
    if (idx < 0) return out;
    if (after) {
      for (let i = idx + 1; i < len; i++) if (isElementNode(kids[i])) out.push(kids[i]);
    } else {
      for (let i = 0; i < idx; i++) if (isElementNode(kids[i])) out.push(kids[i]);
    }
  } catch {
    return null;
  }
  return out;
}

// Per-resolve-call memo for input snapshots/fingerprints. `_prepareContext`
// starts a fresh scope on every public resolve entry, so mutations between
// calls (even inside a held beginResolvePass loop) are always re-read.
let lightFpCache = new WeakMap();
let lightFastSnapCache = new WeakMap();
let lightSnapFpCache = new WeakMap();

function beginSnapshotScope() {
  lightFpCache = new WeakMap();
  lightFastSnapCache = new WeakMap();
  lightSnapFpCache = new WeakMap();
}

function styleFingerprintParts(style) {
  let parts = null;
  if (typeof style.cssText === 'string' && style.cssText) parts = [`cssText=${style.cssText}`];
  for (const k in style) {
    if (!ENUM_PROTO_CLEAN && !hasOwnPropFn.call(style, k)) continue;
    if (k === 'cssText' || k === 'length' || k === 'node') continue;
    const raw = style[k];
    if (raw === null || raw === undefined || typeof raw === 'function') continue;
    if (k === '_values' && raw && typeof raw === 'object') {
      const bag = captureBagSnap(raw);
      if (bag) {
        for (let i = 0; i < bag.keys.length; i++) {
          if (parts === null) parts = [];
          parts.push(`_${bag.keys[i]}=${bag.vals[i]}`);
        }
      }
      continue;
    }
    if (typeof raw === 'object') {
      if (raw.value === undefined || raw.value === null) continue;
      if (parts === null) parts = [];
      parts.push(`${k}=${raw.value}${raw.important === true ? '!' : ''}`);
    } else {
      if (parts === null) parts = [];
      parts.push(`${k}=${raw}`);
    }
  }
  if (parts !== null && parts.length > 1) parts.sort();
  return parts;
}

function lightStyleFingerprint(node) {
  const style = node.style;
  if (style === null || style === undefined) return '';
  if (typeof style === 'string') return `~${style}`;
  if (typeof style !== 'object') return '';
  const parts = styleFingerprintParts(style);
  if (parts === null) return '';
  return parts.join(';');
}

function computeLightNodeFingerprint(node) {
  try {
    const cls = typeof node.className === 'string' ? node.className : '';
    const tag = typeof node.tagName === 'string' ? node.tagName : '';
    let idPart = '';
    if (node.id !== null && typeof node.id === 'object') idPart = '?';
    else if (node.id !== undefined && node.id !== null) idPart = String(node.id);
    let hid = '';
    const attrs = node.attributes;
    if (attrs && typeof attrs === 'object') {
      let parts = null;
      if (typeof attrs.forEach === 'function' && typeof attrs.get === 'function') {
        attrs.forEach((v, k) => {
          if (v !== null && typeof v === 'object' || typeof v === 'function') return;
          if (parts === null) parts = [];
          parts.push(`${k}=${v}`);
        });
      } else {
        for (const k in attrs) {
          if (!ENUM_PROTO_CLEAN && !hasOwnPropFn.call(attrs, k)) continue;
          const v = attrs[k];
          if (v !== null && typeof v === 'object' || typeof v === 'function') continue;
          if (parts === null) parts = [];
          parts.push(`${k}=${v}`);
        }
      }
      if (parts !== null) {
        if (parts.length > 1) parts.sort();
        hid = parts.join('|');
      }
    }
    const styleFp = lightStyleFingerprint(node);
    const flags = (node.hidden === true ? 1 : 0) | (node.disabled === true ? 2 : 0) | (node.checked === true ? 4 : 0);
    return `${tag}#${idPart}.${cls}@${hid}~${styleFp}~${flags}`;
  } catch {
    return null;
  }
}

function lightNodeFingerprint(node) {
  if (node === null || (typeof node !== 'object' && typeof node !== 'function')) {
    return computeLightNodeFingerprint(node);
  }
  const cached = lightFpCache.get(node);
  if (cached !== undefined) return cached;
  const fp = computeLightNodeFingerprint(node);
  if (fp !== null) lightFpCache.set(node, fp);
  return fp;
}

function textChildFingerprint(node) {
  const kids = kidListOf(node);
  if (!kids) return null;
  const len = kids.length;
  if (len > 1000000) return null;
  const parts = [];
  for (let i = 0; i < len; i++) {
    const c = kids[i];
    if (!c || typeof c !== 'object') { parts.push('?'); continue; }
    if (isElementNode(c)) { parts.push('<el>'); continue; }
    const tag = typeof c.tagName === 'string' ? c.tagName.toUpperCase() : '';
    const isText = tag === '#TEXT' || tag === '#CDATA_SECTION_NODE' || c.nodeType === 3 || c.nodeType === 4;
    if (isText) {
      const txt = typeof c.textContent === 'string' ? c.textContent : (typeof c.data === 'string' ? c.data : '');
      parts.push(`t${c.nodeType}:${txt}`);
    } else {
      parts.push(typeof c.tagName === 'string' ? c.tagName : '?');
    }
  }
  return parts.join('\u0001');
}

function captureDescendantFingerprint(node) {
  const out = [];
  let budget = 100000;
  const seen = new Set([node]);
  const stack = [];
  const pushKids = (host) => {
    const kids = kidListOf(host);
    if (!kids) return;
    const len = Math.min(kids.length, 1000000);
    for (let i = len - 1; i >= 0; i--) stack.push(kids[i]);
  };
  try {
    pushKids(node);
    while (stack.length > 0 && budget > 0) {
      budget -= 1;
      const cur = stack.pop();
      if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
      seen.add(cur);
      if (!isElementNode(cur)) {
        pushKids(cur);
        continue;
      }
      const fp = lightNodeFingerprint(cur);
      if (fp === null) return null;
      out.push(fp);
      pushKids(cur);
    }
  } catch {
    return null;
  }
  if (stack.length > 0) return null;
  return out;
}

function captureNodeInputs(node, needSiblingSnap = false, needDescSnap = false, needEmptySnap = false) {
  if (!node || typeof node !== 'object') return null;
  try {
    const style = node.style;
    let kidsSrc = 'none';
    try {
      if (isArrayLikeKids(node.childNodes)) kidsSrc = Array.isArray(node.childNodes) ? 'childNodes' : 'childNodesAL';
      else if (isArrayLikeKids(node.children)) kidsSrc = 'children';
    } catch {
      kidsSrc = 'none';
    }
    let kidsChildrenLen = -1;
    try {
      if (isArrayLikeKids(node.children)) kidsChildrenLen = node.children.length;
    } catch {
      kidsChildrenLen = -1;
    }
    let childNodesLenAL = -1;
    try {
      if (isArrayLikeKids(node.childNodes)) childNodesLenAL = node.childNodes.length;
    } catch {
      childNodesLenAL = -1;
    }
    const snap = {
      tag: typeof node.tagName === 'string' ? node.tagName : '',
      cls: typeof node.className === 'string' ? node.className : '',
      id: node.id !== null && typeof node.id === 'object' ? undefined : node.id,
      idObj: node.id !== null && typeof node.id === 'object',
      flags: (node.hidden === true ? 1 : 0) | (node.disabled === true ? 2 : 0) | (node.checked === true ? 4 : 0),
      parentEl: isElementNode(node.parentNode) ? node.parentNode : null,
      styleStr: typeof style === 'string' ? style : null,
      cssText: style && typeof style === 'object' && typeof style.cssText === 'string' ? style.cssText : null,
      styleKeys: null,
      styleVals: null,
      styleImps: null,
      bag: null,
      hasBag: false,
      attrRef: null,
      attrKeys: null,
      attrVals: null,
      attrMapSize: -1,
      attrMapKeys: null,
      attrMapVals: null,
      pseudoArr: null,
      kidsLen: Array.isArray(node.childNodes) ? node.childNodes.length : -1,
      kidsSrc,
      kidsChildrenLen,
      childNodesLenAL,
      prevSibs: null,
      prevSibPs: null,
      prevSibLights: null,
      nextSibs: null,
      nextSibPs: null,
      nextSibLights: null,
      descFp: null,
      textFp: null,
    };
    if (style && typeof style === 'object') {
      const keys = [];
      const vals = [];
      const imps = [];
      for (const k in style) {
        if (!ENUM_PROTO_CLEAN && !hasOwnPropFn.call(style, k)) continue;
        if (k === 'cssText' || k === 'length' || k === 'node') continue;
        const raw = style[k];
        if (raw === null || raw === undefined || typeof raw === 'function') continue;
        if (k === '_values') {
          snap.bag = captureBagSnap(raw);
          snap.hasBag = true;
          continue;
        }
        if (typeof raw === 'object') {
          if (raw.value === undefined || raw.value === null) continue;
          keys.push(k);
          vals.push(raw.value);
          imps.push(raw.important === true);
        } else {
          keys.push(k);
          vals.push(raw);
          imps.push(false);
        }
      }
      snap.styleKeys = keys;
      snap.styleVals = vals;
      snap.styleImps = imps;
    }

    const attrs = node.attributes;
    if (attrs && typeof attrs === 'object') {
      snap.attrRef = attrs;
      if (typeof attrs.forEach === 'function' && typeof attrs.get === 'function') {
        snap.attrMapSize = attrs.size;
        const mk = [];
        const mv = [];
        attrs.forEach((v, k) => {
          if (v !== null && typeof v === 'object' || typeof v === 'function') return;
          mk.push(k);
          mv.push(v);
        });
        snap.attrMapKeys = mk;
        snap.attrMapVals = mv;
      } else {
        const aKeys = [];
        const aVals = [];
        for (const k in attrs) {
          if (!ENUM_PROTO_CLEAN && !hasOwnPropFn.call(attrs, k)) continue;
          const v = attrs[k];
          if (v !== null && typeof v === 'object' || typeof v === 'function') continue;
          aKeys.push(k);
          aVals.push(v);
        }
        snap.attrKeys = aKeys;
        snap.attrVals = aVals;
      }
    }

    if (node._pseudo && typeof node._pseudo.forEach === 'function') {
      const ps = [];
      node._pseudo.forEach((p) => ps.push(p));
      ps.sort();
      snap.pseudoArr = ps;
    }
    if (needSiblingSnap) {
      const sibs = captureSiblingFingerprint(node, false);
      if (sibs === null) return null;
      snap.prevSibs = sibs;
      const fps = new Array(sibs.length);
      const lights = new Array(sibs.length);
      for (let i = 0; i < sibs.length; i++) {
        const light = captureLightFastSnap(sibs[i]);
        if (light === null) return null;
        lights[i] = light;
        fps[i] = fingerprintFromLightSnap(light);
      }
      snap.prevSibPs = fps;
      snap.prevSibLights = lights;
      const nsibs = captureSiblingFingerprint(node, true);
      if (nsibs === null) return null;
      snap.nextSibs = nsibs;
      const nfps = new Array(nsibs.length);
      const nlights = new Array(nsibs.length);
      for (let i = 0; i < nsibs.length; i++) {
        const light = captureLightFastSnap(nsibs[i]);
        if (light === null) return null;
        nlights[i] = light;
        nfps[i] = fingerprintFromLightSnap(light);
      }
      snap.nextSibPs = nfps;
      snap.nextSibLights = nlights;
    }
    if (needDescSnap) {
      const desc = captureDescendantFingerprint(node);
      if (desc === null) return null;
      snap.descFp = desc;
    }
    if (needEmptySnap) {
      const tfp = textChildFingerprint(node);
      if (tfp === null) return null;
      snap.textFp = tfp;
    }
    return snap;
  } catch {
    return null;
  }
}

function siblingLightsMatch(node, after, expectedRefs, expectedLights) {
  const parent = node.parentNode;
  if (!parent || typeof parent !== 'object') return expectedRefs.length === 0;
  const kids = kidListOf(parent);
  if (!kids) return expectedRefs.length === 0;
  const len = Math.min(kids.length, 1000000);
  let idx = -1;
  for (let i = 0; i < len; i++) {
    if (kids[i] === node) { idx = i; break; }
  }
  if (idx < 0) return expectedRefs.length === 0;
  let p = 0;
  if (after) {
    for (let i = idx + 1; i < len; i++) {
      const c = kids[i];
      if (!isElementNode(c)) continue;
      if (p >= expectedRefs.length || expectedRefs[p] !== c) return false;
      const light = captureLightFastSnap(c);
      if (light === null || !lightSnapsEqual(light, expectedLights[p])) return false;
      p += 1;
    }
  } else {
    for (let i = 0; i < idx; i++) {
      const c = kids[i];
      if (!isElementNode(c)) continue;
      if (p >= expectedRefs.length || expectedRefs[p] !== c) return false;
      const light = captureLightFastSnap(c);
      if (light === null || !lightSnapsEqual(light, expectedLights[p])) return false;
      p += 1;
    }
  }
  return p === expectedRefs.length;
}

function nodeMatchesSuffix(node, snap) {
  try {
    if (snap.kidsSrc === 'childNodes') {
      if (!Array.isArray(node.childNodes) || node.childNodes.length !== snap.kidsLen) return false;
    } else if (snap.kidsSrc === 'childNodesAL') {
      if (!isArrayLikeKids(node.childNodes) || node.childNodes.length !== snap.childNodesLenAL) return false;
    } else if (snap.kidsSrc === 'children') {
      if (isArrayLikeKids(node.childNodes)) return false;
      if (!isArrayLikeKids(node.children) || node.children.length !== snap.kidsChildrenLen) return false;
    } else if (snap.kidsSrc !== 'none') {
      return false;
    }
    if (snap.prevSibs !== null && snap.prevSibs !== undefined) {
      if (!siblingLightsMatch(node, false, snap.prevSibs, snap.prevSibLights)) return false;
    }
    if (snap.nextSibs !== null && snap.nextSibs !== undefined) {
      if (!siblingLightsMatch(node, true, snap.nextSibs, snap.nextSibLights)) return false;
    }
    if (snap.descFp !== null && snap.descFp !== undefined) {
      const desc = captureDescendantFingerprint(node);
      if (desc === null) return false;
      if (desc.length !== snap.descFp.length) return false;
      for (let i = 0; i < desc.length; i++) {
        if (desc[i] !== snap.descFp[i]) return false;
      }
    }
    if (snap.textFp !== null && snap.textFp !== undefined) {
      if (textChildFingerprint(node) !== snap.textFp) return false;
    }
    return true;
  } catch {
    return false;
  }
}

let mapCheckKeys = null;
let mapCheckVals = null;
let mapCheckIdx = 0;
let mapCheckOk = false;

function mapAttrCheckVisitor(v, k) {
  if (!mapCheckOk) return;
  if (v !== null && typeof v === 'object' || typeof v === 'function') return;
  const i = mapCheckIdx;
  mapCheckIdx += 1;
  if (i >= mapCheckKeys.length || mapCheckKeys[i] !== k || mapCheckVals[i] !== v) {
    mapCheckOk = false;
  }
}

function styleMatchesSnapInput(node, snap) {
  const style = node.style;
  if (typeof style === 'string') {
    if (snap.styleStr !== style) return false;
  } else if (style && typeof style === 'object') {
    if (snap.styleStr !== null) return false;
    if (snap.cssText !== (typeof style.cssText === 'string' ? style.cssText : null)) return false;
    const keys = snap.styleKeys || [];
    const vals = snap.styleVals || [];
    const imps = snap.styleImps || [];
    let i = 0;
    for (const k in style) {
      if (!ENUM_PROTO_CLEAN && !hasOwnPropFn.call(style, k)) continue;
      if (k === 'cssText' || k === 'length' || k === 'node') continue;
      const raw = style[k];
      if (raw === null || raw === undefined || typeof raw === 'function') continue;
      if (k === '_values') {
        if (!snap.hasBag || !bagSnapMatches(raw, snap.bag)) return false;
        continue;
      }
      if (typeof raw === 'object') {
        if (raw.value === undefined || raw.value === null) continue;
        if (i >= keys.length || keys[i] !== k || vals[i] !== raw.value || imps[i] !== (raw.important === true)) return false;
      } else {
        if (i >= keys.length || keys[i] !== k || vals[i] !== raw || imps[i] !== false) return false;
      }
      i += 1;
    }
    if (i !== keys.length) return false;
  } else {
    if (snap.styleKeys && snap.styleKeys.length > 0) return false;
    if (snap.hasBag || snap.cssText !== null) return false;
  }
  return true;
}

function nodeMatchesBaseInputs(node, snap) {
  if (!snap || !node || typeof node !== 'object') return false;
  try {
    if (node.tagName !== snap.tag || node.className !== snap.cls) return false;
    if (snap.idObj || node.id !== snap.id) return false;
    const flags = (node.hidden === true ? 1 : 0) | (node.disabled === true ? 2 : 0) | (node.checked === true ? 4 : 0);
    if (flags !== snap.flags) return false;
    const pEl = isElementNode(node.parentNode) ? node.parentNode : null;
    if (pEl !== snap.parentEl) return false;

    if (!styleMatchesSnapInput(node, snap)) return false;

    const attrs = node.attributes;
    if (snap.attrMapSize >= 0) {
      if (!attrs || attrs !== snap.attrRef || attrs.size !== snap.attrMapSize) return false;
      const prevKeys = mapCheckKeys;
      const prevVals = mapCheckVals;
      const prevIdx = mapCheckIdx;
      const prevOk = mapCheckOk;
      try {
        mapCheckKeys = snap.attrMapKeys;
        mapCheckVals = snap.attrMapVals;
        mapCheckIdx = 0;
        mapCheckOk = true;
        attrs.forEach(mapAttrCheckVisitor);
        return mapCheckOk && mapCheckIdx === mapCheckKeys.length;
      } finally {
        mapCheckKeys = prevKeys;
        mapCheckVals = prevVals;
        mapCheckIdx = prevIdx;
        mapCheckOk = prevOk;
      }
    } else if (snap.attrKeys) {
      if (attrs !== snap.attrRef || !attrs || typeof attrs !== 'object') return false;
      const aKeys = snap.attrKeys;
      const aVals = snap.attrVals;
      let j = 0;
      for (const k in attrs) {
        if (!ENUM_PROTO_CLEAN && !hasOwnPropFn.call(attrs, k)) continue;
        const v = attrs[k];
        if (v !== null && typeof v === 'object' || typeof v === 'function') continue;
        if (j >= aKeys.length || aKeys[j] !== k || aVals[j] !== v) return false;
        j += 1;
      }
      if (j !== aKeys.length) return false;
    } else if (attrs && typeof attrs === 'object') {
      for (const k in attrs) {
        if (!ENUM_PROTO_CLEAN && !hasOwnPropFn.call(attrs, k)) continue;
        const v = attrs[k];
        if (v === null || typeof v === 'object' || typeof v === 'function') continue;
        return false;
      }
    }

    if (snap.pseudoArr) {
      const ps = node._pseudo;
      if (!ps || typeof ps.has !== 'function' || ps.size !== snap.pseudoArr.length) return false;
      for (let i = 0; i < snap.pseudoArr.length; i++) if (!ps.has(snap.pseudoArr[i])) return false;
    } else if (node._pseudo && typeof node._pseudo.size === 'number' && node._pseudo.size > 0) {
      return false;
    }

    const kids = Array.isArray(node.childNodes) ? node.childNodes.length : -1;
    if (kids !== snap.kidsLen) return false;
    return true;
  } catch {
    return false;
  }
}

function nodeMatchesInputs(node, snap) {
  if (!snap || !node || typeof node !== 'object') return false;
  try {
    if (!nodeMatchesBaseInputs(node, snap)) return false;
    return nodeMatchesSuffix(node, snap);
  } catch {
    return false;
  }
}

function nodeKidsSourceMatches(node, snap) {
  if (snap.kidsSrc === 'childNodes') {
    return Array.isArray(node.childNodes) && node.childNodes.length === snap.kidsLen;
  }
  if (snap.kidsSrc === 'childNodesAL') {
    return isArrayLikeKids(node.childNodes) && node.childNodes.length === snap.childNodesLenAL;
  }
  if (snap.kidsSrc === 'children') {
    return !isArrayLikeKids(node.childNodes)
      && isArrayLikeKids(node.children)
      && node.children.length === snap.kidsChildrenLen;
  }
  return snap.kidsSrc === 'none';
}

function nodeMatchesMemoSnap(node, snap, sibSnap, needsSiblingCheck) {
  if (!snap || !node || typeof node !== 'object') return false;
  try {
    if (!nodeMatchesBaseInputs(node, snap)) return false;
    if (!nodeKidsSourceMatches(node, snap)) return false;
    if (needsSiblingCheck !== false
      && ((snap.prevSibs !== null && snap.prevSibs !== undefined)
        || (snap.nextSibs !== null && snap.nextSibs !== undefined))) {
      if (!sibSnap) return false;
      if (snap.prevSibs !== null && snap.prevSibs !== undefined && !sibSnap.prev) return false;
      if (snap.nextSibs !== null && snap.nextSibs !== undefined && !sibSnap.next) return false;
      if (!fastSiblingContextMatches(node, sibSnap)) return false;
    }
    if (snap.descFp !== null && snap.descFp !== undefined) {
      const desc = captureDescendantFingerprint(node);
      if (desc === null || desc.length !== snap.descFp.length) return false;
      for (let i = 0; i < desc.length; i++) if (desc[i] !== snap.descFp[i]) return false;
    }
    if (snap.textFp !== null && snap.textFp !== undefined) {
      if (textChildFingerprint(node) !== snap.textFp) return false;
    }
    return true;
  } catch {
    return false;
  }
}

const EMPTY_SNAP_LIST = Object.freeze([]);

function plainAttrParts(attrs) {
  let parts = null;
  for (const k in attrs) {
    if (!ENUM_PROTO_CLEAN && !hasOwnPropFn.call(attrs, k)) continue;
    const v = attrs[k];
    if (v !== null && typeof v === 'object' || typeof v === 'function') continue;
    if (parts === null) parts = [];
    parts.push(`${k}=${v}`);
  }
  if (parts !== null && parts.length > 1) parts.sort();
  return parts;
}

function computeLightFastSnap(node) {
  try {
    const cls = typeof node.className === 'string' ? node.className : '';
    const tag = typeof node.tagName === 'string' ? node.tagName : '';
    const rawId = node.id;
    let idPart = '';
    if (rawId !== null && typeof rawId === 'object') idPart = '?';
    else if (rawId !== undefined && rawId !== null) idPart = String(rawId);
    const flags = (node.hidden === true ? 1 : 0) | (node.disabled === true ? 2 : 0) | (node.checked === true ? 4 : 0);
    const attrs = node.attributes;
    let attrKind = 0;
    let attrPairs = null;
    if (attrs && typeof attrs === 'object') {
      if (typeof attrs.forEach === 'function' && typeof attrs.get === 'function') {
        attrKind = 1;
        let pairs = null;
        attrs.forEach((v, k) => {
          if (v !== null && typeof v === 'object' || typeof v === 'function') return;
          if (pairs === null) pairs = [];
          pairs.push(`${k}=${v}`);
        });
        attrPairs = pairs === null ? EMPTY_SNAP_LIST : pairs;
      } else {
        attrKind = 2;
        const parts = plainAttrParts(attrs);
        attrPairs = parts === null ? EMPTY_SNAP_LIST : parts;
      }
    }
    const style = node.style;
    let styleKind = 0;
    let styleStr = null;
    let styleEntries = null;
    if (typeof style === 'string') {
      styleKind = 1;
      styleStr = style;
    } else if (style && typeof style === 'object') {
      styleKind = 2;
      const parts = styleFingerprintParts(style);
      styleEntries = parts === null ? EMPTY_SNAP_LIST : parts;
    }
    return { tag, idPart, cls, flags, attrKind, attrPairs, styleKind, styleStr, styleEntries };
  } catch {
    return null;
  }
}

function captureLightFastSnap(node) {
  if (node === null || (typeof node !== 'object' && typeof node !== 'function')) return computeLightFastSnap(node);
  const cached = lightFastSnapCache.get(node);
  if (cached !== undefined) return cached;
  const snap = computeLightFastSnap(node);
  if (snap !== null) lightFastSnapCache.set(node, snap);
  return snap;
}

function fingerprintFromLightSnap(light) {
  const cached = lightSnapFpCache.get(light);
  if (cached !== undefined) return cached;
  let hid = '';
  if (light.attrKind === 1) {
    const pairs = light.attrPairs;
    if (pairs.length === 1) hid = pairs[0];
    else if (pairs.length > 1) hid = pairs.slice().sort().join('|');
  } else if (light.attrKind === 2) {
    const pairs = light.attrPairs;
    if (pairs.length > 0) hid = pairs.join('|');
  }
  let styleFp = '';
  if (light.styleKind === 1) styleFp = `~${light.styleStr}`;
  else if (light.styleKind === 2 && light.styleEntries.length > 0) styleFp = light.styleEntries.join(';');
  const fp = `${light.tag}#${light.idPart}.${light.cls}@${hid}~${styleFp}~${light.flags}`;
  lightSnapFpCache.set(light, fp);
  return fp;
}

function lightSnapsEqual(a, b) {
  if (a === b) return true;
  if (a.tag !== b.tag || a.idPart !== b.idPart || a.cls !== b.cls || a.flags !== b.flags) return false;
  if (a.attrKind !== b.attrKind || a.styleKind !== b.styleKind) return false;
  if (a.attrKind !== 0) {
    const ap = a.attrPairs;
    const bp = b.attrPairs;
    if (ap.length !== bp.length) return false;
    for (let i = 0; i < ap.length; i++) {
      if (ap[i] !== bp[i]) return false;
    }
  }
  if (a.styleKind === 1) {
    if (a.styleStr !== b.styleStr) return false;
  } else if (a.styleKind === 2) {
    const ae = a.styleEntries;
    const be = b.styleEntries;
    if (ae.length !== be.length) return false;
    for (let i = 0; i < ae.length; i++) {
      if (ae[i] !== be[i]) return false;
    }
  }
  return true;
}

function lightFastSnapMatches(node, snap) {
  if (!snap) return false;
  const live = captureLightFastSnap(node);
  return live !== null && lightSnapsEqual(live, snap);
}

function captureSiblingFastList(node, after) {
  const out = [];
  try {
    const parent = node.parentNode;
    if (!parent || typeof parent !== 'object') return out;
    const kids = kidListOf(parent);
    if (!kids) return out;
    const len = Math.min(kids.length, 1000000);
    let idx = -1;
    for (let i = 0; i < len; i++) {
      if (kids[i] === node) { idx = i; break; }
    }
    if (idx < 0) return out;
    if (after) {
      for (let i = idx + 1; i < len; i++) {
        if (!isElementNode(kids[i])) continue;
        const light = captureLightFastSnap(kids[i]);
        if (!light) return null;
        out.push({ ref: kids[i], light });
      }
    } else {
      for (let i = 0; i < idx; i++) {
        if (!isElementNode(kids[i])) continue;
        const light = captureLightFastSnap(kids[i]);
        if (!light) return null;
        out.push({ ref: kids[i], light });
      }
    }
  } catch {
    return null;
  }
  return out;
}

function captureMemoSiblingSnaps(chain, entries, sibNeeds) {
  const out = new Array(chain.length);
  for (let i = 0; i < chain.length; i++) {
    if (sibNeeds && sibNeeds[i] === false) {
      out[i] = null;
      continue;
    }
    const entry = entries[i];
    const snap = entry && entry.inputSnap;
    if (!snap) return null;
    const wantsPrev = snap.prevSibs !== null && snap.prevSibs !== undefined;
    const wantsNext = snap.nextSibs !== null && snap.nextSibs !== undefined;
    if (!wantsPrev && !wantsNext) { out[i] = null; continue; }
    let prev = null;
    let next = null;
    if (wantsPrev) {
      prev = captureSiblingFastList(chain[i], false);
      if (prev === null) return null;
    }
    if (wantsNext) {
      next = captureSiblingFastList(chain[i], true);
      if (next === null) return null;
    }
    out[i] = { prev, next };
  }
  return out;
}

function fastSiblingContextMatches(node, sibSnap) {
  try {
    const wantsPrev = sibSnap.prev !== null && sibSnap.prev !== undefined;
    const wantsNext = sibSnap.next !== null && sibSnap.next !== undefined;
    if (!wantsPrev && !wantsNext) return true;
    const parent = node.parentNode;
    const kids = parent && typeof parent === 'object' ? kidListOf(parent) : null;
    let idx = -1;
    if (kids) {
      const len = Math.min(kids.length, 1000000);
      for (let i = 0; i < len; i++) if (kids[i] === node) { idx = i; break; }
    }
    if (wantsPrev) {
      const want = sibSnap.prev;
      if (idx < 0) {
        if (want.length !== 0) return false;
      } else {
        let p = 0;
        for (let i = 0; i < idx; i++) {
          const c = kids[i];
          if (!isElementNode(c)) continue;
          if (p >= want.length || want[p].ref !== c || !lightFastSnapMatches(c, want[p].light)) return false;
          p += 1;
        }
        if (p !== want.length) return false;
      }
    }
    if (wantsNext) {
      const want = sibSnap.next;
      if (idx < 0) {
        if (want.length !== 0) return false;
      } else {
        const len = Math.min(kids.length, 1000000);
        let n = 0;
        for (let i = idx + 1; i < len; i++) {
          const c = kids[i];
          if (!isElementNode(c)) continue;
          if (n >= want.length || want[n].ref !== c || !lightFastSnapMatches(c, want[n].light)) return false;
          n += 1;
        }
        if (n !== want.length) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function splitClassTokens(raw) {
  if (typeof raw !== 'string' || raw === '') return [];
  const out = [];
  for (const part of raw.split(/[\t\n\f\r ]+/)) if (part) out.push(part);
  return out;
}

const SIBLING_STRUCTURAL_PSEUDOS = new Set([
  'first-child', 'last-child', 'only-child',
  'first-of-type', 'last-of-type', 'only-of-type',
  'nth-child', 'nth-last-child', 'nth-of-type', 'nth-last-of-type',
]);

function compoundHasSiblingStructural(simples) {
  if (!Array.isArray(simples)) return false;
  for (const s of simples) {
    if (!s || typeof s !== 'object') continue;
    if (s.kind === 'pseudo') {
      if (SIBLING_STRUCTURAL_PSEUDOS.has(s.name)) return true;
      if (Array.isArray(s.selectors)) {
        for (const inner of s.selectors) {
          if (inner && Array.isArray(inner.parts)) {
            for (const part of inner.parts) if (compoundHasSiblingStructural(part && part.simples)) return true;
          } else if (inner && Array.isArray(inner.simples)) {
            if (compoundHasSiblingStructural(inner.simples)) return true;
          }
        }
      }
    }
  }
  return false;
}

function nodeNeedsSiblingMemoCheck(summary, node) {
  if (!summary || summary.siblingAlways) return true;
  const filters = summary.siblingFilters;
  if (!filters || filters.length === 0) return false;
  for (let i = 0; i < filters.length; i++) {
    if (subjectFilterMatchesNode(filters[i], node)) return true;
  }
  return false;
}

const EXPANSION_STATE_LIKE_PSEUDOS = new Set([
  'hover', 'active', 'focus', 'focus-visible', 'focus-within',
  'checked', 'disabled', 'enabled',
]);
const EXPANSION_FANOUT_MASK = DIRTY.CLASS | DIRTY.SUBTREE;
const MAX_EXPANSION_SELECTOR_DEPTH = 64;
const MAX_EXPANSION_VISITED = 1000000;

function buildSubjectFilter(simples) {
  let tag = null;
  const classes = [];
  const ids = [];
  if (!Array.isArray(simples)) return null;
  for (const s of simples) {
    if (!s || typeof s !== 'object') continue;
    if (s.kind === 'type' && typeof s.name === 'string') {
      if (tag === null) tag = s.name.toUpperCase();
    } else if (s.kind === 'class' && typeof s.name === 'string') {
      classes.push(s.name);
    } else if (s.kind === 'id' && typeof s.name === 'string') {
      ids.push(s.name);
    }
  }
  if (tag === null && classes.length === 0 && ids.length === 0) return null;
  return { tag, classes, ids };
}

function newExpansionPartDesc() {
  return {
    tag: null,
    classes: new Set(),
    ids: new Set(),
    attrs: new Set(),
    topClasses: new Set(),
    topIds: new Set(),
    topAttrs: new Set(),
    pseudos: new Set(),
    statePseudos: new Set(),
    hasHas: false,
    hasSiblingAnchor: false,
    pseudoSensitive: false,
    structuralSensitive: false,
    unknown: false,
    filter: null,
  };
}

function analyzeExpansionSelector(selector, expansion, depth, visited) {
  if (!selector || typeof selector !== 'object' || depth > MAX_EXPANSION_SELECTOR_DEPTH) return;
  if (visited.has(selector)) return;
  visited.add(selector);
  if (selector.kind === 'list' && Array.isArray(selector.selectors)) {
    for (const sel of selector.selectors) analyzeExpansionSelector(sel, expansion, depth + 1, visited);
    return;
  }
  let parts;
  let combs;
  if (Array.isArray(selector.parts)) {
    parts = selector.parts;
    combs = Array.isArray(selector.combinators) ? selector.combinators : [];
  } else if (Array.isArray(selector.simples)) {
    parts = [{ simples: selector.simples }];
    combs = [];
  } else {
    expansion.unknownComplex = true;
    return;
  }
  if (parts.length === 0 || combs.length !== parts.length - 1) {
    expansion.unknownComplex = true;
    return;
  }
  const partDescs = new Array(parts.length);
  let hasSibling = false;
  for (let i = 0; i < parts.length; i++) {
    const desc = newExpansionPartDesc();
    const part = parts[i];
    if (part && Array.isArray(part.simples)) {
      collectExpansionTokensFromSimples(part.simples, desc, expansion, depth, true, visited);
    } else {
      desc.unknown = true;
    }
    desc.filter = buildSubjectFilter(part && part.simples);
    partDescs[i] = desc;
  }
  for (let i = 0; i < combs.length; i++) {
    if (combs[i] === '+' || combs[i] === '~') hasSibling = true;
  }
  if (hasSibling) {
    expansion.hasSiblingCombinator = true;
    expansion.complexes.push({ parts: partDescs, combinators: combs });
  }
  for (let i = 0; i < parts.length - 1; i++) {
    const comb = combs[i];
    if ((comb === ' ' || comb === '>') && partDescs[i].statePseudos.size > 0) {
      expansion.stateAncestorParts.push(partDescs[i]);
    }
  }
}

function collectExpansionTokensFromSelector(selector, desc, expansion, depth, isTop, visited) {
  if (!selector || typeof selector !== 'object' || depth > MAX_EXPANSION_SELECTOR_DEPTH) {
    desc.unknown = true;
    return;
  }
  if (Array.isArray(selector.selectors) && !Array.isArray(selector.parts) && !Array.isArray(selector.simples)) {
    for (const sel of selector.selectors) {
      collectExpansionTokensFromSelector(sel, desc, expansion, depth + 1, isTop, visited);
    }
    return;
  }
  if (Array.isArray(selector.simples)) {
    collectExpansionTokensFromSimples(selector.simples, desc, expansion, depth, isTop, visited);
    return;
  }
  if (Array.isArray(selector.parts)) {
    for (const part of selector.parts) {
      if (part && Array.isArray(part.simples)) {
        collectExpansionTokensFromSimples(part.simples, desc, expansion, depth, false, visited);
      } else {
        desc.unknown = true;
      }
    }
    return;
  }
  desc.unknown = true;
}

function collectExpansionTokensFromSimples(simples, desc, expansion, depth, isTop, visited) {
  if (!Array.isArray(simples) || depth > MAX_EXPANSION_SELECTOR_DEPTH) {
    desc.unknown = true;
    return;
  }
  for (const s of simples) {
    if (!s || typeof s !== 'object') {
      desc.unknown = true;
      continue;
    }
    if (s.kind === 'type') {
      if (isTop && desc.tag === null && typeof s.name === 'string') desc.tag = s.name.toUpperCase();
    } else if (s.kind === 'universal') {
      // universal imposes no token constraint
    } else if (s.kind === 'class') {
      if (typeof s.name === 'string') {
        desc.classes.add(s.name);
        if (isTop) desc.topClasses.add(s.name);
      } else {
        desc.unknown = true;
      }
    } else if (s.kind === 'id') {
      if (typeof s.name === 'string') {
        desc.ids.add(s.name);
        if (isTop) desc.topIds.add(s.name);
      } else {
        desc.unknown = true;
      }
    } else if (s.kind === 'attr') {
      if (typeof s.name === 'string') {
        const attr = s.name.toLowerCase();
        desc.attrs.add(attr);
        if (isTop) desc.topAttrs.add(attr);
      } else {
        desc.unknown = true;
      }
    } else if (s.kind === 'pseudo') {
      const name = s.name;
      if (typeof name !== 'string') {
        desc.unknown = true;
        continue;
      }
      desc.pseudos.add(name);
      if (EXPANSION_STATE_LIKE_PSEUDOS.has(name)) {
        desc.statePseudos.add(name);
        desc.pseudoSensitive = true;
        expansion.stateRules = true;
      }
      if (name === 'empty') {
        desc.structuralSensitive = true;
        desc.pseudoSensitive = true;
        expansion.structuralEmpty = true;
      }
      if (SIBLING_STRUCTURAL_PSEUDOS.has(name)) {
        desc.structuralSensitive = true;
        desc.pseudoSensitive = true;
        expansion.structuralPosition = true;
        if (Array.isArray(s.of) && s.of.length > 0) expansion.structuralOfSet = true;
      }
      if (name === 'has') {
        desc.hasHas = true;
        desc.pseudoSensitive = true;
        expansion.hasRules = true;
        const rels = [];
        if (Array.isArray(s.relatives) && s.relatives.length > 0) {
          for (const rel of s.relatives) {
            if (rel && typeof rel === 'object') {
              rels.push({ anchor: typeof rel.anchor === 'string' ? rel.anchor : ' ', selector: rel.selector });
            }
          }
        } else if (Array.isArray(s.selectors)) {
          for (const sel of s.selectors) rels.push({ anchor: ' ', selector: sel });
        }
        for (const rel of rels) {
          if (rel.anchor === '+' || rel.anchor === '~') {
            expansion.hasSiblingAnchor = true;
            desc.hasSiblingAnchor = true;
          }
          if (rel.selector) {
            collectExpansionTokensFromSelector(rel.selector, desc, expansion, depth + 1, false, visited);
            analyzeExpansionSelector(rel.selector, expansion, depth + 1, visited);
          }
        }
      } else {
        if (Array.isArray(s.selectors)) {
          for (const inner of s.selectors) {
            collectExpansionTokensFromSelector(inner, desc, expansion, depth + 1, false, visited);
            analyzeExpansionSelector(inner, expansion, depth + 1, visited);
          }
        }
        if (Array.isArray(s.of)) {
          for (const inner of s.of) {
            collectExpansionTokensFromSelector(inner, desc, expansion, depth + 1, false, visited);
            analyzeExpansionSelector(inner, expansion, depth + 1, visited);
          }
        }
      }
    } else {
      desc.unknown = true;
    }
  }
}

function emptyExpansionPlan() {
  return {
    hasSiblingCombinator: false,
    complexes: [],
    stateAncestorParts: [],
    structuralPosition: false,
    structuralEmpty: false,
    structuralOfSet: false,
    hasRules: false,
    hasSiblingAnchor: false,
    stateRules: false,
    unknownComplex: false,
  };
}

function buildInvalidationSummary(rules, pseudoRules) {
  const summary = {
    narrowable: true,
    classAnc: new Map(),
    idAnc: new Map(),
    attrAnc: new Map(),
    classAttrAnc: new Set(),
    idAttrAnc: new Set(),
    siblingFilters: [],
    siblingAlways: false,
    groupCount: 0,
    expansion: emptyExpansionPlan(),
  };
  const expansion = summary.expansion;
  const expansionVisited = new WeakSet();
  const addToMap = (map, key, group) => {
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    set.add(group);
  };
  const collectSimpleTokens = (simples, acc) => {
    if (!Array.isArray(simples)) { summary.narrowable = false; return; }
    for (const s of simples) {
      if (!s || typeof s !== 'object') { summary.narrowable = false; continue; }
      if (s.kind === 'class') acc.classes.add(s.name);
      else if (s.kind === 'id') acc.ids.add(s.name);
      else if (s.kind === 'attr') acc.attrs.add(String(s.name).toLowerCase());
      else if (s.kind === 'pseudo') {
        if (s.name === 'has') summary.narrowable = false;
        if (Array.isArray(s.of)) summary.narrowable = false;
        if (Array.isArray(s.selectors)) {
          for (const inner of s.selectors) {
            if (inner && Array.isArray(inner.parts)) {
              for (const part of inner.parts) collectSimpleTokens(part && part.simples, acc);
            } else if (inner && Array.isArray(inner.simples)) {
              collectSimpleTokens(inner.simples, acc);
            } else {
              summary.narrowable = false;
            }
          }
        }
      } else if (s.kind !== 'type' && s.kind !== 'universal') {
        summary.narrowable = false;
      }
    }
  };
  const scanList = (list) => {
    if (!Array.isArray(list)) return;
    for (const rule of list) {
      const sels = rule && rule.ast && Array.isArray(rule.ast.selectors) ? rule.ast.selectors : null;
      if (!sels) { summary.narrowable = false; continue; }
      for (const cx of sels) {
        if (cx && typeof cx === 'object') analyzeExpansionSelector(cx, expansion, 0, expansionVisited);
        if (!cx || !Array.isArray(cx.parts) || !Array.isArray(cx.combinators)) {
          summary.narrowable = false;
          continue;
        }
        const parts = cx.parts;
        const combs = cx.combinators;
        if (parts.length === 0 || combs.length !== parts.length - 1) {
          summary.narrowable = false;
          continue;
        }
        const group = {
          filter: buildSubjectFilter(parts[parts.length - 1] && parts[parts.length - 1].simples),
          pseudoElement: cx.pseudoElement || null,
        };
        summary.groupCount += 1;
        for (let i = 0; i < parts.length; i++) {
          const part = parts[i];
          let siblingDep = false;
          if (i > 0 && (combs[i - 1] === '+' || combs[i - 1] === '~')) siblingDep = true;
          if (!siblingDep && compoundHasSiblingStructural(part && part.simples)) siblingDep = true;
          if (siblingDep) {
            const filter = buildSubjectFilter(part && part.simples);
            if (!filter) summary.siblingAlways = true;
            else summary.siblingFilters.push(filter);
          }
        }
        for (let i = 0; i < parts.length - 1; i++) {
          const comb = combs[i];
          if (comb === ' ' || comb === '>') {
            const acc = { classes: new Set(), ids: new Set(), attrs: new Set() };
            collectSimpleTokens(parts[i] && parts[i].simples, acc);
            for (const c of acc.classes) addToMap(summary.classAnc, c, group);
            for (const id of acc.ids) addToMap(summary.idAnc, id, group);
            for (const attr of acc.attrs) {
              addToMap(summary.attrAnc, attr, group);
              if (attr === 'class') summary.classAttrAnc.add(group);
              else if (attr === 'id') summary.idAttrAnc.add(group);
            }
          } else if (comb !== '+' && comb !== '~') {
            summary.narrowable = false;
          }
        }
      }
    }
  };
  scanList(rules);
  scanList(pseudoRules);
  if (!summary.narrowable) summary.siblingAlways = true;
  return summary;
}

function subjectFilterMatchesNode(filter, node) {
  if (!filter) return true;
  if (filter.tag !== null) {
    const tag = typeof node.tagName === 'string' ? node.tagName : '';
    if (tag.toUpperCase() !== filter.tag) return false;
  }
  if (filter.classes.length > 0) {
    const cls = getClassName(node);
    if (!cls) return false;
    const tokens = splitClassTokens(cls);
    for (let i = 0; i < filter.classes.length; i++) {
      if (!tokens.includes(filter.classes[i])) return false;
    }
  }
  if (filter.ids.length > 0) {
    let idVal = '';
    if (typeof node.id === 'string' && node.id) idVal = node.id;
    else {
      const attrId = getAttribute(node, 'id');
      idVal = attrId === null ? '' : attrId;
    }
    for (let i = 0; i < filter.ids.length; i++) {
      if (idVal !== filter.ids[i]) return false;
    }
  }
  return true;
}

function normalizeExpansionDirtyMask(rawMask) {
  if (typeof rawMask !== 'number' || !Number.isFinite(rawMask)) return DIRTY_MASK;
  if (rawMask === 0) return 0;
  const n = Math.trunc(rawMask);
  if (!Number.isFinite(n) || n <= 0) return DIRTY_MASK;
  const clamped = n & DIRTY_MASK;
  return clamped === 0 ? DIRTY_MASK : clamped;
}

function isExpansionVNodeLike(value) {
  if (!value || typeof value !== 'object') return false;
  if (typeof value.tagName === 'string') return true;
  if (typeof value.nodeType === 'number') return true;
  if (Array.isArray(value.childNodes)) return true;
  if (value.attributes && typeof value.attributes === 'object') return true;
  return Object.prototype.hasOwnProperty.call(value, 'parentNode');
}

function parentElementOfNode(node) {
  let cur = node ? node.parentNode : null;
  let guard = 0;
  while (cur && typeof cur === 'object' && guard < 100000) {
    if (isElementNode(cur)) return cur;
    cur = cur.parentNode;
    guard += 1;
  }
  return null;
}

function nextElementSiblingOf(node) {
  if (!node || typeof node !== 'object') return null;
  const parent = node.parentNode;
  const kids = parent && typeof parent === 'object' ? kidListOf(parent) : null;
  if (!kids) return null;
  const len = Math.min(kids.length, 1000000);
  let idx = -1;
  for (let i = 0; i < len; i++) {
    if (kids[i] === node) { idx = i; break; }
  }
  if (idx < 0) return null;
  for (let i = idx + 1; i < len; i++) {
    if (isElementNode(kids[i])) return kids[i];
  }
  return null;
}

function collectElementDescendantsInto(node, out) {
  const kids = kidListOf(node);
  if (!kids) return;
  const len = Math.min(kids.length, 1000000);
  for (let i = len - 1; i >= 0; i--) {
    if (isElementNode(kids[i])) out.push(kids[i]);
  }
  let idx = 0;
  while (idx < out.length) {
    const cur = out[idx];
    idx += 1;
    const ck = kidListOf(cur);
    if (!ck) continue;
    const clen = Math.min(ck.length, 1000000);
    for (let i = clen - 1; i >= 0; i--) {
      if (isElementNode(ck[i])) out.push(ck[i]);
    }
  }
}

function expansionBaseMatches(part, node) {
  if (!part || typeof part !== 'object' || part.unknown) return true;
  const tag = node && typeof node.tagName === 'string' ? node.tagName.toUpperCase() : '';
  if (part.tag !== null && part.tag !== tag) return false;
  if (part.topClasses.size > 0) {
    const tokens = splitClassTokens(getClassName(node) || '');
    for (const c of part.topClasses) if (!tokens.includes(c)) return false;
  }
  if (part.topIds.size > 0) {
    let idVal = '';
    if (node && typeof node.id === 'string' && node.id) idVal = node.id;
    else {
      const attrId = node ? getAttribute(node, 'id') : null;
      idVal = attrId === null || attrId === undefined ? '' : String(attrId);
    }
    for (const id of part.topIds) if (idVal !== id) return false;
  }
  if (part.topAttrs.size > 0) {
    for (const a of part.topAttrs) {
      if (a === 'class') {
        const cls = getClassName(node);
        const attrCls = node ? getAttribute(node, 'class') : null;
        if (!(typeof cls === 'string' && cls.length > 0) && (attrCls === null || attrCls === undefined)) return false;
      } else if (node ? getAttribute(node, a) === null : true) {
        return false;
      }
    }
  }
  return true;
}

function describeExpansionNodeChange(node, snap) {
  const info = {
    hasSnap: !!snap,
    unknown: false,
    classChanged: false,
    changedClassTokens: [],
    idChanged: false,
    oldId: '',
    newId: '',
    changedAttrs: new Set(),
    flagsChanged: false,
    styleChanged: false,
    childListChanged: false,
  };
  if (!node || typeof node !== 'object') { info.unknown = true; return info; }
  if (!snap) { info.unknown = true; return info; }
  try {
    if (typeof node.tagName === 'string' && node.tagName !== snap.tag) info.unknown = true;
    const oldAttrs = snapshotAttrPairs(snap);
    const newAttrs = liveAttrPairs(node);
    for (const [k, v] of oldAttrs) {
      if (!newAttrs.has(k) || newAttrs.get(k) !== v) info.changedAttrs.add(k);
    }
    for (const k of newAttrs.keys()) {
      if (!oldAttrs.has(k)) info.changedAttrs.add(k);
    }
    let oldClassRaw;
    if (oldAttrs.has('class')) oldClassRaw = String(oldAttrs.get('class'));
    else oldClassRaw = typeof snap.cls === 'string' ? snap.cls : '';
    let newClassRaw;
    if (newAttrs.has('class')) newClassRaw = String(newAttrs.get('class'));
    else if (typeof node.className === 'string') newClassRaw = node.className;
    else {
      const viaList = getClassName(node);
      if (viaList) info.unknown = true;
      newClassRaw = viaList || '';
    }
    info.classChanged = oldClassRaw !== newClassRaw;
    if (info.classChanged) {
      const oldTokens = splitClassTokens(oldClassRaw);
      const newTokens = splitClassTokens(newClassRaw);
      const oldSet = new Set(oldTokens);
      const newSet = new Set(newTokens);
      for (const t of oldSet) if (!newSet.has(t)) info.changedClassTokens.push(t);
      for (const t of newSet) if (!oldSet.has(t)) info.changedClassTokens.push(t);
    }
    if (snap.idObj || (node.id !== null && node.id !== undefined && typeof node.id === 'object')) {
      info.unknown = true;
    } else {
      let oldId;
      if (typeof snap.id === 'string' && snap.id) oldId = snap.id;
      else if (oldAttrs.has('id')) oldId = String(oldAttrs.get('id'));
      else oldId = '';
      let newId;
      if (typeof node.id === 'string' && node.id) newId = node.id;
      else if (newAttrs.has('id')) newId = String(newAttrs.get('id'));
      else newId = '';
      if (oldId !== newId) {
        info.idChanged = true;
        info.oldId = oldId;
        info.newId = newId;
      }
    }
    const flagsNow = (node.hidden === true ? 1 : 0) | (node.disabled === true ? 2 : 0) | (node.checked === true ? 4 : 0);
    info.flagsChanged = flagsNow !== snap.flags;
    info.styleChanged = !styleMatchesSnapInput(node, snap);
    info.childListChanged = !nodeKidsSourceMatches(node, snap);
  } catch {
    info.unknown = true;
  }
  return info;
}

function expansionPartCouldChange(part, node, info, mask) {
  if (!part || typeof part !== 'object') return true;
  if (part.unknown) return true;
  const tag = node && typeof node.tagName === 'string' ? node.tagName.toUpperCase() : '';
  if (part.tag !== null && part.tag !== tag) return false;
  const stateBits = (mask & DIRTY.PSEUDO_CLASS) !== 0;
  const childListish = (mask & (DIRTY.CHILD_LIST | DIRTY.REMOVE)) !== 0;
  const subtreeish = (mask & DIRTY.SUBTREE) !== 0;
  const hasTokenConstraint = part.classes.size > 0 || part.ids.size > 0 || part.attrs.size > 0;
  if (!info || !info.hasSnap || info.unknown) {
    if (stateBits && part.pseudoSensitive) return expansionBaseMatches(part, node);
    if ((childListish || subtreeish) && (part.structuralSensitive || part.hasHas)) {
      return expansionBaseMatches(part, node);
    }
    if ((mask & (DIRTY.CLASS | DIRTY.ATTR | DIRTY.TEXT | DIRTY.CHILD_LIST | DIRTY.REMOVE | DIRTY.SUBTREE | DIRTY.PSEUDO_CLASS)) !== 0) {
      if (!hasTokenConstraint && part.statePseudos.size === 0 && !part.structuralSensitive && !part.hasHas) return false;
      return expansionBaseMatches(part, node);
    }
    return false;
  }
  let changed = false;
  if (info.classChanged) {
    for (const t of info.changedClassTokens) {
      if (part.classes.has(t)) { changed = true; break; }
    }
    if (!changed && part.attrs.has('class')) changed = true;
  }
  if (!changed && info.changedAttrs.size > 0) {
    for (const a of info.changedAttrs) {
      if (part.attrs.has(a)) { changed = true; break; }
      if ((a === 'checked' || a === 'disabled')
        && (part.pseudos.has('checked') || part.pseudos.has('disabled') || part.pseudos.has('enabled'))) {
        changed = true;
        break;
      }
      if (a === 'hidden' && part.attrs.has('hidden')) { changed = true; break; }
    }
  }
  if (!changed && info.idChanged) {
    if (part.ids.has(info.oldId) || part.ids.has(info.newId) || part.attrs.has('id')) changed = true;
  }
  if (!changed && info.flagsChanged) {
    if (part.pseudos.has('checked') || part.pseudos.has('disabled') || part.pseudos.has('enabled')) changed = true;
    if (part.attrs.has('checked') || part.attrs.has('disabled') || part.attrs.has('hidden')) changed = true;
  }
  if (!changed && info.styleChanged && part.attrs.has('style')) changed = true;
  if (stateBits && part.pseudoSensitive && expansionBaseMatches(part, node)) changed = true;
  if ((childListish || subtreeish) && part.structuralSensitive && expansionBaseMatches(part, node)) changed = true;
  if (childListish && part.hasHas && expansionBaseMatches(part, node)) changed = true;
  return changed;
}

function propagateSiblingExpansion(startNode, partIndex, complex, addRecord) {
  let current = [startNode];
  const seen = new Set();
  let guard = 0;
  const parts = complex.parts;
  const combs = complex.combinators;
  for (let q = partIndex + 1; q < parts.length; q++) {
    const comb = combs[q - 1];
    const part = parts[q];
    const filter = part && part.filter ? part.filter : null;
    const next = [];
    for (let ci = 0; ci < current.length; ci++) {
      const el = current[ci];
      if (!el || !isElementNode(el)) continue;
      guard += 1;
      if (guard > MAX_EXPANSION_VISITED) return;
      if (comb === '+' || comb === '~') {
        let sib = nextElementSiblingOf(el);
        while (sib) {
          guard += 1;
          if (guard > MAX_EXPANSION_VISITED) return;
          if (subjectFilterMatchesNode(filter, sib)) {
            if (!seen.has(sib)) {
              seen.add(sib);
              addRecord(sib, EXPANSION_FANOUT_MASK);
            }
            next.push(sib);
          }
          if (comb === '+') break;
          sib = nextElementSiblingOf(sib);
        }
      } else if (comb === ' ' || comb === '>') {
        const stack = [];
        if (comb === '>') {
          const kids = kidListOf(el);
          if (kids) {
            const len = Math.min(kids.length, 1000000);
            for (let i = len - 1; i >= 0; i--) if (isElementNode(kids[i])) stack.push(kids[i]);
          }
        } else {
          collectElementDescendantsInto(el, stack);
        }
        while (stack.length > 0) {
          guard += 1;
          if (guard > MAX_EXPANSION_VISITED) return;
          const d = stack.pop();
          if (subjectFilterMatchesNode(filter, d)) {
            if (!seen.has(d)) {
              seen.add(d);
              addRecord(d, EXPANSION_FANOUT_MASK);
            }
            next.push(d);
          }
        }
      } else {
        return;
      }
    }
    if (next.length === 0) break;
    current = next;
  }
}

function snapshotAttrPairs(snap) {
  const out = new Map();
  if (!snap) return out;
  if (Array.isArray(snap.attrMapKeys)) {
    for (let i = 0; i < snap.attrMapKeys.length; i++) out.set(String(snap.attrMapKeys[i]).toLowerCase(), snap.attrMapVals[i]);
    return out;
  }
  if (Array.isArray(snap.attrKeys)) {
    for (let i = 0; i < snap.attrKeys.length; i++) out.set(String(snap.attrKeys[i]).toLowerCase(), snap.attrVals[i]);
    return out;
  }
  return out;
}

function liveAttrPairs(node) {
  const out = new Map();
  const attrs = node.attributes;
  if (!attrs || typeof attrs !== 'object') return out;
  if (typeof attrs.forEach === 'function' && typeof attrs.get === 'function') {
    attrs.forEach((v, k) => {
      if (v !== null && typeof v === 'object' || typeof v === 'function') return;
      out.set(String(k).toLowerCase(), v);
    });
    return out;
  }
  for (const k in attrs) {
    if (!ENUM_PROTO_CLEAN && !hasOwnPropFn.call(attrs, k)) continue;
    const v = attrs[k];
    if (v !== null && typeof v === 'object' || typeof v === 'function') continue;
    out.set(String(k).toLowerCase(), v);
  }
  return out;
}

function classifyDirtyNodeChange(node, snap, needSiblingSnap, needDescSnap, needEmptySnap) {
  const fallback = {
    fullFallback: true,
    classChanged: false,
    changedClassTokens: null,
    idChanged: false,
    oldId: '',
    newId: '',
    changedAttrs: null,
    styleChanged: false,
  };
  if (!snap || !node || typeof node !== 'object') return fallback;
  try {
    if (node.tagName !== snap.tag) return fallback;
    const pEl = isElementNode(node.parentNode) ? node.parentNode : null;
    if (pEl !== snap.parentEl) return fallback;
    const flags = (node.hidden === true ? 1 : 0) | (node.disabled === true ? 2 : 0) | (node.checked === true ? 4 : 0);
    if (flags !== snap.flags) return fallback;
    const kidsLen = Array.isArray(node.childNodes) ? node.childNodes.length : -1;
    if (kidsLen !== snap.kidsLen) return fallback;
    if (!nodeKidsSourceMatches(node, snap)) return fallback;
    if (snap.pseudoArr) {
      const ps = node._pseudo;
      if (!ps || typeof ps.has !== 'function' || ps.size !== snap.pseudoArr.length) return fallback;
      for (let i = 0; i < snap.pseudoArr.length; i++) if (!ps.has(snap.pseudoArr[i])) return fallback;
    } else if (node._pseudo && typeof node._pseudo.size === 'number' && node._pseudo.size > 0) {
      return fallback;
    }
    if ((snap.prevSibs !== null && snap.prevSibs !== undefined)
      || (snap.nextSibs !== null && snap.nextSibs !== undefined)
      || (snap.descFp !== null && snap.descFp !== undefined)
      || (snap.textFp !== null && snap.textFp !== undefined)) {
      if (!nodeMatchesSuffix(node, snap)) return fallback;
    }
    const styleSame = styleMatchesSnapInput(node, snap);
    const oldAttrs = snapshotAttrPairs(snap);
    const newAttrs = liveAttrPairs(node);
    const changedAttrs = new Set();
    for (const [k, v] of oldAttrs) {
      if (!newAttrs.has(k) || newAttrs.get(k) !== v) changedAttrs.add(k);
    }
    for (const k of newAttrs.keys()) {
      if (!oldAttrs.has(k)) changedAttrs.add(k);
    }
    let oldClassRaw;
    if (oldAttrs.has('class')) oldClassRaw = String(oldAttrs.get('class'));
    else oldClassRaw = typeof snap.cls === 'string' ? snap.cls : '';
    let newClassRaw;
    if (newAttrs.has('class')) newClassRaw = String(newAttrs.get('class'));
    else if (typeof node.className === 'string') newClassRaw = node.className;
    else {
      const viaList = getClassName(node);
      if (viaList) return fallback;
      newClassRaw = '';
    }
    const classChanged = oldClassRaw !== newClassRaw;
    const changedClassTokens = [];
    if (classChanged) {
      const oldTokens = splitClassTokens(oldClassRaw);
      const newTokens = splitClassTokens(newClassRaw);
      const oldSet = new Set(oldTokens);
      const newSet = new Set(newTokens);
      for (const t of oldSet) if (!newSet.has(t)) changedClassTokens.push(t);
      for (const t of newSet) if (!oldSet.has(t)) changedClassTokens.push(t);
    }
    if (snap.idObj) return fallback;
    let oldId;
    if (typeof snap.id === 'string' && snap.id) oldId = snap.id;
    else if (oldAttrs.has('id')) oldId = String(oldAttrs.get('id'));
    else oldId = '';
    if (node.id !== null && node.id !== undefined && typeof node.id === 'object') return fallback;
    let newId;
    if (typeof node.id === 'string' && node.id) newId = node.id;
    else if (newAttrs.has('id')) newId = String(newAttrs.get('id'));
    else newId = '';
    const idChanged = oldId !== newId;
    return {
      fullFallback: false,
      classChanged,
      changedClassTokens,
      idChanged,
      oldId,
      newId,
      changedAttrs,
      styleChanged: !styleSame,
    };
  } catch {
    return fallback;
  }
}

function collectAffectedGroups(summary, change) {
  const affected = new Set();
  if (change.changedClassTokens && change.changedClassTokens.length > 0) {
    for (const token of change.changedClassTokens) {
      const groups = summary.classAnc.get(token);
      if (groups) for (const g of groups) affected.add(g);
    }
  }
  if (change.classChanged) {
    for (const g of summary.classAttrAnc) affected.add(g);
  }
  if (change.idChanged) {
    const oldGroups = summary.idAnc.get(change.oldId);
    if (oldGroups) for (const g of oldGroups) affected.add(g);
    const newGroups = summary.idAnc.get(change.newId);
    if (newGroups) for (const g of newGroups) affected.add(g);
    for (const g of summary.idAttrAnc) affected.add(g);
  }
  if (change.changedAttrs && change.changedAttrs.size > 0) {
    for (const name of change.changedAttrs) {
      const groups = summary.attrAnc.get(name);
      if (groups) for (const g of groups) affected.add(g);
    }
  }
  return affected;
}

function nodePseudoKeyFast(pseudoStates, node, ctx) {
  if (pseudoStates === undefined || pseudoStates === null) return '';
  if (ctx && ctx.pseudoKeyMap) {
    const hit = ctx.pseudoKeyMap.get(node);
    if (hit !== undefined) return hit;
  }
  const key = pseudoStateListKeyJoin(resolvePseudoStates(pseudoStates, node));
  if (ctx) {
    if (!ctx.pseudoKeyMap) ctx.pseudoKeyMap = new Map();
    ctx.pseudoKeyMap.set(node, key);
  }
  return key;
}

// Phase B runtime emission: build the 128-word StyleRecord v2 directly from
// the entry's computed-field bag (the resolver's computed values plus side
// handles) into the resolver's typed side-tables container. No v1 record is
// read. Runs exactly once per computed entry — cache hits reuse the words.
// An unrepresentable computed style yields null words plus the emitter error
// on the entry; it never fails the v1 resolve.
function emitEntryStyleRecordV2(resolver, entry, viewport) {
  try {
    entry.styleRecordV2 = buildStyleRecordV2FromComputed(entry.computedBag, resolver._styleRecordV2Context);
    entry.styleRecordV2Error = null;
  } catch (err) {
    entry.styleRecordV2 = null;
    entry.styleRecordV2Error = err instanceof Error ? err : new Error(String(err));
  }
}

function computeElementEntry(resolver, node, parentEntry, ctx, pseudoKey, pseudoElement = null, depPseudoKey = '') {
  if (resolver._computeSpy) resolver._computeSpy(node, pseudoElement);
  const viewport = ctx.viewport;
  const table = resolver._tables;
  const rec = createStyleRecord();
  const computedBag = createComputedFieldBag();

  const decls = [];
  if (pseudoElement === null) {
    collectMatchingDeclarations(resolver, node, ctx, decls);
    if (resolver._uaDefaults !== false) collectUaDeclarations(node, decls);
    collectInlineDeclarations(node, decls);
  } else {
    collectPseudoDeclarations(resolver, node, pseudoElement, ctx, decls);
  }
  if (decls.length > 1) decls.sort(compareDeclPriority);
  let customWinners = null;
  for (let i = 0; i < decls.length; i++) {
    const d = decls[i];
    const prop = d.prop;
    if (prop.charCodeAt(0) === 45 && prop.charCodeAt(1) === 45) {
      if (customWinners === null) customWinners = new Map();
      customWinners.set(prop, d);
    }
  }

  let rawCustom = parentEntry ? parentEntry.rawCustom : new Map();
  let rawCustomOwned = !parentEntry;
  const ownRawCustom = () => {
    if (!rawCustomOwned) {
      rawCustom = new Map(rawCustom);
      rawCustomOwned = true;
    }
    return rawCustom;
  };
  if (customWinners !== null) {
    for (const [prop, d] of customWinners) {
      // M1282 (CSS Variables 1 §3): custom properties are inherited, and
      // the CSS-wide keywords resolve against that inheritance.
      // `initial` yields the guaranteed-invalid value — represented by
      // deleting the entry so var() takes its fallback (or invalidates
      // the referencing declaration), exactly like a missing property.
      // `inherit` and `unset` (a custom property is inherited, so unset
      // behaves as inherit) keep the parent's inherited entry unchanged.
      const kw = d.value.trim().toLowerCase();
      if (kw === 'initial') {
        if (rawCustom.has(prop)) ownRawCustom().delete(prop);
      } else if (kw === 'inherit' || kw === 'unset') {
        // Keep the inherited entry (already copied above); at the root
        // there is none, so the property stays guaranteed-invalid.
      } else {
        ownRawCustom().set(prop, d.value);
      }
    }
  }
  const lookup = (name) => (rawCustom.has(name) ? rawCustom.get(name) : undefined);

  const parentFontSize = parentEntry ? parentEntry.fontSize : resolver._defaultFontSize;
  const rootFontSize = parentEntry ? parentEntry.rootFontSizeForChildren : resolver._defaultFontSize;
  const parentColor = parentEntry ? parentEntry.color : { r: 0, g: 0, b: 0, a: 1 };
  const sideFilterOpts = {
    currentColor: parentColor,
    lengthCtx: {
      parentFontSize,
      rootFontSize,
      viewport,
      percentBase: viewport.width,
    },
  };
  // `candidates` are already sorted by priority: decls are sorted once above
  // and the normal/side splits below preserve that order.
  const filterSideTableDecls = (candidates) => {
    const sorted = candidates;
    const accepted = new Map();
    for (const d of sorted) {
      const prop = d.prop;
      if (prop.startsWith('--')) {
        accepted.set(prop, d);
        continue;
      }
      if (prop === 'color') {
        let value = resolveVarsFor(rawCustom, d.value, lookup);
        if (value === null) continue;
        value = value.trim();
        if (!value) continue;
        const lowerColor = value.toLowerCase();
        if (isCssWideKeyword(lowerColor)) {
          accepted.set(prop, d);
          continue;
        }
        if (parseColor(value, sideFilterOpts.currentColor) !== null) accepted.set(prop, d);
        else if (!accepted.has(prop)) {
          // An invalid sole color declaration must not block the inherited
          // color used by currentColor filter validation.
        }
        continue;
      }
      if (!isSideTableCascadeProp(prop)) {
        accepted.set(prop, d);
        continue;
      }
      let value = resolveVarsFor(rawCustom, d.value, lookup);
      if (value === null) continue;
      value = value.trim();
      if (!value) continue;
      const lower = value.toLowerCase();
      if (isCssWideKeyword(lower)) {
        accepted.set(prop, d);
        continue;
      }
      if (isShorthand(prop)) {
        if (isValidSideTableShorthandCached(prop, value, sideFilterOpts)) accepted.set(prop, d);
        continue;
      }
      if (isValidSideTableValueCached(prop, value, sideFilterOpts)) accepted.set(prop, d);
    }
    return accepted;
  };
  const normalDecls = [];
  const sideDecls = [];
  for (const d of decls) {
    if (!d.prop.startsWith('--') && isSideTableCascadeProp(d.prop)) sideDecls.push(d);
    else normalDecls.push(d);
  }
  const filteredWinners = filterSideTableDecls(normalDecls);
  // Match buildLonghandMap's input order for the font/font-size pre-scan:
  // filteredWinners.values() preserves first-insertion property order and a
  // stable compareDeclPriority sort keeps that order on equal priorities.
  const ownFontDecls = [];
  for (const d of filteredWinners.values()) {
    if (d.prop === 'font-size' || d.prop === 'font') ownFontDecls.push(d);
  }
  if (ownFontDecls.length > 1) ownFontDecls.sort(compareDeclPriority);
  let ownFontSizeValue = null;
  for (let i = 0; i < ownFontDecls.length; i++) {
    const d = ownFontDecls[i];
    const prop = d.prop;
    let value = resolveVarsFor(rawCustom, d.value, lookup);
    if (value === null) continue;
    value = value.trim();
    if (!value) continue;
    let lower = null;
    const vlen = value.length;
    if (vlen === 7 || vlen === 5 || vlen === 6 || vlen === 12) lower = value.toLowerCase();
    if (lower === 'unset' || lower === 'revert' || lower === 'revert-layer') {
      lower = INHERITED_SET.has(prop) ? 'inherit' : 'initial';
    }
    if (prop === 'font') {
      if (lower === 'initial') {
        for (const lp of shorthandLonghandList(prop)) {
          if (lp === 'font-size') ownFontSizeValue = INHERITED_SET.has(lp) ? 'initial' : null;
        }
        continue;
      }
      if (lower === 'inherit') {
        for (const lp of shorthandLonghandList(prop)) {
          if (lp === 'font-size') ownFontSizeValue = 'inherit';
        }
        continue;
      }
      const expanded = expandShorthand(prop, value);
      if (!expanded || expanded['font-size'] === undefined) continue;
      ownFontSizeValue = expanded['font-size'];
      continue;
    }
    if (lower === 'initial') {
      ownFontSizeValue = INHERITED_SET.has(prop) ? 'initial' : null;
      continue;
    }
    if (lower === 'inherit') {
      ownFontSizeValue = 'inherit';
      continue;
    }
    ownFontSizeValue = value;
  }
  let fontSize = parentFontSize;
  if (ownFontSizeValue !== null) {
    const lv = ownFontSizeValue.length === 7 ? ownFontSizeValue.toLowerCase() : '';
    if (lv === 'initial') fontSize = resolver._defaultFontSize;
    else if (lv !== 'inherit') {
      const v = resolveFontSize(ownFontSizeValue, parentFontSize, rootFontSize, viewport);
      if (v !== null) fontSize = v;
    }
  }
  const rootFontSizeForChildren = parentEntry ? parentEntry.rootFontSizeForChildren : fontSize;
  const remBase = rootFontSizeForChildren;
  sideFilterOpts.lengthCtx.parentFontSize = fontSize;
  sideFilterOpts.lengthCtx.rootFontSize = remBase;
  const acceptedSide = sideDecls.length === 0 ? EMPTY_DECL_MAP : filterSideTableDecls(sideDecls);
  for (const [prop, d] of acceptedSide) filteredWinners.set(prop, d);
  const declaredSideProps = new Set();
  const hasLonghandDeclaration = new Set();
  for (const prop of filteredWinners.keys()) {
    if (prop.startsWith('--')) continue;
    declaredSideProps.add(prop);
    hasLonghandDeclaration.add(prop);
    if (isShorthand(prop)) {
      for (const lp of shorthandLonghandList(prop)) {
        declaredSideProps.add(lp);
        hasLonghandDeclaration.add(lp);
      }
    }
  }
  for (let i = 0; i < decls.length; i++) {
    const prop = decls[i].prop;
    if (prop.startsWith('--')) continue;
    hasLonghandDeclaration.add(prop);
    if (isShorthand(prop)) {
      for (const lp of shorthandLonghandList(prop)) hasLonghandDeclaration.add(lp);
    }
  }

  const sortedWinners = [];
  for (const d of filteredWinners.values()) {
    if (!d.prop.startsWith('--')) sortedWinners.push(d);
  }
  if (sortedWinners.length > 1) sortedWinners.sort(compareDeclPriority);

  const { longhands, resetLonghands } = buildLonghandMap(sortedWinners, lookup, rawCustom);
  for (const lp of longhands.keys()) hasLonghandDeclaration.add(lp);
  for (const lp of resetLonghands) hasLonghandDeclaration.add(lp);

  const effective = new Map();
  const initialSet = new Set();
  const inheritedLonghands = new Set();
  for (const [p, info] of longhands) {
    const v = info.value;
    if (v.length === 7) {
      const lv = v.toLowerCase();
      if (lv === 'initial') {
        initialSet.add(p);
        continue;
      }
      if (lv === 'inherit') {
        inheritedLonghands.add(p);
        if (parentEntry) {
          const pv = parentEntry.effective.has(p) ? parentEntry.effective.get(p) : parentEntry.inheritedEffective.get(p);
          if (pv !== undefined) effective.set(p, pv);
        }
        continue;
      }
    }
    effective.set(p, v);
  }
  const parentInherited = parentEntry ? parentEntry.inheritedEffective : null;
  for (const p of INHERITED_PROPS) {
    if (effective.has(p) || initialSet.has(p)) continue;
    if (parentInherited && parentInherited.has(p)) effective.set(p, parentInherited.get(p));
  }
  const inheritedEffective = new Map();
  for (const p of INHERITED_PROPS) {
    if (effective.has(p)) inheritedEffective.set(p, effective.get(p));
  }

  writeStyleF32(rec, STYLE_U32.FONT_SIZE, fontSize);
  computedBag.fontSize = fontSize;
  computedBag.fontSizeSlot = fontSize;

  let color = initialSet.has('color') ? { r: 0, g: 0, b: 0, a: 1 } : { r: parentColor.r, g: parentColor.g, b: parentColor.b, a: parentColor.a };
  const colorRaw = effective.get('color');
  if (colorRaw !== undefined) {
    const c = parseColor(colorRaw, parentColor);
    if (c) color = c;
  }
  writeColor(rec, STYLE_U32.COLOR_R, color);
  computedBag.color = { r: color.r, g: color.g, b: color.b, a: color.a };
  computedBag.currentColor = [
    Math.fround(color.r),
    Math.fround(color.g),
    Math.fround(color.b),
    Math.fround(color.a),
  ];

  const bgRaw = effective.get('background-color');
  if (bgRaw !== undefined) {
    const c = parseColor(bgRaw, color);
    if (c) {
      writeColor(rec, STYLE_U32.BG_COLOR_R, c);
      computedBag.backgroundColor = { r: c.r, g: c.g, b: c.b, a: c.a };
    }
  }

  const borderColorRaw = firstDefined(effective, BORDER_COLOR_EFFECTIVE_PROPS);
  if (borderColorRaw !== undefined) {
    const c = parseColor(borderColorRaw, color);
    if (c) {
      writeColor(rec, STYLE_U32.BORDER_COLOR_R, c);
      computedBag.borderColor = { r: c.r, g: c.g, b: c.b, a: c.a };
    }
  }

  const borderStyleRaw = firstDefined(effective, BORDER_STYLE_EFFECTIVE_PROPS);
  if (borderStyleRaw !== undefined) {
    const e = BORDER_STYLE_MAP[borderStyleRaw.trim().toLowerCase()];
    if (e !== undefined) {
      writeStyleU32(rec, STYLE_U32.BORDER_STYLE, e);
      computedBag.borderStyle = e;
    }
  }

  let fontWeight = parentEntry ? parentEntry.fontWeight : 400;
  const ownFontWeight = longhands.get('font-weight');
  if (ownFontWeight) {
    const lv = ownFontWeight.value.toLowerCase();
    if (lv === 'initial') fontWeight = 400;
    else if (lv !== 'inherit') {
      const w = resolveFontWeight(ownFontWeight.value, fontWeight);
      if (w !== null) fontWeight = w;
    }
  }
  writeStyleF32(rec, STYLE_U32.FONT_WEIGHT, fontWeight);
  computedBag.fontWeight = fontWeight;

  let lineHeight = fontSize * 1.2;
  const lhRaw = effective.get('line-height');
  if (lhRaw !== undefined) {
    const lh = resolveLineHeight(lhRaw, fontSize, parentFontSize, remBase, viewport);
    if (lh !== null) lineHeight = lh;
  }
  writeStyleF32(rec, STYLE_U32.LINE_HEIGHT, lineHeight);
  computedBag.lineHeight = lineHeight;

  let letterSpacing = initialSet.has('letter-spacing') ? 0 : (parentEntry ? parentEntry.letterSpacing : 0);
  const lsRaw = effective.get('letter-spacing');
  if (lsRaw !== undefined && !inheritedLonghands.has('letter-spacing') && !(parentInherited && parentEntry && parentInherited.has('letter-spacing') && !longhands.has('letter-spacing'))) {
    const s = lsRaw.trim().toLowerCase();
    if (s === 'normal') letterSpacing = 0;
    else {
      const px = resolvePxValue(lsRaw, fontSize, remBase, viewport);
      if (px !== null) letterSpacing = px;
    }
  }
  writeStyleF32(rec, STYLE_U32.LETTER_SPACING, letterSpacing);
  computedBag.letterSpacing = letterSpacing;

  const enumComputed = {};
  for (const [prop, slot, map, fallback] of INHERITED_ENUM_SLOTS) {
    let value;
    const raw = effective.get(prop);
    if (raw !== undefined) {
      const mapped = map[raw.trim().toLowerCase()];
      if (mapped !== undefined) value = mapped;
    }
    if (value === undefined) {
      if (!initialSet.has(prop) && parentEntry && parentEntry.enumComputed[prop] !== undefined) value = parentEntry.enumComputed[prop];
      else value = fallback;
    }
    enumComputed[prop] = value;
    writeStyleU32(rec, slot, value);
    computedBag[INHERITED_ENUM_BAG_FIELDS[prop]] = value;
  }

  for (const prop of ENUM_SLOT_PROPS) {
    const raw = effective.get(prop);
    if (raw === undefined) continue;
    const [slot, map] = ENUM_SLOTS[prop];
    const mapped = map[raw.trim().toLowerCase()];
    if (mapped !== undefined) {
      writeStyleU32(rec, slot, mapped);
      computedBag[ENUM_BAG_FIELDS[prop]] = mapped;
    }
  }

  const ffRaw = effective.get('font-family');
  if (ffRaw !== undefined) {
    const family = ffRaw.trim();
    const id = internFontFamily(table, family);
    writeStyleU32(rec, STYLE_U32.FONT_FAMILY_STR_ID, id);
    computedBag.fontFamily = table.fontFamilies[id] ?? null;
  }

  const shadowCtx = {
    currentColor: color,
    lengthCtx: { parentFontSize, rootFontSize: remBase, viewport, percentBase: viewport.width },
  };
  let textShadow = initialSet.has('text-shadow') ? EMPTY_SHADOWS : (parentEntry ? parentEntry.textShadow : EMPTY_SHADOWS);
  const tsRaw = effective.get('text-shadow');
  if (tsRaw !== undefined) {
    if (tsRaw.trim().toLowerCase() === 'none') textShadow = EMPTY_SHADOWS;
    else {
      const parsed = parseShadowList(tsRaw, shadowCtx);
      if (parsed) textShadow = parsed;
    }
  }
  let boxShadow = EMPTY_SHADOWS;
  const bsRaw = effective.get('box-shadow');
  if (bsRaw !== undefined) {
    if (bsRaw.trim().toLowerCase() === 'none') boxShadow = EMPTY_SHADOWS;
    else {
      const parsed = parseShadowList(bsRaw, shadowCtx);
      if (parsed) boxShadow = parsed;
    }
  }
  let shadowGroup = null;
  let shadowRef = null;
  if (textShadow.length > 0 || boxShadow.length > 0) {
    shadowGroup = { boxShadow, textShadow };
    shadowRef = internShadow(table, shadowGroup);
    writeStyleU32(rec, STYLE_U32.AUX_SHADOW_REF, shadowRef);
  }
  computedBag.styleShadows = {
    boxShadow: boxShadow || EMPTY_SHADOWS,
    textShadow: textShadow || EMPTY_SHADOWS,
    shadowRef: shadowRef === null || shadowRef === undefined ? 0xffffffff : shadowRef,
  };
  // M819 computed typography strings. white-space mirrors the u32 slot written
  // above from enumComputed, except unmapped keywords (break-spaces) survive
  // verbatim; word-break / overflow-wrap resolve through the effective
  // inherited string, default 'normal'. The legacy `word-wrap` spelling is
  // folded onto `overflow-wrap` in normalizePropertyName, so both names
  // compete in one cascade (priority decides across the alias).
  const whiteSpace = normalizeWhiteSpaceKeyword(
    effective.get('white-space'),
    WHITE_SPACE_BY_ENUM[enumComputed['white-space']] || 'normal',
  );
  const wordBreak = normalizeWordBreakKeyword(effective.get('word-break'), 'normal');
  const overflowWrap = normalizeOverflowWrapKeyword(effective.get('overflow-wrap'), 'normal');

  const transformRaw = effective.get('transform');
  if (transformRaw !== undefined) {
    if (transformRaw.trim().toLowerCase() !== 'none') {
      const matrix = parseTransform(transformRaw, { parentFontSize, rootFontSize: remBase, viewport });
      if (matrix) {
        const handle = internTransform(table, matrix);
        writeStyleU32(rec, STYLE_U32.TRANSFORM_REF, handle);
        computedBag.transformRecord = table.transforms[handle] ?? null;
      }
    }
  }

  let backgroundLayers = null;
  const bgImageRaw = effective.get('background-image');
  if (bgImageRaw !== undefined) {
    const parsedLayers = parseBackgroundImageLayers(bgImageRaw, { currentColor: color });
    if (parsedLayers !== null) {
      backgroundLayers = parsedLayers;
      if (parsedLayers.length > 0) internBackgroundLayers(table, parsedLayers);
      if (parsedLayers.length === 1) {
        const layer = parsedLayers[0];
        if (layer.type === 'gradient') {
          const grad = layer.gradient;
          const hasLengthStop = grad.stops.some((stop) => stop.length !== undefined);
          if (!hasLengthStop && grad.type !== 'conic') {
            const handle = internGradient(table, grad);
            writeStyleU32(rec, STYLE_U32.GRAD_REF, handle);
            computedBag.gradient = table.gradients[handle] ?? null;
          }
        } else if (layer.type === 'url') {
          const handle = internImage(table, layer.url);
          writeStyleU32(rec, STYLE_U32.BG_IMAGE_RES_ID, handle);
          computedBag.image = table.images[handle] ?? null;
        }
      }
    }
  }
  computedBag.backgroundLayers = backgroundLayers;

  const calcLengths = {};
  let hasCalcLengths = false;
  let constraintMath = null;
  for (const prop of UNIT_SLOT_PROPS) {
    const raw = effective.get(prop);
    if (raw === undefined) continue;
    const slot = UNIT_SLOTS[prop];
    const bagLength = UNIT_BAG_FIELDS[prop];
    if (typeof raw === 'string' && SAFE_AREA_ENV_CALL_RE.test(raw)) {
      const percentBase = PROP_HEIGHT_BASE.has(prop) ? viewport.height : viewport.width;
      const px = resolveEnvLengthPx(raw, parentFontSize, remBase, viewport, percentBase);
      if (px === null || !Number.isFinite(px)) continue;
      writeStyleU32(rec, slot, UNIT.PX);
      writeStyleF32(rec, slot + 1, px);
      computedBag.lengths[bagLength] = { unit: UNIT.PX, value: px };
      continue;
    }
    const len = parseLengthMemo(raw);
    if (!len) continue;
    if (len.unit === 'none') {
      if (prop !== 'max-width' && prop !== 'max-height') continue;
      writeStyleU32(rec, slot, UNIT.NONE);
      writeStyleF32(rec, slot + 1, 0);
      computedBag.lengths[bagLength] = { unit: UNIT.NONE, value: 0 };
      continue;
    }
    if (len.unit === 'calc') {
      const percentBase = PROP_HEIGHT_BASE.has(prop) ? viewport.height : viewport.width;
      if (CALC_INSET_PROPS.has(prop)) {
        const decomp = decomposeLinearCalc(len.expression, { parentFontSize, rootFontSize: remBase, viewport });
        if (decomp && decomp.pct !== 0) {
          const marginProp = `margin-${prop}`;
          const marginRaw = effective.get(marginProp);
          const marginIsAuto = typeof marginRaw === 'string' && marginRaw.trim().toLowerCase() === 'auto';
          if (!marginIsAuto) {
            // M898: carry the percentage term in the PCT slot (layout resolves
            // it against the containing block) and fold the constant term into
            // the corresponding margin slot below, which is algebraically
            // identical for the absolute/relative positioning equations
            // (CSS2 §10.3.7 / §9.4.3) whenever the margin is not auto.
            calcLengths[prop] = { pct: decomp.pct, px: decomp.px, expression: len.expression };
            hasCalcLengths = true;
            writeStyleU32(rec, slot, UNIT.PCT);
            writeStyleF32(rec, slot + 1, decomp.pct);
            computedBag.lengths[bagLength] = { unit: UNIT.PCT, value: decomp.pct };
            continue;
          }
        }
      }
      const px = resolveLength(len, { parentFontSize, rootFontSize: remBase, viewport, percentBase });
      if (px === null || !Number.isFinite(px)) continue;
      writeStyleU32(rec, slot, UNIT.PX);
      writeStyleF32(rec, slot + 1, px);
      computedBag.lengths[bagLength] = { unit: UNIT.PX, value: px };
      const constraintKey = MATH_CONSTRAINT_KEYS[prop];
      if (constraintKey) {
        const decomp = decomposeConstraintMath(len.expression, { parentFontSize, rootFontSize: remBase, viewport });
        if (decomp) {
          if (!constraintMath) constraintMath = {};
          constraintMath[constraintKey] = decomp;
        }
      }
      continue;
    }
    if (len.unit === 'auto') {
      if (prop === 'max-width' || prop === 'max-height') continue;
      writeStyleU32(rec, slot, UNIT.AUTO);
      writeStyleF32(rec, slot + 1, 0);
      computedBag.lengths[bagLength] = { unit: UNIT.AUTO, value: 0 };
      continue;
    }
    let unitEnum;
    let v;
    switch (len.unit) {
      case 'px': unitEnum = UNIT.PX; v = len.value; break;
      case 'em': unitEnum = UNIT.PX; v = len.value * parentFontSize; break;
      case 'rem': unitEnum = UNIT.PX; v = len.value * remBase; break;
      case '%': unitEnum = UNIT.PCT; v = len.value; break;
      case 'vw': unitEnum = UNIT.VW; v = len.value; break;
      case 'vh': unitEnum = UNIT.VH; v = len.value; break;
      default: unitEnum = null;
    }
    if (unitEnum === null) continue;
    writeStyleU32(rec, slot, unitEnum);
    writeStyleF32(rec, slot + 1, v);
    computedBag.lengths[bagLength] = { unit: unitEnum, value: v };
  }
  if (constraintMath) {
    for (const key of Object.keys(constraintMath)) {
      const decomp = constraintMath[key];
      if (!decomp || typeof decomp !== 'object') continue;
      if (Array.isArray(decomp.branches)) {
        for (const branch of decomp.branches) {
          if (branch && typeof branch === 'object') Object.freeze(branch);
        }
        Object.freeze(decomp.branches);
      }
      Object.freeze(decomp);
    }
    Object.freeze(constraintMath);
  }
  // Typed side channel: a declared, frozen record field instead of a hidden
  // property; the resolver side entry mirrors the same object.
  rec.mathLengthDecomps = constraintMath;

  for (const prop of FLOAT_PX_SLOT_PROPS) {
    const raw = effective.get(prop);
    if (raw === undefined) continue;
    let px;
    if (prop.startsWith('border-') && prop.endsWith('-width')) {
      const low = raw.trim().toLowerCase();
      if (BORDER_WIDTH_KEYWORDS[low] !== undefined) px = BORDER_WIDTH_KEYWORDS[low];
      else px = resolvePxValue(raw, parentFontSize, remBase, viewport);
      // M479 (CSS 2.1 computed border-width): a none/hidden side whose width
      // was only defaulted by the shorthand expansion computes to 0 in the v2
      // row; an explicitly declared width is kept.
      if (px !== null && borderWidthNoneZeroed(effective, longhands, prop)) px = 0;
    } else {
      px = resolvePxValue(raw, parentFontSize, remBase, viewport);
    }
    if (px !== null) {
      writeStyleF32(rec, FLOAT_PX_SLOTS[prop], px);
      computedBag[FLOAT_PX_BAG_FIELDS[prop]] = px;
    }
  }
  // M898: fold the constant term of a decomposed percentage calc() inset into
  // the corresponding margin slot (see the UNIT_SLOTS loop above). Runs after
  // FLOAT_PX_SLOTS so the decomposition adds to the declared margin instead
  // of being overwritten by it; auto margins were excluded above.
  for (const prop of Object.keys(calcLengths)) {
    const marginSlot = FLOAT_PX_SLOTS[`margin-${prop}`];
    if (marginSlot === undefined) continue;
    const marginField = FLOAT_PX_BAG_FIELDS[`margin-${prop}`];
    const bagValue = Math.fround(computedBag[marginField]);
    const base = Number.isFinite(bagValue) ? bagValue : 0;
    const folded = base + calcLengths[prop].px;
    writeStyleF32(rec, marginSlot, folded);
    computedBag[marginField] = folded;
  }

  const rowGapRaw = effective.get('row-gap');
  if (rowGapRaw !== undefined && rowGapRaw.trim().toLowerCase() !== 'normal') {
    const px = resolvePxValue(rowGapRaw, fontSize, remBase, viewport, viewport.height);
    if (px !== null && Number.isFinite(px) && px >= 0) {
      writeStyleF32(rec, STYLE_U32.GAP_Y, px);
      computedBag.rowGap = px;
    }
  }
  const colGapRaw = effective.get('column-gap');
  if (colGapRaw !== undefined && colGapRaw.trim().toLowerCase() !== 'normal') {
    const px = resolvePxValue(colGapRaw, fontSize, remBase, viewport, viewport.width);
    if (px !== null && Number.isFinite(px) && px >= 0) {
      writeStyleF32(rec, STYLE_U32.GAP_X, px);
      computedBag.columnGap = px;
    }
  }

  const opacityRaw = effective.get('opacity');
  if (opacityRaw !== undefined) {
    const v = parseNumberOrPercent(opacityRaw, { parentFontSize, rootFontSize: remBase, viewport });
    if (v !== null) {
      const opacity = Math.min(1, Math.max(0, v));
      writeStyleF32(rec, STYLE_U32.OPACITY, opacity);
      computedBag.opacity = opacity;
    }
  }

  // M479: v2 word 81 kind is auto for unset/auto declarations and integer
  // only for explicit integer declarations (including explicit 0), matching
  // the style kernel emit (crates/audit-style-kernel/src/cascade.rs).
  computedBag.zIndex = 'auto';
  const zIndexRaw = effective.get('z-index');
  if (zIndexRaw !== undefined) {
    const s = zIndexRaw.trim().toLowerCase();
    if (s === 'auto') {
      writeStyleI32(rec, STYLE_U32.Z_INDEX, 0);
      computedBag.zIndex = 'auto';
    } else if (/^[+-]?\d+$/.test(s)) {
      const z = parseInt(s, 10);
      writeStyleI32(rec, STYLE_U32.Z_INDEX, z);
      computedBag.zIndex = z | 0;
    }
  }

  for (const [prop, slot] of FLEX_FACTOR_SLOTS) {
    const raw = effective.get(prop);
    if (raw === undefined) continue;
    const bagField = FLEX_FACTOR_BAG_FIELDS[prop];
    const s = raw.trim();
    const lower = s.toLowerCase();
    if (lower.startsWith('calc(') || lower.startsWith('clamp(') || lower.startsWith('min(') || lower.startsWith('max(')) {
      const res = evaluateCalc(s, { parentFontSize, rootFontSize: remBase, viewport });
      if (res && res.unit === 'number' && Number.isFinite(res.value) && res.value >= 0) {
        writeStyleF32(rec, slot, res.value);
        computedBag[bagField] = res.value;
      }
      continue;
    }
    if (!NUMBER_RE.test(s)) continue;
    const n = Number(s);
    if (Number.isFinite(n) && n >= 0) {
      writeStyleF32(rec, slot, n);
      computedBag[bagField] = n;
    }
  }

  const backdropRaw = effective.get('backdrop-filter');
  if (backdropRaw !== undefined) {
    const s = backdropRaw.trim().toLowerCase();
    if (s === 'none') {
      writeStyleF32(rec, STYLE_U32.BACKDROP_BLUR, 0);
      computedBag.backdropBlur = 0;
    } else {
      const blurMatch = /blur\(/i.exec(backdropRaw);
      if (blurMatch) {
        const argStart = blurMatch.index + blurMatch[0].length;
        let depth = 1;
        let argEnd = -1;
        for (let i = argStart; i < backdropRaw.length; i += 1) {
          if (backdropRaw[i] === '(') depth += 1;
          else if (backdropRaw[i] === ')') {
            depth -= 1;
            if (depth === 0) { argEnd = i; break; }
          }
        }
        if (argEnd >= 0) {
          const px = resolvePxValue(backdropRaw.slice(argStart, argEnd).trim(), parentFontSize, remBase, viewport);
          if (px !== null) {
            const blur = Math.max(0, px);
            writeStyleF32(rec, STYLE_U32.BACKDROP_BLUR, blur);
            computedBag.backdropBlur = blur;
          }
        }
      }
    }
  }

  const inheritedEntries = [];
  for (const [k, v] of inheritedEffective) inheritedEntries.push([k, v]);
  if (inheritedEntries.length > 1) inheritedEntries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  let animationRawText = null;
  let transitionRawText = null;
  let anyAnimationLonghand = false;
  let anyTransitionLonghand = false;
  for (const d of decls) {
    if (ANIMATION_LONGHAND_SET.has(d.prop)) anyAnimationLonghand = true;
    if (TRANSITION_LONGHAND_SET.has(d.prop)) anyTransitionLonghand = true;
  }
  for (const d of sortedWinners) {
    if (d.prop !== 'animation' && d.prop !== 'transition') continue;
    const rv = resolveVarsFor(rawCustom, d.value, lookup);
    if (rv === null) continue;
    const t = rv.trim();
    if (!t || isCssWideKeyword(t.toLowerCase())) {
      if (d.prop === 'animation') {
        animationRawText = t.toLowerCase() === 'inherit' && parentEntry ? (parentEntry.animationShorthandRaw || null) : null;
      } else {
        transitionRawText = t.toLowerCase() === 'inherit' && parentEntry ? (parentEntry.transitionShorthandRaw || null) : null;
      }
      continue;
    }
    if (d.prop === 'animation') animationRawText = t;
    else transitionRawText = t;
  }
  const animationStyleResult = buildAnimationStyle(effective, hasLonghandDeclaration, {
    animationRaw: anyAnimationLonghand ? null : animationRawText,
    transitionRaw: anyTransitionLonghand ? null : transitionRawText,
  });
  const textStroke = buildTextStroke(
    declaredSideProps.has('text-stroke-width'),
    declaredSideProps.has('text-stroke-color'),
    inheritedLonghands.has('text-stroke-width'),
    effective,
    parentEntry,
    fontSize,
    remBase,
    viewport,
    color,
  );
  const gridStyle = buildGridStyle(
    effective,
    hasLonghandDeclaration,
    readStyleU32(rec, STYLE_U32.DISPLAY),
    fontSize,
    remBase,
    viewport,
  );
  const textPaint = buildTextPaint(effective, declaredSideProps, parentEntry, color);
  const layoutExtras = { boxShadow, textShadow, whiteSpace, wordBreak, overflowWrap };
  const computedBox = buildComputedBox(effective, hasLonghandDeclaration, fontSize, remBase, viewport, color, textStroke, animationStyleResult, textPaint, parentEntry, layoutExtras);
  const boxExtras = buildBoxExtras(computedBox, layoutExtras);
  const animationStyle = animationStyleResult && (animationStyleResult.animations !== null || animationStyleResult.transitions !== null)
    ? { animations: animationStyleResult.animations, transitions: animationStyleResult.transitions }
    : null;
  const marginAuto = buildMarginAuto(effective);
  const contentRaw = effective.has('content') ? effective.get('content') : null;
  const contentInfo = contentRaw === null ? null : parseCssContent(contentRaw);
  const counterReset = effective.has('counter-reset') ? parseCounterList(effective.get('counter-reset'), 'counter-reset') : null;
  const counterSet = effective.has('counter-set') ? parseCounterList(effective.get('counter-set'), 'counter-set') : null;
  const counterIncrement = effective.has('counter-increment') ? parseCounterList(effective.get('counter-increment'), 'counter-increment') : null;
  const flexBasis = buildFlexBasis(effective, declaredSideProps.has('flex-basis') || longhands.has('flex-basis'), fontSize, remBase, viewport);
  const tableStyle = buildTableStyle(effective, declaredSideProps, {
    parentFontSize: fontSize,
    rootFontSize: remBase,
    viewport,
    percentBase: viewport.width,
  });
  // `fb` covers explicit `flex-basis: inherit` on descendants, `ts` covers inherited
  // text-stroke, `tsh` inherited text-shadow, `bf`/`flt` explicit
  // `backdrop-filter: inherit` / `filter: inherit` on descendants,
  // `ma`/`ct` cover explicit `margin: inherit` / `content: inherit` on
  // descendants and pseudo-elements, `cp` covers explicit `clip-path: inherit`
  // (M789): when the parent's resolved value changes (DIRTY.STYLE-only update),
  // its fingerprint changes and children re-resolve.
  const inheritedEntriesJson = inheritedEntries.length === 0 ? '[]' : JSON.stringify(inheritedEntries);
  const flexBasisJson = flexBasis === null
    ? 'null'
    : (typeof flexBasis === 'string' ? jsonStringValue(flexBasis) : JSON.stringify(flexBasis));
  const animationJson = animationStyle === null ? 'null' : JSON.stringify(animationStyle);
  const textStrokeJson = textStroke === null ? 'null' : JSON.stringify(textStroke);
  const textShadowJson = textShadow === EMPTY_SHADOWS || textShadow.length === 0 ? '[]' : JSON.stringify(textShadow);
  const bfRaw = effective.has('backdrop-filter') ? effective.get('backdrop-filter') : null;
  const bfJson = bfRaw === null || bfRaw === undefined ? 'null' : jsonStringValue(bfRaw);
  const fltRaw = effective.has('filter') ? effective.get('filter') : null;
  const fltJson = fltRaw === null || fltRaw === undefined ? 'null' : jsonStringValue(fltRaw);
  const textPaintJson = textPaint === null ? 'null' : JSON.stringify(textPaint);
  const marginAutoJson = marginAuto === NO_MARGIN_AUTO ? NO_MARGIN_AUTO_JSON : JSON.stringify(marginAuto);
  const contentJson = contentRaw === null ? 'null' : jsonStringValue(contentRaw);
  const counterResetJson = counterReset === null ? 'null' : JSON.stringify(counterReset);
  const counterSetJson = counterSet === null ? 'null' : JSON.stringify(counterSet);
  const counterIncrementJson = counterIncrement === null ? 'null' : JSON.stringify(counterIncrement);
  const calcLengthsJson = hasCalcLengths ? JSON.stringify(calcLengths) : '{}';
  const clipPathValue = computedBox.clipPath;
  const clipPathJson = clipPathValue === null || clipPathValue === undefined ? 'null' : JSON.stringify(clipPathValue);
  const boxShadowValue = shadowGroup ? shadowGroup.boxShadow : null;
  const boxShadowJson = boxShadowValue === null || boxShadowValue === EMPTY_SHADOWS || boxShadowValue.length === 0
    ? '[]'
    : JSON.stringify(boxShadowValue);
  const tableStyleJson = tableStyle === null ? 'null' : JSON.stringify(tableStyle);
  const inheritedFingerprint = '{"fs":' + jsonNumberValue(fontSize)
    + ',"rfs":' + jsonNumberValue(rootFontSizeForChildren)
    + ',"color":[' + jsonNumberValue(color.r) + ',' + jsonNumberValue(color.g) + ','
    + jsonNumberValue(color.b) + ',' + jsonNumberValue(color.a) + ']'
    + ',"custom":' + rawCustomEntriesJson(rawCustom)
    + ',"inh":' + inheritedEntriesJson
    + ',"fb":' + flexBasisJson
    + ',"an":' + animationJson
    + ',"ts":' + textStrokeJson
    + ',"tsh":' + textShadowJson
    + ',"bf":' + bfJson
    + ',"flt":' + fltJson
    + ',"tp":' + textPaintJson
    + ',"ma":' + marginAutoJson
    + ',"ct":' + contentJson
    + ',"cr":' + counterResetJson
    + ',"cs":' + counterSetJson
    + ',"ci":' + counterIncrementJson
    + ',"cl":' + calcLengthsJson
    + ',"cp":' + clipPathJson
    + ',"bs":' + boxShadowJson
    + ',"ws":' + jsonStringValue(whiteSpace)
    + ',"wb":' + jsonStringValue(wordBreak)
    + ',"ow":' + jsonStringValue(overflowWrap)
    + ',"tbl":' + tableStyleJson
    + '}';

  // S6-5b: complete the computed-field bag with the resolver's side handles
  // and effective-derived strings so the direct v2 builder never reads the
  // legacy 80-word record.
  computedBag.computedBox = computedBox;
  computedBag.gridStyle = gridStyle;
  computedBag.tableStyle = tableStyle;
  computedBag.flexBasis = flexBasis === undefined ? null : flexBasis;
  computedBag.marginAuto = marginAuto;
  computedBag.animationStyle = animationStyle;
  computedBag.rootFontSize = rootFontSizeForChildren;
  computedBag.viewport = viewport;
  computedBag.textOverflow = effective.get('text-overflow');
  computedBag.verticalAlign = effective.get('vertical-align');
  computedBag.extrasRev2 = extrasRev2FromEffective(effective, pseudoElement === '::selection');
  if (effective.has('background-size') || effective.has('background-position')
    || effective.has('background-repeat') || effective.has('background-clip')
    || effective.has('background-origin') || effective.has('background-attachment')) {
    computedBag.background = {
      size: effective.get('background-size') ?? null,
      position: effective.get('background-position') ?? null,
      repeat: effective.get('background-repeat') ?? null,
      clip: effective.get('background-clip') ?? null,
      origin: effective.get('background-origin') ?? null,
      attachment: effective.get('background-attachment') ?? null,
    };
  } else {
    computedBag.background = null;
  }

  const entry = {
    node,
    record: rec,
    computedBag,
    contextKey: ctx.contextKey,
    pseudoKey,
    depPseudoKey,
    pseudoElement: pseudoElement || null,
    parentFingerprint: parentEntry ? parentEntry.inheritedFingerprint : '',
    dirty: false,
    fontSize,
    rootFontSizeForChildren,
    fontWeight,
    letterSpacing,
    color,
    rawCustom,
    effective,
    inheritedEffective,
    inheritedFingerprint,
    textShadow,
    boxShadow,
    shadowGroup,
    shadowRef,
    whiteSpace,
    wordBreak,
    overflowWrap,
    enumComputed,
    gridStyle,
    tableStyle,
    computedBox,
    boxExtras,
    animationStyle,
    animationShorthandRaw: animationStyleResult && !anyAnimationLonghand ? animationRawText : null,
    transitionShorthandRaw: animationStyleResult && !anyTransitionLonghand ? transitionRawText : null,
    marginAuto,
    contentInfo,
    counterReset,
    counterSet,
    counterIncrement,
    calcLengths: hasCalcLengths ? calcLengths : null,
    mathLengthDecomps: constraintMath,
    flexBasis,
    textStroke,
    textPaint,
    backgroundLayers,
    styleRecordV2: null,
    styleRecordV2Error: null,
  };
  emitEntryStyleRecordV2(resolver, entry, viewport);
  return entry;
}

function normalizeKeyframeBlock(block) {
  if (!block || typeof block !== 'object' || typeof block.name !== 'string' || !block.name.trim()) return null;
  if (!Array.isArray(block.frames) || block.frames.length === 0) return null;
  const frames = [];
  for (const frame of block.frames) {
    if (!frame || typeof frame !== 'object') return null;
    const offset = Number(frame.offset);
    if (!Number.isFinite(offset) || offset < 0 || offset > 1) return null;
    if (!frame.declarations || typeof frame.declarations !== 'object') return null;
    const declarations = {};
    for (const [prop, value] of Object.entries(frame.declarations)) {
      if (typeof value !== 'string' && typeof value !== 'number') return null;
      const name = normalizePropertyName(prop);
      if (!name) return null;
      declarations[name] = String(value);
    }
    if (Object.keys(declarations).length === 0) return null;
    frames.push({ offset, declarations });
  }
  return { name: block.name.trim().toLowerCase(), frames };
}

function astComplexList(ast) {
  if (!ast || typeof ast !== 'object') return [];
  if (ast.kind === 'list' && Array.isArray(ast.selectors)) return ast.selectors;
  if (ast.kind === 'complex') return [ast];
  if (ast.kind === 'compound') {
    return [{ kind: 'complex', parts: [ast], combinators: [], specificity: ast.specificity, pseudoElement: ast.pseudoElement || null }];
  }
  return [];
}

function maxSpecificityList(selectors) {
  let best = [0, 0, 0];
  for (const complex of selectors) {
    const spec = complex && Array.isArray(complex.specificity) ? complex.specificity : [0, 0, 0];
    if (compareSpecificity(spec, best) > 0) best = spec.slice();
  }
  return best;
}

/**
 * StyleResolver: rule cascade + computed StyleRecord cache.
 */
const STRUCTURAL_PSEUDOS = new Set([
  'first-child', 'last-child', 'only-child',
  'first-of-type', 'last-of-type', 'only-of-type',
  'nth-child', 'nth-last-child', 'nth-of-type', 'nth-last-of-type',
  'empty', 'root',
]);

function selectorNeedsSibling(simples) {
  if (!Array.isArray(simples)) return false;
  for (const s of simples) {
    if (!s || typeof s !== 'object') continue;
    if (s.kind === 'pseudo' && STRUCTURAL_PSEUDOS.has(s.name)) return true;
    if (s.kind === 'pseudo' && s.name === 'has') return true;
    if (Array.isArray(s.selectors)) {
      for (const inner of s.selectors) if (selectorNeedsSibling(inner && inner.simples)) return true;
    }
    if (Array.isArray(s.of)) {
      for (const inner of s.of) {
        if (inner && Array.isArray(inner.parts)) {
          for (const p of inner.parts) if (selectorNeedsSibling(p && p.simples)) return true;
        }
      }
    }
  }
  return false;
}

function needsSiblingSnapshot(rules, pseudoRules) {
  const scan = (list) => {
    if (!Array.isArray(list)) return false;
    for (const r of list) {
      const sels = r && r.ast && Array.isArray(r.ast.selectors) ? r.ast.selectors : null;
      if (!sels) continue;
      for (const cx of sels) {
        if (!cx || !Array.isArray(cx.combinators)) continue;
        for (const c of cx.combinators) if (c === '+' || c === '~') return true;
        if (Array.isArray(cx.parts)) {
          for (const part of cx.parts) if (selectorNeedsSibling(part && part.simples)) return true;
        }
      }
    }
    return false;
  };
  return scan(rules) || scan(pseudoRules);
}

function selectorNeedsEmpty(simples) {
  if (!Array.isArray(simples)) return false;
  for (const s of simples) {
    if (!s || typeof s !== 'object') continue;
    if (s.kind === 'pseudo' && s.name === 'empty') return true;
    if (Array.isArray(s.selectors)) {
      for (const inner of s.selectors) if (selectorNeedsEmpty(inner && inner.simples)) return true;
    }
    if (Array.isArray(s.of)) {
      for (const inner of s.of) {
        if (inner && Array.isArray(inner.parts)) {
          for (const p of inner.parts) if (selectorNeedsEmpty(p && p.simples)) return true;
        }
      }
    }
    // :has(...) relatives are scanned by needsDescendantSnapshot via descFp,
    // whose traversal now skips non-element subtrees; a text node inside a
    // :has() argument can only matter through a nested :empty on a
    // descendant, whose own snapshot governs that descendant's entry.
  }
  return false;
}

function needsEmptySnapshot(rules, pseudoRules) {
  const scan = (list) => {
    if (!Array.isArray(list)) return false;
    for (const r of list) {
      const sels = r && r.ast && Array.isArray(r.ast.selectors) ? r.ast.selectors : null;
      if (!sels) continue;
      for (const cx of sels) {
        if (!cx || !Array.isArray(cx.parts)) continue;
        for (const part of cx.parts) if (selectorNeedsEmpty(part && part.simples)) return true;
      }
    }
    return false;
  };
  return scan(rules) || scan(pseudoRules);
}

function needsDescendantSnapshot(rules, pseudoRules) {
  const simplesHas = (simples) => {
    if (!Array.isArray(simples)) return false;
    for (const s of simples) {
      if (s && s.kind === 'pseudo' && s.name === 'has') return true;
      if (s && Array.isArray(s.selectors)) {
        for (const inner of s.selectors) {
          if (inner && Array.isArray(inner.simples) && simplesHas(inner.simples)) return true;
        }
      }
    }
    return false;
  };
  const scan = (list) => {
    if (!Array.isArray(list)) return false;
    for (const r of list) {
      const sels = r && r.ast && Array.isArray(r.ast.selectors) ? r.ast.selectors : null;
      if (!sels) continue;
      for (const cx of sels) {
        if (!cx || !Array.isArray(cx.parts)) continue;
        for (const part of cx.parts) if (simplesHas(part && part.simples)) return true;
      }
    }
    return false;
  };
  return scan(rules) || scan(pseudoRules);
}

// M1046: dynamic pseudo-class state dependency plan. Each cached entry stores
// `depPseudoKey`, a compact fingerprint of the effective states of ONLY the
// relative nodes whose state its selector rules can read (ancestors, siblings,
// descendants / following-sibling subtrees for :has(), :nth-*-of S siblings).
// A cache hit requires both pseudoKey (own states) and depPseudoKey (relative
// states) to match live resolution, so in-place state changes behind a stable
// function / WeakMap / Map identity are caught locally in O(dependencies)
// without probing _cache or invalidating unrelated entries or contextKey.
const STATE_DYNAMIC_PSEUDOS = new Set(['hover', 'active', 'focus', 'focus-visible', 'focus-within']);

const PDP_SELF = 1;
const PDP_ANC = 2;
const PDP_PREV1 = 4;
const PDP_PREV = 8;
const PDP_ANC_SIB = 16;
const PDP_DESC = 32;
const PDP_NSIB_SUB = 64;
const PDP_SIB_SUB = 128;
const PDP_ANCEST_REL = 256;

const PDP_REL_ALL = PDP_SELF | PDP_ANC | PDP_PREV1 | PDP_PREV | PDP_ANC_SIB | PDP_DESC | PDP_NSIB_SUB | PDP_SIB_SUB | PDP_ANCEST_REL;

function parentImg(rel) {
  let m = 0;
  if (rel & PDP_ANCEST_REL) return PDP_ANCEST_REL;
  if (rel & (PDP_SELF | PDP_ANC | PDP_PREV1 | PDP_PREV | PDP_ANC_SIB)) m |= PDP_ANC;
  if (rel & PDP_DESC) m |= PDP_SELF | PDP_DESC;
  if (rel & PDP_NSIB_SUB) m |= PDP_ANC | PDP_NSIB_SUB;
  if (rel & PDP_SIB_SUB) m |= PDP_ANC | PDP_SIB_SUB;
  return m;
}

function ancsImg(rel) {
  let cur = parentImg(rel);
  for (let i = 0; i < 8; i++) {
    const next = cur | parentImg(cur);
    if (next === cur) return cur;
    cur = next;
  }
  return cur;
}

function prev1Img(rel) {
  let m = 0;
  if (rel & PDP_ANCEST_REL) return PDP_ANCEST_REL;
  if (rel & PDP_SELF) m |= PDP_PREV1;
  if (rel & (PDP_PREV1 | PDP_PREV)) m |= PDP_PREV;
  if (rel & (PDP_ANC | PDP_ANC_SIB)) m |= PDP_ANC_SIB;
  if (rel & PDP_DESC) m |= PDP_DESC;
  if (rel & PDP_NSIB_SUB) m |= PDP_NSIB_SUB;
  if (rel & PDP_SIB_SUB) m |= PDP_PREV | PDP_SIB_SUB;
  return m;
}

function prevAllImg(rel) {
  let m = 0;
  if (rel & PDP_ANCEST_REL) return PDP_ANCEST_REL;
  if (rel & (PDP_SELF | PDP_PREV1 | PDP_PREV)) m |= PDP_PREV;
  if (rel & (PDP_ANC | PDP_ANC_SIB)) m |= PDP_ANC_SIB;
  if (rel & PDP_DESC) m |= PDP_DESC;
  if (rel & (PDP_NSIB_SUB | PDP_SIB_SUB)) m |= PDP_PREV | (rel & PDP_NSIB_SUB) | PDP_SIB_SUB;
  return m;
}

function backRelForDep(comb, rel) {
  if (comb === '>') return parentImg(rel);
  if (comb === ' ') return ancsImg(rel);
  if (comb === '+') return prev1Img(rel);
  if (comb === '~') return prevAllImg(rel);
  return PDP_REL_ALL;
}

function complexStatePseudoMask(cx, rel, depth = 0) {
  if (!cx || typeof cx !== 'object' || depth > 64) return 0;
  if (Array.isArray(cx.selectors) && !Array.isArray(cx.parts) && !Array.isArray(cx.simples)) {
    let m = 0;
    for (const inner of cx.selectors) m |= complexStatePseudoMask(inner, rel, depth + 1);
    return m;
  }
  if (Array.isArray(cx.simples) && !Array.isArray(cx.parts)) {
    return simplesStatePseudoMask(cx.simples, rel, depth + 1);
  }
  if (!Array.isArray(cx.parts) || cx.parts.length === 0) return 0;
  const parts = cx.parts;
  const combs = Array.isArray(cx.combinators) ? cx.combinators : [];
  let m = 0;
  let curRel = rel;
  for (let j = parts.length - 1; j >= 0; j--) {
    if (j < parts.length - 1) curRel = backRelForDep(combs[j], curRel);
    m |= simplesStatePseudoMask(parts[j] && parts[j].simples, curRel, depth + 1);
  }
  return m;
}

function simplesStatePseudoMask(simples, rel, depth = 0) {
  if (!Array.isArray(simples) || depth > 64) return 0;
  let m = 0;
  for (const s of simples) {
    if (!s || typeof s !== 'object' || s.kind !== 'pseudo') continue;
    const name = s.name;
    if (STATE_DYNAMIC_PSEUDOS.has(name)) {
      m |= rel;
      continue;
    }
    if (name === 'is' || name === 'where' || name === 'not') {
      if (Array.isArray(s.selectors)) {
        for (const inner of s.selectors) m |= complexStatePseudoMask(inner, rel, depth + 1);
      }
    } else if (name === 'has') {
      const relList = Array.isArray(s.relatives) && s.relatives.length > 0
        ? s.relatives.map((r) => ({ anchor: (r && r.anchor) || ' ', selector: r && r.selector }))
        : (Array.isArray(s.selectors) ? s.selectors.map((sel) => ({ anchor: ' ', selector: sel })) : []);
      for (const { anchor, selector } of relList) {
        if (!selector) continue;
        const candRel = (anchor === '+' || anchor === '~') ? PDP_NSIB_SUB : PDP_DESC;
        const innerMask = complexStatePseudoMask(selector, candRel, depth + 1);
        if (rel & PDP_SELF) m |= innerMask;
        if (rel & ~PDP_SELF) m |= PDP_ANCEST_REL;
      }
    }
    if (Array.isArray(s.of)) {
      for (const inner of s.of) {
        // `of S` filters among the candidate's siblings, and S itself is a
        // full complex selector whose left-hand parts can reach ancestors,
        // ancestor siblings, preceding siblings and their subtrees relative
        // to the target. The candidate may sit at any `rel` offset from the
        // target, so any state pseudo inside S widens the dependency set to
        // every relative class rather than guessing the candidate's offset.
        const im = complexStatePseudoMask(inner, PDP_SELF, depth + 1);
        if (im) m |= PDP_REL_ALL;
      }
    }
  }
  return m;
}
function rulesHaveStatePseudo(rules, pseudoRules) {
  const scan = (list) => {
    if (!Array.isArray(list)) return false;
    for (const r of list) {
      const sels = r && r.ast && Array.isArray(r.ast.selectors) ? r.ast.selectors : null;
      if (!sels) continue;
      for (const cx of sels) if (complexStatePseudoMask(cx, PDP_SELF, 0) !== 0) return true;
    }
    return false;
  };
  return scan(rules) || scan(pseudoRules);
}

// pseudoElement === undefined -> union of element rules only (pseudo-element
// rules live in _pseudoRules and are keyed separately by pseudoElement).
function pseudoDepPlanMask(rules, pseudoRules, pseudoElement) {
  const wanted = pseudoElement || '';
  const list = wanted === '' ? rules : pseudoRules;
  let mask = 0;
  if (!Array.isArray(list)) return 0;
  for (const r of list) {
    if (wanted !== '' && r.pseudoElement !== wanted) continue;
    const sels = r && r.ast && Array.isArray(r.ast.selectors) ? r.ast.selectors : null;
    if (!sels) continue;
    for (const cx of sels) {
      if (!cx) continue;
      mask |= complexStatePseudoMask(cx, PDP_SELF, 0);
    }
  }
  return mask & ~PDP_SELF;
}

function depDescendantsInto(root, out, seen) {
  const stack = [];
  const pushKids = (host) => {
    const kids = kidListOf(host);
    if (!kids) return;
    const len = Math.min(kids.length, 1000000);
    for (let i = len - 1; i >= 0; i--) stack.push(kids[i]);
  };
  pushKids(root);
  while (stack.length > 0 && out.length < 100000) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    if (!isElementNode(cur)) {
      pushKids(cur);
      continue;
    }
    out.push(cur);
    pushKids(cur);
  }
}

function pushDepNode(n, out, seen) {
  if (n && !seen.has(n)) {
    seen.add(n);
    out.push(n);
  }
}

function relativePseudoNodesInto(node, mask, out, seen) {
  if (mask & PDP_SELF) pushDepNode(node, out, seen);
  if (mask & PDP_ANC) {
    let cur = node ? node.parentNode : null;
    let guard = 0;
    while (isElementNode(cur) && guard < 100000) {
      pushDepNode(cur, out, seen);
      cur = cur.parentNode;
      guard += 1;
    }
  }
  if (mask & (PDP_PREV1 | PDP_PREV)) {
    const p = node ? node.parentNode : null;
    const kids = p && typeof p === 'object' ? kidListOf(p) : null;
    if (kids) {
      const rev = [];
      const len = Math.min(kids.length, 1000000);
      for (let i = 0; i < len; i++) if (isElementNode(kids[i])) rev.push(kids[i]);
      const pos = rev.indexOf(node);
      if (pos >= 0) {
        if (mask & PDP_PREV1) pushDepNode(rev[pos - 1], out, seen);
        if (mask & PDP_PREV) for (let i = 0; i < pos; i++) pushDepNode(rev[i], out, seen);
      }
    }
  }
  if (mask & PDP_ANC_SIB) {
    let a = node ? node.parentNode : null;
    let guard = 0;
    while (isElementNode(a) && guard < 100000) {
      const p = a.parentNode;
      const kids = p && typeof p === 'object' ? kidListOf(p) : null;
      if (kids) {
        const len = Math.min(kids.length, 1000000);
        for (let i = 0; i < len; i++) if (isElementNode(kids[i])) pushDepNode(kids[i], out, seen);
      }
      a = a.parentNode;
      guard += 1;
    }
  }
  if (mask & PDP_DESC) depDescendantsInto(node, out, seen);
  if (mask & (PDP_NSIB_SUB | PDP_SIB_SUB)) {
    const after = captureSiblingFingerprint(node, true) || [];
    const sibs = (mask & PDP_SIB_SUB)
      ? (captureSiblingFingerprint(node, false) || []).concat(after)
      : after;
    for (let i = 0; i < sibs.length; i++) {
      pushDepNode(sibs[i], out, seen);
      depDescendantsInto(sibs[i], out, seen);
    }
  }
  if (mask & PDP_ANCEST_REL) {
    // Ancestor-relative (and `:has()` from an ancestor anchor, plus `of S`
    // candidates reached from an ancestor) dependencies reach the whole
    // ancestor chain and, at each ancestor, EVERY child subtree — not only
    // following siblings: a `:has()` on an ancestor can read the target's
    // own ancestor-sibling subtrees (e.g. `.row:not(:has(.inner:hover))`
    // where the hovered `.inner` sits under a sibling of an ancestor, or
    // under an ancestor's preceding sibling). State pseudos are cheap to
    // fingerprint, so collect the full ancestor+subtree closure.
    pushDepNode(node, out, seen);
    depDescendantsInto(node, out, seen);
    let a = node ? node.parentNode : null;
    let guard = 0;
    while (a && typeof a === 'object' && guard < 100000) {
      pushDepNode(a, out, seen);
      depDescendantsInto(a, out, seen);
      const p = a.parentNode;
      const kids = p && typeof p === 'object' ? kidListOf(p) : null;
      if (kids) {
        const len = Math.min(kids.length, 1000000);
        for (let i = 0; i < len; i++) {
          if (isElementNode(kids[i])) {
            pushDepNode(kids[i], out, seen);
            depDescendantsInto(kids[i], out, seen);
          }
        }
      }
      a = a.parentNode && typeof a.parentNode === 'object' ? a.parentNode : null;
      guard += 1;
    }
  }
}
function computeDepPseudoKey(node, mask, pseudoStates, ctx) {
  if (!mask || pseudoStates === undefined || pseudoStates === null) return '';
  const nodes = [];
  const seen = new Set([node]);
  try {
    relativePseudoNodesInto(node, mask, nodes, seen);
  } catch {
    return null;
  }
  if (nodes.length === 0) return '';
  const parts = new Array(nodes.length);
  for (let i = 0; i < nodes.length; i++) parts[i] = nodePseudoKeyFast(pseudoStates, nodes[i], ctx);
  return parts.join('');
}
export class StyleResolver {
  constructor(options = {}) {
    this._defaultFontSize = typeof options.defaultFontSize === 'number' && options.defaultFontSize > 0 ? options.defaultFontSize : 16;
    this._uaDefaults = options.uaDefaults !== false;
    // M477: optional injected selector parser (kernel selector-parse parser or
    // a JS parser facade). `null` keeps the oracle `parseSelectorList` path.
    this._selectorParser = normalizeSelectorParser(options.selectorParser);
    this._selectorParserCache = new Map();
    this._ruleSources = null;
    this._rules = [];
    this._pseudoRules = [];
    this._ruleIndex = null;
    this._cache = new Map();
    this._pseudoCache = new Map();
    this._tables = createSideTables();
    this._styleRecordV2Context = createStyleRecordV2EmitContext();
    this._styleRecordV2Tables = this._styleRecordV2Context.tables;
    this._styles = null;
    this._keyframes = new Map();
    this._generation = 1;
    this._lastContextKey = null;
    this._entryMemo = new Map();
    this._mediaCache = new Map();
    this._ruleMediaMemo = new WeakMap();
    this._mediaObjMemo = new WeakMap();
    this._contextMemo = new Map();
    this._preparedMemo = new WeakMap();
    // M1282: identity set of object-form rule media (mutated in place by
    // callers) plus the last computed fingerprint folded into contextKey.
    this._objectMedia = new Set();
    this._objectMediaFp = '';
    this._negPseudoMemo = new Map();
    this._pseudoEpoch = 0;
    this._lastOpaquePseudoSource = null;
    this._pseudoHasStatefulRules = false;
    this._elemPseudoDepMask = 0;
    this._pseudoElemDepMasks = new Map();
    this._needSiblingSnap = false;
    this._needDescSnap = false;
    this._needEmptySnap = false;
    this._passDepth = 0;
    this._queryCtx = null;
    this._queryCtxBusy = false;
    this._invalSummary = buildInvalidationSummary([], []);
    this._resolveNodeMemo = new Map();
    this._resolveNodeVersion = 0;
    this.stats = {
      recomputedCount: 0,
      cacheHitCount: 0,
      invalidationNarrowedCount: 0,
      invalidationFallbackCount: 0,
      invalidationAffectedTargetsCount: 0,
      resolveNodeCalls: 0,
      resolveNodeMemoHits: 0,
      resolveNodeMemoMisses: 0,
    };
  }

  /**
   * Replace the `@keyframes` registry. Accepts structured blocks
   * (`[{ name, frames: [{ offset, declarations }] }]`, as produced by
   * `parseKeyframes`) or one or more `@keyframes` CSS blocks as a string.
   * Declaration keys are normalized like rule property names (camelCase ->
   * kebab-case, vendor prefix stripped, M656); entries whose keys normalize
   * to empty are skipped. Invalid entries are skipped; later blocks with the
   * same name replace earlier ones. Empty input clears the registry.
   * @param {Array<{name:string, frames:Array<{offset:number, declarations:object}>}>|string|null|undefined} blocks
   */
  setKeyframes(blocks) {
    this._keyframes = new Map();
    if (blocks === null || blocks === undefined) return this;
    let list = blocks;
    if (typeof blocks === 'string') {
      const parsed = parseKeyframes(blocks);
      list = parsed === null ? [] : parsed;
    }
    if (!Array.isArray(list)) return this;
    for (const block of list) {
      const normalized = normalizeKeyframeBlock(block);
      if (normalized) this._keyframes.set(normalized.name, normalized.frames);
    }
    return this;
  }

  /**
   * Read the captured frames for an animation name (case-insensitive).
   * Returns the frames array (`[{ offset, declarations }]` with kebab-case
   * string declarations) or null when the name is absent or malformed.
   * @param {string} name
   * @returns {Array<{offset:number, declarations:object}>|null}
   */
  getKeyframes(name) {
    if (typeof name !== 'string' || !name.trim()) return null;
    const frames = this._keyframes.get(name.trim().toLowerCase());
    return frames === undefined ? null : frames;
  }

  /**
   * M477: inject the selector parser used by `setRules` for string rule
   * selectors (the kernel selector-parse parser or a JS parser facade).
   * `null` restores the default JS oracle `parseSelectorList` path. When a
   * rule set is already installed it is re-parsed with the new parser so the
   * cascade sees the injected ASTs immediately.
   * @param {object|null} parser object exposing `parseSelectorList(text)`
   */
  setSelectorParser(parser) {
    const normalized = normalizeSelectorParser(parser);
    if (normalized === this._selectorParser) return this;
    const previousParser = this._selectorParser;
    const previousCache = this._selectorParserCache;
    this._selectorParser = normalized;
    this._selectorParserCache = new Map();
    if (this._ruleSources !== null) {
      try {
        this.setRules(this._ruleSources);
      } catch (err) {
        this._selectorParser = previousParser;
        this._selectorParserCache = previousCache;
        throw err;
      }
    }
    return this;
  }

  /** M477: the injected selector parser (`null` when the JS oracle is used). */
  get selectorParser() {
    return this._selectorParser;
  }

  _parseSelectorListCached(text) {
    const parser = this._selectorParser;
    if (parser === null) return parseSelectorListCached(text);
    const cache = this._selectorParserCache;
    if (cache.has(text)) return cache.get(text);
    const ast = deepFreezeSelectorAst(parser.parseSelectorList(text));
    if (cache.size >= 500) cache.clear();
    cache.set(text, ast);
    return ast;
  }

  /**
   * Replace the rule set. Selector lists are split into element selectors and
   * pseudo-element selectors (`::before`, `::after`, legacy `:before`, ...);
   * pseudo-element rules are captured in a side table and never cause the
   * sibling element selectors of the same rule to be dropped.
   * @param {Array<{selector:string|object, declarations:object|Array, media?:string|object, order?:number}>} rules
   */
  setRules(rules) {
    if (!Array.isArray(rules)) throw new TypeError('rules must be an array');
    const parsed = [];
    const pseudoParsed = [];
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i];
      if (!rule || typeof rule !== 'object') throw new TypeError('each rule must be an object');
      const ast = typeof rule.selector === 'string' ? this._parseSelectorListCached(rule.selector) : rule.selector;
      const declarations = normalizeDeclarations(rule.declarations);
      const order = typeof rule.order === 'number' ? rule.order : i;
      const media = rule.media === undefined ? null : rule.media;
      const selectorText = typeof rule.selector === 'string' ? rule.selector : (ast && typeof ast.text === 'string' ? ast.text : '');
      const stringSelector = typeof rule.selector === 'string';
      const complexes = astComplexList(ast);
      const elementSelectors = [];
      const pseudoGroups = new Map();
      for (const complex of complexes) {
        if (complex && complex.pseudoElement) {
          let group = pseudoGroups.get(complex.pseudoElement);
          if (!group) {
            group = [];
            pseudoGroups.set(complex.pseudoElement, group);
          }
          group.push(complex);
        } else if (complex) {
          elementSelectors.push(complex);
        }
      }
      if (elementSelectors.length > 0) {
        const elementAst = { kind: 'list', selectors: elementSelectors, specificity: maxSpecificityList(elementSelectors), text: selectorText };
        if (stringSelector) {
          // String-parsed selectors feed the subject prefilter and come from
          // the shared parse cache; freezing the wrapper and selector list
          // keeps the indexed buckets valid (replace rule.ast to swap one).
          Object.freeze(elementSelectors);
          Object.freeze(elementAst);
        }
        const entry = {
          ast: elementAst,
          declarations,
          sharedDecls: typeof rule.selector === 'string' && elementSelectors.length === 1
            ? buildSharedDecls(declarations, order, elementSelectors[0])
            : null,
          media,
          order,
          index: i,
        };
        if (typeof rule.selector === 'string') {
          const reqs = new Array(elementSelectors.length);
          for (let k = 0; k < elementSelectors.length; k++) {
            reqs[k] = subjectRequirementForComplex(elementSelectors[k]);
          }
          RULE_SUBJECT_REQUIREMENTS.set(entry, reqs);
        }
        parsed.push(entry);
      }
      for (const [pseudoElement, group] of pseudoGroups) {
        pseudoParsed.push({
          ast: { kind: 'list', selectors: group, specificity: maxSpecificityList(group), text: selectorText },
          pseudoElement,
          selector: selectorText,
          declarations,
          sharedDecls: typeof rule.selector === 'string' && group.length === 1
            ? buildSharedDecls(declarations, order, group[0])
            : null,
          media,
          order,
          index: i,
        });
      }
    }
    parsed.sort((a, b) => (a.order - b.order) || (a.index - b.index));
    pseudoParsed.sort((a, b) => (a.order - b.order) || (a.index - b.index));
    this._rules = parsed;
    this._pseudoRules = pseudoParsed;
    this._ruleIndex = buildRuleIndex(parsed);
    this._needSiblingSnap = needsSiblingSnapshot(parsed, pseudoParsed);
    this._needDescSnap = needsDescendantSnapshot(parsed, pseudoParsed);
    this._needEmptySnap = needsEmptySnapshot(parsed, pseudoParsed);
    this._pseudoHasStatefulRules = rulesHaveStatePseudo(parsed, pseudoParsed);
    this._elemPseudoDepMask = pseudoDepPlanMask(parsed, pseudoParsed, "");
    this._pseudoElemDepMasks = new Map();
    for (const pr of pseudoParsed) {
      const pe = pr.pseudoElement;
      if (!pe || this._pseudoElemDepMasks.has(pe)) continue;
      this._pseudoElemDepMasks.set(pe, pseudoDepPlanMask(parsed, pseudoParsed, pe));
    }
    this._invalSummary = buildInvalidationSummary(parsed, pseudoParsed);
    this._cache.clear();
    this._pseudoCache.clear();
    this._tables = createSideTables();
    this._styleRecordV2Context = createStyleRecordV2EmitContext();
    this._styleRecordV2Tables = this._styleRecordV2Context.tables;
    this._lastContextKey = null;
    // M1282: track object-form media identities (strings are immutable;
    // arrays recurse) so in-place mutation is detected per resolve.
    this._objectMedia = new Set();
    const trackMedia = (m) => {
      if (Array.isArray(m)) {
        for (const item of m) trackMedia(item);
      } else if (m !== null && typeof m === 'object') {
        this._objectMedia.add(m);
      }
    };
    for (const rule of parsed) trackMedia(rule.media);
    for (const rule of pseudoParsed) trackMedia(rule.media);
    this._objectMediaFp = this._computeObjectMediaFp();
    this._bumpGeneration();
    this._ruleSources = rules.slice();
    return this;
  }

  _computeObjectMediaFp() {
    if (!this._objectMedia || this._objectMedia.size === 0) return '';
    const parts = [];
    for (const m of this._objectMedia) parts.push(mediaObjectFingerprint(m));
    return parts.join('\u0002');
  }

  /**
   * List captured pseudo-element rules (all, or filtered by pseudo-element).
   * @param {string} [pseudoElement] e.g. '::before' / ':after'
   * @returns {Array<{selector:string, pseudoElement:string, specificity:number[], declarations:Array<{prop:string,value:string,important:boolean}>, media:*, order:number}>}
   */
  getPseudoRules(pseudoElement) {
    const filtered = pseudoElement !== undefined && pseudoElement !== null;
    const wanted = filtered ? normalizePseudoElement(pseudoElement) : null;
    if (filtered && wanted === null) return [];
    const out = [];
    for (const rule of this._pseudoRules) {
      if (wanted !== null && rule.pseudoElement !== wanted) continue;
      out.push({
        selector: rule.selector,
        pseudoElement: rule.pseudoElement,
        specificity: rule.ast.specificity.slice(),
        declarations: rule.declarations.map((d) => ({ prop: d.prop, value: d.value, important: d.important })),
        media: rule.media,
        order: rule.order,
      });
    }
    return out;
  }

  _lookupSideEntry(node, pseudoElement) {
    if (!isElementNode(node)) return null;
    if (pseudoElement !== undefined && pseudoElement !== null) {
      const wanted = normalizePseudoElement(pseudoElement);
      if (wanted === null) return null;
      const byPseudo = this._pseudoCache.get(node);
      return byPseudo ? (byPseudo.get(wanted) || null) : null;
    }
    return this._cache.get(node) || null;
  }

  /**
   * Read the resolved `flex-basis` of a node (or of its resolved
   * pseudo-element when `pseudoElement` is given), in the air-layout
   * `options.getFlexBasis` contract shape: number (px) | string (`'50%'` |
   * `'auto'` | `'content'`) | `{ unit, value }` | null. It is
   * `{ unit: 'px', value }` for plain px lengths and for calc() expressions
   * evaluated against the resolve context, the keyword string for
   * `auto` / `content` (and for an explicit `initial` reset), or a normalized
   * length object (`{ unit: 'px'|'%'|'em'|'rem'|'vw'|'vh', value }`, plus
   * `{ unit: 'calc', value: 0, expression }` for a calc() that could not be
   * evaluated). Returns null when the node is not resolved, is not an
   * element, was dropped from the cache, or has no effective `flex-basis` /
   * `flex` declaration (`flex-basis` is not inherited; an explicit `inherit`
   * copies the parent value). Shape details are described in the module
   * header.
   *
   * The second argument accepts either a pseudo-element selector string
   * (looked up after `resolvePseudo`, like `getGridStyle`) or a resolve
   * options object `{ viewport, pseudoStates }` mirroring
   * `getRootFontSize(node, options)`: the element entry is resolved/refreshed
   * on demand with those options, which is the contract used by the assembly
   * layout bridge (`resolver.getFlexBasis(node, { viewport })`).
   *
   * @param {object} node
   * @param {string|{viewport?:{width:number,height:number}, env?:object, media?:object, pseudoStates?:*}} [pseudoElementOrOptions]
   * @returns {object|string|null}
   */
  getFlexBasis(node, pseudoElementOrOptions) {
    if (
      pseudoElementOrOptions !== null
      && typeof pseudoElementOrOptions === 'object'
      && !Array.isArray(pseudoElementOrOptions)
    ) {
      if (!isElementNode(node)) return null;
      const entry = this._resolveEntryWithOptions(node, pseudoElementOrOptions);
      return entry ? entry.flexBasis : null;
    }
    const entry = this._lookupSideEntry(node, pseudoElementOrOptions);
    return entry ? entry.flexBasis : null;
  }

  /**
   * Read the linear decomposition of calc() inset lengths containing a
   * percentage term (M898): `{ left?: { pct, px, expression }, ... }` where
   * the computed length is `pct% + px` against the containing block (the
   * percent coefficient is what the StyleRecord PCT slot carries, so layout
   * resolves it against the containing block; `px` is the remaining constant
   * term). Returns null when the node has no such declaration. Mirrors
   * `getFlexBasis`'s argument handling (pseudo-element string or options).
   *
   * @param {object} node
   * @param {string|{viewport?:{width:number,height:number}, env?:object, media?:object, pseudoStates?:*}} [pseudoElementOrOptions]
   * @returns {{left?:object, right?:object, top?:object, bottom?:object}|null}
   */
  getCalcLengths(node, pseudoElementOrOptions) {
    if (
      pseudoElementOrOptions !== null
      && typeof pseudoElementOrOptions === 'object'
      && !Array.isArray(pseudoElementOrOptions)
    ) {
      if (!isElementNode(node)) return null;
      const entry = this._resolveEntryWithOptions(node, pseudoElementOrOptions);
      return entry ? (entry.calcLengths || null) : null;
    }
    const entry = this._lookupSideEntry(node, pseudoElementOrOptions);
    return entry ? (entry.calcLengths || null) : null;
  }

  /**
   * Read the typed constraint math-length decomposition of a resolved node
   * (or of its resolved pseudo-element): `{ minWidth?, maxWidth?, minHeight?,
   * maxHeight? }` where each entry is the affine `{ pct, px }` / branch
   * decomposition produced by the resolver (the declared frozen side channel —
   * also mirrored on `record.mathLengthDecomps` for air-layout). Returns null when the node has
   * no math min/max constraint, is unresolved, or is not an element. Mirrors
   * `getCalcLengths`'s argument handling (pseudo-element string or options).
   *
   * @param {object} node
   * @param {string|{viewport?:{width:number,height:number}, env?:object, media?:object, pseudoStates?:*}} [pseudoElementOrOptions]
   * @returns {{minWidth?:object, maxWidth?:object, minHeight?:object, maxHeight?:object}|null}
   */
  getMathLengthDecomps(node, pseudoElementOrOptions) {
    if (
      pseudoElementOrOptions !== null
      && typeof pseudoElementOrOptions === 'object'
      && !Array.isArray(pseudoElementOrOptions)
    ) {
      if (!isElementNode(node)) return null;
      const entry = this._resolveEntryWithOptions(node, pseudoElementOrOptions);
      return entry ? (entry.mathLengthDecomps || null) : null;
    }
    const entry = this._lookupSideEntry(node, pseudoElementOrOptions);
    return entry ? (entry.mathLengthDecomps || null) : null;
  }

  /**
   * Read the auto-margin marker map of a resolved node (or of its resolved
   * pseudo-element when `pseudoElement` is given): `{ top, right, bottom, left }`
   * booleans flagging the sides whose computed margin is `auto`. Derived from
   * the winning `margin` / `margin-*` cascade (shorthand/longhand, inline,
   * var(), !important, inherit copying the parent computed value, initial/unset
   * resetting to non-auto, invalid declarations ignored). The 80-word
   * StyleRecord layout is unchanged and its MT/ML/MR/MB float slots stay 0 for
   * `auto` margins. Returns null when the node is unresolved, not an element,
   * or the pseudo-element name is malformed / not resolved; a resolved node
   * without auto margins yields the shared all-false object.
   *
   * The second argument accepts either a pseudo-element selector string
   * (looked up after `resolvePseudo`, like `getGridStyle`) or a resolve
   * options object `{ viewport, pseudoStates }` mirroring `getFlexBasis` that
   * resolves/refreshes the element entry on demand.
   *
   * @param {object} node
   * @param {string|{viewport?:{width:number,height:number}, env?:object, media?:object, pseudoStates?:*}} [pseudoElementOrOptions]
   * @returns {{top:boolean, right:boolean, bottom:boolean, left:boolean}|null}
   */
  getMarginAuto(node, pseudoElementOrOptions) {
    if (
      pseudoElementOrOptions !== null
      && typeof pseudoElementOrOptions === 'object'
      && !Array.isArray(pseudoElementOrOptions)
    ) {
      if (!isElementNode(node)) return null;
      const entry = this._resolveEntryWithOptions(node, pseudoElementOrOptions);
      return entry ? entry.marginAuto : null;
    }
    const entry = this._lookupSideEntry(node, pseudoElementOrOptions);
    return entry ? entry.marginAuto : null;
  }

  /**
   * Read the grid side record of a resolved node (or of its resolved
   * pseudo-element when `pseudoElement` is given, e.g. `'::before'`).
   * Returns null when the node is not resolved, is not an element, was
   * dropped from the cache, or has no effective grid-related declaration
   * (display grid/inline-grid, any `grid-*` longhand or the alignment
   * keywords used by grid layout). The returned object is the cached side
   * record; its shape and defaults are described in the module header.
   *
   * @param {object} node
   * @param {string} [pseudoElement]
   * @returns {object|null}
   */
  getGridStyle(node, pseudoElement) {
    const entry = this._lookupSideEntry(node, pseudoElement);
    return entry ? entry.gridStyle : null;
  }

  /**
   * Read the table style side record of a resolved node (or of its resolved
   * pseudo-element when `pseudoElement` is given, e.g. `'::before'`): the
   * computed `table-layout`, `border-collapse`, `border-spacing`,
   * `caption-side` and `empty-cells` values (M869), parsed by
   * `table-style.mjs` and computed in the same cascade pass as the other
   * side records. Every field is always present on a non-null record;
   * undeclared fields carry their initial values (`auto` / `separate` /
   * `0px` / `top` / `show`), `border-spacing` keeps the author tokens
   * verbatim (one token feeds both axes at the call site), and keywords
   * normalize to lowercase. `border-collapse` / `border-spacing` inherit,
   * the other three do not (explicit `inherit` copies the parent value).
   * Returns null when the node is not resolved, is not an element, was
   * dropped from the cache, or has no effective declaration of any of the
   * five longhands (explicit initial/inherit resets count).
   *
   * @param {object} node
   * @param {string} [pseudoElement]
   * @returns {object|null}
   */
  getTableStyle(node, pseudoElement) {
    const entry = this._lookupSideEntry(node, pseudoElement);
    return entry ? entry.tableStyle : null;
  }

  /**
   * Read the parsed `background-image` layer metadata of a resolved node (or
   * of its resolved pseudo-element when `pseudoElement` is given). Returns the
   * layer array produced by `parseBackgroundImageLayers` (`[]` for `none`,
   * each layer `{ type: 'gradient', gradient }` or `{ type: 'url', url }`),
   * or null when the node is unresolved / not an element / has no valid
   * `background-image` declaration. The same layer arrays are interned in
   * `resolveTree(...).sideTables.backgroundLayers`.
   *
   * @param {object} node
   * @param {string} [pseudoElement]
   * @returns {Array<object>|null}
   */
  getBackgroundLayers(node, pseudoElement) {
    const entry = this._lookupSideEntry(node, pseudoElement);
    return entry ? entry.backgroundLayers : null;
  }

  /**
   * Read the structured animation/transition side record of a resolved node
   * (or of its resolved pseudo-element when `pseudoElement` is given): the
   * shorthand + longhand cascade result as `{ animations, transitions }`
   * structured records (parser shapes from values.mjs; a single record is
   * unwrapped, comma lists are arrays, either side is null when no related
   * declaration is effective). Returns null when the node is not resolved,
   * is not an element, was dropped from the cache, or neither side applies.
   * Each side serializes to the matching `getBoxExtras()` string field via
   * `serializeAnimationShorthand` / `serializeTransitionShorthand`.
   *
   * @param {object} node
   * @param {string} [pseudoElement]
   * @returns {object|null}
   */
  getAnimationStyle(node, pseudoElement) {
    const entry = this._lookupSideEntry(node, pseudoElement);
    return entry ? entry.animationStyle : null;
  }

  /**
   * Read the box-extras side record of a resolved node (or of its resolved
   * pseudo-element when `pseudoElement` is given). Covers `object-fit`,
   * `object-position`, structured `clip-path`, parsed `filter` /
   * `backdrop-filter` function chains, `font-variant-numeric` keywords, the
   * inherited computed `font-style` / `white-space` / `word-break` /
   * `overflow-wrap` keywords (M819),
   * `text-stroke` / `-webkit-text-stroke` (width/color, inherited) and the
   * composed `animation` / `transition` shorthands (see `getAnimationStyle`
   * for the structured cascade result). `box-shadow` / `text-shadow` layers
   * ride the same record as `boxShadow` / `textShadow` (M819, emitted only
   * when non-empty effective). Returns null when the
   * node is not resolved, is not an element, was dropped from the cache, or
   * none of those properties is effective on it. Shape and defaults are
   * described in the module header. M240: the record is derived from the same
   * computed box side channel (`entry.computedBox`) the StyleRecord v2
   * emitter reads; the getter remains for consumers outside the v2 emission
   * path (air-runtime provider, air-webhost, air-input).
   *
   * @param {object} node
   * @param {string} [pseudoElement]
   * @returns {object|null}
   */
  getBoxExtras(node, pseudoElement) {
    const entry = this._lookupSideEntry(node, pseudoElement);
    if (!entry || !entry.boxExtras) return null;
    // Copy-on-read for the shadow layer arrays (M819 r2): the cached record
    // is the single object every caller shares, and its layers must never
    // alias the interned side table or the entry's own arrays — a consumer
    // normalizing layers in place would otherwise corrupt shared state
    // across nodes. All other fields keep their cached-record identity.
    const extras = entry.boxExtras;
    if (!extras.boxShadow && !extras.textShadow) return extras;
    const copy = { ...extras };
    if (extras.boxShadow) copy.boxShadow = cloneShadowLayers(extras.boxShadow);
    if (extras.textShadow) copy.textShadow = cloneShadowLayers(extras.textShadow);
    return copy;
  }

  /**
   * Read the resolved shadow layers of a node (or of its resolved
   * pseudo-element when `pseudoElement` is given) without requiring a
   * box-extras record (M819): extras-based consumers previously had to know
   * the StyleRecord `AUX_SHADOW_REF` handle plus the `resolveTree` side
   * table to reach `box-shadow` / `text-shadow` layers. Returns
   * `{ boxShadow, textShadow, shadowRef }` where the layer arrays are the
   * parsed `parseShadowList` layers (empty arrays when that side has no
   * effective shadow; `textShadow` inherits, `boxShadow` does not), and
   * `shadowRef` is the interned side-table handle also written to the
   * element's StyleRecord `AUX_SHADOW_REF` slot (0xffffffff / `AUX_NONE`
   * when no shadow applies). Returns null only when the node is unresolved,
   * not an element, was dropped from the cache, or the pseudo-element name
   * is malformed / not resolved — mirroring `getMarginAuto`'s null contract,
   * so a resolved node without shadows still yields the empty layers.
   *
   * @param {object} node
   * @param {string|{viewport?:{width:number,height:number}, env?:object, media?:object, pseudoStates?:*}} [pseudoElementOrOptions]
   * @returns {{boxShadow: object[], textShadow: object[], shadowRef: number}|null}
   */
  getStyleShadows(node, pseudoElementOrOptions) {
    if (
      pseudoElementOrOptions !== null
      && typeof pseudoElementOrOptions === 'object'
      && !Array.isArray(pseudoElementOrOptions)
    ) {
      if (!isElementNode(node)) return null;
      const entry = this._resolveEntryWithOptions(node, pseudoElementOrOptions);
      if (!entry) return null;
      return {
        boxShadow: cloneShadowLayers(entry.boxShadow || EMPTY_SHADOWS),
        textShadow: cloneShadowLayers(entry.textShadow || EMPTY_SHADOWS),
        shadowRef: entry.shadowRef === null || entry.shadowRef === undefined ? 0xffffffff : entry.shadowRef,
      };
    }
    const entry = this._lookupSideEntry(node, pseudoElementOrOptions);
    if (!entry) return null;
    return {
      boxShadow: cloneShadowLayers(entry.boxShadow || EMPTY_SHADOWS),
      textShadow: cloneShadowLayers(entry.textShadow || EMPTY_SHADOWS),
      shadowRef: entry.shadowRef === null || entry.shadowRef === undefined ? 0xffffffff : entry.shadowRef,
    };
  }

  /**
   * Read the parsed winning `content` declaration of a pseudo-element (same
   * cascade/cache validation as `resolvePseudo`). Returns
   * `{ kind, raw, text, unsupported }` where `kind` is `'string'` (one or more
   * CSS string literals, `text` decoded), `'none'` / `'normal'` (keywords,
   * empty `text`) or `'unsupported'` (`attr()` / `counter()` / `counters()` /
   * `url()` or quote keywords, empty `text`, names in `unsupported`), `raw` is
   * the trimmed winning declaration value. Returns null when the node is
   * unresolved / not an element, the pseudo-element name is malformed or has
   * no matching rule / is not resolved, or no effective content declaration
   * exists. Without `options` the clean cached pseudo entry populated by
   * `resolvePseudo` is read (null when not resolved); passing
   * `{ viewport, pseudoStates }` resolves/refreshes it through the same cache
   * validation as `resolvePseudo`.
   *
   * @param {object} node
   * @param {string} pseudoElement e.g. '::before', ':after'
   * @param {{viewport?:{width:number,height:number}, env?:object, media?:object, pseudoStates?:*}} [options]
   * @returns {{kind:'string'|'none'|'normal'|'unsupported', raw:string, text:string, unsupported:string[]}|null}
   */
  getPseudoContent(node, pseudoElement, options) {
    if (!isElementNode(node)) return null;
    const wanted = normalizePseudoElement(pseudoElement);
    if (wanted === null) return null;
    let info = null;
    if (options === undefined || options === null) {
      const byPseudo = this._pseudoCache.get(node);
      const cached = byPseudo ? byPseudo.get(wanted) : null;
      info = cached && cached.pseudoElement === wanted ? (cached.contentInfo || null) : null;
    } else {
      const entry = this._resolvePseudoEntry(node, pseudoElement, options);
      info = entry ? entry.contentInfo : null;
      if (info && info.kind === 'unsupported' && info.unsupported && info.unsupported.length > 0
        && info.unsupported.every((n) => n === 'counter' || n === 'counters')) {
        const text = this._resolveCounterText(node, wanted, info.raw);
        if (text !== null) {
          return { kind: 'string', raw: info.raw, text, unsupported: [] };
        }
      }
      return info;
    }
    if (info && info.kind === 'unsupported' && info.unsupported && info.unsupported.length > 0
      && info.unsupported.every((n) => n === 'counter' || n === 'counters')) {
      const text = this._resolveCounterText(node, wanted, info.raw);
      if (text !== null) {
        return { kind: 'string', raw: info.raw, text, unsupported: [] };
      }
    }
    return info;
  }

  _resolveCounterText(node, wanted, raw) {
    const entries = new Map();
    const ensure = (name) => {
      if (!entries.has(name)) entries.set(name, []);
      return entries.get(name);
    };
    const applyOps = (entry) => {
      if (!entry) return;
      const reset = entry.counterReset;
      if (reset && reset.length > 0) {
        for (const op of reset) ensure(op.name).push(op.value);
      }
      const set = entry.counterSet;
      if (set && set.length > 0) {
        for (const op of set) {
          const stack = ensure(op.name);
          if (stack.length === 0) stack.push(op.def[0]);
          stack[stack.length - 1] = op.value;
        }
      }
      const inc = entry.counterIncrement;
      if (inc && inc.length > 0) {
        for (const op of inc) {
          const stack = ensure(op.name);
          if (stack.length === 0) stack.push(op.def[0]);
          stack[stack.length - 1] += op.value;
        }
      }
    };
    const path = [];
    let cur = node;
    const pathSeen = new Set();
    while (cur && typeof cur === 'object' && !pathSeen.has(cur)) {
      pathSeen.add(cur);
      if (isElementNode(cur)) path.push(cur);
      cur = cur.parentNode;
    }
    path.reverse();
    const visit = (el) => {
      const entry = this._cache.get(el) || null;
      if (entry && !entry.dirty) applyOps(entry);
      if (el !== node) {
        const byPseudo = this._pseudoCache.get(el);
        const pe = byPseudo ? byPseudo.get(wanted) : null;
        if (pe && !pe.dirty) applyOps(pe);
      }
    };
    const walkFrom = (el, walkSeen) => {
      visit(el);
      const kids = Array.isArray(el.childNodes) ? el.childNodes : [];
      for (const kid of kids) {
        if (kid === node) { visit(kid); return true; }
        if (isElementNode(kid) && !walkSeen.has(kid)) {
          walkSeen.add(kid);
          if (walkFrom(kid, walkSeen)) return true;
        }
      }
      return false;
    };
    for (const el of path) {
      if (el === node) { visit(el); break; }
      if (walkFrom(el, new Set([el]))) break;
    }
    let missingCounter = false;
    const countersOf = (name, fn, sep, style) => {
      const stack = entries.get(name);
      if (!stack || stack.length === 0) {
        missingCounter = true;
        return fn === 'counters' ? formatCounterValue(0, style) : 0;
      }
      if (fn === 'counters') {
        return stack.map((v) => formatCounterValue(v, style)).join(sep);
      }
      return stack[stack.length - 1];
    };
    const text = resolveCounterContentText(raw, countersOf);
    return missingCounter ? null : text;
  }

  /**
   * Read the runtime-emitted StyleRecord v2 (128 u32 words) of a resolved
   * node (or of its resolved pseudo-element when `pseudoElement` is given).
   * The record is built once, alongside the entry's v1 StyleRecord, by the
   * production v2 emitter and cached on the entry — reading it here never
   * recomputes the cascade or re-emits. Ref words 108..119 address rows in
   * `getStyleRecordV2SideTables()` (this resolver's typed side tables).
   * Returns null when the node is unresolved / not an element / the
   * pseudo-element is malformed or not resolved, or when the v2 emitter
   * cannot represent this node's computed style (see
   * `getStyleRecordV2Error`); the legacy 80-word record and side getters
   * stay available in that case.
   *
   * @param {object} node
   * @param {string} [pseudoElement]
   * @returns {Uint32Array|null}
   */
  getStyleRecordV2(node, pseudoElement) {
    const entry = this._lookupSideEntry(node, pseudoElement);
    return entry ? (entry.styleRecordV2 || null) : null;
  }

  /**
   * Read the emitter failure recorded for a resolved node (or its resolved
   * pseudo-element), or null when its v2 record emitted successfully /
   * the node is unresolved. Lets Phase C/D consumers distinguish
   * "not resolved yet" from "resolved but v2-unrepresentable".
   *
   * @param {object} node
   * @param {string} [pseudoElement]
   * @returns {Error|null}
   */
  getStyleRecordV2Error(node, pseudoElement) {
    const entry = this._lookupSideEntry(node, pseudoElement);
    return entry ? entry.styleRecordV2Error : null;
  }

  /**
   * The resolver-local typed StyleRecord v2 side-table container (12
   * tables keyed by `SIDE_TABLE_KIND`, rows addressed by the 1-based ids
   * in emitted ref words 108..119). One container per resolver, replaced
   * by `setRules` together with the v1 side tables; emitted records from
   * an earlier rule set keep addressing the container current at their
   * resolve. Rows are shared, deduplicated objects — treat as read-only.
   *
   * @returns {object}
   */
  getStyleRecordV2SideTables() {
    return this._styleRecordV2Tables;
  }

  /** Clear cached entries (side tables stay valid and deduplicated). */
  invalidateAll() {
    this._cache.clear();
    this._pseudoCache.clear();
    this._bumpGeneration();
    return this;
  }

  /** Reset the cumulative counters. */
  resetStats() {
    this.stats.recomputedCount = 0;
    this.stats.cacheHitCount = 0;
    this.stats.invalidationNarrowedCount = 0;
    this.stats.invalidationFallbackCount = 0;
    this.stats.invalidationAffectedTargetsCount = 0;
    this.stats.resolveNodeCalls = 0;
    this.stats.resolveNodeMemoHits = 0;
    this.stats.resolveNodeMemoMisses = 0;
    return this;
  }

  get generation() {
    return this._generation;
  }

  beginResolvePass() {
    this._enterPass();
    return this;
  }

  endResolvePass() {
    this._leavePass();
    return this;
  }

  runInResolvePass(fn) {
    this._enterPass();
    try {
      return typeof fn === 'function' ? fn(this) : undefined;
    } finally {
      this._leavePass();
    }
  }

  _enterPass() {
    if (this._passDepth === 0) beginSafeAreaPass();
    this._passDepth += 1;
  }

  _leavePass() {
    if (this._passDepth > 0) {
      this._passDepth -= 1;
      if (this._passDepth === 0) endSafeAreaPass();
    }
  }

  /**
   * M1046: explicitly notify the resolver that dynamic pseudo-class state
   * changed in place behind an opaque source (function / WeakMap / per-node
   * Map / object). Advances a monotonic pseudo-state epoch folded into each
   * entry's dependency key so the next resolve recomputes affected entries
   * and ignores stale negative pseudo memo entries. Globally fingerprinted
   * sources (Set / Array / boolean-only object) are already covered by
   * contextKey and return 0 unchanged.
   * @param {*} [pseudoStates]
   * @returns {number} the current pseudoStateEpoch
   */
  invalidatePseudoState(pseudoStates) {
    const source = pseudoStates !== undefined ? pseudoStates : this._lastOpaquePseudoSource;
    if (source === null || source === undefined || !pseudoUsesOpaqueIdentity(source)) return 0;
    this._lastOpaquePseudoSource = source;
    this._pseudoEpoch += 1;
    this._negPseudoMemo.clear();
    return this._pseudoEpoch;
  }

  _bumpGeneration() {
    this._generation += 1;
    this._entryMemo.clear();
    this._mediaCache.clear();
    this._ruleMediaMemo = new WeakMap();
    this._mediaObjMemo = new WeakMap();
    this._contextMemo.clear();
    this._preparedMemo = new WeakMap();
    this._negPseudoMemo.clear();
    this._resetResolveNodeMemo();
  }

  _resetResolveNodeMemo() {
    this._resolveNodeVersion += 1;
    if (this._resolveNodeMemo && this._resolveNodeMemo.size > 0) this._resolveNodeMemo.clear();
  }

  _createCallContext(options) {
    const prepared = this._prepareContext(options);
    return {
      viewport: prepared.viewport,
      pseudoStates: prepared.pseudoStates,
      contextKey: prepared.contextKey,
      vpMediaKey: prepared.vpMediaKey,
      styles: this._styles || (this._styles = new Map()),
      counters: { recomputed: 0, cacheHits: 0, recomputedNodes: [] },
      visited: null,
      mediaCache: this._mediaCache,
      ruleMediaMemo: this._ruleMediaMemo,
      mediaObjMemo: this._mediaObjMemo,
      pseudoKeyMap: null,
    };
  }

  _acquireQueryContext(options) {
    if (this._queryCtxBusy) return { ctx: this._createCallContext(options), pooled: false };
    let ctx = this._queryCtx;
    if (!ctx) {
      ctx = this._createCallContext(options);
      this._queryCtx = ctx;
    }
    const prepared = this._prepareContext(options);
    ctx.viewport = prepared.viewport;
    ctx.pseudoStates = prepared.pseudoStates;
    ctx.contextKey = prepared.contextKey;
    ctx.vpMediaKey = prepared.vpMediaKey;
    ctx.styles = this._styles || (this._styles = new Map());
    ctx.counters.recomputed = 0;
    ctx.counters.cacheHits = 0;
    ctx.counters.recomputedNodes.length = 0;
    ctx.visited = null;
    ctx.mediaCache = this._mediaCache;
    ctx.ruleMediaMemo = this._ruleMediaMemo;
    ctx.mediaObjMemo = this._mediaObjMemo;
    if (ctx.pseudoKeyMap) ctx.pseudoKeyMap.clear();
    this._queryCtxBusy = true;
    return { ctx, pooled: true };
  }

  _releaseQueryContext(ctx, pooled) {
    if (pooled && ctx === this._queryCtx) {
      this._queryCtxBusy = false;
      ctx.pseudoStates = null;
      if (ctx.pseudoKeyMap) ctx.pseudoKeyMap.clear();
    }
  }

  _computeEntryMemoized(node, parentEntry, ctx, pseudoKey, pseudoElement = null, knownSnap, depPseudoKey = '') {
    const pseudoTag = pseudoElement || '';
    const stateKey = `${ctx.contextKey}|${pseudoKey}|${depPseudoKey}`;
    const snap = knownSnap !== undefined ? knownSnap : captureNodeInputs(node, this._needSiblingSnap, this._needDescSnap, this._needEmptySnap);
    const childrenRef = Array.isArray(node.childNodes) ? node.childNodes : (isArrayLikeKids(node.children) ? node.children : null);

    const byNode = this._entryMemo.get(node);
    if (byNode && snap) {
      const byPseudo = byNode.get(pseudoTag);
      if (byPseudo) {
        const hit = byPseudo.get(stateKey);
        if (
          hit
          && !hit.dirty
          && hit.parentEntry === parentEntry
          && hit.childrenRef === childrenRef
          && nodeMatchesInputs(node, hit.inputSnap)
        ) {
          return hit;
        }
      }
    }

    const entry = computeElementEntry(this, node, parentEntry, ctx, pseudoKey, pseudoElement, depPseudoKey);
    entry.inputSnap = snap;
    entry.childrenRef = childrenRef;

    if (snap) {
      let targetNode = byNode;
      if (!targetNode) {
        targetNode = new Map();
        if (this._entryMemo.size >= 8192) this._entryMemo.clear();
        this._entryMemo.set(node, targetNode);
      }
      let byPseudo = targetNode.get(pseudoTag);
      if (!byPseudo) {
        byPseudo = new Map();
        targetNode.set(pseudoTag, byPseudo);
      }
      if (byPseudo.size >= 32) byPseudo.clear();
      byPseudo.set(stateKey, entry);
    }
    return entry;
  }

  _depPseudoKey(node, pseudoElement, ctx) {
    if (!pseudoUsesOpaqueIdentity(ctx.pseudoStates)) return '';
    const mask = pseudoElement
      ? (this._pseudoElemDepMasks.get(pseudoElement) || 0)
      : this._elemPseudoDepMask;
    const base = computeDepPseudoKey(node, mask, ctx.pseudoStates, ctx);
    if (base === null) return null;
    const ep = this._pseudoEpoch;
    return ep > 0 ? `ep${ep}:${base}` : base;
  }

  _prepareContext(options) {
    beginSnapshotScope();
    // M1282: refresh the object-media fingerprint before any memo is
    // consulted, so an in-place mutation between resolves changes the
    // context key (and bumps the generation) on this very call.
    if (this._objectMedia && this._objectMedia.size > 0) {
      const fpNow = this._computeObjectMediaFp();
      if (fpNow !== this._objectMediaFp) this._objectMediaFp = fpNow;
    }
    const opts = options && typeof options === 'object' ? options : {};
    // M848: `env` / `media` duck-types on the resolve options feed the
    // pointer/hover/any/aspect media state (viewport fields win).
    const envRef = opts.env;
    const mediaRef = opts.media;
    const vpObj = opts.viewport;
    const rawPseudoStates = opts.pseudoStates;
    const pseudoStates = rawPseudoStates === undefined || rawPseudoStates === null
      ? nodePseudoStatesOf
      : rawPseudoStates;
    const canMemoVp = vpObj !== null && typeof vpObj === 'object';
    if (pseudoUsesOpaqueIdentity(pseudoStates)) this._lastOpaquePseudoSource = pseudoStates;

    const vpEntries = canMemoVp ? this._preparedMemo.get(vpObj) : undefined;
    if (vpEntries) {
      for (let i = 0; i < vpEntries.length; i++) {
        const cand = vpEntries[i];
        // M1282: a stored prepared context is only reusable while the
        // object-media fingerprint it was keyed under is still current;
        // otherwise fall through and rebuild with the fresh contextKey.
        if (cand.objMediaFp === (this._objectMediaFp || '')
          && cand.envRef === envRef && cand.mediaRef === mediaRef && cand.pseudoStates === pseudoStates) {
          const fp = pseudoFingerprint(pseudoStates);
          if (fp === cand.pseudoFp) {
            const vpNow = normalizeViewport(vpObj, { env: envRef, media: mediaRef });
            if (vpNow === cand.rawViewport) {
              if (this._lastContextKey !== null && this._lastContextKey !== cand.contextKey) {
                this._bumpGeneration();
              }
              this._lastContextKey = cand.contextKey;
              return cand.prepared;
            }
          }
          break;
        }
      }
    }

    const viewport = normalizeViewport(vpObj, { env: envRef, media: mediaRef });
    const sa = viewport.safeAreaInsets;
    const aspectKey = viewport.aspectRatio === null ? 'null' : String(viewport.aspectRatio);
    const fp = pseudoFingerprint(pseudoStates);
    // M1282: object-form rule media may be mutated in place between
    // resolves at an unchanged viewport. Fold their fingerprint into
    // the context key so the mutation misses every entry cache (and
    // bumps the generation) instead of serving stale media-gated rules.
    const objMediaFp = this._objectMediaFp || '';
    const contextKey = `${viewport.width}x${viewport.height}|${sa.top},${sa.right},${sa.bottom},${sa.left}|${viewport.prefersReducedMotion}|${viewport.pointer}|${viewport.hover}|${viewport.anyPointer}|${viewport.anyHover}|${aspectKey}|${objMediaFp}|${this._defaultFontSize}|${fp}`;
    if (this._lastContextKey !== null && this._lastContextKey !== contextKey) {
      this._bumpGeneration();
    }
    this._lastContextKey = contextKey;
    const memoHit = this._contextMemo.get(contextKey);
    let prepared;
    if (memoHit) {
      prepared = { viewport: memoHit.viewport, pseudoStates, contextKey, vpMediaKey: memoHit.vpMediaKey };
    } else {
      const vpMediaKey = viewportMediaKey(viewport);
      prepared = { viewport, pseudoStates, contextKey, vpMediaKey };
      if (this._contextMemo.size >= 128) this._contextMemo.clear();
      this._contextMemo.set(contextKey, { viewport, vpMediaKey });
    }
    if (canMemoVp) this._storePreparedMemo(vpObj, envRef, mediaRef, pseudoStates, viewport, contextKey, fp, prepared, objMediaFp);
    return prepared;
  }

  _storePreparedMemo(vpObj, envRef, mediaRef, pseudoStates, rawViewport, contextKey, pseudoFp, prepared, objMediaFp) {
    let list = this._preparedMemo.get(vpObj);
    if (!list) {
      list = [];
      this._preparedMemo.set(vpObj, list);
    }
    if (list.length >= 8) list.shift();
    list.push({ envRef, mediaRef, pseudoStates, pseudoFp, rawViewport, contextKey, prepared, objMediaFp: objMediaFp || '' });
  }

  _resolveEntryWithOptions(node, options) {
    this._enterPass();
    const acq = this._acquireQueryContext(options);
    try {
      return this._resolveNodeEntryMemo(node, acq.ctx);
    } finally {
      this._releaseQueryContext(acq.ctx, acq.pooled);
      this._leavePass();
    }
  }

  _resolveElementInternal(node, parentEntry, ctx) {
    const pseudoKey = nodePseudoKeyFast(ctx.pseudoStates, node, ctx);
    const cached = this._cache.get(node);
    if (
      cached
      && !cached.dirty
      && cached.contextKey === ctx.contextKey
      && cached.pseudoKey === pseudoKey
      && cached.parentFingerprint === (parentEntry ? parentEntry.inheritedFingerprint : '')
    ) {
      const depPseudoKey = this._elemPseudoDepMask ? this._depPseudoKey(node, null, ctx) : cached.depPseudoKey;
      if (depPseudoKey !== null && cached.depPseudoKey === depPseudoKey) {
        if (nodeMatchesInputs(node, cached.inputSnap)) {
          ctx.counters.cacheHits += 1;
          this.stats.cacheHitCount += 1;
          ctx.styles.set(node, cached.record);
          if (ctx.stylesV2) ctx.stylesV2.set(node, cached.styleRecordV2);
          if (node.styleRecord !== cached.record) node.styleRecord = cached.record;
          if (node.styleRecordV2 !== cached.styleRecordV2) node.styleRecordV2 = cached.styleRecordV2;
          if (ctx.visited) ctx.visited.add(node);
          return cached;
        }
        this.invalidate(node);
      }
    }
    const depPseudoKey = this._depPseudoKey(node, null, ctx);
    const snap = captureNodeInputs(node, this._needSiblingSnap, this._needDescSnap, this._needEmptySnap);
    const entry = this._computeEntryMemoized(node, parentEntry, ctx, pseudoKey, null, snap, depPseudoKey);
    this._cache.set(node, entry);
    ctx.styles.set(node, entry.record);
    if (ctx.stylesV2) ctx.stylesV2.set(node, entry.styleRecordV2);
    if (node.styleRecord !== entry.record) node.styleRecord = entry.record;
    if (node.styleRecordV2 !== entry.styleRecordV2) node.styleRecordV2 = entry.styleRecordV2;
    if (ctx.visited) ctx.visited.add(node);
    ctx.counters.recomputed += 1;
    this.stats.recomputedCount += 1;
    ctx.counters.recomputedNodes.push(node);
    return entry;
  }

  _walk(node, parentEntry, ctx) {
    if (!node) return;
    if (!isElementNode(node)) {
      const kids = Array.isArray(node.childNodes) ? node.childNodes : [];
      for (const c of kids) this._walk(c, parentEntry, ctx);
      return;
    }
    const entry = this._resolveElementInternal(node, parentEntry, ctx);
    const kids = Array.isArray(node.childNodes) ? node.childNodes : [];
    for (const c of kids) {
      if (isElementNode(c)) this._walk(c, entry, ctx);
    }
  }

  /**
   * Resolve the whole tree into StyleRecords. Entries that are still valid
   * against the previous resolve (same viewport / pseudo source / parent
   * inherited state and not invalidated) are reused and counted as cache hits.
   *
   * @param {object} root
   * @param {{viewport?:{width:number,height:number}, env?:object, media?:object, pseudoStates?:*} } [options]
   * `env` / `media` duck-types carry pointer/hover/any/aspect state
   * for media evaluation (viewport fields win; M848).
   * @returns {{styles: Map<object, object>, stylesV2: Map<object, Uint32Array|null>, sideTables: object, sideTablesV2: object, recomputedCount: number, cacheHitCount: number, recomputedNodes: object[]}}
   * `stylesV2` mirrors `styles` node-for-node (null where the v2 emitter
   * cannot represent the node — see `getStyleRecordV2Error`);
   * `sideTablesV2` is the resolver's typed side-table container addressed
   * by those records' ref words 108..119.
   */
  resolveTree(root, options = {}) {
    this._enterPass();
    try {
      this._resetResolveNodeMemo();
      const prepared = this._prepareContext(options);
      const styles = new Map();
      this._styles = styles;
      const stylesV2 = new Map();
      const ctx = {
        viewport: prepared.viewport,
        pseudoStates: prepared.pseudoStates,
        contextKey: prepared.contextKey,
        vpMediaKey: prepared.vpMediaKey,
        styles,
        stylesV2,
        counters: { recomputed: 0, cacheHits: 0, recomputedNodes: [] },
        visited: new Set(),
        mediaCache: this._mediaCache,
        ruleMediaMemo: this._ruleMediaMemo,
        mediaObjMemo: this._mediaObjMemo,
        pseudoKeyMap: null,
      };
      if (root) this._walk(root, null, ctx);
      for (const node of Array.from(this._cache.keys())) {
        if (!ctx.visited.has(node)) this._cache.delete(node);
      }
      for (const node of Array.from(this._pseudoCache.keys())) {
        if (!ctx.visited.has(node)) this._pseudoCache.delete(node);
      }
      return {
        styles,
        stylesV2,
        sideTables: sideTablesView(this._tables),
        sideTablesV2: this._styleRecordV2Tables,
        recomputedCount: ctx.counters.recomputed,
        cacheHitCount: ctx.counters.cacheHits,
        recomputedNodes: ctx.counters.recomputedNodes,
      };
    } finally {
      this._leavePass();
    }
  }

  _elementChain(node) {
    const chain = [];
    let cur = node;
    let guard = 0;
    while (cur && typeof cur === 'object' && guard < 100000) {
      if (isElementNode(cur)) chain.push(cur);
      cur = cur.parentNode;
      guard += 1;
    }
    if (guard >= 100000) {
      chain.length = 0;
      const seen = new Set();
      let c = node;
      while (c && !seen.has(c)) {
        seen.add(c);
        if (isElementNode(c)) chain.push(c);
        c = c.parentNode;
      }
    }
    chain.reverse();
    return { chain, target: chain.length > 0 ? chain[chain.length - 1] : null };
  }

  _resolveNodeEntry(node, ctx) {
    if (!node || typeof node !== 'object') return null;
    const { chain } = this._elementChain(node);
    let entry = null;
    for (let i = 0; i < chain.length; i++) entry = this._resolveElementInternal(chain[i], entry, ctx);
    return entry;
  }

  _validateResolveMemo(target, memo, ctx) {
    const { chain } = this._elementChain(target);
    const count = chain.length;
    if (count === 0 || count !== memo.chainNodes.length) return null;
    const chainNodes = memo.chainNodes;
    for (let i = 0; i < count; i++) if (chainNodes[i] !== chain[i]) return null;
    const entries = memo.entries;
    for (let i = 0; i < count; i++) {
      const n = chainNodes[i];
      const entry = this._cache.get(n);
      if (!entry || entry !== entries[i] || entry.dirty || entry.contextKey !== ctx.contextKey) return null;
      const expectedParent = i > 0 ? entries[i - 1].inheritedFingerprint : '';
      if (entry.parentFingerprint !== expectedParent) return null;
      const snap = entry.inputSnap;
      const needsSibling = memo.sibNeeds ? memo.sibNeeds[i] : true;
      if (!snap || !nodeMatchesMemoSnap(n, snap, memo.sibSnaps ? memo.sibSnaps[i] : undefined, needsSibling)) return null;
      const pseudoKey = nodePseudoKeyFast(ctx.pseudoStates, n, ctx);
      if (pseudoKey !== entry.pseudoKey) return null;
      if (this._elemPseudoDepMask) {
        const depPseudoKey = this._depPseudoKey(n, null, ctx);
        if (depPseudoKey === null || depPseudoKey !== entry.depPseudoKey) return null;
      }
    }
    return entries;
  }

  _resolveNodeEntryMemo(node, ctx) {
    if (!node || typeof node !== 'object') return null;
    const { chain, target } = this._elementChain(node);
    if (!target) return null;
    const memo = this._resolveNodeMemo.get(target);
    if (memo && memo.version === this._resolveNodeVersion && memo.contextKey === ctx.contextKey) {
      const entries = this._validateResolveMemo(target, memo, ctx);
      if (entries) {
        const count = entries.length;
        for (let i = 0; i < count; i++) {
          const e = entries[i];
          if (ctx.styles) ctx.styles.set(memo.chainNodes[i], e.record);
          if (ctx.stylesV2) ctx.stylesV2.set(memo.chainNodes[i], e.styleRecordV2);
          if (memo.chainNodes[i].styleRecord !== e.record) memo.chainNodes[i].styleRecord = e.record;
          if (memo.chainNodes[i].styleRecordV2 !== e.styleRecordV2) memo.chainNodes[i].styleRecordV2 = e.styleRecordV2;
        }
        ctx.counters.cacheHits += count;
        this.stats.cacheHitCount += count;
        this.stats.resolveNodeMemoHits += 1;
        return entries[count - 1];
      }
    }
    this.stats.resolveNodeMemoMisses += 1;
    let entry = null;
    const entries = new Array(chain.length);
    for (let i = 0; i < chain.length; i++) {
      entry = this._resolveElementInternal(chain[i], entry, ctx);
      entries[i] = entry;
    }
    if (entry) {
      const sibNeeds = new Array(chain.length);
      for (let i = 0; i < chain.length; i++) {
        sibNeeds[i] = nodeNeedsSiblingMemoCheck(this._invalSummary, chain[i]);
      }
      const sibSnaps = captureMemoSiblingSnaps(chain, entries, sibNeeds);
      let canMemo = sibSnaps !== null;
      if (canMemo) {
        for (let i = 0; i < chain.length; i++) {
          const e = this._cache.get(chain[i]);
          if (!e || e.dirty || e !== entries[i] || !e.inputSnap) {
            canMemo = false;
            break;
          }
        }
      }
      if (canMemo) {
        if (this._resolveNodeMemo.size >= 8192) this._resolveNodeMemo.clear();
        this._resolveNodeMemo.set(target, {
          version: this._resolveNodeVersion,
          contextKey: ctx.contextKey,
          chainNodes: chain,
          entries,
          sibSnaps,
          sibNeeds,
        });
      }
    }
    return entry;
  }

  /**
   * Resolve (or fetch from cache) a single node, resolving missing ancestors
   * on demand so inheritance is always based on computed parent records.
   *
   * @param {object} node
   * @param {{viewport?:{width:number,height:number}, env?:object, media?:object, pseudoStates?:*} } [options]
   * @returns {object|null} the node's StyleRecord (`{buffer,f32,u32,i32}`)
   */
  resolveNode(node, options = {}) {
    if (!node || typeof node !== 'object') return null;
    this._enterPass();
    const acq = this._acquireQueryContext(options);
    try {
      this.stats.resolveNodeCalls += 1;
      const entry = this._resolveNodeEntryMemo(node, acq.ctx);
      return entry ? entry.record : null;
    } finally {
      this._releaseQueryContext(acq.ctx, acq.pooled);
      this._leavePass();
    }
  }

  _hasMatchingPseudoRule(node, pseudoElement, ctx) {
    for (let i = 0; i < this._pseudoRules.length; i++) {
      const rule = this._pseudoRules[i];
      if (rule.pseudoElement !== pseudoElement) continue;
      if (rule.media !== null && !ruleMatchesMediaForCtx(rule, ctx)) continue;
      if (matchPseudoElementSelector(rule.ast, node, pseudoElement, ctx.pseudoStates).matched) return true;
    }
    return false;
  }

  /**
   * Resolve the computed StyleRecord of a pseudo-element (e.g. `'::before'`)
   * for an originating element. Pseudo rules are matched against `node`, the
   * pseudo inherits from the element's computed entry, and the result is
   * cached separately from element records. Returns null when the node is not
   * an element, the pseudo-element name is malformed, or no pseudo rule matches.
   *
   * @param {object} node originating element
   * @param {string} pseudoElement e.g. '::before', ':after', '::placeholder'
   * @param {{viewport?:{width:number,height:number}, env?:object, media?:object, pseudoStates?:*} } [options]
   * @returns {object|null} StyleRecord (`{buffer,f32,u32,i32}`)
   */
  resolvePseudo(node, pseudoElement, options = {}) {
    const entry = this._resolvePseudoEntry(node, pseudoElement, options);
    return entry ? entry.record : null;
  }

  _resolvePseudoEntry(node, pseudoElement, options = {}) {
    if (!isElementNode(node)) return null;
    const wanted = normalizePseudoElement(pseudoElement);
    if (wanted === null) return null;
    if (!this._pseudoRules.some((rule) => rule.pseudoElement === wanted)) return null;
    this._enterPass();
    const acq = this._acquireQueryContext(options);
    try {
      const ctx = acq.ctx;
      const elementEntry = this._resolveNodeEntryMemo(node, ctx);
      if (!elementEntry) return null;
      const pseudoKey = nodePseudoKeyFast(ctx.pseudoStates, node, ctx);
      const depPseudoKey = this._depPseudoKey(node, wanted, ctx);
      const parentFp = elementEntry.inheritedFingerprint;
      const byPseudoExisting = this._pseudoCache.get(node);
      const cached = byPseudoExisting ? byPseudoExisting.get(wanted) : null;
      if (
        cached
        && !cached.dirty
        && depPseudoKey !== null
        && cached.contextKey === ctx.contextKey
        && cached.pseudoKey === pseudoKey
        && cached.depPseudoKey === depPseudoKey
        && cached.parentFingerprint === parentFp
        && cached.pseudoElement === wanted
        && nodeMatchesInputs(node, cached.inputSnap)
      ) {
        this.stats.cacheHitCount += 1;
        return cached;
      }

      const nodeSnap = captureNodeInputs(node, this._needSiblingSnap, this._needDescSnap, this._needEmptySnap);
      const negKey = nodeSnap && depPseudoKey !== null ? `${ctx.contextKey}|${pseudoKey}|${depPseudoKey}` : null;
      if (negKey !== null) {
        const byPseudoNeg = this._negPseudoMemo.get(node);
        if (byPseudoNeg) {
          const rec = byPseudoNeg.get(wanted);
          if (rec && rec.key === negKey && nodeMatchesInputs(node, rec.snap)) return null;
        }
      }
      if (!this._hasMatchingPseudoRule(node, wanted, ctx)) {
        if (negKey !== null && nodeSnap) {
          let byPseudoNeg = this._negPseudoMemo.get(node);
          if (!byPseudoNeg) {
            byPseudoNeg = new Map();
            if (this._negPseudoMemo.size >= 8192) this._negPseudoMemo.clear();
            this._negPseudoMemo.set(node, byPseudoNeg);
          }
          byPseudoNeg.set(wanted, { key: negKey, snap: nodeSnap });
        }
        return null;
      }

      const entry = this._computeEntryMemoized(node, elementEntry, ctx, pseudoKey, wanted, nodeSnap, depPseudoKey ?? '');
      let byPseudo = byPseudoExisting;
      if (!byPseudo) {
        byPseudo = new Map();
        this._pseudoCache.set(node, byPseudo);
      }
      byPseudo.set(wanted, entry);
      this.stats.recomputedCount += 1;
      return entry;
    } finally {
      this._releaseQueryContext(acq.ctx, acq.pooled);
      this._leavePass();
    }
  }

  /**
   * Compute the root element font size used for `rem` on `node` (the root
   * element's computed font-size, defaulting to `defaultFontSize` otherwise).
   * Useful for wiring air-layout rem resolution via `getRootFontSize`.
   *
   * @param {object} node
   * @param {{viewport?:{width:number,height:number}, env?:object, media?:object, pseudoStates?:*} } [options]
   * @returns {number}
   */
  getRootFontSize(node, options = {}) {
    if (!isElementNode(node)) return this._defaultFontSize;
    const entry = this._resolveEntryWithOptions(node, options);
    if (!entry || !Number.isFinite(entry.rootFontSizeForChildren)) return this._defaultFontSize;
    return entry.rootFontSizeForChildren;
  }

  /**
   * Mark a node and its descendants stale so the next resolve recomputes them.
   * @param {object} node
   * @returns {number} number of cache entries marked dirty
   */
  invalidate(node) {
    let count = 0;
    const seen = new Set();
    const stack = [node];
    while (stack.length > 0) {
      const n = stack.pop();
      if (!n || seen.has(n)) continue;
      seen.add(n);
      const entry = this._cache.get(n);
      if (entry && !entry.dirty) {
        entry.dirty = true;
        count += 1;
      }
      const pseudoMap = this._pseudoCache.get(n);
      if (pseudoMap) {
        for (const pseudoEntry of pseudoMap.values()) {
          if (!pseudoEntry.dirty) {
            pseudoEntry.dirty = true;
            count += 1;
          }
        }
      }
      const kids = Array.isArray(n.childNodes) ? n.childNodes : [];
      for (const c of kids) if (isElementNode(c)) stack.push(c);
    }
    this._bumpGeneration();
    return count;
  }

  _traverseDirty(node, parentEntry, ctx) {
    if (!isElementNode(node)) {
      const kids = Array.isArray(node.childNodes) ? node.childNodes : [];
      for (const c of kids) if (isElementNode(c)) this._traverseDirty(c, parentEntry, ctx);
      return null;
    }
    const pseudoKey = nodePseudoKeyFast(ctx.pseudoStates, node, ctx);
    const expectedParentFingerprint = parentEntry ? parentEntry.inheritedFingerprint : '';
    const cached = this._cache.get(node);
    if (
      cached &&
      !cached.dirty &&
      cached.contextKey === ctx.contextKey &&
      cached.pseudoKey === pseudoKey &&
      cached.parentFingerprint === expectedParentFingerprint
    ) {
      const depPseudoKey = this._elemPseudoDepMask ? this._depPseudoKey(node, null, ctx) : cached.depPseudoKey;
      if (depPseudoKey !== null && cached.depPseudoKey === depPseudoKey && nodeMatchesInputs(node, cached.inputSnap)) {
        ctx.counters.cacheHits += 1;
        this.stats.cacheHitCount += 1;
        ctx.styles.set(node, cached.record);
        if (ctx.stylesV2) ctx.stylesV2.set(node, cached.styleRecordV2);
        if (node.styleRecord !== cached.record) node.styleRecord = cached.record;
        if (node.styleRecordV2 !== cached.styleRecordV2) node.styleRecordV2 = cached.styleRecordV2;
        if (ctx.passThrough && ctx.passThrough.has(node)) {
          const passKids = Array.isArray(node.childNodes) ? node.childNodes : [];
          for (let k = 0; k < passKids.length; k++) {
            if (isElementNode(passKids[k])) this._traverseDirty(passKids[k], cached, ctx);
          }
        }
        return cached;
      }
      this.invalidate(node);
    }
    const depPseudoKey = this._depPseudoKey(node, null, ctx);
    const snap = captureNodeInputs(node, this._needSiblingSnap, this._needDescSnap, this._needEmptySnap);
    const entry = this._computeEntryMemoized(node, parentEntry, ctx, pseudoKey, null, snap, depPseudoKey);
    this._cache.set(node, entry);
    ctx.styles.set(node, entry.record);
    if (ctx.stylesV2) ctx.stylesV2.set(node, entry.styleRecordV2);
    if (node.styleRecord !== entry.record) node.styleRecord = entry.record;
    if (node.styleRecordV2 !== entry.styleRecordV2) node.styleRecordV2 = entry.styleRecordV2;
    ctx.counters.recomputed += 1;
    this.stats.recomputedCount += 1;
    ctx.counters.recomputedNodes.push(node);
    const kids = Array.isArray(node.childNodes) ? node.childNodes : [];
    for (const c of kids) if (isElementNode(c)) this._traverseDirty(c, entry, ctx);
    return entry;
  }

  /**
   * Expand mutation dirty records over the single tree.
   *
   * Input records use the resolver dirty convention (`{ node, mask }` with
   * DIRTY bits, bare VNodes accepted as full-tree records). Records for the
   * same node are deduped by OR-merging their masks (insertion order kept).
   * Additional records are returned only when the stylesheet dependency
   * summary built in `setRules` proves selector matching can fan out to
   * other nodes:
   *   - `+` / `~` sibling combinator right-hand scopes (subsequent sibling
   *     elements and their subtrees),
   *   - structural pseudo-classes (`:first-child`, `:last-child`,
   *     `:nth-child`, `:nth-last-child`, `:nth-of-type`,
   *     `:nth-last-of-type`, `:only-child`, `:only-of-type`, `:empty`) on
   *     childList / membership / `of S` changes,
   *   - `:has(...)` ancestor anchors (and preceding siblings for
   *     `:has(+ ...)` / `:has(~ ...)`),
   *   - dynamic pseudo-state changes (`PSEUDO_CLASS` / checked / disabled)
   *     feeding sibling or ancestor state selectors.
   * A stylesheet without any of those selector features returns the merged
   * input records unchanged (zero fanout).
   *
   * The returned expanded batch is single-use per mutation batch: call it
   * once on the records produced for the current change, feed the result to
   * resolveDirty, and start the next frame from that frame's fresh raw
   * records. Re-expanding an already resolved batch is not the intended use;
   * a consumed CHILD_LIST batch whose parent inputSnap has refreshed can take
   * one bounded extra step before settling (safe superset, with extra records).
   *
   * @param {Array<object>|object} records
   * @param {{viewport?:{width:number,height:number}, env?:object, media?:object, pseudoStates?:*} } [options]
   * @returns {Array<{node, mask:number}>}
   */
  expandDirty(records, options = {}) {
    void options;
    const inputList = Array.isArray(records) ? records : (records ? [records] : []);
    const merged = new Map();
    const processed = new Map();
    const queue = [];
    let queueIndex = 0;
    const addRecord = (node, rawMask) => {
      if (!node || typeof node !== 'object') return false;
      const mask = normalizeExpansionDirtyMask(rawMask);
      const prev = merged.get(node);
      if (prev === undefined) {
        merged.set(node, mask);
        queue.push(node);
        return true;
      }
      const next = mergeDirtyMask(prev, mask);
      if (next !== prev) {
        merged.set(node, next);
        queue.push(node);
        return true;
      }
      return false;
    };
    for (let i = 0; i < inputList.length; i++) {
      const item = inputList[i];
      if (!item || typeof item !== 'object') continue;
      if (item.node && typeof item.node === 'object') {
        addRecord(item.node, item.mask);
      } else if (isExpansionVNodeLike(item)) {
        addRecord(item, undefined);
      }
    }
    if (merged.size === 0) return [];
    const summary = this._invalSummary;
    const plan = summary && summary.expansion ? summary.expansion : emptyExpansionPlan();
    let guard = 0;
    while (queueIndex < queue.length) {
      guard += 1;
      if (guard > MAX_EXPANSION_VISITED * 4) break;
      const node = queue[queueIndex];
      queueIndex += 1;
      const mask = merged.get(node);
      if (processed.get(node) === mask) continue;
      processed.set(node, mask);
      this._expandDirtyNode(node, mask, plan, addRecord);
    }
    const out = new Array(merged.size);
    let idx = 0;
    for (const [node, mask] of merged) {
      out[idx] = { node, mask };
      idx += 1;
    }
    return out;
  }

  _expandDirtyNode(node, mask, plan, addRecord) {
    if (!node || typeof node !== 'object') return;
    const effectiveMask = mask === 0 ? DIRTY_MASK : mask;
    if (effectiveMask === 0 || (effectiveMask & ~DIRTY.STYLE) === 0) return;
    const isEl = isElementNode(node);
    const cached = this._cache.get(node);
    const snap = cached ? cached.inputSnap : null;
    const change = describeExpansionNodeChange(node, snap);
    if (isEl && plan.hasSiblingCombinator && plan.complexes.length > 0) {
      for (let ci = 0; ci < plan.complexes.length; ci++) {
        const complex = plan.complexes[ci];
        const parts = complex.parts;
        for (let p = 0; p < parts.length - 1; p++) {
          const part = parts[p];
          if (!expansionPartCouldChange(part, node, change, effectiveMask)) continue;
          propagateSiblingExpansion(node, p, complex, addRecord);
        }
      }
    }
    const childListish = (effectiveMask & (DIRTY.CHILD_LIST | DIRTY.REMOVE)) !== 0;
    const subtreeish = (effectiveMask & DIRTY.SUBTREE) !== 0;
    if (plan.structuralPosition && isEl && childListish) {
      const kidsChanged = !snap || !nodeKidsSourceMatches(node, snap);
      if (kidsChanged) {
        const kids = kidListOf(node);
        if (kids) {
          const len = Math.min(kids.length, 1000000);
          for (let i = 0; i < len; i++) {
            if (isElementNode(kids[i])) addRecord(kids[i], EXPANSION_FANOUT_MASK);
          }
        }
      } else {
        const parent = node.parentNode;
        if (parent && typeof parent === 'object') {
          if (isElementNode(parent)) addRecord(parent, EXPANSION_FANOUT_MASK);
          const siblings = kidListOf(parent);
          if (siblings) {
            const len = Math.min(siblings.length, 1000000);
            for (let i = 0; i < len; i++) {
              if (isElementNode(siblings[i])) addRecord(siblings[i], EXPANSION_FANOUT_MASK);
            }
          }
        }
      }
    }
    if (plan.structuralEmpty && !isEl && (effectiveMask & (DIRTY.TEXT | DIRTY.SUBTREE | DIRTY.CHILD_LIST | DIRTY.REMOVE)) !== 0) {
      const parentEl = parentElementOfNode(node);
      if (parentEl) addRecord(parentEl, EXPANSION_FANOUT_MASK);
    }
    if (plan.structuralOfSet && isEl && (effectiveMask & (DIRTY.CLASS | DIRTY.ATTR | DIRTY.PSEUDO_CLASS)) !== 0) {
      const parent = node.parentNode;
      const siblings = parent && typeof parent === 'object' ? kidListOf(parent) : null;
      if (siblings) {
        const len = Math.min(siblings.length, 1000000);
        for (let i = 0; i < len; i++) {
          if (isElementNode(siblings[i]) && siblings[i] !== node) addRecord(siblings[i], EXPANSION_FANOUT_MASK);
        }
      }
    }
    if (isEl && (effectiveMask & DIRTY.PSEUDO_CLASS) !== 0 && plan.stateAncestorParts.length > 0) {
      let anc = parentElementOfNode(node);
      let guard = 0;
      while (anc && guard < 100000) {
        let sensitive = false;
        for (let i = 0; i < plan.stateAncestorParts.length; i++) {
          if (expansionBaseMatches(plan.stateAncestorParts[i], anc)) { sensitive = true; break; }
        }
        if (sensitive) addRecord(anc, EXPANSION_FANOUT_MASK);
        anc = parentElementOfNode(anc);
        guard += 1;
      }
    }
    if (plan.hasRules) {
      const chain = [];
      let anc = isEl ? parentElementOfNode(node) : parentElementOfNode(node);
      let guard = 0;
      while (anc && guard < 100000) {
        addRecord(anc, EXPANSION_FANOUT_MASK);
        anc = parentElementOfNode(anc);
        guard += 1;
      }
      let chainEl = isEl ? node : parentElementOfNode(node);
      guard = 0;
      while (chainEl && guard < 100000) {
        chain.push(chainEl);
        chainEl = parentElementOfNode(chainEl);
        guard += 1;
      }
      if (plan.hasSiblingAnchor) {
        for (let ci = 0; ci < chain.length; ci++) {
          const el = chain[ci];
          const parent = el.parentNode;
          const siblings = parent && typeof parent === 'object' ? kidListOf(parent) : null;
          if (!siblings) continue;
          const len = Math.min(siblings.length, 1000000);
          for (let i = 0; i < len; i++) {
            const sib = siblings[i];
            if (sib === el) break;
            if (isElementNode(sib)) addRecord(sib, EXPANSION_FANOUT_MASK);
          }
        }
      }
      if (plan.hasSiblingCombinator && plan.complexes.length > 0) {
        for (let ci = 0; ci < chain.length; ci++) {
          const el = chain[ci];
          for (let xi = 0; xi < plan.complexes.length; xi++) {
            const complex = plan.complexes[xi];
            const parts = complex.parts;
            for (let p = 0; p < parts.length - 1; p++) {
              const part = parts[p];
              if (!part || !part.hasHas) continue;
              if (!expansionBaseMatches(part, el)) continue;
              propagateSiblingExpansion(el, p, complex, addRecord);
            }
          }
        }
      }
    }
  }

  /**
   * Incremental update for dirty nodes. Each entry may be a VNode or a
   * `{ node, mask }` record:
   *   - mask strictly `DIRTY.STYLE` (inline style write only): recompute the
   *     node, and descendants only when the inherited fingerprint changed;
   *   - CLASS / ATTR (optionally combined with STYLE) masks: consult the
   *     stylesheet dependency summary built in `setRules`. When the node's
   *     changed class tokens / id / attributes can only affect descendants
   *     through ancestor-capable selector compounds, only descendants whose
   *     subject compound could match those selectors are marked dirty; when
   *     no selector depends on the changed token/attribute the subtree is
   *     skipped and inheritance still propagates via `inheritedFingerprint`.
   *     Complex/unknown selector features (`:has()`, `:nth-child(... of S)`),
   *     structural changes, pseudo-state flags, style-attribute cascades and
   *     forwarded parent dirty records fall back to the safe full-subtree
   *     invalidation;
   *   - any other mask / plain VNode: invalidate the node and its subtree
   *     (child/pseudo/text changes can affect selector matching).
   * Untouched subtrees remain cache hits. `stats.invalidationNarrowedCount`,
   * `stats.invalidationFallbackCount` and
   * `stats.invalidationAffectedTargetsCount` report which path each dirty
   * record took (additive, non-breaking counters).
   *
   * @param {Array<object>|object} dirtyNodes
   * @param {{viewport?:{width:number,height:number}, env?:object, media?:object, pseudoStates?:*} } [options]
   * @returns {{styles: Map<object, object>, stylesV2: Map<object, Uint32Array|null>, sideTables: object, sideTablesV2: object, recomputedCount: number, cacheHitCount: number, recomputedNodes: object[]}}
   * `stylesV2` / `sideTablesV2` mirror `resolveTree` (see there).
   */
  resolveDirty(dirtyNodes, options = {}) {
    this._enterPass();
    try {
      return this._resolveDirtyInner(dirtyNodes, options);
    } finally {
      this._leavePass();
    }
  }

  _resolveDirtyInner(dirtyNodes, options) {
    const prepared = this._prepareContext(options);
    const styles = this._styles || (this._styles = new Map());
    const stylesV2 = new Map();
    const ctx = {
      viewport: prepared.viewport,
      pseudoStates: prepared.pseudoStates,
      contextKey: prepared.contextKey,
      vpMediaKey: prepared.vpMediaKey,
      styles,
      stylesV2,
      counters: { recomputed: 0, cacheHits: 0, recomputedNodes: [] },
      mediaCache: this._mediaCache,
      ruleMediaMemo: this._ruleMediaMemo,
      mediaObjMemo: this._mediaObjMemo,
      pseudoKeyMap: null,
      passThrough: null,
    };
    const list = Array.isArray(dirtyNodes) ? dirtyNodes : (dirtyNodes ? [dirtyNodes] : []);
    if (list.length > 0) this._resetResolveNodeMemo();
    const starts = new Set();
    const explicitTargets = new Set();
    const passThrough = new Set();
    const markEntryDirty = (n) => {
      let changed = false;
      const e = this._cache.get(n);
      if (e && !e.dirty) {
        e.dirty = true;
        changed = true;
      }
      const pseudoMap = this._pseudoCache.get(n);
      if (pseudoMap) {
        for (const pseudoEntry of pseudoMap.values()) {
          if (!pseudoEntry.dirty) {
            pseudoEntry.dirty = true;
            changed = true;
          }
        }
      }
      return changed;
    };
    const addPassThroughAncestors = (n) => {
      let p = n ? n.parentNode : null;
      let guard = 0;
      while (p && typeof p === 'object' && guard < 100000) {
        if (isElementNode(p)) passThrough.add(p);
        p = p.parentNode;
        guard += 1;
      }
    };
    for (const item of list) {
      let node;
      let mask = null;
      if (item && typeof item === 'object' && item.node && typeof item.mask === 'number') {
        node = item.node;
        mask = item.mask;
      } else {
        node = item;
      }
      if (!node) continue;
      const styleOnly = mask !== null && mask !== 0 && (mask & ~DIRTY.STYLE) === 0;
      const narrowEligible = !styleOnly && mask !== null && mask !== 0
        && (mask & ~(DIRTY.CLASS | DIRTY.ATTR | DIRTY.STYLE)) === 0
        && (mask & (DIRTY.CLASS | DIRTY.ATTR)) !== 0;
      if (styleOnly) {
        markEntryDirty(node);
      } else if (narrowEligible) {
        const outcome = this._narrowDirtyNode(node, ctx, explicitTargets, passThrough, markEntryDirty, addPassThroughAncestors);
        if (outcome.ok) {
          this.stats.invalidationNarrowedCount += 1;
          this.stats.invalidationAffectedTargetsCount += outcome.targetsMarked;
        } else {
          this.invalidate(node);
          this.stats.invalidationFallbackCount += 1;
        }
      } else {
        this.invalidate(node);
        this.stats.invalidationFallbackCount += 1;
      }
      let start = node;
      let p = node.parentNode;
      while (p) {
        if (isElementNode(p)) {
          const pe = this._cache.get(p);
          let usable = pe && !pe.dirty && pe.contextKey === ctx.contextKey && pe.pseudoKey === nodePseudoKeyFast(ctx.pseudoStates, p, ctx);
          if (usable && pe.inputSnap) {
            // M1282: a parent the caller did not name in the dirty list
            // may still have changed in place (inline custom property,
            // class, attributes) behind the dirty descendant — the same
            // in-place mutation resolveTree/resolveNode detect via
            // nodeMatchesInputs on the way down. Without re-validating
            // the ancestor chain here, the dirty descendant recomputes
            // against the parent's stale entry and keeps serving the
            // old inherited custom property / inherited values.
            usable = nodeMatchesInputs(p, pe.inputSnap);
          }
          if (!usable) {
            start = p;
            p = p.parentNode;
            continue;
          }
        }
        break;
      }
      starts.add(start);
    }
    if (passThrough.size > 0) ctx.passThrough = passThrough;
    const startList = Array.from(starts);
    const ordered = [];
    for (const s of startList) {
      let covered = false;
      for (const o of startList) {
        if (o === s) continue;
        if (isAncestorOf(o, s)) {
          covered = true;
          break;
        }
      }
      if (!covered) ordered.push(s);
    }
    for (const s of ordered) {
      let parentEntry = null;
      const pp = s.parentNode;
      if (isElementNode(pp)) {
        const pe = this._cache.get(pp);
        if (pe && !pe.dirty) parentEntry = pe;
      }
      this._traverseDirty(s, parentEntry, ctx);
    }
    return {
      styles,
      stylesV2,
      sideTables: sideTablesView(this._tables),
      sideTablesV2: this._styleRecordV2Tables,
      recomputedCount: ctx.counters.recomputed,
      cacheHitCount: ctx.counters.cacheHits,
      recomputedNodes: ctx.counters.recomputedNodes,
    };
  }

  _narrowDirtyNode(node, ctx, explicitTargets, passThrough, markEntryDirty, addPassThroughAncestors) {
    const summary = this._invalSummary;
    if (!summary || !summary.narrowable) return { ok: false, targetsMarked: 0 };
    if (!isElementNode(node)) return { ok: false, targetsMarked: 0 };
    const cached = this._cache.get(node);
    if (!cached || cached.dirty) return { ok: false, targetsMarked: 0 };
    const snap = cached.inputSnap;
    if (!snap) return { ok: false, targetsMarked: 0 };
    const change = classifyDirtyNodeChange(node, snap, this._needSiblingSnap, this._needDescSnap, this._needEmptySnap);
    if (!change || change.fullFallback) return { ok: false, targetsMarked: 0 };
    if (!change.classChanged && !change.idChanged
      && change.changedAttrs.size === 0 && !change.styleChanged) {
      return { ok: false, targetsMarked: 0 };
    }
    const affected = collectAffectedGroups(summary, change);
    const targets = [];
    if (affected.size > 0) {
      const groups = Array.from(affected);
      try {
        const stack = [];
        const rootKids = Array.isArray(node.childNodes) ? node.childNodes : [];
        for (let i = rootKids.length - 1; i >= 0; i--) {
          if (isElementNode(rootKids[i])) stack.push(rootKids[i]);
        }
        let guard = 0;
        while (stack.length > 0) {
          if (guard >= 200000) return { ok: false, targetsMarked: 0 };
          guard += 1;
          const d = stack.pop();
          let matched = false;
          for (let g = 0; g < groups.length; g++) {
            if (subjectFilterMatchesNode(groups[g].filter, d)) {
              matched = true;
              break;
            }
          }
          if (matched) targets.push(d);
          const kids = Array.isArray(d.childNodes) ? d.childNodes : [];
          for (let i = kids.length - 1; i >= 0; i--) {
            if (isElementNode(kids[i])) stack.push(kids[i]);
          }
        }
      } catch {
        return { ok: false, targetsMarked: 0 };
      }
    }
    markEntryDirty(node);
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      if (t === node) continue;
      explicitTargets.add(t);
      markEntryDirty(t);
      addPassThroughAncestors(t);
    }
    return { ok: true, targetsMarked: targets.length };
  }
}

const selectorAstCache = new Map();
function deepFreezeSelectorAst(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) deepFreezeSelectorAst(value[i]);
    return Object.freeze(value);
  }
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) deepFreezeSelectorAst(value[keys[i]]);
  return Object.freeze(value);
}
function parseSelectorListCached(text) {
  if (selectorAstCache.has(text)) return selectorAstCache.get(text);
  const ast = deepFreezeSelectorAst(parseSelectorList(text));
  if (selectorAstCache.size >= 500) selectorAstCache.clear();
  selectorAstCache.set(text, ast);
  return ast;
}
function normalizeSelectorParser(parser) {
  if (parser === undefined || parser === null) return null;
  if (typeof parser !== 'object' && typeof parser !== 'function') {
    throw new TypeError('StyleResolver: selectorParser must expose parseSelectorList(text)');
  }
  let parseFn;
  try {
    parseFn = parser.parseSelectorList;
  } catch {
    parseFn = undefined;
  }
  if (typeof parseFn !== 'function') {
    throw new TypeError('StyleResolver: selectorParser must expose parseSelectorList(text)');
  }
  return parser;
}

function isAncestorOf(maybeAncestor, node) {
  let cur = node ? node.parentNode : null;
  while (cur) {
    if (cur === maybeAncestor) return true;
    cur = cur.parentNode;
  }
  return false;
}

export default StyleResolver;

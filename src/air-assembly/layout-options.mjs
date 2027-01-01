/**
 * Layout option adapters for the AIR1 runtime assembly.
 *
 * Bridges the air-style resolver side tables (M539/M567/M568) into the option hooks consumed
 * by air-layout's JS engine (M540/M568):
 *   - `getGridStyle(node)`: converts the structured `resolver.getGridStyle(node)` record
 *     (`templateColumns: Track[]`, `autoFlow`, numeric gaps, alignment keywords, grid lines) into
 *     the raw CSS-declaration object air-layout accepts (`gridTemplateColumns` as a track-list
 *     string, `columnGap` / `rowGap` as px numbers, `gridColumnStart` / ... strings).
 *   - `getRootFontSize(node)`: forwards to `resolver.getRootFontSize(node, { viewport })` so `rem`
 *     resolves against the resolved root element font-size.
 *   - `getFlexBasis(node)`: forwards to `resolver.getFlexBasis(node, { viewport })` when the
 *     resolver exposes that accessor. The 80-word StyleRecord has no flex-basis slot and the
 *     current resolver does not expose flex-basis, so without such an accessor this returns
 *     `undefined` and air-layout keeps falling back to the width slot (same as before).
 *   - `getMarginAuto(node)`: forwards to `resolver.getMarginAuto(node, { viewport })` (M567) when
 *     the resolver exposes it, so computed `margin: auto` markers drive air-layout block / flex /
 *     grid / absolute auto-margin resolution. Synthetic pseudo-element nodes created by air-layout
 *     (`{ pseudoOf: origin, pseudo: '::before'|'::after' }`) are routed to
 *     `resolver.getMarginAuto(origin, pseudo)` (the cached pseudo side record populated by
 *     `resolvePseudo`) instead of resolving the synthetic node as an element.
 *   - `getPseudoStyle(node, pseudo)` / `getPseudoContent(node, pseudo)`: forward to
 *     `resolver.resolvePseudo(node, pseudo, { viewport })` and `resolver.getPseudoContent(node,
 *     pseudo, { viewport })` (M567) through the pseudo content adapter in `pseudo-elements.mjs`, so
 *     air-layout lays out `::before` / `::after` boxes with resolver-computed styles and content.
 *     Hooks are only exposed when the resolver actually implements the corresponding accessor;
 *     resolver lacking the new APIs leaves the hook object / call context unchanged (legacy
 *     byte-identical layout path).
 *   - `getTextOverflow(node)` (M790): forwards the computed `text-overflow`
 *     keyword (`'ellipsis'` / `'clip'`) to air-layout's M740 truncation hook.
 *     The 80-word StyleRecord has no `text-overflow` slot, so the value is read
 *     from the resolver's `effective` side record attached to each resolved
 *     entry (`_lookupSideEntry(node).effective`) when present, falling back to
 *     an explicit `resolver.getTextOverflow(node)` accessor when the resolver
 *     exposes one (checked first, so a purpose-built accessor always wins).
 *     `var()` / CSS-wide keywords, unknown values and unreadable records yield
 *     `undefined` (no declaration — air-layout keeps its `clip` default);
 *     the engine-level `options.layoutOptions.textOverflow` default and
 *     explicit `getTextOverflow` hooks still win over this adapter, and a
 *     resolver lacking both channels leaves the hook absent (legacy path).
 *     Follow-up (out of scope here): air-layout truncates the measured line
 *     box and flags `LayoutBox.ellipsis`, but the render plan (air-runtime)
 *     still measures/paints the full untruncated text run — replacing the
 *     painted run with the truncated prefix + U+2026 glyph run needs a
 *     render-side follow-up (see `audit/out/m790-ellipsis/report.md`).
 *   - `getTableStyle(node)` (M870): normalizes the resolver's `tableStyle`
 *     side record (M858 shape: `tableLayout` / `borderCollapse` /
 *     `borderSpacing` / `captionSide` / `emptyCells`) into the raw keyword
 *     object the air-layout `getTableStyle` hook consumes. Keyword and
 *     border-spacing grammar delegate to the canonical air-style/table-style.mjs
 *     parsers (M1494); border-spacing tokens are emitted lowercased. A purpose-built
 *     `resolver.getTableStyle(node, { viewport })` accessor wins when
 *     present; otherwise the record is read from the cached side entry's
 *     `tableStyle` side record (authored spelling `border-spacing` /
 *     `table-layout` tolerated on the side channel; the retired BoxExtras
 *     table fields are no longer read, M240),
 *     resolving lazily through `resolveNode` when needed. Values outside
 *     the canonical table-style grammar (CSS-wide keywords included) are
 *     dropped per field; an all-empty record yields `undefined` ("no
 *     declaration"). The hook is only exposed when the resolver can
 *     actually answer (accessor or side-entry lookup), keeping legacy hook
 *     shapes unchanged otherwise.
 *   - `getTableSpan(node)` (M870): derives `{ colSpan, rowSpan }` for table
 *     cells from the node's own `colSpan` / `rowSpan` IDL reflections
 *     (M856, themselves reflections of the `colspan` / `rowspan` content
 *     attributes), falling back to `getAttribute('colspan'|'rowspan')`
 *     parsing when the IDL surface is absent. A purpose-built
 *     `resolver.getTableSpan(node, { viewport })` accessor wins when
 *     present. Spans are normalized like the vnode reflection (unsigned
 *     integer, `0` preserved for layout-side expansion, col cap 1000, row
 *     cap 65535; missing/invalid reads fall back to 1). The hook is only
 *     exposed when the resolver provides the accessor or the node itself
 *     carries a span signal (IDL props or attributes), evaluated per node
 *     so legacy hook shapes stay unchanged for span-less resolvers/nodes.
 *   - `getAspectRatio(node)` (M926): forwards the computed `aspect-ratio`
 *     declaration from the resolver's `effective` side record (the 80-word
 *     StyleRecord has no slot, so Clash `.card { aspect-ratio: 3/4 }` would
 *     otherwise be silently dropped even though the width slot resolves).
 *     A purpose-built `resolver.getAspectRatio(node, { viewport })` accessor
 *     wins when present; the raw effective string (or a numeric accessor
 *     answer) is passed through verbatim for air-layout's ratio parser to
 *     validate, and host-object answers are normalized to the raw ratio
 *     string / `{ width, height }` pair the engine accepts. CSS-wide
 *     keywords and unreadable records yield `undefined` (no declaration).
 *   - `getVerticalAlign(node)` (M926): forwards the computed
 *     `vertical-align` keyword (`baseline|top|middle|bottom|text-top|
 *     text-bottom`, plus lengths/percentages which the engine maps to
 *     baseline) from the `effective` side record, with a purpose-built
 *     `resolver.getVerticalAlign(node, { viewport })` accessor winning when
 *     present. Undeclared yields `undefined` (engine keeps the legacy
 *     zero-offset top alignment); an empty/accessor-only answer never
 *     fabricates a keyword.
 *   - `getFlexStyle(node)` / `getAlignSelf(node)` / `getAlignContent(node)` /
 *     `getFlexOrder(node)` (M926): forwards the computed `align-self` /
 *     `align-content` / `order` values from the `effective` side record
 *     (no StyleRecord slots; engine-level forwarding exists since M868 but
 *     the assembly never supplied the hooks). `getFlexStyle` returns the
 *     `{ alignSelf, alignContent, order }` object air-layout consumes
 *     (only declared fields present; `auto` align-self is inherited by the
 *     engine itself); the single-purpose hooks return the one field.
 *     Purpose-built resolver accessors (`getFlexStyle` / `getAlignSelf` /
 *     `getAlignContent` / `getFlexOrder`) win per field when present.
 *     `getTableStyle` / `getTableSpan` (M870) already pass through and are
 *     unchanged. `getIntrinsicSize` has no resolver/computed channel (it is
 *     host natural-size data, not a computed style), so no adapter is
 *     exposed for it; caller hooks keep working untouched.
 *   - `getTextStyle(node)` (M1057): maps computed text-layout options
 *     (`letterSpacing` / `wordSpacing` / `lineHeight` / `lineHeightPx` in px,
 *     `fontSize` in px, `textAlign` / `whiteSpace` / `wordBreak` /
 *     `overflowWrap` / `fontStyle` keywords, numeric `fontWeight`) into the
 *     units the air-layout snapshot, air-runtime `layoutOptionsFor` and
 *     air-font `layoutText` / `measureText` consumers read. Lengths are px
 *     numbers, never unit strings, and `lineHeight` is always emitted in px
 *     (not a bare multiplier) so air-font's `lineHeightPxFromStyle` — which
 *     multiplies numeric `lineHeight <= 4` by `fontSize` — never multiplies
 *     an already-px line box.
 *     Own cascade declarations (author rules, inline `style`, `font` /
 *     `font-size` shorthands, `!important`) take precedence and are resolved
 *     against the element's own font-size: `em` and `%` letter-/word-spacing
 *     against own font-size (`%` letter-spacing too, since CSS resolves
 *     spacing percentages against font-size, not viewport width), `rem`
 *     against root font-size, unitless `line-height` (any non-negative
 *     multiplier, not capped at 4) as `multiplier * fontSize` px, `"18px"`
 *     as 18px, and negative letter-/word-spacing preserved (valid CSS
 *     tightening). Inherited values keep their computed CSS meaning:
 *     inherited letter-spacing lengths come from the parent's computed px
 *     slot (never re-multiplied by the child's font-size), inherited
 *     unitless line-height keeps its factor against the child's font-size,
 *     and text nodes mirror their parent element's mapped text options.
 *     Explicit `0` values (`0` letter-spacing, `0` line-height, `0`
 *     word-spacing) survive — never `||`-defaulted — and negative
 *     line-height, NaN/Infinity and unknown keywords are omitted per field
 *     so consumers fall back to their own defaults with no NaN arithmetic.
 *     Sources, in priority order per field: a purpose-built
 *     `resolver.getTextStyle(node, { viewport })` accessor, own declarations
 *     resolved here, raw `effective` values (own declarations on hand-built
 *     side entries), the StyleRecord v2 `textExtras` row read through
 *     `resolver.getStyleRecordV2(node, pseudo)` +
 *     `resolver.getStyleRecordV2SideTables()` (M184: `fontStyle`,
 *     `whiteSpace` including `break-spaces`, `wordBreak`, `overflowWrap`;
 *     a present+decoded row owns these fields), computed StyleRecord slots /
 *     side-entry fields, and the resolver computed box side channel
 *     (`entry.computedBox`, M240) as the fallback used only when the v2 row is
 *     absent (word 0) or undecodable (the legacy getBoxExtras record is no
 *     longer read here). `word-spacing` has no StyleRecord v2 slot, so a
 *     kernel-mode resolver's SCX1 computed-extras row
 *     (`getComputedExtraStyle`, kind 1 px / kind 2 percentage number) is the
 *     carrier: inherited em/% values are resolved against the declaring
 *     ancestor's font-size (the kernel recomputes them per descendant).
 *     Synthetic
 *     pseudo layout nodes (`{ pseudoOf, pseudo }`) resolve through
 *     `resolvePseudo` / `_lookupSideEntry(origin, pseudo)` and read the same
 *     v2 row / extras channels with the pseudo element. The hook is only exposed
 *     when the resolver can answer through one of those channels, and
 *     explicit caller hooks in `layoutOptions` or per-call context always
 *     win. M926: a caller-supplied `getAspectRatio` hook owns the ratio —
 *     `buildLayoutCallContext` clears the StyleRecord v2 ratio words
 *     (ASPECT_RATIO_KIND / ASPECT_RATIO_VALUE) on the row copy it hands to the
 *     engine so the engine's `onlyMissing` side-channel gate consults the
 *     caller hook instead of the resolver-computed ratio word. M1375: `fontSize` is emitted as a finite px number from every
 *     channel (purpose-built accessor, computed StyleRecord slot, side entry
 *     `fontSize`, raw effective `font-size`, inherited parent): CSS strings
 *     (`"20px"`, `"1.25rem"`, `"1.5em"`, `"150%"`) convert to px once,
 *     explicit `0` survives (never `||`-defaulted to 16), and missing /
 *     invalid values are omitted so consumers' 16px default applies only
 *     when font-size is genuinely absent. Engine-level consumption of
 *     `getTextStyle` inside air-layout's Rust ABI v2 engine (`createLayoutEngine`)
 *     remains out of scope here — until that consumer wiring lands, the hook is
 *     carried on the per-call `layoutTree` context for hosts and callers that read it.
 *
 * Explicit caller hooks always win: hooks supplied in `options.layoutOptions` or in a per-call
 * `layoutTree(root, ctx)` context are never overridden by the resolver adapters. An explicit
 * numeric `rootFontSize` in either `layoutOptions` or the per-call context also suppresses the
 * resolver-derived `getRootFontSize` hook so the caller-supplied value stays authoritative.
 * `getPseudoStyle` / `getPseudoBox` are aliases of the same air-layout option pair: when the caller
 * supplies either, resolver-backed pseudo style injection is skipped (and the resolver-backed
 * pseudo content hook is not injected alongside a caller-supplied pseudo style hook, so a custom
 * pseudo source cannot be suppressed by resolver content returning `none`). `getPseudoContent`
 * supplied by the caller always wins independently. `pseudoEnabled: false` on
 * `buildLayoutCallContext` (used by the assembly when the resolver has no captured pseudo rules)
 * omits the resolver-backed pseudo hooks entirely while still injecting `getMarginAuto`.
 *
 * Conversion limits (documented, fail-safe):
 *   - Grid tracks are serialized back to canonical CSS track strings because air-layout's
 *     `getGridStyle` consumes raw CSS declaration objects (structured `{ type }` track objects
 *     are ignored by its parser). Units are validated through the bound value core adapter's
 *     `parseLength` (fail-closed when unbound) and numbers are exponent-free, so parse -> serialize -> parse is the identity for every shape
 *     `parseGridTrackList` emits (M1494).
 *   - Named grid lines (`[name]`), custom line identifiers and `span N name` forms are preserved
 *     in the serialized track-list string only for line names; air-layout ignores line names and
 *     treats unknown line tokens as `auto`.
 *   - `calc()` tracks are evaluated with `evaluateCalc` (own font-size / root font-size / viewport)
 *     only when the expression contains no `%` (percentage base is the container content box,
 *     unavailable at serialization time); any `%` or unparsable expression degrades to `auto`.
 *     `fit-content(<invalid>)` and malformed `minmax()` inputs also degrade to `auto` instead of
 *     emitting unparsable CSS.
 *   - `resolver.getGridStyle` alignment keywords outside air-layout's supported set (for
 *     example two-word `first baseline`) degrade to air-layout's fallback alignment.
 *
 *   - M132 layout unified-core binding forwarding: `resolveAssemblyLayoutCoreOptions(options,
 *     layoutOptions)` merges the air-layout M113 injection aliases (`unifiedCore` / `layoutCore` /
 *     `core`, `layoutExports` / instance keys, shared-memory keys) from top-level options and
 *     `options.layoutOptions` into the engine option object, fails closed on conflicting/invalid
 *     bindings, validates injected capability masks with the M113 rules (reserved bit 0 clear,
 *     bits inside the per-ABI known mask — core ABI v4 `0x7ffe` incl.
 *     CAP_RENDER_FILTERS_GROUPS 0x2000 / CAP_RENDER_RESOURCES 0x4000 when the core probes
 *     `air_core_abi_version() === 4`, core ABI v5 `0x7ffffffe` (the v4 bits plus the
 *     sixteen v5 slice feature bits 0x8000..0x40000000) when it probes
 *     `air_core_abi_version() === 5`; v1-v3 cores keep the `0x1ffe` union mask incl.
 *     CAP_ARENA_HANDOFF 0x1000, with v1 `0x7e` and v2 `0xffe` handles valid subsets; LAYOUT
 *     bit required) and cross-checks
 *     wrapper masks against
 *     `exports.air_core_capabilities()` when callable, and reports injected capability bits
 *     (`LAYOUT_CORE_CAP_*`) plus whether an
 *     explicit layout source was supplied (the assembly skips its standalone wasm auto-loader).
 *
 *   - M347 (W3.5 S3) style-kernel mode hook surface: with the kernel resolver
 *     view the layout hooks are served by the M309 facade getters over the
 *     128-word StyleRecord v2 rows (`getStyleRecordV2` /
 *     `getStyleRecordV2SideTables` / `getGridStyle` / `getMarginAuto` /
 *     `getFlexStyle` / `getAlignSelf` / `getAlignContent` / `getFlexOrder` /
 *     `getAspectRatio` / `getVerticalAlign` / `getFlexBasis` / `getRootFontSize`
 *     / `getTextStyle` / `getTextOverflow` / `getTableStyle` / `getPseudoStyle`
 *     / `getPseudoContent`). The kernel view omits `resolveNode`,
 *     `_lookupSideEntry` and the unsupported stubs, so the side-entry readers
 *     (`refreshedSideEntryOf` / `sideEffectiveFor` / `ownDeclarationsFor` /
 *     inherited spacing walkers) read as unavailable and the hooks fall
 *     through to those accessors; v1-slot reads on a v2 row are guarded
 *     (`isStyleRecordV2Row`) and fail soft. `getMathLengthDecomps` is served
 *     by the kernel facade getter over the SCX1 math strings (value-core
 *     `evaluateCalc` decomposition), and `getTableSpan` (host DOM data; the
 *     kernel view hides `getTableSpan`) is not installed in kernel mode.
 *
 * Pure JS, browser-safe: no Node builtins, no host globals.
 */

import {
  OVERFLOW_WRAP_KEYWORDS as CANONICAL_OVERFLOW_WRAP_KEYWORDS,
  WHITE_SPACE_KEYWORDS as CANONICAL_WHITE_SPACE_KEYWORDS,
  WORD_BREAK_KEYWORDS as CANONICAL_WORD_BREAK_KEYWORDS,
} from '../air-contracts/style-contract.mjs';
import { parseTextOverflow } from '../air-contracts/side-records.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  resolveValueCoreAdapter,
} from '../air-style/value-core-adapter.mjs';
import { StyleKernelResolverError } from '../air-style/kernel-common.mjs';
import {
  parseBorderCollapse,
  parseBorderSpacing,
  parseCaptionSide,
  parseEmptyCells,
  parseTableLayout,
} from '../air-style/table-style.mjs';
import { isElementNode, matchSelector } from '../air-style/selector.mjs';
import { matchesMedia } from '../air-style/media-query.mjs';
import { parseCssDeclarations } from './css-text.mjs';
import { AIR_ASSEMBLY_ERROR, airAssemblyError, errorMessage } from './errors.mjs';
import {
  STYLE_V2_ENUM,
  STYLE_V2_KIND,
  STYLE_V2_WORD,
} from '../air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_REF_WORD,
  SIDE_V2_FONT_STYLE,
  SIDE_V2_OVERFLOW_WRAP,
  SIDE_V2_WHITE_SPACE,
  SIDE_V2_WORD_BREAK,
  STYLE_V2_PAINT_WORD,
} from '../air-contracts/style-side-tables-core.mjs';
import {
  adaptPseudoContentForLayout,
  isPseudoLayoutNode,
  normalizePseudoName,
} from './pseudo-elements.mjs';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// CSB P0-2: typed style-kernel failures (disposed session, kernel row errors,
// side-table decode / protocol / resolve failures, typed adapter faults) must
// propagate out of the layout hooks instead of collapsing into "no
// declaration" defaults. Plain host-object errors keep the legacy fail-soft
// hook contract. Detection is class-identity for `StyleKernelResolverError` /
// `ValueCoreAdapterError` plus the kernel/adapter typed code namespaces so
// wrapped or proxied kernel facades stay fail closed too.
const KERNEL_FAILURE_CODE_PREFIXES = Object.freeze([
  'STYLE_KERNEL_',
  'STYLE_CORE_ADAPTER_',
  'VALUE_CORE_ADAPTER_',
]);

function isKernelFailureError(error) {
  if (error instanceof StyleKernelResolverError) return true;
  if (error instanceof ValueCoreAdapterError) return true;
  if (!error || typeof error !== 'object') return false;
  let code;
  try {
    code = error.code;
  } catch (_codeReadError) {
    return false;
  }
  if (typeof code !== 'string') return false;
  for (let i = 0; i < KERNEL_FAILURE_CODE_PREFIXES.length; i += 1) {
    if (code.startsWith(KERNEL_FAILURE_CODE_PREFIXES[i])) return true;
  }
  return false;
}

function rethrowKernelFailure(error) {
  if (isKernelFailureError(error)) throw error;
}

// M62: keyword membership tables that used to be allocated (and rebuilt)
// inside every `createResolverLayoutHooks` closure — i.e. once per
// assembly mount / hooks construction — now live at module scope, built
// exactly once. Contents are byte-identical to the per-instance sets:
// CSS-wide keywords, vertical-align, align-self/content, the enum-derived
// text-align/white-space tables, and the typography own/inherited prop
// sets. Only `.has()` membership is ever read from them (no mutation), so
// sharing one frozen set across hook instances cannot change behavior;
// `TEXT_ALIGN_BY_ENUM`/`WHITE_SPACE_BY_ENUM` are read-only too (`.get()`).
// M88: the same hoist covers the table-style keyword parser map and the
// own-declaration prop alias table, previously rebuilt (Object.freeze
// allocation) on every `createResolverLayoutHooks` call.
const CSS_WIDE_KEYWORDS = new Set(['initial', 'inherit', 'unset', 'revert', 'revert-layer', 'auto']);
const VERTICAL_ALIGN_KEYWORDS = new Set(['baseline', 'top', 'middle', 'bottom', 'text-top', 'text-bottom']);
// Keyword sets mirror air-layout's normalizeFlexAlignValue /
// normalizeFlexAlignContentValue so forwarded values survive the engine
// parser unchanged (the adapter only drops values the engine would
// ignore anyway, keeping the "undefined = no declaration" contract).
const ALIGN_SELF_KEYWORDS = new Set(['stretch', 'normal', 'center', 'end', 'flex-end', 'self-end', 'right', 'start', 'flex-start', 'self-start', 'left', 'baseline']);
const ALIGN_CONTENT_KEYWORDS = new Set(['stretch', 'normal', 'center', 'end', 'flex-end', 'start', 'flex-start', 'space-between', 'space-around', 'space-evenly']);
// M483 S5-7a: the v1 80-word StyleRecord slot tables are retired. Text
// keywords now come from the 128-word StyleRecord v2 row
// (`STYLE_V2_WORD.TEXT_ALIGN` / `WHITE_SPACE` enum codes and the
// `STYLE_V2_PAINT_WORD.LETTER_SPACING` / `FONT_WEIGHT` f32 words); the
// keyword sets reuse the canonical side-record keyword arrays mirrored by
// the side-entry resolver, so no local keyword copies drift.
const V2_ROW_TEXT_ALIGN_BY_CODE = new Map(
  Object.entries(STYLE_V2_ENUM.textAlign).map(([keyword, code]) => [code, keyword]),
);
const V2_ROW_WHITE_SPACE_BY_CODE = new Map(
  Object.entries(STYLE_V2_ENUM.whiteSpace).map(([keyword, code]) => [code, keyword]),
);
const V2_ROW_ALIGNMENT_BY_CODE = new Map(
  Object.entries(STYLE_V2_ENUM.alignment).map(([keyword, code]) => [code, keyword]),
);
const TEXT_ALIGN_KEYWORDS = new Set(['left', 'center', 'right', 'justify', 'start', 'end']);

// M184: StyleRecord v2 textExtras row (word 117) decoding tables. The row
// carries the lossless typography keywords (including `break-spaces`, which
// the v2 row's WHITE_SPACE enum also encodes directly).
const STYLE_RECORD_V2_STRIDE_WORDS = 128;
const V2_FONT_STYLE_BY_CODE = new Map([
  [SIDE_V2_FONT_STYLE.normal, 'normal'],
  [SIDE_V2_FONT_STYLE.italic, 'italic'],
  [SIDE_V2_FONT_STYLE.oblique, 'oblique'],
]);
const V2_WORD_BREAK_BY_CODE = new Map([
  [SIDE_V2_WORD_BREAK.normal, 'normal'],
  [SIDE_V2_WORD_BREAK.breakAll, 'break-all'],
  [SIDE_V2_WORD_BREAK.keepAll, 'keep-all'],
  [SIDE_V2_WORD_BREAK.breakWord, 'break-word'],
]);
const V2_OVERFLOW_WRAP_BY_CODE = new Map([
  [SIDE_V2_OVERFLOW_WRAP.normal, 'normal'],
  [SIDE_V2_OVERFLOW_WRAP.breakWord, 'break-word'],
  [SIDE_V2_OVERFLOW_WRAP.anywhere, 'anywhere'],
]);
const V2_WHITE_SPACE_BY_CODE = new Map(
  Object.entries(SIDE_V2_WHITE_SPACE).map(([name, code]) => [code, name]),
);

function decodeV2TextExtrasCode(code, table) {
  if (code === undefined || code === null || code === 0) return { ok: true, value: null };
  if (!Number.isInteger(code) || code < 0) return { ok: false, value: null };
  const value = table.get(code);
  return value === undefined ? { ok: false, value: null } : { ok: true, value };
}
const WHITE_SPACE_KEYWORDS = new Set(CANONICAL_WHITE_SPACE_KEYWORDS);
const WORD_BREAK_KEYWORDS = new Set(CANONICAL_WORD_BREAK_KEYWORDS);
const OVERFLOW_WRAP_KEYWORDS = new Set(CANONICAL_OVERFLOW_WRAP_KEYWORDS);
const TEXT_OWN_PROPS = new Set([
  'letter-spacing', 'word-spacing', 'line-height', 'text-align',
  'white-space', 'word-break', 'overflow-wrap', 'font-weight', 'font-style',
]);
const TEXT_INHERITED_PROPS = new Set([
  'font-weight', 'font-style', 'line-height', 'letter-spacing', 'word-spacing',
  'text-align', 'white-space', 'word-break', 'overflow-wrap',
]);
const TYPOGRAPHY_DECL_PROPS = new Set([
  ...TEXT_OWN_PROPS, 'font', 'font-size',
]);
const TYPOGRAPHY_CASCADE_PROPS = new Set([
  ...TYPOGRAPHY_DECL_PROPS, 'word-wrap',
]);
// M88: table-style keyword parsers + own-declaration prop alias, hoisted
// from the `createResolverLayoutHooks` closure (built once per hooks
// construction before). Frozen/read-only; only property reads occur.
const TABLE_KEYWORD_PARSERS = Object.freeze({
  tableLayout: parseTableLayout,
  borderCollapse: parseBorderCollapse,
  captionSide: parseCaptionSide,
  emptyCells: parseEmptyCells,
});
const PROP_ALIASES = Object.freeze({ 'word-wrap': 'overflow-wrap' });

const TEXT_OPTIONS_CACHE_LIMIT = 512;
const EMPTY_OWN_DECLARATIONS = new Map();
const UNRESOLVED_SPACING = Symbol('m1057-unresolved-spacing');
const TEXT_STYLE_INITIAL_VALUES = Object.freeze({
  textAlign: 'left',
  whiteSpace: 'normal',
  wordBreak: 'normal',
  overflowWrap: 'normal',
  fontWeight: 400,
  fontStyle: 'normal',
});
const CSS_LENGTH_TOKEN_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px|em|rem|%)?$/;
const CSS_UNITLESS_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/;
const PLAIN_ASCII_VALUE_RE = /^[\x20-\x7e]*$/;
const OWN_PROP_SIMPLE_RE = /^[a-z][a-z-]*$/;
const ownPropNameCache = new Map();
const lengthTokenCache = new Map();
const fontSizeTokenCache = new Map();
const lineHeightTokenCache = new Map();
const cleanKeywordCache = new Map();
const CACHE_NO_VALUE = Symbol('layout-options.cache-no-value');

function cachedMapSet(cache, key, value) {
  if (cache.size >= TEXT_OPTIONS_CACHE_LIMIT) cache.clear();
  cache.set(key, value === undefined ? CACHE_NO_VALUE : value);
  return value;
}

function cachedMapGet(cache, key) {
  const hit = cache.get(key);
  return hit === CACHE_NO_VALUE ? undefined : hit;
}

function isWellFormedCssText(text) {
  if (!PLAIN_ASCII_VALUE_RE.test(text)) return false;
  return true;
}

function putTextField(out, key, value, onlyUndefined) {
  if (value === undefined) return;
  if (onlyUndefined && out[key] !== undefined) return;
  out[key] = value;
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

// Format a non-negative finite CSS number without exponent notation. The
// canonical `fr` grammar and air-layout's track parser accept only
// plain decimal literals, so `String(1e-7)` ("1e-7") would fail to re-parse.
function formatTrackNumber(value) {
  if (!Number.isFinite(value) || value < 0) return null;
  const normalized = value === 0 ? 0 : value;
  const text = String(normalized);
  if (!/[eE]/.test(text)) return text;
  const match = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(text);
  if (!match) return null;
  const intPart = match[2];
  const fraction = match[3] || '';
  const exponent = Number(match[4]);
  if (!Number.isFinite(exponent)) return null;
  const digits = intPart + fraction;
  const point = intPart.length + exponent;
  let expanded;
  if (point <= 0) expanded = `0.${'0'.repeat(-point)}${digits}`;
  else if (point >= digits.length) expanded = `${digits}${'0'.repeat(point - digits.length)}`;
  else expanded = `${digits.slice(0, point)}.${digits.slice(point)}`;
  expanded = expanded.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  return match[1] === '-' ? `-${expanded}` : expanded;
}

// Validate a track length unit through the bound value core adapter's `parseLength`
// unit table (px/%/em/rem/vw/vh/ch) instead of keeping a duplicate list; fail closed
// with ValueCoreAdapterError when no adapter is bound.
// M43: the seven canonical units resolve through a frozen membership table
// (a pure speed-up of the same `parseLength` probe); every other string
// still falls through to the probe, so exotic units keep byte-identical
// validation (including quirks such as surrounding whitespace failing).
function parseLengthValue(text) {
  const adapter = resolveValueCoreAdapter();
  if (adapter === null || adapter === undefined) {
    throw new ValueCoreAdapterError(
      'value core adapter: parseLength requires a bound value core adapter (no JS parser fallback)',
      VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      { operation: 'parseLength', reason: 'value-core-adapter-unbound' },
    );
  }
  return adapter.parseLength(text);
}

function parseFontStyleValue(text) {
  const adapter = resolveValueCoreAdapter();
  if (adapter === null || adapter === undefined) {
    throw new ValueCoreAdapterError(
      'value core adapter: parseFontStyle requires a bound value core adapter (no JS parser fallback)',
      VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      { operation: 'parseFontStyle', reason: 'value-core-adapter-unbound' },
    );
  }
  return adapter.parseFontStyle(text);
}

function requireValueCoreAdapter(operation) {
  const adapter = resolveValueCoreAdapter();
  if (adapter === null || adapter === undefined) {
    throw new ValueCoreAdapterError(
      `value core adapter: ${operation} requires a bound value core adapter (no JS fallback)`,
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { operation, reason: 'adapter-unbound' },
    );
  }
  return adapter;
}

function finiteOrNull(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : null;
  }
  return null;
}

// Evaluate a CSS math expression through the bound value core kernel. The
// kernel length context carries finite parent/root font sizes, viewport dims
// and an optional percent base; unbound adapters fail closed with a typed
// ValueCoreAdapterError (no JS math evaluator fallback).
function evaluateCalcViaValueCore(text, ctx) {
  const adapter = requireValueCoreAdapter('evaluateCalc');
  const options = { parentFontSize: 16, rootFontSize: 16 };
  if (ctx && typeof ctx === 'object') {
    const parent = finiteOrNull(ctx.parentFontSize);
    if (parent !== null && parent >= 0) options.parentFontSize = parent;
    const root = finiteOrNull(ctx.rootFontSize);
    if (root !== null && root >= 0) options.rootFontSize = root;
    const vp = ctx.viewport;
    if (vp && typeof vp === 'object') {
      const width = finiteOrNull(vp.width);
      const height = finiteOrNull(vp.height);
      options.viewport = {
        width: width !== null && width >= 0 ? width : 0,
        height: height !== null && height >= 0 ? height : 0,
      };
    }
    const percentBase = finiteOrNull(ctx.percentBase);
    if (percentBase !== null) options.percentBase = percentBase;
  }
  return adapter.evaluateCalc(text, options);
}

function expandShorthandViaValueCore(prop, value) {
  return requireValueCoreAdapter('expandShorthand').expandShorthand(prop, value);
}

// The kernel `resolveVars` takes a Map / plain object / [k, v] entries (no
// callback lookup); materialize the resolver's custom-property carrier once
// per declaration set so `var()` resolution stays a single kernel call shape.
function customPropertyEntries(rawCustom) {
  const entries = new Map();
  if (!rawCustom || typeof rawCustom !== 'object') return entries;
  try {
    if (rawCustom instanceof Map) {
      for (const [name, value] of rawCustom) {
        if (typeof name !== 'string') continue;
        if (typeof value === 'string') entries.set(name, value);
        else if (typeof value === 'number' && Number.isFinite(value)) entries.set(name, String(value));
      }
      return entries;
    }
    for (const name of Object.keys(rawCustom)) {
      let value;
      try {
        value = rawCustom[name];
      } catch (_customGetterError) {
        continue;
      }
      if (typeof value === 'string') entries.set(name, value);
      else if (typeof value === 'number' && Number.isFinite(value)) entries.set(name, String(value));
    }
  } catch (_customCarrierError) {
    // Hostile carrier: unresolved custom properties fall back to inline var() fallbacks.
  }
  return entries;
}

function resolveVarsViaValueCore(text, vars) {
  return requireValueCoreAdapter('resolveVars').resolveVars(text, vars);
}

const CANONICAL_TRACK_UNITS = new Set(['px', '%', 'em', 'rem', 'vw', 'vh', 'ch']);
function canonicalTrackUnit(unit) {
  if (typeof unit !== 'string') return null;
  const lower = unit.toLowerCase();
  if (CANONICAL_TRACK_UNITS.has(lower)) return lower;
  const probe = parseLengthValue(`1${lower}`);
  return probe && probe.unit === lower ? lower : null;
}

function calcContextFor(context) {
  if (!context || typeof context !== 'object') return null;
  if (context.calcContext) return context.calcContext;
  if (context.calcContextResolved === true) return null;
  context.calcContextResolved = true;
  if (typeof context.getCalcContext !== 'function') return null;
  try {
    const value = context.getCalcContext();
    if (isPlainObject(value)) {
      context.calcContext = value;
      return value;
    }
  } catch (_calcContextError) {
    rethrowKernelFailure(_calcContextError);
    // Best-effort evaluation context; failing to resolve degrades calc tracks to auto.
  }
  return null;
}

function serializeLengthTrack(track, context) {
  if (track.unit === 'calc') {
    const expression = typeof track.expression === 'string' ? track.expression.trim() : '';
    if (!expression || expression.includes('%')) return 'auto';
    const calc = calcContextFor(context);
    if (!calc) return 'auto';
    const evaluated = evaluateCalcViaValueCore(expression, calc);
    if (!evaluated || !finite(evaluated.value)) return 'auto';
    const value = formatTrackNumber(Math.max(0, evaluated.value));
    return value === null ? 'auto' : `${value}px`;
  }
  const unit = canonicalTrackUnit(track.unit);
  if (unit === null) return 'auto';
  const value = formatTrackNumber(Number(track.value));
  if (value === null) return 'auto';
  return `${value}${unit}`;
}

const SIMPLE_TRACK_TYPES = new Set(['length', 'fr', 'auto', 'min-content', 'max-content']);

/**
 * Serialize one structured grid track (air-style `parseGridTrackList` shape) back into
 * canonical CSS track syntax for air-layout's `parseTrackList`. The string is transport only:
 * air-layout's `getGridStyle` consumes raw CSS declaration objects and ignores structured track
 * objects (`{ type, ... }`), so the serializer must emit syntax its parser understands. Output is
 * canonical and lossless for every shape `parseGridTrackList` emits — units are validated through
 * the bound value core adapter's `parseLength` (fail-closed when unbound) and numbers are exponent-free — so parse -> serialize -> parse is the
 * identity. Unknown shapes degrade to `auto`. `calc()` tracks keep the documented contract:
 * evaluated to px when a calc context is available and the expression has no `%`, otherwise
 * `auto` (air-layout's track parser cannot read `calc()`, and `%` calc bases are container-sized).
 *
 * @param {object} track
 * @param {object|null} [context] optional `{ getCalcContext() }` lazy calc evaluation context
 * @returns {string}
 */
export function serializeGridTrack(track, context = null) {
  if (!track || typeof track !== 'object') return 'auto';
  switch (track.type) {
    case 'length':
      return serializeLengthTrack(track, context);
    case 'fr': {
      const value = formatTrackNumber(Number(track.value));
      return value === null ? 'auto' : `${value}fr`;
    }
    case 'auto':
    case 'min-content':
    case 'max-content':
      return track.type;
    case 'minmax': {
      // parseSingleTrack rejects nested functions and a flex-factor
      // minimum inside minmax(); keep malformed structured input from emitting
      // unparsable CSS.
      if (
        !track.min || !track.max
        || !SIMPLE_TRACK_TYPES.has(track.min.type)
        || !SIMPLE_TRACK_TYPES.has(track.max.type)
        || track.min.type === 'fr'
      ) {
        return 'auto';
      }
      const min = serializeGridTrack(track.min, context);
      const max = serializeGridTrack(track.max, context);
      if (!min || !max) return 'auto';
      return `minmax(${min}, ${max})`;
    }
    case 'fit-content': {
      const inner = track.value && typeof track.value === 'object' && track.value.type === 'length'
        ? serializeLengthTrack(track.value, context)
        : null;
      return inner && inner !== 'auto' ? `fit-content(${inner})` : 'auto';
    }
    case 'repeat': {
      let count = track.count;
      let countText;
      if (count === 'auto-fill' || count === 'auto-fit') {
        countText = count;
      } else {
        count = Math.trunc(Number(track.count));
        if (!Number.isFinite(count) || count < 1) return 'auto';
        countText = formatTrackNumber(count);
        if (countText === null) return 'auto';
      }
      if (!Array.isArray(track.tracks) || track.tracks.length === 0) return 'auto';
      const body = track.tracks.map((inner) => serializeGridTrack(inner, context)).filter(Boolean).join(' ');
      if (!body) return 'auto';
      return `repeat(${countText}, ${body})`;
    }
    case 'line-names': {
      const names = Array.isArray(track.names)
        ? track.names.filter((name) => typeof name === 'string' && name.trim() !== '')
        : [];
      return names.length > 0 ? `[${names.join(' ')}]` : '';
    }
    default:
      return 'auto';
  }
}

/**
 * Serialize a structured track array (templateColumns / templateRows / autoRows / autoColumns)
 * into a CSS track-list string. Empty arrays serialize to '' (no explicit tracks).
 *
 * @param {Array<object>} tracks
 * @param {object|null} [context]
 * @returns {string}
 */
export function serializeGridTrackList(tracks, context = null) {
  if (!Array.isArray(tracks)) return '';
  const parts = [];
  for (let i = 0; i < tracks.length; i += 1) {
    const serialized = serializeGridTrack(tracks[i], context);
    if (serialized) parts.push(serialized);
  }
  return parts.join(' ');
}

function trackUsesCalc(track) {
  if (!track || typeof track !== 'object') return false;
  if (track.unit === 'calc') return true;
  if (track.type === 'minmax') return trackUsesCalc(track.min) || trackUsesCalc(track.max);
  if (track.type === 'fit-content') return trackUsesCalc(track.value);
  if (track.type === 'repeat') {
    if (!Array.isArray(track.tracks)) return false;
    for (let i = 0; i < track.tracks.length; i += 1) {
      if (trackUsesCalc(track.tracks[i])) return true;
    }
  }
  return false;
}

function trackListUsesCalc(tracks) {
  if (!Array.isArray(tracks)) return false;
  for (let i = 0; i < tracks.length; i += 1) {
    if (trackUsesCalc(tracks[i])) return true;
  }
  return false;
}

// `serializeLengthTrack` only reads the calc context for `unit: 'calc'`
// tracks, so a structured grid record without any calc track adapts the same
// with or without a context object.
function structuredHasCalcTrack(structured) {
  return trackListUsesCalc(structured.templateColumns)
    || trackListUsesCalc(structured.templateRows)
    || trackListUsesCalc(structured.autoColumns)
    || trackListUsesCalc(structured.autoRows);
}

/**
 * Convert the structured grid side record produced by `resolver.getGridStyle(node)` into the
 * raw CSS declaration object consumed by air-layout's `getGridStyle(node)` hook. Returns null for
 * non-object inputs (air-layout then keeps its legacy block-flow downgrade).
 *
 * @param {object|null} structured
 * @param {object|null} [context] optional lazy calc evaluation context
 * @returns {object|null}
 */
export function adaptGridStyleRecord(structured, context = null) {
  if (!isPlainObject(structured)) return null;
  const out = {
    gridTemplateColumns: serializeGridTrackList(structured.templateColumns, context),
    gridTemplateRows: serializeGridTrackList(structured.templateRows, context),
  };
  const autoColumns = serializeGridTrackList(structured.autoColumns, context);
  const autoRows = serializeGridTrackList(structured.autoRows, context);
  if (autoColumns) out.gridAutoColumns = autoColumns;
  if (autoRows) out.gridAutoRows = autoRows;
  if (typeof structured.autoFlow === 'string' && structured.autoFlow.trim() !== '') {
    out.gridAutoFlow = structured.autoFlow;
  }
  if (finite(structured.columnGap)) out.columnGap = Math.max(0, structured.columnGap);
  if (finite(structured.rowGap)) out.rowGap = Math.max(0, structured.rowGap);
  if (typeof structured.justifyItems === 'string') out.justifyItems = structured.justifyItems;
  if (typeof structured.alignItems === 'string') out.alignItems = structured.alignItems;
  if (typeof structured.justifyContent === 'string') out.justifyContent = structured.justifyContent;
  if (typeof structured.alignContent === 'string') out.alignContent = structured.alignContent;
  if (typeof structured.alignSelf === 'string') out.alignSelf = structured.alignSelf;
  if (typeof structured.justifySelf === 'string') out.justifySelf = structured.justifySelf;
  if (typeof structured.columnStart === 'string') out.gridColumnStart = structured.columnStart;
  if (typeof structured.columnEnd === 'string') out.gridColumnEnd = structured.columnEnd;
  if (typeof structured.rowStart === 'string') out.gridRowStart = structured.rowStart;
  if (typeof structured.rowEnd === 'string') out.gridRowEnd = structured.rowEnd;
  return out;
}

function isPseudoNameSupported(pseudo) {
  return normalizePseudoName(pseudo) !== null;
}

const VALIDATION_CACHE_MISS = Symbol('layout-options.validation-cache-miss');

/**
 * Build resolver-backed layout hooks. The returned functions accept `(node, viewport)` and can
 * be bound per `layoutTree` call. Adapted grid records are cached by structured-record identity
 * (the resolver returns a fresh record object per cache recomputation, so invalidation drops the
 * cache naturally).
 *
 * Margin-auto / pseudo hooks are only present on the returned object when the resolver exposes
 * the matching accessor (`getMarginAuto` / `resolvePseudo` / `getPseudoContent`), keeping legacy
 * hook shapes unchanged for resolvers without the new APIs. Margin-auto, root-font-size,
 * flex-basis and grid hooks read through the resolver's public accessors for every resolver
 * shape (subclass overrides, prototype patches and instance method shadows always win; side
 * records are only read through `_lookupSideEntry` for channels without a public accessor).
 *
 * @param {object} resolver side-entry resolver-compatible object
 * @param {{ viewport?: object }} [options]
 * @returns {{ getGridStyle: function, getRootFontSize: function, getFlexBasis: function,
 *   getMarginAuto?: function, getPseudoStyle?: function, getPseudoContent?: function,
 *   getTextOverflow?: function, getTableStyle?: function, getTableSpan?: function,
 *   getAspectRatio?: function, getVerticalAlign?: function, getFlexStyle?: function,
 *   getAlignSelf?: function, getAlignContent?: function, getFlexOrder?: function, getTextStyle?: function }}
 */
export function createResolverLayoutHooks(resolver, options = {}) {
  const hasResolver = resolver !== null && typeof resolver === 'object';
  const fallbackViewport = isPlainObject(options) && isPlainObject(options.viewport) ? options.viewport : null;
  const gridCache = new WeakMap();
  const resolveViewport = (viewport) => (isPlainObject(viewport) ? viewport : fallbackViewport);

  // Returns the cached resolver side entry (undefined when the resolver cannot
  // expose entries, null when absent). Never triggers a resolve.
  function sideEntryOf(node, pseudoElement) {
    if (!hasResolver || typeof resolver._lookupSideEntry !== 'function') return undefined;
    try {
      return resolver._lookupSideEntry(node, pseudoElement);
    } catch (_lookupError) {
      rethrowKernelFailure(_lookupError);
      return null;
    }
  }

  // A resolver-owned cache record carries freshness metadata the resolver
  // maintains itself (`contextKey`, `dirty`). Hand-built/fake entries without
  // that metadata are served as-is (legacy fake-resolver contract).
  function sideEntryIsResolverCacheRecord(entry) {
    if (!entry || typeof entry !== 'object') return false;
    try {
      if (entry.dirty === true) return true;
      return typeof entry.contextKey === 'string';
    } catch (_entryProbeError) {
      rethrowKernelFailure(_entryProbeError);
      return false;
    }
  }

  // Revalidate a resolver-owned cache record through the public `resolveNode`
  // path before a side-record read serves it. The resolver's own side-record
  // accessors (`getGridStyle`, `_lookupSideEntry`) return the raw cached record
  // without revalidating it, so dirty or pre-mutation records must be
  // refreshed through the resolver's public revalidation path.
  function revalidateSideEntry(node, viewport) {
    if (!hasResolver || !isElementNode(node) || typeof resolver.resolveNode !== 'function') return;
    const vp = resolveViewport(viewport);
    if (!vp) return;
    try {
      resolver.resolveNode(node, { viewport: vp });
    } catch (_resolveError) {
      rethrowKernelFailure(_resolveError);
      // Unresolvable node: fall back to the raw lookup result.
    }
  }

  // Validation tokens are created per `layoutTree` call by
  // buildLayoutCallContext: within one synchronous layout pass a node's
  // inputs cannot change, so the side-entry lookup verdict is computed once
  // per node instead of once per hook call. Direct hook callers pass no
  // token and look the entry up per call. Misses return a shared sentinel so
  // a cache hit allocates no wrapper object on the per-node hook path.
  function validationCacheGet(validation, node, viewport) {
    if (!validation || !validation.entryCache) return VALIDATION_CACHE_MISS;
    if (validation.viewport !== resolveViewport(viewport)) return VALIDATION_CACHE_MISS;
    const cache = validation.entryCache;
    const entry = cache.get(node);
    if (entry !== undefined || cache.has(node)) return entry;
    return VALIDATION_CACHE_MISS;
  }

  function validationCacheSet(validation, node, viewport, entry) {
    if (!validation || !validation.entryCache) return;
    if (validation.viewport !== resolveViewport(viewport)) return;
    validation.entryCache.set(node, entry);
  }

  // Cached side entry as currently stored on the resolver. Resolver-owned
  // cache records are revalidated through the public `resolveNode` path
  // before being served: the resolver's own side-record accessors return the
  // raw cached record without checking dirtiness or input/context staleness,
  // so a dirty or pre-mutation record must never be served stale.
  function freshSideEntryOf(node, viewport, validation) {
    const cached = validationCacheGet(validation, node, viewport);
    if (cached !== VALIDATION_CACHE_MISS) return cached;
    let entry = sideEntryOf(node);
    if (sideEntryIsResolverCacheRecord(entry)) {
      revalidateSideEntry(node, viewport);
      entry = sideEntryOf(node);
    }
    validationCacheSet(validation, node, viewport, entry);
    return entry;
  }

  // Fresh cached entry when available; missing element entries are refreshed
  // through the resolver's own revalidation path (`resolveNode`) before
  // falling back to the raw lookup (legacy behavior for fakes). The cache
  // probe is shared with `freshSideEntryOf` so the entry is looked up once.
  function refreshedSideEntryOf(node, viewport, validation) {
    const cached = validationCacheGet(validation, node, viewport);
    if (cached !== VALIDATION_CACHE_MISS) return cached;
    let entry = sideEntryOf(node);
    if (sideEntryIsResolverCacheRecord(entry)) {
      revalidateSideEntry(node, viewport);
      entry = sideEntryOf(node);
    }
    if (!entry && isElementNode(node) && viewport && typeof resolver.resolveNode === 'function') {
      try {
        resolver.resolveNode(node, { viewport });
      } catch (_resolveError) {
        rethrowKernelFailure(_resolveError);
        // Unresolvable node: no side record.
      }
      entry = sideEntryOf(node);
    }
    validationCacheSet(validation, node, viewport, entry);
    return entry;
  }

  function loadStructured(node, viewport, validation) {
    if (!hasResolver || typeof resolver.getGridStyle !== 'function') return null;
    const vp = resolveViewport(viewport);
    // Resolver-owned grid records are revalidated before the accessor read:
    // `getGridStyle` returns the raw cached side record, which stays stale
    // after DOM mutations or explicit invalidation until `resolveNode` runs.
    const cachedEntry = sideEntryOf(node);
    const revalidated = sideEntryIsResolverCacheRecord(cachedEntry);
    if (revalidated) revalidateSideEntry(node, vp);
    let structured = null;
    try {
      structured = resolver.getGridStyle(node);
    } catch (_gridError) {
      rethrowKernelFailure(_gridError);
      structured = null;
    }
    if ((structured === null || structured === undefined) && !revalidated) {
      // Missing grid record: refresh unresolved element entries through the
      // resolver's public revalidation path when one is available, then
      // re-read the grid record.
      if (isElementNode(node) && typeof resolver.resolveNode === 'function') {
        try {
          resolver.resolveNode(node, { viewport: vp });
        } catch (_resolveError) {
          rethrowKernelFailure(_resolveError);
          // Unresolvable node: no grid side record.
        }
        try {
          structured = resolver.getGridStyle(node);
        } catch (_gridErrorAfterResolve) {
          rethrowKernelFailure(_gridErrorAfterResolve);
          structured = null;
        }
      }
    }
    return isPlainObject(structured) ? structured : null;
  }

  // M422 LOGRID: a track-less `display: grid` container emits no gridTracks
  // side row, so `resolver.getGridStyle` returns null and the grid alignment
  // words carried by the StyleRecord v2 row would be dropped. Rebuild a
  // minimal structured record from those words for grid containers only;
  // non-grid rows, missing/invalid v2 rows and resolver errors keep the
  // null answer (fail-closed).
  function gridAlignmentFallback(node) {
    if (!hasResolver || typeof resolver.getStyleRecordV2 !== 'function') return null;
    const record = v2RecordOf(node, undefined, null);
    const words = v2RowWords(record);
    if (!words) return null;
    const displayCode = words[STYLE_V2_WORD.DISPLAY] >>> 0;
    if (displayCode !== STYLE_V2_ENUM.display.grid && displayCode !== STYLE_V2_ENUM.display['inline-grid']) {
      return null;
    }
    const justifyItems = V2_ROW_ALIGNMENT_BY_CODE.get(words[STYLE_V2_WORD.JUSTIFY_ITEMS] >>> 0);
    const alignItems = V2_ROW_ALIGNMENT_BY_CODE.get(words[STYLE_V2_WORD.ALIGN_ITEMS] >>> 0);
    if (justifyItems === undefined && alignItems === undefined) return null;
    const fallback = { templateColumns: [], templateRows: [] };
    if (justifyItems !== undefined) fallback.justifyItems = justifyItems;
    if (alignItems !== undefined) fallback.alignItems = alignItems;
    return fallback;
  }

  function calcContextForNode(node, viewport, validation) {
    let fontSize = 16;
    const entry = freshSideEntryOf(node, viewport, validation);
    if (entry && Number.isFinite(entry.fontSize) && entry.fontSize >= 0) {
      fontSize = entry.fontSize;
    } else if (hasResolver && (entry === null || entry === undefined) && isElementNode(node) && typeof resolver.resolveNode === 'function') {
      try {
        const record = resolver.resolveNode(node, { viewport: resolveViewport(viewport) });
        if (record) {
          const resolved = fontSizeOfRecord(v2RecordOf(node, undefined, record));
          if (resolved !== undefined) fontSize = resolved;
        }
      } catch (_fontSizeError) {
        rethrowKernelFailure(_fontSizeError);
        // Default font size.
      }
    }
    let rootFontSize = 16;
    if (entry && Number.isFinite(entry.rootFontSizeForChildren) && entry.rootFontSizeForChildren > 0) {
      rootFontSize = entry.rootFontSizeForChildren;
    } else if (hasResolver && typeof resolver.getRootFontSize === 'function') {
      // Non-elements (e.g. a document root) reach the resolver too, so its
      // configured defaultFontSize stays the rem fallback (pre-shortcut path).
      try {
        const resolvedRoot = Number(resolver.getRootFontSize(node, { viewport: resolveViewport(viewport) }));
        if (Number.isFinite(resolvedRoot) && resolvedRoot > 0) rootFontSize = resolvedRoot;
      } catch (_rootFontError) {
        rethrowKernelFailure(_rootFontError);
        // Default root font size.
      }
    }
    return { parentFontSize: fontSize, rootFontSize, ...(isPlainObject(viewport) ? { viewport } : {}) };
  }

  function marginAutoFor(node, viewport, validation) {
    if (!hasResolver || typeof resolver.getMarginAuto !== 'function') return undefined;
    if (!node || typeof node !== 'object') return undefined;
    const vp = resolveViewport(viewport);
    try {
      if (isPseudoLayoutNode(node)) {
        const origin = node.pseudoOf;
        const pseudoName = normalizePseudoName(node.pseudo) || node.pseudo;
        let value = resolver.getMarginAuto(origin, pseudoName);
        if ((value === null || value === undefined) && vp && typeof resolver.resolvePseudo === 'function') {
          try {
            resolver.resolvePseudo(origin, pseudoName, { viewport: vp });
          } catch (_pseudoResolveError) {
            rethrowKernelFailure(_pseudoResolveError);
            // Unresolvable pseudo rule: no auto margins.
          }
          value = resolver.getMarginAuto(origin, pseudoName);
        }
        return value === null || value === undefined ? undefined : value;
      }
      return vp ? resolver.getMarginAuto(node, { viewport: vp }) : resolver.getMarginAuto(node);
    } catch (_marginAutoError) {
      rethrowKernelFailure(_marginAutoError);
      return undefined;
    }
  }

  function pseudoStyleFor(node, pseudo, viewport) {
    if (!hasResolver || typeof resolver.resolvePseudo !== 'function') return null;
    if (!node || typeof node !== 'object' || !isPseudoNameSupported(pseudo)) return null;
    const vp = resolveViewport(viewport);
    try {
      const record = resolver.resolvePseudo(node, normalizePseudoName(pseudo), vp ? { viewport: vp } : undefined);
      return record && typeof record === 'object' ? record : null;
    } catch (_pseudoStyleError) {
      rethrowKernelFailure(_pseudoStyleError);
      return null;
    }
  }

  function pseudoContentFor(node, pseudo, viewport) {
    if (!hasResolver || typeof resolver.getPseudoContent !== 'function') return undefined;
    if (!node || typeof node !== 'object' || !isPseudoNameSupported(pseudo)) return undefined;
    const vp = resolveViewport(viewport);
    // The layout kernel's synthetic pseudo row node ({ pseudoOf, pseudo }) is
    // not an element the resolver can resolve; resolve the pseudo on its
    // originating element instead.
    const synthetic = node.pseudoOf && typeof node.pseudoOf === 'object';
    const target = synthetic ? node.pseudoOf : node;
    const pseudoName = synthetic && typeof node.pseudo === 'string' && isPseudoNameSupported(node.pseudo)
      ? normalizePseudoName(node.pseudo)
      : normalizePseudoName(pseudo);
    let info;
    try {
      info = resolver.getPseudoContent(target, pseudoName, vp ? { viewport: vp } : undefined);
    } catch (_pseudoContentError) {
      rethrowKernelFailure(_pseudoContentError);
      info = null;
    }
    return adaptPseudoContentForLayout(info);
  }

  // M790: normalize a raw `text-overflow` value to the engine keyword. The
  // terminal string normalization delegates to the side-records
  // `parseTextOverflow` (same case/whitespace/`!important` folding as the
  // resolver and air-layout); its `null` ("no declaration") maps to
  // `undefined` so the engine keeps its default instead of caching a spurious
  // `clip`.
  function normalizeTextOverflow(raw) {
    if (raw === null || raw === undefined) return undefined;
    if (typeof raw === 'string') {
      const parsed = parseTextOverflow(raw);
      return parsed === null ? undefined : parsed;
    }
    if (typeof raw === 'object') {
      let inner;
      try {
        inner = raw.textOverflow !== undefined ? raw.textOverflow
          : (raw['text-overflow'] !== undefined ? raw['text-overflow'] : (raw.value !== undefined ? raw.value : raw.text));
      } catch (_rawReadError) {
        rethrowKernelFailure(_rawReadError);
        return undefined;
      }
      return normalizeTextOverflow(inner);
    }
    return undefined;
  }

  // M1166: decompose math lengths (`min()`/`max()`/`clamp()`/`calc()`)
  // on the box-size/inset properties. The resolver folds those against
  // the viewport width, which overflows narrower containing blocks
  // (clash `.screen-panel > * { width: min(1180px, 100%) }` pushed the
  // deck rail and pills off-viewport). Forward the raw expression plus
  // a linear branch decomposition; air-layout folds it against the
  // containing block.
  function splitMathArgs(inner) {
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

  // M62: the math-length decomposition reads the node's calc context
  // (font-size / root font-size) once per CALL, but `mathLengthDecompsFor`
  // decomposes up to six properties (width/height/left/right/top/bottom)
  // for the same node in one hook invocation — each previously re-entered
  // `calcContextForNode` separately per property. The context is now
  // resolved lazily once per node-hook and threaded through
  // `decomposeMathLength`'s optional
  // fourth parameter (`null` = resolve here, for the direct path). Within
  // one synchronous hook call the node's font-size/root cannot change,
  // so resolved decomps are value-identical; a
  // mutating/throwing resolver still degrades per property exactly as
  // before because the shared context is only *read* (spread) by
  // `evalExpr`, never mutated.
  function decomposeMathLength(raw, node, viewport, sharedCtx) {
    if (typeof raw !== 'string') return null;
    const text = raw.trim();
    if (!text) return null;
    const m = /^(min|max|clamp|calc)\s*\(/i.exec(text);
    if (!m) return null;
    const type = m[1].toLowerCase();
    const ctx = sharedCtx !== undefined && sharedCtx !== null
      ? sharedCtx
      : calcContextForNode(node, viewport);
    const evalExpr = (expr, percentBase) => {
      try {
        const res = evaluateCalcViaValueCore(expr, { ...ctx, percentBase: percentBase == null ? 0 : percentBase });
        return res && res.unit === 'px' && Number.isFinite(res.value) ? res.value : null;
      } catch (_mathEvalError) {
        rethrowKernelFailure(_mathEvalError);
        return null;
      }
    };
    let branches = null;
    if (type !== 'calc') {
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
      if (close > open) {
        const args = splitMathArgs(text.slice(open + 1, close));
        const expected = type === 'clamp' ? 3 : 2;
        if (args.length === expected) {
          branches = [];
          for (const arg of args) {
            const b0 = evalExpr(arg, 0);
            const b100 = evalExpr(arg, 100);
            const b200 = evalExpr(arg, 200);
            if (b0 === null || b100 === null) { branches = null; break; }
            const pct = b100 - b0;
            if (b200 !== null && Math.abs(b200 - (b0 + 2 * pct)) > 1e-6) { branches = null; break; }
            branches.push({ pct, px: b0 });
          }
        }
      }
    }
    const v0 = evalExpr(text, 0);
    if (v0 === null && !branches) return null;
    const out = { type, expression: text };
    if (branches) out.branches = branches;
    if (v0 !== null) out.px = v0;
    if (type === 'calc' && branches === null) {
      const v100 = evalExpr(text, 100);
      const v200 = evalExpr(text, 200);
      if (v100 !== null && v200 !== null && v0 !== null) {
        const pct = v100 - v0;
        if (Math.abs(v200 - (v0 + 2 * pct)) <= 1e-6) out.pct = pct;
      }
    }
    return out;
  }

  function mathLengthDecompsFor(node, viewport, validation) {
    if (!hasResolver || !node || typeof node !== 'object') return undefined;
    const vp = resolveViewport(viewport);
    try {
      // Kernel facade path: the facade decomposes its SCX1 math strings
      // through the bound value-core `evaluateCalc` kernel itself, so the
      // hook does not need the legacy side-entry channel.
      if (typeof resolver.getMathLengthDecomps === 'function') {
        let direct;
        try {
          direct = resolver.getMathLengthDecomps(node, vp ? { viewport: vp } : undefined);
        } catch (_mathDirectError) {
          rethrowKernelFailure(_mathDirectError);
          direct = undefined;
        }
        if (direct && typeof direct === 'object') return direct;
      }
      const effective = sideEffectiveFor(node, vp, validation);
      if (!effective || typeof effective.get !== 'function') return undefined;
      const out = {};
      let found = false;
      // Lazily resolved once, only when some property actually carries a
      // math length: nodes without min/max/clamp/calc pay no extra
      // `calcContextForNode` call at all (previously one per math prop).
      let sharedCtx;
      for (const prop of ['width', 'height', 'left', 'right', 'top', 'bottom']) {
        const raw = effective.get(prop);
        if (typeof raw !== 'string') continue;
        const text = raw.trim();
        if (!text || !/^(min|max|clamp|calc)\s*\(/i.test(text)) continue;
        if (sharedCtx === undefined) sharedCtx = calcContextForNode(node, vp, validation);
        const d = decomposeMathLength(raw, node, vp, sharedCtx);
        if (d) { out[prop] = d; found = true; }
      }
      return found ? out : undefined;
    } catch (_mathLengthError) {
      rethrowKernelFailure(_mathLengthError);
      return undefined;
    }
  }

  function textOverflowFor(node, viewport, validation) {
    if (!hasResolver || !node || typeof node !== 'object') return undefined;
    const vp = resolveViewport(viewport);
    try {
      // An explicit resolver accessor always wins over the side record.
      if (typeof resolver.getTextOverflow === 'function') {
        let value;
        try {
          value = vp ? resolver.getTextOverflow(node, { viewport: vp }) : resolver.getTextOverflow(node);
        } catch (_accessorError) {
          rethrowKernelFailure(_accessorError);
          value = undefined;
        }
        const normalized = normalizeTextOverflow(value);
        if (normalized !== undefined) return normalized;
        // A throwing/empty accessor falls through to the side record below.
        if (value !== null && value !== undefined) return undefined;
      }
      if (typeof resolver._lookupSideEntry === 'function') {
        const entry = refreshedSideEntryOf(node, vp, validation);
        if (!entry || typeof entry !== 'object') return undefined;
        let effective;
        try {
          effective = entry.effective;
        } catch (_effectiveReadError) {
          rethrowKernelFailure(_effectiveReadError);
          return undefined;
        }
        if (!effective || typeof effective.get !== 'function') return undefined;
        let raw;
        try {
          raw = effective.get('text-overflow');
        } catch (_effectiveGetError) {
          rethrowKernelFailure(_effectiveGetError);
          return undefined;
        }
        return normalizeTextOverflow(raw);
      }
    } catch (_textOverflowError) {
      rethrowKernelFailure(_textOverflowError);
      return undefined;
    }
    return undefined;
  }

  // M870: table style side record (M858 shape). Keyword and border-spacing
  // grammar delegate to the canonical air-style/table-style.mjs parsers (the
  // same grammar the resolver applies before writing its side record); the
  // trailing `!important` tolerance stays for hand-built side entries, and
  // border-spacing tokens keep this adapter's lowercase normalization.
  // (TABLE_KEYWORD_PARSERS lives at module scope — see M88 hoist above.)

  function stripTrailingImportant(raw) {
    if (typeof raw !== 'string') return null;
    const stripped = raw.replace(/\s*!important\s*$/i, '');
    return stripped.trim() === '' ? null : stripped;
  }

  function normalizeTableKeyword(field, raw) {
    const value = stripTrailingImportant(raw);
    if (value === null) return undefined;
    const parser = TABLE_KEYWORD_PARSERS[field];
    if (typeof parser !== 'function') return undefined;
    const parsed = parser(value);
    return parsed === null ? undefined : parsed;
  }

  function normalizeBorderSpacing(raw) {
    const value = stripTrailingImportant(raw);
    if (value === null) return undefined;
    const parsed = parseBorderSpacing(value);
    if (parsed === null) return undefined;
    return parsed.join(' ').toLowerCase();
  }

  function readTableField(record, camel, kebab) {
    try {
      const value = record[camel] !== undefined ? record[camel] : record[kebab];
      return value === undefined ? undefined : value;
    } catch (_tableFieldError) {
      rethrowKernelFailure(_tableFieldError);
      return undefined;
    }
  }

  function normalizeTableStyleRecord(raw) {
    if (!raw || typeof raw !== 'object') return undefined;
    const out = {};
    const tableLayout = normalizeTableKeyword('tableLayout', readTableField(raw, 'tableLayout', 'table-layout'));
    if (tableLayout !== undefined) out.tableLayout = tableLayout;
    const borderCollapse = normalizeTableKeyword('borderCollapse', readTableField(raw, 'borderCollapse', 'border-collapse'));
    if (borderCollapse !== undefined) out.borderCollapse = borderCollapse;
    const borderSpacing = normalizeBorderSpacing(readTableField(raw, 'borderSpacing', 'border-spacing'));
    if (borderSpacing !== undefined) out.borderSpacing = borderSpacing;
    const captionSide = normalizeTableKeyword('captionSide', readTableField(raw, 'captionSide', 'caption-side'));
    if (captionSide !== undefined) out.captionSide = captionSide;
    const emptyCells = normalizeTableKeyword('emptyCells', readTableField(raw, 'emptyCells', 'empty-cells'));
    if (emptyCells !== undefined) out.emptyCells = emptyCells;
    return Object.keys(out).length > 0 ? out : undefined;
  }

  function tableStyleFor(node, viewport, validation) {
    if (!hasResolver || !node || typeof node !== 'object') return undefined;
    const vp = resolveViewport(viewport);
    try {
      // A purpose-built resolver accessor always wins over the side record.
      if (typeof resolver.getTableStyle === 'function') {
        let value;
        try {
          value = vp ? resolver.getTableStyle(node, { viewport: vp }) : resolver.getTableStyle(node);
        } catch (_accessorError) {
          rethrowKernelFailure(_accessorError);
          value = undefined;
        }
        const normalized = normalizeTableStyleRecord(value);
        if (normalized !== undefined) return normalized;
        // A throwing/empty accessor falls through to the side record below.
        if (value !== null && value !== undefined) return undefined;
      }
      if (typeof resolver._lookupSideEntry === 'function') {
        const entry = refreshedSideEntryOf(node, vp, validation);
        if (!entry || typeof entry !== 'object') return undefined;
        let record;
        try {
          record = entry.tableStyle;
        } catch (_recordReadError) {
          rethrowKernelFailure(_recordReadError);
          return undefined;
        }
        return normalizeTableStyleRecord(record);
      }
    } catch (_tableStyleError) {
      rethrowKernelFailure(_tableStyleError);
      return undefined;
    }
    return undefined;
  }

  // M870: mirrors the vnode `readSpanAttr` normalization (nodes.mjs):
  // whitespace-trimmed unsigned integer (optional leading `+`), invalid
  // reads fall back to 1, `0` is preserved for layout-side 0-span
  // expansion, reads clamp to the HTML table-model caps.
  function parseSpanAttribute(raw, cap) {
    if (raw === null || raw === undefined) return 1;
    const text = String(raw).replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '');
    if (!/^\+?\d+$/.test(text)) return 1;
    const value = Number(text);
    if (!Number.isFinite(value) || value < 0) return 1;
    if (value === 0) return 0;
    return Math.min(value, cap);
  }

  function spanFromNumber(value, cap) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return undefined;
    const truncated = Math.trunc(numeric);
    if (truncated < 0) return undefined;
    if (truncated === 0) return 0;
    return Math.min(truncated, cap);
  }

  function readSpanAttribute(node, attr, cap) {
    if (typeof node.getAttribute !== 'function') return undefined;
    let raw;
    try {
      raw = node.getAttribute(attr);
    } catch (_attrError) {
      return undefined;
    }
    if (raw === null || raw === undefined) return undefined;
    return parseSpanAttribute(raw, cap);
  }

  function tableSpanFor(node, viewport) {
    if (!node || typeof node !== 'object') return undefined;
    const vp = resolveViewport(viewport);
    try {
      // A purpose-built resolver accessor always wins over the node surface.
      if (hasResolver && typeof resolver.getTableSpan === 'function') {
        let value;
        try {
          value = vp ? resolver.getTableSpan(node, { viewport: vp }) : resolver.getTableSpan(node);
        } catch (_accessorError) {
          rethrowKernelFailure(_accessorError);
          value = undefined;
        }
        if (value !== null && value !== undefined && typeof value === 'object') {
          const colSpan = spanFromNumber(value.colSpan, 1000);
          const rowSpan = spanFromNumber(value.rowSpan, 65535);
          if (colSpan !== undefined || rowSpan !== undefined) {
            return {
              colSpan: colSpan === undefined ? 1 : colSpan,
              rowSpan: rowSpan === undefined ? 1 : rowSpan,
            };
          }
          return undefined;
        }
        if (value !== null && value !== undefined) return undefined;
      }
      // IDL reflections first (td/th installed surface reflects the same
      // content attributes, already normalized/clamped by the vnode layer).
      let idlCol;
      let idlRow;
      try {
        idlCol = node.colSpan;
      } catch (_idlReadError) {
        rethrowKernelFailure(_idlReadError);
        idlCol = undefined;
      }
      try {
        idlRow = node.rowSpan;
      } catch (_idlReadError) {
        rethrowKernelFailure(_idlReadError);
        idlRow = undefined;
      }
      const idlColSpan = idlCol === undefined || idlCol === null ? undefined : spanFromNumber(idlCol, 1000);
      const idlRowSpan = idlRow === undefined || idlRow === null ? undefined : spanFromNumber(idlRow, 65535);
      if (idlColSpan !== undefined || idlRowSpan !== undefined) {
        return {
          colSpan: idlColSpan === undefined ? 1 : idlColSpan,
          rowSpan: idlRowSpan === undefined ? 1 : idlRowSpan,
        };
      }
      // Attribute fallback for nodes without the IDL surface (plain
      // elements / table-cell legacy shapes read through getAttribute).
      const attrColSpan = readSpanAttribute(node, 'colspan', 1000);
      const attrRowSpan = readSpanAttribute(node, 'rowspan', 65535);
      if (attrColSpan !== undefined || attrRowSpan !== undefined) {
        return {
          colSpan: attrColSpan === undefined ? 1 : attrColSpan,
          rowSpan: attrRowSpan === undefined ? 1 : attrRowSpan,
        };
      }
    } catch (_tableSpanError) {
      rethrowKernelFailure(_tableSpanError);
      return undefined;
    }
    return undefined;
  }

  // M926: side-channel style bypasses with no StyleRecord slot
  // (aspect-ratio / vertical-align / align-self / align-content / order).
  // Same channel pattern as M790 text-overflow / M870 table style: a
  // purpose-built resolver accessor wins, otherwise the computed value is
  // read from the cached side entry's `effective` map (resolving lazily
  // through resolveNode when needed). Every read is guarded: throwing
  // getters, hostile wrappers and absent resolvers degrade to
  // `undefined` (no declaration) instead of breaking the layout pass.
  // Synthetic pseudo nodes carry their bypass values on the node itself
  // (pseudoVerticalAlign / pseudoAspectRatio set by air-layout), which the
  // engine reads before consulting these hooks, so they need no routing.

  function sideEffectiveFor(node, viewport, validation) {
    if (!hasResolver || !node || typeof node !== 'object') return undefined;
    const vp = resolveViewport(viewport);
    try {
      if (typeof resolver._lookupSideEntry === 'function') {
        const entry = refreshedSideEntryOf(node, vp, validation);
        if (!entry || typeof entry !== 'object') return undefined;
        let effective;
        try {
          effective = entry.effective;
        } catch (_effectiveReadError) {
          rethrowKernelFailure(_effectiveReadError);
          return undefined;
        }
        return effective && typeof effective.get === 'function' ? effective : undefined;
      }
    } catch (_sideError) {
      rethrowKernelFailure(_sideError);
      return undefined;
    }
    return undefined;
  }

  function sideEffectiveGet(effective, prop) {
    if (!effective) return undefined;
    try {
      return effective.get(prop);
    } catch (_effectiveGetError) {
      rethrowKernelFailure(_effectiveGetError);
      return undefined;
    }
  }

  // Synthetic pseudo layout nodes (`{ pseudoOf, pseudo }`, created by
  // air-layout's `createPseudoNode`) are not elements the resolver can
  // resolve: forwarding them verbatim reaches the kernel resolver's
  // `rowForNodeOrPseudo`, which rejects the synthetic node as a root element
  // (BAD_PARENT status 105). Route the accessor call to the originating
  // element plus the normalized pseudo name instead, resolving the pseudo
  // side record first when the resolver exposes `resolvePseudo`.
  function callResolverAccessor(name, node, viewport) {
    const fn = resolver[name];
    if (typeof fn !== 'function') return { present: false, value: undefined };
    const vp = resolveViewport(viewport);
    try {
      if (isPseudoLayoutNode(node)) {
        const origin = node.pseudoOf;
        const pseudoName = normalizePseudoName(node.pseudo) || node.pseudo;
        if (typeof resolver.resolvePseudo === 'function' && vp) {
          try {
            resolver.resolvePseudo(origin, pseudoName, { viewport: vp });
          } catch (_pseudoResolveError) {
            rethrowKernelFailure(_pseudoResolveError);
          }
        }
        return { present: true, value: fn.call(resolver, origin, pseudoName) };
      }
      return { present: true, value: vp ? fn.call(resolver, node, { viewport: vp }) : fn.call(resolver, node) };
    } catch (_accessorError) {
      rethrowKernelFailure(_accessorError);
      return { present: true, value: undefined };
    }
  }

  function cleanBypassKeyword(raw) {
    if (typeof raw !== 'string') return undefined;
    const value = raw.trim().toLowerCase().replace(/\s*!important\s*$/, '').trim();
    return value === '' ? undefined : value;
  }

  function finitePositiveNumber(value) {
    if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : undefined;
    if (typeof value === 'string') {
      const text = value.trim();
      if (!/^[+]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return undefined;
      const numeric = Number(text);
      return Number.isFinite(numeric) && numeric > 0 ? numeric : undefined;
    }
    return undefined;
  }

  // Wrap an accessor/extraction result so a hostile object (throwing
  // getters, cyclic wrappers, Symbol/valueOf traps) degrades to
  // `undefined` instead of escaping into the engine's parser.
  function safeUnwrap(value, extract) {
    try {
      return extract(value);
    } catch (_unwrapError) {
      rethrowKernelFailure(_unwrapError);
      return undefined;
    }
  }

  function normalizeAspectRatioBypass(raw) {
    if (raw === null || raw === undefined) return undefined;
    if (typeof raw === 'number') return finitePositiveNumber(raw);
    if (typeof raw === 'string') {
      const keyword = cleanBypassKeyword(raw);
      if (keyword === undefined) return undefined;
      // CSS-wide keywords (`initial`/`inherit`/`unset`) carry no ratio to
      // forward; `auto` alone selects the natural-ratio fallback inside
      // the engine, but forwarding it here would suppress a declared
      // ratio from another channel, so it also yields no declaration.
      // `auto && 3/4` forms pass through verbatim for the engine parser.
      if (keyword === 'auto') return undefined;
      if (CSS_WIDE_KEYWORDS.has(keyword)) return undefined;
      if (keyword.startsWith('var(') || keyword.startsWith('calc(')) return undefined;
      return raw.trim().replace(/\s*!important\s*$/i, '').trim() || undefined;
    }
    if (typeof raw === 'object') {
      return safeUnwrap(raw, (obj) => {
        if (obj.ratio !== undefined) return normalizeAspectRatioBypass(obj.ratio);
        const wRaw = obj.width !== undefined ? obj.width : obj.w;
        const hRaw = obj.height !== undefined ? obj.height : obj.h;
        if (wRaw === undefined && hRaw === undefined) return undefined;
        const w = finitePositiveNumber(wRaw);
        const h = finitePositiveNumber(hRaw);
        return w !== undefined && h !== undefined ? { width: w, height: h } : undefined;
      });
    }
    return undefined;
  }

  function aspectRatioFor(node, viewport, validation) {
    if (!hasResolver || !node || typeof node !== 'object') return undefined;
    try {
      const accessor = callResolverAccessor('getAspectRatio', node, viewport);
      if (accessor.present) {
        const normalized = normalizeAspectRatioBypass(accessor.value);
        if (normalized !== undefined) return normalized;
        // A throwing/empty accessor falls through to the side record below.
        if (accessor.value !== null && accessor.value !== undefined) return undefined;
      }
      const effective = sideEffectiveFor(node, viewport, validation);
      return normalizeAspectRatioBypass(sideEffectiveGet(effective, 'aspect-ratio'));
    } catch (_aspectRatioError) {
      rethrowKernelFailure(_aspectRatioError);
      return undefined;
    }
  }

  function normalizeVerticalAlignBypass(raw) {
    if (raw === null || raw === undefined) return undefined;
    if (typeof raw === 'object') {
      return safeUnwrap(raw, (obj) => {
        const inner = obj.verticalAlign !== undefined ? obj.verticalAlign
          : (obj['vertical-align'] !== undefined ? obj['vertical-align'] : (obj.value !== undefined ? obj.value : obj.text));
        return inner === obj ? undefined : normalizeVerticalAlignBypass(inner);
      });
    }
    if (typeof raw !== 'string') return undefined;
    const keyword = cleanBypassKeyword(raw);
    if (keyword === undefined) return undefined;
    if (CSS_WIDE_KEYWORDS.has(keyword)) return undefined;
    if (keyword.startsWith('var(') || keyword.startsWith('calc(')) return undefined;
    if (VERTICAL_ALIGN_KEYWORDS.has(keyword)) return keyword;
    // Length/percentage values are valid `vertical-align` grammar (e.g.
    // `2em`, `10%`): forward them verbatim so the engine's
    // `normalizeVerticalAlignValue` maps them to baseline — a declared
    // length must align like baseline, not collapse to the undeclared
    // zero-offset top alignment. Bare `0` is a valid unitless length.
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:px|em|rem|ex|ch|vw|vh|vmin|vmax|cm|mm|q|in|pt|pc|%)$/.test(keyword)) return keyword;
    if (/^[+-]?0+(?:\.0*)?$/.test(keyword)) return keyword;
    return undefined;
  }

  function verticalAlignFor(node, viewport, validation) {
    if (!hasResolver || !node || typeof node !== 'object') return undefined;
    try {
      const accessor = callResolverAccessor('getVerticalAlign', node, viewport);
      if (accessor.present) {
        const normalized = normalizeVerticalAlignBypass(accessor.value);
        if (normalized !== undefined) return normalized;
        if (accessor.value !== null && accessor.value !== undefined) return undefined;
      }
      const effective = sideEffectiveFor(node, viewport, validation);
      return normalizeVerticalAlignBypass(sideEffectiveGet(effective, 'vertical-align'));
    } catch (_verticalAlignError) {
      rethrowKernelFailure(_verticalAlignError);
      return undefined;
    }
  }

  function normalizeAlignSelfBypass(raw) {
    if (typeof raw === 'number') {
      if (!Number.isFinite(raw)) return undefined;
      const truncated = Math.trunc(raw);
      return truncated === 0 || truncated === 6 ? 'stretch'
        : (truncated === 1 ? 'center'
          : ((truncated === 2 || truncated === 4) ? 'end'
            : ((truncated === 3 || truncated === 5) ? 'start'
              : (truncated === 7 ? 'baseline' : undefined))));
    }
    if (typeof raw !== 'string') return undefined;
    const keyword = cleanBypassKeyword(raw);
    if (keyword === undefined || keyword === 'auto') return undefined;
    if (CSS_WIDE_KEYWORDS.has(keyword)) return undefined;
    if (keyword.startsWith('var(') || keyword.startsWith('calc(')) return undefined;
    if (keyword.includes('baseline')) return 'baseline';
    return ALIGN_SELF_KEYWORDS.has(keyword) ? keyword : undefined;
  }

  function normalizeAlignContentBypass(raw) {
    if (typeof raw === 'number') {
      if (!Number.isFinite(raw)) return undefined;
      const truncated = Math.trunc(raw);
      return truncated === 0 || truncated === 6 ? 'stretch'
        : (truncated === 1 ? 'center'
          : ((truncated === 2 || truncated === 4) ? 'end'
            : ((truncated === 3 || truncated === 5) ? 'start' : undefined)));
    }
    if (typeof raw !== 'string') return undefined;
    const keyword = cleanBypassKeyword(raw);
    if (keyword === undefined || keyword === 'auto') return undefined;
    if (CSS_WIDE_KEYWORDS.has(keyword)) return undefined;
    if (keyword.startsWith('var(') || keyword.startsWith('calc(')) return undefined;
    if (keyword.includes('baseline')) return undefined;
    return ALIGN_CONTENT_KEYWORDS.has(keyword) ? keyword : undefined;
  }

  function normalizeFlexOrderBypass(raw) {
    if (raw === null || raw === undefined) return undefined;
    if (typeof raw === 'number') return Number.isFinite(raw) ? Math.trunc(raw) : undefined;
    if (typeof raw === 'string') {
      const text = raw.trim().replace(/\s*!important\s*$/, '').trim();
      if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(text)) return undefined;
      const numeric = Number(text);
      return Number.isFinite(numeric) ? Math.trunc(numeric) : undefined;
    }
    if (typeof raw === 'object') {
      return safeUnwrap(raw, (obj) => {
        const inner = obj.order !== undefined ? obj.order : (obj.value !== undefined ? obj.value : obj.v);
        return inner === obj ? undefined : normalizeFlexOrderBypass(inner);
      });
    }
    return undefined;
  }

  function readBypassField(source, camel, kebab) {
    if (!source || typeof source !== 'object') return undefined;
    try {
      const value = source[camel] !== undefined ? source[camel] : source[kebab];
      return value === undefined ? undefined : value;
    } catch (_fieldReadError) {
      rethrowKernelFailure(_fieldReadError);
      return undefined;
    }
  }

  function flexBypassFields(node, viewport, validation) {
    const effective = sideEffectiveFor(node, viewport, validation);
    return {
      alignSelf: normalizeAlignSelfBypass(sideEffectiveGet(effective, 'align-self')),
      alignContent: normalizeAlignContentBypass(sideEffectiveGet(effective, 'align-content')),
      order: normalizeFlexOrderBypass(sideEffectiveGet(effective, 'order')),
    };
  }

  function flexStyleFor(node, viewport, validation) {
    if (!hasResolver || !node || typeof node !== 'object') return undefined;
    try {
      const accessor = callResolverAccessor('getFlexStyle', node, viewport);
      const side = flexBypassFields(node, viewport, validation);
      const out = {};
      // Per field: purpose-built accessor wins, side record fills the rest.
      const accessorAlignSelf = accessor.present && accessor.value && typeof accessor.value === 'object'
        ? normalizeAlignSelfBypass(readBypassField(accessor.value, 'alignSelf', 'align-self'))
        : undefined;
      const alignSelf = accessorAlignSelf !== undefined ? accessorAlignSelf : side.alignSelf;
      if (alignSelf !== undefined) out.alignSelf = alignSelf;
      const accessorAlignContent = accessor.present && accessor.value && typeof accessor.value === 'object'
        ? normalizeAlignContentBypass(readBypassField(accessor.value, 'alignContent', 'align-content'))
        : undefined;
      const alignContent = accessorAlignContent !== undefined ? accessorAlignContent : side.alignContent;
      if (alignContent !== undefined) out.alignContent = alignContent;
      const accessorOrder = accessor.present && accessor.value && typeof accessor.value === 'object'
        ? normalizeFlexOrderBypass(readBypassField(accessor.value, 'order', 'order'))
        : undefined;
      const order = accessorOrder !== undefined ? accessorOrder : side.order;
      if (order !== undefined) out.order = order;
      return Object.keys(out).length > 0 ? out : undefined;
    } catch (_flexStyleError) {
      rethrowKernelFailure(_flexStyleError);
      return undefined;
    }
  }

  function alignSelfFor(node, viewport, validation) {
    if (!hasResolver || !node || typeof node !== 'object') return undefined;
    try {
      const accessor = callResolverAccessor('getAlignSelf', node, viewport);
      if (accessor.present) {
        const normalized = normalizeAlignSelfBypass(accessor.value);
        if (normalized !== undefined) return normalized;
        if (accessor.value !== null && accessor.value !== undefined) return undefined;
      }
      return flexBypassFields(node, viewport, validation).alignSelf;
    } catch (_alignSelfError) {
      rethrowKernelFailure(_alignSelfError);
      return undefined;
    }
  }

  function alignContentFor(node, viewport, validation) {
    if (!hasResolver || !node || typeof node !== 'object') return undefined;
    try {
      const accessor = callResolverAccessor('getAlignContent', node, viewport);
      if (accessor.present) {
        const normalized = normalizeAlignContentBypass(accessor.value);
        if (normalized !== undefined) return normalized;
        if (accessor.value !== null && accessor.value !== undefined) return undefined;
      }
      return flexBypassFields(node, viewport, validation).alignContent;
    } catch (_alignContentError) {
      rethrowKernelFailure(_alignContentError);
      return undefined;
    }
  }

  function flexOrderFor(node, viewport, validation) {
    if (!hasResolver || !node || typeof node !== 'object') return undefined;
    try {
      const accessor = callResolverAccessor('getFlexOrder', node, viewport);
      if (accessor.present) {
        const normalized = normalizeFlexOrderBypass(accessor.value);
        if (normalized !== undefined) return normalized;
        if (accessor.value !== null && accessor.value !== undefined) return undefined;
      }
      return flexBypassFields(node, viewport, validation).order;
    } catch (_flexOrderError) {
      rethrowKernelFailure(_flexOrderError);
      return undefined;
    }
  }

  // M1057: computed text-layout options in consumer px units.
  // Own declarations (rules / inline / font shorthand) resolve against
  // own fontSize; computed slots pass through as px without re-scaling;
  // explicit 0 and negative spacing are preserved; missing/invalid
  // fields are omitted per field (never NaN).
  //
  // M483 S5-7a: only 128-word StyleRecord v2 rows are read. The v1 80-word
  // record and its slot table are retired: a v1-shaped record (or any
  // non-v2 row) fails closed as `undefined` instead of reading unrelated
  // words, so callers fall back to the side entry / v2 accessors.
  function isStyleRecordV2Row(record) {
    if (!record || typeof record !== 'object') return false;
    if (record instanceof Uint32Array) return record.length >= STYLE_RECORD_V2_STRIDE_WORDS;
    if (record.u32 && typeof record.u32.length === 'number') return record.u32.length >= STYLE_RECORD_V2_STRIDE_WORDS;
    return false;
  }

  function v2RowWords(record) {
    if (!isStyleRecordV2Row(record)) return null;
    try {
      return record instanceof Uint32Array ? record : record.u32;
    } catch (_v2WordsError) {
      rethrowKernelFailure(_v2WordsError);
      return null;
    }
  }

  const V2_F32_SCRATCH = new Float32Array(1);
  const V2_U32_SCRATCH = new Uint32Array(V2_F32_SCRATCH.buffer);
  function readV2F32Word(words, index) {
    V2_U32_SCRATCH[0] = words[index] >>> 0;
    return V2_F32_SCRATCH[0];
  }

  function v2FontSizeOfRow(record) {
    try {
      const words = v2RowWords(record);
      if (!words || (words[STYLE_V2_WORD.FONT_SIZE_KIND] >>> 0) !== STYLE_V2_KIND.scalar.value) return undefined;
      const value = readV2F32Word(words, STYLE_V2_WORD.FONT_SIZE_VALUE);
      return Number.isFinite(value) && value >= 0 ? value : undefined;
    } catch (_v2FontSizeError) {
      rethrowKernelFailure(_v2FontSizeError);
      return undefined;
    }
  }

  function v2LineHeightPxOfRow(record, fontSize) {
    try {
      const words = v2RowWords(record);
      if (!words) return undefined;
      const kind = words[STYLE_V2_WORD.LINE_HEIGHT_KIND] >>> 0;
      if (kind === STYLE_V2_KIND.lineHeight.unset || kind === STYLE_V2_KIND.lineHeight.normal) return undefined;
      const raw = readV2F32Word(words, STYLE_V2_WORD.LINE_HEIGHT_VALUE);
      if (!Number.isFinite(raw) || raw < 0) return undefined;
      if (kind === STYLE_V2_KIND.lineHeight.unitless) {
        return fontSize !== undefined && Number.isFinite(fontSize) ? raw * fontSize : undefined;
      }
      return kind === STYLE_V2_KIND.lineHeight.px ? raw : undefined;
    } catch (_v2LineHeightError) {
      rethrowKernelFailure(_v2LineHeightError);
      return undefined;
    }
  }

  function fontSizeOfRecord(record) {
    if (!record || typeof record !== 'object') return undefined;
    return v2FontSizeOfRow(record);
  }

  function rootFontSizeOf(node, viewport) {
    if (!hasResolver || typeof resolver.getRootFontSize !== 'function') return undefined;
    try {
      const value = Number(resolver.getRootFontSize(node, { viewport: resolveViewport(viewport) }));
      return Number.isFinite(value) && value > 0 ? value : undefined;
    } catch (_rootFontSizeError) {
      rethrowKernelFailure(_rootFontSizeError);
      return undefined;
    }
  }

  // Convert a raw CSS length (px/em/rem/%/unitless number or string)
  // to px. em and % resolve against the element's own font-size, rem
  // against the root font-size (default 16px when unknown). Negative
  // results are preserved. `normal`, empty, CSS-wide, var()/calc() and
  // unparseable inputs yield undefined (no declaration) rather than a
  // fabricated 0; callers fall back to the resolver-folded px slot for
  // expressions this parser intentionally leaves to the cascade.
  function spacingLengthToPx(raw, fontSize, rootFontSize) {
    if (raw === null || raw === undefined) return undefined;
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
    if (typeof raw !== 'string') return undefined;
    const cacheable = raw.length <= 64;
    const fsKey = fontSize === undefined ? 'u' : (Object.is(fontSize, -0) ? '-0' : String(fontSize));
    const rfsKey = rootFontSize === undefined ? 'u' : (Object.is(rootFontSize, -0) ? '-0' : String(rootFontSize));
    const key = cacheable ? `${raw}\n${fsKey}\n${rfsKey}` : null;
    if (key !== null && lengthTokenCache.has(key)) return cachedMapGet(lengthTokenCache, key);
    const result = spacingLengthToPxUncached(raw, fontSize, rootFontSize);
    if (key !== null) cachedMapSet(lengthTokenCache, key, result);
    return result;
  }

  function spacingLengthToPxUncached(raw, fontSize, rootFontSize) {
    const text = raw.trim().toLowerCase().replace(/\s*!important\s*$/, '').trim();
    if (text === '' || text === 'normal') return undefined;
    if (CSS_WIDE_KEYWORDS.has(text) || text.startsWith('var(') || text.startsWith('calc(')) return undefined;
    const match = CSS_LENGTH_TOKEN_RE.exec(text);
    if (!match) return undefined;
    const numeric = Number(match[1]);
    if (!Number.isFinite(numeric)) return undefined;
    const unit = match[2] || 'px';
    if (unit === 'px') return numeric;
    if (unit === 'em') return fontSize !== undefined && Number.isFinite(fontSize) ? numeric * fontSize : undefined;
    if (unit === '%') return fontSize !== undefined && Number.isFinite(fontSize) ? (numeric / 100) * fontSize : undefined;
    const remBase = rootFontSize !== undefined && Number.isFinite(rootFontSize) && rootFontSize > 0 ? rootFontSize : 16;
    return numeric * remBase;
  }

  // M1375: normalize a computed / declared font-size value to a finite px
  // number. Accepts numeric px values and CSS length strings (`"20px"`,
  // `"1.25rem"`, `"1.5em"`, `"150%"`, bare numeric `"20"`). `em` / `%`
  // resolve against the parent font-size (the CSS font-size inheritance
  // base), `rem` against the root font-size; both fall back to the 16px
  // initial size only when the base is genuinely absent. Explicit `0`
  // survives (valid CSS, collapses text) so consumers never `||`-default
  // it to 16. Negative, NaN/Infinity, CSS-wide keywords and `var()` /
  // `calc()` expressions yield undefined (field omitted) so consumers
  // apply their own 16px default only when font-size is truly absent.
  function fontSizeToPx(raw, parentFontSize, rootFontSize) {
    if (raw === null || raw === undefined) return undefined;
    if (typeof raw === 'number') {
      return Number.isFinite(raw) && raw >= 0 ? raw : undefined;
    }
    if (typeof raw !== 'string') return undefined;
    const cacheable = raw.length <= 64;
    const pfsKey = parentFontSize === undefined ? 'u' : String(parentFontSize);
    const rfsKey = rootFontSize === undefined ? 'u' : String(rootFontSize);
    const key = cacheable ? `${raw}\n${pfsKey}\n${rfsKey}` : null;
    if (key !== null && fontSizeTokenCache.has(key)) return cachedMapGet(fontSizeTokenCache, key);
    const text = raw.trim().toLowerCase().replace(/\s*!important\s*$/, '').trim();
    let result;
    if (text === '' || text === 'normal' || CSS_WIDE_KEYWORDS.has(text) || text.startsWith('var(') || text.startsWith('calc(')) {
      result = undefined;
    } else {
      const match = CSS_LENGTH_TOKEN_RE.exec(text);
      if (!match) {
        result = undefined;
      } else {
        const numeric = Number(match[1]);
        if (!Number.isFinite(numeric)) {
          result = undefined;
        } else {
          const unit = match[2] || 'px';
          let value;
          if (unit === 'px') {
            value = numeric;
          } else {
            const base = unit === 'rem'
              ? (rootFontSize !== undefined && Number.isFinite(rootFontSize) && rootFontSize >= 0 ? rootFontSize : 16)
              : (parentFontSize !== undefined && Number.isFinite(parentFontSize) && parentFontSize >= 0 ? parentFontSize : 16);
            value = unit === '%' ? (numeric / 100) * base : numeric * base;
          }
          result = value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined;
        }
      }
    }
    if (key !== null) cachedMapSet(fontSizeTokenCache, key, result);
    return result;
  }

  // line-height: a CSS unitless value (number or bare numeric string)
  // is a multiplier of the element's own font-size regardless of
  // magnitude (CSS places no 4x ceiling on line-height), folded here to
  // px so air-font's (0, 4) lineHeight multiplier heuristic never
  // re-multiplies a small px result. Unit-bearing lengths (px/em/rem/%)
  // resolve against own font-size / root font-size, `normal` is the
  // 1.2 x font-size metric used by the resolver, and 0 stays 0px.
  function lineHeightToPx(raw, fontSize, rootFontSize) {
    if (raw === null || raw === undefined) return undefined;
    if (typeof raw === 'number') {
      const ownFs = fontSize !== undefined && Number.isFinite(fontSize) && fontSize >= 0 ? fontSize : undefined;
      if (!Number.isFinite(raw) || raw < 0) return undefined;
      return raw === 0 ? 0 : (ownFs !== undefined ? raw * ownFs : undefined);
    }
    if (typeof raw !== 'string') return undefined;
    const cacheable = raw.length <= 64;
    const fsKey = fontSize === undefined ? 'u' : (Object.is(fontSize, -0) ? '-0' : String(fontSize));
    const rfsKey = rootFontSize === undefined ? 'u' : (Object.is(rootFontSize, -0) ? '-0' : String(rootFontSize));
    const key = cacheable ? `${raw}\n${fsKey}\n${rfsKey}` : null;
    if (key !== null && lineHeightTokenCache.has(key)) return cachedMapGet(lineHeightTokenCache, key);
    const result = lineHeightToPxUncached(raw, fontSize, rootFontSize);
    if (key !== null) cachedMapSet(lineHeightTokenCache, key, result);
    return result;
  }

  function lineHeightToPxUncached(raw, fontSize, rootFontSize) {
    const ownFs = fontSize !== undefined && Number.isFinite(fontSize) && fontSize >= 0 ? fontSize : undefined;
    const text = raw.trim().toLowerCase().replace(/\s*!important\s*$/, '').trim();
    if (text === '' || CSS_WIDE_KEYWORDS.has(text)) return undefined;
    if (text === 'normal') return ownFs !== undefined ? ownFs * 1.2 : undefined;
    if (text.startsWith('var(') || text.startsWith('calc(')) return undefined;
    if (CSS_UNITLESS_NUMBER_RE.test(text)) {
      const multiplier = Number(text);
      if (!Number.isFinite(multiplier) || multiplier < 0) return undefined;
      return multiplier === 0 ? 0 : (ownFs !== undefined ? multiplier * ownFs : undefined);
    }
    const match = CSS_LENGTH_TOKEN_RE.exec(text);
    if (!match || !match[2]) return undefined;
    const numeric = Number(match[1]);
    if (!Number.isFinite(numeric) || numeric < 0) return undefined;
    const unit = match[2];
    if (unit === 'px') return numeric;
    if (unit === 'em') return ownFs !== undefined ? numeric * ownFs : undefined;
    if (unit === '%') return ownFs !== undefined ? (numeric / 100) * ownFs : undefined;
    const remBase = rootFontSize !== undefined && Number.isFinite(rootFontSize) && rootFontSize > 0 ? rootFontSize : 16;
    return numeric * remBase;
  }

  function cleanTextKeyword(raw) {
    if (typeof raw !== 'string') return undefined;
    if (raw.length <= 64) {
      if (cleanKeywordCache.has(raw)) return cachedMapGet(cleanKeywordCache, raw);
      const value = raw.trim().toLowerCase().replace(/\s*!important\s*$/, '').trim();
      const out = value === '' ? undefined : value;
      cachedMapSet(cleanKeywordCache, raw, out);
      return out;
    }
    const value = raw.trim().toLowerCase().replace(/\s*!important\s*$/, '').trim();
    return value === '' ? undefined : value;
  }

  function keywordNormalizer(allowed) {
    return (raw) => {
      const keyword = cleanTextKeyword(raw);
      if (keyword === undefined || CSS_WIDE_KEYWORDS.has(keyword)) return undefined;
      if (keyword.startsWith('var(') || keyword.startsWith('calc(')) return undefined;
      return allowed.has(keyword) ? keyword : undefined;
    };
  }

  const normalizeTextAlignKeyword = keywordNormalizer(TEXT_ALIGN_KEYWORDS);
  const normalizeWhiteSpaceKeyword = keywordNormalizer(WHITE_SPACE_KEYWORDS);
  const normalizeWordBreakKeyword = keywordNormalizer(WORD_BREAK_KEYWORDS);
  const normalizeOverflowWrapKeyword = keywordNormalizer(OVERFLOW_WRAP_KEYWORDS);

  // M1494: base keyword/angle validation delegates to the bound value core adapter's
  // `parseFontStyle` (fail-closed when unbound; rejects bare angles like `10deg` exactly like the
  // resolver). An explicit `oblique <angle>` keeps its angle text for the
  // air-font descriptor consumers (locked by M1057 tests), while `parseFontStyle`
  // itself normalizes the angle to `oblique`.
  function normalizeFontStyleKeyword(raw) {
    const keyword = cleanTextKeyword(raw);
    if (keyword === undefined || CSS_WIDE_KEYWORDS.has(keyword)) return undefined;
    if (keyword.startsWith('var(') || keyword.startsWith('calc(')) return undefined;
    const parsed = parseFontStyleValue(keyword);
    if (parsed === 'normal' || parsed === 'italic') return parsed;
    if (parsed === 'oblique') {
      const angle = /^oblique\s+(.+)$/.exec(keyword);
      return angle ? `oblique ${angle[1].replace(/\s+/g, ' ')}` : 'oblique';
    }
    return undefined;
  }

  // Wrap a raw side-channel read (accessor/extras/effective entry) so a
  // hostile object with throwing getters degrades to "no declaration"
  // field-by-field instead of failing the whole text-style answer.
  function safeTextField(read) {
    try {
      const value = read();
      return value === undefined ? undefined : value;
    } catch (_textFieldError) {
      rethrowKernelFailure(_textFieldError);
      return undefined;
    }
  }

  function normalizeFontWeightValue(raw) {
    if (typeof raw === 'number') {
      return Number.isFinite(raw) && raw > 0 ? Math.min(raw, 1000) : undefined;
    }
    if (typeof raw !== 'string') return undefined;
    const keyword = cleanTextKeyword(raw);
    if (keyword === undefined || CSS_WIDE_KEYWORDS.has(keyword)) return undefined;
    if (keyword === 'normal') return 400;
    if (keyword === 'bold') return 700;
    if (keyword === 'bolder') return 700;
    if (keyword === 'lighter') return 300;
    if (/^[+]?(?:\d+\.?\d*|\.\d+)$/.test(keyword)) {
      const numeric = Number(keyword);
      return Number.isFinite(numeric) && numeric > 0 ? Math.min(numeric, 1000) : undefined;
    }
    return undefined;
  }

  // M483 S5-7a: the StyleRecord v2 row is the only style-record channel.
  // Field order matches the retired v1 slot reader: fontSize (scalar),
  // lineHeightPx (px / unitless folded against the row's own font-size),
  // letterSpacing / fontWeight (paint f32 words), textAlign / whiteSpace
  // (v2 enum words). A v1 80-word record yields nothing (fail-closed).
  // M483 S5-7a: the 128-word StyleRecord v2 row is the only record channel.
  // Prefer the resolver's dedicated v2 accessor (the production resolver keeps
  // the v2 row on the side entry and exposes it via getStyleRecordV2), and
  // accept a v2-shaped resolveNode/resolvePseudo result when the resolver
  // returns v2 rows directly (kernel resolver). A v1 80-word record yields
  // null (fail-closed: no v1 slot is ever read).
  function v2RecordOf(node, pseudoElement, record) {
    if (hasResolver && typeof resolver.getStyleRecordV2 === 'function') {
      try {
        const words = resolver.getStyleRecordV2(node, pseudoElement === undefined ? null : pseudoElement);
        if (words && typeof words.length === 'number' && words.length >= STYLE_RECORD_V2_STRIDE_WORDS) return words;
      } catch (_v2RecordError) {
        rethrowKernelFailure(_v2RecordError);
        // fall through to the record argument
      }
    }
    return isStyleRecordV2Row(record) ? record : null;
  }

  // Resolver side entries carry the emitted 128-word row on `styleRecordV2`
  // (production resolver) or as the v2 `record` (kernel resolver). Ancestor
  // walks read that row; a v1 80-word record yields null (fail-closed).
  function entryV2Row(entry) {
    if (!entry || typeof entry !== 'object') return null;
    let row;
    try {
      row = entry.styleRecordV2;
    } catch (_entryRowError) {
      rethrowKernelFailure(_entryRowError);
      row = null;
    }
    if (isStyleRecordV2Row(row)) return row;
    let rec;
    try {
      rec = entry.record;
    } catch (_entryRecError) {
      rethrowKernelFailure(_entryRecError);
      rec = null;
    }
    return isStyleRecordV2Row(rec) ? rec : null;
  }

  function textStyleFieldsFromRecord(record, out = {}, onlyUndefined = false) {
    const words = v2RowWords(record);
    if (!words) return out;
    const fontSize = v2FontSizeOfRow(record);
    putTextField(out, 'fontSize', fontSize, onlyUndefined);
    putTextField(out, 'lineHeightPx', v2LineHeightPxOfRow(record, fontSize), onlyUndefined);
    const letterSpacing = readV2F32Word(words, STYLE_V2_PAINT_WORD.LETTER_SPACING);
    if (Number.isFinite(letterSpacing)) putTextField(out, 'letterSpacing', letterSpacing, onlyUndefined);
    const fontWeight = readV2F32Word(words, STYLE_V2_PAINT_WORD.FONT_WEIGHT);
    if (Number.isFinite(fontWeight) && fontWeight > 0) putTextField(out, 'fontWeight', Math.min(fontWeight, 1000), onlyUndefined);
    const textAlignCode = words[STYLE_V2_WORD.TEXT_ALIGN] >>> 0;
    putTextField(out, 'textAlign', V2_ROW_TEXT_ALIGN_BY_CODE.get(textAlignCode), onlyUndefined);
    const whiteSpaceCode = words[STYLE_V2_WORD.WHITE_SPACE] >>> 0;
    putTextField(out, 'whiteSpace', V2_ROW_WHITE_SPACE_BY_CODE.get(whiteSpaceCode), onlyUndefined);
    return out;
  }

  function rawField(raw, camel, kebab) {
    try {
      if (camel in Object(raw)) {
        const camelValue = raw[camel];
        if (camelValue !== undefined) return camelValue;
      }
      return raw[kebab];
    } catch (_rawFieldError) {
      rethrowKernelFailure(_rawFieldError);
      return undefined;
    }
  }

  function textStyleFieldsFromRaw(raw, fontSize, rootFontSize, out = {}, onlyUndefined = false) {
    putTextField(out, 'letterSpacing', spacingLengthToPx(rawField(raw, 'letterSpacing', 'letter-spacing'), fontSize, rootFontSize), onlyUndefined);
    putTextField(out, 'wordSpacing', spacingLengthToPx(rawField(raw, 'wordSpacing', 'word-spacing'), fontSize, rootFontSize), onlyUndefined);
    const rawLhPx = safeTextField(() => raw.lineHeightPx);
    if (rawLhPx !== undefined) {
      if (typeof rawLhPx === 'number') {
        if (Number.isFinite(rawLhPx) && rawLhPx >= 0) putTextField(out, 'lineHeightPx', rawLhPx, onlyUndefined);
      } else {
        putTextField(out, 'lineHeightPx', spacingLengthToPx(rawLhPx, fontSize, rootFontSize), onlyUndefined);
      }
    }
    if (out.lineHeightPx === undefined) {
      putTextField(out, 'lineHeightPx', lineHeightToPx(rawField(raw, 'lineHeight', 'line-height'), fontSize, rootFontSize), onlyUndefined);
    }
    putTextField(out, 'textAlign', normalizeTextAlignKeyword(rawField(raw, 'textAlign', 'text-align')), onlyUndefined);
    putTextField(out, 'whiteSpace', normalizeWhiteSpaceKeyword(rawField(raw, 'whiteSpace', 'white-space')), onlyUndefined);
    putTextField(out, 'wordBreak', normalizeWordBreakKeyword(rawField(raw, 'wordBreak', 'word-break')), onlyUndefined);
    putTextField(out, 'overflowWrap', normalizeOverflowWrapKeyword(rawField(raw, 'overflowWrap', 'overflow-wrap')), onlyUndefined);
    putTextField(out, 'fontWeight', normalizeFontWeightValue(rawField(raw, 'fontWeight', 'font-weight')), onlyUndefined);
    putTextField(out, 'fontStyle', normalizeFontStyleKeyword(rawField(raw, 'fontStyle', 'font-style')), onlyUndefined);
    return out;
  }

  // Own-declaration extraction (cascade winners declared on this node,
  // as opposed to values inherited from an ancestor's raw string).
  // Needed because CSS inherits the COMPUTED value of letter-spacing /
  // line-height / word-spacing (px for lengths, unitless factor for
  // unitless line-height) while the resolver's `entry.effective` map
  // carries the parent's raw declaration text: a child with font-size
  // 40px under a parent declaring `letter-spacing: 0.1em` must inherit
  // 2px (slot value), not 4px, whereas a child declaring its own
  // `0.1em` at font-size 40px (or `50%` which the resolver folds against
  // viewport width) must resolve against its own font-size.
  // (PROP_ALIASES lives at module scope — see M88 hoist above.)

  function normalizeOwnPropName(prop) {
    if (typeof prop !== 'string') return '';
    if (OWN_PROP_SIMPLE_RE.test(prop)) return PROP_ALIASES[prop] || prop;
    if (prop.length <= 64) {
      const hit = ownPropNameCache.get(prop);
      if (hit !== undefined) return hit === CACHE_NO_VALUE ? '' : hit;
    }
    let p = prop.trim();
    if (p && !p.startsWith('--')) {
      p = p.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2').toLowerCase();
      p = p.replace(/^-(webkit|moz|ms|o)-/, '').replace(/^(webkit|moz|ms|o)-/, '');
      p = PROP_ALIASES[p] || p;
    }
    if (prop.length <= 64) cachedMapSet(ownPropNameCache, prop, p);
    return p;
  }

  function splitOwnImportant(rawValue, important) {
    try {
      let value = rawValue === null || rawValue === undefined ? '' : String(rawValue).trim();
      let imp = important === true || important === 'important';
      const m = /^(.*?)\s*!\s*important\s*$/i.exec(value);
      if (m) {
        value = m[1].trim();
        imp = true;
      }
      return { value, important: imp };
    } catch (_importantError) {
      return { value: '', important: false };
    }
  }

  function ruleDeclaresTypography(rule) {
    if (!rule || !Array.isArray(rule.declarations)) return false;
    for (const d of rule.declarations) {
      const p = normalizeOwnPropName(d && d.prop);
      if (p === 'all' || p.startsWith('--') || TYPOGRAPHY_CASCADE_PROPS.has(p)) return true;
    }
    return false;
  }

  const typographyRulesCache = new WeakMap();

  function typographyRulesFor() {
    if (!Array.isArray(resolver._rules)) return null;
    const rules = resolver._rules;
    const cached = typographyRulesCache.get(rules);
    if (cached) return cached;
    const filtered = [];
    for (let i = 0; i < rules.length; i += 1) {
      if (ruleDeclaresTypography(rules[i])) filtered.push(rules[i]);
    }
    typographyRulesCache.set(rules, filtered);
    return filtered;
  }

  function compareOwnDeclPriority(a, b) {
    if (a.important !== b.important) return a.important ? 1 : -1;
    if (a.inline !== b.inline) return a.inline ? 1 : -1;
    for (let i = 0; i < 3; i += 1) {
      if (a.specificity[i] !== b.specificity[i]) return a.specificity[i] - b.specificity[i];
    }
    if (a.order !== b.order) return a.order - b.order;
    return a.index - b.index;
  }

  function collectOwnInlineDeclarations(node, out) {
    const style = safeTextField(() => node.style);
    if (!style) return;
    const push = (prop, value, important) => {
      const name = normalizeOwnPropName(prop);
      if (!name || (!TYPOGRAPHY_CASCADE_PROPS.has(name) && name !== 'all' && !name.startsWith('--'))) return;
      const parsed = splitOwnImportant(value, important);
      if (!parsed.value) return;
      out.push({
        prop: name,
        value: parsed.value,
        important: parsed.important,
        inline: true,
        specificity: [0, 0, 0],
        order: 0,
        index: out.length,
      });
    };
    try {
      if (typeof style === 'string') {
        for (const d of parseCssDeclarations(style)) push(d.prop, d.value, d.important);
      } else if (typeof style === 'object') {
        if (typeof style.cssText === 'string' && style.cssText) {
          for (const d of parseCssDeclarations(style.cssText)) push(d.prop, d.value, d.important);
        }
        for (const key of Object.keys(style)) {
          if (key === 'cssText' || key === 'length') continue;
          const val = style[key];
          if (val === null || val === undefined || typeof val === 'function') continue;
          if (typeof val === 'object') {
            if (val.value !== undefined && val.value !== null) push(key, val.value, val.important === true);
          } else {
            push(key, val, false);
          }
        }
      }
    } catch (_inlineError) {
      // Ignore unreadable inline style fragments; rule declarations still apply.
    }
  }

  const FONT_LONGHAND_TEXT_PROPS = Object.freeze([
    'font-style', 'font-weight', 'font-size', 'line-height', 'font-family',
  ]);

  const EMPTY_CUSTOM_VARS = new Map();

  function resolveDeclarationVars(text, customVars, hasCustomVars) {
    if (!hasCustomVars && !text.includes('var(') && isWellFormedCssText(text)) return text;
    return resolveVarsViaValueCore(text, customVars || EMPTY_CUSTOM_VARS);
  }

  function buildOwnLonghands(sortedDecls, rawCustom) {
    let customVars = null;
    let hasCustomVars = false;
    if (rawCustom instanceof Map && rawCustom.size > 0) {
      customVars = customPropertyEntries(rawCustom);
      hasCustomVars = customVars.size > 0;
    }
    const longhands = new Map();
    for (const d of sortedDecls) {
      if (d.prop === 'all') {
        const allValue = resolveDeclarationVars(d.value, customVars, hasCustomVars);
        if (allValue === null || allValue === undefined) continue;
        const t = allValue.trim().toLowerCase();
        if (t === 'initial' || t === 'inherit' || t === 'unset' || t === 'revert' || t === 'revert-layer') {
          for (const prop of TEXT_OWN_PROPS) longhands.set(prop, { value: t });
        }
        continue;
      }
      if (d.prop.startsWith('--')) continue;
      const resolved = resolveDeclarationVars(d.value, customVars, hasCustomVars);
      if (resolved === null || resolved === undefined) continue;
      const value = resolved.trim();
      if (!value) continue;
      let lower = value.toLowerCase();
      if (lower === 'unset' || lower === 'revert' || lower === 'revert-layer') {
        lower = TEXT_INHERITED_PROPS.has(d.prop) ? 'inherit' : 'initial';
      }
      if (lower === 'initial' || lower === 'inherit') {
        if (d.prop === 'font') {
          longhands.set('font-style', { value: lower });
          longhands.set('font-weight', { value: lower });
          longhands.set('line-height', { value: lower });
        } else if (TEXT_OWN_PROPS.has(d.prop)) {
          longhands.set(d.prop, { value: lower });
        }
        continue;
      }
      if (d.prop === 'font') {
        const expanded = expandShorthandViaValueCore(d.prop, value);
        if (!expanded) continue;
        for (let i = 0; i < FONT_LONGHAND_TEXT_PROPS.length; i += 1) {
          const lp = FONT_LONGHAND_TEXT_PROPS[i];
          if (Object.prototype.hasOwnProperty.call(expanded, lp) && expanded[lp] !== undefined) {
            longhands.set(lp, { value: expanded[lp] });
          }
        }
      } else if (TEXT_OWN_PROPS.has(d.prop)) {
        longhands.set(d.prop, { value });
      }
    }
    return longhands;
  }

  const ownDeclMemo = new WeakMap();

  const ownLonghandsCache = new Map();

  function ownDeclarationsFor(node, entry, vp) {
    if (!entry || typeof entry !== 'object') return EMPTY_OWN_DECLARATIONS;
    let byEntry = ownDeclMemo.get(entry);
    if (byEntry !== undefined) {
      const cached = byEntry.get(node);
      if (cached !== undefined) return cached;
    }
    const map = computeOwnDeclarations(node, entry, vp);
    if (byEntry === undefined) {
      byEntry = new WeakMap();
      ownDeclMemo.set(entry, byEntry);
    }
    byEntry.set(node, map);
    return map;
  }

  function computeOwnDeclarations(node, entry, vp) {
    const decls = [];
    const rules = typographyRulesFor();
    if (rules) {
      let lastMedia = null;
      let lastMediaOk = true;
      for (let i = 0; i < rules.length; i += 1) {
        const rule = rules[i];
        const media = rule.media;
        if (media !== null && media !== undefined && media !== '') {
          if (media !== lastMedia) {
            lastMedia = media;
            try {
              lastMediaOk = matchesMedia(media, vp || { width: 0, height: 0 });
            } catch (_mediaError) {
              lastMediaOk = false;
            }
          }
          if (!lastMediaOk) continue;
        }
        let m;
        try {
          m = matchSelector(rule.ast, node);
        } catch (_matchError) {
          continue;
        }
        if (!m || !m.matched) continue;
        for (let j = 0; j < rule.declarations.length; j += 1) {
          const d = rule.declarations[j];
          const prop = normalizeOwnPropName(d && d.prop);
          if (!TYPOGRAPHY_CASCADE_PROPS.has(prop) && prop !== 'all' && !(prop && prop.startsWith('--'))) continue;
          const parsed = splitOwnImportant(d.value, d.important);
          if (!parsed.value) continue;
          decls.push({
            prop,
            value: parsed.value,
            important: parsed.important,
            inline: false,
            specificity: m.specificity || [0, 0, 0],
            order: typeof rule.order === 'number' ? rule.order : 0,
            index: j,
          });
        }
      }
    }
    collectOwnInlineDeclarations(node, decls);
    const sorted = decls.sort(compareOwnDeclPriority);
    const rawCustom = safeTextField(() => entry.rawCustom);
    const customMap = rawCustom instanceof Map ? rawCustom : null;
    const cacheKey = ownLonghandsCacheKey(sorted, customMap);
    if (cacheKey !== null) {
      const cached = ownLonghandsCache.get(cacheKey);
      if (cached !== undefined) {
        requireValueCoreAdapter('resolveVars');
        return cached;
      }
    }
    const map = buildOwnLonghands(sorted, customMap);
    if (cacheKey !== null) cachedMapSet(ownLonghandsCache, cacheKey, map);
    return map;
  }

  function ownLonghandsCacheKey(sortedDecls, customMap) {
    let hasCustom = false;
    let customPart = '';
    if (customMap && customMap.size > 0) {
      hasCustom = true;
      for (const [k, v] of customMap) {
        customPart += `${typeof k}:${String(k).length}:${k}${typeof v}:${String(v).length}:${v};`;
      }
    }
    let s = hasCustom ? 'C:' : 'N:';
    for (let i = 0; i < sortedDecls.length; i += 1) {
      const d = sortedDecls[i];
      s += `${d.important ? 1 : 0}${d.inline ? 1 : 0}${d.specificity[0]},${d.specificity[1]},${d.specificity[2]}@${d.order}:${d.index}:${d.prop.length}:${d.prop}${d.value.length}:${d.value}|`;
    }
    return hasCustom ? s + '\nC' + customPart : s;
  }

  const v2TextExtrasRowCache = new WeakMap();
  const V2_TEXT_EXTRAS_INVALID = Symbol('v2-text-extras-invalid');

  function decodeV2TextExtrasRow(table, id) {
    if (!Array.isArray(table) || id === 0 || id > table.length) return null;
    const row = table[id - 1];
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    const cached = v2TextExtrasRowCache.get(row);
    if (cached !== undefined) return cached === V2_TEXT_EXTRAS_INVALID ? null : cached;
    let out = V2_TEXT_EXTRAS_INVALID;
    try {
      const fontStyle = decodeV2TextExtrasCode(row.fontStyle, V2_FONT_STYLE_BY_CODE);
      const whiteSpace = decodeV2TextExtrasCode(row.whiteSpace, V2_WHITE_SPACE_BY_CODE);
      const wordBreak = decodeV2TextExtrasCode(row.wordBreak, V2_WORD_BREAK_BY_CODE);
      const overflowWrap = decodeV2TextExtrasCode(row.overflowWrap, V2_OVERFLOW_WRAP_BY_CODE);
      if (fontStyle.ok && whiteSpace.ok && wordBreak.ok && overflowWrap.ok) {
        out = Object.freeze({
          fontStyle: fontStyle.value,
          whiteSpace: whiteSpace.value,
          wordBreak: wordBreak.value,
          overflowWrap: overflowWrap.value,
        });
      }
    } catch (_v2RowError) {
      rethrowKernelFailure(_v2RowError);
      out = V2_TEXT_EXTRAS_INVALID;
    }
    v2TextExtrasRowCache.set(row, out);
    return out === V2_TEXT_EXTRAS_INVALID ? null : out;
  }

  // M184: decode the resolver's StyleRecord v2 textExtras row (word 117) for
  // an element or pseudo-element. Returns the four typography keywords carried
  // by the row only when the row is present and decodes; word 0 (row absent)
  // or an undecodable row returns null so callers keep the BoxExtras fallback.
  function v2TextExtrasFieldsFor(node, pseudoElement) {
    if (!hasResolver || typeof resolver.getStyleRecordV2 !== 'function') return null;
    if (!node || typeof node !== 'object') return null;
    let words = null;
    try {
      words = resolver.getStyleRecordV2(node, pseudoElement === undefined ? null : pseudoElement);
    } catch (_v2WordsError) {
      rethrowKernelFailure(_v2WordsError);
      words = null;
    }
    if (!words || typeof words.length !== 'number' || words.length < STYLE_RECORD_V2_STRIDE_WORDS) return null;
    if (typeof resolver.getStyleRecordV2SideTables !== 'function') return null;
    let tables = null;
    try {
      tables = resolver.getStyleRecordV2SideTables();
    } catch (_v2TablesError) {
      rethrowKernelFailure(_v2TablesError);
      tables = null;
    }
    if (!tables || typeof tables !== 'object') return null;
    const id = words[SIDE_TABLE_REF_WORD.textExtras] >>> 0;
    return decodeV2TextExtrasRow(tables.textExtras, id);
  }

  function inheritedFontStyleFor(node, vp) {
    if (typeof resolver._lookupSideEntry !== 'function' || typeof resolver.resolveNode !== 'function') return undefined;
    let current = safeTextField(() => node.parentNode);
    let guard = 0;
    while (current && typeof current === 'object' && guard < 256) {
      guard += 1;
      try {
        resolver.resolveNode(current, vp ? { viewport: vp } : undefined);
        // M184: an ancestor's v2 textExtras row owns fontStyle when present and
        // decodable; M240: the resolver computed box side channel is the
        // absent/undecodable-row fallback (legacy getBoxExtras is no longer read).
        const v2Text = v2TextExtrasFieldsFor(current);
        const entry = resolver._lookupSideEntry(current);
        let raw;
        if (v2Text !== null) {
          if (v2Text.fontStyle !== null) raw = v2Text.fontStyle;
        } else {
          const cb = entry && entry.computedBox && entry.computedBox.relevant !== false ? entry.computedBox : null;
          raw = cb && cb.fontStyle !== undefined ? cb.fontStyle : undefined;
        }
        if (raw === undefined && entry && entry.effective) raw = sideEffectiveGet(entry.effective, 'font-style');
        const kw = normalizeFontStyleKeyword(raw);
        if (kw !== undefined) return kw;
      } catch (ancestorError) {
        if (ancestorError instanceof ValueCoreAdapterError) throw ancestorError;
        rethrowKernelFailure(ancestorError);
        return undefined;
      }
      current = safeTextField(() => current.parentNode);
    }
    return undefined;
  }

  // SCX1 computed-extras row (M112): the StyleRecord v2 has no `word-spacing`
  // slot, so a kernel-mode resolver exposes computed word-spacing only on its
  // SCX1 row (`getComputedExtraStyle`). Kind 0 is normal/unset (no
  // declaration), kind 1 is a px value, kind 2 is the percentage number.
  // Flag bit 6 (`wordSpacingDeclared`, M441) marks an own declaration on the
  // node: the kernel folded it against THIS node's font-size, so the row is
  // the node's own computed value. Inherited em/% declarations are re-folded
  // against each descendant's font-size without the bit, so the adapter walks
  // back to the nearest declaring ancestor (same kind and same value, or the
  // same value/font-size ratio for recomputed em lengths) and resolves the
  // declaration against that ancestor's font-size.
  function scxWordSpacingRow(node, viewport) {
    if (!hasResolver || typeof resolver.getComputedExtraStyle !== 'function') return null;
    if (!node || typeof node !== 'object') return null;
    const accessor = callResolverAccessor('getComputedExtraStyle', node, viewport);
    if (!accessor.present) return null;
    const row = accessor.value;
    if (!row || typeof row !== 'object') return null;
    let kind;
    let value;
    let declared;
    try {
      kind = row.wordSpacingKind;
      value = row.wordSpacingValue;
      declared = row.wordSpacingDeclared === true;
    } catch (_scxReadError) {
      rethrowKernelFailure(_scxReadError);
      return null;
    }
    if (kind !== 1 && kind !== 2) return null;
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return null;
    return { kind, value: numeric, declared };
  }

  function v2FontSizeForNode(node) {
    if (!hasResolver || typeof resolver.getStyleRecordV2 !== 'function') return undefined;
    if (!node || typeof node !== 'object') return undefined;
    let row = null;
    try {
      row = resolver.getStyleRecordV2(node, null);
    } catch (_scxFontSizeError) {
      rethrowKernelFailure(_scxFontSizeError);
      row = null;
    }
    return row ? v2FontSizeOfRow(row) : undefined;
  }

  // Inline `word-spacing` is always the node's own declaration, but a
  // resolver that predates the SCX1 declared bit re-folds an inherited em/%
  // factor against the child font-size, so an own re-declaration and an
  // inherited value can produce the same row. Resolve a visible inline
  // declaration against this node's own
  // font-size instead of letting the ancestor walk replace it.
  function inlineOwnWordSpacing(node) {
    const style = safeTextField(() => node && node.style);
    if (!style || typeof style !== 'object') return undefined;
    let raw;
    try {
      raw = typeof style.getPropertyValue === 'function' ? style.getPropertyValue('word-spacing') : undefined;
    } catch (_inlineWordSpacingError) {
      raw = undefined;
    }
    if (raw === undefined || raw === null || raw === '') {
      raw = safeTextField(() => style.wordSpacing);
    }
    if (typeof raw !== 'string') return undefined;
    const value = raw.trim();
    return value ? value : undefined;
  }

  function ownRowWordSpacingPx(row, fs) {
    if (row === null) return undefined;
    if (row.kind === 1) return row.value;
    return fs !== undefined && Number.isFinite(fs) && fs >= 0 ? (row.value / 100) * fs : undefined;
  }

  function computedExtraWordSpacingFor(node, viewport, fontSize) {
    const inline = inlineOwnWordSpacing(node);
    if (inline !== undefined) {
      const low = inline.toLowerCase();
      if (low === 'normal' || low === 'initial') return 0;
      if (low !== 'inherit' && low !== 'unset') {
        if (low.endsWith('%')) {
          const pct = Number(low.slice(0, -1));
          if (Number.isFinite(pct) && fontSize !== undefined && Number.isFinite(fontSize) && fontSize >= 0) {
            return (pct / 100) * fontSize;
          }
        } else {
          const px = spacingLengthToPx(inline, fontSize, rootFontSizeOf(node, viewport));
          if (px !== undefined) return px;
        }
        // Unresolvable inline value (calc()/min()/...): the node's own SCX1
        // row is its computed result; never replace it with an ancestor's.
        return ownRowWordSpacingPx(scxWordSpacingRow(node, viewport), fontSize);
      }
    }
    let current = node;
    let currentRow = scxWordSpacingRow(current, viewport);
    if (currentRow === null) return undefined;
    // SCX1 bit 6 (`wordSpacingDeclared`) marks an own `word-spacing`
    // declaration: the kernel folded it against THIS node's font-size, so
    // the row is already the node's own computed value — never replace it
    // with an ancestor's px.
    if (currentRow.declared) return ownRowWordSpacingPx(currentRow, fontSize);
    let currentFs = fontSize;
    const seen = new Set();
    for (let guard = 0; guard < 256; guard += 1) {
      if (seen.has(current)) break;
      seen.add(current);
      const parent = safeTextField(() => current.parentNode);
      if (!parent || typeof parent !== 'object') break;
      const parentRow = scxWordSpacingRow(parent, viewport);
      if (parentRow === null || parentRow.kind !== currentRow.kind) break;
      const parentFs = v2FontSizeForNode(parent);
      if (parentRow.declared) {
        // The nearest declaring ancestor's row is its own computed value:
        // stop there and inherit exactly that px.
        current = parent;
        currentRow = parentRow;
        currentFs = parentFs;
        break;
      }
      if (currentRow.kind === 2) {
        if (parentRow.value !== currentRow.value) break;
      } else {
        const sameValue = parentRow.value === currentRow.value;
        const sameRatio = currentFs !== undefined && parentFs !== undefined
          && currentFs > 0 && parentFs > 0
          && Math.abs(parentRow.value / parentFs - currentRow.value / currentFs) <= 1e-6;
        if (!sameValue && !sameRatio) break;
      }
      current = parent;
      currentRow = parentRow;
      currentFs = parentFs;
    }
    if (currentRow.kind === 1) return currentRow.value;
    return currentFs !== undefined && Number.isFinite(currentFs) && currentFs >= 0
      ? (currentRow.value / 100) * currentFs
      : undefined;
  }

  function lookupEntryForWalk(walkVp, ancestorNode) {
    if (typeof resolver._lookupSideEntry !== 'function') return null;
    let ancestorEntry = safeTextField(() => resolver._lookupSideEntry(ancestorNode)) || null;
    if (!ancestorEntry && typeof resolver.resolveNode === 'function') {
      try {
        resolver.resolveNode(ancestorNode, walkVp ? { viewport: walkVp } : undefined);
        ancestorEntry = safeTextField(() => resolver._lookupSideEntry(ancestorNode)) || null;
      } catch (_ancestorResolveError) {
        rethrowKernelFailure(_ancestorResolveError);
        ancestorEntry = null;
      }
    }
    return ancestorEntry;
  }

  function walkAncestorsFor(walk, visit, visitArg) {
    const parentEntry = walk.parentEntry;
    if (!parentEntry) return undefined;
    const startNode = parentEntry.node || walk.targetNode.parentNode;
    let current = safeTextField(() => startNode);
    let guard = 0;
    while (current && typeof current === 'object' && guard < 256) {
      guard += 1;
      const ancestorEntry = current === startNode ? parentEntry : lookupEntryForWalk(walk.vp, current);
      if (!ancestorEntry) return undefined;
      const ownDecls = ancestorEntry === parentEntry && current === startNode
        ? walk.parentOwn
        : ownDeclarationsFor(current, ancestorEntry, walk.vp);
      const result = visit(walk, ancestorEntry, ownDecls, visitArg);
      if (result !== undefined) return result;
      current = safeTextField(() => current.parentNode);
    }
    return undefined;
  }

  function slotOrUndefined(ancestorEntry) {
    const words = v2RowWords(entryV2Row(ancestorEntry));
    if (!words) return undefined;
    const value = readV2F32Word(words, STYLE_V2_PAINT_WORD.LETTER_SPACING);
    return Number.isFinite(value) ? value : undefined;
  }

  function ancestorFontSizeOf(ancestorEntry, rootFontSize) {
    return fontSizeToPx(safeTextField(() => ancestorEntry.fontSize), undefined, rootFontSize);
  }

  function visitSpacingDecl(walk, ancestorEntry, ownDecls, prop) {
    const decl = ownDecls.get(prop);
    if (!decl || !decl.value) return undefined;
    const value = decl.value.trim().toLowerCase();
    if (value !== 'inherit' && value !== 'initial' && value !== 'normal') {
      const fs = ancestorFontSizeOf(ancestorEntry, walk.rootFontSize);
      if (value.endsWith('%')) {
        const pct = Number(value.slice(0, -1));
        return Number.isFinite(pct) && fs !== undefined ? (pct / 100) * fs : undefined;
      }
      const resolved = spacingLengthToPx(decl.value, fs, walk.rootFontSize);
      if (resolved !== undefined) return resolved;
      if (prop === 'letter-spacing') {
        const slot = slotOrUndefined(ancestorEntry);
        return slot !== undefined ? slot : UNRESOLVED_SPACING;
      }
      return UNRESOLVED_SPACING;
    }
    if (value === 'inherit') return undefined;
    return 0;
  }

  function inheritedLetterSpacingPxFor(walk) {
    if (!walk.parentEntry) return undefined;
    const walked = walkAncestorsFor(walk, visitSpacingDecl, 'letter-spacing');
    if (walked === UNRESOLVED_SPACING || walked === undefined) {
      const slot = slotOrUndefined(walk.parentEntry);
      return slot !== undefined ? slot : undefined;
    }
    return walked;
  }

  function inheritedWordSpacingPxFor(walk) {
    if (!walk.parentEntry) return undefined;
    const walked = walkAncestorsFor(walk, visitSpacingDecl, 'word-spacing');
    return walked === UNRESOLVED_SPACING ? undefined : walked;
  }

  function lineHeightSlotOf(ancestorEntry) {
    const row = entryV2Row(ancestorEntry);
    const px = v2LineHeightPxOfRow(row, v2FontSizeOfRow(row));
    return px !== undefined && px >= 0 ? px : undefined;
  }

  function visitLineHeightDecl(walk, ancestorEntry, ownDecls, childFs) {
    const decl = ownDecls.get('line-height');
    if (!decl || !decl.value) return undefined;
    const raw = decl.value.trim().toLowerCase();
    if (raw === 'inherit') return undefined;
    if (raw === 'initial' || raw === 'normal') {
      const fs = ancestorFontSizeOf(ancestorEntry, walk.rootFontSize);
      if (fs === undefined) return UNRESOLVED_SPACING;
      return fs * 1.2;
    }
    if (CSS_UNITLESS_NUMBER_RE.test(raw)) {
      const factor = Number(raw);
      if (!Number.isFinite(factor) || factor < 0 || childFs === undefined) return UNRESOLVED_SPACING;
      return factor * childFs;
    }
    const fs = ancestorFontSizeOf(ancestorEntry, walk.rootFontSize);
    if (raw.endsWith('%')) {
      const pct = Number(raw.slice(0, -1));
      if (!Number.isFinite(pct) || pct < 0 || fs === undefined) return UNRESOLVED_SPACING;
      return (pct / 100) * fs;
    }
    const px = lineHeightToPx(decl.value, fs, walk.rootFontSize);
    if (px !== undefined && px >= 0) return px;
    const slot = lineHeightSlotOf(ancestorEntry);
    return slot !== undefined ? slot : UNRESOLVED_SPACING;
  }

  function inheritedLineHeightPxFor(walk, childFs) {
    const parentEntry = walk.parentEntry;
    if (!parentEntry) return undefined;
    const walked = walkAncestorsFor(walk, visitLineHeightDecl, childFs);
    if (walked === UNRESOLVED_SPACING) return lineHeightSlotOf(parentEntry);
    if (walked !== undefined) return walked;
    const rawEff = parentEntry.effective ? sideEffectiveGet(parentEntry.effective, 'line-height') : undefined;
    if (typeof rawEff === 'string' && CSS_UNITLESS_NUMBER_RE.test(rawEff.trim())) {
      const factor = Number(rawEff.trim());
      if (Number.isFinite(factor) && factor >= 0 && childFs !== undefined) return factor * childFs;
    }
    return lineHeightSlotOf(parentEntry);
  }

  function inheritedPropFromParent(walk, prop) {
    const parentEntry = walk.parentEntry;
    return Boolean(
      !walk.own.has(prop)
      && parentEntry
      && parentEntry.effective
      && sideEffectiveGet(parentEntry.effective, prop) !== undefined
      && sideEffectiveGet(parentEntry.effective, prop) === sideEffectiveGet(walk.entry && walk.entry.effective, prop)
    );
  }

  function applyOwnLengthFor(walk, out, prop, targetKey) {
    if (out[targetKey] !== undefined) return;
    const decl = walk.own.get(prop);
    if (!decl) return;
    const v = decl.value;
    const fontSize = walk.fontSize;
    const rootFontSize = walk.rootFontSize;
    const low = v.trim().toLowerCase();
    if (low === 'inherit') {
      const inherited = prop === 'letter-spacing'
        ? inheritedLetterSpacingPxFor(walk)
        : prop === 'word-spacing'
          ? inheritedWordSpacingPxFor(walk)
          : inheritedLineHeightPxFor(walk, fontSize);
      if (inherited !== undefined) out[targetKey] = inherited;
      else if (walk.parentEntry) {
        const parentRow = entryV2Row(walk.parentEntry);
        const words = v2RowWords(parentRow);
        if (words) {
          if (prop === 'line-height') {
            const px = v2LineHeightPxOfRow(parentRow, v2FontSizeOfRow(parentRow));
            if (px !== undefined) out[targetKey] = px;
          } else {
            const value = readV2F32Word(words, STYLE_V2_PAINT_WORD.LETTER_SPACING);
            if (Number.isFinite(value)) out[targetKey] = value;
          }
        }
      }
      return;
    }
    if (low === 'initial') {
      out[targetKey] = targetKey === 'lineHeightPx' && fontSize !== undefined ? fontSize * 1.2 : 0;
      return;
    }
    if (low === 'normal' && (prop === 'letter-spacing' || prop === 'word-spacing')) {
      out[targetKey] = 0;
      return;
    }
    if (prop === 'line-height') {
      if (low.endsWith('%')) {
        const pct = Number(low.slice(0, -1));
        if (Number.isFinite(pct) && pct >= 0 && fontSize !== undefined) {
          out.lineHeightPx = (pct / 100) * fontSize;
        }
        return;
      }
      const converted = lineHeightToPx(v, fontSize !== undefined ? fontSize : walk.lhPctBase, rootFontSize);
      if (converted !== undefined) out[targetKey] = converted;
      return;
    }
    const t = low;
    let converted;
    if (t.endsWith('%')) {
      const pct = Number(t.slice(0, -1));
      const base = fontSize !== undefined ? fontSize : walk.lsPctBase;
      converted = Number.isFinite(pct) && base !== undefined ? (pct / 100) * base : undefined;
    } else {
      converted = spacingLengthToPx(v, fontSize, rootFontSize);
    }
    if (converted !== undefined) out[targetKey] = converted;
  }

  function v2RowTextAlignKeyword(words) {
    return words ? V2_ROW_TEXT_ALIGN_BY_CODE.get(words[STYLE_V2_WORD.TEXT_ALIGN] >>> 0) : undefined;
  }
  function v2RowWhiteSpaceKeyword(words) {
    return words ? V2_ROW_WHITE_SPACE_BY_CODE.get(words[STYLE_V2_WORD.WHITE_SPACE] >>> 0) : undefined;
  }
  function v2RowFontWeightValue(words) {
    if (!words) return undefined;
    const weight = readV2F32Word(words, STYLE_V2_PAINT_WORD.FONT_WEIGHT);
    return Number.isFinite(weight) && weight > 0 ? Math.min(weight, 1000) : undefined;
  }

  function applyOwnKeywordFor(walk, out, record, prop, targetKey, normalizer, rowKeywordOf) {
    if (out[targetKey] !== undefined) return;
    const decl = walk.own.get(prop);
    if (!decl) return;
    const low = decl.value.trim().toLowerCase();
    if (low === 'inherit') {
      if (targetKey === 'whiteSpace' && walk.parentEntry) {
        const parentWs = normalizeWhiteSpaceKeyword(walk.parentEntry.whiteSpace);
        if (parentWs !== undefined) out.whiteSpace = parentWs;
      }
      return;
    }
    if (low === 'initial') {
      if (TEXT_STYLE_INITIAL_VALUES[targetKey] !== undefined) out[targetKey] = TEXT_STYLE_INITIAL_VALUES[targetKey];
      return;
    }
    const value = normalizer(decl.value);
    if (value !== undefined) out[targetKey] = value;
    else if (rowKeywordOf !== undefined) {
      const kw = rowKeywordOf(v2RowWords(record));
      if (kw !== undefined) out[targetKey] = kw;
    }
  }

  function textStyleFor(node, viewport, validation) {
    if (!hasResolver || !node || typeof node !== 'object') return undefined;
    try {
      const vp = resolveViewport(viewport);
      // M184: synthetic pseudo layout nodes (`{ pseudoOf, pseudo }`) resolve
      // through resolvePseudo / `_lookupSideEntry(origin, pseudo)` so the
      // pseudo's own StyleRecord, side entry and v2 rows drive the snapshot.
      const pseudoLayout = isPseudoLayoutNode(node);
      const targetNode = pseudoLayout ? node.pseudoOf : node;
      const pseudoElement = pseudoLayout ? (normalizePseudoName(node.pseudo) || node.pseudo) : null;
      let record = null;
      if (pseudoElement !== null) {
        if (typeof resolver.resolvePseudo === 'function') {
          try {
            record = resolver.resolvePseudo(targetNode, pseudoElement, vp ? { viewport: vp } : undefined);
          } catch (_pseudoResolveError) {
            rethrowKernelFailure(_pseudoResolveError);
            record = null;
          }
        }
      } else if (typeof resolver.resolveNode === 'function') {
        try {
          record = resolver.resolveNode(targetNode, vp ? { viewport: vp } : undefined);
        } catch (_resolveError) {
          rethrowKernelFailure(_resolveError);
          record = null;
        }
      }
      let entry = null;
      if (typeof resolver._lookupSideEntry === 'function') {
        entry = safeTextField(() => (pseudoElement !== null
          ? resolver._lookupSideEntry(targetNode, pseudoElement)
          : resolver._lookupSideEntry(targetNode))) || null;
      }
      let accessorPresent = false;
      let accessorValue;
      const textStyleAccessorFn = pseudoLayout ? null : resolver.getTextStyle;
      if (typeof textStyleAccessorFn === 'function') {
        accessorPresent = true;
        try {
          accessorValue = vp
            ? textStyleAccessorFn.call(resolver, targetNode, { viewport: vp })
            : textStyleAccessorFn.call(resolver, targetNode);
        } catch (_accessorError) {
          rethrowKernelFailure(_accessorError);
          accessorValue = undefined;
        }
      }
      const accessorRaw = accessorPresent && accessorValue && typeof accessorValue === 'object'
        ? accessorValue
        : null;
      const rootFontSize = rootFontSizeOf(targetNode, viewport);
      // Own cascade declarations (rules / inline / font shorthand) win
      // over slot echoes and are resolved against THIS element's own
      // font-size (or inherited font-size as the CSS percentage base).
      const isElement = !pseudoLayout && (() => {
        const nt = safeTextField(() => targetNode.nodeType);
        if (typeof nt === 'number') return nt === 1;
        return Boolean(safeTextField(() => targetNode.tagName) || safeTextField(() => targetNode._tagLower));
      })();
      const own = entry && isElement ? ownDeclarationsFor(targetNode, entry, vp) : EMPTY_OWN_DECLARATIONS;
      const parentEntry = pseudoLayout || typeof resolver._lookupSideEntry !== 'function'
        ? null
        : (() => {
          const parent = safeTextField(() => targetNode.parentNode);
          if (!parent || typeof parent !== 'object') return null;
          let pe = safeTextField(() => resolver._lookupSideEntry(parent)) || null;
          if (!pe && typeof resolver.resolveNode === 'function') {
            try {
              resolver.resolveNode(parent, vp ? { viewport: vp } : undefined);
              pe = safeTextField(() => resolver._lookupSideEntry(parent)) || null;
            } catch (_parentResolveError) {
              rethrowKernelFailure(_parentResolveError);
              pe = null;
            }
          }
          return pe;
        })();
      const effective = entry && entry.effective && typeof entry.effective.get === 'function'
        ? entry.effective
        : (!entry ? sideEffectiveFor(targetNode, viewport, validation) : null);
      const parentFontSize = parentEntry
        ? fontSizeToPx(safeTextField(() => parentEntry.fontSize), undefined, rootFontSize)
        : undefined;
      // M1375: fontSize is a px number end-to-end. The purpose-built
      // `getTextStyle` accessor wins per field, then the computed
      // StyleRecord FONT_SIZE slot, the side entry's computed fontSize
      // (numeric or CSS string), the raw effective `font-size`
      // declaration, and finally the inherited parent font-size. CSS
      // strings (`"20px"`, `"1.25rem"`, `"1.5em"`, `"150%"`) normalize
      // to px before being emitted or used as the em/% base; explicit
      // `0` survives (never `||`-defaulted to 16); invalid values are
      // omitted so consumers' 16px default applies only when font-size
      // is genuinely absent.
      const v2Record = v2RecordOf(targetNode, pseudoElement, record);
      let fontSize;
      if (accessorRaw) {
        fontSize = fontSizeToPx(rawField(accessorRaw, 'fontSize', 'font-size'), parentFontSize, rootFontSize);
      }
      if (fontSize === undefined) fontSize = fontSizeOfRecord(v2Record);
      if (fontSize === undefined && entry) {
        fontSize = fontSizeToPx(safeTextField(() => entry.fontSize), parentFontSize, rootFontSize);
      }
      if (fontSize === undefined && effective) {
        fontSize = fontSizeToPx(sideEffectiveGet(effective, 'font-size'), parentFontSize, rootFontSize);
      }
      if (fontSize === undefined && parentEntry) fontSize = parentFontSize;
      const out = {};
      if (fontSize !== undefined) out.fontSize = fontSize;
      if (accessorRaw) {
        textStyleFieldsFromRaw(accessorRaw, fontSize, rootFontSize, out);
      }
      const lhPctBase = fontSize !== undefined ? fontSize : parentFontSize;
      const lsPctBase = parentFontSize !== undefined ? parentFontSize : fontSize;

      const parentOwn = parentEntry && parentEntry.node
        ? ownDeclarationsFor(parentEntry.node, parentEntry, vp)
        : EMPTY_OWN_DECLARATIONS;
      const walk = {
        vp,
        targetNode,
        entry,
        own,
        parentEntry,
        parentOwn,
        rootFontSize,
        fontSize,
        lhPctBase,
        lsPctBase,
      };
      applyOwnLengthFor(walk, out, 'letter-spacing', 'letterSpacing');
      applyOwnLengthFor(walk, out, 'word-spacing', 'wordSpacing');
      applyOwnLengthFor(walk, out, 'line-height', 'lineHeightPx');

      applyOwnKeywordFor(walk, out, record, 'text-align', 'textAlign', normalizeTextAlignKeyword, v2RowTextAlignKeyword);
      applyOwnKeywordFor(walk, out, record, 'white-space', 'whiteSpace', normalizeWhiteSpaceKeyword, v2RowWhiteSpaceKeyword);
      applyOwnKeywordFor(walk, out, record, 'word-break', 'wordBreak', normalizeWordBreakKeyword, undefined);
      applyOwnKeywordFor(walk, out, record, 'overflow-wrap', 'overflowWrap', normalizeOverflowWrapKeyword, undefined);
      applyOwnKeywordFor(walk, out, record, 'font-weight', 'fontWeight', normalizeFontWeightValue, v2RowFontWeightValue);
      applyOwnKeywordFor(walk, out, record, 'font-style', 'fontStyle', normalizeFontStyleKeyword, undefined);

      const inheritedFromParent = (prop) => inheritedPropFromParent(walk, prop);

      if (effective) {
        if (out.wordSpacing === undefined && !own.has('word-spacing')) {
          if (isElement) {
            const inherited = inheritedWordSpacingPxFor(walk);
            if (inherited !== undefined) {
              out.wordSpacing = inherited;
            } else {
              // No declaring ancestor answered (hand-built entries with no
              // parent chain): `effective` then carries this node's own
              // value — unless it is an inherited copy identical to the
              // parent's raw string, which the walk above already handled.
              const rawWs = sideEffectiveGet(effective, 'word-spacing');
              const parentRaw = parentEntry && parentEntry.effective
                ? sideEffectiveGet(parentEntry.effective, 'word-spacing')
                : undefined;
              if (!(parentRaw !== undefined && parentRaw === rawWs)) {
                const value = spacingLengthToPx(rawWs, fontSize, rootFontSize);
                if (value !== undefined) out.wordSpacing = value;
              }
            }
          } else {
            const rawWs = sideEffectiveGet(effective, 'word-spacing');
            const wsBase = parentFontSize !== undefined ? parentFontSize : fontSize;
            const value = spacingLengthToPx(rawWs, wsBase, rootFontSize);
            if (value !== undefined) out.wordSpacing = value;
          }
        }
        if (isElement && out.letterSpacing === undefined) {
          const value = inheritedFromParent('letter-spacing')
            ? inheritedLetterSpacingPxFor(walk)
            : spacingLengthToPx(sideEffectiveGet(effective, 'letter-spacing'), fontSize, rootFontSize);
          if (value !== undefined) out.letterSpacing = value;
        }
        if (isElement && out.lineHeightPx === undefined) {
          const value = inheritedFromParent('line-height')
            ? inheritedLineHeightPxFor(walk, fontSize)
            : lineHeightToPx(sideEffectiveGet(effective, 'line-height'), fontSize, rootFontSize);
          if (value !== undefined) out.lineHeightPx = value;
        }
        if (out.textAlign === undefined) {
          const value = normalizeTextAlignKeyword(sideEffectiveGet(effective, 'text-align'));
          if (value !== undefined) out.textAlign = value;
        }
        if (out.whiteSpace === undefined) {
          const value = normalizeWhiteSpaceKeyword(sideEffectiveGet(effective, 'white-space'));
          if (value !== undefined) out.whiteSpace = value;
        }
        if (out.wordBreak === undefined) {
          const value = normalizeWordBreakKeyword(sideEffectiveGet(effective, 'word-break'));
          if (value !== undefined) out.wordBreak = value;
        }
        if (out.overflowWrap === undefined) {
          const value = normalizeOverflowWrapKeyword(sideEffectiveGet(effective, 'overflow-wrap'));
          if (value !== undefined) out.overflowWrap = value;
        }
        if (out.fontWeight === undefined) {
          const value = normalizeFontWeightValue(sideEffectiveGet(effective, 'font-weight'));
          if (value !== undefined) out.fontWeight = value;
        }
        if (out.fontStyle === undefined) {
          const value = normalizeFontStyleKeyword(sideEffectiveGet(effective, 'font-style'));
          if (value !== undefined) out.fontStyle = value;
        }
      }

      // M184: the StyleRecord v2 textExtras row (word 117) carries the lossless
      // typography keywords (fontStyle / whiteSpace incl. break-spaces /
      // wordBreak / overflowWrap). A present+decoded row fills the remaining
      // fields and owns them: the computed box side channel is only consulted
      // when the row is absent (word 0) or undecodable (M240).
      const v2Text = v2TextExtrasFieldsFor(targetNode, pseudoElement === null ? undefined : pseudoElement);
      if (v2Text) {
        if (out.fontStyle === undefined && v2Text.fontStyle !== null) out.fontStyle = v2Text.fontStyle;
        if (out.whiteSpace === undefined && v2Text.whiteSpace !== null) out.whiteSpace = v2Text.whiteSpace;
        if (out.wordBreak === undefined && v2Text.wordBreak !== null) out.wordBreak = v2Text.wordBreak;
        if (out.overflowWrap === undefined && v2Text.overflowWrap !== null) out.overflowWrap = v2Text.overflowWrap;
      }

      // Computed StyleRecord slots and entry-level computed fields fill
      // every field not already resolved above. Inherited letter-spacing
      // lengths arrive in computed px here (never re-scaled).
      if (entry) {
        if (out.fontWeight === undefined) {
          const w = normalizeFontWeightValue(entry.fontWeight);
          if (w !== undefined) out.fontWeight = w;
        }
        if (out.whiteSpace === undefined) {
          const ws = normalizeWhiteSpaceKeyword(entry.whiteSpace);
          if (ws !== undefined) out.whiteSpace = ws;
        }
        if (out.wordBreak === undefined) {
          const wb = normalizeWordBreakKeyword(entry.wordBreak);
          if (wb !== undefined) out.wordBreak = wb;
        }
        if (out.overflowWrap === undefined) {
          const ow = normalizeOverflowWrapKeyword(entry.overflowWrap);
          if (ow !== undefined) out.overflowWrap = ow;
        }
      }
      if (!isElement && parentEntry && parentEntry.node && parentEntry.node !== targetNode) {
        const fromParent = textStyleFor(parentEntry.node, vp);
        if (fromParent && typeof fromParent === 'object') {
          for (const [key, value] of Object.entries(fromParent)) {
            if (out[key] === undefined) out[key] = value;
          }
        }
      }
      if (v2Record) {
        textStyleFieldsFromRecord(v2Record, out, true);
      }

      // Side channels without StyleRecord slots: M240 reads the resolver
      // computed box side channel (fontStyle and keyword strings including
      // break-spaces); M184: only a fallback when the v2 textExtras row is
      // absent/undecodable.
      const computedBox = v2Text === null && entry && entry.computedBox && entry.computedBox.relevant !== false
        ? entry.computedBox
        : null;
      if (out.fontStyle === undefined && computedBox) {
        const value = normalizeFontStyleKeyword(safeTextField(() => computedBox.fontStyle));
        if (value !== undefined) out.fontStyle = value;
      }
      if (out.fontStyle === undefined && !isElement && !parentEntry) {
        const inheritedStyle = inheritedFontStyleFor(targetNode, vp);
        if (inheritedStyle !== undefined) out.fontStyle = inheritedStyle;
      }
      if (computedBox) {
        if (out.whiteSpace === undefined) {
          const value = normalizeWhiteSpaceKeyword(safeTextField(() => computedBox.whiteSpace));
          if (value !== undefined) out.whiteSpace = value;
        }
        if (out.wordBreak === undefined) {
          const value = normalizeWordBreakKeyword(safeTextField(() => computedBox.wordBreak));
          if (value !== undefined) out.wordBreak = value;
        }
        if (out.overflowWrap === undefined) {
          const value = normalizeOverflowWrapKeyword(safeTextField(() => computedBox.overflowWrap));
          if (value !== undefined) out.overflowWrap = value;
        }
      }
      if (out.lineHeightPx !== undefined) {
        // `lineHeight` is read by air-layout's snapshot, air-runtime's
        // layoutOptionsFor and air-font's font engine. Keep it strictly px
        // (`lineHeightPx` is the strict-px M514 alias) — never emit a bare
        // multiplier where a px line box is expected.
        out.lineHeight = out.lineHeightPx;
      }
      if (isElement && out.wordSpacing === undefined && !own.has('word-spacing') && parentEntry) {
        const inherited = inheritedWordSpacingPxFor(walk);
        if (inherited !== undefined) out.wordSpacing = inherited;
      }
      // Kernel-mode resolvers expose the computed word-spacing only on their
      // SCX1 computed-extras row (the StyleRecord v2 has no word-spacing slot
      // and there is no side entry). Read that carrier instead of dropping
      // the declaration; explicit own declarations above still win.
      if (out.wordSpacing === undefined && !own.has('word-spacing')) {
        const scxWordSpacing = computedExtraWordSpacingFor(node, viewport, fontSize);
        if (scxWordSpacing !== undefined) out.wordSpacing = scxWordSpacing;
      }
      return Object.keys(out).length > 0 ? out : undefined;
    } catch (textStyleError) {
      if (textStyleError instanceof ValueCoreAdapterError) throw textStyleError;
      rethrowKernelFailure(textStyleError);
      return undefined;
    }
  }

  const hooks = {
    getGridStyle(node, viewport, validation) {
      if (!node || typeof node !== 'object') return null;
      const vp = resolveViewport(viewport);
      let structured = loadStructured(node, vp, validation);
      if (!structured) structured = gridAlignmentFallback(node);
      if (!structured) return null;
      const cached = gridCache.get(structured);
      if (cached !== undefined) return cached;
      // Only calc() tracks read the lazy calc context; skip the closure and
      // adapter lookup for the common plain length/fr track record.
      const adapted = structuredHasCalcTrack(structured)
        ? adaptGridStyleRecord(structured, { getCalcContext: () => calcContextForNode(node, vp, validation) })
        : adaptGridStyleRecord(structured);
      gridCache.set(structured, adapted);
      return adapted;
    },
    getRootFontSize(node, viewport, validation) {
      if (!hasResolver) return undefined;
      try {
        if (typeof resolver.getRootFontSize !== 'function') return undefined;
        const value = Number(resolver.getRootFontSize(node, { viewport: resolveViewport(viewport) }));
        return Number.isFinite(value) && value > 0 ? value : undefined;
      } catch (_rootFontError) {
        rethrowKernelFailure(_rootFontError);
        return undefined;
      }
    },
    getFlexBasis(node, viewport, validation) {
      if (!hasResolver) return undefined;
      try {
        if (typeof resolver.getFlexBasis !== 'function') return undefined;
        return resolver.getFlexBasis(node, { viewport: resolveViewport(viewport) });
      } catch (_flexBasisError) {
        rethrowKernelFailure(_flexBasisError);
        return undefined;
      }
    },
  };
  if (hasResolver && typeof resolver.getMarginAuto === 'function') {
    hooks.getMarginAuto = marginAutoFor;
  }
  if (hasResolver && typeof resolver.resolvePseudo === 'function') {
    hooks.getPseudoStyle = pseudoStyleFor;
  }
  if (hasResolver && typeof resolver.getStyleRecordV2 === 'function') {
    hooks.getStyleRecordV2 = (node, pseudoElement) => {
      try {
        return resolver.getStyleRecordV2(node, pseudoElement === undefined ? null : pseudoElement);
      } catch (_styleRecordV2Error) {
        rethrowKernelFailure(_styleRecordV2Error);
        return null;
      }
    };
  }
  if (hasResolver && typeof resolver.getStyleRecordV2SideTables === 'function') {
    hooks.getStyleRecordV2SideTables = () => {
      try {
        return resolver.getStyleRecordV2SideTables();
      } catch (_styleRecordV2TablesError) {
        rethrowKernelFailure(_styleRecordV2TablesError);
        return null;
      }
    };
  }
  if (hasResolver && typeof resolver.getPseudoContent === 'function') {
    hooks.getPseudoContent = pseudoContentFor;
  }
  // M790: text-overflow. Only expose the hook when the resolver can actually
  // answer (explicit accessor or a side-entry lookup yielding `effective`
  // records), keeping legacy hook shapes unchanged otherwise.
  if (hasResolver && (typeof resolver.getTextOverflow === 'function' || typeof resolver._lookupSideEntry === 'function')) {
    hooks.getTextOverflow = textOverflowFor;
  }
  // M870: table style. Same gating as text-overflow: only expose the hook
  // when the resolver can actually answer, keeping legacy hook shapes
  // unchanged otherwise.
  if (hasResolver && (typeof resolver.getTableStyle === 'function' || typeof resolver._lookupSideEntry === 'function')) {
    hooks.getTableStyle = tableStyleFor;
  }
  // M870: table span. The node surface itself carries the answer (IDL
  // reflections / content attributes), so expose the hook when the
  // resolver provides the accessor OR the resolver is table-aware via a
  // side-entry lookup; span-less nodes still answer `undefined` per node.
  if (hasResolver && (typeof resolver.getTableSpan === 'function' || typeof resolver._lookupSideEntry === 'function')) {
    hooks.getTableSpan = tableSpanFor;
  }
  // M926: aspect-ratio / vertical-align / flex bypasses. Same gating as
  // M790/M870: only expose a hook when the resolver can actually answer
  // (purpose-built accessor or a side-entry lookup), keeping legacy hook
  // shapes unchanged otherwise.
  if (hasResolver && (typeof resolver.getAspectRatio === 'function' || typeof resolver._lookupSideEntry === 'function')) {
    hooks.getAspectRatio = aspectRatioFor;
  }
  if (hasResolver && (typeof resolver.getVerticalAlign === 'function' || typeof resolver._lookupSideEntry === 'function')) {
    hooks.getVerticalAlign = verticalAlignFor;
  }
  if (hasResolver && (typeof resolver.getFlexStyle === 'function' || typeof resolver._lookupSideEntry === 'function')) {
    hooks.getFlexStyle = flexStyleFor;
  }
  if (hasResolver && (typeof resolver.getAlignSelf === 'function' || typeof resolver._lookupSideEntry === 'function')) {
    hooks.getAlignSelf = alignSelfFor;
  }
  if (hasResolver && (typeof resolver.getAlignContent === 'function' || typeof resolver._lookupSideEntry === 'function')) {
    hooks.getAlignContent = alignContentFor;
  }
  if (hasResolver && (typeof resolver.getFlexOrder === 'function' || typeof resolver._lookupSideEntry === 'function')) {
    hooks.getFlexOrder = flexOrderFor;
  }
  // M1166: math-length decompositions for `min()`/`max()`/`clamp()`
  // width/height/inset declarations. The resolver folds those against
  // the viewport width, which overflows narrower containing blocks
  // (clash `.screen-panel > * { width: min(1180px, 100%) }` pushed the
  // deck rail off-viewport). Forward a per-node decomposition keyed by
  // node identity; air-layout folds it against the containing block.
  if (
    hasResolver
    && (typeof resolver._lookupSideEntry === 'function'
      || typeof resolver.resolveNode === 'function'
      || typeof resolver.getMathLengthDecomps === 'function')
  ) {
    hooks.getMathLengthDecomps = (node, viewport, validation) => mathLengthDecompsFor(node, viewport, validation);
  }
  // M1057: computed text-layout options. Same gating as the other
  // side-channel hooks, plus `resolveNode` (the StyleRecord slots
  // alone can answer), `_lookupSideEntry` computed box side channel
  // (font-style / word-break / overflow-wrap live there, M240) and M184
  // `getStyleRecordV2` (the v2 textExtras row owns those fields when
  // present+decoded): only expose the hook when the resolver can actually
  // answer through one of those channels, keeping legacy hook shapes unchanged
  // otherwise.
  if (
    hasResolver
    && (typeof resolver.getTextStyle === 'function'
      || typeof resolver.resolveNode === 'function'
      || typeof resolver._lookupSideEntry === 'function'
      || typeof resolver.getStyleRecordV2 === 'function')
  ) {
    hooks.getTextStyle = textStyleFor;
  }
  return hooks;
}

function withoutV2AspectRatio(row) {
  if (!row || typeof row !== 'object') return row;
  let source = null;
  if (row instanceof Uint32Array) {
    source = row;
  } else if (row.u32 instanceof Uint32Array) {
    source = row.u32;
  } else if (ArrayBuffer.isView(row) && typeof row.length === 'number' && row.BYTES_PER_ELEMENT === 4) {
    source = new Uint32Array(row.buffer, row.byteOffset, row.length);
  }
  if (!source || source.length < STYLE_RECORD_V2_STRIDE_WORDS) return row;
  const copy = new Uint32Array(source);
  copy[STYLE_V2_WORD.ASPECT_RATIO_KIND] = 0;
  copy[STYLE_V2_WORD.ASPECT_RATIO_VALUE] = 0;
  if (row instanceof Uint32Array) return copy;
  if (row.u32 instanceof Uint32Array) return { ...row, u32: copy };
  return copy;
}

// M926: the caller's `getAspectRatio` hook only owns the ratio for the nodes
// it actually answers for. A selective hook (e.g. only `.card`) that returns
// undefined/null/'' for a node must leave the resolver's computed ratio word
// intact so the engine keeps that node's declared aspect-ratio instead of
// dropping it. Mirrors the engine's own `hooked !== undefined && hooked !==
// null && hooked !== ''` gate (rust-layout.mjs applySideChannelOverrides).
function aspectRatioHookYieldsValue(hook, node, pseudoElement) {
  if (typeof hook !== 'function') return false;
  let value;
  try {
    value = pseudoElement === null || pseudoElement === undefined
      ? hook(node)
      : hook(node, pseudoElement);
  } catch (hookError) {
    rethrowKernelFailure(hookError);
    return false;
  }
  return value !== undefined && value !== null && value !== '';
}

/**
 * Merge resolver-backed hooks into a `layoutTree(root, callOptions)` call context. Hooks already
 * present on the call context or in the user's `layoutOptions` win; explicit `rootFontSize`
 * (non-null) in `layoutOptions` or in the per-call context also suppresses the
 * resolver-derived root font size hook.
 *
 * A caller-supplied `getAspectRatio` hook owns the ratio: the StyleRecord v2 ratio words
 * (ASPECT_RATIO_KIND / ASPECT_RATIO_VALUE) are cleared on the row copy handed to the engine so
 * the engine's side-channel hook path (`onlyMissing`) consults the caller hook instead of the
 * resolver-computed ratio word.
 *
 * `options.pseudoEnabled === false` omits resolver-backed `getPseudoStyle` / `getPseudoContent`
 * injection (used when the resolver captured no pseudo rules), keeping the legacy layout path.
 *
 * @param {object} callOptions per-call layoutTree options (not mutated)
 * @param {object} hooks result of createResolverLayoutHooks
 * @param {object} [userLayoutOptions] options.layoutOptions as given to the assembly
 * @param {object} [fallbackViewport]
 * @param {{ pseudoEnabled?: boolean }} [options]
 * @returns {object} new call context
 */
const EMPTY_LAYOUT_OPTIONS = Object.freeze({});

export function buildLayoutCallContext(callOptions, hooks, userLayoutOptions = {}, fallbackViewport = null, options = {}) {
  const call = isPlainObject(callOptions) ? { ...callOptions } : {};
  const user = isPlainObject(userLayoutOptions) ? userLayoutOptions : EMPTY_LAYOUT_OPTIONS;
  if (!hooks || typeof hooks !== 'object') return call;
  const viewport = call.viewport !== undefined ? call.viewport : fallbackViewport;
  // Per-call validation token for resolver-backed hooks: a synchronous
  // layoutTree pass cannot mutate node inputs between hook calls, so cached
  // side-entry lookups are read once per node per call instead of once per
  // hook call.
  const validation = isPlainObject(viewport)
    ? {
      viewport,
      entryCache: new Map(),
    }
    : null;
  // M790: explicit caller hooks/defaults always win over the resolver-backed
  // text-overflow adapter (engine backfills `layoutOptions.textOverflow`).
  // M926: a caller-supplied `getAspectRatio` hook owns the ratio. The
  // resolver-computed StyleRecord v2 ratio words (73/74) would otherwise
  // satisfy the engine's `onlyMissing` side-channel gate and shadow the
  // caller hook, so the row handed to the engine has those two words cleared.
  // The caller's own `getStyleRecordV2` provider (per-call or layoutOptions)
  // still supplies every other word; only the ratio words are masked.
  const callerAspectRatioHook = typeof call.getAspectRatio === 'function'
    ? call.getAspectRatio
    : (typeof user.getAspectRatio === 'function' ? user.getAspectRatio : null);
  if (callerAspectRatioHook !== null) {
    const rowSource = typeof call.getStyleRecordV2 === 'function'
      ? call.getStyleRecordV2
      : (typeof user.getStyleRecordV2 === 'function'
        ? user.getStyleRecordV2
        : (typeof hooks.getStyleRecordV2 === 'function'
          ? (node, pseudoElement) => hooks.getStyleRecordV2(node, pseudoElement)
          : null));
    if (rowSource !== null) {
      call.getStyleRecordV2 = (node, pseudoElement) => {
        const row = rowSource(node, pseudoElement);
        return aspectRatioHookYieldsValue(callerAspectRatioHook, node, pseudoElement)
          ? withoutV2AspectRatio(row)
          : row;
      };
    }
  } else if (
    typeof hooks.getStyleRecordV2 === 'function'
    && typeof call.getStyleRecordV2 !== 'function'
    && typeof user.getStyleRecordV2 !== 'function'
  ) {
    call.getStyleRecordV2 = (node, pseudoElement) => hooks.getStyleRecordV2(node, pseudoElement);
  }
  if (
    typeof hooks.getStyleRecordV2SideTables === 'function'
    && typeof call.getStyleRecordV2SideTables !== 'function'
    && typeof user.getStyleRecordV2SideTables !== 'function'
  ) {
    call.getStyleRecordV2SideTables = () => hooks.getStyleRecordV2SideTables();
  }
  if (
    typeof hooks.getTextOverflow === 'function'
    && typeof call.getTextOverflow !== 'function'
    && typeof user.getTextOverflow !== 'function'
    && call.textOverflow === undefined
    && user.textOverflow === undefined
  ) {
    call.getTextOverflow = (node) => hooks.getTextOverflow(node, viewport, validation);
  }
  // M870: explicit caller hooks always win over the resolver-backed
  // table style/span adapters.
  if (
    typeof hooks.getTableStyle === 'function'
    && typeof call.getTableStyle !== 'function'
    && typeof user.getTableStyle !== 'function'
  ) {
    call.getTableStyle = (node) => hooks.getTableStyle(node, viewport, validation);
  }
  if (
    typeof hooks.getTableSpan === 'function'
    && typeof call.getTableSpan !== 'function'
    && typeof user.getTableSpan !== 'function'
  ) {
    call.getTableSpan = (node) => hooks.getTableSpan(node, viewport);
  }
  // M926: explicit caller hooks always win over the resolver-backed
  // aspect-ratio / vertical-align / flex bypass adapters (same rule as
  // M870 table hooks above; no value-default suppression applies).
  if (
    typeof hooks.getAspectRatio === 'function'
    && typeof call.getAspectRatio !== 'function'
    && typeof user.getAspectRatio !== 'function'
  ) {
    call.getAspectRatio = (node) => hooks.getAspectRatio(node, viewport, validation);
  }
  if (
    typeof hooks.getVerticalAlign === 'function'
    && typeof call.getVerticalAlign !== 'function'
    && typeof user.getVerticalAlign !== 'function'
  ) {
    call.getVerticalAlign = (node) => hooks.getVerticalAlign(node, viewport, validation);
  }
  if (
    typeof hooks.getFlexStyle === 'function'
    && typeof call.getFlexStyle !== 'function'
    && typeof user.getFlexStyle !== 'function'
  ) {
    call.getFlexStyle = (node) => hooks.getFlexStyle(node, viewport, validation);
  }
  if (
    typeof hooks.getAlignSelf === 'function'
    && typeof call.getAlignSelf !== 'function'
    && typeof user.getAlignSelf !== 'function'
  ) {
    call.getAlignSelf = (node) => hooks.getAlignSelf(node, viewport, validation);
  }
  if (
    typeof hooks.getAlignContent === 'function'
    && typeof call.getAlignContent !== 'function'
    && typeof user.getAlignContent !== 'function'
  ) {
    call.getAlignContent = (node) => hooks.getAlignContent(node, viewport, validation);
  }
  if (
    typeof hooks.getFlexOrder === 'function'
    && typeof call.getFlexOrder !== 'function'
    && typeof user.getFlexOrder !== 'function'
  ) {
    call.getFlexOrder = (node) => hooks.getFlexOrder(node, viewport, validation);
  }
  // M1057: explicit caller hooks always win over the resolver-backed
  // text style adapter (same rule as the flex hooks above).
  if (
    typeof hooks.getTextStyle === 'function'
    && typeof call.getTextStyle !== 'function'
    && typeof user.getTextStyle !== 'function'
  ) {
    call.getTextStyle = (node) => hooks.getTextStyle(node, viewport, validation);
  }
  if (typeof hooks.getMathLengthDecomps === 'function'
    && typeof call.getMathLengthDecomps !== 'function'
    && typeof user.getMathLengthDecomps !== 'function'
    && call.mathLengthDecomps === undefined
    && user.mathLengthDecomps === undefined) {
    call.getMathLengthDecomps = (node) => hooks.getMathLengthDecomps(node, viewport, validation);
  }
  if (typeof call.getGridStyle !== 'function' && typeof user.getGridStyle !== 'function') {
    call.getGridStyle = (node) => hooks.getGridStyle(node, viewport, validation);
  }
  if (typeof call.getFlexBasis !== 'function' && typeof user.getFlexBasis !== 'function') {
    call.getFlexBasis = (node) => hooks.getFlexBasis(node, viewport, validation);
  }
  const callHasRootFontSize = call.rootFontSize !== undefined && call.rootFontSize !== null;
  const userHasRootFontSize = user.rootFontSize !== undefined && user.rootFontSize !== null;
  if (
    typeof call.getRootFontSize !== 'function'
    && typeof user.getRootFontSize !== 'function'
    && !userHasRootFontSize
    && !callHasRootFontSize
  ) {
    call.getRootFontSize = (node) => hooks.getRootFontSize(node, viewport, validation);
  }
  if (
    typeof hooks.getMarginAuto === 'function'
    && typeof call.getMarginAuto !== 'function'
    && typeof user.getMarginAuto !== 'function'
  ) {
    call.getMarginAuto = (node) => hooks.getMarginAuto(node, viewport, validation);
  }
  const pseudoEnabled = !isPlainObject(options) || options.pseudoEnabled !== false;
  if (pseudoEnabled) {
    const callerPseudoStyle = typeof call.getPseudoStyle === 'function'
      || typeof call.getPseudoBox === 'function'
      || typeof user.getPseudoStyle === 'function'
      || typeof user.getPseudoBox === 'function';
    if (!callerPseudoStyle && typeof hooks.getPseudoStyle === 'function') {
      call.getPseudoStyle = (node, pseudo) => hooks.getPseudoStyle(node, pseudo, viewport);
    }
    const callerPseudoContent = typeof call.getPseudoContent === 'function'
      || typeof user.getPseudoContent === 'function';
    if (!callerPseudoStyle && !callerPseudoContent && typeof hooks.getPseudoContent === 'function') {
      call.getPseudoContent = (node, pseudo) => hooks.getPseudoContent(node, pseudo, viewport);
    }
  }
  return call;
}

// ---------------------------------------------------------------------------
// M132: layout unified-core binding forwarding.
// Kept in this already-bundled module (instead of its own file) so the wx
// shared engine bundle module closure stays at the pinned 97/94 count.
// ---------------------------------------------------------------------------

export const LAYOUT_CORE_BINDING_KEYS = Object.freeze(['layoutCore', 'core', 'unifiedCore']);
export const LAYOUT_EXPORTS_KEYS = Object.freeze([
  'layoutExports', 'wasmExports', 'layoutWasmExports', 'exports', 'coreExports',
]);
export const LAYOUT_INSTANCE_KEYS = Object.freeze([
  'layoutInstance', 'wasmInstance', 'layoutWasmInstance', 'instance',
]);
export const LAYOUT_MEMORY_KEYS = Object.freeze([
  'memory', 'sharedMemory', 'wasmMemory', 'layoutMemory', 'coreMemory',
]);
export const LAYOUT_WASM_SOURCE_KEYS = Object.freeze([
  'layoutWasmBytes', 'layoutWasmModule', 'wasmBytes', 'wasmModule',
]);
export const LAYOUT_WASM_HOST_KEYS = Object.freeze(['WebAssemblyModule', 'webAssemblyModule']);
export const LAYOUT_INJECTION_KEYS = Object.freeze([
  ...LAYOUT_CORE_BINDING_KEYS,
  ...LAYOUT_EXPORTS_KEYS,
  ...LAYOUT_INSTANCE_KEYS,
  ...LAYOUT_MEMORY_KEYS,
]);
export const LAYOUT_FORWARD_KEYS = Object.freeze([
  ...LAYOUT_INJECTION_KEYS,
  ...LAYOUT_WASM_SOURCE_KEYS,
  ...LAYOUT_WASM_HOST_KEYS,
]);

// Unified-core capability bits (crates/audit-core ABI AST1 / ABI v5 §12;
// mirrors src/air-kernel-core/capability-router.mjs, reserved bit 0 = 0).
export const LAYOUT_CORE_CAP_LAYOUT = 1 << 1;
export const LAYOUT_CORE_CAP_RENDER = 1 << 3;
export const LAYOUT_CORE_CAP_FONT = 1 << 4;
export const LAYOUT_CORE_CAP_ARENA_HANDOFF = 0x1000;
export const LAYOUT_CORE_CAP_RENDER_FILTERS_GROUPS = 0x2000;
export const LAYOUT_CORE_CAP_RENDER_RESOURCES = 0x4000;
// Core ABI v5 (M396, M418, M439, M456) is the only accepted core ABI since
// M483 S5-7a: the v1-v4 profiles are retired. It adds the default-off kernel
// slice feature bits 0x8000..0x40000000 (render S2f/S2i/GEOM-1/COMP-1/GEOM-2/COMP-1a/COMP-1b/COMP-1d,
// layout text-layout-v1 + sticky-v1, style selector-parse + selector-query,
// SVG svg-query, font-shaper atlas-plan; style values-parse/inline-parse); known
// mask 0x7ffffffe (bits 1..30).
export const LAYOUT_CORE_ABI_VERSION_V5 = 5;
export const LAYOUT_CORE_CAP_RENDER_FILTER_MATRIX = 0x400000;
export const LAYOUT_CORE_CAP_RENDER_BG_GEOMETRY = 0x800000;
// Core ABI v5 known mask (bits 1..30 = 0x7ffffffe). Mirrors
// src/air-kernel-core/core-loader.mjs CORE_CAPABILITY_BITS_V5.KNOWN_MASK.
export const LAYOUT_CORE_KNOWN_CAP_MASK_V5 = 0x7ffffffe;
// Default (unversioned) known mask: the ABI 5 mask is the only accepted one.
export const LAYOUT_CORE_KNOWN_CAP_MASK = LAYOUT_CORE_KNOWN_CAP_MASK_V5;

const INJECTION_GROUPS = Object.freeze([
  Object.freeze({ group: 'core', keys: LAYOUT_CORE_BINDING_KEYS }),
  Object.freeze({ group: 'exports', keys: LAYOUT_EXPORTS_KEYS }),
  Object.freeze({ group: 'instance', keys: LAYOUT_INSTANCE_KEYS }),
  Object.freeze({ group: 'memory', keys: LAYOUT_MEMORY_KEYS }),
]);
const CORE_EXPORTS_INSTANCE_KEYS = Object.freeze([
  ...LAYOUT_CORE_BINDING_KEYS, ...LAYOUT_EXPORTS_KEYS, ...LAYOUT_INSTANCE_KEYS,
]);
const WASM_SOURCE_HOST_KEYS = Object.freeze([...LAYOUT_WASM_SOURCE_KEYS, ...LAYOUT_WASM_HOST_KEYS]);
const EXPLICIT_LAYOUT_SOURCE_KEYS = Object.freeze([...LAYOUT_INJECTION_KEYS, ...LAYOUT_WASM_SOURCE_KEYS]);

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function present(value) {
  return value !== undefined && value !== null;
}

function safeGet(target, key) {
  try {
    return target ? target[key] : undefined;
  } catch (_error) {
    return undefined;
  }
}

function isMemoryLike(memory) {
  if (!memory || typeof memory !== 'object') return false;
  try {
    return Boolean(memory.buffer) && typeof memory.buffer.byteLength === 'number';
  } catch (_bufferError) {
    return false;
  }
}

function bindingInvalid(message, details) {
  return airAssemblyError(AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_INVALID, message, details);
}

function bindingConflict(message, details) {
  return airAssemblyError(AIR_ASSEMBLY_ERROR.LAYOUT_CORE_BINDING_CONFLICT, message, details);
}

function readOption(source, key, label) {
  try {
    return source[key];
  } catch (err) {
    const qualified = `${label}.${key}`;
    throw bindingInvalid(
      `createAir1RuntimeAssembly: ${qualified} getter threw: ${errorMessage(err)}`,
      { source: qualified, key, scope: label, cause: err },
    );
  }
}

// Mirrors air-layout's M113 normalization: an exports table, an Instance, an
// `{ exports, memory, capabilities? }` wrapper, or a `{ instance }` wrapper.
function extractInjectedBinding(value) {
  if (!isObjectLike(value)) return null;
  const directExports = safeGet(value, 'exports');
  const instance = safeGet(value, 'instance');
  let nested = null;
  if (present(directExports)) {
    nested = directExports;
  } else if (instance && present(safeGet(instance, 'exports'))) {
    nested = safeGet(instance, 'exports');
  }
  if (nested !== null) {
    if (!isObjectLike(nested)) return null;
    let capabilities = safeGet(value, 'capabilities');
    if (!present(capabilities)) capabilities = safeGet(value, 'airCoreCapabilities');
    return {
      exports: nested,
      wrapperMemory: safeGet(value, 'memory'),
      capabilities,
      wrapper: true,
    };
  }
  return { exports: value, wrapperMemory: undefined, capabilities: undefined, wrapper: false };
}

// M483 S5-7a: only an ABI 5 core (air_core_abi_version() === 5) is accepted;
// the ABI 1-4 profiles and their narrower known masks (0x7e / 0xffe / 0x1ffe /
// 0x7ffe) are retired. A missing, throwing or non-5 probe fails closed with
// known mask 0 so every capability mask (including 0) is rejected.
function coreAbiKnownCapMask(exportsObj) {
  const abiProbe = safeGet(exportsObj, 'air_core_abi_version');
  if (typeof abiProbe !== 'function') return 0;
  let abi;
  try {
    abi = abiProbe.call(exportsObj);
  } catch (_abiError) {
    return 0;
  }
  return abi === LAYOUT_CORE_ABI_VERSION_V5 ? LAYOUT_CORE_KNOWN_CAP_MASK_V5 : 0;
}

function readCapabilityMask(raw, knownMask) {
  let value = raw;
  if (isObjectLike(value)) {
    const mask = safeGet(value, 'mask');
    if (typeof mask !== 'number') return { valid: false, mask: null, reason: 'not-a-number' };
    value = mask;
  }
  if (typeof value !== 'number') return { valid: false, mask: null, reason: 'not-a-number' };
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    return { valid: false, mask: null, reason: 'not-a-uint32' };
  }
  const mask = value >>> 0;
  if ((mask & 1) !== 0) return { valid: false, mask: null, reason: 'reserved-bit-set' };
  const unknown = (mask & ~knownMask) >>> 0;
  if (unknown !== 0) {
    return { valid: false, mask: null, reason: 'unknown-bits', unknownBits: unknown };
  }
  if ((mask & LAYOUT_CORE_CAP_LAYOUT) === 0) {
    return { valid: false, mask: null, reason: 'missing-layout-bit' };
  }
  return { valid: true, mask, reason: null };
}

function chooseBindingValue(entries) {
  for (const entry of entries) {
    if (present(entry.candidate.capabilities)) return entry.value;
  }
  for (const entry of entries) {
    if (entry.candidate.wrapper) return entry.value;
  }
  return entries[0].value;
}

function probeExportsCapabilityMask(exportsObj, knownMask) {
  const fn = safeGet(exportsObj, 'air_core_capabilities');
  if (typeof fn !== 'function') {
    return { present: false, valid: true, mask: null, raw: undefined, reason: null };
  }
  let raw;
  try {
    raw = fn();
  } catch (err) {
    return { present: true, valid: false, mask: null, raw: undefined, reason: 'threw', cause: err };
  }
  const parsed = readCapabilityMask(raw, knownMask);
  return {
    present: true,
    valid: parsed.valid,
    mask: parsed.mask,
    raw,
    reason: parsed.reason,
    unknownBits: parsed.unknownBits,
  };
}

function chooseRuntimeCoreSource(bindingEntries) {
  const named = bindingEntries.filter((entry) => entry.key === 'unifiedCore');
  const pool = named.length > 0 ? named : bindingEntries;
  const ordered = [...pool].sort((a, b) => {
    if (a.label === b.label) return 0;
    return a.label === 'options' ? -1 : 1;
  });
  return chooseBindingValue(ordered);
}

/**
 * Return an exports table with the binding's shared memory attached. Mirrors
 * air-layout's M113 `withResolvedMemory` so a `{ exports, memory }` binding whose
 * exports table omits `memory` can also feed `createFontShaper({ exports })`.
 */
export function bindLayoutExportsMemory(exportsObj, memory) {
  if (!memory || safeGet(exportsObj, 'memory') === memory) return exportsObj;
  const bound = {};
  try {
    for (const key of Object.keys(exportsObj)) bound[key] = safeGet(exportsObj, key);
  } catch (_keysError) {
    return exportsObj;
  }
  bound.memory = memory;
  return bound;
}

/**
 * Merge top-level assembly options and `options.layoutOptions` into the object
 * handed to `createLayoutEngine`, enforcing fail-closed binding rules.
 *
 * @param {object} options top-level `createAir1RuntimeAssembly` options
 * @param {object} userLayoutOptions sanitized `options.layoutOptions` object
 * @returns {{ layoutEngineOptions: object, hasExplicitLayoutSource: boolean, injected: boolean,
 *   binding: null | { exports: object, memory: object|null, sources: string[], capabilities?: number } }}
 */
export function resolveAssemblyLayoutCoreOptions(options, userLayoutOptions) {
  const top = isPlainObject(options) ? options : {};
  const user = isPlainObject(userLayoutOptions) ? userLayoutOptions : {};
  const scopes = [
    { label: 'layoutOptions', values: user },
    { label: 'options', values: top },
  ];

  // Read every known forwarding key once per scope so getters cannot change
  // values between the conflict pass and the merge pass.
  const observed = [];
  for (const scope of scopes) {
    for (const key of LAYOUT_FORWARD_KEYS) {
      const value = readOption(scope.values, key, scope.label);
      if (present(value)) observed.push({ key, label: scope.label, value });
    }
  }

  const bindingEntries = [];
  const memoryEntries = [];
  const observedByScope = new Map(scopes.map((scope) => [scope.label, new Map()]));
  for (const item of observed) {
    observedByScope.get(item.label).set(item.key, item.value);
  }

  for (const scope of scopes) {
    const seen = observedByScope.get(scope.label);
    for (const { group, keys } of INJECTION_GROUPS) {
      for (const key of keys) {
        if (!seen.has(key)) continue;
        const value = seen.get(key);
        const source = `${scope.label}.${key}`;
        if (group === 'memory') {
          memoryEntries.push({ key, source, label: scope.label, value });
          continue;
        }
        const candidate = extractInjectedBinding(value);
        if (!candidate) {
          throw bindingInvalid(
            `createAir1RuntimeAssembly: ${source} is not a layout wasm exports table, wasm instance, or { exports, memory } binding`,
            { source, key, scope: scope.label },
          );
        }
        bindingEntries.push({ key, source, label: scope.label, group, value, candidate });
      }
    }
  }

  let primary = null;
  let resolvedCapabilityMask = null;
  let resolvedMemory = null;
  const capabilitySources = [];
  if (bindingEntries.length > 0) {
    primary = bindingEntries[0];
    for (let i = 1; i < bindingEntries.length; i += 1) {
      if (bindingEntries[i].candidate.exports !== primary.candidate.exports) {
        throw bindingConflict(
          `createAir1RuntimeAssembly: conflicting layout wasm bindings (${bindingEntries.map((entry) => entry.source).join(', ')})`,
          { conflict: bindingEntries.map((entry) => entry.source), group: 'exports', keys: bindingEntries.map((entry) => entry.key) },
        );
      }
    }
    const capabilityEntries = [];
    for (const entry of bindingEntries) {
      if (!present(entry.candidate.capabilities)) continue;
      const parsed = readCapabilityMask(
        entry.candidate.capabilities,
        coreAbiKnownCapMask(entry.candidate.exports),
      );
      if (!parsed.valid) {
        throw bindingInvalid(
          `createAir1RuntimeAssembly: ${entry.source} capabilities mask is invalid (${parsed.reason})`,
          {
            source: entry.source,
            key: entry.key,
            scope: entry.label,
            capabilities: entry.candidate.capabilities,
            reason: parsed.reason,
            ...(parsed.unknownBits !== undefined ? { unknownBits: parsed.unknownBits } : {}),
          },
        );
      }
      capabilityEntries.push({ entry, mask: parsed.mask });
    }
    for (let i = 1; i < capabilityEntries.length; i += 1) {
      if (capabilityEntries[i].mask !== capabilityEntries[0].mask) {
        throw bindingConflict(
          `createAir1RuntimeAssembly: injected layout capabilities masks disagree (${capabilityEntries.map((item) => item.entry.source).join(', ')})`,
          {
            conflict: capabilityEntries.map((item) => item.entry.source),
            expected: capabilityEntries[0].mask,
            actual: capabilityEntries[i].mask,
            group: 'capabilities',
          },
        );
      }
    }
    const exportsProbe = probeExportsCapabilityMask(
      primary.candidate.exports,
      coreAbiKnownCapMask(primary.candidate.exports),
    );
    if (exportsProbe.present && !exportsProbe.valid) {
      throw bindingInvalid(
        `createAir1RuntimeAssembly: ${primary.source}.exports.air_core_capabilities() did not return a valid capability mask (${exportsProbe.reason})`,
        {
          source: `${primary.source}.exports.air_core_capabilities`,
          key: primary.key,
          scope: primary.label,
          group: 'capabilities',
          capabilities: exportsProbe.raw,
          reason: exportsProbe.reason,
          ...(exportsProbe.unknownBits !== undefined ? { unknownBits: exportsProbe.unknownBits } : {}),
          ...(exportsProbe.cause !== undefined ? { cause: exportsProbe.cause } : {}),
        },
      );
    }
    if (capabilityEntries.length > 0) {
      resolvedCapabilityMask = capabilityEntries[0].mask;
      if (exportsProbe.present && exportsProbe.mask !== resolvedCapabilityMask) {
        throw bindingConflict(
          `createAir1RuntimeAssembly: injected capabilities mask ${resolvedCapabilityMask} disagrees with ${primary.source}.exports.air_core_capabilities() mask ${exportsProbe.mask}`,
          {
            group: 'capabilities',
            conflict: [
              ...capabilityEntries.map((item) => item.entry.source),
              `${primary.source}.exports.air_core_capabilities`,
            ],
            expected: exportsProbe.mask,
            actual: resolvedCapabilityMask,
          },
        );
      }
      for (const item of capabilityEntries) capabilitySources.push(item.entry.source);
      if (exportsProbe.present) capabilitySources.push(`${primary.source}.exports.air_core_capabilities`);
    } else if (exportsProbe.present) {
      resolvedCapabilityMask = exportsProbe.mask;
      capabilitySources.push(`${primary.source}.exports.air_core_capabilities`);
    }

    const memoryCandidates = [];
    const exportsMemory = safeGet(primary.candidate.exports, 'memory');
    if (present(exportsMemory)) {
      memoryCandidates.push({ source: `${primary.source}.exports.memory`, value: exportsMemory });
    }
    for (const entry of bindingEntries) {
      if (present(entry.candidate.wrapperMemory)) {
        memoryCandidates.push({ source: `${entry.source}.memory`, value: entry.candidate.wrapperMemory });
      }
    }
    for (const entry of memoryEntries) {
      memoryCandidates.push({ source: entry.source, value: entry.value });
    }
    const seenMemories = new Set();
    let chosenSource = null;
    for (const item of memoryCandidates) {
      if (!isMemoryLike(item.value)) {
        throw bindingInvalid(
          `createAir1RuntimeAssembly: layout memory from ${item.source} is not a WebAssembly.Memory-like object with a buffer`,
          { source: item.source, group: 'memory' },
        );
      }
      if (seenMemories.has(item.value)) continue;
      seenMemories.add(item.value);
      if (resolvedMemory === null) {
        resolvedMemory = item.value;
        chosenSource = item.source;
      } else {
        throw bindingConflict(
          `createAir1RuntimeAssembly: conflicting shared layout memories (${chosenSource} vs ${item.source})`,
          { conflict: [chosenSource, item.source], group: 'memory' },
        );
      }
    }
  } else {
    const seenMemories = new Set();
    let chosenSource = null;
    for (const entry of memoryEntries) {
      if (!isMemoryLike(entry.value)) {
        throw bindingInvalid(
          `createAir1RuntimeAssembly: layout memory from ${entry.source} is not a WebAssembly.Memory-like object with a buffer`,
          { source: entry.source, group: 'memory' },
        );
      }
      if (seenMemories.has(entry.value)) continue;
      seenMemories.add(entry.value);
      if (resolvedMemory === null) {
        resolvedMemory = entry.value;
        chosenSource = entry.source;
      } else {
        throw bindingConflict(
          `createAir1RuntimeAssembly: conflicting shared layout memories (${chosenSource} vs ${entry.source})`,
          { conflict: [chosenSource, entry.source], group: 'memory' },
        );
      }
    }
  }

  const merged = { ...user };

  for (const key of CORE_EXPORTS_INSTANCE_KEYS) {
    const entries = bindingEntries.filter((entry) => entry.key === key);
    if (entries.length > 0) merged[key] = chooseBindingValue(entries);
  }
  for (const key of LAYOUT_MEMORY_KEYS) {
    const entries = memoryEntries.filter((entry) => entry.key === key);
    if (entries.length > 0) merged[key] = entries[0].value;
  }
  for (const key of WASM_SOURCE_HOST_KEYS) {
    const entries = [];
    for (const scope of scopes) {
      const value = observedByScope.get(scope.label).get(key);
      if (value !== undefined) entries.push({ source: `${scope.label}.${key}`, value });
    }
    if (entries.length === 0) continue;
    for (let i = 1; i < entries.length; i += 1) {
      if (entries[i].value !== entries[0].value) {
        throw bindingConflict(
          `createAir1RuntimeAssembly: conflicting ${key} values across options and layoutOptions (${entries.map((entry) => entry.source).join(', ')})`,
          { conflict: entries.map((entry) => entry.source), key, group: 'source' },
        );
      }
    }
    merged[key] = entries[0].value;
  }

  const hasExplicitLayoutSource = EXPLICIT_LAYOUT_SOURCE_KEYS
    .some((key) => present(safeGet(merged, key)));

  return {
    layoutEngineOptions: merged,
    hasExplicitLayoutSource,
    injected: bindingEntries.length > 0 || memoryEntries.length > 0,
    binding: primary === null
      ? null
      : {
        exports: primary.candidate.exports,
        memory: resolvedMemory,
        sources: bindingEntries.map((entry) => entry.source),
        capabilities: resolvedCapabilityMask,
        capabilitySources,
        sourceValue: chooseRuntimeCoreSource(bindingEntries),
      },
  };
}

// ---------------------------------------------------------------------------
// M462 HOOKS-1 phase A: typed layout-extras rows (`hooks-v1` kernel table)
//
// The Rust layout kernel `hooks-v1` feature (default off) accepts a typed
// per-style-row extras table via `air_layout_set_layout_extras(handle, ptr,
// row_count)` (row stride `air_layout_layout_extras_stride_u32()` = 16 u32
// words). The rows carry the hook outputs the JS adapter otherwise folds into
// StyleRecord words / node columns: margin-auto bits, table span col/row,
// text style codes (fontStyle / wordBreak / overflowWrap) + lineHeightPx,
// math-length decomposition rows (flat table + per-row range) and pseudo
// content string refs. `encodeLayoutExtrasStream` produces the exact
// little-endian u32 word stream the kernel decodes
// (`crates/audit-layout-kernel/src/layout/extras.rs`).
// ---------------------------------------------------------------------------

export const LAYOUT_EXTRAS_MAGIC = 0x52545845;
export const LAYOUT_EXTRAS_VERSION = 1;
export const LAYOUT_EXTRAS_HEADER_WORDS = 6;
export const LAYOUT_EXTRAS_STRIDE_U32 = 16;
export const LAYOUT_EXTRAS_MATH_STRIDE_U32 = 12;
export const LAYOUT_EXTRAS_F32_UNSET = 0x7fc00000;
export const LAYOUT_EXTRAS_FLAG = Object.freeze({
  MARGIN_AUTO: 1,
  TABLE_SPAN: 2,
  TEXT_STYLE: 4,
  MATH: 8,
  PSEUDO_CONTENT: 16,
});
export const LAYOUT_EXTRAS_MARGIN_BIT = Object.freeze({ TOP: 1, RIGHT: 2, BOTTOM: 4, LEFT: 8 });
export const LAYOUT_EXTRAS_FONT_STYLE_CODES = Object.freeze({ normal: 1, italic: 2, oblique: 3 });
export const LAYOUT_EXTRAS_WORD_BREAK_CODES = Object.freeze({
  normal: 1,
  'break-all': 2,
  'keep-all': 3,
  'break-word': 4,
});
export const LAYOUT_EXTRAS_OVERFLOW_WRAP_CODES = Object.freeze({
  normal: 1,
  'break-word': 2,
  anywhere: 3,
});
export const LAYOUT_EXTRAS_MATH_PROPS = Object.freeze({
  width: 1,
  height: 2,
  minWidth: 3,
  maxWidth: 4,
  minHeight: 5,
  maxHeight: 6,
  left: 7,
  right: 8,
  top: 9,
  bottom: 10,
});
export const LAYOUT_EXTRAS_MATH_TYPES = Object.freeze({ min: 1, max: 2, clamp: 3, calc: 4 });

const LAYOUT_EXTRAS_F32 = new Float32Array(1);
const LAYOUT_EXTRAS_U32 = new Uint32Array(LAYOUT_EXTRAS_F32.buffer);

function extrasF32Bits(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return LAYOUT_EXTRAS_F32_UNSET;
  LAYOUT_EXTRAS_F32[0] = number;
  return LAYOUT_EXTRAS_U32[0] >>> 0;
}

function extrasKeyword(value) {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.trim().toLowerCase().replace(/\s*!important\s*$/, '').trim();
  return cleaned === '' ? undefined : cleaned;
}

function extrasMarginBits(value) {
  let bits = 0;
  const add = (side, raw) => {
    if (raw === true) bits |= LAYOUT_EXTRAS_MARGIN_BIT[side];
    else if (typeof raw === 'string' && raw.trim().toLowerCase() === 'auto') bits |= LAYOUT_EXTRAS_MARGIN_BIT[side];
  };
  if (value === true) return 15;
  if (Array.isArray(value)) {
    add('TOP', value[0]);
    add('RIGHT', value[1] === undefined ? value[0] : value[1]);
    add('BOTTOM', value[2] === undefined ? value[0] : value[2]);
    add('LEFT', value[3] === undefined ? value[1] === undefined ? value[0] : value[1] : value[3]);
    return bits;
  }
  if (typeof value === 'string') {
    const tokens = value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    let expanded = [];
    if (tokens.length === 1) expanded = [tokens[0], tokens[0], tokens[0], tokens[0]];
    else if (tokens.length === 2) expanded = [tokens[0], tokens[1], tokens[0], tokens[1]];
    else if (tokens.length === 3) expanded = [tokens[0], tokens[1], tokens[2], tokens[1]];
    else if (tokens.length >= 4) expanded = tokens.slice(0, 4);
    add('TOP', expanded[0]);
    add('RIGHT', expanded[1]);
    add('BOTTOM', expanded[2]);
    add('LEFT', expanded[3]);
    return bits;
  }
  if (value && typeof value === 'object') {
    for (const side of ['TOP', 'RIGHT', 'BOTTOM', 'LEFT']) {
      let raw;
      try { raw = value[side.toLowerCase()]; } catch (_e) { raw = undefined; }
      add(side, raw);
    }
  }
  return bits;
}

function extrasTableSpan(value) {
  let col = 0;
  let row = 0;
  const clampInt = (raw, max) => {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 1) return 0;
    return Math.min(max, Math.max(1, Math.trunc(n)));
  };
  if (Array.isArray(value)) {
    col = clampInt(value[0], 1000);
    row = clampInt(value[1], 65535);
  } else if (value && typeof value === 'object') {
    let c;
    let r;
    try { c = value.colSpan !== undefined ? value.colSpan : value.colspan; } catch (_e) { c = undefined; }
    try { r = value.rowSpan !== undefined ? value.rowSpan : value.rowspan; } catch (_e) { r = undefined; }
    col = clampInt(c, 1000);
    row = clampInt(r, 65535);
  }
  return { col, row };
}

function extrasTextStyle(value) {
  let codes = 0;
  let lineHeightBits = 0;
  if (!value || typeof value !== 'object') return { codes, lineHeightBits };
  let fontStyle;
  let wordBreak;
  let overflowWrap;
  let lineHeightPx;
  try { fontStyle = extrasKeyword(value.fontStyle); } catch (_e) { fontStyle = undefined; }
  try { wordBreak = extrasKeyword(value.wordBreak); } catch (_e) { wordBreak = undefined; }
  try { overflowWrap = extrasKeyword(value.overflowWrap); } catch (_e) { overflowWrap = undefined; }
  try {
    lineHeightPx = value.lineHeightPx !== undefined ? value.lineHeightPx : value.lineHeight;
  } catch (_e) { lineHeightPx = undefined; }
  const fontCode = fontStyle !== undefined ? LAYOUT_EXTRAS_FONT_STYLE_CODES[fontStyle] : undefined;
  const wordCode = wordBreak !== undefined ? LAYOUT_EXTRAS_WORD_BREAK_CODES[wordBreak] : undefined;
  const wrapCode = overflowWrap !== undefined ? LAYOUT_EXTRAS_OVERFLOW_WRAP_CODES[overflowWrap] : undefined;
  codes = (fontCode || 0) | ((wordCode || 0) << 8) | ((wrapCode || 0) << 16);
  if (lineHeightPx !== undefined && lineHeightPx !== null) {
    const px = Number(lineHeightPx);
    if (Number.isFinite(px) && px >= 0) lineHeightBits = extrasF32Bits(px);
  }
  return { codes: codes >>> 0, lineHeightBits: lineHeightBits >>> 0 };
}

function extrasMathRows(table) {
  const rows = [];
  if (!table || typeof table !== 'object') return rows;
  const propEntries = [
    ['width', 'width'],
    ['height', 'height'],
    ['minWidth', 'min-width'],
    ['maxWidth', 'max-width'],
    ['minHeight', 'min-height'],
    ['maxHeight', 'max-height'],
    ['left', 'left'],
    ['right', 'right'],
    ['top', 'top'],
    ['bottom', 'bottom'],
  ];
  const seen = new Set();
  for (const [camel, dashed] of propEntries) {
    let entry;
    try {
      entry = table[camel] !== undefined ? table[camel] : table[dashed];
    } catch (_e) { entry = undefined; }
    if (!entry || typeof entry !== 'object') continue;
    if (seen.has(camel)) continue;
    seen.add(camel);
    const propCode = LAYOUT_EXTRAS_MATH_PROPS[camel];
    if (!propCode) continue;
    let typeRaw;
    try { typeRaw = extrasKeyword(entry.type); } catch (_e) { typeRaw = undefined; }
    const typeCode = typeRaw !== undefined ? LAYOUT_EXTRAS_MATH_TYPES[typeRaw] : undefined;
    if (!typeCode) continue;
    let pxWord = LAYOUT_EXTRAS_F32_UNSET;
    let pctWord = LAYOUT_EXTRAS_F32_UNSET;
    try {
      if (entry.px !== undefined && entry.px !== null && Number.isFinite(Number(entry.px))) pxWord = extrasF32Bits(Number(entry.px));
      if (entry.pct !== undefined && entry.pct !== null && Number.isFinite(Number(entry.pct))) pctWord = extrasF32Bits(Number(entry.pct));
    } catch (_e) { /* keep unset */ }
    const branches = [];
    try {
      if (Array.isArray(entry.branches)) {
        for (const branch of entry.branches.slice(0, 3)) {
          if (!branch || typeof branch !== 'object') continue;
          const bpx = Number(branch.px);
          const bpct = Number(branch.pct);
          branches.push([
            Number.isFinite(bpx) ? extrasF32Bits(bpx) : extrasF32Bits(0),
            Number.isFinite(bpct) ? extrasF32Bits(bpct) : extrasF32Bits(0),
          ]);
        }
      }
    } catch (_e) { branches.length = 0; }
    if (typeCode === 1 || typeCode === 2) {
      if (branches.length !== 2) continue;
    } else if (typeCode === 3) {
      if (branches.length !== 3) continue;
    } else if (typeCode === 4) {
      if (pxWord === LAYOUT_EXTRAS_F32_UNSET && pctWord === LAYOUT_EXTRAS_F32_UNSET) continue;
      branches.length = 0;
    }
    rows.push({ prop: propCode, kind: typeCode, pxWord, pctWord, branches });
  }
  return rows;
}

function extrasPseudoText(info) {
  const clean = (value) => {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (trimmed === '' || trimmed.toLowerCase() === 'none') return null;
    return value;
  };
  if (typeof info === 'string') return clean(info);
  if (!info || typeof info !== 'object') return null;
  let text;
  try {
    if (typeof info.content === 'string') text = info.content;
    else if (typeof info.text === 'string') text = info.text;
  } catch (_e) { text = undefined; }
  return clean(text);
}

/**
 * M462 `hooks-v1`: collect one node's typed layout-extras row from the resolver
 * hooks (`getMarginAuto` / `getTableSpan` / `getTextStyle` /
 * `getMathLengthDecomps` / `getPseudoContent`). Every hook call is guarded: a
 * throwing or missing hook contributes the zero/unset value for its field, so
 * the returned row is always a plain object the stream encoder accepts.
 *
 * @param {object} node
 * @param {object} hooks layout hook context (engine `env` or `createResolverLayoutHooks` result)
 * @param {object} [viewport]
 * @param {object} [validation]
 * @param {{ pseudoContent?: boolean }} [options] `pseudoContent: false` skips the
 *   pseudo content hooks (real element rows carry pseudo refs on their pseudo
 *   style rows instead; the adapter passes false for origin rows).
 */
export function collectLayoutExtrasRow(node, hooks, viewport, validation, options) {
  const row = {
    marginAuto: 0,
    tableSpanCol: 0,
    tableSpanRow: 0,
    textStyle: 0,
    lineHeightBits: 0,
    math: [],
    pseudoBefore: null,
    pseudoAfter: null,
  };
  if (!node || typeof node !== 'object' || !hooks || typeof hooks !== 'object') return row;
  if (typeof hooks.getMarginAuto === 'function') {
    try { row.marginAuto = extrasMarginBits(hooks.getMarginAuto(node, viewport, validation)) >>> 0; } catch (_e) { rethrowKernelFailure(_e); /* unset */ }
  }
  if (typeof hooks.getTableSpan === 'function') {
    try {
      const span = extrasTableSpan(hooks.getTableSpan(node, viewport));
      row.tableSpanCol = span.col;
      row.tableSpanRow = span.row;
    } catch (_e) { rethrowKernelFailure(_e); /* unset */ }
  }
  if (typeof hooks.getTextStyle === 'function') {
    try {
      const style = extrasTextStyle(hooks.getTextStyle(node, viewport, validation));
      row.textStyle = style.codes;
      row.lineHeightBits = style.lineHeightBits;
    } catch (error) {
      if (error instanceof ValueCoreAdapterError) throw error;
      rethrowKernelFailure(error);
    }
  }
  if (typeof hooks.getMathLengthDecomps === 'function') {
    try {
      row.math = extrasMathRows(hooks.getMathLengthDecomps(node, viewport, validation));
    } catch (_e) { rethrowKernelFailure(_e); row.math = []; }
  }
  const collectPseudoContent = !options || options.pseudoContent !== false;
  if (collectPseudoContent && typeof hooks.getPseudoContent === 'function') {
    for (const pseudo of ['::before', '::after']) {
      let info;
      try { info = hooks.getPseudoContent(node, pseudo, viewport, validation); } catch (_e) { rethrowKernelFailure(_e); info = undefined; }
      const text = extrasPseudoText(info);
      if (pseudo === '::before') row.pseudoBefore = text;
      else row.pseudoAfter = text;
    }
  }
  return row;
}

/**
 * M462 `hooks-v1`: encode typed layout-extras rows into the little-endian u32
 * word stream `air_layout_set_layout_extras(handle, ptr, row_count)` consumes
 * (header 6 words + rows × 16 + math rows × 12 + length-prefixed UTF-8 string
 * pool). `rows[i]` is a `collectLayoutExtrasRow` result (or any object with the
 * same fields); empty/undefined rows encode as zero rows.
 *
 * @param {Array<object>} rows
 * @returns {Uint32Array}
 */
export function encodeLayoutExtrasStream(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const rowCount = list.length;
  const rowWords = new Uint32Array(rowCount * LAYOUT_EXTRAS_STRIDE_U32);
  const mathRows = [];
  const strings = [];
  const stringRefs = new Map();
  const intern = (text) => {
    if (typeof text !== 'string' || text === '') return 0;
    if (stringRefs.has(text)) return stringRefs.get(text);
    const bytes = [];
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (code < 0x80) bytes.push(code);
      else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
          i += 1;
          continue;
        }
        bytes.push(0xef, 0xbf, 0xbd);
      } else if (code >= 0xd800 && code <= 0xdfff) bytes.push(0xef, 0xbf, 0xbd);
      else bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
    const ref = strings.length + 1;
    strings.push(bytes);
    stringRefs.set(text, ref);
    return ref;
  };
  for (let index = 0; index < rowCount; index += 1) {
    const row = list[index] && typeof list[index] === 'object' ? list[index] : {};
    const base = index * LAYOUT_EXTRAS_STRIDE_U32;
    let flags = 0;
    const marginAuto = Number(row.marginAuto) >>> 0;
    if (marginAuto !== 0) flags |= LAYOUT_EXTRAS_FLAG.MARGIN_AUTO;
    const spanCol = Number(row.tableSpanCol) >>> 0;
    const spanRow = Number(row.tableSpanRow) >>> 0;
    if (spanCol !== 0 || spanRow !== 0) flags |= LAYOUT_EXTRAS_FLAG.TABLE_SPAN;
    const textStyle = Number(row.textStyle) >>> 0;
    const lineHeightBits = Number(row.lineHeightBits) >>> 0;
    if (textStyle !== 0 || lineHeightBits !== 0) flags |= LAYOUT_EXTRAS_FLAG.TEXT_STYLE;
    const math = Array.isArray(row.math) ? row.math : [];
    const mathStart = mathRows.length;
    for (const entry of math) {
      if (!entry || typeof entry !== 'object') continue;
      const branches = Array.isArray(entry.branches) ? entry.branches.slice(0, 3) : [];
      const words = new Array(LAYOUT_EXTRAS_MATH_STRIDE_U32).fill(0);
      const encodeMathWord = (value) => {
        if (value === undefined || value === null) return LAYOUT_EXTRAS_F32_UNSET;
        const number = Number(value);
        if (!Number.isFinite(number)) return LAYOUT_EXTRAS_F32_UNSET;
        return number >>> 0;
      };
      words[0] = Number(entry.prop) >>> 0;
      words[1] = Number(entry.kind) >>> 0;
      words[2] = encodeMathWord(entry.pxWord);
      words[3] = encodeMathWord(entry.pctWord);
      words[4] = branches.length;
      for (let slot = 0; slot < branches.length; slot += 1) {
        const pair = branches[slot];
        words[5 + slot * 2] = Number(pair[0]) >>> 0;
        words[6 + slot * 2] = Number(pair[1]) >>> 0;
      }
      mathRows.push(words);
    }
    const mathCount = mathRows.length - mathStart;
    if (mathCount > 0) flags |= LAYOUT_EXTRAS_FLAG.MATH;
    const beforeRef = intern(row.pseudoBefore);
    const afterRef = intern(row.pseudoAfter);
    if (beforeRef !== 0 || afterRef !== 0) flags |= LAYOUT_EXTRAS_FLAG.PSEUDO_CONTENT;
    rowWords[base + 0] = flags >>> 0;
    rowWords[base + 1] = marginAuto;
    rowWords[base + 2] = spanCol;
    rowWords[base + 3] = spanRow;
    rowWords[base + 4] = textStyle;
    rowWords[base + 5] = lineHeightBits;
    rowWords[base + 6] = mathCount > 0 ? mathStart : 0;
    rowWords[base + 7] = mathCount;
    rowWords[base + 8] = beforeRef;
    rowWords[base + 9] = afterRef;
  }
  let stringWords = 0;
  for (const bytes of strings) stringWords += 1 + bytes.length;
  const total = LAYOUT_EXTRAS_HEADER_WORDS + rowWords.length
    + mathRows.length * LAYOUT_EXTRAS_MATH_STRIDE_U32 + stringWords;
  const out = new Uint32Array(total);
  out[0] = LAYOUT_EXTRAS_MAGIC;
  out[1] = LAYOUT_EXTRAS_VERSION;
  out[2] = rowCount >>> 0;
  out[3] = mathRows.length >>> 0;
  out[4] = strings.length >>> 0;
  out[5] = 0;
  let cursor = LAYOUT_EXTRAS_HEADER_WORDS;
  out.set(rowWords, cursor);
  cursor += rowWords.length;
  for (const words of mathRows) {
    out.set(words, cursor);
    cursor += LAYOUT_EXTRAS_MATH_STRIDE_U32;
  }
  for (const bytes of strings) {
    out[cursor] = bytes.length >>> 0;
    cursor += 1;
    for (const byte of bytes) {
      out[cursor] = byte;
      cursor += 1;
    }
  }
  return out;
}

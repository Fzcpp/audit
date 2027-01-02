/**
 * Production style-kernel resolver facade (M250, stage 1).
 *
 * Wraps the Rust `audit-style-kernel` (the unified core's `air_style_*`
 * namespace) behind the resolver-shaped API the assembly/runtime consume,
 * reusing the existing validated bindings:
 *   - injected unified-core / exports bindings go through
 *     `style-core-adapter.mjs` (core ABI + capability STYLE bit validation);
 *   - standalone wasm byte/module/loader sources and prebuilt bridge options
 *     are retired and fail closed with typed INVALID_OPTIONS errors.
 *
 * Lifecycle: `createStyleKernelResolver(options)` (sync) or
 * `createStyleKernelResolverAsync(options)` (async binding open). Rules are
 * APR1 v1 bytes registered once on a persistent kernel session; the
 * `BASE_HIDE_RULES` entry is merged into the rule table at the rule-record
 * level (see `kernel-rules.mjs`). Every resolve builds a fresh AST1 v2 tree
 * (negotiated schema rev 3 (`STYLE_KERNEL_RESOLVER_SCHEMA_REV`) when the
 * kernel accepts AST1 header bit5, else rev 2; safe-area +
 * media/pseudo-state header blocks, rule-derived `KIND_PSEUDO` nodes) and
 * runs the kernel's full-tree resolve.
 *
 * M442: the encoded tree bytes are cached against the persistent kernel
 * session (length + FNV-1a precheck + exact byte compare, keyed by the rules
 * generation). A byte-identical tree skips `air_style_set_tree` — the session
 * retains its decoded tree across `resolve` calls — while `resolve()` still
 * runs every pass so computed values stay fresh. Any byte change, rules
 * re-registration, `invalidateAll` or `dispose` clears the cache.
 *
 * M460: the decoded UST1 side tables are cached per facade against a content
 * fingerprint (byte length + FNV-1a over `out.sideBytes` with the wasm
 * `sideRowCounts` folded in, 8-entry LRU, exact byte compare on hit). The
 * adapter slices a fresh `Uint8Array` per `readOutputs()`, so the key is the
 * stream content, never object identity: an unchanged dump skips
 * `decodeSideTables`, a single changed byte re-decodes. `verifySideRowCounts`
 * still runs on every pass and cached graphs are deep-frozen so a caller
 * mutation cannot poison the cache.
 *
 * Stage-1 dirty handling: `resolveDirty` performs a full-tree kernel resolve
 * and diffs the new 128-word rev1/rev2 rows against the previous snapshot to derive
 * `recomputedNodes` / `recomputedCount` / `cacheHitCount` (the kernel has no
 * incremental/dirty ABI yet; that is the ABI v3 fast-follow). `expandDirty`
 * normalizes the input records without fan-out for the same reason.
 *
 * Supported surface (all from kernel rows / decoded UST1 side tables):
 *   resolveTree, resolveDirty, resolveNode, resolvePseudo, expandDirty,
 *   getStyleRecordV2, getStyleRecordV2Error, getStyleRecordV2SideTables,
 *   getRootFontSize, getTextOverflow, getVerticalAlign (numeric values from
 *   rev1 words 122/123; keyword values from word 85, which the M272 kernel
 *   gap closure fills with `STYLE_V2_ENUM.verticalAlign` codes and which
 *   leaves the rev1 numeric words unset),
 *   getFlexBasis, getTableStyle, getPseudoRules, getContentInfo (kernel
 *   SCT1 rows only), getPseudoContent (kernel SCT1 rows with JS delegate
 *   fallback), getComputedExtraStyle (kernel SCX1 computed-extras row),
 *   getMathLengthDecomps (SCX1 math strings decomposed through the bound
 *   value-core `evaluateCalc` adapter into the linear branch table the layout
 *   engine folds against the containing block),
 *   getRawCustom (kernel SCR1 raw `--custom` properties Map), invalidate,
 *   invalidateAll, invalidatePseudoState, resetStats, dispose.
 *
 * M309 facade getters over existing M272 kernel outputs (no wire/schema
 * change; all derived from record words + decoded UST1 rows):
 *   getMarginAuto (margin unit words `U2_AUTO` 19/21/23/25; all-false
 *   results share one frozen object, and a detached node outside the
 *   resolved snapshot returns null instead of re-resolving),
 *   getGridStyle (gridTracks row + record words),
 *   getBackgroundLayers (backgroundLayers row + gradients/images/resources),
 *   getStyleShadows (shadows row), getAnimationStyle (animations row),
 *   getFlexStyle / getAlignSelf / getAlignContent / getFlexOrder (words
 *   65-70), getAspectRatio (words 73/74), getTextStyle (record/paint words +
 *   textExtras row; `wordSpacing` is an unrepresented residual with no slot),
 *   getComputedBox (representable subset from record words + side rows;
 *   `animationStyle` carries the structured UST1 animations row entries
 *   exactly as getAnimationStyle decodes them — the kernel stores no
 *   verbatim shorthand strings, so `animation` / `transition` stay omitted;
 *   `backgroundClip: 'text'` is surfaced from rev3 word 126 bit 20 when
 *   set). Under schema rev 2 the kernel carries the extras-only
 *   fields in StyleRecord v2 words 126/127 (`mix-blend-mode`, `isolation`,
 *   `text-decoration`, `outline*`, percentage `border-radius`,
 *   `text-gradient`, `::selection` pseudo rows) instead of failing closed;
 *   under schema rev 3 (M441) the single-keyword `background-clip: text`
 *   is carried by word 126 bit 20 (`EXTRAS_BACKGROUND_CLIP_TEXT`) and
 *   resolves with row error 0; rev0/rev1/rev2 kernels keep failing it
 *   closed (row error 2 `NODE_ERR_UNSUPPORTED`).
 *
 * Unsupported (fail-closed `StyleKernelResolverError` UNSUPPORTED_METHOD):
 *   v1 80-word records (`resolveTree().styles` is null), v1 side tables
 *   (`getSideTables`), `getBoxExtras`, `getTableSpan`, `getCalcLengths`,
 *   `setRules` (construct a new resolver instead).
 *   These are the ADR-030 terminal boundary, not a gap to shim in JS:
 *   `getSideTables` returns the retired v1 shape (typed v2 rows are served by
 *   `getStyleRecordV2SideTables()`); `getTableSpan` is host DOM data
 *   (colspan/rowspan), not a style-kernel output; `setRules` takes decoded JS
 *   rule objects while the kernel consumes APR1 bytes (no runtime APR1
 *   encoder exists); `getBoxExtras` / `getCalcLengths` have no v2 word or
 *   UST1 side-table carrier (the kernel folds calc()/min()/max()/clamp() to
 *   v2 lengths and never stores the legacy BoxExtras record —
 *   `getComputedBox` serves the representable box-extras subset).
 *   `getMathLengthDecomps` reads the raw math expression strings the SCX1
 *   computed-extras row already carries (`row.math`) and decomposes them with
 *   the bound value-core `evaluateCalc` kernel at percent bases 0/100/200
 *   (never a JS math evaluator); an unbound adapter fails closed with a typed
 *   `ValueCoreAdapterError`.
 *   `setKeyframes` / `getKeyframes` are intentionally absent: the kernel has
 *   no keyframe frame data, so the host sidecar (`options.keyframesOf` /
 *   `getKeyframes`) stays authoritative.
 *
 * Content / counters (M264, M534): the content rows come from the kernel's
 * per-node `SCT1` v1 content table (`air_style_content_count` /
 * `air_style_content_ptr` / `air_style_content_len`, decoded by the bridge)
 * when the kernel binding exposes the content-info surface (the unified core
 * `crates/audit-core/dist/audit_core.wasm` carries `air_style_content_*`
 * because its `audit-style-kernel` dependency enables the `content-info`
 * feature, and the resolver reads those rows through the kernel exports). On bindings without the
 * surface `hasKernelContent` is false and `getContentInfo` returns
 * `undefined`. `getPseudoContent(node, pseudo, options)` reads the resolved
 * pseudo (`KIND_PSEUDO`) SCT1 row, which already carries counter-resolved
 * text. When kernel content is active the JS `options.contentDelegate` is
 * INERT (accepted so existing callers keep passing it, never invoked): a
 * pseudo row miss returns `null` (CSS no-content) and a typed kernel row
 * error fails closed (`null` under `allowNodeErrors`, otherwise the typed
 * resolve error propagates) — the kernel SCT1 rows are the only content
 * source. Only bindings that genuinely lack the content-info surface still
 * consult `options.contentDelegate` (function or resolver-like with
 * `getPseudoContent`) and otherwise fail closed with `CONTENT_UNSUPPORTED`.
 * `getContentInfo(node)` / `getContentInfo(node, pseudo)` expose the raw
 * per-node SCT1 row (`{kind, raw, text, unsupported}` or `null` for absent)
 * keyed by node / pseudo.
 *
 * Computed extras / raw custom properties (M112, M591 producer): a kernel
 * built with the `computed-extras` feature exposes `air_style_extras_*`
 * (`SCX1` v1, 48-word rows: cursor, direction, writing-mode, word-spacing,
 * outline width/offset/color, translate/rotate/scale/perspective, 10 layout
 * math strings, original margin px + auto mask) and `air_style_custom_props_*`
 * (`SCR1` v1, 5-word entries: rowIndex, `--name` stringId, value stringId).
 * `getComputedExtraStyle(node, pseudoOrOptions, options)` returns the decoded
 * SCX1 row and `getRawCustom(node, pseudoOrOptions, options)` returns a fresh
 * `Map<string, string>` of `--custom` declarations, both keyed by the same
 * row-index lookup as `getContentInfo`. On bindings without those exports
 * (`hasKernelExtras` / `hasKernelCustomProps` false) the getters return `null`.
 * The SCX1/SCR1 buffers are decoded lazily once per resolved snapshot and
 * re-read after every resolve / invalidate.
 *
 * `createStyleKernelResolverView(facade, { omit })` builds the frozen,
 * resolver-shaped view consumers hand to `typeof resolver.x === 'function'`
 * gating (assembly providers, layout hooks, runtime extras): the
 * `STYLE_KERNEL_RESOLVER_UNSUPPORTED_METHODS` members are omitted entirely so
 * unsupported features read as unavailable, and `omit` can hide additional
 * supported members. The default view forwards `resolveNode` (it returns the
 * node's 128-word v2 row); only callers that pass `omit: ['resolveNode']`
 * hide it. M347 (W3.5 S3): the assembly layout hooks are v2-native through
 * the M309 facade getters, so the assembly hook view omits `resolveNode` (the
 * remaining v1-slot readers — `svg-resources` style resolution and the
 * layout-options `resolveNode` fallbacks — then stay on their fail-soft
 * unavailable paths instead of reading a 128-word v2 row as a v1 record).
 * `resolveNode` / `resolvePseudo` return the 128-word v2 row.
 *
 * Snapshot reuse (M340/M347): getters, `resolveNode` and `resolvePseudo`
 * reuse the last resolved snapshot when the caller's normalized context key
 * (viewport + safe area + media/pseudo states + font size) is cacheable and
 * equals the snapshot's; an opaque pseudo-state source, a changed viewport or
 * a different root re-resolves. In-place tree mutations still require
 * `resolveTree` / `resolveDirty` first.
 *
 * Pure ESM leaf: no host built-ins, no DOM, no host encoding globals, LF.
 */

import { readSessionSgp1, sgp1EntryToCss, SGP1_ORIGIN, SGP1_VK } from '../air-contracts/sgp1-codec.mjs';
import {
  STYLE_KERNEL_RESOLVER_ERROR,
  STYLE_KERNEL_RESOLVER_NAME,
  STYLE_KERNEL_ROW_ERROR,
  StyleKernelResolverError,
  f32FromBits,
  isBytesLike,
  isObjectLike,
  toUint8Array,
  u32ArraysEqual,
} from './kernel-common.mjs';
import { mergeApr1Rules } from './kernel-rules.mjs';
import {
  collectTreeEntries,
  encodeTreeV2,
  normalizeResolverViewport,
} from './kernel-tree-encode.mjs';
import {
  decodeSideTables,
  inspectStyleKernelContentExports,
  inspectStyleKernelCustomPropsExports,
  inspectStyleKernelExtrasExports,
  readStyleKernelContentTable,
  readStyleKernelCustomPropsTable,
  readStyleKernelExtrasTable,
} from '../air-contracts/style-side-tables-kernel-codec.mjs';
import {
  createStyleCoreAdapter,
  isStyleCoreAdapter,
} from './style-core-adapter.mjs';
import { normalizePseudoElement } from './selector.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  resolveValueCoreAdapter,
} from './value-core-adapter.mjs';
import {
  SIDE_TABLE_KIND,
  SIDE_TABLE_REF_WORD,
  SIDE_V2_ANIMATION_ENTRY_KIND,
  SIDE_V2_ANIMATION_DIRECTION,
  SIDE_V2_ANGLE_UNIT,
  SIDE_V2_AXIS_KIND,
  SIDE_V2_BG_LAYER_KIND,
  SIDE_V2_BORDER_COLLAPSE,
  SIDE_V2_CAPTION_SIDE,
  SIDE_V2_CLIP_KIND,
  SIDE_V2_CLIP_RADIUS_KEYWORD,
  SIDE_V2_EASING_KIND,
  SIDE_V2_EASING_KEYWORD,
  SIDE_V2_EMPTY_CELLS,
  SIDE_V2_FILL_MODE,
  SIDE_V2_FILL_RULE,
  SIDE_V2_FILTER_KIND,
  SIDE_V2_FLEX_BASIS_KIND,
  SIDE_V2_FONT_VARIANT_NUMERIC_BITS,
  SIDE_V2_GRADIENT_KIND,
  SIDE_V2_GRADIENT_SHAPE,
  SIDE_V2_GRADIENT_SIZE,
  SIDE_V2_GRID_AXIS,
  SIDE_V2_GRID_AUTO_FLOW,
  SIDE_V2_GRID_TRACK_KIND,
  SIDE_V2_OBJECT_FIT,
  SIDE_V2_PLAY_STATE,
  SIDE_V2_POSITION_KEYWORD,
  SIDE_V2_SHADOW_TARGET,
  SIDE_V2_STEPS_POSITION,
  SIDE_V2_TABLE_LAYOUT,
  SIDE_V2_UNIT,
} from '../air-contracts/style-side-tables-core.mjs';
import {
  STYLE_V2_ENUM,
  STYLE_V2_KIND,
  STYLE_V2_REV1_TEXT_OVERFLOW,
  STYLE_V2_REV1_VERTICAL_ALIGN_UNIT,
  STYLE_V2_REV1_WORD,
  STYLE_V2_REV3_FLAG,
  STYLE_V2_REV3_WORD,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
} from '../air-contracts/style-record-v2.mjs';
import { DIRTY_MASK, mergeDirtyMask } from '../air-contracts/vnode-contract.mjs';

const INITIAL = {
  fill: '#000000', stroke: 'none', opacity: '1', 'fill-opacity': '1', 'stroke-opacity': '1',
  'stroke-width': '1px', 'stop-opacity': '1', 'flood-opacity': '1', 'font-size': 'medium',
  'font-family': 'serif', 'font-weight': '400', 'font-style': 'normal', 'letter-spacing': 'normal',
  'word-spacing': 'normal', 'text-anchor': 'start', 'stroke-dasharray': 'none',
  'stroke-dashoffset': '0', 'stroke-linecap': 'butt', 'stroke-linejoin': 'miter',
  'stroke-miterlimit': '4', 'fill-rule': 'nonzero', 'clip-rule': 'nonzero', visibility: 'visible',
  'text-decoration': 'none', 'paint-order': 'normal', 'vector-effect': 'none',
  'shape-rendering': 'auto', 'text-rendering': 'auto', 'image-rendering': 'auto',
  'color-interpolation': 'sRGB', 'color-rendering': 'auto', 'pointer-events': 'visiblePainted',
  'dominant-baseline': 'auto', 'alignment-baseline': 'baseline', 'baseline-shift': 'baseline',
  'mix-blend-mode': 'normal', display: 'inline', overflow: 'visible', 'clip-path': 'none',
  mask: 'none', filter: 'none', 'marker-start': 'none', 'marker-mid': 'none', 'marker-end': 'none',
  cursor: 'auto', 'font-variant-numeric': 'normal', 'stop-color': '#000000',
  'flood-color': '#000000', 'lighting-color': '#ffffff',
};
const NON_INHERITED = {
  opacity: 1, overflow: 1, 'clip-path': 1, mask: 1, filter: 1,
  'marker-start': 1, 'marker-mid': 1, 'marker-end': 1, 'mix-blend-mode': 1, display: 1,
};
const KW_CANON = {
  crispedges: 'crispEdges', geometricprecision: 'geometricPrecision', optimizespeed: 'optimizeSpeed',
  optimizelegibility: 'optimizeLegibility', optimizequality: 'optimizeQuality', srgb: 'sRGB',
  linearrgb: 'linearRGB', visiblepainted: 'visiblePainted', visiblefill: 'visibleFill',
  visiblestroke: 'visibleStroke',
};

export const STYLE_KERNEL_RESOLVER_FACADE = STYLE_KERNEL_RESOLVER_NAME;
/** Preferred (highest) schema rev the facade emits; negotiated down to 2 at
 * construction when the kernel binding rejects AST1 header bit5. */
export const STYLE_KERNEL_RESOLVER_SCHEMA_REV = 3;

const WASM_SOURCE_KEYS = Object.freeze([
  'wasmBytes',
  'embeddedBytes',
  'styleKernelWasmBytes',
  'bytes',
  'wasm',
  'wasmModule',
  'styleKernelWasmModule',
  'module',
  'loadBytes',
  'loadWasmBytes',
]);
const BINDING_KEYS = Object.freeze([
  'core',
  'styleCore',
  'styleKernelCore',
  'unifiedCore',
  'exports',
  'wasmExports',
  'styleKernelExports',
  'coreExports',
  'styleExports',
  'styleWasmExports',
  'instance',
  'wasmInstance',
  'styleKernelInstance',
  'styleInstance',
  'styleWasmInstance',
  'memory',
  'sharedMemory',
  'wasmMemory',
  'styleKernelMemory',
  'styleMemory',
  'coreMemory',
  'capabilities',
  'airCoreCapabilities',
]);

/** Every option key that names a kernel source (`prebuilt` bridge/adapter included). */
export const STYLE_KERNEL_RESOLVER_BINDING_KEYS = Object.freeze([
  ...WASM_SOURCE_KEYS,
  ...BINDING_KEYS,
  'bridge',
  'adapter',
]);

const VERTICAL_ALIGN_KEYWORDS = Object.freeze({
  1: 'baseline',
  2: 'middle',
  3: 'top',
  4: 'bottom',
  5: 'text-top',
  6: 'text-bottom',
  7: 'sub',
  8: 'super',
});

const VERTICAL_ALIGN_UNIT_SUFFIX = Object.freeze({
  [STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.px]: 'px',
  [STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.percent]: '%',
  [STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.em]: 'em',
  [STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.rem]: 'rem',
  [STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.vw]: 'vw',
  [STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.vh]: 'vh',
});

const FLEX_BASIS_UNIT_NAME = Object.freeze({
  [STYLE_V2_UNIT.px]: 'px',
  [STYLE_V2_UNIT.percent]: '%',
  [STYLE_V2_UNIT.em]: 'em',
  [STYLE_V2_UNIT.rem]: 'rem',
  [STYLE_V2_UNIT.vw]: 'vw',
  [STYLE_V2_UNIT.vh]: 'vh',
});

const TABLE_LAYOUT_KEYWORD = Object.freeze({
  [SIDE_V2_TABLE_LAYOUT.auto]: 'auto',
  [SIDE_V2_TABLE_LAYOUT.fixed]: 'fixed',
});
const BORDER_COLLAPSE_KEYWORD = Object.freeze({
  [SIDE_V2_BORDER_COLLAPSE.separate]: 'separate',
  [SIDE_V2_BORDER_COLLAPSE.collapse]: 'collapse',
});
const CAPTION_SIDE_KEYWORD = Object.freeze({
  [SIDE_V2_CAPTION_SIDE.top]: 'top',
  [SIDE_V2_CAPTION_SIDE.bottom]: 'bottom',
  [SIDE_V2_CAPTION_SIDE.left]: 'left',
  [SIDE_V2_CAPTION_SIDE.right]: 'right',
});
const EMPTY_CELLS_KEYWORD = Object.freeze({
  [SIDE_V2_EMPTY_CELLS.show]: 'show',
  [SIDE_V2_EMPTY_CELLS.hide]: 'hide',
});

const TEXT_OVERFLOW_KEYWORD = Object.freeze({
  [STYLE_V2_REV1_TEXT_OVERFLOW.clip]: 'clip',
  [STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis]: 'ellipsis',
});

// ADR-030 terminal boundary (M534): these members stay fail-closed rather than
// being shimmed in JS. Each is either a retired v1 channel, host DOM data, or
// has no v2/UST1 kernel carrier — see the module header for the per-member
// rationale. `getStyleRecordV2SideTables()` is the genuine v2 side-table
// accessor; `getComputedBox()` serves the representable box-extras subset.
const UNSUPPORTED_METHOD_REASONS = Object.freeze({
  getBoxExtras: 'kernel emits no legacy BoxExtras record; read getComputedBox() or getStyleRecordV2SideTables() rows instead',
  getTableSpan: 'table span is host DOM data (colspan/rowspan), not a kernel style output',
  getCalcLengths: 'kernel emits no calc-length decomposition channel (calc() is folded into v2 length words)',
  getSideTables: 'kernel emits v2 side tables only; use getStyleRecordV2SideTables()',
  setRules: 'rules are APR1 bytes fixed at construction (no runtime APR1 encoder); create a new resolver with the new APR1 bytes',
});

// Mirrors STYLE_V2_PAINT_WORD (Rust typed_style_v2 words 86..107 emitted by air_style_resolve).
const V2_PAINT_LETTER_SPACING = 105;
const V2_PAINT_FONT_WEIGHT = 106;

// Shared frozen result for nodes whose four margin sides are all non-auto.
const ALL_FALSE_MARGIN_AUTO = Object.freeze({ top: false, right: false, bottom: false, left: false });

// SCX1 math carrier properties, in kernel emission order.
const MATH_LENGTH_PROPERTIES = Object.freeze([
  'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'left', 'right', 'top', 'bottom',
]);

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

function requireMathValueCoreAdapter() {
  const adapter = resolveValueCoreAdapter();
  if (adapter === null || adapter === undefined) {
    throw new ValueCoreAdapterError(
      'value core adapter: evaluateCalc requires a bound value core adapter (no JS fallback)',
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      { operation: 'evaluateCalc', reason: 'adapter-unbound' },
    );
  }
  return adapter;
}

// Decompose one raw CSS math expression into the linear branch table the
// layout engine folds against the containing block: every branch argument is
// evaluated by the bound value-core `evaluateCalc` kernel at percent bases
// 0/100/200; a branch is linear in % when f(200) == f(0) + 2*(f(100)-f(0)).
function decomposeMathLength(raw, adapter, ctx) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  const m = /^(min|max|clamp|calc)\s*\(/i.exec(text);
  if (!m) return null;
  const type = m[1].toLowerCase();
  const evalExpr = (expr, percentBase) => {
    const res = adapter.evaluateCalc(expr, {
      parentFontSize: ctx.parentFontSize,
      rootFontSize: ctx.rootFontSize,
      viewport: ctx.viewport,
      percentBase,
    });
    return res && res.unit === 'px' && Number.isFinite(res.value) ? res.value : null;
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

function reverseKeywordTable(table) {
  const out = {};
  for (const key of Object.keys(table)) {
    const code = table[key];
    if (code !== 0 && out[code] === undefined) out[code] = key;
  }
  return Object.freeze(out);
}

const ALIGNMENT_KEYWORD_BY_CODE = reverseKeywordTable(STYLE_V2_ENUM.alignment);
const TEXT_ALIGN_KEYWORD_BY_CODE = reverseKeywordTable(STYLE_V2_ENUM.textAlign);
const WHITE_SPACE_KEYWORD_BY_CODE = reverseKeywordTable(STYLE_V2_ENUM.whiteSpace);

const SIDE_LENGTH_UNIT_NAME = Object.freeze({
  [SIDE_V2_UNIT.px]: 'px',
  [SIDE_V2_UNIT.percent]: '%',
  [SIDE_V2_UNIT.em]: 'em',
  [SIDE_V2_UNIT.rem]: 'rem',
  [SIDE_V2_UNIT.vw]: 'vw',
  [SIDE_V2_UNIT.vh]: 'vh',
  [SIDE_V2_UNIT.ch]: 'ch',
});

const GRADIENT_TYPE_BY_KIND = Object.freeze({
  [SIDE_V2_GRADIENT_KIND.linear]: 'linear',
  [SIDE_V2_GRADIENT_KIND.radial]: 'radial',
  [SIDE_V2_GRADIENT_KIND.conic]: 'conic',
  [SIDE_V2_GRADIENT_KIND.repeatingLinear]: 'linear',
  [SIDE_V2_GRADIENT_KIND.repeatingRadial]: 'radial',
  [SIDE_V2_GRADIENT_KIND.repeatingConic]: 'conic',
});
const GRADIENT_SIZE_KEYWORD_BY_CODE = Object.freeze({
  [SIDE_V2_GRADIENT_SIZE.closestSide]: 'closest-side',
  [SIDE_V2_GRADIENT_SIZE.farthestSide]: 'farthest-side',
  [SIDE_V2_GRADIENT_SIZE.closestCorner]: 'closest-corner',
  [SIDE_V2_GRADIENT_SIZE.farthestCorner]: 'farthest-corner',
});
const POSITION_KEYWORD_BY_CODE = Object.freeze({
  [SIDE_V2_POSITION_KEYWORD.left]: 'left',
  [SIDE_V2_POSITION_KEYWORD.right]: 'right',
  [SIDE_V2_POSITION_KEYWORD.top]: 'top',
  [SIDE_V2_POSITION_KEYWORD.bottom]: 'bottom',
  [SIDE_V2_POSITION_KEYWORD.center]: 'center',
});
const CLIP_RADIUS_KEYWORD_BY_CODE = Object.freeze({
  [SIDE_V2_CLIP_RADIUS_KEYWORD.closestSide]: 'closest-side',
  [SIDE_V2_CLIP_RADIUS_KEYWORD.farthestSide]: 'farthest-side',
  [SIDE_V2_CLIP_RADIUS_KEYWORD.closestCorner]: 'closest-corner',
  [SIDE_V2_CLIP_RADIUS_KEYWORD.farthestCorner]: 'farthest-corner',
});
const EASING_KEYWORD_BY_CODE = Object.freeze({
  [SIDE_V2_EASING_KEYWORD.linear]: 'linear',
  [SIDE_V2_EASING_KEYWORD.ease]: 'ease',
  [SIDE_V2_EASING_KEYWORD.easeIn]: 'ease-in',
  [SIDE_V2_EASING_KEYWORD.easeOut]: 'ease-out',
  [SIDE_V2_EASING_KEYWORD.easeInOut]: 'ease-in-out',
  [SIDE_V2_EASING_KEYWORD.stepStart]: 'step-start',
  [SIDE_V2_EASING_KEYWORD.stepEnd]: 'step-end',
});
const STEPS_POSITION_BY_CODE = Object.freeze({
  [SIDE_V2_STEPS_POSITION.jumpStart]: 'jump-start',
  [SIDE_V2_STEPS_POSITION.jumpEnd]: 'jump-end',
  [SIDE_V2_STEPS_POSITION.jumpNone]: 'jump-none',
  [SIDE_V2_STEPS_POSITION.jumpBoth]: 'jump-both',
  [SIDE_V2_STEPS_POSITION.start]: 'start',
  [SIDE_V2_STEPS_POSITION.end]: 'end',
});
const ANIMATION_DIRECTION_BY_CODE = Object.freeze({
  [SIDE_V2_ANIMATION_DIRECTION.normal]: 'normal',
  [SIDE_V2_ANIMATION_DIRECTION.reverse]: 'reverse',
  [SIDE_V2_ANIMATION_DIRECTION.alternate]: 'alternate',
  [SIDE_V2_ANIMATION_DIRECTION.alternateReverse]: 'alternate-reverse',
});
const FILL_MODE_BY_CODE = Object.freeze({
  [SIDE_V2_FILL_MODE.none]: 'none',
  [SIDE_V2_FILL_MODE.forwards]: 'forwards',
  [SIDE_V2_FILL_MODE.backwards]: 'backwards',
  [SIDE_V2_FILL_MODE.both]: 'both',
});
const PLAY_STATE_BY_CODE = Object.freeze({
  [SIDE_V2_PLAY_STATE.running]: 'running',
  [SIDE_V2_PLAY_STATE.paused]: 'paused',
});
const FONT_STYLE_BY_CODE = Object.freeze({ 1: 'normal', 2: 'italic', 3: 'oblique' });
const WORD_BREAK_BY_CODE = Object.freeze({ 1: 'normal', 2: 'break-all', 3: 'keep-all', 4: 'break-word' });
const OVERFLOW_WRAP_BY_CODE = Object.freeze({ 1: 'normal', 2: 'break-word', 3: 'anywhere' });
const OBJECT_FIT_BY_CODE = Object.freeze({
  [SIDE_V2_OBJECT_FIT.fill]: 'fill',
  [SIDE_V2_OBJECT_FIT.contain]: 'contain',
  [SIDE_V2_OBJECT_FIT.cover]: 'cover',
  [SIDE_V2_OBJECT_FIT.none]: 'none',
  [SIDE_V2_OBJECT_FIT.scaleDown]: 'scale-down',
});
const CLIP_TYPE_BY_KIND = Object.freeze({
  [SIDE_V2_CLIP_KIND.polygon]: 'polygon',
  [SIDE_V2_CLIP_KIND.inset]: 'inset',
  [SIDE_V2_CLIP_KIND.circle]: 'circle',
  [SIDE_V2_CLIP_KIND.ellipse]: 'ellipse',
});
const CLIP_FILL_RULE_BY_CODE = Object.freeze({
  0: 'nonzero',
  [SIDE_V2_FILL_RULE.nonzero]: 'nonzero',
  [SIDE_V2_FILL_RULE.evenodd]: 'evenodd',
});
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
const GRID_REPEAT_KIND = Object.freeze({ 1: 'integer', 2: 'auto-fill', 3: 'auto-fit' });
const GRID_LINE_KIND = Object.freeze({ 0: 'auto', 1: 'integer', 2: 'span', 3: 'named', 4: 'spanNamed' });
const GRID_AUTO_FLOW_COLUMN = SIDE_V2_GRID_AUTO_FLOW.column;
const GRID_AUTO_FLOW_DENSE = SIDE_V2_GRID_AUTO_FLOW.dense;

function linearCalcExpression(value, pxTerm) {
  const pct = formatNumber(value);
  const px = pxTerm === undefined ? 0 : pxTerm;
  const inner = px === 0
    ? `${pct}%`
    : (px > 0 ? `${pct}% + ${formatNumber(px)}px` : `${pct}% - ${formatNumber(-px)}px`);
  return `calc(${inner})`;
}

function sideLengthCss(length) {
  if (!length || typeof length !== 'object') return null;
  const unit = length.unit >>> 0;
  if (unit === SIDE_V2_UNIT.linear) {
    const value = Number(length.value);
    const pxTerm = length.pxTerm === undefined ? 0 : Number(length.pxTerm);
    if (!Number.isFinite(value) || !Number.isFinite(pxTerm)) return null;
    return linearCalcExpression(value, pxTerm);
  }
  const name = SIDE_LENGTH_UNIT_NAME[unit];
  if (name === undefined) return null;
  return `${formatNumber(length.value)}${name}`;
}

function axisPositionToCss(axis) {
  if (!axis || typeof axis !== 'object') return null;
  const kind = axis.kind >>> 0;
  if (kind === SIDE_V2_AXIS_KIND.keyword) return POSITION_KEYWORD_BY_CODE[axis.keyword >>> 0];
  if (kind === SIDE_V2_AXIS_KIND.length) return sideLengthCss(axis);
  if (kind === SIDE_V2_AXIS_KIND.edgeOffset) {
    const keyword = POSITION_KEYWORD_BY_CODE[axis.keyword >>> 0];
    const length = sideLengthCss(axis);
    return keyword === undefined || length === null ? null : `${keyword} ${length}`;
  }
  return null;
}

function clipLengthToken(length) {
  if (!length || typeof length !== 'object') return null;
  const unit = length.unit >>> 0;
  if (unit === SIDE_V2_UNIT.linear) {
    const pct = Number(length.value);
    const pxTerm = length.pxTerm === undefined ? 0 : Number(length.pxTerm);
    if (!Number.isFinite(pct) || !Number.isFinite(pxTerm)) return null;
    if (pxTerm === 0) return { type: 'length', value: pct === 0 ? 0 : pct, unit: '%' };
    if (pct === 0) return { type: 'length', value: pxTerm === 0 ? 0 : pxTerm, unit: 'px' };
    return { type: 'length', value: 0, unit: 'calc', expression: linearCalcExpression(pct, pxTerm) };
  }
  const name = SIDE_LENGTH_UNIT_NAME[unit];
  if (name === undefined) return null;
  const value = length.value;
  return { type: 'length', value: value === 0 ? 0 : value, unit: name };
}

function clipRadiusFromRow(radius) {
  if (!radius || typeof radius !== 'object') return { type: 'keyword', value: 'closest-side' };
  const kind = radius.kind >>> 0;
  if (kind === 1) {
    const token = clipLengthToken(radius);
    if (token !== null) return token;
  }
  if (kind === 2) {
    const keyword = CLIP_RADIUS_KEYWORD_BY_CODE[radius.keyword >>> 0];
    if (keyword !== undefined) return { type: 'keyword', value: keyword };
  }
  return { type: 'keyword', value: 'closest-side' };
}

function clipPositionFromAxis(axis) {
  if (!axis || typeof axis !== 'object') return { type: 'keyword', value: 'center' };
  const kind = axis.kind >>> 0;
  if (kind === SIDE_V2_AXIS_KIND.keyword) {
    const keyword = POSITION_KEYWORD_BY_CODE[axis.keyword >>> 0];
    if (keyword !== undefined) return { type: 'keyword', value: keyword };
  }
  if (kind === SIDE_V2_AXIS_KIND.length) {
    const token = clipLengthToken(axis);
    if (token !== null) return token;
  }
  if (kind === SIDE_V2_AXIS_KIND.edgeOffset) {
    const keyword = POSITION_KEYWORD_BY_CODE[axis.keyword >>> 0];
    const offset = clipLengthToken(axis);
    if (keyword !== undefined && offset !== null) return { type: 'offset', keyword, offset };
  }
  return { type: 'keyword', value: 'center' };
}

function gradientStopFromRow(stop) {
  const color = stop.color;
  const out = {
    color: { r: color[0], g: color[1], b: color[2], a: color[3] },
  };
  const offset = stop.offset || { value: 0, unit: 0 };
  const unit = offset.unit >>> 0;
  if (unit === SIDE_V2_UNIT.percent) {
    out.position = offset.value / 100;
  } else if (unit === SIDE_V2_UNIT.unset) {
    out.position = null;
  } else if (unit === SIDE_V2_UNIT.linear) {
    out.position = null;
    const pxTerm = offset.pxTerm === undefined ? 0 : offset.pxTerm;
    out.length = { value: 0, unit: 'calc', expression: linearCalcExpression(offset.value, pxTerm) };
  } else {
    out.position = null;
    const name = SIDE_LENGTH_UNIT_NAME[unit];
    if (name !== undefined) out.length = { value: offset.value, unit: name };
  }
  return out;
}

function gradientAngleDegrees(angle) {
  if (!angle || typeof angle !== 'object') return null;
  const unit = angle.unit >>> 0;
  if (unit === SIDE_V2_ANGLE_UNIT.unset) return null;
  const value = angle.value;
  if (!Number.isFinite(value)) return null;
  if (unit === SIDE_V2_ANGLE_UNIT.deg) return value;
  if (unit === SIDE_V2_ANGLE_UNIT.rad) return (value * 180) / Math.PI;
  if (unit === SIDE_V2_ANGLE_UNIT.grad) return value * 0.9;
  if (unit === SIDE_V2_ANGLE_UNIT.turn) return value * 360;
  return null;
}

function gradientCenterIsDefault(center) {
  if (!center || typeof center !== 'object') return true;
  const isDefaultAxis = (len) => {
    if (!len || typeof len !== 'object') return true;
    const unit = len.unit >>> 0;
    if (unit === SIDE_V2_UNIT.unset) return true;
    return unit === SIDE_V2_UNIT.percent && len.value === 50;
  };
  return isDefaultAxis(center.x) && isDefaultAxis(center.y);
}

// Gradient rows carry parsed geometry (shape/size/center), not the authored
// descriptor text: the descriptor below is a canonical reconstruction and may
// differ verbatim from the JS parser's raw lowercased descriptor.
function gradientDescriptorFromRow(row, type) {
  const center = row.center || null;
  const at = gradientCenterIsDefault(center)
    ? null
    : `at ${sideLengthCss(center.x)} ${sideLengthCss(center.y)}`;
  if (type === 'conic') return at;
  const shape = row.shape >>> 0;
  const sizeKind = row.sizeKind >>> 0;
  const defaultRadial = shape === SIDE_V2_GRADIENT_SHAPE.ellipse
    && sizeKind === SIDE_V2_GRADIENT_SIZE.farthestCorner
    && at === null;
  if (defaultRadial) return null;
  const tokens = [];
  if (shape === SIDE_V2_GRADIENT_SHAPE.circle) tokens.push('circle');
  else if (shape === SIDE_V2_GRADIENT_SHAPE.ellipse) tokens.push('ellipse');
  if (sizeKind === SIDE_V2_GRADIENT_SIZE.explicit) {
    const sizeX = sideLengthCss(row.sizeX);
    const sizeY = sideLengthCss(row.sizeY);
    if (sizeX !== null) tokens.push(sizeX);
    if (sizeY !== null) tokens.push(sizeY);
  } else if (sizeKind !== SIDE_V2_GRADIENT_SIZE.unset
    && sizeKind !== SIDE_V2_GRADIENT_SIZE.farthestCorner) {
    const keyword = GRADIENT_SIZE_KEYWORD_BY_CODE[sizeKind];
    if (keyword !== undefined) tokens.push(keyword);
  }
  if (at !== null) tokens.push(at);
  return tokens.length === 0 ? null : tokens.join(' ');
}

function reconstructGradient(row) {
  if (!row || typeof row !== 'object') return null;
  const kind = row.kind >>> 0;
  const type = GRADIENT_TYPE_BY_KIND[kind];
  if (type === undefined) return null;
  const repeating = kind === SIDE_V2_GRADIENT_KIND.repeatingLinear
    || kind === SIDE_V2_GRADIENT_KIND.repeatingRadial
    || kind === SIDE_V2_GRADIENT_KIND.repeatingConic;
  const stops = Array.isArray(row.stops) ? row.stops.map(gradientStopFromRow) : [];
  const out = { type };
  if (repeating) out.repeating = true;
  if (type === 'linear') {
    out.angle = gradientAngleDegrees(row.angle);
    out.stops = stops;
    return out;
  }
  if (type === 'conic') {
    out.angle = gradientAngleDegrees(row.angle);
    out.descriptor = gradientDescriptorFromRow(row, type);
    out.stops = stops;
    return out;
  }
  out.descriptor = gradientDescriptorFromRow(row, type);
  out.stops = stops;
  return out;
}

function reconstructBackgroundLayers(row, sideTables) {
  const ref = row[SIDE_TABLE_REF_WORD.backgroundLayers] >>> 0;
  if (ref === 0) return null;
  const table = sideTables ? sideTables.backgroundLayers : null;
  const layersRow = Array.isArray(table) ? table[ref - 1] : null;
  if (!layersRow || !Array.isArray(layersRow.layers)) return null;
  const gradients = sideTables.gradients || [];
  const images = sideTables.images || [];
  const resources = sideTables.resources || [];
  return layersRow.layers.map((layer) => {
    const kind = layer.kind >>> 0;
    if (kind === SIDE_V2_BG_LAYER_KIND.gradient) {
      const gradientRow = gradients[layer.gradientRef - 1];
      return { type: 'gradient', gradient: reconstructGradient(gradientRow) };
    }
    if (kind === SIDE_V2_BG_LAYER_KIND.image) {
      const imageRow = images[layer.imageRef - 1];
      const url = imageRow && (imageRow.resourceId >>> 0) !== 0
        ? resources[(imageRow.resourceId >>> 0) - 1]
        : '';
      return { type: 'url', url: url === undefined ? '' : url };
    }
    return { type: 'unknown', kind };
  });
}

function reconstructShadowLayers(shadowRow) {
  return (shadowRow.layers || []).map((layer) => ({
    offsetX: layer.offsetX,
    offsetY: layer.offsetY,
    blur: layer.blur,
    spread: layer.spread,
    color: { r: layer.color[0], g: layer.color[1], b: layer.color[2], a: layer.color[3] },
    inset: layer.inset === true,
  }));
}

function reconstructShadows(row, sideTables) {
  const ref = row[SIDE_TABLE_REF_WORD.shadows] >>> 0;
  if (ref === 0) return { boxShadow: [], textShadow: [], shadowRef: 0xffffffff };
  const table = sideTables ? sideTables.shadows : null;
  const shadowRow = Array.isArray(table) ? table[ref - 1] : null;
  if (!shadowRow) return { boxShadow: [], textShadow: [], shadowRef: 0xffffffff };
  const all = reconstructShadowLayers(shadowRow);
  const target = shadowRow.target >>> 0;
  let boxShadow = [];
  let textShadow = [];
  if (target === SIDE_V2_SHADOW_TARGET.box) boxShadow = all;
  else if (target === SIDE_V2_SHADOW_TARGET.text) textShadow = all;
  else if (target === SIDE_V2_SHADOW_TARGET.combined) {
    const boxCount = shadowRow.boxLayers >>> 0;
    boxShadow = all.slice(0, boxCount);
    textShadow = all.slice(boxCount);
  }
  return { boxShadow, textShadow, shadowRef: ref };
}

function easingTimingString(entry) {
  const kind = entry.easingKind >>> 0;
  if (kind === SIDE_V2_EASING_KIND.keyword) {
    return EASING_KEYWORD_BY_CODE[entry.easingKeyword >>> 0] || 'ease';
  }
  if (kind === SIDE_V2_EASING_KIND.cubicBezier) {
    return `cubic-bezier(${formatNumber(entry.bezierX1)}, ${formatNumber(entry.bezierY1)}, ${formatNumber(entry.bezierX2)}, ${formatNumber(entry.bezierY2)})`;
  }
  if (kind === SIDE_V2_EASING_KIND.steps) {
    const position = STEPS_POSITION_BY_CODE[entry.stepsPosition >>> 0] || 'end';
    return `steps(${entry.stepsCount >>> 0}, ${position})`;
  }
  if (kind === SIDE_V2_EASING_KIND.linearStops) {
    const stops = Array.isArray(entry.easingStops) ? entry.easingStops : [];
    return `linear(${stops.map((value) => formatNumber(value)).join(', ')})`;
  }
  return 'ease';
}

function reconstructAnimationStyle(row, sideTables) {
  const ref = row[SIDE_TABLE_REF_WORD.animations] >>> 0;
  if (ref === 0) return null;
  const table = sideTables ? sideTables.animations : null;
  const animRow = Array.isArray(table) ? table[ref - 1] : null;
  if (!animRow || !Array.isArray(animRow.entries)) return null;
  const keyframes = sideTables.keyframes || [];
  const properties = sideTables.properties || [];
  const animations = [];
  const transitions = [];
  for (const entry of animRow.entries) {
    const kind = entry.entryKind >>> 0;
    const timingFunction = easingTimingString(entry);
    if (kind === SIDE_V2_ANIMATION_ENTRY_KIND.animation) {
      const nameRef = entry.keyframesRef >>> 0;
      animations.push({
        name: nameRef === 0 ? null : (keyframes[nameRef - 1] === undefined ? null : keyframes[nameRef - 1]),
        duration: entry.duration,
        delay: entry.delay,
        timingFunction,
        iterationCount: (entry.iterationKind >>> 0) === 2 ? 'infinite' : entry.iterationCount,
        direction: ANIMATION_DIRECTION_BY_CODE[entry.direction >>> 0],
        fillMode: FILL_MODE_BY_CODE[entry.fillMode >>> 0],
        playState: PLAY_STATE_BY_CODE[entry.playState >>> 0],
      });
    } else if (kind === SIDE_V2_ANIMATION_ENTRY_KIND.transition) {
      const propertyRef = entry.propertyId >>> 0;
      transitions.push({
        property: propertyRef === 0 ? null : (properties[propertyRef - 1] === undefined ? null : properties[propertyRef - 1]),
        duration: entry.duration,
        delay: entry.delay,
        timingFunction,
      });
    }
  }
  const animationsOut = animations.length === 0 ? null : (animations.length === 1 ? animations[0] : animations);
  const transitionsOut = transitions.length === 0 ? null : (transitions.length === 1 ? transitions[0] : transitions);
  if (animationsOut === null && transitionsOut === null) return null;
  return { animations: animationsOut, transitions: transitionsOut };
}

function trackFromRow(node, gridLineNames) {
  const kind = node.kind >>> 0;
  switch (kind) {
    case SIDE_V2_GRID_TRACK_KIND.auto:
      return { type: 'auto' };
    case SIDE_V2_GRID_TRACK_KIND.length: {
      const unit = node.unit >>> 0;
      if (unit === SIDE_V2_UNIT.linear) {
        const pxTerm = node.pxTerm === undefined ? 0 : node.pxTerm;
        return { type: 'length', unit: 'calc', value: 0, expression: linearCalcExpression(node.value, pxTerm) };
      }
      const unitName = SIDE_LENGTH_UNIT_NAME[unit];
      if (unitName === undefined) return { type: 'length', unit: 'px', value: node.value };
      return { type: 'length', unit: unitName, value: node.value };
    }
    case SIDE_V2_GRID_TRACK_KIND.fr:
      return { type: 'fr', value: node.value };
    case SIDE_V2_GRID_TRACK_KIND.minContent:
      return { type: 'min-content' };
    case SIDE_V2_GRID_TRACK_KIND.maxContent:
      return { type: 'max-content' };
    case SIDE_V2_GRID_TRACK_KIND.minmax:
      return {
        type: 'minmax',
        min: trackFromRow(node.min, gridLineNames),
        max: trackFromRow(node.max, gridLineNames),
      };
    case SIDE_V2_GRID_TRACK_KIND.fitContent:
      return { type: 'fit-content', value: trackFromRow(node.fitValue, gridLineNames) };
    case SIDE_V2_GRID_TRACK_KIND.repeat: {
      const repeatKind = node.countKind >>> 0;
      let count;
      if (repeatKind === 2) count = 'auto-fill';
      else if (repeatKind === 3) count = 'auto-fit';
      else count = node.count >>> 0;
      return {
        type: 'repeat',
        count,
        tracks: (node.tracks || []).map((child) => trackFromRow(child, gridLineNames)),
      };
    }
    case SIDE_V2_GRID_TRACK_KIND.lineNames: {
      const names = [];
      for (const id of node.nameIds || []) {
        const value = gridLineNames[(id >>> 0) - 1];
        if (typeof value === 'string') names.push(value);
      }
      return { type: 'line-names', names };
    }
    default:
      return { type: 'auto' };
  }
}

function gridLineFromRow(line, gridLineNames) {
  if (!line || typeof line !== 'object') return 'auto';
  const kind = line.kind >>> 0;
  if (kind === 0) return 'auto';
  if (kind === 1) return String(line.value | 0);
  if (kind === 2) return `span ${line.value >>> 0}`;
  const name = gridLineNames[(line.name >>> 0) - 1];
  const nth = line.value | 0;
  if (kind === 3) {
    if (typeof name !== 'string') return 'auto';
    return nth === 1 ? name : `${name} ${nth}`;
  }
  if (kind === 4) {
    if (typeof name !== 'string') return 'auto';
    return nth === 1 ? `span ${name}` : `span ${nth} ${name}`;
  }
  return 'auto';
}

function reconstructGridStyle(gridRow, row, sideTables) {
  const gridLineNames = sideTables && Array.isArray(sideTables.gridLineNames)
    ? sideTables.gridLineNames
    : [];
  const axis = gridRow.axis >>> 0;
  const toTracks = (list) => (Array.isArray(list) ? list.map((node) => trackFromRow(node, gridLineNames)) : []);
  const templateColumns = axis === SIDE_V2_GRID_AXIS.rows
    ? []
    : toTracks(axis === SIDE_V2_GRID_AXIS.both ? gridRow.columnTracks : gridRow.tracks);
  const templateRows = axis === SIDE_V2_GRID_AXIS.columns
    ? []
    : toTracks(axis === SIDE_V2_GRID_AXIS.both ? gridRow.rowTracks : gridRow.tracks);
  const autoFlowBits = gridRow.autoFlow === undefined ? 0 : gridRow.autoFlow >>> 0;
  let autoFlow = 'row';
  if (autoFlowBits !== 0) {
    const parts = [];
    parts.push((autoFlowBits & GRID_AUTO_FLOW_COLUMN) !== 0 ? 'column' : 'row');
    if ((autoFlowBits & GRID_AUTO_FLOW_DENSE) !== 0) parts.push('dense');
    autoFlow = parts.join(' ');
  }
  const autoColumns = Array.isArray(gridRow.autoColumns) && gridRow.autoColumns.length > 0
    ? toTracks(gridRow.autoColumns)
    : [{ type: 'auto' }];
  const autoRows = Array.isArray(gridRow.autoRows) && gridRow.autoRows.length > 0
    ? toTracks(gridRow.autoRows)
    : [{ type: 'auto' }];
  const rowGap = (row[STYLE_V2_WORD.ROW_GAP_UNIT] >>> 0) === STYLE_V2_UNIT.px
    ? f32FromBits(row[STYLE_V2_WORD.ROW_GAP_VALUE])
    : 0;
  const columnGap = (row[STYLE_V2_WORD.COLUMN_GAP_UNIT] >>> 0) === STYLE_V2_UNIT.px
    ? f32FromBits(row[STYLE_V2_WORD.COLUMN_GAP_VALUE])
    : 0;
  return {
    templateColumns,
    templateRows,
    autoRows,
    autoColumns,
    autoFlow,
    columnGap,
    rowGap,
    justifyItems: ALIGNMENT_KEYWORD_BY_CODE[row[STYLE_V2_WORD.JUSTIFY_ITEMS] >>> 0],
    alignItems: ALIGNMENT_KEYWORD_BY_CODE[row[STYLE_V2_WORD.ALIGN_ITEMS] >>> 0],
    alignSelf: ALIGNMENT_KEYWORD_BY_CODE[row[STYLE_V2_WORD.ALIGN_SELF] >>> 0],
    justifySelf: ALIGNMENT_KEYWORD_BY_CODE[row[STYLE_V2_WORD.JUSTIFY_SELF] >>> 0],
    columnStart: gridLineFromRow(gridRow.columnStart, gridLineNames),
    columnEnd: gridLineFromRow(gridRow.columnEnd, gridLineNames),
    rowStart: gridLineFromRow(gridRow.rowStart, gridLineNames),
    rowEnd: gridLineFromRow(gridRow.rowEnd, gridLineNames),
  };
}

function reconstructClipPath(clipRow) {
  if (!clipRow) return null;
  const kind = clipRow.kind >>> 0;
  const type = CLIP_TYPE_BY_KIND[kind];
  if (type === undefined) return null;
  const out = { type };
  if (kind === SIDE_V2_CLIP_KIND.polygon) {
    out.fillRule = CLIP_FILL_RULE_BY_CODE[clipRow.fillRule >>> 0] || 'nonzero';
    out.points = (clipRow.points || []).map((point) => ({
      x: clipLengthToken(point.x),
      y: clipLengthToken(point.y),
    }));
    return out;
  }
  if (kind === SIDE_V2_CLIP_KIND.inset) {
    out.top = clipLengthToken(clipRow.insetTop);
    out.right = clipLengthToken(clipRow.insetRight);
    out.bottom = clipLengthToken(clipRow.insetBottom);
    out.left = clipLengthToken(clipRow.insetLeft);
    const horizontal = Array.isArray(clipRow.roundHorizontal) ? clipRow.roundHorizontal : [];
    const vertical = Array.isArray(clipRow.roundVertical) ? clipRow.roundVertical : [];
    out.round = horizontal.length === 0
      ? null
      : {
        horizontal: horizontal.map((len) => clipLengthToken(len)),
        vertical: vertical.length === 0 ? null : vertical.map((len) => clipLengthToken(len)),
      };
    return out;
  }
  const position = {
    x: clipPositionFromAxis(clipRow.positionX),
    y: clipPositionFromAxis(clipRow.positionY),
  };
  if (kind === SIDE_V2_CLIP_KIND.circle) {
    out.radius = clipRadiusFromRow(clipRow.radius);
    out.position = position;
    return out;
  }
  out.radiusX = clipRadiusFromRow(clipRow.radiusX);
  out.radiusY = clipRadiusFromRow(clipRow.radiusY);
  out.position = position;
  return out;
}

function reconstructFilterSteps(filterRow, sideTables) {
  if (!filterRow || !Array.isArray(filterRow.steps)) return [];
  const resources = sideTables && Array.isArray(sideTables.resources) ? sideTables.resources : [];
  const steps = [];
  for (const step of filterRow.steps) {
    const kind = step.kind >>> 0;
    const type = FILTER_TYPE_BY_KIND[kind];
    if (type === undefined) continue;
    if (kind === SIDE_V2_FILTER_KIND.url) {
      const id = step.resourceId >>> 0;
      steps.push({ type: 'url', url: id === 0 ? '' : (resources[id - 1] || '') });
      continue;
    }
    if (kind === SIDE_V2_FILTER_KIND.dropShadow) {
      const color = step.color;
      steps.push({
        type: 'drop-shadow',
        offsetX: step.offsetX,
        offsetY: step.offsetY,
        blur: step.blur,
        color: { r: color[0], g: color[1], b: color[2], a: color[3] },
      });
      continue;
    }
    steps.push({ type, value: step.value });
  }
  return steps;
}

function reconstructTransformOrigin(transformRow) {
  if (!transformRow) return null;
  const x = sideLengthCss(transformRow.originX);
  const y = sideLengthCss(transformRow.originY);
  const z = sideLengthCss(transformRow.originZ);
  if (x === null && y === null) return null;
  return { x, y, z };
}

function reconstructComputedBox(row, sideTables) {
  const imageRef = row[SIDE_TABLE_REF_WORD.images] >>> 0;
  let objectFit = 'fill';
  let objectPosition = '50% 50%';
  if (imageRef !== 0 && sideTables && Array.isArray(sideTables.images)) {
    const imageRow = sideTables.images[imageRef - 1];
    if (imageRow) {
      objectFit = OBJECT_FIT_BY_CODE[imageRow.objectFit >>> 0] || 'fill';
      const x = axisPositionToCss(imageRow.objectPositionX);
      const y = axisPositionToCss(imageRow.objectPositionY);
      objectPosition = x === null || y === null ? '50% 50%' : `${x} ${y}`;
    }
  }
  const clipRef = row[SIDE_TABLE_REF_WORD.clipShapes] >>> 0;
  const clipPath = clipRef === 0 || !sideTables || !Array.isArray(sideTables.clipShapes)
    ? null
    : reconstructClipPath(sideTables.clipShapes[clipRef - 1]);
  const filterRef = row[SIDE_TABLE_REF_WORD.filters] >>> 0;
  const filter = filterRef === 0 || !sideTables || !Array.isArray(sideTables.filters)
    ? []
    : reconstructFilterSteps(sideTables.filters[filterRef - 1], sideTables);
  const backdropRef = row[SIDE_TABLE_REF_WORD.backdropFilters] >>> 0;
  const backdropFilter = backdropRef === 0 || !sideTables || !Array.isArray(sideTables.backdropFilters)
    ? []
    : reconstructFilterSteps(sideTables.backdropFilters[backdropRef - 1], sideTables);
  const transformRef = row[SIDE_TABLE_REF_WORD.transforms] >>> 0;
  const transformOrigin = transformRef === 0 || !sideTables || !Array.isArray(sideTables.transforms)
    ? null
    : reconstructTransformOrigin(sideTables.transforms[transformRef - 1]);
  const extrasRef = row[SIDE_TABLE_REF_WORD.textExtras] >>> 0;
  let fontVariantNumeric = ['normal'];
  let fontStyle = 'normal';
  let whiteSpace = WHITE_SPACE_KEYWORD_BY_CODE[row[STYLE_V2_WORD.WHITE_SPACE] >>> 0] || 'normal';
  let wordBreak = 'normal';
  let overflowWrap = 'normal';
  let textStroke = null;
  let textFillColor = null;
  if (extrasRef !== 0 && sideTables && Array.isArray(sideTables.textExtras)) {
    const extras = sideTables.textExtras[extrasRef - 1];
    if (extras) {
      const mask = extras.fontVariantNumericMask >>> 0;
      fontVariantNumeric = [];
      for (const [bit, keyword] of FONT_VARIANT_BITS) {
        if ((mask & bit) !== 0) fontVariantNumeric.push(keyword);
      }
      if (fontVariantNumeric.length === 0) fontVariantNumeric = ['normal'];
      fontStyle = FONT_STYLE_BY_CODE[extras.fontStyle >>> 0] || 'normal';
      const ws = WHITE_SPACE_KEYWORD_BY_CODE[extras.whiteSpace >>> 0];
      if (ws !== undefined) whiteSpace = ws;
      wordBreak = WORD_BREAK_BY_CODE[extras.wordBreak >>> 0] || 'normal';
      overflowWrap = OVERFLOW_WRAP_BY_CODE[extras.overflowWrap >>> 0] || 'normal';
      textStroke = extras.hasTextStroke === true
        ? {
          width: extras.textStrokeWidth,
          color: {
            r: extras.textStrokeColor[0],
            g: extras.textStrokeColor[1],
            b: extras.textStrokeColor[2],
            a: extras.textStrokeColor[3],
          },
        }
        : null;
      textFillColor = extras.hasTextFillColor === true
        ? [extras.textFillColor[0], extras.textFillColor[1], extras.textFillColor[2], extras.textFillColor[3]]
        : null;
    }
  }
  const shadows = reconstructShadows(row, sideTables);
  const backgroundLayers = reconstructBackgroundLayers(row, sideTables);
  const animationStyle = reconstructAnimationStyle(row, sideTables);
  const backgroundClipText = ((row[STYLE_V2_REV3_WORD.EXTRAS_FLAGS] >>> 0) & STYLE_V2_REV3_FLAG.BACKGROUND_CLIP_TEXT_BIT) !== 0;
  const relevant = clipPath !== null
    || filter.length > 0
    || backdropFilter.length > 0
    || transformOrigin !== null
    || textStroke !== null
    || textFillColor !== null
    || shadows.boxShadow.length > 0
    || shadows.textShadow.length > 0
    || backgroundLayers !== null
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
    boxShadow: shadows.boxShadow,
    textShadow: shadows.textShadow,
    backgroundLayers,
    animationStyle,
    ...(backgroundClipText ? { backgroundClip: 'text' } : {}),
  };
}

function flexAlignSelfFromRow(row) {
  const alignSelfCode = row[STYLE_V2_WORD.ALIGN_SELF] >>> 0;
  if (alignSelfCode !== 0 && alignSelfCode !== STYLE_V2_ENUM.alignment.auto) {
    const keyword = ALIGNMENT_KEYWORD_BY_CODE[alignSelfCode];
    if (keyword !== undefined) return keyword;
  }
  return undefined;
}

function flexAlignContentFromRow(row) {
  const alignContentCode = row[STYLE_V2_WORD.ALIGN_CONTENT] >>> 0;
  if (alignContentCode !== 0) {
    const keyword = ALIGNMENT_KEYWORD_BY_CODE[alignContentCode];
    if (keyword !== undefined) return keyword;
  }
  return undefined;
}

function flexOrderFromRow(row) {
  if ((row[STYLE_V2_WORD.ORDER_KIND] >>> 0) === STYLE_V2_KIND.order.integer) {
    return row[STYLE_V2_WORD.ORDER_VALUE] | 0;
  }
  return undefined;
}

function flexFieldsFromRow(row) {
  const out = {};
  const alignSelf = flexAlignSelfFromRow(row);
  if (alignSelf !== undefined) out.alignSelf = alignSelf;
  const alignContent = flexAlignContentFromRow(row);
  if (alignContent !== undefined) out.alignContent = alignContent;
  const order = flexOrderFromRow(row);
  if (order !== undefined) out.order = order;
  return out;
}

function resolverError(message, code, details = {}) {
  return new StyleKernelResolverError(message, code, details);
}

function wrapKernelError(err, code, message, details = {}) {
  if (err instanceof StyleKernelResolverError) return err;
  const causeMessage = err && err.message ? String(err.message) : String(err);
  return new StyleKernelResolverError(`${message}: ${causeMessage}`, code, {
    ...details,
    cause: err,
    underlyingCode: err && err.code !== undefined ? err.code : null,
    status: err && err.status !== undefined ? err.status : null,
  });
}

function createEmptySideTables() {
  const tables = {};
  for (const kind of SIDE_TABLE_KIND) tables[kind] = [];
  tables.resources = [];
  tables.fontFamilies = [];
  tables.keyframes = [];
  tables.properties = [];
  return tables;
}

function verifySideRowCounts(sideTables, sideRowCounts) {
  if (!Array.isArray(sideRowCounts) || sideRowCounts.length !== SIDE_TABLE_KIND.length) {
    throw resolverError(
      `style kernel returned ${Array.isArray(sideRowCounts) ? sideRowCounts.length : 'no'} side-table row counts (expected ${SIDE_TABLE_KIND.length})`,
      STYLE_KERNEL_RESOLVER_ERROR.SIDE_TABLES_INVALID,
      { rowCounts: sideRowCounts },
    );
  }
  for (let kind = 0; kind < SIDE_TABLE_KIND.length; kind += 1) {
    const tableKind = SIDE_TABLE_KIND[kind];
    const rows = sideTables[tableKind];
    const decodedCount = Array.isArray(rows) ? rows.length : -1;
    const wasmCount = sideRowCounts[kind] >>> 0;
    if (decodedCount !== wasmCount) {
      throw resolverError(
        `side-table row count mismatch for ${tableKind}: wasm=${wasmCount} decoded=${decodedCount}`,
        STYLE_KERNEL_RESOLVER_ERROR.SIDE_TABLES_INVALID,
        { kind, table: tableKind, wasmCount, decodedCount },
      );
    }
  }
}

// M460: decoded UST1 side tables are cached per facade against a content
// fingerprint (byte length + FNV-1a over the stream bytes with the wasm
// side-row counts folded in). The adapter hands out a fresh sliced Uint8Array
// per `readOutputs()`, so the key is content, never object identity; hits also
// byte-compare the stored copy so a hash collision can never return another
// stream's tables. Decoded graphs are deep-frozen before caching: the resolver
// exposes them through `sideTablesV2` / `getStyleRecordV2SideTables()` and
// every consumer only reads them, so a caller mutation must not poison the
// cache.
const SIDE_TABLE_CACHE_LIMIT = 8;

function sideBytesFingerprint(bytes, rowCounts) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= bytes[i] & 0xff;
    hash = Math.imul(hash, 0x01000193);
  }
  const count = Array.isArray(rowCounts) ? rowCounts.length : 0;
  hash ^= count;
  hash = Math.imul(hash, 0x01000193);
  for (let i = 0; i < count; i += 1) {
    hash ^= rowCounts[i] >>> 0;
    hash = Math.imul(hash, 0x01000193);
  }
  return `${bytes.length}:${hash >>> 0}`;
}

function sideBytesEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if ((a[i] & 0xff) !== (b[i] & 0xff)) return false;
  }
  return true;
}

function sideRowCountsEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if ((a[i] >>> 0) !== (b[i] >>> 0)) return false;
  }
  return true;
}

function freezeSideTablesDeep(value, seen) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return value;
  if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) freezeSideTablesDeep(value[key], seen);
  return Object.freeze(value);
}

function hasAnyOptionKey(options, keys) {
  for (const key of keys) {
    if (options[key] !== undefined && options[key] !== null) return true;
  }
  return false;
}

function isElementNodeLike(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.nodeType === 1) return true;
  return typeof node.tagName === 'string' && node.tagName.length > 0 && node.tagName[0] !== '#';
}

function formatNumber(value) {
  if (!Number.isFinite(value)) return '0';
  const rounded = Math.round(value * 1e6) / 1e6;
  return String(rounded === 0 ? 0 : rounded);
}

function formatLengthCss(len) {
  if (!len || typeof len !== 'object') return '0px';
  const unit = len.unit >>> 0;
  if (unit === STYLE_V2_UNIT.percent) return `${formatNumber(len.value)}%`;
  const name = FLEX_BASIS_UNIT_NAME[unit];
  if (name !== undefined) return `${formatNumber(len.value)}${name}`;
  if (unit === STYLE_V2_UNIT.autoKeyword) return 'auto';
  return `${formatNumber(len.value)}px`;
}

function describeRowError(code) {
  const numeric = code >>> 0;
  if (numeric === STYLE_KERNEL_ROW_ERROR.NON_REPRESENTABLE) {
    return {
      code: numeric,
      name: 'NON_REPRESENTABLE',
      errorCode: STYLE_KERNEL_RESOLVER_ERROR.NODE_NON_REPRESENTABLE,
      message: 'non-representable in the StyleRecord v2 schema',
    };
  }
  if (numeric === STYLE_KERNEL_ROW_ERROR.UNSUPPORTED) {
    return {
      code: numeric,
      name: 'UNSUPPORTED',
      errorCode: STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED,
      message: 'unsupported feature in the style kernel slice',
    };
  }
  return {
    code: numeric,
    name: 'UNKNOWN',
    errorCode: STYLE_KERNEL_RESOLVER_ERROR.NODE_ERROR,
    message: `unknown style kernel row error ${numeric}`,
  };
}

function normalizeContentDelegate(options) {
  // Accepted for caller compatibility (assembly passes it), but inert whenever
  // the kernel content-info surface (`air_style_content_*`) is active — see
  // getPseudoContent / kernelPseudoContentResult.
  const candidate = options.contentDelegate !== undefined && options.contentDelegate !== null
    ? options.contentDelegate
    : options.getPseudoContent;
  if (candidate === undefined || candidate === null) return null;
  if (typeof candidate === 'function') return candidate;
  if (isObjectLike(candidate) && typeof candidate.getPseudoContent === 'function') {
    return (node, pseudo, opts) => candidate.getPseudoContent(node, pseudo, opts);
  }
  throw resolverError(
    'style kernel resolver: contentDelegate must be a function or an object with getPseudoContent(node, pseudo, options)',
    STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
    { key: 'contentDelegate' },
  );
}

const PSEUDO_NORMALIZE_CACHE_LIMIT = 256;
const pseudoNormalizeCache = new Map();

function normalizePseudoCached(value) {
  const cached = pseudoNormalizeCache.get(value);
  if (cached !== undefined) return cached;
  const normalized = normalizePseudoElement(value);
  if (pseudoNormalizeCache.size >= PSEUDO_NORMALIZE_CACHE_LIMIT) {
    pseudoNormalizeCache.clear();
  }
  pseudoNormalizeCache.set(value, normalized);
  return normalized;
}

function normalizePseudoList(value, label) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) {
    throw resolverError(`style kernel resolver: ${label} must be an array of pseudo-element names`, STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS, { key: label });
  }
  const out = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      throw resolverError(`style kernel resolver: ${label} entries must be non-empty strings`, STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS, { key: label });
    }
    const normalized = normalizePseudoElement(entry);
    if (normalized === null) {
      throw resolverError(`style kernel resolver: invalid pseudo-element name ${JSON.stringify(entry)} in ${label}`, STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS, { key: label, value: entry });
    }
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

function normalizeRulesOption(value) {
  if (value === undefined || value === null) {
    throw resolverError(
      'style kernel resolver: options.precompiledRules (APR1 v1 bytes) is required',
      STYLE_KERNEL_RESOLVER_ERROR.RULES_REQUIRED,
    );
  }
  if (!isBytesLike(value)) {
    throw resolverError(
      'style kernel resolver: options.precompiledRules must be APR1 v1 Uint8Array/ArrayBuffer/ArrayBufferView bytes (decoded rule tables have no runtime encoder; bake rules.apr1)',
      STYLE_KERNEL_RESOLVER_ERROR.RULES_INVALID,
      { reason: 'not-bytes', type: typeof value },
    );
  }
  const bytes = toUint8Array(value);
  if (bytes === null) {
    throw resolverError(
      'style kernel resolver: options.precompiledRules bytes could not be read',
      STYLE_KERNEL_RESOLVER_ERROR.RULES_INVALID,
      { reason: 'unreadable-bytes' },
    );
  }
  return bytes;
}

function openKernelBinding(options) {
  if (options.adapter !== undefined && options.adapter !== null) {
    if (!isStyleCoreAdapter(options.adapter)) {
      throw resolverError('style kernel resolver: options.adapter must be a style-core-adapter instance', STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS, { key: 'adapter' });
    }
    if (options.adapter.disposed) {
      throw resolverError('style kernel resolver: options.adapter has been disposed', STYLE_KERNEL_RESOLVER_ERROR.DISPOSED, { key: 'adapter' });
    }
    return { kind: 'adapter', adapter: options.adapter, mode: options.adapter.mode || 'unified-core' };
  }
  if (options.bridge !== undefined && options.bridge !== null) {
    throw resolverError(
      'style kernel resolver: options.bridge is retired; bind the unified core instead',
      STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
      { key: 'bridge' },
    );
  }
  const hasWasmSource = hasAnyOptionKey(options, WASM_SOURCE_KEYS);
  const hasBinding = hasAnyOptionKey(options, BINDING_KEYS);
  if (hasWasmSource && hasBinding) {
    throw resolverError(
      'style kernel resolver: options mix wasm byte sources with injected core/exports bindings; provide exactly one kernel binding',
      STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
      { wasmSource: true, binding: true },
    );
  }
  if (hasWasmSource) {
    throw resolverError(
      'style kernel resolver: standalone wasm source options are retired; bind the unified core instead',
      STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
      { key: 'standaloneWasmSource' },
    );
  }
  if (hasBinding) {
    const adapter = createStyleCoreAdapter(options);
    return { kind: 'adapter', adapter, mode: adapter.mode || 'unified-core' };
  }
  throw resolverError(
    'style kernel resolver: a style kernel binding is required (a unified core / style exports binding); no JS fallback is provided',
    STYLE_KERNEL_RESOLVER_ERROR.KERNEL_REQUIRED,
  );
}

function buildFacade(options, binding) {
  const opts = options && typeof options === 'object' ? options : {};
  const rulesBytes = normalizeRulesOption(opts.precompiledRules);
  const includeBaseHideRules = opts.includeBaseHideRules !== false;
  if (opts.includeBaseHideRules !== undefined && typeof opts.includeBaseHideRules !== 'boolean') {
    throw resolverError('style kernel resolver: options.includeBaseHideRules must be a boolean', STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS, { key: 'includeBaseHideRules' });
  }
  let merged;
  try {
    merged = mergeApr1Rules(rulesBytes, {
      includeBaseHideRules,
      baseRulesApr1: opts.baseRulesApr1,
    });
  } catch (err) {
    if (err instanceof StyleKernelResolverError) throw err;
    throw wrapKernelError(err, STYLE_KERNEL_RESOLVER_ERROR.RULES_INVALID, 'style kernel resolver: invalid precompiled rules');
  }
  const overridePseudoElements = normalizePseudoList(opts.pseudoElements, 'pseudoElements');
  const rulePseudoElements = overridePseudoElements !== null
    ? overridePseudoElements
    : merged.pseudoElements.slice();
  const defaultFontSize = opts.defaultFontSize === undefined ? 16 : opts.defaultFontSize;
  if (typeof defaultFontSize !== 'number' || !Number.isFinite(defaultFontSize) || defaultFontSize <= 0) {
    throw resolverError('style kernel resolver: options.defaultFontSize must be a finite number > 0', STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS, { key: 'defaultFontSize', value: defaultFontSize });
  }
  const uaDefaults = opts.uaDefaults !== false;
  if (opts.uaDefaults !== undefined && typeof opts.uaDefaults !== 'boolean') {
    throw resolverError('style kernel resolver: options.uaDefaults must be a boolean', STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS, { key: 'uaDefaults' });
  }
  const defaultAllowNodeErrors = opts.allowNodeErrors === true;
  const contentDelegate = normalizeContentDelegate(opts);
  // M264/M534: a kernel binding built with the `content-info` feature exposes
  // the air_style_content_* exports and a per-node SCT1 content table. Probe
  // the surface once (partial/non-callable surfaces fail closed). The unified
  // core `audit_core.wasm` carries `air_style_content_*` (its audit-style-kernel
  // dependency enables `content-info`), so on that binding the JS
  // `contentDelegate` is INERT: it is accepted but never
  // invoked (kernel row misses return null, typed row errors fail closed).
  // Only bindings that genuinely lack the content-info surface keep the JS delegate path. A fake bridge without
  // the getter stays `null` (unknown until outputs are read).
  let kernelContentAvailable;
  if (binding.kind === 'adapter') {
    let contentContract;
    try {
      contentContract = inspectStyleKernelContentExports(binding.adapter.exports);
    } catch (err) {
      throw wrapKernelError(
        err,
        STYLE_KERNEL_RESOLVER_ERROR.KERNEL_ABI_UNSUPPORTED,
        'style kernel resolver: kernel binding exposes an incomplete content-info export surface',
      );
    }
    kernelContentAvailable = contentContract.available;
  } else if (typeof binding.bridge.contentInfoAvailable === 'boolean') {
    kernelContentAvailable = binding.bridge.contentInfoAvailable;
  } else {
    kernelContentAvailable = null;
  }

  // M112: the M591 `computed-extras` feature adds two per-node side tables:
  // SCX1 (48-word computed-extras rows) and SCR1 (raw `--custom` properties).
  // Probe both surfaces once with the same tri-state convention as
  // content-info: true when all exports are callable, false when none exist
  // (a unified core built without `computed-extras`, and mock bridges), null for fake bridges whose
  // availability is unknown until outputs are read. Partial export surfaces
  // fail closed at construction (KERNEL_ABI_UNSUPPORTED).
  let kernelExtrasAvailable;
  let kernelCustomPropsAvailable;
  const probeOptionalExports = (getterName, inspectFn, label) => {
    if (binding.kind === 'adapter') {
      try {
        return inspectFn(binding.adapter.exports).available;
      } catch (err) {
        throw wrapKernelError(
          err,
          STYLE_KERNEL_RESOLVER_ERROR.KERNEL_ABI_UNSUPPORTED,
          `style kernel resolver: kernel binding exposes an incomplete ${label} export surface`,
        );
      }
    }
    if (binding.kind === 'bridge' && binding.bridge && binding.bridge.exports) {
      try {
        return inspectFn(binding.bridge.exports).available;
      } catch (err) {
        throw wrapKernelError(
          err,
          STYLE_KERNEL_RESOLVER_ERROR.KERNEL_ABI_UNSUPPORTED,
          `style kernel resolver: kernel binding exposes an incomplete ${label} export surface`,
        );
      }
    }
    if (typeof binding.bridge[getterName] === 'boolean') return binding.bridge[getterName];
    return null;
  };
  kernelExtrasAvailable = probeOptionalExports('extrasInfoAvailable', inspectStyleKernelExtrasExports, 'computed-extras');
  kernelCustomPropsAvailable = probeOptionalExports('customPropsAvailable', inspectStyleKernelCustomPropsExports, 'custom-props');

  let session;
  try {
    session = binding.kind === 'adapter'
      ? binding.adapter.createSession()
      : binding.bridge.createSession();
  } catch (err) {
    throw wrapKernelError(err, STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED, 'style kernel resolver: failed to open kernel session');
  }
  // M442: every tree upload on this session goes through `uploadTreeOnSession`.
  // The kernel session retains its decoded tree across `resolve` calls, so a
  // byte-identical tree (length + FNV-1a precheck + exact byte compare, rules
  // generation unchanged) skips `air_style_set_tree`; `resolve()` still runs
  // on every pass. Any changed byte, rules re-registration, `invalidateAll`
  // or `dispose` clears the cache so the next pass uploads again.
  let rulesGeneration = 0;
  const treeUploadCache = {
    session: null,
    bytes: null,
    length: -1,
    hash: 0,
    rulesGeneration: -1,
  };

  // M978: 8x unrolled FNV-1a 32-bit. Iterations stay in strict byte order
  // (xor then `Math.imul(hash, 0x01000193)` per byte); the tail loop handles
  // the remaining bytes. Hash output is bit-identical to the one-byte loop for
  // every input, including lengths < 8 and non-multiple-of-8 tails.
  function treeBytesHash(bytes) {
    let hash = 0x811c9dc5;
    const len = bytes.length;
    const limit = len - 7;
    let i = 0;
    for (; i < limit; i += 8) {
      hash = Math.imul(hash ^ bytes[i], 0x01000193);
      hash = Math.imul(hash ^ bytes[i + 1], 0x01000193);
      hash = Math.imul(hash ^ bytes[i + 2], 0x01000193);
      hash = Math.imul(hash ^ bytes[i + 3], 0x01000193);
      hash = Math.imul(hash ^ bytes[i + 4], 0x01000193);
      hash = Math.imul(hash ^ bytes[i + 5], 0x01000193);
      hash = Math.imul(hash ^ bytes[i + 6], 0x01000193);
      hash = Math.imul(hash ^ bytes[i + 7], 0x01000193);
    }
    for (; i < len; i += 1) {
      hash = Math.imul(hash ^ bytes[i], 0x01000193);
    }
    return hash >>> 0;
  }

  function treeBytesEqual(a, b) {
    if (a === b) return true;
    if (a === null || b === null || a.length !== b.length) return false;
    const len = a.length;
    const limit = len - 7;
    let i = 0;
    for (; i < limit; i += 8) {
      if (a[i] !== b[i]
        || a[i + 1] !== b[i + 1]
        || a[i + 2] !== b[i + 2]
        || a[i + 3] !== b[i + 3]
        || a[i + 4] !== b[i + 4]
        || a[i + 5] !== b[i + 5]
        || a[i + 6] !== b[i + 6]
        || a[i + 7] !== b[i + 7]) return false;
    }
    for (; i < len; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function clearTreeUploadCache() {
    treeUploadCache.session = null;
    treeUploadCache.bytes = null;
    treeUploadCache.length = -1;
    treeUploadCache.hash = 0;
    treeUploadCache.rulesGeneration = -1;
  }

  // M840: bounded LRU of pure kernel resolutions keyed by (rules generation,
  // cacheable context key, exact AST1 bytes). `resolve_all` in the Rust style
  // kernel depends only on (rules, decoded AST1 tree), so non-empty HUD
  // `textContent` edits (which encode to the same AST1 bytes because AST1 only
  // carries `NODE_FLAG_HAS_TEXT`, never text characters) skip `air_style_resolve`,
  // `readOutputs` and side-table / SCT1 / SGP1 decoding on byte-identical passes.
  const RESOLVE_CACHE_LIMIT = 8;
  const RESOLVE_CACHE_MAX_TREE_BYTES = 8 * 1024 * 1024;
  const resolveLruCache = new Map();

  function clearResolveCache() {
    resolveLruCache.clear();
  }

  function isDirtyPassRequest(kind, options) {
    if (kind === 'dirty') return true;
    if (!options || typeof options !== 'object') return false;
    const dirty = options.dirtyNodes;
    if (dirty === undefined || dirty === null) return false;
    if (typeof dirty.length === 'number') return dirty.length > 0;
    if (typeof dirty.size === 'number') return dirty.size > 0;
    return true;
  }

  function isResolveCacheEligible(options, contextKey, treeBytes) {
    if (!contextKey.cacheable || treeBytes.length > RESOLVE_CACHE_MAX_TREE_BYTES) return false;
    // Only known-benign options may reuse a memoized kernel resolution.
    // Callers passing custom/extra option fields (e.g. animation sampling
    // hooks or per-call overrides) always take the live WASM resolve path.
    if (options && typeof options === 'object') {
      for (const key of Object.keys(options)) {
        if (key === 'viewport' || key === 'env' || key === 'media' || key === 'pseudoStates'
          || key === 'allowNodeErrors' || key === 'dirtyNodes' || key === 'timestamp'
          || key === 'root') {
          continue;
        }
        return false;
      }
    }
    return true;
  }

  const EMPTY_NODE_ERRORS = Object.freeze([]);
  const treeEntriesOptions = { pseudoElements: rulePseudoElements };

  // M460: bounded LRU of decoded side-table graphs keyed by content
  // fingerprint. See `sideBytesFingerprint` / `freezeSideTablesDeep`.
  const sideTableCache = new Map();

  function clearSideTableCache() {
    sideTableCache.clear();
  }

  function decodeSideTablesCached(bytes, sideRowCounts) {
    const key = sideBytesFingerprint(bytes, sideRowCounts);
    const entry = sideTableCache.get(key);
    if (entry
      && sideBytesEqual(entry.bytes, bytes)
      && sideRowCountsEqual(entry.rowCounts, sideRowCounts)) {
      sideTableCache.delete(key);
      sideTableCache.set(key, entry);
      state.stats.sideTableCacheHitCount += 1;
      return entry.tables;
    }
    const tables = freezeSideTablesDeep(decodeSideTables(bytes), new Set());
    state.stats.sideTableDecodeCount += 1;
    if (entry) sideTableCache.delete(key);
    sideTableCache.set(key, {
      bytes: bytes.slice(),
      rowCounts: Array.isArray(sideRowCounts)
        ? Array.from(sideRowCounts, (count) => count >>> 0)
        : null,
      tables,
    });
    while (sideTableCache.size > SIDE_TABLE_CACHE_LIMIT) {
      sideTableCache.delete(sideTableCache.keys().next().value);
    }
    return tables;
  }

  function uploadTreeOnSession(targetSession, bytes, knownHash) {
    const length = bytes.length;
    const hash = knownHash !== undefined ? knownHash : treeBytesHash(bytes);
    if (treeUploadCache.session === targetSession
      && treeUploadCache.rulesGeneration === rulesGeneration
      && treeUploadCache.length === length
      && treeUploadCache.hash === hash
      && treeBytesEqual(treeUploadCache.bytes, bytes)) {
      return false;
    }
    try {
      targetSession.setTree(bytes);
    } catch (err) {
      clearTreeUploadCache();
      throw err;
    }
    treeUploadCache.session = targetSession;
    treeUploadCache.bytes = bytes.slice();
    treeUploadCache.length = length;
    treeUploadCache.hash = hash;
    treeUploadCache.rulesGeneration = rulesGeneration;
    return true;
  }

  // ABI capability probe: the facade always emits AST1 v2 header blocks
  // (safe-area insets bit2, media/pseudo-state block bit3, plus the schema
  // rev flags: bit1 for rev1, bit1 | bit4 for rev2, bit1 | bit4 | bit5 for
  // rev3). The first probe stays at schema rev1 (the ABI floor) so a kernel
  // that only understands rev1 header blocks is still probed compatibly here;
  // a kernel that predates M248 rejects the media-context block and fails
  // closed below. A second probe requests schema rev 3 (M441): a kernel
  // without TREE_FLAG_SCHEMA_REV3 (bit5) rejects it at setTree and the facade
  // negotiates down to rev 2 (`STYLE_KERNEL_RESOLVER_SCHEMA_REV - 1`), which
  // is what pre-M441 kernels support; rev2-only kernels then keep resolving
  // exactly as before. Resolves emit the negotiated rev and a kernel without
  // bit4 support rejects the rev2 tree fail-closed at setTree.
  const probeTreeBytes = encodeTreeV2(
    { tagName: '#DOCUMENT', nodeType: 9, childNodes: [] },
    {
      viewport: { width: 1, height: 1 },
      schemaRev: 1,
      uaDefaults: true,
      safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
      media: {
        pointer: 'fine',
        hover: 'hover',
        anyPointer: 'fine',
        anyHover: 'hover',
        prefersReducedMotion: 'no-preference',
        aspectRatio: 0,
      },
    },
  );
  try {
    uploadTreeOnSession(session, probeTreeBytes);
  } catch (err) {
    try { session.dispose(); } catch { /* best-effort teardown */ }
    throw wrapKernelError(
      err,
      STYLE_KERNEL_RESOLVER_ERROR.KERNEL_ABI_UNSUPPORTED,
      'style kernel resolver: kernel binding does not accept the AST1 v2 header blocks (schema rev1 + safe-area bit2 + media/pseudo-state bit3); rebuild the kernel/core artifact with the current style kernel',
      { operation: 'probe', required: 'ast1-v2-header-blocks' },
    );
  }
  let negotiatedSchemaRev = STYLE_KERNEL_RESOLVER_SCHEMA_REV - 1;
  if (STYLE_KERNEL_RESOLVER_SCHEMA_REV >= 3) {
    const rev3ProbeBytes = encodeTreeV2(
      { tagName: '#DOCUMENT', nodeType: 9, childNodes: [] },
      {
        viewport: { width: 1, height: 1 },
        schemaRev: 3,
        uaDefaults: true,
        safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
        media: {
          pointer: 'fine',
          hover: 'hover',
          anyPointer: 'fine',
          anyHover: 'hover',
          prefersReducedMotion: 'no-preference',
          aspectRatio: 0,
        },
      },
    );
    try {
      uploadTreeOnSession(session, rev3ProbeBytes);
      negotiatedSchemaRev = 3;
    } catch {
      // Kernel lacks TREE_FLAG_SCHEMA_REV3 (bit5): stay on rev 2.
      negotiatedSchemaRev = 2;
    }
  }
  try {
    session.registerRules(merged.bytes);
    rulesGeneration += 1;
    clearTreeUploadCache();
  } catch (err) {
    try { session.dispose(); } catch { /* best-effort teardown */ }
    throw wrapKernelError(err, STYLE_KERNEL_RESOLVER_ERROR.RULES_INVALID, 'style kernel resolver: kernel rejected the APR1 rules');
  }

  const state = {
    disposed: false,
    session,
    // Negotiated at construction: 3 when the kernel accepts AST1 bit5
    // (M441 rev3 rows with word 126 bit 20), else 2 (pre-M441 kernels).
    schemaRev: negotiatedSchemaRev,
    lastRoot: null,
    snapshot: null,
    prevElementRows: null,
    outputReuseCache: {
      records: null,
      codes: null,
      nodeErrorByIndex: null,
      nodeCount: -1,
      wordScratch: null,
    },
    sessionBytesCache: { sgp1: null, scx1: null, scr1: null, sct1: null },
    lastContextKey: null,
    generation: 1,
    viewportWidth: 0,
    sideTables: createEmptySideTables(),
    stats: {
      recomputedCount: 0,
      cacheHitCount: 0,
      invalidationNarrowedCount: 0,
      invalidationFallbackCount: 0,
      invalidationAffectedTargetsCount: 0,
      resolveNodeCalls: 0,
      resolveNodeMemoHits: 0,
      resolveNodeMemoMisses: 0,
      setTreeUploadCount: 0,
      setTreeSkipCount: 0,
      sideTableDecodeCount: 0,
      sideTableCacheHitCount: 0,
      resolveMemoHitCount: 0,
      resolveMemoMissCount: 0,
    },
  };

  function assertActive(operation) {
    if (state.disposed) {
      throw resolverError(`style kernel resolver is disposed (${operation})`, STYLE_KERNEL_RESOLVER_ERROR.DISPOSED, { operation });
    }
  }

  function validateKernelOutputShape(out) {
    if (!out || typeof out !== 'object') {
      throw resolverError('style kernel resolver: kernel readOutputs returned no output object', STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED, { operation: 'readOutputs' });
    }
    const nodeCount = out.nodeCount;
    if (!Number.isInteger(nodeCount) || nodeCount < 0) {
      throw resolverError(`style kernel resolver: kernel nodeCount ${String(nodeCount)} is not a non-negative integer`, STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED, { operation: 'readOutputs', nodeCount });
    }
    if (!Array.isArray(out.records) || out.records.length !== nodeCount) {
      throw resolverError('style kernel resolver: kernel records length does not match nodeCount', STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED, { operation: 'readOutputs', nodeCount, records: Array.isArray(out.records) ? out.records.length : null });
    }
    if (!Array.isArray(out.errors) || out.errors.length !== nodeCount) {
      throw resolverError('style kernel resolver: kernel errors length does not match nodeCount', STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED, { operation: 'readOutputs', nodeCount, errors: Array.isArray(out.errors) ? out.errors.length : null });
    }
    for (let i = 0; i < nodeCount; i += 1) {
      const row = out.records[i];
      if (!(row instanceof Uint32Array) || row.length < 128) {
        throw resolverError(`style kernel resolver: kernel record ${i} is not a 128-word Uint32Array`, STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED, { operation: 'readOutputs', rowIndex: i, rowLength: row && row.length });
      }
    }
  }

  function normalizeBridgeContentRows(out) {
    if (out.contentRows !== undefined) return out.contentRows;
    if (out.contentTable !== undefined) {
      if (!isObjectLike(out.contentTable) || !Array.isArray(out.contentTable.rows)) {
        throw resolverError(
          'style kernel resolver: kernel returned a malformed SCT1 content table',
          STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED,
          { operation: 'readOutputs' },
        );
      }
      return out.contentTable.rows;
    }
    return undefined;
  }

  function validateContentRows(rows, nodeCount) {
    if (rows === undefined) return undefined;
    if (!Array.isArray(rows) || rows.length !== nodeCount) {
      throw resolverError(
        `style kernel resolver: SCT1 content rows (${Array.isArray(rows) ? rows.length : 'none'}) do not match node count ${nodeCount}`,
        STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED,
        { operation: 'readOutputs', nodeCount, contentRows: Array.isArray(rows) ? rows.length : null },
      );
    }
    for (let i = 0; i < nodeCount; i += 1) {
      const row = rows[i];
      if (row === null) continue;
      if (!isObjectLike(row)
        || typeof row.kind !== 'string'
        || typeof row.raw !== 'string'
        || typeof row.text !== 'string'
        || !Array.isArray(row.unsupported)
        || row.unsupported.some((name) => typeof name !== 'string')) {
        throw resolverError(
          `style kernel resolver: SCT1 content row ${i} is malformed`,
          STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED,
          { operation: 'readOutputs', rowIndex: i },
        );
      }
    }
    return rows;
  }

  function resetOutputReuseCache() {
    state.outputReuseCache.records = null;
    state.outputReuseCache.codes = null;
    state.outputReuseCache.nodeErrorByIndex = null;
    state.outputReuseCache.nodeCount = -1;
  }

  function clearSessionBytesCache() {
    state.sessionBytesCache.sgp1 = null;
    state.sessionBytesCache.scx1 = null;
    state.sessionBytesCache.scr1 = null;
    state.sessionBytesCache.sct1 = null;
  }

  function sessionBytesCacheMatches(kind, mem, ptr, len, nodeCount, count) {
    const cache = state.sessionBytesCache[kind];
    if (!cache || cache.bytes === null) return false;
    if (cache.bytes.length !== len || cache.nodeCount !== nodeCount || cache.count !== count) return false;
    const buffer = mem && mem.buffer;
    if (!buffer || !Number.isSafeInteger(ptr + len) || ptr + len > buffer.byteLength) return false;
    const prev = cache.bytes;
    if ((ptr & 3) === 0 && (len & 3) === 0 && (prev.byteOffset & 3) === 0) {
      const a = new Uint32Array(buffer, ptr, len >>> 2);
      const b = new Uint32Array(prev.buffer, prev.byteOffset, len >>> 2);
      for (let w = 0; w < a.length; w += 1) {
        if (a[w] !== b[w]) return false;
      }
      return true;
    }
    for (let i = 0; i < len; i += 1) {
      if (prev[i] !== new Uint8Array(buffer, ptr + i, 1)[0]) return false;
    }
    return true;
  }

  function cloneSct1Rows(rows) {
    const out = new Array(rows.length);
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (row === null || row === undefined) {
        out[i] = row === undefined ? null : row;
        continue;
      }
      out[i] = {
        kind: row.kind,
        raw: row.raw,
        text: row.text,
        unsupported: row.unsupported.slice(),
      };
    }
    return out;
  }

  function storeSessionBytesCache(kind, mem, ptr, len, nodeCount, count, value) {
    const buffer = mem && mem.buffer;
    if (len <= 0 || ptr <= 0 || !buffer || ptr + len > buffer.byteLength) {
      state.sessionBytesCache[kind] = null;
      return;
    }
    const copy = new Uint8Array(len);
    copy.set(new Uint8Array(buffer, ptr, len));
    state.sessionBytesCache[kind] = { bytes: copy, len, nodeCount, count, value };
  }

  function readSessionTableBytesFast(kind, exp, mem, handle, ptrName, lenName) {
    if (!exp || typeof exp[ptrName] !== 'function' || typeof exp[lenName] !== 'function') return null;
    const len = exp[lenName](handle) >>> 0;
    const ptr = len > 0 ? (exp[ptrName](handle) >>> 0) : 0;
    return { ptr, len };
  }

  function readOutputsFromSession() {
    let out;
    try {
      const session = state.session;
      out = typeof session.readOutputsWithReuse === 'function'
        ? session.readOutputsWithReuse(state.outputReuseCache)
        : session.readOutputs();
    } catch (err) {
      throw wrapKernelError(err, STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED, 'style kernel resolver: failed to read kernel outputs');
    }
    validateKernelOutputShape(out);
    let sideTables;
    if (binding.kind === 'bridge') {
      sideTables = out.sideTables || createEmptySideTables();
    } else if (out.sideBytes && out.sideBytes.length > 0) {
      try {
        const sideByteView = toUint8Array(out.sideBytes);
        sideTables = sideByteView === null
          ? decodeSideTables(out.sideBytes)
          : decodeSideTablesCached(sideByteView, out.sideRowCounts);
      } catch (err) {
        throw wrapKernelError(err, STYLE_KERNEL_RESOLVER_ERROR.SIDE_TABLES_INVALID, 'style kernel resolver: failed to decode the UST1 side-table stream');
      }
    } else {
      sideTables = createEmptySideTables();
    }
    verifySideRowCounts(sideTables, out.sideRowCounts);
    let contentRows;
    if (binding.kind === 'bridge') {
      contentRows = normalizeBridgeContentRows(out);
    } else {
      try {
        const ctExp = binding.adapter.exports;
        const ctMem = binding.adapter.memory;
        const ctHandle = state.session.handle;
        const ctRange = kernelContentAvailable === true
          ? readSessionTableBytesFast('sct1', ctExp, ctMem, ctHandle, 'air_style_content_ptr', 'air_style_content_len')
          : null;
        let ctHit = false;
        if (ctRange && ctRange.len > 0 && ctRange.ptr !== 0) {
          const ctCount = typeof ctExp.air_style_content_count === 'function'
            ? (ctExp.air_style_content_count(ctHandle) >>> 0)
            : -1;
          if (ctCount === out.nodeCount
            && sessionBytesCacheMatches('sct1', ctMem, ctRange.ptr, ctRange.len, out.nodeCount, ctCount)) {
            contentRows = cloneSct1Rows(state.sessionBytesCache.sct1.value);
            ctHit = true;
          }
        }
        if (!ctHit) {
          const contentTable = readStyleKernelContentTable(
            ctExp,
            ctHandle,
            ctMem,
          );
          contentRows = contentTable === undefined ? undefined : contentTable.rows;
          if (contentTable !== undefined && contentTable !== null && ctRange) {
            const ctCount = typeof ctExp.air_style_content_count === 'function'
              ? (ctExp.air_style_content_count(ctHandle) >>> 0)
              : -1;
            storeSessionBytesCache('sct1', ctMem, ctRange.ptr, ctRange.len, out.nodeCount, ctCount, cloneSct1Rows(contentRows));
          } else {
            state.sessionBytesCache.sct1 = null;
          }
        }
      } catch (err) {
        throw wrapKernelError(err, STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED, 'style kernel resolver: failed to read the SCT1 content table');
      }
    }
    contentRows = validateContentRows(contentRows, out.nodeCount);
    if (kernelContentAvailable === false && contentRows !== undefined) {
      throw resolverError(
        'style kernel resolver: kernel returned SCT1 content rows although its exports do not advertise content-info',
        STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED,
        { operation: 'readOutputs' },
      );
    }
    if (kernelContentAvailable === true && contentRows === undefined) {
      throw resolverError(
        'style kernel resolver: kernel advertises content-info exports but returned no SCT1 content rows',
        STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED,
        { operation: 'readOutputs' },
      );
    }
    return { out, sideTables, contentRows };
  }

  // -------------------------------------------------------------------------
  // M112: SCX1 computed-extras / SCR1 raw custom properties (lazy decode)
  // -------------------------------------------------------------------------

  // The raw SCX1/SCR1 tables are session-owned and read through the kernel
  // binding's exports table. Adapter bindings expose `binding.adapter.exports`
  // + `.memory`; bridge bindings expose `binding.bridge.exports` (the validated
  // exports table), or a fake bridge may surface decoded tables directly on
  // `out` (`out.extrasTable` / `out.customPropsByRow`). `exportsObject()` /
  // `memoryObject()` return null when the binding has no exports surface (fake
  // bridge mocks), in which case the feature reads as unavailable rather than
  // throwing.
  function exportsObject() {
    if (binding.kind === 'adapter') return binding.adapter.exports;
    if (binding.kind === 'bridge' && binding.bridge && binding.bridge.exports) return binding.bridge.exports;
    return null;
  }

  function memoryObject() {
    if (binding.kind === 'adapter') return binding.adapter.memory;
    return undefined;
  }

  function kernelExtrasAvailableNow() {
    if (kernelExtrasAvailable !== null) return kernelExtrasAvailable;
    return state.snapshot !== null && state.snapshot.extrasTable !== undefined;
  }

  function kernelCustomPropsAvailableNow() {
    if (kernelCustomPropsAvailable !== null) return kernelCustomPropsAvailable;
    return state.snapshot !== null && state.snapshot.customPropsByRow !== undefined;
  }

  function decodeExtrasForSnapshot(snap) {
    if (snap.extrasTable !== undefined) return snap.extrasTable;
    if (kernelExtrasAvailable === false) return null;
    if (snap.extrasDecoded !== undefined) return snap.extrasDecoded;
    const exportsObj = exportsObject();
    if (exportsObj === null) {
      snap.extrasDecoded = null;
      return null;
    }
    let table;
    try {
      table = readStyleKernelExtrasTable(exportsObj, state.session.handle, memoryObject());
    } catch (err) {
      throw wrapKernelError(err, STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED, 'style kernel resolver: failed to read the SCX1 computed-extras table');
    }
    snap.extrasDecoded = table === undefined ? null : table;
    return snap.extrasDecoded;
  }

  function decodeCustomPropsForSnapshot(snap, nodeCount) {
    if (snap.customPropsByRow !== undefined) return snap.customPropsByRow;
    if (kernelCustomPropsAvailable === false) return null;
    if (snap.customPropsDecoded !== undefined) return snap.customPropsDecoded;
    const exportsObj = exportsObject();
    if (exportsObj === null) {
      snap.customPropsDecoded = null;
      return null;
    }
    let byRow;
    try {
      byRow = readStyleKernelCustomPropsTable(exportsObj, state.session.handle, memoryObject(), nodeCount);
    } catch (err) {
      throw wrapKernelError(err, STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED, 'style kernel resolver: failed to read the SCR1 raw custom-props table');
    }
    snap.customPropsDecoded = byRow === undefined ? null : byRow;
    return snap.customPropsDecoded;
  }

  // Shared `(node, pseudoElementOrOptions, options)` argument normalization
  // for the SCX1/SCR1 getters (same accepted shapes as `getContentInfo`: a
  // pseudo-element name string as the second argument, an options object as
  // the second argument for element rows, or a pseudo name + options object as
  // the third argument).
  function normalizePseudoRowArgs(method, pseudoElementOrOptions, options) {
    let pseudo = null;
    let resolveOpts;
    if (typeof pseudoElementOrOptions === 'string') {
      pseudo = normalizePseudoElement(pseudoElementOrOptions);
      if (pseudo === null) return { invalidPseudo: true };
      if (!rulePseudoElements.includes(pseudo)) return { unknownPseudo: true };
      if (options !== undefined && options !== null) {
        if (typeof options !== 'object' || Array.isArray(options)) {
          throw resolverError(
            `style kernel resolver: ${method} options must be an object`,
            STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
            { method, key: 'options' },
          );
        }
        resolveOpts = options;
      }
    } else if (pseudoElementOrOptions !== undefined && pseudoElementOrOptions !== null) {
      if (typeof pseudoElementOrOptions !== 'object' || Array.isArray(pseudoElementOrOptions)) {
        throw resolverError(
          `style kernel resolver: ${method} second argument must be a pseudo-element name or an options object`,
          STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
          { method },
        );
      }
      if (options !== undefined && options !== null) {
        throw resolverError(
          `style kernel resolver: ${method} options must be passed once (as the second argument for element rows or the third argument with a pseudo-element name)`,
          STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
          { method, key: 'options' },
        );
      }
      resolveOpts = pseudoElementOrOptions;
    } else if (options !== undefined && options !== null) {
      if (typeof options !== 'object' || Array.isArray(options)) {
        throw resolverError(
          `style kernel resolver: ${method} options must be an object`,
          STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
          { method, key: 'options' },
        );
      }
      resolveOpts = options;
    }
    return { pseudo, resolveOpts };
  }

  // Resolve `(node, pseudo)` to the AST1 row index using the exact same
  // lookup as `getContentInfo` (element info / pseudo info `index`). Returns
  // null when the node is not element-like, unresolved, has a typed row error
  // or the pseudo row is absent.
  function lookupRowIndexForExtra(method, node, pseudoElementOrOptions, options) {
    if (!isObjectLike(node) || !isElementNodeLike(node)) return { status: 'absent' };
    const args = normalizePseudoRowArgs(method, pseudoElementOrOptions, options);
    if (args.invalidPseudo || args.unknownPseudo) return { status: 'absent' };
    const snap = ensureSnapshotForNode(node, args.resolveOpts);
    if (!snap) return { status: 'absent' };
    if (args.pseudo !== null) {
      const info = lookupPseudoInfo(node, args.pseudo);
      if (!info || info.error !== 0 || !info.resolved) return { status: 'absent', snap };
      return { status: 'ok', snap, index: info.index };
    }
    const info = lookupElementInfo(node);
    if (!info || info.error !== 0) return { status: 'absent', snap };
    return { status: 'ok', snap, index: info.index };
  }

  const ROOT_WALK_FAST_DEPTH = 256;

  function rootForNode(node) {
    if (!isObjectLike(node)) return state.lastRoot;
    const lastRoot = state.lastRoot;
    let cur = node;
    let top = node;
    // Common acyclic DOM parent chain: walk parent links without allocating a
    // seen Set; the seen-set walk below stays for deep or cyclic chains.
    for (let depth = 0; depth < ROOT_WALK_FAST_DEPTH; depth += 1) {
      top = cur;
      if (lastRoot !== null && cur === lastRoot) return lastRoot;
      const parent = cur.parentNode;
      if (!parent || typeof parent !== 'object') return top;
      cur = parent;
    }
    const seen = new Set();
    cur = node;
    top = node;
    for (let guard = 0; guard < 100000 && cur && typeof cur === 'object' && !seen.has(cur); guard += 1) {
      seen.add(cur);
      top = cur;
      if (lastRoot !== null && cur === lastRoot) return lastRoot;
      const parent = cur.parentNode;
      if (!parent || typeof parent !== 'object') break;
      cur = parent;
    }
    return top;
  }

  // Enumerable global pseudo-state sources can be folded into a cache key;
  // node-aware / opaque sources (function, Map, WeakMap, per-node object) get
  // null so callers never reuse a snapshot across an opaque source.
  function globalPseudoStatesKey(pseudoStates) {
    if (pseudoStates === undefined || pseudoStates === null) return 'default';
    if (typeof pseudoStates === 'string') return `g:${pseudoStates.toLowerCase()}`;
    if (pseudoStates instanceof Set || Array.isArray(pseudoStates)) {
      const list = Array.from(pseudoStates, (s) => (typeof s === 'string' ? s : String(s)).toLowerCase()).sort();
      return `g:${list.join('')}`;
    }
    if (typeof pseudoStates === 'object'
      && !(pseudoStates instanceof Map)
      && !(typeof WeakMap !== 'undefined' && pseudoStates instanceof WeakMap)) {
      const keys = Object.keys(pseudoStates);
      if (keys.every((k) => typeof pseudoStates[k] === 'boolean')) {
        return `g:${keys.filter((k) => pseudoStates[k]).map((k) => k.toLowerCase()).sort().join('')}`;
      }
    }
    return null;
  }

  function contextKeyOf(normalized, optionsObject) {
    const opts = optionsObject && typeof optionsObject === 'object' ? optionsObject : {};
    const psKey = globalPseudoStatesKey(opts.pseudoStates);
    return {
      cacheable: psKey !== null,
      key: `${normalized.width}x${normalized.height}|${normalized.safeArea.top},${normalized.safeArea.right},${normalized.safeArea.bottom},${normalized.safeArea.left}|${normalized.pointer}|${normalized.hover}|${normalized.anyPointer}|${normalized.anyHover}|${normalized.prefersReducedMotion}|${normalized.aspectRatio}|${defaultFontSize}|${uaDefaults ? 1 : 0}|${psKey === null ? 'opaque' : psKey}`,
      fields: {
        width: normalized.width,
        height: normalized.height,
        safeAreaTop: normalized.safeArea.top,
        safeAreaRight: normalized.safeArea.right,
        safeAreaBottom: normalized.safeArea.bottom,
        safeAreaLeft: normalized.safeArea.left,
        pointer: normalized.pointer,
        hover: normalized.hover,
        anyPointer: normalized.anyPointer,
        anyHover: normalized.anyHover,
        prefersReducedMotion: normalized.prefersReducedMotion,
        aspectRatio: normalized.aspectRatio,
        defaultFontSize,
        uaDefaults,
        pseudoKey: psKey,
      },
    };
  }

  // M954: the per-node / per-pseudo getter paths call `ensureSnapshotForNode`
  // / `snapshotReusableFor` with `{ viewport }`. When the options carry no
  // `pseudoStates` source (the only field `contextKeyOf` reads outside the
  // normalized viewport), the context key is a pure function of the normalized
  // scalar fields, so comparing those fields directly is equivalent to
  // comparing `contextKeyOf(...).key` without building the key string.
  function contextOptionsViewportOnly(options) {
    if (options === null || typeof options !== 'object' || Array.isArray(options)) return false;
    try {
      const pseudoStates = options.pseudoStates;
      if (pseudoStates !== undefined && pseudoStates !== null) return false;
      for (const key in options) {
        if (Object.prototype.hasOwnProperty.call(options, key) && key !== 'viewport') return false;
      }
    } catch {
      return false;
    }
    return true;
  }

  function contextScalarSame(a, b) {
    return a === b || (a !== a && b !== b);
  }

  function contextFieldsMatch(fields, normalized) {
    return fields.defaultFontSize === defaultFontSize
      && fields.uaDefaults === uaDefaults
      && contextScalarSame(fields.width, normalized.width)
      && contextScalarSame(fields.height, normalized.height)
      && contextScalarSame(fields.safeAreaTop, normalized.safeArea.top)
      && contextScalarSame(fields.safeAreaRight, normalized.safeArea.right)
      && contextScalarSame(fields.safeAreaBottom, normalized.safeArea.bottom)
      && contextScalarSame(fields.safeAreaLeft, normalized.safeArea.left)
      && contextScalarSame(fields.pointer, normalized.pointer)
      && contextScalarSame(fields.hover, normalized.hover)
      && contextScalarSame(fields.anyPointer, normalized.anyPointer)
      && contextScalarSame(fields.anyHover, normalized.anyHover)
      && contextScalarSame(fields.prefersReducedMotion, normalized.prefersReducedMotion)
      && contextScalarSame(fields.aspectRatio, normalized.aspectRatio);
  }

  function cacheEntryMatchesNodes(entry, entries, pseudoEntries) {
    const elementNodes = entry.elementNodes;
    const elementIndexes = entry.elementIndexes;
    let ei = 0;
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i];
      if (!e.isElement) continue;
      if (ei >= elementNodes.length || elementNodes[ei] !== e.node || elementIndexes[ei] !== e.index) return false;
      ei += 1;
    }
    if (ei !== elementNodes.length) return false;
    const pseudoNodes = entry.pseudoNodes;
    const pseudoNames = entry.pseudoNames;
    if (pseudoNodes.length !== pseudoEntries.length) return false;
    for (let i = 0; i < pseudoEntries.length; i += 1) {
      const p = pseudoEntries[i];
      const name = p.normalizedPseudo !== null && p.normalizedPseudo !== undefined
        ? p.normalizedPseudo
        : normalizePseudoElement(p.pseudo);
      if (pseudoNodes[i] !== p.node || pseudoNames[i] !== name) return false;
    }
    return true;
  }

  function resolveSnapshot(root, options, allowOverride, resolveKind = 'tree', dirtyHintNodes = null) {
    assertActive('resolve');
    if (!root || typeof root !== 'object') {
      throw resolverError('style kernel resolver: resolve root must be an object node', STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS, { key: 'root' });
    }
    const opts = options && typeof options === 'object' ? options : {};
    const normalized = normalizeResolverViewport(opts);
    const contextKey = contextKeyOf(normalized, opts);
    if (state.lastContextKey !== null && state.lastContextKey !== contextKey.key) {
      state.generation += 1;
      resetOutputReuseCache();
      clearSessionBytesCache();
    }
    state.lastContextKey = contextKey.key;

    const treeOptions = {
      viewport: { width: normalized.width, height: normalized.height },
      defaultFontSize,
      uaDefaults,
      schemaRev: state.schemaRev,
      safeAreaInsets: normalized.safeArea,
      media: normalized.media,
      pseudoElements: rulePseudoElements,
    };
    if (opts.pseudoStates !== undefined && opts.pseudoStates !== null) treeOptions.pseudoStates = opts.pseudoStates;

    let treeBytes;
    try {
      treeBytes = encodeTreeV2(root, treeOptions);
    } catch (err) {
      throw wrapKernelError(err, STYLE_KERNEL_RESOLVER_ERROR.TREE_INVALID, 'style kernel resolver: AST1 tree encoding failed');
    }
    const allowNodeErrors = allowOverride === true
      || (allowOverride === undefined && defaultAllowNodeErrors)
      || (allowOverride === undefined && opts.allowNodeErrors === true);

    const cacheEligible = isResolveCacheEligible(opts, contextKey, treeBytes);
    const useResolveMemo = isDirtyPassRequest(resolveKind, opts);
    const treeHash = treeBytesHash(treeBytes);
    let cacheKey = null;
    let cacheEntry = null;
    if (cacheEligible) {
      cacheKey = `${rulesGeneration}:${contextKey.key}:${treeHash}:${treeBytes.length}`;
      const candidate = useResolveMemo ? resolveLruCache.get(cacheKey) : undefined;
      if (candidate
        && candidate.rulesGeneration === rulesGeneration
        && candidate.contextKey === contextKey.key
        && candidate.treeHash === treeHash
        && treeBytesEqual(candidate.treeBytes, treeBytes)
        && (!candidate.hasErrors || allowNodeErrors)) {
        resolveLruCache.delete(cacheKey);
        resolveLruCache.set(cacheKey, candidate);
        cacheEntry = candidate;
      }
    }

    let out;
    let sideTables;
    let contentRows;
    if (cacheEntry !== null) {
      out = cacheEntry.out;
      sideTables = cacheEntry.sideTables;
      contentRows = cacheEntry.contentRows;
      state.stats.setTreeSkipCount += 1;
      state.stats.resolveMemoHitCount += 1;
    } else {
      try {
        let usedDirtyHint = false;
        if (dirtyHintNodes !== null && dirtyHintNodes.length > 0
          && typeof state.session.setTreeWithDirtyHint === 'function'
          && state.session.resolved === true) {
          // M897: only attach the dirty hint when a real tree upload is due;
          // byte-identical passes keep skipping `air_style_set_tree`.
          const sameUpload = treeUploadCache.session === state.session
            && treeUploadCache.rulesGeneration === rulesGeneration
            && treeUploadCache.length === treeBytes.length
            && treeUploadCache.hash === treeHash
            && treeBytesEqual(treeUploadCache.bytes, treeBytes);
          if (!sameUpload) {
            let hintIndices = null;
            try {
              const collected = collectTreeEntries(root, treeEntriesOptions);
              const indexByNode = new Map();
              for (const entry of collected.entries) indexByNode.set(entry.node, entry.index);
              const list = [];
              for (const dirtyNode of dirtyHintNodes) {
                const idx = indexByNode.get(dirtyNode);
                if (idx !== undefined) list.push(idx);
              }
              if (list.length > 0) hintIndices = list;
            } catch {
              hintIndices = null;
            }
            if (hintIndices !== null) {
              try {
                state.session.setTreeWithDirtyHint(treeBytes, hintIndices);
                state.stats.setTreeUploadCount += 1;
                treeUploadCache.session = state.session;
                treeUploadCache.bytes = treeBytes.slice();
                treeUploadCache.length = treeBytes.length;
                treeUploadCache.hash = treeHash;
                treeUploadCache.rulesGeneration = rulesGeneration;
                usedDirtyHint = true;
              } catch {
                clearTreeUploadCache();
                usedDirtyHint = false;
              }
            }
          }
        }
        if (usedDirtyHint) {
          state.session.resolveDirtyHint();
        } else {
          if (uploadTreeOnSession(state.session, treeBytes, treeHash)) {
            state.stats.setTreeUploadCount += 1;
          } else {
            state.stats.setTreeSkipCount += 1;
          }
          state.session.resolve();
        }
      } catch (err) {
        clearTreeUploadCache();
        clearResolveCache();
        throw wrapKernelError(err, STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED, 'style kernel resolver: kernel resolve failed');
      }
      ({ out, sideTables, contentRows } = readOutputsFromSession());
      state.stats.resolveMemoMissCount += 1;
    }
    const { entries, pseudoEntries } = collectTreeEntries(root, treeEntriesOptions);
    const expectedNodeCount = entries.length + pseudoEntries.length;
    if (out.nodeCount !== expectedNodeCount) {
      throw resolverError(
        `style kernel resolver: kernel node count ${out.nodeCount} does not match encoded AST1 nodes ${expectedNodeCount}`,
        STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED,
        { nodeCount: out.nodeCount, expectedNodeCount },
      );
    }

    const prevSnapshot = state.snapshot;
    const canTryLayoutMatch = prevSnapshot !== null
      && prevSnapshot.root === root
      && prevSnapshot.contextKey === contextKey.key
      && prevSnapshot.rulesGeneration === rulesGeneration
      && prevSnapshot.elementNodes !== null;
    const layoutMatch = canTryLayoutMatch && cacheEntryMatchesNodes(prevSnapshot, entries, pseudoEntries);

    const prevNodeErrorRecords = prevSnapshot !== null ? prevSnapshot.nodeErrorRecords : null;
    let nextNodeErrorRecords = null;
    let nodeErrorList = null;
    const pushRowError = (index, error, kind, node, pseudo) => {
      if (nextNodeErrorRecords === null) {
        nextNodeErrorRecords = new Array(out.nodeCount).fill(null);
        nodeErrorList = [];
      }
      let record = prevNodeErrorRecords !== null ? prevNodeErrorRecords[index] : null;
      if (record === null
        || record.code !== error
        || record.kind !== kind
        || record.node !== node
        || record.pseudo !== pseudo) {
        const info = describeRowError(error);
        record = Object.freeze(pseudo !== undefined
          ? {
            nodeIndex: index,
            code: error,
            name: info.name,
            errorCode: info.errorCode,
            message: info.message,
            kind,
            node,
            pseudo,
          }
          : {
            nodeIndex: index,
            code: error,
            name: info.name,
            errorCode: info.errorCode,
            message: info.message,
            kind,
            node,
          });
      }
      nextNodeErrorRecords[index] = record;
      nodeErrorList.push(record);
    };

    let stylesV2;
    let elementInfo;
    let pseudoByNode;
    let nodeErrors = EMPTY_NODE_ERRORS;
    let sgp1ByNode = null;
    let reusedSnapshotMaps = false;
    if (cacheEntry !== null && cacheEntryMatchesNodes(cacheEntry, entries, pseudoEntries)) {
      elementInfo = cacheEntry.elementInfo;
      pseudoByNode = cacheEntry.pseudoByNode;
      sgp1ByNode = cacheEntry.sgp1ByNode;
      nodeErrors = cacheEntry.nodeErrors;
      nextNodeErrorRecords = cacheEntry.nodeErrorRecords;
      stylesV2 = new Map();
      for (const [node, info] of elementInfo) {
        stylesV2.set(node, info.error === 0 ? info.row : null);
      }
      reusedSnapshotMaps = true;
    } else if (layoutMatch) {
      const prevElementInfo = prevSnapshot.elementInfo;
      const prevPseudoByNode = prevSnapshot.pseudoByNode;
      stylesV2 = new Map();
      let elementInfoAllSame = prevElementInfo.size === prevSnapshot.elementNodes.length;
      if (elementInfoAllSame) {
        for (const entry of entries) {
          if (!entry.isElement) continue;
          const prevInfo = prevElementInfo.get(entry.node);
          if (prevInfo === undefined
            || prevInfo.index !== entry.index
            || prevInfo.error !== (out.errors[entry.index] >>> 0)
            || prevInfo.row !== out.records[entry.index]) {
            elementInfoAllSame = false;
            break;
          }
        }
      }
      let pseudoAllSame = true;
      if (pseudoEntries.length === 0) {
        pseudoAllSame = prevPseudoByNode.size === 0;
      } else {
        for (const pseudoEntry of pseudoEntries) {
          const normalizedPseudo = normalizePseudoElement(pseudoEntry.pseudo) || pseudoEntry.normalizedPseudo;
          if (normalizedPseudo === null) {
            throw resolverError(
              `style kernel resolver: invalid pseudo-element name ${JSON.stringify(pseudoEntry.pseudo)} in AST1 tree`,
              STYLE_KERNEL_RESOLVER_ERROR.TREE_INVALID,
              { pseudo: pseudoEntry.pseudo },
            );
          }
          const prevByPseudo = prevPseudoByNode.get(pseudoEntry.node);
          const prevInfo = prevByPseudo !== undefined ? prevByPseudo.get(normalizedPseudo) : undefined;
          if (prevInfo === undefined
            || prevInfo.index !== pseudoEntry.index
            || prevInfo.error !== (out.errors[pseudoEntry.index] >>> 0)
            || prevInfo.row !== out.records[pseudoEntry.index]) {
            pseudoAllSame = false;
            break;
          }
        }
      }
      if (elementInfoAllSame) elementInfo = prevElementInfo;
      if (pseudoAllSame) pseudoByNode = prevPseudoByNode;
      const rebuildElementInfo = !elementInfoAllSame;
      const rebuildPseudoByNode = !pseudoAllSame;
      if (rebuildElementInfo) elementInfo = new Map();
      if (rebuildPseudoByNode) pseudoByNode = new Map();
      for (const entry of entries) {
        if (!entry.isElement) continue;
        const row = out.records[entry.index];
        const error = out.errors[entry.index] >>> 0;
        const prevInfo = prevElementInfo.get(entry.node);
        const sameInfo = prevInfo !== undefined
          && prevInfo.index === entry.index
          && prevInfo.row === row
          && prevInfo.error === error;
        if (rebuildElementInfo) {
          elementInfo.set(entry.node, sameInfo ? prevInfo : { index: entry.index, row, error });
        }
        stylesV2.set(entry.node, error === 0 ? row : null);
        if (error !== 0) pushRowError(entry.index, error, 'element', entry.node, undefined);
      }
      if (rebuildPseudoByNode) {
        for (const pseudoEntry of pseudoEntries) {
          const row = out.records[pseudoEntry.index];
          const error = out.errors[pseudoEntry.index] >>> 0;
          const normalizedPseudo = normalizePseudoElement(pseudoEntry.pseudo) || pseudoEntry.normalizedPseudo;
          const prevByPseudo = prevPseudoByNode.get(pseudoEntry.node);
          const prevInfo = prevByPseudo !== undefined ? prevByPseudo.get(normalizedPseudo) : undefined;
          const sameInfo = prevInfo !== undefined
            && prevInfo.index === pseudoEntry.index
            && prevInfo.row === row
            && prevInfo.error === error;
          let byPseudo = pseudoByNode.get(pseudoEntry.node);
          if (!byPseudo) {
            byPseudo = new Map();
            pseudoByNode.set(pseudoEntry.node, byPseudo);
          }
          byPseudo.set(normalizedPseudo, sameInfo ? prevInfo : {
            index: pseudoEntry.index,
            row,
            error,
            resolved: error === 0 && row[0] !== 0,
          });
          if (error !== 0) {
            pushRowError(pseudoEntry.index, error, 'pseudo', pseudoEntry.node, normalizedPseudo);
          }
        }
      } else if (pseudoEntries.length > 0) {
        for (const pseudoEntry of pseudoEntries) {
          const error = out.errors[pseudoEntry.index] >>> 0;
          if (error !== 0) {
            const normalizedPseudo = normalizePseudoElement(pseudoEntry.pseudo) || pseudoEntry.normalizedPseudo;
            pushRowError(pseudoEntry.index, error, 'pseudo', pseudoEntry.node, normalizedPseudo);
          }
        }
      }
      if (nodeErrorList !== null) {
        nodeErrors = prevSnapshot.nodeErrors.length === nodeErrorList.length
          && nodeErrorList.every((rec, idx) => rec === prevSnapshot.nodeErrors[idx])
          ? prevSnapshot.nodeErrors
          : Object.freeze(nodeErrorList.slice());
      }
    } else {
      stylesV2 = new Map();
      elementInfo = new Map();
      pseudoByNode = new Map();
      for (const entry of entries) {
        if (!entry.isElement) continue;
        const row = out.records[entry.index];
        const error = out.errors[entry.index] >>> 0;
        elementInfo.set(entry.node, { index: entry.index, row, error });
        if (error === 0) stylesV2.set(entry.node, row);
        else {
          stylesV2.set(entry.node, null);
          pushRowError(entry.index, error, 'element', entry.node, undefined);
        }
      }
      for (const pseudoEntry of pseudoEntries) {
        const row = out.records[pseudoEntry.index];
        const error = out.errors[pseudoEntry.index] >>> 0;
        const normalizedPseudo = normalizePseudoElement(pseudoEntry.pseudo) || pseudoEntry.normalizedPseudo;
        if (normalizedPseudo === null) {
          throw resolverError(
            `style kernel resolver: invalid pseudo-element name ${JSON.stringify(pseudoEntry.pseudo)} in AST1 tree`,
            STYLE_KERNEL_RESOLVER_ERROR.TREE_INVALID,
            { pseudo: pseudoEntry.pseudo },
          );
        }
        let byPseudo = pseudoByNode.get(pseudoEntry.node);
        if (!byPseudo) {
          byPseudo = new Map();
          pseudoByNode.set(pseudoEntry.node, byPseudo);
        }
        const resolved = error === 0 && row[0] !== 0;
        byPseudo.set(normalizedPseudo, {
          index: pseudoEntry.index,
          row,
          error,
          resolved,
        });
        if (error !== 0) {
          pushRowError(pseudoEntry.index, error, 'pseudo', pseudoEntry.node, normalizedPseudo);
        }
      }
      if (nodeErrorList !== null) nodeErrors = Object.freeze(nodeErrorList.slice());
    }
    if (nextNodeErrorRecords === null) nextNodeErrorRecords = new Array(out.nodeCount).fill(null);
    if (nodeErrors.length > 0 && !allowNodeErrors) {
      const first = nodeErrors[0];
      const errorCode = first.code === STYLE_KERNEL_ROW_ERROR.NON_REPRESENTABLE
        ? STYLE_KERNEL_RESOLVER_ERROR.NODE_NON_REPRESENTABLE
        : first.code === STYLE_KERNEL_ROW_ERROR.UNSUPPORTED
          ? STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED
          : STYLE_KERNEL_RESOLVER_ERROR.NODE_ERROR;
      throw resolverError(
        `style kernel resolve produced ${nodeErrors.length} typed node error(s) (first: node ${first.nodeIndex} ${first.name}${first.pseudo ? ` ${first.pseudo}` : ''})`,
        errorCode,
        {
          operation: 'resolve',
          rowErrorCode: first.code,
          nodeIndex: first.nodeIndex,
          nodeErrors: Object.freeze(nodeErrors.slice()),
          nodeIndexes: nodeErrors.map((entry) => entry.nodeIndex),
          nodeCount: out.nodeCount,
        },
      );
    }

    const prevElementRows = state.prevElementRows;
    let recomputedNodes;
    let nextPrev;
    let cacheHitCount;
    if (reusedSnapshotMaps) {
      if (prevElementRows === cacheEntry.prevElementRows) {
        recomputedNodes = [];
        cacheHitCount = elementInfo.size;
      } else {
        recomputedNodes = [];
        for (const [node, info] of elementInfo) {
          const prev = prevElementRows ? prevElementRows.get(node) : undefined;
          if (!prev || prev.error !== info.error || prev.row !== info.row) recomputedNodes.push(node);
        }
        cacheHitCount = elementInfo.size - recomputedNodes.length;
      }
      nextPrev = cacheEntry.prevElementRows;
    } else {
      recomputedNodes = [];
      for (const [node, info] of elementInfo) {
        const prev = prevElementRows ? prevElementRows.get(node) : undefined;
        if (!prev) {
          recomputedNodes.push(node);
          continue;
        }
        if (prev.row === info.row && prev.error === info.error) continue;
        if (prev.error === info.error && u32ArraysEqual(prev.row, info.row)) continue;
        recomputedNodes.push(node);
      }
      cacheHitCount = elementInfo.size - recomputedNodes.length;
      if (recomputedNodes.length === 0 && prevElementRows !== null && prevElementRows.size === elementInfo.size) {
        nextPrev = prevElementRows;
      } else {
        nextPrev = new Map();
        for (const [node, info] of elementInfo) {
          const prev = prevElementRows ? prevElementRows.get(node) : undefined;
          nextPrev.set(node, prev !== undefined && prev.row === info.row && prev.error === info.error
            ? prev
            : { row: info.row, error: info.error });
        }
      }
    }

    let elementNodes = layoutMatch ? prevSnapshot.elementNodes : null;
    let elementIndexes = layoutMatch ? prevSnapshot.elementIndexes : null;
    let pseudoNodes = layoutMatch ? prevSnapshot.pseudoNodes : null;
    let pseudoNames = layoutMatch ? prevSnapshot.pseudoNames : null;
    if (elementNodes === null) {
      elementNodes = [];
      elementIndexes = [];
      for (const entry of entries) {
        if (!entry.isElement) continue;
        elementNodes.push(entry.node);
        elementIndexes.push(entry.index);
      }
      pseudoNodes = [];
      pseudoNames = [];
      for (const pseudoEntry of pseudoEntries) {
        pseudoNodes.push(pseudoEntry.node);
        pseudoNames.push(pseudoEntry.normalizedPseudo !== null && pseudoEntry.normalizedPseudo !== undefined
          ? pseudoEntry.normalizedPseudo
          : normalizePseudoElement(pseudoEntry.pseudo));
      }
    }

    let extrasDecoded = cacheEntry !== null ? cacheEntry.extrasDecoded : undefined;
    let customPropsDecoded = cacheEntry !== null ? cacheEntry.customPropsDecoded : undefined;
    let extrasCaptureFailed = false;
    let customPropsCaptureFailed = false;
    let sgp1Rows = cacheEntry !== null ? cacheEntry.sgp1Rows : null;
    if (cacheEntry === null) {
      try {
        const sgp1Exp = exportsObject();
        const sgp1Mem = memoryObject();
        const sgp1Handle = state.session && state.session.handle !== undefined ? state.session.handle : null;
        if (sgp1Exp && sgp1Mem && sgp1Handle !== null && typeof sgp1Exp.air_style_svg_paint_ptr === 'function') {
          let sgp1Hit = false;
          const sgp1Len = typeof sgp1Exp.air_style_svg_paint_len === 'function'
            ? (sgp1Exp.air_style_svg_paint_len(sgp1Handle) >>> 0)
            : -1;
          const sgp1Ptr = sgp1Len > 0 ? (sgp1Exp.air_style_svg_paint_ptr(sgp1Handle) >>> 0) : 0;
          if (sgp1Len > 0 && sgp1Ptr !== 0 && (sgp1Ptr & 3) === 0 && (sgp1Len & 3) === 0) {
            sgp1Hit = sessionBytesCacheMatches('sgp1', sgp1Mem, sgp1Ptr, sgp1Len, out.nodeCount, 0);
          }
          if (sgp1Hit) {
            sgp1Rows = state.sessionBytesCache.sgp1.value;
            if (layoutMatch && prevSnapshot.sgp1ByNode !== null) {
              sgp1ByNode = prevSnapshot.sgp1ByNode;
            }
          } else {
            const tbl = readSessionSgp1(sgp1Exp, sgp1Mem, sgp1Handle);
            if (tbl && Array.isArray(tbl.rows) && tbl.nodeCount === out.nodeCount) {
              sgp1Rows = tbl.rows;
              storeSessionBytesCache('sgp1', sgp1Mem, sgp1Ptr, sgp1Len, out.nodeCount, 0, sgp1Rows);
            } else {
              state.sessionBytesCache.sgp1 = null;
            }
          }
        }
      } catch (_sgp1ReadErr) { sgp1Rows = null; }

      // Decode SCX1/SCR1 against this session's live output before any later
      // cache hit could leave the WASM session on a different cached state.
      const expForExtras = exportsObject();
      const memForExtras = memoryObject();
      if (expForExtras !== null && state.session && state.session.handle !== undefined && state.session.handle !== null) {
        if (kernelExtrasAvailable !== false) {
          try {
            const exLen = typeof expForExtras.air_style_extras_len === 'function'
              ? (expForExtras.air_style_extras_len(state.session.handle) >>> 0)
              : -1;
            const exPtr = exLen > 0 ? (expForExtras.air_style_extras_ptr(state.session.handle) >>> 0) : 0;
            const exCount = typeof expForExtras.air_style_extras_count === 'function'
              ? (expForExtras.air_style_extras_count(state.session.handle) >>> 0)
              : -1;
            const exStrideOk = typeof expForExtras.air_style_extras_stride_u32 !== 'function'
              || (expForExtras.air_style_extras_stride_u32() >>> 0) === 48;
            if (exStrideOk && exCount === out.nodeCount
              && sessionBytesCacheMatches('scx1', memForExtras, exPtr, exLen, out.nodeCount, exCount)) {
              extrasDecoded = state.sessionBytesCache.scx1.value;
            } else {
              const tbl = readStyleKernelExtrasTable(expForExtras, state.session.handle, memForExtras);
              extrasDecoded = tbl === undefined ? null : tbl;
              if (tbl !== undefined && tbl !== null) {
                storeSessionBytesCache('scx1', memForExtras, exPtr, exLen, out.nodeCount, exCount, extrasDecoded);
              } else {
                state.sessionBytesCache.scx1 = null;
              }
            }
          } catch { extrasCaptureFailed = true; }
        }
        if (kernelCustomPropsAvailable !== false) {
          try {
            const cpLen = typeof expForExtras.air_style_custom_props_len === 'function'
              ? (expForExtras.air_style_custom_props_len(state.session.handle) >>> 0)
              : -1;
            const cpPtr = cpLen > 0 ? (expForExtras.air_style_custom_props_ptr(state.session.handle) >>> 0) : 0;
            const cpCount = typeof expForExtras.air_style_custom_props_count === 'function'
              ? (expForExtras.air_style_custom_props_count(state.session.handle) >>> 0)
              : -1;
            const cpStrideOk = typeof expForExtras.air_style_custom_props_stride_u32 !== 'function'
              || (expForExtras.air_style_custom_props_stride_u32() >>> 0) === 5;
            if (cpStrideOk
              && sessionBytesCacheMatches('scr1', memForExtras, cpPtr, cpLen, out.nodeCount, cpCount)) {
              customPropsDecoded = state.sessionBytesCache.scr1.value;
            } else {
              const byRow = readStyleKernelCustomPropsTable(expForExtras, state.session.handle, memForExtras, out.nodeCount);
              customPropsDecoded = byRow === undefined ? null : byRow;
              if (byRow !== undefined && byRow !== null) {
                storeSessionBytesCache('scr1', memForExtras, cpPtr, cpLen, out.nodeCount, cpCount, customPropsDecoded);
              } else {
                state.sessionBytesCache.scr1 = null;
              }
            }
          } catch { customPropsCaptureFailed = true; }
        }
      }
    }
    if (!reusedSnapshotMaps && sgp1ByNode === null && sgp1Rows !== null && sgp1Rows !== undefined) {
      sgp1ByNode = new Map();
      for (let ei = 0; ei < entries.length; ei += 1) {
        const entry = entries[ei];
        if (!entry || !entry.isElement) continue;
        const r = sgp1Rows[entry.index];
        if (Array.isArray(r) && r.length > 0) sgp1ByNode.set(entry.node, r);
      }
    }
    if (cacheEntry === null && cacheEligible && cacheKey !== null && nodeErrors.length === 0
      && !extrasCaptureFailed && !customPropsCaptureFailed) {
      const entryToStore = {
        rulesGeneration,
        contextKey: contextKey.key,
        treeHash,
        treeBytes: treeBytes.slice(),
        out,
        sideTables,
        contentRows,
        sgp1Rows,
        sgp1ByNode,
        extrasDecoded,
        customPropsDecoded,
        nodeErrors,
        nodeErrorRecords: nextNodeErrorRecords,
        elementInfo,
        pseudoByNode,
        prevElementRows: nextPrev,
        recomputedNodes: Object.freeze(recomputedNodes.slice()),
        cacheHitCount,
        elementNodes,
        elementIndexes,
        pseudoNodes,
        pseudoNames,
        hasErrors: false,
      };
      if (resolveLruCache.has(cacheKey)) resolveLruCache.delete(cacheKey);
      resolveLruCache.set(cacheKey, entryToStore);
      while (resolveLruCache.size > RESOLVE_CACHE_LIMIT) {
        resolveLruCache.delete(resolveLruCache.keys().next().value);
      }
    }
    state.snapshot = {
      root,
      sgp1ByNode,
      stylesV2,
      elementInfo,
      pseudoByNode,
      sideTables,
      contentRows,
      nodeCount: out.nodeCount,
      ...(extrasDecoded !== undefined ? { extrasDecoded } : {}),
      ...(customPropsDecoded !== undefined ? { customPropsDecoded } : {}),
      ...(out.extrasTable !== undefined ? { extrasTable: out.extrasTable } : {}),
      ...(out.customPropsByRow !== undefined ? { customPropsByRow: out.customPropsByRow } : {}),
      nodeErrors,
      viewportWidth: normalized.width,
      viewportHeight: normalized.height,
      contextKey: contextKey.key,
      contextCacheable: contextKey.cacheable,
      contextFields: contextKey.fields,
      contextNormalized: normalized,
      rulesGeneration,
      elementNodes,
      elementIndexes,
      pseudoNodes,
      pseudoNames,
      nodeErrorRecords: nextNodeErrorRecords,
    };
    state.prevElementRows = nextPrev;
    state.lastRoot = root;
    state.viewportWidth = normalized.width;
    state.sideTables = sideTables;
    state.stats.recomputedCount += recomputedNodes.length;
    state.stats.cacheHitCount += cacheHitCount;

    return {
      styles: null,
      stylesV2,
      sideTables: null,
      sideTablesV2: sideTables,
      contentRows,
      recomputedNodes,
      recomputedCount: recomputedNodes.length,
      cacheHitCount,
      nodeErrors,
      nodeCount: out.nodeCount,
      kernelRecomputedCount: out.recomputedCount >>> 0,
    };
  }

  function lookupElementInfo(node) {
    const snap = state.snapshot;
    if (!snap) return null;
    return snap.elementInfo.get(node) || null;
  }

  function lookupPseudoInfo(node, normalizedPseudo) {
    const snap = state.snapshot;
    if (!snap) return null;
    const byPseudo = snap.pseudoByNode.get(node);
    if (!byPseudo) return null;
    return byPseudo.get(normalizedPseudo) || null;
  }

  function ensureSnapshotForNode(node, options) {
    if (!isObjectLike(node)) return null;
    const root = rootForNode(node);
    const snap = state.snapshot;
    if (snap && snap.root === root) {
      if (options === undefined) return snap;
      // Getter snapshot reuse: when the normalized context key matches the
      // last resolved snapshot (and the pseudo-state source is enumerable),
      // reuse the snapshot instead of re-encoding + re-resolving the full
      // tree per getter call. Callers that mutated the tree in place must run
      // resolveTree/resolveDirty first (same contract as getStyleRecordV2).
      const normalized = normalizeResolverViewport(options);
      if (snap.contextCacheable === true && snap.contextFields !== undefined
        && snap.contextFields.pseudoKey === 'default' && contextOptionsViewportOnly(options)
        && (snap.contextNormalized === normalized
          || contextFieldsMatch(snap.contextFields, normalized))) return snap;
      const contextKey = contextKeyOf(normalized, options);
      if (contextKey.cacheable && snap.contextCacheable && snap.contextKey === contextKey.key) return snap;
      return resolveSnapshot(root, options);
    }
    return resolveSnapshot(root, options === undefined ? {} : options);
  }

  // M347: snapshot reuse for `resolveNode` / `resolvePseudo` when the caller
  // passes options whose normalized context key equals the resolved snapshot's
  // (same cacheability rule as the getters above). The assembly layout/paint
  // paths call these per node and per pseudo with `{ viewport }`; without reuse
  // every call would re-encode + re-resolve the whole tree.
  function snapshotReusableFor(root, options) {
    const snap = state.snapshot;
    if (!snap || snap.root !== root) return false;
    const normalized = normalizeResolverViewport(options);
    if (snap.contextCacheable === true && snap.contextFields !== undefined
      && snap.contextFields.pseudoKey === 'default' && contextOptionsViewportOnly(options)
      && (snap.contextNormalized === normalized
        || contextFieldsMatch(snap.contextFields, normalized))) {
      return true;
    }
    const contextKey = contextKeyOf(normalized, options);
    return contextKey.cacheable && snap.contextCacheable === true && snap.contextKey === contextKey.key;
  }

  function rowForNodeOrPseudo(node, pseudoOrOptions) {
    if (!isObjectLike(node) || !isElementNodeLike(node)) return null;
    let pseudo = null;
    let options;
    if (typeof pseudoOrOptions === 'string') {
      pseudo = normalizePseudoCached(pseudoOrOptions);
      if (pseudo === null) return null;
    } else if (pseudoOrOptions !== null && typeof pseudoOrOptions === 'object' && !Array.isArray(pseudoOrOptions)) {
      options = pseudoOrOptions;
    }
    ensureSnapshotForNode(node, options);
    const snap = state.snapshot;
    if (pseudo !== null) {
      if (!rulePseudoElements.includes(pseudo)) return null;
      if (!snap) return null;
      const byPseudo = snap.pseudoByNode.get(node);
      const info = byPseudo ? (byPseudo.get(pseudo) || null) : null;
      if (!info || info.error !== 0 || !info.resolved) return null;
      return info.row;
    }
    const info = snap ? (snap.elementInfo.get(node) || null) : null;
    if (!info || info.error !== 0) return null;
    return info.row;
  }

  function sideRowFor(row, kind) {
    if (!row) return null;
    let ref;
    switch (kind) {
      case 'textExtras': ref = row[SIDE_TABLE_REF_WORD.textExtras] >>> 0; break;
      case 'tableStyles': ref = row[SIDE_TABLE_REF_WORD.tableStyles] >>> 0; break;
      case 'gridTracks': ref = row[SIDE_TABLE_REF_WORD.gridTracks] >>> 0; break;
      case 'transforms': ref = row[SIDE_TABLE_REF_WORD.transforms] >>> 0; break;
      case 'animations': ref = row[SIDE_TABLE_REF_WORD.animations] >>> 0; break;
      case 'images': ref = row[SIDE_TABLE_REF_WORD.images] >>> 0; break;
      case 'shadows': ref = row[SIDE_TABLE_REF_WORD.shadows] >>> 0; break;
      case 'filters': ref = row[SIDE_TABLE_REF_WORD.filters] >>> 0; break;
      case 'backdropFilters': ref = row[SIDE_TABLE_REF_WORD.backdropFilters] >>> 0; break;
      case 'clipShapes': ref = row[SIDE_TABLE_REF_WORD.clipShapes] >>> 0; break;
      case 'gradients': ref = row[SIDE_TABLE_REF_WORD.gradients] >>> 0; break;
      case 'backgroundLayers': ref = row[SIDE_TABLE_REF_WORD.backgroundLayers] >>> 0; break;
      default: ref = row[SIDE_TABLE_REF_WORD[kind]] >>> 0; break;
    }
    if (ref === 0) return null;
    const tables = state.snapshot ? state.snapshot.sideTables : state.sideTables;
    if (!tables) return null;
    let table;
    switch (kind) {
      case 'textExtras': table = tables.textExtras; break;
      case 'tableStyles': table = tables.tableStyles; break;
      case 'gridTracks': table = tables.gridTracks; break;
      case 'transforms': table = tables.transforms; break;
      case 'animations': table = tables.animations; break;
      case 'images': table = tables.images; break;
      case 'shadows': table = tables.shadows; break;
      case 'filters': table = tables.filters; break;
      case 'backdropFilters': table = tables.backdropFilters; break;
      case 'clipShapes': table = tables.clipShapes; break;
      case 'gradients': table = tables.gradients; break;
      case 'backgroundLayers': table = tables.backgroundLayers; break;
      default: table = tables[kind]; break;
    }
    if (!Array.isArray(table) || ref > table.length) return null;
    return table[ref - 1] || null;
  }

  function unsupported(method) {
    const reason = UNSUPPORTED_METHOD_REASONS[method] || 'not supported by the style kernel facade';
    return resolverError(
      `style kernel resolver: ${method} is not supported (${reason})`,
      STYLE_KERNEL_RESOLVER_ERROR.UNSUPPORTED_METHOD,
      { method, reason },
    );
  }

  function kernelContentAvailableNow() {
    if (kernelContentAvailable !== null) return kernelContentAvailable;
    return state.snapshot !== null && state.snapshot.contentRows !== undefined;
  }

  function delegateContent(node, pseudoElement, options) {
    if (contentDelegate === null) {
      throw resolverError(
        'style kernel resolver: getPseudoContent requires a kernel built with the content-info feature (air_style_content_*) or a JS contentDelegate (the default kernel profiles emit no content/counter data)',
        STYLE_KERNEL_RESOLVER_ERROR.CONTENT_UNSUPPORTED,
        { method: 'getPseudoContent', node, pseudo: pseudoElement, hasKernelContent: false },
      );
    }
    return contentDelegate(node, pseudoElement, options);
  }

  function currentSideTables() {
    return state.snapshot ? state.snapshot.sideTables : state.sideTables;
  }

  function kernelPseudoContentResult(snap, node, wanted) {
    const info = lookupPseudoInfo(node, wanted);
    if (!info) return null;
    // M534: kernel content rows are the only content source when the kernel
    // content-info surface is active. A typed pseudo row error leaves no SCT1
    // row, so fail closed (null) instead of consulting the JS contentDelegate.
    if (info.error !== 0) return null;
    if (!info.resolved) return null;
    const row = snap.contentRows[info.index];
    return row === undefined || row === null ? null : cloneSct1Rows([row])[0];
  }

  const facade = {
    get name() { return STYLE_KERNEL_RESOLVER_NAME; },
    get mode() { return binding.mode; },
    get kernelKind() { return binding.kind; },
    get abiVersion() { return 1; },
    get recordWords() { return 128; },
    get defaultFontSize() { return defaultFontSize; },
    get uaDefaults() { return uaDefaults; },
    get disposed() { return state.disposed; },
    get generation() { return state.generation; },
    get stats() { return state.stats; },
    get _pseudoEpoch() { return 0; },
    get pseudoElementNames() { return rulePseudoElements.slice(); },
    get rules() {
      return Object.freeze({
        ruleCount: merged.ruleCount,
        authorRuleCount: merged.authorRuleCount,
        appendedRuleCount: merged.appendedRuleCount,
        includeBaseHideRules,
        pseudoElements: rulePseudoElements.slice(),
      });
    },
    get hasContentDelegate() { return contentDelegate !== null; },
    get hasKernelContent() { return kernelContentAvailableNow(); },
    get hasKernelExtras() { return kernelExtrasAvailableNow(); },
    get hasKernelCustomProps() { return kernelCustomPropsAvailableNow(); },

    resolveTree(root, options = {}) {
      return resolveSnapshot(root, options);
    },

    resolveDirty(dirtyNodes, options = {}) {
      assertActive('resolveDirty');
      const opts = options && typeof options === 'object' ? options : {};
      let root = opts.root !== undefined && opts.root !== null ? opts.root : state.lastRoot;
      if (root === null || root === undefined) {
        const list = Array.isArray(dirtyNodes) ? dirtyNodes : (dirtyNodes ? [dirtyNodes] : []);
        let node = null;
        for (const item of list) {
          if (item && typeof item === 'object') {
            node = item.node && typeof item.node === 'object' ? item.node : item;
            break;
          }
        }
        if (node !== null) root = rootForNode(node);
      }
      if (root === null || root === undefined) {
        throw resolverError(
          'style kernel resolver: resolveDirty requires a previously resolved tree (or options.root / a dirty node with a parent chain)',
          STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
          { operation: 'resolveDirty' },
        );
      }
      // M897: dirty-subset path — upload the changed tree with the dirty
      // index hint packed behind the bit31 length flag so the kernel reuses
      // cached per-node cascade state for unchanged nodes; the kernel falls
      // back to the full resolve on any structural/header change, and the
      // row diff below keeps the recomputedNodes contract unchanged.
      const hintNodes = [];
      {
        const list = Array.isArray(dirtyNodes) ? dirtyNodes : (dirtyNodes ? [dirtyNodes] : []);
        for (const item of list) {
          if (item && typeof item === 'object') {
            const node = item.node && typeof item.node === 'object' ? item.node : item;
            if (node && typeof node === 'object') hintNodes.push(node);
          }
        }
      }
      return resolveSnapshot(root, opts, undefined, 'dirty', hintNodes);
    },

    expandDirty(records) {
      assertActive('expandDirty');
      if (!records || typeof records !== 'object') return [];
      const isList = Array.isArray(records);
      const count = isList ? records.length : 1;
      const hasOwn = Object.prototype.hasOwnProperty;
      const out = [];
      let byNode = null;
      for (let i = 0; i < count; i += 1) {
        const item = isList ? records[i] : records;
        if (item === null || typeof item !== 'object') continue;
        let node;
        let rawMask;
        const itemNode = item.node;
        if (itemNode && typeof itemNode === 'object') {
          node = itemNode;
          rawMask = item.mask;
        } else if (typeof item.tagName === 'string' || typeof item.nodeType === 'number'
          || Array.isArray(item.childNodes) || (item.attributes && typeof item.attributes === 'object')
          || hasOwn.call(item, 'parentNode')) {
          node = item;
          rawMask = undefined;
        } else {
          continue;
        }
        let mask;
        if (typeof rawMask !== 'number' || !Number.isFinite(rawMask)) mask = DIRTY_MASK;
        else {
          const clamped = rawMask & DIRTY_MASK;
          mask = clamped === 0 ? DIRTY_MASK : clamped;
        }
        if (byNode === null) byNode = new Map();
        const existing = byNode.get(node);
        if (existing === undefined) {
          const record = { node, mask };
          byNode.set(node, record);
          out.push(record);
        } else {
          existing.mask = mergeDirtyMask(existing.mask, mask);
        }
      }
      return out;
    },

    resolveNode(node, options = {}) {
      assertActive('resolveNode');
      state.stats.resolveNodeCalls += 1;
      if (!isObjectLike(node) || !isElementNodeLike(node)) return null;
      const opts = options && typeof options === 'object' ? options : {};
      const root = rootForNode(node);
      const allow = opts.allowNodeErrors === true ? true : undefined;
      const snap = state.snapshot;
      const hasOpts = Object.keys(opts).length > 0;
      const reusable = hasOpts && snap && snap.root === root && snap.elementInfo.has(node)
        && snapshotReusableFor(root, opts);
      if (!reusable && (hasOpts || !snap || snap.root !== root || !snap.elementInfo.has(node))) {
        resolveSnapshot(root, opts, allow);
      }
      const info = lookupElementInfo(node);
      if (!info) return null;
      if (info.error !== 0) {
        if (allow || defaultAllowNodeErrors) return null;
        if (reusable) resolveSnapshot(root, opts, allow);
        const described = describeRowError(info.error);
        throw resolverError(
          `style kernel resolver: node row error ${info.code} (${described.name})`,
          described.errorCode,
          { operation: 'resolveNode', rowErrorCode: info.code, nodeIndex: info.index },
        );
      }
      return info.row;
    },

    resolvePseudo(node, pseudoElement, options = {}) {
      assertActive('resolvePseudo');
      if (!isObjectLike(node) || !isElementNodeLike(node)) return null;
      const wanted = normalizePseudoElement(pseudoElement);
      if (wanted === null) return null;
      if (!rulePseudoElements.includes(wanted)) return null;
      const opts = options && typeof options === 'object' ? options : {};
      const root = rootForNode(node);
      const allow = opts.allowNodeErrors === true ? true : undefined;
      const snap = state.snapshot;
      const hasOpts = Object.keys(opts).length > 0;
      const reusable = hasOpts && snap && snap.root === root && snap.elementInfo.has(node)
        && snapshotReusableFor(root, opts);
      if (!reusable && (hasOpts || !snap || snap.root !== root || !snap.elementInfo.has(node))) {
        resolveSnapshot(root, opts, allow);
      }
      const info = lookupPseudoInfo(node, wanted);
      if (!info) return null;
      if (info.error !== 0) {
        if (allow || defaultAllowNodeErrors) return null;
        if (reusable) resolveSnapshot(root, opts, allow);
        const described = describeRowError(info.error);
        throw resolverError(
          `style kernel resolver: pseudo row error ${info.code} (${described.name})`,
          described.errorCode,
          { operation: 'resolvePseudo', rowErrorCode: info.code, nodeIndex: info.index, pseudo: wanted },
        );
      }
      return info.resolved ? info.row : null;
    },

    getStyleRecordV2(node, pseudoElement) {
      if (!isObjectLike(node)) return null;
      if (pseudoElement !== undefined && pseudoElement !== null) {
        const wanted = normalizePseudoElement(pseudoElement);
        if (wanted === null) return null;
        const info = lookupPseudoInfo(node, wanted);
        if (!info || info.error !== 0 || !info.resolved) return null;
        return info.row;
      }
      const info = lookupElementInfo(node);
      if (!info || info.error !== 0) return null;
      return info.row;
    },

    getSvgPaintEntry(node) {
      const snap = state.snapshot;
      if (!snap || !snap.sgp1ByNode || !node || typeof node !== 'object') return null;
      const row = snap.sgp1ByNode.get(node);
      if (!row || row.length === 0) return null;
      const ORIGIN = SGP1_ORIGIN;
      const sameColor = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length >= 3 && b.length >= 3
        && Math.abs(Number(a[0]) - Number(b[0])) < 1e-3
        && Math.abs(Number(a[1]) - Number(b[1])) < 1e-3
        && Math.abs(Number(a[2]) - Number(b[2])) < 1e-3;
      let rowColor = null;
      for (let i = 0; i < row.length; i += 1) {
        const e = row[i];
        if (e && e.propName === 'color' && e.valueKind === SGP1_VK.COLOR && Array.isArray(e.value)) {
          rowColor = e.value;
          break;
        }
      }
      if (rowColor === null) {
        let cur = null;
        try { cur = node.parentNode; } catch { cur = null; }
        const seen = new Set();
        while (cur && typeof cur === 'object' && !seen.has(cur) && rowColor === null) {
          seen.add(cur);
          const prow = snap.sgp1ByNode.get(cur);
          if (Array.isArray(prow)) {
            for (let i = 0; i < prow.length; i += 1) {
              const e = prow[i];
              if (e && e.propName === 'color' && e.valueKind === SGP1_VK.COLOR && Array.isArray(e.value)) {
                rowColor = e.value;
                break;
              }
            }
          }
          try { cur = cur.parentNode; } catch { cur = null; }
        }
      }
      const effective = new Map();
      const inheritedOnly = [];
      const resets = {};
      const inheritResets = [];
      for (let i = 0; i < row.length; i += 1) {
        const e = row[i];
        if (!e || e.valueKind === SGP1_VK.NONE) continue;
        const prop = e.propName;
        if (prop === 'color') {
          if (e.origin === ORIGIN.INHERITED_ONLY && !inheritedOnly.includes('color')) inheritedOnly.push('color');
          continue;
        }
        if (e.origin === ORIGIN.INHERITED_ONLY) {
          if (!inheritedOnly.includes(prop)) inheritedOnly.push(prop);
          continue;
        }
        const origin = e.origin;
        const isReset = origin === ORIGIN.RESET_INITIAL || origin === ORIGIN.RESET_INHERIT
          || origin === ORIGIN.RESET_INHERIT_NO_ANCESTOR || origin === ORIGIN.UNRESOLVED_VAR
          || origin === ORIGIN.UNSET_INHERITED || origin === ORIGIN.UNSET_NON_INHERITED;
        if (isReset) {
          const initial = INITIAL[prop];
          const isInheritKeyword = origin === ORIGIN.RESET_INHERIT || origin === ORIGIN.RESET_INHERIT_NO_ANCESTOR;
          const isUnsetKeyword = origin === ORIGIN.UNSET_INHERITED || origin === ORIGIN.UNSET_NON_INHERITED;
          const inheritLike = isInheritKeyword || (isUnsetKeyword && !NON_INHERITED[prop]);
          if (inheritLike) {
            if (!inheritResets.includes(prop)) inheritResets.push(prop);
            resets[prop] = typeof initial === 'string' ? initial : (sgp1EntryToCss(e) || '');
            continue;
          }
          let v = typeof initial === 'string' ? initial : sgp1EntryToCss(e);
          if (typeof v !== 'string' || v.length === 0) continue;
          effective.set(prop, v);
          resets[prop] = v;
          continue;
        }
        if (e.valueKind === SGP1_VK.PAINT && e.paintKind === 2) {
          const url = e.value && typeof e.value.url === 'string' ? e.value.url : '';
          if (url.length > 0 && !url.startsWith('#')) {
            const col = e.value && Array.isArray(e.value.color) ? e.value.color : null;
            const black = col && Math.abs(col[0]) < 1e-3 && Math.abs(col[1]) < 1e-3 && Math.abs(col[2]) < 1e-3;
            if (black) continue;
          }
        }
        let css = sgp1EntryToCss(e);
        if (typeof css !== 'string' || css.length === 0) continue;
        if (e.valueKind === SGP1_VK.KEYWORD) {
          const canon = KW_CANON[css.toLowerCase()];
          if (canon) css = canon;
        } else if (e.valueKind === SGP1_VK.LENGTH && /^-?(?:\d+\.?\d*|\.\d+)$/.test(css)) {
          const num = Number(css);
          if (Number.isFinite(num) && num !== 0) css += 'px';
        } else if (rowColor && (e.valueKind === SGP1_VK.COLOR
          || (e.valueKind === SGP1_VK.PAINT && e.paintKind === 1))) {
          const col = e.valueKind === SGP1_VK.COLOR ? e.value : (e.value && e.value.color);
          if (sameColor(col, rowColor)) css = 'currentColor';
        }
        effective.set(prop, css);
      }
      if (effective.size === 0 && inheritedOnly.length === 0 && Object.keys(resets).length === 0) return null;
      return { effective, inheritedOnly, resets, inheritResets };
    },

    getStyleRecordV2Error(node, pseudoElement) {
      if (!isObjectLike(node)) return null;
      if (pseudoElement !== undefined && pseudoElement !== null) {
        const wanted = normalizePseudoElement(pseudoElement);
        if (wanted === null) return null;
        const info = lookupPseudoInfo(node, wanted);
        if (!info || info.error === 0) return null;
        const described = describeRowError(info.error);
        return Object.freeze({
          ...described,
          nodeIndex: info.index,
          node,
          pseudo: wanted,
          kind: 'pseudo',
        });
      }
      const info = lookupElementInfo(node);
      if (!info || info.error === 0) return null;
      const described = describeRowError(info.error);
      return Object.freeze({
        ...described,
        nodeIndex: info.index,
        node,
        kind: 'element',
      });
    },

    getStyleRecordV2SideTables() {
      return state.snapshot ? state.snapshot.sideTables : state.sideTables;
    },

    getRootFontSize(node, options = {}) {
      if (!isObjectLike(node) || !isElementNodeLike(node)) return defaultFontSize;
      const opts = options && typeof options === 'object' ? options : {};
      ensureSnapshotForNode(node, Object.keys(opts).length > 0 ? opts : undefined);
      const snap = state.snapshot;
      if (!snap) return defaultFontSize;
      let rootElement = node;
      let cur = node;
      const seen = new Set();
      for (let guard = 0; guard < 100000 && cur && typeof cur === 'object' && !seen.has(cur); guard += 1) {
        seen.add(cur);
        if (isElementNodeLike(cur)) rootElement = cur;
        cur = cur.parentNode;
      }
      const info = snap.elementInfo.get(rootElement) || snap.elementInfo.get(node);
      if (!info || info.error !== 0) return defaultFontSize;
      const value = f32FromBits(info.row[STYLE_V2_WORD.FONT_SIZE_VALUE]);
      return Number.isFinite(value) && value >= 0 ? value : defaultFontSize;
    },

    getTextOverflow(node, pseudoOrOptions) {
      const row = rowForNodeOrPseudo(node, pseudoOrOptions);
      if (!row) return undefined;
      const code = row[STYLE_V2_REV1_WORD.TEXT_OVERFLOW] >>> 0;
      return TEXT_OVERFLOW_KEYWORD[code];
    },

    getVerticalAlign(node, pseudoOrOptions) {
      const row = rowForNodeOrPseudo(node, pseudoOrOptions);
      if (!row) return undefined;
      const keywordCode = row[STYLE_V2_WORD.VERTICAL_ALIGN] >>> 0;
      if (keywordCode !== 0 && VERTICAL_ALIGN_KEYWORDS[keywordCode] !== undefined) {
        return VERTICAL_ALIGN_KEYWORDS[keywordCode];
      }
      const unit = row[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT] >>> 0;
      const suffix = VERTICAL_ALIGN_UNIT_SUFFIX[unit];
      if (suffix === undefined) return undefined;
      const value = f32FromBits(row[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE]);
      if (!Number.isFinite(value)) return undefined;
      return `${formatNumber(value)}${suffix}`;
    },

    getFlexBasis(node, pseudoOrOptions) {
      const row = rowForNodeOrPseudo(node, pseudoOrOptions);
      if (!row) return null;
      const textRow = sideRowFor(row, 'textExtras');
      if (textRow) {
        const kind = textRow.flexBasisKind === undefined ? 0 : textRow.flexBasisKind;
        if (kind === SIDE_V2_FLEX_BASIS_KIND.content) return 'content';
        if (kind === SIDE_V2_FLEX_BASIS_KIND.ch) {
          return { unit: 'ch', value: textRow.flexBasisValue };
        }
        if (kind === SIDE_V2_FLEX_BASIS_KIND.linear) {
          const opts = pseudoOrOptions !== null && typeof pseudoOrOptions === 'object' && !Array.isArray(pseudoOrOptions)
            ? pseudoOrOptions
            : {};
          const normalized = normalizeResolverViewport(opts);
          const percentBase = state.snapshot ? state.snapshot.viewportWidth : normalized.width;
          const pct = textRow.flexBasisValue;
          const pxTerm = textRow.flexBasisPxTerm === undefined ? 0 : textRow.flexBasisPxTerm;
          const resolved = (pct / 100) * percentBase + pxTerm;
          if (!Number.isFinite(resolved) || resolved < 0) return null;
          return { unit: 'px', value: resolved };
        }
      }
      const unit = row[STYLE_V2_WORD.FLEX_BASIS_UNIT] >>> 0;
      if (unit === STYLE_V2_UNIT.autoNone) return null;
      if (unit === STYLE_V2_UNIT.autoKeyword) return 'auto';
      const name = FLEX_BASIS_UNIT_NAME[unit];
      if (name === undefined) return null;
      const value = f32FromBits(row[STYLE_V2_WORD.FLEX_BASIS_VALUE]);
      if (!Number.isFinite(value)) return null;
      return { unit: name, value };
    },

    getTableStyle(node, pseudoOrOptions) {
      const row = rowForNodeOrPseudo(node, pseudoOrOptions);
      if (!row) return null;
      const tableRow = sideRowFor(row, 'tableStyles');
      if (!tableRow) return null;
      const tableLayout = TABLE_LAYOUT_KEYWORD[tableRow.tableLayout];
      const borderCollapse = BORDER_COLLAPSE_KEYWORD[tableRow.borderCollapse];
      const captionSide = CAPTION_SIDE_KEYWORD[tableRow.captionSide];
      const emptyCells = EMPTY_CELLS_KEYWORD[tableRow.emptyCells];
      if (tableLayout === undefined || borderCollapse === undefined
        || captionSide === undefined || emptyCells === undefined) {
        return null;
      }
      const x = formatLengthCss(tableRow.borderSpacingX);
      const count = tableRow.borderSpacingCount >>> 0;
      const borderSpacing = count >= 2 ? `${x} ${formatLengthCss(tableRow.borderSpacingY)}` : x;
      return { tableLayout, borderCollapse, borderSpacing, captionSide, emptyCells };
    },

    getPseudoRules(pseudoElement) {
      const filtered = pseudoElement !== undefined && pseudoElement !== null;
      const wanted = filtered ? normalizePseudoElement(pseudoElement) : null;
      if (filtered && wanted === null) return [];
      const out = [];
      for (const name of rulePseudoElements) {
        if (wanted !== null && name !== wanted) continue;
        out.push(Object.freeze({ pseudoElement: name }));
      }
      return out;
    },

    getContentInfo(node, pseudoElementOrOptions, options) {
      if (kernelContentAvailable === false) return undefined;
      if (!isObjectLike(node) || !isElementNodeLike(node)) return null;
      let pseudo = null;
      let resolveOpts;
      if (typeof pseudoElementOrOptions === 'string') {
        pseudo = normalizePseudoElement(pseudoElementOrOptions);
        if (pseudo === null) return null;
        if (!rulePseudoElements.includes(pseudo)) return null;
        if (options !== undefined && options !== null) {
          if (typeof options !== 'object' || Array.isArray(options)) {
            throw resolverError(
              'style kernel resolver: getContentInfo options must be an object',
              STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
              { method: 'getContentInfo', key: 'options' },
            );
          }
          resolveOpts = options;
        }
      } else if (pseudoElementOrOptions !== undefined && pseudoElementOrOptions !== null) {
        if (typeof pseudoElementOrOptions !== 'object' || Array.isArray(pseudoElementOrOptions)) {
          throw resolverError(
            'style kernel resolver: getContentInfo second argument must be a pseudo-element name or an options object',
            STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
            { method: 'getContentInfo' },
          );
        }
        if (options !== undefined && options !== null) {
          throw resolverError(
            'style kernel resolver: getContentInfo options must be passed once (as the second argument for element rows or the third argument with a pseudo-element name)',
            STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
            { method: 'getContentInfo', key: 'options' },
          );
        }
        resolveOpts = pseudoElementOrOptions;
      } else if (options !== undefined && options !== null) {
        if (typeof options !== 'object' || Array.isArray(options)) {
          throw resolverError(
            'style kernel resolver: getContentInfo options must be an object',
            STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
            { method: 'getContentInfo', key: 'options' },
          );
        }
        resolveOpts = options;
      }
      const snap = ensureSnapshotForNode(node, resolveOpts);
      if (!snap) return null;
      if (snap.contentRows === undefined) {
        if (kernelContentAvailable === true) {
          throw resolverError(
            'style kernel resolver: kernel advertises content-info exports but returned no SCT1 content rows',
            STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED,
            { operation: 'getContentInfo', pseudo },
          );
        }
        return undefined;
      }
      if (pseudo !== null) {
        const info = lookupPseudoInfo(node, pseudo);
        if (!info || info.error !== 0 || !info.resolved) return null;
        const row = snap.contentRows[info.index];
        return row === undefined || row === null ? null : cloneSct1Rows([row])[0];
      }
      const info = lookupElementInfo(node);
      if (!info || info.error !== 0) return null;
      const row = snap.contentRows[info.index];
      return row === undefined || row === null ? null : cloneSct1Rows([row])[0];
    },

    getPseudoContent(node, pseudoElement, options) {
      if (kernelContentAvailable === false) return delegateContent(node, pseudoElement, options);
      const elementLike = isObjectLike(node) && isElementNodeLike(node);
      const wanted = elementLike ? normalizePseudoElement(pseudoElement) : null;
      const pseudoSupported = wanted !== null && rulePseudoElements.includes(wanted);
      if (kernelContentAvailable === true) {
        // Kernel content-info is active: the JS contentDelegate is inert. A
        // pseudo row miss (no content) returns null; a typed row error fails
        // closed (the resolve throws unless allowNodeErrors, in which case the
        // absent SCT1 row yields null) — never the delegate.
        if (!elementLike || !pseudoSupported) return null;
        const snap = ensureSnapshotForNode(node, options === undefined || options === null ? undefined : options);
        if (!snap) return null;
        if (snap.contentRows === undefined) {
          throw resolverError(
            'style kernel resolver: kernel advertises content-info exports but returned no SCT1 content rows',
            STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED,
            { operation: 'getPseudoContent', pseudo: wanted },
          );
        }
        return kernelPseudoContentResult(snap, node, wanted);
      }
      // Unknown kernel content surface (fake bridge without the
      // contentInfoAvailable getter): discover SCT1 rows from a resolved
      // snapshot when possible, otherwise keep the delegate path.
      if (elementLike && pseudoSupported) {
        let snap = null;
        try {
          snap = ensureSnapshotForNode(node, options === undefined || options === null ? undefined : options);
        } catch (err) {
          // Kernel content rows are active once a snapshot carried them: a
          // typed resolve error fails closed instead of reaching the delegate.
          if (kernelContentAvailableNow()) throw err;
          if (contentDelegate !== null) return contentDelegate(node, pseudoElement, options);
          throw err;
        }
        if (snap && snap.contentRows !== undefined) {
          return kernelPseudoContentResult(snap, node, wanted);
        }
      }
      return delegateContent(node, pseudoElement, options);
    },

    /**
     * M112: decoded `SCX1` v1 computed-extras row for `node` (or `node` +
     * pseudo-element), sourced from the kernel's `computed-extras` surface
     * (`air_style_extras_*`, M591). Row index resolution is identical to
     * `getContentInfo` (same AST1 element/pseudo row lookup).
     *
     * Returns the frozen decoded row object (see `decodeStyleExtrasTable` for
     * the exact field list: cursor, direction, writingMode, wordSpacing,
     * outline width/offset/color, translate, rotate, scale, perspective, math,
     * origMarginPx, marginAutoMask) or
     * `null` when the kernel binding lacks the `computed-extras` exports (e.g.
     * a unified core built without that feature, or mock bindings), the node is not an
     * element, the node/pseudo is unresolved or errored, or no row exists.
     * Never throws for missing exports; malformed SCX1 bytes from a kernel that
     * does advertise the exports fail closed with a typed resolver error.
     *
     * @param {object} node element node
     * @param {string|object} [pseudoElementOrOptions] pseudo-element name or options object
     * @param {object} [options] resolve options (viewport, pseudoStates, ...) when a pseudo name is passed second
     * @returns {object|null}
     */
    getComputedExtraStyle(node, pseudoElementOrOptions, options) {
      if (kernelExtrasAvailable === false) return null;
      const lookup = lookupRowIndexForExtra('getComputedExtraStyle', node, pseudoElementOrOptions, options);
      if (lookup.status !== 'ok') return null;
      const table = decodeExtrasForSnapshot(lookup.snap);
      if (table === null || table === undefined) return null;
      const row = table.rows[lookup.index];
      return row === undefined ? null : row;
    },

    /**
     * M112: raw `--custom` property declarations for `node` (or `node` +
     * pseudo-element) from the kernel's `SCR1` v1 raw custom-property table
     * (`air_style_custom_props_*`, M591). Row index resolution is identical to
     * `getContentInfo`.
     *
     * Returns a fresh `Map<string, string>` of `name -> rawValueString` (empty
     * Map when the row has no custom properties; the Map is copied per call so
     * callers cannot mutate resolver state), or `null` when the kernel binding
     * lacks the `custom-props` exports, the node is not an element, or the
     * node/pseudo is unresolved or errored. Never throws for missing exports.
     *
     * @param {object} node element node
     * @param {string|object} [pseudoElementOrOptions] pseudo-element name or options object
     * @param {object} [options] resolve options when a pseudo name is passed second
     * @returns {Map<string, string>|null}
     */
    getRawCustom(node, pseudoElementOrOptions, options) {
      if (kernelCustomPropsAvailable === false) return null;
      const lookup = lookupRowIndexForExtra('getRawCustom', node, pseudoElementOrOptions, options);
      if (lookup.status !== 'ok') return null;
      const byRow = decodeCustomPropsForSnapshot(lookup.snap, lookup.snap.nodeCount);
      if (byRow === null || byRow === undefined) return null;
      const rowMap = byRow.get(lookup.index);
      return rowMap === undefined ? new Map() : new Map(rowMap);
    },

    getMarginAuto(node, pseudoOrOptions) {
      const snap = state.snapshot;
      if (snap !== null && isObjectLike(node) && isElementNodeLike(node)
        && !snap.elementInfo.has(node) && rootForNode(node) === node) {
        // A detached node outside the resolved snapshot (e.g. removed from the
        // resolved tree) has no computed style; never re-resolve it on demand.
        return null;
      }
      const row = rowForNodeOrPseudo(node, pseudoOrOptions);
      if (!row) return null;
      const auto = STYLE_V2_UNIT.autoKeyword;
      const top = (row[STYLE_V2_WORD.MARGIN_TOP_UNIT] >>> 0) === auto;
      const right = (row[STYLE_V2_WORD.MARGIN_RIGHT_UNIT] >>> 0) === auto;
      const bottom = (row[STYLE_V2_WORD.MARGIN_BOTTOM_UNIT] >>> 0) === auto;
      const left = (row[STYLE_V2_WORD.MARGIN_LEFT_UNIT] >>> 0) === auto;
      if (!top && !right && !bottom && !left) return ALL_FALSE_MARGIN_AUTO;
      return { top, right, bottom, left };
    },

    getGridStyle(node, pseudoElement) {
      const row = rowForNodeOrPseudo(node, pseudoElement);
      if (!row) return null;
      const gridRow = sideRowFor(row, 'gridTracks');
      if (!gridRow) return null;
      return reconstructGridStyle(gridRow, row, currentSideTables());
    },

    getBackgroundLayers(node, pseudoElement) {
      const row = rowForNodeOrPseudo(node, pseudoElement);
      if (!row) return null;
      return reconstructBackgroundLayers(row, currentSideTables());
    },

    getStyleShadows(node, pseudoOrOptions) {
      const row = rowForNodeOrPseudo(node, pseudoOrOptions);
      if (!row) return null;
      return reconstructShadows(row, currentSideTables());
    },

    getAnimationStyle(node, pseudoElement) {
      const row = rowForNodeOrPseudo(node, pseudoElement);
      if (!row) return null;
      return reconstructAnimationStyle(row, currentSideTables());
    },

    getFlexStyle(node, pseudoOrOptions) {
      const row = rowForNodeOrPseudo(node, pseudoOrOptions);
      if (!row) return undefined;
      const fields = flexFieldsFromRow(row);
      if (fields.alignSelf === undefined && fields.alignContent === undefined && fields.order === undefined) return undefined;
      return fields;
    },

    getAlignSelf(node, pseudoOrOptions) {
      const row = rowForNodeOrPseudo(node, pseudoOrOptions);
      if (!row) return undefined;
      return flexAlignSelfFromRow(row);
    },

    getAlignContent(node, pseudoOrOptions) {
      const row = rowForNodeOrPseudo(node, pseudoOrOptions);
      if (!row) return undefined;
      return flexAlignContentFromRow(row);
    },

    getFlexOrder(node, pseudoOrOptions) {
      const row = rowForNodeOrPseudo(node, pseudoOrOptions);
      if (!row) return undefined;
      return flexOrderFromRow(row);
    },

    getAspectRatio(node, pseudoOrOptions) {
      const row = rowForNodeOrPseudo(node, pseudoOrOptions);
      if (!row) return undefined;
      if ((row[STYLE_V2_WORD.ASPECT_RATIO_KIND] >>> 0) !== STYLE_V2_KIND.aspectRatio.ratio) return undefined;
      const value = f32FromBits(row[STYLE_V2_WORD.ASPECT_RATIO_VALUE]);
      if (!Number.isFinite(value) || value <= 0) return undefined;
      return String(value);
    },

    getTextStyle(node, pseudoOrOptions) {
      const row = rowForNodeOrPseudo(node, pseudoOrOptions);
      if (!row) return undefined;
      const out = {};
      const fontSize = f32FromBits(row[STYLE_V2_WORD.FONT_SIZE_VALUE]);
      if (Number.isFinite(fontSize) && fontSize >= 0) out.fontSize = fontSize;
      const lineHeight = f32FromBits(row[STYLE_V2_WORD.LINE_HEIGHT_VALUE]);
      if (Number.isFinite(lineHeight) && lineHeight >= 0) {
        out.lineHeight = lineHeight;
        out.lineHeightPx = lineHeight;
      }
      const letterSpacing = f32FromBits(row[V2_PAINT_LETTER_SPACING]);
      if (Number.isFinite(letterSpacing)) out.letterSpacing = letterSpacing;
      const fontWeight = f32FromBits(row[V2_PAINT_FONT_WEIGHT]);
      if (Number.isFinite(fontWeight)) out.fontWeight = fontWeight;
      const textAlign = TEXT_ALIGN_KEYWORD_BY_CODE[row[STYLE_V2_WORD.TEXT_ALIGN] >>> 0];
      if (textAlign !== undefined) out.textAlign = textAlign;
      const whiteSpace = WHITE_SPACE_KEYWORD_BY_CODE[row[STYLE_V2_WORD.WHITE_SPACE] >>> 0];
      if (whiteSpace !== undefined) out.whiteSpace = whiteSpace;
      out.wordBreak = 'normal';
      out.overflowWrap = 'normal';
      const extras = sideRowFor(row, 'textExtras');
      if (extras) {
        const fontStyle = FONT_STYLE_BY_CODE[extras.fontStyle >>> 0];
        if (fontStyle !== undefined) out.fontStyle = fontStyle;
        const ws = WHITE_SPACE_KEYWORD_BY_CODE[extras.whiteSpace >>> 0];
        if (ws !== undefined) out.whiteSpace = ws;
        const wordBreak = WORD_BREAK_BY_CODE[extras.wordBreak >>> 0];
        if (wordBreak !== undefined) out.wordBreak = wordBreak;
        const overflowWrap = OVERFLOW_WRAP_BY_CODE[extras.overflowWrap >>> 0];
        if (overflowWrap !== undefined) out.overflowWrap = overflowWrap;
      }
      return out;
    },

    getComputedBox(node, pseudoElement) {
      const row = rowForNodeOrPseudo(node, pseudoElement);
      if (!row) return null;
      return reconstructComputedBox(row, currentSideTables());
    },

    getBoxExtras() { throw unsupported('getBoxExtras'); },
    getTableSpan() { throw unsupported('getTableSpan'); },
    getCalcLengths() { throw unsupported('getCalcLengths'); },

    /**
     * Decompose the raw math expressions (`min()` / `max()` / `clamp()` /
     * `calc()`) carried by the kernel's SCX1 computed-extras row into the
     * linear branch table the layout engine folds against the containing
     * block. Every branch is evaluated by the bound value-core `evaluateCalc`
     * kernel at percent bases 0/100/200 (no JS math evaluator); an unbound
     * adapter fails closed with a typed `ValueCoreAdapterError`.
     *
     * @param {object} node element node
     * @param {string|object} [pseudoElementOrOptions] pseudo-element name or options object
     * @param {object} [options] resolve options when a pseudo name is passed second
     * @returns {object|undefined} `{ [prop]: { type, expression, branches?, px?, pct? } }`
     */
    getMathLengthDecomps(node, pseudoElementOrOptions, options) {
      if (kernelExtrasAvailable === false) return undefined;
      const lookup = lookupRowIndexForExtra('getMathLengthDecomps', node, pseudoElementOrOptions, options);
      if (lookup.status !== 'ok') return undefined;
      const table = decodeExtrasForSnapshot(lookup.snap);
      if (table === null || table === undefined) return undefined;
      const row = table.rows[lookup.index];
      const math = row && row.math ? row.math : null;
      if (!math) return undefined;
      const pending = [];
      for (const prop of MATH_LENGTH_PROPERTIES) {
        let raw;
        try { raw = math[prop]; } catch (_mathReadError) { raw = undefined; }
        if (typeof raw === 'string' && /^(min|max|clamp|calc)\s*\(/i.test(raw.trim())) pending.push([prop, raw]);
      }
      if (pending.length === 0) return undefined;
      const args = normalizePseudoRowArgs('getMathLengthDecomps', pseudoElementOrOptions, options);
      const normalized = normalizeResolverViewport(args.resolveOpts || {});
      const hasExplicitViewport = Boolean(
        args.resolveOpts && typeof args.resolveOpts === 'object' && args.resolveOpts.viewport,
      );
      const mathViewport = hasExplicitViewport
        ? { width: normalized.width, height: normalized.height }
        : { width: lookup.snap.viewportWidth, height: lookup.snap.viewportHeight };
      let record = null;
      if (args.pseudo !== null) {
        const pinfo = lookupPseudoInfo(node, args.pseudo);
        record = pinfo ? pinfo.row : null;
      } else {
        const einfo = lookup.snap.elementInfo.get(node);
        record = einfo ? einfo.row : null;
      }
      const fontSize = record ? f32FromBits(record[STYLE_V2_WORD.FONT_SIZE_VALUE]) : NaN;
      const ctx = {
        parentFontSize: Number.isFinite(fontSize) && fontSize > 0 ? fontSize : defaultFontSize,
        rootFontSize: facade.getRootFontSize(node, args.resolveOpts),
        viewport: mathViewport,
      };
      const adapter = requireMathValueCoreAdapter();
      const out = {};
      let found = false;
      for (const [prop, raw] of pending) {
        const decomp = decomposeMathLength(raw, adapter, ctx);
        if (decomp) { out[prop] = decomp; found = true; }
      }
      return found ? out : undefined;
    },

    getSideTables() { throw unsupported('getSideTables'); },
    setRules() { throw unsupported('setRules'); },

    invalidate() {
      clearResolveCache();
      return 0;
    },

    invalidateAll() {
      state.prevElementRows = null;
      state.snapshot = null;
      resetOutputReuseCache();
      clearTreeUploadCache();
      clearSideTableCache();
      clearResolveCache();
      clearSessionBytesCache();
      state.generation += 1;
      return undefined;
    },
    invalidatePseudoState() {
      clearResolveCache();
      state.generation += 1;
      return 0;
    },

    resetStats() {
      for (const key of Object.keys(state.stats)) state.stats[key] = 0;
    },

    report() {
      return Object.freeze({
        name: STYLE_KERNEL_RESOLVER_NAME,
        mode: binding.mode,
        kernelKind: binding.kind,
        disposed: state.disposed,
        abiVersion: 1,
        recordWords: 128,
        schemaRev: state.schemaRev,
        ruleCount: merged.ruleCount,
        authorRuleCount: merged.authorRuleCount,
        appendedRuleCount: merged.appendedRuleCount,
        includeBaseHideRules,
        pseudoElements: rulePseudoElements.slice(),
        defaultFontSize,
        uaDefaults,
        hasContentDelegate: contentDelegate !== null,
        hasKernelContent: kernelContentAvailableNow(),
        contentSource: kernelContentAvailableNow()
          ? 'kernel'
          : (contentDelegate !== null ? 'delegate' : 'none'),
        hasKernelExtras: kernelExtrasAvailableNow(),
        hasKernelCustomProps: kernelCustomPropsAvailableNow(),
        generation: state.generation,
        resolved: state.snapshot !== null,
        stats: Object.freeze({ ...state.stats }),
      });
    },

    dispose() {
      if (state.disposed) return false;
      state.disposed = true;
      state.snapshot = null;
      state.prevElementRows = null;
      resetOutputReuseCache();
      try {
        state.session.dispose();
      } finally {
        state.session = null;
        clearTreeUploadCache();
        clearSideTableCache();
        clearResolveCache();
        clearSessionBytesCache();
      }
      return true;
    },
  };
  Object.freeze(facade);
  return facade;
}

/**
 * Create a style-kernel resolver facade (synchronous kernel sources only).
 *
 * @param {object} options
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} options.precompiledRules APR1 v1 bytes
 * @param {boolean} [options.includeBaseHideRules=true]
 * @param {Uint8Array} [options.baseRulesApr1] optional APR1 table whose rules replace the embedded base-hide rule
 * @param {string[]} [options.pseudoElements] explicit pseudo-element names (defaults to the rule scan)
 * @param {number} [options.defaultFontSize=16]
 * @param {boolean} [options.uaDefaults=true]
 * @param {boolean} [options.allowNodeErrors=false]
 * @param {Function|object} [options.contentDelegate]
 * @param {object} [options.bridge] retired standalone bridge option (fails closed)
 * @param {object} [options.adapter] prebuilt StyleCoreAdapter
 * @param {...*} unified-core binding keys (`core`, `exports`, `memory`, `adapter`); retired standalone wasm source keys fail closed
 * @returns {object} frozen resolver facade
 */
export function createStyleKernelResolver(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw resolverError(
      'style kernel resolver: options must be an object',
      STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
      { type: typeof options },
    );
  }
  let binding;
  try {
    binding = openKernelBinding(options);
  } catch (err) {
    if (err instanceof StyleKernelResolverError) throw err;
    throw wrapKernelError(err, STYLE_KERNEL_RESOLVER_ERROR.KERNEL_REQUIRED, 'style kernel resolver: failed to open the style kernel binding');
  }
  return buildFacade(options, binding);
}

/**
 * Async variant kept for API compatibility: opens the same unified-core
 * bindings as the sync entry point, then builds the same facade.
 */
export async function createStyleKernelResolverAsync(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw resolverError(
      'style kernel resolver: options must be an object',
      STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
      { type: typeof options },
    );
  }
  let binding;
  try {
    binding = openKernelBinding(options);
  } catch (err) {
    if (err instanceof StyleKernelResolverError) throw err;
    throw wrapKernelError(err, STYLE_KERNEL_RESOLVER_ERROR.KERNEL_REQUIRED, 'style kernel resolver: failed to open the style kernel binding');
  }
  return buildFacade(options, binding);
}

export function isStyleKernelResolver(value) {
  return isObjectLike(value) && value.name === STYLE_KERNEL_RESOLVER_NAME && typeof value.resolveTree === 'function';
}

/** Fail-closed facade members (throwing stubs or construction-only entries). */
export const STYLE_KERNEL_RESOLVER_UNSUPPORTED_METHODS = Object.freeze(Object.keys(UNSUPPORTED_METHOD_REASONS));

/**
 * Create a resolver-shaped, frozen view over a style-kernel resolver facade.
 *
 * Consumers gate optional resolver features with `typeof resolver.x === 'function'`
 * (assembly providers, layout hooks, runtime extras). The facade itself defines
 * fail-closed throwing stubs for every unsupported member, so a view omits
 * `STYLE_KERNEL_RESOLVER_UNSUPPORTED_METHODS` entirely: an absent member reads
 * as "feature unavailable" instead of throwing inside a per-node provider.
 * Supported members are forwarded verbatim (getters re-read the facade).
 *
 * `options.omit` hides additional supported members for consumers that still
 * read v1 80-word StyleRecord slots from `resolveNode`/`resolvePseudo` results
 * (the facade returns 128-word v2 rows). M347: the assembly passes
 * `['resolveNode']` for its layout-hook view because the hooks are v2-native
 * through the M309 facade getters while `svg-resources` style resolution and
 * the layout-options `resolveNode` fallbacks still read v1 slots.
 *
 * @param {object} facade value returned by `createStyleKernelResolver`
 * @param {{ omit?: string[] }} [options]
 * @returns {object} frozen resolver-shaped view (kernel-only, no JS engine fallback path)
 */
export function createStyleKernelResolverView(facade, options = {}) {
  if (!isStyleKernelResolver(facade)) {
    throw resolverError(
      'style kernel resolver view: options.facade must be a style kernel resolver facade',
      STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
      { key: 'facade' },
    );
  }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw resolverError(
      'style kernel resolver view: options must be an object',
      STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
      { key: 'options', type: typeof options },
    );
  }
  const hidden = new Set(STYLE_KERNEL_RESOLVER_UNSUPPORTED_METHODS);
  if (options.omit !== undefined && options.omit !== null) {
    if (!Array.isArray(options.omit)) {
      throw resolverError(
        'style kernel resolver view: options.omit must be an array of member names',
        STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
        { key: 'omit' },
      );
    }
    for (const entry of options.omit) {
      if (typeof entry !== 'string' || entry.trim() === '') {
        throw resolverError(
          'style kernel resolver view: options.omit entries must be non-empty strings',
          STYLE_KERNEL_RESOLVER_ERROR.INVALID_OPTIONS,
          { key: 'omit', value: entry },
        );
      }
      hidden.add(entry);
    }
  }
  const view = {};
  for (const key of Object.keys(facade)) {
    if (hidden.has(key)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(facade, key);
    if (descriptor && typeof descriptor.get === 'function') {
      Object.defineProperty(view, key, {
        enumerable: true,
        configurable: false,
        get: () => facade[key],
      });
    } else if (typeof facade[key] === 'function') {
      const fn = facade[key];
      Object.defineProperty(view, key, {
        enumerable: true,
        configurable: false,
        writable: false,
        value: function forward(a, b, c) {
          const argc = arguments.length;
          if (argc === 0) return fn.call(facade);
          if (argc === 1) return fn.call(facade, a);
          if (argc === 2) return fn.call(facade, a, b);
          if (argc === 3) return fn.call(facade, a, b, c);
          return fn.apply(facade, arguments);
        },
      });
    } else {
      Object.defineProperty(view, key, {
        enumerable: true,
        configurable: false,
        get: () => facade[key],
      });
    }
  }
  Object.defineProperty(view, 'kernelFacade', {
    enumerable: false,
    configurable: false,
    writable: false,
    value: facade,
  });
  return Object.freeze(view);
}

export default createStyleKernelResolver;

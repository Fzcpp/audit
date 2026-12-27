/**
 * Layout option adapters for the AIR1 runtime assembly.
 *
 * Bridges the air-style `StyleResolver` side tables (M539/M567/M568) into the option hooks consumed
 * by air-layout's JS engine (M540/M568):
 *   - `getGridStyle(node)`: converts the structured `StyleResolver#getGridStyle(node)` record
 *     (`templateColumns: Track[]`, `autoFlow`, numeric gaps, alignment keywords, grid lines) into
 *     the raw CSS-declaration object air-layout accepts (`gridTemplateColumns` as a track-list
 *     string, `columnGap` / `rowGap` as px numbers, `gridColumnStart` / ... strings).
 *   - `getRootFontSize(node)`: forwards to `resolver.getRootFontSize(node, { viewport })` so `rem`
 *     resolves against the resolved root element font-size.
 *   - `getFlexBasis(node)`: forwards to `resolver.getFlexBasis(node, { viewport })` when the
 *     resolver exposes that accessor. The 80-word StyleRecord has no flex-basis slot and the
 *     current StyleResolver does not expose flex-basis, so without such an accessor this returns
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
 *     object the air-layout `getTableStyle` hook consumes. A purpose-built
 *     `resolver.getTableStyle(node, { viewport })` accessor wins when
 *     present; otherwise the record is read from the cached side entry's
 *     `tableStyle` / `boxExtras` table fields (authored spelling
 *     `border-spacing` / `table-layout` tolerated on the side channel),
 *     resolving lazily through `resolveNode` when needed. Values outside
 *     the contract keyword sets / border-spacing grammar (CSS-wide
 *     keywords included) are dropped per field; an all-empty record yields
 *     `undefined` ("no declaration"). The hook is only exposed when the
 *     resolver can actually answer (accessor or side-entry lookup),
 *     keeping legacy hook shapes unchanged otherwise.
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
 *   - Named grid lines (`[name]`), custom line identifiers and `span N name` forms are preserved
 *     in the serialized track-list string only for line names; air-layout ignores line names and
 *     treats unknown line tokens as `auto`.
 *   - `calc()` tracks are evaluated with `evaluateCalc` (own font-size / root font-size / viewport)
 *     only when the expression contains no `%` (percentage base is the container content box,
 *     unavailable at serialization time); any `%` or unparsable expression degrades to `auto`.
 *   - `StyleResolver#getGridStyle` alignment keywords outside air-layout's supported set (for
 *     example two-word `first baseline`) degrade to air-layout's fallback alignment.
 *
 * Pure JS, browser-safe: no Node builtins, no host globals.
 */

import { evaluateCalc } from '../air-style/values.mjs';
import { readStyleF32, STYLE_U32 } from '../air-contracts/style-contract.mjs';
import {
  adaptPseudoContentForLayout,
  isPseudoLayoutNode,
  normalizePseudoName,
} from './pseudo-elements.mjs';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

const TRACK_UNITS = new Set(['px', '%', 'em', 'rem', 'vw', 'vh']);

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
    const evaluated = evaluateCalc(expression, calc);
    if (!evaluated || !finite(evaluated.value)) return 'auto';
    const value = Math.max(0, evaluated.value);
    return `${value}px`;
  }
  const unit = TRACK_UNITS.has(track.unit) ? track.unit : 'px';
  const value = Number(track.value);
  if (!Number.isFinite(value) || value < 0) return 'auto';
  return `${value}${unit}`;
}

/**
 * Serialize one structured grid track (air-style values.mjs `parseGridTrackList` shape) back into
 * the CSS track syntax air-layout's `parseTrackList` accepts. Unknown shapes degrade to `auto`.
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
      const value = Number(track.value);
      return Number.isFinite(value) && value >= 0 ? `${value}fr` : 'auto';
    }
    case 'auto':
    case 'min-content':
    case 'max-content':
      return track.type;
    case 'minmax': {
      const min = serializeGridTrack(track.min, context);
      const max = serializeGridTrack(track.max, context);
      return `minmax(${min}, ${max})`;
    }
    case 'fit-content':
      return `fit-content(${serializeGridTrack(track.value, context)})`;
    case 'repeat': {
      let count = track.count;
      if (count !== 'auto-fill' && count !== 'auto-fit') {
        count = Math.trunc(Number(track.count));
        if (!Number.isFinite(count) || count < 1) return 'auto';
      }
      if (!Array.isArray(track.tracks) || track.tracks.length === 0) return 'auto';
      const body = track.tracks.map((inner) => serializeGridTrack(inner, context)).filter(Boolean).join(' ');
      if (!body) return 'auto';
      return `repeat(${count}, ${body})`;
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

/**
 * Convert the structured grid side record produced by `StyleResolver#getGridStyle(node)` into the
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

/**
 * Build resolver-backed layout hooks. The returned functions accept `(node, viewport)` and can
 * be bound per `layoutTree` call. Adapted grid records are cached by structured-record identity
 * (the resolver returns a fresh record object per cache recomputation, so invalidation drops the
 * cache naturally).
 *
 * Margin-auto / pseudo hooks are only present on the returned object when the resolver exposes
 * the matching accessor (`getMarginAuto` / `resolvePseudo` / `getPseudoContent`), keeping legacy
 * hook shapes unchanged for resolvers without the new APIs.
 *
 * @param {object} resolver StyleResolver-compatible object
 * @param {{ viewport?: object }} [options]
 * @returns {{ getGridStyle: function, getRootFontSize: function, getFlexBasis: function,
 *   getMarginAuto?: function, getPseudoStyle?: function, getPseudoContent?: function,
 *   getTextOverflow?: function, getTableStyle?: function, getTableSpan?: function,
 *   getAspectRatio?: function, getVerticalAlign?: function, getFlexStyle?: function,
 *   getAlignSelf?: function, getAlignContent?: function, getFlexOrder?: function }}
 */
export function createResolverLayoutHooks(resolver, options = {}) {
  const hasResolver = resolver !== null && typeof resolver === 'object';
  const fallbackViewport = isPlainObject(options) && isPlainObject(options.viewport) ? options.viewport : null;
  const gridCache = new WeakMap();
  const resolveViewport = (viewport) => (isPlainObject(viewport) ? viewport : fallbackViewport);

  function loadStructured(node, viewport) {
    if (!hasResolver || typeof resolver.getGridStyle !== 'function') return null;
    let structured;
    try {
      structured = resolver.getGridStyle(node);
    } catch (_gridError) {
      structured = null;
    }
    if (structured === null || structured === undefined) {
      // Resolver records are only available after resolution; resolve lazily so direct
      // layoutEngine.layoutTree calls (and layout during a dirty pass) still see grid styles.
      if (typeof resolver.resolveNode === 'function') {
        try {
          resolver.resolveNode(node, { viewport });
        } catch (_resolveError) {
          // Unresolvable node: no grid side record.
        }
        try {
          structured = resolver.getGridStyle(node);
        } catch (_gridErrorAfterResolve) {
          structured = null;
        }
      }
    }
    return isPlainObject(structured) ? structured : null;
  }

  function calcContextForNode(node, viewport) {
    let fontSize = 16;
    if (hasResolver && typeof resolver.resolveNode === 'function') {
      try {
        const record = resolver.resolveNode(node, { viewport });
        if (record) {
          const resolved = readStyleF32(record, STYLE_U32.FONT_SIZE);
          if (Number.isFinite(resolved) && resolved > 0) fontSize = resolved;
        }
      } catch (_fontSizeError) {
        // Default font size.
      }
    }
    let rootFontSize = 16;
    if (hasResolver && typeof resolver.getRootFontSize === 'function') {
      try {
        const resolvedRoot = Number(resolver.getRootFontSize(node, { viewport }));
        if (Number.isFinite(resolvedRoot) && resolvedRoot > 0) rootFontSize = resolvedRoot;
      } catch (_rootFontError) {
        // Default root font size.
      }
    }
    return { parentFontSize: fontSize, rootFontSize, ...(isPlainObject(viewport) ? { viewport } : {}) };
  }

  function marginAutoFor(node, viewport) {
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
            // Unresolvable pseudo rule: no auto margins.
          }
          value = resolver.getMarginAuto(origin, pseudoName);
        }
        return value === null || value === undefined ? undefined : value;
      }
      return vp ? resolver.getMarginAuto(node, { viewport: vp }) : resolver.getMarginAuto(node);
    } catch (_marginAutoError) {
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
      return null;
    }
  }

  function pseudoContentFor(node, pseudo, viewport) {
    if (!hasResolver || typeof resolver.getPseudoContent !== 'function') return undefined;
    if (!node || typeof node !== 'object' || !isPseudoNameSupported(pseudo)) return undefined;
    const vp = resolveViewport(viewport);
    let info;
    try {
      info = resolver.getPseudoContent(node, normalizePseudoName(pseudo), vp ? { viewport: vp } : undefined);
    } catch (_pseudoContentError) {
      info = null;
    }
    return adaptPseudoContentForLayout(info);
  }

  // M790: normalize a raw `text-overflow` value to the engine keyword.
  // Mirrors air-layout's `normalizeTextOverflowValue` (trailing `!important`
  // stripped) but returns `undefined` for "no declaration" so the engine
  // keeps its default instead of caching a spurious `clip`.
  function normalizeTextOverflow(raw) {
    if (raw === null || raw === undefined) return undefined;
    if (typeof raw === 'string') {
      const v = raw.trim().toLowerCase().replace(/\s*!important\s*$/, '');
      return v === 'ellipsis' ? 'ellipsis' : (v === 'clip' ? 'clip' : undefined);
    }
    if (typeof raw === 'object') {
      let inner;
      try {
        inner = raw.textOverflow !== undefined ? raw.textOverflow
          : (raw['text-overflow'] !== undefined ? raw['text-overflow'] : (raw.value !== undefined ? raw.value : raw.text));
      } catch (_rawReadError) {
        return undefined;
      }
      return normalizeTextOverflow(inner);
    }
    return undefined;
  }

  function textOverflowFor(node, viewport) {
    if (!hasResolver || !node || typeof node !== 'object') return undefined;
    const vp = resolveViewport(viewport);
    try {
      // An explicit resolver accessor always wins over the side record.
      if (typeof resolver.getTextOverflow === 'function') {
        let value;
        try {
          value = vp ? resolver.getTextOverflow(node, { viewport: vp }) : resolver.getTextOverflow(node);
        } catch (_accessorError) {
          value = undefined;
        }
        const normalized = normalizeTextOverflow(value);
        if (normalized !== undefined) return normalized;
        // A throwing/empty accessor falls through to the side record below.
        if (value !== null && value !== undefined) return undefined;
      }
      if (typeof resolver._lookupSideEntry === 'function') {
        let entry;
        try {
          entry = resolver._lookupSideEntry(node);
        } catch (_lookupError) {
          entry = null;
        }
        if (!entry && vp && typeof resolver.resolveNode === 'function') {
          try {
            resolver.resolveNode(node, { viewport: vp });
          } catch (_resolveError) {
            // Unresolvable node: no text-overflow declaration.
          }
          try {
            entry = resolver._lookupSideEntry(node);
          } catch (_lookupErrorAfterResolve) {
            entry = null;
          }
        }
        if (!entry || typeof entry !== 'object') return undefined;
        let effective;
        try {
          effective = entry.effective;
        } catch (_effectiveReadError) {
          return undefined;
        }
        if (!effective || typeof effective.get !== 'function') return undefined;
        let raw;
        try {
          raw = effective.get('text-overflow');
        } catch (_effectiveGetError) {
          return undefined;
        }
        return normalizeTextOverflow(raw);
      }
    } catch (_textOverflowError) {
      return undefined;
    }
    return undefined;
  }

  // M870: table style side record (M858 shape). Keyword sets mirror the
  // side-record contract (`CAPTION_SIDE_KEYWORDS` is the top|bottom subset
  // there; the vnode grammar accepts the full CSS Tables 3 set, so the
  // wider set is accepted here and normalized lowercase).
  const TABLE_KEYWORDS = {
    tableLayout: new Set(['auto', 'fixed']),
    borderCollapse: new Set(['separate', 'collapse']),
    captionSide: new Set(['top', 'bottom', 'left', 'right', 'block-start', 'block-end', 'inline', 'inline-start', 'inline-end']),
    emptyCells: new Set(['show', 'hide']),
  };
  const TABLE_SPACING_TOKEN_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:px|em|rem|vw|vh)?$/i;

  function normalizeTableKeyword(field, raw) {
    if (typeof raw !== 'string') return undefined;
    const value = raw.trim().toLowerCase().replace(/\s*!important\s*$/, '');
    return TABLE_KEYWORDS[field].has(value) ? value : undefined;
  }

  function normalizeBorderSpacing(raw) {
    if (typeof raw !== 'string') return undefined;
    const tokens = raw.trim().toLowerCase().replace(/\s*!important\s*$/, '').split(/\s+/).filter(Boolean);
    if (tokens.length < 1 || tokens.length > 2) return undefined;
    for (const token of tokens) {
      if (!TABLE_SPACING_TOKEN_RE.test(token) || Number.parseFloat(token) < 0) return undefined;
    }
    return tokens.join(' ');
  }

  function readTableField(record, camel, kebab) {
    try {
      const value = record[camel] !== undefined ? record[camel] : record[kebab];
      return value === undefined ? undefined : value;
    } catch (_tableFieldError) {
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

  function tableStyleFor(node, viewport) {
    if (!hasResolver || !node || typeof node !== 'object') return undefined;
    const vp = resolveViewport(viewport);
    try {
      // A purpose-built resolver accessor always wins over the side record.
      if (typeof resolver.getTableStyle === 'function') {
        let value;
        try {
          value = vp ? resolver.getTableStyle(node, { viewport: vp }) : resolver.getTableStyle(node);
        } catch (_accessorError) {
          value = undefined;
        }
        const normalized = normalizeTableStyleRecord(value);
        if (normalized !== undefined) return normalized;
        // A throwing/empty accessor falls through to the side record below.
        if (value !== null && value !== undefined) return undefined;
      }
      if (typeof resolver._lookupSideEntry === 'function') {
        let entry;
        try {
          entry = resolver._lookupSideEntry(node);
        } catch (_lookupError) {
          entry = null;
        }
        if (!entry && vp && typeof resolver.resolveNode === 'function') {
          try {
            resolver.resolveNode(node, { viewport: vp });
          } catch (_resolveError) {
            // Unresolvable node: no table style side record.
          }
          try {
            entry = resolver._lookupSideEntry(node);
          } catch (_lookupErrorAfterResolve) {
            entry = null;
          }
        }
        if (!entry || typeof entry !== 'object') return undefined;
        let record;
        try {
          record = entry.tableStyle !== undefined ? entry.tableStyle : entry.boxExtras;
        } catch (_recordReadError) {
          return undefined;
        }
        return normalizeTableStyleRecord(record);
      }
    } catch (_tableStyleError) {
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
        idlCol = undefined;
      }
      try {
        idlRow = node.rowSpan;
      } catch (_idlReadError) {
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

  function sideEffectiveFor(node, viewport) {
    if (!hasResolver || !node || typeof node !== 'object') return undefined;
    const vp = resolveViewport(viewport);
    try {
      if (typeof resolver._lookupSideEntry === 'function') {
        let entry;
        try {
          entry = resolver._lookupSideEntry(node);
        } catch (_lookupError) {
          entry = null;
        }
        if (!entry && vp && typeof resolver.resolveNode === 'function') {
          try {
            resolver.resolveNode(node, { viewport: vp });
          } catch (_resolveError) {
            // Unresolvable node: no side record.
          }
          try {
            entry = resolver._lookupSideEntry(node);
          } catch (_lookupErrorAfterResolve) {
            entry = null;
          }
        }
        if (!entry || typeof entry !== 'object') return undefined;
        let effective;
        try {
          effective = entry.effective;
        } catch (_effectiveReadError) {
          return undefined;
        }
        return effective && typeof effective.get === 'function' ? effective : undefined;
      }
    } catch (_sideError) {
      return undefined;
    }
    return undefined;
  }

  function sideEffectiveGet(effective, prop) {
    if (!effective) return undefined;
    try {
      return effective.get(prop);
    } catch (_effectiveGetError) {
      return undefined;
    }
  }

  function callResolverAccessor(name, node, viewport) {
    const fn = resolver[name];
    if (typeof fn !== 'function') return { present: false, value: undefined };
    const vp = resolveViewport(viewport);
    try {
      return { present: true, value: vp ? fn.call(resolver, node, { viewport: vp }) : fn.call(resolver, node) };
    } catch (_accessorError) {
      return { present: true, value: undefined };
    }
  }

  function cleanBypassKeyword(raw) {
    if (typeof raw !== 'string') return undefined;
    const value = raw.trim().toLowerCase().replace(/\s*!important\s*$/, '').trim();
    return value === '' ? undefined : value;
  }

  const CSS_WIDE_KEYWORDS = new Set(['initial', 'inherit', 'unset', 'revert', 'revert-layer', 'auto']);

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

  function aspectRatioFor(node, viewport) {
    if (!hasResolver || !node || typeof node !== 'object') return undefined;
    try {
      const accessor = callResolverAccessor('getAspectRatio', node, viewport);
      if (accessor.present) {
        const normalized = normalizeAspectRatioBypass(accessor.value);
        if (normalized !== undefined) return normalized;
        // A throwing/empty accessor falls through to the side record below.
        if (accessor.value !== null && accessor.value !== undefined) return undefined;
      }
      const effective = sideEffectiveFor(node, viewport);
      return normalizeAspectRatioBypass(sideEffectiveGet(effective, 'aspect-ratio'));
    } catch (_aspectRatioError) {
      return undefined;
    }
  }

  const VERTICAL_ALIGN_KEYWORDS = new Set(['baseline', 'top', 'middle', 'bottom', 'text-top', 'text-bottom']);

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

  function verticalAlignFor(node, viewport) {
    if (!hasResolver || !node || typeof node !== 'object') return undefined;
    try {
      const accessor = callResolverAccessor('getVerticalAlign', node, viewport);
      if (accessor.present) {
        const normalized = normalizeVerticalAlignBypass(accessor.value);
        if (normalized !== undefined) return normalized;
        if (accessor.value !== null && accessor.value !== undefined) return undefined;
      }
      const effective = sideEffectiveFor(node, viewport);
      return normalizeVerticalAlignBypass(sideEffectiveGet(effective, 'vertical-align'));
    } catch (_verticalAlignError) {
      return undefined;
    }
  }

  // Keyword sets mirror air-layout's normalizeFlexAlignValue /
  // normalizeFlexAlignContentValue so forwarded values survive the engine
  // parser unchanged (the adapter only drops values the engine would
  // ignore anyway, keeping the "undefined = no declaration" contract).
  const ALIGN_SELF_KEYWORDS = new Set(['stretch', 'normal', 'center', 'end', 'flex-end', 'self-end', 'right', 'start', 'flex-start', 'self-start', 'left', 'baseline']);
  const ALIGN_CONTENT_KEYWORDS = new Set(['stretch', 'normal', 'center', 'end', 'flex-end', 'start', 'flex-start', 'space-between', 'space-around', 'space-evenly']);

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
      return undefined;
    }
  }

  function flexBypassFields(node, viewport) {
    const effective = sideEffectiveFor(node, viewport);
    return {
      alignSelf: normalizeAlignSelfBypass(sideEffectiveGet(effective, 'align-self')),
      alignContent: normalizeAlignContentBypass(sideEffectiveGet(effective, 'align-content')),
      order: normalizeFlexOrderBypass(sideEffectiveGet(effective, 'order')),
    };
  }

  function flexStyleFor(node, viewport) {
    if (!hasResolver || !node || typeof node !== 'object') return undefined;
    try {
      const accessor = callResolverAccessor('getFlexStyle', node, viewport);
      const side = flexBypassFields(node, viewport);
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
      return undefined;
    }
  }

  function alignSelfFor(node, viewport) {
    if (!hasResolver || !node || typeof node !== 'object') return undefined;
    try {
      const accessor = callResolverAccessor('getAlignSelf', node, viewport);
      if (accessor.present) {
        const normalized = normalizeAlignSelfBypass(accessor.value);
        if (normalized !== undefined) return normalized;
        if (accessor.value !== null && accessor.value !== undefined) return undefined;
      }
      return flexBypassFields(node, viewport).alignSelf;
    } catch (_alignSelfError) {
      return undefined;
    }
  }

  function alignContentFor(node, viewport) {
    if (!hasResolver || !node || typeof node !== 'object') return undefined;
    try {
      const accessor = callResolverAccessor('getAlignContent', node, viewport);
      if (accessor.present) {
        const normalized = normalizeAlignContentBypass(accessor.value);
        if (normalized !== undefined) return normalized;
        if (accessor.value !== null && accessor.value !== undefined) return undefined;
      }
      return flexBypassFields(node, viewport).alignContent;
    } catch (_alignContentError) {
      return undefined;
    }
  }

  function flexOrderFor(node, viewport) {
    if (!hasResolver || !node || typeof node !== 'object') return undefined;
    try {
      const accessor = callResolverAccessor('getFlexOrder', node, viewport);
      if (accessor.present) {
        const normalized = normalizeFlexOrderBypass(accessor.value);
        if (normalized !== undefined) return normalized;
        if (accessor.value !== null && accessor.value !== undefined) return undefined;
      }
      return flexBypassFields(node, viewport).order;
    } catch (_flexOrderError) {
      return undefined;
    }
  }

  const hooks = {
    getGridStyle(node, viewport) {
      if (!node || typeof node !== 'object') return null;
      const vp = resolveViewport(viewport);
      const structured = loadStructured(node, vp);
      if (!structured) return null;
      const cached = gridCache.get(structured);
      if (cached !== undefined) return cached;
      const context = { getCalcContext: () => calcContextForNode(node, vp) };
      const adapted = adaptGridStyleRecord(structured, context);
      gridCache.set(structured, adapted);
      return adapted;
    },
    getRootFontSize(node, viewport) {
      if (!hasResolver || typeof resolver.getRootFontSize !== 'function') return undefined;
      try {
        const value = Number(resolver.getRootFontSize(node, { viewport: resolveViewport(viewport) }));
        return Number.isFinite(value) && value > 0 ? value : undefined;
      } catch (_rootFontError) {
        return undefined;
      }
    },
    getFlexBasis(node, viewport) {
      if (!hasResolver || typeof resolver.getFlexBasis !== 'function') return undefined;
      try {
        return resolver.getFlexBasis(node, { viewport: resolveViewport(viewport) });
      } catch (_flexBasisError) {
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
  return hooks;
}

/**
 * Merge resolver-backed hooks into a `layoutTree(root, callOptions)` call context. Hooks already
 * present on the call context or in the user's `layoutOptions` win; explicit `rootFontSize`
 * (non-null) in `layoutOptions` or in the per-call context also suppresses the
 * resolver-derived root font size hook.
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
export function buildLayoutCallContext(callOptions, hooks, userLayoutOptions = {}, fallbackViewport = null, options = {}) {
  const call = isPlainObject(callOptions) ? { ...callOptions } : {};
  const user = isPlainObject(userLayoutOptions) ? userLayoutOptions : {};
  if (!hooks || typeof hooks !== 'object') return call;
  const viewport = call.viewport !== undefined ? call.viewport : fallbackViewport;
  // M790: explicit caller hooks/defaults always win over the resolver-backed
  // text-overflow adapter (engine backfills `layoutOptions.textOverflow`).
  if (
    typeof hooks.getTextOverflow === 'function'
    && typeof call.getTextOverflow !== 'function'
    && typeof user.getTextOverflow !== 'function'
    && call.textOverflow === undefined
    && user.textOverflow === undefined
  ) {
    call.getTextOverflow = (node) => hooks.getTextOverflow(node, viewport);
  }
  // M870: explicit caller hooks always win over the resolver-backed
  // table style/span adapters.
  if (
    typeof hooks.getTableStyle === 'function'
    && typeof call.getTableStyle !== 'function'
    && typeof user.getTableStyle !== 'function'
  ) {
    call.getTableStyle = (node) => hooks.getTableStyle(node, viewport);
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
    call.getAspectRatio = (node) => hooks.getAspectRatio(node, viewport);
  }
  if (
    typeof hooks.getVerticalAlign === 'function'
    && typeof call.getVerticalAlign !== 'function'
    && typeof user.getVerticalAlign !== 'function'
  ) {
    call.getVerticalAlign = (node) => hooks.getVerticalAlign(node, viewport);
  }
  if (
    typeof hooks.getFlexStyle === 'function'
    && typeof call.getFlexStyle !== 'function'
    && typeof user.getFlexStyle !== 'function'
  ) {
    call.getFlexStyle = (node) => hooks.getFlexStyle(node, viewport);
  }
  if (
    typeof hooks.getAlignSelf === 'function'
    && typeof call.getAlignSelf !== 'function'
    && typeof user.getAlignSelf !== 'function'
  ) {
    call.getAlignSelf = (node) => hooks.getAlignSelf(node, viewport);
  }
  if (
    typeof hooks.getAlignContent === 'function'
    && typeof call.getAlignContent !== 'function'
    && typeof user.getAlignContent !== 'function'
  ) {
    call.getAlignContent = (node) => hooks.getAlignContent(node, viewport);
  }
  if (
    typeof hooks.getFlexOrder === 'function'
    && typeof call.getFlexOrder !== 'function'
    && typeof user.getFlexOrder !== 'function'
  ) {
    call.getFlexOrder = (node) => hooks.getFlexOrder(node, viewport);
  }
  if (typeof call.getGridStyle !== 'function' && typeof user.getGridStyle !== 'function') {
    call.getGridStyle = (node) => hooks.getGridStyle(node, viewport);
  }
  if (typeof call.getFlexBasis !== 'function' && typeof user.getFlexBasis !== 'function') {
    call.getFlexBasis = (node) => hooks.getFlexBasis(node, viewport);
  }
  const callHasRootFontSize = call.rootFontSize !== undefined && call.rootFontSize !== null;
  const userHasRootFontSize = user.rootFontSize !== undefined && user.rootFontSize !== null;
  if (
    typeof call.getRootFontSize !== 'function'
    && typeof user.getRootFontSize !== 'function'
    && !userHasRootFontSize
    && !callHasRootFontSize
  ) {
    call.getRootFontSize = (node) => hooks.getRootFontSize(node, viewport);
  }
  if (
    typeof hooks.getMarginAuto === 'function'
    && typeof call.getMarginAuto !== 'function'
    && typeof user.getMarginAuto !== 'function'
  ) {
    call.getMarginAuto = (node) => hooks.getMarginAuto(node, viewport);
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

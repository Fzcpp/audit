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
 *   getTextOverflow?: function }}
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

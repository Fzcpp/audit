/**
 * Layout option adapters for the AIR1 runtime assembly.
 *
 * Bridges the air-style `StyleResolver` side tables (M539) into the option hooks consumed by
 * air-layout's JS engine (M540):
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
 *
 * Explicit caller hooks always win: hooks supplied in `options.layoutOptions` or in a per-call
 * `layoutTree(root, ctx)` context are never overridden by the resolver adapters. An explicit
 * numeric `rootFontSize` in either `layoutOptions` or the per-call context also suppresses the
 * resolver-derived `getRootFontSize` hook so the caller-supplied value stays authoritative.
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

/**
 * Build resolver-backed layout hooks. The returned functions accept `(node, viewport)` and can
 * be bound per `layoutTree` call. Adapted grid records are cached by structured-record identity
 * (the resolver returns a fresh record object per cache recomputation, so invalidation drops the
 * cache naturally).
 *
 * @param {object} resolver StyleResolver-compatible object
 * @param {{ viewport?: object }} [options]
 * @returns {{ getGridStyle: function, getRootFontSize: function, getFlexBasis: function }}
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

  return {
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
}

/**
 * Merge resolver-backed hooks into a `layoutTree(root, callOptions)` call context. Hooks already
 * present on the call context or in the user's `layoutOptions` win; explicit `rootFontSize`
 * (non-null) in `layoutOptions` or in the per-call context also suppresses the
 * resolver-derived root font size hook.
 *
 * @param {object} callOptions per-call layoutTree options (not mutated)
 * @param {object} hooks result of createResolverLayoutHooks
 * @param {object} [userLayoutOptions] options.layoutOptions as given to the assembly
 * @param {object} [fallbackViewport]
 * @returns {object} new call context
 */
export function buildLayoutCallContext(callOptions, hooks, userLayoutOptions = {}, fallbackViewport = null) {
  const call = isPlainObject(callOptions) ? { ...callOptions } : {};
  const user = isPlainObject(userLayoutOptions) ? userLayoutOptions : {};
  if (!hooks || typeof hooks !== 'object') return call;
  const viewport = call.viewport !== undefined ? call.viewport : fallbackViewport;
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
  return call;
}

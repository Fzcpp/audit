/**
 * AIR runtime RenderPlan animation and transition records: keyframe sampling, transition track
 * computation, registries and the module-level animation kernel adapter bridge. Pure functions
 * plus the adapter setter; no host globals and no import of the retired render-plan.mjs monolith (leaf module).
 */

import { BORDER_STYLE, VISIBILITY } from '../air-contracts/style-contract.mjs';
import { createAnimTransitionRegistry, isAnimKernelAdapter, resolveAnimKernelAdapter } from './anim-kernel-adapter.mjs';
import {
  splitTopLevel,
  splitValueTokens,
} from '../air-style/value-tokenize.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  resolveValueCoreAdapter,
} from '../air-style/value-core-adapter.mjs';
import {
  clamp01,
  copyStyleV2Meta,
  finiteOr,
  normalizeColor4,
  styleV2MetaOf,
} from './style-record-v2-normalize.mjs';

import {
  BORDER_STYLE_BY_NAME,
  DEFAULT_COLOR,
  RENDER_PLAN_DEFAULT_ROOT_FONT_SIZE as DEFAULT_ROOT_FONT_SIZE,
  IDENTITY_MATRIX,
  VISIBILITY_BY_NAME,
  ZERO4,
  normalizeMatrix,
  normalizeRadius,
  normalizeSides4,
  resolveStyleShadowGrouped,
  resolveStyleShadowSide,
  resolveStyleTransformSide,
} from './render-plan-base.mjs';
import {
  canonicalShadowLayerToRuntimeLayer,
  normalizeBoxShadows,
  normalizeTextShadowLayers,
  shadowHasPercentageLength,
} from './render-plan-style.mjs';

function requireValueCoreAdapter(operation) {
  const adapter = resolveValueCoreAdapter();
  if (adapter === null) {
    throw new ValueCoreAdapterError(
      `value core adapter: ${operation} requires a bound value core adapter (fail-closed, no JS oracle fallback)`,
      VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      { operation, reason: 'value-core-adapter-unbound' },
    );
  }
  return adapter;
}

function rethrowValueCoreAdapterError(error) {
  if (error instanceof ValueCoreAdapterError) throw error;
}

function resolveLengthViaValueCore(len, ctx) {
  const options = {};
  if (ctx && typeof ctx === 'object') {
    if (typeof ctx.parentFontSize === 'number' && Number.isFinite(ctx.parentFontSize)) {
      options.parentFontSize = ctx.parentFontSize;
    }
    if (typeof ctx.rootFontSize === 'number' && Number.isFinite(ctx.rootFontSize)) {
      options.rootFontSize = ctx.rootFontSize;
    }
    if (ctx.viewport && typeof ctx.viewport === 'object') {
      const vw = Number(ctx.viewport.width);
      const vh = Number(ctx.viewport.height);
      options.viewport = {
        width: Number.isFinite(vw) ? vw : 0,
        height: Number.isFinite(vh) ? vh : 0,
      };
    }
    if (typeof ctx.percentBase === 'number' && Number.isFinite(ctx.percentBase)) {
      options.percentBase = ctx.percentBase;
    }
  }
  return requireValueCoreAdapter('resolveLength').resolveLength(len, options);
}

function expandShorthandViaValueCore(prop, value) {
  return requireValueCoreAdapter('expandShorthand').expandShorthand(prop, value);
}

function sampleAnimationProgressViaValueCore(spec, elapsedMs) {
  return requireValueCoreAdapter('sampleAnimationProgress').sampleAnimationProgress(spec, elapsedMs);
}


// Resolves a keyframes provider input into a frames lookup. Accepted shapes: a function
// `(name) => frames | null`, a Map keyed by lowercase name, an array of `{ name, frames }`
// blocks, or a plain object keyed by name. Lookups are case-insensitive (the style
// resolver lowercases registry keys) and never throw: hostile providers yield null frames.
export function keyframesLookupOf(provider) {
  if (provider === null || provider === undefined) return null;
  if (typeof provider === 'function') {
    return (name) => {
      try {
        const frames = provider(name);
        return Array.isArray(frames) && frames.length > 0 ? frames : null;
      } catch (_keyframesError) {
        return null;
      }
    };
  }
  if (provider instanceof Map) {
    return (name) => {
      const lowered = name.trim().toLowerCase();
      const frames = provider.get(lowered) !== undefined ? provider.get(lowered) : provider.get(name);
      return Array.isArray(frames) && frames.length > 0 ? frames : null;
    };
  }
  if (Array.isArray(provider)) {
    const byName = new Map();
    for (const block of provider) {
      if (!block || typeof block !== 'object' || typeof block.name !== 'string') continue;
      if (Array.isArray(block.frames) && block.frames.length > 0) {
        byName.set(block.name.trim().toLowerCase(), block.frames);
      }
    }
    return (name) => byName.get(name.trim().toLowerCase()) || null;
  }
  if (typeof provider === 'object') {
    return (name) => {
      const lowered = name.trim().toLowerCase();
      const frames = Object.prototype.hasOwnProperty.call(provider, lowered)
        ? provider[lowered]
        : (Object.prototype.hasOwnProperty.call(provider, name) ? provider[name] : null);
      return Array.isArray(frames) && frames.length > 0 ? frames : null;
    };
  }
  return null;
}


function animatedPropertyValue(keyframeDecls, prop) {
  if (!keyframeDecls || typeof keyframeDecls !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(keyframeDecls, prop)) return keyframeDecls[prop];
  return undefined;
}


// CSS keyframe property endpoint synthesis: collect the (offset, value) stops for one
// property from the frames, sorted by offset with duplicate offsets keeping the last
// declaration (CSS cascade inside @keyframes). Per Web Animations "property-specific
// keyframes" (and CSS Animations 3), keyframes without a value for `prop` are removed
// before interpolation; each remaining stop carries its block's `animation-timing-function`
// (M655; last declaration per offset wins). Missing 0/1 endpoints synthesize from the
// underlying value supplied by the caller.
function keyframeStopsFor(frames, prop) {
  const byOffset = new Map();
  for (const frame of frames) {
    if (!frame || typeof frame !== 'object') continue;
    const offset = Number(frame.offset);
    if (!Number.isFinite(offset) || offset < 0 || offset > 1) continue;
    const value = animatedPropertyValue(frame.declarations, prop);
    if (value === undefined) continue;
    const timing = animatedPropertyValue(frame.declarations, 'animation-timing-function');
    byOffset.set(offset, {
      offset,
      value,
      timingFunction: typeof timing === 'string' && timing.trim() ? timing : null,
    });
  }
  if (byOffset.size === 0) return null;
  return [...byOffset.values()].sort((a, b) => a.offset - b.offset);
}


const BORDER_SIDES4 = ['top', 'right', 'bottom', 'left'];

const BORDER_WIDTH_KEYWORDS_PX = Object.freeze({ thin: 1, medium: 3, thick: 5 });


function expandFourTokens(raw) {
  if (typeof raw !== 'string') return null;
  const flat = splitValueTokens(raw.trim());
  if (flat.length < 1 || flat.length > 4 || flat.includes('/')) return null;
  let t;
  let r;
  let b;
  let l;
  if (flat.length === 1) [t, r, b, l] = [flat[0], flat[0], flat[0], flat[0]];
  else if (flat.length === 2) [t, r, b, l] = [flat[0], flat[1], flat[0], flat[1]];
  else if (flat.length === 3) [t, r, b, l] = [flat[0], flat[1], flat[2], flat[1]];
  else [t, r, b, l] = flat;
  return [t, r, b, l];
}


// Extract one side's border color/width for a keyframe block, expanding `border-color` (1-4
// values, local because air-style TRBL_SHORTHANDS omits border-color) and `border` /
// `border-<side>` shorthands via the value core adapter's `expandShorthand`. Explicit longhand
// keys on the same block win over shorthand expansion.
function keyframeBorderSideValue(decls, side, kind) {
  if (!decls || typeof decls !== 'object') return undefined;
  const sideProp = `border-${side}-${kind}`;
  const direct = animatedPropertyValue(decls, sideProp);
  if (direct !== undefined) return direct;
  const shorthand = animatedPropertyValue(decls, kind === 'color' ? 'border-color' : 'border-width');
  if (shorthand !== undefined) {
    const expanded = expandFourTokens(shorthand);
    if (!expanded) return undefined;
    return expanded[BORDER_SIDES4.indexOf(side)];
  }
  const sideShorthand = animatedPropertyValue(decls, `border-${side}`);
  const allShorthand = animatedPropertyValue(decls, 'border');
  const chosen = sideShorthand !== undefined ? sideShorthand : allShorthand;
  if (typeof chosen === 'string') {
    const props = expandShorthandViaValueCore(sideShorthand !== undefined ? `border-${side}` : 'border', chosen);
    if (props && props[sideProp] !== undefined) return props[sideProp];
  }
  return undefined;
}


function stopsForExtractor(frames, extract) {
  const byOffset = new Map();
  for (const frame of frames) {
    if (!frame || typeof frame !== 'object') continue;
    const offset = Number(frame.offset);
    if (!Number.isFinite(offset) || offset < 0 || offset > 1) continue;
    const value = extract(frame.declarations);
    if (value === undefined) continue;
    const timing = animatedPropertyValue(frame.declarations, 'animation-timing-function');
    byOffset.set(offset, {
      offset,
      value,
      timingFunction: typeof timing === 'string' && timing.trim() ? timing : null,
    });
  }
  if (byOffset.size === 0) return null;
  return [...byOffset.values()].sort((a, b) => a.offset - b.offset);
}


// Single-color border model (StyleRecord / paintBoxSurface carry one borderColor):
// prefer `border-color` first token, else `border-top-color` (resolver firstDefined order).
function extractBorderColorDecl(decls) {
  if (!decls || typeof decls !== 'object') return undefined;
  const direct = animatedPropertyValue(decls, 'border-color');
  if (direct !== undefined) {
    const expanded = expandFourTokens(direct);
    return expanded ? expanded[0] : undefined;
  }
  const topColor = keyframeBorderSideValue(decls, 'top', 'color');
  if (topColor !== undefined) return topColor;
  for (const side of ['right', 'bottom', 'left']) {
    const v = keyframeBorderSideValue(decls, side, 'color');
    if (v !== undefined) return v;
  }
  return undefined;
}


function parseAnimatedLengthPx(raw, lengthCtx) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? Math.max(0, raw) : null;
  if (typeof raw !== 'string') return null;
  const t = raw.trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(BORDER_WIDTH_KEYWORDS_PX, t)) return BORDER_WIDTH_KEYWORDS_PX[t];
  const adapter = requireValueCoreAdapter('parseLength');
  let len = null;
  try {
    len = adapter.parseLength(t);
  } catch (lengthError) {
    rethrowValueCoreAdapterError(lengthError);
    return null;
  }
  if (!len) return null;
  const px = resolveLengthViaValueCore(len, lengthCtx || {});
  return px !== null && Number.isFinite(px) ? Math.max(0, px) : null;
}


function extractBorderWidthDecl(decls) {
  if (!decls || typeof decls !== 'object') return undefined;
  const direct = animatedPropertyValue(decls, 'border-width');
  if (direct !== undefined) {
    const expanded = expandFourTokens(direct);
    return expanded ? expanded[0] : undefined;
  }
  const topWidth = keyframeBorderSideValue(decls, 'top', 'width');
  if (topWidth !== undefined) return topWidth;
  for (const side of ['right', 'bottom', 'left']) {
    const v = keyframeBorderSideValue(decls, side, 'width');
    if (v !== undefined) return v;
  }
  return undefined;
}


// M684: animated border-radius uses the same single-value TRBL model as border-width
// (top token representative, expanded to a uniform 4-tuple); elliptical `/` forms and
// percentage tokens fail closed (undefined) because the sampler has no box-relative base.
function extractBorderRadiusDecl(decls) {
  if (!decls || typeof decls !== 'object') return undefined;
  const direct = animatedPropertyValue(decls, 'border-radius');
  if (direct === undefined) return undefined;
  if (typeof direct !== 'string') return undefined;
  const expanded = expandFourTokens(direct);
  return expanded ? expanded[0] : undefined;
}


function parseAnimatedVisibility(raw) {
  if (typeof raw === 'number') {
    return raw === VISIBILITY.VISIBLE || raw === VISIBILITY.HIDDEN || raw === VISIBILITY.COLLAPSE ? raw : null;
  }
  if (typeof raw !== 'string') return null;
  const low = raw.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(VISIBILITY_BY_NAME, low) ? VISIBILITY_BY_NAME[low] : null;
}


// CSS Transitions/Animations visibility interpolation: if either endpoint is `visible`,
// the segment stays visible throughout (flips only at the exact endpoints, which the
// sampler's first/last-stop paths already return as authored); otherwise discrete at eased 0.5.
// M684 r1: at eased 0 the visible-throughout rule must yield the authored first-stop
// value (hidden->visible at t=0 is HIDDEN, matching the discrete sampler convention);
// only strictly inside the segment (local > 0) does the visible endpoint win.
function interpolateAnimatedVisibility(stops, progress, easeLocal, easeSegment) {
  const first = stops[0];
  const last = stops[stops.length - 1];
  if (progress >= last.offset) return parseAnimatedVisibility(last.value);
  if (progress <= first.offset) {
    if (stops.length < 2) return parseAnimatedVisibility(first.value);
    const segmentEased = easeSegment ? easeSegment(first, 0) : null;
    const eased = segmentEased !== null && segmentEased !== undefined ? segmentEased : (easeLocal ? easeLocal(0) : 0);
    const a = parseAnimatedVisibility(first.value);
    const b = parseAnimatedVisibility(stops[1].value);
    if (a === null || b === null) return eased < 0.5 ? a : b;
    if (eased === 0) return a;
    if (a === VISIBILITY.VISIBLE || b === VISIBILITY.VISIBLE) return VISIBILITY.VISIBLE;
    return eased < 0.5 ? a : b;
  }
  for (let i = 1; i < stops.length; i += 1) {
    const prev = stops[i - 1];
    const next = stops[i];
    if (progress > next.offset) continue;
    const span = next.offset - prev.offset;
    const local = span > 0 ? (progress - prev.offset) / span : 0;
    const easedSeg = easeSegment ? easeSegment(prev, local) : null;
    const eased = easedSeg !== null && easedSeg !== undefined ? easedSeg : (easeLocal ? easeLocal(local) : local);
    const a = parseAnimatedVisibility(prev.value);
    const b = parseAnimatedVisibility(next.value);
    if (a === null || b === null) return eased < 0.5 ? a : b;
    if (a === VISIBILITY.VISIBLE || b === VISIBILITY.VISIBLE) return VISIBILITY.VISIBLE;
    return eased < 0.5 ? a : b;
  }
  return parseAnimatedVisibility(last.value);
}


function extractBorderStyleDecl(decls) {
  if (!decls || typeof decls !== 'object') return undefined;
  const direct = animatedPropertyValue(decls, 'border-style');
  if (direct !== undefined) {
    const expanded = expandFourTokens(direct);
    return expanded ? expanded[0] : undefined;
  }
  const sideVal = keyframeBorderSideStyle(decls);
  return sideVal === undefined ? undefined : sideVal;
}


function keyframeBorderSideStyle(decls) {
  const directTop = animatedPropertyValue(decls, 'border-top-style');
  if (directTop !== undefined) return directTop;
  const sideShorthand = animatedPropertyValue(decls, 'border-top');
  const allShorthand = animatedPropertyValue(decls, 'border');
  const chosen = sideShorthand !== undefined ? sideShorthand : allShorthand;
  if (typeof chosen === 'string') {
    const props = expandShorthandViaValueCore(sideShorthand !== undefined ? 'border-top' : 'border', chosen);
    if (props && props['border-top-style'] !== undefined) return props['border-top-style'];
  }
  return undefined;
}


function parseAnimatedBorderStyle(raw) {
  if (typeof raw !== 'string') return null;
  const low = raw.trim().toLowerCase();
  if (low === 'none' || low === 'hidden') return BORDER_STYLE.NONE;
  if (low === 'solid') return BORDER_STYLE.SOLID;
  if (low === 'dashed') return BORDER_STYLE.DASHED;
  if (low === 'dotted') return BORDER_STYLE.DOTTED;
  return null;
}


function extractBackgroundColorDecl(decls) {
  if (!decls || typeof decls !== 'object') return undefined;
  const direct = animatedPropertyValue(decls, 'background-color');
  if (direct !== undefined) return direct;
  const bg = animatedPropertyValue(decls, 'background');
  if (typeof bg === 'string') {
    const expanded = expandShorthandViaValueCore('background', bg);
    if (expanded && expanded['background-color'] !== undefined) return expanded['background-color'];
  }
  return undefined;
}


function parseAnimatedShadowLayers(raw, currentColor, lengthCtx) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string' && (Array.isArray(raw) || ArrayBuffer.isView(raw) || typeof raw === 'object') && !Array.isArray(raw)) {
    const norm = normalizeBoxShadows(raw).map((layer) => ({
      x: layer.x, y: layer.y, blur: Math.max(0, layer.blur), spread: layer.spread, color: layer.color.slice(), inset: layer.inset === true,
    }));
    return norm;
  }
  if (Array.isArray(raw)) {
    const out = [];
    for (const layer of raw) {
      if (!layer || typeof layer !== 'object') return null;
      const color = normalizeColor4(layer.color, [0, 0, 0, 0.5]);
      out.push({
        x: finiteOr(layer.x !== undefined ? layer.x : layer.offsetX, 0),
        y: finiteOr(layer.y !== undefined ? layer.y : layer.offsetY, 0),
        blur: Math.max(0, finiteOr(layer.blur, 0)),
        spread: finiteOr(layer.spread, 0),
        color: color.slice(),
        inset: layer.inset === true,
      });
    }
    return out;
  }
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  const adapter = requireValueCoreAdapter('parseShadowList');
  const options = {};
  if (currentColor !== undefined) options.currentColor = adapterCurrentColorOption(currentColor);
  if (lengthCtx !== undefined && lengthCtx !== null && typeof lengthCtx === 'object') {
    const rawViewport = lengthCtx.viewport && typeof lengthCtx.viewport === 'object' ? lengthCtx.viewport : null;
    const vw = rawViewport ? Number(rawViewport.width) : NaN;
    const vh = rawViewport ? Number(rawViewport.height) : NaN;
    const parent = Number(lengthCtx.parentFontSize);
    const root = Number(lengthCtx.rootFontSize);
    options.lengthCtx = {
      parentFontSize: Number.isFinite(parent) && parent >= 0 ? parent : 16,
      rootFontSize: Number.isFinite(root) && root >= 0 ? root : 16,
      viewport: {
        width: Number.isFinite(vw) && vw >= 0 ? vw : 0,
        height: Number.isFinite(vh) && vh >= 0 ? vh : 0,
      },
    };
  }
  let parsed = null;
  try {
    parsed = adapter.parseShadowList(text, options);
  } catch (shadowError) {
    rethrowValueCoreAdapterError(shadowError);
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  // M684: CSS forbids <percentage> lengths in box-shadow; resolving them against
  // context bases would silently mis-size the layer — reject the value instead so
  // interpolation falls back discretely/static like any malformed endpoint. M684 r1:
  // percentages inside color functions (rgb(100%,0%,0%), hsl, alpha) are legal and must
  // still interpolate, so only reject %-length tokens and %-bearing calc() expressions.
  if (shadowHasPercentageLength(text)) return null;
  return parsed.map((layer) => canonicalShadowLayerToRuntimeLayer(layer));
}


function mixAnimatedShadowLists(l0, l1, f, discreteFlip) {
  const a = Array.isArray(l0) ? l0 : [];
  const b = Array.isArray(l1) ? l1 : [];
  if (discreteFlip) {
    const chosen = f < 0.5 ? a : b;
    return chosen.map((layer) => ({ ...layer, color: layer.color.slice() }));
  }
  const n = Math.max(a.length, b.length);
  const out = [];
  for (let i = 0; i < n; i++) {
    const sa = a[i];
    const sb = b[i];
    const pa = sa || { x: 0, y: 0, blur: 0, spread: 0, color: [0, 0, 0, 0], inset: sb ? sb.inset : false };
    const pb = sb || { x: 0, y: 0, blur: 0, spread: 0, color: [0, 0, 0, 0], inset: sa ? sa.inset : false };
    if (pa.inset !== pb.inset) return null;
    out.push({
      x: pa.x + (pb.x - pa.x) * f,
      y: pa.y + (pb.y - pa.y) * f,
      blur: Math.max(0, pa.blur + (pb.blur - pa.blur) * f),
      spread: pa.spread + (pb.spread - pa.spread) * f,
      color: mixAnimatedColors(pa.color, pb.color, f),
      inset: pa.inset,
    });
  }
  return out;
}


function interpolateAnimatedShadows(stops, progress, parseLayers, easeLocal, easeSegment) {
  const mixPair = (rawA, rawB, f, forceDiscrete) => {
    if (f === 0) return parseLayers(rawA);
    if (f === 1) return parseLayers(rawB);
    const a = parseLayers(rawA);
    const b = parseLayers(rawB);
    if (a === null || b === null || forceDiscrete) {
      return mixAnimatedShadowLists(a, b, f, true);
    }
    const mixed = mixAnimatedShadowLists(a, b, f, false);
    return mixed !== null ? mixed : mixAnimatedShadowLists(a, b, f, true);
  };
  const first = stops[0];
  const last = stops[stops.length - 1];
  if (progress >= last.offset) return parseLayers(last.value);
  if (progress <= first.offset) {
    if (stops.length < 2) return parseLayers(first.value);
    const easedSeg = easeSegment ? easeSegment(first, 0) : null;
    const eased = easedSeg !== null && easedSeg !== undefined ? easedSeg : easeLocal(0);
    return mixPair(first.value, stops[1].value, eased, false);
  }
  for (let i = 1; i < stops.length; i++) {
    const prev = stops[i - 1];
    const next = stops[i];
    if (progress > next.offset) continue;
    const span = next.offset - prev.offset;
    const local = span > 0 ? (progress - prev.offset) / span : 0;
    const easedSeg = easeSegment ? easeSegment(prev, local) : null;
    const eased = easedSeg !== null && easedSeg !== undefined ? easedSeg : easeLocal(local);
    return mixPair(prev.value, next.value, eased, false);
  }
  return parseLayers(last.value);
}


function parseAnimatedOpacity(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? clamp01(raw) : null;
  if (typeof raw !== 'string') return null;
  const n = Number(raw.trim());
  return Number.isFinite(n) ? clamp01(n) : null;
}


function adapterCurrentColorOption(currentColor) {
  if (currentColor === null || currentColor === undefined) return null;
  if (typeof currentColor === 'string') return currentColor;
  if (typeof currentColor === 'object' && !Array.isArray(currentColor) && !ArrayBuffer.isView(currentColor)) {
    const r = currentColor.r;
    const g = currentColor.g;
    const b = currentColor.b;
    const a = currentColor.a === undefined ? 1 : currentColor.a;
    if ([r, g, b, a].every((v) => typeof v === 'number' && Number.isFinite(v))) {
      return { r, g, b, a };
    }
  }
  return null;
}

function parseAnimatedColor(raw, currentColor) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') {
    const normalized = normalizeColor4(raw, null);
    return normalized ? normalized.slice() : null;
  }
  let parsed = null;
  try {
    const adapter = requireValueCoreAdapter('parseColor');
    const option = adapterCurrentColorOption(currentColor);
    parsed = option === null
      ? adapter.parseColor(raw)
      : adapter.parseColor(raw, { currentColor: option });
  } catch (colorError) {
    rethrowValueCoreAdapterError(colorError);
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const color = normalizeColor4(parsed, null);
  return color ? color.slice() : null;
}


function parseAnimatedTransform(raw, ctx) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') return normalizeMatrix(raw);
  const text = raw.trim();
  if (!text || text.toLowerCase() === 'none') return IDENTITY_MATRIX.slice();
  const adapter = requireValueCoreAdapter('parseTransform');
  const transformCtx = ctx && typeof ctx === 'object' ? ctx : {};
  const options = {};
  if (typeof transformCtx.parentFontSize === 'number' && Number.isFinite(transformCtx.parentFontSize) && transformCtx.parentFontSize >= 0) {
    options.parentFontSize = transformCtx.parentFontSize;
  }
  if (typeof transformCtx.rootFontSize === 'number' && Number.isFinite(transformCtx.rootFontSize) && transformCtx.rootFontSize >= 0) {
    options.rootFontSize = transformCtx.rootFontSize;
  }
  if (transformCtx.viewport && typeof transformCtx.viewport === 'object' && !Array.isArray(transformCtx.viewport)) {
    const vw = transformCtx.viewport.width;
    const vh = transformCtx.viewport.height;
    options.viewport = {
      width: typeof vw === 'number' && Number.isFinite(vw) ? vw : 0,
      height: typeof vh === 'number' && Number.isFinite(vh) ? vh : 0,
    };
  }
  let parsed = null;
  try {
    parsed = adapter.parseTransform(text, options);
  } catch (transformError) {
    rethrowValueCoreAdapterError(transformError);
    return null;
  }
  return normalizeMatrix(parsed);
}


// Premultiplied color interpolation matching the shader mix used for gradient stops.
function mixAnimatedColors(c0, c1, f) {
  const a0 = c0[3];
  const a1 = c1[3];
  const a = a0 + (a1 - a0) * f;
  if (a <= 0) return [0, 0, 0, 0];
  const r = (c0[0] * a0 + (c1[0] * a1 - c0[0] * a0) * f) / a;
  const g = (c0[1] * a0 + (c1[1] * a1 - c0[1] * a0) * f) / a;
  const b = (c0[2] * a0 + (c1[2] * a1 - c0[2] * a0) * f) / a;
  return [clamp01(r), clamp01(g), clamp01(b), clamp01(a)];
}


function mixAnimatedNumbers(a, b, f) {
  return a + (b - a) * f;
}


function mixAnimatedMatrices(a, b, f) {
  return [
    a[0] + (b[0] - a[0]) * f,
    a[1] + (b[1] - a[1]) * f,
    a[2] + (b[2] - a[2]) * f,
    a[3] + (b[3] - a[3]) * f,
    a[4] + (b[4] - a[4]) * f,
    a[5] + (b[5] - a[5]) * f,
  ];
}


function mixAnimatedRadius(a, b, f) {
  return [
    Math.max(0, a[0] + (b[0] - a[0]) * f),
    Math.max(0, a[1] + (b[1] - a[1]) * f),
    Math.max(0, a[2] + (b[2] - a[2]) * f),
    Math.max(0, a[3] + (b[3] - a[3]) * f),
  ];
}


// Per-kind keyframe stop extraction (module-level so the per-sample property loop does not
// rebuild a dispatcher closure for every evaluated property).
function animationStopsForKind(kind, frames) {
  if (kind === 'bgColor') return stopsForExtractor(frames, extractBackgroundColorDecl);
  if (kind === 'borderColor') return stopsForExtractor(frames, extractBorderColorDecl);
  if (kind === 'borderWidth') return stopsForExtractor(frames, extractBorderWidthDecl);
  if (kind === 'borderStyle') return stopsForExtractor(frames, extractBorderStyleDecl);
  if (kind === 'radius') return stopsForExtractor(frames, extractBorderRadiusDecl);
  const directProp = kind === 'shadow' ? 'box-shadow' : (kind === 'textShadow' ? 'text-shadow' : kind);
  return keyframeStopsFor(frames, directProp);
}


function interpolateAnimatedStops(stops, progress, parseValue, mixValues, discreteValue, easeLocal, easeSegment) {
  const first = stops[0];
  const last = stops[stops.length - 1];
  if (progress >= last.offset) return parseValue(last.value);
  // M655: at/below the first stop, still run the segment easing at local 0 so
  // `steps(jump-start/jump-both)` yields its first jump instead of the authored
  // value; linear/ease-like functions return 0 there and mix back to it. The
  // last stop above keeps the authored value (every timing function is 1 at 1).
  if (progress <= first.offset) {
    if (stops.length < 2) return parseValue(first.value);
    const segmentEased = easeSegment ? easeSegment(first, 0) : null;
    const eased = segmentEased !== null && segmentEased !== undefined
      ? segmentEased
      : (easeLocal ? easeLocal(0) : null);
    if (eased === null || eased === undefined || eased === 0) return parseValue(first.value);
    const a = parseValue(first.value);
    const b = parseValue(stops[1].value);
    if (a === null || a === undefined || b === null || b === undefined) {
      return discreteValue(eased < 0.5 ? first.value : stops[1].value);
    }
    return mixValues(a, b, eased);
  }
  for (let i = 1; i < stops.length; i++) {
    const prev = stops[i - 1];
    const next = stops[i];
    if (progress > next.offset) continue;
    const span = next.offset - prev.offset;
    const local = span > 0 ? (progress - prev.offset) / span : 0;
    const a = parseValue(prev.value);
    const b = parseValue(next.value);
    const easedSeg = easeSegment ? easeSegment(prev, local) : null;
    const eased = easedSeg !== null && easedSeg !== undefined ? easedSeg : (easeLocal ? easeLocal(local) : local);
    if (a === null || a === undefined || b === null || b === undefined) {
      return discreteValue(eased < 0.5 ? prev.value : next.value);
    }
    // CSS Animations applies the timing function to the segment-local fraction
    // between the two surrounding keyframes, so authored keyframes are hit exactly
    // at their offsets under any timing function (including the default ease).
    return mixValues(a, b, eased);
  }
  return parseValue(last.value);
}


// Discrete CSS interpolation (used for border-style): flip at eased 0.5 so `steps()`
// jump positions and bezier curves decide the switch point, matching CSS discrete interpolation.
function interpolateDiscreteStops(stops, progress, parseValue, easeLocal, easeSegment) {
  const first = stops[0];
  const last = stops[stops.length - 1];
  if (progress >= last.offset) return parseValue(last.value);
  if (progress <= first.offset) {
    if (stops.length < 2) return parseValue(first.value);
    const easedSeg = easeSegment ? easeSegment(first, 0) : null;
    const eased = easedSeg !== null && easedSeg !== undefined ? easedSeg : (easeLocal ? easeLocal(0) : 0);
    return parseValue(eased < 0.5 ? first.value : stops[1].value);
  }
  for (let i = 1; i < stops.length; i++) {
    const prev = stops[i - 1];
    const next = stops[i];
    if (progress > next.offset) continue;
    const span = next.offset - prev.offset;
    const local = span > 0 ? (progress - prev.offset) / span : 0;
    const easedSeg = easeSegment ? easeSegment(prev, local) : null;
    const eased = easedSeg !== null && easedSeg !== undefined ? easedSeg : (easeLocal ? easeLocal(local) : local);
    return parseValue(eased < 0.5 ? prev.value : next.value);
  }
  return parseValue(last.value);
}


function splitAnimationCommaList(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const parts = splitTopLevel(text, ',');
  const len = parts.length;
  if (len === 0) return null;
  for (let i = 0; i < len; i += 1) {
    const trimmed = parts[i].trim();
    if (!trimmed) return null;
    parts[i] = trimmed;
  }
  return parts;
}


function copyRecordOwnProperties(source) {
  if (source === null || source === undefined) return {};
  return { ...source };
}


// Raw structured records from resolver `getAnimationStyle().animations` (`style.animations`,
// `style.animationStyle.animations` or v2 meta). Returns undefined when absent so callers fall
// back to the shorthand string; `copyStructuredAnimationRecords` validates and copies once.
function structuredAnimationRaw(style) {
  if (!style || typeof style !== 'object') return undefined;
  let raw = style.animations !== undefined ? style.animations : undefined;
  if (raw === undefined && style.animationStyle && typeof style.animationStyle === 'object') {
    raw = style.animationStyle.animations;
  }
  if (raw === undefined || raw === null) {
    const meta = styleV2MetaOf(style);
    if (meta && meta.animationStyle && Array.isArray(meta.animationStyle.animations) && meta.animationStyle.animations.length > 0) {
      raw = meta.animationStyle.animations;
    }
  }
  return raw === null ? undefined : raw;
}


function copyStructuredAnimationRecords(raw, states) {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) {
    if (typeof raw !== 'object') return null;
    const single = copyRecordOwnProperties(raw);
    if (states !== null) single.playState = states[0];
    return [single];
  }
  const len = raw.length;
  if (len === 0) return null;
  const out = new Array(len);
  if (states !== null) {
    const stateCount = states.length;
    for (let i = 0; i < len; i += 1) {
      const record = raw[i];
      if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
      const next = copyRecordOwnProperties(record);
      next.playState = states[i % stateCount];
      out[i] = next;
    }
    return out;
  }
  for (let i = 0; i < len; i += 1) {
    const record = raw[i];
    if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
    out[i] = copyRecordOwnProperties(record);
  }
  return out;
}


function normalizePlayStateToken(value) {
  if (typeof value !== 'string') return null;
  const low = value.trim().toLowerCase();
  return low === 'running' || low === 'paused' ? low : null;
}


// Pure-JS play-state list normalization memo (512-entry LRU per module). Caches only the
// normalized token list (frozen, read-only, never returned or aliased to callers), so value
// core adapter resolution/call counts and fresh record copies per call stay unchanged.
const PLAY_STATE_RUNNING_LIST = Object.freeze(['running']);
const PLAY_STATE_PAUSED_LIST = Object.freeze(['paused']);
const PLAY_STATE_STATES_MEMO_LIMIT = 512;
const playStateStringStatesMemo = new Map();


function playStateStatesFromString(text) {
  const single = normalizePlayStateToken(text);
  if (single !== null) {
    return single === 'running' ? PLAY_STATE_RUNNING_LIST : PLAY_STATE_PAUSED_LIST;
  }
  const cached = playStateStringStatesMemo.get(text);
  if (cached !== undefined) {
    playStateStringStatesMemo.delete(text);
    playStateStringStatesMemo.set(text, cached);
    return cached;
  }
  const list = splitAnimationCommaList(text);
  let states = null;
  if (list && list.length > 0) {
    const candidate = new Array(list.length);
    let valid = true;
    for (let i = 0; i < list.length; i += 1) {
      const state = normalizePlayStateToken(list[i]);
      if (state === null) {
        valid = false;
        break;
      }
      candidate[i] = state;
    }
    if (valid) states = Object.freeze(candidate);
  }
  if (playStateStringStatesMemo.size >= PLAY_STATE_STATES_MEMO_LIMIT) {
    playStateStringStatesMemo.delete(playStateStringStatesMemo.keys().next().value);
  }
  playStateStringStatesMemo.set(text, states);
  return states;
}


function playStateStatesFor(psRaw) {
  if (Array.isArray(psRaw)) {
    const n = psRaw.length;
    if (n === 0) return null;
    const states = new Array(n);
    for (let i = 0; i < n; i += 1) {
      const state = normalizePlayStateToken(String(psRaw[i]));
      if (state === null) return null;
      states[i] = state;
    }
    return states;
  }
  return playStateStatesFromString(String(psRaw));
}


// Shorthand resolvers route kernel-only through the bound value core adapter
// (`{ strict?: boolean }`, default false = null on invalid CSS per the kernel's
// non-strict settle). An unbound provider throws a typed ValueCoreAdapterError;
// provider/kernel faults propagate untouched (no JS oracle fallback).
function parseAnimShorthandViaKernel(text, opts) {
  const adapter = requireValueCoreAdapter('parseAnimationShorthand');
  return adapter.parseAnimationShorthand(text, opts);
}


function parseTransShorthandViaKernel(text, opts) {
  const adapter = requireValueCoreAdapter('parseTransitionShorthand');
  return adapter.parseTransitionShorthand(text, opts);
}


function isValidStructuredAnimationRaw(raw) {
  if (raw === undefined || raw === null) return false;
  if (!Array.isArray(raw)) return typeof raw === 'object';
  const len = raw.length;
  if (len === 0) return false;
  for (let i = 0; i < len; i += 1) {
    const record = raw[i];
    if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  }
  return true;
}


function playStateStatesOfStyle(style) {
  const psRaw = style.animationPlayState !== undefined ? style.animationPlayState
    : (style['animation-play-state'] !== undefined ? style['animation-play-state'] : undefined);
  if (psRaw === undefined || psRaw === null) return undefined;
  return playStateStatesFor(psRaw);
}


function resolveAnimationRecordsWith(style, parseShorthand) {
  if (!style || typeof style !== 'object') return null;
  const rawStructured = structuredAnimationRaw(style);
  if (isValidStructuredAnimationRaw(rawStructured)) {
    const states = playStateStatesOfStyle(style);
    if (states === null) return null;
    return copyStructuredAnimationRecords(rawStructured, states ?? null);
  }
  if (typeof style.animation !== 'string' || !style.animation.trim()) return null;
  let parsed = null;
  try {
    parsed = parseShorthand(style.animation);
  } catch (parseError) {
    if (parseError instanceof ValueCoreAdapterError) throw parseError;
    return null;
  }
  if (parsed === null) return null;
  const states = playStateStatesOfStyle(style);
  if (states === null) return null;
  const records = Array.isArray(parsed) ? parsed : [parsed];
  const recordCount = records.length;
  const out = new Array(recordCount);
  if (states !== undefined) {
    const stateCount = states.length;
    for (let i = 0; i < recordCount; i += 1) {
      const next = copyRecordOwnProperties(records[i]);
      next.playState = states[i % stateCount];
      out[i] = next;
    }
    return out;
  }
  for (let i = 0; i < recordCount; i += 1) {
    out[i] = copyRecordOwnProperties(records[i]);
  }
  return out;
}


// Resolve animation records for `style`:
// 1. Structured records (`style.animations` / `style.animationStyle.animations`) win when present
//    (preserves keyword-colliding names like `paused` that the shorthand string cannot carry).
// 2. Explicit `style.animationPlayState` / `style['animation-play-state']` (string or comma list,
//    cycling modulo record count per CSS list rules) overrides per-record playState.
export function resolveAnimationRecordsForStyle(style) {
  return resolveAnimationRecordsWith(style, parseAnimShorthandViaKernel);
}


/**
 * Pure: true when one resolved animation record is still time-dependent at
 * `elapsedMs` (delay phase, active iteration span, or zero-duration infinite
 * fill — mirrors the JS plan's frame-driving rule). Records whose name has no
 * keyframes in `keyframesOf(name)` and paused records never count.
 * `overrideElapsed` (optional array indexed by record) replaces the frame
 * elapsed for that record (runtime pause bookkeeping).
 */
export function animationRecordIsRunning(spec, keyframesOf, elapsedMs, overrideElapsed, index = 0) {
  if (!spec || typeof spec !== 'object') return false;
  const name = typeof spec.name === 'string' ? spec.name.trim() : '';
  if (!name) return false;
  const frames = typeof keyframesOf === 'function' ? keyframesOf(name) : null;
  if (!frames) return false;
  const paused = typeof spec.playState === 'string' && spec.playState.toLowerCase() === 'paused';
  if (paused) return false;
  const isOverridden = Array.isArray(overrideElapsed) && Number.isFinite(overrideElapsed[index]);
  const sampleTime = isOverridden ? overrideElapsed[index] : elapsedMs;
  const durMs = Number(spec.duration) * 1000;
  const iterations = spec.iterationCount === 'infinite' ? Infinity : Number(spec.iterationCount === undefined ? 1 : spec.iterationCount);
  const delayMs = Number(spec.delay || 0) * 1000;
  const localMs = sampleTime - delayMs;
  if (localMs < 0) return true;
  if (Number.isFinite(durMs) && durMs > 0 && (!Number.isFinite(iterations) || localMs < durMs * iterations - 1e-6)) return true;
  if (Number.isFinite(durMs) && durMs === 0 && !Number.isFinite(iterations)) return true;
  return false;
}


/**
 * Pure: true when any animation record resolved from `style` (structured
 * `animations` records win over the `animation` shorthand) is still
 * time-dependent at `elapsedMs`. Shared by the JS plan walker and the host
 * animation sampler (`host-animation-sampler.mjs`) so `animationMeta.runningCount`
 * stays identical across both plan paths.
 */
export function hasRunningAnimationRecord(style, keyframesOf, elapsedMs, overrideElapsed) {
  const records = resolveAnimationRecordsForStyle(style);
  if (!records) return false;
  for (let i = 0; i < records.length; i += 1) {
    if (animationRecordIsRunning(records[i], keyframesOf, elapsedMs, overrideElapsed, i)) return true;
  }
  return false;
}


function sampleRecordAtElapsed(spec, elapsedMs) {
  let sampled = null;
  try {
    sampled = sampleAnimationProgressViaValueCore(spec, elapsedMs);
  } catch (sampleError) {
    rethrowValueCoreAdapterError(sampleError);
    sampled = null;
  }
  if (!sampled || !Number.isFinite(sampled.progress)) return null;
  const easeLocal = (local) => {
    const evaluated = evaluateTimingForProgress(spec.timingFunction, local);
    return evaluated === null ? local : evaluated;
  };
  const easeSegment = (stop, local) => {
    if (!stop || typeof stop.timingFunction !== 'string' || !stop.timingFunction.trim()) return null;
    return evaluateTimingForProgress(stop.timingFunction, local);
  };
  return { progress: Math.min(1, Math.max(0, sampled.progress)), easeLocal, easeSegment };
}


/**
 * Pure: sample the animation shorthand (or structured `style.animations` records from
 * `getAnimationStyle`) of a normalized style at a virtual clock time and return the
 * paint-relevant animated overrides (`{ opacity?, transform?, color?, bgColor?, borderColor?,
 * borderWidths?, borderWidth?, borderStyle?, shadowRef? }`), or null when no animation applies
 * (no/invalid shorthand, unknown keyframes, malformed record, or a fill-mode that yields no
 * value at `timeMs`).
 *
 * `keyframesOf` (alias `getKeyframes`) accepts a provider function `(name) => frames | null`,
 * a Map, an array of `{ name, frames }` blocks, or a name-keyed object (case-insensitive;
 * frames are `[{ offset, declarations }]` with kebab-case string values). Delay/iteration/
 * direction/fill use the air-style sampler; each segment's local fraction is eased by the
 * starting keyframe's `animation-timing-function` when valid, else the animation-level
 * timing function (CSS Animations per-segment easing, so intermediate keyframes are hit
 * exactly at their offsets). `playState: 'paused'` freezes at the clock origin (elapsed 0;
 * delay/fill still apply), exact for animations paused since creation; an explicit style
 * `animationPlayState` / `'animation-play-state'` (string or comma list, cycling) overrides
 * record play states.
 *
 * Animated properties covered (paint-only; no layout re-run):
 *   - `opacity`, `transform` (matrix interpolation, discrete fallback on mismatch), `color`;
 *   - `background-color` and `background` shorthand color (premultiplied interpolation);
 *   - `border-color` (1-4 shorthand + side longhands in single-color border model), `border`/
 *     `border-<side>` color, `border-width`/`border` width (lengths + thin=1/medium=3/thick=5
 *     keywords; returns `borderWidth` scalar + `borderWidths` 4-tuple), and discrete
 *     `border-style` (`none|hidden|solid|dashed|dotted`);
 *   - `box-shadow` lists via the value core adapter's `parseShadowList` (premultiplied color, numeric lengths,
 *     transparent zero-length padding with matching `inset`, discrete flip on `inset` mismatch
 *     or malformed endpoint) returned as a `shadowRef` layer array (empty array = no shadow);
 *   - M684: `border-radius` lengths (uniform 4-tuple from the top-token representative;
 *     percentage/elliptical forms fail closed) returned as `radius`, and discrete
 *     `visibility` (CSS rule: visible throughout any segment with a visible endpoint)
 *     returned as the `VISIBILITY` enum. Percentage lengths inside `box-shadow` values are
 *     invalid per CSS and reject the value (discrete/static fallback);
 *   - M700: `text-shadow` lists via the same parser (spread/inset rejected:
 *     neither exists for text-shadow; percentage lengths reject as invalid,
 *     matching box-shadow) returned as a `textShadowRef` layer array
 *     (`{ x, y, blur, color }[]`, empty array = no shadow). Consumed by glyph
 *     paint in buildRenderPlan and unanimated by default.
 * M699 (F10): raw `currentColor` tokens in color-carrying declarations resolve against the
 * element's animated `color` at the same instant (two-pass eval: `color` is sampled first, then
 * `background-color`/`border-color`/`box-shadow` re-parse with that animated color). An animated
 * `color` endpoint of `currentColor` itself resolves against the static style color (the cyclic
 * reference is broken by construction).
 * Multiple comma-separated animations compose in order with later in-effect records winning
 * per property; when an in-effect record omits a 0% or 100% endpoint for a property, that
 * endpoint synthesizes from the underlying chain (lower in-effect records, else static style)
 * at the current instant. Missing clock or keyframes returns null so plans stay byte-identical.
 *
 * Pure JS animation sampler: production animation sampling inside `buildRenderPlan`
 * routes through the unified core (`anim-kernel-adapter.mjs`, `air_anim_*`);
 * only parity/oracle tests import this function. String shadow, color, length,
 * animation-shorthand and transition-shorthand values parse kernel-only through
 * the bound value core adapter (`resolveValueCoreAdapter()`); an unbound adapter
 * or kernel fault throws `ValueCoreAdapterError`.
 *
 * @param {{ style: object, keyframesOf?: *, getKeyframes?: *, timeMs: number, startMs?: number, viewport?: object, rootFontSize?: number, sideTables?: object, staticTransform?: *, recordElapsedMs?: Array<number|null> }} input
 * @returns {object|null}
 */
export function sampleAnimatedStyle(input = {}) {
  const style = input && typeof input.style === 'object' ? input.style : null;
  if (!style) return null;
  const timeMs = Number(input.timeMs);
  if (!Number.isFinite(timeMs)) return null;
  const lookup = input.__skipLookupWrap && typeof input.keyframesOf === 'function'
    ? (name) => {
      try {
        const frames = input.keyframesOf(name);
        return Array.isArray(frames) && frames.length > 0 ? frames : null;
      } catch (_lookupError) {
        return null;
      }
    }
    : keyframesLookupOf(input.keyframesOf !== undefined ? input.keyframesOf : input.getKeyframes);
  if (!lookup) return null;
  const records = resolveAnimationRecordsWith(style, parseAnimShorthandViaKernel);
  if (!records) return null;
  const startMs = Number.isFinite(Number(input.startMs)) ? Number(input.startMs) : 0;
  const elapsedMs = timeMs - startMs;
  const viewport = input.viewport && typeof input.viewport === 'object'
    ? { width: Number(input.viewport.width) || 0, height: Number(input.viewport.height) || 0 }
    : { width: 0, height: 0 };
  const rootFontSize = Number.isFinite(Number(input.rootFontSize)) ? Number(input.rootFontSize) : DEFAULT_ROOT_FONT_SIZE;
  const fontSize = Number.isFinite(Number(style.fontSize)) && Number(style.fontSize) > 0 ? Number(style.fontSize) : 16;
  const transformCtx = { viewport, parentFontSize: fontSize, rootFontSize };
  const lengthCtx = { parentFontSize: fontSize, rootFontSize, viewport, percentBase: viewport.width || fontSize };
  // M699 (M684 F10): `currentColor` color tokens inside animated declarations resolve against the
  // element's animated `color` at the same instant, not the static style color. Evaluation is
  // two-pass — the `color` property samples first, then the color-carrying properties re-parse
  // their endpoints with the animated color as currentColor (see `rawEndpointColorFor`): an
  // animated `color` keyframe of `currentColor` itself keeps the static color (CSS forbids the
  // cyclic reference), so the second pass is cycle-safe by construction.
  const staticCurrentColor = Array.isArray(style.color)
    ? { r: style.color[0], g: style.color[1], b: style.color[2], a: style.color[3] }
    : null;
  let currentColor = staticCurrentColor;
  const rawEndpointColorFor = (kind) => {
    if (kind === 'color') return staticCurrentColor;
    return Array.isArray(currentColor)
      ? { r: currentColor[0], g: currentColor[1], b: currentColor[2], a: currentColor[3] }
      : currentColor;
  };

  let resolvedStaticTransform = null;
  try {
    resolvedStaticTransform = normalizeMatrix(input.staticTransform);
  } catch (_matrixError) {
    resolvedStaticTransform = null;
  }
  if (!resolvedStaticTransform && style.transform !== undefined && style.transform !== null) {
    resolvedStaticTransform = normalizeMatrix(style.transform);
  }
  if (!resolvedStaticTransform) {
    try {
      resolvedStaticTransform = normalizeMatrix(resolveStyleTransformSide(style, input.sideTables));
    } catch (_refError) {
      resolvedStaticTransform = null;
    }
  }

  let staticShadowLayers = null;
  const getStaticShadowLayers = () => {
    if (staticShadowLayers === null) {
      const raw = resolveStyleShadowSide(style, input.sideTables);
      staticShadowLayers = raw ? normalizeBoxShadows(raw).map((layer) => ({
        x: layer.x, y: layer.y, blur: Math.max(0, layer.blur), spread: layer.spread, color: layer.color.slice(), inset: layer.inset === true,
      })) : [];
    }
    return staticShadowLayers;
  };

  const baseBorderWidth = Number.isFinite(Number(style.borderWidth))
    ? Number(style.borderWidth)
    : (Array.isArray(style.borderWidths) ? Math.max(0, ...style.borderWidths.map((v) => Number(v) || 0)) : 0);
  const synthStatic = {
    opacity: Number.isFinite(Number(style.opacity)) ? Number(style.opacity) : 1,
    transform: resolvedStaticTransform || 'none',
    color: style.color !== undefined && style.color !== null ? style.color : [0, 0, 0, 1],
    bgColor: style.bgColor !== undefined && style.bgColor !== null ? style.bgColor : [0, 0, 0, 0],
    borderColor: style.borderColor !== undefined && style.borderColor !== null ? style.borderColor : [0, 0, 0, 1],
    borderWidth: baseBorderWidth,
    borderStyle: style.borderStyle !== undefined && style.borderStyle !== null
      ? style.borderStyle
      : (baseBorderWidth > 0 ? BORDER_STYLE.SOLID : BORDER_STYLE.NONE),
    // M684: uniform radius value (top corner) + static visibility for endpoint synthesis.
    radius: normalizeRadius(style.radius !== undefined ? style.radius : style.borderRadius)[0],
    visibility: style.visibility !== undefined && style.visibility !== null
      ? style.visibility
      : VISIBILITY.VISIBLE,
    shadow: getStaticShadowLayers(),
    // M700: static text-shadow layers for endpoint synthesis. A grouped
    // side-table entry ({ textShadow: [...] }).textShadow wins over a flat
    // style.textShadow / style.textShadows field; missing halves mean [].
    textShadow: (() => {
      let raw = null;
      try {
        const grouped = resolveStyleShadowGrouped(style, input.sideTables);
        if (grouped && Array.isArray(grouped.textShadow)) raw = grouped.textShadow;
      } catch (_e) {
        raw = null;
      }
      if (raw === null) {
        const ref = style.textShadowRef;
        raw = Array.isArray(ref) && ref.length > 0
          ? ref
          : (style.textShadow !== undefined ? style.textShadow : style.textShadows);
      }
      try {
        return normalizeTextShadowLayers(raw);
      } catch (e) {
        rethrowValueCoreAdapterError(e);
        return [];
      }
    })(),
  };

  const stopsMemo = input.__stopsMemo instanceof Map ? input.__stopsMemo : new Map();

  const makeParser = (kind) => {
    if (kind === 'opacity') return parseAnimatedOpacity;
    if (kind === 'transform') return (raw) => parseAnimatedTransform(raw, transformCtx);
    // M699 (F10): `color` itself never resolves `currentColor` against the animated value
    // (cycle); the other color-carrying kinds read the pass-1 animated color via
    // `rawEndpointColorFor` once `color` has been sampled below.
    if (kind === 'color') return (raw) => parseAnimatedColor(raw, rawEndpointColorFor('color'));
    if (kind === 'bgColor') return (raw) => parseAnimatedColor(raw, rawEndpointColorFor('bgColor'));
    if (kind === 'borderColor') return (raw) => parseAnimatedColor(raw, rawEndpointColorFor('borderColor'));
    if (kind === 'borderWidth') return (raw) => parseAnimatedLengthPx(raw, lengthCtx);
    if (kind === 'borderStyle') return parseAnimatedBorderStyle;
    // M684: percentage radii are box-relative in CSS but the sampler has no box base;
    // fail closed (null -> property absent) instead of resolving against an unrelated base.
    if (kind === 'radius') return (raw) => (typeof raw === 'string' && raw.includes('%') ? null : parseAnimatedLengthPx(raw, lengthCtx));
    if (kind === 'visibility') return parseAnimatedVisibility;
    if (kind === 'shadow') return (raw) => parseAnimatedShadowLayers(raw, rawEndpointColorFor('shadow'), lengthCtx);
    // M700: text-shadow reuses the box-shadow parser, but CSS text-shadow
    // has no spread and no inset: a string layer carrying either rejects
    // the whole value. Layers are stripped to { x, y, blur, color } here;
    // object/array endpoints are normalized via normalizeTextShadowLayers
    // (spread/inset simply dropped, like the static path). Like shadow,
    // `currentColor` resolves against the same-instant animated color.
    if (kind === 'textShadow') {
      return (raw) => {
        if (typeof raw === 'string') {
          const layers = parseAnimatedShadowLayers(raw, rawEndpointColorFor('textShadow'), lengthCtx);
          if (layers === null) return null;
          for (const layer of layers) {
            if (layer.inset === true || layer.spread !== 0) return null;
          }
          return layers.map((layer) => ({ x: layer.x, y: layer.y, blur: layer.blur, color: layer.color.slice() }));
        }
        return normalizeTextShadowLayers(raw).map((layer) => ({
          x: layer.x, y: layer.y, blur: layer.blur, color: layer.color.slice(),
        }));
      };
    }
    return undefined;
  };

  const evalProperty = (kind) => {
    const parseValue = makeParser(kind);
    if (!parseValue) return null;
    const mixer = kind === 'color' || kind === 'bgColor' || kind === 'borderColor'
      ? mixAnimatedColors
      : (kind === 'transform' ? mixAnimatedMatrices : mixAnimatedNumbers);
    let under = null;
    for (let recordIndex = 0; recordIndex < records.length; recordIndex += 1) {
      const spec = records[recordIndex];
      if (!spec || typeof spec !== 'object') continue;
      const name = typeof spec.name === 'string' && spec.name.trim() ? spec.name.trim() : null;
      if (!name) continue;
      const frames = lookup(name);
      if (!frames) continue;
      const isPaused = typeof spec.playState === 'string' && spec.playState.toLowerCase() === 'paused';
      const overrideElapsed = Array.isArray(input.recordElapsedMs) && Number.isFinite(input.recordElapsedMs[recordIndex]);
      const recordElapsedMs = overrideElapsed
        ? input.recordElapsedMs[recordIndex]
        : (isPaused
          ? (input.__pauseElapsedOverride && Number.isFinite(Number(spec.__pauseElapsedMs)) ? Number(spec.__pauseElapsedMs) : 0)
          : elapsedMs);
      const sampler = sampleRecordAtElapsed(spec, recordElapsedMs);
      if (!sampler) continue;
      let stopsByKind = stopsMemo.get(frames);
      if (!stopsByKind) {
        stopsByKind = new Map();
        stopsMemo.set(frames, stopsByKind);
      }
      let stops = stopsByKind.get(kind);
      if (stops === undefined) {
        stops = animationStopsForKind(kind, frames);
        stopsByKind.set(kind, stops);
      }
      if (!stops) continue;
      const synthVal = under !== null ? under : synthStatic[kind];
      const full = stops.slice();
      if (full[0].offset > 0) full.unshift({ offset: 0, value: synthVal, timingFunction: null });
      if (full[full.length - 1].offset < 1) full.push({ offset: 1, value: synthVal, timingFunction: null });
      let value = null;
      if (kind === 'shadow' || kind === 'textShadow') {
        value = interpolateAnimatedShadows(full, sampler.progress, parseValue, sampler.easeLocal, sampler.easeSegment);
        // M700: mixing/discrete clones carry box-shadow spread/inset keys;
        // text-shadow results expose only { x, y, blur, color }.
        if (kind === 'textShadow' && Array.isArray(value)) {
          value = value.map((layer) => ({ x: layer.x, y: layer.y, blur: layer.blur, color: layer.color.slice() }));
        }
      } else if (kind === 'borderStyle') {
        value = interpolateDiscreteStops(full, sampler.progress, parseValue, sampler.easeLocal, sampler.easeSegment);
      } else if (kind === 'visibility') {
        value = interpolateAnimatedVisibility(full, sampler.progress, sampler.easeLocal, sampler.easeSegment);
      } else {
        value = interpolateAnimatedStops(full, sampler.progress, parseValue, mixer, parseValue, sampler.easeLocal, sampler.easeSegment);
      }
      if (value !== null && value !== undefined) under = value;
    }
    return under;
  };

  let out = null;
  const put = (key, value, clone) => {
    if (value === null || value === undefined) return;
    if (!out) out = {};
    out[key] = clone && Array.isArray(value) ? value.slice() : value;
  };
  const opacityVal = evalProperty('opacity');
  put('opacity', opacityVal !== null && opacityVal !== undefined ? clamp01(opacityVal) : opacityVal, false);
  put('transform', evalProperty('transform'), true);
  // M699 (F10): two-pass eval — `color` first, then re-resolve color-carrying properties
  // against that animated color. An absent/non-animating `color` keeps the static color.
  const colorVal = evalProperty('color');
  put('color', colorVal, true);
  if (Array.isArray(colorVal)) {
    currentColor = { r: colorVal[0], g: colorVal[1], b: colorVal[2], a: colorVal[3] };
  }
  put('bgColor', evalProperty('bgColor'), true);
  put('borderColor', evalProperty('borderColor'), true);
  const borderWidthVal = evalProperty('borderWidth');
  if (borderWidthVal !== null && borderWidthVal !== undefined) {
    if (!out) out = {};
    out.borderWidth = Math.max(0, borderWidthVal);
    out.borderWidths = [out.borderWidth, out.borderWidth, out.borderWidth, out.borderWidth];
  }
  put('borderStyle', evalProperty('borderStyle'), false);
  const radiusVal = evalProperty('radius');
  if (radiusVal !== null && radiusVal !== undefined) {
    if (!out) out = {};
    const r = Math.max(0, radiusVal);
    out.radius = [r, r, r, r];
  }
  put('visibility', evalProperty('visibility'), false);
  put('shadowRef', evalProperty('shadow'), false);
  put('textShadowRef', evalProperty('textShadow'), false);
  return out;
}


// ---------------------------------------------------------------------------
// M699: CSS transition sampling registry (stateful across plans)
// ---------------------------------------------------------------------------

const TRANSITION_KINDS = Object.freeze([
  'opacity', 'transform', 'color', 'bgColor', 'borderColor', 'borderWidth', 'borderStyle', 'radius', 'visibility', 'shadow',
]);


// CSS property names matched per sampled paint kind (mirrors the animation sampler's coverage).
// Side longhands alias the shared single-color/scalar border model; custom properties never match.
const TRANSITION_PROPERTY_ALIASES = Object.freeze({
  opacity: Object.freeze(['opacity']),
  transform: Object.freeze(['transform']),
  color: Object.freeze(['color']),
  bgColor: Object.freeze(['background-color', 'background']),
  borderColor: Object.freeze([
    'border-color', 'border', 'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
    'border-top', 'border-right', 'border-bottom', 'border-left',
  ]),
  borderWidth: Object.freeze([
    'border-width', 'border', 'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
    'border-top', 'border-right', 'border-bottom', 'border-left',
  ]),
  borderStyle: Object.freeze([
    'border-style', 'border', 'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style',
    'border-top', 'border-right', 'border-bottom', 'border-left',
  ]),
  radius: Object.freeze(['border-radius']),
  visibility: Object.freeze(['visibility']),
  shadow: Object.freeze(['box-shadow']),
});


function cloneTransitionShadowLayers(layers) {
  if (!Array.isArray(layers)) return [];
  return layers.map((layer) => ({
    x: layer.x,
    y: layer.y,
    blur: layer.blur,
    spread: layer.spread,
    color: Array.isArray(layer.color) ? layer.color.slice() : [0, 0, 0, 0],
    inset: layer.inset === true,
  }));
}


function cloneTransitionValue(kind, value) {
  if (kind === 'shadow') return cloneTransitionShadowLayers(value);
  if (kind === 'transform' || kind === 'color' || kind === 'bgColor' || kind === 'borderColor' || kind === 'radius') {
    return Array.isArray(value) ? value.slice() : value;
  }
  return value;
}


function transitionNumberArraysEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}


function transitionShadowLayersEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (!x || !y) return false;
    if (x.x !== y.x || x.y !== y.y || x.blur !== y.blur || x.spread !== y.spread
      || (x.inset === true) !== (y.inset === true)
      || !transitionNumberArraysEqual(x.color, y.color)) return false;
  }
  return true;
}


function transitionValueEqual(kind, a, b) {
  if (kind === 'shadow') return transitionShadowLayersEqual(a, b);
  if (kind === 'transform' || kind === 'color' || kind === 'bgColor' || kind === 'borderColor' || kind === 'radius') {
    return transitionNumberArraysEqual(a, b);
  }
  return a === b;
}


// Capture the paint-relevant computed values of a normalized style. Every endpoint is a fresh
// value so registry snapshots never alias caller style objects.
export function captureTransitionComputed(style, sideTables) {
  if (!style || typeof style !== 'object') return null;
  const opacityRaw = Number(style.opacity);
  const opacity = Number.isFinite(opacityRaw) ? clamp01(opacityRaw) : 1;
  let matrix = null;
  try {
    if (style.transform !== undefined && style.transform !== null) matrix = normalizeMatrix(style.transform);
    if (!matrix) matrix = normalizeMatrix(resolveStyleTransformSide(style, sideTables));
  } catch (_transitionTransformError) {
    matrix = null;
  }
  let borderWidth = Number(style.borderWidth);
  if (!Number.isFinite(borderWidth)) {
    const widths = normalizeSides4(style.borderWidths, ZERO4);
    borderWidth = Math.max(widths[0], widths[1], widths[2], widths[3]);
  }
  borderWidth = Math.max(0, borderWidth);
  let borderStyle = BORDER_STYLE.NONE;
  if (typeof style.borderStyle === 'number' && Number.isFinite(style.borderStyle)) {
    borderStyle = style.borderStyle;
  } else if (typeof style.borderStyle === 'string') {
    const low = style.borderStyle.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(BORDER_STYLE_BY_NAME, low)) borderStyle = BORDER_STYLE_BY_NAME[low];
  } else if (borderWidth > 0) {
    borderStyle = BORDER_STYLE.SOLID;
  }
  let visibility = VISIBILITY.VISIBLE;
  if (typeof style.visibility === 'number' && Number.isFinite(style.visibility)) {
    visibility = style.visibility;
  } else if (typeof style.visibility === 'string') {
    const low = style.visibility.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(VISIBILITY_BY_NAME, low)) visibility = VISIBILITY_BY_NAME[low];
  }
  let shadowRaw = null;
  try {
    shadowRaw = resolveStyleShadowSide(style, sideTables);
  } catch (_transitionShadowError) {
    shadowRaw = null;
  }
  const shadow = shadowRaw
    ? cloneTransitionShadowLayers(normalizeBoxShadows(shadowRaw).map((layer) => ({
      x: finiteOr(layer.x, 0),
      y: finiteOr(layer.y, 0),
      blur: Math.max(0, finiteOr(layer.blur, 0)),
      spread: finiteOr(layer.spread, 0),
      color: normalizeColor4(layer.color, [0, 0, 0, 0.5]),
      inset: layer.inset === true,
    })))
    : [];
  const color = normalizeColor4(style.color, DEFAULT_COLOR) || DEFAULT_COLOR.slice();
  const bgColor = normalizeColor4(style.bgColor, [0, 0, 0, 0]) || [0, 0, 0, 0];
  const borderColor = normalizeColor4(style.borderColor, [0, 0, 0, 1]) || [0, 0, 0, 1];
  return {
    opacity,
    transform: matrix ? matrix.slice() : IDENTITY_MATRIX.slice(),
    color: color.slice(),
    bgColor: bgColor.slice(),
    borderColor: borderColor.slice(),
    borderWidth,
    borderStyle,
    radius: normalizeRadius(style.radius !== undefined ? style.radius : style.borderRadius),
    visibility,
    shadow,
  };
}


const TRANSITION_MIXERS = Object.freeze({
  opacity: (from, to, f) => clamp01(from + (to - from) * f),
  borderWidth: (from, to, f) => Math.max(0, from + (to - from) * f),
  color: mixAnimatedColors,
  bgColor: mixAnimatedColors,
  borderColor: mixAnimatedColors,
});


// Premultiplied color mixing, matrix/radius/number mixing, discrete border-style and the CSS
// visibility rule (any visible endpoint stays visible for 0 < progress < 1). Shadow layers
// share the animation sampler's transparent zero-length padding + inset-mismatch discrete flip.
function mixTransitionValue(kind, from, to, fraction) {
  const f = Number.isFinite(fraction) ? fraction : 0;
  const direct = TRANSITION_MIXERS[kind];
  if (direct) return direct(from, to, f);
  if (kind === 'transform') {
    if (!Array.isArray(from) || !Array.isArray(to)) {
      return f < 0.5 ? cloneTransitionValue(kind, from) : cloneTransitionValue(kind, to);
    }
    return mixAnimatedMatrices(from, to, f);
  }
  if (kind === 'radius') {
    const a = Array.isArray(from) && from.length >= 4 ? from : ZERO4;
    const b = Array.isArray(to) && to.length >= 4 ? to : ZERO4;
    return mixAnimatedRadius(a, b, f);
  }
  if (kind === 'borderStyle') return f < 0.5 ? from : to;
  if (kind === 'visibility') {
    if (from === VISIBILITY.VISIBLE || to === VISIBILITY.VISIBLE) return VISIBILITY.VISIBLE;
    return f < 0.5 ? from : to;
  }
  if (kind === 'shadow') {
    const a = Array.isArray(from) ? from : [];
    const b = Array.isArray(to) ? to : [];
    const mixed = mixAnimatedShadowLists(a, b, f, false);
    return mixed !== null ? mixed : mixAnimatedShadowLists(a, b, f, true);
  }
  return f < 0.5 ? from : to;
}


// Bounded easing memo for the JS oracle registry and sampler: CSS timing functions repeat
// verbatim per track/frame, so caching the evaluated finite fraction avoids re-running the
// value core adapter for identical (adapter, spec, progress) triples. Primitive numbers only
// (never aliased into results) and keyed by adapter identity so an adapter swap never serves
// stale values. Returns null when the adapter yields a non-finite value.
const TIMING_EASE_MEMO_LIMIT = 512;
const timingEaseMemoByAdapter = new WeakMap();


function evaluateTimingForProgress(timingFunction, progress) {
  const adapter = requireValueCoreAdapter('evaluateTimingFunction');
  if (typeof timingFunction !== 'string') {
    try {
      const evaluated = adapter.evaluateTimingFunction(timingFunction, progress);
      return Number.isFinite(evaluated) ? evaluated : null;
    } catch (transitionTimingError) {
      rethrowValueCoreAdapterError(transitionTimingError);
      return null;
    }
  }
  let memo = timingEaseMemoByAdapter.get(adapter);
  if (!memo) {
    memo = new Map();
    timingEaseMemoByAdapter.set(adapter, memo);
  }
  const key = `${timingFunction}\u0000${progress}`;
  const cached = memo.get(key);
  if (cached !== undefined) return cached;
  let eased = null;
  try {
    eased = adapter.evaluateTimingFunction(timingFunction, progress);
  } catch (transitionTimingError) {
    rethrowValueCoreAdapterError(transitionTimingError);
    eased = null;
  }
  if (!Number.isFinite(eased)) return null;
  if (memo.size >= TIMING_EASE_MEMO_LIMIT) memo.clear();
  memo.set(key, eased);
  return eased;
}


// Match the after-change style's transition records for one paint kind. Later matching
// records win (CSS list order); `none` and non-matching properties are skipped. Malformed
// durations/negative durations collapse to 0 (no transition -> caller cancels any track).
function findTransitionSpec(records, kind) {
  if (!Array.isArray(records) || records.length === 0) return null;
  const aliases = TRANSITION_PROPERTY_ALIASES[kind];
  if (!aliases) return null;
  let match = null;
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (!record || typeof record !== 'object') continue;
    const rawProperty = record.property === undefined || record.property === null ? 'all' : record.property;
    if (typeof rawProperty !== 'string') continue;
    const property = rawProperty.trim().toLowerCase();
    if (!property || property === 'none') continue;
    if (property !== 'all' && !aliases.includes(property)) continue;
    match = record;
  }
  if (!match) return null;
  const durationSec = Number(match.duration === undefined ? 0 : match.duration);
  const delaySec = Number(match.delay === undefined ? 0 : match.delay);
  const durationMs = Number.isFinite(durationSec) && durationSec > 0 ? durationSec * 1000 : 0;
  const delayMs = Number.isFinite(delaySec) ? delaySec * 1000 : 0;
  const timingFunction = typeof match.timingFunction === 'string' && match.timingFunction.trim()
    ? match.timingFunction.trim()
    : 'ease';
  return { durationMs, delayMs, timingFunction };
}


function sampleTransitionTrack(kind, track, nowMs) {
  const elapsed = nowMs - track.startTimeMs - track.delayMs;
  if (!(elapsed > 0)) return { value: cloneTransitionValue(kind, track.from), settled: false };
  if (elapsed >= track.durationMs) return { value: cloneTransitionValue(kind, track.to), settled: true };
  const progress = track.durationMs > 0 ? elapsed / track.durationMs : 1;
  let eased = evaluateTimingForProgress(track.timingFunction, progress);
  if (eased === null) eased = progress;
  if (kind === 'visibility') {
    // CSS visibility interpolation: exact eased 0 keeps the authored start; strictly inside
    // the segment any visible endpoint wins, else discrete flip at eased 0.5.
    if (eased === 0) return { value: track.from, settled: false };
    if (track.from === VISIBILITY.VISIBLE || track.to === VISIBILITY.VISIBLE) {
      return { value: VISIBILITY.VISIBLE, settled: false };
    }
    return { value: eased < 0.5 ? track.from : track.to, settled: false };
  }
  if (kind === 'borderStyle') return { value: eased < 0.5 ? track.from : track.to, settled: false };
  return { value: mixTransitionValue(kind, track.from, track.to, eased), settled: false };
}


export function resolveTransitionRecordsForStyle(style, structured) {
  let rawStructured = null;
  if (structured !== null && structured !== undefined) {
    if (Array.isArray(structured)) rawStructured = structured;
    else if (typeof structured === 'object') {
      if (structured.transitions !== undefined) rawStructured = structured.transitions;
      else if ('property' in structured || 'duration' in structured || 'delay' in structured || 'timingFunction' in structured) rawStructured = structured;
    }
  }
  if (rawStructured === null && style && typeof style === 'object') {
    if (style.transitions !== undefined) rawStructured = style.transitions;
    else if (style.transitionStyle && typeof style.transitionStyle === 'object' && style.transitionStyle.transitions !== undefined) {
      rawStructured = style.transitionStyle.transitions;
    } else {
      const meta = styleV2MetaOf(style);
      if (meta && meta.animationStyle && Array.isArray(meta.animationStyle.transitions) && meta.animationStyle.transitions.length > 0) {
        rawStructured = meta.animationStyle.transitions;
      }
    }
  }
  if (rawStructured !== undefined && rawStructured !== null) {
    const isArray = Array.isArray(rawStructured);
    if (isArray || typeof rawStructured === 'object') {
      const len = isArray ? rawStructured.length : 1;
      const out = new Array(len);
      let valid = true;
      for (let i = 0; i < len; i += 1) {
        const item = isArray ? rawStructured[i] : rawStructured;
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          valid = false;
          break;
        }
        out[i] = copyRecordOwnProperties(item);
      }
      if (valid) return out;
    }
  }
  if (!style || typeof style.transition !== 'string' || !style.transition.trim()) return null;
  let parsed = null;
  try {
    parsed = parseTransShorthandViaKernel(style.transition);
  } catch (transitionParseError) {
    if (transitionParseError instanceof ValueCoreAdapterError) throw transitionParseError;
    parsed = null;
  }
  if (parsed === null) return null;
  if (!Array.isArray(parsed)) {
    return parsed && typeof parsed === 'object' ? [copyRecordOwnProperties(parsed)] : [];
  }
  const list = parsed;
  const len = list.length;
  const out = [];
  for (let i = 0; i < len; i += 1) {
    const record = list[i];
    if (record && typeof record === 'object') out.push(copyRecordOwnProperties(record));
  }
  return out;
}


export function applyTransitionStyleOverrides(baseStyle, overrides) {
  if (!overrides || typeof overrides !== 'object') return baseStyle;
  if (Object.keys(overrides).length === 0) return baseStyle;
  const out = copyStyleV2Meta(baseStyle, { ...baseStyle });
  if (overrides.opacity !== undefined) out.opacity = overrides.opacity;
  if (overrides.transform !== undefined) {
    out.transform = overrides.transform.slice();
    out.transformRef = null;
  }
  if (overrides.color !== undefined) out.color = overrides.color.slice();
  if (overrides.bgColor !== undefined) out.bgColor = overrides.bgColor.slice();
  if (overrides.borderColor !== undefined) out.borderColor = overrides.borderColor.slice();
  if (overrides.borderWidth !== undefined) {
    out.borderWidth = overrides.borderWidth;
    out.borderWidths = [overrides.borderWidth, overrides.borderWidth, overrides.borderWidth, overrides.borderWidth];
  }
  if (overrides.borderStyle !== undefined) out.borderStyle = overrides.borderStyle;
  if (overrides.radius !== undefined) out.radius = overrides.radius.slice();
  if (overrides.visibility !== undefined) {
    out.visibility = overrides.visibility;
    out.visibilityExplicit = true;
  }
  if (overrides.shadow !== undefined) {
    out.shadowRef = overrides.shadow.map((layer) => ({ ...layer, color: layer.color.slice() }));
  }
  return out;
}


/**
 * Create a stateful CSS transition registry for `buildRenderPlan({ transitionRegistry, transitionTimeMs })`.
 * Test-only JS oracle implementation (behaviour parity reference for the Rust
 * `audit-anim-kernel`); production code routes through the unified core adapter via
 * `createTransitionRegistry(options)` below.
 * Per element/pseudo entry (keyed by node object identity + pseudo string) it keeps the last
 * observed computed values and active interpolation tracks (`from`, `to`, `startTimeMs`,
 * `durationMs`, `delayMs`, `timingFunction`). `advance({ node, pseudo, computed, transitionRecords,
 * timeMs, startMs })` is called once per visit by the plan builder: the first visit adopts the
 * baseline snapshot and paints computed values verbatim; later visits diff computed values,
 * start tracks matched by the after-change style's transitions (`parseTransitionShorthand` or
 * structured records), retarget interrupted tracks from their exact interpolated value at the
 * interruption instant, sample running tracks, and drop settled ones so settled plans stay
 * byte-identical to the static path. Call `pruneUnvisited(seen)` with the nodes visited in a
 * plan (Set/Map/array/iterable), or `clear()` to reset, to bound memory across DOM changes.
 */
export function createTransitionRegistryOracle() {
  const entries = new Map();

  function advance(input = {}) {
    const empty = {
      overrides: null, runningCount: 0, trackCount: 0, startedCount: 0, retargetedCount: 0, settledCount: 0,
    };
    const node = input && typeof input === 'object' ? input.node : null;
    const computed = input && input.computed && typeof input.computed === 'object' ? input.computed : null;
    const timeMs = Number(input ? input.timeMs : NaN);
    if (!node || typeof node !== 'object' || !computed || !Number.isFinite(timeMs)) return empty;
    const origin = Number.isFinite(Number(input.startMs)) ? Number(input.startMs) : 0;
    const nowMs = timeMs - origin;
    const pseudoKey = typeof input.pseudo === 'string' && input.pseudo.length > 0 ? input.pseudo : '';
    const records = Array.isArray(input.transitionRecords) ? input.transitionRecords : null;
    let byPseudo = entries.get(node);
    if (!byPseudo) {
      byPseudo = new Map();
      entries.set(node, byPseudo);
    }
    const entry = byPseudo.get(pseudoKey);
    if (!entry) {
      const snapshot = {};
      for (const kind of TRANSITION_KINDS) snapshot[kind] = cloneTransitionValue(kind, computed[kind]);
      byPseudo.set(pseudoKey, { computed: snapshot, tracks: new Map() });
      return empty;
    }
    const stats = {
      overrides: null, runningCount: 0, trackCount: 0, startedCount: 0, retargetedCount: 0, settledCount: 0,
    };
    // Settle tracks whose duration already elapsed; keep active track values at `nowMs` so an
    // interruption can retarget from the exact interpolated value.
    let activeValues = null;
    if (entry.tracks.size > 0) {
      activeValues = new Map();
      for (const [kind, track] of entry.tracks) {
        const sampled = sampleTransitionTrack(kind, track, nowMs);
        if (sampled.settled) {
          entry.tracks.delete(kind);
          stats.settledCount += 1;
          continue;
        }
        activeValues.set(kind, sampled.value);
      }
    }
    const previous = entry.computed;
    for (const kind of TRANSITION_KINDS) {
      const before = previous[kind];
      const after = computed[kind];
      if (transitionValueEqual(kind, before, after)) continue;
      const spec = findTransitionSpec(records, kind);
      const activeTrack = entry.tracks.get(kind);
      if (spec && spec.durationMs > 0) {
        let from;
        if (activeTrack) {
          from = cloneTransitionValue(kind, activeValues && activeValues.has(kind)
            ? activeValues.get(kind)
            : sampleTransitionTrack(kind, activeTrack, nowMs).value);
          stats.retargetedCount += 1;
        } else {
          from = cloneTransitionValue(kind, before);
          stats.startedCount += 1;
        }
        entry.tracks.set(kind, {
          property: kind,
          from,
          to: cloneTransitionValue(kind, after),
          startTimeMs: nowMs,
          durationMs: spec.durationMs,
          delayMs: spec.delayMs,
          timingFunction: spec.timingFunction,
        });
      } else {
        if (activeTrack) stats.settledCount += 1;
        entry.tracks.delete(kind);
      }
      previous[kind] = cloneTransitionValue(kind, after);
    }
    let overrides = null;
    for (const [kind, track] of entry.tracks) {
      const sampled = sampleTransitionTrack(kind, track, nowMs);
      if (sampled.settled) {
        entry.tracks.delete(kind);
        stats.settledCount += 1;
        continue;
      }
      if (!overrides) overrides = {};
      overrides[kind] = sampled.value;
    }
    stats.trackCount = entry.tracks.size;
    stats.runningCount = entry.tracks.size > 0 ? 1 : 0;
    stats.overrides = overrides;
    return stats;
  }

  function inspect(node, pseudo) {
    if (!node || typeof node !== 'object') return null;
    const byPseudo = entries.get(node);
    if (!byPseudo) return null;
    const pseudoKey = typeof pseudo === 'string' && pseudo.length > 0 ? pseudo : '';
    const entry = byPseudo.get(pseudoKey);
    if (!entry) return null;
    const computed = {};
    for (const kind of TRANSITION_KINDS) computed[kind] = cloneTransitionValue(kind, entry.computed[kind]);
    const tracks = [];
    for (const kind of TRANSITION_KINDS) {
      const track = entry.tracks.get(kind);
      if (!track) continue;
      tracks.push({
        property: kind,
        from: cloneTransitionValue(kind, track.from),
        to: cloneTransitionValue(kind, track.to),
        startTimeMs: track.startTimeMs,
        durationMs: track.durationMs,
        delayMs: track.delayMs,
        timingFunction: track.timingFunction,
      });
    }
    return { computed, tracks };
  }

  function pruneUnvisited(seen) {
    let seenSet = null;
    if (seen instanceof Set) seenSet = seen;
    else if (seen instanceof Map) seenSet = new Set(seen.keys());
    else if (Array.isArray(seen)) seenSet = new Set(seen);
    else if (seen && typeof seen[Symbol.iterator] === 'function') {
      try {
        seenSet = new Set(seen);
      } catch (_seenError) {
        return 0;
      }
    }
    if (!seenSet) return 0;
    let removed = 0;
    for (const [node, byPseudo] of entries) {
      if (seenSet.has(node)) continue;
      removed += byPseudo.size;
      entries.delete(node);
    }
    return removed;
  }

  function clear() {
    entries.clear();
  }

  return {
    advance,
    inspect,
    pruneUnvisited,
    clear,
    get size() {
      let count = 0;
      for (const byPseudo of entries.values()) count += byPseudo.size;
      return count;
    },
  };
}


/**
 * Production CSS transition registry backed by the unified core animation
 * kernel (`air_anim_*`, CAP_ANIM 0x400) through `anim-kernel-adapter.mjs`.
 * Re-exported for production modules (`air-assembly`); the pure-JS registry
 * above is the test oracle (`createTransitionRegistryOracle`). Options are
 * forwarded to `createAnimTransitionRegistry`; `advance()` resolves the core
 * from `options`/`input.animKernelAdapter`/`resolveAdapter` and fails closed
 * with `ANIM_KERNEL_ADAPTER_CORE_REQUIRED` when no CAP_ANIM core is bound.
 */
export function createTransitionRegistry(options = {}) {
  return createAnimTransitionRegistry(options);
}


// ---------------------------------------------------------------------------
// Animation kernel adapter wiring (core ABI v2 `air_anim_*`, CAP_ANIM 0x400).
// Production animation/transition sampling runs through the unified core via
// `anim-kernel-adapter.mjs`; the pure-JS `sampleAnimatedStyle` and
// `createTransitionRegistryOracle` implementations are kept only as the test
// oracle (parity tests import them from test files). No JS fallback: absent an
// injected core, production sampling is inactive (static plans); an explicitly
// injected core lacking CAP_ANIM fails closed with a typed
// `AnimKernelAdapterError`.
// ---------------------------------------------------------------------------

export let defaultAnimKernelAdapter = null;


export function normalizeAnimKernelSourceValue(value) {
  if (value === undefined || value === null) return null;
  if (isAnimKernelAdapter(value)) return value;
  return resolveAnimKernelAdapter(value);
}


/**
 * Configure the module-level default animation kernel adapter used by
 * `buildRenderPlan` when the plan input carries no explicit `animKernel` /
 * `animKernelAdapter` / `animCore` / `unifiedCore` source. Accepts an adapter
 * from `createAnimKernelAdapter`, a unified-core binding `{ exports, memory,
 * capabilities }`, a bootstrap result, exports+memory, or wasm bytes; `null`
 * clears it. Validation is fail-closed (CAP_ANIM required).
 */
export function setAnimKernelAdapter(value) {
  if (value === null || value === undefined) {
    defaultAnimKernelAdapter = null;
    return null;
  }
  defaultAnimKernelAdapter = normalizeAnimKernelSourceValue(value);
  return defaultAnimKernelAdapter;
}


/** Current module-level default animation kernel adapter (or null). */
export function getAnimKernelAdapter() {
  return defaultAnimKernelAdapter;
}

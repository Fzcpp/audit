/**
 * Layout feedback provider for the boot VirtualDocument.
 *
 * air-input hit testing and VElement clientWidth/clientHeight/client rects read geometry
 * through `doc._layoutProvider` (and nodes' `_layoutRect()`). Boot attaches a provider that
 * returns AIR1 runtime layout boxes:
 *
 * - The AIR1 runtime computes layout over the assembly's own VirtualDocument each frame.
 *   When the assembly runtime exposes `getLayoutBox(node)` / `layoutBoxes()` (M547), box
 *   lookups prefer that runtime query through the doc-sync node pairing (`options.resolveNode`);
 *   otherwise `attachAssembly` wraps `assembly.layoutEngine.layoutTree` and captures the
 *   returned `{ nodes: Map<node, box> }` snapshot into a WeakMap keyed by node (the fallback
 *   when the runtime query is unavailable or throws).
 * - `options.resolveNode(liveNode)` (optionally supplied by boot's document synchronizer)
 *   maps boot document nodes to their live assembly counterparts; when absent, the module
 *   falls back to pairing `bootDoc` -> `assemblyDoc` structurally (`pairDocuments`).
 * - Every capture replaces the previous box snapshot so nodes omitted from a later layout
 *   pass (for example `display: none` subtrees) never keep stale geometry.
 * - `invalidateBoxes()` clears the snapshot (boot calls it on host resize before the
 *   synchronous layout refresh, so no stale pre-resize rectangles survive).
 * - Until a layout snapshot exists (or for script-created nodes outside the serialized
 *   assembly HTML), the provider falls back to an injected `fallback(node)` layout function
 *   and finally to a viewport-sized rect for the root elements (documentElement/body).
 * - `attachAssembly` also forwards the resolver-backed side-channel layout
 *   hooks (`getAspectRatio` / `getVerticalAlign` / `getFlexStyle` /
 *   `getAlignSelf` / `getAlignContent` / `getFlexOrder` / `getTableStyle` /
 *   `getTableSpan`, M926) into every direct `layoutTree` call it captures:
 *   boot's initial layout pass drives the raw engine with only
 *   `getStyleRecord`/`measureTextRun`, so without this forwarding the
 *   no-slot properties (`aspect-ratio`, `vertical-align`, flex
 *   align/order, table style/span) would be silently dropped on that path
 *   even though the assembly wrapper forwards them on frame renders.
 *   Explicit per-call hooks always win; the resolver hooks are read from
 *   `assembly.layoutHooks` when present, otherwise rebuilt from
 *   `assembly.styleResolver` via the layout-options adapter.
 *
 * Pure JS, no host globals, no Node imports.
 */

import { createResolverLayoutHooks } from '../air-assembly/layout-options.mjs';

// M926: side-channel layoutOption hooks that carry computed values with no
// StyleRecord slot. The assembly wrapper injects these per frame render;
// boot's direct engine pass (runInitialLayout) supplies only
// getStyleRecord/measureTextRun, so the capturing wrapper below forwards
// them here as well. Explicit per-call hooks always win.
const SIDE_CHANNEL_HOOKS = [
  'getAspectRatio',
  'getVerticalAlign',
  'getFlexStyle',
  'getAlignSelf',
  'getAlignContent',
  'getFlexOrder',
  'getTableStyle',
  'getTableSpan',
];

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resolveSideChannelHooks(assembly) {
  if (!assembly || typeof assembly !== 'object') return null;
  try {
    const supplied = assembly.layoutHooks;
    if (isPlainRecord(supplied)) {
      const present = SIDE_CHANNEL_HOOKS.some((name) => typeof supplied[name] === 'function');
      if (present) return supplied;
    }
  } catch {
    // Fall through to rebuilding from the resolver below.
  }
  try {
    const resolver = assembly.styleResolver;
    if (resolver && typeof resolver === 'object') {
      const hooks = createResolverLayoutHooks(resolver, {});
      if (SIDE_CHANNEL_HOOKS.some((name) => typeof hooks[name] === 'function')) return hooks;
    }
  } catch {
    // Hook resolution must never break layout capture.
  }
  return null;
}

function withSideChannelHooks(ctx, hooks) {
  if (!hooks || !isPlainRecord(ctx)) return ctx;
  let out = null;
  for (const name of SIDE_CHANNEL_HOOKS) {
    if (typeof hooks[name] !== 'function') continue;
    if (typeof ctx[name] === 'function') continue;
    if (!out) out = { ...ctx };
    const hook = hooks[name];
    // Resolver hooks accept (node, viewport); engine hooks take (node).
    // Bind the call viewport when the context carries one, mirroring
    // buildLayoutCallContext in layout-options.mjs.
    const viewport = out.viewport;
    out[name] = viewport !== undefined
      ? (node) => hook(node, viewport)
      : (node) => hook(node);
  }
  return out || ctx;
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function tagOf(node) {
  if (!node || typeof node !== 'object') return '';
  if (typeof node._tagLower === 'string' && node._tagLower) return node._tagLower.toLowerCase();
  return String(node.tagName || node.nodeName || '').toLowerCase();
}

/**
 * Normalize a raw layout box / DOMRect-like / array rect into
 * `{ x, y, width, height, left, top, right, bottom, clipRect }` (logical CSS px).
 * Returns null for invalid/negative dimensions.
 */
export function normalizeRectOutput(raw) {
  if (!raw || typeof raw !== 'object') return null;
  let x = null; let y = null; let width = null; let height = null;
  if (Array.isArray(raw)) {
    if (raw.length < 4) return null;
    x = finite(raw[0]);
    y = finite(raw[1]);
    width = finite(raw[2]);
    height = finite(raw[3]);
  } else {
    const left = finite(raw.left);
    const top = finite(raw.top);
    const right = finite(raw.right);
    const bottom = finite(raw.bottom);
    const rawX = finite(raw.x);
    const rawY = finite(raw.y);
    const rawW = finite(raw.width) !== null ? finite(raw.width) : finite(raw.w);
    const rawH = finite(raw.height) !== null ? finite(raw.height) : finite(raw.h);
    width = rawW !== null ? rawW : (left !== null && right !== null ? right - left : null);
    height = rawH !== null ? rawH : (top !== null && bottom !== null ? bottom - top : null);
    x = left !== null ? left : (rawX !== null ? rawX : (right !== null && width !== null ? right - width : null));
    y = top !== null ? top : (rawY !== null ? rawY : (bottom !== null && height !== null ? bottom - height : null));
  }
  if (x === null || y === null || width === null || height === null) return null;
  if (width < 0 || height < 0) return null;
  const out = {
    x,
    y,
    width,
    height,
    left: x,
    top: y,
    right: x + width,
    bottom: y + height,
    clipRect: null,
  };
  if (!Array.isArray(raw)) {
    const clipRaw = raw.clipRect !== undefined && raw.clipRect !== null
      ? raw.clipRect
      : (raw.clip !== undefined && raw.clip !== null ? raw.clip : null);
    if (clipRaw !== null) {
      const clip = normalizeRectOutput(clipRaw);
      if (clip) out.clipRect = { x: clip.x, y: clip.y, width: clip.width, height: clip.height };
    }
  }
  return out;
}

function copyRect(rect) {
  if (!rect) return null;
  const out = {
    x: rect.x,
    y: rect.y,
    width: rect.width,
    height: rect.height,
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    clipRect: rect.clipRect ? { ...rect.clipRect } : null,
  };
  return out;
}

function rectsFromProviderResult(result) {
  if (result === null || result === undefined) return null;
  if (Array.isArray(result)) {
    return result.length > 0 ? normalizeRectOutput(result[0]) : null;
  }
  if (typeof result === 'object') {
    if (Array.isArray(result.clientRects) || Array.isArray(result.rects)) {
      const list = result.clientRects || result.rects;
      return list.length > 0 ? normalizeRectOutput(list[0]) : null;
    }
    return normalizeRectOutput(result);
  }
  return null;
}

function callFallback(fallback, node, doc) {
  if (!fallback) return null;
  try {
    if (typeof fallback === 'function') {
      return rectsFromProviderResult(fallback(node, doc));
    }
    if (typeof fallback === 'object') {
      for (const method of ['getRect', 'query', 'getBoundingClientRect']) {
        if (typeof fallback[method] === 'function') {
          return rectsFromProviderResult(fallback[method].call(fallback, node));
        }
      }
      for (const method of ['getClientRects', 'clientRects', 'getRects', 'rects']) {
        if (typeof fallback[method] === 'function') {
          const list = fallback[method].call(fallback, node);
          if (Array.isArray(list) && list.length > 0) return normalizeRectOutput(list[0]);
          return null;
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

function pairDocuments(bootDoc, assemblyDoc, pairs) {
  if (!bootDoc || !assemblyDoc || bootDoc === assemblyDoc) return 0;
  let paired = 0;
  function pairNodes(bootNode, assemblyNode) {
    if (!bootNode || !assemblyNode) return;
    pairs.set(bootNode, assemblyNode);
    paired += 1;
    const bootKids = bootNode.childNodes || [];
    const assemblyKids = assemblyNode.childNodes || [];
    let j = 0;
    for (let i = 0; i < bootKids.length; i += 1) {
      const a = bootKids[i];
      if (!a || a.nodeType !== 1) continue;
      while (j < assemblyKids.length && assemblyKids[j].nodeType !== 1) j += 1;
      const b = assemblyKids[j];
      if (b && tagOf(b) === tagOf(a)) {
        pairNodes(a, b);
        j += 1;
      }
    }
  }
  pairNodes(bootDoc.documentElement, assemblyDoc.documentElement);
  return paired;
}

function iterableLayoutMap(result) {
  if (!result || typeof result !== 'object') return null;
  if (result instanceof Map) return result;
  if (result.nodes instanceof Map) return result.nodes;
  if (result.boxes instanceof Map) return result.boxes;
  if (result.layouts instanceof Map) return result.layouts;
  return null;
}

/**
 * Create the boot layout feedback manager.
 * @param {{ doc: object, getViewport: () => {width:number,height:number,dpr?:number}, fallback?: any }} options
 */
export function createLayoutFeedback(options = {}) {
  const doc = options.doc || null;
  const getViewport = typeof options.getViewport === 'function'
    ? options.getViewport
    : () => ({ width: 800, height: 600, dpr: 1 });
  const fallback = options.fallback !== undefined && options.fallback !== null ? options.fallback : null;
  const resolveNode = typeof options.resolveNode === 'function' ? options.resolveNode : null;
  const getPairedCount = typeof options.getPairedCount === 'function' ? options.getPairedCount : null;

  let boxes = new WeakMap();
  const pairs = new WeakMap();
  const previousProvider = doc ? doc._layoutProvider : null;
  let attached = false;
  let engineBinding = null;
  let runtimeBinding = null;
  let runtimeBoxesCache = null;
  let pairedCount = 0;
  const stats = { captures: 0, boxes: 0, providerCalls: 0, hits: 0, runtimeHits: 0, runtimeQueries: 0, fallbackHits: 0, rootFallback: 0, misses: 0 };

  function captureLayoutResult(result) {
    runtimeBoxesCache = null;
    const nextBoxes = new WeakMap();
    let map = iterableLayoutMap(result);
    let count = 0;
    if (map) {
      for (const [node, raw] of map.entries()) {
        if (!node || typeof node !== 'object') continue;
        const rect = normalizeRectOutput(raw);
        if (!rect) continue;
        nextBoxes.set(node, rect);
        count += 1;
      }
    } else if (Array.isArray(result)) {
      for (const entry of result) {
        if (!entry || typeof entry !== 'object') continue;
        const node = entry.node || entry.element || null;
        const raw = entry.box || entry.rect || entry;
        if (!node || typeof node !== 'object') continue;
        const rect = normalizeRectOutput(raw);
        if (!rect) continue;
        nextBoxes.set(node, rect);
        count += 1;
      }
    }
    boxes = nextBoxes;
    stats.captures += 1;
    stats.boxes += count;
    return count;
  }

  function invalidateBoxes() {
    boxes = new WeakMap();
    runtimeBoxesCache = null;
    return true;
  }

  function rootFallback(node) {
    if (!doc) return null;
    if (node === doc || node === doc.documentElement || node === doc.body) {
      const vp = getViewport();
      const width = vp && Number.isFinite(vp.width) && vp.width > 0 ? vp.width : 0;
      const height = vp && Number.isFinite(vp.height) && vp.height > 0 ? vp.height : 0;
      stats.rootFallback += 1;
      return {
        x: 0, y: 0, width, height, left: 0, top: 0, right: width, bottom: height, clipRect: null,
      };
    }
    return null;
  }

  function queryRuntimeBox(target) {
    if (!runtimeBinding || !target || typeof target !== 'object') return { available: false, rect: null };
    if (runtimeBinding.getLayoutBox) {
      try {
        return { available: true, rect: normalizeRectOutput(runtimeBinding.getLayoutBox(target)) };
      } catch {
        return { available: false, rect: null };
      }
    }
    if (runtimeBinding.layoutBoxes) {
      try {
        if (runtimeBoxesCache === null) runtimeBoxesCache = runtimeBinding.layoutBoxes();
        const map = runtimeBoxesCache;
        if (!map || typeof map.get !== 'function') return { available: false, rect: null };
        return { available: true, rect: normalizeRectOutput(map.get(target)) };
      } catch {
        runtimeBoxesCache = null;
        return { available: false, rect: null };
      }
    }
    return { available: false, rect: null };
  }

  function getRect(node) {
    stats.providerCalls += 1;
    if (!node || typeof node !== 'object') return null;
    let target = node;
    if (resolveNode) {
      let resolved = null;
      try {
        resolved = resolveNode(node);
      } catch {
        resolved = null;
      }
      if (resolved && typeof resolved === 'object') target = resolved;
    } else if (pairs.has(node)) {
      target = pairs.get(node);
    }
    const captured = boxes.get(target);
    if (runtimeBinding) {
      const queried = queryRuntimeBox(target);
      if (queried.available) {
        stats.runtimeQueries += 1;
        if (queried.rect) {
          stats.hits += 1;
          stats.runtimeHits += 1;
          const rect = copyRect(queried.rect);
          if (!rect.clipRect && captured && captured.clipRect) {
            rect.clipRect = { ...captured.clipRect };
          }
          return rect;
        }
      }
    }
    if (captured) {
      stats.hits += 1;
      return copyRect(captured);
    }
    const fb = callFallback(fallback, node, doc);
    if (fb) {
      stats.fallbackHits += 1;
      return copyRect(fb);
    }
    const root = rootFallback(node);
    if (root) return root;
    stats.misses += 1;
    return null;
  }

  function provider(node) {
    return getRect(node);
  }

  function attach() {
    if (attached || !doc) return false;
    doc._layoutProvider = provider;
    attached = true;
    return true;
  }

  function attachAssembly(assembly) {
    if (!assembly || typeof assembly !== 'object') return 0;
    if (!resolveNode && assembly.doc && doc && assembly.doc !== doc) {
      pairedCount = pairDocuments(doc, assembly.doc, pairs);
    }
    const runtime = assembly.runtime;
    if (runtime && typeof runtime === 'object'
      && (typeof runtime.getLayoutBox === 'function' || typeof runtime.layoutBoxes === 'function')) {
      runtimeBinding = {
        getLayoutBox: typeof runtime.getLayoutBox === 'function' ? (node) => runtime.getLayoutBox(node) : null,
        layoutBoxes: typeof runtime.layoutBoxes === 'function' ? () => runtime.layoutBoxes() : null,
      };
    } else {
      runtimeBinding = null;
    }
    runtimeBoxesCache = null;
    const engine = assembly.layoutEngine;
    const sideChannelHooks = resolveSideChannelHooks(assembly);
    if (!engineBinding && engine && typeof engine.layoutTree === 'function') {
      const original = engine.layoutTree;
      const wrapped = function layoutTreeCapturing(rootNode, ctx) {
        let effectiveCtx = ctx;
        try {
          effectiveCtx = withSideChannelHooks(ctx, sideChannelHooks);
        } catch {
          effectiveCtx = ctx;
        }
        const result = original.call(engine, rootNode, effectiveCtx);
        try {
          captureLayoutResult(result);
        } catch {
          // Capture failures never break layout.
        }
        return result;
      };
      try {
        engine.layoutTree = wrapped;
        engineBinding = { engine, original, wrapped };
      } catch {
        engineBinding = null;
      }
    }
    return pairedCount;
  }

  function detach() {
    runtimeBinding = null;
    runtimeBoxesCache = null;
    if (engineBinding) {
      try {
        if (engineBinding.engine.layoutTree === engineBinding.wrapped) {
          engineBinding.engine.layoutTree = engineBinding.original;
        }
      } catch {
        // Best-effort restore.
      }
      engineBinding = null;
    }
    if (attached && doc) {
      if (doc._layoutProvider === provider) {
        doc._layoutProvider = previousProvider === undefined ? null : previousProvider;
      }
      attached = false;
    }
  }

  return {
    provider,
    getRect,
    captureLayoutResult,
    invalidateBoxes,
    attach,
    attachAssembly,
    detach,
    isAttached: () => attached,
    getStats() {
      let effectivePaired = pairedCount;
      if (getPairedCount) {
        try {
          const reported = getPairedCount();
          if (typeof reported === 'number' && Number.isFinite(reported)) effectivePaired = reported;
        } catch {
          // Keep the structural pairing fallback count.
        }
      }
      return { ...stats, attached, pairedNodes: effectivePaired, runtimeQuery: runtimeBinding !== null };
    },
  };
}

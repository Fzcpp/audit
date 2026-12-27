/**
 * Canvas2D present ordering helper for air-web-boot (M558).
 *
 * The AIR1 render plan paints the page in DOM paint order: root (`html` / `body`) background
 * layers first, then descendant content. In a real page the game `<canvas>` child paints
 * after the root element backgrounds and before the remaining DOM UI. The canvas2d presenter
 * draws the game canvas texture as a separate full-viewport quad, so presenting it before the
 * whole UI plan paints the opaque `body` background over the game texture (hiding the game).
 *
 * This module splits a runtime draw view at the root-element prefix so the boot layer can
 * draw: (1) root `html`/`body` items -> (2) present the game texture -> (3) remaining UI
 * items. When the whole visible plan is the root prefix (no remaining UI items), the split
 * still applies with `prefix === total`: the root background paints before present and the
 * empty suffix is skipped. Only a plan with no leading root items returns null (present runs
 * before the full plan). It is pure data slicing over the renderer draw input contract
 * (`plan.items`, `plan.instances` Float32Array of `INSTANCE_STRIDE_FLOATS` per item,
 * `plan.count`).
 */

import { INSTANCE_STRIDE_FLOATS } from '../air-contracts/instance-layout.mjs';

export { INSTANCE_STRIDE_FLOATS };

function nodeIdOf(node) {
  if (!node || typeof node !== 'object') return -1;
  if (Number.isInteger(node.nodeId) && node.nodeId >= 0) return node.nodeId;
  if (Number.isInteger(node.id) && node.id >= 0) return node.id;
  return -1;
}

/**
 * Collect the assembly document's root element node ids (`documentElement` and `body`) that
 * render-plan items reference through `nodeId`.
 */
export function collectRootNodeIds(doc) {
  const ids = new Set();
  if (!doc || typeof doc !== 'object') return ids;
  for (const node of [doc.documentElement, doc.body]) {
    const id = nodeIdOf(node);
    if (id >= 0) ids.add(id);
  }
  return ids;
}

/**
 * Count the leading render-plan items emitted for root elements (`html` / `body`) themselves.
 * Root backgrounds paint first in `buildRenderPlan`; the first item belonging to another
 * node or a text node child ends the prefix. Root `::before` items belong to the prefix:
 * `::before` is the origin's first generated child and paints below the `<canvas>` child
 * (M683 R2). Root `::after` items (the origin's last generated child, above `<canvas>`) or
 * any other root pseudo end the prefix so they stay above the presented game texture.
 */
export function rootBackgroundPrefixCount(items, rootIds) {
  if (!Array.isArray(items) || items.length === 0) return 0;
  if (!rootIds || typeof rootIds.has !== 'function' || rootIds.size === 0) return 0;
  let count = 0;
  while (count < items.length) {
    const item = items[count];
    if (!item || typeof item !== 'object' || !rootIds.has(item.nodeId)) break;
    if (item.pseudo !== undefined && item.pseudo !== null && item.pseudo !== '::before') break;
    count += 1;
  }
  return count;
}

/**
 * Count the leading full-viewport paint layers that belong *below* the
 * present/drain insert, past the root prefix (M840). The legacy prefix
 * stops at the first non-root node, but the live boxhead plan leads with
 * [body bg][opaque bg][gradient a=0][gradient a=0][veil a=0.85]
 * [veil a=0.96][glyph]...: the opaque background propagation and the
 * zero-alpha gradients paint immediately after the root backgrounds. The
 * game canvas is body's first child in the real page, so root-propagation
 * backgrounds paint below it while later siblings (the `#scr-title` veil)
 * composite over it. Extension therefore sweeps consecutive full-viewport
 * paint layers whose effective alpha is opaque (>= 1) or a no-op (<= 0) —
 * those are below-canvas paints — and stops at the first translucent
 * (0 < alpha < 1) full-viewport layer: the veil. The drain then lands
 * before the veil, so the veil blends over the stage exactly as in the
 * browser (darkening the left, transparent on the right where the cast
 * stands). Items without rect/alpha hints are never swept, so synthetic
 * stub plans keep the legacy split.
 */
export function fullViewportVeilCount(items, rootIds, instances) {
  if (!Array.isArray(items) || items.length === 0) return 0;
  const start = rootBackgroundPrefixCount(items, rootIds);
  if (start <= 0 || start >= items.length) return 0;
  const viewport = viewportRectOf(items[0]);
  if (!viewport) return 0;
  let count = start;
  while (count < items.length) {
    if (!isBelowCanvasFullViewportItem(items[count], instances, count, viewport)) break;
    count += 1;
  }
  return count - start;
}

function viewportRectOf(item) {
  if (!item || typeof item !== 'object' || !Array.isArray(item.rect) || item.rect.length < 4) return null;
  const [x, y, w, h] = item.rect;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return null;
  if (w <= 0 || h <= 0) return null;
  return [x, y, w, h];
}

// M864: packed aClipRect slot (offset 32..35); `w < 0` means unclipped
// (air-runtime NO_CLIP = [0,0,-1,0], air-contracts instance-layout). The
// real packer always writes the slot, so a *zero-filled* slot ([0,0,0,0])
// is indistinguishable from "never packed" only for synthetic stub plans
// whose instances buffer was allocated but not clip-packed — those keep the
// M840 rect-only sweep. A packed clip counts as a scissor constraint only
// when its area is non-empty (w>0 and h>0); the [0,0,-1,0] sentinel, a
// zero-area rect, and unwritten slots never stop the sweep. A non-empty
// packed clip strictly smaller than the viewport scissors the paint to
// that sub-rect (_applyBatchScissor), so the item is not a full-viewport
// paint even when its unclipped rect covers the viewport.
const CLIP_X_OFFSET = 32;

function packedClipRect(instances, index) {
  if (!instances || !Number.isInteger(index) || index < 0) return null;
  const base = index * INSTANCE_STRIDE_FLOATS;
  if (base + CLIP_X_OFFSET + 3 >= instances.length) return null;
  const rect = [
    Number(instances[base + CLIP_X_OFFSET]),
    Number(instances[base + CLIP_X_OFFSET + 1]),
    Number(instances[base + CLIP_X_OFFSET + 2]),
    Number(instances[base + CLIP_X_OFFSET + 3]),
  ];
  if (!rect.every(Number.isFinite)) return null;
  // Only an area-bearing clip constrains the paint; [0,0,-1,0] (unclipped)
  // and [0,0,0,0] (unwritten) both leave the item unclipped.
  return rect[2] > 0 && rect[3] > 0 ? rect : null;
}

function itemClipRect(item, instances, index) {
  const packed = packedClipRect(instances, index);
  if (packed) return packed;
  if (item && Array.isArray(item.clipRect) && item.clipRect.length >= 4) {
    const rect = [0, 1, 2, 3].map((i) => Number(item.clipRect[i]));
    if (rect.every(Number.isFinite) && rect[2] > 0 && rect[3] > 0) return rect;
  }
  return null;
}

// Effective paint alpha of a plan item: the packed instance color alpha
// (aColor.w at INSTANCE_STRIDE offset 16+3) when instances are available,
// else the item's own opacity / color hint. Returns 1 (opaque) when no
// hint exists, so unkitted items are never swept under the insert.
function itemAlpha(item, instances, index) {
  if (instances && Number.isInteger(index) && index >= 0) {
    const base = index * INSTANCE_STRIDE_FLOATS;
    if (base + 19 < instances.length) {
      const a = Number(instances[base + 19]);
      if (Number.isFinite(a)) return a;
    }
  }
  if (typeof item.opacity === 'number' && Number.isFinite(item.opacity)) {
    const colorA = Array.isArray(item.color) && typeof item.color[3] === 'number' && Number.isFinite(item.color[3])
      ? item.color[3] : 1;
    return item.opacity * colorA;
  }
  if (Array.isArray(item.color) && typeof item.color[3] === 'number' && Number.isFinite(item.color[3])) {
    return item.color[3];
  }
  if (typeof item.alpha === 'number' && Number.isFinite(item.alpha)) return item.alpha;
  return 1;
}

function isBelowCanvasFullViewportItem(item, instances, index, viewport) {
  if (!item || typeof item !== 'object') return false;
  // Only paint layers can sit below the stage; glyph/text/border items never do.
  if (item.role !== undefined && item.role !== null
    && item.role !== 'background' && item.role !== 'gradient'
    && item.role !== 'background-image') return false;
  if (item.pseudo !== undefined && item.pseudo !== null && item.pseudo !== '::before') return false;
  const [x, y, w, h] = viewportRectOf(item) || [NaN, NaN, NaN, NaN];
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return false;
  if (x !== viewport[0] || y !== viewport[1] || w < viewport[2] || h < viewport[3]) return false;
  // M864: a scissored paint only covers its (possibly sub-viewport) clip
  // rect; sweeping it below the insert would paint that sub-rect under the
  // game pass and let the stage show through the clipped remainder.
  const clip = itemClipRect(item, instances, index);
  if (clip && (clip[0] !== viewport[0] || clip[1] !== viewport[1] || clip[2] < viewport[2] || clip[3] < viewport[3])) return false;
  const alpha = itemAlpha(item, instances, index);
  // Below-canvas paints are opaque (root-propagated body background) or
  // no-ops (zero-alpha gradient layers). A genuinely translucent veil
  // (0 < alpha < 1) belongs above the stage and stops the extension.
  return alpha >= 1 || alpha <= 0;
}

/**
 * Inspect a renderer drawPlan input and report how it can be split around the present step.
 * Returns `{ prefix, total }` whenever at least one leading item belongs to a root element
 * (`1 <= prefix <= total`), including a root-only plan where `prefix === total` (draw the
 * root prefix, present, skip the empty suffix). Returns null when no split applies (no root
 * prefix items, or a draw input that does not carry parallel `items` + packed `instances`).
 */
export function planPresentSplit(planArg, rootIds) {
  if (!planArg || typeof planArg !== 'object') return null;
  const items = Array.isArray(planArg.items) ? planArg.items : null;
  if (!items || items.length === 0) return null;
  const total = items.length;
  const prefix = rootBackgroundPrefixCount(items, rootIds);
  if (prefix <= 0) return null;
  const instances = ArrayBuffer.isView(planArg.instances) ? planArg.instances : null;
  if (!instances || instances.length < total * INSTANCE_STRIDE_FLOATS) return null;
  const declaredCount = planArg.count !== undefined ? planArg.count : planArg.instanceCount;
  if (declaredCount !== undefined && declaredCount !== total) return null;
  // M840: extend the below-insert prefix over consecutive below-canvas
  // full-viewport layers (opaque propagation + zero-alpha gradients) so
  // the drain lands before the translucent veil that composites over it.
  const veil = fullViewportVeilCount(items, rootIds, instances);
  return { prefix: prefix + veil, total };
}

/**
 * Slice any plan/pack shape while omitting full-plan precomputed batch descriptors: the
 * renderer prefers `batches`/`batchesInfo` from the plan/pack over re-grouping, and the full
 * plan's batch ranges are out of bounds for a slice, so the sliced view must re-group itself.
 */
function withoutPrecomputedBatches(source) {
  const copy = { ...source };
  delete copy.batches;
  delete copy.batchesInfo;
  return copy;
}

function remapIndex(index, start, count) {
  return Number.isInteger(index) && index >= start && index < start + count ? index - start : -1;
}

function sliceMirrorEntries(entries, start, end) {
  if (!Array.isArray(entries)) return entries;
  const count = end - start;
  const out = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || !Number.isInteger(entry.itemIndex)) continue;
    const mapped = remapIndex(entry.itemIndex, start, count);
    if (mapped < 0) continue;
    out.push({ ...entry, itemIndex: mapped });
  }
  return out;
}

function sliceTextRunMirror(runs, start, end) {
  if (!Array.isArray(runs)) return runs;
  const count = end - start;
  const out = [];
  for (const run of runs) {
    if (!run || typeof run !== 'object' || !Number.isInteger(run.instanceIndex)) continue;
    const mapped = remapIndex(run.instanceIndex, start, count);
    if (mapped < 0) continue;
    out.push({ ...run, instanceIndex: mapped });
  }
  return out;
}

function sliceBackgroundLayersMirror(entries, start, end) {
  if (!Array.isArray(entries)) return entries;
  const count = end - start;
  const out = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const layers = [];
    if (Array.isArray(entry.layers)) {
      for (const layer of entry.layers) {
        if (!layer || typeof layer !== 'object' || !Number.isInteger(layer.itemIndex)) continue;
        const mapped = remapIndex(layer.itemIndex, start, count);
        if (mapped >= 0) layers.push({ ...layer, itemIndex: mapped });
      }
    }
    if (layers.length === 0) continue;
    const mappedEntry = { ...entry, layers };
    if (Number.isInteger(entry.itemIndex)) {
      const mapped = remapIndex(entry.itemIndex, start, count);
      if (mapped >= 0) mappedEntry.itemIndex = mapped;
      else delete mappedEntry.itemIndex;
    }
    out.push(mappedEntry);
  }
  return out;
}

/**
 * Build a sliced renderer draw view for `items[start..end)` reusing the same packed buffer,
 * texture bindings and gradient table. Returns `{ plan, packed }` for the original
 * `renderer.drawPlan(plan, packed, ctx)` call shape. Precomputed `batches`/`batchesInfo` from
 * the full plan/pack are omitted so the renderer groups only the sliced instances. Plan
 * mirror arrays (`boxes`, `images`, `textRuns`, `backgroundLayers`, `backdropBlurs`) are
 * filtered and remapped to the slice's 0-based item indices so `itemCount` and mirrors agree
 * (M680 P3, mirroring `createDrawRenderPlan` index remapping).
 */
export function sliceDrawPlanView(planArg, packedArg, start, end) {
  const items = planArg.items.slice(start, end);
  const count = items.length;
  const stride = INSTANCE_STRIDE_FLOATS;
  const instances = planArg.instances.subarray(start * stride, end * stride);
  const packedSource = packedArg && typeof packedArg === 'object' ? packedArg : null;
  const packedBuffer = packedSource && ArrayBuffer.isView(packedSource.buffer)
    && packedSource.buffer.length >= end * stride
    ? (start === 0 && end * stride === packedSource.buffer.length
      ? packedSource.buffer
      : packedSource.buffer.subarray(start * stride, end * stride))
    : instances;
  const packed = packedSource
    ? {
      ...withoutPrecomputedBatches(packedSource),
      buffer: packedBuffer,
      instanceCount: count,
      strideFloats: stride,
      floatLength: count * stride,
      byteLength: count * stride * 4,
    }
    : packedSource;
  const plan = {
    ...withoutPrecomputedBatches(planArg),
    items,
    itemCount: count,
    instances,
    count,
    instanceCount: count,
    packed: packedSource ? packed : planArg.packed,
  };
  if ('boxes' in planArg) plan.boxes = sliceMirrorEntries(planArg.boxes, start, end);
  if ('images' in planArg) plan.images = sliceMirrorEntries(planArg.images, start, end);
  if ('backdropBlurs' in planArg) plan.backdropBlurs = sliceMirrorEntries(planArg.backdropBlurs, start, end);
  if ('textRuns' in planArg) plan.textRuns = sliceTextRunMirror(planArg.textRuns, start, end);
  if ('backgroundLayers' in planArg) plan.backgroundLayers = sliceBackgroundLayersMirror(planArg.backgroundLayers, start, end);
  if (Array.isArray(planArg.texturePages)) {
    const pages = new Set();
    for (let i = start; i < end; i += 1) {
      const it = planArg.items[i];
      if (it && Number.isFinite(it.texOrAtlasPage)) pages.add(Math.max(0, Math.trunc(it.texOrAtlasPage)));
    }
    plan.texturePages = [...pages].sort((a, b) => a - b);
  }
  return { plan, packed };
}

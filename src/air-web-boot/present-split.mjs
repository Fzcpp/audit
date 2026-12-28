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

/**
 * Count the leading root-propagated background items that sit BELOW the
 * present/drain insert (M907 generalization). CSS painting order: the
 * canvas (viewport) backdrop — the propagated `html`/`body` background —
 * paints behind EVERYTHING, including a translucent first sibling (a
 * vignette/veil). Two live shapes lead the plan:
 *
 *   [body bg][html bg][veil a=0.08][grad a=0][menu grad a=0.38]... (crossy)
 *   [body bg][opaque][grad a=0][veil a=0.85]...                     (boxhead)
 *
 * The legacy sweep starts after the root-id prefix and stops at the
 * first translucent full-viewport layer: crossy's `a=0.08` vignette
 * stops it at 0, so the split prefix covers only the two root paints
 * and the insert lands BEFORE the vignette — correct. The M905 flat
 * blue instead came from the no-split fallback (drain, then whole
 * plan): with no split the opaque propagated background repaints over
 * the game pass. Two shapes reach that fallback while still leading
 * with root-propagated paints: (a) the plan's leading items carry the
 * ASSEMBLY document's root ids while the boot collects ids from a
 * different document (two `buildDocumentFromHtml` parses allocate
 * disjoint ids — live crossy: plan `945/947`, boot `2/4`), and (b) the
 * boot collected no ids at all. This count therefore re-derives the
 * root paints WITHOUT trusting `nodeId`: consecutive leading
 * full-viewport opaque/zero-alpha `background`/`gradient`/
 * `background-image` items join the below-insert prefix, stopping at
 * the first translucent (0 < alpha < 1) full-viewport layer (the
 * veil/vignette, which composites OVER the game pass) or any other
 * item. Role-less items never join (synthetic stubs keep the legacy
 * split), nor do items whose packed clip scissors them below the
 * viewport (M864), nor root `::after`/other pseudos (above the game
 * texture per M683). Known root ids suppress the evidence run in
 * `planPresentSplit` (see there) so a page with genuinely no root
 * backgrounds keeps the legacy present-before-plan order.
 */
export function rootProppedBackgroundPrefixCount(items, instances, rootIds) {
  if (!Array.isArray(items) || items.length === 0) return 0;
  const hasRootIds = rootIds && typeof rootIds.has === 'function' && rootIds.size > 0;
  const viewport = viewportRectOf(items[0]);
  if (!viewport) return 0;
  // Discrimination against ordinary full-viewport UI (a `.hud` backdrop
  // leading a page with NO root backgrounds) rests on item ORDER, not
  // ids: the propagated backdrop leads the plan (items 0..k are the only
  // paints), while ordinary UI paints after real content. Without ids or
  // a leading-non-root queue to anchor on, a lone opaque full-viewport
  // `background` at index 0 is indistinguishable from a propagated
  // backdrop by paint evidence alone — callers that know their root ids
  // (the boot always does) pass them and the evidence run is suppressed
  // unless the leading paints ARE root items; callers without ids opt
  // into pure paint-evidence ordering.
  let count = 0;
  while (count < items.length) {
    const item = items[count];
    // Root ::after / other pseudos paint above the game texture and end
    // the below-insert run (M683). ::before is the first generated child
    // and stays below.
    if (item && typeof item === 'object'
      && item.pseudo !== undefined && item.pseudo !== null && item.pseudo !== '::before') break;
    // Evidence path requires an explicit paint role: role-less stub
    // items (which the M840 helper tolerates via its rect/alpha gates)
    // never join on paint evidence alone.
    if (!item || typeof item !== 'object'
      || (item.role !== 'background' && item.role !== 'gradient' && item.role !== 'background-image')) break;
    if (!isBelowCanvasFullViewportItem(item, instances, count, viewport)) break;
    // With known root ids, a NON-root leading paint is ordinary UI
    // (e.g. the `.hud` backdrop of a page with no root backgrounds):
    // only root items may open the evidence run. The id-mismatched
    // crossy shape reaches this helper through the no-ids path in
    // planPresentSplit (the boot's mismatched set is dropped there —
    // see planPresentSplit), never with a known-but-foreign set.
    if (hasRootIds && !rootIds.has(item.nodeId)) break;
    count += 1;
  }
  return count;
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

// M1248: peak gradient stop alpha. A role=gradient item's packed aColor.w
// is only the FIRST stop's alpha (render-plan `emitGradientItem` copies
// `stops[0].color` with element opacity folded into alpha and into the
// `gradTable` stops, while the shader reads color exclusively from
// `uGradTable`). A radial vignette such as
// `radial-gradient(ellipse at 50% 45%, transparent 42%, rgba(4,8,13,0.62)
// 100%)` therefore packs aColor.w = 0 even though its peak stop alpha is
// 0.62, and the first-alpha read swept it below the present insert (the
// flippy black-sky bug). Read the peak alpha from `item.gradient.stops`
// (normalized `{ offset, color:[r,g,b,a] }` entries; array-shaped
// `[offset, color]` stops are tolerated for hand-built stubs). The
// normalized stops keep their unscaled alphas (render-plan scales only
// the table copies), so element opacity multiplies the peak here.
// Returns null when no usable stops list exists (caller falls back).
function peakGradientStopAlpha(item) {
  const gradient = item && typeof item === 'object' ? item.gradient : null;
  if (!gradient || typeof gradient !== 'object') return null;
  const stops = gradient.stops;
  if (!Array.isArray(stops) || stops.length === 0) return null;
  let peak = null;
  for (const stop of stops) {
    let alpha = null;
    if (Array.isArray(stop)) {
      // Legacy array stop: [offset, color] or [offset, r, g, b, a].
      if (stop.length >= 5) alpha = Number(stop[4]);
      else if (stop.length >= 2 && Array.isArray(stop[1])) alpha = Number(stop[1][3]);
      else if (stop.length >= 2 && stop[1] && typeof stop[1] === 'object') {
        alpha = Number(stop[1].a ?? stop[1].A ?? stop[1].alpha);
      }
    } else if (stop && typeof stop === 'object') {
      const color = stop.color;
      if (Array.isArray(color)) alpha = Number(color[3]);
      else if (color && typeof color === 'object') alpha = Number(color.a ?? color.A ?? color.alpha);
      else if (typeof stop.alpha === 'number') alpha = stop.alpha;
    }
    if (alpha === null || alpha === undefined || !Number.isFinite(alpha)) continue;
    if (peak === null || alpha > peak) peak = alpha;
  }
  return peak;
}

// Effective paint alpha of a plan item: the packed instance color alpha
// (aColor.w at INSTANCE_STRIDE offset 16+3) when instances are available,
// else the item's own opacity / color hint. Returns 1 (opaque) when no
// hint exists, so unkitted items are never swept under the insert.
// M1248: role=gradient items use the PEAK stop alpha (times element
// opacity when present and finite) instead of the packed first-stop
// aColor.w; a missing/empty stops list falls back to the packed hint.
function itemAlpha(item, instances, index) {
  if (item && typeof item === 'object' && item.role === 'gradient') {
    const peak = peakGradientStopAlpha(item);
    if (peak !== null) {
      const opacity = typeof item.opacity === 'number' && Number.isFinite(item.opacity)
        ? item.opacity : 1;
      return peak * opacity;
    }
  }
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
 *
 * Cumulative backdrop segments (M1231): the runtime replays a growing packed
 * prefix of the full drawn plan on every segment while the draw input keeps
 * the full `items` array (`runtime.mjs` `packSegmentCumulative` /
 * `drawSegmentPart` `items: drawPlan.items`). When the declared
 * `count`/`instanceCount` (or, with no declared count, the packed buffer
 * length) bounds a proper prefix of `items` — `0 < effectiveCount <
 * items.length`, instances covering the prefix, and any carried `meta`
 * aligned with the `items` lead — the split is decided against that
 * effective view: prefix/suffix arithmetic runs over
 * `items[0..effectiveCount)` and the result's `total` is `effectiveCount`
 * (the slice end boot draws, matching `bufferedSegmentSplit`'s
 * `{ prefix, total: buffered }`). Inconsistent stubs (counts disagreeing,
 * `> items.length`, negative or non-integer, instances short of the
 * effective prefix, misaligned `meta`) still return null.
 *
 * M907 generalization: the root-id prefix can be EMPTY while the plan
 * still leads with root-propagated background paints — the assembly
 * syncs its own `buildDocumentFromHtml` parse, whose `html`/`body`
 * nodeIds differ from the boot's document (live crossy: plan roots
 * `945/947` vs boot `2/4`), so `rootBackgroundPrefixCount` stops at 0
 * and the boot falls back to drain-then-whole-plan, repainting the
 * opaque propagated background over the 3D scene. The fallback below
 * re-derives the below-insert prefix from paint evidence
 * (`rootProppedBackgroundPrefixCount`: consecutive leading
 * full-viewport opaque/zero-alpha background layers — the CSS canvas
 * backdrop) and is honored in two cases: the caller supplied NO root
 * ids (pure evidence ordering), or the evidence run is followed by a
 * translucent full-viewport veil (the crossy vignette shape — a
 * propagated backdrop immediately veiled by a translucent sibling,
 * which ordinary no-root-background UI does not produce at index 0).
 * With known ids and neither condition, the legacy null stands
 * (M558 no-root-backgrounds page). The crossy shape
 * `[body bg #7ecdf2][html bg][translucent vignette]...` therefore
 * splits after the propagated backgrounds even with foreign ids, the
 * vignette stays in the suffix compositing over the game pass, and
 * the suffix never re-draws the root background. Role-less stub plans
 * keep the legacy behavior exactly.
 */
export function planPresentSplit(planArg, rootIds) {
  if (!planArg || typeof planArg !== 'object') return null;
  const items = Array.isArray(planArg.items) ? planArg.items : null;
  if (!items || items.length === 0) return null;
  const fullTotal = items.length;
  const instances = ArrayBuffer.isView(planArg.instances) ? planArg.instances : null;
  if (!instances) return null;
  // M1231: cumulative backdrop segments carry the FULL `items` array while
  // `count`/`instanceCount` and `instances` hold only the cumulative packed
  // prefix (`items[0..effectiveCount)` in order — runtime.mjs
  // `packSegmentCumulative` + `buildDrawInput`, `items: drawPlan.items` on
  // every segment). The segment-0 view (metro: 195 items, count=7) must
  // split against that packed prefix instead of nulling on the declared
  // count, or boot drains BEFORE the draw and the opaque html/body
  // backgrounds repaint over the drained 3D frame. Accept the view only
  // when both declared counts (when present) agree on one integer in
  // [0, items.length], the packed buffer holds at least that many
  // instances, and any carried `meta` aligns with the items lead (the
  // runtime segment pack sets `meta` to the cumulative item list; a
  // mismatched meta is a corrupt/segment-local shape, never a prefix).
  // `total` in the result is then the effective (packed) count — the
  // slice end boot draws — matching `bufferedSegmentSplit`'s
  // `{ prefix, total: buffered }` contract. The runtime cumulative pack
  // ALWAYS carries identity-aligned `meta` (packSegmentCumulative sets
  // `view.meta` to the concatenated segment items, and
  // `createSegmentDrawPlan` sets `view.meta = drawItems`) plus the
  // segment's `backdropBlurs` mirror; boot's own `metaMatchesLead`
  // verifier treats a MISSING meta as unverified, so a cumulative shape
  // with NEITHER meta nor backdrop evidence keeps the legacy
  // declared-count null (hand-made stubs stay fail-closed; boot's
  // `bufferedSegmentSplit` / legacy fallbacks still own them).
  // Genuinely inconsistent stubs
  // keep the strict null: non-integer/negative/>items.length counts,
  // count vs instanceCount disagreement, or instances shorter than
  // effectiveCount * stride.
  const hasCount = planArg.count !== undefined;
  const hasInstanceCount = planArg.instanceCount !== undefined;
  if (hasCount && hasInstanceCount && planArg.count !== planArg.instanceCount) return null;
  const declaredCount = hasCount ? planArg.count : (hasInstanceCount ? planArg.instanceCount : undefined);
  let total = fullTotal;
  let cumulative = false;
  if (declaredCount !== undefined) {
    if (!Number.isInteger(declaredCount) || declaredCount < 0 || declaredCount > fullTotal) return null;
    total = declaredCount;
    cumulative = declaredCount < fullTotal;
  } else if (instances.length < fullTotal * INSTANCE_STRIDE_FLOATS) {
    // No declared count: the packed buffer bounds the view exactly like
    // `bufferedInstanceCount`. A short buffer is a cumulative prefix;
    // an empty effective view cannot split.
    const buffered = Math.floor(instances.length / INSTANCE_STRIDE_FLOATS);
    if (buffered <= 0 || buffered >= fullTotal) return null;
    total = buffered;
    cumulative = true;
  }
  if (total <= 0) return null;
  if (instances.length < total * INSTANCE_STRIDE_FLOATS) return null;
  let metaVerified = false;
  if (cumulative) {
    const meta = Array.isArray(planArg.meta) ? planArg.meta : null;
    if (meta) {
      if (meta.length < total) return null;
      for (let i = 0; i < total; i += 1) {
        if (meta[i] !== items[i]) return null;
      }
      metaVerified = true;
    }
    const packedMetaSource = planArg.packed && typeof planArg.packed === 'object'
      ? (Array.isArray(planArg.packed.meta) ? planArg.packed.meta : null)
      : null;
    if (packedMetaSource && packedMetaSource !== meta) {
      if (packedMetaSource.length < total) return null;
      for (let i = 0; i < total; i += 1) {
        if (packedMetaSource[i] !== items[i]) return null;
      }
      metaVerified = true;
    }
  }
  let hasBackdropEvidence = false;
  if (cumulative) {
    // Runtime-pack evidence gate: a cumulative prefix view is accepted
    // only when it carries the runtime segment pack's own evidence —
    // identity-aligned meta (plan or packed) and/or the segment's
    // backdropBlurs mirror. Hand-made cumulative shapes with neither
    // (meta-less stubs) keep the legacy declared-count null exactly;
    // boot's bufferedSegmentSplit / legacy fallbacks still own them.
    hasBackdropEvidence = (Array.isArray(planArg.backdropBlurs) && planArg.backdropBlurs.length > 0)
      || (planArg.packed && typeof planArg.packed === 'object'
        && Array.isArray(planArg.packed.backdropBlurs) && planArg.packed.backdropBlurs.length > 0);
    if (!metaVerified && !hasBackdropEvidence) return null;
    // Evidence-only cumulative splits (foreign/no ids) additionally need
    // the segment's backdrop mirror — the same gate bufferedSegmentSplit
    // applies — so a meta-only foreign shape keeps its legacy fallback;
    // id-matched cumulative splits above are unaffected.
    const idMatched = rootBackgroundPrefixCount(items.slice(0, total), rootIds) > 0;
    if (!idMatched && !hasBackdropEvidence) return null;
  }
  // Bound every prefix sweep to the effective packed view: the unpacked
  // tail of a cumulative segment must never extend (or be consulted for)
  // the below-insert prefix of this draw.
  const viewItems = cumulative ? items.slice(0, total) : items;
  const prefix = rootBackgroundPrefixCount(viewItems, rootIds);
  if (prefix <= 0) {
    // M907: no id-matched root prefix. Fall back to the paint-evidence
    // prefix (propagated backdrop) — only role-bearing, full-viewport,
    // opaque/zero-alpha leading paints join it, so stub plans without
    // such evidence still return null here. Honor the run when the
    // caller supplied no ids (pure evidence ordering), or when the run
    // ends at a translucent full-viewport veil — the crossy
    // propagated-backdrop-then-vignette shape, which distinguishes a
    // mistatched-id backdrop from ordinary leading UI on a page with
    // known ids and no root backgrounds (M558: the lone opaque `.hud`
    // backdrop is followed by text, not a full-viewport veil, so the
    // legacy null stands there).
    const propped = rootProppedBackgroundPrefixCount(viewItems, instances);
    if (propped <= 0 || propped > total) return null;
    if (cumulative && propped >= total) return null;
    // M1231 evidence gate (see the guard comment above): on a cumulative
    // view the paint-evidence prefix earns a split only with a verified
    // runtime pack — identity-aligned meta on the plan or its packed
    // view, or the segment's own backdropBlurs mirror. This mirrors
    // `bufferedSegmentSplit`'s evidence gates: hand-made cumulative
    // shapes without runtime-pack evidence keep the legacy
    // drain-before-plan fallback. The id-matched path above is
    // unaffected.
    if (cumulative && !metaVerified && !hasBackdropEvidence) return null;
    const hasKnownIds = rootIds && typeof rootIds.has === 'function' && rootIds.size > 0;
    if (!hasKnownIds) return { prefix: propped, total };
    const next = viewItems[propped];
    if (!next || typeof next !== 'object') return null;
    if (next.role !== 'background' && next.role !== 'gradient' && next.role !== 'background-image') return null;
    if (next.pseudo !== undefined && next.pseudo !== null && next.pseudo !== '::before') return null;
    const viewport = viewportRectOf(items[0]);
    if (!viewport) return null;
    const nextAlpha = itemAlpha(next, instances, propped);
    if (nextAlpha <= 0 || nextAlpha >= 1) return null;
    // The veil must be a full-viewport translucent paint (same rect/
    // clip gates as the sweep, minus the alpha test): a translucent
    // panel is ordinary UI, not the backdrop veil — fail closed.
    const [nx, ny, nw, nh] = viewportRectOf(next) || [NaN, NaN, NaN, NaN];
    if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nw) || !Number.isFinite(nh)) return null;
    if (nx !== viewport[0] || ny !== viewport[1] || nw < viewport[2] || nh < viewport[3]) return null;
    const nextClip = itemClipRect(next, instances, propped);
    if (nextClip && (nextClip[0] !== viewport[0] || nextClip[1] !== viewport[1]
      || nextClip[2] < viewport[2] || nextClip[3] < viewport[3])) return null;
    return { prefix: propped, total };
  }
  // M840: extend the below-insert prefix over consecutive below-canvas
  // full-viewport layers (opaque propagation + zero-alpha gradients) so
  // the drain lands before the translucent veil that composites over it.
  const veil = fullViewportVeilCount(viewItems, rootIds, instances);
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
 * (M680 P3, mirroring `createDrawRenderPlan` index remapping). `meta` is kept aligned with
 * the sliced instances only when the source `meta` was itself instance-aligned; otherwise
 * it is omitted so the renderer falls back to the sliced `items` (M1066).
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
  const sourcePackedInstances = packedSource && ArrayBuffer.isView(packedSource.buffer)
    ? Math.floor(packedSource.buffer.length / stride)
    : -1;
  const metaAligned = Array.isArray(planArg.meta) && (
    planArg.meta.length === planArg.items.length
    || (sourcePackedInstances >= 0 && planArg.meta.length === sourcePackedInstances)
  );
  if (metaAligned) {
    plan.meta = planArg.meta.slice(start, end);
  } else {
    delete plan.meta;
  }
  if (packed && Array.isArray(packed.meta)) {
    if (metaAligned) packed.meta = plan.meta;
    else delete packed.meta;
  }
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

/**
 * Count the instances actually packed into a draw input's buffer, bounded by
 * `items.length` and the buffer length (M1066). Cumulative backdrop segments
 * carry the full `items` array while `count`/`instanceCount` and `instances`
 * hold only the cumulative packed prefix; a slice must never read past it.
 */
export function bufferedInstanceCount(planArg) {
  if (!planArg || typeof planArg !== 'object') return 0;
  const items = Array.isArray(planArg.items) ? planArg.items : null;
  const instances = ArrayBuffer.isView(planArg.instances) ? planArg.instances : null;
  if (!items || !instances) return 0;
  const total = items.length;
  if (total === 0) return 0;
  const declared = planArg.count !== undefined ? planArg.count : planArg.instanceCount;
  const raw = Number.isInteger(declared) && declared >= 0
    ? declared
    : Math.floor(instances.length / INSTANCE_STRIDE_FLOATS);
  if (!Number.isInteger(raw) || raw <= 0) return 0;
  return Math.min(total, raw, Math.floor(instances.length / INSTANCE_STRIDE_FLOATS));
}

/**
 * Plan the tail range `[start, end)` of a cumulative backdrop-replay segment
 * (`segmentIndex >= 1`) that still has to be painted this tick (M1066).
 *
 * air-runtime's segmented backdrop path replays cumulative instance buffers
 * (`instances[0..buffered)` packs `items[0..buffered)` in order) on every
 * segment. Segment 0 already painted `[0..seg0Drawn)` (root prefix before the
 * game drain, the segment-0 tail after it). Re-painting `[0..prefix)` on later
 * segments repaints the opaque html/body background over the already-drawn 3D
 * scene while the once-per-tick drain is a no-op (clash-royale `#06090e` arena).
 *
 * This helper returns `{ start, end, buffered }` where `end === buffered`
 * (only packed instances, never unpacked tail `items`) and
 * `start = min(end, max(belowPrefix, verifiedLead))`. `verifiedLead` is used
 * only when the caller has verified it is a leading prefix of THIS `items`
 * array; pass 0 when there is no verified segment-0 lead. `belowPrefix` is
 * always >= the root background + below-insert veil sweep so opaque root
 * backgrounds can never land after the drain.
 */
export function planCumulativeTailRange(planArg, rootIds, verifiedLead = 0) {
  const buffered = bufferedInstanceCount(planArg);
  if (buffered <= 0) return null;
  const items = planArg.items;
  const instances = planArg.instances;
  const belowPrefix = evidenceBelowPrefixCount(items, instances, rootIds);
  const lead = Number.isInteger(verifiedLead) && verifiedLead > 0 ? verifiedLead : 0;
  const rawStart = Math.max(Math.min(belowPrefix, buffered), lead);
  const start = Math.max(0, Math.min(buffered, rawStart));
  return { start, end: buffered, buffered };
}

/**
 * Evidence prefix for a cumulative segment whose `items` are the DRAW VIEW
 * (backdrop-blur items already excluded by `createDrawRenderPlan`) while its
 * packed instances still lead with the plan's root-propagated backgrounds.
 * `rootBackgroundPrefixCount`/`fullViewportVeilCount` key off nodeIds; for
 * clash-shaped pages the boot's root ids come from a different parse than
 * the plan's (live ids 811/867 vs boot 2/4), so the id-matched prefix reads
 * 0 and the boot must fall back to `rootProppedBackgroundPrefixCount` —
 * consecutive leading full-viewport opaque/zero-alpha paint layers —
 * before a later segment is allowed to emit anything. Returns 0 when there
 * is no such evidence run (role-less stubs keep the legacy behaviour).
 */
export function evidenceBelowPrefixCount(items, instances, rootIds) {
  if (!Array.isArray(items) || items.length === 0) return 0;
  const idPrefix = rootBackgroundPrefixCount(items, rootIds)
    + fullViewportVeilCount(items, rootIds, instances);
  if (idPrefix > 0) return idPrefix;
  return rootProppedBackgroundPrefixCount(items, instances);
}

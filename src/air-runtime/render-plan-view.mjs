/**
 * AIR runtime RenderPlan view helpers: composite-item predicates, draw-view projection and the
 * shared plan metadata symbols / group roles. Pure functions; no host globals.
 */

import { RENDER_KIND } from '../air-contracts/instance-layout.mjs';

export const GROUP_ROLE_OPEN = 'group-open';

export const GROUP_ROLE_CLOSE = 'group-close';


export const AIR_RUNTIME_GLYPHS_UNAVAILABLE = 'AIR_RUNTIME_GLYPHS_UNAVAILABLE';


// Non-enumerable plan metadata describing sampled animation activity for the runtime's
// per-frame animation drive (keeps Object.keys / assert.deepEqual / JSON plans byte-identical).
export const AIR_PLAN_ANIMATION_META = Symbol('airRuntimeAnimationMeta');


// Non-enumerable plan metadata describing running transition tracks (mirrors the animation meta
// channel above; keeps plans byte-identical to deepEqual / Object.keys / JSON).
export const AIR_PLAN_TRANSITION_META = Symbol('airRuntimeTransitionMeta');


export function createGlyphsUnavailableError(detail) {
  const error = new Error(`${AIR_RUNTIME_GLYPHS_UNAVAILABLE}: ${detail}`);
  error.code = AIR_RUNTIME_GLYPHS_UNAVAILABLE;
  return error;
}


// Hoisted enum lookup: the predicate runs per plan item on every draw-view
// projection, so the frozen enum member is read once at module load.
const BACKDROP_BLUR_KIND = RENDER_KIND.BACKDROP_BLUR;


export function isBackdropBlurRenderItem(item) {
  if (!item || typeof item !== 'object') return false;
  const kind = item.kind;
  if (kind === BACKDROP_BLUR_KIND || kind === 'BACKDROP_BLUR' || kind === 'backdrop-blur') return true;
  if (kind !== undefined && kind !== null) return false;
  return item.role === 'backdrop-blur' || item.blur !== undefined || item.backdropBlur !== undefined;
}


/**
 * Pure (M851): whether a plan item is an element-`filter` composite item
 * (role `'filter'` carrying a `buildFilterState` descriptor). Kind alone is
 * not sufficient — `RENDER_KIND.LAYER_QUAD` is shared — so the check requires
 * the filter role plus a stepwise state (or a `steps`/`filterAlpha` descriptor
 * in the composite `filter` passthrough shape).
 */
export function isFilterRenderItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.role !== 'filter' && item.role !== 'FILTER_FILTER') return false;
  const state = item.filterState !== undefined && item.filterState !== null ? item.filterState : item.filter;
  if (!state || typeof state !== 'object' || Array.isArray(state)) return false;
  return Array.isArray(state.steps)
    || state.filterAlpha !== undefined
    || state.needsOffscreenPass !== undefined
    || state.clampEachStep !== undefined
    || (typeof state.state === 'object' && state.state !== null && Array.isArray(state.state.steps));
}


/**
 * Pure (M1474): whether a plan item is a CSS group-isolation boundary marker
 * (`group-open` / `group-close`). Group markers are composite-pass inputs like
 * filter items and are excluded from renderer draw views.
 */
export function isGroupRenderItem(item) {
  if (!item || typeof item !== 'object') return false;
  return item.role === GROUP_ROLE_OPEN || item.role === GROUP_ROLE_CLOSE
    || item.groupBoundary === 'open' || item.groupBoundary === 'close';
}


/**
 * Pure (M1474): collect the group descriptors of a plan (mirror `plan.groups`
 * when present, else scan items for group boundary markers and pair them by
 * groupId). Returns `[{ item, itemIndex }]` for item scans or the plan's group
 * mirror entries unchanged.
 */
export function collectGroupItems(planOrItems) {
  if (planOrItems && typeof planOrItems === 'object' && !Array.isArray(planOrItems) && Array.isArray(planOrItems.groups)) {
    return planOrItems.groups;
  }
  let list = null;
  if (Array.isArray(planOrItems)) list = planOrItems;
  else if (planOrItems && typeof planOrItems === 'object' && Array.isArray(planOrItems.items)) list = planOrItems.items;
  if (!list) return [];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (isGroupRenderItem(item)) out.push({ item, itemIndex: i });
  }
  return out;
}


/**
 * Pure (M851): collect every element-`filter` composite item in a plan (or
 * items array) as `{ item, itemIndex }` entries, mirroring
 * air-composite `collectBackdropBlurItems`. Bare item records with a top-level
 * `steps` array and `role: 'filter'` are accepted; anything else yields [].
 */
export function collectFilterItems(planOrItems) {
  let list = null;
  if (Array.isArray(planOrItems)) list = planOrItems;
  else if (planOrItems && typeof planOrItems === 'object' && Array.isArray(planOrItems.items)) list = planOrItems.items;
  else if (planOrItems && typeof planOrItems === 'object' && Array.isArray(planOrItems.filters)) list = planOrItems.filters;
  if (!list) return [];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (item === null || item === undefined) continue;
    if (isFilterRenderItem(item)) out.push({ item, itemIndex: i });
    else if (item && typeof item === 'object' && item.role === 'filter' && Array.isArray(item.steps)) {
      out.push({ item, itemIndex: i });
    }
  }
  return out;
}


// Module-level composite marker and remap helpers: the draw-view projection runs per
// plan item on every frame, so no per-call closures or intermediate `.map().filter()`
// arrays are allocated here.
function isCompositeMarkerItem(item) {
  return isBackdropBlurRenderItem(item) || isFilterRenderItem(item) || isGroupRenderItem(item);
}

function isExcludedDrawItem(item, index, excludedGroupIndices) {
  return isCompositeMarkerItem(item)
    || (excludedGroupIndices !== null && excludedGroupIndices.has(index));
}

function remapDrawIndex(index, indexMap) {
  return (Number.isInteger(index) && index >= 0 && index < indexMap.length && indexMap[index] >= 0
    ? indexMap[index]
    : index);
}

function remapDrawIndexEntry(entry, key, indexMap, excludedGroupIndices) {
  if (!entry || !Number.isInteger(entry[key])) return entry;
  if (excludedGroupIndices !== null && excludedGroupIndices.has(entry[key])) return null;
  return { ...entry, [key]: remapDrawIndex(entry[key], indexMap) };
}

function remapDrawIndexList(list, key, indexMap, excludedGroupIndices) {
  if (!Array.isArray(list)) return list;
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    const remapped = remapDrawIndexEntry(entry, key, indexMap, excludedGroupIndices);
    if (remapped !== null) out.push(remapped);
  }
  return out;
}

function remapBackgroundLayers(backgroundLayers, indexMap, excludedGroupIndices) {
  if (!Array.isArray(backgroundLayers)) return backgroundLayers;
  const out = [];
  for (let i = 0; i < backgroundLayers.length; i++) {
    const entry = backgroundLayers[i];
    let mapped = entry;
    if (entry && typeof entry === 'object' && Array.isArray(entry.layers)) {
      const layers = remapDrawIndexList(entry.layers, 'itemIndex', indexMap, excludedGroupIndices);
      mapped = entry.layers.length > 0 && layers.length === 0 ? null : { ...entry, layers };
    }
    if (mapped !== null) out.push(mapped);
  }
  return out;
}


/**
 * Pure: derive the renderer draw view of a RenderPlan. `RENDER_KIND.BACKDROP_BLUR` items are consumed by
 * the composite pass (`plan.items` / `plan.backdropBlurs`), never drawn as textured quads by `air-render`:
 * they are removed from the draw items and instance pack, and `boxes` / `textRuns` / `images` indices are
 * remapped to the remaining draw items. Plans without backdrop-blur items are returned unchanged (same
 * reference), keeping legacy draw inputs byte-compatible. M851: element-`filter` composite items
 * (`LAYER_QUAD` role `'filter'`) are excluded the same way (`plan.filters` keeps full-plan indices), so
 * `air-render` never draws a filter composite quad; plans with neither are returned unchanged.
 * M1474: CSS group-isolation boundary markers (`group-open` / `group-close`, mirrored in
 * `plan.groups` with full-plan item indices) are excluded the same way. Optional
 * `options.excludeGroupContent === true` additionally excludes items inside every
 * `plan.groups` `[itemStart, itemEnd)` range (and their mirrors) when the composite hook
 * paints group content into its group FBOs itself (`ownsGroupContent`); absent, group
 * content stays in the draw view for hooks without a group executor.
 */
export function createDrawRenderPlan(plan, options = undefined) {
  if (!plan || typeof plan !== 'object') return plan;
  if (!Array.isArray(plan.items) || plan.items.length === 0) return plan;
  const items = plan.items;
  // M1474 group-FBO ownership: when the composite hook executes group
  // boundaries itself (`excludeGroupContent`), items inside any `plan.groups`
  // `[itemStart, itemEnd)` range are excluded from the renderer draw view so
  // group content is painted once — into the group FBO by `applyGroups(ctx)`.
  // Default (option absent) keeps the historical draw view byte-identical.
  const excludeGroupContent = Boolean(options && typeof options === 'object' && options.excludeGroupContent === true);
  let excludedGroupIndices = null;
  if (excludeGroupContent && Array.isArray(plan.groups) && plan.groups.length > 0) {
    const groups = plan.groups;
    for (let g = 0; g < groups.length; g++) {
      const group = groups[g];
      if (!group || typeof group !== 'object') continue;
      const start = Number.isInteger(group.itemStart) ? Math.max(0, group.itemStart) : null;
      const end = Number.isInteger(group.itemEnd) ? Math.min(items.length, group.itemEnd) : null;
      if (start === null || end === null || end <= start) continue;
      if (excludedGroupIndices === null) excludedGroupIndices = new Set();
      for (let i = start; i < end; i += 1) excludedGroupIndices.add(i);
    }
  }
  let excludedCount = 0;
  for (let i = 0; i < items.length; i++) {
    if (isExcludedDrawItem(items[i], i, excludedGroupIndices)) excludedCount += 1;
  }
  if (excludedCount === 0) return plan;
  const indexMap = new Int32Array(items.length).fill(-1);
  const drawItems = [];
  const pageSet = new Set();
  const texturePages = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (isExcludedDrawItem(item, i, excludedGroupIndices)) continue;
    indexMap[i] = drawItems.length;
    drawItems.push(item);
    const page = item && Number.isFinite(item.texOrAtlasPage) ? Math.max(0, Math.trunc(item.texOrAtlasPage)) : 0;
    if (!pageSet.has(page)) {
      pageSet.add(page);
      texturePages.push(page);
    }
  }
  const boxes = remapDrawIndexList(plan.boxes, 'itemIndex', indexMap, excludedGroupIndices);
  const textRuns = remapDrawIndexList(plan.textRuns, 'instanceIndex', indexMap, excludedGroupIndices);
  // M850: decoration bar indices remap like textRuns so a draw view never points at a
  // dropped backdrop-blur slot.
  const textDecorations = remapDrawIndexList(plan.textDecorations, 'itemIndex', indexMap, excludedGroupIndices);
  // M871: selection highlight indices remap the same way.
  const selectionHighlights = remapDrawIndexList(plan.selectionHighlights, 'itemIndex', indexMap, excludedGroupIndices);
  const images = remapDrawIndexList(plan.images, 'itemIndex', indexMap, excludedGroupIndices);
  const backgroundLayers = remapBackgroundLayers(plan.backgroundLayers, indexMap, excludedGroupIndices);
  texturePages.sort((a, b) => a - b);
  return {
    ...plan,
    items: drawItems,
    boxes,
    textRuns,
    textDecorations,
    selectionHighlights,
    images,
    backgroundLayers,
    itemCount: drawItems.length,
    texturePages,
  };
}

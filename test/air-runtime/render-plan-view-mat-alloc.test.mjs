import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  GROUP_ROLE_OPEN,
  GROUP_ROLE_CLOSE,
  createDrawRenderPlan,
} from '../../src/air-runtime/render-plan-view.mjs';

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/air-runtime');

// Reference projection (original map/filter + Set spread/sort formulation) kept as an
// in-test oracle so the allocation-free loop rewrite is proven field-for-field equal.
function referenceCreateDrawRenderPlan(plan, options = undefined) {
  if (!plan || typeof plan !== 'object') return plan;
  const items = Array.isArray(plan.items) ? plan.items : [];
  const isBackdrop = (item) => {
    if (!item || typeof item !== 'object') return false;
    const kind = item.kind;
    if (kind === RENDER_KIND.BACKDROP_BLUR || kind === 'BACKDROP_BLUR' || kind === 'backdrop-blur') return true;
    if (kind !== undefined && kind !== null) return false;
    return item.role === 'backdrop-blur' || item.blur !== undefined || item.backdropBlur !== undefined;
  };
  const isFilter = (item) => {
    if (!item || typeof item !== 'object') return false;
    if (item.role !== 'filter' && item.role !== 'FILTER_FILTER') return false;
    const state = item.filterState !== undefined && item.filterState !== null ? item.filterState : item.filter;
    if (!state || typeof state !== 'object' || Array.isArray(state)) return false;
    return Array.isArray(state.steps)
      || state.filterAlpha !== undefined
      || state.needsOffscreenPass !== undefined
      || state.clampEachStep !== undefined
      || (typeof state.state === 'object' && state.state !== null && Array.isArray(state.state.steps));
  };
  const isGroup = (item) => {
    if (!item || typeof item !== 'object') return false;
    return item.role === GROUP_ROLE_OPEN || item.role === GROUP_ROLE_CLOSE
      || item.groupBoundary === 'open' || item.groupBoundary === 'close';
  };
  const isCompositeMarker = (item) => isBackdrop(item) || isFilter(item) || isGroup(item);
  const excludeGroupContent = Boolean(options && typeof options === 'object' && options.excludeGroupContent === true);
  let excludedGroupIndices = null;
  if (excludeGroupContent && Array.isArray(plan.groups) && plan.groups.length > 0) {
    for (const group of plan.groups) {
      if (!group || typeof group !== 'object') continue;
      const start = Number.isInteger(group.itemStart) ? Math.max(0, group.itemStart) : null;
      const end = Number.isInteger(group.itemEnd) ? Math.min(items.length, group.itemEnd) : null;
      if (start === null || end === null || end <= start) continue;
      if (excludedGroupIndices === null) excludedGroupIndices = new Set();
      for (let i = start; i < end; i += 1) excludedGroupIndices.add(i);
    }
  }
  const isExcludedItem = (item, index) => isCompositeMarker(item)
    || (excludedGroupIndices !== null && excludedGroupIndices.has(index));
  let excludedCount = 0;
  for (let i = 0; i < items.length; i++) {
    if (isExcludedItem(items[i], i)) excludedCount += 1;
  }
  if (excludedCount === 0) return plan;
  const indexMap = new Int32Array(items.length).fill(-1);
  const drawItems = [];
  const pageSet = new Set();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (isExcludedItem(item, i)) continue;
    indexMap[i] = drawItems.length;
    drawItems.push(item);
    pageSet.add(item && Number.isFinite(item.texOrAtlasPage) ? Math.max(0, Math.trunc(item.texOrAtlasPage)) : 0);
  }
  const remap = (index) => (Number.isInteger(index) && index >= 0 && index < indexMap.length && indexMap[index] >= 0
    ? indexMap[index]
    : index);
  const remapEntry = (entry, key) => {
    if (!entry || !Number.isInteger(entry[key])) return entry;
    if (excludedGroupIndices !== null && excludedGroupIndices.has(entry[key])) return null;
    return { ...entry, [key]: remap(entry[key]) };
  };
  const remapList = (list, key) => (Array.isArray(list)
    ? list.map((entry) => remapEntry(entry, key)).filter((entry) => entry !== null)
    : list);
  const boxes = remapList(plan.boxes, 'itemIndex');
  const textRuns = remapList(plan.textRuns, 'instanceIndex');
  const textDecorations = remapList(plan.textDecorations, 'itemIndex');
  const selectionHighlights = remapList(plan.selectionHighlights, 'itemIndex');
  const images = remapList(plan.images, 'itemIndex');
  const backgroundLayers = Array.isArray(plan.backgroundLayers)
    ? plan.backgroundLayers.map((entry) => {
      if (!entry || typeof entry !== 'object' || !Array.isArray(entry.layers)) return entry;
      const layers = entry.layers
        .map((layer) => remapEntry(layer, 'itemIndex'))
        .filter((layer) => layer !== null);
      if (entry.layers.length > 0 && layers.length === 0) return null;
      return { ...entry, layers };
    }).filter((entry) => entry !== null)
    : plan.backgroundLayers;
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
    texturePages: [...pageSet].sort((a, b) => a - b),
  };
}

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function buildRandomPlan(rand, itemCount) {
  const kinds = [RENDER_KIND.BOX, RENDER_KIND.GLYPH, RENDER_KIND.TEXTURE_QUAD, RENDER_KIND.BACKDROP_BLUR];
  const items = [];
  for (let i = 0; i < itemCount; i++) {
    const roll = rand();
    if (roll < 0.15) items.push({ role: 'filter', filterState: { steps: [] }, texOrAtlasPage: 1 });
    else if (roll < 0.25) items.push({ role: GROUP_ROLE_OPEN });
    else if (roll < 0.35) items.push({ role: GROUP_ROLE_CLOSE });
    else if (roll < 0.42) items.push({ kind: 'backdrop-blur' });
    else {
      const item = { kind: kinds[Math.floor(rand() * 3)] };
      if (rand() < 0.7) item.texOrAtlasPage = Math.floor(rand() * 6) - 1;
      items.push(item);
    }
  }
  const pick = () => Math.floor(rand() * (itemCount + 1));
  const boxes = Array.isArray(items) ? Array.from({ length: 4 }, (_, i) => ({
    itemIndex: rand() < 0.1 ? pick() + 0.5 : pick(),
    box: [i, i + 1, i + 2, i + 3],
  })) : [];
  return {
    items,
    groups: [
      { groupId: 'a', itemStart: Math.floor(rand() * itemCount), itemEnd: Math.floor(rand() * itemCount) + 1 },
      { groupId: 'b', itemStart: 1, itemEnd: 2 },
      null,
    ],
    boxes,
    textRuns: Array.from({ length: 3 }, (_, i) => ({ instanceIndex: pick(), text: `t${i}` })),
    textDecorations: Array.from({ length: 3 }, (_, i) => ({ itemIndex: pick(), deco: i })),
    selectionHighlights: Array.from({ length: 3 }, (_, i) => ({ itemIndex: pick(), sel: i })),
    images: Array.from({ length: 3 }, (_, i) => ({ itemIndex: pick(), src: `i${i}` })),
    backgroundLayers: [
      { id: 'x', layers: Array.from({ length: 2 }, () => ({ itemIndex: pick() })) },
      { id: 'plain' },
      null,
    ],
    extra: { kept: true },
  };
}

test('createDrawRenderPlan: allocation-free loops match the reference projection across randomized plans', () => {
  const rand = makeRng(0x5eed1234);
  for (let round = 0; round < 120; round++) {
    const itemCount = 1 + Math.floor(rand() * 12);
    const plan = buildRandomPlan(rand, itemCount);
    const options = round % 2 === 0 ? { excludeGroupContent: true } : undefined;
    const actual = createDrawRenderPlan(plan, options);
    const expected = referenceCreateDrawRenderPlan(plan, options);
    assert.deepEqual(actual, expected, `round ${round} projection drift`);
    assert.equal(JSON.stringify(actual), JSON.stringify(expected));
    // Identity contract: plans with zero exclusions return the same reference.
    if (actual === plan) assert.equal(expected, plan);
  }
});

test('createDrawRenderPlan: fresh arrays per call, no aliasing with plan or across calls', () => {
  const plan = {
    items: [
      { kind: RENDER_KIND.BOX, texOrAtlasPage: 2 },
      { kind: RENDER_KIND.BACKDROP_BLUR, texOrAtlasPage: 5 },
      { kind: RENDER_KIND.GLYPH, texOrAtlasPage: 0 },
      null,
    ],
    boxes: [{ itemIndex: 0 }, { itemIndex: 2 }, null],
    textRuns: [{ instanceIndex: 2, text: 'a' }],
    backgroundLayers: [{ id: 'bg', layers: [{ itemIndex: 0 }, { itemIndex: 2 }] }],
  };
  const first = createDrawRenderPlan(plan);
  const second = createDrawRenderPlan(plan);
  assert.deepEqual(first, second);
  for (const key of ['items', 'boxes', 'textRuns', 'textDecorations', 'selectionHighlights', 'images', 'backgroundLayers', 'texturePages']) {
    if (first[key] === undefined && second[key] === undefined) continue;
    assert.notEqual(first[key], second[key], `${key} must be a fresh array`);
    assert.notEqual(first[key], plan[key], `${key} must not alias plan.${key}`);
  }
  assert.notEqual(first.backgroundLayers[0].layers, plan.backgroundLayers[0].layers);
  // Mutating a returned view must not affect subsequent projections.
  first.items.push({ kind: RENDER_KIND.BOX });
  first.boxes[0].itemIndex = 99;
  first.textRuns.push({ instanceIndex: 0 });
  first.backgroundLayers[0].layers.length = 0;
  first.texturePages.sort((a, b) => b - a);
  const third = createDrawRenderPlan(plan);
  assert.deepEqual(third, second);
});

test('createDrawRenderPlan: texturePages sorted unique ints, null entries dropped, floats pass through', () => {
  const plan = {
    items: [
      { kind: RENDER_KIND.BOX, texOrAtlasPage: 3 },
      { kind: RENDER_KIND.BACKDROP_BLUR },
      { kind: RENDER_KIND.BOX, texOrAtlasPage: 1 },
      { kind: RENDER_KIND.BOX, texOrAtlasPage: 3 },
      { kind: RENDER_KIND.BOX, texOrAtlasPage: 'oops' },
      { kind: RENDER_KIND.BOX, texOrAtlasPage: 2.9 },
      { kind: RENDER_KIND.BOX, texOrAtlasPage: -4 },
    ],
    boxes: [{ itemIndex: 1.5, keep: true }, null, { itemIndex: 2 }, { itemIndex: 9 }, { itemIndex: 4 }],
    textRuns: [{ instanceIndex: 2, text: 'moved' }],
    backgroundLayers: [null, { layers: [] }, { layers: [null, { itemIndex: 4 }] }],
  };
  const draw = createDrawRenderPlan(plan);
  assert.deepEqual(draw.items, [plan.items[0], plan.items[2], plan.items[3], plan.items[4], plan.items[5], plan.items[6]]);
  assert.deepEqual(draw.boxes, [{ itemIndex: 1.5, keep: true }, { itemIndex: 1 }, { itemIndex: 9 }, { itemIndex: 3 }]);
  assert.deepEqual(draw.textRuns, [{ instanceIndex: 1, text: 'moved' }]);
  assert.deepEqual(draw.texturePages, [0, 1, 2, 3]);
  assert.deepEqual(draw.backgroundLayers, [{ layers: [] }, { layers: [{ itemIndex: 3 }] }]);
});

test('render-plan-view source keeps non-allocating loops in the draw-view hot path', () => {
  const raw = readFileSync(path.join(SRC_DIR, 'render-plan-view.mjs'), 'utf8');
  assert.equal(raw.includes('\r'), false, 'render-plan-view.mjs must use LF line endings');
  assert.doesNotMatch(raw, /\bfrom\s*['"]node:/, 'render-plan-view.mjs must not import node:*');
  const body = raw.slice(raw.indexOf('export function createDrawRenderPlan'));
  assert.doesNotMatch(body, /\.map\(/, 'createDrawRenderPlan must not allocate via .map()');
  assert.doesNotMatch(body, /\.filter\(/, 'createDrawRenderPlan must not allocate via .filter()');
  assert.doesNotMatch(body, /\[\.\.\./, 'createDrawRenderPlan must not spread into a new array');
});

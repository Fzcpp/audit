import test from 'node:test';
import assert from 'node:assert/strict';

import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  GROUP_ROLE_OPEN,
  GROUP_ROLE_CLOSE,
  isBackdropBlurRenderItem,
  isFilterRenderItem,
  isGroupRenderItem,
  collectGroupItems,
  collectFilterItems,
  createDrawRenderPlan,
} from '../../src/air-runtime/render-plan-view.mjs';

test('isBackdropBlurRenderItem: kind lookup and role fallbacks', () => {
  assert.equal(isBackdropBlurRenderItem(null), false);
  assert.equal(isBackdropBlurRenderItem(undefined), false);
  assert.equal(isBackdropBlurRenderItem('BACKDROP_BLUR'), false);
  assert.equal(isBackdropBlurRenderItem({ kind: RENDER_KIND.BACKDROP_BLUR }), true);
  assert.equal(isBackdropBlurRenderItem({ kind: 8 }), true);
  assert.equal(isBackdropBlurRenderItem({ kind: 'BACKDROP_BLUR' }), true);
  assert.equal(isBackdropBlurRenderItem({ kind: 'backdrop-blur' }), true);
  assert.equal(isBackdropBlurRenderItem({ role: 'backdrop-blur' }), true);
  assert.equal(isBackdropBlurRenderItem({ kind: null, role: 'backdrop-blur' }), true);
  assert.equal(isBackdropBlurRenderItem({ blur: 0 }), true);
  assert.equal(isBackdropBlurRenderItem({ kind: undefined, backdropBlur: null }), true);
  assert.equal(isBackdropBlurRenderItem({ blur: undefined }), false);
  assert.equal(isBackdropBlurRenderItem({ kind: RENDER_KIND.BOX, role: 'backdrop-blur', blur: 4 }), false);
  assert.equal(isBackdropBlurRenderItem({ kind: RENDER_KIND.LAYER_QUAD, backdropBlur: 2 }), false);
  assert.equal(isBackdropBlurRenderItem({ kind: 0 }), false);
  assert.equal(isBackdropBlurRenderItem({ kind: 8, role: 'other' }), true);
});

test('isFilterRenderItem / isGroupRenderItem: composite marker shapes', () => {
  assert.equal(isFilterRenderItem(null), false);
  assert.equal(isFilterRenderItem({ role: 'filter' }), false);
  assert.equal(isFilterRenderItem({ role: 'filter', filterState: { steps: [] } }), true);
  assert.equal(isFilterRenderItem({ role: 'FILTER_FILTER', filter: { filterAlpha: 0.5 } }), true);
  assert.equal(isFilterRenderItem({ role: 'filter', filter: { filterAlpha: undefined } }), false);
  assert.equal(isFilterRenderItem({ role: 'filter', filterState: { needsOffscreenPass: false } }), true);
  assert.equal(isFilterRenderItem({ role: 'filter', filterState: { clampEachStep: true } }), true);
  assert.equal(isFilterRenderItem({ role: 'filter', filterState: { state: { steps: [] } } }), true);
  assert.equal(isFilterRenderItem({ role: 'filter', filterState: { state: {} } }), false);
  assert.equal(isFilterRenderItem({ role: 'filter', filterState: [] }), false);
  assert.equal(isFilterRenderItem({ role: 'other', filterState: { steps: [] } }), false);

  assert.equal(isGroupRenderItem(null), false);
  assert.equal(isGroupRenderItem({ role: GROUP_ROLE_OPEN }), true);
  assert.equal(isGroupRenderItem({ role: GROUP_ROLE_CLOSE }), true);
  assert.equal(isGroupRenderItem({ groupBoundary: 'open' }), true);
  assert.equal(isGroupRenderItem({ groupBoundary: 'close' }), true);
  assert.equal(isGroupRenderItem({ groupBoundary: 'other' }), false);
  assert.equal(isGroupRenderItem({ role: 'filter' }), false);
});

test('collectGroupItems / collectFilterItems: list and plan shapes', () => {
  const groups = [{ groupId: 'g1', itemStart: 1, itemEnd: 2 }];
  assert.equal(collectGroupItems({ groups, items: [] }), groups);
  assert.deepEqual(collectGroupItems(null), []);
  assert.deepEqual(collectGroupItems({ items: [{ kind: RENDER_KIND.BOX }, { groupBoundary: 'open' }] }), [
    { item: { groupBoundary: 'open' }, itemIndex: 1 },
  ]);
  assert.deepEqual(collectGroupItems([{ role: GROUP_ROLE_CLOSE }, 3, null]), [{ item: { role: GROUP_ROLE_CLOSE }, itemIndex: 0 }]);
  assert.deepEqual(collectGroupItems({}), []);

  const bare = { role: 'filter', steps: [] };
  const full = { role: 'filter', filterState: { steps: [1] } };
  assert.deepEqual(collectFilterItems([bare, null, full, { kind: RENDER_KIND.BOX }]), [
    { item: bare, itemIndex: 0 },
    { item: full, itemIndex: 2 },
  ]);
  assert.deepEqual(collectFilterItems({ items: [full] }), [{ item: full, itemIndex: 0 }]);
  const filters = [bare];
  assert.deepEqual(collectFilterItems({ filters }), [{ item: bare, itemIndex: 0 }]);
  assert.deepEqual(collectFilterItems({}), []);
  assert.deepEqual(collectFilterItems(null), []);
});

test('createDrawRenderPlan: identity for plans without composite markers', () => {
  const plan = { items: [{ kind: RENDER_KIND.BOX }, { kind: RENDER_KIND.GLYPH }], boxes: [{ itemIndex: 0 }] };
  assert.equal(createDrawRenderPlan(plan), plan);
  assert.equal(createDrawRenderPlan(null), null);
  assert.equal(createDrawRenderPlan(undefined), undefined);
  const empty = { items: 'not-an-array' };
  assert.equal(createDrawRenderPlan(empty), empty);
  const emptyItems = { items: [] };
  assert.equal(createDrawRenderPlan(emptyItems), emptyItems);
  const noItems = { boxes: [] };
  assert.equal(createDrawRenderPlan(noItems), noItems);
});

test('createDrawRenderPlan: drops composite markers and remaps indices', () => {
  const plan = {
    items: [
      { kind: RENDER_KIND.BOX, texOrAtlasPage: 2 },
      { kind: RENDER_KIND.BACKDROP_BLUR, texOrAtlasPage: 5 },
      { role: 'filter', filterState: { steps: [] } },
      { kind: RENDER_KIND.GLYPH, texOrAtlasPage: 0 },
      { role: GROUP_ROLE_OPEN },
      { kind: 'backdrop-blur' },
      { kind: RENDER_KIND.TEXTURE_QUAD, texOrAtlasPage: 2 },
    ],
    boxes: [
      { itemIndex: 0, box: [0, 0, 1, 1] },
      { itemIndex: 3, box: [1, 1, 2, 2] },
      { itemIndex: 6, box: [2, 2, 3, 3] },
    ],
    textRuns: [{ instanceIndex: 3, text: 'a' }, { instanceIndex: 0, text: 'b' }],
    textDecorations: [{ itemIndex: 6, deco: 1 }],
    selectionHighlights: [{ itemIndex: 3, sel: 1 }],
    images: [{ itemIndex: 0, src: 'x' }],
    backgroundLayers: [
      { id: 'bg', layers: [{ itemIndex: 0 }, { itemIndex: 3 }] },
      { id: 'plain' },
      null,
    ],
  };
  const draw = createDrawRenderPlan(plan);
  assert.notEqual(draw, plan);
  assert.deepEqual(draw.items, [plan.items[0], plan.items[3], plan.items[6]]);
  assert.equal(draw.itemCount, 3);
  assert.deepEqual(draw.boxes, [
    { itemIndex: 0, box: [0, 0, 1, 1] },
    { itemIndex: 1, box: [1, 1, 2, 2] },
    { itemIndex: 2, box: [2, 2, 3, 3] },
  ]);
  assert.deepEqual(draw.textRuns, [{ instanceIndex: 1, text: 'a' }, { instanceIndex: 0, text: 'b' }]);
  assert.deepEqual(draw.textDecorations, [{ itemIndex: 2, deco: 1 }]);
  assert.deepEqual(draw.selectionHighlights, [{ itemIndex: 1, sel: 1 }]);
  assert.deepEqual(draw.images, [{ itemIndex: 0, src: 'x' }]);
  assert.deepEqual(draw.backgroundLayers, [
    { id: 'bg', layers: [{ itemIndex: 0 }, { itemIndex: 1 }] },
    { id: 'plain' },
  ]);
  assert.deepEqual(draw.texturePages, [0, 2]);
  // Non-integer indices pass through untouched, unknown keys are preserved.
  const passthrough = createDrawRenderPlan({
    items: [{ kind: RENDER_KIND.BOX }, { kind: RENDER_KIND.BACKDROP_BLUR }],
    boxes: [{ itemIndex: 1.5, keep: true }, { itemIndex: undefined }],
    extraField: 'kept',
  });
  assert.deepEqual(passthrough.boxes, [{ itemIndex: 1.5, keep: true }, { itemIndex: undefined }]);
  assert.equal(passthrough.extraField, 'kept');
});

test('createDrawRenderPlan: entries pointing at excluded markers keep their index', () => {
  const plan = {
    items: [{ kind: RENDER_KIND.BOX }, { kind: RENDER_KIND.BACKDROP_BLUR }],
    boxes: [{ itemIndex: 1 }],
    textRuns: 'not-an-array',
    backgroundLayers: null,
  };
  const draw = createDrawRenderPlan(plan);
  assert.deepEqual(draw.items, [plan.items[0]]);
  assert.deepEqual(draw.boxes, [{ itemIndex: 1 }]);
  assert.equal(draw.textRuns, 'not-an-array');
  assert.equal(draw.backgroundLayers, null);
  assert.deepEqual(draw.texturePages, [0]);
});

test('createDrawRenderPlan: excludeGroupContent removes group ranges and their mirrors', () => {
  const plan = {
    items: [
      { kind: RENDER_KIND.BOX, texOrAtlasPage: 1 },
      { role: GROUP_ROLE_OPEN },
      { kind: RENDER_KIND.BOX, texOrAtlasPage: 3 },
      { kind: RENDER_KIND.GLYPH, texOrAtlasPage: 1 },
      { role: GROUP_ROLE_CLOSE },
      { kind: RENDER_KIND.BOX, texOrAtlasPage: 'oops' },
    ],
    groups: [{ groupId: 'g', itemStart: 2, itemEnd: 4 }],
    boxes: [
      { itemIndex: 0 },
      { itemIndex: 2 },
      { itemIndex: 3 },
      { itemIndex: 5 },
    ],
    textRuns: [{ instanceIndex: 3, text: 'dropped' }, { instanceIndex: 5, text: 'kept' }],
    textDecorations: [{ itemIndex: 2 }],
    selectionHighlights: [{ itemIndex: 5 }],
    images: [{ itemIndex: 3 }],
    backgroundLayers: [
      { id: 'all-dropped', layers: [{ itemIndex: 2 }] },
      { id: 'mixed', layers: [{ itemIndex: 2 }, { itemIndex: 5 }] },
      { id: 'empty', layers: [] },
    ],
  };
  const draw = createDrawRenderPlan(plan, { excludeGroupContent: true });
  assert.deepEqual(draw.items, [plan.items[0], plan.items[5]]);
  assert.equal(draw.itemCount, 2);
  assert.deepEqual(draw.boxes, [{ itemIndex: 0 }, { itemIndex: 1 }]);
  assert.deepEqual(draw.textRuns, [{ instanceIndex: 1, text: 'kept' }]);
  assert.deepEqual(draw.textDecorations, []);
  assert.deepEqual(draw.selectionHighlights, [{ itemIndex: 1 }]);
  assert.deepEqual(draw.images, []);
  assert.deepEqual(draw.backgroundLayers, [
    { id: 'mixed', layers: [{ itemIndex: 1 }] },
    { id: 'empty', layers: [] },
  ]);
  assert.deepEqual(draw.texturePages, [0, 1]);

  // Option absent or false keeps group content in the draw view.
  const withoutOption = createDrawRenderPlan(plan);
  assert.deepEqual(withoutOption.items, [plan.items[0], plan.items[2], plan.items[3], plan.items[5]]);
  const explicitFalse = createDrawRenderPlan(plan, { excludeGroupContent: false });
  assert.deepEqual(explicitFalse.items, withoutOption.items);

  // Entries in non-array plans and malformed groups are tolerated.
  const noGroups = createDrawRenderPlan(
    { items: [{ kind: RENDER_KIND.BOX }, { role: GROUP_ROLE_OPEN }], groups: [{ itemStart: 1.5, itemEnd: 2 }, null] },
    { excludeGroupContent: true },
  );
  assert.deepEqual(noGroups.items, [{ kind: RENDER_KIND.BOX }]);
});

test('createDrawRenderPlan: repeated calls are deterministic and isolated', () => {
  const makePlan = () => ({
    items: [
      { kind: RENDER_KIND.BOX, texOrAtlasPage: 1 },
      { kind: RENDER_KIND.BACKDROP_BLUR, texOrAtlasPage: 2 },
      { kind: RENDER_KIND.GLYPH, texOrAtlasPage: 0 },
    ],
    boxes: [{ itemIndex: 0 }, { itemIndex: 2 }],
    textRuns: [{ instanceIndex: 2, text: 't' }],
    backgroundLayers: [{ layers: [{ itemIndex: 2 }] }],
  });
  const first = createDrawRenderPlan(makePlan());
  const second = createDrawRenderPlan(makePlan());
  assert.deepEqual(first, second);
  assert.notEqual(first.items, second.items);
  assert.notEqual(first.boxes, second.boxes);
  assert.notEqual(first.textRuns, second.textRuns);
  assert.notEqual(first.texturePages, second.texturePages);

  // Tampering with a returned view must not leak into the next projection.
  first.items.push({ kind: RENDER_KIND.BOX });
  first.boxes[0].itemIndex = 99;
  first.boxes.length = 0;
  first.textRuns[0].instanceIndex = -1;
  first.texturePages.sort((a, b) => b - a);
  first.itemCount = 0;
  const third = createDrawRenderPlan(makePlan());
  assert.deepEqual(third, second);
  assert.equal(third.itemCount, 2);
  assert.deepEqual(third.texturePages, [0, 1]);
});

test('RENDER_KIND enum stays frozen so hoisted kind lookup cannot drift', () => {
  assert.equal(Object.isFrozen(RENDER_KIND), true);
  assert.equal(RENDER_KIND.BACKDROP_BLUR, 8);
  assert.throws(() => {
    'use strict';
    RENDER_KIND.BACKDROP_BLUR = 1;
  }, TypeError);
  assert.equal(isBackdropBlurRenderItem({ kind: 8 }), true);
  assert.equal(isBackdropBlurRenderItem({ kind: 1 }), false);
});

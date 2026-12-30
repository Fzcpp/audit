import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  buildElementFilterState,
  buildRenderPlan,
  collectFilterItems,
  createDrawRenderPlan,
  isFilterRenderItem,
  packRenderPlan,
  renderPlanItemToInstanceFields,
} from '../../src/air-runtime/render-plan.mjs';
// NOTE: air-composite is deliberately not imported here —
// test/air-runtime/source-scan.test.mjs pins this directory's imports to
// contracts/runtime/style/assembly. The composite contract is pinned by
// stepwise values (matrices/alphas computed independently below and in the
// emission tests) instead of a cross-directory import.

const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });

function makeEl(tagName, opts = {}) {
  const node = {
    nodeType: 1,
    nodeId: opts.nodeId === undefined ? 1 : opts.nodeId,
    tagName: tagName.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: opts.textContent === undefined ? '' : opts.textContent,
    className: opts.className === undefined ? '' : opts.className,
    attributes: opts.attributes === undefined ? {} : opts.attributes,
    style: opts.style === undefined ? {} : opts.style,
    flags: opts.flags === undefined ? 0 : opts.flags,
  };
  for (const child of opts.children || []) appendNode(node, child);
  return node;
}

function appendNode(parent, child) {
  child.parentNode = parent;
  parent.childNodes.push(child);
  return child;
}

function makeDoc(children) {
  const node = {
    nodeType: 9,
    nodeId: 0,
    tagName: '#DOCUMENT',
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
  for (const child of children || []) appendNode(node, child);
  return node;
}

function resolveWith(resolver, nodes, viewport = VP) {
  const resolved = resolver.resolveTree(makeDoc(nodes), { viewport });
  return {
    styles: resolved.styles,
    sideTables: resolved.sideTables,
    styleOf: (node) => resolved.styles.get(node) || null,
    styleRecordV2Of: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo),
    styleRecordV2SideTables: resolved.sideTablesV2,
    extrasOf: (node) => resolver.getBoxExtras(node),
  };
}

function planFor(styleByNode, root, extra = {}) {
  return buildRenderPlan({
    root,
    styleOf: (node) => styleByNode.get(node) || {},
    layoutOf: () => ({ x: 10, y: 20, width: 100, height: 50 }),
    viewport: VP,
    ...extra,
  });
}

test('m851: buildElementFilterState matches the air-composite buildFilterState contract', () => {
  const chain = [
    { type: 'brightness', value: 1.5 },
    { type: 'grayscale', value: 1 },
    { type: 'opacity', value: 0.6 },
  ];
  const state = buildElementFilterState(chain);
  assert.ok(state, 'color-matrix + opacity chain builds a state');
  assert.deepEqual(state.steps.map((s) => s.name), ['brightness', 'grayscale']);
  // Independent contract values (air-composite filters.mjs): brightness(v)
  // is diag(v); grayscale(1) is the luma-weighted matrix with inv = 0.
  assert.deepEqual(state.steps[0].matrix, [1.5, 0, 0, 0, 1.5, 0, 0, 0, 1.5]);
  assert.deepEqual(state.steps[0].offset, [0, 0, 0]);
  assert.deepEqual(state.steps[1].matrix, [
    0.2126, 0.7152, 0.0722,
    0.2126, 0.7152, 0.0722,
    0.2126, 0.7152, 0.0722,
  ]);
  assert.deepEqual(state.steps[1].offset, [0, 0, 0]);
  assert.equal(state.alpha, 0.6, 'opacity() folds into filterAlpha, never a matrix step');
  assert.equal(state.filterAlpha, 0.6);
  assert.equal(state.clampEachStep, true);
  assert.equal(state.stepCount, 2);
  assert.equal(state.truncated, false);
  assert.equal(state.needsOffscreenPass, false);
  assert.ok(Array.isArray(state.matrix) && state.matrix.length === 9, 'composed matrix present');
  // Stepwise composition: brightness scales the luma matrix to 1.5x.
  assert.equal(state.matrix[0], 1.5 * 0.2126);

  const withBlur = buildElementFilterState([
    { type: 'contrast', value: 1.2 },
    { type: 'blur', value: 3 },
  ]);
  assert.equal(withBlur.blurPx, 3, 'blur radius surfaces as blurPx');
  assert.equal(withBlur.needsOffscreenPass, true, 'blur needs the offscreen pass');
  assert.deepEqual(withBlur.steps.map((s) => s.name), ['contrast']);
});

test('m851: identity-only, empty and unsupported-only chains build no state', () => {
  assert.equal(buildElementFilterState([]), null);
  assert.equal(buildElementFilterState(null), null);
  assert.equal(buildElementFilterState(undefined), null);
  assert.equal(buildElementFilterState([{ type: 'brightness', value: 1 }]), null, 'brightness(1) is identity');
  assert.equal(buildElementFilterState([{ type: 'grayscale', value: 0 }]), null, 'grayscale(0) is identity');
  assert.equal(buildElementFilterState([{ type: 'opacity', value: 1 }]), null, 'opacity(1) is identity');
  assert.equal(buildElementFilterState([{ type: 'blur', value: 0 }]), null, 'blur(0) is identity');
  assert.equal(buildElementFilterState([{ type: 'hue-rotate', value: 0 }]), null, 'hue-rotate(0) is identity');
  assert.equal(buildElementFilterState([{ type: 'url', url: '#f' }]), null, 'url-only chain is unsupported-only');
  assert.equal(buildElementFilterState([{ type: 'brightness', value: 'garbage' }]), null, 'hostile values fail closed');
  assert.equal(buildElementFilterState('brightness(2)'), null, 'non-array input fails closed');
  // A real step plus identity steps still paints (identity steps ride along).
  const mixed = buildElementFilterState([{ type: 'brightness', value: 1 }, { type: 'sepia', value: 0.5 }]);
  assert.ok(mixed, 'sepia(0.5) carries paint work');
  assert.equal(mixed.steps.length, 2);
});

test('m851: drop-shadow and url entries flag needsOffscreenPass / unsupported like the composite builder', () => {
  const shadow = buildElementFilterState([
    { type: 'drop-shadow', offsetX: 0, offsetY: 5, blur: 6, color: { r: 0, g: 0, b: 0, a: 0.35 } },
  ]);
  assert.ok(shadow, 'drop-shadow alone carries paint work');
  assert.equal(shadow.needsOffscreenPass, true);
  assert.equal(shadow.supported, false);
  assert.deepEqual(shadow.unsupported, ['drop-shadow']);
  assert.equal(shadow.steps.length, 0);

  const withUrl = buildElementFilterState([
    { type: 'url', url: '#goo' },
    { type: 'brightness', value: 2 },
  ]);
  assert.deepEqual(withUrl.steps.map((s) => s.name), ['brightness']);
  assert.deepEqual(withUrl.unsupported, ['url']);
  assert.equal(withUrl.supported, false);
});

test('m851: element filter emits one LAYER_QUAD composite item after its own paint, before descendants', () => {
  const child = makeEl('div', { nodeId: 8 });
  const root = makeEl('div', { nodeId: 7, children: [child] });
  const styles = new Map([
    [root, { bgColor: [1, 0, 0, 1], filter: [{ type: 'brightness', value: 1.5 }, { type: 'grayscale', value: 1 }] }],
    [child, { bgColor: [0, 1, 0, 1] }],
  ]);
  const plan = planFor(styles, root);
  assert.deepEqual(plan.items.map((i) => i.role), ['background', 'filter', 'background']);
  const item = plan.items[1];
  assert.equal(item.kind, RENDER_KIND.LAYER_QUAD);
  assert.equal(item.nodeId, 7);
  assert.deepEqual(item.rect, [10, 20, 100, 50]);
  assert.deepEqual(item.bounds, [10, 20, 100, 50]);
  assert.deepEqual(item.extra, [0, 0, 0, 0], 'no blur in this chain');
  assert.deepEqual(item.uvRect, [0, 0, 1, 1]);
  assert.deepEqual(item.color, [1, 1, 1, 1]);
  assert.equal(item.opacity, 1);
  // Stepwise descriptor: per-step matrices with clamp-each-step semantics.
  assert.equal(item.filterState.kind, undefined, 'buildFilterState state (no descriptor kind)');
  assert.deepEqual(item.filterState.steps.map((s) => s.name), ['brightness', 'grayscale']);
  assert.equal(item.filterState.clampEachStep, true);
  assert.equal(item.filterState.alpha, 1);
  for (const step of item.filterState.steps) {
    assert.equal(step.matrix.length, 9);
    assert.equal(step.offset.length, 3);
  }
  // The `filter` alias carries the group-layer passthrough shape { steps, alpha, ... }.
  assert.deepEqual(item.filter.steps.map((s) => s.name), ['brightness', 'grayscale']);
  assert.equal(item.filter.alpha, 1);
  assert.equal(item.filter.filterAlpha, 1);
  assert.equal(item.filter.state, item.filterState, 'alias state is the same cloned descriptor');
  // Painted items keep the parsed chain metadata (unchanged legacy behaviour).
  assert.deepEqual(plan.items[0].filter, [
    { type: 'brightness', value: 1.5 },
    { type: 'grayscale', value: 1 },
  ]);
  assert.equal('filter' in plan.items[2], false, 'unfiltered child carries no filter metadata');
  // Mirror at full-plan index.
  assert.equal(plan.filters.length, 1);
  assert.equal(plan.filters[0].nodeId, 7);
  assert.equal(plan.filters[0].itemIndex, 1);
  assert.deepEqual(plan.filters[0].bounds, [10, 20, 100, 50]);
  assert.equal(plan.filters[0].blur, 0);
  assert.equal(plan.filters[0].needsOffscreenPass, false);
  // Helpers agree with the emission.
  assert.equal(isFilterRenderItem(item), true);
  assert.equal(isFilterRenderItem(plan.items[0]), false);
  assert.deepEqual(collectFilterItems(plan).map((e) => e.itemIndex), [1]);
});

test('m851: blur + opacity + drop-shadow chains carry blurPx, filterAlpha and offscreen flags into the item + mirror', () => {
  const root = makeEl('div', { nodeId: 7 });
  const styles = new Map([[root, {
    bgColor: [0, 0, 1, 1],
    filter: [
      { type: 'blur', value: 4 },
      { type: 'opacity', value: 0.5 },
      { type: 'drop-shadow', offsetX: 2, offsetY: 2, blur: 3, color: { r: 0, g: 0, b: 0, a: 1 } },
    ],
  }]]);
  const plan = planFor(styles, root);
  const item = plan.items.find((i) => i.role === 'filter');
  assert.ok(item, 'filter item emitted');
  assert.deepEqual(item.extra, [4, 0, 0, 0], 'extra[0] is the blur radius like BACKDROP_BLUR');
  assert.equal(item.blur, 4);
  assert.equal(item.filterState.blurPx, 4);
  assert.equal(item.filterState.alpha, 0.5, 'opacity() folds into filterAlpha ahead of steps');
  assert.equal(item.filterState.needsOffscreenPass, true);
  assert.deepEqual(item.filterState.steps, [], 'opacity/blur/drop-shadow consume no matrix steps');
  assert.equal(plan.filters[0].blur, 4);
  assert.equal(plan.filters[0].filterAlpha, 0.5);
  assert.equal(plan.filters[0].needsOffscreenPass, true);
});

test('m851: real resolver filter declarations drive emission (brightness/grayscale/drop-shadow/blur corpus shapes)', () => {
  const resolver = new StyleResolver();
  resolver.setRules([{
    selector: '.card',
    declarations: {
      backgroundColor: '#336699',
      filter: 'brightness(1.2) drop-shadow(0 5px 6px rgba(0, 0, 0, 0.35))',
    },
  }, {
    selector: '.ghost',
    declarations: { backgroundColor: '#ffffff', filter: 'grayscale(100%) opacity(50%)' },
  }, {
    selector: '.soft',
    declarations: { backgroundColor: '#000000', filter: 'blur(6px)' },
  }]);
  const card = makeEl('div', { nodeId: 11, className: 'card' });
  const ghost = makeEl('div', { nodeId: 12, className: 'ghost' });
  const soft = makeEl('div', { nodeId: 13, className: 'soft' });
  const root = makeEl('div', { nodeId: 10, children: [card, ghost, soft] });
  const resolved = resolveWith(resolver, [root]);
  const plan = buildRenderPlan({
    root,
    styleOf: resolved.styleOf,
    styleRecordV2Of: resolved.styleRecordV2Of,
    styleRecordV2SideTables: resolved.styleRecordV2SideTables,
    layoutOf: () => ({ x: 0, y: 0, width: 80, height: 40 }),
    boxExtrasOf: resolved.extrasOf,
    viewport: VP,
  });
  const byNode = new Map();
  for (const entry of plan.filters) byNode.set(entry.nodeId, entry);
  assert.equal(byNode.size, 3, 'all three corpus filter shapes emit');
  const cardItem = plan.items.find((i) => i.role === 'filter' && i.nodeId === 11);
  assert.deepEqual(cardItem.filterState.steps.map((s) => s.name), ['brightness']);
  assert.equal(cardItem.filterState.needsOffscreenPass, true, 'drop-shadow needs the offscreen pass');
  assert.match(cardItem.filterState.unsupported.join(','), /drop-shadow/);
  const ghostItem = plan.items.find((i) => i.role === 'filter' && i.nodeId === 12);
  assert.deepEqual(ghostItem.filterState.steps.map((s) => s.name), ['grayscale']);
  assert.equal(ghostItem.filterState.alpha, 0.5);
  const softItem = plan.items.find((i) => i.role === 'filter' && i.nodeId === 13);
  assert.equal(softItem.filterState.blurPx, 6);
  assert.deepEqual(softItem.extra, [6, 0, 0, 0]);
  // Deterministic: rebuilding the same plan reproduces the same filter items.
  const again = buildRenderPlan({
    root,
    styleOf: resolved.styleOf,
    styleRecordV2Of: resolved.styleRecordV2Of,
    styleRecordV2SideTables: resolved.styleRecordV2SideTables,
    layoutOf: () => ({ x: 0, y: 0, width: 80, height: 40 }),
    boxExtrasOf: resolved.extrasOf,
    viewport: VP,
  });
  assert.deepEqual(
    again.items.filter((i) => i.role === 'filter').map((i) => [i.nodeId, i.filterState.steps.map((s) => s.name), i.filterState.alpha]),
    plan.items.filter((i) => i.role === 'filter').map((i) => [i.nodeId, i.filterState.steps.map((s) => s.name), i.filterState.alpha]),
  );
});

test('m851: no-filter, identity-filter and culled elements stay byte-identical (no items, empty mirror)', () => {
  const child = makeEl('div', { nodeId: 8 });
  const root = makeEl('div', { nodeId: 7, children: [child] });
  const plain = new Map([[root, { bgColor: [1, 0, 0, 1] }], [child, { bgColor: [0, 1, 0, 1] }]]);
  const plainPlan = planFor(plain, root);
  assert.deepEqual(plainPlan.filters, []);
  assert.equal(plainPlan.items.some((i) => i.role === 'filter'), false);
  for (const item of plainPlan.items) {
    assert.equal(Object.prototype.hasOwnProperty.call(item, 'filterState'), false, 'no filterState without a filter');
  }

  const identity = new Map([
    [root, { bgColor: [1, 0, 0, 1], filter: [{ type: 'brightness', value: 1 }, { type: 'blur', value: 0 }] }],
    [child, { bgColor: [0, 1, 0, 1] }],
  ]);
  const identityPlan = planFor(identity, root);
  assert.deepEqual(identityPlan.filters, [], 'identity chain emits no composite item');
  assert.equal(identityPlan.items.length, plainPlan.items.length, 'item count unchanged vs no-filter plan');

  const culledRoot = makeEl('div', { nodeId: 9 });
  const culled = new Map([[culledRoot, { filter: [{ type: 'brightness', value: 2 }] }]]);
  const culledPlan = buildRenderPlan({
    root: culledRoot,
    styleOf: (node) => culled.get(node) || {},
    layoutOf: () => ({ x: 0, y: 0, width: 0, height: 0 }),
    viewport: VP,
  });
  assert.deepEqual(culledPlan.filters, [], 'zero-size element paints nothing, filtered or not');
  assert.equal(culledPlan.items.length, 0);

  // Draw view: plans without filter/backdrop items keep their reference.
  assert.equal(createDrawRenderPlan(plainPlan), plainPlan);
  assert.equal(createDrawRenderPlan(identityPlan), identityPlan);
});

test('m851: createDrawRenderPlan excludes filter items like backdrop-blur and remaps indices; pack maps the item', () => {
  const child = makeEl('div', { nodeId: 8 });
  const root = makeEl('div', { nodeId: 7, children: [child] });
  const styles = new Map([
    [root, { bgColor: [1, 0, 0, 1], filter: [{ type: 'brightness', value: 1.5 }], backdropBlur: 3 }],
    [child, { bgColor: [0, 1, 0, 1] }],
  ]);
  const plan = planFor(styles, root);
  assert.deepEqual(plan.items.map((i) => i.role), ['backdrop-blur', 'background', 'filter', 'background']);
  assert.deepEqual(plan.items.map((i) => i.kind), [
    RENDER_KIND.BACKDROP_BLUR,
    RENDER_KIND.BOX,
    RENDER_KIND.LAYER_QUAD,
    RENDER_KIND.BOX,
  ]);
  assert.equal(plan.backdropBlurs[0].itemIndex, 0, 'backdrop mirror points at the leading BACKDROP_BLUR item');
  assert.equal(plan.filters[0].itemIndex, 2, 'filter mirror stays at the LAYER_QUAD slot after own paint');
  const draw = createDrawRenderPlan(plan);
  assert.notEqual(draw, plan, 'composite items present -> derived draw view');
  assert.deepEqual(draw.items.map((i) => i.role), ['background', 'background']);
  assert.deepEqual(draw.boxes.map((b) => b.itemIndex), [0, 1], 'box indices remapped past both composite items');
  assert.equal(draw.filters, plan.filters, 'filters mirror kept at full-plan indices');
  assert.equal(draw.backdropBlurs, plan.backdropBlurs, 'backdrop mirror kept');
  assert.equal(draw.itemCount, 2);
  // Direct packing maps the filter item like any texture kind (composite
  // consumers pack the full plan); the draw view never contains it.
  const packed = packRenderPlan(plan);
  assert.equal(packed.instanceCount, 4);
  const fields = renderPlanItemToInstanceFields(plan.items[2]);
  assert.equal(fields.aParams[0], RENDER_KIND.LAYER_QUAD);
  assert.deepEqual(fields.aExtra, [0, 0, 0, 0]);
  assert.deepEqual(fields.aPosSize, [10, 20, 100, 50]);
  const drawPacked = packRenderPlan(draw);
  assert.equal(drawPacked.instanceCount, 2, 'draw view packs only drawable items');
});

test('m851: pseudo-element filter emits with the pseudo mirror field', () => {
  const origin = makeEl('div', { nodeId: 21 });
  const plan = buildRenderPlan({
    root: origin,
    styleOf: () => ({ bgColor: [1, 1, 1, 1] }),
    layoutOf: () => ({ x: 0, y: 0, width: 60, height: 40 }),
    pseudoElements: [{
      originNode: origin,
      pseudo: '::before',
      style: { bgColor: [1, 0, 0, 1], filter: [{ type: 'sepia', value: 0.8 }] },
      layoutBox: { x: 0, y: 0, width: 20, height: 20 },
      content: '',
    }],
    viewport: VP,
  });
  const item = plan.items.find((i) => i.role === 'filter');
  assert.ok(item, 'pseudo filter item emitted');
  assert.equal(item.pseudo, '::before');
  assert.equal(item.nodeId, 21);
  assert.deepEqual(item.filterState.steps.map((s) => s.name), ['sepia']);
  assert.equal(plan.filters.length, 1);
  assert.equal(plan.filters[0].pseudo, '::before');
  assert.equal(plan.filters[0].itemIndex, plan.items.indexOf(item));
});

test('m851: chains over FILTER_MAX_OPS truncate to 8 steps with the chain>8 unsupported flag', () => {
  const chain = Array.from({ length: 10 }, () => ({ type: 'brightness', value: 1.1 }));
  const state = buildElementFilterState(chain);
  assert.ok(state);
  assert.equal(state.steps.length, 8);
  assert.equal(state.truncated, true);
  assert.equal(state.supported, false);
  assert.ok(state.unsupported.includes('chain>8'));
});

test('m851: aggressive negative/overflow clip ancestor still emits the filter item (clip-relative emission)', () => {
  const child = makeEl('div', { nodeId: 31 });
  const root = makeEl('div', { nodeId: 30, children: [child] });
  const styles = new Map([
    [root, { bgColor: [1, 1, 1, 1], overflow: 'hidden' }],
    [child, { bgColor: [1, 0, 0, 1], filter: [{ type: 'contrast', value: 1.4 }] }],
  ]);
  const rects = new Map([[root, { x: 100, y: 100, width: 200, height: 200 }], [child, { x: 120, y: 120, width: 50, height: 50 }]]);
  const plan = buildRenderPlan({
    root,
    styleOf: (node) => styles.get(node) || {},
    layoutOf: (node) => rects.get(node),
    viewport: VP,
  });
  const item = plan.items.find((i) => i.role === 'filter');
  assert.ok(item, 'filtered child inside a clipping ancestor emits');
  assert.deepEqual(item.bounds, [120, 120, 50, 50]);
  assert.deepEqual(item.clipRect, [100, 100, 200, 200], 'overflow clip stays on the item like other element paint');
  assert.deepEqual(item.filterState.steps.map((s) => s.name), ['contrast']);
});

test('m851 r2 (P2-B): accessor/Proxy-hostile filter entries fail closed to null and never throw', () => {
  const badType = {};
  Object.defineProperty(badType, 'type', { get() { throw new Error('boom-type'); } });
  const badValue = { type: 'brightness', value: 2 };
  Object.defineProperty(badValue, 'value', { get() { throw new Error('boom-value'); } });
  const proxyEntry = new Proxy({ type: 'brightness', value: 2 }, {
    get(target, prop) {
      if (prop === 'type' || prop === 'value') throw new Error('boom-proxy-get');
      return target[prop];
    },
    ownKeys() { throw new Error('boom-proxy-ownKeys'); },
  });
  const proxyArray = new Proxy([{ type: 'brightness', value: 2 }], {
    get(target, prop) {
      if (prop === 'length' || prop === '0') throw new Error('boom-proxy-array');
      return target[prop];
    },
  });
  assert.doesNotThrow(() => buildElementFilterState([badType]), 'throwing type accessor');
  assert.equal(buildElementFilterState([badType]), null);
  assert.doesNotThrow(() => buildElementFilterState([badValue]), 'throwing value accessor');
  assert.equal(buildElementFilterState([badValue]), null);
  assert.doesNotThrow(() => buildElementFilterState([proxyEntry]), 'Proxy entry');
  assert.equal(buildElementFilterState([proxyEntry]), null);
  assert.doesNotThrow(() => buildElementFilterState(proxyArray), 'Proxy array');
  assert.equal(buildElementFilterState(proxyArray), null);
  assert.equal(
    buildElementFilterState([{ type: 'brightness', value: 2 }, badValue]),
    null,
    'one hostile entry fails the whole chain closed (no partial state)',
  );

  // Plan level: the hostile chain must not abort buildRenderPlan. The legacy
  // chain metadata also degrades (normalizeFilterChain -> []), so the hostile
  // plan is identical to the same element with no filter at all.
  const plainRoot = makeEl('div', { nodeId: 41 });
  const plainStyles = new Map([[plainRoot, { bgColor: [1, 0, 0, 1] }]]);
  const hostileRoot = makeEl('div', { nodeId: 41 });
  const hostileStyles = new Map([[hostileRoot, { bgColor: [1, 0, 0, 1], filter: [badValue] }]]);
  let hostilePlan = null;
  assert.doesNotThrow(() => { hostilePlan = planFor(hostileStyles, hostileRoot); }, 'hostile chain does not abort the frame build');
  const plainPlan = planFor(plainStyles, plainRoot);
  assert.deepEqual(hostilePlan.filters, [], 'no composite filter item for a hostile chain');
  assert.equal(hostilePlan.items.some((i) => i.role === 'filter'), false);
  assert.deepEqual(hostilePlan.items, plainPlan.items, 'hostile-filter plan is byte-identical to the no-filter plan');
});

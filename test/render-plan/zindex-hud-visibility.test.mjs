// failing-first: HUD `z-index:10` must paint above later DOM siblings with
// `z-index:auto` (CSS 2.1 Appendix E layering), nested stacking contexts must
// not leak child z-index across the context boundary, and visibility
// vocabularies (`visible:false`, `visibility:'hidden'`, `opacity:0`,
// `display:'none'`) must suppress paint consistently in order.mjs and
// visibility.mjs. Harness fields mirror the real callers:
// scene-builder._buildPlanItem emits {id, slotId, orderPath:[compOrder,
// localOrder], positioned, zIndex:_itemZIndex, zClass, visible}
// and draw-plan-from-soa emits {id, slotId, orderPath, positioned,
// zIndex?, zClass?, opacity?, visible}. Self-contained; no shared fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDrawPlan, compareDrawItems, planItemIds } from '../../src/render-plan/order.mjs';
import { cullItemsByViewport } from '../../src/render-plan/visibility.mjs';

let autoSlot = 9000;
function mk(overrides = {}) {
  const slotId = overrides.slotId !== undefined ? overrides.slotId : autoSlot++;
  const item = {
    id: overrides.id !== undefined ? overrides.id : `item-${slotId}`,
    slotId,
    orderPath: [slotId],
    positioned: false,
    subOrder: 0,
    renderGroupChain: [],
    passIsland: null,
    programFamily: 'vec-a',
    blendMode: 'straight-alpha',
    textureSet: 0,
    clipSetId: 0,
    scissorId: 0,
    primitiveKind: 'rect',
    primMode: 0,
    visible: true,
    ...overrides,
  };
  return item;
}

function paintIds(items, opts) {
  return planItemIds(buildDrawPlan(items, opts));
}

// --- z-index / positioned bucket (Appendix E) --------------------------------

test('positioned zIndex:10 paints above later positioned zIndex:auto sibling (HUD clock)', () => {
  const hud = mk({ id: 'hud', slotId: 9101, orderPath: [0], positioned: true, zIndex: 10 });
  const overlay = mk({ id: 'overlay', slotId: 9102, orderPath: [1], positioned: true });
  assert.deepEqual(paintIds([hud, overlay]), ['overlay', 'hud']);
  assert.deepEqual(paintIds([overlay, hud]), ['overlay', 'hud']);
  assert.ok(compareDrawItems(hud, overlay) > 0);
  assert.ok(compareDrawItems(overlay, hud) < 0);
});

test('positioned auto (zIndex 0 slot) paints above non-positioned sibling', () => {
  const positionedAuto = mk({ id: 'posAuto', slotId: 9111, orderPath: [0], positioned: true });
  const flow = mk({ id: 'flow', slotId: 9112, orderPath: [1], positioned: false });
  assert.deepEqual(paintIds([positionedAuto, flow]), ['flow', 'posAuto']);
});

test('string zClass positive paints above positioned zIndex:0 and auto', () => {
  // scene-builder `_itemZIndex` maps 'positive' -> 1 while builder items also
  // carry zClass:'positive'; order.mjs must treat it as positive everywhere.
  const strPos = mk({ id: 'strPos', slotId: 9121, orderPath: [0], positioned: true, zClass: 'positive' });
  const z0 = mk({ id: 'z0', slotId: 9122, orderPath: [1], positioned: true, zIndex: 0 });
  const auto = mk({ id: 'auto', slotId: 9123, orderPath: [2], positioned: true });
  delete auto.zIndex;
  assert.deepEqual(paintIds([strPos, z0, auto]), ['z0', 'auto', 'strPos']);
  assert.ok(compareDrawItems(strPos, z0) > 0, 'string positive > explicit zIndex 0');
  assert.ok(compareDrawItems(strPos, auto) > 0, 'string positive > auto');
  // A numeric zIndex below the string-positive representative still wins/loses correctly.
  const z2 = mk({ id: 'z2', slotId: 9124, orderPath: [3], positioned: true, zIndex: 2 });
  assert.deepEqual(paintIds([strPos, z2]), ['strPos', 'z2'],
    'string positive acts as the canonical +1 class below explicit zIndex:2');
});

test('numeric zIndex orders positioned siblings numerically (auto = 0)', () => {
  const z10 = mk({ id: 'z10', slotId: 9131, orderPath: [0], positioned: true, zIndex: 10 });
  const z2 = mk({ id: 'z2', slotId: 9132, orderPath: [1], positioned: true, zIndex: 2 });
  const auto = mk({ id: 'auto', slotId: 9133, orderPath: [2], positioned: true });
  delete auto.zIndex;
  assert.deepEqual(paintIds([z10, z2, auto]), ['auto', 'z2', 'z10']);
});

test('negative zIndex paints behind positioned zIndex:0 sibling', () => {
  const neg = mk({ id: 'neg', slotId: 9141, orderPath: [0], positioned: true, zIndex: -1 });
  const z0 = mk({ id: 'z0', slotId: 9142, orderPath: [1], positioned: true, zIndex: 0 });
  assert.deepEqual(paintIds([neg, z0]), ['neg', 'z0']);
  assert.ok(compareDrawItems(neg, z0) < 0);
});

test('zIndex has no effect on non-positioned items (CSS: applies only to positioned / flex / grid)', () => {
  const nz10 = mk({ id: 'nz10', slotId: 9151, orderPath: [0], positioned: false, zIndex: 10 });
  const plain = mk({ id: 'plain', slotId: 9152, orderPath: [1], positioned: false });
  delete plain.zIndex;
  assert.deepEqual(paintIds([nz10, plain]), ['nz10', 'plain'],
    'both flow: DOM/tree order decides, zIndex ignored');
  const nzNeg = mk({ id: 'nzNeg', slotId: 9153, orderPath: [1], positioned: false, zIndex: -1 });
  const plain2 = mk({ id: 'plain2', slotId: 9154, orderPath: [0], positioned: false });
  delete plain2.zIndex;
  assert.deepEqual(paintIds([plain2, nzNeg]), ['plain2', 'nzNeg'],
    'negative zIndex on flow item must not drop it behind');
  assert.ok(compareDrawItems(nz10, plain) < 0);
  assert.ok(compareDrawItems(plain2, nzNeg) < 0);
});

test('non-positioned zClass strings keep engine phase labels (host-relative phases preserved)', () => {
  // zClass on flow items is the engine's internal phase vocabulary (negative fills paint
  // in the negative phase inside their host), not a CSS-literal z-index: a lone string
  // positive sibling therefore still paints after a plain flow sibling. The CSS-literal
  // inertness above applies to lone numeric zIndex fields.
  const negStr = mk({ id: 'negStr', slotId: 9161, orderPath: [0], positioned: false, zClass: 'negative' });
  const flow = mk({ id: 'flow', slotId: 9162, orderPath: [1], positioned: false });
  delete flow.zClass;
  assert.deepEqual(paintIds([negStr, flow]), ['negStr', 'flow']);
  const posStr = mk({ id: 'posStr', slotId: 9163, orderPath: [0], positioned: false, zClass: 'positive' });
  const flow2 = mk({ id: 'flow2', slotId: 9164, orderPath: [1], positioned: false });
  delete flow2.zClass;
  assert.deepEqual(paintIds([posStr, flow2]), ['flow2', 'posStr']);
});

test('nested stacking context: zIndex:999 child cannot escape zIndex:0 parent above zIndex:1 sibling', () => {
  const ctxA = mk({ id: 'ctxA', slotId: 9171, orderPath: [0], positioned: true, zIndex: 0 });
  const child999 = mk({ id: 'child999', slotId: 9172, orderPath: [0, 0], positioned: true, zIndex: 999 });
  const ctxB = mk({ id: 'ctxB', slotId: 9173, orderPath: [1], positioned: true, zIndex: 1 });
  assert.deepEqual(paintIds([ctxB, child999, ctxA]), ['ctxA', 'child999', 'ctxB']);
  // And the mirror: child of the zIndex:1 context stays inside it.
  const ctxB2 = mk({ id: 'ctxB2', slotId: 9174, orderPath: [1], positioned: true, zIndex: 1 });
  const childB = mk({ id: 'childB', slotId: 9175, orderPath: [1, 0], positioned: true, zIndex: -5 });
  const ctxA2 = mk({ id: 'ctxA2', slotId: 9176, orderPath: [0], positioned: true, zIndex: 0 });
  assert.deepEqual(paintIds([childB, ctxB2, ctxA2]), ['ctxA2', 'ctxB2', 'childB']);
});

test('DOM paint-order tie-break: equal zIndex siblings keep tree order, input order independent', () => {
  const a = mk({ id: 'a', slotId: 9181, orderPath: [0], positioned: true, zIndex: 5 });
  const b = mk({ id: 'b', slotId: 9182, orderPath: [1], positioned: true, zIndex: 5 });
  assert.deepEqual(paintIds([a, b]), ['a', 'b']);
  assert.deepEqual(paintIds([b, a]), ['a', 'b']);
  const c = mk({ id: 'c', slotId: 9183, orderPath: [0], positioned: true });
  const d = mk({ id: 'd', slotId: 9184, orderPath: [1], positioned: true });
  delete c.zIndex; delete d.zIndex;
  assert.deepEqual(paintIds([d, c]), ['c', 'd'], 'path index (DOM order) tie-breaks auto siblings');
});

// --- visibility vocabularies ---------------------------------------------------

test('buildDrawPlan skips visibility:hidden, opacity:0 and display:none paints (hiddenCount)', () => {
  const cases = [
    ['visibility-string', { visibility: 'hidden' }],
    ['visibility-collapse', { visibility: 'collapse' }],
    ['opacity-zero', { opacity: 0 }],
    ['display-none', { display: 'none' }],
    ['visible-false', { visible: false }],
  ];
  for (const [name, extra] of cases) {
    const slotBase = 9200 + name.length * 10;
    const hidden = mk({ id: `hid-${name}`, slotId: slotBase, orderPath: [0], ...extra });
    const shown = mk({ id: `shown-${name}`, slotId: slotBase + 1, orderPath: [1] });
    const plan = buildDrawPlan([hidden, shown]);
    assert.deepEqual(planItemIds(plan), [`shown-${name}`], `${name} suppressed`);
    assert.equal(plan.stats.hiddenCount, 1, `${name} counted hidden`);
    assert.equal(plan.stats.instanceCount, 1);
  }
});

test('buildDrawPlan keeps visibility:visible / opacity>0 / display:block paints', () => {
  const a = mk({ id: 'vis', slotId: 9301, orderPath: [0], visibility: 'visible' });
  const b = mk({ id: 'op', slotId: 9302, orderPath: [1], opacity: 0.5 });
  const c = mk({ id: 'blk', slotId: 9303, orderPath: [2], display: 'block' });
  const plan = buildDrawPlan([a, b, c]);
  assert.deepEqual(planItemIds(plan), ['vis', 'op', 'blk']);
  assert.equal(plan.stats.hiddenCount, 0);
});

test('hidden HUD item does not bury or block a later sibling (paint order preserved)', () => {
  const first = mk({ id: 'first', slotId: 9311, orderPath: [0] });
  const hiddenHud = mk({ id: 'hiddenHud', slotId: 9312, orderPath: [1], positioned: true, zIndex: 10, visibility: 'hidden' });
  const last = mk({ id: 'last', slotId: 9313, orderPath: [2] });
  assert.deepEqual(paintIds([first, hiddenHud, last]), ['first', 'last']);
});

test('cullItemsByViewport culls hidden vocabularies with reason hidden', () => {
  const vp = { width: 100, height: 100 };
  const cases = [
    { id: 'vh', slotId: 9401, rect: [0, 0, 10, 10], visibility: 'hidden' },
    { id: 'vc', slotId: 9402, rect: [0, 0, 10, 10], visibility: 'collapse' },
    { id: 'op0', slotId: 9403, rect: [0, 0, 10, 10], opacity: 0 },
    { id: 'dn', slotId: 9404, rect: [0, 0, 10, 10], display: 'none' },
    { id: 'vf', slotId: 9405, rect: [0, 0, 10, 10], visible: false },
  ];
  for (const item of cases) {
    const r = cullItemsByViewport([item], vp, { cullMargin: 0 });
    assert.deepEqual(r.visible, [], `${item.id} culled`);
    assert.equal(r.culled.length, 1);
    assert.equal(r.culled[0].reason, 'hidden', `${item.id} reason hidden`);
    assert.equal(r.culled[0].id, item.id);
    assert.equal(r.culled[0].slotId, item.slotId);
  }
  const shown = [
    { id: 'vis', slotId: 9411, rect: [0, 0, 10, 10], visibility: 'visible' },
    { id: 'op', slotId: 9412, rect: [0, 0, 10, 10], opacity: 0.5 },
    { id: 'blk', slotId: 9413, rect: [0, 0, 10, 10], display: 'block' },
  ];
  const r2 = cullItemsByViewport(shown, vp, { cullMargin: 0 });
  assert.deepEqual(r2.visible.map((i) => i.id), ['vis', 'op', 'blk']);
  assert.equal(r2.culledCount, 0);
});

test('caller contract: scene-builder style opacity 0 maps to visible:false and stays hidden in both layers', () => {
  // scene-builder._effectiveItemVisible returns false for opacity<=0, so
  // _buildPlanItem emits visible:false. A raw opacity:0 item handed straight
  // to order/visibility must behave identically (defense in depth).
  const viaCaller = mk({ id: 'viaCaller', slotId: 9501, orderPath: [0], visible: false, opacity: 0 });
  const viaRaw = mk({ id: 'viaRaw', slotId: 9502, orderPath: [1], opacity: 0 });
  const shown = mk({ id: 'shown', slotId: 9503, orderPath: [2] });
  const plan = buildDrawPlan([viaCaller, viaRaw, shown]);
  assert.deepEqual(planItemIds(plan), ['shown']);
  assert.equal(plan.stats.hiddenCount, 2);
  const cull = cullItemsByViewport(
    [{ id: 'viaRaw', slotId: 9502, rect: [0, 0, 10, 10], opacity: 0 },
     { id: 'shown', slotId: 9503, rect: [0, 0, 10, 10] }],
    { width: 100, height: 100 }, { cullMargin: 0 });
  assert.deepEqual(cull.visible.map((i) => i.id), ['shown']);
  assert.equal(cull.culled[0].reason, 'hidden');
});

test('offscreen culling still applies to otherwise-visible HUD items', () => {
  const hud = mk({ id: 'hud', slotId: 9511, orderPath: [0], positioned: true, zIndex: 10, rect: [0, 0, 10, 10] });
  const far = mk({ id: 'far', slotId: 9512, orderPath: [1], rect: [500, 500, 10, 10] });
  const r = cullItemsByViewport([far, hud], { width: 100, height: 100 }, { cullMargin: 0 });
  assert.deepEqual(r.visible.map((i) => i.id), ['hud']);
  assert.equal(r.culled[0].reason, 'outside-viewport');
});

test('conflicting hidden vocabularies: order and visibility layers agree (OR semantics)', () => {
  // Review P2: visibility.mjs must not let a string visibility (e.g. 'visible')
  // mask opacity:0 / display:none. Both layers implement the same vocabulary:
  // visible===false OR visibility hidden/collapse OR opacity===0 OR display none.
  const vp = { width: 100, height: 100 };
  const conflictCases = [
    ['vis-visible+opacity0', { visibility: 'visible', opacity: 0 }],
    ['vis-visible+display-none', { visibility: 'visible', display: 'none' }],
    ['vis-visible+opacity0+display-block', { visibility: 'visible', opacity: 0, display: 'block' }],
    ['vis-visible+opacity0+display-none', { visibility: 'visible', opacity: 0, display: 'none' }],
    ['display-block+opacity0', { display: 'block', opacity: 0 }],
    ['visible-true+opacity0', { visible: true, opacity: 0 }],
    ['vis-visible+visible-true+opacity0', { visibility: 'visible', visible: true, opacity: 0 }],
  ];
  conflictCases.forEach(([name, extra], idx) => {
    const slotBase = 9600 + idx * 10;
    // order.mjs side: plan drops the item, hiddenCount counts it.
    const hidden = mk({ id: `conflict-${name}`, slotId: slotBase, orderPath: [0], ...extra });
    const shown = mk({ id: `shown-${name}`, slotId: slotBase + 1, orderPath: [1] });
    const plan = buildDrawPlan([hidden, shown]);
    assert.deepEqual(planItemIds(plan), [`shown-${name}`], `${name} suppressed in draw plan`);
    assert.equal(plan.stats.hiddenCount, 1, `${name} hiddenCount=1`);
    // visibility.mjs side: culler must agree, reason 'hidden'.
    const cullItem = { id: `conflict-${name}`, slotId: slotBase, rect: [0, 0, 10, 10], ...extra };
    const r = cullItemsByViewport([cullItem], vp, { cullMargin: 0 });
    assert.deepEqual(r.visible, [], `${name} culled in visibility layer`);
    assert.equal(r.culled.length, 1, `${name} one culled entry`);
    assert.equal(r.culled[0].reason, 'hidden', `${name} reason hidden`);
    assert.equal(r.culled[0].id, `conflict-${name}`);
  });
  // Non-conflicting shown control: no vocabulary hides, both layers keep it.
  const shownExtra = { visibility: 'visible', opacity: 0.5, display: 'block' };
  const shownPlanItem = mk({ id: 'conflict-shown', slotId: 9701, orderPath: [0], ...shownExtra });
  const shownPlan = buildDrawPlan([shownPlanItem]);
  assert.deepEqual(planItemIds(shownPlan), ['conflict-shown'], 'shown control paints');
  assert.equal(shownPlan.stats.hiddenCount, 0);
  const shownCull = cullItemsByViewport(
    [{ id: 'conflict-shown', slotId: 9701, rect: [0, 0, 10, 10], ...shownExtra }],
    vp, { cullMargin: 0 });
  assert.deepEqual(shownCull.visible.map((i) => i.id), ['conflict-shown'], 'shown control culled-visible');
  assert.equal(shownCull.culledCount, 0);
});

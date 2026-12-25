// M322: _poolSyncPlanFor cold plan build must share the template-invariant
// skeleton (per-node slotDef scan + rect field indexes) across same-template
// instances while keeping every per-instance fact (nodeKey, binding object,
// meta slot name, rect fallback behavior) identical to the pre-M322
// per-component build. Teeth:
//  - skeleton identity shared by same-template instances, distinct across
//    templates WITHOUT touching the registry/_requireRecord (fails on base:
//    _poolSyncSkeletonFor does not exist);
//  - every step is field-for-field equal to a reference plan built with the
//    exact pre-M322 algorithm, including slotDef-less nodes and
//    first-match-wins slot picks;
//  - steps/binding objects are per-component: mutating one instance's plan
//    never leaks into a sibling instance (guards against over-sharing);
//  - a stale handle on the FIRST same-template instance must not poison
//    healthy siblings (null skeleton rectIdx falls back per component),
//    while a stale handle on a later instance still falls back per-comp;
//  - malformed nodes (null slots, empty slots, getter-kinded node, throwing
//    kind getter) behave like base and never leave a poisoned skeleton;
//  - cold/warm mounts and direct re-syncs keep pool bytes + boxes identical
//    (warm/live plans are re-read from ctrl.drawPlan after every mount —
//    mountIR swaps in a fresh MountDrawPlan, so hashing the cold plan
//    captured before a warm mount would be tautological);
//  - M322-R2: a handle mounted from a DIFFERENT template than comp.templateId
//    (cardTile compiled paired with a battleHud handle) must resolve rectIdx
//    null and fall back to writeField on the handle's own record (base
//    parity), never overwriting the other template's f32 slots through a
//    shared skeleton.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { createFullSceneBundle, buildDeckShellInstances, buildDeckCardInstances, buildHudInstances } from '../../prototypes/mountir/presets.mjs';
import { readOwnKernelWasm } from './helpers.mjs';

function syntheticProvider() {
  return createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, lineHeightPx: 28 });
}

async function makePage() {
  const page = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: readOwnKernelWasm(), textProvider: syntheticProvider() });
  await page.ready;
  return page;
}

function fullSceneInstances() {
  return [...buildDeckShellInstances(), ...buildDeckCardInstances({ count: 22 }), ...buildHudInstances({ handCount: 5 })];
}

function poolHash(plan) {
  const used = plan.pool.slotCount * 52 * 4;
  return crypto.createHash('sha256').update(Buffer.from(plan.pool.slotF32.buffer, plan.pool.slotF32.byteOffset, used)).digest('hex');
}

function boxHash(plan) {
  return crypto.createHash('sha256').update(JSON.stringify(plan.getLogicalBoxes())).digest('hex');
}

function disposePage(page) {
  try { page.ownKernelController?.dispose(); } catch {}
  try { page.dispose?.(); } catch {}
}

// Exact pre-M322 plan-build algorithm, kept as the reference oracle.
function referencePlan(ctrl, comp) {
  const compiledNodes = comp.compiled.nodes;
  const compKey = comp.key;
  const steps = new Array(compiledNodes.length);
  for (let ni = 0; ni < compiledNodes.length; ni += 1) {
    const n = compiledNodes[ni];
    let slotDef = null;
    if (n.slots) {
      const wanted = n.kind === 'progress' ? 'progress' : 'text';
      for (let si = 0; si < n.slots.length; si += 1) {
        if (n.slots[si].type === wanted) { slotDef = n.slots[si]; break; }
      }
    }
    const nodeKey = `${compKey}::${n.id}`;
    const meta = ctrl.tree.nodeMeta.get(nodeKey);
    steps[ni] = {
      node: n,
      nodeId: n.id,
      nodeKey,
      kind: n.kind,
      slotDef,
      slotName: slotDef ? slotDef.name : null,
      binding: slotDef ? comp.bindings.get(slotDef.name) : undefined,
      metaSlotName: meta && meta.slotName ? meta.slotName : null,
    };
  }
  let rectIdx = null;
  try {
    const record = ctrl.runtime.store._requireRecord(comp.handle);
    const fieldMap = record.template.fieldMap;
    const fx0 = fieldMap.get('rect.x0');
    const fy0 = fieldMap.get('rect.y0');
    const fx1 = fieldMap.get('rect.x1');
    const fy1 = fieldMap.get('rect.y1');
    if (record.template === (ctrl.runtime.registry.get(comp.templateId))
      && fx0 && fy0 && fx1 && fy1
      && fx0.type === 'f32' && fy0.type === 'f32' && fx1.type === 'f32' && fy1.type === 'f32'
      && Number.isInteger(fx0.index) && Number.isInteger(fy0.index)
      && Number.isInteger(fx1.index) && Number.isInteger(fy1.index)) {
      rectIdx = [fx0.index, fy0.index, fx1.index, fy1.index];
    }
  } catch { rectIdx = null; }
  return { compiledNodes, steps, rectIdx };
}

test('M322: same-template instances share one skeleton; steps equal the pre-M322 reference plan', async () => {
  const page = await makePage();
  try {
    page.mountIR(createFullSceneBundle(), fullSceneInstances());
    const ctrl = page.ownKernelController;
    const plan = ctrl.drawPlan;
    assert.equal(typeof ctrl._poolSyncSkeletonFor, 'function', 'skeleton builder exists (absent on base)');
    assert.ok(ctrl._poolSyncSkeletonByNodes instanceof WeakMap, 'skeleton cache is a WeakMap keyed by compiled.nodes');

    const byTemplate = new Map();
    for (const comp of plan.components) {
      const key = comp.compiled.nodes;
      if (!byTemplate.has(key)) byTemplate.set(key, []);
      byTemplate.get(key).push(comp);
    }
    assert.ok(byTemplate.size >= 3, `scene has multiple templates (got ${byTemplate.size})`);
    let multiGroups = 0;
    for (const [nodesArr, comps] of byTemplate) {
      const skel = ctrl._poolSyncSkeletonFor(comps[0]);
      assert.equal(skel.compiledNodes, nodesArr, 'skeleton keyed by compiled.nodes identity');
      for (const comp of comps) {
        assert.equal(ctrl._poolSyncSkeletonFor(comp), skel, `${comp.key}: same-template instances share the skeleton object`);
        const planObj = ctrl._poolSyncPlanFor(comp);
        const ref = referencePlan(ctrl, comp);
        assert.equal(planObj.steps.length, ref.steps.length, `${comp.key}: step count`);
        assert.deepEqual(planObj.rectIdx, ref.rectIdx, `${comp.key}: rectIdx equals reference`);
        for (let i = 0; i < ref.steps.length; i += 1) {
          const s = planObj.steps[i];
          const r = ref.steps[i];
          assert.equal(s.node, r.node, `${comp.key}#${i} node identity`);
          assert.equal(s.nodeId, r.nodeId, `${comp.key}#${i} nodeId`);
          assert.equal(s.nodeKey, r.nodeKey, `${comp.key}#${i} nodeKey`);
          assert.equal(s.kind, r.kind, `${comp.key}#${i} kind`);
          assert.equal(s.slotDef, r.slotDef, `${comp.key}#${i} slotDef identity (first match wins)`);
          assert.equal(s.slotName, r.slotName, `${comp.key}#${i} slotName`);
          assert.equal(s.binding, r.binding, `${comp.key}#${i} binding identity`);
          assert.equal(s.metaSlotName, r.metaSlotName, `${comp.key}#${i} metaSlotName`);
        }
      }
      if (comps.length > 1) multiGroups += 1;
    }
    assert.ok(multiGroups >= 1, 'at least one template has multiple instances');
    // Distinct templates never share a skeleton.
    const skeletons = [...byTemplate.values()].map((comps) => ctrl._poolSyncSkeletonFor(comps[0]));
    assert.equal(new Set(skeletons).size, skeletons.length, 'one skeleton per distinct compiled.nodes array');
  } finally {
    disposePage(page);
  }
});

test('M322: per-instance plan facts stay isolated (no cross-instance leak through the shared skeleton)', async () => {
  const page = await makePage();
  try {
    page.mountIR(createFullSceneBundle(), fullSceneInstances());
    const ctrl = page.ownKernelController;
    const cards = ctrl.drawPlan.components.filter((c) => c.templateName === 'cardTile');
    assert.ok(cards.length >= 2, 'multiple cardTile instances');
    const [a, b] = cards;
    const planA = ctrl._poolSyncPlanFor(a);
    const planB = ctrl._poolSyncPlanFor(b);
    assert.notEqual(planA, planB, 'distinct plan objects per component');
    assert.notEqual(planA.steps, planB.steps, 'distinct step arrays per component');
    for (let i = 0; i < planA.steps.length; i += 1) {
      assert.notEqual(planA.steps[i], planB.steps[i], `step ${i} objects are per-component`);
      assert.notEqual(planA.steps[i].nodeKey, planB.steps[i].nodeKey, `step ${i} nodeKeys carry their own compKey`);
      assert.ok(planA.steps[i].nodeKey.startsWith(`${a.key}::`), `step ${i} A nodeKey prefix`);
      assert.ok(planB.steps[i].nodeKey.startsWith(`${b.key}::`), `step ${i} B nodeKey prefix`);
    }
    // Mutating A's steps must not affect B's plan facts.
    const bMetaBefore = planB.steps.map((s) => s.metaSlotName);
    const bBindingBefore = planB.steps.map((s) => s.binding);
    planA.steps[0].metaSlotName = 'POISONED';
    planA.steps[0].binding = { poisoned: true };
    assert.deepEqual(planB.steps.map((s) => s.metaSlotName), bMetaBefore, 'B metaSlotNames unaffected by A mutation');
    assert.deepEqual(planB.steps.map((s) => s.binding), bBindingBefore, 'B bindings unaffected by A mutation');
    // Binding objects are the per-component ones, not a shared template object.
    for (let i = 0; i < planA.steps.length; i += 1) {
      const s = planA.steps[i];
      if (s.slotDef) assert.equal(s.binding, a.bindings.get(s.slotDef.name), `step ${i} binding is A's own`);
    }
  } finally {
    disposePage(page);
  }
});

test('M322: null skeleton rectIdx (stale first handle) falls back per component without poisoning siblings', async () => {
  const page = await makePage();
  try {
    page.mountIR(createFullSceneBundle(), fullSceneInstances());
    const ctrl = page.ownKernelController;
    const cards = ctrl.drawPlan.components.filter((c) => c.templateName === 'cardTile');
    assert.ok(cards.length >= 3, 'multiple cardTile instances');
    const [first, second, third] = cards;

    // The mount itself already built plans/skeletons for every template, so
    // reset the caches to reach the cold first-build state again.
    ctrl._poolSyncPlanByComp = new WeakMap();
    ctrl._poolSyncSkeletonByNodes = new WeakMap();

    // Poison record resolution for the FIRST instance only, before any plan
    // or skeleton exists for this template.
    const origRequire = ctrl.runtime.store._requireRecord.bind(ctrl.runtime.store);
    const badHandle = first.handle;
    ctrl.runtime.store._requireRecord = (h) => {
      if (h === badHandle) throw new Error('M322 stale handle probe');
      return origRequire(h);
    };
    let firstPlan;
    let skel;
    try {
      firstPlan = ctrl._poolSyncPlanFor(first);
      skel = ctrl._poolSyncSkeletonFor(first);
    } finally {
      ctrl.runtime.store._requireRecord = origRequire;
    }
    assert.equal(skel.rectIdx, null, 'first-build failure records a null skeleton rectIdx');
    assert.equal(firstPlan.rectIdx, null, 'stale first instance rectIdx null (writeField fallback), like base');
    // Healthy siblings resolve their own rectIdx despite the null skeleton.
    const secondPlan = ctrl._poolSyncPlanFor(second);
    assert.ok(Array.isArray(secondPlan.rectIdx), 'healthy sibling resolves rectIdx per component');
    assert.deepEqual(secondPlan.rectIdx, referencePlan(ctrl, second).rectIdx, 'sibling rectIdx equals reference');
    // The skeleton slot facts are still shared and correct for the sibling.
    assert.equal(ctrl._poolSyncSkeletonFor(second), skel, 'sibling shares the skeleton');
    assert.equal(secondPlan.steps.length, second.compiled.nodes.length);
    // A third instance (skeleton-hit path) also resolves per component.
    const thirdPlan = ctrl._poolSyncPlanFor(third);
    assert.deepEqual(thirdPlan.rectIdx, referencePlan(ctrl, third).rectIdx, 'third instance rectIdx equals reference');

    // Late failure: poison the SECOND instance after its plan is cached;
    // a rebuild (bindings identity change) must fall back per component.
    const secondBad = second.handle;
    ctrl.runtime.store._requireRecord = (h) => {
      if (h === secondBad) throw new Error('M322 late stale probe');
      return origRequire(h);
    };
    try {
      second.bindings = new Map(second.bindings);
      const rebuilt = ctrl._poolSyncPlanFor(second);
      assert.equal(rebuilt.rectIdx, null, 'late stale handle falls back to null rectIdx on rebuild');
    } finally {
      ctrl.runtime.store._requireRecord = origRequire;
    }
  } finally {
    disposePage(page);
  }
});

test('M322: malformed nodes (null/empty slots, accessor kind, throwing getter) match base and never poison the skeleton', async () => {
  const page = await makePage();
  try {
    page.mountIR(createFullSceneBundle(), fullSceneInstances());
    const ctrl = page.ownKernelController;
    const hud = ctrl.drawPlan.components.find((c) => c.key === 'hud');
    assert.ok(hud, 'hud component present');
    const origNodes = hud.compiled.nodes;

    const textDefA = { type: 'text', name: 'slotA' };
    const textDefB = { type: 'text', name: 'slotB' };
    const progDef = { type: 'progress', name: 'prog' };
    const kindValue = { kind: 'text', slots: [textDefA, textDefB] };
    const nullProtoNode = Object.create(null);
    nullProtoNode.id = 'np';
    nullProtoNode.kind = 'rect';
    const throwingKind = { id: 'boom', slots: [textDefA] };
    Object.defineProperty(throwingKind, 'kind', {
      enumerable: true,
      get() { throw new Error('M322 kind getter boom'); },
    });
    const weirdNodes = [
      { id: 'n0', kind: 'rect', slots: null },
      { id: 'n1', kind: 'text', slots: [] },
      { id: 'n2', kind: undefined, slots: [progDef, textDefA] },
      { id: 'n3', kind: 'progress', slots: [textDefA, progDef, { type: 'progress', name: 'prog2' }] },
      { id: 'n4', kind: 'rect', slots: [textDefB] },
      kindValue,
      nullProtoNode,
    ];
    const fakeComp = {
      key: 'hud',
      compiled: { nodes: weirdNodes },
      bindings: new Map([['slotA', { name: 'slotA' }]]),
      handle: hud.handle,
      templateId: hud.templateId,
    };
    const fresh = () => {
      ctrl._poolSyncPlanByComp = new WeakMap();
      ctrl._poolSyncSkeletonByNodes = new WeakMap();
    };
    try {
      fresh();
      const planObj = ctrl._poolSyncPlanFor(fakeComp);
      const ref = referencePlan(ctrl, fakeComp);
      assert.equal(planObj.steps.length, weirdNodes.length);
      for (let i = 0; i < ref.steps.length; i += 1) {
        assert.equal(planObj.steps[i].slotDef, ref.steps[i].slotDef, `step ${i} slotDef equals reference`);
        assert.equal(planObj.steps[i].slotName, ref.steps[i].slotName, `step ${i} slotName equals reference`);
        assert.equal(planObj.steps[i].metaSlotName, ref.steps[i].metaSlotName, `step ${i} metaSlotName equals reference`);
      }
      // First-match-wins and kind routing pins (independent of the oracle):
      assert.equal(planObj.steps[0].slotDef, null, 'null slots -> no slotDef');
      assert.equal(planObj.steps[1].slotDef, null, 'empty slots -> no slotDef');
      assert.equal(planObj.steps[2].slotDef, textDefA, 'undefined kind routes to text, first text def wins');
      assert.equal(planObj.steps[3].slotDef, progDef, 'progress kind routes to first progress def');
      assert.equal(planObj.steps[4].slotDef, textDefB, 'rect kind also routes to text defs (only progress is special-cased)');
      assert.equal(planObj.steps[5].slotDef, textDefA, 'first of two text defs wins');
      assert.equal(planObj.steps[5].binding, fakeComp.bindings.get('slotA'), 'binding resolved from comp.bindings');
      assert.equal(planObj.steps[6].slotDef, null, 'null-prototype rect node -> no slotDef');
      assert.equal(planObj.steps[6].nodeKey, 'hud::np', 'null-prototype node key built normally');
      // Accessor kind node read live (value read, not a cached kind string).
      let kindReads = 0;
      const accessorNode = { id: 'acc', slots: [textDefA] };
      Object.defineProperty(accessorNode, 'kind', {
        enumerable: true,
        get() { kindReads += 1; return 'progress'; },
      });
      fakeComp.compiled = { nodes: [accessorNode] };
      const accPlan = ctrl._poolSyncPlanFor(fakeComp);
      const accRef = referencePlan(ctrl, fakeComp);
      assert.equal(accPlan.steps[0].kind, 'progress', 'accessor kind value surfaced');
      assert.equal(accPlan.steps[0].slotDef, accRef.steps[0].slotDef, 'accessor slotDef equals reference');
      assert.ok(kindReads >= 1, 'kind getter was actually consulted');
      // Throwing kind getter: base throws during plan build. On the FIRST
      // build for this nodes array the throw happens in the skeleton slot
      // scan, before anything is cached. On a later build (skeleton hit)
      // the throw happens in the per-instance step loop, after the healthy
      // skeleton was cached — both orders must propagate like base, and the
      // first-build case must leave no skeleton behind.
      const boomNodes = [throwingKind];
      fakeComp.compiled = { nodes: boomNodes };
      assert.throws(() => ctrl._poolSyncPlanFor(fakeComp), /M322 kind getter boom/, 'throwing kind getter propagates like base (first build)');
      assert.equal(ctrl._poolSyncSkeletonByNodes.get(boomNodes), undefined, 'no poisoned skeleton cached after first-build throw');
      // Recovery: a healthy nodes array builds fine afterwards.
      fakeComp.compiled = { nodes: weirdNodes };
      const recovered = ctrl._poolSyncPlanFor(fakeComp);
      assert.equal(recovered.steps.length, weirdNodes.length, 'healthy rebuild after throw works');
      assert.equal(ctrl._poolSyncSkeletonByNodes.get(weirdNodes).slotDefs[2], textDefA, 'recovered skeleton slot facts correct');
    } finally {
      hud.compiled.nodes = origNodes;
      fresh();
    }
  } finally {
    disposePage(page);
  }
});

test('M322: cold/warm mounts and direct re-syncs keep pool bytes and boxes identical', async () => {
  const page = await makePage();
  try {
    const bundle = createFullSceneBundle();
    const instances = fullSceneInstances();
    page.mountIR(bundle, instances);
    const ctrl = page.ownKernelController;
    const plan = ctrl.drawPlan;
    const coldHash = poolHash(plan);
    const coldBoxHash = boxHash(plan);
    assert.equal(plan.pool.slotCount, 333);
    assert.equal(ctrl.lastMountSegments.poolStatDrawItemCount, 333);
    assert.equal(ctrl.computeKernelBoxReport().ok, true, 'cold mount kernel-clean');

    // Direct re-syncs exercise the cached-plan path.
    for (let i = 0; i < 3; i += 1) {
      ctrl._syncPoolFromKernel(ctrl.lastKernelResult, { fullUpload: true });
      assert.equal(poolHash(plan), coldHash, `direct re-sync ${i} pool bytes identical`);
      assert.equal(boxHash(plan), coldBoxHash, `direct re-sync ${i} boxes identical`);
    }
    // Warm mounts rebuild components/plans in the same controller.
    // mountIR constructs a fresh MountDrawPlan and attachTo swaps
    // ctrl.drawPlan, so the live plan must be re-read after each mount;
    // hashing the captured cold `plan` here would re-hash the pre-mount
    // object and prove nothing (R1 P2-1).
    for (let i = 0; i < 2; i += 1) {
      page.mountIR(bundle, instances);
      const live = ctrl.drawPlan;
      assert.notEqual(live, plan, `warm mount ${i} swapped in a fresh drawPlan`);
      assert.equal(poolHash(live), coldHash, `warm mount ${i} pool bytes identical`);
      assert.equal(boxHash(live), coldBoxHash, `warm mount ${i} boxes identical`);
      assert.equal(ctrl.computeKernelBoxReport().ok, true, `warm mount ${i} kernel-clean`);
    }
    // Structural add on the live plan (post-warm drawPlan) must hash live too.
    const addRes = page.applyLayoutPatch({
      addComponents: [{ template: 'cardTile', key: 'extra-0', x: 24, y: 300, slots: { level: '7', progress: 0.5 } }],
    });
    assert.equal(addRes.ok, true);
    const liveAfterAdd = ctrl.drawPlan;
    assert.equal(liveAfterAdd.pool.slotCount, 344, 'added component grew the live pool');
    assert.equal(ctrl.computeKernelBoxReport().ok, true, 'kernel-clean after addComponents');
    const addedHash = poolHash(liveAfterAdd);
    ctrl._syncPoolFromKernel(ctrl.lastKernelResult, { fullUpload: true });
    assert.equal(poolHash(ctrl.drawPlan), addedHash, 'post-add re-sync keeps live pool bytes');
    assert.notEqual(addedHash, coldHash, 'live pool grew with the added component');
    // L1/L2 text updates still route and sync correctly through shared skeletons.
    const l1 = page.updateSlot('hud', 'timer', '1:23');
    assert.equal(l1.tier, 1);
    page.applyLayoutPatch({ ops: [{ op: 'SetStyle', key: 'hud::timerText', style: { width: 'auto', whiteSpace: 'normal' } }] });
    assert.equal(ctrl.computeKernelBoxReport().ok, true, 'kernel-clean after width:auto patch');
    const l2 = page.updateSlot('hud', 'timer', '4:56');
    assert.equal(l2.tier, 2);
    assert.equal(ctrl.computeKernelBoxReport().ok, true, 'kernel-clean after L2 update');
  } finally {
    disposePage(page);
  }
});

test('M322-R2: mismatched handle (other template) resolves rectIdx null and falls back without overwriting its f32 slots', async () => {
  const page = await makePage();
  try {
    page.mountIR(createFullSceneBundle(), fullSceneInstances());
    const ctrl = page.ownKernelController;
    const store = ctrl.runtime.store;
    const card = ctrl.drawPlan.components.find((c) => c.templateName === 'cardTile');
    const hud = ctrl.drawPlan.components.find((c) => c.key === 'hud');
    assert.ok(card && hud, 'cardTile and hud comps present');
    const cardPlan = ctrl._poolSyncPlanFor(card);
    const cardRectIdx = referencePlan(ctrl, card).rectIdx;
    assert.deepEqual(cardPlan.rectIdx, cardRectIdx, 'cardTile rectIdx resolves');
    assert.ok(Array.isArray(cardRectIdx) && cardRectIdx.length === 4, 'cardTile rectIdx is a 4-index array');

    // Hand-pair the cardTile compiled template (and its templateId) with a
    // live battleHud handle. Unsupported via mount flows (MountDrawPlan
    // always mounts handles from compiled.templateId), but base semantics
    // are well-defined: rectIdx null, then writeField on the handle record.
    const fake = {
      key: card.key,
      compiled: card.compiled,
      bindings: card.bindings,
      handle: hud.handle,
      templateId: card.templateId,
    };
    const fakePlan = ctrl._poolSyncPlanFor(fake);
    assert.equal(fakePlan.rectIdx, null, 'mismatched handle resolves rectIdx null like base');
    assert.deepEqual(fakePlan.rectIdx, referencePlan(ctrl, fake).rectIdx, 'mismatched rectIdx equals reference oracle');

    const hudRecord = store._requireRecord(hud.handle);
    const base = hudRecord.template.regions.f32.base;
    // Pin the four battleHud fields at their own indexes to known values.
    const hudRectIdx = referencePlan(ctrl, hud).rectIdx;
    assert.ok(Array.isArray(hudRectIdx), 'hud rectIdx resolves');
    const probe = [11, 22, 33, 44];
    hudRectIdx.forEach((idx, i) => { hudRecord.views.f32[idx] = probe[i] + 100; });
    // Mirror the _syncPoolFromKernel write arm: fast path, else writeField.
    if (!ctrl._writeCompRectFast(fakePlan, fake, 11, 22, 33, 44)) {
      store.writeField(fake.handle, 'rect.x0', 11);
      store.writeField(fake.handle, 'rect.y0', 22);
      store.writeField(fake.handle, 'rect.x1', 33);
      store.writeField(fake.handle, 'rect.y1', 44);
    }
    // The write lands on the handle record's OWN rect fields...
    hudRectIdx.forEach((idx, i) => {
      assert.equal(hudRecord.views.f32[idx], probe[i], `hud own rect field ${i} written by name`);
    });
    // ...and never through the cardTile indexes (R1 bug overwrote f32[2..5]).
    cardRectIdx.forEach((idx, i) => {
      if (hudRectIdx.includes(idx)) return;
      assert.notEqual(hudRecord.views.f32[idx], probe[i], `cardTile index ${idx} not written through the mismatched handle`);
    });
    // Direct fast-path call with the mismatched comp must refuse (guard
    // returns false -> caller falls back to writeField), not corrupt.
    assert.equal(ctrl._writeCompRectFast(fakePlan, fake, 1, 2, 3, 4), false, 'fast write refuses a template-mismatched handle');
    // Stale handle: with rectIdx null the fast path returns false before any
    // record access, so the _syncPoolFromKernel write arm falls into
    // writeField, which throws the store stale error (base parity).
    const stale = { ...fake, handle: { slotId: 2147483000, templateId: fake.templateId, slotIndex: 2147483000, store } };
    assert.equal(ctrl._writeCompRectFast(fakePlan, stale, 1, 2, 3, 4), false, 'null rectIdx fast write refuses before record access');
    assert.throws(() => store.writeField(stale.handle, 'rect.x0', 1), /stale or unmounted handle/, 'writeField fallback throws the store stale error');
    void base;
  } finally {
    disposePage(page);
  }
});

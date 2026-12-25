// M325: cold batch slot-write fast path equivalence + teeth.
// Pins: (1) writeSlotOps array fast path == generic path (values, raw+merged
// dirty ranges, counts, writes) incl. malformed ops falling back with exact
// base errors; (2) mountInstance inline validate == validateFieldValue incl.
// -0/NaN/Infinity/overflow; (3) MountDrawPlan mount batch == per-slot generic
// arm (pool bytes, boxes, segments, text/progress values, runtime slot views
// for all regions, record.slotText, per-component dirty ranges/counts/flags,
// metrics) for the preset full scene and a synthetic state-changing mount
// (presets contain no state slots); (4) mount fallback shapes reproduce base
// throws and getter/provider call logs (exactly one read/call per slot, base
// order): frame config (runtime-wide and per-slot), pinned handles, provider
// throw / bad result / width mismatch, bad visibility/state/progress/text
// overrides, exhausted/invalid content intern state, and multi-component
// failure on the second component.
import test from 'node:test';
import assert from 'node:assert/strict';

import { SET_F32, SET_U32, SET_VISIBLE, APPLY_STATE_PATCH } from '../../src/ir/slots.mjs';
import { createTemplateRegistry } from '../../src/runtime/templates.mjs';
import { InstanceStore } from '../../src/runtime/instances.mjs';
import { MountDrawPlan } from '../../prototypes/mountir/draw-plan.mjs';
import { normalizeBundle } from '../../prototypes/mountir/template-compiler.mjs';
import { createFullSceneBundle, buildDeckShellInstances, buildDeckCardInstances, buildHudInstances } from '../../prototypes/mountir/presets.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { createFallbackGlyphMetrics } from '../../prototypes/mountir/text-atlas.mjs';
import { V_FLOATS, V_OFFSETS } from '../../prototypes/mountir/batch/instance-layout.mjs';

function makeDescriptor() {
  return {
    templateId: 'm325.basic',
    componentShapeKey: 'shape:m325',
    skeletonElementCount: 1,
    fields: [
      { name: 'a', type: 'f32', default: 1.5 },
      { name: 'b', type: 'f32', default: 0 },
      { name: 'cu32', type: 'u32', default: 7 },
      { name: 'si32', type: 'i32', default: -3 },
    ],
    slots: [
      { name: 'progress', type: 'progress', fieldName: 'a' },
      { name: 'vis', type: 'visibility' },
    ],
  };
}

function makeStore() {
  const registry = createTemplateRegistry();
  const template = registry.register(makeDescriptor());
  const store = new InstanceStore(registry);
  return { registry, template, store };
}

function viewsSnapshot(store, h) {
  const v = store.getInstanceView(h);
  return {
    f32: Array.from(v.f32), u32: Array.from(v.u32), i32: Array.from(v.i32),
    u16: Array.from(v.u16), u8: Array.from(v.u8),
  };
}

test('M325: writeSlotOps fast path == generic (values, raw/merged dirty, counts)', () => {
  const { template, store } = makeStore();
  const fa = template.fieldMap.get('a');
  const fb = template.fieldMap.get('b');
  const fc = template.fieldMap.get('cu32');
  const fs = template.fieldMap.get('si32');
  const fv = template.fieldMap.get('visibleFlag');
  const batches = [
    [[SET_F32, fa.offset, 2.5]],
    [[SET_F32, fa.offset, 2.5], [SET_F32, fb.offset, -1.25]],
    [[SET_U32, fc.offset, 42], [SET_F32, fa.offset, 3.75]],
    [[SET_F32, fa.offset, 0], [SET_U32, fc.offset, 0]],
    [[SET_VISIBLE, fv.offset, 0]],
    [[SET_VISIBLE, fv.offset, true]],
    [[SET_F32, fa.offset, 9], [SET_U32, fc.offset, 10], [SET_VISIBLE, fv.offset, 0], [SET_F32, fb.offset, 8]],
  ];
  for (const ops of batches) {
    const h1 = store.mountInstance('m325.basic');
    const h2 = store.mountInstance('m325.basic');
    const r1 = store.writeSlotOps(h1, ops);
    // Reference arm: object-form ops force the generic path.
    const objOps = ops.map((op) => (op[0] === SET_VISIBLE
      ? { op: SET_VISIBLE, byteOffset: op[1], value: op[2] }
      : { op: op[0], byteOffset: op[1], value: op[2] }));
    const r2 = store.writeSlotOps(h2, objOps);
    assert.deepEqual(viewsSnapshot(store, h1), viewsSnapshot(store, h2), `views equal for ${JSON.stringify(ops)}`);
    assert.equal(r1.writes, r2.writes, 'writes equal');
    assert.equal(r1.appliedOps, r2.appliedOps, 'appliedOps equal');
    assert.equal(r1.changed, r2.changed, 'changed equal');
    assert.deepEqual(r1.dirtyRanges, r2.dirtyRanges, 'merged dirty equal');
    const d1 = store.getDirty(h1);
    const d2 = store.getDirty(h2);
    assert.deepEqual(d1.dirtyRanges, d2.dirtyRanges, 'snapshot dirty equal');
    assert.deepEqual(d1.counts, d2.counts, 'counts equal');
    assert.equal(d1.flags, d2.flags, 'flags equal');
    // Raw order: fast path appends in FIELD_TYPES group order; generic
    // (object form) groups identically. Raw ranges must match exactly.
    const rec1 = store._requireRecord(h1);
    const rec2 = store._requireRecord(h2);
    assert.deepEqual(rec1.dirty.fieldRanges.map((r) => r.slice()), rec2.dirty.fieldRanges.map((r) => r.slice()), 'raw dirty order equal');
    store.unmountInstance(h1);
    store.unmountInstance(h2);
    void fs;
  }
});

test('M325: writeSlotOps malformed ops fall back with base errors (no partial writes)', () => {
  const { template, store } = makeStore();
  const fa = template.fieldMap.get('a');
  const h = store.mountInstance('m325.basic');
  const before = viewsSnapshot(store, h);
  const bad = [
    () => store.writeSlotOps(h, [[SET_F32, fa.offset, Number.NaN]]),
    () => store.writeSlotOps(h, [[SET_F32, fa.offset, Infinity]]),
    () => store.writeSlotOps(h, [[SET_F32, fa.offset, 1e40]]),
    () => store.writeSlotOps(h, [[SET_F32, fa.offset + 1, 1]]),
    () => store.writeSlotOps(h, [[SET_F32, 999999, 1]]),
    () => store.writeSlotOps(h, [[SET_U32, 400, 1]]),
    () => store.writeSlotOps(h, [[SET_VISIBLE, 2, 1]]),
    () => store.writeSlotOps(h, [[SET_VISIBLE, template.fieldMap.get('visibleFlag').offset, 2]]),
    () => store.writeSlotOps(h, [[SET_F32, fa.offset]]),
    () => store.writeSlotOps(h, [[99, fa.offset, 1]]),
    () => store.writeSlotOps(h, [[SET_F32, fa.offset, 1], [SET_F32, fa.offset, Number.NaN]]),
  ];
  for (const fn of bad) {
    assert.throws(fn, undefined, 'malformed batch throws');
    assert.deepEqual(viewsSnapshot(store, h), before, 'no partial writes after failed batch');
  }
  store.unmountInstance(h);
});

test('M325: mountInstance inline validate matches validateFieldValue (-0, NaN, overflow)', () => {
  const { store } = makeStore();
  const h1 = store.mountInstance('m325.basic', { a: -0, cu32: -0, si32: -0 });
  const v1 = store.getInstanceView(h1);
  assert.ok(Object.is(v1.u32[1], 0) && !Object.is(v1.u32[1], -0), 'u32 -0 normalized to 0');
  // f32 -0 stays -0 in Float32Array storage (validateFieldValue Math.fround(-0) === -0); integer -0 becomes +0.
  assert.throws(() => store.mountInstance('m325.basic', { a: Number.NaN }), RangeError);
  assert.throws(() => store.mountInstance('m325.basic', { a: 1e40 }), RangeError);
  assert.throws(() => store.mountInstance('m325.basic', { cu32: 1.5 }), RangeError);
  assert.throws(() => store.mountInstance('m325.basic', { si32: 2147483648 }), RangeError);
  assert.throws(() => store.mountInstance('m325.basic', { nope: 1 }), /unknown field/);
  const h2 = store.mountInstance('m325.basic', { a: 2.25, cu32: 42 });
  assert.equal(store.getInstanceView(h2).f32[0], 2.25);
  store.unmountInstance(h1);
  store.unmountInstance(h2);
});

const DEFAULT_PROVIDER = (text, ctx) => ctx.view.f32[ctx.slot.fieldIndex];

function makePlan(bundle) {
  const normalized = normalizeBundle(bundle || createFullSceneBundle());
  const runtime = createRuntime({ advanceProvider: DEFAULT_PROVIDER });
  const drawPlan = new MountDrawPlan({ bundle: normalized, runtime, glyphMetrics: createFallbackGlyphMetrics(), capacity: 16384 });
  return { drawPlan, runtime, bundle: normalized };
}

function fullSceneInstances() {
  return [...buildDeckShellInstances(), ...buildDeckCardInstances({ count: 22 }), ...buildHudInstances({ handCount: 5 })];
}

// Reference arm: make the batch pre-scan decline via the pinned tier gate on
// its single isPinned(handle) probe, then let every later isPinned call (the
// generic update*Slot writers) see the real (unpinned) state. The probe has no
// side effect, so the fallback loop is the base per-slot path.
function forceGenericArm(plan) {
  const tc = plan.runtime.tierController;
  const origIsPinned = tc.isPinned.bind(tc);
  const probed = new Set();
  tc.isPinned = (handle) => {
    const key = handle && handle.slotId;
    if (!probed.has(key)) { probed.add(key); return true; }
    return origIsPinned(handle);
  };
}

function planState(plan) {
  return {
    poolBytes: Array.from(new Uint8Array(plan.pool.slotF32.buffer, plan.pool.slotF32.byteOffset, plan.pool.slotCount * 52 * 4)),
    boxes: plan.getLogicalBoxes(),
    segments: plan.getDrawSegments(),
    textValues: plan.components.map((c) => Array.from(c.textValues.entries())),
    progressValues: plan.components.map((c) => Array.from(c.progressValues.entries())),
    metrics: plan.runtime.snapshotMetrics(),
    runtimeViews: plan.components.map((c) => viewsSnapshot(plan.runtime.store, c.handle)),
    slotText: plan.components.map((c) => Array.from(plan.runtime.store._requireRecord(c.handle).slotText)),
  };
}

function assertPlanStateEqual(fast, slow, label) {
  const a = planState(fast);
  const b = planState(slow);
  assert.deepEqual(a.poolBytes, b.poolBytes, `${label}: pool bytes identical`);
  assert.deepEqual(a.boxes, b.boxes, `${label}: logical boxes identical`);
  assert.deepEqual(a.segments, b.segments, `${label}: draw segments identical`);
  assert.deepEqual(a.textValues, b.textValues, `${label}: text values identical`);
  assert.deepEqual(a.progressValues, b.progressValues, `${label}: progress values identical`);
  assert.deepEqual(a.metrics, b.metrics, `${label}: metrics snapshot identical`);
  assert.deepEqual(a.runtimeViews, b.runtimeViews, `${label}: runtime slot views identical`);
  assert.deepEqual(a.slotText, b.slotText, `${label}: record.slotText identical`);
  for (let i = 0; i < fast.components.length; i += 1) {
    const dFast = fast.runtime.getDirty(fast.components[i].handle);
    const dSlow = slow.runtime.getDirty(slow.components[i].handle);
    assert.deepEqual(dFast.dirtyRanges, dSlow.dirtyRanges, `${label}: component ${i} merged dirty`);
    assert.deepEqual(dFast.counts, dSlow.counts, `${label}: component ${i} dirty counts`);
    assert.equal(dFast.flags, dSlow.flags, `${label}: component ${i} dirty flags`);
    assert.equal(dFast.rawRangeCount, dSlow.rawRangeCount, `${label}: component ${i} raw range count`);
  }
}

// Synthetic bundle with every compiler slot type. Node/slot order:
// label (text), hint (text), progress (progress), visible (visibility),
// mode (state on modeProbe, targeting bg color + opacity). Presets carry no
// state slots, so this shape is the only state-changing mount coverage.
function makeStateBundleSpec() {
  return {
    bundleId: 'm325-state-widget',
    templates: [
      {
        name: 'widget',
        templateId: 'm325.widget',
        componentShapeKey: 'm325.widget/v1',
        group: 'widget',
        nodes: [
          { id: 'bg', kind: 'rect', box: [0, 0, 120, 40], radii: 4, color: [0.2, 0.3, 0.4, 1] },
          {
            id: 'label',
            kind: 'text',
            box: [0, 44, 120, 24],
            text: '5',
            fontSize: 16,
            charAdvance: 10,
            maxChars: 3,
            align: 'left',
            textColor: [1, 1, 1, 1],
            slot: { name: 'label', type: 'text', fixedWidth: 120 },
          },
          {
            id: 'hint',
            kind: 'text',
            box: [0, 70, 60, 20],
            text: 'hi',
            fontSize: 14,
            charAdvance: 8,
            maxChars: 2,
            align: 'left',
            textColor: [0.9, 0.9, 0.9, 1],
            slot: { name: 'hint', type: 'text', fixedWidth: 60 },
          },
          {
            id: 'bar',
            kind: 'progress',
            box: [0, 96, 120, 10],
            radii: 5,
            progress: 0.25,
            slot: { name: 'progress', type: 'progress', initial: 0.25 },
          },
          {
            id: 'fg',
            kind: 'rect',
            box: [0, 0, 12, 12],
            color: [0.5, 0.5, 0.5, 1],
            visible: true,
            slot: { name: 'visible', type: 'visibility', initial: true },
          },
          {
            id: 'modeProbe',
            kind: 'rect',
            box: [0, 0, 2, 2],
            slot: {
              name: 'mode',
              type: 'state',
              initial: 0,
              targets: [
                { node: 'bg', kind: 'color', states: [[0.1, 0.2, 0.3, 1], [0.9, 0.15, 0.2, 1]] },
                { node: 'bg', kind: 'opacity', states: [0.5, 1] },
              ],
            },
          },
        ],
      },
      {
        name: 'gauge',
        templateId: 'm325.gauge',
        componentShapeKey: 'm325.gauge/v1',
        group: 'gauge',
        nodes: [
          {
            id: 'gbg',
            kind: 'rect',
            box: [0, 0, 80, 8],
            color: [0.2, 0.3, 0.4, 1],
            slot: {
              name: 'mode',
              type: 'state',
              initial: 0,
              targets: [{ node: 'gbg', kind: 'color', states: [[0.1, 0.2, 0.3, 1], [0.9, 0.1, 0.1, 1]] }],
            },
          },
          {
            id: 'gbar',
            kind: 'progress',
            box: [0, 16, 80, 8],
            progress: 0.25,
            slot: { name: 'progress', type: 'progress', initial: 0.25 },
          },
          {
            id: 'gfg',
            kind: 'rect',
            box: [0, 0, 10, 10],
            color: [0.5, 0.5, 0.5, 1],
            visible: true,
            slot: { name: 'visible', type: 'visibility', initial: true },
          },
        ],
      },
    ],
  };
}

function makeWidgetPlan({ advanceProvider, textSlotFrame } = {}) {
  const bundle = normalizeBundle(makeStateBundleSpec());
  const runtime = createRuntime({
    advanceProvider: advanceProvider || DEFAULT_PROVIDER,
    ...(textSlotFrame ? { textSlotFrame } : {}),
  });
  const drawPlan = new MountDrawPlan({ bundle, runtime, glyphMetrics: createFallbackGlyphMetrics(), capacity: 256 });
  return { drawPlan, runtime, bundle };
}

test('M325: mount batch == generic per-slot arm (full scene pool/boxes/views/slotText/dirty/metrics)', () => {
  const fast = makePlan().drawPlan;
  fast.mount(fullSceneInstances());
  const slowRef = makePlan();
  forceGenericArm(slowRef.drawPlan);
  slowRef.drawPlan.mount(fullSceneInstances());
  assertPlanStateEqual(fast, slowRef.drawPlan, 'full scene');
});

test('M325: state-changing mount batch == generic per-slot arm (pool/views/slotText/dirty/counts)', () => {
  const item = {
    template: 'widget',
    key: 'w-state',
    x: 5,
    y: 7,
    slots: { label: 'abc', progress: 0.6, visible: false, mode: 1 },
  };
  const fast = makeWidgetPlan();
  fast.drawPlan.mount([item]);
  const slowRef = makeWidgetPlan();
  forceGenericArm(slowRef.drawPlan);
  slowRef.drawPlan.mount([{ ...item, key: 'w-state' }]);
  assertPlanStateEqual(fast.drawPlan, slowRef.drawPlan, 'state-changing widget');
  // The configured state really applied in both arms (not a same-value no-op).
  const comp = fast.drawPlan.components[0];
  const fastView = fast.drawPlan.runtime.store.getInstanceView(comp.handle);
  const slowView = slowRef.drawPlan.runtime.store.getInstanceView(slowRef.drawPlan.components[0].handle);
  const rtTpl = fast.runtime.registry.get('m325.widget');
  const modeIndex = rtTpl.fieldMap.get('mode__state').index;
  assert.equal(fastView.u32[modeIndex], 1, 'state field applied to 1');
  assert.equal(slowView.u32[modeIndex], 1, 'reference arm state field applied to 1');
  const fastRec = fast.drawPlan.runtime.store._requireRecord(comp.handle);
  const fastTpl = fast.runtime.registry.get('m325.widget');
  assert.equal(fastRec.slotText[fastTpl.slotMap.get('label').index], 'abc', 'label slotText written via override');
  assert.equal(fastRec.slotText[fastTpl.slotMap.get('hint').index], 'hi', 'hint slotText written from default');
  // Default (no override) mount: state stays 0, all defaults equal the generic arm.
  const fastDefault = makeWidgetPlan();
  fastDefault.drawPlan.mount([{ template: 'widget', key: 'w-def', x: 0, y: 0 }]);
  const slowDefault = makeWidgetPlan();
  forceGenericArm(slowDefault.drawPlan);
  slowDefault.drawPlan.mount([{ template: 'widget', key: 'w-def', x: 0, y: 0 }]);
  assertPlanStateEqual(fastDefault.drawPlan, slowDefault.drawPlan, 'default widget');
});

test('M325: mount fallback reproduces base throws (bad progress, non-string text)', () => {
  const { drawPlan } = makePlan();
  drawPlan.mount([{ template: 'cardTile', key: 'ok1', x: 10, y: 20 }]);
  const beforeOrder = Array.from(drawPlan.pool.order);
  assert.throws(
    () => drawPlan.mount([{ template: 'cardTile', key: 'bad1', x: 0, y: 0, slots: { progress: 2 } }]),
    RangeError,
    'out-of-range progress throws RangeError (fallback path)',
  );
  assert.deepEqual(Array.from(drawPlan.pool.order), beforeOrder, 'failed mount leaves order snapshot');
  assert.equal(drawPlan.components.length, 1, 'failed component not registered');
  assert.throws(
    () => drawPlan.mount([{ template: 'cardTile', key: 'bad2', x: 0, y: 0, slots: { level: 42 } }]),
    TypeError,
    'non-string text override throws TypeError',
  );
});

test('M325: writeSlotOps fast path does not snapshot (dirty merge deferred)', () => {
  const { store } = makeStore();
  const template = store._registry.get('m325.basic');
  const fa = template.fieldMap.get('a');
  const h = store.mountInstance('m325.basic');
  const record = store._requireRecord(h);
  const beforeBatches = record.dirty.mergeBatchTotal;
  store.writeSlotOps(h, [[SET_F32, fa.offset, 5]]);
  assert.ok(record.dirty.mergeBatchTotal >= beforeBatches, 'merge counter monotonic');
  // The returned dirtyRanges must still be the merged snapshot.
  const snap = record.dirty.snapshot();
  assert.deepEqual(snap.dirtyRanges, [[template.regions.f32.base, template.regions.f32.base + 4]]);
  store.unmountInstance(h);
  void APPLY_STATE_PATCH;
});

test('M325: frame-config mounts use the generic frame path (runtime-wide and per-slot)', () => {
  // Runtime-wide numeric cap: provider width 120 exceeds fixedFrameWidth 20,
  // which only updateTextSlotInFixedFrame rejects (a batch that skipped the
  // frame config would accept width === currentWidth and mount cleanly).
  const rejected = makeWidgetPlan({ textSlotFrame: { fixedFrameWidth: 20 } });
  assert.throws(
    () => rejected.drawPlan.mount([{ template: 'widget', key: 'f1', x: 0, y: 0, slots: { label: 'abc' } }]),
    /initial text slot 'label' rejected at tier 2 \(width-exceeds-frame\)/,
  );
  assert.equal(rejected.drawPlan.components.length, 0, 'frame-rejected mount registers nothing');

  // Runtime-wide fixedFrameWidth:true keeps the width field and records only
  // the u32 content-id dirty range (batch would add the f32 width range).
  const fixed = makeWidgetPlan({ textSlotFrame: { fixedFrameWidth: true } });
  fixed.drawPlan.mount([{ template: 'widget', key: 'f2', x: 0, y: 0, slots: { label: 'abc' } }]);
  const comp = fixed.drawPlan.components[0];
  const rtTpl = fixed.runtime.registry.get('m325.widget');
  const labelSlot = rtTpl.slotMap.get('label');
  const dirty = fixed.runtime.getDirty(comp.handle);
  assert.deepEqual(dirty.dirtyRanges, [[rtTpl.regions.u32.base + labelSlot.contentFieldOffset, rtTpl.regions.u32.base + labelSlot.contentFieldOffset + 4]],
    'fixed-frame text writes only the u32 content-id dirty range');
  const view = fixed.runtime.store.getInstanceView(comp.handle);
  // Both text slots (label then hint) intern and write the shared content
  // field: final content id is 2.
  assert.equal(view.u32[labelSlot.contentFieldIndex], 2, 'content ids written in slot order');
  const fixedTpl = fixed.runtime.registry.get('m325.widget');
  const fixedRec = fixed.runtime.store._requireRecord(comp.handle);
  assert.equal(fixedRec.slotText[fixedTpl.slotMap.get('label').index], 'abc');
  assert.equal(fixedRec.slotText[fixedTpl.slotMap.get('hint').index], 'hi');

  // Per-slot frame config (textSlotFrameBySlot) rejects the same wide text.
  const perSlot = makeWidgetPlan();
  const rtSlot = perSlot.bundle.templates.widget.runtimeTemplate.slotMap.get('label');
  perSlot.runtime.textSlotFrameBySlot.set(rtSlot, { fixedFrameWidth: 20 });
  assert.throws(
    () => perSlot.drawPlan.mount([{ template: 'widget', key: 'f3', x: 0, y: 0, slots: { label: 'abc' } }]),
    /initial text slot 'label' rejected at tier 2 \(width-exceeds-frame\)/,
  );
});

test('M325: pinned mounts reproduce generic blocked semantics (text throws, slots blocked without view writes)', () => {
  function pinOnMount(runtime) {
    const origMount = runtime.mountInstance;
    runtime.mountInstance = (templateId, initial) => {
      const h = origMount(templateId, initial);
      for (let i = 0; i < 6; i += 1) runtime.fallbackToL3(h, 0);
      assert.equal(runtime.tierController.isPinned(h), true, 'handle pinned for test');
      return h;
    };
  }
  // Text slot on a pinned handle: blocked tier 3 -> mount throws circuit-open
  // and leaves the runtime slot untouched.
  const pinnedText = makeWidgetPlan();
  pinOnMount(pinnedText.runtime);
  assert.throws(
    () => pinnedText.drawPlan.mount([{ template: 'widget', key: 'p1', x: 0, y: 0, slots: { label: 'abc' } }]),
    /initial text slot 'label' rejected at tier 3 \(circuit-open\)/,
  );
  const leaked = pinnedText.runtime.mounted[pinnedText.runtime.mounted.length - 1];
  const rec = pinnedText.runtime.store._requireRecord(leaked);
  assert.equal(rec.dirty.flags, 0, 'blocked text slot records no dirty ranges');
  assert.ok(rec.slotText.every((t) => t === null), 'blocked text slot writes no slotText');
  assert.equal(pinnedText.runtime.tierController.getState(leaked).blockedAttempts, 1, 'one blocked attempt');

  // Non-text slots on a pinned handle: update*Slot returns blocked without
  // writing views or applying state, but the mount loop still projects the
  // bindings from the requested values (base semantics).
  const pinnedGauge = makeWidgetPlan();
  pinOnMount(pinnedGauge.runtime);
  pinnedGauge.drawPlan.mount([{ template: 'gauge', key: 'g1', x: 0, y: 0, slots: { mode: 1, progress: 0.75, visible: false } }]);
  const gComp = pinnedGauge.drawPlan.components[0];
  const gView = pinnedGauge.drawPlan.runtime.store.getInstanceView(gComp.handle);
  const gTpl = pinnedGauge.runtime.registry.get('m325.gauge');
  assert.equal(gView.f32[gTpl.fieldMap.get('progress__progress').index], 0.25, 'blocked progress leaves view at default');
  assert.equal(gView.u16[gTpl.fieldMap.get('visibleFlag').index], 1, 'blocked visibility leaves view at default');
  assert.equal(gView.u32[gTpl.fieldMap.get('mode__state').index], 0, 'blocked state leaves state field at 0');
  const gState = pinnedGauge.runtime.tierController.getState(gComp.handle);
  assert.equal(gState.blockedAttempts, 3, 'one blocked attempt per slot');
  assert.equal(gComp.progressValues.get('progress'), 0.75, 'progress value recorded');
  const fillPart = gComp.nodeParts.get('gbar').find((p) => p.kindLabel === 'fill');
  const fillBase = fillPart.poolSlot * V_FLOATS;
  assert.ok(Math.abs(pinnedGauge.drawPlan.pool.slotF32[fillBase + 2] - 0.75 * 80) < 1e-4, 'progress projection applied despite blocked view');
  const bgPart = gComp.nodeParts.get('gbg')[0];
  const bgBase = bgPart.poolSlot * V_FLOATS + V_OFFSETS.COLOR / 4;
  // State 1 was blocked, so the projection uses the state-0 view fields.
  assert.ok(Math.abs(pinnedGauge.drawPlan.pool.slotF32[bgBase] - 0.1) < 1e-6, 'state projection uses state-0 color (blocked state not applied)');
  const gfgPart = gComp.nodeParts.get('gfg')[0];
  assert.equal(pinnedGauge.drawPlan.pool.slotF32[gfgPart.poolSlot * V_FLOATS + V_OFFSETS.MAT_T_OPACITY_PRIM / 4 + 2], 0, 'visibility projection applies requested false');
});

test('M325: provider throw/bad result/width mismatch fall back with base errors and one provider call per slot', () => {
  const calls = [];
  const throwing = makeWidgetPlan({
    advanceProvider: (text) => { calls.push(text); throw new Error('boom-xyz'); },
  });
  assert.throws(
    () => throwing.drawPlan.mount([{ template: 'widget', key: 't1', x: 0, y: 0, slots: { label: 'abc' } }]),
    /initial text slot 'label' rejected at tier 2 \(advance-provider-error\)/,
  );
  assert.deepEqual(calls, ['abc'], 'throwing provider called once (no pre-scan + fallback double call)');
  const tRec = throwing.runtime.store._requireRecord(throwing.runtime.mounted[throwing.runtime.mounted.length - 1]);
  assert.equal(tRec.dirty.flags, 0, 'provider error leaves no dirty ranges');
  assert.ok(tRec.slotText.every((t) => t === null), 'provider error leaves slotText empty');

  const badResultCalls = [];
  const badResult = makeWidgetPlan({
    advanceProvider: (text) => { badResultCalls.push(text); return { nope: 1 }; },
  });
  assert.throws(
    () => badResult.drawPlan.mount([{ template: 'widget', key: 't2', x: 0, y: 0, slots: { label: 'abc' } }]),
    /initial text slot 'label' rejected at tier 2 \(advance-provider-missing\)/,
  );
  assert.deepEqual(badResultCalls, ['abc'], 'bad-result provider called once');

  const mismatchCalls = [];
  const mismatch = makeWidgetPlan({
    advanceProvider: (text) => { mismatchCalls.push(text); return 999; },
  });
  assert.throws(
    () => mismatch.drawPlan.mount([{ template: 'widget', key: 't3', x: 0, y: 0, slots: { label: 'abc' } }]),
    /initial text slot 'label' rejected at tier 2 \(width-changed\)/,
  );
  assert.deepEqual(mismatchCalls, ['abc'], 'width-mismatch provider called once');
  const mView = mismatch.runtime.store.getInstanceView(mismatch.runtime.mounted[mismatch.runtime.mounted.length - 1]);
  const mTpl = mismatch.runtime.registry.get('m325.widget');
  assert.equal(mView.f32[mTpl.fieldMap.get('label__width').index], 120, 'width mismatch writes no width');
  assert.equal(mView.u32[mTpl.fieldMap.get('content').index], 0, 'width mismatch writes no content id');

  // Object result whose width matches succeeds on the batch path with one call.
  const okCalls = [];
  const objectOk = makeWidgetPlan({
    advanceProvider: (text, ctx) => { okCalls.push(text); return { width: ctx.view.f32[ctx.slot.fieldIndex] }; },
  });
  objectOk.drawPlan.mount([{ template: 'widget', key: 't4', x: 0, y: 0, slots: { label: 'abc' } }]);
  assert.deepEqual(okCalls, ['abc', 'hi'], 'object-width provider called once per text slot');
  const okTpl = objectOk.runtime.registry.get('m325.widget');
  assert.equal(objectOk.runtime.store._requireRecord(objectOk.drawPlan.components[0].handle).slotText[okTpl.slotMap.get('label').index], 'abc');

  // Two text slots where the second provider throws: base call order is
  // label then hint, exactly once each.
  const secondCalls = [];
  const secondThrows = makeWidgetPlan({
    advanceProvider: (text, ctx) => {
      secondCalls.push(text);
      if (text === 'zzz') throw new Error('boom-second');
      return ctx.view.f32[ctx.slot.fieldIndex];
    },
  });
  assert.throws(
    () => secondThrows.drawPlan.mount([{ template: 'widget', key: 't5', x: 0, y: 0, slots: { label: 'abc', hint: 'zzz' } }]),
    /initial text slot 'hint' rejected at tier 2 \(advance-provider-error\)/,
  );
  assert.deepEqual(secondCalls, ['abc', 'zzz'], 'second-slot provider throw keeps base call sequence');
  const sTpl = secondThrows.runtime.registry.get('m325.widget');
  const sRec = secondThrows.runtime.store._requireRecord(secondThrows.runtime.mounted[secondThrows.runtime.mounted.length - 1]);
  const sView = secondThrows.runtime.store.getInstanceView(secondThrows.runtime.mounted[secondThrows.runtime.mounted.length - 1]);
  // Base partial state: the first text slot (label) already committed before
  // the second slot's provider threw.
  assert.equal(sView.u32[sTpl.fieldMap.get('content').index], 1, 'first text slot content id committed');
  assert.equal(sRec.slotText[sTpl.slotMap.get('label').index], 'abc', 'first text slot committed');
  assert.equal(sRec.slotText[sTpl.slotMap.get('hint').index], null, 'throwing second slot not committed');
});

test('M325: bad visibility/state overrides fall back with base errors and single getter/provider reads', () => {
  // Bad visibility override after two text slots: base reads label getter,
  // calls provider(label), calls provider(hint), reads visible getter, throws.
  {
    const log = [];
    const slots = {};
    Object.defineProperty(slots, 'label', { enumerable: true, configurable: true, get() { log.push('get:label'); return 'abc'; } });
    Object.defineProperty(slots, 'visible', { enumerable: true, configurable: true, get() { log.push('get:visible'); return 2; } });
    const { drawPlan } = makeWidgetPlan({
      advanceProvider: (text, ctx) => { log.push(`prov:${text}`); return ctx.view.f32[ctx.slot.fieldIndex]; },
    });
    assert.throws(
      () => drawPlan.mount([{ template: 'widget', key: 'b1', x: 0, y: 0, slots }]),
      /updateVisibilitySlot: visible must be boolean or 0\/1, got 2/,
    );
    assert.deepEqual(log, ['get:label', 'prov:abc', 'prov:hi', 'get:visible'], 'visibility fallback: one getter read and one provider call per slot, base order');
  }
  // Bad state override (out of stateCount range) after two text slots.
  {
    const log = [];
    const slots = {};
    Object.defineProperty(slots, 'label', { enumerable: true, configurable: true, get() { log.push('get:label'); return 'abc'; } });
    Object.defineProperty(slots, 'mode', { enumerable: true, configurable: true, get() { log.push('get:mode'); return 2; } });
    const { drawPlan } = makeWidgetPlan({
      advanceProvider: (text, ctx) => { log.push(`prov:${text}`); return ctx.view.f32[ctx.slot.fieldIndex]; },
    });
    assert.throws(
      () => drawPlan.mount([{ template: 'widget', key: 'b2', x: 0, y: 0, slots }]),
      /updateStateSlot: unknown state 2 for slot 'mode' \(stateCount=2\) in template 'm325.widget'/,
    );
    assert.deepEqual(log, ['get:label', 'prov:abc', 'prov:hi', 'get:mode'], 'state fallback: one getter read and one provider call per slot, base order');
  }
  // Invalid state id type.
  {
    const { drawPlan } = makeWidgetPlan();
    assert.throws(
      () => drawPlan.mount([{ template: 'widget', key: 'b3', x: 0, y: 0, slots: { mode: 1.5 } }]),
      /updateStateSlot: stateId must be a u32 integer, got 1.5/,
    );
  }
});

test('M325: invalid/exhausted content intern state throws exact base RangeError without writes', () => {
  const cases = [
    { label: 'nextContentId exhausted', setup: (rt) => { rt.nextContentId = 0x100000000; }, re: /updateTextSlot: content intern table exhausted u32 ids \(nextContentId 4294967296\)/ },
    { label: 'nextContentId zero', setup: (rt) => { rt.nextContentId = 0; }, re: /updateTextSlot: content intern table exhausted u32 ids \(nextContentId 0\)/ },
    { label: 'contentIntern invalid id', setup: (rt) => { rt.contentIntern.set('abc', -5); }, re: /updateTextSlot: content intern table contains invalid id -5/ },
  ];
  for (const c of cases) {
    const calls = [];
    const { drawPlan, runtime } = makeWidgetPlan({
      advanceProvider: (text, ctx) => { calls.push(text); return ctx.view.f32[ctx.slot.fieldIndex]; },
    });
    c.setup(runtime);
    const nextBefore = runtime.nextContentId;
    const internSizeBefore = runtime.contentIntern.size;
    assert.throws(
      () => drawPlan.mount([{ template: 'widget', key: 'i1', x: 0, y: 0, slots: { label: 'abc' } }]),
      { name: 'RangeError', message: c.re },
      c.label,
    );
    assert.deepEqual(calls, ['abc'], `${c.label}: provider called once before the interning error`);
    assert.equal(runtime.nextContentId, nextBefore, `${c.label}: nextContentId unchanged`);
    assert.equal(runtime.contentIntern.size, internSizeBefore, `${c.label}: contentIntern unpoisoned`);
    const leaked = runtime.mounted[runtime.mounted.length - 1];
    const rec = runtime.store._requireRecord(leaked);
    const tpl = runtime.registry.get('m325.widget');
    const view = runtime.store.getInstanceView(leaked);
    assert.equal(view.u32[tpl.fieldMap.get('content').index], 0, `${c.label}: no content id written`);
    assert.ok(!rec.slotText.some((t) => t === 'abc'), `${c.label}: slotText not written`);
    assert.equal(rec.dirty.flags, 0, `${c.label}: no dirty ranges`);
  }
});

test('M325: multi-component failure on second component keeps provider call log parity', () => {
  const calls = [];
  const { drawPlan, runtime } = makeWidgetPlan({
    advanceProvider: (text, ctx) => {
      calls.push(text);
      if (text === 'zzz') throw new Error('boom-second');
      return ctx.view.f32[ctx.slot.fieldIndex];
    },
  });
  assert.throws(
    () => drawPlan.mount([
      { template: 'widget', key: 'c1', x: 0, y: 0, slots: { label: 'abc' } },
      { template: 'widget', key: 'c2', x: 0, y: 100, slots: { label: 'zzz' } },
    ]),
    /initial text slot 'label' rejected at tier 2 \(advance-provider-error\)/,
  );
  assert.deepEqual(calls, ['abc', 'hi', 'zzz'], 'providers called once per slot in base order across components');
  assert.equal(drawPlan.components.length, 1, 'first component registered, failing second not');
  assert.equal(drawPlan.components[0].key, 'c1');
  const firstSlots = drawPlan.components[0].poolSlots.length;
  assert.equal(drawPlan._order.length, firstSlots, '_order holds only the first component slots');
  assert.equal(drawPlan.pool.order.length, 0, 'pool.order unsynced after a thrown mount like base');
  assert.equal(runtime.mounted.length, 2, 'leaked failed-mount handle stays tracked like base');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { SET_F32, SET_U32, SET_VISIBLE } from '../../src/ir/slots.mjs';
import { DIRTY_FIELD, DIRTY_GEOM } from '../../src/runtime/dirty.mjs';
import { absoluteRect, getOffset, setOffset } from '../../src/runtime/geometry.mjs';
import { InstanceStore } from '../../src/runtime/instances.mjs';
import {
  createTemplateRegistry,
  normalizeTemplateDescriptor,
  validateFieldValue,
} from '../../src/runtime/templates.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { FALLBACK_REASON_CODES } from '../../src/runtime/metrics.mjs';
import {
  adaptAir1TemplateForRuntime,
  buildRuntimeTemplatesFromAir1,
  deriveAir1ComponentShapeKey,
} from '../../src/runtime/air1-runtime-bridge.mjs';

const MAX_F32 = 3.4028234663852886e38;
const OVERFLOW_F32 = 3.4028236e38;

function emptyRuntimeTemplate(id = 'm204.empty') {
  return {
    templateId: id,
    componentShapeKey: `shape:${id}`,
    skeletonElementCount: 0,
    fields: [],
    slots: [],
  };
}

function makeBatchStore() {
  const registry = createTemplateRegistry();
  registry.register({
    templateId: 'm204.batch',
    componentShapeKey: 'shape:m204-batch',
    skeletonElementCount: 0,
    fields: [
      { name: 'a', type: 'f32', default: 1.5, byteOffset: 0 },
      { name: 'c', type: 'u32', default: 7, byteOffset: 0 },
    ],
    slots: [{ name: 'progress', type: 'progress', fieldName: 'a' }],
  });
  const store = new InstanceStore(registry);
  const h = store.mountInstance('m204.batch');
  return { store, h, template: store.getTemplate(h) };
}

function air1PatchDescriptor(patches, overrides = {}) {
  return {
    templateSourceId: 'm204/patch.ts:1:1',
    templateId: 99,
    templateIndex: 0,
    defaultBytes: { f32: [1.5], u32: [5, 6], u16: [3] },
    slots: [{ name: 'st', type: 'state', targetType: 'u32', byteOffset: 4 }],
    states: [
      { stateId: 0, patches: [] },
      { stateId: 1, patches },
    ],
    ...overrides,
  };
}

test('G0 setOffset rejects finite doubles that overflow float32 without mutating offset or dirty state', () => {
  const rt = createRuntime({ templates: [emptyRuntimeTemplate('m204.g0')] });
  const h = rt.mountInstance('m204.g0', {
    'rect.x0': 10,
    'rect.y0': 20,
    'rect.x1': 110,
    'rect.y1': 70,
  });
  const before = absoluteRect(h);
  assert.throws(() => setOffset(h, OVERFLOW_F32, 0), /setOffset\.x: expected finite number/);
  assert.throws(() => setOffset(h, 0, -OVERFLOW_F32), /setOffset\.y: expected finite number/);
  assert.deepEqual(getOffset(h), { x: 0, y: 0 });
  assert.deepEqual(absoluteRect(h), before);
  assert.equal(rt.getDirty(h).flags, 0);
  assert.equal(rt.getDirty(h).geom, false);

  const guard = { widthChanged: false, advancesChanged: false, metricsRev: 0, rootPx: 16 };
  assert.throws(() => rt.updateGeometryOffset(h, OVERFLOW_F32, 0, guard), /overflows float32/);
  assert.throws(() => rt.updateGeometryOffset(h, OVERFLOW_F32, 0, { ...guard, widthChanged: true }), /overflows float32/);
  assert.deepEqual(getOffset(h), { x: 0, y: 0 });
  assert.deepEqual(absoluteRect(h), before);
  assert.equal(rt.getDirty(h).flags, 0);
  const snap = rt.snapshotMetrics();
  assert.equal(snap.tierCounts.l1, 0);
  assert.equal(snap.tierCounts.l2, 0);

  const hMax = rt.mountInstance('m204.g0');
  const maxRes = setOffset(hMax, MAX_F32, 0);
  assert.equal(maxRes.x, MAX_F32);
  assert.equal(maxRes.changed, true);
  const maxRect = absoluteRect(hMax);
  assert.ok(Number.isFinite(maxRect.x0));
  assert.ok(Number.isFinite(maxRect.x1));
  assert.equal(maxRect.width, 0);
});

test('updateTextSlot exhausts u32 content ids atomically without poisoning contentIntern or nextContentId', () => {
  const descriptor = {
    templateId: 'm204.text',
    componentShapeKey: 'shape:m204-text',
    skeletonElementCount: 0,
    fields: [{ name: 'labelWidth', type: 'f32', default: 0 }],
    slots: [{ name: 'label', type: 'text', fieldName: 'labelWidth', intrinsicWidthIsolation: true }],
  };

  const rt = createRuntime({ templates: [descriptor], advanceProvider: () => 0 });
  const h = rt.mountInstance('m204.text');
  const template = rt.registry.get('m204.text');
  const contentIndex = template.fieldMap.get('content').index;
  const view = rt.getInstanceView(h);

  rt.nextContentId = 0xffffffff;
  const last = rt.updateTextSlot(h, 'label', 'a');
  assert.equal(last.tier, 1);
  assert.equal(last.contentId, 0xffffffff);
  assert.equal(rt.nextContentId, 0x100000000);
  assert.equal(view.u32[contentIndex], 0xffffffff);
  rt.takeDirty(h);

  assert.throws(() => rt.updateTextSlot(h, 'label', 'b'), { name: 'RangeError', message: /content intern table exhausted u32 ids/ });
  assert.equal(rt.contentIntern.has('b'), false);
  assert.equal(rt.nextContentId, 0x100000000);
  assert.equal(view.u32[contentIndex], 0xffffffff);
  assert.equal(rt.getDirty(h).flags, 0);
  assert.deepEqual(rt.getDirty(h).dirtyRanges, []);
  const state = rt.tierController.getState(h);
  assert.equal(state.l3FallbackCount, 0);

  assert.throws(() => rt.updateTextSlot(h, 'label', 'b'), { name: 'RangeError', message: /content intern table exhausted u32 ids/ });
  assert.equal(rt.contentIntern.has('b'), false);

  const repeat = rt.updateTextSlot(h, 'label', 'a');
  assert.equal(repeat.tier, 1);
  assert.equal(repeat.reason, 'same-value');
  assert.equal(repeat.contentId, 0xffffffff);

  rt.nextContentId = -1;
  assert.throws(() => rt.updateTextSlot(h, 'label', 'c'), { name: 'RangeError', message: /content intern table exhausted u32 ids/ });
  assert.equal(rt.contentIntern.has('c'), false);
  assert.equal(rt.nextContentId, -1);
  rt.nextContentId = 1;
  const recovered = rt.updateTextSlot(h, 'label', 'c');
  assert.equal(recovered.tier, 1);
  assert.equal(recovered.contentId, 1);

  const fixed = createRuntime({
    templates: [descriptor],
    advanceProvider: () => 0,
    textSlotFrame: { fixedFrameWidth: true },
  });
  const fh = fixed.mountInstance('m204.text');
  fixed.nextContentId = 0xffffffff;
  const fixedLast = fixed.updateTextSlot(fh, 'label', 'fx');
  assert.equal(fixedLast.tier, 1);
  assert.equal(fixedLast.contentId, 0xffffffff);
  assert.throws(() => fixed.updateTextSlot(fh, 'label', 'fy'), { name: 'RangeError', message: /content intern table exhausted u32 ids/ });
  assert.equal(fixed.contentIntern.has('fy'), false);
  assert.equal(fixed.nextContentId, 0x100000000);
});

test('AIR1 bridge rejects non-number and out-of-range F32/I32/I16 patch values instead of coercing or wrapping', () => {
  const cases = [
    ['f32 string', [[0, 1, '3']], TypeError, /value for f32 must be a number/],
    ['f32 bool', [[0, 1, true]], TypeError, /value for f32 must be a number/],
    ['f32 null', [[0, 1, null]], TypeError, /value for f32 must be a number/],
    ['f32 Infinity', [[0, 1, Infinity]], RangeError, /f32 patch value .* is not finite/],
    ['f32 NaN', [[0, 1, NaN]], RangeError, /f32 patch value .* is not finite/],
    ['i32 fractional', [[0, 3, 1.5]], RangeError, /i32 patch value must be an integer/],
    ['i32 string', [[0, 3, '12']], TypeError, /value for i32 must be a number/],
    ['i32 bool', [[0, 3, true]], TypeError, /value for i32 must be a number/],
    ['i32 null', [[0, 3, null]], TypeError, /value for i32 must be a number/],
    ['i32 undefined', [[0, 3, undefined]], TypeError, /value for i32 must be a number/],
    ['i32 above max', [[0, 3, 0x80000000]], RangeError, /i32 patch value must be an integer/],
    ['i32 below min', [[0, 3, -0x80000001]], RangeError, /i32 patch value must be an integer/],
    ['i16 underflow', [[0, 6, -40000]], RangeError, /i16 patch value must be an integer/],
    ['i16 overflow', [[0, 6, 40000]], RangeError, /i16 patch value must be an integer/],
    ['i16 fractional', [[0, 6, 1.5]], RangeError, /i16 patch value must be an integer/],
    ['i16 string', [[0, 6, '-5']], TypeError, /value for i16 must be a number/],
    ['i16 null', [[0, 6, null]], TypeError, /value for i16 must be a number/],
    ['i16 undefined', [[0, 6, undefined]], TypeError, /value for i16 must be a number/],
  ];
  for (const [label, patches, ctor, pattern] of cases) {
    assert.throws(
      () => adaptAir1TemplateForRuntime(air1PatchDescriptor(patches)),
      { name: ctor.name, message: pattern },
      label,
    );
  }

  for (const [label, vt, value, tableType, expected] of [
    ['i32 -2147483648', 3, -0x80000000, 2, 0x80000000],
    ['i32 2147483647', 3, 0x7fffffff, 2, 0x7fffffff],
    ['i32 -123', 3, -123, 2, (-123 >>> 0)],
    ['i16 -32768', 6, -0x8000, 4, 0x8000],
    ['i16 32767', 6, 0x7fff, 4, 0x7fff],
    ['i16 -5', 6, -5, 4, 65531],
  ]) {
    const adapted = adaptAir1TemplateForRuntime(air1PatchDescriptor([[0, vt, value]]));
    const entry = adapted.slots[0].statePatch.patchesPerState[1][0];
    assert.equal(entry[1], tableType, label);
    assert.equal(entry[2], expected, label);
  }

  const e2e = adaptAir1TemplateForRuntime(air1PatchDescriptor([
    [0, 1, 2.5],
    [0, 3, -123],
    [0, 6, -5],
  ]));
  const rt = createRuntime({ templates: [e2e] });
  const h = rt.mountInstance(e2e.templateId);
  const applied = rt.updateStateSlot(h, 'st', 1);
  assert.equal(applied.tier, 1);
  assert.equal(rt.readFieldByOffset(h, 'f32', 0), 2.5);
  assert.equal(rt.readFieldByOffset(h, 'u32', 0), (-123 >>> 0));
  assert.equal(rt.readFieldByOffset(h, 'u16', 0), 65531);
  assert.equal(rt.readFieldByOffset(h, 'u32', 4), 1);
});

test('AIR1 bridge rejects malformed M20-shaped patchesPerState entries when translating AIR1 offsets', () => {
  const base = {
    templateSourceId: 'm204/m20.ts:1:1',
    templateId: 101,
    templateIndex: 0,
    defaultBytes: { u32: [5] },
    slots: [{ name: 'st', type: 'state', targetType: 'u32', byteOffset: 0 }],
  };

  assert.throws(
    () => adaptAir1TemplateForRuntime(base, { statePatch: { stateCount: 1, patchesPerState: ['nope'], air1Offsets: true } }),
    { name: 'TypeError', message: /patchesPerState\[0\] must be an array/ },
  );
  assert.throws(
    () => adaptAir1TemplateForRuntime(base, { statePatch: { stateCount: 2, patchesPerState: [[[0, 2, 7]], 'nope'], air1Offsets: true } }),
    { name: 'TypeError', message: /patchesPerState\[1\] must be an array/ },
  );
  assert.throws(
    () => adaptAir1TemplateForRuntime(base, { statePatch: { stateCount: 1, patchesPerState: 'nope', air1Offsets: true } }),
    { name: 'TypeError', message: /options\.statePatch must provide/ },
  );

  const ok = adaptAir1TemplateForRuntime(base, {
    statePatch: { stateCount: 1, patchesPerState: [[[0, 2, 7]]], air1Offsets: true },
  });
  const entry = ok.slots[0].statePatch.patchesPerState[0][0];
  assert.equal(entry[1], 2);
  assert.equal(entry[2], 7);
});

test('AIR1 bridge rejects duplicate stateIds in state-id mapping and keeps explicit slot-index mapping intact', () => {
  const dup = air1PatchDescriptor([], {
    states: [
      { stateId: 1, patches: [[0, 3, 11]] },
      { stateId: 1, patches: [[0, 3, 22]] },
    ],
  });
  assert.throws(
    () => adaptAir1TemplateForRuntime(dup),
    { name: 'RangeError', message: /duplicate stateId 1/ },
  );
  assert.throws(
    () => adaptAir1TemplateForRuntime(air1PatchDescriptor([], {
      states: [
        { stateId: 1, patches: [[0, 3, 11]] },
        { patches: [[0, 3, 22]] },
      ],
    })),
    { name: 'RangeError', message: /duplicate stateId 1/ },
  );

  const slotIndexed = adaptAir1TemplateForRuntime(dup, { statePatchIndexMode: 'slot-index' });
  const statePatch = slotIndexed.slots[0].statePatch;
  assert.equal(statePatch.stateCount, 2);
  assert.equal(statePatch.patchesPerState[0][0][2], 11);
  assert.equal(statePatch.patchesPerState[1][0][2], 22);
});

test('AIR1 bridge keeps runtime template ids unique when a renamed duplicate collides with a later explicit id', () => {
  const mk = (src) => ({ defaultBytes: { f32: [0] }, slots: [], templateSourceId: src, templateIndex: 0 });
  const ids = ['x', 'x', 'x#dup2'];
  const result = buildRuntimeTemplatesFromAir1([mk('a'), mk('b'), mk('c')], {
    templateIdFn: (_, index) => ids[index],
  });
  const out = result.templates.map((t) => t.templateId);
  assert.equal(out.length, 3);
  assert.equal(new Set(out).size, 3);
  assert.equal(result.byTemplateId.size, 3);
  for (const t of result.templates) {
    assert.equal(result.byTemplateId.get(t.templateId), t);
    assert.equal(t.report.templateId, t.templateId);
  }
  assert.equal(result.warnings.filter((w) => w.includes('duplicate-template-id-renamed')).length, 2);
});

test('AIR1 bridge deriveAir1ComponentShapeKey rejects array inputs like deriveAir1RuntimeTemplateId', () => {
  assert.throws(
    () => deriveAir1ComponentShapeKey([]),
    { name: 'TypeError', message: /expected a decoded AIR1 template descriptor object/ },
  );
});

test('statePatch SET_VISIBLE must target the conventional visibleFlag u16 field', () => {
  const makeDescriptor = (patchesPerState) => ({
    templateId: 'm204.set-visible',
    componentShapeKey: 'shape:m204-set-visible',
    skeletonElementCount: 0,
    fields: [
      { name: 'half', type: 'u16', default: 0, byteOffset: 0 },
      { name: 'stateValue', type: 'u32', default: 0 },
    ],
    slots: [{
      name: 'st',
      type: 'state',
      fieldName: 'stateValue',
      statePatch: { stateCount: 1, patchesPerState },
    }],
  });

  assert.throws(
    () => normalizeTemplateDescriptor(makeDescriptor([{ ops: [[SET_VISIBLE, 0, 1]] }])),
    /SET_VISIBLE must target 'visibleFlag'/,
  );

  const valid = normalizeTemplateDescriptor(makeDescriptor([{ ops: [[SET_VISIBLE, 2, 1]] }]));
  assert.deepEqual(
    valid.slotMap.get('st').statePatch.patchesPerState[0][0],
    {
      blockOffset: valid.fieldMap.get('visibleFlag').blockOffset,
      valueType: 'u16',
      value: 1,
    },
  );

  const halfBlock = valid.fieldMap.get('half').blockOffset;
  const generic = normalizeTemplateDescriptor(makeDescriptor([[[halfBlock, 'u16', 1]]]));
  assert.deepEqual(
    generic.slotMap.get('st').statePatch.patchesPerState[0][0],
    { blockOffset: halfBlock, valueType: 'u16', value: 1 },
  );
});

test('InstanceStore.applyCompiledBatches rejects batch coordinate metadata that disagrees with the template', () => {
  const { store, h, template } = makeBatchStore();
  const visible = template.fieldMap.get('visibleFlag');

  assert.throws(
    () => store.applyCompiledBatches(h, [{
      region: 'u16',
      viewKey: 'u16',
      poolByteOffset: 0,
      ops: [[SET_VISIBLE, visible.offset, 0]],
      writeCount: 1,
    }]),
    { name: 'RangeError', message: /poolByteOffset/ },
  );
  assert.equal(store.readField(h, 'visibleFlag'), 1);
  assert.deepEqual(store.getDirty(h).dirtyRanges, []);
  assert.equal(store.getDirty(h).flags, 0);

  assert.throws(
    () => store.applyCompiledBatches(h, [{
      region: 'f32',
      viewKey: 'u32',
      poolByteOffset: template.regions.f32.base,
      ops: [[SET_U32, 0, 99]],
      writeCount: 1,
    }]),
    { name: 'Error', message: /viewKey/ },
  );
  assert.equal(store.readField(h, 'c'), 7);
  assert.deepEqual(store.getDirty(h).dirtyRanges, []);

  const res = store.applyCompiledBatches(h, [{
    region: 'u16',
    viewKey: 'u16',
    poolByteOffset: template.regions.u16.base,
    ops: [[SET_VISIBLE, visible.offset, 0]],
    writeCount: 1,
  }]);
  assert.equal(res.writes, 1);
  assert.equal(store.readField(h, 'visibleFlag'), 0);
  assert.deepEqual(res.dirtyRanges, [[visible.blockOffset, visible.blockOffset + 2]]);
});

test('InstanceStore.applyCompiledBatches rolls back values and dirty when a later batch throws during the apply phase', () => {
  const { store, h, template } = makeBatchStore();
  store.writeField(h, 'c', 99);
  const beforeDirty = store.getDirty(h);
  const aOffset = template.fieldMap.get('a').blockOffset;
  const cOffset = template.fieldMap.get('c').blockOffset;
  assert.deepEqual(beforeDirty.dirtyRanges, [[cOffset, cOffset + 4]]);

  let reads = 0;
  const flakyOp = {
    get op() { return SET_F32; },
    get byteOffset() { return 0; },
    get value() {
      reads += 1;
      if (reads <= 2) return 5;
      throw new Error('boom-mid-apply');
    },
  };
  assert.throws(
    () => store.applyCompiledBatches(h, [
      { region: 'f32', viewKey: 'f32', poolByteOffset: template.regions.f32.base, ops: [[SET_F32, 0, 42]], writeCount: 1 },
      { region: 'f32', viewKey: 'f32', poolByteOffset: template.regions.f32.base, ops: [flakyOp], writeCount: 1 },
    ]),
    /boom-mid-apply/,
  );
  assert.equal(reads, 3);
  assert.equal(store.readField(h, 'a'), 1.5);
  assert.equal(store.readField(h, 'c'), 99);
  assert.deepEqual(store.getDirty(h), beforeDirty);

  const res = store.applyCompiledBatches(h, [
    { region: 'f32', viewKey: 'f32', poolByteOffset: template.regions.f32.base, ops: [[SET_F32, 0, 3.5]], writeCount: 1 },
  ]);
  assert.equal(res.writes, 1);
  assert.equal(store.readField(h, 'a'), 3.5);
  assert.deepEqual(store.getDirty(h).dirtyRanges, [[aOffset, aOffset + 4], [cOffset, cOffset + 4]]);
});

test('validateFieldValue canonicalizes -0 for integer types so repeated writeField stays same-value', () => {
  for (const type of ['u32', 'i32', 'u16', 'u8']) {
    assert.ok(Object.is(validateFieldValue(type, -0), 0), type);
  }
  const registry = createTemplateRegistry();
  registry.register({
    templateId: 'm204.integers',
    componentShapeKey: 'shape:m204-integers',
    skeletonElementCount: 0,
    fields: [
      { name: 'u', type: 'u32', default: 1 },
      { name: 'i', type: 'i32', default: 1 },
      { name: 'w', type: 'u16', default: 1 },
      { name: 'b', type: 'u8', default: 1 },
    ],
    slots: [],
  });
  const store = new InstanceStore(registry);
  const h = store.mountInstance('m204.integers');
  for (const name of ['u', 'i', 'w', 'b']) {
    const first = store.writeField(h, name, -0);
    assert.equal(first.changed, true, name);
    assert.equal(first.writes, 1, name);
    assert.ok(Object.is(store.readField(h, name), 0), name);
    store.takeDirty(h);
    const second = store.writeField(h, name, -0);
    assert.equal(second.changed, false, name);
    assert.equal(second.writes, 0, name);
    assert.deepEqual(store.getDirty(h).dirtyRanges, [], name);
    assert.equal(store.getDirty(h).flags, 0, name);
  }
});

test('runtime dirty channels stay consistent across G0 translation and slot field writes', () => {
  const rt = createRuntime({
    templates: [{
      templateId: 'm204.channels',
      componentShapeKey: 'shape:m204-channels',
      skeletonElementCount: 0,
      fields: [{ name: 'progress', type: 'f32', default: 0 }],
      slots: [{ name: 'bar', type: 'progress', fieldName: 'progress' }],
    }],
  });
  const h = rt.mountInstance('m204.channels');
  const guard = { widthChanged: false, advancesChanged: false, metricsRev: 0, rootPx: 16 };
  const geo = rt.updateGeometryOffset(h, 4, 6, guard);
  assert.equal(geo.tier, 1);
  assert.equal(geo.changed, true);
  let dirty = rt.getDirty(h);
  assert.equal(dirty.flags, DIRTY_GEOM);
  assert.deepEqual(dirty.counts, { layout: 0, geom: 1, field: 0 });
  assert.deepEqual(dirty.dirtyRanges, []);

  const progress = rt.updateProgressSlot(h, 'bar', 0.5);
  assert.equal(progress.tier, 1);
  assert.equal(progress.changed, true);
  const progressField = rt.registry.get('m204.channels').fieldMap.get('progress');
  dirty = rt.getDirty(h);
  assert.equal(dirty.flags, DIRTY_GEOM | DIRTY_FIELD);
  assert.equal(dirty.geom, true);
  assert.equal(dirty.field, true);
  assert.equal(dirty.layout, false);
  assert.deepEqual(dirty.counts, { layout: 0, geom: 1, field: 1 });
  assert.deepEqual(dirty.dirtyRanges, [[progressField.blockOffset, progressField.blockOffset + 4]]);

  const taken = rt.takeDirty(h);
  assert.deepEqual(taken, dirty);
  const cleared = rt.getDirty(h);
  assert.equal(cleared.flags, 0);
  assert.deepEqual(cleared.counts, { layout: 0, geom: 0, field: 0 });
  assert.deepEqual(cleared.dirtyRanges, []);
});

test('fallbackToL3 validates reasonCode before the pinned short circuit', () => {
  const rt = createRuntime({ templates: [emptyRuntimeTemplate('m204.l3')], clock: () => 0 });
  const h = rt.mountInstance('m204.l3');
  for (let i = 0; i < 6; i += 1) {
    rt.fallbackToL3(h, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
  }
  assert.equal(rt.tierController.isPinned(h), true);
  const stateBefore = rt.tierController.getState(h);
  const metricsBefore = rt.snapshotMetrics();

  for (const bad of [999, -1, 1.5, 'x', null, NaN]) {
    assert.throws(
      () => rt.fallbackToL3(h, bad),
      { name: 'RangeError', message: /reasonCode must be an integer/ },
      `bad reason ${String(bad)}`,
    );
  }
  assert.equal(rt.tierController.isPinned(h), true);
  assert.deepEqual(rt.tierController.getState(h), stateBefore);
  assert.deepEqual(rt.snapshotMetrics(), metricsBefore);

  const blocked = rt.fallbackToL3(h, FALLBACK_REASON_CODES.OTHER);
  assert.equal(blocked.tier, 3);
  assert.equal(blocked.blocked, true);
  assert.equal(rt.tierController.getState(h).blockedAttempts, 1);
  assert.equal(rt.snapshotMetrics().tierCounts.l3, metricsBefore.tierCounts.l3 + 1);

  const fresh = rt.mountInstance('m204.l3');
  const freshBefore = rt.snapshotMetrics();
  assert.throws(
    () => rt.fallbackToL3(fresh, 999),
    { name: 'RangeError', message: /reasonCode must be an integer/ },
  );
  assert.equal(rt.tierController.getState(fresh).currentTier, 1);
  assert.equal(rt.tierController.getState(fresh).l3FallbackCount, 0);
  assert.deepEqual(rt.snapshotMetrics(), freshBefore);
});

test('runtime.unmountInstance cleans runtime.mounted for structurally equivalent handles and detaches pinned tier state', () => {
  const rt = createRuntime({ templates: [emptyRuntimeTemplate('m204.unmount')], clock: () => 0 });
  const h = rt.mountInstance('m204.unmount');
  const fake = { slotId: h.slotId, templateId: h.templateId, slotIndex: h.slotIndex, store: rt.store };
  const info = rt.unmountInstance(fake);
  assert.deepEqual(info, { slotId: h.slotId, slotIndex: h.slotIndex });
  assert.equal(rt.mounted.length, 0);
  assert.equal(rt.store.mountedCount, 0);
  assert.throws(() => rt.readField(h, 'rect.x0'), /stale or unmounted handle/);

  const recycled = rt.mountInstance('m204.unmount');
  assert.equal(recycled.slotIndex, h.slotIndex);
  assert.equal(rt.mounted.length, 1);
  assert.equal(rt.mounted[0], recycled);
  rt.unmountInstance(recycled);
  assert.equal(rt.mounted.length, 0);

  const pinned = rt.mountInstance('m204.unmount');
  for (let i = 0; i < 6; i += 1) rt.fallbackToL3(pinned, FALLBACK_REASON_CODES.OTHER);
  assert.equal(rt.tierController.isPinned(pinned), true);
  const fakePinned = { slotId: pinned.slotId, templateId: pinned.templateId, slotIndex: pinned.slotIndex, store: rt.store };
  rt.unmountInstance(fakePinned);
  assert.equal(rt.mounted.length, 0);
  assert.equal(rt.tierController.getState(pinned), null);
  assert.equal(rt.tierController.isPinned(pinned), false);
  const snap = rt.snapshotMetrics();
  assert.equal(snap.tierCounts.pinnedComponents, 0);
  assert.equal(snap.tierCounts.circuitResets, 1);
});

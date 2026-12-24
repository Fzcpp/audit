import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SET_F32,
  SET_U32,
  SET_VISIBLE,
} from '../../src/ir/slots.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { createMetrics, FALLBACK_REASON_CODES } from '../../src/runtime/metrics.mjs';

const F32 = {
  textWidth: { offset: 0 },
  progress: { offset: 4 },
  looseWidth: { offset: 8 },
  colorR: { offset: 12 },
  colorG: { offset: 16 },
  colorB: { offset: 20 },
  colorA: { offset: 24 },
  'rect.x0': { offset: 28 },
  'rect.y0': { offset: 32 },
  'rect.x1': { offset: 36 },
  'rect.y1': { offset: 40 },
};
const U32 = {
  stateValue: { offset: 0 },
  orderKey: { offset: 4 },
  stateBValue: { offset: 8 },
  content: { offset: 12 },
};
const U16 = {
  visibleFlag: { offset: 0 },
};
// Flat instance-block offsets: f32 base 0 (44 bytes), u32 base 44 (16 bytes),
// u16 base 60 (2 bytes), blockBytes aligned to 64.
const BLOCK = {
  textWidth: 0,
  progress: 4,
  content: 56,
  visibleFlag: 60,
  stateValue: 44,
  orderKey: 48,
  colorR: 12,
  colorA: 24,
};

function hudDescriptor() {
  return {
    templateId: 'hud.card',
    componentShapeKey: 'shape:hud-card',
    skeletonElementCount: 4,
    fields: [
      { name: 'textWidth', type: 'f32', default: 0, byteOffset: F32.textWidth.offset },
      { name: 'progress', type: 'f32', default: 0, byteOffset: F32.progress.offset },
      { name: 'looseWidth', type: 'f32', default: 0, byteOffset: F32.looseWidth.offset },
      { name: 'colorR', type: 'f32', default: 0.1, byteOffset: F32.colorR.offset },
      { name: 'colorG', type: 'f32', default: 0.2, byteOffset: F32.colorG.offset },
      { name: 'colorB', type: 'f32', default: 0.3, byteOffset: F32.colorB.offset },
      { name: 'colorA', type: 'f32', default: 1, byteOffset: F32.colorA.offset },
      { name: 'stateValue', type: 'u32', default: 0, byteOffset: U32.stateValue.offset },
      { name: 'orderKey', type: 'u32', default: 0, byteOffset: U32.orderKey.offset },
      { name: 'stateBValue', type: 'u32', default: 0, byteOffset: U32.stateBValue.offset },
    ],
    slots: [
      { name: 'label', type: 'text', fieldName: 'textWidth', intrinsicWidthIsolation: true },
      { name: 'looseLabel', type: 'text', fieldName: 'looseWidth', intrinsicWidthIsolation: false },
      { name: 'bar', type: 'progress', fieldName: 'progress' },
      {
        name: 'cardState',
        type: 'state',
        fieldName: 'stateValue',
        statePatch: {
          stateCount: 3,
          patchesPerState: [
            [
              [BLOCK.colorR, 'f32', 0.1],
              [16, 'f32', 0.2],
              [20, 'f32', 0.3],
              [24, 'f32', 1],
              [BLOCK.orderKey, 'u32', 0],
            ],
            [
              [BLOCK.colorR, 'f32', 1],
              [16, 'f32', 0.5],
              [20, 'f32', 0.25],
              [24, 'f32', 1],
              [BLOCK.orderKey, 'u32', 2],
            ],
            {
              ops: [
                [SET_F32, 12, 0.9],
                { op: SET_F32, byteOffset: 16, value: 0.8 },
                [SET_F32, 20, 0.7],
                [SET_F32, 24, 0.6],
                { op: SET_U32, byteOffset: 4, value: 5 },
              ],
            },
          ],
        },
      },
      { name: 'plainState', type: 'state', fieldName: 'stateBValue' },
      { name: 'vis', type: 'visibility' },
    ],
  };
}

function makeRuntime(extra = {}) {
  const metrics = extra.metrics || createMetrics();
  const runtime = createRuntime({
    templates: [hudDescriptor()],
    metrics,
    advanceProvider: extra.advanceProvider,
    clock: extra.clock,
    metricsRev: extra.metricsRev,
    rootPx: extra.rootPx,
  });
  return { runtime, metrics };
}

test('hud layout offsets used by expectations match the normalized template', () => {
  const { runtime } = makeRuntime();
  const template = runtime.registry.get('hud.card');
  for (const [name, spec] of Object.entries(F32)) {
    assert.equal(template.fieldMap.get(name).offset, spec.offset, name);
  }
  for (const [name, spec] of Object.entries(U32)) {
    assert.equal(template.fieldMap.get(name).offset, spec.offset, name);
  }
  assert.equal(template.fieldMap.get('visibleFlag').offset, U16.visibleFlag.offset);
  assert.equal(template.regions.f32.base, 0);
  assert.equal(template.regions.f32.bytes, 44);
  assert.equal(template.regions.u32.base, 44);
  assert.equal(template.regions.u16.base, 60);
  assert.equal(template.blockBytes, 64);
  for (const [name, blockOffset] of Object.entries(BLOCK)) {
    assert.equal(template.fieldMap.get(name).blockOffset, blockOffset, `blockOffset ${name}`);
  }
});

test('updateTextSlot L1 writes width and content fields with field dirty ranges and zero kernel/measure calls', () => {
  const calls = [];
  const { runtime, metrics } = makeRuntime({
    advanceProvider: (text, ctx) => {
      calls.push({ text, templateId: ctx.templateId, slotName: ctx.slotName });
      return 12;
    },
  });
  const h = runtime.mountInstance('hud.card', { textWidth: 12 });
  const view = runtime.getInstanceView(h);
  const contentIndex = runtime.registry.get('hud.card').fieldMap.get('content').index;
  const f32WidthIndex = runtime.registry.get('hud.card').fieldMap.get('textWidth').index;

  assert.deepEqual(runtime.getDirty(h).dirtyRanges, []);
  const res = runtime.updateTextSlot(h, 'label', '12');
  assert.equal(res.tier, 1);
  assert.equal(res.changed, true);
  assert.equal(res.width, 12);
  assert.equal(res.contentId, 1);
  assert.equal(res.writes, 2);
  assert.deepEqual(res.dirtyRanges, [[BLOCK.textWidth, BLOCK.textWidth + 4], [BLOCK.content, BLOCK.content + 4]]);
  assert.equal(view.f32[f32WidthIndex], 12);
  assert.equal(view.u32[contentIndex], 1);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { text: '12', templateId: 'hud.card', slotName: 'label' });

  let snap = metrics.snapshot();
  assert.equal(snap.tierCounts.l1, 1);
  assert.equal(snap.tierCounts.l2, 0);
  assert.equal(snap.tierCounts.l3, 0);
  assert.equal(snap.tierCounts.kernelSteps, 0);
  assert.equal(snap.tierCounts.measureTextCalls, 0);
  assert.equal(snap.kernelStepCalls, 0);
  assert.equal(snap.measureTextCalls, 0);
  assert.equal(snap.slotWrites, 2);
  assert.equal(snap.fallbackCounts.length, 12);
  assert.ok(snap.fallbackCounts.every((count) => count === 0));
  assert.ok(Array.isArray(snap.fallbackReasonCounts));

  const taken = runtime.takeDirty(h);
  assert.equal(taken.field, true);
  assert.equal(taken.layout, false);
  assert.equal(taken.geom, false);
  assert.deepEqual(taken.dirtyRanges, [[0, 4], [56, 60]]);
  assert.deepEqual(runtime.getDirty(h).dirtyRanges, []);

  const same = runtime.updateTextSlot(h, 'label', '12');
  assert.equal(same.tier, 1);
  assert.equal(same.changed, false);
  assert.equal(same.reason, 'same-value');
  assert.equal(same.writes, 0);
  assert.deepEqual(same.dirtyRanges, []);
  assert.equal(calls.length, 2, 'same-value check still consults provider before early return');
  assert.equal(metrics.snapshot().slotWrites, 2);
  assert.equal(metrics.snapshot().tierCounts.l1, 2);

  const moved = runtime.updateTextSlot(h, 'label', '42');
  assert.equal(moved.tier, 1);
  assert.equal(moved.changed, true);
  assert.equal(moved.contentId, 2);
  assert.equal(view.u32[contentIndex], 2);
  assert.deepEqual(moved.dirtyRanges, [[0, 4], [56, 60]]);
  assert.equal(metrics.snapshot().slotWrites, 4);
  assert.equal(metrics.snapshot().kernelStepCalls, 0);
  assert.equal(metrics.snapshot().measureTextCalls, 0);
});

test('L1 batched K text updates keep typed values, content interning, dirty ranges and zero kernel/measure counts', () => {
  const { runtime, metrics } = makeRuntime({ advanceProvider: () => 12 });
  const h = runtime.mountInstance('hud.card', { textWidth: 12 });
  const template = runtime.registry.get('hud.card');
  const view = runtime.getInstanceView(h);
  const contentIndex = template.fieldMap.get('content').index;
  const widthIndex = template.fieldMap.get('textWidth').index;
  const K = 25;

  for (let i = 0; i < K; i += 1) {
    const text = `${i}`;
    const res = runtime.updateTextSlot(h, 'label', text);
    assert.equal(res.tier, 1, `update ${i}`);
    assert.equal(res.changed, true);
    assert.equal(res.contentId, runtime.contentIntern.get(text));
    assert.equal(view.u32[contentIndex], res.contentId);
    assert.equal(view.f32[widthIndex], 12);
    assert.deepEqual(res.dirtyRanges, [[0, 4], [56, 60]]);
  }
  const idForFirst = runtime.contentIntern.get('0');
  const repeat = runtime.updateTextSlot(h, 'label', '0');
  assert.equal(repeat.contentId, idForFirst, 'content ids are interned and stable');
  assert.equal(view.u32[contentIndex], idForFirst);

  const snap = metrics.snapshot();
  assert.equal(snap.tierCounts.l1, K + 1);
  assert.equal(snap.tierCounts.l2, 0);
  assert.equal(snap.tierCounts.l3, 0);
  assert.equal(snap.kernelStepCalls, 0);
  assert.equal(snap.measureTextCalls, 0);
  assert.equal(snap.slotWrites, (K + 1) * 2);
  const taken = runtime.takeDirty(h);
  assert.deepEqual(taken.dirtyRanges, [[0, 4], [56, 60]]);
  assert.deepEqual(runtime.takeDirty(h).dirtyRanges, []);
});

test('non-isolated text slots route to tier 2 without calling the provider or mutating state', () => {
  let providerCalls = 0;
  const { runtime, metrics } = makeRuntime({
    advanceProvider: () => {
      providerCalls += 1;
      return 12;
    },
  });
  const h = runtime.mountInstance('hud.card', { looseWidth: 15 });
  const view = runtime.getInstanceView(h);
  const template = runtime.registry.get('hud.card');
  const widthIndex = template.fieldMap.get('looseWidth').index;
  const contentIndex = template.fieldMap.get('content').index;

  const res = runtime.updateTextSlot(h, 'looseLabel', 'hello');
  assert.equal(res.tier, 2);
  assert.equal(res.reason, 'text-slot-not-isolated');
  assert.equal(res.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(res.changed, false);
  assert.equal(providerCalls, 0);
  assert.equal(view.f32[widthIndex], 15);
  assert.equal(view.u32[contentIndex], 0);
  assert.deepEqual(runtime.getDirty(h).dirtyRanges, []);
  const snap = metrics.snapshot();
  assert.equal(snap.tierCounts.l2, 1);
  assert.equal(snap.tierCounts.l1ToL2, 1);
  assert.equal(snap.fallbackCounts[FALLBACK_REASON_CODES.L1_ADMISSION_FAIL], 1);
  assert.equal(snap.slotWrites, 0);
  assert.equal(snap.kernelStepCalls, 0);
  assert.equal(snap.measureTextCalls, 0);
});

test('width changes or provider misses route to tier 2 without corrupting instance state', () => {
  const { runtime, metrics } = makeRuntime({ advanceProvider: () => 12 });
  const h = runtime.mountInstance('hud.card', { textWidth: 12 });
  const view = runtime.getInstanceView(h);
  const template = runtime.registry.get('hud.card');
  const widthIndex = template.fieldMap.get('textWidth').index;
  const contentIndex = template.fieldMap.get('content').index;

  runtime.advanceProvider = () => 15;
  const changed = runtime.updateTextSlot(h, 'label', '99');
  assert.equal(changed.tier, 2);
  assert.equal(changed.reason, 'width-changed');
  assert.equal(changed.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(changed.changed, false);
  assert.equal(changed.currentWidth, 12);
  assert.equal(changed.nextWidth, 15);
  assert.equal(view.f32[widthIndex], 12);
  assert.equal(view.u32[contentIndex], 0);
  assert.deepEqual(runtime.getDirty(h).dirtyRanges, []);

  runtime.advanceProvider = () => 12;
  const accepted = runtime.updateTextSlot(h, 'label', '99');
  assert.equal(accepted.tier, 1);
  assert.equal(accepted.changed, true);
  assert.equal(view.u32[contentIndex], accepted.contentId);
  assert.deepEqual(accepted.dirtyRanges, [[0, 4], [56, 60]]);
  runtime.takeDirty(h);

  let snap = metrics.snapshot();
  assert.equal(snap.tierCounts.l1, 1);
  assert.equal(snap.tierCounts.l2, 1);
  assert.equal(snap.tierCounts.l1ToL2, 1);
  assert.equal(snap.tierCounts.l2ToL1, 1);
  assert.equal(snap.fallbackCounts[FALLBACK_REASON_CODES.L1_ADMISSION_FAIL], 1);
  assert.equal(snap.kernelStepCalls, 0);
  assert.equal(snap.measureTextCalls, 0);

  const beforeTextId = view.u32[contentIndex];
  runtime.advanceProvider = undefined;
  const missing = runtime.updateTextSlot(h, 'label', 'new');
  assert.equal(missing.tier, 2);
  assert.equal(missing.reason, 'advance-provider-missing');
  assert.equal(view.u32[contentIndex], beforeTextId);
  assert.equal(view.f32[widthIndex], 12);
  assert.deepEqual(runtime.getDirty(h).dirtyRanges, []);

  const optionsProvider = runtime.updateTextSlot(h, 'label', 'new', { advanceProvider: () => ({ width: 12 }) });
  assert.equal(optionsProvider.tier, 1);
  assert.equal(optionsProvider.changed, true);
  assert.equal(view.f32[widthIndex], 12);
  runtime.takeDirty(h);

  runtime.advanceProvider = () => undefined;
  assert.equal(runtime.updateTextSlot(h, 'label', 'x').reason, 'advance-provider-missing');
  runtime.advanceProvider = () => ({ width: NaN });
  assert.equal(runtime.updateTextSlot(h, 'label', 'x').reason, 'advance-provider-missing');
  runtime.advanceProvider = () => -1;
  assert.equal(runtime.updateTextSlot(h, 'label', 'x').reason, 'advance-provider-missing');
  runtime.advanceProvider = () => {
    throw new Error('boom');
  };
  const errored = runtime.updateTextSlot(h, 'label', 'x');
  assert.equal(errored.tier, 2);
  assert.equal(errored.reason, 'advance-provider-error');
  assert.equal(errored.error, 'boom');
  assert.deepEqual(runtime.getDirty(h).dirtyRanges, []);

  snap = metrics.snapshot();
  assert.equal(snap.fallbackCounts[FALLBACK_REASON_CODES.FONT_NOT_VERIFIED_OR_CHAR_MISS], 5);
  assert.equal(snap.kernelStepCalls, 0);
  assert.equal(snap.measureTextCalls, 0);
});

test('updateProgressSlot writes f32 values in [0,1] with exact dirty ranges and same-value short circuit', () => {
  const { runtime, metrics } = makeRuntime();
  const h = runtime.mountInstance('hud.card');
  const view = runtime.getInstanceView(h);
  const template = runtime.registry.get('hud.card');
  const progressIndex = template.fieldMap.get('progress').index;

  const zero = runtime.updateProgressSlot(h, 'bar', 0);
  assert.equal(zero.tier, 1);
  assert.equal(zero.changed, false);
  assert.equal(zero.reason, 'same-value');
  assert.deepEqual(runtime.getDirty(h).dirtyRanges, []);

  const half = runtime.updateProgressSlot(h, 'bar', 0.25);
  assert.equal(half.tier, 1);
  assert.equal(half.changed, true);
  assert.equal(half.value, 0.25);
  assert.equal(half.writes, 1);
  assert.equal(view.f32[progressIndex], 0.25);
  assert.deepEqual(half.dirtyRanges, [[BLOCK.progress, BLOCK.progress + 4]]);
  runtime.takeDirty(h);

  const third = runtime.updateProgressSlot(h, 'bar', 0.3333);
  assert.equal(third.value, Math.fround(0.3333));
  assert.equal(view.f32[progressIndex], Math.fround(0.3333));
  assert.deepEqual(third.dirtyRanges, [[BLOCK.progress, BLOCK.progress + 4]]);
  runtime.takeDirty(h);

  const same = runtime.updateProgressSlot(h, 'bar', 0.3333);
  assert.equal(same.changed, false);
  assert.equal(same.writes, 0);
  assert.deepEqual(runtime.getDirty(h).dirtyRanges, []);

  for (const bad of [-0.01, 1.01]) {
    assert.throws(() => runtime.updateProgressSlot(h, 'bar', bad), /within \[0, 1\]/, `value ${bad}`);
  }
  for (const bad of [-Infinity, Infinity, NaN]) {
    assert.throws(() => runtime.updateProgressSlot(h, 'bar', bad), /finite number/, `value ${bad}`);
  }
  assert.throws(() => runtime.updateProgressSlot(h, 'bar', '0.5'), /finite number/);
  assert.throws(() => runtime.updateProgressSlot(h, 'label', 0.5), /has type 'text', expected 'progress'/);
  assert.throws(() => runtime.updateProgressSlot(h, 'missing', 0.5), /unknown slot 'missing'/);
  assert.equal(view.f32[progressIndex], Math.fround(0.3333));

  const snap = metrics.snapshot();
  assert.equal(snap.slotWrites, 2);
  assert.equal(snap.tierCounts.l1, 4);
  assert.equal(snap.kernelStepCalls, 0);
  assert.equal(snap.measureTextCalls, 0);
});

test('updateVisibilitySlot writes visibleFlag through SET_VISIBLE with exact u16 dirty ranges', () => {
  const { runtime, metrics } = makeRuntime();
  const h = runtime.mountInstance('hud.card');
  const view = runtime.getInstanceView(h);
  const template = runtime.registry.get('hud.card');
  const visibleIndex = template.fieldMap.get('visibleFlag').index;

  const same = runtime.updateVisibilitySlot(h, 'vis', true);
  assert.equal(same.tier, 1);
  assert.equal(same.changed, false);
  assert.equal(same.reason, 'same-value');
  assert.deepEqual(runtime.getDirty(h).dirtyRanges, []);

  const hidden = runtime.updateVisibilitySlot(h, 'vis', false);
  assert.equal(hidden.tier, 1);
  assert.equal(hidden.changed, true);
  assert.equal(hidden.visible, false);
  assert.equal(hidden.value, 0);
  assert.equal(hidden.writes, 1);
  assert.equal(view.u16[visibleIndex], 0);
  assert.deepEqual(hidden.dirtyRanges, [[BLOCK.visibleFlag, BLOCK.visibleFlag + 2]]);
  runtime.takeDirty(h);

  const shown = runtime.updateVisibilitySlot(h, 'vis', 1);
  assert.equal(shown.changed, true);
  assert.equal(shown.visible, true);
  assert.equal(view.u16[visibleIndex], 1);
  assert.deepEqual(shown.dirtyRanges, [[BLOCK.visibleFlag, BLOCK.visibleFlag + 2]]);
  runtime.takeDirty(h);

  const sameAgain = runtime.updateVisibilitySlot(h, 'vis', false);
  assert.equal(sameAgain.changed, true);
  runtime.takeDirty(h);
  assert.equal(runtime.updateVisibilitySlot(h, 'vis', 0).changed, false);

  assert.throws(() => runtime.updateVisibilitySlot(h, 'vis', 2), /boolean or 0\/1/);
  assert.throws(() => runtime.updateVisibilitySlot(h, 'vis', 'false'), /boolean or 0\/1/);
  assert.throws(() => runtime.updateVisibilitySlot(h, 'bar', true), /has type 'progress', expected 'visibility'/);
  assert.throws(() => runtime.updateVisibilitySlot(h, 'ghost', true), /unknown slot 'ghost'/);
  assert.equal(view.u16[visibleIndex], 0);

  const snap = metrics.snapshot();
  assert.equal(snap.slotWrites, 3);
  assert.equal(snap.kernelStepCalls, 0);
  assert.equal(snap.measureTextCalls, 0);
});

test('updateStateSlot applies compiled statePatch batches, is idempotent/order-independent and rejects unknown states', () => {
  const { runtime, metrics } = makeRuntime();
  const h = runtime.mountInstance('hud.card');
  const view = runtime.getInstanceView(h);
  const template = runtime.registry.get('hud.card');
  const indexOf = (name) => template.fieldMap.get(name).index;

  assert.throws(() => runtime.updateStateSlot(h, 'cardState', 3), /unknown state 3/);
  assert.throws(() => runtime.updateStateSlot(h, 'cardState', -1), /u32 integer/);
  assert.throws(() => runtime.updateStateSlot(h, 'cardState', 1.5), /u32 integer/);
  assert.throws(() => runtime.updateStateSlot(h, 'bar', 1), /has type 'progress', expected 'state'/);
  assert.throws(() => runtime.updateStateSlot(h, 'ghost', 1), /unknown slot 'ghost'/);
  assert.deepEqual(runtime.getDirty(h).dirtyRanges, []);

  const zero = runtime.updateStateSlot(h, 'cardState', 0);
  assert.equal(zero.tier, 1);
  assert.equal(zero.changed, false);
  assert.equal(zero.reason, 'same-value');

  const s1 = runtime.updateStateSlot(h, 'cardState', 1);
  assert.equal(s1.tier, 1);
  assert.equal(s1.changed, true);
  assert.equal(s1.stateId, 1);
  assert.equal(s1.writes, 6);
  assert.equal(view.u32[indexOf('stateValue')], 1);
  assert.equal(view.u32[indexOf('orderKey')], 2);
  assert.equal(view.f32[indexOf('colorR')], 1);
  assert.equal(view.f32[indexOf('colorG')], 0.5);
  assert.equal(view.f32[indexOf('colorB')], 0.25);
  assert.equal(view.f32[indexOf('colorA')], 1);
  assert.deepEqual(s1.dirtyRanges, [[BLOCK.colorR, BLOCK.colorA + 4], [BLOCK.stateValue, BLOCK.orderKey + 4]]);
  runtime.takeDirty(h);

  const same = runtime.updateStateSlot(h, 'cardState', 1);
  assert.equal(same.changed, false);
  assert.equal(same.writes, 0);
  assert.deepEqual(same.dirtyRanges, []);
  assert.deepEqual(runtime.getDirty(h).dirtyRanges, []);

  const s2 = runtime.updateStateSlot(h, 'cardState', 2);
  assert.equal(s2.tier, 1);
  assert.equal(s2.changed, true);
  assert.equal(s2.writes, 6);
  assert.equal(view.u32[indexOf('stateValue')], 2);
  assert.equal(view.u32[indexOf('orderKey')], 5);
  assert.equal(view.f32[indexOf('colorR')], Math.fround(0.9));
  assert.equal(view.f32[indexOf('colorG')], Math.fround(0.8));
  assert.equal(view.f32[indexOf('colorB')], Math.fround(0.7));
  assert.equal(view.f32[indexOf('colorA')], Math.fround(0.6));
  assert.deepEqual(s2.dirtyRanges, [[BLOCK.colorR, BLOCK.colorA + 4], [BLOCK.stateValue, BLOCK.orderKey + 4]]);
  runtime.takeDirty(h);

  const back = runtime.updateStateSlot(h, 'cardState', 1);
  assert.equal(back.changed, true);
  assert.equal(view.f32[indexOf('colorR')], 1);
  assert.equal(view.f32[indexOf('colorG')], 0.5);
  assert.equal(view.f32[indexOf('colorB')], 0.25);
  assert.equal(view.u32[indexOf('orderKey')], 2);
  assert.equal(view.u32[indexOf('stateValue')], 1);
  runtime.takeDirty(h);

  const freshA = runtime.mountInstance('hud.card');
  const freshB = runtime.mountInstance('hud.card');
  const freshC = runtime.mountInstance('hud.card');
  runtime.updateStateSlot(freshA, 'cardState', 2);
  runtime.updateStateSlot(freshA, 'cardState', 1);
  runtime.updateStateSlot(freshB, 'cardState', 1);
  runtime.updateStateSlot(freshB, 'cardState', 2);
  runtime.updateStateSlot(freshB, 'cardState', 1);
  runtime.updateStateSlot(freshC, 'cardState', 1);
  const views = [h, freshA, freshB, freshC].map((handle) => runtime.getInstanceView(handle));
  for (const key of ['f32', 'u32', 'i32', 'u16', 'u8']) {
    const expected = Array.from(views[0][key]);
    for (let i = 1; i < views.length; i += 1) {
      assert.deepEqual(Array.from(views[i][key]), expected, `view.${key} identical across state sequences`);
    }
  }

  const plain = runtime.mountInstance('hud.card');
  const plainView = runtime.getInstanceView(plain);
  const plainIndex = template.fieldMap.get('stateBValue').index;
  const noPatch = runtime.updateStateSlot(plain, 'plainState', 1);
  assert.equal(noPatch.tier, 2);
  assert.equal(noPatch.reason, 'state-patch-missing');
  assert.equal(noPatch.reasonCode, FALLBACK_REASON_CODES.L1_ADMISSION_FAIL);
  assert.equal(noPatch.changed, false);
  assert.equal(plainView.u32[plainIndex], 0);
  assert.deepEqual(runtime.getDirty(plain).dirtyRanges, []);
  const plainSame = runtime.updateStateSlot(plain, 'plainState', 0);
  assert.equal(plainSame.tier, 1);
  assert.equal(plainSame.changed, false);
  assert.equal(plainSame.reason, 'same-value');

  const snap = metrics.snapshot();
  assert.equal(snap.kernelStepCalls, 0);
  assert.equal(snap.measureTextCalls, 0);
  assert.equal(snap.tierCounts.l2, 1);
  assert.equal(snap.fallbackCounts[FALLBACK_REASON_CODES.L1_ADMISSION_FAIL], 1);
});

test('TierController pins an instance after 6 L3 fallbacks in 1s, blocks updates until unmount and records per-instance reasons', () => {
  let now = 0;
  const { runtime, metrics } = makeRuntime({ clock: () => now, advanceProvider: () => 12 });
  const h = runtime.mountInstance('hud.card', { textWidth: 12 });
  const view = runtime.getInstanceView(h);
  const template = runtime.registry.get('hud.card');
  const progressIndex = template.fieldMap.get('progress').index;
  const contentIndex = template.fieldMap.get('content').index;
  const stateIndex = template.fieldMap.get('stateValue').index;
  const visibleIndex = template.fieldMap.get('visibleFlag').index;

  for (let i = 0; i < 5; i += 1) {
    now = i * 10;
    const reason = i < 3 ? FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED : FALLBACK_REASON_CODES.EXTRA_KEY_CHANGE;
    const res = runtime.fallbackToL3(h, reason);
    assert.equal(res.tier, 3);
    assert.equal(res.pinnedL3, false);
    assert.equal(res.circuitOpened, false);
  }
  assert.equal(runtime.tierController.isPinned(h), false);
  let state = runtime.tierController.getState(h);
  assert.equal(state.pinned, false);
  assert.equal(state.l3FallbackCount, 5);
  assert.equal(state.l3ReasonCounts[FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED], 3);
  assert.equal(state.l3ReasonCounts[FALLBACK_REASON_CODES.EXTRA_KEY_CHANGE], 2);
  assert.equal(metrics.snapshot().tierCounts.circuitOpened, 0);

  now = 50;
  const sixth = runtime.fallbackToL3(h, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
  assert.equal(sixth.tier, 3);
  assert.equal(sixth.pinnedL3, true);
  assert.equal(sixth.circuitOpened, true);
  assert.equal(sixth.l3EventsInWindow, 6);
  assert.equal(runtime.tierController.isPinned(h), true);
  state = runtime.tierController.getState(h);
  assert.equal(state.pinnedL3, true);
  assert.equal(state.l3FallbackCount, 6);
  assert.equal(state.l3ReasonCounts[FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED], 4);
  assert.equal(state.l3ReasonCounts[FALLBACK_REASON_CODES.EXTRA_KEY_CHANGE], 2);

  let snap = metrics.snapshot();
  assert.equal(snap.tierCounts.l3, 6);
  assert.equal(snap.tierCounts.circuitOpened, 1);
  assert.equal(snap.tierCounts.pinnedComponents, 1);
  assert.equal(snap.fallbackCounts[FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED], 4);
  assert.equal(snap.fallbackCounts[FALLBACK_REASON_CODES.EXTRA_KEY_CHANGE], 2);

  runtime.takeDirty(h);
  const blockedProgress = runtime.updateProgressSlot(h, 'bar', 0.5);
  assert.equal(blockedProgress.tier, 3);
  assert.equal(blockedProgress.reason, 'circuit-open');
  assert.equal(blockedProgress.reasonCode, FALLBACK_REASON_CODES.CIRCUIT_OPEN);
  assert.equal(blockedProgress.pinnedL3, true);
  assert.equal(blockedProgress.blocked, true);
  assert.equal(blockedProgress.changed, false);
  assert.equal(view.f32[progressIndex], 0);
  assert.deepEqual(runtime.getDirty(h).dirtyRanges, []);

  const blockedText = runtime.updateTextSlot(h, 'label', 'new');
  assert.equal(blockedText.tier, 3);
  assert.equal(blockedText.blocked, true);
  assert.equal(view.u32[contentIndex], 0);
  assert.equal(view.f32[template.fieldMap.get('textWidth').index], 12);

  const blockedVis = runtime.updateVisibilitySlot(h, 'vis', false);
  assert.equal(blockedVis.tier, 3);
  assert.equal(blockedVis.blocked, true);
  assert.equal(view.u16[visibleIndex], 1);

  const blockedState = runtime.updateStateSlot(h, 'cardState', 1);
  assert.equal(blockedState.tier, 3);
  assert.equal(blockedState.blocked, true);
  assert.equal(view.u32[stateIndex], 0);
  assert.equal(view.f32[template.fieldMap.get('colorR').index], Math.fround(0.1));

  const blockedGeometry = runtime.updateGeometryOffset(h, 5, 5, {
    widthChanged: false,
    advancesChanged: false,
    metricsRev: 0,
    rootPx: 16,
  });
  assert.equal(blockedGeometry.tier, 3);
  assert.equal(blockedGeometry.blocked, true);
  assert.deepEqual(runtime.absoluteRect(h), { x0: 0, y0: 0, x1: 0, y1: 0, width: 0, height: 0 });

  const blockedFallback = runtime.fallbackToL3(h, FALLBACK_REASON_CODES.OTHER);
  assert.equal(blockedFallback.blocked, true);
  assert.equal(blockedFallback.pinnedL3, true);

  snap = metrics.snapshot();
  assert.equal(snap.tierCounts.l3, 6 + 6);
  assert.equal(snap.fallbackCounts[FALLBACK_REASON_CODES.CIRCUIT_OPEN], 6);
  assert.equal(runtime.tierController.getState(h).blockedAttempts, 6);
  assert.deepEqual(runtime.getDirty(h).dirtyRanges, []);

  runtime.unmountInstance(h);
  assert.equal(runtime.tierController.getState(h), null);
  assert.equal(runtime.tierController.isPinned(h), false);
  snap = metrics.snapshot();
  assert.equal(snap.tierCounts.circuitResets, 1);
  assert.equal(snap.tierCounts.pinnedComponents, 0);
  assert.throws(() => runtime.updateProgressSlot(h, 'bar', 0.5), /unknown slot|stale or unmounted/);

  const h2 = runtime.mountInstance('hud.card', { textWidth: 12 });
  assert.equal(runtime.tierController.isPinned(h2), false);
  const resumed = runtime.updateProgressSlot(h2, 'bar', 0.25);
  assert.equal(resumed.tier, 1);
  assert.equal(resumed.changed, true);
  assert.equal(runtime.getInstanceView(h2).f32[progressIndex], 0.25);
});

test('1s L3 window boundary: exactly 5 events never pins, 6th at <1000ms pins, 6th at exactly 1000ms does not', () => {
  let now = 0;
  const { runtime, metrics } = makeRuntime({ clock: () => now });
  const h = runtime.mountInstance('hud.card');

  for (let i = 0; i < 5; i += 1) {
    now = i * 10;
    const res = runtime.fallbackToL3(h, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
    assert.equal(res.pinnedL3, false);
    assert.equal(res.l3EventsInWindow, i + 1);
  }
  assert.equal(runtime.tierController.isPinned(h), false);

  now = 1000;
  const atBoundary = runtime.fallbackToL3(h, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
  assert.equal(atBoundary.tier, 3);
  assert.equal(atBoundary.l3EventsInWindow, 5, 'event at t=0 is outside the strict <1000ms window');
  assert.equal(atBoundary.pinnedL3, false);
  assert.equal(atBoundary.circuitOpened, false);
  assert.equal(runtime.tierController.isPinned(h), false);

  now = 1001;
  const pinned = runtime.fallbackToL3(h, FALLBACK_REASON_CODES.BOX_TOLERANCE_EXCEEDED);
  assert.equal(pinned.l3EventsInWindow, 6);
  assert.equal(pinned.pinnedL3, true);
  assert.equal(pinned.circuitOpened, true);
  assert.equal(runtime.tierController.isPinned(h), true);
  assert.equal(metrics.snapshot().tierCounts.circuitOpened, 1);

  const h2 = runtime.mountInstance('hud.card');
  let t = 0;
  for (let i = 0; i < 5; i += 1) {
    now = t + i * 10;
    assert.equal(runtime.fallbackToL3(h2, FALLBACK_REASON_CODES.OTHER).pinnedL3, false);
  }
  now = 999;
  const sixth = runtime.fallbackToL3(h2, FALLBACK_REASON_CODES.OTHER);
  assert.equal(sixth.l3EventsInWindow, 6);
  assert.equal(sixth.pinnedL3, true);
  assert.equal(sixth.circuitOpened, true);
  assert.equal(metrics.snapshot().tierCounts.circuitOpened, 2);
  assert.equal(metrics.snapshot().tierCounts.pinnedComponents, 2);
});

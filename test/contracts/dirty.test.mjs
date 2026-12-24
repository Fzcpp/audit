import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DIRTY_MASK,
  DIRTY_LEVEL,
  isMask,
  isLevel,
  maskToLevel,
  levelToMask,
  levelToSchedulerMask,
  schedulerMaskToLevel,
  normalizeDirtyToMask,
  normalizeDirtyToLevel,
} from '../../src/contracts/dirty.mjs';

import * as runtimeDirty from '../../src/runtime/dirty.mjs';
import * as compilerConstants from '../../tools/compiler/compile-templates.mjs';
import * as irFormat from '../../src/ir-loader/format.mjs';
import * as schedulerModule from '../../src/layout-scheduler/scheduler.mjs';

const { createLayoutScheduler, LayoutScheduler } = schedulerModule;
const HERE = dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = resolve(HERE, '..', '..');

function createMockSession(boxes = Float32Array.of(0, 0, 100, 40), ids = Uint32Array.of(101)) {
  const calls = { full: [], delta: [] };
  let kernelSteps = 0;
  const makeResponse = (fullSnapshot) => ({
    status: 0,
    boxCount: ids.length,
    boxesSoA: {
      boxRect: new Float32Array(boxes),
      boxIds: new Uint32Array(ids),
      boxDirtyStamp: new Uint32Array(ids.length).fill(1),
      frameStamp: 1,
      fullSnapshot,
    },
  });
  return {
    calls,
    get kernelStepCount() {
      return kernelSteps;
    },
    get totalCalls() {
      return calls.full.length + calls.delta.length;
    },
    sendFull(descriptor) {
      calls.full.push(descriptor);
      kernelSteps += 1;
      return makeResponse(true);
    },
    sendDelta(ops) {
      calls.delta.push(ops);
      kernelSteps += 1;
      return makeResponse(false);
    },
  };
}

function registerReadyInstance(scheduler, instanceId = 'inst-1', overrides = {}) {
  return scheduler.registerInstance({
    instanceId,
    templateId: 'card-v1',
    relativeRects: Float32Array.of(0, 0, 100, 40),
    originX: 10,
    originY: 20,
    width: 100,
    height: 40,
    cbW: 300,
    cbH: 600,
    textAdvancesKey: 'adv-0',
    metricsRev: 1,
    rootPx: 16,
    nodeIds: [101],
    ...overrides,
  });
}

test('DIRTY_MASK matches runtime DirtyTracker and compiler/format dirtyClassMask bit-for-bit', () => {
  assert.deepEqual(DIRTY_MASK, { NONE: 0, LAYOUT: 1, GEOM: 2, FIELD: 4, ALL: 7 });
  assert.ok(Object.isFrozen(DIRTY_MASK));

  assert.equal(DIRTY_MASK.LAYOUT, runtimeDirty.DIRTY_LAYOUT);
  assert.equal(DIRTY_MASK.GEOM, runtimeDirty.DIRTY_GEOM);
  assert.equal(DIRTY_MASK.FIELD, runtimeDirty.DIRTY_FIELD);
  assert.equal(DIRTY_MASK.ALL, runtimeDirty.DIRTY_ALL);
  assert.equal(DIRTY_MASK.LAYOUT, runtimeDirty.DIRTY_CHANNELS.LAYOUT);
  assert.equal(DIRTY_MASK.GEOM, runtimeDirty.DIRTY_CHANNELS.GEOM);
  assert.equal(DIRTY_MASK.FIELD, runtimeDirty.DIRTY_CHANNELS.FIELD);

  for (const mod of [compilerConstants, irFormat]) {
    assert.equal(DIRTY_MASK.LAYOUT, mod.DIRTY_LAYOUT);
    assert.equal(DIRTY_MASK.GEOM, mod.DIRTY_GEOM);
    assert.equal(DIRTY_MASK.FIELD, mod.DIRTY_FIELD);
    assert.equal(DIRTY_MASK.ALL, mod.DIRTY_CLASS_ALL);
    assert.equal(DIRTY_MASK.FIELD, mod.DEFAULT_DIRTY_CLASS_MASK);
    if (mod.DIRTY_CLASS) {
      assert.equal(DIRTY_MASK.LAYOUT, mod.DIRTY_CLASS.LAYOUT);
      assert.equal(DIRTY_MASK.GEOM, mod.DIRTY_CLASS.GEOM);
      assert.equal(DIRTY_MASK.FIELD, mod.DIRTY_CLASS.FIELD);
    }
  }

  const tracker = runtimeDirty.createDirtyTracker();
  assert.equal(tracker.mark(DIRTY_MASK.FIELD), DIRTY_MASK.FIELD);
  assert.equal(tracker.mark(DIRTY_MASK.GEOM), DIRTY_MASK.FIELD | DIRTY_MASK.GEOM);
  assert.equal(tracker.mark(DIRTY_MASK.LAYOUT), DIRTY_MASK.ALL);
  const snap = tracker.take();
  assert.equal(snap.layout, true);
  assert.equal(snap.geom, true);
  assert.equal(snap.field, true);
  assert.equal(snap.flags, DIRTY_MASK.ALL);
});

test('DIRTY_LEVEL matches LayoutScheduler exported DIRTY_LEVEL and named constants', () => {
  assert.deepEqual(DIRTY_LEVEL, { CLEAN: 0, FIELD: 1, GEOM: 2, LAYOUT: 3 });
  assert.ok(Object.isFrozen(DIRTY_LEVEL));
  assert.deepEqual(DIRTY_LEVEL, schedulerModule.DIRTY_LEVEL);
  assert.equal(DIRTY_LEVEL.CLEAN, schedulerModule.DIRTY_CLEAN);
  assert.equal(DIRTY_LEVEL.FIELD, schedulerModule.DIRTY_FIELD);
  assert.equal(DIRTY_LEVEL.GEOM, schedulerModule.DIRTY_GEOM);
  assert.equal(DIRTY_LEVEL.LAYOUT, schedulerModule.DIRTY_LAYOUT);
});

test('maskToLevel / levelToMask / isMask / isLevel cover full domain and reject bad inputs', () => {
  assert.equal(DIRTY_MASK.FIELD, 4);
  assert.equal(DIRTY_LEVEL.FIELD, 1);
  assert.notEqual(DIRTY_MASK.FIELD, DIRTY_LEVEL.FIELD);

  const maskToLevelCases = [
    [0, DIRTY_LEVEL.CLEAN],
    [1, DIRTY_LEVEL.LAYOUT],
    [2, DIRTY_LEVEL.GEOM],
    [3, DIRTY_LEVEL.LAYOUT],
    [4, DIRTY_LEVEL.FIELD],
    [5, DIRTY_LEVEL.LAYOUT],
    [6, DIRTY_LEVEL.GEOM],
    [7, DIRTY_LEVEL.LAYOUT],
  ];
  for (const [mask, expected] of maskToLevelCases) {
    assert.equal(maskToLevel(mask), expected, `maskToLevel(${mask})`);
    assert.ok(isMask(mask));
    assert.ok(isLevel(expected));
  }

  assert.equal(levelToMask(DIRTY_LEVEL.CLEAN), 0);
  assert.equal(levelToMask(DIRTY_LEVEL.FIELD), DIRTY_MASK.FIELD);
  assert.equal(levelToMask(DIRTY_LEVEL.GEOM), DIRTY_MASK.GEOM);
  assert.equal(levelToMask(DIRTY_LEVEL.LAYOUT), DIRTY_MASK.LAYOUT);
  assert.equal(levelToMask(DIRTY_LEVEL.LAYOUT), 1);

  for (const level of [0, 1, 2, 3]) {
    assert.equal(maskToLevel(levelToMask(level)), level, `round-trip level ${level}`);
    assert.equal(normalizeDirtyToMask(level, { inputKind: 'level' }), levelToMask(level));
    assert.equal(normalizeDirtyToLevel(level, { inputKind: 'level' }), level);
  }
  for (let mask = 0; mask <= 7; mask += 1) {
    assert.equal(normalizeDirtyToMask(mask, { inputKind: 'mask' }), mask);
    assert.equal(normalizeDirtyToLevel(mask, { inputKind: 'mask' }), maskToLevel(mask));
  }

  for (const bad of [-1, 8, 4 + 8, 1.5, NaN, Infinity, -Infinity, '4', null, undefined, {}, true]) {
    assert.equal(isMask(bad), false, `isMask(${String(bad)})`);
    assert.throws(() => maskToLevel(bad), RangeError);
  }
  for (const bad of [-1, 4, 5, 1.5, NaN, Infinity, '1', null, undefined, {}, true]) {
    assert.equal(isLevel(bad), false, `isLevel(${String(bad)})`);
    assert.throws(() => levelToMask(bad), RangeError);
  }
});

test('normalizeDirtyToMask / normalizeDirtyToLevel require explicit inputKind (never guess by magnitude)', () => {
  for (const options of [undefined, null, {}, { inputKind: 'auto' }, { inputKind: 'MASK' }, { inputKind: 'bitmask' }, 'mask', 1]) {
    assert.throws(() => normalizeDirtyToMask(1, options), TypeError);
    assert.throws(() => normalizeDirtyToLevel(1, options), TypeError);
  }
  // The exact value `1` means LAYOUT as a mask, FIELD as a level — opposite semantics!
  assert.equal(normalizeDirtyToMask(1, { inputKind: 'mask' }), DIRTY_MASK.LAYOUT);
  assert.equal(maskToLevel(normalizeDirtyToMask(1, { inputKind: 'mask' })), DIRTY_LEVEL.LAYOUT);
  assert.equal(normalizeDirtyToMask(1, { inputKind: 'level' }), DIRTY_MASK.FIELD);
  assert.equal(normalizeDirtyToLevel(1, { inputKind: 'mask' }), DIRTY_LEVEL.LAYOUT);
  assert.equal(normalizeDirtyToLevel(1, { inputKind: 'level' }), DIRTY_LEVEL.FIELD);
});

test('scheduler-private record.dirtyMask helpers match internal MASK_* constants (documented boundary)', () => {
  const source = readFileSync(join(AUDIT_ROOT, 'src', 'layout-scheduler', 'scheduler.mjs'), 'utf8').replace(/\r\n?/g, '\n');
  assert.ok(source.includes('const MASK_FIELD = 1;'));
  assert.ok(source.includes('const MASK_GEOM = 2;'));
  assert.ok(source.includes('const MASK_LAYOUT = 4;'));

  assert.equal(levelToSchedulerMask(DIRTY_LEVEL.CLEAN), 0);
  assert.equal(levelToSchedulerMask(DIRTY_LEVEL.FIELD), 1);
  assert.equal(levelToSchedulerMask(DIRTY_LEVEL.GEOM), 2);
  assert.equal(levelToSchedulerMask(DIRTY_LEVEL.LAYOUT), 4);
  const expectedSchedulerBits = [0, 1, 2, 4];
  for (let level = 0; level <= 3; level += 1) {
    assert.equal(levelToSchedulerMask(level), expectedSchedulerBits[level]);
    assert.equal(schedulerMaskToLevel(levelToSchedulerMask(level)), level);
  }
  // Explicitly document that scheduler-internal bits differ from canonical DIRTY_MASK for FIELD and LAYOUT.
  assert.equal(levelToSchedulerMask(DIRTY_LEVEL.FIELD), DIRTY_MASK.LAYOUT);
  assert.equal(levelToSchedulerMask(DIRTY_LEVEL.LAYOUT), DIRTY_MASK.FIELD);
  assert.notEqual(levelToSchedulerMask(DIRTY_LEVEL.FIELD), levelToMask(DIRTY_LEVEL.FIELD));
  assert.notEqual(levelToSchedulerMask(DIRTY_LEVEL.LAYOUT), levelToMask(DIRTY_LEVEL.LAYOUT));
  assert.throws(() => levelToSchedulerMask(4), RangeError);
  assert.throws(() => schedulerMaskToLevel(8), RangeError);
});

test('end-to-end guard on real createLayoutScheduler: converted FIELD mask produces 0 session calls, LAYOUT produces sendDelta', () => {
  const fieldSession = createMockSession();
  const fieldScheduler = createLayoutScheduler({ session: fieldSession });
  registerReadyInstance(fieldScheduler, 'field-inst');
  fieldScheduler.flush('init-clean');
  assert.equal(fieldSession.totalCalls, 0);

  const fieldMask = DIRTY_MASK.FIELD; // 4
  assert.equal(fieldMask, 4);
  const fieldLevel = normalizeDirtyToLevel(fieldMask, { inputKind: 'mask' });
  assert.equal(fieldLevel, DIRTY_LEVEL.FIELD);
  assert.equal(fieldLevel, 1);

  // Contract-converted level: markDirty with level FIELD=1 -> kind 'field', 0 kernel/session calls.
  const levelAfterMark = fieldScheduler.markDirty('field-inst', fieldLevel);
  assert.equal(levelAfterMark, DIRTY_LEVEL.FIELD);
  assert.equal(fieldScheduler.getInstance('field-inst').dirtyLevel, DIRTY_LEVEL.FIELD);
  const fieldFlush = fieldScheduler.flush('field-only');
  assert.equal(fieldSession.calls.full.length, 0);
  assert.equal(fieldSession.calls.delta.length, 0);
  assert.equal(fieldSession.totalCalls, 0);
  assert.equal(fieldSession.kernelStepCount, 0);
  assert.equal(fieldFlush.kernelCalls, 0);
  assert.equal(fieldScheduler.metrics.fieldOnlySkips, 1);
  assert.equal(fieldScheduler.getInstance('field-inst').dirtyLevel, DIRTY_LEVEL.CLEAN);

  // Also via markStyleChange(kind: 'field') chosen from converted level:
  const fieldMask2 = normalizeDirtyToMask(DIRTY_LEVEL.FIELD, { inputKind: 'level' });
  assert.equal(fieldMask2, 4);
  fieldScheduler.markStyleChange('field-inst', { kind: maskToLevel(fieldMask2) === DIRTY_LEVEL.FIELD ? 'field' : 'layout' });
  fieldScheduler.flush('field-only-2');
  assert.equal(fieldSession.totalCalls, 0);

  // Contrast: feeding raw mask 4 directly into markDirty (unconverted bug!) escalates to LAYOUT.
  const bugSession = createMockSession();
  const bugScheduler = createLayoutScheduler({ session: bugSession });
  registerReadyInstance(bugScheduler, 'bug-inst');
  const buggyReturn = bugScheduler.markDirty('bug-inst', DIRTY_MASK.FIELD); // passes 4 as level!
  assert.equal(buggyReturn, schedulerModule.DIRTY_LAYOUT);
  assert.equal(bugScheduler.getInstance('bug-inst').dirtyLevel, DIRTY_LEVEL.LAYOUT);
  bugScheduler.flush('buggy-unconverted-mask');
  assert.equal(bugSession.totalCalls, 1, 'raw DIRTY_MASK.FIELD=4 passed as level triggers a LAYOUT session call (the cross-module trap)');
  assert.equal(bugSession.calls.full.length + bugSession.calls.delta.length, 1);

  // Contrast: feeding raw mask LAYOUT=1 into markDirty with ops is misread as FIELD and drops ops!
  const layoutBugSession = createMockSession();
  const layoutBugScheduler = createLayoutScheduler({ session: layoutBugSession });
  registerReadyInstance(layoutBugScheduler, 'layout-bug-inst');
  layoutBugScheduler.markDirty('layout-bug-inst', DIRTY_MASK.LAYOUT, [{ op: 0x06, text: 'score: 10' }]);
  assert.equal(layoutBugScheduler.getInstance('layout-bug-inst').dirtyLevel, DIRTY_LEVEL.FIELD);
  layoutBugScheduler.flush('buggy-layout-mask-as-level');
  assert.equal(layoutBugSession.totalCalls, 0, 'raw DIRTY_MASK.LAYOUT=1 passed as level is misclassified as FIELD and drops delta ops');

  // Correct LAYOUT conversion: DIRTY_MASK.LAYOUT (1) -> maskToLevel -> DIRTY_LEVEL.LAYOUT (3) -> markDirty with ops -> sendDelta.
  const layoutSession = createMockSession();
  const layoutScheduler = createLayoutScheduler({ session: layoutSession });
  registerReadyInstance(layoutScheduler, 'layout-inst');
  const layoutMask = normalizeDirtyToMask(DIRTY_LEVEL.LAYOUT, { inputKind: 'level' });
  assert.equal(layoutMask, 1);
  const layoutLevel = maskToLevel(layoutMask);
  assert.equal(layoutLevel, 3);

  layoutScheduler.markDirty('layout-inst', layoutLevel, [{ op: 0x06, text: 'score: 10' }]);
  assert.equal(layoutScheduler.getInstance('layout-inst').dirtyLevel, DIRTY_LEVEL.LAYOUT);
  const layoutFlush = layoutScheduler.flush('layout-delta');
  assert.equal(layoutSession.calls.delta.length, 1);
  assert.equal(layoutSession.calls.full.length, 0);
  assert.equal(layoutSession.calls.delta[0][0].text, 'score: 10');
  assert.equal(layoutFlush.kernelDeltaCalls, 1);
  assert.equal(layoutScheduler.metrics.kernelDeltaCalls, 1);

  // GEOM level conversion: levelToMask(GEOM) -> maskToLevel -> markDirty -> 0 kernel calls (geom-only local update).
  const geomSession = createMockSession();
  const geomScheduler = createLayoutScheduler({ session: geomSession });
  registerReadyInstance(geomScheduler, 'geom-inst');
  const geomLevel = maskToLevel(levelToMask(DIRTY_LEVEL.GEOM));
  assert.equal(geomLevel, DIRTY_LEVEL.GEOM);
  geomScheduler.markDirty('geom-inst', geomLevel);
  geomScheduler.flush('geom-only');
  assert.equal(geomSession.totalCalls, 0);
  assert.equal(geomScheduler.metrics.geomOnlySkips, 1);
});

test('LayoutScheduler.markStyleChange(field) and scheduler markDirty normalized by inputKind stay kernel-silent', () => {
  assert.equal(typeof LayoutScheduler, 'function');
  const session = createMockSession();
  const scheduler = createLayoutScheduler({ session });
  registerReadyInstance(scheduler, 'direct-field');

  // Passing a level declared by caller through explicit normalizeDirtyToLevel to markDirty:
  const schedulerLevel = normalizeDirtyToLevel(4, { inputKind: 'mask' });
  assert.equal(schedulerLevel, schedulerModule.DIRTY_FIELD);
  scheduler.markDirty('direct-field', schedulerLevel);
  const summary = scheduler.flush('contract-field');
  assert.equal(session.totalCalls, 0);
  assert.equal(summary.kernelCalls, 0);

  // markStyleChange(kind: 'field') path directly (as required by mission):
  scheduler.markStyleChange('direct-field', { kind: 'field' });
  scheduler.flush('mark-style-field');
  assert.equal(session.totalCalls, 0);

  // And markStyleChange(kind: 'layout', ops) for levelToMask(LAYOUT) -> maskToLevel path:
  const layoutLevel = maskToLevel(levelToMask(DIRTY_LEVEL.LAYOUT));
  assert.equal(layoutLevel, schedulerModule.DIRTY_LAYOUT);
  scheduler.markStyleChange('direct-field', { kind: layoutLevel === schedulerModule.DIRTY_LAYOUT ? 'layout' : 'field', ops: [{ op: 0x06, text: 'x' }] });
  scheduler.flush('mark-style-layout');
  assert.equal(session.calls.delta.length, 1);
  assert.equal(session.calls.full.length, 0);
});

test('src/contracts modules are pure browser-safe JS (LF, no node: imports, no eval/new Function/DOM globals)', () => {
  for (const name of ['dirty.mjs', 'geometry.mjs', 'slot-events.mjs']) {
    const raw = readFileSync(join(AUDIT_ROOT, 'src', 'contracts', name), 'utf8');
    assert.equal(raw.includes('\r'), false, `${name} must use LF line endings`);
    assert.equal(/(?:from|import)\s*['"]node:/.test(raw), false, `${name} must not import node:*`);
    assert.equal(raw.includes('eval('), false, `${name} must not contain eval(`);
    assert.equal(raw.includes('new Function'), false, `${name} must not contain new Function`);
    assert.equal(raw.includes('TextEncoder') || raw.includes('TextDecoder'), false, `${name} must not reference native text codecs`);
    assert.equal(/\bwindow\b|\bdocument\b/.test(raw), false, `${name} must not depend on window/document globals`);
  }
});

test('end-to-end dirtyClassMask contract: compileAir1Package -> openTemplateDescriptors -> DIRTY_MASK -> LayoutScheduler', async () => {
  const { openTemplateDescriptors } = await import('../../src/ir-loader/load-template.mjs');
  const pkg = compilerConstants.compileAir1Package({
    hashes: {
      schemaHash: compilerConstants.DEFAULT_SCHEMA_HASH,
      engineHash: compilerConstants.DEFAULT_ENGINE_HASH,
      fontProfileHash: compilerConstants.DEFAULT_FONT_PROFILE_HASH,
    },
    templates: [{
      templateSourceId: 'src/ui/contract.ts:1:1',
      variantKey: 'default',
      componentShapeKey: 'cs_contract_dirty',
      componentShapeSignature: 'root(div)',
      nodes: [{ tag: 'div', parentLocalIndex: null, staticClasses: '' }],
      nodeCount: 1,
      slots: [
        { name: 'label', kind: 'text', byteOffset: 0, targetType: 'f32', flags: 0 },
      ],
      statePatches: [
        { stateId: 0, dirtyClassMask: DIRTY_MASK.FIELD, entries: [{ slotByteOffsetInPool: 0, valueType: 'f32', value: 1 }] },
        { stateId: 1, dirtyClassMask: DIRTY_MASK.GEOM, entries: [{ slotByteOffsetInPool: 0, valueType: 'f32', value: 2 }] },
        { stateId: 2, dirtyClassMask: DIRTY_MASK.LAYOUT, entries: [{ slotByteOffsetInPool: 0, valueType: 'f32', value: 3 }] },
        { stateId: 3, dirtyClassMask: DIRTY_MASK.ALL, entries: [{ slotByteOffsetInPool: 0, valueType: 'f32', value: 4 }] },
      ],
      defaultF32: [0],
      defaultU32: [],
      defaultU16: [],
      defaultU8: [],
    }],
  });

  const descriptors = openTemplateDescriptors(pkg);
  assert.equal(descriptors.length, 1);
  const states = descriptors[0].states;
  assert.ok(Array.isArray(states));
  assert.deepEqual(states.map((s) => s.dirtyClassMask), [
    DIRTY_MASK.FIELD,
    DIRTY_MASK.GEOM,
    DIRTY_MASK.LAYOUT,
    DIRTY_MASK.ALL,
  ]);

  // Drive real LayoutScheduler using levels converted from decoded dirtyClassMask via contracts/dirty.mjs.
  for (let i = 0; i < states.length; i += 1) {
    const session = createMockSession();
    const scheduler = createLayoutScheduler({ session });
    registerReadyInstance(scheduler, `compiled-state-${i}`);
    const decodedMask = states[i].dirtyClassMask;
    assert.ok(isMask(decodedMask));
    const level = normalizeDirtyToLevel(decodedMask, { inputKind: 'mask' });
    scheduler.markDirty(`compiled-state-${i}`, level, level === DIRTY_LEVEL.LAYOUT ? [{ op: 0x06, text: 'state' }] : null);
    assert.equal(scheduler.getInstance(`compiled-state-${i}`).dirtyLevel, maskToLevel(decodedMask));
    scheduler.flush('compiled-state');
    if (level === DIRTY_LEVEL.LAYOUT) {
      assert.equal(session.totalCalls, 1, `dirtyClassMask=${decodedMask} must trigger LAYOUT kernel call`);
    } else {
      assert.equal(session.totalCalls, 0, `dirtyClassMask=${decodedMask} (level=${level}) must NOT trigger kernel calls`);
    }
  }
});

test('P1-1 regression: int32 bitwise truncation cannot bypass mask range validation (>=2**32, MAX_SAFE_INTEGER)', () => {
  const badMasks = [2 ** 32, 2 ** 32 + 4, 2 ** 32 + 1, -(2 ** 32) + 4, Number.MAX_SAFE_INTEGER, -(2 ** 32), 2 ** 53];
  for (const bad of badMasks) {
    assert.equal(isMask(bad), false, `isMask(${bad}) must be false`);
    assert.throws(() => maskToLevel(bad), RangeError, `maskToLevel(${bad})`);
    assert.throws(() => schedulerMaskToLevel(bad), RangeError, `schedulerMaskToLevel(${bad})`);
    assert.throws(() => normalizeDirtyToMask(bad, { inputKind: 'mask' }), RangeError, `normalizeDirtyToMask(${bad}, mask)`);
    assert.throws(() => normalizeDirtyToLevel(bad, { inputKind: 'mask' }), RangeError, `normalizeDirtyToLevel(${bad}, mask)`);
  }
  assert.throws(() => normalizeDirtyToMask(2 ** 32, { inputKind: 'level' }), RangeError);
  assert.throws(() => levelToMask(2 ** 32), RangeError);
  assert.throws(() => levelToSchedulerMask(2 ** 32), RangeError);
  for (let m = 0; m <= 7; m += 1) {
    const out = normalizeDirtyToMask(m, { inputKind: 'mask' });
    assert.equal(out, m);
    assert.ok(isMask(out));
  }
});

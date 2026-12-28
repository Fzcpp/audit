import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DIRTY_ALL,
  DIRTY_CHANNELS,
  DIRTY_FIELD,
  DIRTY_GEOM,
  DIRTY_LAYOUT,
  DirtyTracker,
  createDirtyTracker,
} from '../../src/runtime/dirty.mjs';
import {
  DIRTY_CLASS_MASK,
  DIRTY_LEVEL as CANONICAL_DIRTY_LEVEL,
  levelToMask,
} from '../../src/air-contracts/vnode-contract.mjs';
import {
  DIRTY_LEVEL as SCHEDULER_DIRTY_LEVEL,
  createLayoutScheduler,
} from '../../src/layout-scheduler/scheduler.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';

function createClassificationScheduler() {
  const session = {
    sendFull() { throw new Error('style classification test must not flush layout'); },
    sendDelta() { throw new Error('style classification test must not flush layout'); },
  };
  const scheduler = createLayoutScheduler({ session });
  scheduler.registerInstance({
    instanceId: 'inst-style',
    templateId: 'card-v1',
    relativeRects: Float32Array.of(0, 0, 100, 40),
    originX: 0,
    originY: 0,
    width: 100,
    height: 40,
    cbW: 300,
    cbH: 600,
    textAdvancesKey: 'adv-0',
    metricsRev: 1,
    rootPx: 16,
    nodeIds: [101],
  });
  return scheduler;
}

function classifyStyleProps(props) {
  const scheduler = createClassificationScheduler();
  const level = scheduler.markStyleChange('inst-style', {
    kind: 'layout',
    ops: props.map((prop) => ({ prop })),
  });
  return { level, mask: levelToMask(level) };
}

function createTextRuntime(advanceWidths, intrinsicWidthIsolation) {
  return createRuntime({
    templates: [{
      templateId: 'text.card',
      componentShapeKey: 'shape:text-card',
      skeletonElementCount: 1,
      fields: [
        { name: 'textWidth', type: 'f32', default: 24, byteOffset: 0 },
        { name: 'content', type: 'u32', default: 0, byteOffset: 0 },
      ],
      slots: [{
        name: 'label',
        type: 'text',
        fieldName: 'textWidth',
        intrinsicWidthIsolation,
      }],
    }],
    advanceProvider: (text) => ({ width: advanceWidths[text] }),
  });
}

test('exported dirty channels are distinct bit flags matching contracts DIRTY_MASK; no PAINT/COMPOSITE channel exists', () => {
  assert.equal(Object.isFrozen(DIRTY_CHANNELS), true);
  assert.deepEqual(Object.keys(DIRTY_CHANNELS).sort(), ['FIELD', 'GEOM', 'LAYOUT']);
  assert.equal('PAINT' in DIRTY_CHANNELS, false);
  assert.equal('COMPOSITE' in DIRTY_CHANNELS, false);
  assert.equal(DIRTY_CHANNELS.LAYOUT, DIRTY_LAYOUT);
  assert.equal(DIRTY_CHANNELS.GEOM, DIRTY_GEOM);
  assert.equal(DIRTY_CHANNELS.FIELD, DIRTY_FIELD);
  assert.equal(DIRTY_ALL, DIRTY_LAYOUT | DIRTY_GEOM | DIRTY_FIELD);
  for (const bit of [DIRTY_LAYOUT, DIRTY_GEOM, DIRTY_FIELD]) {
    assert.ok(Number.isInteger(bit) && bit > 0);
    assert.equal(bit & (bit - 1), 0);
    assert.equal(bit <= DIRTY_ALL, true);
  }
  assert.equal(DIRTY_LAYOUT & DIRTY_GEOM, 0);
  assert.equal(DIRTY_LAYOUT & DIRTY_FIELD, 0);
  assert.equal(DIRTY_GEOM & DIRTY_FIELD, 0);
  assert.equal(DIRTY_CLASS_MASK.LAYOUT, DIRTY_LAYOUT);
  assert.equal(DIRTY_CLASS_MASK.GEOM, DIRTY_GEOM);
  assert.equal(DIRTY_CLASS_MASK.FIELD, DIRTY_FIELD);
  assert.equal(DIRTY_CLASS_MASK.ALL, DIRTY_ALL);
  assert.equal(levelToMask(CANONICAL_DIRTY_LEVEL.CLEAN), 0);
  assert.equal(levelToMask(CANONICAL_DIRTY_LEVEL.FIELD), DIRTY_FIELD);
  assert.equal(levelToMask(CANONICAL_DIRTY_LEVEL.GEOM), DIRTY_GEOM);
  assert.equal(levelToMask(CANONICAL_DIRTY_LEVEL.LAYOUT), DIRTY_LAYOUT);
  assert.equal(SCHEDULER_DIRTY_LEVEL.LAYOUT, CANONICAL_DIRTY_LEVEL.LAYOUT);
  assert.equal(SCHEDULER_DIRTY_LEVEL.FIELD, CANONICAL_DIRTY_LEVEL.FIELD);
});

test('geometry style changes (width, display, marginTop) classify as LAYOUT dirty, not paint/field-only', () => {
  for (const prop of ['width', 'display', 'marginTop']) {
    const { level, mask } = classifyStyleProps([prop]);
    assert.equal(level, CANONICAL_DIRTY_LEVEL.LAYOUT, prop);
    assert.equal(mask, DIRTY_LAYOUT, prop);
    assert.equal(mask & DIRTY_FIELD, 0, prop);
    const tracker = createDirtyTracker();
    tracker.mark(mask);
    assert.equal(tracker.has(DIRTY_LAYOUT), true, prop);
    assert.equal(tracker.has(DIRTY_FIELD), false, prop);
    assert.equal(tracker.has(DIRTY_GEOM), false, prop);
    const snap = tracker.snapshot();
    assert.equal(snap.flags, DIRTY_LAYOUT, prop);
    assert.equal(snap.layout, true, prop);
    assert.equal(snap.field, false, prop);
    assert.equal(snap.geom, false, prop);
  }
  const mixed = classifyStyleProps(['color', 'width']);
  assert.equal(mixed.level, CANONICAL_DIRTY_LEVEL.LAYOUT);
  assert.equal(mixed.mask, DIRTY_LAYOUT);
});

test('pure paint properties (color, opacity) classify as FIELD channel per module design, leaving LAYOUT clean', () => {
  for (const prop of ['color', 'opacity']) {
    const { level, mask } = classifyStyleProps([prop]);
    assert.equal(level, CANONICAL_DIRTY_LEVEL.FIELD, prop);
    assert.equal(mask, DIRTY_FIELD, prop);
    assert.equal(mask & DIRTY_LAYOUT, 0, prop);
    const tracker = createDirtyTracker();
    tracker.mark(mask);
    assert.equal(tracker.has(DIRTY_FIELD), true, prop);
    assert.equal(tracker.has(DIRTY_LAYOUT), false, prop);
    assert.equal(tracker.has(DIRTY_GEOM), false, prop);
    const snap = tracker.snapshot();
    assert.equal(snap.flags, DIRTY_FIELD, prop);
    assert.equal(snap.field, true, prop);
    assert.equal(snap.layout, false, prop);
    assert.equal(snap.geom, false, prop);
  }
});

test('text content mutation marks FIELD for fixed-width L1 and LAYOUT | FIELD when reflow requires layout', () => {
  const runtime = createTextRuntime({ A: 24, BB: 48 }, true);
  const handle = runtime.mountInstance('text.card', { textWidth: 24 });
  const template = runtime.registry.get('text.card');
  const widthOffset = template.fieldMap.get('textWidth').blockOffset;
  const contentOffset = template.fieldMap.get('content').blockOffset;
  const widthRange = [widthOffset, widthOffset + 4];
  const contentRange = [contentOffset, contentOffset + 4];

  const l1 = runtime.updateTextSlot(handle, 'label', 'A');
  assert.equal(l1.tier, 1);
  assert.equal(l1.changed, true);
  const dirty = runtime.getDirty(handle);
  assert.equal(dirty.flags, DIRTY_FIELD);
  assert.equal(dirty.field, true);
  assert.equal(dirty.layout, false);
  assert.equal(dirty.geom, false);
  assert.deepEqual(dirty.dirtyRanges, [widthRange, contentRange]);

  const reflow = runtime.updateTextSlot(handle, 'label', 'BB');
  assert.equal(reflow.tier, 2);
  assert.equal(reflow.reason, 'width-changed');
  assert.equal(reflow.currentWidth, 24);
  assert.equal(reflow.nextWidth, 48);
  runtime.clearDirty(handle);
  assert.equal(runtime.getDirty(handle).flags, 0);

  const tracker = createDirtyTracker();
  tracker.mark(levelToMask(CANONICAL_DIRTY_LEVEL.LAYOUT));
  tracker.addFieldRange(widthRange[0], widthRange[1]);
  tracker.addFieldRange(contentRange[0], contentRange[1]);
  const snap = tracker.snapshot();
  assert.equal(snap.flags, DIRTY_LAYOUT | DIRTY_FIELD);
  assert.equal(snap.layout, true);
  assert.equal(snap.field, true);
  assert.equal(snap.geom, false);
  assert.notEqual(snap.flags & DIRTY_LAYOUT, 0);
  assert.notEqual(snap.flags & DIRTY_FIELD, 0);
  assert.deepEqual(snap.dirtyRanges, [widthRange, contentRange]);

  const looseRuntime = createTextRuntime({ BB: 48 }, false);
  const looseHandle = looseRuntime.mountInstance('text.card', { textWidth: 24 });
  const loose = looseRuntime.updateTextSlot(looseHandle, 'label', 'BB');
  assert.equal(loose.tier, 2);
  assert.equal(loose.reason, 'text-slot-not-isolated');
  assert.equal(looseRuntime.getDirty(looseHandle).flags, 0);
});

test('dirty flags propagate upward from leaf through parent to root for mark and field ranges', () => {
  const root = createDirtyTracker();
  const mid = new DirtyTracker();
  const leaf = createDirtyTracker(mid);
  mid.setParent(root);
  assert.equal(leaf.parent, mid);
  assert.equal(mid.parent, root);
  assert.equal(root.parent, null);
  assert.equal(root.isEmpty, true);

  assert.equal(leaf.mark(DIRTY_LAYOUT), DIRTY_LAYOUT);
  assert.equal(mid.has(DIRTY_LAYOUT), true);
  assert.equal(mid.isEmpty, false);
  assert.equal(root.has(DIRTY_LAYOUT), true);
  assert.equal(root.has(DIRTY_FIELD), false);
  assert.equal(root.isEmpty, false);
  assert.equal(root.snapshot().layout, true);
  assert.equal(root.snapshot().flags, DIRTY_LAYOUT);

  leaf.mark(DIRTY_GEOM);
  assert.equal(root.has(DIRTY_GEOM), true);
  assert.equal(root.snapshot().geom, true);

  leaf.addFieldRange(0, 4);
  assert.equal(root.has(DIRTY_FIELD), true);
  assert.equal(root.snapshot().field, true);
  assert.deepEqual(root.snapshot().dirtyRanges, []);
  assert.deepEqual(mid.snapshot().dirtyRanges, []);
  assert.deepEqual(leaf.snapshot().dirtyRanges, [[0, 4]]);
  assert.equal(root.snapshot().counts.layout, 1);
  assert.equal(root.snapshot().counts.geom, 1);
  assert.equal(root.snapshot().counts.field, 1);

  leaf.addFieldRange(8, 8);
  assert.equal(root.snapshot().counts.field, 1);
  assert.equal(leaf.snapshot().counts.field, 1);
  assert.equal(root.has(DIRTY_FIELD), true);
});

test('clearing or taking parent resets only parent state; child state and future propagation follow contract', () => {
  const root = createDirtyTracker();
  const child = createDirtyTracker(root);
  child.mark(DIRTY_LAYOUT);
  child.addFieldRange(0, 4);
  assert.equal(root.snapshot().flags, DIRTY_LAYOUT | DIRTY_FIELD);

  root.clear();
  assert.equal(root.isEmpty, true);
  assert.equal(root.snapshot().flags, 0);
  assert.deepEqual(root.snapshot().counts, { layout: 0, geom: 0, field: 0 });
  assert.deepEqual(root.snapshot().dirtyRanges, []);
  assert.equal(child.has(DIRTY_LAYOUT), true);
  assert.equal(child.has(DIRTY_FIELD), true);
  assert.equal(child.isEmpty, false);
  assert.deepEqual(child.snapshot().dirtyRanges, [[0, 4]]);

  child.mark(DIRTY_GEOM);
  assert.equal(root.has(DIRTY_GEOM), true);
  const taken = root.take();
  assert.equal(taken.flags, DIRTY_GEOM);
  assert.equal(root.isEmpty, true);
  assert.equal(root.snapshot().flags, 0);
  assert.equal(child.has(DIRTY_GEOM), true);
  assert.equal(child.isEmpty, false);

  child.clear();
  assert.equal(child.isEmpty, true);
  assert.equal(root.isEmpty, true);

  child.mark(DIRTY_FIELD);
  assert.equal(root.has(DIRTY_FIELD), true);
  child.clear();
  assert.equal(child.isEmpty, true);
  assert.equal(root.has(DIRTY_FIELD), true);
  assert.equal(root.isEmpty, false);
  root.clear();
  assert.equal(root.isEmpty, true);
});

test('setParent validates parents, rejects cycles, absorbs existing dirty flags and detaches cleanly', () => {
  const a = createDirtyTracker();
  const b = createDirtyTracker();
  const c = createDirtyTracker();
  assert.throws(() => a.setParent({}), /parent must be a DirtyTracker or null/);
  assert.throws(() => new DirtyTracker('nope'), /parent must be a DirtyTracker or null/);
  assert.throws(() => a.setParent(a), /parent cycle detected/);
  b.setParent(a);
  assert.throws(() => a.setParent(b), /parent cycle detected/);
  c.setParent(b);
  assert.throws(() => a.setParent(c), /parent cycle detected/);

  const parent = createDirtyTracker();
  const child = createDirtyTracker();
  child.mark(DIRTY_LAYOUT | DIRTY_FIELD);
  assert.equal(parent.isEmpty, true);
  child.setParent(parent);
  assert.equal(parent.has(DIRTY_LAYOUT), true);
  assert.equal(parent.has(DIRTY_FIELD), true);
  assert.equal(parent.snapshot().flags, DIRTY_LAYOUT | DIRTY_FIELD);
  assert.equal(parent.snapshot().layout, true);
  assert.equal(parent.snapshot().field, true);

  c.mark(DIRTY_GEOM);
  assert.equal(a.has(DIRTY_GEOM), true);
  assert.equal(b.has(DIRTY_GEOM), true);
  c.setParent(null);
  a.clear();
  b.clear();
  c.mark(DIRTY_LAYOUT);
  assert.equal(a.has(DIRTY_GEOM), false);
  assert.equal(b.has(DIRTY_GEOM), false);
  assert.equal(a.isEmpty, true);
  assert.equal(b.isEmpty, true);
  assert.equal(c.has(DIRTY_LAYOUT), true);
});

test('mark/has reject masks outside the exported bit set without mutating state', () => {
  const tracker = createDirtyTracker();
  const invalid = [0, -1, 1.5, DIRTY_ALL + 1, 2 ** 32, 2 ** 32 + DIRTY_LAYOUT, NaN, Infinity, '1'];
  for (const value of invalid) {
    assert.throws(() => tracker.mark(value), RangeError, `mark(${String(value)})`);
    assert.throws(() => tracker.has(value), RangeError, `has(${String(value)})`);
  }
  assert.equal(tracker.isEmpty, true);
  assert.equal(tracker.snapshot().flags, 0);
  assert.deepEqual(tracker.snapshot().counts, { layout: 0, geom: 0, field: 0 });
  assert.equal(tracker.mark(DIRTY_ALL), DIRTY_ALL);
  assert.equal(tracker.has(DIRTY_LAYOUT), true);
  assert.equal(tracker.has(DIRTY_GEOM), true);
  assert.equal(tracker.has(DIRTY_FIELD), true);
});

import test from 'node:test';
import assert from 'node:assert/strict';

import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { createOptInManager } from '../../src/opt-in/index.mjs';

function templateDescriptor() {
  return {
    templateId: 'invariant.item',
    componentShapeKey: 'shape:invariant-item',
    skeletonElementCount: 1,
    fields: [
      { name: 'labelWidth', type: 'f32', default: 0, byteOffset: 0 },
      { name: 'stateVal', type: 'u32', default: 0, byteOffset: 0 },
    ],
    slots: [
      { name: 'label', type: 'text', fieldName: 'labelWidth', intrinsicWidthIsolation: true },
      { name: 'state', type: 'state', fieldName: 'stateVal' },
    ],
  };
}

function runtime() {
  return createRuntime({
    templates: [templateDescriptor()],
    clock: () => 0,
    advanceProvider: (text) => String(text).length * 10,
  });
}

function engagedConfig(slotName) {
  return {
    enabled: true,
    enabledGames: ['boxhead'],
    components: {
      c1: {
        templateId: 'invariant.item',
        mode: 'ir',
        slots: [{ name: slotName || 'label', type: 'text' }, { name: 'state', type: 'state' }],
      },
    },
  };
}

function registerEngaged(manager, slotName) {
  return manager.registerComponent({
    gameId: 'boxhead',
    componentKey: 'c1',
    host: {},
    config: engagedConfig(slotName),
    templateDescriptor: templateDescriptor(),
  });
}

test('manager.stats is a read-only snapshot: caller mutation cannot corrupt internal counters', () => {
  const manager = createOptInManager({
    runtime: runtime(),
    adapter: { writeNative: () => {} },
    irApplyFn: () => { throw new Error('boom'); },
  });
  registerEngaged(manager);

  const snapshot = manager.stats;
  assert.equal(snapshot.caughtErrors, 0);
  // Hostile mutation attempts against the exposed stats object.
  snapshot.caughtErrors = 'x';
  snapshot.l1Writes = 999999;
  snapshot.reconcileStats.attempted = 'evil';

  const out = manager.applyDomWrite('c1', { kind: 'text', slotName: 'label', text: 'hi' });
  assert.equal(out.tier, 3);

  const after = manager.getStats();
  assert.equal(after.caughtErrors, 1, 'internal counter incremented numerically from its real value');
  assert.equal(after.l1Writes, 0, 'caller-written 999999 never entered internal counters');
  assert.equal(manager.stats.caughtErrors, 1);
  assert.equal(manager.stats.reconcileStats.attempted, 0);
});

test('getStats() result is detached: mutating it does not corrupt later snapshots', () => {
  const manager = createOptInManager({ runtime: runtime(), adapter: { writeNative: () => {} } });
  registerEngaged(manager);

  const first = manager.getStats();
  first.l1Writes = 123456;
  first.reconcileStats.attempted = 123456;
  first.registeredCount = 0;

  const second = manager.getStats();
  assert.notEqual(second.l1Writes, 123456);
  assert.equal(second.reconcileStats.attempted, 0);
  assert.equal(second.registeredCount, 1);
});

test('__proto__ slot name is stored as a real mirror entry without prototype damage', () => {
  const manager = createOptInManager({
    runtime: runtime(),
    adapter: { writeNative: () => {}, onIrSlotUpdate: () => {} },
    irApplyFn: () => ({ applied: true }),
  });
  const reg = registerEngaged(manager, '__proto__');
  assert.equal(reg.engaged, true);

  const out = manager.applyDomWrite('c1', { kind: 'text', slotName: '__proto__', text: 'evil' });
  assert.equal(out.tier, 1);

  const state = manager.getComponentState('c1');
  assert.equal(Object.getPrototypeOf(state.slotValues), Object.prototype);
  assert.equal(Object.prototype.hasOwnProperty.call(state.slotValues, '__proto__'), true);
  assert.equal(state.slotValues['__proto__'], 'evil');
  assert.equal({}.evil, undefined, 'Object.prototype must not be polluted');

  const probe = manager.probeDirtySlots('c1');
  assert.equal(probe.dirtyCount, 1);
  assert.equal(probe.slots[0].slotName, '__proto__');
  assert.equal(probe.slots[0].value, 'evil');
});

test('slotMapper-supplied __proto__ slot name cannot re-prototype the mirror', () => {
  const manager = createOptInManager({
    runtime: runtime(),
    adapter: { writeNative: () => {}, onIrSlotUpdate: () => {} },
    irApplyFn: () => ({ applied: true }),
    slotMapper: () => ({ slotName: '__proto__', value: 'evilval' }),
  });
  registerEngaged(manager);

  const out = manager.applyDomWrite('c1', { kind: 'text', slotName: 'label', text: 'x' });
  assert.equal(out.tier, 1);

  const state = manager.getComponentState('c1');
  assert.equal(Object.getPrototypeOf(state.slotValues), Object.prototype);
  assert.equal(Object.prototype.hasOwnProperty.call(state.slotValues, '__proto__'), true);
  assert.equal(state.slotValues['__proto__'], 'evilval');
  assert.equal({}.evilval, undefined);
});

test('state slot value -0 is normalized to +0 in result and mirror', () => {
  const manager = createOptInManager({
    runtime: runtime(),
    adapter: { writeNative: () => {}, onIrSlotUpdate: () => {} },
    irApplyFn: () => ({ applied: true }),
  });
  registerEngaged(manager);

  const out = manager.applyDomWrite('c1', { kind: 'state', slotName: 'state', value: -0 });
  assert.equal(out.tier, 1);
  assert.equal(Object.is(out.value, -0), false);
  assert.equal(out.value, 0);
  assert.equal(Object.is(manager.getComponentState('c1').slotValues.state, -0), false);
});

test('reasonCode -0 from a runtime result is normalized to +0', () => {
  const manager = createOptInManager({
    runtime: runtime(),
    adapter: { writeNative: () => {} },
    irApplyFn: () => ({ tier: 3, reasonCode: -0, reason: 'x' }),
  });
  registerEngaged(manager);

  const out = manager.applyDomWrite('c1', { kind: 'text', slotName: 'label', text: 'x' });
  assert.equal(out.tier, 3);
  assert.equal(Object.is(out.reasonCode, -0), false);
  assert.equal(out.reasonCode, 0);
});

test('constructor rejects non-object options and array options/adapter with TypeError', () => {
  assert.throws(() => createOptInManager([]), TypeError);
  assert.throws(() => createOptInManager({ adapter: [] }), TypeError);
  assert.throws(() => createOptInManager({ circuitCoordinator: [] }), TypeError);
  assert.throws(() => createOptInManager('nope'), TypeError);
  assert.throws(() => createOptInManager(42), TypeError);
});

import test from 'node:test';
import assert from 'node:assert/strict';

import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { createOptInManager } from '../../src/opt-in/index.mjs';
import { FALLBACK_REASON_CODES } from '../../src/runtime/fallback.mjs';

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

// An error object whose every indirect read (message / reasonCode / toString) re-throws.
function hostileError() {
  const err = {};
  Object.defineProperty(err, 'message', { get() { throw err; } });
  Object.defineProperty(err, 'reasonCode', { get() { throw err; } });
  Object.defineProperty(err, 'toString', { get() { throw err; } });
  return err;
}

function throwingGetterObject(prop, thrown) {
  const obj = {};
  Object.defineProperty(obj, prop, {
    get() { throw thrown; },
  });
  return obj;
}

test('applyDomWrite never throws when adapter throws a hostile error object (bypassed route does not escape)', () => {
  const hostile = hostileError();
  const manager = createOptInManager({
    runtime: runtime(),
    adapter: { writeNative: () => { throw hostile; } },
  });
  manager.registerComponent({
    gameId: 'boxhead',
    componentKey: 'c1',
    host: {},
    config: { enabled: false, components: {} },
    templateDescriptor: templateDescriptor(),
  });

  let out;
  assert.doesNotThrow(() => {
    out = manager.applyDomWrite('c1', { kind: 'text', text: 'x' });
  });
  assert.ok(out && typeof out === 'object');
  assert.equal(out.nativeWriteFailed, true);
  assert.equal(typeof out.nativeError, 'string');
});

test('applyDomWrite never throws when irApplyFn throws a hostile error object', () => {
  const hostile = hostileError();
  const manager = createOptInManager({
    runtime: runtime(),
    adapter: { writeNative: () => {} },
    irApplyFn: () => { throw hostile; },
  });
  registerEngaged(manager);

  let out;
  assert.doesNotThrow(() => {
    out = manager.applyDomWrite('c1', { kind: 'text', slotName: 'label', text: 'x' });
  });
  assert.equal(out.tier, 3);
  assert.equal(out.reasonCode, FALLBACK_REASON_CODES.OTHER);
  assert.equal(typeof out.reason, 'string');
});

test('applyDomWrite never throws when err.toString itself throws (adapter rejection)', () => {
  const tsError = { toString() { throw new Error('toString-boom'); } };
  const manager = createOptInManager({
    runtime: runtime(),
    adapter: { writeNative: () => { throw tsError; } },
  });
  manager.registerComponent({
    gameId: 'boxhead',
    componentKey: 'c1',
    host: {},
    config: { enabled: false, components: {} },
    templateDescriptor: templateDescriptor(),
  });

  let out;
  assert.doesNotThrow(() => {
    out = manager.applyDomWrite('c1', { kind: 'text', text: 'x' });
  });
  assert.equal(out.nativeWriteFailed, true);
  assert.equal(typeof out.nativeError, 'string');
});

test('lookups tolerate a throwing componentKey getter instead of propagating it', () => {
  const manager = createOptInManager({ runtime: runtime(), adapter: { writeNative: () => {} } });
  registerEngaged(manager);
  const badKey = throwingGetterObject('componentKey', new Error('ck-boom'));

  assert.equal(manager.getComponentState(badKey), null);
  assert.equal(manager.isPinned(badKey), false);
  assert.equal(manager.isEngaged(badKey), false);
  assert.doesNotThrow(() => manager.probeDirtySlots(badKey));
  assert.deepEqual(manager.probeDirtySlots(badKey), { dirtyCount: 0, slots: [], scanned: 0 });

  const unknown = manager.resetCircuit(badKey);
  assert.equal(unknown.found, false);
  assert.equal(typeof unknown.componentKey, 'string');

  const vis = manager.setComponentVisible(badKey, true);
  assert.equal(vis.status, 'unknown-component');
  assert.equal(typeof vis.componentKey, 'string');

  assert.equal(manager.unregisterComponent(badKey), false);
  // The real entry must be untouched by all of the above.
  assert.equal(manager.isEngaged('c1'), true);
});

test('slotMapper returning a throwing proxy never escapes applyDomWrite', () => {
  const hostile = hostileError();
  const badProxy = new Proxy({}, { get() { throw hostile; } });
  const manager = createOptInManager({
    runtime: runtime(),
    adapter: { writeNative: () => {} },
    slotMapper: () => badProxy,
  });
  registerEngaged(manager);

  let out;
  assert.doesNotThrow(() => {
    out = manager.applyDomWrite('c1', { kind: 'text', slotName: 'label', text: 'x' });
  });
  assert.equal(out.tier, 3);
});

test('write with a hostile throwing kind getter never escapes applyDomWrite (unregistered route)', () => {
  const hostile = hostileError();
  const badWrite = throwingGetterObject('kind', hostile);
  const manager = createOptInManager({ runtime: runtime(), adapter: { writeNative: () => {} } });

  let out;
  assert.doesNotThrow(() => {
    out = manager.applyDomWrite('missing', badWrite);
  });
  assert.equal(out.tier, 3);
  assert.equal(typeof out.reason, 'string');
});

test('callOptions with a throwing config getter falls back to native instead of throwing', () => {
  const manager = createOptInManager({ runtime: runtime(), adapter: { writeNative: () => {} } });
  manager.registerComponent({
    gameId: 'boxhead',
    componentKey: 'c1',
    host: {},
    config: { enabled: false, components: {} },
    templateDescriptor: templateDescriptor(),
  });
  const badOptions = throwingGetterObject('config', new Error('callopts-boom'));

  let out;
  assert.doesNotThrow(() => {
    out = manager.applyDomWrite('c1', { kind: 'text', text: 'x' }, badOptions);
  });
  assert.equal(out.tier, 3);
});

test('safe clock: a clock returning an object with a throwing toString still routes the write', () => {
  const manager = createOptInManager({
    runtime: runtime(),
    adapter: { writeNative: () => {} },
    clock: () => ({ toString() { throw new Error('ts-boom'); } }),
    irApplyFn: () => ({ tier: 3, reasonCode: 11 }),
  });
  registerEngaged(manager);

  let out;
  assert.doesNotThrow(() => {
    out = manager.applyDomWrite('c1', { kind: 'text', slotName: 'label', text: 'x' });
  });
  assert.equal(out.tier, 3);
  assert.equal(manager.getStats().telemetryErrors >= 1, true);
});

test('telemetry sink throwing an object with a throwing toString never breaks message handling', () => {
  const hostile = hostileError();
  const seen = [];
  const manager = createOptInManager({
    runtime: runtime(),
    adapter: { writeNative: () => {} },
    clock: () => ({ toString() { throw hostile; } }),
    irApplyFn: () => ({ tier: 3, reasonCode: 11 }),
    onTrace: (event) => {
      seen.push(event);
      throw hostile;
    },
  });
  registerEngaged(manager);

  let out;
  assert.doesNotThrow(() => {
    out = manager.applyDomWrite('c1', { kind: 'text', slotName: 'label', text: 'x' });
  });
  assert.equal(out.tier, 3);
});

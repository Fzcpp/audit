import test from 'node:test';
import assert from 'node:assert/strict';

import { SET_F32, SET_U32, SET_VISIBLE } from '../../src/ir/slots.mjs';
import { createTemplateRegistry } from '../../src/runtime/templates.mjs';
import {
  InstanceStore,
  resolveHandleRecord,
  mountInstance as mountInstanceHelper,
  unmountInstance as unmountInstanceHelper,
  getInstanceView as getInstanceViewHelper,
} from '../../src/runtime/instances.mjs';
import { canUseG0 } from '../../src/runtime/geometry.mjs';

// M1176 hardening pins for src/runtime/instances.mjs:
// - hostile handles (throwing accessors, throwing Proxy traps, revoked
//   Proxy, flip-flop getters, negative/out-of-range/fractional indices,
//   BigInt/object-coercible indices) fail with the contract
//   TypeError/Error and never leak the host error text;
// - hostile write inputs (null-prototype, throwing
//   toString/[Symbol.toPrimitive], BigInt, boxed numbers, revoked Proxy
//   values) fail with the established contract error instead of a
//   conversion TypeError raised while formatting that error;
// - every handle/store/batch field is snapshotted exactly once, so a
//   flip-flop getter cannot remap a value between validation and use;
// - failed mounts/batches release their slot exactly once, reuse stays
//   collision-free, and f32 -0 keeps its documented storage semantics
//   (Math.fround(-0) === -0, pinned by m325) while integer -0
//   canonicalizes to +0;
// - getG0State returns a snapshot: mutating it cannot reconfigure the
//   stored G0 baseline behind the caller's back;
// - prototype-pollution keys (__proto__/constructor/prototype) and
//   inherited properties never resolve as fields or initial values.

const LEAK = 'HOSTILE-1176';

function capture(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  assert.fail('expected the call to throw');
}

function assertContractTypeError(fn, prefix) {
  const err = capture(fn);
  assert.ok(err instanceof TypeError, `must throw TypeError, got ${err && err.constructor && err.constructor.name}: ${err && err.message}`);
  assert.ok(err.message.startsWith(prefix), `message must start with ${prefix}, got ${err.message}`);
  assert.ok(!err.message.includes(LEAK), `host error text must not leak, got ${err.message}`);
  return err;
}

function revokedProxy() {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function makeStore() {
  const registry = createTemplateRegistry();
  registry.register({
    templateId: 'inv.basic',
    componentShapeKey: 'shape:inv',
    skeletonElementCount: 0,
    fields: [
      { name: 'a', type: 'f32', default: 1.5, byteOffset: 0 },
      { name: 'c', type: 'u32', default: 7, byteOffset: 0 },
      { name: 's', type: 'i32', default: -3, byteOffset: 0 },
      { name: 'w', type: 'u16', default: 9, byteOffset: 0 },
      { name: 'b', type: 'u8', default: 2, byteOffset: 0 },
    ],
    slots: [
      { name: 'p', type: 'progress', fieldName: 'a' },
      { name: 'v', type: 'visibility' },
    ],
  });
  const store = new InstanceStore(registry);
  return { registry, store };
}

function handleWith(store, patch) {
  return {
    store,
    slotIndex: 0,
    slotId: 1,
    templateId: 'inv.basic',
    ...patch,
  };
}

function hostileValues() {
  return [
    { [Symbol.toPrimitive]() { throw new Error(LEAK); } },
    { toString() { throw new Error(LEAK); } },
    { valueOf() { throw new Error(LEAK); } },
    new Proxy({}, {
      get(_target, prop) {
        if (prop === Symbol.toPrimitive || prop === 'toString' || prop === 'valueOf') {
          throw new Error(LEAK);
        }
        return undefined;
      },
    }),
    Object.create(null),
    revokedProxy(),
  ];
}

test('throwing handle accessors and revoked proxies reject as invalid handles, never leaking host text', () => {
  const { store } = makeStore();
  const h = store.mountInstance('inv.basic');
  const throwing = (key) => {
    const handle = handleWith(store, {});
    Object.defineProperty(handle, key, {
      enumerable: true,
      configurable: true,
      get() { throw new Error(LEAK); },
    });
    return handle;
  };
  for (const key of ['store', 'slotIndex', 'slotId', 'templateId']) {
    assertContractTypeError(() => store.readField(throwing(key), 'a'), 'InstanceStore: invalid instance handle');
    assertContractTypeError(() => store.getInstanceView(throwing(key)), 'InstanceStore: invalid instance handle');
  }
  assertContractTypeError(() => store.readField(revokedProxy(), 'a'), 'InstanceStore: invalid instance handle');
  assertContractTypeError(() => resolveHandleRecord(revokedProxy()), 'resolveHandleRecord: expected an instance handle created by InstanceStore');
  assertContractTypeError(
    () => resolveHandleRecord(throwing('store')),
    'resolveHandleRecord: expected an instance handle created by InstanceStore',
  );
  // No rejected call disturbed the live instance.
  assert.equal(store.readField(h, 'a'), 1.5);
  assert.equal(store.mountedCount, 1);
});

test('forged handles (negative/huge/fractional/BigInt/object indices, wrong template) never resolve a record', () => {
  const { store } = makeStore();
  store.mountInstance('inv.basic');
  const invalid = [
    handleWith(store, { slotIndex: -1 }),
    handleWith(store, { slotIndex: 0.5 }),
    handleWith(store, { slotIndex: 0n }),
    handleWith(store, { slotIndex: { valueOf: () => 0 } }),
    handleWith(store, { slotIndex: '0' }),
    handleWith(store, { slotIndex: NaN }),
    handleWith(store, { slotId: '1' }),
    handleWith(store, { slotId: 1n }),
    handleWith(store, { slotId: NaN }),
  ];
  for (const bad of invalid) {
    assertContractTypeError(() => store.readField(bad, 'a'), 'InstanceStore: invalid instance handle');
  }
  const stale = [
    handleWith(store, { slotIndex: 9999 }),
    handleWith(store, { slotId: 424242 }),
    handleWith(store, { templateId: 'inv.other' }),
  ];
  for (const bad of stale) {
    const err = capture(() => store.readField(bad, 'a'));
    assert.ok(err instanceof Error && !(err instanceof TypeError), `stale must be plain Error, got ${err.constructor.name}`);
    assert.match(err.message, /^InstanceStore: stale or unmounted handle \(slotId /);
  }
  // -0 slotIndex is the integer 0 and resolves the live record.
  assert.equal(store.readField(handleWith(store, { slotIndex: -0 }), 'a'), 1.5);
});

test('handle fields are read exactly once: flip-flop getters cannot remap validation', () => {
  const { store } = makeStore();
  store.mountInstance('inv.basic');
  let reads = 0;
  const flipIndex = {
    store,
    slotId: 1,
    templateId: 'inv.basic',
    get slotIndex() {
      reads += 1;
      return reads === 1 ? 0 : 9999;
    },
  };
  assert.equal(store.readField(flipIndex, 'a'), 1.5);
  assert.equal(reads, 1, 'slotIndex must be snapshotted exactly once');

  let storeReads = 0;
  const flipStore = {
    slotIndex: 0,
    slotId: 1,
    templateId: 'inv.basic',
    get store() {
      storeReads += 1;
      return storeReads === 1 ? store : null;
    },
  };
  assert.equal(store.readField(flipStore, 'a'), 1.5);
  assert.equal(storeReads, 1);

  // resolveHandleRecord snapshots the store capability exactly once; a
  // store that flips to null on the second read fails closed through the
  // store's own snapshot validation (the record is never resolved against
  // the remapped value).
  let rhReads = 0;
  const flipRh = {
    slotIndex: 0,
    slotId: 1,
    templateId: 'inv.basic',
    get store() {
      rhReads += 1;
      return rhReads === 1 ? store : null;
    },
  };
  assert.throws(() => resolveHandleRecord(flipRh), /invalid instance handle|expected an instance handle/);
  assert.ok(rhReads >= 1);
});

test('hostile write values reject with the contract error, never a formatting TypeError', () => {
  const { store } = makeStore();
  const h = store.mountInstance('inv.basic');
  const template = store.getTemplate(h);
  for (const bad of hostileValues()) {
    // f32: established TypeError naming the JS type.
    const fErr = capture(() => store.writeField(h, 'a', bad));
    assert.ok(fErr instanceof TypeError, `f32 hostile must be TypeError, got ${fErr.constructor.name}: ${fErr.message}`);
    assert.match(fErr.message, /expected f32 number, got (object|symbol)/);
    assert.ok(!fErr.message.includes(LEAK), fErr.message);
    // Integer types: established RangeError with a safe description.
    for (const name of ['c', 's', 'w', 'b']) {
      const err = capture(() => store.writeField(h, name, bad));
      assert.ok(err instanceof RangeError, `${name} hostile must be RangeError, got ${err.constructor.name}: ${err.message}`);
      assert.match(err.message, /expected (u32|i32|u16|u8) integer in /, `${name}: ${err.message}`);
      assert.ok(!err.message.includes(LEAK), err.message);
    }
  }
  // BigInt / boxed numbers are rejected, never coerced.
  for (const bad of [5n, 0n, new Number(1)]) {
    assert.throws(() => store.writeField(h, 'c', bad), RangeError);
    assert.throws(() => store.writeField(h, 'a', bad), TypeError);
  }
  // Nothing was written and no dirty state accumulated.
  assert.equal(store.readField(h, 'a'), 1.5);
  assert.deepEqual(store.getDirty(h).dirtyRanges, []);
  assert.equal(template.fieldMap.get('a').offset, 0);
});

test('hostile field types and offsets reject without String() conversion crashes', () => {
  const { store } = makeStore();
  const h = store.mountInstance('inv.basic');
  for (const badType of [Symbol('f32'), Object.create(null), 1n, revokedProxy(), { [Symbol.toPrimitive]() { throw new Error(LEAK); } }]) {
    const err = capture(() => store.readFieldByOffset(h, badType, 0));
    assert.ok(err instanceof Error && !(err instanceof TypeError), `bad type must be plain Error, got ${err.constructor.name}`);
    assert.match(err.message, /^InstanceStore: unsupported field type '/);
    assert.ok(!err.message.includes(LEAK), err.message);
  }
  for (const badOffset of [0n, -1, 0.5, NaN, Infinity, '0', Object.create(null)]) {
    const err = capture(() => store.readFieldByOffset(h, 'f32', badOffset));
    assert.ok(err instanceof RangeError, `bad offset must be RangeError, got ${err.constructor.name}: ${err.message}`);
    assert.ok(!err.message.includes(LEAK), err.message);
  }
  assert.equal(store.readField(h, 'a'), 1.5);
});

test('prototype-pollution keys and inherited properties never resolve as fields or initial values', () => {
  const { store } = makeStore();
  const h = store.mountInstance('inv.basic');
  for (const key of ['__proto__', 'constructor', 'prototype', 'toString', 'hasOwnProperty']) {
    assert.throws(() => store.readField(h, key), /unknown field '/);
    assert.throws(() => store.writeField(h, key, 1), /unknown field '/);
  }
  assert.equal({}.polluted, undefined);
  assert.throws(() => store.mountInstance('inv.basic', JSON.parse('{"__proto__": 5}')), /unknown field '__proto__'/);
  assert.throws(() => store.mountInstance('inv.basic', { constructor: 5 }), /unknown field 'constructor'/);
  // Inherited keys are ignored (own-property contract): defaults survive.
  const inherited = Object.create({ a: 5, nope: 1 });
  const hh = store.mountInstance('inv.basic', inherited);
  assert.equal(store.readField(hh, 'a'), 1.5);
  assert.equal(store.mountedCount, 2);
  // Null-prototype initial objects mount normally.
  const bare = Object.create(null);
  bare.a = 3;
  const hb = store.mountInstance('inv.basic', bare);
  assert.equal(store.readField(hb, 'a'), 3);
});

test('failed mounts release the slot exactly once and reuse never collides', () => {
  const { store } = makeStore();
  const count = () => store.mountedCount;
  assert.throws(() => store.mountInstance('inv.basic', { nope: 5 }), /unknown field 'nope'/);
  assert.equal(count(), 0);
  // Throwing getter mid-map: no leak, message preserved.
  const hostile = {};
  Object.defineProperty(hostile, 'a', {
    enumerable: true,
    configurable: true,
    get() { throw new Error(LEAK); },
  });
  const err = capture(() => store.mountInstance('inv.basic', hostile));
  assert.equal(err.message, LEAK);
  assert.equal(count(), 0);
  // Revoked-proxy initial values reject with the plain-object contract.
  assertContractTypeError(() => store.mountInstance('inv.basic', revokedProxy()), 'mountInstance: initialSlotValues must be a plain object');
  assert.equal(count(), 0);
  // Valid-then-bad mounts reuse the freed slot with a fresh slotId and
  // clean defaults (no residue from the aborted mount's partial writes).
  assert.throws(() => store.mountInstance('inv.basic', { a: 9.5, nope: 1 }), /unknown field 'nope'/);
  const h = store.mountInstance('inv.basic');
  assert.equal(store.readField(h, 'a'), 1.5);
  assert.equal(h.slotIndex, 0);
  assert.equal(count(), 1);
});

test('slotId monotonicity survives failed mounts and double unmount rejects stale', () => {
  const { store } = makeStore();
  assert.throws(() => store.mountInstance('inv.basic', { a: NaN }), /must not be NaN/);
  const h1 = store.mountInstance('inv.basic');
  assert.ok(h1.slotId >= 2, 'failed mount burns its slotId, reuse must not collide');
  const info = store.unmountInstance(h1);
  assert.equal(info.slotId, h1.slotId);
  const err = capture(() => store.unmountInstance(h1));
  assert.match(err.message, /stale or unmounted handle/);
  const h2 = store.mountInstance('inv.basic');
  assert.notEqual(h2.slotId, h1.slotId);
  assert.equal(h2.slotIndex, h1.slotIndex);
  assert.throws(() => store.readField(h1, 'a'), /stale or unmounted handle/);
});

test('f32 -0 keeps documented storage semantics; integer -0 canonicalizes and stays same-value', () => {
  const { store } = makeStore();
  const h = store.mountInstance('inv.basic', { a: -0 });
  // m325 contract: f32 -0 stays -0 in Float32Array storage.
  assert.ok(Object.is(store.readField(h, 'a'), -0), 'mount f32 -0 must stay -0');
  const first = store.writeField(h, 'a', 0);
  assert.equal(first.changed, true, 'Object.is(-0, +0) is false, so +0 over stored -0 is a change');
  assert.ok(Object.is(store.readField(h, 'a'), 0) && !Object.is(store.readField(h, 'a'), -0));
  store.takeDirty(h);
  const second = store.writeField(h, 'a', -0);
  assert.equal(second.changed, true);
  assert.ok(Object.is(store.readField(h, 'a'), -0));
  // Integer -0 canonicalizes to +0 (m204): second write is same-value.
  for (const name of ['c', 's', 'w', 'b']) {
    const one = store.writeField(h, name, -0);
    assert.equal(one.changed, true, name);
    assert.ok(Object.is(store.readField(h, name), 0) && !Object.is(store.readField(h, name), -0), name);
    store.takeDirty(h);
    const two = store.writeField(h, name, -0);
    assert.equal(two.changed, false, name);
    assert.equal(two.writes, 0, name);
  }
});

test('getG0State returns a snapshot: mutating it cannot reconfigure the stored baseline', () => {
  const { store } = makeStore();
  const h = store.mountInstance('inv.basic');
  const state = store.getG0State(h);
  assert.deepEqual(state, { offsetX: 0, offsetY: 0, metricsRev: 0, rootPx: 16, valid: true });
  state.offsetX = 999;
  state.valid = false;
  state.metricsRev = 777;
  const again = store.getG0State(h);
  assert.deepEqual(again, { offsetX: 0, offsetY: 0, metricsRev: 0, rootPx: 16, valid: true });
  assert.notEqual(again, state);
  // The established canUseG0(getG0State(h), guard) shape still agrees.
  const guard = { widthChanged: false, advancesChanged: false, metricsRev: 0, rootPx: 16 };
  assert.equal(canUseG0(store.getG0State(h), guard), true);
  assert.equal(canUseG0(h, guard), true);
});

test('writeSlotOps: hostile iterables and ops reject atomically without partial writes', () => {
  const { store } = makeStore();
  const h = store.mountInstance('inv.basic');
  const template = store.getTemplate(h);
  const fa = template.fieldMap.get('a');
  const fc = template.fieldMap.get('c');

  // Symbol.iterator accessor throws -> contract TypeError, no writes.
  const badIterable = {};
  Object.defineProperty(badIterable, Symbol.iterator, {
    configurable: true,
    get() { throw new Error(LEAK); },
  });
  assertContractTypeError(() => store.writeSlotOps(h, badIterable), 'writeSlotOps: ops must be an iterable of slot ops');
  assert.equal(store.readField(h, 'a'), 1.5);

  // Array op whose value element getter throws -> contract TypeError,
  // and the prepared earlier op must NOT have been applied.
  const getterOp = [SET_F32, fa.offset, 0];
  Object.defineProperty(getterOp, '2', {
    configurable: true,
    get() { throw new Error(LEAK); },
  });
  const err = capture(() => store.writeSlotOps(h, [[SET_F32, fa.offset, 9.5], getterOp]));
  assert.ok(err instanceof TypeError, `getter op must be TypeError, got ${err.constructor.name}: ${err.message}`);
  assert.match(err.message, /writeSlotOps\[1\]: op must be an array or object/);
  assert.ok(!err.message.includes(LEAK), err.message);
  assert.equal(store.readField(h, 'a'), 1.5, 'rejected batch must not partially write');
  assert.deepEqual(store.getDirty(h).dirtyRanges, []);

  // Object-form op with throwing value getter -> contract TypeError.
  const objOp = {
    op: SET_F32,
    byteOffset: fa.offset,
    get value() { throw new Error(LEAK); },
  };
  const objErr = capture(() => store.writeSlotOps(h, [objOp]));
  assert.ok(objErr instanceof TypeError, `object getter op must be TypeError, got ${objErr.constructor.name}`);
  assert.match(objErr.message, /writeSlotOps\[0\]: op must be an array or object/);
  assert.equal(store.readField(h, 'a'), 1.5);

  // Revoked-proxy ops container rejects with a contract error.
  const revokedOps = revokedProxy();
  const revErr = capture(() => store.writeSlotOps(h, revokedOps));
  assert.ok(!revErr.message.includes('revoked'), `host text must not leak: ${revErr.message}`);
  assert.equal(store.readField(h, 'a'), 1.5);

  // Bad value in second op: established RangeError, first op not applied.
  assert.throws(
    () => store.writeSlotOps(h, [[SET_F32, fa.offset, 8.5], [SET_U32, fc.offset, -5]]),
    /expected u32 integer/,
  );
  assert.equal(store.readField(h, 'a'), 1.5);
  assert.equal(store.readField(h, 'c'), 7);
  assert.deepEqual(store.getDirty(h).dirtyRanges, []);

  // f32 overflow rejects RangeError (validateFieldValue contract kept).
  assert.throws(() => store.writeSlotOps(h, [[SET_F32, fa.offset, 1e40]]), /overflows float32/);
  assert.throws(() => store.writeField(h, 'a', Number.MAX_VALUE), /overflows float32/);
  assert.equal(store.readField(h, 'a'), 1.5);
});

test('applyCompiledBatches: hostile batch accessors reject with the invalid-batch contract and preserve state', () => {
  const { store } = makeStore();
  const h = store.mountInstance('inv.basic');
  const template = store.getTemplate(h);
  store.writeField(h, 'c', 11);
  const beforeDirty = store.getDirty(h);

  const regionGetter = {
    get region() { throw new Error(LEAK); },
    viewKey: 'f32',
    poolByteOffset: template.regions.f32.base,
    ops: [[SET_F32, 0, 2.5]],
    writeCount: 1,
  };
  const err = capture(() => store.applyCompiledBatches(h, [
    { region: 'f32', viewKey: 'f32', poolByteOffset: template.regions.f32.base, ops: [[SET_F32, 0, 3.25]], writeCount: 1 },
    regionGetter,
  ]));
  assert.ok(err instanceof TypeError, `hostile batch must be TypeError, got ${err.constructor.name}: ${err.message}`);
  assert.match(err.message, /applyCompiledBatches: invalid batch at index 1/);
  assert.ok(!err.message.includes(LEAK), err.message);
  assert.equal(store.readField(h, 'a'), 1.5);
  assert.equal(store.readField(h, 'c'), 11);
  assert.deepEqual(store.getDirty(h), beforeDirty);

  // Null-prototype batch objects reject as invalid, never crash.
  assert.throws(() => store.applyCompiledBatches(h, [Object.create(null)]), /invalid batch at index 0/);
  assert.deepEqual(store.getDirty(h), beforeDirty);
});

test('constructor and store helpers snapshot capabilities exactly once', () => {
  // Registry objects whose get accessor throws reject with the registry contract.
  const evilRegistry = Object.create(null, {
    get: { get() { throw new Error(LEAK); } },
  });
  const ctorErr = capture(() => new InstanceStore(evilRegistry));
  assert.ok(ctorErr instanceof TypeError);
  assert.match(ctorErr.message, /a template registry with get\(templateId\) is required/);
  assert.ok(!ctorErr.message.includes(LEAK));

  const { store } = makeStore();
  const h = store.mountInstance('inv.basic');
  const evilStore = {};
  Object.defineProperty(evilStore, 'mountInstance', {
    configurable: true,
    get() { throw new Error(LEAK); },
  });
  assertContractTypeError(() => mountInstanceHelper(evilStore, 'inv.basic'), 'mountInstance: store is required');
  assertContractTypeError(() => unmountInstanceHelper(evilStore, h), 'unmountInstance: store is required');
  assertContractTypeError(() => getInstanceViewHelper(null, h), 'getInstanceView: store is required');
  assertContractTypeError(() => getInstanceViewHelper(evilStore, h), 'getInstanceView: store is required');

  // Flip-flop accessor: capability read once, bound call still works.
  let reads = 0;
  const flipStore = {
    get mountInstance() {
      reads += 1;
      if (reads === 1) return store.mountInstance.bind(store);
      throw new Error(LEAK);
    },
  };
  const hh = mountInstanceHelper(flipStore, 'inv.basic');
  assert.ok(hh);
  assert.equal(reads, 1);
});

test('registry get failures through mountInstance keep registry contract errors only', () => {
  const { store } = makeStore();
  // Established registry contracts pass through unchanged.
  assert.throws(() => store.mountInstance(123), /^TypeError: template registry: templateId must be a non-empty string/);
  assert.throws(() => store.mountInstance('missing.template'), /unknown template 'missing.template'/);
  assert.equal(store.mountedCount, 0);
  // A registry whose get throws a foreign error is remapped to the
  // templateId contract instead of leaking the foreign text.
  const foreignRegistry = {
    get() { throw new Error(LEAK); },
  };
  const foreignStore = new InstanceStore(foreignRegistry);
  const err = capture(() => foreignStore.mountInstance('inv.basic'));
  assert.ok(err instanceof TypeError, `foreign registry error must remap to TypeError, got ${err.constructor.name}`);
  assert.match(err.message, /template registry: templateId must be a non-empty string/);
  assert.ok(!err.message.includes(LEAK));
  assert.equal(foreignStore.mountedCount, 0);
});

test('valid flows stay intact: live views, visibility writes, and batch coordinates', () => {
  const { store } = makeStore();
  const h = store.mountInstance('inv.basic', { a: 2.25 });
  const template = store.getTemplate(h);
  // getInstanceView returns the live typed-array views (established contract).
  const view = store.getInstanceView(h);
  view.f32[template.fieldMap.get('a').index] = 123;
  assert.equal(store.readField(h, 'a'), 123);
  store.takeDirty(h);
  // SET_VISIBLE fast path still applies through writeSlotOps.
  const res = store.writeSlotOps(h, [[SET_VISIBLE, template.fieldMap.get('visibleFlag').offset, 0]]);
  assert.equal(res.writes, 1);
  assert.equal(store.readField(h, 'visibleFlag'), 0);
  // applyCompiledBatches coordinate contracts keep their pinned messages.
  assert.throws(
    () => store.applyCompiledBatches(h, [{
      region: 'u16', viewKey: 'u16', poolByteOffset: 0,
      ops: [[SET_VISIBLE, template.fieldMap.get('visibleFlag').offset, 1]], writeCount: 1,
    }]),
    { name: 'RangeError', message: /poolByteOffset/ },
  );
  assert.throws(
    () => store.applyCompiledBatches(h, [{
      region: 'f32', viewKey: 'u32', poolByteOffset: template.regions.f32.base,
      ops: [[SET_U32, 0, 99]], writeCount: 1,
    }]),
    { name: 'Error', message: /viewKey/ },
  );
});

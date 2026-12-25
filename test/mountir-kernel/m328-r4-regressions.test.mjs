// M328-R4 (review round 3): descriptor-boundary parity for the lazy
// lastInputTrajectory accessor.
//
// 1) P2-1: a caller-defined NON-CONFIGURABLE data property must ride the
//    base assignment route -- writable:true mounts fine and captures into
//    the existing value slot, writable:false fails at the assignment with
//    base's exact read-only TypeError (never "Cannot redefine property").
// 2) P2-2: accessor recognition keys on the descriptor SHAPE ('value' in
//    desc || 'get' in desc || 'set' in desc), not typeof get. A caller
//    setter-only accessor (or a defineProperty({set}) merge over ours that
//    keeps our getter) reads back undefined / snapshots {} and fails the
//    mount at the first entry write with base's TypeError; our retained
//    getter/setter halves are stripped back to the base-merged shape.
//    Our OWN accessor is recognized by BOTH function identities, so a
//    merged {get: ours, set: caller} never leaks the closure capture.
// 3) Minor: a non-extensible apiState fails the install with base's
//    "Cannot add property" message; on the caller-owned route the public
//    property is re-read per entry at base's LHS point, so a trajectory
//    getter interleaves with slot reads exactly like base.
//
// Assertions avoid pinning descriptor kind (data vs accessor) so the same
// file passes on the pre-M328 base tree (data property) as an equivalence
// oracle; only thrown messages, read/snapshot values and call counts are
// pinned. Pure Node, fake headless renderer only -- no browser is launched.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import {
  createFullSceneBundle,
  buildDeckShellInstances,
} from '../../prototypes/mountir/presets.mjs';

function makePrototypePage() {
  return createMountIRPageApi({ kernelMode: 'prototype' });
}

function mountShell(page) {
  return page.mountIR(createFullSceneBundle(), buildDeckShellInstances());
}

test('M328-R4 P2-1: pre-mount non-configurable writable data property mounts and captures in place', () => {
  const page = makePrototypePage();
  const custom = { custom: 1 };
  Object.defineProperty(page.state, 'lastInputTrajectory', {
    value: custom, writable: true, enumerable: true, configurable: false,
  });
  const res = mountShell(page);
  assert.equal(res.ok, true);
  // Base assigns a fresh {} into the existing slot; the new trajectory is
  // the value (raw + snapshot), never the caller's custom object or a throw.
  assert.deepEqual(Object.keys(page.state.lastInputTrajectory), ['shell']);
  assert.equal(page.state.lastInputTrajectory.shell.logicalValues.capacity, '8/8');
  assert.deepEqual(Object.keys(page.getIndependentTrajectorySnapshot()), ['shell']);
  assert.deepEqual(Object.getOwnPropertyDescriptor(page.state, 'lastInputTrajectory').configurable, false);
});

test('M328-R4 P2-1: delete + define non-configurable writable data property, then remount (base parity)', () => {
  const page = makePrototypePage();
  mountShell(page);
  assert.equal(delete page.state.lastInputTrajectory, true);
  Object.defineProperty(page.state, 'lastInputTrajectory', {
    value: { custom: 1 }, writable: true, enumerable: true, configurable: false,
  });
  const res = mountShell(page);
  assert.equal(res.ok, true);
  assert.deepEqual(Object.keys(page.state.lastInputTrajectory), ['shell']);
  assert.deepEqual(Object.keys(page.getIndependentTrajectorySnapshot()), ['shell']);
});

test('M328-R4 P2-1: non-configurable read-only data property fails with base read-only TypeError', () => {
  const page = makePrototypePage();
  Object.defineProperty(page.state, 'lastInputTrajectory', {
    value: { custom: 1 }, writable: false, enumerable: true, configurable: false,
  });
  assert.throws(
    () => mountShell(page),
    (err) => err instanceof TypeError
      && /Cannot assign to read only property 'lastInputTrajectory'/.test(err.message),
  );
  // The caller's value survives the failed mount untouched. Snapshot copies
  // each entry's placement/logicalValues spreads like base, so a raw
  // `{custom: 1}` entry snapshots as empty placement/logicalValues.
  assert.deepEqual(page.state.lastInputTrajectory, { custom: 1 });
  assert.deepEqual(page.getIndependentTrajectorySnapshot(), { custom: { placement: {}, logicalValues: {} } });
});

test('M328-R4 P2-2A: defineProperty({set}) merged over our accessor restores base merged shape on remount', () => {
  const page = makePrototypePage();
  mountShell(page);
  let setCalls = 0;
  let setArg = 'unset';
  Object.defineProperty(page.state, 'lastInputTrajectory', {
    set(v) { setCalls += 1; setArg = v; },
  });
  // Base data property merged to {get: undefined, set: caller}: the read is
  // undefined and the snapshot is {} -- never the previous mount's shell
  // capture leaking through a retained getter.
  assert.equal(page.state.lastInputTrajectory, undefined);
  assert.deepEqual(page.getIndependentTrajectorySnapshot(), {});
  // Remount: base calls the setter once with {}, then the first entry write
  // reads undefined and throws.
  assert.throws(
    () => mountShell(page),
    (err) => err instanceof TypeError
      && /Cannot set properties of undefined \(setting 'shell'\)/.test(err.message),
  );
  assert.equal(setCalls, 1, 'caller setter called once with the fresh {}');
  assert.deepEqual(setArg, {});
  assert.equal(page.state.lastInputTrajectory, undefined);
  assert.deepEqual(page.getIndependentTrajectorySnapshot(), {});
});

test('M328-R4 P2-2B: pre-mount setter-only accessor (configurable) goes through assignment, then entry write throws', () => {
  const page = makePrototypePage();
  let setCalls = 0;
  Object.defineProperty(page.state, 'lastInputTrajectory', {
    configurable: true, enumerable: true,
    set(v) { setCalls += 1; },
  });
  assert.throws(
    () => mountShell(page),
    (err) => err instanceof TypeError
      && /Cannot set properties of undefined \(setting 'shell'\)/.test(err.message),
  );
  assert.equal(setCalls, 1);
  assert.equal(page.state.lastInputTrajectory, undefined);
  assert.deepEqual(page.getIndependentTrajectorySnapshot(), {});
});

test('M328-R4 P2-2B: pre-mount setter-only accessor setter throw propagates (never installed over)', () => {
  const page = makePrototypePage();
  Object.defineProperty(page.state, 'lastInputTrajectory', {
    configurable: true, enumerable: true,
    set(v) { throw new Error('setter boom'); },
  });
  assert.throws(() => mountShell(page), /setter boom/);
});

test('M328-R4 P2-2B: pre-mount defineProperty({set}) on a data property (setter-only merge) throws at first entry', () => {
  const page = makePrototypePage();
  page.state.lastInputTrajectory = { custom: 1 };
  Object.defineProperty(page.state, 'lastInputTrajectory', { set(v) { } });
  assert.equal(page.state.lastInputTrajectory, undefined);
  assert.deepEqual(page.getIndependentTrajectorySnapshot(), {});
  assert.throws(
    () => mountShell(page),
    (err) => err instanceof TypeError
      && /Cannot set properties of undefined \(setting 'shell'\)/.test(err.message),
  );
});

test('M328-R4 P2-2B: pre-mount getter returning undefined + setter throws base TypeError at first entry', () => {
  const page = makePrototypePage();
  Object.defineProperty(page.state, 'lastInputTrajectory', {
    configurable: true, enumerable: true,
    get() { return undefined; },
    set(v) { },
  });
  assert.throws(
    () => mountShell(page),
    (err) => err instanceof TypeError
      && /Cannot set properties of undefined \(setting 'shell'\)/.test(err.message),
  );
  assert.deepEqual(page.getIndependentTrajectorySnapshot(), {});
});

test('M328-R4 minor: preventExtensions pre-mount fails with base "Cannot add property" TypeError', () => {
  const page = makePrototypePage();
  Object.preventExtensions(page.state);
  assert.throws(
    () => mountShell(page),
    (err) => err instanceof TypeError
      && /Cannot add property lastInputTrajectory, object is not extensible/.test(err.message),
  );
});

test('M328-R4 minor: caller get/set accessor interleaves trajectory getter with placement reads like base', () => {
  // Base per entry: slot VALUES are captured into defaultVals, then the
  // assignment `trajectory[key] = {placement: {...}}` evaluates its LHS
  // (trajectory getter) BEFORE the RHS placement reads (item.x). The
  // pre-R4 head read x before firing the trajectory getter at write time.
  const page = makePrototypePage();
  mountShell(page);
  const order = [];
  let stored = null;
  Object.defineProperty(page.state, 'lastInputTrajectory', {
    configurable: true, enumerable: true,
    get() { order.push('trajGet'); return stored; },
    set(v) { order.push('trajSet'); stored = v; },
  });
  const item = {
    template: 'cardTile', key: 'timed',
    get x() { order.push('xGet'); return 1; },
    y: 2,
    slots: {
      get level() { order.push('slotGet'); return '9'; },
      progress: 0.1, selected: true,
    },
  };
  page.mountIR(createFullSceneBundle(), [item]);
  // Draw-plan mount reads x twice + level once; the tail re-reads level,
  // assigns {} through the setter, then per entry: trajectory getter
  // (LHS) BEFORE the placement x read -- base order exactly.
  assert.deepEqual(order, ['xGet', 'xGet', 'slotGet', 'trajSet', 'slotGet', 'trajGet', 'xGet', 'xGet']);
  assert.deepEqual(Object.keys(stored), ['timed']);
  assert.equal(stored.timed.logicalValues.level, '9');
});

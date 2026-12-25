// M328-R5 (review round 4): a caller defineProperty({get}) merged over our
// lastInputTrajectory accessor keeps OUR setter ({get: caller, set: ours}).
// Base's data property merges to {get: caller, set: undefined}, so writes
// must throw base's only-a-getter TypeError -- not silently cache (the
// configurable:true direct-write case) and not mount successfully writing
// shell entries into the getter's returned object (the configurable:false
// remount case). Our setter self-disarms unless the getter half is still
// trajectoryGetter, the mirror of the getter disarming in
// readLastInputTrajectory. The strip also preserves the merged enumerable
// flag instead of forcing true.
//
// Assertions pin thrown messages, read/snapshot values, getter call counts
// and enumerable flags only -- never descriptor kind -- so the same file
// passes on the pre-M328 base tree (data property) as an equivalence
// oracle. Pure Node, fake headless renderer only -- no browser is launched.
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

const ONLY_GETTER = /Cannot set property lastInputTrajectory of #<Object> which has only a getter/;

test('M328-R5 (a): after DPP({get}) merge, direct write throws base only-a-getter TypeError', () => {
  const page = makePrototypePage();
  mountShell(page);
  Object.defineProperty(page.state, 'lastInputTrajectory', {
    get() { return { custom: 1 }; },
  });
  assert.throws(
    () => { page.state.lastInputTrajectory = { abc: 1 }; },
    (err) => err instanceof TypeError && ONLY_GETTER.test(err.message),
  );
  // The merged getter still serves reads; no write leaked anywhere.
  assert.deepEqual(page.state.lastInputTrajectory, { custom: 1 });
});

test('M328-R5 (b): DPP({get()->obj, configurable:false}) remount throws only-a-getter, getter never runs, obj untouched', () => {
  const page = makePrototypePage();
  mountShell(page);
  const target = { custom: 1 };
  let getCalls = 0;
  Object.defineProperty(page.state, 'lastInputTrajectory', {
    configurable: false,
    get() { getCalls += 1; return target; },
  });
  assert.throws(
    () => mountShell(page),
    (err) => err instanceof TypeError && ONLY_GETTER.test(err.message),
  );
  // Base throws at the `= {}` assignment before any capture: the caller
  // getter never runs and no shell entry is written into its object.
  assert.equal(getCalls, 0);
  assert.deepEqual(target, { custom: 1 });
});

test('M328-R5 (c): DPP({get: undefined, configurable:false}) remount throws only-a-getter TypeError', () => {
  const page = makePrototypePage();
  mountShell(page);
  Object.defineProperty(page.state, 'lastInputTrajectory', {
    get: undefined, configurable: false,
  });
  assert.throws(
    () => mountShell(page),
    (err) => err instanceof TypeError && ONLY_GETTER.test(err.message),
  );
});

test('M328-R5: DPP({get, enumerable:false}) merge keeps enumerable:false through remount strip + throw', () => {
  const page = makePrototypePage();
  mountShell(page);
  let getCalls = 0;
  Object.defineProperty(page.state, 'lastInputTrajectory', {
    enumerable: false,
    get() { getCalls += 1; return { custom: 1 }; },
  });
  assert.equal(Object.keys(page.state).includes('lastInputTrajectory'), false);
  // Remount strips our retained setter (keeping enumerable:false) and the
  // assignment throws base's only-a-getter TypeError before any capture.
  assert.throws(
    () => mountShell(page),
    (err) => err instanceof TypeError && ONLY_GETTER.test(err.message),
  );
  assert.equal(getCalls, 0);
  assert.equal(Object.keys(page.state).includes('lastInputTrajectory'), false);
  const desc = Object.getOwnPropertyDescriptor(page.state, 'lastInputTrajectory');
  assert.equal(desc.enumerable, false);
});

test('M328-R5: DPP({set, enumerable:false}) merge keeps enumerable:false through remount strip', () => {
  const page = makePrototypePage();
  mountShell(page);
  let setCalls = 0;
  Object.defineProperty(page.state, 'lastInputTrajectory', {
    enumerable: false,
    set(v) { setCalls += 1; },
  });
  assert.equal(Object.keys(page.state).includes('lastInputTrajectory'), false);
  // Remount restores {get: undefined, set: caller} (enumerable preserved),
  // then the first entry write into the undefined read throws like base.
  assert.throws(
    () => mountShell(page),
    (err) => err instanceof TypeError
      && /Cannot set properties of undefined \(setting 'shell'\)/.test(err.message),
  );
  assert.equal(setCalls, 1);
  assert.equal(Object.keys(page.state).includes('lastInputTrajectory'), false);
  const desc = Object.getOwnPropertyDescriptor(page.state, 'lastInputTrajectory');
  assert.equal(desc.enumerable, false);
});

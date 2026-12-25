// M328-R3 (review round 2): the two residual P2 contract deviations.
//
// 1) Candidate-key scan partial writes: captureInputTrajectory used to
//    pre-index ALL instances into a Map before pushing any entry, so a
//    candidate-key getter (`key` / `template`) throwing on a LATER instance
//    wiped the earlier components' entries to {} -- the old eager base loop
//    had already written them. The scan now advances lazily inside the
//    capture loop (instance cursor + first-seen memo, first-match-wins).
//
// 2) Trajectory accessor identity: snapshot/reinstall checks keyed on
//    hasOwnProperty / `typeof get === 'function'`, so a caller who replaced
//    the own property (delete+reassign data, defineProperty data, or a
//    custom accessor) kept getting the old closure capture from snapshot,
//    and a getter-only custom accessor wrongly skipped the mount-time
//    assignment that base fails with TypeError. Our accessor is now
//    recognized by getter-function identity; everything else reads/writes
//    through the public property exactly like base's data property.
//
// Pure Node, fake headless renderer only -- no browser is launched.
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

const CUSTOM_TRAJ = {
  custom: {
    placement: { key: 'custom', x: 9, y: 8, offsetX: 1, offsetY: 2 },
    logicalValues: { level: 'CUSTOM' },
  },
};

test('M328-R3 P2-1: template getter throwing on its 2nd read during candidate scan keeps the first entry', () => {
  // Instances: [普通 cardTile key 'a1', key 缺失且 `get template()` 第 2 次读抛错的 cardTile].
  // Draw-plan mount reads template once; the tail candidate scan reads it
  // again. Base keeps {a1:...}; the pre-R3 full pre-index gave {}.
  const page = makePrototypePage();
  let templateReads = 0;
  const bad = {
    get template() {
      templateReads += 1;
      if (templateReads >= 2) throw new Error('template boom');
      return 'cardTile';
    },
    key: undefined, x: 3, y: 4, slots: { level: '7', progress: 0.5, selected: false },
  };
  const good = {
    template: 'cardTile', key: 'a1', x: 1, y: 2,
    slots: { level: '11', progress: 0.1, selected: true },
  };
  assert.throws(() => page.mountIR(createFullSceneBundle(), [good, bad]), /template boom/);
  const raw = page.state.lastInputTrajectory;
  assert.deepEqual(Object.keys(raw), ['a1'], 'first entry survives the later candidate-key throw');
  assert.deepEqual(raw.a1.placement, { key: 'a1', x: 1, y: 2, offsetX: 0, offsetY: 0 });
  assert.equal(raw.a1.logicalValues.level, '11');
  const snap = page.getIndependentTrajectorySnapshot();
  assert.deepEqual(Object.keys(snap), ['a1']);
  assert.deepEqual(snap.a1, raw.a1);
  assert.notEqual(snap.a1, raw.a1, 'snapshot is a copy');
});

test('M328-R3 P2-1: key getter throwing on its 4th read during candidate scan keeps the first entry', () => {
  // 第 2 项 `get key()` 第 4 次读抛错 (mount reads it a few times before the
  // tail scan reaches it).
  const page = makePrototypePage();
  let keyReads = 0;
  const bad = {
    template: 'cardTile',
    get key() {
      keyReads += 1;
      if (keyReads >= 4) throw new Error('key boom');
      return 'bad2';
    },
    x: 5, y: 6, slots: { level: '3', progress: 0.2, selected: true },
  };
  const good = {
    template: 'cardTile', key: 'a1', x: 1, y: 2,
    slots: { level: '11', progress: 0.1, selected: true },
  };
  assert.throws(() => page.mountIR(createFullSceneBundle(), [good, bad]), /key boom/);
  const raw = page.state.lastInputTrajectory;
  assert.deepEqual(Object.keys(raw), ['a1']);
  assert.equal(raw.a1.logicalValues.level, '11');
  assert.deepEqual(Object.keys(page.getIndependentTrajectorySnapshot()), ['a1']);
});

test('M328-R3 P2-2: delete + reassign a data property -> snapshot reads the public property', () => {
  const page = makePrototypePage();
  page.mountIR(createFullSceneBundle(), buildDeckShellInstances());
  assert.deepEqual(Object.keys(page.getIndependentTrajectorySnapshot()), ['shell']);
  assert.equal(delete page.state.lastInputTrajectory, true);
  page.state.lastInputTrajectory = CUSTOM_TRAJ;
  assert.equal(page.state.lastInputTrajectory, CUSTOM_TRAJ);
  assert.deepEqual(page.getIndependentTrajectorySnapshot(), CUSTOM_TRAJ);
});

test('M328-R3 P2-2: Object.defineProperty data overwrite -> snapshot reads the public property', () => {
  const page = makePrototypePage();
  page.mountIR(createFullSceneBundle(), buildDeckShellInstances());
  Object.defineProperty(page.state, 'lastInputTrajectory', {
    value: CUSTOM_TRAJ, writable: true, enumerable: true, configurable: true,
  });
  assert.equal(page.state.lastInputTrajectory, CUSTOM_TRAJ);
  assert.deepEqual(page.getIndependentTrajectorySnapshot(), CUSTOM_TRAJ);
});

test('M328-R3 P2-2: caller custom get/set accessor is honored on reads, snapshot and remount', () => {
  const page = makePrototypePage();
  page.mountIR(createFullSceneBundle(), buildDeckShellInstances());
  let stored = CUSTOM_TRAJ;
  Object.defineProperty(page.state, 'lastInputTrajectory', {
    configurable: true,
    enumerable: true,
    get() { return stored; },
    set(v) { stored = v; },
  });
  assert.equal(page.state.lastInputTrajectory, CUSTOM_TRAJ);
  assert.deepEqual(page.getIndependentTrajectorySnapshot(), CUSTOM_TRAJ);
  // Remount: base assigns {} then writes entries through the caller's
  // setter/getter. The fresh mount's trajectory must land in `stored`.
  page.mountIR(createFullSceneBundle(), buildDeckShellInstances());
  assert.deepEqual(Object.keys(stored), ['shell']);
  assert.equal(page.state.lastInputTrajectory, stored);
  assert.deepEqual(Object.keys(page.getIndependentTrajectorySnapshot()), ['shell']);
  assert.equal(page.getIndependentTrajectorySnapshot().shell.logicalValues.capacity, '8/8');
});

test('M328-R3 P2-2: caller getter-only accessor makes remount throw TypeError (base assignment parity)', () => {
  const page = makePrototypePage();
  page.mountIR(createFullSceneBundle(), buildDeckShellInstances());
  Object.defineProperty(page.state, 'lastInputTrajectory', {
    configurable: true,
    enumerable: true,
    get() { return CUSTOM_TRAJ; },
  });
  // base: `apiState.lastInputTrajectory = {}` on a getter-only accessor
  // throws TypeError in strict mode (ES modules are strict).
  assert.throws(
    () => page.mountIR(createFullSceneBundle(), buildDeckShellInstances()),
    (err) => err instanceof TypeError && /only a getter|Cannot set property/.test(err.message),
  );
  // After the failed remount the caller's accessor still serves reads.
  assert.deepEqual(page.getIndependentTrajectorySnapshot(), CUSTOM_TRAJ);
});

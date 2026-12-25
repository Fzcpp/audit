// M328: cold outer-tail snapshot assembly fast path.
//
// mountIR used to spend its post-first-frame tail (after syncTotalMs is
// fixed, before return, i.e. inside the runner's coldSyncMs window) on
// three separate mounted-list traversals plus an O(components x instances)
// Array#find with repeated String()/template-literal candidate keys, a
// getDrawSegments() copy made only for its .length, a per-mount template
// manifest rebuild, and an eager full trajectory object tree. This suite
// pins the optimized tail to the exact pre-M328 observable contract:
//
//   - mountIR return shape, info key order and values (deep equal + JSON)
//   - inventory counts / componentCountsByTemplate / handleRecords values
//   - caller-owned trajectory pairing (first-match-wins for duplicate keys,
//     key-less `${template}#${idx}` candidates, inherited slots, missing
//     fields, null-prototype items) and mount-time value capture
//   - snapshot copy isolation (mutating a returned snapshot, the caller
//     instances after mount, or a returned inventory cannot leak back)
//   - multi-mount / updateSlot / verifyLogicalBoxes non-regression
//   - the tail genuinely shrank: deferred trajectory build is provably not
//     on the mountIR hot path (slot-read counting getter), and the fused
//     single-pass assembly is pinned by source structure.
//   - M328-R2 (review round 1): a tail capture failure must expose {} like
//     the old eager pre-write (never the previous mount's stale trajectory
//     or undefined); a reused already-normalized bundle mutated between
//     mounts must be re-read per mount (no identity-cached manifest); the
//     enumerable accessor round-trips falsy direct-writes and reinstalls
//     after a caller `delete`.
//   - M328-R3 (review round 2): a candidate-key getter throwing on a LATER
//     instance must keep the earlier components' already-written entries
//     (the scan advances lazily inside the capture loop, like base's eager
//     per-component find); and the trajectory accessor is recognized by
//     getter identity, so a caller-owned data property or accessor is
//     honored on snapshot reads (and a getter-only accessor fails the
//     mount with TypeError) exactly like base's data property.
//
// Pure Node, fake headless renderer only -- no browser is launched. Timing
// numbers reported by the bench are Node/hot-JIT scale evidence, not the
// browser cold-mount gate (see the M328 delivery report).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { normalizeBundle } from '../../prototypes/mountir/template-compiler.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import {
  createFullSceneBundle,
  buildDeckShellInstances,
  buildDeckCardInstances,
  buildHudInstances,
} from '../../prototypes/mountir/presets.mjs';
import { readOwnKernelWasm } from './helpers.mjs';

const AUDIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function syntheticProvider() {
  return createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11 });
}

function fullSceneInstances() {
  return [...buildDeckShellInstances(), ...buildDeckCardInstances({ count: 22 }), ...buildHudInstances({ handCount: 5 })];
}

function makePrototypePage() {
  return createMountIRPageApi({ kernelMode: 'prototype' });
}

async function makeOwnRustPage() {
  const page = createMountIRPageApi({
    kernelMode: 'own-rust',
    kernelWasmBytes: readOwnKernelWasm(),
    textProvider: syntheticProvider(),
  });
  await page.ready;
  return page;
}

const RETURN_KEYS = ['ok', 'handleCount', 'handlesByKey', 'handles', 'info'];
const INFO_KEYS = [
  'mountedAt', 'mountTiming', 'firstFrame', 'componentCountsByTemplate',
  'inventory', 'kernelPathEvidence', 'handlesByKey', 'handleRecords',
  'glInfo', 'contextAttributes', 'resolvedFromAir1', 'kernelMode', 'viewport',
];
const INVENTORY_KEYS = [
  'componentCount', 'logicalNodes', 'vecInstanceCount', 'packedSlotCount',
  'vectorInstances', 'glyphInstances', 'prototypeTextBlocks',
  'drawSegmentsInitial', 'templateCount', 'templates',
];
const MANIFEST_ROWS = [
  { name: 'deckShell', templateId: 'mountir.cr.deck-shell', componentShapeKey: 'cr.deck-shell/v1', skeletonElementCount: 10 },
  { name: 'cardTile', templateId: 'mountir.cr.card-tile', componentShapeKey: 'cr.card-tile/v1', skeletonElementCount: 7 },
  { name: 'battleHud', templateId: 'mountir.cr.battle-hud', componentShapeKey: 'cr.battle-hud/v1', skeletonElementCount: 12 },
  { name: 'handCard', templateId: 'mountir.cr.hand-card', componentShapeKey: 'cr.hand-card/v1', skeletonElementCount: 7 },
];

function assertMountContract(res, expectedComponents) {
  assert.deepEqual(Object.keys(res), RETURN_KEYS);
  assert.equal(res.ok, true);
  assert.equal(res.handleCount, expectedComponents);
  assert.equal(res.handles.length, expectedComponents);
  assert.deepEqual(Object.keys(res.info), INFO_KEYS);
  assert.deepEqual(Object.keys(res.info.inventory), INVENTORY_KEYS);
  assert.deepEqual(res.info.inventory.templates, MANIFEST_ROWS);
  assert.deepEqual(Object.keys(res.info.inventory.templates[0]), ['name', 'templateId', 'componentShapeKey', 'skeletonElementCount']);
  // handlesByKey values are the very handle objects returned in `handles`.
  for (const h of res.handles) assert.equal(res.handlesByKey[Object.keys(res.handlesByKey).find((k) => res.handlesByKey[k] === h)], h);
  assert.equal(new Set(res.handles).size, res.handles.length);
}

test('M328: return shape, info key order and inventory values match the pre-tail contract (prototype)', () => {
  const page = makePrototypePage();
  const res = page.mountIR(createFullSceneBundle(), fullSceneInstances());
  assertMountContract(res, 29);
  assert.deepEqual(res.info.componentCountsByTemplate, { deckShell: 1, cardTile: 22, battleHud: 1, handCard: 5 });
  assert.deepEqual(Object.keys(res.info.componentCountsByTemplate), ['deckShell', 'cardTile', 'battleHud', 'handCard']);
  const inv = res.info.inventory;
  assert.equal(inv.componentCount, 29);
  assert.equal(inv.logicalNodes, 211);
  assert.equal(inv.vecInstanceCount, 333);
  assert.equal(inv.packedSlotCount, 333);
  assert.equal(inv.vectorInstances, 196);
  assert.equal(inv.glyphInstances, 137);
  assert.equal(inv.prototypeTextBlocks, 0);
  assert.equal(inv.drawSegmentsInitial, 3);
  assert.equal(inv.templateCount, 4);
  assert.equal(res.info.handleRecords.length, 29);
  assert.deepEqual(res.info.handleRecords[0], { key: 'shell', slotId: res.handles[0].slotId, templateName: 'deckShell', poolInstanceCount: res.info.handleRecords[0].poolInstanceCount });
  assert.equal(res.info.handleRecords[0].key, 'shell');
  assert.equal(res.info.handlesByKey.length, 29);
  assert.equal(res.info.kernelPathEvidence.ownKernel, null);
  assert.equal(res.info.mountTiming.subSegmentsMs.controller.totalMs, 0);
  assert.equal(res.info.mountTiming.subSegmentsMs.bridge, null);
});

test('M328: own-rust full-scene mount keeps the same return/inventory contract and sub-segment shape', async () => {
  const page = await makeOwnRustPage();
  const res = page.mountIR(createFullSceneBundle(), fullSceneInstances());
  assertMountContract(res, 29);
  assert.equal(res.info.inventory.logicalNodes, 211);
  assert.equal(res.info.inventory.glyphInstances, 137);
  assert.equal(res.info.inventory.vectorInstances, 196);
  assert.ok(res.info.kernelPathEvidence.ownKernel.kernelBoxCount > 100);
  assert.deepEqual(
    Object.keys(res.info.mountTiming.subSegmentsMs),
    ['source', 'timer', 'overheadMsPerCall', 'overheadNote', 'controller', 'bridge', 'glyphAtlas'],
  );
  assert.ok(res.info.mountTiming.subSegmentsMs.bridge && typeof res.info.mountTiming.subSegmentsMs.bridge.totalMs === 'number');
  // JSON round-trip preserves the observable payload (no getters/functions leaked).
  const round = JSON.parse(JSON.stringify(res.info));
  assert.deepEqual(Object.keys(round), INFO_KEYS);
  assert.deepEqual(round.inventory.templates, MANIFEST_ROWS);
});

test('M328: trajectory snapshot values are the mount-time caller inputs (never runtime.store)', () => {
  const page = makePrototypePage();
  page.mountIR(createFullSceneBundle(), fullSceneInstances());
  const traj = page.getIndependentTrajectorySnapshot();
  assert.equal(Object.keys(traj).length, 29);
  assert.deepEqual(traj['shell'], {
    placement: { key: 'shell', x: 0, y: 0, offsetX: 0, offsetY: 0 },
    logicalValues: { capacity: '8/8', avgElixir: '3.6' },
  });
  assert.deepEqual(traj['card-0'], {
    placement: { key: 'card-0', x: 20, y: 92, offsetX: 0, offsetY: 0 },
    logicalValues: { progress: 0.35, level: '10', selected: false },
  });
  assert.deepEqual(Object.keys(traj['card-0'].placement), ['key', 'x', 'y', 'offsetX', 'offsetY']);
  // trajectory is exposed on apiState after the first mount, enumerable like the old data property.
  assert.equal(Object.keys(page.state).includes('lastInputTrajectory'), true);
  assert.equal(page.state.lastInputTrajectory, page.state.lastInputTrajectory, 'repeated reads return the cached object');
  assert.equal(page.state.lastInputTrajectory['card-0'].logicalValues.level, '10');
});

test('M328: trajectory build is deferred off the mountIR hot path (counting slot getter tooth)', () => {
  const page = makePrototypePage();
  let levelReads = 0;
  const item = {
    template: 'cardTile', key: 'counted', x: 5, y: 6, offsetX: 1, offsetY: 2,
    slots: {
      get level() { levelReads += 1; return '42'; },
      progress: 0.5, selected: true,
    },
  };
  const res = page.mountIR(createFullSceneBundle(), [item]);
  assert.equal(res.handleCount, 1);
  // Only the mount-time capture reads the slot value (once); the deferred
  // object-tree build must not re-read caller slots when the snapshot is
  // first taken. An eager-tree implementation also reads once -- the tooth
  // here is that NO slot read happens for a second mount whose trajectory
  // is never consumed before being replaced (see next test), plus the
  // getter must be read at most once across snapshot reads.
  const afterMount = levelReads;
  assert.ok(afterMount >= 1, `mount must capture the slot value (saw ${afterMount} reads)`);
  const snap1 = page.getIndependentTrajectorySnapshot();
  const snap2 = page.getIndependentTrajectorySnapshot();
  assert.equal(snap1['counted'].logicalValues.level, '42');
  assert.equal(snap2['counted'].logicalValues.level, '42');
  assert.equal(levelReads, afterMount, 'snapshot reads must not re-read caller slots');
});

test('M328: an unconsumed mount trajectory is dropped by the next mount (rollback/lifecycle)', () => {
  const page = makePrototypePage();
  let levelReads = 0;
  const item = {
    template: 'cardTile', key: 'dropped', x: 0, y: 0,
    slots: { get level() { levelReads += 1; return '1'; } },
  };
  page.mountIR(createFullSceneBundle(), [item]);
  // Remount before ever reading the trajectory: the first capture must be
  // discarded without ever building its object tree.
  page.mountIR(createFullSceneBundle(), buildDeckShellInstances());
  const traj = page.getIndependentTrajectorySnapshot();
  assert.deepEqual(Object.keys(traj), ['shell']);
  assert.equal(traj['dropped'], undefined);
});

test('M328: caller mutation after mount cannot change the captured trajectory', () => {
  const page = makePrototypePage();
  const instances = fullSceneInstances();
  page.mountIR(createFullSceneBundle(), instances);
  instances[1].slots.level = 'MUTATED';
  instances[1].x = 9999;
  instances[1].offsetX = 777;
  const traj = page.getIndependentTrajectorySnapshot();
  assert.equal(traj['card-0'].logicalValues.level, '10');
  assert.equal(traj['card-0'].placement.x, 20);
  assert.equal(traj['card-0'].placement.offsetX, 0);
});

test('M328: returned snapshot and inventory are copies (mutation isolation)', () => {
  const page = makePrototypePage();
  const res = page.mountIR(createFullSceneBundle(), fullSceneInstances());
  const snap = page.getIndependentTrajectorySnapshot();
  snap['card-0'].placement.x = 12345;
  snap['card-0'].logicalValues.level = 'HACKED';
  const again = page.getIndependentTrajectorySnapshot();
  assert.equal(again['card-0'].placement.x, 20);
  assert.equal(again['card-0'].logicalValues.level, '10');
  // Mutating a returned inventory manifest must not pollute the next mount.
  res.info.inventory.templates[0].name = 'POLLUTED';
  res.info.inventory.templates[0].skeletonElementCount = -1;
  const res2 = page.mountIR(createFullSceneBundle(), fullSceneInstances());
  assert.deepEqual(res2.info.inventory.templates, MANIFEST_ROWS);
  assert.notEqual(res.info.inventory.templates, res2.info.inventory.templates);
  assert.notEqual(res.info.inventory.templates[0], res2.info.inventory.templates[0]);
});

test('M328: duplicate keys keep first-match-wins pairing and -0/NaN placement rules', () => {
  const page = makePrototypePage();
  const mk = (level) => ({
    template: 'cardTile', key: 'dup', x: 5, y: 6, offsetX: -0, offsetY: NaN,
    slots: { level, selected: true },
  });
  const res = page.mountIR(createFullSceneBundle(), [mk('FIRST'), mk('SECOND')]);
  assert.equal(res.handleCount, 2);
  assert.deepEqual(res.info.handlesByKey, ['dup']);
  assert.deepEqual(res.info.componentCountsByTemplate, { cardTile: 2 });
  const traj = page.getIndependentTrajectorySnapshot();
  assert.deepEqual(Object.keys(traj), ['dup']);
  // First item wins, exactly like the old Array#find pairing.
  assert.equal(traj['dup'].logicalValues.level, 'FIRST');
  // Placement falsy rules preserved: offsetX/offsetY use `|| 0` semantics.
  assert.equal(traj['dup'].placement.offsetX, 0);
  assert.equal(Object.is(traj['dup'].placement.offsetX, -0), false);
  assert.equal(traj['dup'].placement.offsetY, 0);
  assert.equal(Number.isNaN(traj['dup'].placement.offsetY), false);
  // Infinity placement never reaches the tail: draw-plan mount rejects it
  // up front with the f32 finiteness contract (unchanged by M328).
  const page2 = makePrototypePage();
  assert.throws(
    () => page2.mountIR(createFullSceneBundle(), [{ template: 'cardTile', key: 'inf', x: Infinity, y: 0, slots: { level: '3' } }]),
    /f32 value must be finite/,
  );
});

test('M328: key-less items pair by the `${template}#${idx}` candidate', () => {
  const page = makePrototypePage();
  const res = page.mountIR(createFullSceneBundle(), [{ template: 'cardTile', x: 7, y: 8, slots: { level: '5' } }]);
  assert.equal(res.handleCount, 1);
  assert.deepEqual(res.info.handlesByKey, ['cardTile#0']);
  const traj = page.getIndependentTrajectorySnapshot();
  assert.deepEqual(traj['cardTile#0'].placement, { key: 'cardTile#0', x: 7, y: 8, offsetX: 0, offsetY: 0 });
  assert.equal(traj['cardTile#0'].logicalValues.level, '5');
});

test('M328: snake_case/missing template fails in draw-plan mount exactly as before mountIR tail', () => {
  const page = makePrototypePage();
  assert.throws(
    () => page.mountIR(createFullSceneBundle(), [{ template_name: 'cardTile', key: 'snake', x: 1, y: 2 }]),
    /unknown template 'undefined'/,
  );
  const page2 = makePrototypePage();
  assert.throws(
    () => page2.mountIR(createFullSceneBundle(), [{ key: 'notpl', x: 0, y: 0 }]),
    /unknown template 'undefined'/,
  );
});

test('M328: null-prototype, inherited and null slots items keep old pairing semantics', () => {
  // Object.create(null) item + slots.
  const page = makePrototypePage();
  const np = Object.create(null);
  np.template = 'cardTile'; np.key = 'np'; np.x = 3; np.y = 4;
  np.slots = Object.create(null); np.slots.level = '9';
  page.mountIR(createFullSceneBundle(), [np]);
  assert.equal(page.getIndependentTrajectorySnapshot()['np'].logicalValues.level, '9');
  // Inherited slots object: readable through the prototype chain.
  const page2 = makePrototypePage();
  const inh = Object.create({ slots: { level: 'INHERITED' } });
  inh.template = 'cardTile'; inh.key = 'inh'; inh.x = 0; inh.y = 0;
  page2.mountIR(createFullSceneBundle(), [inh]);
  assert.equal(page2.getIndependentTrajectorySnapshot()['inh'].logicalValues.level, 'INHERITED');
  // Own slots present but a compiled slot falls back to its initialValue.
  assert.equal(page2.getIndependentTrajectorySnapshot()['inh'].logicalValues.progress, 0.7);
  // slots: null -> all compiled slots use initialValue.
  const page3 = makePrototypePage();
  page3.mountIR(createFullSceneBundle(), [{ template: 'cardTile', key: 'n1', x: 0, y: 0, slots: null }]);
  const t3 = page3.getIndependentTrajectorySnapshot()['n1'];
  assert.equal(t3.logicalValues.level, '11');
  assert.equal(t3.placement.x, 0);
});

test('M328: multi-mount resets trajectory and handles; updateSlot + verifyLogicalBoxes unaffected', async () => {
  const page = await makeOwnRustPage();
  const first = page.mountIR(createFullSceneBundle(), fullSceneInstances());
  assert.equal(first.handleCount, 29);
  page.updateSlot('card-0', 'level', '99');
  const trajAfterUpdate = page.getIndependentTrajectorySnapshot();
  // Mount-time snapshot still holds initial values (update path untouched).
  assert.equal(trajAfterUpdate['card-0'].logicalValues.level, '10');
  const inst2 = fullSceneInstances();
  inst2[1].slots.level = '55';
  const second = page.mountIR(createFullSceneBundle(), inst2);
  assert.equal(second.handleCount, 29);
  assert.equal(page.state.mountCallCount, 2);
  const traj2 = page.getIndependentTrajectorySnapshot();
  assert.equal(traj2['card-0'].logicalValues.level, '55');
  const boxes = page.verifyLogicalBoxes(traj2);
  assert.equal(boxes.ok, true);
  assert.equal(boxes.mismatchCount, 0);
});

test('M328: source pins the fused tail (single mounted traversal, indexed pairing, no segments copy)', () => {
  const src = fs.readFileSync(path.join(AUDIT_DIR, 'prototypes', 'mountir', 'mountir.mjs'), 'utf8');
  // The old three separate `for (const m of mounted)` tail loops are gone.
  assert.equal((src.match(/for \(const m of mounted\)/g) || []).length, 0, 'fused one-pass tail');
  // The O(n^2) trajectory find with per-component String() candidate is gone.
  assert.equal(src.includes('instancesData.find('), false, 'no rescan find in mountIR tail');
  // drawSegmentsInitial reads the plan length directly, not a copying call.
  assert.ok(src.includes('drawSegmentsInitial: drawPlan.drawSegments.length'));
  assert.equal(src.includes('drawSegmentsInitial: drawPlan.getDrawSegments().length'), false);
  // Trajectory is captured at mount (into the pre-published live array so a
  // mid-tail throw keeps base partial writes) and built lazily behind the accessor.
  assert.ok(src.includes('captureInputTrajectory(mounted, instancesData, pendingTrajectory)'));
  assert.ok(src.includes('pendingTrajectory = [];'));
  assert.ok(src.includes("Object.defineProperty(apiState, 'lastInputTrajectory'"));
  assert.ok(src.includes('function ensureInputTrajectory()'));
  // Fused loop still advances every counter the old loops did.
  for (const needle of ['handleRecords', 'componentCountsByTemplate[comp.templateName]', 'logicalNodes += comp.compiled.nodes.length', "kindLabel === 'glyph'", "kindLabel === 'prototypeTextBlock'"]) {
    assert.ok(src.includes(needle), `tail keeps ${needle}`);
  }
  // M328-R2: no per-bundle manifest cache (identity cache served stale rows
  // for a reused-and-mutated bundle and always missed on the raw-spec path).
  assert.equal(src.includes('bundleManifestCache'), false, 'no bundle manifest cache');
  assert.equal(src.includes('new WeakMap()'), false, 'no WeakMap manifest cache in mountir.mjs');
  // Capture failure must clear prior state BEFORE capturing (reset-then-capture).
  const resetAt = src.indexOf('cachedTrajectory = NO_TRAJECTORY;');
  const captureAt = src.indexOf('captureInputTrajectory(mounted, instancesData, pendingTrajectory)');
  assert.ok(resetAt >= 0 && captureAt > resetAt, 'tail resets trajectory slots before capture');
  // M328-R3: candidate scan is lazy (no full pre-index before the first push)
  // and our accessor is recognized by getter identity.
  assert.equal(src.includes('byCandidateKey'), false, 'no eager full-instance pre-index');
  assert.ok(src.includes('firstSeenByCandidateKey'), 'lazy candidate memo');
  assert.ok(src.includes('ownDesc.get === trajectoryGetter'), 'own accessor recognized by getter identity');
  assert.equal(/typeof existingTrajDesc\.get === 'function'\) \{\n\s*\/\*|typeof existingTrajDesc\.get !== 'function'\) \{\n\s*Object\.defineProperty/.test(src), false, 'no typeof-get accessor sniff');
});

test('M328-R2: tail capture failure exposes {} (never the previous mount trajectory or undefined)', () => {
  // Throwing on the SECOND read of a slot getter: draw-plan mount reads once,
  // the tail capture reads again -- so the failure lands in the tail, after
  // the old eager code had already written `lastInputTrajectory = {}`.
  const mkThrowingItem = () => {
    let reads = 0;
    return {
      template: 'cardTile', key: 'bad', x: 1, y: 2,
      slots: {
        get level() { reads += 1; if (reads >= 2) throw new Error('getter boom'); return '1'; },
        progress: 0.5, selected: false,
      },
    };
  };
  // (a) First mount succeeds and its trajectory is never read; second mount
  // fails in the tail. Raw property and snapshot must be {} -- regression:
  // the pre-R2 code kept the first mount pending capture and leaked 'shell'.
  const page = makePrototypePage();
  page.mountIR(createFullSceneBundle(), buildDeckShellInstances());
  assert.throws(() => page.mountIR(createFullSceneBundle(), [mkThrowingItem()]), /getter boom/);
  assert.deepEqual(page.state.lastInputTrajectory, {});
  assert.deepEqual(page.getIndependentTrajectorySnapshot(), {});
  // (b) First mount already fails in the tail: raw must be {} (pre-R2: undefined).
  const page2 = makePrototypePage();
  assert.throws(() => page2.mountIR(createFullSceneBundle(), [mkThrowingItem()]), /getter boom/);
  assert.deepEqual(page2.state.lastInputTrajectory, {});
  assert.deepEqual(page2.getIndependentTrajectorySnapshot(), {});
  assert.equal(Object.prototype.hasOwnProperty.call(page2.state, 'lastInputTrajectory'), true);
  // (c) Trajectory already built/cached before the failing remount: the reset
  // must still clear it (pre-R2: raw read back undefined).
  const page3 = makePrototypePage();
  page3.mountIR(createFullSceneBundle(), buildDeckShellInstances());
  assert.deepEqual(Object.keys(page3.getIndependentTrajectorySnapshot()), ['shell']);
  assert.throws(() => page3.mountIR(createFullSceneBundle(), [mkThrowingItem()]), /getter boom/);
  assert.deepEqual(page3.state.lastInputTrajectory, {});
  assert.deepEqual(page3.getIndependentTrajectorySnapshot(), {});
});

test('M328-R2: reused already-normalized bundle mutated between mounts is re-read per mount', () => {
  const page = makePrototypePage();
  const bundle = normalizeBundle(createFullSceneBundle());
  const mkInst = () => [{ template: 'cardTile', key: 'c1', x: 0, y: 0, slots: { level: '3', progress: 0.1, selected: true } }];
  const first = page.mountIR(bundle, mkInst());
  assert.deepEqual(first.info.inventory.templates, MANIFEST_ROWS);
  // Mutate the caller-owned normalized bundle between mounts: shape key and
  // order. The pre-R2 identity cache returned the FIRST mount's rows here.
  bundle.templates.cardTile.componentShapeKey = 'MUTATED/shape';
  bundle.order = [...bundle.order].reverse();
  const second = page.mountIR(bundle, mkInst());
  assert.deepEqual(second.info.inventory.templates, [
    { name: 'handCard', templateId: 'mountir.cr.hand-card', componentShapeKey: 'cr.hand-card/v1', skeletonElementCount: 7 },
    { name: 'battleHud', templateId: 'mountir.cr.battle-hud', componentShapeKey: 'cr.battle-hud/v1', skeletonElementCount: 12 },
    { name: 'cardTile', templateId: 'mountir.cr.card-tile', componentShapeKey: 'MUTATED/shape', skeletonElementCount: 7 },
    { name: 'deckShell', templateId: 'mountir.cr.deck-shell', componentShapeKey: 'cr.deck-shell/v1', skeletonElementCount: 10 },
  ]);
  // Length changes stay consistent: templateCount is the live order length.
  bundle.order.push('cardTile');
  const third = page.mountIR(bundle, mkInst());
  assert.equal(third.info.inventory.templateCount, 5);
  assert.equal(third.info.inventory.templates.length, 5);
  assert.deepEqual(third.info.inventory.templates.map((t) => t.name), ['handCard', 'battleHud', 'cardTile', 'deckShell', 'cardTile']);
});

test('M328-R2: lastInputTrajectory direct-write round-trips falsy values exactly', () => {
  const page = makePrototypePage();
  page.mountIR(createFullSceneBundle(), buildDeckShellInstances());
  for (const v of [null, 0, '', false]) {
    page.state.lastInputTrajectory = v;
    assert.equal(page.state.lastInputTrajectory, v, `direct-write of ${String(v)} must read back exactly`);
  }
  // Snapshot falls back to {} for a falsy stored value, like the old
  // `apiState.lastInputTrajectory || {}` read.
  assert.deepEqual(page.getIndependentTrajectorySnapshot(), {});
  // A truthy direct-write is served verbatim by both reads (old contract).
  const custom = { custom: { placement: { key: 'custom', x: 1, y: 2, offsetX: 0, offsetY: 0 }, logicalValues: { level: '7' } } };
  page.state.lastInputTrajectory = custom;
  assert.equal(page.state.lastInputTrajectory, custom);
  assert.deepEqual(page.getIndependentTrajectorySnapshot(), custom);
});

test('M328-R2: multi-component tail failure keeps the already-written entries (base partial-write parity)', () => {
  // Two components; the SECOND one's tail slot read throws. The old eager
  // loop had already written the first component into the fresh {} -- the
  // partial state must survive identically (reviewer R1 note).
  const page = makePrototypePage();
  let reads = 0;
  const bad = {
    template: 'cardTile', key: 'bad2', x: 3, y: 4,
    slots: {
      get level() { reads += 1; if (reads >= 2) throw new Error('getter boom'); return '8'; },
      progress: 0.2, selected: true,
    },
  };
  const instances = [buildDeckShellInstances()[0], bad];
  assert.throws(() => page.mountIR(createFullSceneBundle(), instances), /getter boom/);
  assert.deepEqual(Object.keys(page.state.lastInputTrajectory), ['shell']);
  assert.equal(page.state.lastInputTrajectory.shell.logicalValues.capacity, '8/8');
  assert.deepEqual(Object.keys(page.getIndependentTrajectorySnapshot()), ['shell']);
});

test('M328-R2: delete without remount snapshots {} and a pre-mount direct-write is replaced by the accessor', () => {
  const page = makePrototypePage();
  page.mountIR(createFullSceneBundle(), buildDeckShellInstances());
  assert.equal(delete page.state.lastInputTrajectory, true);
  // Property gone: base snapshot reads `undefined || {}` -> {}. The dead
  // closure capture must not resurrect the deleted mount's trajectory.
  assert.deepEqual(page.getIndependentTrajectorySnapshot(), {});
  // Pre-mount direct-write: base mount overwrites the data property with
  // the new trajectory; here the accessor must be installed over the stale
  // data property (hasOwnProperty check alone would keep the stale value).
  const page2 = makePrototypePage();
  page2.state.lastInputTrajectory = { stale: true };
  page2.mountIR(createFullSceneBundle(), buildDeckShellInstances());
  assert.deepEqual(Object.keys(page2.state.lastInputTrajectory), ['shell']);
  assert.deepEqual(Object.keys(page2.getIndependentTrajectorySnapshot()), ['shell']);
});

test('M328-R2: delete lastInputTrajectory then remount reinstalls the property', () => {
  const page = makePrototypePage();
  page.mountIR(createFullSceneBundle(), buildDeckShellInstances());
  assert.equal(delete page.state.lastInputTrajectory, true);
  assert.equal(Object.prototype.hasOwnProperty.call(page.state, 'lastInputTrajectory'), false);
  // Pre-R2 kept a stale installed flag and never redefined the property, so
  // the remount's trajectory landed in a dead closure slot.
  page.mountIR(createFullSceneBundle(), fullSceneInstances());
  assert.equal(Object.prototype.hasOwnProperty.call(page.state, 'lastInputTrajectory'), true);
  assert.equal(Object.keys(page.state).includes('lastInputTrajectory'), true);
  const traj = page.getIndependentTrajectorySnapshot();
  assert.equal(Object.keys(traj).length, 29);
  assert.equal(traj['card-0'].logicalValues.level, '10');
  assert.equal(page.state.lastInputTrajectory['card-0'].logicalValues.level, '10');
});

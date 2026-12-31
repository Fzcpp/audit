/**
 * M226 production hit-test adapter parity + fail-closed suite.
 *
 * The production packer (`src/air-input/hit1-pack.mjs`) and unified-core
 * adapter (`src/air-input/hit-core-adapter.mjs`) are exercised against the
 * M194 JS oracle (`src/air-input/hit-test.mjs`, test-only) over the existing
 * parity corpus (named scenes + deterministic random corpus), the
 * StyleRecord word110 / v2 live-record paths, and the input bridge. Negative
 * cases cover missing capability, ABI mismatch, missing exports, malformed
 * kernel output, stale scenes and the no-core bridge fail-closed path.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { buildJsScene, oracleAt } from './pack.mjs';
import { NAMED_SCENES, makeRng, randomScene } from './corpus.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  createHitCoreAdapter,
  validateHitCore,
  HitCoreAdapterError,
  HIT_CORE_ADAPTER_ERROR,
  HIT_CORE_STATUS,
} from '../../src/air-input/hit-core-adapter.mjs';
import { packHit1 } from '../../src/air-input/hit1-pack.mjs';
import { createAirInputBridge } from '../../src/air-input/bridge.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import { hitTestDocument, collectHitElementsAtPoint } from '../../src/air-input/hit-test.mjs';
import {
  DISPLAY,
  POSITION,
  STYLE_U32,
  createStyleRecord,
  writeStyleF32,
  writeStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CORE_PATH = join(HERE, '..', '..', 'crates', 'audit-core', 'dist-v2', 'audit_core.wasm');
const coreBytes = readFileSync(CORE_PATH);
const sharedCore = loadCoreWasm({ bytes: coreBytes, abi: 2 });
const sharedAdapter = createHitCoreAdapter({ core: sharedCore });

function adapterAt(scene, x, y, options = {}) {
  const single = sharedAdapter.hitTestDocument({
    doc: scene.doc, x, y, getLayoutOf: scene.getLayoutOf, styleOf: scene.styleOf, ...options,
  });
  const collected = sharedAdapter.collectHitElementsAtPoint({
    doc: scene.doc, x, y, getLayoutOf: scene.getLayoutOf, styleOf: scene.styleOf, ...options,
  });
  return {
    single: single
      ? { target: scene.nodeIndexOf.get(single.target), path: single.path.map((n) => scene.nodeIndexOf.get(n)) }
      : null,
    collect: collected.map((n) => scene.nodeIndexOf.get(n)),
  };
}

function assertParity(specNodes, probes, label) {
  const scene = buildJsScene(specNodes);
  for (const [x, y] of probes) {
    const expected = oracleAt(scene, x, y);
    const got = adapterAt(scene, x, y);
    assert.deepEqual(got, expected, `${label} @(${x},${y})`);
  }
}

test('production adapter parity: named corpus (overlap/stacking/display/pointer/clip/transform/rounded/roots)', () => {
  for (const scene of NAMED_SCENES) {
    assertParity(scene.nodes, scene.probes, scene.name);
  }
});

test('production adapter parity: deterministic random corpus (150 scenes x 16 probes)', () => {
  const rng = makeRng(0xC0FFEE);
  for (let i = 0; i < 150; i += 1) {
    const seed = 1000 + i;
    const spec = randomScene(seed);
    const probes = [];
    for (let p = 0; p < 16; p += 1) probes.push([Math.round(rng() * 240 - 20), Math.round(rng() * 240 - 20)]);
    assertParity(spec, probes, `random-${seed}`);
  }
});

test('production packer: StyleRecord v1 word110 TRANSFORM_REF marker + side tables match oracle', () => {
  function recordScene(withRef) {
    const rec = createStyleRecord();
    writeStyleU32(rec, STYLE_U32.DISPLAY, DISPLAY.BLOCK);
    writeStyleU32(rec, STYLE_U32.POSITION, POSITION.RELATIVE);
    writeStyleF32(rec, STYLE_U32.OPACITY, 1);
    writeStyleU32(rec, STYLE_U32.TRANSFORM_REF, withRef ? 1 : 0xffffffff);
    const mkEl = (tag) => ({ nodeType: 1, _tagLower: tag, tagName: tag.toUpperCase(), childNodes: [], parentNode: null });
    const body = mkEl('div');
    const ctx = mkEl('div');
    const kid = mkEl('div');
    const sib = mkEl('div');
    body.style = {};
    ctx.styleRecord = rec;
    kid.style = { position: 'relative', zIndex: 10 };
    sib.style = { position: 'relative', zIndex: 5 };
    body.childNodes = [ctx, sib];
    ctx.parentNode = body;
    sib.parentNode = body;
    ctx.childNodes = [kid];
    kid.parentNode = ctx;
    const layout = new Map([
      [body, { x: 0, y: 0, width: 200, height: 200 }],
      [ctx, { x: 0, y: 0, width: 200, height: 200 }],
      [kid, { x: 0, y: 0, width: 100, height: 100 }],
      [sib, { x: 0, y: 0, width: 200, height: 200 }],
    ]);
    for (const node of [body, ctx, kid, sib]) {
      const raw = layout.get(node);
      node._layoutRect = () => raw;
    }
    const styleOf = (n) => n.styleRecord ?? n.style ?? null;
    const getLayoutOf = (n) => layout.get(n) ?? null;
    if (withRef) {
      Object.defineProperty(body, '_transformSideTables', {
        value: { transform: [null, [1, 0, 0, 1, 0, 0]] },
        configurable: true,
      });
    }
    return { body, styleOf, getLayoutOf, indices: new Map([[body, 0], [ctx, 1], [kid, 2], [sib, 3]]) };
  }
  for (const withRef of [true, false]) {
    const scene = recordScene(withRef);
    const oracle = hitTestDocument({ doc: scene.body, x: 10, y: 10, getLayoutOf: scene.getLayoutOf, styleOf: scene.styleOf });
    const got = sharedAdapter.hitTestDocument({ doc: scene.body, x: 10, y: 10, getLayoutOf: scene.getLayoutOf, styleOf: scene.styleOf });
    assert.equal(got ? scene.indices.get(got.target) : null, oracle ? scene.indices.get(oracle.target) : null, `word110=${withRef} target`);
    assert.deepEqual(got ? got.path.map((n) => scene.indices.get(n)) : [], oracle ? oracle.path.map((n) => scene.indices.get(n)) : [], `word110=${withRef} path`);
    const collectOracle = collectHitElementsAtPoint(scene.body, 10, 10).map((n) => scene.indices.get(n));
    const collectGot = sharedAdapter.collectHitElementsAtPoint({ doc: scene.body, x: 10, y: 10, getLayoutOf: scene.getLayoutOf, styleOf: scene.styleOf }).map((n) => scene.indices.get(n));
    assert.deepEqual(collectGot, collectOracle, `word110=${withRef} collect`);
  }
});

test('production packer: live StyleRecord v2 rows (radius/pointer/visibility/overflow/z-index) match oracle', () => {
  const f32 = new Float32Array(1);
  const u32 = new Uint32Array(f32.buffer);
  function makeV2(fields, extra = {}) {
    const row = encodeStyleRecordV2(fields);
    row[87] = extra.visibility === 'hidden' ? 1 : 0;
    row[88] = extra.pointerEvents === 'none' ? 1 : 0;
    if (extra.radius !== undefined) {
      const arr = Array.isArray(extra.radius) ? extra.radius : [extra.radius, extra.radius, extra.radius, extra.radius];
      for (let i = 0; i < 4; i += 1) {
        f32[0] = arr[i];
        row[101 + i] = u32[0] >>> 0;
      }
    }
    if (extra.transformRef !== undefined) row[110] = extra.transformRef >>> 0;
    return row;
  }
  const mkEl = (tag) => ({ nodeType: 1, _tagLower: tag, tagName: tag.toUpperCase(), childNodes: [], parentNode: null });
  const body = mkEl('div');
  body.style = {};
  const a = mkEl('div');
  const kid = mkEl('div');
  const b = mkEl('div');
  body.childNodes = [a, b];
  a.parentNode = body;
  b.parentNode = body;
  a.childNodes = [kid];
  kid.parentNode = a;
  a.style = { position: 'relative', zIndex: 5, overflow: 'hidden', pointerEvents: 'none', borderRadius: 20 };
  a.styleRecordV2 = makeV2({ display: 'block', position: 'relative', overflow: 'hidden', zIndex: 5, opacity: 1 }, { pointerEvents: 'none', radius: 20 });
  kid.style = { position: 'relative', pointerEvents: 'auto' };
  kid.styleRecordV2 = makeV2({ display: 'block', position: 'relative', opacity: 1 }, { pointerEvents: 'auto' });
  b.style = { position: 'relative', zIndex: 3, visibility: 'hidden' };
  b.styleRecordV2 = makeV2({ display: 'block', position: 'relative', zIndex: 3, opacity: 1 }, { visibility: 'hidden' });
  const rects = new Map([
    [body, { x: 0, y: 0, width: 300, height: 300 }],
    [a, { x: 0, y: 0, width: 150, height: 150 }],
    [kid, { x: 10, y: 10, width: 60, height: 60 }],
    [b, { x: 100, y: 0, width: 150, height: 150 }],
  ]);
  for (const [el, rect] of rects) el._layoutRect = () => rect;
  const indices = new Map([[body, 0], [a, 1], [kid, 2], [b, 3]]);
  for (const [x, y] of [[5, 5], [15, 15], [80, 80], [120, 20], [140, 140], [200, 50]]) {
    const oracle = hitTestDocument({ doc: body, x, y, getLayoutOf: (n) => rects.get(n) || null, styleOf: (n) => n.style || null });
    const got = sharedAdapter.hitTestDocument({ doc: body, x, y, getLayoutOf: (n) => rects.get(n) || null, styleOf: (n) => n.styleRecordV2 || null });
    assert.equal(got ? indices.get(got.target) : null, oracle ? indices.get(oracle.target) : null, `v2 @(${x},${y})`);
  }
});

test('bridge routes hit testing through the core adapter (hover/click target matches oracle, live layout refresh)', () => {
  const doc = createVirtualDocument(null);
  doc.body.innerHTML = '<div id="back"></div><div id="front"><span id="label">x</span></div>';
  const back = doc.getElementById('back');
  const front = doc.getElementById('front');
  const label = doc.getElementById('label');
  const layout = new Map([
    [back, { x: 0, y: 0, width: 100, height: 100 }],
    [front, { x: 50, y: 50, width: 100, height: 100 }],
    [label, { x: 60, y: 60, width: 40, height: 20 }],
  ]);
  const getLayoutOf = (node) => layout.get(node) || null;
  const bridge = createAirInputBridge({ doc, core: sharedCore, getLayoutOf, viewport: { width: 500, height: 500, dpr: 1 } });
  try {
    assert.equal(bridge.getState().hitCore && bridge.getState().hitCore.hasHitTest, true);
    bridge.handleInput({ type: 'pointermove', x: 10, y: 10, pointerId: 1, timeStamp: 1000 });
    assert.equal(bridge.getState().hovered, back);
    bridge.handleInput({ type: 'pointermove', x: 65, y: 65, pointerId: 1, timeStamp: 1004 });
    assert.equal(bridge.getState().hovered, label);
    assert.equal(bridge.getState().lastHit.target, label);
    assert.equal(bridge.getState().stats.hitTestErrors, 0);
    // Live layout mutation: move the front box away; next hit test reflects it (no stale scene).
    layout.set(front, { x: 300, y: 300, width: 100, height: 100 });
    layout.set(label, { x: 310, y: 310, width: 40, height: 20 });
    bridge.handleInput({ type: 'pointermove', x: 65, y: 65, pointerId: 1, timeStamp: 1008 });
    assert.equal(bridge.getState().hovered, back, 'layout mutation reflected without manual scene refresh');
  } finally {
    bridge.dispose();
  }
});

test('bridge fail-closed: no core yields no hits and error stats; invalid explicit core throws', () => {
  const doc = createVirtualDocument(null);
  doc.body.innerHTML = '<div id="a"></div>';
  const a = doc.getElementById('a');
  const layout = new Map([[a, { x: 0, y: 0, width: 100, height: 100 }]]);
  const bridge = createAirInputBridge({ doc, getLayoutOf: (n) => layout.get(n) || null, viewport: { width: 300, height: 300, dpr: 1 } });
  try {
    bridge.handleInput({ type: 'pointermove', x: 10, y: 10, pointerId: 1, timeStamp: 1000 });
    const st = bridge.getState();
    assert.equal(st.hovered, null);
    assert.equal(st.lastHit, null);
    assert.ok(st.stats.hitTestErrors >= 1, 'hitTestErrors increments');
    assert.equal(st.hitCore, null);
  } finally {
    bridge.dispose();
  }
  const badCore = Object.create(sharedCore.exports);
  Object.defineProperty(badCore, 'air_core_capabilities', { value: () => (sharedCore.capabilities & ~0x100) >>> 0 });
  const noCap = (sharedCore.capabilities & ~0x100) >>> 0;
  assert.throws(
    () => createAirInputBridge({ doc, core: { exports: badCore, memory: sharedCore.memory, capabilities: noCap } }),
    (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.CAPABILITY_MISSING,
  );
});

test('negative: missing CAP_HIT_TEST fails closed (adapter + validator)', () => {
  const noCap = (sharedCore.capabilities & ~0x100) >>> 0;
  const fakeExports = Object.create(sharedCore.exports);
  Object.defineProperty(fakeExports, 'air_core_capabilities', { value: () => noCap });
  const core = { exports: fakeExports, memory: sharedCore.memory, capabilities: noCap };
  assert.throws(
    () => createHitCoreAdapter({ core }),
    (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.CAPABILITY_MISSING,
  );
  assert.throws(
    () => validateHitCore({ core }),
    (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.CAPABILITY_MISSING,
  );
  // Capability mask disagreement between handle and probe is rejected too.
  assert.throws(
    () => createHitCoreAdapter({ core: { exports: sharedCore.exports, memory: sharedCore.memory, capabilities: noCap } }),
    (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.CAPABILITIES_MISMATCH,
  );
  // No core at all.
  assert.throws(
    () => createHitCoreAdapter({}),
    (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.CORE_REQUIRED,
  );
});

test('negative: wrong core ABI / kernel ABI / missing hit exports fail closed', () => {
  const abi1 = Object.create(sharedCore.exports);
  Object.defineProperty(abi1, 'air_core_abi_version', { value: () => 1 });
  assert.throws(
    () => createHitCoreAdapter({ core: { exports: abi1, memory: sharedCore.memory, capabilities: sharedCore.capabilities } }),
    (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.CORE_ABI_VERSION_MISMATCH,
  );
  const badKernelAbi = Object.create(sharedCore.exports);
  Object.defineProperty(badKernelAbi, 'air_hit_abi_version', { value: () => 2 });
  assert.throws(
    () => createHitCoreAdapter({ core: { exports: badKernelAbi, memory: sharedCore.memory, capabilities: sharedCore.capabilities } }),
    (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.HIT_ABI_VERSION_MISMATCH,
  );
  const missingExport = Object.create(sharedCore.exports);
  Object.defineProperty(missingExport, 'air_hit_test', { value: undefined });
  assert.throws(
    () => createHitCoreAdapter({ core: { exports: missingExport, memory: sharedCore.memory, capabilities: sharedCore.capabilities } }),
    (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.MISSING_EXPORTS && err.missing.includes('air_hit_test'),
  );
});

function simpleScene() {
  return buildJsScene([
    { id: 'body', parent: null, style: {}, boxes: [{ x: 0, y: 0, w: 100, h: 100 }] },
    { id: 'child', parent: 'body', style: {}, boxes: [{ x: 10, y: 10, w: 20, h: 20 }] },
  ]);
}

function wrappedAdapter(overrides) {
  const ex = Object.create(sharedCore.exports);
  for (const [name, fn] of Object.entries(overrides)) {
    Object.defineProperty(ex, name, { value: fn });
  }
  return createHitCoreAdapter({ core: { exports: ex, memory: sharedCore.memory, capabilities: sharedCore.capabilities } });
}

test('negative: malformed kernel output fails closed (count/ptr/last_status/status)', () => {
  const scene = simpleScene();
  const input = { doc: scene.doc, x: 15, y: 15, getLayoutOf: scene.getLayoutOf, styleOf: scene.styleOf };
  // Hit count exceeds the packed node count.
  const a1 = wrappedAdapter({ air_hit_hit_count: () => 99 });
  try {
    assert.throws(
      () => a1.hitTestDocument(input),
      (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
    );
  } finally { a1.dispose(); }
  // Non-null hits pointer with count 0.
  const a2 = wrappedAdapter({ air_hit_hit_count: () => 0, air_hit_hits_ptr: () => 4 });
  try {
    assert.throws(
      () => a2.hitTestDocument(input),
      (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
    );
  } finally { a2.dispose(); }
  // Misaligned hits pointer for a non-zero count.
  const a3 = wrappedAdapter({ air_hit_hit_count: () => 1, air_hit_hits_ptr: () => 3 });
  try {
    assert.throws(
      () => a3.hitTestDocument(input),
      (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
    );
  } finally { a3.dispose(); }
  // last_status disagrees with the returned status.
  const a4 = wrappedAdapter({ air_hit_last_status: () => 7 });
  try {
    assert.throws(
      () => a4.hitTestDocument(input),
      (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
    );
  } finally { a4.dispose(); }
  // Non-zero kernel test status maps to TEST_REJECTED.
  const a5 = wrappedAdapter({ air_hit_test: () => HIT_CORE_STATUS.HIT1_BAD_ROW });
  try {
    assert.throws(
      () => a5.hitTestDocument(input),
      (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.TEST_REJECTED && err.status === HIT_CORE_STATUS.HIT1_BAD_ROW,
    );
  } finally { a5.dispose(); }
  // Rejected set_scene clears scene state and throws SCENE_REJECTED.
  const a6 = wrappedAdapter({ air_hit_set_scene: () => HIT_CORE_STATUS.HIT1_BAD_LAYOUT });
  try {
    assert.throws(
      () => a6.setScene(scene.doc, { getLayoutOf: scene.getLayoutOf, styleOf: scene.styleOf }),
      (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.SCENE_REJECTED && err.status === HIT_CORE_STATUS.HIT1_BAD_LAYOUT,
    );
    assert.throws(
      () => a6.testAt(15, 15),
      (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.NO_SCENE,
    );
  } finally { a6.dispose(); }
});

test('negative: stale layout scene is rejected until re-uploaded', () => {
  const layout = new Map();
  const body = { nodeType: 1, _tagLower: 'div', tagName: 'DIV', childNodes: [], parentNode: null, style: {} };
  const child = { nodeType: 1, _tagLower: 'div', tagName: 'DIV', childNodes: [], parentNode: body, style: {} };
  body.childNodes = [child];
  const rectBody = { x: 0, y: 0, width: 100, height: 100 };
  const rectChild = { x: 10, y: 10, width: 20, height: 20 };
  layout.set(body, rectBody);
  layout.set(child, rectChild);
  body._layoutRect = () => layout.get(body);
  child._layoutRect = () => layout.get(child);
  const packOptions = { getLayoutOf: (n) => layout.get(n) || null, styleOf: (n) => n.style || null };
  const adapter = createHitCoreAdapter({ core: sharedCore });
  try {
    const { token } = adapter.setScene(body, packOptions);
    const first = adapter.testAt(15, 15, { doc: body, ...packOptions });
    assert.equal(first.target, child, 'fresh scene hits the child');
    // Live layout moves the child away; the uploaded scene is now stale.
    layout.set(child, { x: 60, y: 60, width: 20, height: 20 });
    assert.throws(
      () => adapter.testAt(15, 15, { doc: body, ...packOptions }),
      (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.STALE_SCENE,
    );
    // Explicit token mismatch also fails closed.
    assert.throws(
      () => adapter.testAt(15, 15, { expectedToken: 'deadbeef' }),
      (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.STALE_SCENE,
    );
    assert.throws(
      () => adapter.hitTestDocument({ doc: body, x: 15, y: 15, sceneToken: 'not-the-live-token', ...packOptions }),
      (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.STALE_SCENE,
    );
    // Re-uploading the scene reflects the new layout.
    const { token: token2 } = adapter.setScene(body, packOptions);
    assert.notEqual(token2, token, 'scene token changes with layout');
    assert.equal(adapter.testAt(15, 15).target, body, 'old child position now hits the body underneath');
    assert.equal(adapter.testAt(65, 65).target, child, 'new position hits after refresh');
    // Disposed adapter fails closed.
    assert.equal(adapter.dispose(), true);
    assert.throws(
      () => adapter.hitTestDocument({ doc: body, x: 15, y: 15, ...packOptions }),
      (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.DISPOSED,
    );
  } finally {
    adapter.dispose();
  }
});

test('packer: fingerprint tracks live geometry/style changes and emits valid HIT1 headers', () => {
  const scene = simpleScene();
  const a = packHit1(scene.doc, { getLayoutOf: scene.getLayoutOf, styleOf: scene.styleOf });
  const b = packHit1(scene.doc, { getLayoutOf: scene.getLayoutOf, styleOf: scene.styleOf });
  assert.equal(a.fingerprint, b.fingerprint, 'deterministic fingerprint');
  assert.equal(a.words[0], 0x31544948);
  assert.equal(a.words[1], 1);
  assert.equal(a.words[3], a.words.length);
  scene.layout.set(scene.nodeObjects[0], { x: 0, y: 0, width: 120, height: 100 });
  const c = packHit1(scene.doc, { getLayoutOf: scene.getLayoutOf, styleOf: scene.styleOf });
  assert.notEqual(c.fingerprint, a.fingerprint, 'fingerprint changes with layout');
});

test('production adapter report + dispose lifecycle', () => {
  const adapter = createHitCoreAdapter({ core: sharedCore });
  const report = adapter.report();
  assert.equal(report.name, 'hit-core-adapter');
  assert.equal(report.namespace, 'hit');
  assert.equal(report.abiVersion, 2);
  assert.equal(report.kernelAbiVersion, 1);
  assert.equal(report.hasHitTest, true);
  assert.equal(report.sessionActive, true);
  assert.equal(report.capabilities & 0x100, 0x100);
  assert.equal(adapter.dispose(), true);
  assert.equal(adapter.dispose(), false);
  assert.equal(adapter.report().sessionActive, false);
});

test.after(() => {
  sharedAdapter.dispose();
});

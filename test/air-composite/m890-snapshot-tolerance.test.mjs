// M890: snapshot() tolerance for plain composite ctx + lime-flood GL audit.
//
// M876 real-Chrome sheep-sheep emitted 16x
// 'createCompositePipeline.snapshot: backdropItems or backdropBlurs segment
// is required' because hosts call snapshot(ctx) with the plain composite ctx
// ({ viewport, plan, packed, timestamp }) that carries no segment arrays
// (the arrays only exist on the M765 runtime segmented path). The fix derives
// the segment from ctx.plan's BACKDROP_BLUR items (mirroring composite()'s
// collectBackdropBlurItems fallback) and returns null — the documented
// "no snapshot available" signal boot.compositeHook.snapshot already maps to
// the classic composite fallback — when no segment source exists, instead of
// throwing into the frame. The sheep .screen case (backdrop-filter blur(7px)
// over a 3D backdrop) is modeled below; the GL audit asserts the whole
// snapshot+present chain clears only to transparent black, never to a
// debug/lime color, and issues zero GL errors.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createMockGL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';

const valueCoreExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)))),
  {},
).exports;
const valueCoreAdapter = createValueCoreAdapter({ exports: valueCoreExports, memory: valueCoreExports.memory });
const priorValueCoreProvider = getValueCoreAdapterProvider();

before(() => {
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});

after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const {
  createBackdropBlurPass,
  collectBackdropBlurItems,
  resolveSnapshotSegmentItems,
  BACKDROP_BLUR_ERROR_CODES,
} = await import(srcModuleUrl('backdrop-blur-pass.mjs'));
const { createCompositePipeline } = await import(srcModuleUrl('composite-pipeline.mjs'));

const VP = { width: 800, height: 600, dpr: 1 };
// Sheep .screen: position:fixed inset:0, backdrop-filter blur(7px), dark panel
// rgba(5,14,12,.58) over the 3D canvas backdrop.
const SCREEN_ITEM = {
  kind: RENDER_KIND.BACKDROP_BLUR,
  role: 'backdrop-blur',
  nodeId: 42,
  bounds: [0, 0, 800, 600],
  rect: [0, 0, 800, 600],
  radius: [0, 0, 0, 0],
  blur: 7,
  opacity: 1,
  clipRect: null,
};
const BOX_ITEM = { kind: RENDER_KIND.BOX, role: 'background', rect: [0, 0, 800, 600] };
const PLAN = { items: [BOX_ITEM, SCREEN_ITEM] };
const PLAIN_CTX = { viewport: VP, plan: PLAN, packed: {}, timestamp: 0 };
const SEGMENT_CTX = {
  ...PLAIN_CTX,
  phase: 'pre-draw-snapshot',
  segmentIndex: 0,
  backdropHover: 'pre-draw',
  backdropItems: [{ item: SCREEN_ITEM, itemIndex: 1 }],
  backdropBlurs: [SCREEN_ITEM],
};

function makeEnv() {
  const env = createMockGL({ defaultViewportWidth: 800, defaultViewportHeight: 600 });
  env.gl.viewport(0, 0, 800, 600);
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  return { env, pool };
}

test('m890 resolver: explicit segment arrays win verbatim over plan derivation', () => {
  const other = { ...SCREEN_ITEM, nodeId: 7 };
  assert.deepEqual(
    resolveSnapshotSegmentItems(SEGMENT_CTX, {}, PLAN),
    [SCREEN_ITEM],
    'ctx.backdropItems segment passes through untouched',
  );
  assert.deepEqual(
    resolveSnapshotSegmentItems(PLAIN_CTX, { backdropItems: [other] }, PLAN),
    [other],
    'callOpts.backdropItems wins over ctx.plan',
  );
  assert.deepEqual(
    resolveSnapshotSegmentItems(PLAIN_CTX, { backdropBlurs: [other] }, undefined),
    [other],
    'callOpts.backdropBlurs is honored when no ctx segment exists',
  );
  assert.deepEqual(
    resolveSnapshotSegmentItems(PLAIN_CTX, { backdropItems: [{ item: other, itemIndex: 3 }] }),
    [other],
    'wrapped {item,itemIndex} entries unwrap',
  );
});

test('m890 resolver: plain ctx derives BACKDROP_BLUR items from ctx.plan / bare plan / items array', () => {
  assert.deepEqual(resolveSnapshotSegmentItems(PLAIN_CTX, {}), [SCREEN_ITEM], 'ctx.plan derivation');
  assert.deepEqual(resolveSnapshotSegmentItems(PLAN, {}, PLAN), [SCREEN_ITEM], 'bare plan ctx derivation');
  assert.deepEqual(resolveSnapshotSegmentItems(PLAN.items, {}, PLAN.items), [SCREEN_ITEM], 'items array derivation');
  assert.deepEqual(
    resolveSnapshotSegmentItems({ viewport: VP, plan: { items: [BOX_ITEM] } }, {}),
    [],
    'plan with no backdrop items derives an empty segment (not null)',
  );
  assert.deepEqual(
    resolveSnapshotSegmentItems({ viewport: VP, plan: { backdropBlurs: [SCREEN_ITEM] } }, {}),
    [SCREEN_ITEM],
    'plan.backdropBlurs mirror derives too',
  );
});

test('m890 resolver: no segment source returns null; malformed explicit arrays still fail closed', () => {
  assert.equal(resolveSnapshotSegmentItems({}, {}), null);
  assert.equal(resolveSnapshotSegmentItems({ viewport: VP }, {}), null);
  assert.equal(resolveSnapshotSegmentItems({ plan: null }, {}), null);
  assert.throws(
    () => resolveSnapshotSegmentItems({ backdropItems: 'nope' }, {}),
    (err) => err.code === BACKDROP_BLUR_ERROR_CODES.INVALID_PLAN,
  );
  assert.throws(
    () => resolveSnapshotSegmentItems({}, { backdropItems: 42 }),
    (err) => err.code === BACKDROP_BLUR_ERROR_CODES.INVALID_PLAN,
  );
  assert.throws(
    () => resolveSnapshotSegmentItems({}, { backdropBlurs: 'nope' }),
    (err) => err.code === BACKDROP_BLUR_ERROR_CODES.INVALID_PLAN,
  );
});

test('m890 pipeline snapshot: plain composite ctx derives the segment and present applies the blur', () => {
  const { env, pool } = makeEnv();
  const pipe = createCompositePipeline({ gl: env.gl, fboPool: pool, viewport: VP });
  const snap = pipe.snapshot(PLAIN_CTX);
  assert.ok(snap, 'plain ctx snapshot must not throw (M876 crash)');
  assert.equal(snap.ok, true);
  assert.equal(snap.itemCount, 1, 'derived segment holds the .screen backdrop item');
  const res = snap.present(PLAIN_CTX);
  assert.equal(res.ok, true);
  assert.equal(res.backdrop.appliedCount, 1, 'present blurred the derived segment');
  assert.equal(env.errors.length, 0);
  assert.equal(pool.getStats().inUse, 0);
  pipe.dispose();
});

test('m890 pipeline snapshot: bare plan and callOpts segment also derive/forward', () => {
  const { env, pool } = makeEnv();
  const pipe = createCompositePipeline({ gl: env.gl, fboPool: pool, viewport: VP });
  const bare = pipe.snapshot(PLAN, { viewport: VP });
  assert.ok(bare && bare.ok === true && bare.itemCount === 1, 'bare plan derives');
  bare.release();
  const viaOpts = pipe.snapshot(
    { viewport: VP, plan: { items: [BOX_ITEM] }, packed: {}, timestamp: 0 },
    { viewport: VP, backdropItems: [{ item: SCREEN_ITEM, itemIndex: 1 }] },
  );
  assert.ok(viaOpts && viaOpts.itemCount === 1, 'callOpts segment forwards even when the plan has none');
  const presented = viaOpts.present({ viewport: VP, plan: { items: [BOX_ITEM] } });
  assert.equal(presented.ok, true);
  assert.equal(env.errors.length, 0);
  assert.equal(pool.getStats().inUse, 0);
  pipe.dispose();
});

test('m890 pipeline snapshot: no backdrop work returns null without throwing or counting a failure', () => {
  const { env, pool } = makeEnv();
  const pipe = createCompositePipeline({ gl: env.gl, fboPool: pool, viewport: VP });
  const before = pipe.getStats();
  assert.equal(pipe.snapshot({ viewport: VP, plan: { items: [BOX_ITEM] }, packed: {}, timestamp: 0 }), null);
  assert.equal(pipe.snapshot({ viewport: VP, backdropItems: [] }), null, 'explicit empty segment is a no-op null');
  assert.equal(pipe.snapshot({}), null, 'source-less ctx is a no-op null');
  const after = pipe.getStats();
  assert.equal(after.failures, before.failures, 'tolerated nulls never count as failures');
  assert.equal(after.snapshots, before.snapshots, 'no snapshot FBO was taken for empty derivations');
  assert.equal(env.errors.length, 0);
  assert.equal(pool.getStats().inUse, 0);
  pipe.dispose();
});

test('m890 pipeline snapshot: dispose still fails closed (tolerance does not swallow disposal)', () => {
  const { env, pool } = makeEnv();
  const pipe = createCompositePipeline({ gl: env.gl, fboPool: pool, viewport: VP });
  pipe.dispose();
  assert.throws(
    () => pipe.snapshot(PLAIN_CTX),
    (err) => err.code === 'ERR_AIR_COMPOSITE_PIPELINE_DISPOSED',
  );
});

test('m890 pass snapshot: plain ctx derives; source-less ctx returns null; disposed still throws', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool, viewport: VP });
  const snap = pass.snapshot(PLAIN_CTX);
  assert.ok(snap && snap.ok === true && snap.itemCount === 1, 'pass derives from ctx.plan');
  const res = snap.present(PLAIN_CTX);
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 1);
  assert.equal(pass.snapshot({}), null, 'source-less ctx returns the null no-snapshot signal');
  assert.equal(pass.snapshot({ plan: null }), null);
  pass.dispose();
  assert.throws(
    () => pass.snapshot(PLAIN_CTX),
    (err) => err.code === BACKDROP_BLUR_ERROR_CODES.DISPOSED,
  );
  assert.equal(env.errors.length, 0);
});

test('m890 lime-flood audit: snapshot+present clears only to transparent black and issues zero GL errors', () => {
  const { env, pool } = makeEnv();
  const pipe = createCompositePipeline({ gl: env.gl, fboPool: pool, viewport: VP });
  // Segmented (M765) and plain (M890 derived) routes must both be flood-free:
  // every clear in the chain targets transparent black (the M876 lime flood
  // would require a (0,1,0,*) clearColor or an unbound-texture sample).
  for (const ctx of [SEGMENT_CTX, PLAIN_CTX]) {
    const snap = pipe.snapshot(ctx);
    assert.ok(snap && snap.ok === true);
    const res = snap.present(ctx);
    assert.equal(res.ok, true);
  }
  assert.equal(env.errors.length, 0, `GL errors: ${JSON.stringify(env.errors.slice(0, 3))}`);
  assert.ok(env.state.clearHistory.length > 0, 'snapshot clears were recorded');
  for (const entry of env.state.clearHistory) {
    assert.deepEqual(entry.clearColor, [0, 0, 0, 0], 'every composite clear is transparent black — no lime/debug flood color');
  }
  assert.equal(pool.getStats().inUse, 0);
  pipe.dispose();
});

test('m890 regression guard: collectBackdropBlurItems agrees with the derived segment', () => {
  // The derivation reuses the composite() predicate; if the two ever diverge
  // the segmented and plain routes would silently blur different item sets.
  const derived = resolveSnapshotSegmentItems(PLAIN_CTX, {}, PLAN);
  const collected = collectBackdropBlurItems(PLAN).map((entry) => entry.item);
  assert.deepEqual(derived, collected);
});

test('m890+M872 combined: plain ctx derives backdrop and filter segments together without cross-leak', async () => {
  const { buildFilterState } = await import('../../src/air-composite/filters.mjs');
  const { env, pool } = makeEnv();
  const pipe = createCompositePipeline({ gl: env.gl, fboPool: pool, viewport: VP });
  const filterState = buildFilterState('brightness(1.5)');
  const filterItem = {
    kind: RENDER_KIND.LAYER_QUAD,
    role: 'filter',
    nodeId: 77,
    bounds: [10, 10, 120, 80],
    rect: [10, 10, 120, 80],
    radius: [4, 4, 4, 4],
    matrix: [1, 0, 0, 1, 0, 0],
    clipRect: null,
    opacity: 0.8,
    blur: 0,
    extra: [0, 0, 0, 0],
    filterState,
    filter: {
      blur: 0,
      blurPx: 0,
      steps: filterState.steps,
      alpha: filterState.alpha,
      filterAlpha: filterState.filterAlpha,
    },
  };

  const filterOnlySnap = pipe.snapshot({ viewport: VP, plan: { items: [filterItem] }, packed: {} });
  assert.ok(filterOnlySnap && filterOnlySnap.ok === true, 'filter-only plain plan derives through filter pass');
  assert.equal(filterOnlySnap.itemCount, 0);
  assert.equal(filterOnlySnap.filterItemCount, 1);
  assert.equal(filterOnlySnap.present({ viewport: VP, plan: { items: [filterItem] } }).filterAppliedCount, 1);
  filterOnlySnap.release();

  const mixedPlan = { items: [SCREEN_ITEM, filterItem] };
  const mixedSnap = pipe.snapshot({ viewport: VP, plan: mixedPlan, packed: {} });
  assert.ok(mixedSnap && mixedSnap.ok === true);
  assert.equal(mixedSnap.itemCount, 1);
  assert.equal(mixedSnap.filterItemCount, 1);
  const mixedPresent = mixedSnap.present({ viewport: VP, plan: mixedPlan });
  assert.equal(mixedPresent.ok, true);
  assert.equal(mixedPresent.backdrop.appliedCount, 1);
  assert.equal(mixedPresent.filterAppliedCount, 1);
  mixedSnap.release();

  const segSnap = pipe.snapshot({
    viewport: VP,
    plan: mixedPlan,
    phase: 'pre-draw-snapshot',
    segmentIndex: 1,
    filterItems: [{ item: filterItem, itemIndex: 1 }],
    filters: [filterItem],
  });
  assert.ok(segSnap && segSnap.ok === true, 'M765 filter-only segment must not snapshot plan backdrops');
  assert.equal(segSnap.itemCount, 0);
  assert.equal(segSnap.filterItemCount, 1);
  segSnap.release();

  assert.equal(env.errors.length, 0);
  assert.equal(pool.getStats().inUse, 0);
  pipe.dispose();
});

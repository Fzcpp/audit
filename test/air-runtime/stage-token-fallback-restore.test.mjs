// M937 STAGEFALLBACKRESTORE: when the M900 staging token fast path cannot be
// proven safe (token missing, mismatched, or non-zero sampled-row overrides),
// tryReuseStageCacheForSideTables must fall back to the baseline
// matchStageTreeInputs validation and reuse the staged plan whenever the tree
// still matches — never return null (and rebuild everything) on its own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createRenderPlanCoreAdapter } from '../../src/air-runtime/render-plan-core.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createSideTables, STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';

const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));
const V5_CORE = (() => {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(V5_WASM), {});
  return { exports: instance.exports, memory: instance.exports.memory };
})();
const VP = Object.freeze({ width: 400, height: 300, dpr: 1, scrollX: 0, scrollY: 0 });
const TOKEN_SCHEMA = 'air-runtime.render-plan-staging-token/1';

function f32Bits(v) { return new Uint32Array(new Float32Array([v]).buffer)[0] >>> 0; }

function styleRow(fields, paint = {}) {
  const row = encodeStyleRecordV2(fields);
  const bg = paint.bgColor ?? [0, 0, 0, 0];
  const color = paint.color ?? [0, 0, 0, 1];
  const borderColor = paint.borderColor ?? [0, 0, 0, 1];
  for (let i = 0; i < 4; i += 1) {
    row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R + i] = f32Bits(bg[i]);
    row[STYLE_V2_PAINT_WORD.COLOR_R + i] = f32Bits(color[i]);
    row[STYLE_V2_PAINT_WORD.BORDER_COLOR_R + i] = f32Bits(borderColor[i]);
  }
  row[STYLE_V2_PAINT_WORD.BORDER_STYLE] = paint.borderStyle ?? 0;
  return row;
}

function element(nodeId, parent = null, tag = 'DIV') {
  const node = {
    nodeType: 1, nodeId, tagName: tag, parentNode: parent, childNodes: [],
    textContent: '', className: '', attributes: {}, style: {}, flags: 0,
  };
  if (parent) parent.childNodes.push(node);
  return node;
}

function transformRow(ty, scale = 1) {
  const unset = { unit: 0, value: 0 };
  return {
    matrix: [scale, 0, 0, scale, 0, ty].map(Math.fround),
    originX: unset, originY: unset, originZ: unset,
    translatePercentX: 0, translatePercentY: 0, translatePercentCrossX: 0,
    translatePercentCrossY: 0, perspective: unset,
  };
}

function snapshotResult(result) {
  return {
    itemCount: result.itemCount,
    instanceCount: result.instanceCount,
    drawItemCount: result.drawItemCount,
    itemWords: Array.from(result.itemWords),
    itemMatrixWords: Array.from(result.itemMatrixWords),
    instances: Array.from(result.instances),
    batchWords: Array.from(result.batchWords),
    drawItems: Array.from(result.drawItems),
    packedBuffer: Array.from(result.packed.buffer),
    drawPackedBuffer: Array.from(result.drawPacked.buffer),
    planItems: result.plan.items.map((item) => JSON.stringify(item)),
    drawPlanItems: result.drawPlan.items.map((item) => JSON.stringify(item)),
    animationMeta: result.animationMeta || null,
    transitionMeta: result.transitionMeta || null,
    stats: JSON.parse(JSON.stringify(result.stats)),
    hostSamplerStats: result.hostSamplerStats || null,
  };
}

function token(providerVersion, noSampledOverrides, renderOnly = true) {
  return { schema: TOKEN_SCHEMA, providerVersion, noSampledOverrides, renderOnly };
}

// Scene with 3 elements + 1 text node, giving every element a layout box so
// there are no zero-sized elements. `counts` tracks how often the input
// providers are touched so staging reuse (matchStageTreeInputs: one
// styleRecordV2Of + one layoutOf per element, zero textRunsProvider calls) is
// distinguishable from a full preparePlanInput rebuild (which stages text).
function makeScene() {
  const root = element(1, null, 'BODY');
  const a = element(2, root);
  const b = element(3, root);
  const t = { nodeType: 3, nodeId: 4, textContent: 'HELLO', parentNode: b, childNodes: [] };
  b.childNodes.push(t);
  const scene = {
    root,
    a,
    b,
    t,
    counts: { v2: 0, layout: 0, text: 0 },
    rowOf: () => null,
    overridesApplied: 0,
    ty: 0,
    rows: new Map(),
    boxes: new Map(),
    tables: createSideTables(),
  };
  const fillRows = (map, rRoot, rA, rB, rT) => {
    map.set(rRoot, styleRow({ display: 'block', width: 400, height: 300 }, { bgColor: [0.1, 0.1, 0.1, 1] }));
    map.set(rA, styleRow({ display: 'block', width: 100, height: 60 }, { bgColor: [1, 0, 0, 1] }));
    map.set(rB, styleRow({ display: 'block', width: 120, height: 60 }, { bgColor: [0, 1, 0, 1] }));
    map.set(rT, styleRow({ display: 'inline', fontSize: 16 }, { color: [0, 0, 0, 1] }));
  };
  const fillBoxes = (map, rRoot, rA, rB, rT) => {
    map.set(rRoot, { x: 0, y: 0, width: 400, height: 300 });
    map.set(rA, { x: 10, y: 10, width: 100, height: 60 });
    map.set(rB, { x: 120, y: 10, width: 120, height: 60 });
    map.set(rT, { x: 120, y: 10, width: 50, height: 12 });
  };
  fillRows(scene.rows, root, a, b, t);
  fillBoxes(scene.boxes, root, a, b, t);
  scene.fillRows = fillRows;
  scene.fillBoxes = fillBoxes;
  // Stable function identities for the whole scene lifetime. Counts reset via
  // `scene.counts = { v2: 0, layout: 0, text: 0 }` before every step.
  scene.styleOf = () => null;
  scene.styleV2 = (n, pseudo) => {
    if (pseudo === null || pseudo === undefined) scene.counts.v2 += 1;
    return scene.rows.get(n) || null;
  };
  scene.layout = (n) => { scene.counts.layout += 1; return scene.boxes.get(n) || null; };
  scene.textProvider = (n) => {
    scene.counts.text += 1;
    if (!n || n.nodeType !== 3) return null;
    return { runs: [{ text: n.textContent, rect: [0, 0, 50, 12], glyphs: [{ rect: [0, 0, 8, 12], uvs: [0, 0, 0.1, 1], textureRef: 1 }] }] };
  };
  return scene;
}

function makeInput(scene, opts = {}) {
  const hsTables = opts.hsTables !== undefined ? opts.hsTables : createSideTables();
  if (opts.hsTables === undefined) hsTables.transforms.push(transformRow(opts.ty !== undefined ? opts.ty : scene.ty));
  const hs = {
    active: true,
    rowOf: opts.rowOf !== undefined ? opts.rowOf : scene.rowOf,
    sideTables: hsTables,
    animationMeta: { count: 1, runningCount: 1, timeMs: 1000 },
    transitionMeta: null,
    stats: { visits: 4, sampled: 4, overridesApplied: opts.overrides !== undefined ? opts.overrides : scene.overridesApplied },
  };
  const input = {
    root: opts.root !== undefined ? opts.root : scene.root,
    viewport: { ...(opts.viewport !== undefined ? opts.viewport : VP) },
    styleOf: opts.styleOf !== undefined ? opts.styleOf : scene.styleOf,
    layoutOf: opts.layoutOf !== undefined ? opts.layoutOf : scene.layout,
    styleRecordV2Of: opts.styleRecordV2Of !== undefined ? opts.styleRecordV2Of : scene.styleV2,
    styleRecordV2SideTables: scene.tables,
    textRunsProvider: scene.textProvider,
    hostSampledAnimation: hs,
  };
  if (opts.reuse === true) input.reuseStagingSideTablesOnly = true;
  if (opts.token !== undefined && opts.token !== null) input.stagingReuseToken = opts.token;
  return input;
}

function freshFull(scene, opts = {}) {
  const adapter = createRenderPlanCoreAdapter(V5_CORE);
  try {
    const res = adapter.tryBuild(makeInput(scene, { ...opts, reuse: false, token: null }));
    assert.equal(res.ok, true, `fresh full build failed: ${res.error && res.error.message}`);
    return snapshotResult(res.result);
  } finally {
    adapter.dispose();
  }
}

function resetCounts(scene) {
  scene.counts = { v2: 0, layout: 0, text: 0 };
}

test('M937 overridesApplied !== 0 without a usable token falls back to matchStageTreeInputs reuse instead of a full rebuild', () => {
  const scene = makeScene();
  // Real host-sampled override: rowOf synthesizes a row for `a`, so the host
  // sampler reports non-zero overridesApplied on every frame.
  const overrideRow = styleRow({ display: 'block', width: 100, height: 60 }, { bgColor: [0, 0, 1, 1] });
  scene.rowOf = (node, pseudo) => (node === scene.a && (pseudo === null || pseudo === undefined) ? overrideRow : null);
  scene.overridesApplied = 2;

  const fast = createRenderPlanCoreAdapter(V5_CORE);
  try {
    // Initial full build records the staging candidate (overridesApplied=2,
    // no token -> recorded candidate has tokenNoOverrides=false).
    resetCounts(scene);
    const base = fast.tryBuild(makeInput(scene));
    assert.equal(base.ok, true, base.error && base.error.message);
    assert.ok(scene.counts.text > 0, 'full initial build walks the text stage');

    const variants = [
      { name: 'no token', token: null },
      { name: 'mismatched token version', token: token('rpv1:other', true) },
      { name: 'matching token but noSampledOverrides=false', token: token('rpv1:1', false) },
      { name: 'matching token but renderOnly=false', token: token('rpv1:1', true, false) },
      { name: 'stale schema token', token: { schema: 'other/1', providerVersion: 'rpv1:1', noSampledOverrides: true, renderOnly: true } },
    ];
    for (let i = 0; i < variants.length; i += 1) {
      const v = variants[i];
      const ty = 0.5 + i;
      resetCounts(scene);
      const res = fast.tryBuild(makeInput(scene, { reuse: true, token: v.token, ty, overrides: 2 }));
      assert.equal(res.ok, true, `${v.name}: ${res.error && res.error.message}`);
      assert.equal(scene.counts.text, 0, `${v.name}: staging reuse must not re-stage text (full preparePlanInput ran)`);
      assert.equal(scene.counts.v2, 3, `${v.name}: only matchStageTreeInputs walks the 3 elements (got ${scene.counts.v2} styleRecordV2Of calls)`);
      assert.equal(scene.counts.layout, 3, `${v.name}: only matchStageTreeInputs walks the 3 elements (got ${scene.counts.layout} layoutOf calls)`);
      const ref = freshFull(scene, { ty, overrides: 2, token: null });
      assert.deepEqual(snapshotResult(res.result), ref, `${v.name}: reusable plan must equal a fresh full build`);
    }
  } finally {
    fast.dispose();
  }
});

test('M937 clean token still takes the no-walk fast path, while overrides > 0 with the same token falls back to matchStageTreeInputs', () => {
  const scene = makeScene();
  const fast = createRenderPlanCoreAdapter(V5_CORE);
  try {
    // Record a clean candidate: zero overrides + clean matching token.
    resetCounts(scene);
    const base = fast.tryBuild(makeInput(scene, { token: token('rpv1:1', true) }));
    assert.equal(base.ok, true, base.error && base.error.message);

    // Token fast path: skips matchStageTreeInputs entirely.
    resetCounts(scene);
    const clean = fast.tryBuild(makeInput(scene, { reuse: true, token: token('rpv1:1', true), ty: 1 }));
    assert.equal(clean.ok, true, clean.error && clean.error.message);
    assert.equal(scene.counts.v2, 0, 'clean token fast path skips the tree walk');
    assert.equal(scene.counts.layout, 0, 'clean token fast path skips the tree walk');
    assert.equal(scene.counts.text, 0, 'clean token fast path skips text staging');
    assert.deepEqual(snapshotResult(clean.result), freshFull(scene, { ty: 1 }), 'clean token fast path parity');

    // Same recorded clean candidate, but the next frame reports sampled
    // overrides: the fast path is disqualified and the baseline
    // matchStageTreeInputs reuse validates and reuses (no full rebuild).
    for (const ov of [1, 3]) {
      resetCounts(scene);
      const res = fast.tryBuild(makeInput(scene, { reuse: true, token: token('rpv1:1', false), ty: 2 + ov, overrides: ov }));
      assert.equal(res.ok, true, res.error && res.error.message);
      assert.equal(scene.counts.text, 0, `overrides=${ov}: must reuse staging instead of re-staging text`);
      assert.equal(scene.counts.v2, 3, `overrides=${ov}: matchStageTreeInputs walks 3 elements (got ${scene.counts.v2})`);
      assert.equal(scene.counts.layout, 3, `overrides=${ov}: matchStageTreeInputs walks 3 elements (got ${scene.counts.layout})`);
      assert.deepEqual(
        snapshotResult(res.result),
        freshFull(scene, { ty: 2 + ov, overrides: ov }),
        `overrides=${ov}: reuse parity with fresh full build`,
      );
      assert.deepEqual(res.result.hostSamplerStats, { visits: 4, sampled: 4, overridesApplied: ov });
    }
  } finally {
    fast.dispose();
  }
});

test('M937 substantive mutations make matchStageTreeInputs fail and force a full prepare identical to a fresh build', () => {
  const mutations = [
    {
      name: 'style word change',
      apply: (scene) => { scene.rows.get(scene.a)[62] = f32Bits(0.75); },
    },
    {
      name: 'layout rect change',
      apply: (scene) => { scene.boxes.get(scene.b).x = 140; },
    },
    {
      name: 'viewport change',
      apply: (scene) => { scene.nextViewport = { ...VP, scrollY: 24 }; },
    },
    {
      name: 'root reference change',
      apply: (scene) => {
        const nextRoot = element(1, null, 'BODY');
        const a = element(2, nextRoot);
        const b = element(3, nextRoot);
        const t = { nodeType: 3, nodeId: 4, textContent: 'HELLO', parentNode: b, childNodes: [] };
        b.childNodes.push(t);
        scene.fillRows(scene.rows, nextRoot, a, b, t);
        scene.fillBoxes(scene.boxes, nextRoot, a, b, t);
        scene.root = nextRoot;
        scene.a = a;
        scene.b = b;
        scene.t = t;
      },
    },
  ];
  for (const mutation of mutations) {
    const scene = makeScene();
    const fast = createRenderPlanCoreAdapter(V5_CORE);
    try {
      // Recorded clean candidate at the original state.
      resetCounts(scene);
      const base = fast.tryBuild(makeInput(scene, { token: token('rpv1:1', true) }));
      assert.equal(base.ok, true, `${mutation.name}: ${base.error && base.error.message}`);
      mutation.apply(scene);
      resetCounts(scene);
      // The runtime would not mint a renderOnly credential on a changed tree:
      // no token, so the baseline matchStageTreeInputs validation must reject.
      const res = fast.tryBuild(makeInput(scene, { reuse: true, token: null, ty: 3, viewport: scene.nextViewport }));
      assert.equal(res.ok, true, `${mutation.name}: ${res.error && res.error.message}`);
      assert.ok(scene.counts.text > 0, `${mutation.name}: full preparePlanInput must run for a changed tree (text stage calls ${scene.counts.text})`);
      assert.deepEqual(
        snapshotResult(res.result),
        freshFull(scene, { ty: 3, viewport: scene.nextViewport }),
        `${mutation.name}: full rebuild parity with fresh adapter`,
      );
    } finally {
      fast.dispose();
    }
  }
});

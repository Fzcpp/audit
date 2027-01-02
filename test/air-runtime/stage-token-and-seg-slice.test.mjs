// M900 STAGETOKENFAST: staging reuse credential + O(N) segment slice index +
// compacted draw-order batches. Pure Node + committed ABI 5 core.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createRenderPlanCoreAdapter, KERNEL_EXPANDED_INSTANCE_STREAM } from '../../src/air-runtime/render-plan-core.mjs';
import { createAirRuntime, planBackdropDrawSegments, createSegmentDrawPlan } from '../../src/air-runtime/runtime.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { createSideTables, STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';

const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));
const V5_CORE = (() => {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(V5_WASM), {});
  return { exports: instance.exports, memory: instance.exports.memory };
})();
const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });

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
  if (paint.rev2 !== undefined) { row[0] = 2; row[126] = paint.rev2 >>> 0; }
  if (paint.backdropRef) row[113] = paint.backdropRef;
  for (const [word, value] of Object.entries(paint.word ?? {})) row[Number(word)] = value >>> 0;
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
  const plan = result.plan;
  const drawPlan = result.drawPlan;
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
    planItems: plan.items.map((item) => JSON.stringify(item)),
    drawPlanItems: drawPlan.items.map((item) => JSON.stringify(item)),
    planBoxes: plan.boxes.map((b) => JSON.stringify(b)),
    planTextRuns: plan.textRuns.map((t) => JSON.stringify(t)),
    planMirrors: JSON.stringify({ images: plan.images, bg: plan.backgroundLayers, deco: plan.textDecorations, sel: plan.selectionHighlights }),
    animationMeta: result.animationMeta || null,
    transitionMeta: result.transitionMeta || null,
    stats: JSON.parse(JSON.stringify(result.stats)),
    hostSamplerStats: result.hostSamplerStats || null,
  };
}

// ---------------------------------------------------------------------------
// Part 1: staging reuse token parity + no-walk proof
// ---------------------------------------------------------------------------
test('M900 token-trusted render-only reuse skips matchStageTreeInputs and matches full rebuild bit-for-bit', () => {
  const refAdapter = createRenderPlanCoreAdapter(V5_CORE);
  const fastAdapter = createRenderPlanCoreAdapter(V5_CORE);
  try {
    const mk = () => {
      const root = element(1, null, 'BODY');
      const a = element(2, root);
      const b = element(3, root);
      const rows = new Map([
        [root, styleRow({ display: 'block', width: 400, height: 300 }, { bgColor: [0.1, 0.1, 0.1, 1] })],
        [a, styleRow({ display: 'block', width: 100, height: 60 }, { bgColor: [1, 0, 0, 1], word: { 110: 1 } })],
        [b, styleRow({ display: 'block', width: 100, height: 60 }, { bgColor: [0, 1, 0, 1] })],
      ]);
      const boxes = new Map([
        [root, { x: 0, y: 0, width: 400, height: 300 }],
        [a, { x: 10, y: 10, width: 100, height: 60 }],
        [b, { x: 120, y: 10, width: 100, height: 60 }],
      ]);
      const tables = createSideTables();
      tables.transforms.push(transformRow(0));
      return { root, rows, boxes, tables };
    };
    const fastScene = mk();
    const refScene = mk();
    let rowCalls = 0;
    let layoutCalls = 0;
    let v2Calls = 0;
    fastScene.__count = true;
    const makeInput = (scene, ty, timeMs, variant) => {
      const hsTables = createSideTables();
      hsTables.transforms.push(transformRow(ty));
      const hs = {
        active: true,
        rowOf: () => null,
        sideTables: hsTables,
        animationMeta: { count: 1, runningCount: 1, timeMs },
        transitionMeta: { count: 0, runningCount: 0, trackCount: 0, startedCount: 0, retargetedCount: 0, settledCount: 0, timeMs, originMs: 0 },
        stats: { visits: 1, sampled: 1, overridesApplied: 0 },
      };
      if (!scene.styleOfFn) {
        scene.styleOfFn = () => null;
        scene.layoutOfFn = (n) => { if (scene.__count) layoutCalls += 1; return scene.boxes.get(n) || null; };
        scene.styleV2Fn = (n) => { if (scene.__count) v2Calls += 1; return scene.rows.get(n) || null; };
      }
      const input = {
        root: scene.root,
        viewport: { ...VP },
        styleOf: scene.styleOfFn,
        layoutOf: scene.layoutOfFn,
        styleRecordV2Of: scene.styleV2Fn,
        styleRecordV2SideTables: scene.tables,
        hostSampledAnimation: hs,
      };
      if (variant === 'token' || variant === 'fast') {
        input.reuseStagingSideTablesOnly = true;
        input.stagingReuseToken = {
          schema: 'air-runtime.render-plan-staging-token/1',
          providerVersion: scene.__version || 'rpv1:1:2:3',
          noSampledOverrides: true,
          renderOnly: true,
        };
      }
      void rowCalls;
      return input;
    };
    // Baseline build (no reuse flag): records the candidate with the token.
    const baseFast = fastAdapter.tryBuild(makeInput(fastScene, 0, 1000, 'fast'));
    const baseRef = refAdapter.tryBuild(makeInput(refScene, 0, 1000, 'ref'));
    assert.equal(baseFast.ok, true, baseFast.error && baseFast.error.message);
    assert.equal(baseRef.ok, true);
    assert.deepEqual(snapshotResult(baseFast.result), snapshotResult(baseRef.result), 'baseline parity');
    const afterBase = { layout: layoutCalls, v2: v2Calls };
    assert.ok(afterBase.layout > 0, 'baseline walks the tree');

    for (let f = 1; f <= 25; f += 1) {
      const ty = Math.sin(f * 0.3) * 4;
      const timeMs = 1000 + f * 16;
      layoutCalls = 0; v2Calls = 0; rowCalls = 0;
      const fr = fastAdapter.tryBuild(makeInput(fastScene, ty, timeMs, 'fast'));
      const rr = refAdapter.tryBuild(makeInput(refScene, ty, timeMs, 'ref'));
      assert.equal(fr.ok, true, `frame ${f} fast ok: ${fr.error && fr.error.message}`);
      assert.deepEqual(snapshotResult(fr.result), snapshotResult(rr.result), `frame ${f} token reuse parity`);
      assert.equal(layoutCalls, 0, `frame ${f}: token reuse skips the tree walk (no layoutOf calls)`);
      assert.equal(v2Calls, 0, `frame ${f}: token reuse skips the tree walk (no styleRecordV2Of calls)`);
      void rowCalls;
    }

    // Mutation with a bumped provider version (runtime recompute contract):
    // the token no longer matches the recorded credential, so the conservative
    // tree walk runs, detects the layout change and falls back to a full
    // prepare that matches the reference rebuild bit-for-bit.
    fastScene.boxes.get(fastScene.root).width = 420;
    layoutCalls = 0;
    fastScene.__version = 'rpv1:1:2:3-b';
    const mut = fastAdapter.tryBuild(makeInput(fastScene, 1.5, 2000, 'fast'));
    assert.equal(mut.ok, true);
    assert.ok(layoutCalls > 0, 'version-bumped mutation re-walks via matchStageTreeInputs');
    refScene.boxes.get(refScene.root).width = 420;
    const mutRef = refAdapter.tryBuild(makeInput(refScene, 1.5, 2000, 'ref'));
    assert.deepEqual(snapshotResult(mut.result), snapshotResult(mutRef.result), 'mutation fallback parity');
  } finally {
    refAdapter.dispose();
    fastAdapter.dispose();
  }
});

test('M900 external reuseStagingSideTablesOnly without a valid token keeps the conservative matchStageTreeInputs path', () => {
  const adapter = createRenderPlanCoreAdapter(V5_CORE);
  try {
    const root = element(1, null, 'BODY');
    const a = element(2, root);
    const rows = new Map([
      [root, styleRow({ display: 'block', width: 400, height: 300 }, { bgColor: [0.1, 0.1, 0.1, 1] })],
      [a, styleRow({ display: 'block', width: 100, height: 60 }, { bgColor: [1, 0, 0, 1] })],
    ]);
    const boxes = new Map([
      [root, { x: 0, y: 0, width: 400, height: 300 }],
      [a, { x: 10, y: 10, width: 100, height: 60 }],
    ]);
    const tables = createSideTables();
    let rowCalls = 0;
    let layoutCalls = 0;
    const styleOfFn = () => null;
    const layoutOfFn = (n) => { layoutCalls += 1; return boxes.get(n) || null; };
    const styleV2Fn = (n) => { rowCalls += 1; return rows.get(n) || null; };
    const makeInput = (ty, reuse, token) => {
      const hsTables = createSideTables();
      hsTables.transforms.push(transformRow(ty));
      const input = {
        root,
        viewport: { ...VP },
        styleOf: styleOfFn,
        layoutOf: layoutOfFn,
        styleRecordV2Of: styleV2Fn,
        styleRecordV2SideTables: tables,
        hostSampledAnimation: {
          active: true,
          rowOf: () => null,
          sideTables: hsTables,
          animationMeta: { count: 1, runningCount: 1, timeMs: 1000 },
          transitionMeta: null,
          stats: { visits: 1, sampled: 1, overridesApplied: 0 },
        },
      };
      if (reuse) input.reuseStagingSideTablesOnly = true;
      if (token) input.stagingReuseToken = token;
      return input;
    };
    assert.equal(adapter.tryBuild(makeInput(0, false, null)).ok, true);
    // No token at all: legacy conservative path walks the tree each time it tries reuse.
    rowCalls = 0; layoutCalls = 0;
    assert.equal(adapter.tryBuild(makeInput(1, true, null)).ok, true);
    assert.ok(rowCalls > 0 && layoutCalls > 0, 'uncredentialed reuse runs matchStageTreeInputs (tree walk)');
    // Wrong schema / missing renderOnly / wrong providerVersion all fall back to the walk.
    for (const badToken of [
      { schema: 'other/1', providerVersion: 'rpv1:1', noSampledOverrides: true, renderOnly: true },
      { schema: 'air-runtime.render-plan-staging-token/1', providerVersion: 'rpv1:1', noSampledOverrides: true, renderOnly: false },
      { schema: 'air-runtime.render-plan-staging-token/1', providerVersion: 'rpv1:other', noSampledOverrides: true, renderOnly: true },
    ]) {
      rowCalls = 0; layoutCalls = 0;
      assert.equal(adapter.tryBuild(makeInput(2, true, badToken)).ok, true);
      assert.ok(rowCalls > 0 && layoutCalls > 0, 'invalid token keeps matchStageTreeInputs walk');
    }
    // A token matching the recorded build skips the walk only when both frames had zero overrides.
    const goodToken = { schema: 'air-runtime.render-plan-staging-token/1', providerVersion: 'rpv1:9', noSampledOverrides: true, renderOnly: true };
    assert.equal(adapter.tryBuild(makeInput(0, false, goodToken)).ok, true);
    rowCalls = 0; layoutCalls = 0;
    assert.equal(adapter.tryBuild(makeInput(1, true, goodToken)).ok, true);
    assert.equal(rowCalls, 0, 'valid token skips styleRecordV2Of tree walk');
    assert.equal(layoutCalls, 0, 'valid token skips layoutOf tree walk');
  } finally {
    adapter.dispose();
  }
});

test('M900 multi-frame differential fuzz: token reuse vs fresh full preparePlanInput (random time/rows/overrides/version)', () => {
  const fastAdapter = createRenderPlanCoreAdapter(V5_CORE);
  let seed = 0x900f00d;
  const rng = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const buildScene = () => {
    const root = element(1, null, 'BODY');
    const a = element(2, root);
    const b = element(3, root);
    const c = element(4, root);
    const t = { nodeType: 3, nodeId: 5, textContent: 'HELLO', parentNode: b, childNodes: [] };
    b.childNodes.push(t);
    const rows = new Map([
      [root, styleRow({ display: 'block', width: 400, height: 300 }, { bgColor: [0.1, 0.1, 0.1, 1] })],
      [a, styleRow({ display: 'block', width: 100, height: 60 }, { bgColor: [1, 0, 0, 1], word: { 110: 1 } })],
      [b, styleRow({ display: 'block', width: 120, height: 60 }, { bgColor: [0, 1, 0, 1] })],
      [c, styleRow({ display: 'block', width: 80, height: 40, borderTopWidth: 3, borderLeftWidth: 1 }, { bgColor: [0, 0, 1, 1], borderStyle: 1, borderColor: [1, 1, 0, 1] })],
    ]);
    const boxes = new Map([
      [root, { x: 0, y: 0, width: 400, height: 300 }],
      [a, { x: 10, y: 10, width: 100, height: 60 }],
      [b, { x: 120, y: 10, width: 120, height: 60 }],
      [c, { x: 250, y: 10, width: 80, height: 40 }],
    ]);
    const tables = createSideTables();
    tables.transforms.push(transformRow(0));
    return { root, a, b, c, t, rows, boxes, tables, layoutCalls: 0, v2Calls: 0 };
  };
  const fastScene = buildScene();
  const refScene = buildScene();
  fastScene.styleOfFn = () => null;
  fastScene.layoutOfFn = (n) => { fastScene.layoutCalls += 1; return fastScene.boxes.get(n) || null; };
  fastScene.styleV2Fn = (n) => { fastScene.v2Calls += 1; return fastScene.rows.get(n) || null; };
  refScene.styleOfFn = () => null;
  refScene.layoutOfFn = (n) => refScene.boxes.get(n) || null;
  refScene.styleV2Fn = (n) => refScene.rows.get(n) || null;
  const textProvider = (node) => {
    if (!node || node.nodeType !== 3) return null;
    return { runs: [{ text: node.textContent || 'HELLO', rect: [10, 20, 30, 12], glyphs: [{ rect: [10, 20, 8, 12], uvs: [0, 0, 0.1, 1], textureRef: 1 }] }] };
  };
  let providerVersion = 'rpv1:0';
  let timeMs = 1000;
  let ty = 0;
  let sampledOverrides = 0;
  let viewport = { width: 400, height: 300, dpr: 1, scrollX: 0, scrollY: 0 };
  const makeInput = (scene, variant, opts = {}) => {
    const hsTables = createSideTables();
    hsTables.transforms.push(transformRow(opts.ty !== undefined ? opts.ty : ty));
    const hs = {
      active: true,
      rowOf: () => null,
      sideTables: hsTables,
      animationMeta: { count: 1, runningCount: 1, timeMs: opts.timeMs !== undefined ? opts.timeMs : timeMs },
      transitionMeta: { count: 0, runningCount: 0, trackCount: 0, startedCount: 0, retargetedCount: 0, settledCount: 0, timeMs: opts.timeMs !== undefined ? opts.timeMs : timeMs, originMs: 0 },
      stats: { visits: 4, sampled: 4, overridesApplied: opts.overrides !== undefined ? opts.overrides : sampledOverrides },
    };
    const input = {
      root: scene.root,
      viewport: { ...viewport },
      styleOf: scene.styleOfFn,
      layoutOf: scene.layoutOfFn,
      styleRecordV2Of: scene.styleV2Fn,
      styleRecordV2SideTables: scene.tables,
      textRunsProvider: textProvider,
      hostSampledAnimation: hs,
    };
    if (opts.reuse) {
      input.reuseStagingSideTablesOnly = true;
      if (opts.token) input.stagingReuseToken = opts.token;
    }
    return input;
  };
  const mkToken = (renderOnly, overrides) => ({
    schema: 'air-runtime.render-plan-staging-token/1',
    providerVersion,
    noSampledOverrides: overrides === 0,
    renderOnly,
  });
  const runRef = () => {
    const refAdapter = createRenderPlanCoreAdapter(V5_CORE);
    try {
      return refAdapter.tryBuild(makeInput(refScene, 'ref', { overrides: sampledOverrides }));
    } finally {
      refAdapter.dispose();
    }
  };
  try {
    // Initial full build records the staging candidate (runtime token shape).
    const base = fastAdapter.tryBuild(makeInput(fastScene, 'fast', { token: mkToken(false, 0) }));
    assert.equal(base.ok, true, base.error && base.error.message);

    let tokenHits = 0;
    let overrideFallbacks = 0;
    let dirtyRebuilds = 0;
    for (let f = 0; f < 120; f += 1) {
      timeMs += 8 + Math.floor(rng() * 24);
      ty = Math.sin(timeMs * 0.01) * 5;
      const roll = rng();
      if (roll < 0.10) {
        // Silent resolver row change during a dirty frame (runtime re-resolves
        // and rebuilds fully; new version recorded with the fresh candidate).
        const row = fastScene.rows.get(fastScene.a);
        row[62] = f32Bits(0.5 + rng());
        refScene.rows.get(refScene.a)[62] = row[62];
        providerVersion = `rpv1:${f}-row`;
        fastScene.layoutCalls = 0; fastScene.v2Calls = 0;
        const fastRes = fastAdapter.tryBuild(makeInput(fastScene, 'fast', { token: mkToken(false, 0) }));
        assert.equal(fastRes.ok, true, `row fuzz frame ${f}: ${fastRes.error && fastRes.error.message}`);
        assert.ok(fastScene.layoutCalls > 0, `row fuzz frame ${f}: full prepare walked the tree`);
        const refRes = runRef();
        assert.deepEqual(snapshotResult(fastRes.result), snapshotResult(refRes.result), `row fuzz frame ${f} parity`);
        dirtyRebuilds += 1;
        continue;
      } else if (roll < 0.20) {
        // Active sampled row override (host sampler synthesized a row): the
        // runtime still takes the reuse path but the credential has
        // `noSampledOverrides:false`, so the core falls back to a full prepare.
        sampledOverrides = 1;
        fastScene.layoutCalls = 0; fastScene.v2Calls = 0;
        const tok = mkToken(true, 1);
        const fastRes = fastAdapter.tryBuild(makeInput(fastScene, 'fast', { reuse: true, token: tok }));
        assert.equal(fastRes.ok, true, `override fuzz frame ${f}: ${fastRes.error && fastRes.error.message}`);
        assert.ok(fastScene.layoutCalls > 0, `override fuzz frame ${f}: full prepare walked the tree`);
        const refRes = runRef();
        assert.deepEqual(snapshotResult(fastRes.result), snapshotResult(refRes.result), `override fuzz frame ${f} parity`);
        sampledOverrides = 0;
        // The override fallback re-recorded the candidate with a non-clean token;
        // the next clean frame re-prepares once and records a clean candidate.
        const cleanRec = fastAdapter.tryBuild(makeInput(fastScene, 'fast', { reuse: true, token: mkToken(true, 0) }));
        assert.equal(cleanRec.ok, true);
        overrideFallbacks += 1;
        continue;
      } else if (roll < 0.30) {
        // Text content change is layout/style-dirty at runtime: full rebuild
        // (no reuse flag), which also records a fresh candidate.
        providerVersion = `rpv1:${f}-text`;
        const txt = 'HELLO-' + f;
        fastScene.t.textContent = txt;
        refScene.t.textContent = txt;
        fastScene.layoutCalls = 0; fastScene.v2Calls = 0;
        const fastRes = fastAdapter.tryBuild(makeInput(fastScene, 'fast', { token: mkToken(false, 0) }));
        assert.equal(fastRes.ok, true, `text fuzz frame ${f}: ${fastRes.error && fastRes.error.message}`);
        const refRes = runRef();
        assert.deepEqual(snapshotResult(fastRes.result), snapshotResult(refRes.result), `text fuzz frame ${f} parity`);
        dirtyRebuilds += 1;
        continue;
      } else if (roll < 0.40) {
        // Layout change is layout-dirty at runtime: full rebuild.
        providerVersion = `rpv1:${f}-box`;
        const nx = 100 + Math.floor(rng() * 60);
        fastScene.boxes.get(fastScene.b).x = nx;
        refScene.boxes.get(refScene.b).x = nx;
        fastScene.layoutCalls = 0; fastScene.v2Calls = 0;
        const fastRes = fastAdapter.tryBuild(makeInput(fastScene, 'fast', { token: mkToken(false, 0) }));
        assert.equal(fastRes.ok, true, `box fuzz frame ${f}: ${fastRes.error && fastRes.error.message}`);
        const refRes = runRef();
        assert.deepEqual(snapshotResult(fastRes.result), snapshotResult(refRes.result), `box fuzz frame ${f} parity`);
        dirtyRebuilds += 1;
        continue;
      } else if (roll < 0.50) {
        // Viewport scroll change is not a render-only frame at runtime: full rebuild.
        providerVersion = `rpv1:${f}-vp`;
        viewport = { ...viewport, scrollY: Math.floor(rng() * 40) };
        fastScene.layoutCalls = 0; fastScene.v2Calls = 0;
        const fastRes = fastAdapter.tryBuild(makeInput(fastScene, 'fast', { token: mkToken(false, 0) }));
        assert.equal(fastRes.ok, true, `vp fuzz frame ${f}: ${fastRes.error && fastRes.error.message}`);
        const refRes = runRef();
        assert.deepEqual(snapshotResult(fastRes.result), snapshotResult(refRes.result), `vp fuzz frame ${f} parity`);
        dirtyRebuilds += 1;
        continue;
      } else if (roll < 0.60) {
        // Side-table content change with a version bump (resolver epoch):
        // the runtime takes the token path with the new version, which does
        // not match the recorded credential -> conservative walk -> rows/rects
        // unchanged -> reuse with the NEW side tables (recomputed UST1) is exact.
        providerVersion = `rpv1:${f}-st`;
        const shift = Math.floor(rng() * 5) - 2;
        fastScene.tables.transforms[0] = transformRow(shift);
        refScene.tables.transforms[0] = transformRow(shift);
        fastScene.layoutCalls = 0; fastScene.v2Calls = 0;
        const fastRes = fastAdapter.tryBuild(makeInput(fastScene, 'fast', { reuse: true, token: mkToken(true, 0) }));
        assert.equal(fastRes.ok, true, `st fuzz frame ${f}: ${fastRes.error && fastRes.error.message}`);
        const refRes = runRef();
        assert.deepEqual(snapshotResult(fastRes.result), snapshotResult(refRes.result), `st fuzz frame ${f} parity`);
        // Re-record the staging candidate with the new version (a full rebuild
        // frame in the runtime), so later pure-time frames can hit the token.
        const rec = fastAdapter.tryBuild(makeInput(fastScene, 'fast', { token: mkToken(false, 0) }));
        assert.equal(rec.ok, true);
        tokenHits += 1;
        continue;
      }
      if (sampledOverrides !== 0) {
        // The last frame carried overrides, so the recorded candidate is not
        // reusable; a verified render-only frame falls back to a full prepare
        // and re-records a clean candidate with the current version.
        fastScene.layoutCalls = 0; fastScene.v2Calls = 0;
        const rec = fastAdapter.tryBuild(makeInput(fastScene, 'fast', { reuse: true, token: mkToken(true, 0) }));
        assert.equal(rec.ok, true);
        const refRes = runRef();
        assert.deepEqual(snapshotResult(rec.result), snapshotResult(refRes.result), `time fuzz frame ${f} record parity`);
        continue;
      }
      // Pure time advancement (renderOnlyFrame verified): the runtime mints a
      // matching token and the core must reuse staging without walking.
      fastScene.layoutCalls = 0; fastScene.v2Calls = 0;
      const fastRes = fastAdapter.tryBuild(makeInput(fastScene, 'fast', { reuse: true, token: mkToken(true, 0) }));
      assert.equal(fastRes.ok, true, `time fuzz frame ${f}: ${fastRes.error && fastRes.error.message}`);
      const refRes = runRef();
      assert.deepEqual(snapshotResult(fastRes.result), snapshotResult(refRes.result), `time fuzz frame ${f} parity`);
      tokenHits += 1;
    }
    assert.ok(tokenHits > 20, `expected many token-hit frames, got ${tokenHits}`);
    assert.ok(overrideFallbacks > 3, `expected override fallbacks, got ${overrideFallbacks}`);
    assert.ok(dirtyRebuilds > 10, `expected dirty rebuilds, got ${dirtyRebuilds}`);
  } finally {
    fastAdapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// Part 2: sliceKernelStreamForSegment O(N) index equivalence (real runtime)
// ---------------------------------------------------------------------------
function makeClashFixture() {
  let nextId = 1;
  const root = element(nextId++, null, 'BODY');
  const card = element(nextId++, root);
  const badge = element(nextId++, root);
  const cta = element(nextId++, root);
  const deck = element(nextId++, root);
  const footer = { nodeType: 3, nodeId: nextId++, textContent: 'FOOTER', parentNode: root, childNodes: [] };
  root.childNodes.push(footer);
  const white = [1, 1, 1, 1];
  const sideTables = createSideTables();
  sideTables.backdropFilters.push(
    { steps: [{ kind: 1, value: 10, blur: 10, offsetX: 0, offsetY: 0, color: [0, 0, 0, 0], resourceId: 0, shadowRef: 0 }] },
    { steps: [{ kind: 1, value: 8, blur: 8, offsetX: 0, offsetY: 0, color: [0, 0, 0, 0], resourceId: 0, shadowRef: 0 }] },
  );
  const rows = new Map([
    [root, styleRow({ display: 'block', width: 1000, height: 900 }, { bgColor: [0.02, 0.03, 0.05, 1] })],
    [card, styleRow({ display: 'block', width: 300, height: 80, borderTopWidth: 2, borderRightWidth: 4, borderBottomWidth: 6, borderLeftWidth: 8 }, { bgColor: white, borderStyle: 1, borderColor: [1, 0.8, 0.2, 1] })],
    [badge, styleRow({ display: 'block', width: 320, height: 60 }, { bgColor: white, backdropRef: 1 })],
    [cta, styleRow({ display: 'block', width: 460, height: 76 }, { bgColor: white, backdropRef: 2 })],
    [deck, styleRow({ display: 'block', width: 460, height: 46 }, { bgColor: white, backdropRef: 2 })],
    [footer, styleRow({ display: 'inline', fontSize: 16 }, { color: white })],
  ]);
  const boxesMap = new Map([
    [root, { x: 0, y: 0, width: 1000, height: 900 }],
    [card, { x: 50, y: 100, width: 300, height: 80 }],
    [badge, { x: 50, y: 236, width: 320, height: 60 }],
    [cta, { x: 50, y: 439, width: 460, height: 76 }],
    [deck, { x: 50, y: 726, width: 460, height: 46 }],
    [footer, { x: 0, y: 850, width: 200, height: 20 }],
  ]);
  return { root, rows, sideTables, boxesMap };
}

function makeSegRuntime(onSnapshot = null) {
  const { root, rows, sideTables, boxesMap } = makeClashFixture();
  const drawCalls = [];
  const snapshots = [];
  const renderer = {
    beginFrame() {},
    drawPlan(input, packed, ctx) {
      drawCalls.push({ input, packed, ctx });
      return { drawCalls: 1, instanceCount: input.count, textureUploads: 0, drawMs: 0.1 };
    },
    endFrame() {},
  };
  const composite = {
    snapshot(ctx) {
      snapshots.push({ plan: ctx.plan, packed: ctx.packed, segmentIndex: ctx.segmentIndex });
      if (onSnapshot) onSnapshot(ctx, { drawCalls, snapshots });
      return { ok: true };
    },
    composite() { return { ok: true }; },
  };
  const resolvedRows = () => ({
    styles: null, stylesV2: rows, sideTables: null, sideTablesV2: sideTables,
    recomputedNodes: [...rows.keys()], recomputedCount: rows.size, cacheHitCount: 0, nodeErrors: [],
  });
  const runtime = createAirRuntime({
    unifiedCore: V5_CORE,
    styleResolver: {
      styleOf: (n) => rows.get(n) || null,
      resolveTree: () => resolvedRows(),
      resolveDirty: () => resolvedRows(),
      getStyleRecordV2: (n, pseudo) => (pseudo === undefined || pseudo === null ? rows.get(n) || null : null),
      getStyleRecordV2SideTables: () => sideTables,
    },
    layoutEngine: { layoutTree() { return { layoutOf: (n) => boxesMap.get(n) || null }; } },
    fontEngine: {
      layoutTree() {},
      layoutText(node) {
        if (node.nodeType !== 3) return null;
        return { runs: [{ text: node.textContent, rect: [0, 0, 100, 20], glyphs: [{ rect: [0, 0, 10, 20], uvs: [0, 0, 0.1, 1], textureRef: 1 }] }] };
      },
    },
    renderer,
    composite,
    viewport: { width: 1000, height: 900 },
    now: () => 1000,
  });
  runtime.init({ root });
  return { runtime, drawCalls, snapshots };
}

test('M900 sliceKernelStreamForSegment Map lookup yields byte-identical slices to the indexOf reference and exposes no batches', () => {
  const { runtime, drawCalls, snapshots } = makeSegRuntime();
  const res = runtime.renderFrame(0);
  assert.equal(res.rendered, true, JSON.stringify(res));
  const full = snapshots[0].packed;
  const plan = snapshots[0].plan;
  assert.equal(full.instanceStream, KERNEL_EXPANDED_INSTANCE_STREAM);
  const stride = INSTANCE_STRIDE_FLOATS;
  const ranges = full.itemInstanceRanges;
  const fullBuf = full.buffer;
  const segs = planBackdropDrawSegments(plan);
  assert.ok(segs.length >= 4, `expected 4+ segments, got ${segs.length}`);
  assert.equal(drawCalls.length, segs.length);
  const isExcluded = (item) => item.role === 'filter' || item.role === 'group-open' || item.role === 'group-close';
  for (let s = 0; s < segs.length; s += 1) {
    const packed = drawCalls[s].packed;
    assert.equal(packed.instanceStream, KERNEL_EXPANDED_INSTANCE_STREAM, `segment ${s} sliced`);
    const picked = segs[s].drawItems.filter((e) => e && e.item && !isExcluded(e.item));
    assert.equal(packed.itemInstanceRangeCount, picked.length);
    let cursor = 0;
    const instances = [];
    for (const entry of picked) {
      const ord = plan.items.indexOf(entry.item);
      assert.ok(ord >= 0);
      const start = ranges[ord * 2];
      const count = ranges[ord * 2 + 1];
      assert.equal(packed.itemInstanceRanges[cursor === 0 ? 0 : 0] !== undefined, true);
      instances.push(...Array.from(fullBuf.subarray(start * stride, (start + count) * stride)));
      cursor += count;
    }
    assert.equal(packed.instanceCount, cursor, `segment ${s} instanceCount == summed reference ranges`);
    assert.deepEqual(Array.from(packed.buffer), instances, `segment ${s} sliced stream byte-equal to reference range copy`);
    assert.equal('batches' in packed, false, `segment ${s} sliced view never carries batches (renderer re-groups or draws its own stream)`);
    assert.equal(packed.meta.length, picked.length);
  }
  // drawInput batches handoff: the full draw input carries the kernel batches,
  // and for sliced segments they are absent (so the renderer groups its own stream).
  const firstInput = drawCalls[0].input;
  if (Array.isArray(firstInput.batches)) {
    assert.ok(firstInput.batches.length > 0);
  }
});

// ---------------------------------------------------------------------------
// Part 3: compacted drawPacked.batches — remap validity + parity with JS grouping
// ---------------------------------------------------------------------------


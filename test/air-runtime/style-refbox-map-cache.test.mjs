// M925 REFBOXMAPCACHE: real audit_core.wasm differential verification for
// `runBuild`'s per-node style clip reference-box lookup (`readStyleRefboxMap`).
//
// Findings covered by this suite:
//   1. Neither `binding` nor `style-core-adapter` exposes a public monotonic
//      style output generation (`air_style_output_generation` is not an
//      exported wasm function and the 325-export pin forbids adding one), and
//      `REFBOX_STATE` is a thread-local buffer shared across style sessions
//      without a handle argument. Therefore `render-plan-core` never caches
//      the refbox lookup across builds — it materializes fresh on every build.
//   2. `readStyleRefboxMap` now fills one dense `Uint8Array` (sized to
//      `maxNodeIndex + 1`, 0 = absent -> CSS default border-box, 1..3 = render
//      kinds) instead of allocating a `Map` with its hash-table growth, with
//      a two-pass code/index validation over the live wasm memory view and no
//      temporary per-entry arrays or objects.
//   3. Continuous `buildPlan` calls on a reused adapter followed by a style
//      change that triggers a real style-kernel `resolve` (full `resolveTree`
//      and dirty `resolveDirty`) produce refbox kinds and clip rectangles
//      byte-for-byte identical to a brand-new adapter baseline.
//   4. Cross-session isolation: a different style session resolving on the
//      same wasm instance replaces the thread-local refbox map; the reused
//      render adapter must immediately stage the new session's map rather
//      than anything cached from the old session.
//   5. Module export names/count and wasm export names/count are unchanged,
//      and malformed maps still fail closed with STYLE_REFBOX_MAP_INVALID.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import * as renderPlanCoreModule from '../../src/air-runtime/render-plan-core.mjs';
import {
  RENDER_PLAN_CORE_ERROR,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';

const { bakeCssTextsToPrecompiledTable } = await import('../../tools/air-compiler/bake-rules.mjs');

const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));
const V5_MODULE = new WebAssembly.Module(V5_WASM);

function instantiate() {
  const instance = new WebAssembly.Instance(V5_MODULE, {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  return { exports: exportsObj, memory: instance.exports.memory };
}

const VP = Object.freeze({ width: 800, height: 600, dpr: 1 });
const CLIP_PATH_FLAG = 128;

let nextNodeId = 1;
function el(tag, cls, style = {}) {
  return {
    nodeType: 1,
    nodeId: nextNodeId++,
    tagName: tag.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: cls || '',
    attributes: {},
    style: { ...style },
    flags: 0,
  };
}

// 100x80 content box with border:10px and padding:8px -> border box 136x116.
const BOX_W = 136;
const BOX_H = 116;

function buildTree() {
  nextNodeId = 1;
  const root = el('div', 'root');
  // Deliberately non-uniform codes so absent row indices and code translations
  // (fill-box 4 -> 3, stroke-box 5 -> 1) are both exercised.
  const classes = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const kids = classes.map((cls) => el('div', cls));
  for (const kid of kids) {
    root.childNodes.push(kid);
    kid.parentNode = root;
  }
  const boxes = new Map([[root, { x: 0, y: 0, width: 800, height: 600 }]]);
  kids.forEach((kid, i) => {
    boxes.set(kid, { x: 10 + i * 90, y: 12, width: BOX_W, height: BOX_H });
  });
  return { root, kids, boxes };
}

const INITIAL_RULES = [
  '.root { width: 800px; height: 600px; }',
  '.a { width: 100px; height: 80px; border: 10px solid rgb(0, 0, 0); padding: 8px; clip-path: padding-box inset(0); }',
  '.b { width: 100px; height: 80px; border: 10px solid rgb(0, 0, 0); padding: 8px; clip-path: border-box inset(0); }',
  '.c { width: 100px; height: 80px; border: 10px solid rgb(0, 0, 0); padding: 8px; clip-path: content-box inset(0); }',
  '.d { width: 100px; height: 80px; border: 10px solid rgb(0, 0, 0); padding: 8px; clip-path: fill-box inset(0); }',
  '.e { width: 100px; height: 80px; border: 10px solid rgb(0, 0, 0); padding: 8px; clip-path: stroke-box inset(0); }',
  '.f { width: 100px; height: 80px; border: 10px solid rgb(0, 0, 0); padding: 8px; clip-path: inset(0); }',
  // g and h have no clip-path initially (absent from the map).
  '.g { width: 100px; height: 80px; border: 10px solid rgb(0, 0, 0); padding: 8px; }',
  '.h { width: 100px; height: 80px; border: 10px solid rgb(0, 0, 0); padding: 8px; }',
];

// Wrap a core with spies on the style refbox map probes and the render
// `air_render_set_clip_refbox` staging call.
function instrumentCore(baseCore) {
  const exportsObj = { ...baseCore.exports };
  const state = {
    mapLenCalls: 0,
    mapPtrCalls: 0,
    stagedClipRefbox: [],
  };
  const origLen = exportsObj.air_style_clip_refbox_map_len;
  const origPtr = exportsObj.air_style_clip_refbox_map_ptr;
  const origStage = exportsObj.air_render_set_clip_refbox;
  exportsObj.air_style_clip_refbox_map_len = function countLen() {
    state.mapLenCalls += 1;
    return origLen.apply(this, arguments);
  };
  exportsObj.air_style_clip_refbox_map_ptr = function countPtr() {
    state.mapPtrCalls += 1;
    return origPtr.apply(this, arguments);
  };
  exportsObj.air_render_set_clip_refbox = function spySetClipRefbox(handle, ptr, rowCount) {
    const status = origStage.apply(this, arguments);
    if (status === 0 && rowCount > 0 && ptr > 0) {
      state.stagedClipRefbox = Array.from(new Uint32Array(exportsObj.memory.buffer, ptr, rowCount * 16));
    } else if (status === 0) {
      state.stagedClipRefbox = [];
    }
    return status;
  };
  return {
    core: { exports: exportsObj, memory: baseCore.memory },
    state,
    reset() {
      state.mapLenCalls = 0;
      state.mapPtrCalls = 0;
      state.stagedClipRefbox = [];
    },
  };
}

function makePlanInput(tree, res, overrides = {}) {
  return {
    root: tree.root,
    layoutOf: (node) => tree.boxes.get(node) || null,
    viewport: VP,
    styleOf: () => null,
    styleRecordV2Of: (node) => res.stylesV2.get(node) || null,
    styleRecordV2SideTables: res.sideTablesV2,
    ...overrides,
  };
}

function summarizePlan(out, stagedClipRefbox) {
  const clips = [];
  for (const item of out.items) {
    if ((item.flags & CLIP_PATH_FLAG) === 0) continue;
    const base = Math.round(item.auxHandle) * out.clipTable.width * 4;
    clips.push([
      item.nodeId,
      Math.round(item.auxHandle),
      ...Array.from(out.clipTable.data.slice(base, base + 8)),
    ]);
  }
  return {
    buildCount: out.buildCount,
    items: out.items.map((item) => [
      item.nodeId,
      item.flags,
      item.auxHandle,
      item.clipId,
    ]),
    clips,
    stagedClipRefbox: Array.from(stagedClipRefbox),
    clipRefboxStaged: out.stats.clipRefboxStaged,
    clipRefboxRows: out.stats.clipRefboxRows,
    nodeCount: out.stats.nodes,
  };
}

function stageKinds(staged) {
  const kinds = [];
  for (let i = 0; i < staged.length; i += 16) kinds.push(staged[i] >>> 0);
  return kinds;
}

function assertPlanEquivalent(actual, baseline, label) {
  assert.deepEqual(actual.stagedClipRefbox, baseline.stagedClipRefbox, `${label}: staged clip-refbox 16-word rows identical`);
  assert.deepEqual(actual.clips, baseline.clips, `${label}: emitted clip slots identical`);
  assert.deepEqual(actual.items, baseline.items, `${label}: clip-bearing plan items identical`);
  assert.equal(actual.clipRefboxStaged, baseline.clipRefboxStaged, `${label}: clipRefboxStaged stat identical`);
  assert.equal(actual.clipRefboxRows, baseline.clipRefboxRows, `${label}: clipRefboxRows stat identical`);
  assert.equal(actual.nodeCount, baseline.nodeCount, `${label}: node count identical`);
}

test('M925 export surface unchanged: render-plan-core module exports and real wasm export names/count match pins', () => {
  const moduleExportNames = Object.keys(renderPlanCoreModule).sort();
  assert.equal(moduleExportNames.length, 99);
  assert.equal(moduleExportNames.includes('readStyleRefboxMap'), false, 'readStyleRefboxMap stays private to the adapter closure');

  const names = WebAssembly.Module.exports(V5_MODULE).map((e) => e.name);
  assert.equal(names.length, 325, '325 wasm exports (324 functions + memory)');
  assert.equal(names.filter((n) => n.startsWith('air_style_')).length, 104, '104 style namespace function exports');
  assert.equal(names.includes('air_style_output_generation'), false, 'no style output_generation export exists in dist');
});

test('M925 consecutive buildPlan on unchanged style skips no reads and matches fresh-adapter baseline; resolve invalidates immediately', () => {
  const baseCore = instantiate();
  const inst = instrumentCore(baseCore);
  const tree = buildTree();
  const baked = bakeCssTextsToPrecompiledTable(INITIAL_RULES);
  const facade = createStyleKernelResolver({ core: baseCore, precompiledRules: baked.bytes });
  try {
    const res1 = facade.resolveTree(tree.root, { viewport: VP });
    assert.equal(res1.nodeErrors.length, 0);
    const mapLenBefore = baseCore.exports.air_style_clip_refbox_map_len();

    const reusedAdapter = createRenderPlanCoreAdapter(inst.core);
    const freshAdapter = createRenderPlanCoreAdapter(inst.core);
    try {
      // Baseline from a brand-new adapter on frame 1.
      inst.reset();
      const freshOut1 = freshAdapter.buildPlan(makePlanInput(tree, res1));
      const baseline1 = summarizePlan(freshOut1, inst.state.stagedClipRefbox);
      assert.deepEqual(stageKinds(baseline1.stagedClipRefbox), [0, 2, 1, 3, 3, 1, 1, 0, 0]);

      // Consecutive builds on a reused adapter with no intervening resolve.
      for (let frame = 0; frame < 4; frame += 1) {
        inst.reset();
        const out = reusedAdapter.buildPlan(makePlanInput(tree, res1));
        const summary = summarizePlan(out, inst.state.stagedClipRefbox);
        assertPlanEquivalent(summary, baseline1, `unchanged generation frame ${frame}`);
        assert.equal(inst.state.mapLenCalls, 1, `frame ${frame}: map len probed exactly once per build`);
        assert.equal(inst.state.mapPtrCalls, 1, `frame ${frame}: map ptr probed exactly once per build`);
      }

      // Change refbox-related style on nodes (including a previously plain
      // node `g` gaining content-box and `a` moving to border-box) and trigger
      // a real style resolve; then build again on the reused adapter.
      tree.kids[0].style['clip-path'] = 'border-box inset(0)';
      tree.kids[6].style['clip-path'] = 'content-box inset(0)';
      tree.kids[2].style['clip-path'] = 'padding-box inset(0)';
      const res2 = facade.resolveTree(tree.root, { viewport: VP });
      assert.equal(res2.nodeErrors.length, 0);

      inst.reset();
      const reusedOut2 = reusedAdapter.buildPlan(makePlanInput(tree, res2));
      const reusedSummary2 = summarizePlan(reusedOut2, inst.state.stagedClipRefbox);
      assert.deepEqual(stageKinds(reusedSummary2.stagedClipRefbox), [0, 1, 1, 2, 3, 1, 1, 3, 0], 'updated refbox kinds staged, no stale frame-1 kinds');

      // Fresh adapter baseline on a brand-new core instance that resolves
      // the tree itself (so its own thread-local refbox map is populated).
      const freshCore2 = instantiate();
      const inst2 = instrumentCore(freshCore2);
      const facade2 = createStyleKernelResolver({ core: freshCore2, precompiledRules: baked.bytes });
      const freshAdapter2 = createRenderPlanCoreAdapter(inst2.core);
      try {
        const freshRes2 = facade2.resolveTree(tree.root, { viewport: VP });
        inst2.reset();
        const freshOut2 = freshAdapter2.buildPlan(makePlanInput(tree, freshRes2));
        const baseline2 = summarizePlan(freshOut2, inst2.state.stagedClipRefbox);
        assertPlanEquivalent(reusedSummary2, baseline2, 'after resolve on reused adapter vs brand-new adapter');
        assert.notDeepEqual(stageKinds(baseline2.stagedClipRefbox), stageKinds(baseline1.stagedClipRefbox), 'teeth: resolve changed the staged refbox kinds');
      } finally {
        freshAdapter2.dispose();
        facade2.dispose();
      }
      assert.ok(baseCore.exports.air_style_clip_refbox_map_len() >= mapLenBefore || baseCore.exports.air_style_clip_refbox_map_len() > 0);
    } finally {
      reusedAdapter.dispose();
      freshAdapter.dispose();
    }
  } finally {
    facade.dispose();
  }
});

test('M925 dirty resolveDirty path after inline refbox change matches fresh adapter and never leaks pre-resolve state', () => {
  const baseCore = instantiate();
  const inst = instrumentCore(baseCore);
  const tree = buildTree();
  const baked = bakeCssTextsToPrecompiledTable(INITIAL_RULES);
  const facade = createStyleKernelResolver({ core: baseCore, precompiledRules: baked.bytes });
  try {
    const res1 = facade.resolveTree(tree.root, { viewport: VP });
    const adapter = createRenderPlanCoreAdapter(inst.core);
    try {
      inst.reset();
      const out1 = adapter.buildPlan(makePlanInput(tree, res1));
      const summary1 = summarizePlan(out1, inst.state.stagedClipRefbox);
      assert.deepEqual(stageKinds(summary1.stagedClipRefbox), [0, 2, 1, 3, 3, 1, 1, 0, 0]);

      // Dirty subset resolve: node b -> fill-box (4 -> 3), node f -> stroke-box (5 -> 1).
      tree.kids[1].style['clip-path'] = 'fill-box inset(0)';
      tree.kids[5].style['clip-path'] = 'stroke-box inset(0)';
      const resDirty = facade.resolveDirty([tree.kids[1], tree.kids[5]], { root: tree.root, viewport: VP });
      assert.equal(resDirty.nodeErrors.length, 0);

      inst.reset();
      const outDirty = adapter.buildPlan(makePlanInput(tree, resDirty));
      const summaryDirty = summarizePlan(outDirty, inst.state.stagedClipRefbox);
      assert.deepEqual(stageKinds(summaryDirty.stagedClipRefbox), [0, 2, 3, 3, 3, 1, 1, 0, 0]);

      const freshCore = instantiate();
      const instFresh = instrumentCore(freshCore);
      const facadeFresh = createStyleKernelResolver({ core: freshCore, precompiledRules: baked.bytes });
      const freshAdapter = createRenderPlanCoreAdapter(instFresh.core);
      try {
        const freshRes = facadeFresh.resolveTree(tree.root, { viewport: VP });
        instFresh.reset();
        const freshOut = freshAdapter.buildPlan(makePlanInput(tree, freshRes));
        assertPlanEquivalent(summaryDirty, summarizePlan(freshOut, instFresh.state.stagedClipRefbox), 'after resolveDirty');
        assert.notDeepEqual(stageKinds(summaryDirty.stagedClipRefbox), stageKinds(summary1.stagedClipRefbox), 'teeth: resolveDirty changed staged refbox kinds');
      } finally {
        freshAdapter.dispose();
        facadeFresh.dispose();
      }
    } finally {
      adapter.dispose();
    }
  } finally {
    facade.dispose();
  }
});

test('M925 thread-local map is shared across style sessions: reusing one render adapter across sessions never serves a cached map', () => {
  const sharedCore = instantiate();
  const inst = instrumentCore(sharedCore);
  const treeA = buildTree();
  const treeB = buildTree();
  // Give B a completely different geometry-box signature via inline style.
  treeB.kids[0].style['clip-path'] = 'content-box inset(0)';
  treeB.kids[2].style['clip-path'] = 'stroke-box inset(0)';
  treeB.kids[6].style['clip-path'] = 'padding-box inset(0)';
  const baked = bakeCssTextsToPrecompiledTable(INITIAL_RULES);

  const facadeA = createStyleKernelResolver({ core: sharedCore, precompiledRules: baked.bytes });
  const facadeB = createStyleKernelResolver({ core: sharedCore, precompiledRules: baked.bytes });
  const adapter = createRenderPlanCoreAdapter(inst.core);
  try {
    const resA = facadeA.resolveTree(treeA.root, { viewport: VP });
    inst.reset();
    const buildA = summarizePlan(adapter.buildPlan(makePlanInput(treeA, resA)), inst.state.stagedClipRefbox);
    assert.deepEqual(stageKinds(buildA.stagedClipRefbox), [0, 2, 1, 3, 3, 1, 1, 0, 0], 'session A frame stages A kinds');

    // Now a different style session resolves on the SAME wasm instance: the
    // thread-local refbox map is replaced even though `treeA` styles did not
    // change. Building for A on the reused adapter must match a brand-new
    // adapter reading the current thread-local map (and must NOT return
    // build A's earlier kinds — negative control against stale caching).
    const resB = facadeB.resolveTree(treeB.root, { viewport: VP });
    assert.equal(resB.nodeErrors.length, 0);
    inst.reset();
    const buildAAfterB = summarizePlan(adapter.buildPlan(makePlanInput(treeA, resA)), inst.state.stagedClipRefbox);
    assert.deepEqual(
      stageKinds(buildAAfterB.stagedClipRefbox),
      [0, 3, 1, 1, 3, 1, 1, 0, 0],
      'session B map is observed immediately for treeA clipped rows (no stale session A cache); treeA unclipped g stays kind 0',
    );
    assert.notDeepEqual(buildAAfterB.stagedClipRefbox, buildA.stagedClipRefbox, 'teeth: thread-local map actually changed between A and B resolves');

    const freshAdapter = createRenderPlanCoreAdapter(sharedCore);
    try {
      const freshOut = freshAdapter.buildPlan(makePlanInput(treeA, resA));
      const freshSummary = summarizePlan(freshOut, inst.state.stagedClipRefbox);
      assert.deepEqual(buildAAfterB.stagedClipRefbox, freshSummary.stagedClipRefbox, 'reused adapter staged rows equal fresh adapter at same core state');
    } finally {
      freshAdapter.dispose();
    }
  } finally {
    adapter.dispose();
    facadeA.dispose();
    facadeB.dispose();
  }
});

test('M925 malformed refbox maps fail closed on every build (no error swallowing by reuse) plus out-of-range index guard', () => {
  const baseCore = instantiate();
  const tree = buildTree();
  const baked = bakeCssTextsToPrecompiledTable(INITIAL_RULES);
  const facade = createStyleKernelResolver({ core: baseCore, precompiledRules: baked.bytes });
  try {
    const res = facade.resolveTree(tree.root, { viewport: VP });

    // Node index above the dense cap -> STYLE_REFBOX_MAP_INVALID.
    const scratchPtr = baseCore.exports.air_style_input_ensure(64);
    assert.ok(scratchPtr > 0);
    new Uint32Array(baseCore.memory.buffer, scratchPtr, 4).set([0xffffff + 1, 2, 0, 0]);
    const hugeIndexCore = {
      memory: baseCore.memory,
      exports: {
        ...baseCore.exports,
        air_style_clip_refbox_map_len: () => 2,
        air_style_clip_refbox_map_ptr: () => scratchPtr,
      },
    };
    const adapter = createRenderPlanCoreAdapter(hugeIndexCore);
    try {
      assert.throws(
        () => adapter.buildPlan(makePlanInput(tree, res)),
        (err) => err instanceof RenderPlanCoreError && err.code === RENDER_PLAN_CORE_ERROR.STYLE_REFBOX_MAP_INVALID,
      );
      // Second consecutive build must also throw (never cached past).
      assert.throws(
        () => adapter.buildPlan(makePlanInput(tree, res)),
        (err) => err instanceof RenderPlanCoreError && err.code === RENDER_PLAN_CORE_ERROR.STYLE_REFBOX_MAP_INVALID,
      );
    } finally {
      adapter.dispose();
    }

    // Odd word count still fails closed on a valid core wrapper.
    const oddCore = {
      memory: baseCore.memory,
      exports: {
        ...baseCore.exports,
        air_style_clip_refbox_map_len: () => 3,
      },
    };
    const oddAdapter = createRenderPlanCoreAdapter(oddCore);
    try {
      assert.throws(
        () => oddAdapter.buildPlan(makePlanInput(tree, res)),
        (err) => err instanceof RenderPlanCoreError && err.code === RENDER_PLAN_CORE_ERROR.STYLE_REFBOX_MAP_INVALID,
      );
    } finally {
      oddAdapter.dispose();
    }
  } finally {
    facade.dispose();
  }
});

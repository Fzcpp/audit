// M493: group-content flat-draw exclusion on every draw path.
//
// Root cause of the metro-dash `.hud` leak (opacity:0 group still visibly
// translucent): when the composite hook owns group content
// (`ownsGroupContent: true` + `applyGroups`), the renderer draw view must
// exclude items inside `plan.groups` ranges so group content is painted once,
// into the group FBO. The non-segment draw path and the `wholeDraw` shortcut
// discarded `excludeGroupContent`, so group interior items were ALSO drawn
// flat to the default framebuffer at full alpha. When the group FBO is
// skipped/transparent (opacity:0), that flat copy leaks on screen.
//
// These tests drive the production `createAirRuntime().renderFrame` with the
// real kernel style resolver + plan builder and assert on the packed instances
// handed to `renderer.drawPlan` and on the `applyGroups(ctx)` handoff.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';

// Distinctive stats reported by the fake group executor so the tests can prove
// the group FBO offscreen draw is folded into the frame totals (M555).
const GROUP_INSTANCE_COUNT = 1000;
const GROUP_DRAW_CALLS = 100;

const V5_WASM = new Uint8Array(
  readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
const V5_CORE = (() => {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(V5_WASM), {});
  return { exports: instance.exports, memory: instance.exports.memory };
})();

function el(nodeId, tagName = 'DIV') {
  return { nodeId, tagName, nodeType: 1, childNodes: [] };
}

// Tree: body(1) -> [group(2, opacity:0 + mix-blend-mode:multiply) -> child(3), sibling(4)]
// The group is executable (non-normal blend + opacity < 1), so the kernel
// emits plan.groups with itemStart=2, itemEnd=4 (child box included).
function buildTree() {
  const root = el(1, 'BODY');
  const grp = el(2);
  const child = el(3);
  const sib = el(4);
  grp.className = 'g';
  child.className = 'c';
  sib.className = 's';
  grp.childNodes = [child];
  root.childNodes = [grp, sib];
  for (const [parent, node] of [[grp, child], [root, grp], [root, sib]]) node.parentNode = parent;
  return { root, grp, child, sib };
}

function makeFixture({ ownsGroupContent, withSnapshot }) {
  const { root, grp, child, sib } = buildTree();
  const resolver = createKernelTestHarness([
    { selector: 'body', declarations: { display: 'block', width: '1000px', height: '900px', 'background-color': 'rgb(10, 10, 10)' } },
    {
      selector: '.g',
      declarations: {
        display: 'block', width: '200px', height: '100px', 'background-color': 'rgb(255, 0, 0)',
        opacity: '0', 'mix-blend-mode': 'multiply',
      },
    },
    { selector: '.c', declarations: { display: 'block', width: '100px', height: '50px', 'background-color': 'rgb(0, 0, 255)' } },
    { selector: '.s', declarations: { display: 'block', width: '100px', height: '50px', 'background-color': 'rgb(0, 255, 0)' } },
  ]);
  const styleRes = resolver.resolveTree(root, { viewport: { width: 1000, height: 900, dpr: 1 } });
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 1000, height: 900 }],
    [grp, { x: 10, y: 10, width: 200, height: 100 }],
    [child, { x: 20, y: 20, width: 100, height: 50 }],
    [sib, { x: 300, y: 10, width: 100, height: 50 }],
  ]);
  const draws = [];
  const applyCalls = [];
  const renderer = {
    beginFrame() {},
    drawPlan(input, packed) {
      draws.push({
        count: input.count,
        inputNodeIds: (input.items || []).map((item) => item.nodeId),
        packedNodeIds: (packed.meta || []).map((item) => item.nodeId),
        packedKinds: (packed.meta || []).map((item) => item.kind),
      });
      return { drawCalls: 1, instanceCount: input.count, textureUploads: 0, drawMs: 0.1 };
    },
    endFrame() {},
  };
  const composite = {
    ownsGroupContent,
    composite() { return { ok: true }; },
    applyGroups(ctx) {
      applyCalls.push({
        plan: ctx.plan,
        packed: ctx.packed,
        groups: ctx.groups,
      });
      return { ok: true, instanceCount: GROUP_INSTANCE_COUNT, drawCalls: GROUP_DRAW_CALLS };
    },
  };
  if (withSnapshot) composite.snapshot = () => ({ ok: true });
  const runtime = createAirRuntime({
    unifiedCore: V5_CORE,
    styleResolver: {
      styleOf: (n) => styleRes.stylesV2.get(n) || null,
      resolveTree: () => styleRes,
      resolveDirty: () => styleRes,
      getStyleRecordV2: (n, pseudo) => (pseudo === undefined || pseudo === null ? styleRes.stylesV2.get(n) || null : null),
      getStyleRecordV2SideTables: () => styleRes.sideTablesV2,
    },
    layoutEngine: { layoutTree() { return { layoutOf: (n) => boxes.get(n) || null }; } },
    fontEngine: { layoutTree() {}, layoutText() { return null; } },
    renderer,
    composite,
    viewport: { width: 1000, height: 900 },
    now: () => 1000,
  });
  runtime.init({ root });
  const result = runtime.renderFrame(0);
  resolver.dispose();
  return { result, draws, applyCalls };
}

test('M493: ownsGroupContent hook excludes group interior from the flat draw (non-segment path, no snapshot)', () => {
  const { result, draws, applyCalls } = makeFixture({ ownsGroupContent: true, withSnapshot: false });
  assert.equal(result.rendered, true, JSON.stringify(result));
  assert.ok(draws.length >= 1, 'renderer drew the frame');
  assert.equal(applyCalls.length, 1, 'applyGroups ran once for the executable group');

  const drawnIds = draws.flatMap((d) => d.packedNodeIds);
  assert.ok(drawnIds.includes(1), 'root background stays in the flat draw');
  assert.ok(drawnIds.includes(4), 'outside sibling stays in the flat draw');
  assert.ok(!drawnIds.includes(2), 'group node itself must NOT be drawn flat (painted in group FBO)');
  assert.ok(!drawnIds.includes(3), 'group child must NOT be drawn flat (painted in group FBO)');
  for (const d of draws) {
    assert.ok(!d.packedNodeIds.includes(2) && !d.packedNodeIds.includes(3), `flat draw packed group content: ${JSON.stringify(d.packedNodeIds)}`);
  }

  const ctx = applyCalls[0];
  assert.equal(ctx.groups.length, 1, 'applyGroups ctx carries the group descriptor');
  assert.equal(ctx.groups[0].nodeId, 2);
  assert.equal(ctx.groups[0].opacity, 0);
  const fullNodes = (ctx.plan.items || []).map((i) => i.nodeId);
  assert.ok(fullNodes.includes(2) && fullNodes.includes(3), 'applyGroups still receives the full plan with group content');

  // M555: the group FBO offscreen draw is folded into the frame totals.
  const flatInstances = draws.reduce((sum, d) => sum + d.count, 0);
  assert.equal(result.instanceCount, flatInstances + GROUP_INSTANCE_COUNT, 'frame instanceCount includes the group FBO offscreen draw');
  assert.equal(result.drawCalls, draws.length + GROUP_DRAW_CALLS, 'frame drawCalls includes the group FBO offscreen draw');
});

test('M493: ownsGroupContent hook excludes group interior from the flat draw (segmented path with snapshot, wholeDraw disabled)', () => {
  const { result, draws, applyCalls } = makeFixture({ ownsGroupContent: true, withSnapshot: true });
  assert.equal(result.rendered, true, JSON.stringify(result));
  assert.ok(draws.length >= 1, 'renderer drew the frame');
  assert.equal(applyCalls.length, 1, 'applyGroups ran once for the executable group');

  const drawnIds = draws.flatMap((d) => d.packedNodeIds);
  assert.ok(drawnIds.includes(4), 'outside sibling stays in the flat draw');
  assert.ok(!drawnIds.includes(2), 'group node must NOT be drawn flat');
  assert.ok(!drawnIds.includes(3), 'group child must NOT be drawn flat');
  for (const d of draws) {
    assert.ok(d.count === d.packedNodeIds.length, 'draw count matches packed meta');
  }
  const ctx = applyCalls[0];
  assert.equal(ctx.groups[0].opacity, 0);

  // M555: the group FBO offscreen draw is folded into the frame totals.
  const lastSegmentInstances = draws[draws.length - 1].count;
  assert.equal(result.instanceCount, lastSegmentInstances + GROUP_INSTANCE_COUNT, 'frame instanceCount includes the group FBO offscreen draw');
  assert.equal(result.drawCalls, draws.length + GROUP_DRAW_CALLS, 'frame drawCalls includes the group FBO offscreen draw');
});

test('M493: hooks without ownsGroupContent keep the legacy flat draw view (negative control)', () => {
  const { result, draws, applyCalls } = makeFixture({ ownsGroupContent: false, withSnapshot: false });
  assert.equal(result.rendered, true, JSON.stringify(result));
  assert.equal(applyCalls.length, 1, 'applyGroups still executes the group');
  assert.equal(draws.length, 1, 'legacy single draw');
  assert.equal(draws[0].count, 4, 'legacy hook draws all 4 instances flat (root, group, child, sibling)');
  assert.deepEqual(draws[0].inputNodeIds, [1, 2, 3, 4], 'legacy draw view keeps group content in the flat draw');
  assert.equal(result.instanceCount, draws[0].count + GROUP_INSTANCE_COUNT, 'frame instanceCount still folds the group FBO draw');
  assert.equal(result.drawCalls, draws.length + GROUP_DRAW_CALLS, 'frame drawCalls still folds the group FBO draw');
});

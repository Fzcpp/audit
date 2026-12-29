// M151: the runtime must adopt `stylesV2` / `sideTablesV2` from resolveTree /
// resolveDirty results and forward them into buildRenderPlan as
// `styleRecordV2Of` + `styleRecordV2SideTables`. The fixtures strip node
// stamps and empty the legacy v1 shadow table so a shadow item can only be
// painted when the v2 words + v2 side tables actually reach the plan builder.
import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import { buildRenderPlan } from '../../src/air-runtime/render-plan.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';

const VP = { width: 400, height: 300, dpr: 1 };
const RULES = [
  {
    selector: '.card',
    declarations: {
      'box-shadow': '2px 3px 4px 1px rgba(0, 0, 0, 0.5)',
    },
  },
];

function el(tagName, className, nodeId) {
  return {
    nodeType: 1,
    nodeId,
    tagName: tagName.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className,
    attributes: {},
    style: {},
    flags: 0,
  };
}

function buildScene() {
  const card1 = el('div', 'card', 2);
  const card2 = el('div', 'card', 3);
  const root = el('div', 'root', 1);
  root.childNodes.push(card1, card2);
  card1.parentNode = root;
  card2.parentNode = root;
  return { root, card1, card2 };
}

function makeRuntime(options = {}) {
  const scene = buildScene();
  const baseResolver = new StyleResolver();
  baseResolver.setRules(RULES);
  const boxes = new Map([
    [scene.root, { x: 0, y: 0, width: 400, height: 300 }],
    [scene.card1, { x: 10, y: 20, width: 100, height: 40 }],
    [scene.card2, { x: 10, y: 80, width: 100, height: 40 }],
  ]);
  const log = { resolveTree: 0, resolveDirty: 0, plans: [], results: [] };
  let lastResult = null;
  const styleResolver = {
    styleOf(node) {
      return lastResult && lastResult.styles ? lastResult.styles.get(node) || null : null;
    },
    resolveTree(rootNode, ctx) {
      log.resolveTree += 1;
      const result = baseResolver.resolveTree(rootNode, { viewport: ctx && ctx.viewport });
      if (options.stripStamps !== false) {
        delete scene.root.styleRecordV2;
        delete scene.card1.styleRecordV2;
        delete scene.card2.styleRecordV2;
      }
      lastResult = options.wrapResult
        ? options.wrapResult('resolveTree', result, scene, baseResolver)
        : result;
      log.results.push(lastResult);
      return lastResult;
    },
    resolveDirty(dirtyNodes, ctx) {
      log.resolveDirty += 1;
      const result = baseResolver.resolveDirty(dirtyNodes, { viewport: ctx && ctx.viewport });
      if (options.stripStamps !== false) {
        delete scene.root.styleRecordV2;
        delete scene.card1.styleRecordV2;
        delete scene.card2.styleRecordV2;
      }
      lastResult = options.wrapResult
        ? options.wrapResult('resolveDirty', result, scene, baseResolver)
        : result;
      log.results.push(lastResult);
      return lastResult;
    },
  };
  if (options.resolverExtras) Object.assign(styleResolver, options.resolverExtras);
  const layoutEngine = {
    layoutTree() {
      return { layoutOf: (node) => boxes.get(node) || null };
    },
  };
  const renderer = {
    drawPlan(plan) {
      log.plans.push(plan);
      return { drawCalls: 1, instanceCount: plan.items.length, textureUploads: 0 };
    },
  };
  let clock = 1000;
  const runtime = createAirRuntime({
    styleResolver,
    layoutEngine,
    renderer,
    platform: {
      now: () => {
        clock += 1;
        return clock;
      },
    },
    viewport: VP,
    ...(options.deps ? options.deps(scene, log) : {}),
  });
  return { runtime, scene, baseResolver, log, styleResolver };
}

function shadowItems(plan) {
  return plan.items.filter((item) => item.role === 'shadow');
}

function lastPlan(log) {
  return log.plans[log.plans.length - 1];
}

function legacyPlanFor(scene, result) {
  const boxes = new Map([
    [scene.root, { x: 0, y: 0, width: 400, height: 300 }],
    [scene.card1, { x: 10, y: 20, width: 100, height: 40 }],
    [scene.card2, { x: 10, y: 80, width: 100, height: 40 }],
  ]);
  const sideTables = { ...result.sideTables, shadows: [] };
  return buildRenderPlan({
    root: scene.root,
    styleOf: (node) => result.styles.get(node) || null,
    layoutOf: (node) => boxes.get(node) || null,
    sideTables,
    viewport: VP,
  });
}

test('runtime adopts resolveTree stylesV2/sideTablesV2 and forwards styleRecordV2Of + styleRecordV2SideTables', () => {
  const h = makeRuntime({
    wrapResult: (via, result) => ({
      styles: result.styles,
      // Legacy v1 side tables intentionally have no shadow row; the card shadow
      // can only come from the v2 side tables handed to buildRenderPlan.
      sideTables: { ...result.sideTables, shadows: [] },
      stylesV2: result.stylesV2,
      sideTablesV2: result.sideTablesV2,
    }),
  });
  assert.equal(h.runtime.init({ root: h.scene.root }).mounted, true);
  const frame = h.runtime.renderFrame(16);
  assert.equal(frame.rendered, true, frame.error || 'frame rendered');
  assert.equal(h.scene.card1.styleRecordV2, undefined, 'node v2 stamps are stripped');
  assert.equal(h.scene.card2.styleRecordV2, undefined, 'node v2 stamps are stripped');
  const plan = lastPlan(h.log);
  const shadows = shadowItems(plan);
  assert.equal(shadows.length, 2, 'v2 shadows row paints both cards from adopted stylesV2/sideTablesV2');
  assert.deepEqual(shadows.map((item) => item.nodeId).sort(), [h.scene.card1.nodeId, h.scene.card2.nodeId]);
  for (const item of shadows) assert.equal(item.extra[0], 4, 'shadow blur comes from the v2 row');
  const legacyPlan = legacyPlanFor(h.scene, h.log.results[0]);
  assert.equal(shadowItems(legacyPlan).length, 0, 'the legacy path alone paints no shadow (proves v2 was consumed)');
});

test('runtime adopts dirty-pass stylesV2/sideTablesV2 and merges partial maps instead of dropping earlier entries', () => {
  const h = makeRuntime({
    wrapResult: (via, result) => {
      if (via === 'resolveTree') {
        // Mount frame carries no v2 data yet.
        return {
          styles: result.styles,
          sideTables: { ...result.sideTables, shadows: [] },
          stylesV2: new Map(),
          sideTablesV2: { shadows: [] },
        };
      }
      // Dirty passes deliver the resolver's partial stylesV2 map (only the
      // visited dirty subtree) plus the full v2 side tables.
      return {
        styles: result.styles,
        sideTables: { ...result.sideTables, shadows: [] },
        stylesV2: result.stylesV2,
        sideTablesV2: result.sideTablesV2,
      };
    },
  });
  assert.equal(h.runtime.init({ root: h.scene.root }).mounted, true);
  assert.equal(h.runtime.renderFrame(16).rendered, true);
  assert.equal(shadowItems(lastPlan(h.log)).length, 0, 'mount frame has no v2 data');
  assert.equal(h.log.results[0].stylesV2.size, 0);

  h.runtime.handleDirty([{ node: h.scene.card1, mask: DIRTY.STYLE }]);
  const dirtyFrame = h.runtime.renderFrame(32);
  assert.equal(dirtyFrame.rendered, true, dirtyFrame.error || 'dirty frame rendered');
  assert.equal(h.log.resolveDirty, 1, 'incremental resolveDirty path ran');
  const partial = h.log.results[1].stylesV2;
  assert.equal(partial.has(h.scene.card1), true, 'dirty-pass stylesV2 carries the dirty card');
  assert.equal(partial.has(h.scene.card2), false, 'dirty-pass stylesV2 is partial (card2 absent)');
  assert.equal(partial.has(h.scene.root), false, 'dirty-pass stylesV2 is partial (root absent)');
  let shadows = shadowItems(lastPlan(h.log));
  assert.equal(shadows.length, 1, 'dirty card1 gets its v2 shadow row');
  assert.equal(shadows[0].nodeId, h.scene.card1.nodeId);

  h.runtime.handleDirty([{ node: h.scene.card2, mask: DIRTY.STYLE }]);
  assert.equal(h.runtime.renderFrame(48).rendered, true);
  shadows = shadowItems(lastPlan(h.log));
  assert.equal(shadows.length, 2, 'merged stylesV2 keeps card1 while adding dirty card2');
  assert.deepEqual(shadows.map((item) => item.nodeId).sort(), [h.scene.card1.nodeId, h.scene.card2.nodeId]);
});

test('runtime forwards deps.sideTablesV2 when v2 words come from node stamps (v1-only resolver results)', () => {
  const holder = { tables: null };
  const h = makeRuntime({
    stripStamps: false,
    deps: () => ({
      sideTablesV2: () => {
        assert.ok(holder.tables !== null, 'sideTablesV2 read after resolve');
        return holder.tables;
      },
    }),
    wrapResult: (via, result) => {
      holder.tables = result.sideTablesV2;
      return {
        styles: result.styles,
        sideTables: { ...result.sideTables, shadows: [] },
      };
    },
  });
  assert.equal(h.runtime.init({ root: h.scene.root }).mounted, true);
  const frame = h.runtime.renderFrame(16);
  assert.equal(frame.rendered, true, frame.error || 'frame rendered');
  assert.ok(h.scene.card1.styleRecordV2 instanceof Uint32Array, 'node kept its resolver v2 stamp');
  const shadows = shadowItems(lastPlan(h.log));
  assert.equal(shadows.length, 2, 'styleRecordV2SideTables reaches buildRenderPlan for stamped v2 words');
  for (const item of shadows) assert.equal(item.extra[0], 4);
});

test('render-only plan reuse rebuilds when the v2 side-table source changes', () => {
  const holder = { tables: null };
  const h = makeRuntime({
    stripStamps: false,
    deps: () => ({ sideTablesV2: () => holder.tables }),
    wrapResult: (via, result) => {
      holder.tables = result.sideTablesV2;
      return {
        styles: result.styles,
        sideTables: { ...result.sideTables, shadows: [] },
      };
    },
  });
  assert.equal(h.runtime.init({ root: h.scene.root }).mounted, true);
  assert.equal(h.runtime.renderFrame(16).rendered, true);
  assert.deepEqual(shadowItems(lastPlan(h.log)).map((item) => item.extra[0]), [4, 4]);

  holder.tables = {
    ...holder.tables,
    shadows: holder.tables.shadows.map((row) => ({
      ...row,
      layers: row.layers.map((layer) => ({ ...layer, blur: 9 })),
    })),
  };
  h.runtime.markRenderOnlyDirty('v2-side-tables-swap');
  assert.equal(h.runtime.renderFrame(32).rendered, true);
  assert.deepEqual(
    shadowItems(lastPlan(h.log)).map((item) => item.extra[0]),
    [9, 9],
    'swap v2 side-table sources invalidate the clean render-only plan cache',
  );
});

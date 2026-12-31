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
  const log = { resolveTree: 0, resolveDirty: 0, plans: [], results: [], layoutOptions: [] };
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
  if (options.resolverExtras) {
    Object.assign(
      styleResolver,
      typeof options.resolverExtras === 'function'
        ? options.resolverExtras(baseResolver, scene)
        : options.resolverExtras,
    );
  }
  const layoutEngine = {
    layoutTree(rootNode, options) {
      log.layoutOptions.push(options);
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
    renderPlanMode: 'js',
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
    styleOf: () => null,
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

test('runtime forwards deps.sideTablesV2 when v2 words come from the getStyleRecordV2 hook (v1-only styles result)', () => {
  const holder = { tables: null };
  const h = makeRuntime({
    resolverExtras: (baseResolver) => ({
      getStyleRecordV2: (node, pseudo) => baseResolver.getStyleRecordV2(node, pseudo),
    }),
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
  assert.equal(h.scene.card1.styleRecordV2, undefined, 'node v2 stamps are stripped');
  const shadows = shadowItems(lastPlan(h.log));
  assert.equal(shadows.length, 2, 'styleRecordV2SideTables reaches buildRenderPlan for hook v2 words');
  for (const item of shadows) assert.equal(item.extra[0], 4);
});

test('render-only plan reuse rebuilds when the v2 side-table source changes', () => {
  const holder = { tables: null };
  const h = makeRuntime({
    resolverExtras: (baseResolver) => ({
      getStyleRecordV2: (node, pseudo) => baseResolver.getStyleRecordV2(node, pseudo),
    }),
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

test('resolver getStyleRecordV2 null is authoritative and node stamps are never consulted (S6-4a)', () => {
  const v1Only = (result) => ({
    styles: result.styles,
    sideTables: { ...result.sideTables, shadows: [] },
  });
  // S6-4a: node.styleRecordV2 stamps are retired. Even with no getStyleRecordV2
  // hook and stamps left on the nodes, only adopted stylesV2 / the v2 hook supply v2 rows.
  const control = makeRuntime({
    stripStamps: false,
    resolverExtras: (baseResolver) => ({
      getStyleRecordV2SideTables: () => baseResolver.getStyleRecordV2SideTables(),
    }),
    wrapResult: (via, result) => v1Only(result),
  });
  assert.equal(control.runtime.init({ root: control.scene.root }).mounted, true);
  assert.equal(control.runtime.renderFrame(16).rendered, true);
  assert.ok(control.scene.card1.styleRecordV2 instanceof Uint32Array, 'stale node stamp is present');
  assert.equal(shadowItems(lastPlan(control.log)).length, 0, 'control: node stamps are ignored (S6-4a)');

  // With a resolver hook, null/undefined means "no v2 record for this node":
  // the stale stamp must not leak through and the plan stays on legacy reads.
  const hooked = makeRuntime({
    stripStamps: false,
    resolverExtras: (baseResolver) => ({
      getStyleRecordV2: () => null,
      getStyleRecordV2SideTables: () => baseResolver.getStyleRecordV2SideTables(),
    }),
    wrapResult: (via, result) => v1Only(result),
  });
  assert.equal(hooked.runtime.init({ root: hooked.scene.root }).mounted, true);
  const frame = hooked.runtime.renderFrame(16);
  assert.equal(frame.rendered, true, frame.error || 'frame rendered');
  assert.ok(hooked.scene.card1.styleRecordV2 instanceof Uint32Array, 'stale node stamp is still present');
  assert.equal(shadowItems(lastPlan(hooked.log)).length, 0, 'null resolver hook blocks the stale stamp');
});

test('render-only plan reuse rebuilds after in-place v2 side-table row mutation (P2-2)', () => {
  const holder = { tables: null };
  const h = makeRuntime({
    resolverExtras: (baseResolver) => ({
      getStyleRecordV2: (node, pseudo) => baseResolver.getStyleRecordV2(node, pseudo),
    }),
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
  const containerBefore = holder.tables;
  const plansBefore = h.log.plans.length;

  // In-place row mutation: container identity and row identity stay the same.
  for (const row of containerBefore.shadows) {
    for (const layer of row.layers) layer.blur = 9;
  }
  assert.equal(holder.tables, containerBefore, 'v2 table container identity unchanged');
  assert.equal(containerBefore.shadows.length, 1, 'v2 shadow row identity unchanged');

  h.runtime.markRenderOnlyDirty('v2-side-tables-in-place');
  const frame = h.runtime.renderFrame(32);
  assert.equal(frame.rendered, true, frame.error || 'frame rendered');
  assert.equal(h.log.plans.length, plansBefore + 1, 'render-only frame rendered a plan');
  assert.deepEqual(
    shadowItems(lastPlan(h.log)).map((item) => item.extra[0]),
    [9, 9],
    'in-place v2 table mutation invalidates the clean render-only plan cache',
  );
});

test('adopted sideTablesV2 merges with a resolver hook result instead of being dropped (P2-3)', () => {
  const h = makeRuntime({
    resolverExtras: { getStyleRecordV2SideTables: () => ({}) },
    wrapResult: (via, result) => ({
      styles: result.styles,
      sideTables: { ...result.sideTables, shadows: [] },
      stylesV2: result.stylesV2,
      sideTablesV2: result.sideTablesV2,
    }),
  });
  assert.equal(h.runtime.init({ root: h.scene.root }).mounted, true);
  const frame = h.runtime.renderFrame(16);
  assert.equal(frame.rendered, true, frame.error || 'frame rendered');
  const shadows = shadowItems(lastPlan(h.log));
  assert.equal(shadows.length, 2, 'adopted sideTablesV2 survives a {} resolver hook');
  for (const item of shadows) assert.equal(item.extra[0], 4);
});

test('full resolve omitting sideTablesV2 clears the previously adopted v2 side tables (P2-3)', () => {
  let phase = 0;
  const h = makeRuntime({
    wrapResult: (via, result) => {
      if (via === 'resolveTree') phase += 1;
      const base = {
        styles: result.styles,
        sideTables: { ...result.sideTables, shadows: [] },
        stylesV2: result.stylesV2,
      };
      // Phase 1 and 3 carry sideTablesV2; phase 2 omits it (full resolve).
      if (phase !== 2) base.sideTablesV2 = result.sideTablesV2;
      return base;
    },
  });
  assert.equal(h.runtime.init({ root: h.scene.root }).mounted, true);
  assert.equal(h.runtime.renderFrame(16).rendered, true);
  assert.equal(shadowItems(lastPlan(h.log)).length, 2, 'phase 1 adopts stylesV2 + sideTablesV2');

  h.runtime.stop();
  assert.equal(h.runtime.init({ root: h.scene.root }).mounted, true);
  const second = h.runtime.renderFrame(32);
  assert.equal(second.rendered, false, 'phase 2 without sideTablesV2 fails closed on v2 shadow refs rather than reusing the stale container');
  assert.match(String(second.error || ''), /side tables/);

  h.runtime.stop();
  assert.equal(h.runtime.init({ root: h.scene.root }).mounted, true);
  const third = h.runtime.renderFrame(48);
  assert.equal(third.rendered, true, third.error || 'phase 3 frame rendered');
  assert.equal(shadowItems(lastPlan(h.log)).length, 2, 'phase 3 adopting sideTablesV2 again restores v2 shadows');
});

test('layoutOptions always receive resolver getStyleRecordV2 + getStyleRecordV2SideTables on every layout pass (M340)', () => {
  const h = makeRuntime({
    resolverExtras: (baseResolver) => ({
      getStyleRecordV2: (node, pseudo) => baseResolver.getStyleRecordV2(node, pseudo),
      getStyleRecordV2SideTables: () => baseResolver.getStyleRecordV2SideTables(),
    }),
  });
  assert.equal(h.runtime.init({ root: h.scene.root }).mounted, true);
  assert.equal(h.runtime.renderFrame(16).rendered, true);
  assert.equal(h.log.layoutOptions.length, 1, 'mount frame ran one layout pass');
  const mountOptions = h.log.layoutOptions[0];
  assert.equal(typeof mountOptions.getStyleRecordV2, 'function', 'layoutOptions.getStyleRecordV2 injected');
  assert.equal(typeof mountOptions.getStyleRecordV2SideTables, 'function', 'layoutOptions.getStyleRecordV2SideTables injected');
  const row = mountOptions.getStyleRecordV2(h.scene.card1, null);
  assert.ok(row instanceof Uint32Array && row.length === 128, 'layout v2 hook returns the 128-word row');
  assert.deepEqual(Array.from(row), Array.from(h.baseResolver.getStyleRecordV2(h.scene.card1)));
  assert.equal(mountOptions.getStyleRecordV2SideTables(), h.baseResolver.getStyleRecordV2SideTables());

  // Dirty pass re-runs layout and still carries both hooks.
  h.runtime.handleDirty([{ node: h.scene.card1, mask: DIRTY.STYLE }]);
  assert.equal(h.runtime.renderFrame(32).rendered, true);
  assert.ok(h.log.layoutOptions.length >= 2, 'dirty frame ran another layout pass');
  for (const options of h.log.layoutOptions) {
    assert.equal(typeof options.getStyleRecordV2, 'function');
    assert.equal(typeof options.getStyleRecordV2SideTables, 'function');
  }
});

test('layoutOptions exposes adopted v2 records/side tables for runtime-only hosts and merges a resolver side-table hook (M340)', () => {
  // No resolver v2 hooks: the runtime adopts stylesV2/sideTablesV2 from the
  // resolve result and must still expose them to layout.
  const adopted = makeRuntime({
    wrapResult: (via, result) => ({
      styles: result.styles,
      sideTables: result.sideTables,
      stylesV2: result.stylesV2,
      sideTablesV2: result.sideTablesV2,
    }),
  });
  assert.equal(adopted.runtime.init({ root: adopted.scene.root }).mounted, true);
  assert.equal(adopted.runtime.renderFrame(16).rendered, true);
  const adoptedOptions = adopted.log.layoutOptions[0];
  assert.equal(typeof adoptedOptions.getStyleRecordV2, 'function', 'adopted stylesV2 map backs the layout v2 hook');
  assert.equal(typeof adoptedOptions.getStyleRecordV2SideTables, 'function', 'adopted sideTablesV2 backs the layout table hook');
  assert.deepEqual(
    Array.from(adoptedOptions.getStyleRecordV2(adopted.scene.card1, null)),
    Array.from(adopted.log.results[0].stylesV2.get(adopted.scene.card1)),
  );
  assert.deepEqual(adoptedOptions.getStyleRecordV2SideTables(), adopted.log.results[0].sideTablesV2);

  // Resolver hook returns {} while the adopted result carries the shadow row:
  // the layout table hook must expose the merged container, not the empty hook.
  const merged = makeRuntime({
    resolverExtras: { getStyleRecordV2SideTables: () => ({}) },
    wrapResult: (via, result) => ({
      styles: result.styles,
      sideTables: { ...result.sideTables, shadows: [] },
      stylesV2: result.stylesV2,
      sideTablesV2: result.sideTablesV2,
    }),
  });
  assert.equal(merged.runtime.init({ root: merged.scene.root }).mounted, true);
  assert.equal(merged.runtime.renderFrame(16).rendered, true);
  const mergedTables = merged.log.layoutOptions[0].getStyleRecordV2SideTables();
  assert.ok(Array.isArray(mergedTables.shadows) && mergedTables.shadows.length === 1, 'adopted sideTablesV2 survives an empty resolver hook');
});

test('resolver without v2 hooks or v2 results leaves layoutOptions free of v2 hooks (M340 control)', () => {
  const h = makeRuntime({
    wrapResult: (via, result) => ({
      styles: result.styles,
      sideTables: result.sideTables,
    }),
  });
  assert.equal(h.runtime.init({ root: h.scene.root }).mounted, true);
  assert.equal(h.runtime.renderFrame(16).rendered, true);
  const options = h.log.layoutOptions[0];
  assert.equal(options.getStyleRecordV2, undefined, 'no v2 hook injected without a v2 source');
  assert.equal(options.getStyleRecordV2SideTables, undefined, 'no v2 table hook injected without a v2 source');
});

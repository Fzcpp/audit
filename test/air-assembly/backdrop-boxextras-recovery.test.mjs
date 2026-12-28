// M1002: `backdrop-filter` chains lost by the resolver side-table read must
// surface through the assembly `deps.boxExtrasOf` bridge (mirroring the M915
// clip-path recovery), while `none` / invalid values stay `[]`.
//
// Mutation teeth (M1002 r2, reviewer-verified): the happy-path tests pass on
// base because the runtime recomputes entries before paint. The r2 tests
// below drive the RUNTIME directly with render-only frames (no assembly
// `handle.renderFrame` flush, no style pass), so the entry stays
// missing/dirty at paint time and only the assembly adapter can surface the
// chain. Replacing assembly.mjs with the tower-base version (or inserting an
// early `return extras` in `adaptBackdropFilterExtrasForPaint`) turns the
// missing-entry, dirty-inline, and proves-absent-live-inline r2 tests red;
// widening recovery to invalid values turns the invalid-stays-empty tests
// red. The perf test bounds missing-entry refresh resolves per frame.
import test from 'node:test';
import assert from 'node:assert/strict';

import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { createBackdropBlurPass } from '../../src/air-composite/backdrop-blur-pass.mjs';
import {
  createBackdropCapableGL2,
  createFakePlatform,
  readFontShaperWasm,
} from './helpers.mjs';

const WASM = readFontShaperWasm();

function build(options = {}) {
  const gl = options.gl || createBackdropCapableGL2();
  const platform = createFakePlatform({
    gl,
    viewport: options.viewport || { width: 800, height: 600, dpr: 1 },
  });
  const pass = createBackdropBlurPass({ gl });
  const compositeCtxs = [];
  const originalComposite = pass.composite;
  pass.composite = function spyComposite(ctx) {
    compositeCtxs.push(ctx);
    return originalComposite.call(pass, ctx);
  };
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: options.html === undefined ? '' : options.html,
    cssTexts: options.cssTexts,
    viewport: options.pinnedViewport,
    composite: pass,
  });
  return { gl, handle, compositeCtxs };
}

function capturePlans(handle) {
  const plans = [];
  const original = handle.renderer.drawPlan;
  handle.renderer.drawPlan = function patchedDrawPlan(input, packed, ctx) {
    plans.push(input);
    return original.call(handle.renderer, input, packed, ctx);
  };
  return plans;
}

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // Ignore cleanup errors in tests that already asserted.
  }
}

function backdropCounts(plans, compositeCtxs) {
  const plan = plans[0];
  return {
    planBlurs: plan && Array.isArray(plan.backdropBlurs) ? plan.backdropBlurs.length : -1,
    compositeBlurs: (compositeCtxs[0] && compositeCtxs[0].plan
      ? compositeCtxs[0].plan.items.filter((item) => item.kind === RENDER_KIND.BACKDROP_BLUR)
      : []).length,
    background: plan ? plan.items.find((item) => item.kind === RENDER_KIND.BOX && item.role === 'background') : null,
  };
}

test('M1002 stylesheet backdrop-filter blur(5px) surfaces one BACKDROP_BLUR item', async () => {
  const { handle, compositeCtxs } = build({
    html: '<section class="screen" style="width:60px;height:40px"></section>',
    cssTexts: ['.screen { backdrop-filter: blur(5px); background: #102030; }'],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const { planBlurs, compositeBlurs, background } = backdropCounts(plans, compositeCtxs);
    assert.equal(planBlurs, 1);
    assert.equal(compositeBlurs, 1);
    assert.deepEqual(background.backdropFilter, [{ type: 'blur', value: 5 }]);
    const el = handle.doc.querySelector('.screen');
    assert.deepEqual(handle.styleResolver.getBoxExtras(el).backdropFilter, [{ type: 'blur', value: 5 }]);
  } finally {
    closeHandle(handle);
  }
});

test('M1002 multiple filter functions keep order and blur sums for the composite item', async () => {
  const { handle, compositeCtxs } = build({
    html: '<div class="glass" style="width:60px;height:40px"></div>',
    cssTexts: ['.glass { backdrop-filter: blur(2px) brightness(1.2) blur(3px); background: #223344; }'],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const { background } = backdropCounts(plans, compositeCtxs);
    assert.deepEqual(background.backdropFilter, [
      { type: 'blur', value: 2 },
      { type: 'brightness', value: 1.2 },
      { type: 'blur', value: 3 },
    ]);
    const blurItem = compositeCtxs[0].plan.items.find((item) => item.kind === RENDER_KIND.BACKDROP_BLUR);
    assert.ok(blurItem, 'BACKDROP_BLUR item emitted');
    // backdropBlurFromFilterChain combines radii quadrature-style (sqrt of
    // summed squares), matching the existing assembly-box-extras contract.
    assert.ok(Math.abs(blurItem.blur - Math.sqrt(2 * 2 + 3 * 3)) < 1e-9, `blur radii combine, got ${blurItem.blur}`);
  } finally {
    closeHandle(handle);
  }
});

test('M1002 none and invalid backdrop-filter values stay empty with no BACKDROP_BLUR item', async () => {
  for (const [label, css] of [
    ['none', '.s { backdrop-filter: none; }'],
    ['negative blur', '.s { backdrop-filter: blur(-5px); }'],
    ['unknown function', '.s { backdrop-filter: blur(2px) bogus(1); }'],
    ['unitless nonzero', '.s { backdrop-filter: blur(5); }'],
    ['percent length', '.s { backdrop-filter: blur(5%); }'],
  ]) {
    const { handle, compositeCtxs } = build({
      html: '<div class="s" style="width:60px;height:40px;background:#223344"></div>',
      cssTexts: [css],
    });
    try {
      assert.equal((await handle.ready).ok, true, label);
      const plans = capturePlans(handle);
      assert.equal(handle.renderFrame(10).rendered, true, label);
      const { planBlurs, compositeBlurs } = backdropCounts(plans, compositeCtxs);
      assert.equal(planBlurs, 0, `${label}: no backdropBlurs`);
      assert.equal(compositeBlurs, 0, `${label}: no BACKDROP_BLUR items`);
      const el = handle.doc.querySelector('.s');
      const extras = handle.styleResolver.getBoxExtras(el);
      assert.ok(extras === null || (Array.isArray(extras.backdropFilter) && extras.backdropFilter.length === 0),
        `${label}: resolver extras stay empty`);
    } finally {
      closeHandle(handle);
    }
  }
});

test('M1002 pruned side entry recovers stylesheet blur via current-viewport refresh', async () => {
  const { handle, compositeCtxs } = build({
    html: '<div id="host"><section class="screen" style="width:60px;height:40px;background:#102030"></section><div class="sib" style="width:10px;height:10px;background:#00ff00"></div></div>',
    cssTexts: ['.screen { backdrop-filter: blur(5px); }'],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    assert.equal(backdropCounts(plans, compositeCtxs).planBlurs, 1);

    // Simulate an upstream subtree-only resolve pruning the .screen entry
    // (and dropping the resolver extras record with it), then a frame whose
    // style pass only touches the sibling: the plan must still surface the
    // stylesheet chain instead of reading a missing side entry as none.
    const resolver = handle.styleResolver;
    const el = handle.doc.querySelector('.screen');
    const sib = handle.doc.querySelector('.sib');
    resolver.resolveTree(sib, { viewport: { width: 800, height: 600 } });
    assert.equal(resolver._lookupSideEntry(el), null, 'screen entry pruned');
    assert.equal(resolver.getBoxExtras(el), null, 'direct resolver read loses the chain');
    handle.runtime.handleDirty([{ node: sib, mask: DIRTY.STYLE }]);
    plans.length = 0;
    compositeCtxs.length = 0;
    assert.equal(handle.renderFrame(20).rendered, true);
    const { planBlurs, compositeBlurs, background } = backdropCounts(plans, compositeCtxs);
    assert.equal(planBlurs, 1, 'recovered blur reaches the plan');
    assert.equal(compositeBlurs, 1);
    assert.deepEqual(background.backdropFilter, [{ type: 'blur', value: 5 }]);
  } finally {
    closeHandle(handle);
  }
});

test('M1002 deleted cache entry recovers stylesheet blur on a sibling-only dirty frame', async () => {
  const { handle, compositeCtxs } = build({
    html: '<div id="host"><section class="screen" style="width:60px;height:40px;background:#102030"></section><div class="sib" style="width:10px;height:10px;background:#00ff00"></div></div>',
    cssTexts: ['.screen { backdrop-filter: blur(5px); }'],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const resolver = handle.styleResolver;
    const el = handle.doc.querySelector('.screen');
    assert.ok(resolver._cache && typeof resolver._cache.delete === 'function');
    resolver._cache.delete(el);
    assert.equal(resolver._lookupSideEntry(el), null);
    handle.runtime.handleDirty([{ node: handle.doc.querySelector('.sib'), mask: DIRTY.STYLE }]);
    plans.length = 0;
    compositeCtxs.length = 0;
    assert.equal(handle.renderFrame(20).rendered, true);
    assert.equal(backdropCounts(plans, compositeCtxs).planBlurs, 1);
  } finally {
    closeHandle(handle);
  }
});

test('M1002 backdrop-filter inherit follows a parent inline change', async () => {
  const { handle, compositeCtxs } = build({
    html: '<div class="wrap"><section class="screen" style="width:60px;height:40px;background:#102030"></section></div>',
    cssTexts: ['.wrap { backdrop-filter: none; } .screen { backdrop-filter: inherit; }'],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    assert.equal(backdropCounts(plans, compositeCtxs).planBlurs, 0, 'inherited none emits no blur');

    const wrap = handle.doc.querySelector('.wrap');
    wrap.style.backdropFilter = 'blur(9px)';
    plans.length = 0;
    compositeCtxs.length = 0;
    assert.equal(handle.renderFrame(20).rendered, true);
    const { planBlurs, compositeBlurs, background } = backdropCounts(plans, compositeCtxs);
    // M1420 CSS order: the wrap's backdrop-blur (node 6, full-plan index 0)
    // and the inherited screen backdrop-blur (node 7, full-plan index 1) are
    // adjacent at the head of the plan, so both backdrop items land in
    // segment 0's run and the trailing draw segment carries none.
    const fullPlan = compositeCtxs[0].plan;
    const fullBackdropIndices = fullPlan.items
      .map((item, index) => (item.kind === RENDER_KIND.BACKDROP_BLUR ? index : -1))
      .filter((index) => index >= 0);
    assert.deepEqual(fullBackdropIndices, [0, 1], 'full plan order is [wrap blur, screen blur, screen background]');
    const wrapBlurItem = fullPlan.items[0];
    const screenBlurItem = fullPlan.items[1];
    const screenBgItem = fullPlan.items[2];
    assert.equal(wrapBlurItem.kind, RENDER_KIND.BACKDROP_BLUR);
    assert.equal(screenBlurItem.kind, RENDER_KIND.BACKDROP_BLUR);
    assert.equal(screenBgItem.kind, RENDER_KIND.BOX);
    assert.equal(screenBgItem.role, 'background');
    assert.notEqual(wrapBlurItem.nodeId, screenBlurItem.nodeId, 'wrap and screen are distinct nodes');
    assert.equal(screenBlurItem.nodeId, screenBgItem.nodeId, 'inherited screen backdrop and its background box share the screen node');
    assert.equal(background.nodeId, screenBgItem.nodeId, 'draw view background is the screen box');
    assert.equal(planBlurs, 2, 'both wrap and inherited screen backdrop items sit in segment 0 mirror');
    assert.equal(compositeBlurs, 2, 'full composite plan carries both BACKDROP_BLUR items');
    assert.equal(plans.length, 2, 'two draw segments for the two-item leading backdrop run');
    const expectedMirrorRows = [
      [wrapBlurItem.nodeId, 0, 9],
      [screenBlurItem.nodeId, 1, 9],
    ].sort((a, b) => a[1] - b[1]);
    assert.deepEqual(
      plans[0].backdropBlurs.map((b) => [b.nodeId, b.itemIndex, b.blur]).sort((a, b) => a[1] - b[1]),
      expectedMirrorRows,
      'segment 0 mirror holds wrap + screen backdrop items at their full-plan indices',
    );
    assert.equal(plans[0].itemCount, 0, 'segment 0 draws no content before the leading backdrop run');
    assert.equal(plans[0].count, 0, 'segment 0 packed prefix is empty');
    assert.equal(plans[1].backdropBlurs.length, 0, 'trailing segment has no backdrop items');
    assert.equal(plans[1].count, 1, 'trailing segment draws only the inherited screen background box');
    assert.deepEqual(plans[1].items.map((item) => [item.nodeId, item.kind, item.role]), [
      [screenBgItem.nodeId, RENDER_KIND.BOX, 'background'],
    ]);
    // Cross-segment conservation: every backdrop item appears in exactly one
    // segment mirror and the union matches the full plan's two BACKDROP_BLUR
    // entries (no drop, no duplicate).
    const mirrorIndices = plans.flatMap((plan) => (plan.backdropBlurs || []).map((b) => b.itemIndex));
    assert.equal(mirrorIndices.length, 2, 'no backdrop item dropped or duplicated across segments');
    assert.equal(new Set(mirrorIndices).size, 2, 'backdrop mirror indices are unique across segments');
    assert.deepEqual([...mirrorIndices].sort((a, b) => a - b), [...fullBackdropIndices].sort((a, b) => a - b),
      'union of segment mirror indices equals full-plan BACKDROP_BLUR indices');
    const mirrorNodes = plans.flatMap((plan) => (plan.backdropBlurs || []).map((b) => b.nodeId));
    assert.equal(mirrorNodes.length, 2, 'two backdrop node entries across segments');
    assert.equal(new Set(mirrorNodes).size, 2, 'wrap and screen nodes each appear exactly once');
    assert.deepEqual(
      [...mirrorNodes].sort((a, b) => a - b),
      [wrapBlurItem.nodeId, screenBlurItem.nodeId].sort((a, b) => a - b),
      'union covers the wrap and screen nodes exactly',
    );
    assert.equal(fullPlan.backdropBlurs.length, 2, 'full plan backdrop mirror matches segment conservation');
    assert.deepEqual(
      fullPlan.backdropBlurs.map((b) => [b.nodeId, b.itemIndex]).sort((a, b) => a[1] - b[1]),
      [[wrapBlurItem.nodeId, 0], [screenBlurItem.nodeId, 1]],
      'full-plan mirror itemIndex points at the exact BACKDROP_BLUR items',
    );
    for (const index of fullBackdropIndices) {
      assert.equal(fullPlan.items[index].kind, RENDER_KIND.BACKDROP_BLUR);
      assert.deepEqual(fullPlan.items[index].backdropFilter, [{ type: 'blur', value: 9 }]);
    }
    assert.deepEqual(background.backdropFilter, [{ type: 'blur', value: 9 }]);
  } finally {
    closeHandle(handle);
  }
});

test('M1002 inline backdrop-filter change on the element itself wins after STYLE dirty', async () => {
  const { handle, compositeCtxs } = build({
    html: '<section class="screen" style="width:60px;height:40px;background:#102030"></section>',
    cssTexts: ['.screen { backdrop-filter: blur(5px); }'],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    assert.deepEqual(backdropCounts(plans, compositeCtxs).background.backdropFilter, [{ type: 'blur', value: 5 }]);

    const el = handle.doc.querySelector('.screen');
    el.style.backdropFilter = 'blur(9px)';
    plans.length = 0;
    compositeCtxs.length = 0;
    assert.equal(handle.renderFrame(20).rendered, true);
    assert.deepEqual(backdropCounts(plans, compositeCtxs).background.backdropFilter, [{ type: 'blur', value: 9 }]);
  } finally {
    closeHandle(handle);
  }
});

test('M1002 clip-path recovery and backdrop recovery compose on one element', async () => {
  const { handle, compositeCtxs } = build({
    html: '<div class="glass" style="width:60px;height:40px;background:#102030;clip-path:polygon(50% 0%, 100% 50%, 50% 100%, 0% 50%)"></div>',
    cssTexts: ['.glass { backdrop-filter: blur(4px); }'],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const { background } = backdropCounts(plans, compositeCtxs);
    assert.ok(background, 'background item emitted');
    assert.equal(background.clipPath.type, 'polygon');
    assert.equal(background.clipPath.points.length, 4);
    assert.deepEqual(background.backdropFilter, [{ type: 'blur', value: 4 }]);
  } finally {
    closeHandle(handle);
  }
});

test('M1002 r2 missing side entry at paint recovers via current-viewport refresh (render-only frame)', async () => {
  const { handle, compositeCtxs } = build({
    html: '<div id="host"><section class="screen" style="width:60px;height:40px;background:#102030"></section><div class="sib" style="width:10px;height:10px;background:#00ff00"></div></div>',
    cssTexts: ['.screen { backdrop-filter: blur(5px); }'],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    assert.equal(backdropCounts(plans, compositeCtxs).planBlurs, 1);

    // Entry missing at paint time: a render-only runtime frame skips the
    // style pass entirely, so nothing recomputes the deleted entry before
    // deps.boxExtrasOf reads it (the assembly handle.renderFrame flush and
    // the runtime style pass are both bypassed). Base (no adapter) reads
    // null here and emits no blur; the adapter refreshes with the current
    // viewport and recovers the stylesheet chain.
    const resolver = handle.styleResolver;
    const el = handle.doc.querySelector('.screen');
    resolver._cache.delete(el);
    assert.equal(resolver._lookupSideEntry(el), null, 'screen entry missing at paint');
    assert.equal(resolver.getBoxExtras(el), null, 'direct resolver read loses the chain');
    handle.runtime.markRenderOnlyDirty('m1002-r2-missing');
    plans.length = 0;
    compositeCtxs.length = 0;
    const frame = handle.runtime.renderFrame(20);
    assert.equal(frame.rendered, true);
    assert.equal(frame.renderOnly, true);
    const { planBlurs, compositeBlurs, background } = backdropCounts(plans, compositeCtxs);
    assert.equal(planBlurs, 1, 'refreshed blur reaches the plan');
    assert.equal(compositeBlurs, 1);
    assert.deepEqual(background.backdropFilter, [{ type: 'blur', value: 5 }]);
  } finally {
    closeHandle(handle);
  }
});

test('M1002 r2 dirty side entry with a live inline edit recovers the new chain at paint (render-only frame)', async () => {
  const { handle, compositeCtxs } = build({
    html: '<section class="screen" style="width:60px;height:40px;background:#102030"></section>',
    cssTexts: ['.screen { backdrop-filter: blur(5px); }'],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    assert.deepEqual(backdropCounts(plans, compositeCtxs).background.backdropFilter, [{ type: 'blur', value: 5 }]);

    // Inline edit + explicit invalidation, then a render-only runtime frame:
    // the side entry stays dirty (no style pass recomputes it), so the plain
    // resolver read still serves the pre-edit chain. Only the adapter's live
    // inline read surfaces blur(9px) at paint time.
    const resolver = handle.styleResolver;
    const el = handle.doc.querySelector('.screen');
    el.style.backdropFilter = 'blur(9px)';
    resolver.invalidate(el);
    const entry = resolver._lookupSideEntry(el);
    assert.ok(entry && entry.dirty === true, 'entry dirty at paint');
    assert.deepEqual(resolver.getBoxExtras(el).backdropFilter, [{ type: 'blur', value: 5 }],
      'plain resolver read is stale');
    handle.runtime.markRenderOnlyDirty('m1002-r2-dirty-inline');
    plans.length = 0;
    compositeCtxs.length = 0;
    const frame = handle.runtime.renderFrame(20);
    assert.equal(frame.rendered, true);
    assert.equal(frame.renderOnly, true);
    const { planBlurs, background } = backdropCounts(plans, compositeCtxs);
    assert.equal(planBlurs, 1);
    assert.deepEqual(background.backdropFilter, [{ type: 'blur', value: 9 }]);
  } finally {
    closeHandle(handle);
  }
});

test('M1002 r2 proves-absent live inline declaration surfaces its chain at paint (render-only frame)', async () => {
  const { handle, compositeCtxs } = build({
    html: '<section class="screen" style="width:60px;height:40px;background:#102030"></section>',
    cssTexts: ['.screen { background: #102030; }'],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    assert.equal(backdropCounts(plans, compositeCtxs).planBlurs, 0, 'no stylesheet backdrop-filter');

    // The clean entry computed WITHOUT backdrop-filter (proves-absent), then
    // a live inline declaration + invalidation leaves it dirty. On a
    // render-only frame the adapter must surface the inline chain (the
    // proves-absent live-inline exception) instead of trusting the stale
    // clean snapshot; base has no such path and emits no blur.
    const resolver = handle.styleResolver;
    const el = handle.doc.querySelector('.screen');
    el.style.backdropFilter = 'blur(7px)';
    resolver.invalidate(el);
    assert.ok(resolver._lookupSideEntry(el).dirty === true, 'entry dirty at paint');
    handle.runtime.markRenderOnlyDirty('m1002-r2-proves-absent');
    plans.length = 0;
    compositeCtxs.length = 0;
    const frame = handle.runtime.renderFrame(20);
    assert.equal(frame.rendered, true);
    assert.equal(frame.renderOnly, true);
    const { planBlurs, background } = backdropCounts(plans, compositeCtxs);
    assert.equal(planBlurs, 1, 'live inline chain surfaces');
    assert.deepEqual(background.backdropFilter, [{ type: 'blur', value: 7 }]);
  } finally {
    closeHandle(handle);
  }
});

test('M1002 r2 missing-entry refresh resolves stay linear (one per missing node per frame)', async () => {
  let divs = '';
  for (let i = 0; i < 30; i += 1) {
    divs += `<div class="p${i}" style="width:10px;height:10px;background:#112233"></div>`;
  }
  const { handle, compositeCtxs } = build({
    html: `<div id="host"><section class="screen" style="width:60px;height:40px;background:#102030"></section>${divs}</div>`,
    cssTexts: ['.screen { backdrop-filter: blur(5px); }'],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);

    const resolver = handle.styleResolver;
    let resolveCalls = 0;
    const originalResolve = resolver.resolveNode.bind(resolver);
    resolver.resolveNode = function countedResolveNode(...args) {
      resolveCalls += 1;
      return originalResolve(...args);
    };
    // Every entry missing at paint: a render-only frame must refresh each
    // missing node at most once (linear in the missing set, no re-resolve
    // storm), and the stylesheet chain still surfaces.
    resolver._cache.clear();
    handle.runtime.markRenderOnlyDirty('m1002-r2-perf');
    plans.length = 0;
    compositeCtxs.length = 0;
    resolveCalls = 0;
    const frame = handle.renderFrame(20);
    assert.equal(frame.rendered, true);
    assert.ok(resolveCalls > 0, 'missing entries trigger refresh resolves');
    assert.ok(resolveCalls <= 40, `refresh resolves bounded per frame, got ${resolveCalls}`);
    assert.equal(backdropCounts(plans, compositeCtxs).planBlurs, 1);
  } finally {
    closeHandle(handle);
  }
});

test('M1002 plain element without backdrop-filter keeps legacy item shape', async () => {
  const { handle } = build({
    html: '<div class="plain" style="width:40px;height:20px;background:#ff0000"></div>',
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const item = plans[0].items.find((entry) => entry.kind === RENDER_KIND.BOX);
    assert.ok(item);
    assert.equal(Object.prototype.hasOwnProperty.call(item, 'backdropFilter'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(item, 'backdropBlur'), false);
    assert.equal(plans[0].items.some((entry) => entry.kind === RENDER_KIND.BACKDROP_BLUR), false);
  } finally {
    closeHandle(handle);
  }
});

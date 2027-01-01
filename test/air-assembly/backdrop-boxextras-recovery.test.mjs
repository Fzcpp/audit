// M1002: `backdrop-filter` chains must surface as BACKDROP_BLUR paint items
// with the canonical blur sum and stay fail-closed for `none` / invalid values.
//
// The kernel-only assembly (committed unified core
// `crates/audit-core/dist/audit_core.wasm`, ABI 5, kernel render plan) emits
// backdrop-filter chains from the Rust style kernel into StyleRecord v2 ref
// word 113 (`backdropFilters`) plus the v2 side tables, and render-plan-core
// stages them directly into the plan `backdropBlurs` mirror and the composite
// BACKDROP_BLUR items (item `extra[0]` carries the quadrature-combined blur
// radius). The assembly installs no JS `getBoxExtras` bridge on the kernel path.
//
// Pure Node, deterministic: assertions use v2 side-table rows, plan mirror
// entries, item `extra[0]` blur sums and resolver recompute counts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { SIDE_V2_FILTER_KIND } from '../../src/air-contracts/style-side-tables-core.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { createBackdropBlurPass } from '../../src/air-composite/backdrop-blur-pass.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  createBackdropCapableGL2,
  createFakePlatform,
  readFontShaperWasm,
} from './helpers.mjs';

const WASM = readFontShaperWasm();
const CORE_WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
let unifiedCoreCache = null;
function unifiedCore() {
  if (unifiedCoreCache === null) {
    unifiedCoreCache = loadCoreWasm({ wasmBytes: CORE_WASM_BYTES, abi: 5 });
  }
  return unifiedCoreCache;
}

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
    precompiledRules: bakeCssTextsToPrecompiledTable(options.cssTexts || []).bytes,
    viewport: options.pinnedViewport,
    composite: pass,
    unifiedCore: unifiedCore(),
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
  const segments = Array.isArray(plans)
    ? plans.filter((plan) => plan && typeof plan === 'object')
    : [];
  const fullPlan = compositeCtxs[0] && compositeCtxs[0].plan ? compositeCtxs[0].plan : null;
  // SEGLOCAL: drawPlan is called once per slice-local segment plan. A leading
  // backdrop run closes a backdrop-only segment whose items are empty while
  // its backdropBlurs mirror holds that run; the draw items ride later
  // segments. Sum the segment backdrop mirrors (every backdrop item belongs
  // to exactly one segment) and search every segment's draw items for the
  // background box.
  const backdropMirrorEntries = segments.reduce(
    (total, plan) => total + (Array.isArray(plan.backdropBlurs) ? plan.backdropBlurs.length : 0),
    0,
  );
  const background = segments
    .flatMap((plan) => (Array.isArray(plan.items) ? plan.items : []))
    .find((item) => item.kind === RENDER_KIND.BOX && item.role === 'background');
  return {
    planBlurs: segments.length > 0 ? backdropMirrorEntries : -1,
    compositeBlurs: (fullPlan && Array.isArray(fullPlan.items) ? fullPlan.items : [])
      .filter((item) => item.kind === RENDER_KIND.BACKDROP_BLUR)
      .length,
    background: background || null,
  };
}

// Read the kernel backdrop-filter chain for a node from StyleRecord v2 word
// 113 (`backdropFilters` side-table ref, 1-based; 0 = none) and the v2 side
// tables. Returns null when the node carries no backdrop-filter chain.
function backdropChainFor(handle, node) {
  const record = handle.styleResolver.getStyleRecordV2(node);
  if (!record) return null;
  const ref = record[113] >>> 0;
  if (ref === 0) return null;
  const table = handle.styleResolver.getStyleRecordV2SideTables().backdropFilters;
  const row = Array.isArray(table) ? table[ref - 1] : null;
  if (!row || !Array.isArray(row.steps)) return null;
  return row.steps.map((step) => ({ kind: step.kind, value: step.value }));
}

// Blur radius from the plan backdrop mirror. Mirror entries are either full
// item records (carrying `extra[0]`) or compact mirror rows (carrying `blur`);
// both hold the quadrature-combined blur radius.
function blurRadiusOf(plan) {
  const entry = plan && Array.isArray(plan.backdropBlurs) ? plan.backdropBlurs[0] : null;
  if (!entry) return null;
  if (typeof entry.blur === 'number') return entry.blur;
  if (Array.isArray(entry.extra)) return entry.extra[0];
  return null;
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
    assert.equal(blurRadiusOf(plans[0]), 5, 'plan backdrop mirror carries the blur radius');
    const blurItem = compositeCtxs[0].plan.items.find((item) => item.kind === RENDER_KIND.BACKDROP_BLUR);
    assert.equal(blurItem.extra[0], 5, 'composite BACKDROP_BLUR item carries the blur radius');
    assert.equal(background.nodeId, blurItem.nodeId, 'backdrop blur shares the element node');
    const el = handle.doc.querySelector('.screen');
    assert.deepEqual(
      backdropChainFor(handle, el),
      [{ kind: SIDE_V2_FILTER_KIND.blur, value: 5 }],
      'v2 backdropFilters side-table row carries the blur(5px) step',
    );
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
    const el = handle.doc.querySelector('.glass');
    const chain = backdropChainFor(handle, el);
    assert.deepEqual(chain.map((step) => step.kind), [
      SIDE_V2_FILTER_KIND.blur,
      SIDE_V2_FILTER_KIND.brightness,
      SIDE_V2_FILTER_KIND.blur,
    ], 'filter steps keep source order');
    assert.equal(chain[0].value, 2);
    assert.ok(Math.abs(chain[1].value - 1.2) < 1e-6);
    assert.equal(chain[2].value, 3);
    const blurItem = compositeCtxs[0].plan.items.find((item) => item.kind === RENDER_KIND.BACKDROP_BLUR);
    assert.ok(blurItem, 'BACKDROP_BLUR item emitted');
    // backdrop blur combines radii quadrature-style (sqrt of summed squares).
    assert.ok(
      Math.abs(blurItem.extra[0] - Math.sqrt(2 * 2 + 3 * 3)) < 1e-6,
      `blur radii combine, got ${blurItem.extra[0]}`,
    );
    assert.equal(blurRadiusOf(plans[0]), blurItem.extra[0], 'plan mirror blur matches the composite item');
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
      assert.equal(backdropChainFor(handle, el), null, `${label}: v2 backdrop-filter chain stays empty`);
    } finally {
      closeHandle(handle);
    }
  }
});

test('M1002 stylesheet blur survives a sibling-only STYLE dirty frame', async () => {
  const { handle, compositeCtxs } = build({
    html: '<div id="host"><section class="screen" style="width:60px;height:40px;background:#102030"></section><div class="sib" style="width:10px;height:10px;background:#00ff00"></div></div>',
    cssTexts: ['.screen { backdrop-filter: blur(5px); }'],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    assert.equal(backdropCounts(plans, compositeCtxs).planBlurs, 1);

    const sib = handle.doc.querySelector('.sib');
    const el = handle.doc.querySelector('.screen');
    handle.runtime.handleDirty([{ node: sib, mask: DIRTY.STYLE }]);
    plans.length = 0;
    compositeCtxs.length = 0;
    assert.equal(handle.renderFrame(20).rendered, true);
    const { planBlurs, compositeBlurs } = backdropCounts(plans, compositeCtxs);
    assert.equal(planBlurs, 1, 'blur still reaches the plan after a sibling-only style pass');
    assert.equal(compositeBlurs, 1);
    assert.equal(blurRadiusOf(plans[0]), 5);
    assert.deepEqual(
      backdropChainFor(handle, el),
      [{ kind: SIDE_V2_FILTER_KIND.blur, value: 5 }],
      'v2 chain row unchanged by the sibling dirty frame',
    );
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
    // CSS order: the wrap's backdrop-blur (node 6, full-plan index 0) and the
    // inherited screen backdrop-blur (node 7, full-plan index 1) are adjacent
    // at the head of the plan, so both backdrop items land in segment 0's run
    // and the trailing draw segment carries none.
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
      plans[0].backdropBlurs
        .map((b) => [b.nodeId, b.itemIndex, Array.isArray(b.extra) ? b.extra[0] : b.blur])
        .sort((a, b) => a[1] - b[1]),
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
      assert.equal(fullPlan.items[index].extra[0], 9);
    }
    assert.equal(background.nodeId, screenBgItem.nodeId);
  } finally {
    closeHandle(handle);
  }
});

test('M1002 inline backdrop-filter change on the element itself wins on the next frame', async () => {
  const { handle, compositeCtxs } = build({
    html: '<section class="screen" style="width:60px;height:40px;background:#102030"></section>',
    cssTexts: ['.screen { backdrop-filter: blur(5px); }'],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    assert.equal(blurRadiusOf(plans[0]), 5);

    const el = handle.doc.querySelector('.screen');
    el.style.backdropFilter = 'blur(9px)';
    plans.length = 0;
    compositeCtxs.length = 0;
    assert.equal(handle.renderFrame(20).rendered, true);
    assert.equal(blurRadiusOf(plans[0]), 9, 'inline blur(9px) reaches the plan mirror');
    const { planBlurs, compositeBlurs } = backdropCounts(plans, compositeCtxs);
    assert.equal(planBlurs, 1);
    assert.equal(compositeBlurs, 1);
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
    const { planBlurs, background } = backdropCounts(plans, compositeCtxs);
    assert.equal(planBlurs, 1);
    assert.ok(background, 'background item emitted');
    assert.equal(background.flags & 128, 128, 'background carries the kernel clip-path flag');
    assert.ok(background.auxHandle >= 0, 'background carries a kernel clip slot');
    const ownerPlan = plans.find((plan) => Array.isArray(plan.items) && plan.items.includes(background));
    const table = ownerPlan.clipTable;
    assert.ok(table, 'plan carries a clip table');
    const base = Math.round(background.auxHandle) * table.width * 4;
    assert.equal(Math.round(table.data[base]), 1, 'clip row is the polygon shape');
    assert.equal(Math.round(table.data[base + 2]), 4, 'polygon keeps all four vertices');
    assert.equal(blurRadiusOf(plans[0]), 4, 'backdrop blur composes with the clip');
  } finally {
    closeHandle(handle);
  }
});

test('M1002 r2 invalidate + render-only runtime frame keeps the prior backdrop chain until the next style pass', async () => {
  const { handle, compositeCtxs } = build({
    html: '<section class="screen" style="width:60px;height:40px;background:#102030"></section>',
    cssTexts: ['.screen { backdrop-filter: blur(5px); }'],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    assert.equal(backdropCounts(plans, compositeCtxs).planBlurs, 1);

    // A render-only runtime frame skips the style pass entirely: after an
    // inline edit + invalidation the dirty entry keeps its prior snapshot, so
    // the plan still carries the pre-edit blur(5px). The next normal frame
    // recomputes and surfaces blur(9px).
    const resolver = handle.styleResolver;
    const el = handle.doc.querySelector('.screen');
    el.style.backdropFilter = 'blur(9px)';
    resolver.invalidate(el);
    handle.runtime.markRenderOnlyDirty('m1002-r2-dirty-inline');
    plans.length = 0;
    compositeCtxs.length = 0;
    const frame = handle.runtime.renderFrame(20);
    assert.equal(frame.rendered, true);
    assert.equal(frame.renderOnly, true);
    const stale = backdropCounts(plans, compositeCtxs);
    assert.equal(stale.planBlurs, 1, 'render-only frame keeps the prior chain');
    assert.equal(blurRadiusOf(plans[0]), 5, 'dirty inline edit is not sampled on a render-only frame');

    plans.length = 0;
    compositeCtxs.length = 0;
    assert.equal(handle.renderFrame(30).rendered, true);
    const fresh = backdropCounts(plans, compositeCtxs);
    assert.equal(fresh.planBlurs, 1);
    assert.equal(blurRadiusOf(plans[0]), 9, 'next style pass surfaces the live inline blur(9px)');
  } finally {
    closeHandle(handle);
  }
});

test('M1002 r2 proves-absent live inline declaration surfaces its chain on the next style pass', async () => {
  const { handle, compositeCtxs } = build({
    html: '<section class="screen" style="width:60px;height:40px;background:#102030"></section>',
    cssTexts: ['.screen { background: #102030; }'],
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    assert.equal(backdropCounts(plans, compositeCtxs).planBlurs, 0, 'no stylesheet backdrop-filter');

    // The clean entry computed WITHOUT backdrop-filter (proves-absent); a live
    // inline declaration + invalidation leaves it dirty. A render-only frame
    // still emits no blur (no style pass), and the next normal frame surfaces
    // the inline chain instead of keeping the stale clean snapshot.
    const resolver = handle.styleResolver;
    const el = handle.doc.querySelector('.screen');
    el.style.backdropFilter = 'blur(7px)';
    resolver.invalidate(el);
    handle.runtime.markRenderOnlyDirty('m1002-r2-proves-absent');
    plans.length = 0;
    compositeCtxs.length = 0;
    const frame = handle.runtime.renderFrame(20);
    assert.equal(frame.rendered, true);
    assert.equal(frame.renderOnly, true);
    assert.equal(backdropCounts(plans, compositeCtxs).planBlurs, 0, 'render-only frame keeps the proves-absent snapshot');

    plans.length = 0;
    compositeCtxs.length = 0;
    assert.equal(handle.renderFrame(30).rendered, true);
    const { planBlurs, compositeBlurs } = backdropCounts(plans, compositeCtxs);
    assert.equal(planBlurs, 1, 'live inline chain surfaces after the style pass');
    assert.equal(compositeBlurs, 1);
    assert.equal(blurRadiusOf(plans[0]), 7);
  } finally {
    closeHandle(handle);
  }
});

test('M1002 r2 missing-entry refresh resolves stay linear (bounded recompute on a dirty frame)', async () => {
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
    const el = handle.doc.querySelector('.screen');
    el.style.backdropFilter = 'blur(8px)';
    resolver.invalidate(el);
    resolver.resetStats();
    handle.runtime.markRenderOnlyDirty('m1002-r2-perf');
    plans.length = 0;
    compositeCtxs.length = 0;
    const frame = handle.renderFrame(20);
    assert.equal(frame.rendered, true);
    assert.ok(resolver.stats.recomputedCount <= 40, `recompute count bounded per frame, got ${resolver.stats.recomputedCount}`);
    const { planBlurs } = backdropCounts(plans, compositeCtxs);
    assert.equal(planBlurs, 1, 'stylesheet chain still surfaces');
    assert.equal(blurRadiusOf(plans[0]), 8, 'updated inline blur reaches the plan');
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

// M953: clip-path extras recovery must never break narrow dirty-mask invalidation.
//
// Regression pinned here: M915's extras recovery fell back to calling
// `resolver.resolveNode(node)` / `resolver.resolvePseudo(node, pseudo)` without a
// viewport when the side-entry lookup missed (always the case for text nodes walked
// by render-plan's extras lookup). Those calls cached entries under a default
// 0x0 viewport context over the viewport-resolved cache, forcing `resolveDirty`
// to restart from the root and recompute every StyleRecord on redraw/dirty frames
// (fix-round2 P1-4 measured 720 recomputes over 2 frames; timer-only dirty frames
// recomputed whole SVG subtrees).
//
// The kernel-only assembly (committed unified core
// `crates/audit-core/dist-v5/audit_core.wasm`, ABI 5, kernel render plan) emits
// resolved clip geometry into the plan `clipTable` (one row per clip slot; the
// item `auxHandle` indexes the row) and reports recompute counts through
// `styleResolver.stats.recomputedCount` / `getStyleRecordV2(node)`.
//
// Pure Node, deterministic: assertions use StyleRecord recompute counts, v2
// record identity and clip-table geometry, never wall-clock ms.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { createFakePlatform, createMockGL2, readFontShaperWasm } from './helpers.mjs';

const WASM = readFontShaperWasm();
const CORE_WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)),
);
let unifiedCoreCache = null;
function unifiedCore() {
  if (unifiedCoreCache === null) {
    unifiedCoreCache = loadCoreWasm({ wasmBytes: CORE_WASM_BYTES, abi: 5 });
  }
  return unifiedCoreCache;
}
const TEST_FONT_ASSET = encodeFontAsset({
  unitsPerEm: 1000,
  fontSizePx: 1000,
  ascenderUnits: 800,
  descenderUnits: 200,
  lineGapUnits: 0,
  faceIndex: 0,
  fontHash: 0x05ec1735,
  codePoints: Array.from({ length: 0x7f - 0x20 }, (_, i) => 0x20 + i),
  advancesUnits: Array.from({ length: 0x7f - 0x20 }, () => 500),
});

function build(options = {}) {
  const gl = options.gl || createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: options.viewport || { width: 300, height: 200, dpr: 1 },
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: options.html === undefined ? '' : options.html,
    precompiledRules: bakeCssTextsToPrecompiledTable(options.cssTexts || []).bytes,
    renderPlanMode: 'kernel',
    unifiedCore: unifiedCore(),
    fontAsset: TEST_FONT_ASSET,
  });
  return { gl, platform, handle };
}

function capturePlans(handle) {
  const plans = [];
  const original = handle.renderer.drawPlan;
  handle.renderer.drawPlan = function captureDrawPlan(input, packed, ctx) {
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

function backgroundForNode(plan, handle, node) {
  const box = handle.runtime.getLayoutBox(node);
  const items = Array.isArray(plan.items) ? plan.items : [];
  if (!box) return null;
  return items.find((entry) => (
    entry
    && entry.role === 'background'
    && Array.isArray(entry.rect)
    && Math.abs(entry.rect[0] - box.x) < 0.5
    && Math.abs(entry.rect[1] - box.y) < 0.5
    && Math.abs(entry.rect[2] - box.w) < 0.5
    && Math.abs(entry.rect[3] - box.h) < 0.5
  )) || null;
}

function firstBackground(plan) {
  return (plan.items || []).find((entry) => entry && entry.role === 'background') || null;
}

// Decode one kernel clip-table row referenced by an item's `auxHandle`.
// Row layout: [kind, fillRule, pointCount, 0, x, y, w, h, round...]; kind 2 is
// the resolved inset rect (x, y, w, h in floats). Each row spans
// `table.width * 4` floats (129 texels -> 516 floats per row).
function clipRowFor(plan, item) {
  const table = plan && plan.clipTable;
  if (!table || !item || typeof item.auxHandle !== 'number' || item.auxHandle < 0) return null;
  const row = Math.round(item.auxHandle);
  if (row >= table.height) return null;
  const base = row * table.width * 4;
  return {
    kind: Math.round(table.data[base]),
    rect: {
      x: table.data[base + 4],
      y: table.data[base + 5],
      w: table.data[base + 6],
      h: table.data[base + 7],
    },
  };
}

function recordFingerprint(handle, node) {
  const record = handle.styleResolver.getStyleRecordV2(node);
  return record ? Array.from(record).join(',') : null;
}

function redrawFrames(handle, count, startTimestamp) {
  for (let i = 0; i < count; i += 1) {
    handle.runtime.markRenderOnlyDirty();
    const result = handle.renderFrame(startTimestamp + i * 16);
    assert.equal(result.rendered, true, `redraw frame ${i} must render`);
    assert.equal(result.renderOnly, true, `redraw frame ${i} is render-only (no layout/style pass)`);
  }
}

test('clip-perf: many nodes without clip-path recompute zero extra StyleRecords over 4 redraw frames', async () => {
  const items = [];
  for (let i = 0; i < 60; i += 1) {
    items.push(`<div class="hud" style="width:20px;height:12px;background:#00ff00">${i}</div>`);
  }
  const html = `<html><body><canvas id="gl" width="300" height="150"></canvas>${items.join('')}</body></html>`;
  const { handle } = build({ html });
  try {
    assert.equal((await handle.ready).ok, true);
    assert.equal(handle.renderFrame(16).rendered, true);
    const resolver = handle.styleResolver;
    const watched = [handle.root, ...handle.root.querySelectorAll('body, canvas, div.hud')];
    const fingerprintsBefore = watched.map((el) => recordFingerprint(handle, el));
    assert.ok(fingerprintsBefore.every((value) => value !== null), 'every watched node has a v2 style record');
    resolver.resetStats();
    redrawFrames(handle, 4, 32);
    assert.equal(
      resolver.stats.recomputedCount,
      0,
      `redraw frames must recompute 0 extra StyleRecords, got ${resolver.stats.recomputedCount}`,
    );
    watched.forEach((el, idx) => {
      assert.equal(recordFingerprint(handle, el), fingerprintsBefore[idx], `node ${idx} v2 style record must be untouched by redraws`);
    });
  } finally {
    closeHandle(handle);
  }
});

test('clip-perf: unchanged inline and recovered stylesheet clip-path stay cache-stable across 5 redraw frames', async () => {
  const cells = [];
  for (let i = 0; i < 40; i += 1) {
    if (i % 3 === 0) {
      cells.push('<div class="cell" style="width:30px;height:20px;background:#00ff00;clip-path:inset(2px)"></div>');
    } else if (i % 3 === 1) {
      cells.push('<div class="cell recovered" style="width:30px;height:20px;background:#00ff00"></div>');
    } else {
      cells.push('<div class="cell" style="width:30px;height:20px;background:#00ff00;clip-path:circle(8px at 50% 50%)"></div>');
    }
  }
  const html = `<html><body>${cells.join('')}</body></html>`;
  const cssTexts = ['.recovered { clip-path: inset(1px 25px 18px 2px); }'];
  const { handle } = build({ html, cssTexts });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const resolver = handle.styleResolver;
    const elements = [...handle.root.querySelectorAll('div.cell')];
    assert.equal(elements.length, 40);
    const recordsBefore = elements.map((el) => recordFingerprint(handle, el));
    const firstPlan = plans[0];
    assert.ok(firstPlan.clipTable, 'kernel plan carries a clip table');
    assert.equal(firstPlan.clipTable.height, 40, 'one clip slot per clipped/recovered cell');
    const clipRowsBefore = Array.from(firstPlan.clipTable.data);
    const clipped = elements.filter((el) => {
      const item = backgroundForNode(firstPlan, handle, el);
      return item && item.auxHandle >= 0;
    });
    assert.equal(clipped.length, 40, 'inline and recovered stylesheet clips all carry a kernel clip slot');
    const recoveredRow = clipRowFor(firstPlan, backgroundForNode(firstPlan, handle, elements[1]));
    assert.deepEqual(
      recoveredRow,
      { kind: 2, rect: { x: 2, y: 21, w: 3, h: 1 } },
      'recovered stylesheet inset clip row resolves against the border box',
    );

    resolver.resetStats();
    redrawFrames(handle, 5, 20);
    assert.equal(
      resolver.stats.recomputedCount,
      0,
      `unchanged clip-path redraws must cost 0 extra StyleRecords, got ${resolver.stats.recomputedCount}`,
    );
    elements.forEach((el, idx) => {
      assert.equal(recordFingerprint(handle, el), recordsBefore[idx], `node ${idx} v2 record must be reused`);
    });
    assert.ok(plans.length >= 6, 'every redraw built a fresh render plan (extras recovery ran each frame)');
    const latestTable = plans[plans.length - 1].clipTable;
    assert.ok(latestTable, 'latest redraw still carries a clip table');
    assert.equal(latestTable.height, 40);
    assert.deepEqual(
      Array.from(latestTable.data),
      clipRowsBefore,
      'redraw frames reproduce byte-identical kernel clip rows',
    );
  } finally {
    closeHandle(handle);
  }
});

test('clip-perf: timer-only dirty frames with clip-path nodes keep narrow recompute count and reuse sibling StyleRecords', async () => {
  const cells = [];
  for (let i = 0; i < 40; i += 1) {
    cells.push(i % 2 === 0
      ? '<div class="cell" style="width:30px;height:20px;background:#00ff00;clip-path:inset(2px)"></div>'
      : '<div class="cell recovered" style="width:30px;height:20px;background:#00ff00"></div>');
  }
  const html = `<html><body><div id="timer">0</div>${cells.join('')}</body></html>`;
  const cssTexts = ['.recovered { clip-path: inset(1px 25px 18px 2px); }'];
  const { handle } = build({ html, cssTexts });
  try {
    assert.equal((await handle.ready).ok, true);
    assert.equal(handle.renderFrame(10).rendered, true);
    const resolver = handle.styleResolver;
    const cellsEls = [...handle.root.querySelectorAll('div.cell')];
    const fingerprintsBefore = cellsEls.map((el) => recordFingerprint(handle, el));
    assert.ok(fingerprintsBefore.every((value) => value !== null), 'cell side entries present after first frame');
    const timer = handle.root.querySelector('#timer');
    assert.ok(timer, 'timer node exists');

    for (let frame = 0; frame < 5; frame += 1) {
      timer.textContent = String(frame + 1);
      resolver.resetStats();
      assert.equal(handle.renderFrame(20 + frame * 16).rendered, true);
      assert.ok(
        resolver.stats.recomputedCount <= 4,
        `timer-only frame ${frame} must stay narrow (<=4 StyleRecords), got ${resolver.stats.recomputedCount}`,
      );
    }
    cellsEls.forEach((el, idx) => {
      assert.equal(recordFingerprint(handle, el), fingerprintsBefore[idx], `sibling ${idx} StyleRecord must be untouched by timer frames`);
    });
  } finally {
    closeHandle(handle);
  }
});

test('clip-perf: changing an element clip-path updates its clip on the next frame while leaving siblings clean', async () => {
  const html = '<html><body><div id="box" style="width:100px;height:40px;background:#ff0000;clip-path:inset(5px 15px 5px 15px)"></div><div id="sib" style="width:60px;height:20px;background:#0000ff;clip-path:inset(4px)"></div></body></html>';
  const { handle } = build({ html });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const box = handle.root.querySelector('#box');
    const sib = handle.root.querySelector('#sib');
    assert.ok(box && sib);
    const sibFingerprint = recordFingerprint(handle, sib);
    const sibItem0 = backgroundForNode(plans[0], handle, sib);
    const sibRow0 = clipRowFor(plans[0], sibItem0);
    assert.ok(sibRow0, 'sibling starts with a kernel clip row');

    const item0 = backgroundForNode(plans[0], handle, box) || firstBackground(plans[0]);
    assert.ok(item0, 'initial box background item');
    assert.deepEqual(
      clipRowFor(plans[0], item0),
      { kind: 2, rect: { x: 15, y: 5, w: 70, h: 30 } },
      'initial inset() clip row resolves against the border box',
    );

    handle.styleResolver.resetStats();
    box.style.clipPath = 'inset(10px 20px 10px 20px)';
    assert.equal(handle.renderFrame(20).rendered, true);
    const item1 = backgroundForNode(plans[1], handle, box) || firstBackground(plans[1]);
    assert.deepEqual(
      clipRowFor(plans[1], item1),
      { kind: 2, rect: { x: 20, y: 10, w: 60, h: 20 } },
      'inline clip-path mutation reaches paint',
    );
    assert.equal(handle.styleResolver.stats.recomputedCount, 0, 'box clip edit recomputes no StyleRecords');
    assert.equal(recordFingerprint(handle, sib), sibFingerprint, 'sibling StyleRecord untouched by box clip edits');

    box.setAttribute('style', 'width:100px;height:40px;background:#ff0000;clip-path:inset(8px 12px)');
    assert.equal(handle.renderFrame(30).rendered, true);
    const item2 = backgroundForNode(plans[2], handle, box) || firstBackground(plans[2]);
    assert.deepEqual(
      clipRowFor(plans[2], item2),
      { kind: 2, rect: { x: 12, y: 8, w: 76, h: 24 } },
      'style attribute clip-path mutation reaches paint',
    );
    assert.equal(recordFingerprint(handle, sib), sibFingerprint, 'sibling StyleRecord untouched by style attribute edits');

    box.style.clipPath = 'none';
    assert.equal(handle.renderFrame(40).rendered, true);
    const item3 = backgroundForNode(plans[3], handle, box) || firstBackground(plans[3]);
    assert.ok(item3, 'box still paints after clip-path: none');
    assert.equal(item3.auxHandle, -1, 'clip-path: none drops the kernel clip slot');
    assert.equal(clipRowFor(plans[3], item3), null, 'clip-path: none clears resolved clip cleanly');

    const sibItem3 = backgroundForNode(plans[3], handle, sib);
    assert.ok(sibItem3 && sibItem3.auxHandle >= 0, 'sibling clip survives sibling mutations');
    assert.deepEqual(clipRowFor(plans[3], sibItem3), sibRow0, 'sibling clip row stays identical');

    handle.styleResolver.resetStats();
    redrawFrames(handle, 2, 50);
    assert.equal(handle.styleResolver.stats.recomputedCount, 0, 'post-mutation redraw returns to zero recompute');
  } finally {
    closeHandle(handle);
  }
});

test('clip-perf: unchanged padding-box clip reuses cache until reference insets change', async () => {
  const html = '<html><body><div style="width:100px;height:40px;border-width:5px;padding:10px 20px;background:#ff0000;clip-path:padding-box inset(2px)"></div></body></html>';
  const { handle } = build({ html });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const div = handle.root.querySelector('div');
    assert.deepEqual(
      clipRowFor(plans[0], backgroundForNode(plans[0], handle, div) || firstBackground(plans[0])),
      { kind: 2, rect: { x: 7, y: 7, w: 136, h: 56 } },
      'padding-box inset resolves against the padding box (border 5px, padding 10/20)',
    );

    handle.styleResolver.resetStats();
    redrawFrames(handle, 2, 20);
    assert.equal(handle.styleResolver.stats.recomputedCount, 0);
    assert.deepEqual(
      clipRowFor(plans[1], backgroundForNode(plans[1], handle, div) || firstBackground(plans[1])),
      { kind: 2, rect: { x: 7, y: 7, w: 136, h: 56 } },
    );
    assert.deepEqual(
      clipRowFor(plans[2], backgroundForNode(plans[2], handle, div) || firstBackground(plans[2])),
      { kind: 2, rect: { x: 7, y: 7, w: 136, h: 56 } },
    );

    div.style.borderWidth = '10px';
    div.style.padding = '20px 30px';
    assert.equal(handle.renderFrame(50).rendered, true);
    assert.deepEqual(
      clipRowFor(plans[3], backgroundForNode(plans[3], handle, div) || firstBackground(plans[3])),
      { kind: 2, rect: { x: 12, y: 12, w: 156, h: 76 } },
      'padding-box clip row refreshes when border/padding change',
    );
  } finally {
    closeHandle(handle);
  }
});

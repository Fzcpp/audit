// M953: clip-path extras recovery must never break narrow dirty-mask invalidation.
//
// Regression pinned here: M915's extras recovery fell back to calling
// `resolver.resolveNode(node)` / `resolver.resolvePseudo(node, pseudo)` without a
// viewport when `_lookupSideEntry` missed (always the case for text nodes walked
// by render-plan's extras lookup). Those calls cached entries under a default
// 0x0 viewport context over the viewport-resolved cache, forcing `resolveDirty`
// to restart from the root and recompute every StyleRecord on redraw/dirty frames
// (fix-round2 P1-4 measured 720 recomputes over 2 frames; timer-only dirty frames
// recomputed whole SVG subtrees).
//
// Pure Node, deterministic: assertions use StyleRecord recompute counts, cache
// entry / StyleRecord identities and resolved geometry, never wall-clock ms.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { createFakePlatform, createMockGL2, readFontShaperWasm } from './helpers.mjs';

const WASM = readFontShaperWasm();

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
    cssTexts: options.cssTexts,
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
    const elementEntriesBefore = new Map();
    for (const el of [handle.root, ...handle.root.querySelectorAll('body, canvas, div.hud')]) {
      elementEntriesBefore.set(el, resolver._lookupSideEntry(el));
    }
    resolver.resetStats();
    redrawFrames(handle, 4, 32);
    assert.equal(
      resolver.stats.recomputedCount,
      0,
      `redraw frames must recompute 0 extra StyleRecords, got ${resolver.stats.recomputedCount}`,
    );
    for (const [el, entry] of elementEntriesBefore) {
      assert.equal(resolver._lookupSideEntry(el), entry, 'cached side entry identity must not be clobbered');
    }
  } finally {
    closeHandle(handle);
  }
});

test('clip-perf: unchanged inline and recovered stylesheet clip-path stay cache-stable across 5 redraw frames', async () => {
  const cells = [];
  for (let i = 0; i < 40; i += 1) {
    if (i % 3 === 0) {
      cells.push(`<div class="cell" style="width:30px;height:20px;background:#00ff00;clip-path:inset(2px)">${i}</div>`);
    } else if (i % 3 === 1) {
      cells.push(`<div class="cell recovered" style="width:30px;height:20px;background:#00ff00">${i}</div>`);
    } else {
      cells.push(`<div class="cell" style="width:30px;height:20px;background:#00ff00;clip-path:circle(8px at 50% 50%)">${i}</div>`);
    }
  }
  const html = `<html><body>${cells.join('')}</body></html>`;
  const cssTexts = ['.recovered { clip-path: rect(1px 25px 18px 2px); }'];
  const { handle } = build({ html, cssTexts });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const resolver = handle.styleResolver;
    const elements = [...handle.root.querySelectorAll('div.cell')];
    assert.equal(elements.length, 40);
    const sideEntries = elements.map((el) => resolver._lookupSideEntry(el));
    const firstClipTypes = (plans[0].items || []).filter((item) => item.clipPath).map((item) => item.clipPath.type);
    assert.ok(firstClipTypes.includes('rect'), 'recovered stylesheet rect() clip still emitted');

    resolver.resetStats();
    redrawFrames(handle, 5, 20);
    assert.equal(
      resolver.stats.recomputedCount,
      0,
      `unchanged clip-path redraws must cost 0 extra StyleRecords, got ${resolver.stats.recomputedCount}`,
    );
    elements.forEach((el, idx) => {
      assert.equal(resolver._lookupSideEntry(el), sideEntries[idx], `node ${idx} side entry must be reused`);
    });
    assert.ok(plans.length >= 6, 'every redraw built a fresh render plan (extras recovery ran each frame)');
  } finally {
    closeHandle(handle);
  }
});

test('clip-perf: timer-only dirty frames with clip-path nodes keep narrow recompute count and reuse sibling StyleRecords', async () => {
  const cells = [];
  for (let i = 0; i < 40; i += 1) {
    cells.push(i % 2 === 0
      ? `<div class="cell" style="width:30px;height:20px;background:#00ff00;clip-path:inset(2px)">${i}</div>`
      : `<div class="cell recovered" style="width:30px;height:20px;background:#00ff00">${i}</div>`);
  }
  const html = `<html><body><div id="timer">0</div>${cells.join('')}</body></html>`;
  const cssTexts = ['.recovered { clip-path: rect(1px 25px 18px 2px); }'];
  const { handle } = build({ html, cssTexts });
  try {
    assert.equal((await handle.ready).ok, true);
    assert.equal(handle.renderFrame(10).rendered, true);
    const resolver = handle.styleResolver;
    const cellsEls = [...handle.root.querySelectorAll('div.cell')];
    const recordsBefore = cellsEls.map((el) => {
      const entry = resolver._lookupSideEntry(el);
      assert.ok(entry, 'cell side entry present after first frame');
      return entry.record;
    });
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
      assert.equal(resolver._lookupSideEntry(el).record, recordsBefore[idx], `sibling ${idx} StyleRecord must be untouched by timer frames`);
    });
  } finally {
    closeHandle(handle);
  }
});

test('clip-perf: changing an element clip-path updates its clip on the next frame while leaving siblings clean', async () => {
  const html = '<html><body><div id="box" style="width:100px;height:40px;background:#ff0000;clip-path:rect(5px 95px 35px 15px)">a</div><div id="sib" style="width:60px;height:20px;background:#0000ff;clip-path:inset(4px)">b</div></body></html>';
  const { handle } = build({ html });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    const box = handle.root.querySelector('#box');
    const sib = handle.root.querySelector('#sib');
    assert.ok(box && sib);
    const sibEntry = handle.styleResolver._lookupSideEntry(sib);
    assert.ok(sibEntry);

    const item0 = backgroundForNode(plans[0], handle, box) || firstBackground(plans[0]);
    assert.ok(item0, 'initial box background item');
    assert.deepEqual(item0.resolvedClipPath.rect, { x: 15, y: 5, w: 80, h: 30 });

    box.style.clipPath = 'rect(10px 80px 30px 20px)';
    assert.equal(handle.renderFrame(20).rendered, true);
    const item1 = backgroundForNode(plans[1], handle, box) || firstBackground(plans[1]);
    assert.deepEqual(item1.resolvedClipPath.rect, { x: 20, y: 10, w: 60, h: 20 }, 'inline clip-path mutation reaches paint');

    box.setAttribute('style', 'width:100px;height:40px;background:#ff0000;clip-path:xywh(10px 10px 50px 20px)');
    assert.equal(handle.renderFrame(30).rendered, true);
    const item2 = backgroundForNode(plans[2], handle, box) || firstBackground(plans[2]);
    assert.equal(item2.clipPath.type, 'xywh');
    assert.deepEqual(item2.resolvedClipPath.rect, { x: 10, y: 10, w: 50, h: 20 }, 'style attribute clip-path mutation reaches paint');

    box.style.clipPath = 'none';
    assert.equal(handle.renderFrame(40).rendered, true);
    const item3 = backgroundForNode(plans[3], handle, box) || firstBackground(plans[3]);
    assert.equal(item3.resolvedClipPath, undefined, 'clip-path: none clears resolved clip cleanly');

    const item3Sib = backgroundForNode(plans[3], handle, sib);
    assert.ok(item3Sib && item3Sib.resolvedClipPath, 'sibling clip survives sibling mutations');
    assert.equal(handle.styleResolver._lookupSideEntry(sib).record, sibEntry.record, 'sibling StyleRecord not recomputed by box clip edits');

    handle.styleResolver.resetStats();
    redrawFrames(handle, 2, 50);
    assert.equal(handle.styleResolver.stats.recomputedCount, 0, 'post-mutation redraw returns to zero recompute');
  } finally {
    closeHandle(handle);
  }
});

test('clip-perf: unchanged padding-box clip reuses cache until reference insets change', async () => {
  const html = '<html><body><div style="width:100px;height:40px;border-width:5px;padding:10px 20px;background:#ff0000;clip-path:padding-box inset(2px)">x</div></body></html>';
  const { handle } = build({ html });
  try {
    assert.equal((await handle.ready).ok, true);
    const plans = capturePlans(handle);
    assert.equal(handle.renderFrame(10).rendered, true);
    assert.deepEqual(firstBackground(plans[0]).clipBox, { x: 5, y: 5, w: 140, h: 60 });

    handle.styleResolver.resetStats();
    redrawFrames(handle, 2, 20);
    assert.equal(handle.styleResolver.stats.recomputedCount, 0);
    assert.deepEqual(firstBackground(plans[1]).clipBox, { x: 5, y: 5, w: 140, h: 60 });
    assert.deepEqual(firstBackground(plans[2]).clipBox, { x: 5, y: 5, w: 140, h: 60 });

    const div = handle.root.querySelector('div');
    div.style.borderWidth = '10px';
    div.style.padding = '20px 30px';
    assert.equal(handle.renderFrame(50).rendered, true);
    assert.deepEqual(firstBackground(plans[3]).clipBox, { x: 10, y: 10, w: 160, h: 80 }, 'padding-box clipBox refreshes when border/padding change');
  } finally {
    closeHandle(handle);
  }
});

// M315: DPR2 vsChrome ink residual — Chrome DOM paints text baselines on integer
// CSS pixels (measured Chrome 159 DPR1/DPR2: baseline moves in whole CSS-px steps at
// half-CSS thresholds; canvas 2D bakes glyphs the same way, so the 48px atlas
// baseline 52.8 rasterizes at row 53). mountIR's glyph quad baseline previously
// rendered at (53-0.5)/(72-1)*quadH = 1.10915*fontSize CSS px instead of the design
// 1.1*fontSize, and the DOM mirror always painted round(designBaseline) — the
// mismatch was up to +1.24 device px at 24px / -0.51 at 16px at DPR2.
// M315 bakes at the explicit integer baseline and snaps each glyph quad so
// startY (still an integer CSS px) + glyphQuadBaselineOffset(quadH) === baselineY
// === Math.round(designBaseline) exactly. These tests pin the constants, the snap
// math on the preset sizes, and that own-rust kernel packs the same snapped quad
// bytes as the prototype draw-plan (irVsOld parity).
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ATLAS_BASELINE_OFFSET,
  ATLAS_CELL_H,
  ATLAS_CELL_W,
  ATLAS_FONT_SIZE,
  ATLAS_RASTER_BASELINE,
  bakeGlyphsIntoAtlas,
  createFallbackGlyphMetrics,
  glyphCellOrigin,
  glyphQuadBaselineOffset,
} from '../../prototypes/mountir/text-atlas.mjs';
import {
  computeGlyphQuadSnap,
  computeTextSlotGeometry,
  computeTextQuadsLocal,
  snapKernelGlyphItem,
} from '../../prototypes/mountir/draw-plan.mjs';
import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { createFullSceneBundle, buildDeckShellInstances, buildDeckCardInstances, buildHudInstances } from '../../prototypes/mountir/presets.mjs';
import { readOwnKernelWasm } from './helpers.mjs';

function fullSceneInstances() {
  return [...buildDeckShellInstances(), ...buildDeckCardInstances({ count: 22 }), ...buildHudInstances({ handCount: 5 })];
}

function syntheticProvider() {
  return createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, lineHeightPx: 28 });
}

async function makePage() {
  const page = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: readOwnKernelWasm(), textProvider: syntheticProvider() });
  await page.ready;
  return page;
}

function presetTextNodes() {
  const bundle = createFullSceneBundle();
  const out = [];
  const templates = Array.isArray(bundle.templates) ? bundle.templates : Object.values(bundle.templates || {});
  for (const tpl of templates) {
    for (const node of tpl.nodes || []) {
      if (node.kind === 'text' && !node.prototypeTextBlock) out.push({ template: tpl.name, node });
    }
  }
  return out;
}

test('M315: atlas bakes at the integer raster baseline Chrome snaps 52.8 to', () => {
  assert.equal(ATLAS_FONT_SIZE, 48);
  assert.equal(ATLAS_CELL_W, 32);
  assert.equal(ATLAS_CELL_H, 72);
  assert.ok(Math.abs(ATLAS_BASELINE_OFFSET - 52.8) < 1e-9);
  assert.equal(ATLAS_RASTER_BASELINE, 53);
  const calls = [];
  const ctx = {
    font: '',
    fillStyle: '',
    textBaseline: '',
    textAlign: '',
    measureText() { return { width: 20 }; },
    fillText(ch, x, y) { calls.push({ ch, x, y }); },
  };
  bakeGlyphsIntoAtlas(ctx, createFallbackGlyphMetrics(), [0x31]); // '1'
  const origin = glyphCellOrigin(0x31 - 0x20);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].y, origin.y + 53);
});

test('M315: glyphQuadBaselineOffset maps the integer atlas baseline through the UV inset', () => {
  // Shader samples texel centers [0.5, cellH-0.5] across the quad height.
  for (const quadH of [24, 27, 30, 33, 36, 36.51428571428571]) {
    const expected = ((53 - 0.5) / (72 - 1)) * quadH;
    assert.ok(Math.abs(glyphQuadBaselineOffset(quadH) - expected) < 1e-12, `quadH ${quadH}`);
  }
  assert.equal(glyphQuadBaselineOffset(36, 1), 0, 'degenerate cellH guard');
});

test('M315: computeTextSlotGeometry snaps the rendered glyph baseline onto the Chrome DOM integer CSS grid', () => {
  const gm = createFallbackGlyphMetrics();
  const nodes = presetTextNodes();
  assert.ok(nodes.length >= 9, `expected preset text nodes, got ${nodes.length}`);
  let checked = 0;
  for (const { template, node } of nodes) {
    const geo = computeTextSlotGeometry(node, gm);
    const label = `${template}:${node.id} fs=${node.fontSize}`;
    assert.ok(Number.isInteger(geo.startY), `${label} startY integer`);
    assert.ok(Number.isInteger(geo.designStartY), `${label} designStartY integer`);
    assert.ok(Number.isInteger(geo.baselineY), `${label} baselineY integer`);
    assert.equal(geo.baselineY, Math.round(geo.designBaseline), `${label} baselineY rounds designBaseline`);
    assert.ok(Math.abs(geo.startY + glyphQuadBaselineOffset(geo.quadH) - geo.baselineY) < 1e-9, `${label} rendered baseline === baselineY`);
    assert.ok(Math.abs(geo.quadH - geo.designQuadH) <= 1, `${label} quadH absorbs at most 1 CSS px of baseline snap`);
    // Horizontal / slot arithmetic is untouched.
    const scale = node.fontSize / gm.fontSize;
    assert.equal(geo.quadW, Math.round(gm.cellW * scale), `${label} quadW`);
    assert.equal(geo.designQuadH, Math.round(gm.cellH * scale), `${label} designQuadH`);
    assert.equal(geo.stepX, Math.max(Math.round(node.charAdvance !== undefined ? node.charAdvance : (node.advanceEm || 0.6) * node.fontSize), geo.quadW), `${label} stepX`);
    checked += 1;
  }
  assert.ok(checked >= 9);

  // Chrome anchor measurements (probe, Chrome 159): DOM text painted baseline
  // = round(designBaseline). Local template boxes (the frozen scene places the
  // components at integer origins, so local + origin is the probe's stage value):
  // timerText 24px [137,12,116,42] 41.4 -> 41; elixirNum 24px [322,740,46,40]
  // 768.4 -> 768; cardTile levelText 16px [12,108,84,24] 125.6 -> 126 (probe
  // stage 225.6); handCard costText 18px [-5,-5,24,24] 13.8 -> 14 (probe stage
  // 667.8); crown 22px [16,18,62,32] 42.2 -> 42.
  const anchors = new Map();
  for (const { node } of nodes) {
    if (node.id === 'timerText') anchors.set('timerText', node);
    if (node.id === 'elixirNum') anchors.set('elixirNum', node);
    if (node.id === 'levelText' && !anchors.has('levelText')) anchors.set('levelText', node);
    if (node.id === 'costText') anchors.set('costText', node);
    if (node.id === 'leftCrownText') anchors.set('leftCrownText', node);
  }
  const timer = computeTextSlotGeometry(anchors.get('timerText'), gm);
  assert.equal(timer.designStartY, 15);
  assert.equal(timer.designBaseline, 41.4);
  assert.equal(timer.baselineY, 41);
  assert.equal(timer.startY, 14, '24px startY shifts up one CSS px to absorb the snap remainder');
  assert.ok(Math.abs(timer.quadH - 36.51428571428571) < 1e-9);
  const level = computeTextSlotGeometry(anchors.get('levelText'), gm);
  assert.equal(level.designStartY, 108);
  assert.equal(level.designBaseline, 125.6);
  assert.equal(level.baselineY, 126);
  assert.equal(level.startY, 108);
  assert.ok(Math.abs(level.quadH - 24.34285714285714) < 1e-9);
  assert.equal(computeTextSlotGeometry(anchors.get('elixirNum'), gm).baselineY, 768);
  assert.equal(computeTextSlotGeometry(anchors.get('costText'), gm).baselineY, 14);
  assert.equal(computeTextSlotGeometry(anchors.get('leftCrownText'), gm).baselineY, 42);
});

test('M315: computeGlyphQuadSnap guards non-finite / degenerate metrics', () => {
  const gm = createFallbackGlyphMetrics();
  const bad = computeGlyphQuadSnap({ designStartY: 10, fontSize: 16, designQuadH: 24, glyphMetrics: { ...gm, cellH: 1 } });
  assert.equal(bad.snapped, false);
  assert.equal(bad.startY, 10);
  assert.equal(bad.quadH, 24);
  const nan = computeGlyphQuadSnap({ designStartY: NaN, fontSize: 16, designQuadH: 24, glyphMetrics: gm });
  assert.equal(nan.snapped, false);
});

test('M315: own-rust kernel glyph items snap to the same quad as prototype computeTextSlotGeometry', async () => {
  const gm = createFallbackGlyphMetrics();
  // Legacy own-kernel-session inline geometry (designStartY integer + designQuadH
  // integer) is rewritten by snapKernelGlyphItem into the snapped quad the
  // prototype mount writes via computeTextQuadsLocal.
  let snappedItems = 0;
  for (const { node } of presetTextNodes()) {
    const geo = computeTextSlotGeometry(node, gm);
    const legacyQuadH = geo.designQuadH;
    for (let q = 0; q < geo.maxChars; q += 1) {
      const legacyRect = [geo.baseX + q * geo.stepX, geo.designStartY, geo.baseX + q * geo.stepX + geo.quadW, geo.designStartY + legacyQuadH];
      const item = { kindLabel: 'glyph', node, localRect: legacyRect.slice(), rect: legacyRect.slice() };
      const snapped = snapKernelGlyphItem(item, gm);
      assert.equal(snapped.localRect[1], geo.startY, `${node.id} glyph ${q} y0`);
      assert.equal(snapped.localRect[3], Math.fround(geo.startY + geo.quadH), `${node.id} glyph ${q} y1`);
      assert.equal(snapped.localRect[0], legacyRect[0]);
      assert.equal(snapped.localRect[2], legacyRect[2]);
      const quads = computeTextQuadsLocal('0'.repeat(geo.maxChars), geo).quads;
      assert.equal(snapped.localRect[1], quads[q].rect[1]);
      assert.equal(snapped.localRect[3], Math.fround(quads[q].rect[3]));
      snappedItems += 1;
    }
  }
  assert.ok(snappedItems >= 25, `snapped ${snappedItems} preset glyph items`);
  // Non-glyph items pass through untouched.
  const pass = { kindLabel: 'fill', node: { fontSize: 24 }, localRect: [0, 0, 10, 10], rect: [0, 0, 10, 10] };
  assert.equal(snapKernelGlyphItem(pass, gm), pass);

  // End-to-end own-rust mount: pool glyph bytes equal the snapped geometry
  // (24px timerText quad top 14, fractional quadH) — the pre-M315 own-rust arm
  // kept the legacy inline quad (designStartY 15 / quadH 36).
  const page = await makePage();
  try {
    page.mountIR(createFullSceneBundle(), fullSceneInstances());
    const ctrl = page.ownKernelController;
    const plan = ctrl.drawPlan;
    let checked = 0;
    let sawTimerSnap = false;
    for (const comp of plan.components) {
      for (const binding of comp.bindings.values()) {
        if (binding.type !== 'text' || binding.prototypeTextBlock) continue;
        const geo = binding.geometry;
        const effectiveText = comp.textValues.has(binding.name) ? comp.textValues.get(binding.name) : binding.node.text;
        const quads = computeTextQuadsLocal(effectiveText, geo).quads;
        for (let q = 0; q < binding.quadPoolSlots.length; q += 1) {
          const base = binding.quadPoolSlots[q] * 52;
          const rect = [plan.pool.slotF32[base], plan.pool.slotF32[base + 1], plan.pool.slotF32[base + 2], plan.pool.slotF32[base + 3]];
          assert.equal(rect[1], geo.startY, `${comp.key}:${binding.name} q${q} y0`);
          assert.equal(rect[3], Math.fround(geo.startY + geo.quadH), `${comp.key}:${binding.name} q${q} y1`);
          assert.equal(rect[1], Math.fround(quads[q].rect[1]));
          assert.equal(rect[3], Math.fround(quads[q].rect[3]));
          if (binding.node.id === 'timerText' && binding.node.fontSize === 24) {
            assert.equal(rect[1], 14);
            assert.ok(Math.abs((rect[3] - rect[1]) - 36.51428571428571) < 1e-4);
            sawTimerSnap = true;
          }
          checked += 1;
        }
      }
    }
    assert.ok(checked >= 60, `checked ${checked} own-rust glyph slots`);
    assert.ok(sawTimerSnap, '24px timerText own-rust glyph slot snapped to startY 14 / quadH 36.514');
  } finally {
    try { page.ownKernelController?.dispose(); } catch {}
    try { page.dispose?.(); } catch {}
  }
});

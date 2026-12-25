// M333: frozen-scenario geometry proof that packing native atlas pages two per
// row band keeps the M318 DPR1/DPR2 text geometry bit-for-bit unchanged while
// making all 4 native pages (22px included) fit the WebGL2 minimum
// MAX_TEXTURE_SIZE 2048. The DOM-mirror metrics (unclamped reference) and the
// 2048-clamped engine plan must produce identical slot geometry and identical
// DOM-mirror HTML for every preset text node.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildDomMirrorHtml,
  buildFrozenScenario,
  domMirrorGlyphMetricsForDpr,
  effectiveSlotValues,
} from '../../tools/m1/visual-evidence-capture.mjs';
import {
  computeTextQuadsLocal,
  computeTextSlotGeometry,
} from '../../prototypes/mountir/draw-plan.mjs';
import {
  ATLAS_BASE_HEIGHT,
  ATLAS_CELL_H,
  ATLAS_CELL_W,
  ATLAS_HEIGHT,
  ATLAS_MAX_WIDTH,
  ATLAS_WIDTH,
  atlasHeightForPlan,
  atlasWidthForPlan,
  collectTextFontSizes,
  createFallbackGlyphMetrics,
  glyphSlotIndex,
  resolveNativeGlyphPlan,
} from '../../prototypes/mountir/text-atlas.mjs';

function frozenTextNodes(bundle) {
  const out = [];
  const templates = Array.isArray(bundle.templates) ? bundle.templates : Object.values(bundle.templates || {});
  for (const tpl of templates) {
    for (const node of tpl.nodes || []) {
      if (node.kind === 'text' && !node.prototypeTextBlock) out.push({ template: tpl.name, node });
    }
  }
  return out;
}

test('M333 m1-gate: frozen DPR2 geometry under 2048 matches the DOM-mirror reference and keeps 22px native', () => {
  const s = buildFrozenScenario();
  const vals = effectiveSlotValues(s.bundle, s.instances, s.updates);
  const gmDom2 = domMirrorGlyphMetricsForDpr(s.bundle, 2);
  assert.equal(gmDom2.nativePlan.ok, true);
  assert.equal(gmDom2.nativePlan.maxPageIndex, 4);

  // The engine plan resolved against the WebGL2 minimum 2048 must select the
  // exact same native pages as the DOM-mirror reference (no clamp, no 22px drop).
  const plan2048 = resolveNativeGlyphPlan({
    fontSizes: [...collectTextFontSizes(s.bundle)],
    dpr: 2,
    maxTextureSize: 2048,
  });
  assert.equal(plan2048.ok, true);
  assert.equal(plan2048.maxPageIndex, 4);
  assert.equal(plan2048.clampedByMaxTextureSize, false);
  for (const px of [32, 36, 40, 44, 48]) {
    assert.deepEqual(plan2048.pageByPx.get(px), gmDom2.nativePlan.pageByPx.get(px), `pageByPx ${px}px`);
  }
  assert.equal(plan2048.pageByPx.get(48).slotBase, 0, '24px reuses the 48px base page');
  assert.equal(plan2048.pageByPx.get(32).slotBase, 96);
  assert.equal(plan2048.pageByPx.get(36).slotBase, 192);
  assert.equal(plan2048.pageByPx.get(40).slotBase, 288);
  assert.equal(plan2048.pageByPx.get(44).slotBase, 384, '22px is packed native page 4');
  assert.equal(atlasWidthForPlan(plan2048), 1024);
  assert.equal(atlasHeightForPlan(plan2048), 1296);
  assert.equal(atlasWidthForPlan(plan2048), ATLAS_MAX_WIDTH);
  assert.equal(atlasHeightForPlan(plan2048), ATLAS_HEIGHT);
  assert.ok(atlasWidthForPlan(plan2048) <= 2048 && atlasHeightForPlan(plan2048) <= 2048);

  const gm2048 = { ...createFallbackGlyphMetrics(), nativePlan: plan2048 };
  const legacyGm = createFallbackGlyphMetrics();
  let checked = 0;
  for (const { node } of frozenTextNodes(s.bundle)) {
    const domGeo = computeTextSlotGeometry(node, gmDom2);
    const geo2048 = computeTextSlotGeometry(node, gm2048);
    const legacyGeo = computeTextSlotGeometry(node, legacyGm);
    assert.deepEqual(geo2048, domGeo, `${node.id} ${node.fontSize}px geometry equals DOM-mirror reference`);
    assert.equal(geo2048.native, true, `${node.id} stays native at 2048`);
    assert.equal(geo2048.nativeDpr, 2);
    assert.equal(geo2048.quadW, (ATLAS_CELL_W - 1) / 2, `${node.id} quadW 15.5`);
    assert.equal(geo2048.quadH, (ATLAS_CELL_H - 1) / 2, `${node.id} quadH 35.5`);
    // M318 design anchors unchanged: glyph center and integer baseline preserved.
    assert.ok(Math.abs((geo2048.baseX + geo2048.quadW / 2) - (legacyGeo.baseX + legacyGeo.quadW / 2)) < 1e-9, `${node.id} center`);
    assert.ok(Math.abs(geo2048.baselineY - legacyGeo.baselineY) < 1e-12, `${node.id} baselineY`);
    for (let i = 0; i < geo2048.maxChars; i += 1) {
      const frac = (geo2048.xs[i] * 2) - Math.floor(geo2048.xs[i] * 2);
      assert.equal(frac, 0.5, `${node.id} slot ${i} half-integer device origin`);
    }
    // Every native slot carries the packed page slotBase in its glyph index.
    const entry = plan2048.pageByPx.get(node.fontSize * 2);
    assert.equal(geo2048.atlasSlotBase, entry.slotBase, `${node.id} atlasSlotBase`);
    checked += 1;
  }
  assert.ok(checked >= 9, `checked ${checked} frozen text nodes`);

  // The DOM mirror HTML rendered for the reference window is byte-identical
  // when built from the 2048-clamped engine metrics (same per-slot geometry).
  const htmlReference = buildDomMirrorHtml({ bundle: s.bundle, instances: s.instances, slotValuesByKey: vals, dpr: 2 });
  const html2048 = buildDomMirrorHtml({
    bundle: s.bundle,
    instances: s.instances,
    slotValuesByKey: vals,
    dpr: 2,
    glyphMetrics: gm2048,
  });
  assert.equal(html2048, htmlReference, 'DOM-mirror DPR2 HTML unchanged under the 2048 plan');

  // M318 worst sample hud:leftCrownText (22px): native page 4, 1:1 quad, real glyph code.
  const crownNode = s.bundle.templates.find((t) => t.name === 'battleHud').nodes.find((n) => n.id === 'leftCrownText');
  const crownGeo = computeTextSlotGeometry(crownNode, gm2048);
  assert.equal(crownGeo.native, true);
  assert.equal(crownGeo.nativeFontPx, 44);
  assert.equal(crownGeo.atlasSlotBase, 384);
  const crownQuads = computeTextQuadsLocal(crownNode.text || '0', crownGeo);
  assert.equal(crownQuads.quads[0].glyphIndex, 384 + glyphSlotIndex((crownNode.text || '0').charCodeAt(0)));

  // Teeth: a 1024 limit would clamp to 3 native pages and drop 22px to legacy
  // geometry — the 2048 result above is not accidental.
  const plan1024 = resolveNativeGlyphPlan({
    fontSizes: [...collectTextFontSizes(s.bundle)],
    dpr: 2,
    maxTextureSize: 1024,
  });
  assert.equal(plan1024.maxPageIndex, 3);
  assert.equal(plan1024.clampedByMaxTextureSize, true);
  const gm1024 = { ...createFallbackGlyphMetrics(), nativePlan: plan1024 };
  assert.equal(computeTextSlotGeometry(crownNode, gm1024).native, undefined, '22px would fall back at 1024');
});

test('M333 m1-gate: frozen DPR1 geometry stays legacy and pays the 512x432 base page', () => {
  const s = buildFrozenScenario();
  const vals = effectiveSlotValues(s.bundle, s.instances, s.updates);
  const gmDom1 = domMirrorGlyphMetricsForDpr(s.bundle, 1);
  assert.equal(gmDom1.nativePlan, undefined, 'odd DPR keeps legacy geometry');
  const legacyGm = createFallbackGlyphMetrics();
  const oddPlan = resolveNativeGlyphPlan({ fontSizes: [...collectTextFontSizes(s.bundle)], dpr: 1, maxTextureSize: 2048 });
  assert.equal(oddPlan.ok, false);
  assert.equal(atlasWidthForPlan(oddPlan), ATLAS_WIDTH);
  assert.equal(atlasHeightForPlan(oddPlan), ATLAS_BASE_HEIGHT);
  assert.equal(atlasWidthForPlan(oddPlan), 512);
  assert.equal(atlasHeightForPlan(oddPlan), 432);

  for (const { node } of frozenTextNodes(s.bundle)) {
    const geoDom1 = computeTextSlotGeometry(node, gmDom1);
    const geoLegacy = computeTextSlotGeometry(node, legacyGm);
    assert.deepEqual(geoDom1, geoLegacy, `${node.id} DPR1 geometry unchanged`);
    assert.equal(geoDom1.native, undefined);
  }
  const htmlDpr1 = buildDomMirrorHtml({ bundle: s.bundle, instances: s.instances, slotValuesByKey: vals, dpr: 1 });
  const htmlLegacy = buildDomMirrorHtml({
    bundle: s.bundle,
    instances: s.instances,
    slotValuesByKey: vals,
    dpr: 1,
    glyphMetrics: legacyGm,
  });
  assert.equal(htmlDpr1, htmlLegacy, 'DOM-mirror DPR1 HTML unchanged');

  // M318 anchor: timerText at DPR1 keeps the legacy quadW 16 and snapped quadH.
  const timerNode = s.bundle.templates.find((t) => t.name === 'battleHud').nodes.find((n) => n.id === 'timerText');
  const timerLegacy = computeTextSlotGeometry(timerNode, legacyGm);
  assert.equal(timerLegacy.quadW, 16);
  assert.equal(timerLegacy.atlasSlotBase, undefined);
  assert.ok(Number.isInteger(timerLegacy.baselineY));
});

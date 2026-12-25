// M324: atlas metrics.advances is not an input to slot geometry / kernel glyph snapping —
// swapping advance values (e.g. a matched-face FontShaper source in text-atlas.mjs) cannot
// move the box/irVsOld/pixel gates. Teeth: if draw-plan ever starts deriving geometry from
// glyphMetrics.advances, the zero/NaN/arbitrary advance arms below diverge.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  ATLAS_GLYPH_COUNT,
  createFallbackGlyphMetrics,
  resolveNativeGlyphPlan,
  collectTextFontSizes,
} from '../../prototypes/mountir/text-atlas.mjs';
import {
  computeTextSlotGeometry,
  snapKernelGlyphItem,
} from '../../prototypes/mountir/draw-plan.mjs';
import { createFullSceneBundle } from '../../prototypes/mountir/presets.mjs';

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

function metricsWithAdvances(advances, dpr) {
  const base = createFallbackGlyphMetrics();
  const plan = resolveNativeGlyphPlan({ fontSizes: [...collectTextFontSizes(createFullSceneBundle())], dpr });
  return { ...base, advances, nativePlan: plan };
}

test('M324 atlas advances cannot change text slot geometry or glyph snapping (box/pixel gates are advances-independent)', () => {
  const nodes = presetTextNodes();
  assert.ok(nodes.length >= 9, `expected preset text nodes, got ${nodes.length}`);
  const variants = {
    zeros: new Float64Array(ATLAS_GLYPH_COUNT),
    canvasConsolas: new Float64Array(ATLAS_GLYPH_COUNT).fill(26.390625),
    arialMismatch: new Float64Array(ATLAS_GLYPH_COUNT).fill(13.3359375),
    nanPoison: new Float64Array(ATLAS_GLYPH_COUNT).fill(Number.NaN),
  };
  for (const dpr of [1, 2]) {
    const reference = metricsWithAdvances(variants.canvasConsolas, dpr);
    for (const { node } of nodes) {
      const refGeo = computeTextSlotGeometry(node, reference);
      for (const [label, advances] of Object.entries(variants)) {
        const gm = metricsWithAdvances(advances, dpr);
        const geo = computeTextSlotGeometry(node, gm);
        assert.deepEqual(geo, refGeo, `dpr=${dpr} ${node.id}: geometry must not depend on advances (${label})`);
        const active = refGeo.native ? refGeo.atlasSlotBase + 0 : 0;
        const rect = [refGeo.baseX, refGeo.startY, refGeo.baseX + refGeo.quadW, refGeo.startY + refGeo.quadH];
        const item = { kindLabel: 'glyph', node, localRect: rect.slice(), rect: rect.slice(), glyphIndex: active, active: true };
        const refSnap = snapKernelGlyphItem(item, reference);
        const snap = snapKernelGlyphItem(item, gm);
        assert.deepEqual(snap, refSnap, `dpr=${dpr} ${node.id}: glyph snap must not depend on advances (${label})`);
      }
    }
  }
  // Source teeth: draw-plan / expected-boxes must not start reading glyphMetrics.advances.
  const drawPlanSrc = readFileSync(new URL('../../prototypes/mountir/draw-plan.mjs', import.meta.url), 'utf8');
  const expectedBoxesSrc = readFileSync(new URL('../../prototypes/mountir/expected-boxes.mjs', import.meta.url), 'utf8');
  for (const [label, src] of [['draw-plan.mjs', drawPlanSrc], ['expected-boxes.mjs', expectedBoxesSrc]]) {
    assert.equal(/glyphMetrics\.advances|\.advances\s*\[/.test(src), false, `${label} must not read atlas advances for geometry/boxes`);
  }
});

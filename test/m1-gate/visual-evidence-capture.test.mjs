import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildFrozenScenario,
  effectiveSlotValues,
  computeProgressFillRect,
  buildDomMirrorHtml,
  domMirrorGlyphMetricsForDpr,
  pairBoxesById,
  annotateMountirBoxes,
  compareTextContents,
  evaluateSettled,
  crossArmSignatureMismatch,
  computeVsChromeMetrics,
  computeIrVsOldMetrics,
  intersectRects,
  clipVisibleRect,
  computeVerticalCorrectionPx,
  assembleVisualEvidence,
  buildEnvironmentManifest,
  GOLDEN_KIND_DOM_MIRROR,
  parseCaptureArgs,
  resolveCaptureOutDir,
} from '../../tools/m1/visual-evidence-capture.mjs';
import { normalizeVisualEvidence } from '../../tools/m1/visual-evidence-adapter.mjs';
import { computeTextSlotGeometry } from '../../prototypes/mountir/draw-plan.mjs';
import { createFallbackGlyphMetrics, glyphQuadBaselineOffset } from '../../prototypes/mountir/text-atlas.mjs';
import { makeFormalEnvManifest, makeLinuxReferenceEnvManifest } from './helpers.mjs';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');

// playwright/pngjs/pixelmatch live in the MAIN checkout's typora-wt-audit
// (worktrees share the main .git common dir; submodule dirs are absent here).
function mainRootFromGit() {
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: AUDIT_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return common ? path.dirname(common) : path.resolve(AUDIT_ROOT, '..');
  } catch {
    return path.resolve(AUDIT_ROOT, '..');
  }
}

async function loadTestDeps() {
  try {
    const { createRequire } = await import('node:module');
    const marker = path.join(mainRootFromGit(), 'typora-wt-audit', 'package.json');
    const req = createRequire(marker);
    const PNG = req('pngjs').PNG;
    const pixelmatchMod = req('pixelmatch');
    return { PNG, pixelmatch: typeof pixelmatchMod === 'function' ? pixelmatchMod : pixelmatchMod.default };
  } catch {
    return null; // deps unavailable in this env; browser run covers the wiring.
  }
}

function hasError(result, code, pathPrefix) {
  return result.errors.some((e) => e.code === code && (pathPrefix === undefined || e.path.startsWith(pathPrefix)));
}

// --------------------------------------------------------------- frozen scenario

test('capture: frozen scenario mirrors runColdMountScenario placement + frozen updates', () => {
  const s = buildFrozenScenario();
  assert.equal(s.instances.length, 29);
  const card2 = s.instances.find((i) => i.key === 'card-2');
  assert.deepEqual({ x: card2.x, y: card2.y }, { x: 266, y: 100 });
  assert.deepEqual(card2.slots, { level: '12', progress: 0.54, selected: true });
  assert.equal(s.updates.length, 10);
  const vals = effectiveSlotValues(s.bundle, s.instances, s.updates);
  assert.equal(vals['card-2'].progress, 0.92);
  assert.equal(vals['card-2'].selected, false);
  assert.equal(vals['card-2'].level, '14');
  assert.equal(vals['card-0'].selected, true);
  assert.equal(vals.hud.timer, '1:45');
  assert.equal(vals.hud.elixirProgress, 0.75);
  assert.equal(vals['hand-0'].selected, true);
  // Unknown update target / template must fail closed, never silently drop.
  assert.throws(() => effectiveSlotValues(s.bundle, s.instances, [{ key: 'nope', slot: 'x', value: 1 }]), /unknown instance/);
});

test('capture: computeProgressFillRect mirrors draw-plan fround semantics', () => {
  assert.deepEqual(computeProgressFillRect([12, 96, 84, 7], 0.7), [12, 96, 12 + 84 * Math.fround(0.7), 103]);
  assert.deepEqual(computeProgressFillRect([24, 752, 290, 16], 0.75), [24, 752, 24 + 290 * 0.75, 768]);
  assert.throws(() => computeProgressFillRect([0, 0, 10, 10], 'x'), /finite/);
});

test('capture: DOM mirror emits one stable-id element per expected box (no glyph elements)', () => {
  const s = buildFrozenScenario();
  const vals = effectiveSlotValues(s.bundle, s.instances, s.updates);
  const html = buildDomMirrorHtml({ bundle: s.bundle, instances: s.instances, slotValuesByKey: vals });
  const ids = [...html.matchAll(/data-box-id="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length, 'DOM ids must be unique');
  assert.ok(ids.includes('card-2:rarityBar:fill'));
  assert.ok(ids.includes('card-2:rarityBar:track'));
  assert.ok(ids.includes('hud:timerText:text'));
  assert.ok(ids.includes('shell:pageBg'));
  assert.ok(ids.includes('hand-0:selectedRing'));
  assert.ok(!ids.some((id) => id.includes('glyph')), 'glyph quads must not get data-box-id elements');
  // M297: text paints as per-character slot spans (no whole-string node), so
  // updated values appear char by char in slot order within their container.
  const spanText = [...html.matchAll(/<span data-glyph-slot="\d+"[^>]*>([^<]*)<\/span>/g)].map((m) => m[1]);
  assert.ok(spanText.length > 0, 'M297 per-slot spans must exist');
  assert.ok(!html.includes('>1:45<'), 'whole-string text node must be gone (no flex centering)');
  for (const expected of ['1', ':', '4', '5', '1', '8']) {
    assert.ok(spanText.includes(expected), `span char ${expected} must be painted`);
  }
  // The timerText container carries the full value in slot order.
  const timerContainer = html.match(/data-box-id="hud:timerText:text"[^>]*>(.*?)<\/div>/);
  assert.ok(timerContainer, 'timerText container must exist');
  const timerChars = [...timerContainer[1].matchAll(/<span data-glyph-slot="\d+"[^>]*>([^<]*)<\/span>/g)].map((m) => m[1]).join('');
  assert.equal(timerChars, '1:45');
});

test('capture M297: DOM mirror text spans follow preset slot geometry (computeTextSlotGeometry)', () => {
  const s = buildFrozenScenario();
  const vals = effectiveSlotValues(s.bundle, s.instances, s.updates);
  const html = buildDomMirrorHtml({ bundle: s.bundle, instances: s.instances, slotValuesByKey: vals });
  const gm = createFallbackGlyphMetrics();
  // hud instance at (0,0), offset (0,0): timerText box [137,12,116,42].
  const timerNode = s.bundle.templates.find((t) => t.name === 'battleHud').nodes.find((n) => n.id === 'timerText');
  const geo = computeTextSlotGeometry(timerNode, gm);
  const container = html.match(/data-box-id="hud:timerText:text"[^>]*data-slot-base-x="(\d+)" data-slot-start-y="([\d.-]+)" data-slot-design-baseline="([\d.-]+)" data-slot-baseline-y="([\d.-]+)" data-slot-quad-w="(\d+)" data-slot-quad-h="([\d.-]+)" data-slot-step-x="(\d+)" data-slot-max-chars="(\d+)"/);
  assert.ok(container, 'timerText container must carry slot geometry attributes');
  assert.equal(Number(container[1]), geo.baseX);
  assert.equal(Number(container[2]), geo.startY);
  assert.equal(Number(container[3]), geo.designBaseline);
  assert.equal(Number(container[4]), geo.baselineY);
  assert.equal(Number(container[5]), geo.quadW);
  assert.equal(Number(container[6]), geo.quadH);
  assert.equal(Number(container[7]), geo.stepX);
  assert.equal(Number(container[8]), geo.maxChars);
  // M315: snapped integer CSS baseline + integer startY, fractional quadH so the
  // atlas baseline lands on baselineY.
  assert.ok(Number.isInteger(geo.startY), 'startY stays an integer CSS px');
  assert.ok(Number.isInteger(geo.baselineY), 'baselineY is an integer CSS px');
  assert.equal(geo.baselineY, Math.round(geo.designBaseline));
  assert.equal(geo.startY + glyphQuadBaselineOffset(geo.quadH), geo.baselineY);
  // Each span sits at quad index * stepX from the segment base (container-
  // relative left = xs[i] - boxLeft), glyph chars in slot order ('1:45').
  const spanBlock = html.match(/data-box-id="hud:timerText:text"[^>]*>(.*?)<\/div>/s);
  assert.ok(spanBlock);
  const spans = [...spanBlock[1].matchAll(/<span data-glyph-slot="(\d+)" style="[^"]*left:([\d.]+)px;top:([\d.]+)px;width:([\d.]+)px;height:([\d.]+)px;[^"]*">([^<]*)<\/span>/g)];
  assert.equal(spans.length, 4, 'timer "1:45" must paint 4 slot spans');
  assert.equal(spans.map((m) => m[6]).join(''), '1:45');
  spans.forEach((m, i) => {
    assert.equal(Number(m[1]), i);
    assert.equal(Number(m[2]), geo.xs[i] - timerNode.box[0], `slot ${i} left`);
    assert.equal(Number(m[3]), geo.startY - timerNode.box[1], `slot ${i} top`);
    assert.equal(Number(m[4]), geo.quadW);
    assert.equal(Number(m[5]), geo.quadH);
  });
  // Short centered values anchor to the maxChars segment, NOT string center:
  // elixirNum '8' (maxChars 2) starts at slot 0 of the centered segment.
  const elixirNode = s.bundle.templates.find((t) => t.name === 'battleHud').nodes.find((n) => n.id === 'elixirNum');
  const elixirGeo = computeTextSlotGeometry(elixirNode, gm);
  const elixirBlock = html.match(/data-box-id="hud:elixirNum:text"[^>]*>(.*?)<\/div>/s);
  assert.ok(elixirBlock);
  const elixirSpans = [...elixirBlock[1].matchAll(/<span data-glyph-slot="(\d+)" style="[^"]*left:([\d.]+)px;[^"]*">([^<]*)<\/span>/g)];
  assert.equal(elixirSpans.length, 1);
  assert.equal(elixirSpans[0][3], '8');
  assert.equal(Number(elixirSpans[0][2]), elixirGeo.xs[0] - elixirNode.box[0]);
  // Consolas bold atlas font on every span; no whole-string flex container.
  assert.ok(!/justify-content:(center|flex-start|flex-end);[^"]*white-space/.test(html), 'old flex-centered string container must be gone');
  const boldSpans = (html.match(/font-weight:bold/g) || []).length;
  assert.ok(boldSpans >= 38, `expected >=38 bold slot spans, got ${boldSpans}`);
});

test('capture M315: DOM mirror keeps the design layout baseline and exposes the snapped integer baseline', () => {
  const s = buildFrozenScenario();
  const vals = effectiveSlotValues(s.bundle, s.instances, s.updates);
  const html = buildDomMirrorHtml({ bundle: s.bundle, instances: s.instances, slotValuesByKey: vals });
  const gm = createFallbackGlyphMetrics();
  const timerNode = s.bundle.templates.find((t) => t.name === 'battleHud').nodes.find((n) => n.id === 'timerText');
  const geo = computeTextSlotGeometry(timerNode, gm, [137, 12, 116, 42]);
  // timerText 24px: design layout baseline 41.4 CSS -> Chrome paints round(41.4)=41;
  // mountIR snaps its glyph quad baseline to 41 exactly (startY 14, quadH 36.514).
  assert.equal(geo.designStartY, 15);
  assert.equal(geo.designBaseline, 41.4);
  assert.equal(geo.baselineY, 41);
  assert.equal(geo.startY, 14);
  assert.equal(geo.startY + glyphQuadBaselineOffset(geo.quadH), geo.baselineY);
  const container = html.match(/data-box-id="hud:timerText:text"[^>]*data-slot-base-x="[\d.-]+" data-slot-start-y="([\d.-]+)" data-slot-design-baseline="([\d.-]+)" data-slot-baseline-y="([\d.-]+)" data-slot-quad-w="[\d.-]+" data-slot-quad-h="([\d.-]+)"/);
  assert.ok(container, 'timerText container must expose design + snapped baselines');
  assert.equal(Number(container[1]), geo.startY);
  assert.equal(Number(container[2]), geo.designBaseline);
  assert.equal(Number(container[3]), geo.baselineY);
  assert.equal(Number(container[4]), geo.quadH);
  const spanBlock = html.match(/data-box-id="hud:timerText:text"[^>]*>(.*?)<\/div>/s);
  const spans = [...spanBlock[1].matchAll(/<span data-glyph-slot="(\d+)" style="[^"]*left:([\d.]+)px;top:([\d.]+)px;width:([\d.]+)px;height:([\d.]+)px;[^"]*">([^<]*)<\/span>/g)];
  assert.equal(spans.length, 4);
  spans.forEach((m, i) => {
    assert.equal(Number(m[1]), i);
    assert.equal(Number(m[3]), geo.startY - 12, `slot ${i} top uses snapped integer startY`);
    assert.equal(Number(m[5]), geo.quadH, `slot ${i} height is the snapped fractional quadH`);
  });
  // Calibration targets the design layout baseline (not the snapped integer):
  assert.equal(
    computeVerticalCorrectionPx({ designBaseline: geo.designBaseline, spanTopCss: 19.39, fontAscentCss: 22 }),
    0.01,
  );
  assert.equal(
    computeVerticalCorrectionPx({ designBaseline: geo.designBaseline, spanTopCss: 19.4, fontAscentCss: 22 }),
    0,
  );
  // Level text 16px: design baseline 125.6 -> Chrome paints 126; snapped quad lands on 126.
  const levelNode = s.bundle.templates.find((t) => t.name === 'cardTile').nodes.find((n) => n.id === 'levelText');
  const levelGeo = computeTextSlotGeometry(levelNode, gm);
  assert.equal(levelGeo.designBaseline, 125.6);
  assert.equal(levelGeo.baselineY, 126);
  assert.equal(levelGeo.startY + glyphQuadBaselineOffset(levelGeo.quadH), 126);
});

test('capture M297: slot geometry skips out-of-atlas code points like mountIR', () => {
  const bundle = {
    templates: [{
      name: 't',
      nodes: [{
        id: 'label', kind: 'text', box: [0, 0, 120, 30], text: 'A中B', fontSize: 20,
        charAdvance: 12, maxChars: 4, align: 'left', textColor: [1, 1, 1, 1],
        slot: { name: 'label', type: 'text' },
      }],
    }],
  };
  const html = buildDomMirrorHtml({
    bundle,
    instances: [{ template: 't', key: 'inst', x: 0, y: 0 }],
    slotValuesByKey: { inst: { label: 'A中B' } },
  });
  const spans = [...html.matchAll(/<span data-glyph-slot="(\d+)"[^>]*>([^<]*)<\/span>/g)];
  // '中' (U+4E2D) is outside 0x20..0x7e: skipped, B lands in slot 1.
  assert.deepEqual(spans.map((m) => [Number(m[1]), m[2]]), [[0, 'A'], [1, 'B']]);
});

test('capture M318: DPR2 DOM mirror resolves native 1:1 slot geometry and keeps design centers/baselines', () => {
  const s = buildFrozenScenario();
  const vals = effectiveSlotValues(s.bundle, s.instances, s.updates);
  const html1 = buildDomMirrorHtml({ bundle: s.bundle, instances: s.instances, slotValuesByKey: vals, dpr: 1 });
  const html2 = buildDomMirrorHtml({ bundle: s.bundle, instances: s.instances, slotValuesByKey: vals, dpr: 2 });
  const gmLegacy = createFallbackGlyphMetrics();
  const gmDpr1 = domMirrorGlyphMetricsForDpr(s.bundle, 1);
  const gmDpr2 = domMirrorGlyphMetricsForDpr(s.bundle, 2);
  assert.equal(gmDpr1.nativePlan, undefined, 'odd DPR keeps legacy geometry');
  assert.equal(gmDpr2.nativePlan.ok, true);
  assert.equal(gmDpr2.nativePlan.pageByPx.get(48).slotBase, 0, '24px reuses the 48px base page');
  for (const [px, slotBase] of [[32, 96], [36, 192], [40, 288], [44, 384]]) {
    assert.equal(gmDpr2.nativePlan.pageByPx.get(px).slotBase, slotBase);
  }
  const timerNode = s.bundle.templates.find((t) => t.name === 'battleHud').nodes.find((n) => n.id === 'timerText');
  const legacy = computeTextSlotGeometry(timerNode, gmLegacy);
  // DPR1 HTML stays on the M315 geometry (quadW 16, fractional quadH 36.514...).
  const c1 = html1.match(/data-box-id="hud:timerText:text"[^>]*data-slot-base-x="([\d.-]+)" data-slot-start-y="([\d.-]+)" data-slot-design-baseline="([\d.-]+)" data-slot-baseline-y="([\d.-]+)" data-slot-quad-w="([\d.-]+)" data-slot-quad-h="([\d.-]+)"/);
  assert.ok(c1);
  assert.equal(Number(c1[5]), legacy.quadW);
  assert.equal(Number(c1[6]), legacy.quadH);
  // DPR2 HTML switches to the native 1:1 cell quad: (cellW-1)/2 x (cellH-1)/2.
  const c2 = html2.match(/data-box-id="hud:timerText:text"[^>]*data-slot-base-x="([\d.-]+)" data-slot-start-y="([\d.-]+)" data-slot-design-baseline="([\d.-]+)" data-slot-baseline-y="([\d.-]+)" data-slot-quad-w="([\d.-]+)" data-slot-quad-h="([\d.-]+)"/);
  assert.ok(c2);
  assert.equal(Number(c2[5]), 15.5);
  assert.equal(Number(c2[6]), 35.5);
  assert.equal(Number(c2[2]), legacy.baselineY - 52.5 / 2, 'native quad top moves up so the cell baseline lands on baselineY');
  assert.equal(Number(c2[3]), legacy.designBaseline, 'design calibration baseline unchanged');
  assert.equal(Number(c2[4]), legacy.baselineY, 'snapped integer baseline unchanged');
  // Each span keeps the exact M315 design center (left + width/2) for every text node.
  const spans = (html) => [...html.matchAll(/<span data-glyph-slot="\d+" style="[^"]*left:([\d.-]+)px;top:([\d.-]+)px;width:([\d.-]+)px;height:([\d.-]+)px;[^"]*">([^<]*)<\/span>/g)];
  for (const tpl of s.bundle.templates) {
    for (const node of tpl.nodes.filter((n) => n.kind === 'text')) {
      const legacyGeo = computeTextSlotGeometry(node, gmLegacy);
      const nativeGeo = computeTextSlotGeometry(node, gmDpr2);
      assert.equal(nativeGeo.native, true, `${tpl.name}:${node.id}`);
      for (let i = 0; i < legacyGeo.maxChars; i += 1) {
        const legacyCenter = legacyGeo.xs[i] + legacyGeo.quadW / 2;
        const nativeCenter = nativeGeo.xs[i] + nativeGeo.quadW / 2;
        assert.ok(Math.abs(nativeCenter - legacyCenter) < 1e-9, `${tpl.name}:${node.id} slot ${i} center preserved`);
        assert.equal((nativeGeo.xs[i] * 2) - Math.floor(nativeGeo.xs[i] * 2), 0.5, `${tpl.name}:${node.id} slot ${i} half-integer device origin`);
      }
    }
  }
  // The DPR2 timer spans carry the same centers as DPR1 spans.
  const sp1 = spans(html1.match(/data-box-id="hud:timerText:text"[^>]*>(.*?)<\/div>/s)[1]);
  const sp2 = spans(html2.match(/data-box-id="hud:timerText:text"[^>]*>(.*?)<\/div>/s)[1]);
  assert.equal(sp2.length, sp1.length);
  sp2.forEach((m, i) => {
    const center1 = Number(sp1[i][1]) + Number(sp1[i][3]) / 2;
    const center2 = Number(m[1]) + Number(m[3]) / 2;
    assert.ok(Math.abs(center2 - center1) < 1e-9, `timer slot ${i} span center unchanged`);
    assert.equal(Number(m[3]), 15.5);
    assert.equal(Number(m[4]), 35.5);
  });
});

// --------------------------------------------------------------- box pairing

test('capture: pairBoxesById pairs strictly by id, flags both-sided orphans, excludes glyphs', () => {
  const reference = [
    { id: 'a:body', kind: 'gradient', rect: [10, 20, 118, 158] },
    { id: 'a:rarityBar:fill', kind: 'vector', rect: [22, 116, 22 + 84 * 0.7, 123] },
    { id: 'a:onlyRef', kind: 'vector', rect: [0, 0, 5, 5] },
    { id: 'hud:timerText:text', kind: 'text', rect: [137, 12, 253, 54], text: '1:45' },
  ];
  const adapted = [
    { id: 'a:body', kind: 'gradient', rect: [10.2, 20, 118, 158.4], glyphIndex: null },
    { id: 'a:rarityBar:fill', kind: 'vector', rect: [22, 116, 22 + 84 * 0.7 + 0.1, 123], glyphIndex: null },
    { id: 'hud:timerText:text', kind: 'text', rect: [137, 12, 253, 54], glyphIndex: null, text: '1:45' },
    { id: 'a:levelText:glyph0', kind: 'glyph', rect: [0, 0, 9, 9], glyphIndex: 5 },
    { id: 'a:onlyAdapted', kind: 'vector', rect: [1, 1, 2, 2], glyphIndex: null },
  ];
  const res = pairBoxesById(reference, adapted);
  assert.equal(res.errors.length, 0, JSON.stringify(res.errors));
  assert.equal(res.compared, 3);
  assert.equal(res.onlyReference, 1);
  assert.equal(res.onlyAdapted, 1);
  assert.equal(res.glyphExcluded, 1);
  assert.ok(Math.abs(res.maxBoxDelta - 0.4) < 1e-9, `max=${res.maxBoxDelta}`);
  assert.equal(res.rectDiffCount, 0);
  // pairBoxesById does not compare text (real mountIR text is glyph quads);
  // compareTextContents owns the text check with a separate test below.
  assert.equal(res.textCompared, undefined);
  assert.equal(res.pass, false, 'orphans on either side must fail the pass verdict');

  const clean = pairBoxesById(
    [{ id: 'x', kind: 'vector', rect: [0, 0, 10, 10] }],
    [{ id: 'x', kind: 'vector', rect: [0.3, 0, 10.2, 10], glyphIndex: null }],
  );
  assert.equal(clean.pass, true);
  assert.equal(clean.maxBoxDelta, 0.3);
});

test('capture: compareTextContents compares DOM text vs mountIR text slots for real (node->slot mapping)', () => {
  const s = buildFrozenScenario();
  const eff = effectiveSlotValues(s.bundle, s.instances, s.updates);
  // Real getLogicalSlotValues also carries template-compiler defaults
  // (text slot initialValue = node.text when no instance/update override);
  // mirror that here for slots the pure-Node effective values leave unset.
  const vals = { ...eff, shell: { ...eff.shell, capacity: '8/8' } };
  const domTextBoxes = [
    { id: 'hud:timerText:text', text: vals.hud.timer },
    { id: 'hud:elixirNum:text', text: vals.hud.elixirValue },
    { id: 'card-2:levelText:text', text: vals['card-2'].level },
    { id: 'shell:capacityText:text', text: vals.shell.capacity },
  ];
  const ok = compareTextContents(domTextBoxes, vals, s.bundle);
  assert.equal(ok.compared, 4);
  assert.equal(ok.textMismatches, 0, JSON.stringify(ok.mismatches));
  assert.equal(ok.pass, true);
  // A wrong DOM string must be caught (not silently counted as pass).
  const bad = compareTextContents(
    [{ id: 'hud:timerText:text', text: '2:00' }],
    vals,
    s.bundle,
  );
  assert.equal(bad.textMismatches, 1);
  assert.equal(bad.pass, false);
  assert.equal(bad.mismatches[0].slotName, 'timer');
  assert.equal(bad.mismatches[0].slotValue, '1:45');
  // Missing slot value fails closed as a mismatch, never skipped.
  const missing = compareTextContents(domTextBoxes, {}, s.bundle);
  assert.equal(missing.textMismatches, 4);
  assert.equal(missing.pass, false);
  assert.throws(() => compareTextContents(domTextBoxes, vals, { templates: [{ name: 'x', nodes: [{ id: 'timerText', kind: 'text' }] }] }), /no text slot/);
});

test('capture: annotateMountirBoxes real output carries no kind:text boxes (text check lives in compareTextContents)', () => {
  const s = buildFrozenScenario();
  const vals = effectiveSlotValues(s.bundle, s.instances, s.updates);
  const cardNodes = s.bundle.templates.find((t) => t.name === 'cardTile').nodes;
  const raw = [];
  let poolSlot = 0;
  for (const node of cardNodes) {
    const push = (glyphIndex) => { raw.push({ componentKey: 'card-9', templateName: 'cardTile', poolSlot: poolSlot, glyphIndex, rect: [0, 0, 1, 1] }); poolSlot += 1; };
    if (node.kind === 'progress') { push(null); push(null); }
    else if (node.kind === 'text') { for (let i = 0; i < node.maxChars; i += 1) push(-1); }
    else push(null);
  }
  const annotated = annotateMountirBoxes(raw, s.bundle, { slotValuesByKey: vals });
  assert.ok(!annotated.some((b) => b.kind === 'text'), 'text nodes expand to glyph quads only');
  assert.ok(annotated.filter((b) => b.kind === 'glyph').length === 4);
});

test('capture: pairBoxesById refuses tolerance loosening and duplicate ids (anti-fake)', () => {
  assert.throws(() => pairBoxesById([], [], { tolerancePx: 3 }), /tolerancePx/);
  assert.throws(() => pairBoxesById([], [], { tolerancePx: -1 }), /tolerancePx/);
  const dup = pairBoxesById(
    [
      { id: 'x', kind: 'vector', rect: [0, 0, 1, 1] },
      { id: 'x', kind: 'vector', rect: [0, 0, 1, 1] },
    ],
    [{ id: 'x', kind: 'vector', rect: [0, 0, 1, 1], glyphIndex: null }],
  );
  assert.ok(dup.errors.some((e) => e.includes('duplicate')), JSON.stringify(dup.errors));
  assert.equal(dup.pass, false);
  const malformed = pairBoxesById(
    [{ id: 'x', kind: 'vector', rect: [0, 0, NaN, 1] }],
    [],
  );
  assert.ok(malformed.errors.length > 0);
  assert.equal(malformed.pass, false);
});

test('capture: annotateMountirBoxes assigns stable ids by pool order and refuses count mismatch', () => {
  const s = buildFrozenScenario();
  const vals = effectiveSlotValues(s.bundle, s.instances, s.updates);
  // Synthetic pool-order boxes for one cardTile + hud from the frozen bundle.
  const cardNodes = s.bundle.templates.find((t) => t.name === 'cardTile').nodes;
  const raw = [];
  let poolSlot = 0;
  const push = (componentKey, templateName, glyphIndex) => {
    raw.push({ componentKey, templateName, poolSlot: poolSlot, glyphIndex, rect: [0, 0, 1, 1] });
    poolSlot += 1;
  };
  for (const node of cardNodes) {
    if (node.kind === 'progress') { push('card-9', 'cardTile', null); push('card-9', 'cardTile', null); }
    else if (node.kind === 'text') { for (let i = 0; i < node.maxChars; i += 1) push('card-9', 'cardTile', -1); }
    else push('card-9', 'cardTile', null);
  }
  const annotated = annotateMountirBoxes(raw, s.bundle);
  const ids = annotated.map((b) => b.id);
  assert.ok(ids.includes('card-9:body'));
  assert.ok(ids.includes('card-9:rarityBar:track'));
  assert.ok(ids.includes('card-9:rarityBar:fill'));
  assert.ok(ids.includes('card-9:levelText:glyph0'));
  assert.ok(ids.includes('card-9:selectedRing'));
  // Truncated pool must fail closed instead of guessing ids.
  assert.throws(() => annotateMountirBoxes(raw.slice(0, -1), s.bundle), /pool slot count/);
});

// --------------------------------------------------------------- settle protocol

test('capture: evaluateSettled requires consecutive zero-upload stable frames', () => {
  const frame = (up, inst = 333, draws = 6) => ({ instancesDrawn: inst, drawCallsTotal: draws, bufferSubDataCalls: up });
  assert.equal(evaluateSettled([frame(1), frame(0), frame(0), frame(0)]).settled, false);
  assert.equal(evaluateSettled([frame(1), frame(0), frame(0), frame(0), frame(0)]).settled, true);
  assert.equal(evaluateSettled([frame(0), frame(0), frame(0), frame(0)]).settled, false, 'first frame has no predecessor signature');
  assert.equal(evaluateSettled([frame(0), frame(0), frame(0), frame(0), frame(0)]).settled, true);
  // Signature change resets the streak even with zero uploads.
  const sigChange = [frame(0), frame(0), frame(0), frame(0, 334), frame(0, 334), frame(0, 334)];
  assert.equal(evaluateSettled(sigChange).settled, false);
  assert.equal(evaluateSettled(sigChange.concat([frame(0, 334), frame(0, 334)])).settled, true);
  assert.equal(evaluateSettled([]).settled, false);
  assert.equal(evaluateSettled(null).settled, false);
});

test('capture: crossArmSignatureMismatch enforces (instancesDrawn, drawCallsTotal) equality', () => {
  const settle = (inst, draws) => evaluateSettled([
    { instancesDrawn: inst, drawCallsTotal: draws, bufferSubDataCalls: 1 },
    { instancesDrawn: inst, drawCallsTotal: draws, bufferSubDataCalls: 0 },
    { instancesDrawn: inst, drawCallsTotal: draws, bufferSubDataCalls: 0 },
    { instancesDrawn: inst, drawCallsTotal: draws, bufferSubDataCalls: 0 },
    { instancesDrawn: inst, drawCallsTotal: draws, bufferSubDataCalls: 0 },
  ]);
  assert.equal(crossArmSignatureMismatch(settle(333, 3), settle(333, 3)), null);
  assert.match(crossArmSignatureMismatch(settle(333, 3), settle(334, 3)), /cross-arm signature mismatch/);
  assert.match(crossArmSignatureMismatch(settle(333, 3), settle(333, 4)), /cross-arm signature mismatch/);
  assert.match(crossArmSignatureMismatch(null, settle(333, 3)), /signature missing/);
});

// --------------------------------------------------------------- pixel metrics (synthetic PNGs)

function makePng(PngClass, width, height, fill, pixelFn) {
  const png = new PngClass({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = (y * width + x) * 4;
      const [r, g, b] = pixelFn ? pixelFn(x, y) : fill;
      png.data[p] = r; png.data[p + 1] = g; png.data[p + 2] = b; png.data[p + 3] = 255;
    }
  }
  return png;
}

test('capture: computeIrVsOldMetrics reports delta>4/maxDelta honestly (identical vs perturbed)', async (t) => {
  const deps = await loadTestDeps();
  if (!deps) { t.skip('pngjs/pixelmatch unavailable in this env (clean clone without typora-wt-audit); browser run covers the wiring'); return; }
  const pngjsMod = deps.PNG;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm264-test-'));
  try {
    const a = path.join(tmp, 'a.png');
    const b = path.join(tmp, 'b.png');
    const c = path.join(tmp, 'c.png');
    fs.writeFileSync(a, pngjsMod.sync.write(makePng(pngjsMod, 40, 30, [120, 130, 140])));
    fs.writeFileSync(b, pngjsMod.sync.write(makePng(pngjsMod, 40, 30, [120, 130, 140])));
    const same = computeIrVsOldMetrics({ PNG: pngjsMod, irPath: a, oldPath: b });
    assert.equal(same.deltaGt4, 0);
    assert.equal(same.maxDelta, 0);
    assert.equal(same.diffPixels, 0);
    fs.writeFileSync(c, pngjsMod.sync.write(makePng(pngjsMod, 40, 30, [120, 130, 140], (x, y) => (x < 5 && y < 5 ? [200, 130, 140] : [120, 130, 140]))));
    const perturbed = computeIrVsOldMetrics({ PNG: pngjsMod, irPath: a, oldPath: c });
    assert.equal(perturbed.deltaGt4, 25);
    assert.equal(perturbed.maxDelta, 80);
    // Dimension mismatch must throw, never silently scale.
    const d = path.join(tmp, 'd.png');
    fs.writeFileSync(d, pngjsMod.sync.write(makePng(pngjsMod, 20, 30, [0, 0, 0])));
    assert.throws(() => computeIrVsOldMetrics({ PNG: pngjsMod, irPath: a, oldPath: d }), /dimension mismatch/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('capture: computeVsChromeMetrics requires DOM text evidence; identical images give paint=0/ink=0', async (t) => {
  const deps = await loadTestDeps();
  if (!deps) { t.skip('pngjs/pixelmatch unavailable in this env (clean clone without typora-wt-audit); browser run covers the wiring'); return; }
  const { PNG, pixelmatch } = deps;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm264-test-'));
  try {
    const goldenPath = path.join(tmp, 'golden.png');
    const candPath = path.join(tmp, 'cand.png');
    // 390x844 at DPR1 scale=1; simple scene: dark bg + white text-ish block.
    const draw = (x, y) => {
      if (x >= 20 && x < 120 && y >= 20 && y < 40) return [240, 240, 240];
      return [13, 21, 38];
    };
    fs.writeFileSync(goldenPath, PNG.sync.write(makePng(PNG, 390, 844, null, draw)));
    fs.writeFileSync(candPath, PNG.sync.write(makePng(PNG, 390, 844, null, draw)));
    const domEvidence = {
      textBoxes: [{
        id: 'hud:timerText:text', x: 20, y: 20, width: 100, height: 20,
        text: '1:45', fontSizeCss: 24, baselineCss: 36, textWidthCss: 100,
      }],
    };
    const res = computeVsChromeMetrics({ PNG, pixelmatch, candidatePath: candPath, goldenPath, domEvidence, dpr: 1 });
    assert.equal(res.paint, 0);
    assert.equal(res.blob, 0);
    assert.equal(res.ink, 0);
    assert.equal(res.textRectsCount, 1);
    // No tight textRect in fixture -> container fallback must be disclosed.
    assert.equal(res.textRectFallbackCount, 1);
    assert.ok(res.evaluatedInkMassBands >= 1, `bands=${res.evaluatedInkMassBands}`);
    assert.ok(res.inkMass >= 0 && res.inkMass <= 0.15, `inkMass=${res.inkMass}`);
    // Missing DOM evidence must fail closed (no fabricated ink).
    assert.throws(() => computeVsChromeMetrics({ PNG, pixelmatch, candidatePath: candPath, goldenPath, domEvidence: null, dpr: 1 }), /textBoxes/);
    // Dimension mismatch must throw.
    const small = path.join(tmp, 'small.png');
    fs.writeFileSync(small, PNG.sync.write(makePng(PNG, 10, 10, [0, 0, 0])));
    assert.throws(() => computeVsChromeMetrics({ PNG, pixelmatch, candidatePath: small, goldenPath, domEvidence, dpr: 1 }), /dimension mismatch/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('capture: computeVsChromeMetrics tight textRect does not mask ring/pill difference behind text container (P1-1)', async (t) => {
  const deps = await loadTestDeps();
  if (!deps) { t.skip('pngjs/pixelmatch unavailable in this env (clean clone without typora-wt-audit); browser run covers the wiring'); return; }
  const { PNG, pixelmatch } = deps;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm264-test-'));
  try {
    const goldenPath = path.join(tmp, 'golden.png');
    const candPath = path.join(tmp, 'cand.png');
    // Pill container [20,20,100,20]; tight glyph rect is the inner [50,26,40,10].
    // Candidate differs ONLY outside the tight rect but inside the container
    // (ring band x=20..30). Container-box whitening would hide it (paint=0);
    // tight-rect whitening must surface it (paint>0).
    const goldenDraw = () => [13, 21, 38];
    const candDraw = (x, y) => (x >= 20 && x < 30 && y >= 20 && y < 40 ? [240, 240, 240] : [13, 21, 38]);
    fs.writeFileSync(goldenPath, PNG.sync.write(makePng(PNG, 390, 844, null, goldenDraw)));
    fs.writeFileSync(candPath, PNG.sync.write(makePng(PNG, 390, 844, null, candDraw)));
    const tightEvidence = {
      textBoxes: [{
        id: 'hud:timerText:text', x: 20, y: 20, width: 100, height: 20,
        text: '1:45', fontSizeCss: 24, baselineCss: 36, textWidthCss: 40,
        textRect: [50, 26, 40, 10],
      }],
    };
    const tight = computeVsChromeMetrics({ PNG, pixelmatch, candidatePath: candPath, goldenPath, domEvidence: tightEvidence, dpr: 1 });
    assert.equal(tight.textRectFallbackCount, 0);
    assert.ok(tight.paint > 0, `tight textRect must not mask pill-band difference, paint=${tight.paint}`);
    assert.ok(tight.blob > 0, `blob=${tight.blob}`);
    // Same images with the (old, masking) container evidence must hide it,
    // proving the difference really sits in the container-minus-glyph band.
    const containerEvidence = {
      textBoxes: [{
        id: 'hud:timerText:text', x: 20, y: 20, width: 100, height: 20,
        text: '1:45', fontSizeCss: 24, baselineCss: 36, textWidthCss: 100,
      }],
    };
    const masked = computeVsChromeMetrics({ PNG, pixelmatch, candidatePath: candPath, goldenPath, domEvidence: containerEvidence, dpr: 1 });
    assert.equal(masked.textRectFallbackCount, 1);
    assert.equal(masked.paint, 0, 'container-box fallback is expected to mask (disclosed path)');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('capture R1 P2-1: clipVisibleRect intersects tight rects with every clipping ancestor', () => {
  // Fully below the cardTile scissor (reviewer geometry): no visible overlap.
  assert.equal(clipVisibleRect([55.09, 754.59, 19.8, 19], [[12, 92, 366, 520], [0, 0, 390, 844]]), null);
  // Partial overlap shrinks to the visible part.
  assert.deepEqual(clipVisibleRect([50, 600, 40, 30], [[12, 92, 366, 520]]), [50, 600, 40, 12]);
  // Fully inside: unchanged.
  assert.deepEqual(clipVisibleRect([50, 100, 40, 30], [[12, 92, 366, 520], [0, 0, 390, 844]]), [50, 100, 40, 30]);
  // No clips / empty clips: unchanged; invalid rects rejected.
  assert.deepEqual(clipVisibleRect([50, 100, 40, 30], []), [50, 100, 40, 30]);
  assert.deepEqual(clipVisibleRect([50, 100, 40, 30], undefined), [50, 100, 40, 30]);
  assert.equal(clipVisibleRect([50, 100, 0, 30], []), null);
  assert.equal(clipVisibleRect([50, 100, 40, NaN], []), null);
  assert.equal(clipVisibleRect(null, []), null);
  assert.deepEqual(intersectRects([0, 0, 10, 10], [5, 5, 10, 10]), [5, 5, 5, 5]);
  assert.equal(intersectRects([0, 0, 10, 10], [10, 0, 10, 10]), null, 'touching edges have no visible area');
  assert.equal(intersectRects([0, 0, 10, 10], null), null);
});

test('capture R1 P2-1: fully clipped textBox is skipped from ink/inkMass/paint and disclosed', async (t) => {
  const deps = await loadTestDeps();
  if (!deps) { t.skip('pngjs/pixelmatch unavailable in this env (clean clone without typora-wt-audit); browser run covers the wiring'); return; }
  const { PNG, pixelmatch } = deps;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm264-test-'));
  try {
    const goldenPath = path.join(tmp, 'golden.png');
    const candPath = path.join(tmp, 'cand.png');
    // Visible text block + a bright "elixir bar" band below the scissor line.
    // The clipped box rect sits on that bar, so pre-R1 it measured the bar as
    // fake text ink; post-R1 it must be skipped entirely.
    const draw = (x, y) => {
      if (x >= 20 && x < 120 && y >= 20 && y < 40) return [240, 240, 240];
      if (y >= 200 && y < 220) return [240, 240, 240];
      return [13, 21, 38];
    };
    fs.writeFileSync(goldenPath, PNG.sync.write(makePng(PNG, 390, 844, null, draw)));
    fs.writeFileSync(candPath, PNG.sync.write(makePng(PNG, 390, 844, null, draw)));
    const domEvidence = {
      textBoxes: [
        {
          id: 'hud:timerText:text', x: 20, y: 20, width: 100, height: 20,
          text: '1:45', fontSizeCss: 24, baselineCss: 36, textWidthCss: 100,
          textRect: [20, 20, 100, 20], clipRects: [[0, 0, 390, 844]],
        },
        {
          id: 'card-12:levelText:text', x: 50, y: 200, width: 20, height: 20,
          text: '12', fontSizeCss: 16, baselineCss: 215, textWidthCss: 20,
          textRect: [50, 200, 20, 20], clipRects: [[12, 92, 366, 100], [0, 0, 390, 844]],
        },
      ],
    };
    const res = computeVsChromeMetrics({ PNG, pixelmatch, candidatePath: candPath, goldenPath, domEvidence, dpr: 1 });
    assert.equal(res.clippedTextBoxCount, 1);
    assert.equal(res.clippedTextBoxes[0].id, 'card-12:levelText:text');
    assert.match(res.clippedTextBoxes[0].reason, /fully-clipped/);
    assert.equal(res.textRectsCount, 1, 'clipped box must not enter paint/blob masking');
    assert.ok(!res.inkMassRows.some((r) => r.path === 'card-12:levelText:text'), 'clipped box must not enter inkMass bands');
    assert.ok(res.inkMassRows.some((r) => r.path === 'hud:timerText:text'), 'visible box must still be measured');
    assert.ok(!res.inkSamples.some((s) => s.path === 'card-12:levelText:text'), 'clipped box must not enter ink shift');
    // Partially visible box: shrunk to the visible part, not skipped.
    const partial = computeVsChromeMetrics({
      PNG, pixelmatch, candidatePath: candPath, goldenPath, dpr: 1,
      domEvidence: {
        textBoxes: [{
          id: 'card-0:levelText:text', x: 50, y: 180, width: 40, height: 30,
          text: '10', fontSizeCss: 16, baselineCss: 195, textWidthCss: 40,
          textRect: [50, 180, 40, 30], clipRects: [[12, 92, 366, 100]],
        }],
      },
    });
    assert.equal(partial.clippedTextBoxCount, 0);
    assert.equal(partial.textRectsCount, 1);
    assert.ok(partial.inkMassRows.some((r) => r.path === 'card-0:levelText:text'), 'partially visible box stays measurable');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('capture R1 P2-3: vertical correction is stage-space (independent of stage viewport offset)', () => {
  // target = startY + offset*scale; current = spanTop(stage) + fontAscent.
  assert.equal(
    computeVerticalCorrectionPx({ startY: 15, atlasBaselineOffset: 26.4, scale: 1, spanTopCss: 35, fontAscentCss: 8.4 }),
    -2,
  );
  // Same geometry with the stage shifted down 40px in the viewport: spanTop
  // in stage space is unchanged, so the correction must be identical. The
  // pre-R1 formula subtracted base.top from the target only, so a non-zero
  // base.top silently shifted dy by -base.top.
  assert.equal(
    computeVerticalCorrectionPx({ startY: 15, atlasBaselineOffset: 26.4, scale: 1, spanTopCss: 35, fontAscentCss: 8.4 }),
    Math.round(((15 + 26.4) - (35 + 8.4)) * 100) / 100,
  );
  // Scaled atlas (fontSize 16 -> scale 2/3): target shrinks with the quad.
  assert.equal(
    computeVerticalCorrectionPx({ startY: 100, atlasBaselineOffset: 26.4, scale: 16 / 24, spanTopCss: 112, fontAscentCss: 12 }),
    Math.round((100 + 26.4 * (16 / 24) - 124) * 100) / 100,
  );
  assert.throws(
    () => computeVerticalCorrectionPx({ startY: NaN, atlasBaselineOffset: 26.4, scale: 1, spanTopCss: 35, fontAscentCss: 8.4 }),
    /finite/,
  );
  // M315: explicit layout designBaseline wins over the legacy startY+offset model;
  // Chrome paints the callee's Chrome DOM glyphs at round(designBaseline).
  assert.equal(
    computeVerticalCorrectionPx({ designBaseline: 41.4, startY: 14, atlasBaselineOffset: 26.4, scale: 1, spanTopCss: 19.4, fontAscentCss: 22 }),
    0,
  );
  assert.equal(
    computeVerticalCorrectionPx({ designBaseline: 41.4, spanTopCss: 19, fontAscentCss: 22 }),
    0.4,
  );
  assert.throws(
    () => computeVerticalCorrectionPx({ designBaseline: NaN, spanTopCss: 19, fontAscentCss: 22 }),
    /finite/,
  );
  // The three R1 source fixes must be present (anti-regression on stale text):
  // no viewport-mixed targetBaseline, no actualBoundingBoxAscent baseline
  // comments, and the clipped-attribution wording replaced.
  const src = fs.readFileSync(path.join(AUDIT_ROOT, 'tools', 'm1', 'visual-evidence-capture.mjs'), 'utf8').replace(/\r\n?/g, '\n');
  assert.ok(!src.includes('atlasBaselineOffset * scale - base.top'), 'P2-3: targetBaseline must not mix viewport space');
  assert.ok(!src.includes('(actualBoundingBoxAscent)'), 'P2-2: stale actualBoundingBoxAscent comment must be gone');
  assert.ok(!src.includes('measured canvas baseline (actualBoundingBoxAscent'), 'P2-2: stale header comment must be gone');
  assert.ok(!src.includes('remaining vsChrome text residuals are engine raster/scale differences'), 'P2-1: false attribution must be gone');
  assert.ok(src.includes('fontBoundingBoxAscent'), 'P2-2: font ascent口径 must be present');
  assert.ok(src.includes('clippedTextBoxes'), 'P2-1: clipped disclosure must be present');
});

// --------------------------------------------------------------- assembly + adapter wiring

test('capture: assembleVisualEvidence feeds normalizeVisualEvidence (happy path) and omits blocked arms', () => {
  const env = makeFormalEnvManifest();
  const perDpr = {
    1: {
      box: { maxBoxDelta: 0.12, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0, compared: 200, glyphExcluded: 300, textMismatches: 0 },
      vsChrome: { paint: 0.001, blob: 2, ink: 0.3, inkMass: 0.05, textRectsCount: 40, evaluatedInkMassBands: 40, textMismatches: 0 },
      irVsOld: { deltaGt4: 0, maxDelta: 2, diffPixels: 10 },
    },
    2: {
      box: { maxBoxDelta: 0.2, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0, compared: 200, glyphExcluded: 300, textMismatches: 0 },
      vsChrome: { paint: 0.002, blob: 4, ink: 0.4, inkMass: 0.08, textRectsCount: 40, evaluatedInkMassBands: 40, textMismatches: 0 },
      irVsOld: { deltaGt4: 0, maxDelta: 2, diffPixels: 12 },
    },
  };
  const input = assembleVisualEvidence({ environment: env, perDpr });
  // DOM-mirror disclosure rides along on the assembled vsChrome arm; the M345
  // adapter rejects it fail-closed (dom-mirror is NOT an official golden).
  assert.equal(input.vsChrome.goldenKind, GOLDEN_KIND_DOM_MIRROR);
  assert.match(input.vsChrome.goldenSource, /dom mirror/i);
  assert.match(input.vsChrome.goldenSource, /NOT the official golden corpus/);
  const domMirrorRes = normalizeVisualEvidence(input);
  assert.equal(domMirrorRes.ok, false);
  assert.equal(domMirrorRes.measurements, null);
  assert.ok(hasError(domMirrorRes, 'golden-kind-invalid', 'vsChrome.goldenKind'), JSON.stringify(domMirrorRes.errors));

  // Only an arm declaring goldenKind='official-golden' feeds the adapter happy path.
  const officialInput = { ...input, vsChrome: { ...input.vsChrome, goldenKind: 'official-golden' } };
  const res = normalizeVisualEvidence(officialInput);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
  assert.equal(res.measurements.box.maxBoxDelta, 0.2);
  assert.equal(res.measurements.vsChrome.inkMass, 0.08);
  assert.equal(res.measurements.irVsOld.deltaGt4, 0);
  assert.equal(res.measurements.disclosure.golden.goldenKind, 'official-golden');

  // Blocked arm (e.g. irVsOld unsettled at DPR2) is omitted; adapter fails closed
  // with missing-dpr instead of consuming a fabricated zero.
  const partial = assembleVisualEvidence({ environment: env, perDpr: { 1: perDpr[1], 2: { box: perDpr[2].box } } });
  const res2 = normalizeVisualEvidence(partial);
  assert.equal(res2.ok, false);
  assert.equal(res2.measurements, null);
  assert.ok(hasError(res2, 'missing-dpr', 'irVsOld.perDpr.2') || hasError(res2, 'missing-dpr', 'vsChrome.perDpr.2'), JSON.stringify(res2.errors));

  // Non-formal environment (Linux reference) must refuse assembly entirely.
  assert.throws(() => assembleVisualEvidence({ environment: makeLinuxReferenceEnvManifest(), perDpr }), /formal-clean/);
});

test('capture: buildEnvironmentManifest derives os/arch/dprs from the live run (never hardcoded)', () => {
  const manifest = buildEnvironmentManifest({
    rawEnv: {
      gpu: { unmaskedRenderer: 'ANGLE (AMD, D3D11)' },
      wantedFamilies: ['Consolas'],
      loadedFamilies: ['Consolas'],
      canvasAdvanceFingerprint: { probe: 'p', advance: 1 },
      webgl2: true,
      ua: 'ua',
      platform: 'Win32',
    },
    chromeVersion: '159.0.8154.113',
    dprReadbacks: { 1: { devicePixelRatio: 1, renderScale: 1, backingStore: { width: 390, height: 844 } } },
    capturedDprs: [1],
    headless: true,
    fontEvidence: null,
  });
  assert.equal(manifest.os.platform, process.platform);
  assert.equal(manifest.os.arch, os.arch());
  assert.deepEqual(manifest.dprs, [1]);
  assert.equal(manifest.chrome.headless, true);
});

// --------------------------------------------------------------- CLI / out-dir guards

test('capture: parseCaptureArgs + reports/ write refusal', () => {
  const args = parseCaptureArgs(['--out-dir', 'out/m264-visual-evidence']);
  assert.ok(args.outDir.endsWith(path.join('out', 'm264-visual-evidence')));
  assert.equal(args.lockPollMs, 5000);
  assert.throws(() => parseCaptureArgs(['--bogus']), /unknown argument/);
  assert.throws(() => parseCaptureArgs(['--out-dir']), /requires a value/);
  const reportsDir = path.join(AUDIT_ROOT, 'reports', 'm264-visual-evidence');
  assert.throws(() => resolveCaptureOutDir(reportsDir), /refusing --out-dir/);
  assert.equal(resolveCaptureOutDir(reportsDir, { allowReportsWrite: true }), path.resolve(reportsDir));
  const outDir = resolveCaptureOutDir(path.join(AUDIT_ROOT, 'out', 'm264-visual-evidence'));
  assert.equal(outDir, path.resolve(path.join(AUDIT_ROOT, 'out', 'm264-visual-evidence')));
});

// M262-R2 regression tests for the R1 review findings:
//  P1-1: run-mountir real-AIR1 scenario measureText accounting must subtract updateSlot lazy bakes
//        (real clash-royale.air1 repro: subset {'0'}, updates '7'/'12' lazily bake 3 glyphs).
//  P2-1: applyLayoutPatch lazy bake must cover setTextByNodeKey / array-form patch /
//        textBundle|bundle carriers / ops InsertNode record|node — no silent blank cells.
//  minor: caller-supplied options.glyphMetrics without bakedSlots must be normalized so
//         already-baked glyphs stop re-measuring; updateSlot on a disposed own-rust controller
//         must refuse BEFORE spending any lazy-bake measureText.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as mountirMod from '../../prototypes/mountir/mountir.mjs';
import { normalizeAir1Bundle } from '../../prototypes/mountir/air1-loader-adapter.mjs';
import { createFontShaperTextProvider, createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { createHudBundle, buildHudInstances } from '../../prototypes/mountir/presets.mjs';
import { ATLAS_GLYPH_COUNT, glyphSlotIndex } from '../../prototypes/mountir/text-atlas.mjs';
import { computeAir1MeasureTextAccounting } from '../../tools/mountir/run-mountir.mjs';
import { findSystemFontPath, readFontShaperWasm, readOwnKernelWasm } from './helpers.mjs';

const AUDIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// Same fake-DOM shape as m262-glyph-atlas-subset.test.mjs, plus a probe-counting measureText so
// raw probe deltas can be compared against the harness's own lazy-bake ledger.
function installFakeDom() {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    CanvasRenderingContext2D: globalThis.CanvasRenderingContext2D,
    probe: globalThis.__mountIRMeasureTextProbe,
  };
  class FakeCanvasRenderingContext2D {
    constructor() { this.font = ''; this.fillStyle = ''; this.textBaseline = ''; this.textAlign = ''; }
    measureText(ch) {
      const probe = globalThis.__mountIRMeasureTextProbe;
      if (probe) probe.count += 1;
      return { width: 8 + (String(ch).charCodeAt(0) % 7) };
    }
    fillText() {}
    clearRect() {}
  }
  const ctx2d = new FakeCanvasRenderingContext2D();
  const makeCanvas = () => ({
    width: 0,
    height: 0,
    style: {},
    getContext(kind) { return kind === '2d' ? ctx2d : null; },
  });
  globalThis.CanvasRenderingContext2D = FakeCanvasRenderingContext2D;
  globalThis.window = globalThis;
  globalThis.window.devicePixelRatio = 1;
  globalThis.document = {
    createElement(tag) { return tag === 'canvas' ? makeCanvas() : {}; },
    getElementById() { return null; },
    body: { appendChild() {} },
  };
  globalThis.__mountIRMeasureTextProbe = { count: 0, totalCount: 0 };
  const restore = () => {
    if (prev.window === undefined) delete globalThis.window; else globalThis.window = prev.window;
    if (prev.document === undefined) delete globalThis.document; else globalThis.document = prev.document;
    if (prev.CanvasRenderingContext2D === undefined) delete globalThis.CanvasRenderingContext2D; else globalThis.CanvasRenderingContext2D = prev.CanvasRenderingContext2D;
    if (prev.probe === undefined) delete globalThis.__mountIRMeasureTextProbe; else globalThis.__mountIRMeasureTextProbe = prev.probe;
  };
  return { restore, ctx2d, makeCanvas };
}

test('M262-R2 P1-1 computeAir1MeasureTextAccounting: residual = raw - mountBake - lazyDelta, fails closed when inconsistent', () => {
  // Review repro numbers: clash-royale.air1 subset {'0'} bake=1, lazy '7'/'12' = 3, raw = 4.
  const good = computeAir1MeasureTextAccounting({
    measureTextRawDelta: 4,
    glyphAtlasBakeMeasureTextCallsDuringMount: 1,
    glyphAtlasLazyBakeMeasureTextCallsDelta: 3,
  });
  assert.equal(good.measureTextDeltaDuringMountAndUpdates, 0);
  assert.equal(good.accountingConsistent, true);
  // The pre-fix formula (raw - mountBake only) would leave 3 — that is exactly the bug.
  assert.equal(4 - 1, 3, 'old formula residual for the repro numbers');
  assert.notEqual(good.measureTextDeltaDuringMountAndUpdates, 4 - 1);

  // No lazy bakes (old full-charset world): behaves exactly like the previous formula.
  const noLazy = computeAir1MeasureTextAccounting({
    measureTextRawDelta: 95,
    glyphAtlasBakeMeasureTextCallsDuringMount: 95,
    glyphAtlasLazyBakeMeasureTextCallsDelta: 0,
  });
  assert.equal(noLazy.measureTextDeltaDuringMountAndUpdates, 0);
  assert.equal(noLazy.accountingConsistent, true);

  // Unexplained runtime measureText must surface as a positive residual (gate fails).
  const unexplained = computeAir1MeasureTextAccounting({
    measureTextRawDelta: 6,
    glyphAtlasBakeMeasureTextCallsDuringMount: 1,
    glyphAtlasLazyBakeMeasureTextCallsDelta: 3,
  });
  assert.equal(unexplained.measureTextDeltaDuringMountAndUpdates, 2);
  assert.equal(unexplained.accountingConsistent, true, 'positive residual is consistent but fails the === 0 gate');

  // Probe moved LESS than the disclosed bakes claim: inconsistent, must fail closed.
  const inconsistent = computeAir1MeasureTextAccounting({
    measureTextRawDelta: 2,
    glyphAtlasBakeMeasureTextCallsDuringMount: 1,
    glyphAtlasLazyBakeMeasureTextCallsDelta: 3,
  });
  assert.equal(inconsistent.measureTextDeltaDuringMountAndUpdates, -2);
  assert.equal(inconsistent.accountingConsistent, false);
});

test('M262-R2 P1-1 real clash-royale.air1: subset mount + updateSlot lazy bakes reconcile to residual 0', () => {
  const dom = installFakeDom();
  try {
    const bytes = fs.readFileSync(path.join(AUDIT_DIR, 'reports', 'compiled-ir', 'bin', 'clash-royale.air1'));
    const bundle = normalizeAir1Bundle(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), {
      templateIndices: [0],
      names: ['air1T0'],
    });
    const page = mountirMod.createMountIRPageApi({ kernelMode: 'prototype', headless: true, canvas: dom.makeCanvas() });
    const probe = globalThis.__mountIRMeasureTextProbe;

    // Mirror runRealAir1Scenario's accounting window exactly.
    const mText0 = probe.count;
    const mLazy0 = page.glyphAtlasState.lazyBakeMeasureTextCalls;
    const res = page.mountIR(bundle, [{ template: 'air1T0', key: 'crA', x: 20, y: 100 }]);
    const glyphAtlasBake = res.info.kernelPathEvidence.glyphAtlasBakeMeasureTextCallsDuringMountIR;
    assert.equal(page.glyphAtlasState.initialSubsetGlyphCount, 1, "first-mount subset is {'0'}");
    assert.equal(glyphAtlasBake, 1);

    const comp = page.drawPlan.handlesByKey.get('crA');
    const textSlots = comp.compiled.slots.filter((s) => s.type === 'text');
    assert.ok(textSlots.length >= 2, 'AIR1 template 0 exposes text slots');
    page.updateSlot(comp.handle, textSlots[0].name, '7');
    page.updateSlot(comp.handle, textSlots[1].name, '12');

    const raw = probe.count - mText0;
    const lazyDelta = page.glyphAtlasState.lazyBakeMeasureTextCalls - mLazy0;
    assert.equal(raw, 4, 'raw probe delta: 1 subset bake + 3 lazy bakes');
    assert.equal(lazyDelta, 3, "'7'/'1'/'2' were outside the first-mount subset");

    // Old gate formula would have reported 3 and failed dpr{1,2}.realM27Air1BoxesIndependentOk.
    assert.equal(raw - glyphAtlasBake, 3, 'pre-fix residual (the R1 P1-1 failure)');
    const accounting = computeAir1MeasureTextAccounting({
      measureTextRawDelta: raw,
      glyphAtlasBakeMeasureTextCallsDuringMount: glyphAtlasBake,
      glyphAtlasLazyBakeMeasureTextCallsDelta: lazyDelta,
    });
    assert.equal(accounting.measureTextDeltaDuringMountAndUpdates, 0);
    assert.equal(accounting.accountingConsistent, true);
    assert.equal(accounting.glyphAtlasLazyBakeMeasureTextCallsTotal, 3, 'lazy total disclosed honestly');

    // After the lazy bakes, the same updates are measureText-free (the gate's real intent).
    const before = probe.count;
    page.updateSlot(comp.handle, textSlots[0].name, '7');
    page.updateSlot(comp.handle, textSlots[1].name, '12');
    assert.equal(probe.count - before, 0);
  } finally {
    dom.restore();
  }
});

test('M262-R2 P2-1 applyLayoutPatch lazy-bakes glyphs from setTextByNodeKey/textBundle/bundle/array/ops-InsertNode shapes', async () => {
  const dom = installFakeDom();
  try {
    const sysFont = findSystemFontPath();
    const tp = sysFont
      ? await createFontShaperTextProvider({ fontBytes: fs.readFileSync(sysFont), fontShaperWasmBytes: readFontShaperWasm(), fontSizePx: 24 })
      : createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, lineHeightPx: 28 });
    const h = mountirMod.createMountIRPageApi({
      kernelMode: 'own-rust',
      headless: true,
      kernelWasmBytes: readOwnKernelWasm(),
      textProvider: tp,
    });
    await h.ready;
    h.mountIR(createHudBundle(), buildHudInstances({ handCount: 5 }));
    assert.equal(h.glyphAtlasState.bakedGlyphCount, 6, 'HUD first-mount subset only');

    const bakedSlots = () => h.glyphAtlasState.metrics.bakedSlots;
    const seen = (ch) => bakedSlots()[glyphSlotIndex(ch.charCodeAt(0))] === 1;

    // Each case introduces two brand-new glyphs; the slot must be baked (never blank) and the
    // lazy ledger must charge exactly those two measureText calls.
    const cases = [
      ['setTextByNodeKey', { setTextByNodeKey: [{ componentKey: 'hud', nodeId: 'timerText', text: 'GO' }] }, 'GO'],
      ['nodes[].textBundle', { nodes: [{ key: 'hud::timerText', textBundle: { text: 'LM' } }] }, 'LM'],
      ['nodes[].bundle (alias)', { nodes: [{ key: 'hud::timerText', bundle: { text: 'QZ' } }] }, 'QZ'],
      ['array-form patch', [{ key: 'hud::timerText', text: 'VW' }], 'VW'],
      ['ops SetText textBundle', { ops: [{ op: 'SetText', key: 'hud::timerText', textBundle: { text: 'XY' } }] }, 'XY'],
      ['ops InsertNode record', { ops: [{ op: 'InsertNode', record: { key: 'hud::timerText', text: 'AB' } }] }, 'AB'],
      ['ops InsertNode node', { ops: [{ op: 'InsertNode', node: { key: 'hud::timerText', text: 'CD' } }] }, 'CD'],
    ];
    let expectedTotal = 6;
    for (const [label, patch, text] of cases) {
      const before = h.glyphAtlasState.lazyBakeMeasureTextCalls;
      const res = h.applyLayoutPatch(patch);
      assert.equal(res.ok, true, `${label}: patch must apply (got ${JSON.stringify(res).slice(0, 200)})`);
      assert.equal(h.glyphAtlasState.lazyBakeMeasureTextCalls - before, 2, `${label}: exactly the two new glyphs lazily baked`);
      for (const ch of text) assert.equal(seen(ch), true, `${label}: glyph '${ch}' must be baked, not silently blank`);
      expectedTotal += 2;
      assert.equal(h.glyphAtlasState.bakedGlyphCount, expectedTotal, `${label}: bakedGlyphCount`);
    }
    assert.equal(h.glyphAtlasState.lazyBakeMeasureTextCalls, 14);
    h.dispose();
  } finally {
    dom.restore();
  }
});

test('M262-R2 minor: caller-supplied glyphMetrics without bakedSlots is normalized (no re-measure, honest count)', () => {
  const dom = installFakeDom();
  try {
    // Pre-M262 caller shape: advances but no bakedSlots bookkeeping.
    const gm = { advances: new Float64Array(ATLAS_GLYPH_COUNT).fill(14.4), fontSize: 24, cellW: 16, cellH: 36, measureTextCallsAtBuild: 0 };
    assert.equal(gm.bakedSlots, undefined);
    const page = mountirMod.createMountIRPageApi({ kernelMode: 'prototype', headless: true, canvas: dom.makeCanvas(), glyphMetrics: gm });
    assert.ok(gm.bakedSlots && gm.bakedSlots.length === ATLAS_GLYPH_COUNT, 'adoption must install bakedSlots bookkeeping');
    page.mountIR({ preset: 'hud' }, buildHudInstances({ handCount: 5 }));
    assert.equal(page.glyphAtlasState.bakedGlyphCount, 6, 'supplied table mirrors the first-mount subset bake');
    const probe = globalThis.__mountIRMeasureTextProbe;
    const before = probe.count;
    const r = page.updateSlot('hud', 'timer', '2:00');
    assert.equal(r.tier, 1);
    assert.equal(probe.count - before, 0, 'already-baked subset glyphs must not re-measure against a supplied table');
    assert.equal(r.glyphAtlasLazyBakeMeasureTextCalls, undefined, 'no lazy bake needed');
  } finally {
    dom.restore();
  }
});

test('M262-R2 minor: updateSlot on a disposed own-rust controller refuses before spending lazy-bake measureText', async () => {
  const dom = installFakeDom();
  try {
    const sysFont = findSystemFontPath();
    const tp = sysFont
      ? await createFontShaperTextProvider({ fontBytes: fs.readFileSync(sysFont), fontShaperWasmBytes: readFontShaperWasm(), fontSizePx: 24 })
      : createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, lineHeightPx: 28 });
    const h = mountirMod.createMountIRPageApi({
      kernelMode: 'own-rust',
      headless: true,
      kernelWasmBytes: readOwnKernelWasm(),
      textProvider: tp,
    });
    await h.ready;
    h.mountIR(createHudBundle(), buildHudInstances({ handCount: 5 }));
    const probe = globalThis.__mountIRMeasureTextProbe;
    h.dispose();
    const before = probe.count;
    const lazyBefore = h.glyphAtlasState.lazyBakeMeasureTextCalls;
    assert.throws(() => h.updateSlot('hud', 'timer', '9:59'), /disposed/, 'disposed updateSlot must refuse');
    assert.equal(probe.count - before, 0, 'no lazy bake may be spent on a refused disposed write');
    assert.equal(h.glyphAtlasState.lazyBakeMeasureTextCalls, lazyBefore);
  } finally {
    dom.restore();
  }
});

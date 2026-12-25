import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ATLAS_CELL_H,
  ATLAS_CELL_W,
  ATLAS_CHARSET,
  ATLAS_FIRST_CODE,
  ATLAS_FONT_SIZE,
  ATLAS_GLYPH_COUNT,
  ATLAS_HEIGHT,
  ATLAS_ROWS,
  ATLAS_WIDTH,
  bakeGlyphsIntoAtlas,
  collectTextGlyphCodePoints,
  collectUsedGlyphCodePoints,
  createFallbackGlyphMetrics,
  glyphCellOrigin,
  glyphSlotIndex,
  glyphUvRect,
  layoutTextQuads,
} from '../../prototypes/mountir/text-atlas.mjs';
import { normalizeBundle } from '../../prototypes/mountir/template-compiler.mjs';
import * as mountirMod from '../../prototypes/mountir/mountir.mjs';
import {
  createFullSceneBundle,
  createHudBundle,
  buildDeckShellInstances,
  buildDeckCardInstances,
  buildHudInstances,
} from '../../prototypes/mountir/presets.mjs';

function fullSceneInstances() {
  return [...buildDeckShellInstances(), ...buildDeckCardInstances({ count: 22 }), ...buildHudInstances({ handCount: 5 })];
}

function makeRecordingCtx(widthFor) {
  const calls = { measureText: [], fillText: [] };
  const ctx = {
    calls,
    font: '',
    fillStyle: '',
    textBaseline: '',
    textAlign: '',
    clearRect() {},
    measureText(ch) {
      calls.measureText.push(ch);
      return { width: widthFor(ch) };
    },
    fillText(ch, x, y) {
      calls.fillText.push({ ch, x, y });
    },
  };
  return ctx;
}

function createMetrics() {
  return {
    advances: new Float64Array(ATLAS_GLYPH_COUNT),
    bakedSlots: new Uint8Array(ATLAS_GLYPH_COUNT),
    fontSize: ATLAS_FONT_SIZE,
    cellW: ATLAS_CELL_W,
    cellH: ATLAS_CELL_H,
    measureTextCallsAtBuild: 0,
    source: 'test-recording-ctx',
  };
}

function expectedCellCenter(slotIndex) {
  const origin = glyphCellOrigin(slotIndex);
  return { x: origin.x + ATLAS_CELL_W / 2, y: origin.y + ATLAS_CELL_H / 2 + ATLAS_FONT_SIZE * 0.35 };
}

function installFakeDom() {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    CanvasRenderingContext2D: globalThis.CanvasRenderingContext2D,
    probe: globalThis.__mountIRMeasureTextProbe,
  };
  class FakeCanvasRenderingContext2D {
    constructor() {
      this.font = '';
      this.fillStyle = '';
      this.textBaseline = '';
      this.textAlign = '';
      this.widthByChar = new Map();
    }
    measureText(ch) {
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
  delete globalThis.__mountIRMeasureTextProbe;
  const restore = () => {
    if (prev.window === undefined) delete globalThis.window; else globalThis.window = prev.window;
    if (prev.document === undefined) delete globalThis.document; else globalThis.document = prev.document;
    if (prev.CanvasRenderingContext2D === undefined) delete globalThis.CanvasRenderingContext2D; else globalThis.CanvasRenderingContext2D = prev.CanvasRenderingContext2D;
    if (prev.probe === undefined) delete globalThis.__mountIRMeasureTextProbe; else globalThis.__mountIRMeasureTextProbe = prev.probe;
  };
  return { restore, ctx2d, makeCanvas };
}

test('M262 collectUsedGlyphCodePoints: HUD preset uses exactly the digits/colon subset, full scene adds deck-level glyphs', () => {
  const hudBundle = normalizeBundle(createHudBundle());
  const hudUsed = collectUsedGlyphCodePoints(hudBundle, buildHudInstances({ handCount: 5 }));
  assert.deepEqual([...hudUsed].sort((a, b) => a - b).map((c) => String.fromCharCode(c)), ['0', '1', '2', '3', '5', ':']);
  assert.equal(hudUsed.has(' '.charCodeAt(0)), false, 'space is not used by the HUD preset and must not be baked');
  assert.equal(hudUsed.has('A'.charCodeAt(0)), false, 'unused letters must not enter the first-mount subset');

  const fullBundle = normalizeBundle(createFullSceneBundle());
  const fullUsed = collectUsedGlyphCodePoints(fullBundle, fullSceneInstances());
  assert.deepEqual(
    [...fullUsed].sort((a, b) => a - b).map((c) => String.fromCharCode(c)),
    ['.', '/', '0', '1', '2', '3', '4', '5', '6', '8', ':'],
  );
  assert.ok(fullUsed.size < ATLAS_GLYPH_COUNT, 'full preset subset is far smaller than the 95-char full charset');

  assert.deepEqual([...collectTextGlyphCodePoints('2:00 中A')].sort((a, b) => a - b), [' '.charCodeAt(0), '0'.charCodeAt(0), '2'.charCodeAt(0), ':'.charCodeAt(0), 'A'.charCodeAt(0)]);
});

test('M262 subset bake measures/fills exactly the used glyphs in their full-bake cells; advances and baked bitmap positions match full bake', () => {
  const widthFor = (ch) => 7 + (ch.charCodeAt(0) % 5);
  const subsetCodes = [...collectTextGlyphCodePoints('2:00A ')];
  const subsetCtx = makeRecordingCtx(widthFor);
  const subsetMetrics = createMetrics();
  const subsetResult = bakeGlyphsIntoAtlas(subsetCtx, subsetMetrics, subsetCodes);

  assert.equal(subsetResult.measureTextCalls, subsetCodes.length, 'subset measureText calls == used glyph count');
  assert.equal(subsetCtx.calls.measureText.length, subsetCodes.length);
  assert.equal(subsetCtx.calls.fillText.length, subsetCodes.length);
  assert.deepEqual([...subsetCtx.calls.measureText].sort(), subsetCodes.map((c) => String.fromCharCode(c)).sort());

  const fullCtx = makeRecordingCtx(widthFor);
  const fullMetrics = createMetrics();
  const fullResult = bakeGlyphsIntoAtlas(fullCtx, fullMetrics, ATLAS_CHARSET.map((_, i) => ATLAS_FIRST_CODE + i));
  assert.equal(fullResult.measureTextCalls, ATLAS_GLYPH_COUNT);
  assert.equal(fullCtx.calls.measureText.length, ATLAS_GLYPH_COUNT);

  const fullFillByChar = new Map(fullCtx.calls.fillText.map((c) => [c.ch, c]));
  for (const call of subsetCtx.calls.fillText) {
    const fullCall = fullFillByChar.get(call.ch);
    assert.ok(fullCall, `full bake must contain '${call.ch}'`);
    assert.equal(call.x, fullCall.x, `fillText x for '${call.ch}' must match full bake`);
    assert.equal(call.y, fullCall.y, `fillText y for '${call.ch}' must match full bake`);
  }
  for (const cp of subsetCodes) {
    const slot = glyphSlotIndex(cp);
    assert.equal(subsetMetrics.advances[slot], fullMetrics.advances[slot], `advance for code ${cp} must match full bake`);
    assert.equal(subsetMetrics.bakedSlots[slot], 1);
    // UV rect must match the cell formula derived from glyphCellOrigin, not itself.
    const origin = glyphCellOrigin(slot);
    const expectedUv = [
      (origin.x + 0.5) / ATLAS_WIDTH,
      (origin.y + 0.5) / ATLAS_HEIGHT,
      (origin.x + ATLAS_CELL_W - 0.5) / ATLAS_WIDTH,
      (origin.y + ATLAS_CELL_H - 0.5) / ATLAS_HEIGHT,
    ];
    assert.deepEqual(glyphUvRect(slot), expectedUv, `UV rect for slot ${slot} must come from its cell origin`);
    assert.equal(origin.x, (slot % 16) * ATLAS_CELL_W);
    assert.equal(origin.y, Math.floor(slot / 16) * ATLAS_CELL_H);
  }
  // UV/origin are slot-pure functions: bake order/subset must not shift them (full-bake parity).
  for (let slot = 0; slot < ATLAS_GLYPH_COUNT; slot += 1) {
    const origin = glyphCellOrigin(slot);
    assert.deepEqual(glyphUvRect(slot), [
      (origin.x + 0.5) / ATLAS_WIDTH,
      (origin.y + 0.5) / ATLAS_HEIGHT,
      (origin.x + ATLAS_CELL_W - 0.5) / ATLAS_WIDTH,
      (origin.y + ATLAS_CELL_H - 0.5) / ATLAS_HEIGHT,
    ], `UV rect for slot ${slot} must equal its cell formula`);
  }
  for (let slot = 0; slot < ATLAS_GLYPH_COUNT; slot += 1) {
    if (!subsetCodes.includes(ATLAS_FIRST_CODE + slot)) {
      assert.equal(subsetMetrics.bakedSlots[slot], 0, `slot ${slot} outside subset must stay unbaked`);
    }
  }
});

test('M262 lazy incremental bake: new glyphs measure once each, already-baked glyphs never re-measure, cells identical to full bake', () => {
  const widthFor = (ch) => 9 + (ch.charCodeAt(0) % 3);
  const ctx = makeRecordingCtx(widthFor);
  const metrics = createMetrics();
  const first = bakeGlyphsIntoAtlas(ctx, metrics, collectTextGlyphCodePoints('2:00'));
  assert.equal(first.measureTextCalls, 3, "first bake covers '2', ':', '0'");
  const second = bakeGlyphsIntoAtlas(ctx, metrics, collectTextGlyphCodePoints('1:59'));
  assert.equal(second.measureTextCalls, 3, "lazy bake covers only new '1', '5' and '9' (':' already baked)");
  assert.deepEqual([...second.bakedSlots].sort((a, b) => a - b), ['1', '5', '9'].map((ch) => glyphSlotIndex(ch.charCodeAt(0))).sort((a, b) => a - b));
  const third = bakeGlyphsIntoAtlas(ctx, metrics, collectTextGlyphCodePoints('1:59'));
  assert.equal(third.measureTextCalls, 0, 're-baking already-baked glyphs is a no-op');
  assert.equal(metrics.measureTextCallsAtBuild, 6);

  const fullCtx = makeRecordingCtx(widthFor);
  const fullMetrics = createMetrics();
  bakeGlyphsIntoAtlas(fullCtx, fullMetrics, ATLAS_CHARSET.map((_, i) => ATLAS_FIRST_CODE + i));
  const fullFillByChar = new Map(fullCtx.calls.fillText.map((c) => [c.ch, c]));
  for (const call of ctx.calls.fillText) {
    const fullCall = fullFillByChar.get(call.ch);
    assert.equal(call.x, fullCall.x);
    assert.equal(call.y, fullCall.y);
  }
  for (const ch of ['2', ':', '0', '1', '5', '9']) {
    assert.equal(metrics.advances[glyphSlotIndex(ch.charCodeAt(0))], fullMetrics.advances[glyphSlotIndex(ch.charCodeAt(0))]);
  }
});

test('M262 layoutTextQuads is unaffected by baked subset (pure slot/geometry lookup, no measureText)', () => {
  const layout = { box: [0, 0, 120, 40], fontSize: ATLAS_FONT_SIZE, maxChars: 6, align: 'left', charAdvance: 14 };
  const subsetMetrics = createMetrics();
  const fullMetrics = createMetrics();
  for (const cp of collectTextGlyphCodePoints('9:59')) subsetMetrics.bakedSlots[glyphSlotIndex(cp)] = 1;
  for (let i = 0; i < ATLAS_GLYPH_COUNT; i += 1) fullMetrics.bakedSlots[i] = 1;
  // Unbaked glyph 'A' still lays out to the same slot/rect as in a full bake (fallback-safe).
  const a = layoutTextQuads('9A:59', layout, subsetMetrics);
  const b = layoutTextQuads('9A:59', layout, fullMetrics);
  assert.deepEqual(a, b);
  assert.equal(a.quads[1].slotIndex, glyphSlotIndex('A'.charCodeAt(0)));
  assert.equal(a.quads[1].active, true);
});

test('M262 mountIR first mount bakes only the used subset inside the timed mount; boot builds no atlas', () => {
  const dom = installFakeDom();
  try {
    const page = mountirMod.createMountIRPageApi({ kernelMode: 'prototype', headless: true, canvas: dom.makeCanvas() });
    assert.equal(page.glyphAtlasState.built, false, 'boot must not build the glyph atlas (M252 boundary)');
    assert.equal(page.state.prototypeBuildMeasureTextCalls, 0);
    const res = page.mountIR({ preset: 'hud' }, buildHudInstances({ handCount: 5 }));
    const kp = res.info.kernelPathEvidence;
    assert.equal(page.glyphAtlasState.built, true);
    assert.equal(page.glyphAtlasState.subsetBake, true);
    assert.equal(page.glyphAtlasState.initialSubsetGlyphCount, 6);
    assert.equal(page.glyphAtlasState.initialBakeMeasureTextCalls, 6);
    assert.equal(page.state.prototypeBuildMeasureTextCalls, 6);
    assert.equal(page.glyphAtlasState.bakedGlyphCount, 6);
    assert.equal(kp.glyphAtlasSubsetBake, true);
    assert.equal(kp.glyphAtlasInitialSubsetGlyphCount, 6);
    assert.equal(kp.glyphAtlasBakeMeasureTextCallsDuringMountIR, 6);
    assert.equal(kp.glyphAtlasBakedGlyphCountTotal, 6);
    assert.equal(kp.glyphAtlasTotalGlyphCount, ATLAS_GLYPH_COUNT);
    assert.equal(kp.measureTextCallsDuringMountIRExcludingGlyphAtlasBake, 0, 'HUD mount measures nothing beyond the subset bake');
    assert.equal(res.info.mountTiming.glyphAtlasSubsetGlyphCountThisMount, 6);
    assert.equal(res.info.mountTiming.glyphAtlasSupplementalBakeMeasureTextCallsThisMount, 0);
    assert.ok(res.info.mountTiming.glyphAtlasBuildMs >= 0);
  } finally {
    dom.restore();
  }
});

test('M262 updateSlot lazily bakes a brand-new glyph once (honest count), then stays at measureText=0', () => {
  const dom = installFakeDom();
  try {
    const page = mountirMod.createMountIRPageApi({ kernelMode: 'prototype', headless: true, canvas: dom.makeCanvas() });
    page.mountIR({ preset: 'hud' }, buildHudInstances({ handCount: 5 }));
    const probe = globalThis.__mountIRMeasureTextProbe;
    assert.ok(probe, 'measureText probe installed');
    const before = probe.count;
    const r1 = page.updateSlot('hud', 'timer', '9:59');
    assert.equal(r1.tier, 1);
    // '9' appears twice in '9:59' but is baked once; ':' and '5' were baked by the first mount.
    assert.equal(probe.count - before, 1, 'only the missing glyph is measured');
    assert.equal(r1.glyphAtlasLazyBakeMeasureTextCalls, 1);
    assert.deepEqual([...r1.glyphAtlasLazyBakedSlots], [glyphSlotIndex('9'.charCodeAt(0))]);
    assert.equal(page.glyphAtlasState.lazyBakeMeasureTextCalls, 1);
    assert.equal(page.glyphAtlasState.bakedGlyphCount, 7, '6 initial subset + 1 lazy glyph');

    const mid = probe.count;
    const r2 = page.updateSlot('hud', 'timer', '2:00');
    assert.equal(r2.tier, 1);
    assert.equal(probe.count - mid, 0, 'already-baked L1 text update must keep measureText=0');
    assert.equal(r2.glyphAtlasLazyBakeMeasureTextCalls, undefined, 'no lazy bake annotation when nothing was missing');
  } finally {
    dom.restore();
  }
});

test('M262 second mount supplements only missing glyphs and reports them separately from the initial bake', () => {
  const dom = installFakeDom();
  try {
    const page = mountirMod.createMountIRPageApi({ kernelMode: 'prototype', headless: true, canvas: dom.makeCanvas() });
    const first = page.mountIR({ preset: 'hud' }, buildHudInstances({ handCount: 5 }));
    assert.equal(first.info.kernelPathEvidence.glyphAtlasSupplementalBakeMeasureTextCallsThisMount, 0);
    const second = page.mountIR(createFullSceneBundle(), fullSceneInstances());
    const kp = second.info.kernelPathEvidence;
    // Full-scene subset is {.,/,0,1,2,3,4,5,6,8,:}; HUD already baked {0,1,2,3,5,:}; missing = {.,4,6,8,/}.
    assert.equal(kp.glyphAtlasSubsetGlyphCountThisMount, 11);
    assert.equal(kp.glyphAtlasSupplementalBakeMeasureTextCallsThisMount, 5);
    assert.equal(kp.glyphAtlasBakeMeasureTextCallsDuringMountIR, 5);
    assert.equal(kp.glyphAtlasInitialBakeMeasureTextCalls, 6, 'initial bake count stays the first-mount subset size');
    assert.equal(kp.measureTextCallsDuringMountIRExcludingGlyphAtlasBake, 0);
    assert.equal(page.glyphAtlasState.bakedGlyphCount, 11);
    assert.equal(page.state.prototypeBuildMeasureTextCalls, 6, 'OnceAtInit stays the initial subset bake');
  } finally {
    dom.restore();
  }
});

test('M262 fallback metrics carry bakedSlots bookkeeping and layout needs no canvas', () => {
  const metrics = createFallbackGlyphMetrics();
  assert.equal(metrics.bakedSlots.length, ATLAS_GLYPH_COUNT);
  assert.equal(metrics.measureTextCallsAtBuild, 0);
  const layout = { box: [10, 10, 100, 30], fontSize: 20, maxChars: 4, align: 'center', charAdvance: 12 };
  const result = layoutTextQuads('8/8', layout, metrics);
  assert.equal(result.drawnCount, 3);
  assert.equal(ATLAS_WIDTH, 16 * ATLAS_CELL_W);
  assert.equal(ATLAS_HEIGHT, ATLAS_ROWS * ATLAS_CELL_H);
});

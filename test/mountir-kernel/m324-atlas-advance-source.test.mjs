// M324: atlas advances from a matched-face FontShaper (skipping canvas measureText) —
// equivalence harness + teeth. Boot's FontShaper is opened on the layout face (system
// Arial); the atlas base page is measured in `bold 48px Consolas, "Courier New", monospace`.
// A Chrome 159 probe measured 0/95 ASCII advances equal between those two faces (frozen
// 11-glyph subset: 0/11, max abs 13.05px), while a FontShaper opened on Consolas matches
// canvas 95/95 bit-for-bit across 24/32/36/40/44/48px. So production stays on canvas
// measureText by default and only an explicit metrics.advanceSource (matched-face shaper
// provider, FontShaper, Map or function) bypasses it; every invalid/missing value falls
// back to canvas measureText per glyph with honest counters.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ATLAS_CELL_H,
  ATLAS_CELL_W,
  ATLAS_FONT_SIZE,
  ATLAS_GLYPH_COUNT,
  bakeGlyphsIntoAtlas,
  buildGlyphAtlas,
  collectTextFontSizes,
  collectUsedGlyphCodePoints,
  emptyGlyphAtlasBuildSegments,
  ensureNativeGlyphPages,
  glyphSlotIndex,
  resolveNativeGlyphPlan,
} from '../../prototypes/mountir/text-atlas.mjs';
import { createFontShaperTextProvider } from '../../prototypes/mountir/font-metrics-provider.mjs';
import { loadFontShaper } from '../../src/font-shaper-rs/index.mjs';
import { buildCustomTtf } from '../font-shaper-rs/ttf-builder.mjs';
import { readFontShaperWasm } from './helpers.mjs';
import { normalizeBundle } from '../../prototypes/mountir/template-compiler.mjs';
import {
  createFullSceneBundle,
  buildDeckShellInstances,
  buildDeckCardInstances,
  buildHudInstances,
} from '../../prototypes/mountir/presets.mjs';

// Chrome 159: every ASCII glyph in `bold 48px Consolas, "Courier New", monospace` measures
// 26.390625px (1126/2048 em). The 11 glyphs the frozen full-scene preset uses are all in
// this set; Arial at 48px is 26.6953125 for digits and 13.3359375 for '.', '/', ':'.
const CONSOLAS_ADVANCE_48 = 26.390625;
const FROZEN_SUBSET_CHARS = ['.', '/', '0', '1', '2', '3', '4', '5', '6', '8', ':'];
const FROZEN_SUBSET_CODES = FROZEN_SUBSET_CHARS.map((c) => c.codePointAt(0));
const UNITS_PER_EM = 2048;
const CONSOLAS_UNITS = 1126;
const ARIAL_DIGIT_UNITS = 1139;
const ARIAL_PUNCT_UNITS = 569;

function ttfWithAdvances(unitsForChar) {
  const charAdvances = {};
  for (const ch of FROZEN_SUBSET_CHARS) charAdvances[ch] = unitsForChar(ch);
  return buildCustomTtf({ unitsPerEm: UNITS_PER_EM, charAdvances });
}

function makeRecordingCtx(widthFor = () => CONSOLAS_ADVANCE_48) {
  const calls = { measureText: [], fillText: [] };
  const state = { fontSets: 0, fillStyleSets: 0, baselineSets: 0, alignSets: 0 };
  const ctx = {
    calls,
    state,
    _font: '',
    _fillStyle: '',
    _textBaseline: '',
    _textAlign: '',
    get font() { return this._font; },
    set font(v) { state.fontSets += 1; this._font = v; },
    get fillStyle() { return this._fillStyle; },
    set fillStyle(v) { state.fillStyleSets += 1; this._fillStyle = v; },
    get textBaseline() { return this._textBaseline; },
    set textBaseline(v) { state.baselineSets += 1; this._textBaseline = v; },
    get textAlign() { return this._textAlign; },
    set textAlign(v) { state.alignSets += 1; this._textAlign = v; },
    clearRect() {},
    measureText(ch) {
      calls.measureText.push(ch);
      return { width: widthFor(ch) };
    },
    fillText(ch, x, y) {
      calls.fillText.push({ ch, x, y, font: this._font, fillStyle: this._fillStyle, baseline: this._textBaseline, align: this._textAlign });
    },
  };
  return ctx;
}

function createMetrics(advanceSource) {
  const m = {
    advances: new Float64Array(ATLAS_GLYPH_COUNT),
    bakedSlots: new Uint8Array(ATLAS_GLYPH_COUNT),
    fontSize: ATLAS_FONT_SIZE,
    cellW: ATLAS_CELL_W,
    cellH: ATLAS_CELL_H,
    measureTextCallsAtBuild: 0,
    source: 'm324-test-recording-ctx',
  };
  if (advanceSource !== undefined) m.advanceSource = advanceSource;
  return m;
}

function withFakeDocument(dpr, fn) {
  const prev = { window: globalThis.window, document: globalThis.document };
  const ctxs = [];
  const makeCanvas = () => ({
    width: 0,
    height: 0,
    style: {},
    _ctx: null,
    getContext(kind) {
      if (kind !== '2d') return null;
      if (!this._ctx) {
        this._ctx = makeRecordingCtx();
        ctxs.push(this._ctx);
      }
      return this._ctx;
    },
  });
  globalThis.window = globalThis;
  globalThis.window.devicePixelRatio = dpr;
  globalThis.document = {
    createElement(tag) { return tag === 'canvas' ? makeCanvas() : {}; },
    getElementById() { return null; },
    body: { appendChild() {} },
  };
  const restore = () => {
    if (prev.window === undefined) delete globalThis.window; else globalThis.window = prev.window;
    if (prev.document === undefined) delete globalThis.document; else globalThis.document = prev.document;
  };
  try {
    return fn(ctxs);
  } finally {
    restore();
  }
}

function fullSceneInstances() {
  return [...buildDeckShellInstances(), ...buildDeckCardInstances({ count: 22 }), ...buildHudInstances({ handCount: 5 })];
}

function bitsOf(f64) {
  return Buffer.from(f64.buffer, f64.byteOffset, f64.byteLength);
}

test('M324 base: default bake (no advanceSource) still measures every new glyph with canvas measureText', () => {
  const ctx = makeRecordingCtx();
  const metrics = createMetrics();
  const seg = emptyGlyphAtlasBuildSegments();
  const r = bakeGlyphsIntoAtlas(ctx, metrics, FROZEN_SUBSET_CODES, seg);
  assert.equal(r.measureTextCalls, 11);
  assert.equal(r.advanceSourceCalls, 0);
  assert.equal(ctx.calls.measureText.length, 11);
  assert.equal(ctx.calls.fillText.length, 11);
  assert.equal(metrics.measureTextCallsAtBuild, 11);
  assert.equal(metrics.advanceSourceCallsAtBuild, undefined, 'default path never reports sourced advances');
  assert.equal(metrics.advanceSource, undefined);
  for (const cp of FROZEN_SUBSET_CODES) {
    assert.equal(metrics.advances[glyphSlotIndex(cp)], CONSOLAS_ADVANCE_48);
  }
  assert.equal(seg.glyphCount, 11);
});

test('M324 matched-face FontShaper advance source: 0 measureText, bit-identical advances, fillText and font state', async () => {
  const matchedTtf = ttfWithAdvances(() => CONSOLAS_UNITS);
  const shaper = await loadFontShaper(readFontShaperWasm());
  shaper.openFont(matchedTtf, { faceIndex: 0, fontSizePx: ATLAS_FONT_SIZE });
  for (const cp of FROZEN_SUBSET_CODES) {
    assert.equal(shaper.getAdvance(cp), CONSOLAS_ADVANCE_48, `matched fixture advance for U+${cp.toString(16)}`);
  }

  // Reference: canvas measureText baseline (pre-M324 behavior).
  const refCtx = makeRecordingCtx();
  const refMetrics = createMetrics();
  const ref = bakeGlyphsIntoAtlas(refCtx, refMetrics, FROZEN_SUBSET_CODES);
  assert.equal(ref.measureTextCalls, 11);

  // FontShaper as source (getAdvance form) — 48px face, no measureText.
  const srcCtx = makeRecordingCtx(() => { throw new Error('measureText must not run when the source covers every glyph'); });
  const srcMetrics = createMetrics(shaper);
  const seg = emptyGlyphAtlasBuildSegments();
  const src = bakeGlyphsIntoAtlas(srcCtx, srcMetrics, FROZEN_SUBSET_CODES, seg);
  assert.equal(src.measureTextCalls, 0);
  assert.equal(src.advanceSourceCalls, 11);
  assert.equal(srcCtx.calls.measureText.length, 0);
  assert.equal(srcMetrics.measureTextCallsAtBuild, 0);
  assert.equal(srcMetrics.advanceSourceCallsAtBuild, 11);
  assert.ok(bitsOf(srcMetrics.advances).equals(bitsOf(refMetrics.advances)), 'advances bit-identical to canvas reference');
  assert.deepEqual(src.bakedSlots, ref.bakedSlots);
  assert.deepEqual(srcCtx.calls.fillText, refCtx.calls.fillText, 'fillText sequence/coordinates/font state identical');
  assert.deepEqual(srcCtx.state, refCtx.state, 'context state-set counts identical (pixel path unchanged)');
  assert.equal(seg.glyphCount, 11);
  assert.equal(seg.measureTextMs, 0, 'no measureText time when every glyph comes from the source');
  assert.equal(src.bakeMs, seg.bakeMs);
});

test('M324 accepted source forms: function, provider.advanceFor(cp, 48), getAdvance, Map, inherited/null-proto/getter', async () => {
  const matchedTtf = ttfWithAdvances(() => CONSOLAS_UNITS);
  const provider = await createFontShaperTextProvider({
    fontBytes: matchedTtf,
    fontShaperWasmBytes: readFontShaperWasm(),
    fontSizePx: 24,
  });
  assert.equal(provider.advanceFor('.', 48), CONSOLAS_ADVANCE_48, 'provider scales 24px base advance to 48px exactly');

  const seen = [];
  const forms = {
    function: (cp, ch) => {
      assert.equal(ch, String.fromCharCode(cp));
      return CONSOLAS_ADVANCE_48;
    },
    provider,
    getAdvance: { getAdvance(cp) { return shaperAdvance(cp); } },
    map: new Map(FROZEN_SUBSET_CODES.map((cp) => [cp, CONSOLAS_ADVANCE_48])),
    nullProto: Object.assign(Object.create(null), { getAdvance: (cp) => shaperAdvance(cp) }),
    inherited: Object.create({ advanceFor(cp, size) { seen.push(size); return shaperAdvance(cp); } }),
    getter: { get advanceFor() { return (cp, size) => { seen.push(size); return shaperAdvance(cp); }; } },
  };
  function shaperAdvance(cp) {
    return cp === 0x30 ? CONSOLAS_ADVANCE_48 : CONSOLAS_ADVANCE_48;
  }
  for (const [label, source] of Object.entries(forms)) {
    const ctx = makeRecordingCtx(() => { throw new Error(`measureText called for form ${label}`); });
    const metrics = createMetrics(source);
    const r = bakeGlyphsIntoAtlas(ctx, metrics, FROZEN_SUBSET_CODES);
    assert.equal(r.measureTextCalls, 0, `${label}: no measureText`);
    assert.equal(r.advanceSourceCalls, 11, `${label}: 11 sourced glyphs`);
    assert.equal(ctx.calls.fillText.length, 11, `${label}: fillText still runs`);
    for (const cp of FROZEN_SUBSET_CODES) {
      assert.equal(metrics.advances[glyphSlotIndex(cp)], CONSOLAS_ADVANCE_48, `${label}: advance for ${String.fromCharCode(cp)}`);
    }
  }
  assert.ok(seen.length > 0 && seen.every((size) => size === ATLAS_FONT_SIZE), 'advanceFor is called with ATLAS_FONT_SIZE (48)');
});

test('M324 boot Arial-face mismatch quantified: 0/11 equal to canvas, and no ambient shaper/global is auto-used', async () => {
  const arialLikeTtf = ttfWithAdvances((ch) => (ch >= '0' && ch <= '9' ? ARIAL_DIGIT_UNITS : ARIAL_PUNCT_UNITS));
  const provider = await createFontShaperTextProvider({
    fontBytes: arialLikeTtf,
    fontShaperWasmBytes: readFontShaperWasm(),
    fontSizePx: 24,
  });
  const refCtx = makeRecordingCtx();
  const refMetrics = createMetrics();
  bakeGlyphsIntoAtlas(refCtx, refMetrics, FROZEN_SUBSET_CODES);

  const srcMetrics = createMetrics(provider);
  const srcCtx = makeRecordingCtx(() => { throw new Error('source covers every glyph'); });
  bakeGlyphsIntoAtlas(srcCtx, srcMetrics, FROZEN_SUBSET_CODES);
  let exact = 0;
  let maxAbs = 0;
  for (const ch of FROZEN_SUBSET_CHARS) {
    const slot = glyphSlotIndex(ch.codePointAt(0));
    const got = srcMetrics.advances[slot];
    const want = refMetrics.advances[slot];
    const expected = ch >= '0' && ch <= '9' ? 26.6953125 : 13.3359375;
    assert.equal(got, expected, `Arial-like face advance for ${ch}`);
    if (got === want) exact += 1;
    maxAbs = Math.max(maxAbs, Math.abs(got - want));
  }
  assert.equal(exact, 0, 'the boot Arial face matches 0 of the 11 frozen glyph advances');
  assert.equal(maxAbs, 13.0546875, 'max abs mismatch across the frozen subset is 13.05px (49.5% of the atlas advance)');
  assert.ok(maxAbs / CONSOLAS_ADVANCE_48 > 0.49 && maxAbs / CONSOLAS_ADVANCE_48 < 0.50);

  // Teeth: an ambient text provider must never be picked up implicitly; only an explicit
  // metrics.advanceSource bypasses measureText.
  const prevProvider = globalThis.__mountIRTextProvider;
  globalThis.__mountIRTextProvider = provider;
  try {
    const ctx = makeRecordingCtx();
    const metrics = createMetrics();
    const r = bakeGlyphsIntoAtlas(ctx, metrics, FROZEN_SUBSET_CODES);
    assert.equal(r.measureTextCalls, 11, 'ambient provider is ignored: default still measures every glyph');
    assert.equal(r.advanceSourceCalls, 0);
    assert.equal(metrics.advances[glyphSlotIndex(0x30)], CONSOLAS_ADVANCE_48, 'advances remain the canvas-measured values');
  } finally {
    if (prevProvider === undefined) delete globalThis.__mountIRTextProvider;
    else globalThis.__mountIRTextProvider = prevProvider;
  }
});

test('M324 malformed/throwing source values fall back per glyph to measureText and normalize -0', () => {
  const values = {
    A: CONSOLAS_ADVANCE_48,
    B: NaN,
    C: Infinity,
    D: -0,
    E: -1,
    F: '26.39',
    G: null,
    H: undefined,
    I: Symbol('advance'),
    J: 0,
  };
  const source = (cp) => {
    const ch = String.fromCharCode(cp);
    if (ch === 'K') throw new Error('source threw for K');
    return values[ch];
  };
  const codes = [...'ABCDEFGHIJK'].map((c) => c.codePointAt(0));
  const ctx = makeRecordingCtx(() => 7.5);
  const metrics = createMetrics(source);
  const seg = emptyGlyphAtlasBuildSegments();
  const r = bakeGlyphsIntoAtlas(ctx, metrics, codes, seg);
  // Sourced: A, D (-0 -> +0), J (0). Fallback: B C E F G H I K.
  assert.equal(r.advanceSourceCalls, 3);
  assert.equal(r.measureTextCalls, 8);
  assert.equal(ctx.calls.measureText.length, 8);
  assert.equal(ctx.calls.fillText.length, 11, 'every glyph is still filled exactly once');
  assert.equal(metrics.measureTextCallsAtBuild, 8);
  assert.equal(metrics.advanceSourceCallsAtBuild, 3);
  assert.equal(seg.glyphCount, 11);
  assert.ok(seg.measureTextMs >= 0 && seg.fillTextMs >= 0 && Number.isFinite(seg.bakeMs));
  const adv = (ch) => metrics.advances[glyphSlotIndex(ch.codePointAt(0))];
  assert.equal(adv('A'), CONSOLAS_ADVANCE_48);
  assert.equal(adv('D'), 0);
  assert.equal(Object.is(adv('D'), 0), true, '-0 must be normalized to +0');
  assert.equal(adv('J'), 0);
  for (const ch of 'BCEFGHIK') assert.equal(adv(ch), 7.5, `fallback ${ch} uses canvas width`);
  // Duplicate code points in one batch still resolve/fill once.
  const ctx2 = makeRecordingCtx(() => 7.5);
  const m2 = createMetrics(source);
  const r2 = bakeGlyphsIntoAtlas(ctx2, m2, [0x41, 0x41, 0x42, 0x42]);
  assert.equal(r2.advanceSourceCalls, 1);
  assert.equal(r2.measureTextCalls, 1);
  assert.equal(ctx2.calls.fillText.length, 2);
});

test('M324 source edge shapes: throwing getter, sparse Map, and no-source fallback', () => {
  const throwingGetter = { get advanceFor() { throw new Error('getter boom'); } };
  const ctx = makeRecordingCtx();
  const m = createMetrics(throwingGetter);
  const r = bakeGlyphsIntoAtlas(ctx, m, FROZEN_SUBSET_CODES);
  assert.equal(r.measureTextCalls, 11, 'throwing source getter falls back to canvas for every glyph');
  assert.equal(r.advanceSourceCalls, 0);
  assert.equal(ctx.calls.fillText.length, 11);

  // Sparse Map: only '.' is sourced, the rest measure.
  const sparse = new Map([[0x2e, CONSOLAS_ADVANCE_48]]);
  const ctx2 = makeRecordingCtx(() => 9);
  const m2 = createMetrics(sparse);
  const r2 = bakeGlyphsIntoAtlas(ctx2, m2, FROZEN_SUBSET_CODES);
  assert.equal(r2.advanceSourceCalls, 1);
  assert.equal(r2.measureTextCalls, 10);
  assert.equal(m2.advances[glyphSlotIndex(0x2e)], CONSOLAS_ADVANCE_48);
  assert.equal(m2.advances[glyphSlotIndex(0x2f)], 9);

  // Non-callable / plain data source is ignored safely.
  const ctx3 = makeRecordingCtx(() => 4);
  const m3 = createMetrics({ advanceFor: 42 });
  const r3 = bakeGlyphsIntoAtlas(ctx3, m3, [0x41, 0x42]);
  assert.equal(r3.measureTextCalls, 2);
  assert.equal(r3.advanceSourceCalls, 0);

  // A throwing metrics.advanceSource getter is treated as no source (fail-safe).
  const ctxGetter = makeRecordingCtx(() => 6);
  const mGetter = createMetrics();
  Object.defineProperty(mGetter, 'advanceSource', { configurable: true, get() { throw new Error('metrics getter boom'); } });
  const rGetter = bakeGlyphsIntoAtlas(ctxGetter, mGetter, [0x41]);
  assert.equal(rGetter.measureTextCalls, 1);
  assert.equal(rGetter.advanceSourceCalls, 0);
  assert.equal(mGetter.advances[glyphSlotIndex(0x41)], 6);

  // Metrics table without the optional bakedSlots field (pre-M262 shape) plus a source:
  // each batch still sources advances with zero measureText and never throws.
  const bareCtx = makeRecordingCtx(() => { throw new Error('bare metrics source must cover A'); });
  const bareMetrics = { advances: new Float64Array(ATLAS_GLYPH_COUNT), advanceSource: new Map([[0x41, CONSOLAS_ADVANCE_48]]) };
  const rb1 = bakeGlyphsIntoAtlas(bareCtx, bareMetrics, [0x41]);
  const rb2 = bakeGlyphsIntoAtlas(bareCtx, bareMetrics, [0x41]);
  assert.equal(rb1.measureTextCalls, 0);
  assert.equal(rb2.measureTextCalls, 0);
  assert.equal(bareMetrics.advanceSourceCallsAtBuild, 2, 'no bakedSlots table: a rebake re-sources without measureText');
  assert.equal(bareMetrics.advances[glyphSlotIndex(0x41)], CONSOLAS_ADVANCE_48);
  assert.equal(bareCtx.calls.fillText.length, 2);

  // Null / undefined source at bake time.
  for (const src of [null, undefined]) {
    const c = makeRecordingCtx(() => 5);
    const mm = createMetrics();
    mm.advanceSource = src;
    const rr = bakeGlyphsIntoAtlas(c, mm, [0x41]);
    assert.equal(rr.measureTextCalls, 1);
    assert.equal(rr.advanceSourceCalls, 0);
    assert.equal(mm.advances[glyphSlotIndex(0x41)], 5);
  }
});

test('M324 source persists across lazy bakes, is deduped per glyph, and returns fresh arrays without mutating the source', () => {
  const table = new Map(FROZEN_SUBSET_CODES.map((cp) => [cp, CONSOLAS_ADVANCE_48]));
  table.set(0x5a, CONSOLAS_ADVANCE_48);
  const entriesBefore = JSON.stringify([...table.entries()]);
  let reads = 0;
  const spy = {
    getAdvance(cp) {
      reads += 1;
      return table.get(cp);
    },
  };
  const ctx = makeRecordingCtx(() => 11);
  const metrics = createMetrics(spy);
  const seg = emptyGlyphAtlasBuildSegments();
  const first = bakeGlyphsIntoAtlas(ctx, metrics, FROZEN_SUBSET_CODES, seg);
  assert.equal(first.measureTextCalls, 0);
  assert.equal(reads, 11);
  // Re-bake already-baked slots: no source reads, no measureText, fresh empty array.
  const again = bakeGlyphsIntoAtlas(ctx, metrics, FROZEN_SUBSET_CODES);
  assert.equal(reads, 11, 'already-baked slots are not re-sourced');
  assert.equal(again.measureTextCalls, 0);
  assert.equal(again.advanceSourceCalls, 0);
  assert.deepEqual(again.bakedSlots, []);
  // Lazy new glyph ('Z') uses the same source with zero measureText.
  const lazy = bakeGlyphsIntoAtlas(ctx, metrics, [0x5a, 0x5a]);
  assert.equal(reads, 12);
  assert.equal(lazy.measureTextCalls, 0);
  assert.equal(lazy.advanceSourceCalls, 1);
  assert.deepEqual(lazy.bakedSlots, [glyphSlotIndex(0x5a)]);
  assert.equal(metrics.advanceSourceCallsAtBuild, 12);
  assert.equal(metrics.measureTextCallsAtBuild, 0);
  // Return arrays are fresh copies: mutating a result cannot corrupt the metrics table.
  assert.notEqual(lazy.bakedSlots, again.bakedSlots);
  lazy.bakedSlots.push(-999);
  assert.equal(metrics.bakedSlots[glyphSlotIndex(0x5a)], 1);
  assert.deepEqual(metrics.bakedSlots.filter((v) => v === 1).length, 12);
  assert.equal(JSON.stringify([...table.entries()]), entriesBefore, 'source table is never mutated');
  // Dropping the source falls back to measureText for later glyphs (no stale source retained).
  delete metrics.advanceSource;
  const afterDrop = bakeGlyphsIntoAtlas(ctx, metrics, [0x59]);
  assert.equal(afterDrop.measureTextCalls, 1, 'removed advanceSource falls back to canvas for new glyph');
  assert.equal(afterDrop.advanceSourceCalls, 0);
  assert.equal(metrics.advances[glyphSlotIndex(0x59)], 11);
});

test('M324 M318 multi-page compatibility: buildGlyphAtlas + native pages + lazy bake identical with and without source', () => {
  const bundle = normalizeBundle(createFullSceneBundle());
  const instances = fullSceneInstances();
  const used = [...collectUsedGlyphCodePoints(bundle, instances)];
  assert.equal(used.length, 11, 'frozen full-scene subset is the 11 digits/punctuation glyphs');
  const nativePlan = resolveNativeGlyphPlan({ fontSizes: [...collectTextFontSizes(createFullSceneBundle())], dpr: 2 });
  assert.equal(nativePlan.ok, true);
  assert.equal(nativePlan.maxPageIndex, 4);

  const sourceMap = new Map();
  for (let cp = 0x20; cp <= 0x7e; cp += 1) sourceMap.set(cp, CONSOLAS_ADVANCE_48);

  const built = withFakeDocument(2, (ctxs) => {
    const def = buildGlyphAtlas(used, { nativePlan });
    const defCtx = ctxs[ctxs.length - 1];
    const src = buildGlyphAtlas(used, { nativePlan, advanceSource: sourceMap });
    const srcCtx = ctxs[ctxs.length - 1];
    return { def, defCtx, src, srcCtx };
  });
  const { def, defCtx, src, srcCtx } = built;

  assert.equal(src.metrics.advanceSource, sourceMap, 'explicit source is kept on metrics for lazy bakes');
  assert.equal(def.metrics.advanceSource, undefined, 'default metrics shape unchanged');
  assert.equal(def.metrics.advanceSourceCallsAtBuild, undefined);
  assert.equal(def.measureTextCalls, 11);
  assert.equal(src.measureTextCalls, 0);
  assert.equal(defCtx.calls.measureText.length, 11);
  assert.equal(srcCtx.calls.measureText.length, 0);
  assert.equal(src.metrics.atlasRows, def.metrics.atlasRows, 'native page canvas sizing unchanged');
  assert.equal(src.metrics.atlasHeight, def.metrics.atlasHeight);
  assert.equal(src.canvas.height, def.canvas.height);
  assert.ok(bitsOf(src.metrics.advances).equals(bitsOf(def.metrics.advances)), 'base-page advances bit-identical');
  assert.deepEqual(srcCtx.calls.fillText, defCtx.calls.fillText, 'base-page fillText identical');
  assert.deepEqual(srcCtx.state, defCtx.state);
  assert.equal(src.segments.glyphCount, 11);
  assert.equal(src.metrics.nativeDpr, 2);
  assert.equal(src.metrics.precomputedNativePlan, nativePlan);

  // Native pages: same 4-page x 11-glyph fillText sequence, zero extra measureText.
  const defBaseFills = defCtx.calls.fillText.length;
  const srcBaseFills = srcCtx.calls.fillText.length;
  const defPlan = ensureNativeGlyphPages(def.metrics, { bundle, instancesData: instances });
  const srcPlan = ensureNativeGlyphPages(src.metrics, { bundle, instancesData: instances });
  assert.equal(defPlan, srcPlan);
  assert.equal(defCtx.calls.measureText.length, 11, 'native pages never measure');
  assert.equal(srcCtx.calls.measureText.length, 0);
  const defNative = defCtx.calls.fillText.slice(defBaseFills);
  const srcNative = srcCtx.calls.fillText.slice(srcBaseFills);
  assert.equal(defNative.length, 4 * 11);
  assert.deepEqual(srcNative, defNative, 'native page fillText sequence identical');
  assert.deepEqual(srcCtx.state, defCtx.state);
  assert.ok(bitsOf(src.metrics.advances).equals(bitsOf(def.metrics.advances)), 'native pages do not change advances');

  // Lazy 'Z' bake: source path 0 measureText, both bake base + 4 native cells identically.
  const defFillsBefore = defCtx.calls.fillText.length;
  const srcFillsBefore = srcCtx.calls.fillText.length;
  const defLazy = bakeGlyphsIntoAtlas(defCtx, def.metrics, [0x5a]);
  const srcLazy = bakeGlyphsIntoAtlas(srcCtx, src.metrics, [0x5a]);
  assert.equal(defLazy.measureTextCalls, 1);
  assert.equal(srcLazy.measureTextCalls, 0);
  assert.equal(srcLazy.advanceSourceCalls, 1);
  assert.equal(defLazy.pageCells.length, 4);
  assert.deepEqual(srcLazy.pageCells, defLazy.pageCells, 'lazy pageCells identical');
  assert.deepEqual(srcLazy.bakedSlots, defLazy.bakedSlots);
  assert.deepEqual(srcCtx.calls.fillText.slice(srcFillsBefore), defCtx.calls.fillText.slice(defFillsBefore), 'lazy base+native fillText identical');
  assert.equal(srcLazy.pageCells.includes(0x5a - 0x20), false, 'pageCells are page-addressed only');
  assert.equal(src.metrics.advances[glyphSlotIndex(0x5a)], def.metrics.advances[glyphSlotIndex(0x5a)]);
});

test('M324 source teeth: opt-in field, single measureText call site, LF/pure ESM, and no ambient provider reads', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../../prototypes/mountir/text-atlas.mjs', import.meta.url), 'utf8');
  assert.equal(src.includes('\r'), false, 'text-atlas.mjs must stay LF');
  assert.doesNotMatch(src, /from\s+['"]node:/, 'text-atlas.mjs must stay browser-safe (no node: imports)');
  assert.equal((src.match(/ctx\.measureText\s*\(/g) || []).length, 1, 'exactly one ctx.measureText call site remains');
  assert.equal((src.match(/configureAtlasContext\s*\(/g) || []).length, 3, 'configureAtlasContext call count unchanged');
  assert.equal(/\.getImageData\s*\(/.test(src), false, 'no pixel readback introduced');
  assert.ok(src.includes('metrics.advanceSource'), 'advanceSource is read from the metrics table');
  assert.equal(/__mountIRTextProvider|globalThis\.__mountIR|window\.__mountIR/.test(src), false, 'no ambient provider/global lookup for advances');
  assert.equal(/from\s+['"][^'"]*(font-shaper|font-metrics-provider)/.test(src), false, 'text-atlas.mjs does not import a shaper module; the source is injected');
});

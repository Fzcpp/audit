// M463: atlas advanceSource wiring with face-match fallback.
// M324 established the opt-in metrics.advanceSource seam in text-atlas.mjs; this suite
// pins the M463 face-identity contract and the mountir boot wiring:
//  - a source may only bypass ctx.measureText when it declares/verifies the atlas face
//    fingerprint (bold 48px Consolas: unitsPerEm 2048, 95/95 ASCII advances 26.390625px);
//  - matching sources produce 0 measureText with advances/fillText sequences bit-identical
//    to the default canvas path (DPR1 base page and DPR2 native pages, initial + lazy);
//  - wrong-face, missing-fingerprint, malformed-identity and invalid-contract sources are
//    rejected fail-closed: every glyph falls back to canvas measureText and the canvas
//    widths (never the untrusted source values) are written;
//  - a verified source that fails for individual glyphs falls back per glyph with honest
//    measureTextCalls/advanceSourceCalls counters;
//  - mountir passes advanceSource only when the boot provider (or explicit
//    options.atlasAdvanceSource) is confirmed to match; no provider / synthetic provider /
//    Arial layout provider keep the pre-M463 default path byte-identical.
// Pure Node, fake DOM, no browser, no locks, no simulator.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  ATLAS_FACE_ASCII_ADVANCE_PX,
  ATLAS_FACE_IDENTITY,
  ATLAS_FACE_UNITS_PER_EM,
  ATLAS_FONT,
  ATLAS_FONT_SIZE,
  ATLAS_GLYPH_COUNT,
  bakeGlyphsIntoAtlas,
  buildGlyphAtlas,
  collectTextFontSizes,
  collectUsedGlyphCodePoints,
  createFallbackGlyphMetrics,
  emptyGlyphAtlasBuildSegments,
  ensureNativeGlyphPages,
  glyphSlotIndex,
  inspectAtlasFaceAdvanceSource,
  matchesAtlasFaceIdentity,
  resolveNativeGlyphPlan,
} from '../../prototypes/mountir/text-atlas.mjs';
import {
  createFontShaperTextProvider,
  createSyntheticAdvanceTable,
} from '../../prototypes/mountir/font-metrics-provider.mjs';
import { loadFontShaper } from '../../src/font-shaper-rs/index.mjs';
import { buildCustomTtf } from '../font-shaper-rs/ttf-builder.mjs';
import { readFontShaperWasm } from './helpers.mjs';
import { normalizeBundle } from '../../prototypes/mountir/template-compiler.mjs';
import * as mountirMod from '../../prototypes/mountir/mountir.mjs';
import {
  createFullSceneBundle,
  createHudBundle,
  buildDeckShellInstances,
  buildDeckCardInstances,
  buildHudInstances,
} from '../../prototypes/mountir/presets.mjs';

const CONSOLAS_ADVANCE_48 = 26.390625;
const UNITS_PER_EM = 2048;
const CONSOLAS_UNITS = 1126;
const ARIAL_DIGIT_UNITS = 1139;
const ARIAL_PUNCT_UNITS = 569;
const FROZEN_SUBSET_CHARS = ['.', '/', '0', '1', '2', '3', '4', '5', '6', '8', ':'];
const FROZEN_SUBSET_CODES = FROZEN_SUBSET_CHARS.map((ch) => ch.codePointAt(0));

function fullSceneInstances() {
  return [...buildDeckShellInstances(), ...buildDeckCardInstances({ count: 22 }), ...buildHudInstances({ handCount: 5 })];
}

function buildAllAsciiTtf(unitsForChar, unitsPerEm = UNITS_PER_EM) {
  const charAdvances = {};
  for (let cp = 0x20; cp <= 0x7e; cp += 1) {
    const ch = String.fromCharCode(cp);
    charAdvances[ch] = unitsForChar(cp, ch);
  }
  return buildCustomTtf({ unitsPerEm, charAdvances });
}

const MATCHED_TTF = buildAllAsciiTtf(() => CONSOLAS_UNITS);
const ARIAL_LIKE_TTF = buildAllAsciiTtf((_cp, ch) => (ch >= '0' && ch <= '9' ? ARIAL_DIGIT_UNITS : ARIAL_PUNCT_UNITS));
// 550 units / 1000 upem at 48px = 26.4px: passes the advance parity never, fails both checks.
const WRONG_UPEM_TTF = buildAllAsciiTtf(() => 550, 1000);

let cachedWasm = null;
function fontShaperWasm() {
  if (!cachedWasm) cachedWasm = readFontShaperWasm();
  return cachedWasm;
}

async function providerFrom(ttfBytes, fontSizePx = 24) {
  return createFontShaperTextProvider({
    fontBytes: ttfBytes,
    fontShaperWasmBytes: fontShaperWasm(),
    fontSizePx,
  });
}

function bitsOf(f64) {
  return Buffer.from(f64.buffer, f64.byteOffset, f64.byteLength);
}

function createMetrics(advanceSource, faceIdentity) {
  const metrics = {
    advances: new Float64Array(ATLAS_GLYPH_COUNT),
    bakedSlots: new Uint8Array(ATLAS_GLYPH_COUNT),
    fontSize: ATLAS_FONT_SIZE,
    cellW: 32,
    cellH: 72,
    measureTextCallsAtBuild: 0,
    source: 'm463-recording-ctx',
  };
  if (advanceSource !== undefined) metrics.advanceSource = advanceSource;
  if (faceIdentity !== undefined) metrics.advanceSourceFaceIdentity = faceIdentity;
  return metrics;
}

// Fake DOM whose 2D contexts are prototype-method classes so mountir's
// installMeasureTextCounter() wrapper (CanvasRenderingContext2D.prototype.measureText)
// counts every real call, while each context records calls/state for parity assertions.
function installFakeDom({ dpr = 1, widthFor = () => CONSOLAS_ADVANCE_48 } = {}) {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    CanvasRenderingContext2D: globalThis.CanvasRenderingContext2D,
    probe: globalThis.__mountIRMeasureTextProbe,
  };
  const contexts = [];
  class FakeCanvasRenderingContext2D {
    constructor() {
      this.calls = { measureText: [], fillText: [] };
      this.state = { fontSets: 0, fillStyleSets: 0, baselineSets: 0, alignSets: 0 };
      this._font = '';
      this._fillStyle = '';
      this._textBaseline = '';
      this._textAlign = '';
      contexts.push(this);
    }
    get font() { return this._font; }
    set font(v) { this.state.fontSets += 1; this._font = v; }
    get fillStyle() { return this._fillStyle; }
    set fillStyle(v) { this.state.fillStyleSets += 1; this._fillStyle = v; }
    get textBaseline() { return this._textBaseline; }
    set textBaseline(v) { this.state.baselineSets += 1; this._textBaseline = v; }
    get textAlign() { return this._textAlign; }
    set textAlign(v) { this.state.alignSets += 1; this._textAlign = v; }
    clearRect() {}
    measureText(ch) {
      this.calls.measureText.push(ch);
      return { width: widthFor(ch) };
    }
    fillText(ch, x, y) {
      this.calls.fillText.push({
        ch,
        x,
        y,
        font: this._font,
        fillStyle: this._fillStyle,
        baseline: this._textBaseline,
        align: this._textAlign,
      });
    }
  }
  const makeCanvas = () => ({
    width: 0,
    height: 0,
    style: {},
    _ctx: null,
    getContext(kind) {
      if (kind !== '2d') return null;
      if (!this._ctx) this._ctx = new FakeCanvasRenderingContext2D();
      return this._ctx;
    },
  });
  globalThis.CanvasRenderingContext2D = FakeCanvasRenderingContext2D;
  globalThis.window = globalThis;
  globalThis.window.devicePixelRatio = dpr;
  globalThis.document = {
    createElement(tag) { return tag === 'canvas' ? makeCanvas() : {}; },
    getElementById() { return null; },
    body: { appendChild() {} },
  };
  delete globalThis.__mountIRMeasureTextProbe;
  const restore = () => {
    if (prev.window === undefined) delete globalThis.window; else globalThis.window = prev.window;
    if (prev.document === undefined) delete globalThis.document; else globalThis.document = prev.document;
    if (prev.CanvasRenderingContext2D === undefined) delete globalThis.CanvasRenderingContext2D;
    else globalThis.CanvasRenderingContext2D = prev.CanvasRenderingContext2D;
    if (prev.probe === undefined) delete globalThis.__mountIRMeasureTextProbe;
    else globalThis.__mountIRMeasureTextProbe = prev.probe;
  };
  return { restore, contexts, makeCanvas };
}

function createPage(dom, options = {}) {
  return mountirMod.createMountIRPageApi({
    kernelMode: 'prototype',
    headless: true,
    canvas: dom.makeCanvas(),
    ...options,
  });
}

function mountFullSceneWith(page, dom) {
  const res = page.mountIR(createFullSceneBundle(), fullSceneInstances());
  const atlasCtx = page.glyphAtlasState.ctx;
  return {
    page,
    res,
    kp: res.info.kernelPathEvidence,
    timing: res.info.mountTiming,
    metrics: page.glyphAtlasState.metrics,
    atlasCtx,
    probeCount: page.measureTextProbe ? page.measureTextProbe.count : null,
    fillText: atlasCtx.calls.fillText.slice(),
    state: { ...atlasCtx.state },
    advances: Float64Array.from(page.glyphAtlasState.metrics.advances),
  };
}

function mountHudWith(page) {
  const res = page.mountIR(createHudBundle(), buildHudInstances({ handCount: 5 }));
  const atlasCtx = page.glyphAtlasState.ctx;
  return {
    res,
    kp: res.info.kernelPathEvidence,
    atlasCtx,
    probeCount: page.measureTextProbe ? page.measureTextProbe.count : null,
    fillText: atlasCtx.calls.fillText.slice(),
  };
}

test('M463 atlas face identity contract: exact fingerprint fields and matchesAtlasFaceIdentity teeth', () => {
  assert.equal(ATLAS_FACE_ASCII_ADVANCE_PX, CONSOLAS_ADVANCE_48);
  assert.equal(ATLAS_FACE_ASCII_ADVANCE_PX, (ATLAS_FONT_SIZE * 1126) / 2048, '1126/2048 em at 48px');
  assert.equal(ATLAS_FACE_UNITS_PER_EM, 2048);
  assert.equal(Object.isFrozen(ATLAS_FACE_IDENTITY), true, 'identity contract is immutable');
  assert.deepEqual({ ...ATLAS_FACE_IDENTITY }, {
    atlasFont: ATLAS_FONT,
    fontSizePx: ATLAS_FONT_SIZE,
    unitsPerEm: 2048,
    asciiAdvancePx: CONSOLAS_ADVANCE_48,
    asciiGlyphCount: ATLAS_GLYPH_COUNT,
    asciiFirstCode: 0x20,
    asciiLastCode: 0x7e,
    verified: true,
  });
  assert.equal(matchesAtlasFaceIdentity(ATLAS_FACE_IDENTITY), true);
  assert.equal(matchesAtlasFaceIdentity({ ...ATLAS_FACE_IDENTITY }), true, 'structurally equal copy matches');

  const mutations = {
    wrongUnitsPerEm: { ...ATLAS_FACE_IDENTITY, unitsPerEm: 1000 },
    wrongAdvance: { ...ATLAS_FACE_IDENTITY, asciiAdvancePx: 26.6953125 },
    wrongFont: { ...ATLAS_FACE_IDENTITY, atlasFont: 'bold 48px Arial, sans-serif' },
    wrongFontSize: { ...ATLAS_FACE_IDENTITY, fontSizePx: 24 },
    wrongGlyphCount: { ...ATLAS_FACE_IDENTITY, asciiGlyphCount: 94 },
    wrongFirstCode: { ...ATLAS_FACE_IDENTITY, asciiFirstCode: 0x21 },
    wrongLastCode: { ...ATLAS_FACE_IDENTITY, asciiLastCode: 0x7f },
    unverified: { ...ATLAS_FACE_IDENTITY, verified: false },
    truthyVerified: { ...ATLAS_FACE_IDENTITY, verified: 'true' },
    missingVerified: Object.fromEntries(Object.entries(ATLAS_FACE_IDENTITY).filter(([k]) => k !== 'verified')),
    nullIdentity: null,
    undefinedIdentity: undefined,
    stringIdentity: 'Consolas',
  };
  for (const [label, identity] of Object.entries(mutations)) {
    assert.equal(matchesAtlasFaceIdentity(identity), false, `${label} must not match`);
  }
  const throwingIdentity = {};
  Object.defineProperty(throwingIdentity, 'atlasFont', { get() { throw new Error('getter boom'); } });
  assert.equal(matchesAtlasFaceIdentity(throwingIdentity), false, 'throwing identity getter is a mismatch, never a throw');
});

test('M463 inspectAtlasFaceAdvanceSource: matched provider/48px-shaper pass; wrong face, wrong upem and missing fingerprints are rejected', async () => {
  const matchedProvider = await providerFrom(MATCHED_TTF, 24);
  const providerResult = inspectAtlasFaceAdvanceSource(matchedProvider);
  assert.equal(providerResult.matched, true);
  assert.equal(providerResult.reason, 'matched');
  assert.equal(providerResult.identity, ATLAS_FACE_IDENTITY);
  assert.equal(providerResult.face.unitsPerEm, 2048);
  assert.equal(providerResult.face.fontSizePx, 48);
  assert.equal(providerResult.source.kind, 'atlas-face-verified-advance-source');
  assert.equal(providerResult.source.sourceKind, 'font-shaper-rs');
  assert.equal(providerResult.source.atlasFaceIdentity, ATLAS_FACE_IDENTITY);
  for (let cp = 0x20; cp <= 0x7e; cp += 1) {
    assert.equal(providerResult.source.advanceFor(cp, 48), CONSOLAS_ADVANCE_48, `matched wrapper advance for U+${cp.toString(16)}`);
  }
  assert.equal(providerResult.source.advanceFor(0x30, 24), undefined, 'wrapper only serves the 48px atlas size');
  assert.equal(providerResult.source.getAdvance(0x30), CONSOLAS_ADVANCE_48);
  assert.equal(providerResult.source.advanceFor(0x4e2d, 48), undefined, 'outside the ASCII atlas charset');

  const shaper48 = await loadFontShaper(fontShaperWasm());
  shaper48.openFont(MATCHED_TTF, { faceIndex: 0, fontSizePx: 48 });
  const shaper48Result = inspectAtlasFaceAdvanceSource(shaper48);
  assert.equal(shaper48Result.matched, true, 'direct 48px FontShaper getAdvance path matches');
  assert.equal(shaper48Result.source.sourceKind, 'FontShaper');

  const shaper24 = await loadFontShaper(fontShaperWasm());
  shaper24.openFont(MATCHED_TTF, { faceIndex: 0, fontSizePx: 24 });
  assert.equal(inspectAtlasFaceAdvanceSource(shaper24).matched, true, '24px shaper scales 13.1953125 -> 26.390625 exactly');

  const arialLikeProvider = await providerFrom(ARIAL_LIKE_TTF, 24);
  const arialResult = inspectAtlasFaceAdvanceSource(arialLikeProvider);
  assert.equal(arialResult.matched, false);
  assert.equal(arialResult.reason, 'ascii-advance-fingerprint-mismatch');
  assert.equal(arialResult.source, null, 'rejected candidates never yield a source');

  const wrongUpemProvider = await providerFrom(WRONG_UPEM_TTF, 24);
  const wrongUpemResult = inspectAtlasFaceAdvanceSource(wrongUpemProvider);
  assert.equal(wrongUpemResult.matched, false);
  assert.equal(wrongUpemResult.reason, 'units-per-em-mismatch');

  // Missing fingerprint: no face metadata block at all (synthetic provider, raw function,
  // Map, plain advanceFor object).
  const synthetic = createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 26.390625, colonAdvance: 26.390625, defaultAdvance: 26.390625 });
  for (const [label, candidate] of [
    ['synthetic-provider', synthetic],
    ['plain-advanceFor', { advanceFor: (_cp, size) => (size === 48 ? CONSOLAS_ADVANCE_48 : undefined) }],
    ['function-source', () => CONSOLAS_ADVANCE_48],
    ['map-source', new Map([[0x30, CONSOLAS_ADVANCE_48]])],
    ['meta-without-unitsPerEm', { meta: { fontSizePx: 24 }, advanceFor: () => CONSOLAS_ADVANCE_48 }],
  ]) {
    const result = inspectAtlasFaceAdvanceSource(candidate);
    assert.equal(result.matched, false, `${label} must be rejected`);
    assert.equal(result.reason, 'missing-face-identity', `${label} reason`);
    assert.equal(result.source, null);
  }
  assert.equal(inspectAtlasFaceAdvanceSource(null).reason, 'missing-source');
  assert.equal(inspectAtlasFaceAdvanceSource(undefined).reason, 'missing-source');
  assert.equal(inspectAtlasFaceAdvanceSource(42).reason, 'unsupported-source');
  assert.equal(inspectAtlasFaceAdvanceSource({ meta: { unitsPerEm: 2048, fontSizePx: 24 } }).reason, 'unsupported-source');
  assert.equal(
    inspectAtlasFaceAdvanceSource({ face: { unitsPerEm: 2048 }, getAdvance: () => CONSOLAS_ADVANCE_48 }).reason,
    'missing-face-font-size',
    'getAdvance scaling needs the source face font size',
  );

  // Coverage gate: a matching advance fingerprint with an uncovered ASCII glyph is rejected.
  const uncovered = {
    meta: { unitsPerEm: 2048, fontSizePx: 24, fontHash: 1 },
    advanceFor: () => CONSOLAS_ADVANCE_48,
    hasGlyph: (cp) => cp !== 0x33,
  };
  const uncoveredResult = inspectAtlasFaceAdvanceSource(uncovered);
  assert.equal(uncoveredResult.matched, false);
  assert.equal(uncoveredResult.reason, 'ascii-coverage-mismatch');

  // Throwing accessors fail closed.
  const throwing = {
    meta: { unitsPerEm: 2048, fontSizePx: 24 },
    get advanceFor() { throw new Error('boom'); },
  };
  assert.equal(inspectAtlasFaceAdvanceSource(throwing).matched, false);
});

test('M463 text-atlas matched verified source: 0 measureText, bit-identical advances/fillText vs default across DPR1 + DPR2 native pages + lazy bake', async () => {
  const matchedProvider = await providerFrom(MATCHED_TTF, 24);
  const verified = inspectAtlasFaceAdvanceSource(matchedProvider).source;
  const rawBundle = createFullSceneBundle();
  const bundle = normalizeBundle(rawBundle);
  const instances = fullSceneInstances();
  const used = [...collectUsedGlyphCodePoints(bundle, instances)].sort((a, b) => a - b);
  assert.equal(used.length, 11);

  for (const dpr of [1, 2]) {
    const nativePlan = resolveNativeGlyphPlan({ fontSizes: [...collectTextFontSizes(rawBundle)], dpr });
    const built = (() => {
      const prevWindow = globalThis.window;
      const prevDocument = globalThis.document;
      const makeCanvas = () => ({
        width: 0, height: 0, style: {}, _ctx: null,
        getContext(kind) {
          if (kind !== '2d') return null;
          if (!this._ctx) {
            this._ctx = {
              font: '', fillStyle: '', textBaseline: '', textAlign: '',
              calls: { measureText: [], fillText: [] },
              state: { fontSets: 0, fillStyleSets: 0, baselineSets: 0, alignSets: 0 },
              clearRect() {},
              measureText(ch) { this.calls.measureText.push(ch); return { width: CONSOLAS_ADVANCE_48 }; },
              fillText(ch, x, y) { this.calls.fillText.push({ ch, x, y, font: this.font, fillStyle: this.fillStyle, baseline: this.textBaseline, align: this.textAlign }); },
            };
          }
          return this._ctx;
        },
      });
      globalThis.window = globalThis;
      globalThis.window.devicePixelRatio = dpr;
      globalThis.document = { createElement(tag) { return tag === 'canvas' ? makeCanvas() : {}; }, getElementById() { return null; }, body: { appendChild() {} } };
      try {
        const def = buildGlyphAtlas(used, { nativePlan });
        const defCtx = def.ctx;
        const defNativeFills = defCtx.calls.fillText.length;
        ensureNativeGlyphPages(def.metrics, { bundle, instancesData: instances });
        const defNative = defCtx.calls.fillText.slice(defNativeFills);
        const defLazy = bakeGlyphsIntoAtlas(defCtx, def.metrics, [0x5a]);
        const defLazyFills = defCtx.calls.fillText.slice(defNativeFills + defNative.length);

        const src = buildGlyphAtlas(used, { nativePlan, advanceSource: verified, advanceSourceFaceIdentity: ATLAS_FACE_IDENTITY });
        const srcCtx = src.ctx;
        const srcInitialAdvanceSourceCalls = src.metrics.advanceSourceCallsAtBuild;
        const srcInitialMeasureTextCalls = src.metrics.measureTextCallsAtBuild;
        const srcNativeFills = srcCtx.calls.fillText.length;
        ensureNativeGlyphPages(src.metrics, { bundle, instancesData: instances });
        const srcNative = srcCtx.calls.fillText.slice(srcNativeFills);
        const srcLazy = bakeGlyphsIntoAtlas(srcCtx, src.metrics, [0x5a]);
        const srcLazyFills = srcCtx.calls.fillText.slice(srcNativeFills + srcNative.length);
        return {
          def, defCtx, defNative, defLazy, defLazyFills, src, srcCtx, srcNative, srcLazy, srcLazyFills,
          srcInitialAdvanceSourceCalls, srcInitialMeasureTextCalls,
        };
      } finally {
        if (prevWindow === undefined) delete globalThis.window; else globalThis.window = prevWindow;
        if (prevDocument === undefined) delete globalThis.document; else globalThis.document = prevDocument;
      }
    })();

    assert.equal(built.def.measureTextCalls, 11, `DPR${dpr}: default base bake measures every glyph`);
    assert.equal(built.src.measureTextCalls, 0, `DPR${dpr}: matched source measures nothing`);
    assert.equal(built.srcCtx.calls.measureText.length, 0, `DPR${dpr}: ctx.measureText never called`);
    assert.equal(built.srcInitialAdvanceSourceCalls, 11);
    assert.equal(built.srcInitialMeasureTextCalls, 0);
    assert.equal(built.src.metrics.advanceSourceFaceStatus, 'matched');
    assert.equal(built.src.metrics.advanceSourceFaceRejectReason, null);
    assert.equal(built.def.metrics.advanceSource, undefined, `DPR${dpr}: default metrics keep pre-M324 shape`);
    assert.equal(built.def.metrics.advanceSourceFaceStatus, undefined);
    assert.equal(built.def.metrics.advanceSourceCallsAtBuild, undefined);
    assert.equal(built.src.metrics.atlasHeight, built.def.metrics.atlasHeight);
    assert.equal(built.src.canvas.height, built.def.canvas.height);
    assert.ok(bitsOf(built.src.metrics.advances).equals(bitsOf(built.def.metrics.advances)), `DPR${dpr}: advances bit-identical`);
    assert.deepEqual(built.srcCtx.calls.fillText, built.defCtx.calls.fillText, `DPR${dpr}: base fillText identical`);
    assert.deepEqual(built.srcCtx.state, built.defCtx.state, `DPR${dpr}: ctx state counts identical`);
    assert.deepEqual(built.srcNative, built.defNative, `DPR${dpr}: native page fillText identical`);
    assert.equal(built.defNative.length, dpr === 2 ? 4 * 11 : 0, `DPR${dpr}: native page fillText count`);
    assert.equal(built.srcLazy.measureTextCalls, 0, `DPR${dpr}: lazy glyph never measures`);
    assert.equal(built.defLazy.measureTextCalls, 1, `DPR${dpr}: default lazy glyph measures once`);
    assert.equal(built.srcLazy.advanceSourceCalls, 1);
    assert.equal(built.src.metrics.advanceSourceCallsAtBuild, 12);
    assert.deepEqual(built.srcLazy.bakedSlots, built.defLazy.bakedSlots);
    assert.deepEqual(built.srcLazy.pageCells, built.defLazy.pageCells);
    assert.deepEqual(built.srcLazyFills, built.defLazyFills, `DPR${dpr}: lazy fillText identical`);
    assert.ok(bitsOf(built.src.metrics.advances).equals(bitsOf(built.def.metrics.advances)), `DPR${dpr}: lazy advances bit-identical`);
  }
});

test('M463 text-atlas fail-closed: wrong/missing/malformed face identity rejects the whole source and writes canvas widths', () => {
  const wrongValueSource = (cp) => (cp === 0x33 ? 99 : 26.390625);
  const canvasWidth = 15;

  function bakeArm(metrics, widthFor = () => canvasWidth) {
    const calls = { measureText: [], fillText: [] };
    const ctx = {
      font: '', fillStyle: '', textBaseline: '', textAlign: '',
      clearRect() {},
      measureText(ch) { calls.measureText.push(ch); return { width: widthFor(ch) }; },
      fillText(ch, x, y) { calls.fillText.push({ ch, x, y }); },
    };
    const seg = emptyGlyphAtlasBuildSegments();
    const r = bakeGlyphsIntoAtlas(ctx, metrics, FROZEN_SUBSET_CODES, seg);
    return { ctx, calls, r, seg };
  }

  // 1) Missing fingerprint under an explicit face contract: reject entire source.
  const metricsMissing = createMetrics(wrongValueSource, ATLAS_FACE_IDENTITY);
  const missing = bakeArm(metricsMissing);
  assert.equal(missing.r.measureTextCalls, 11);
  assert.equal(missing.r.advanceSourceCalls, 0);
  assert.equal(missing.calls.measureText.length, 11);
  assert.equal(missing.calls.fillText.length, 11, 'every glyph is still filled exactly once');
  assert.equal(metricsMissing.advanceSourceFaceStatus, 'rejected');
  assert.equal(metricsMissing.advanceSourceFaceRejectReason, 'missing-face-identity');
  for (const cp of FROZEN_SUBSET_CODES) {
    assert.equal(metricsMissing.advances[glyphSlotIndex(cp)], canvasWidth, `missing-identity glyph U+${cp.toString(16)} uses canvas width`);
  }

  // 2) Mismatched declared identity: reject entire source, never write source values.
  const mismatchedSource = { atlasFaceIdentity: { ...ATLAS_FACE_IDENTITY, unitsPerEm: 1000 }, advanceFor: () => 99 };
  const metricsMismatch = createMetrics(mismatchedSource, ATLAS_FACE_IDENTITY);
  const mismatch = bakeArm(metricsMismatch);
  assert.equal(mismatch.r.measureTextCalls, 11);
  assert.equal(mismatch.r.advanceSourceCalls, 0);
  assert.equal(metricsMismatch.advanceSourceFaceStatus, 'rejected');
  assert.equal(metricsMismatch.advanceSourceFaceRejectReason, 'face-identity-mismatch');
  for (const cp of FROZEN_SUBSET_CODES) {
    assert.equal(metricsMismatch.advances[glyphSlotIndex(cp)], canvasWidth);
  }

  // 3) Throwing identity getter: fail closed, not a throw.
  const throwingSource = { advanceFor: () => 99 };
  Object.defineProperty(throwingSource, 'atlasFaceIdentity', { get() { throw new Error('claim boom'); } });
  const metricsThrowing = createMetrics(throwingSource, ATLAS_FACE_IDENTITY);
  const throwing = bakeArm(metricsThrowing);
  assert.equal(throwing.r.measureTextCalls, 11);
  assert.equal(metricsThrowing.advanceSourceFaceStatus, 'rejected');
  assert.equal(metricsThrowing.advanceSourceFaceRejectReason, 'face-identity-mismatch');
  assert.equal(metricsThrowing.advances[glyphSlotIndex(0x30)], canvasWidth);

  // 4) Contract itself invalid: even a matching source is rejected.
  const matchedSource = { atlasFaceIdentity: ATLAS_FACE_IDENTITY, advanceFor: () => CONSOLAS_ADVANCE_48 };
  const metricsBadContract = createMetrics(matchedSource, { ...ATLAS_FACE_IDENTITY, verified: false });
  const badContract = bakeArm(metricsBadContract);
  assert.equal(badContract.r.measureTextCalls, 11);
  assert.equal(badContract.r.advanceSourceCalls, 0);
  assert.equal(metricsBadContract.advanceSourceFaceStatus, 'rejected');
  assert.equal(metricsBadContract.advanceSourceFaceRejectReason, 'face-contract-invalid');
  assert.equal(metricsBadContract.advances[glyphSlotIndex(0x30)], canvasWidth);

  // 5) Declared-identity source with a wrong numeric value for one glyph: per-glyph guard
  // falls back only for that glyph and never writes the wrong value.
  const mixedSource = {
    atlasFaceIdentity: ATLAS_FACE_IDENTITY,
    advanceFor: (cp) => {
      if (cp === 0x33) return 99.5; // '3' wrong value
      if (cp === 0x2e) return NaN; // '.' non-finite
      return CONSOLAS_ADVANCE_48;
    },
  };
  const metricsMixed = createMetrics(mixedSource, ATLAS_FACE_IDENTITY);
  const mixed = bakeArm(metricsMixed);
  assert.equal(mixed.r.measureTextCalls, 2, "'3' and '.' fall back to canvas measureText");
  assert.equal(mixed.r.advanceSourceCalls, 9, 'remaining 9 glyphs sourced');
  assert.deepEqual(mixed.calls.measureText, ['.', '3']);
  assert.equal(metricsMixed.measureTextCallsAtBuild, 2);
  assert.equal(metricsMixed.advanceSourceCallsAtBuild, 9);
  assert.equal(metricsMixed.advanceSourceFaceStatus, 'matched');
  assert.equal(metricsMixed.advances[glyphSlotIndex(0x33)], canvasWidth, "wrong '3' value is never written");
  assert.equal(metricsMixed.advances[glyphSlotIndex(0x2e)], canvasWidth, "NaN '.' falls back to canvas");
  for (const cp of FROZEN_SUBSET_CODES) {
    if (cp === 0x33 || cp === 0x2e) continue;
    assert.equal(metricsMixed.advances[glyphSlotIndex(cp)], CONSOLAS_ADVANCE_48);
  }
  assert.equal(mixed.calls.fillText.length, 11, 'every glyph is still filled exactly once');

  // 6) Legacy M324 direct injection (no identity claim, no contract) is unchanged.
  const legacyMetrics = createMetrics(() => 7.5);
  const legacy = bakeArm(legacyMetrics);
  assert.equal(legacy.r.measureTextCalls, 0);
  assert.equal(legacy.r.advanceSourceCalls, 11);
  assert.equal(legacyMetrics.advanceSourceFaceStatus, undefined);
  assert.equal(legacyMetrics.advanceSourceFaceRejectReason, undefined);
  assert.equal(legacyMetrics.advances[glyphSlotIndex(0x30)], 7.5);
});

test('M463 mountir boot wiring: no provider, synthetic provider and Arial-face provider keep the default canvas path byte-identical', async () => {
  const arialProvider = await providerFrom(ARIAL_LIKE_TTF, 24);
  const syntheticProvider = createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 26.390625, colonAdvance: 26.390625, defaultAdvance: 26.390625 });

  const runArm = async (options) => {
    const dom = installFakeDom({ dpr: 1, widthFor: () => CONSOLAS_ADVANCE_48 });
    try {
      const page = createPage(dom, options);
      const out = mountHudWith(page);
      return {
        afterMount: { ...page.glyphAtlasState.atlasAdvanceSource, source: undefined },
        kp: out.kp,
        atlasMeasureCalls: out.atlasCtx.calls.measureText.length,
        fillText: out.fillText,
        state: { ...out.atlasCtx.state },
        advances: Float64Array.from(page.glyphAtlasState.metrics.advances),
        metricsSource: page.glyphAtlasState.metrics.advanceSource,
        advanceSourceCallsAtBuild: page.glyphAtlasState.metrics.advanceSourceCallsAtBuild,
        faceStatus: page.glyphAtlasState.metrics.advanceSourceFaceStatus,
        probeCount: out.probeCount,
      };
    } finally {
      dom.restore();
    }
  };

  const baseline = await runArm({});
  assert.equal(baseline.afterMount.status, 'absent');
  assert.equal(baseline.afterMount.origin, null);
  assert.equal(baseline.kp.glyphAtlasAdvanceSourceStatus, 'absent');
  assert.equal(baseline.kp.glyphAtlasAdvanceSourceOrigin, null);
  assert.equal(baseline.kp.glyphAtlasAdvanceSourceCallsTotal, 0);
  assert.equal(baseline.kp.measureTextCallsDuringMountIR, 6, 'HUD subset bake measures all 6 glyphs');
  assert.equal(baseline.kp.glyphAtlasBakeMeasureTextCallsDuringMountIR, 6);
  assert.equal(baseline.atlasMeasureCalls, 6);
  assert.equal(baseline.metricsSource, undefined, 'default metrics carry no advanceSource');
  assert.equal(baseline.advanceSourceCallsAtBuild, undefined);
  assert.equal(baseline.faceStatus, undefined);
  for (let cp = 0x20; cp <= 0x7e; cp += 1) {
    if (baseline.advances[glyphSlotIndex(cp)] !== 0) assert.equal(baseline.advances[glyphSlotIndex(cp)], CONSOLAS_ADVANCE_48);
  }

  const syntheticArm = await runArm({ textProvider: syntheticProvider });
  assert.equal(syntheticArm.afterMount.status, 'rejected');
  assert.equal(syntheticArm.afterMount.reason, 'missing-face-identity');
  assert.equal(syntheticArm.afterMount.origin, 'options.textProvider');
  assert.equal(syntheticArm.kp.glyphAtlasAdvanceSourceStatus, 'rejected');
  assert.equal(syntheticArm.kp.measureTextCallsDuringMountIR, 6, 'synthetic provider has no face fingerprint: default path');
  assert.equal(syntheticArm.atlasMeasureCalls, 6);
  assert.equal(syntheticArm.metricsSource, undefined);
  assert.equal(syntheticArm.advanceSourceCallsAtBuild, undefined);
  assert.deepEqual(syntheticArm.fillText, baseline.fillText);
  assert.deepEqual(syntheticArm.state, baseline.state);
  assert.ok(bitsOf(syntheticArm.advances).equals(bitsOf(baseline.advances)));

  const arialArm = await runArm({ textProvider: arialProvider });
  assert.equal(arialArm.afterMount.status, 'rejected');
  assert.equal(arialArm.afterMount.reason, 'ascii-advance-fingerprint-mismatch');
  assert.equal(arialArm.kp.glyphAtlasAdvanceSourceStatus, 'rejected');
  assert.equal(arialArm.kp.measureTextCallsDuringMountIR, 6, 'wrong-face provider must not skip measureText');
  assert.equal(arialArm.atlasMeasureCalls, 6);
  assert.equal(arialArm.metricsSource, undefined, 'wrong-face source never attached to metrics');
  assert.equal(arialArm.advanceSourceCallsAtBuild, undefined);
  assert.equal(arialArm.faceStatus, undefined);
  assert.deepEqual(arialArm.fillText, baseline.fillText, 'pixels/fillText identical to no-provider path');
  assert.deepEqual(arialArm.state, baseline.state, 'ctx state-set counts identical');
  assert.ok(bitsOf(arialArm.advances).equals(bitsOf(baseline.advances)), 'advances are the canvas widths, never the Arial-face values');
  assert.equal(arialArm.advances[glyphSlotIndex(0x30)], CONSOLAS_ADVANCE_48, 'digit advance is canvas-measured 26.390625, not 26.6953125');
  assert.equal(arialArm.advances[glyphSlotIndex(0x3a)], CONSOLAS_ADVANCE_48, "colon advance is canvas-measured 26.390625, not 13.3359375");
});

test('M463 mountir matched provider: passes verified advanceSource → 0 measureText, advances/fillText identical to default', async () => {
  const matchedProvider = await providerFrom(MATCHED_TTF, 24);

  const runMount = (options, widthFor = () => CONSOLAS_ADVANCE_48) => {
    const dom = installFakeDom({ dpr: 1, widthFor });
    try {
      const page = createPage(dom, options);
      const out = mountFullSceneWith(page, dom);
      return {
        page,
        out,
        preMount: { ...page.glyphAtlasState.atlasAdvanceSource, source: page.glyphAtlasState.atlasAdvanceSource.source ? 'present' : null },
      };
    } finally {
      dom.restore();
    }
  };

  const baseline = runMount({});
  const matched = runMount({ textProvider: matchedProvider });

  assert.equal(matched.preMount.status, 'matched');
  assert.equal(matched.preMount.origin, 'options.textProvider');
  assert.equal(matched.preMount.kind, 'font-shaper-rs');
  assert.equal(matched.preMount.reason, 'matched');
  assert.equal(matched.preMount.source, 'present');

  assert.equal(matched.out.kp.measureTextCallsDuringMountIR, 0, 'matched provider removes every atlas measureText');
  assert.equal(matched.out.kp.glyphAtlasBakeMeasureTextCallsDuringMountIR, 0);
  assert.equal(matched.out.kp.measureTextCallsDuringMountIRExcludingGlyphAtlasBake, 0);
  assert.equal(matched.out.probeCount, 0, 'measureText probe saw zero calls');
  assert.equal(matched.out.atlasCtx.calls.measureText.length, 0);
  assert.equal(matched.out.kp.glyphAtlasAdvanceSourceStatus, 'matched');
  assert.equal(matched.out.kp.glyphAtlasAdvanceSourceOrigin, 'options.textProvider');
  assert.equal(matched.out.kp.glyphAtlasAdvanceSourceKind, 'font-shaper-rs');
  assert.equal(matched.out.kp.glyphAtlasAdvanceSourceCallsTotal, 11);
  assert.equal(matched.out.timing.glyphAtlasAdvanceSourceStatus, 'matched');
  assert.equal(matched.out.timing.glyphAtlasAdvanceSourceCallsThisMount, 11);
  assert.equal(matched.out.metrics.advanceSourceCallsAtBuild, 11);
  assert.equal(matched.out.metrics.measureTextCallsAtBuild, 0);
  assert.equal(matched.out.metrics.advanceSourceFaceStatus, 'matched');
  assert.equal(matched.out.metrics.advanceSourceFaceRejectReason, null);
  assert.equal(matched.out.metrics.advanceSource.atlasFaceIdentity, ATLAS_FACE_IDENTITY);

  // Default reference: 11 measureText, same fillText sequence and same advances.
  assert.equal(baseline.out.kp.measureTextCallsDuringMountIR, 11);
  assert.equal(baseline.out.probeCount, 11);
  assert.equal(baseline.out.kp.glyphAtlasAdvanceSourceStatus, 'absent');
  assert.equal(baseline.out.metrics.advanceSource, undefined);
  assert.deepEqual(matched.out.fillText, baseline.out.fillText, 'fillText sequence/coordinates/state identical');
  assert.deepEqual(matched.out.state, baseline.out.state, 'context state-set counts identical');
  assert.ok(bitsOf(matched.out.advances).equals(bitsOf(baseline.out.advances)), 'advances bit-identical to canvas reference');
  for (const cp of FROZEN_SUBSET_CODES) {
    assert.equal(matched.out.advances[glyphSlotIndex(cp)], CONSOLAS_ADVANCE_48);
  }
  // Box/geometry output is untouched (advances are not a geometry input).
  assert.equal(matched.out.res.ok, true);
  assert.deepEqual(matched.out.page.glyphAtlasState.initialSubsetGlyphCount, baseline.out.page.glyphAtlasState.initialSubsetGlyphCount);
  assert.equal(matched.out.timing.glyphAtlasSubsetGlyphCountThisMount, 11);
});

test('M463 mountir DPR2 native pages + lazy bake + caller-supplied glyphMetrics keep legacy/native parity', async () => {
  const matchedProvider = await providerFrom(MATCHED_TTF, 24);

  const runDpr2 = (options) => {
    const dom = installFakeDom({ dpr: 2, widthFor: () => CONSOLAS_ADVANCE_48 });
    try {
      const page = createPage(dom, options);
      const res = page.mountIR(createFullSceneBundle(), fullSceneInstances());
      const atlasCtx = page.glyphAtlasState.ctx;
      const afterMount = {
        measureTextProbe: page.measureTextProbe.count,
        atlasMeasureCalls: atlasCtx.calls.measureText.length,
        fillText: atlasCtx.calls.fillText.slice(),
        state: { ...atlasCtx.state },
        advances: Float64Array.from(page.glyphAtlasState.metrics.advances),
        kp: res.info.kernelPathEvidence,
        timing: res.info.mountTiming,
      };
      const beforeLazyProbe = page.measureTextProbe.count;
      const beforeLazyFills = atlasCtx.calls.fillText.length;
      const lazy = page.ensureGlyphsForText('Z');
      const afterLazy = {
        lazy,
        probeDelta: page.measureTextProbe.count - beforeLazyProbe,
        fillText: atlasCtx.calls.fillText.slice(beforeLazyFills),
        advanceSourceCallsAtBuild: page.glyphAtlasState.metrics.advanceSourceCallsAtBuild,
        measureTextCallsAtBuild: page.glyphAtlasState.metrics.measureTextCallsAtBuild,
        lastLazyBake: { ...page.glyphAtlasState.lastLazyBake },
        advances: Float64Array.from(page.glyphAtlasState.metrics.advances),
      };
      return { afterMount, afterLazy };
    } finally {
      dom.restore();
    }
  };

  const baseline = runDpr2({});
  const matched = runDpr2({ textProvider: matchedProvider });

  assert.equal(matched.afterMount.kp.glyphAtlasAdvanceSourceStatus, 'matched');
  assert.equal(matched.afterMount.timing.glyphAtlasAdvanceSourceCallsThisMount, 11);
  assert.equal(matched.afterMount.measureTextProbe, 0, 'DPR2 base+native pages measure nothing with a matched source');
  assert.equal(baseline.afterMount.measureTextProbe, 11, 'DPR2 native pages themselves never measure; base page measures 11');
  assert.equal(matched.afterMount.atlasMeasureCalls, 0);
  assert.equal(matched.afterMount.fillText.length, 55, '11 base glyphs + 44 native page glyphs');
  assert.equal(baseline.afterMount.fillText.length, 55);
  assert.deepEqual(matched.afterMount.fillText, baseline.afterMount.fillText, 'native + base fillText sequence identical');
  assert.deepEqual(matched.afterMount.state, baseline.afterMount.state);
  assert.ok(bitsOf(matched.afterMount.advances).equals(bitsOf(baseline.afterMount.advances)));

  assert.equal(matched.afterLazy.lazy.bakedNow, true);
  assert.equal(baseline.afterLazy.lazy.bakedNow, true);
  assert.equal(matched.afterLazy.probeDelta, 0, "lazy 'Z' sourced with zero measureText");
  assert.equal(baseline.afterLazy.probeDelta, 1, "default lazy 'Z' measures once");
  assert.equal(matched.afterLazy.lazy.bakeMeasureTextCalls, 0);
  assert.equal(baseline.afterLazy.lazy.bakeMeasureTextCalls, 1);
  assert.equal(matched.afterLazy.lazy.advanceSourceCalls, 1);
  assert.equal(matched.afterLazy.lastLazyBake.measureTextCalls, 0);
  assert.equal(matched.afterLazy.lastLazyBake.advanceSourceCalls, 1);
  assert.equal(matched.afterLazy.advanceSourceCallsAtBuild, 12);
  assert.equal(matched.afterLazy.measureTextCallsAtBuild, 0);
  assert.equal(matched.afterLazy.fillText.length, baseline.afterLazy.fillText.length, "lazy 'Z' base + 4 native page cells");
  assert.deepEqual(matched.afterLazy.fillText, baseline.afterLazy.fillText, 'lazy fillText sequence identical');
  assert.ok(bitsOf(matched.afterLazy.advances).equals(bitsOf(baseline.afterLazy.advances)));

  // Caller-supplied metrics table: verified source + face identity are mirrored so lazy
  // bakes reuse the guarded source, and the advanceSource count is carried over.
  const dom = installFakeDom({ dpr: 1, widthFor: () => CONSOLAS_ADVANCE_48 });
  try {
    const callerMetrics = createFallbackGlyphMetrics();
    const page = createPage(dom, { textProvider: matchedProvider, glyphMetrics: callerMetrics });
    const res = page.mountIR(createHudBundle(), buildHudInstances({ handCount: 5 }));
    assert.equal(res.info.kernelPathEvidence.glyphAtlasAdvanceSourceStatus, 'matched');
    assert.equal(res.info.kernelPathEvidence.glyphAtlasAdvanceSourceCallsTotal, 6);
    assert.equal(res.info.kernelPathEvidence.measureTextCallsDuringMountIR, 0);
    assert.equal(callerMetrics.advanceSource, page.glyphAtlasState.metrics.advanceSource);
    assert.equal(callerMetrics.advanceSourceFaceIdentity, ATLAS_FACE_IDENTITY);
    assert.equal(callerMetrics.advanceSourceCallsAtBuild, 6);
    const probeBefore = page.measureTextProbe.count;
    const lazy = page.ensureGlyphsForText('9');
    assert.equal(lazy.bakedNow, true);
    assert.equal(page.measureTextProbe.count - probeBefore, 0, 'mirrored verified source serves lazy glyphs');
    assert.equal(lazy.advanceSourceCalls, 1);
    assert.equal(callerMetrics.advanceSourceCallsAtBuild, 7);
    assert.equal(callerMetrics.advances[glyphSlotIndex(0x39)], CONSOLAS_ADVANCE_48);
  } finally {
    dom.restore();
  }
});

test('M463 mountir explicit options.atlasAdvanceSource: verified candidate wins; invalid candidate fails closed without falling back to textProvider', async () => {
  const matchedProvider = await providerFrom(MATCHED_TTF, 24);
  const arialProvider = await providerFrom(ARIAL_LIKE_TTF, 24);

  const runHud = (options) => {
    const dom = installFakeDom({ dpr: 1, widthFor: () => 15 });
    try {
      const page = createPage(dom, options);
      const state = { ...page.glyphAtlasState.atlasAdvanceSource, source: page.glyphAtlasState.atlasAdvanceSource.source ? 'present' : null };
      const out = mountHudWith(page);
      return {
        state,
        kp: out.kp,
        atlasMeasureCalls: out.atlasCtx.calls.measureText.length,
        advances: Float64Array.from(page.glyphAtlasState.metrics.advances),
        metricsSource: page.glyphAtlasState.metrics.advanceSource,
        advanceSourceCallsAtBuild: page.glyphAtlasState.metrics.advanceSourceCallsAtBuild,
      };
    } finally {
      dom.restore();
    }
  };

  const explicitMatch = runHud({ textProvider: arialProvider, atlasAdvanceSource: matchedProvider });
  assert.equal(explicitMatch.state.status, 'matched');
  assert.equal(explicitMatch.state.origin, 'options.atlasAdvanceSource');
  assert.equal(explicitMatch.state.kind, 'font-shaper-rs');
  assert.equal(explicitMatch.kp.measureTextCallsDuringMountIR, 0);
  assert.equal(explicitMatch.atlasMeasureCalls, 0);
  assert.equal(explicitMatch.kp.glyphAtlasAdvanceSourceStatus, 'matched');
  assert.equal(explicitMatch.kp.glyphAtlasAdvanceSourceCallsTotal, 6);
  assert.equal(explicitMatch.advanceSourceCallsAtBuild, 6);
  assert.equal(explicitMatch.advances[glyphSlotIndex(0x30)], CONSOLAS_ADVANCE_48, 'verified atlas source wins over the wrong-face layout provider');

  const explicitMissingFingerprint = runHud({ textProvider: matchedProvider, atlasAdvanceSource: { advanceFor: () => 99 } });
  assert.equal(explicitMissingFingerprint.state.status, 'rejected');
  assert.equal(explicitMissingFingerprint.state.reason, 'missing-face-identity');
  assert.equal(explicitMissingFingerprint.state.origin, 'options.atlasAdvanceSource');
  assert.equal(explicitMissingFingerprint.kp.measureTextCallsDuringMountIR, 6, 'invalid explicit source fails closed (no silent fallback to textProvider)');
  assert.equal(explicitMissingFingerprint.atlasMeasureCalls, 6);
  assert.equal(explicitMissingFingerprint.metricsSource, undefined);
  assert.equal(explicitMissingFingerprint.advanceSourceCallsAtBuild, undefined);
  assert.equal(explicitMissingFingerprint.advances[glyphSlotIndex(0x30)], 15, 'canvas width written, never the untrusted 99');
  assert.equal(explicitMissingFingerprint.kp.glyphAtlasAdvanceSourceStatus, 'rejected');

  const explicitWrongFace = runHud({ atlasAdvanceSource: arialProvider });
  assert.equal(explicitWrongFace.state.status, 'rejected');
  assert.equal(explicitWrongFace.state.reason, 'ascii-advance-fingerprint-mismatch');
  assert.equal(explicitWrongFace.kp.measureTextCallsDuringMountIR, 6);
  assert.equal(explicitWrongFace.advances[glyphSlotIndex(0x30)], 15, 'wrong-face source never writes its advances');
});

test('M463 mountir mixed partial fallback: verified wrapper falls back per glyph with honest counters and writes canvas values', async () => {
  // A face-matching candidate whose per-glyph coverage/values change AFTER boot verification:
  // the wrapper's per-glyph guard must fall back to canvas for the failing glyphs only.
  const state = { missing: new Set(), overrides: {} };
  const candidate = {
    kind: 'm463-mutable-atlas-candidate',
    meta: { unitsPerEm: UNITS_PER_EM, fontSizePx: 24, fontHash: 424242 },
    hasGlyph(cp) {
      return !state.missing.has(String.fromCharCode(cp));
    },
    advanceFor(cp, size) {
      const ch = typeof cp === 'string' ? cp : String.fromCharCode(cp);
      if (state.overrides[ch] !== undefined) return state.overrides[ch];
      if (size !== 48) return 0;
      return CONSOLAS_ADVANCE_48;
    },
  };

  const dom = installFakeDom({ dpr: 1, widthFor: () => 15 });
  try {
    const page = createPage(dom, { atlasAdvanceSource: candidate });
    assert.equal(page.glyphAtlasState.atlasAdvanceSource.status, 'matched', 'boot verification passes 95/95');

    // After verification: '3' loses coverage, '.' returns NaN, '5' returns a wrong-face value.
    state.missing.add('3');
    state.overrides['.'] = NaN;
    state.overrides['5'] = 99.5;

    const out = mountFullSceneWith(page, dom);
    assert.equal(out.kp.glyphAtlasAdvanceSourceStatus, 'matched');
    assert.equal(out.kp.measureTextCallsDuringMountIR, 3, 'exactly the three failing glyphs measure');
    assert.equal(out.kp.glyphAtlasBakeMeasureTextCallsDuringMountIR, 3);
    assert.equal(out.probeCount, 3);
    assert.deepEqual(out.atlasCtx.calls.measureText, ['.', '3', '5'], 'per-glyph canvas fallback for the failing glyphs');
    assert.equal(out.metrics.measureTextCallsAtBuild, 3);
    assert.equal(out.metrics.advanceSourceCallsAtBuild, 8);
    assert.equal(out.timing.glyphAtlasAdvanceSourceCallsThisMount, 8);
    assert.equal(out.kp.glyphAtlasAdvanceSourceCallsTotal, 8);
    for (const cp of FROZEN_SUBSET_CODES) {
      const ch = String.fromCharCode(cp);
      if (ch === '.' || ch === '3' || ch === '5') {
        assert.equal(out.advances[glyphSlotIndex(cp)], 15, `fallback glyph '${ch}' uses the canvas width`);
      } else {
        assert.equal(out.advances[glyphSlotIndex(cp)], CONSOLAS_ADVANCE_48, `matched glyph '${ch}' uses the sourced advance`);
      }
    }
    assert.equal(out.atlasCtx.calls.fillText.length, 11, 'every glyph is still filled exactly once');
  } finally {
    dom.restore();
  }
});

test('M463 static teeth: verified advanceSource is only passed on the matched branch; prototypes stay LF and browser-safe', async () => {
  const textAtlasSrc = fs.readFileSync(new URL('../../prototypes/mountir/text-atlas.mjs', import.meta.url), 'utf8');
  const mountirSrc = fs.readFileSync(new URL('../../prototypes/mountir/mountir.mjs', import.meta.url), 'utf8');
  assert.equal(textAtlasSrc.includes('\r'), false, 'text-atlas.mjs must stay LF');
  assert.equal(mountirSrc.includes('\r'), false, 'mountir.mjs must stay LF');
  assert.doesNotMatch(textAtlasSrc, /from\s+['"]node:/, 'text-atlas.mjs stays browser-safe');
  assert.doesNotMatch(mountirSrc, /from\s+['"]node:/, 'mountir.mjs stays browser-safe');
  assert.ok(textAtlasSrc.includes('export const ATLAS_FACE_IDENTITY'), 'face identity contract is exported');
  assert.ok(textAtlasSrc.includes('export function inspectAtlasFaceAdvanceSource'), 'verified inspector is exported');
  assert.ok(textAtlasSrc.includes('export function matchesAtlasFaceIdentity'));
  assert.equal(
    (mountirSrc.match(/atlasBuildOptions\.advanceSource\s*=\s*atlasAdvance\.source/g) || []).length,
    1,
    'exactly one advanceSource wiring site in mountir',
  );
  assert.ok(mountirSrc.includes("atlasAdvance.status === 'matched'"), 'wiring is gated on the matched status');
  assert.ok(mountirSrc.includes('inspectAtlasFaceAdvanceSource(candidate)'), 'mountir verifies the candidate through the inspector');
  assert.equal((mountirSrc.match(/atlasBuildOptions\.advanceSourceFaceIdentity\s*=\s*ATLAS_FACE_IDENTITY/g) || []).length, 1, 'contract passed with the verified source');
  // No ambient provider/global lookup for the face identity in text-atlas.
  assert.equal(/__mountIRAtlas|globalThis\.__mountIR|window\.__mountIR/.test(textAtlasSrc), false);
});

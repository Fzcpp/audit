import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  FontShaperBridgeError,
  buildTextBundleFromShaper,
  createFontMetricsResolver,
  createFontShaperAdvanceProvider,
  createFontShaperGlyphProvider,
  loadFontShaper,
  measureRun,
} from '../../src/font-shaper-rs/l1-bridge.mjs';
import { FontShaper, FontShaperError } from '../../src/font-shaper-rs/index.mjs';
import { readSfntFaceInfo } from '../../src/font-shaper-rs/sfnt-info.mjs';
import { normalizeTextBundle, encodeTextBundle } from '../../src/lk2/frame.mjs';
import { createTextAdvanceProvider, measureSlotText, penRun } from '../../src/text-l1/pen-run.mjs';
import { createTextSlotPacker } from '../../src/text-pack/l1-text-slot.mjs';
import { packTextRun, resolveKernDelta } from '../../src/text-pack/pack-text-slots.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { createAuditKernelSession } from '../../kernel/session.mjs';
import { buildCustomTtf, buildHudFixtureFont, buildTtc } from './ttf-builder.mjs';
import { buildMinimalTtf } from './fixture.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SHAPER_WASM_PATH = path.resolve(TEST_DIR, '../../crates/audit-font-shaper/dist/audit_font_shaper.wasm');
const KERNEL_WASM_PATH = path.resolve(TEST_DIR, '../../crates/audit-layout-kernel/dist/audit_layout_kernel.wasm');
const SHAPER_WASM_BYTES = fs.readFileSync(SHAPER_WASM_PATH);
const KERNEL_WASM_BYTES = fs.readFileSync(KERNEL_WASM_PATH);

const closeTo = (actual, expected, eps = 1e-4, msg = '') => {
  assert.ok(Math.abs(actual - expected) < eps, `${msg || 'closeTo'}: expected ${actual} close to ${expected} (eps ${eps})`);
};

let cachedVmGc = null;
function forceFullGc() {
  if (typeof globalThis.gc === 'function') {
    globalThis.gc();
    globalThis.gc();
    return;
  }
  if (!cachedVmGc) {
    v8.setFlagsFromString('--expose-gc');
    cachedVmGc = vm.runInContext('gc', vm.createContext({}));
  }
  if (typeof cachedVmGc === 'function') {
    cachedVmGc();
    cachedVmGc();
  }
}

test('l1-bridge re-exports FontShaper, FontShaperError and loadFontShaper unchanged', () => {
  assert.equal(FontShaper.name, 'FontShaper');
  assert.equal(FontShaperError.name, 'FontShaperError');
  assert.equal(typeof loadFontShaper, 'function');
});

test('createFontShaperAdvanceProvider self-contained (fixture TTF/TTC) without system fonts or canvas', () => {
  const ttf = buildHudFixtureFont();
  const provider = createFontShaperAdvanceProvider({
    wasmBytes: SHAPER_WASM_BYTES,
    fontBytes: ttf,
    fontKey: 'hud',
    fontKeyId: 7,
    fontFamily: 'Hud Sans',
    fontSizePx: 16,
  });
  try {
    closeTo(provider('A', { fontSizePx: 16 }), 11.2);
    closeTo(provider('AV', { fontSizePx: 16 }), (11.2 - 1.28) + 12.0);
    closeTo(provider('AV', { fontKey: 'hud', fontSizePx: 16, includeKerning: false }), 11.2 + 12.0);
    closeTo(provider('AV', { fontKeyId: 7, fontFamily: '"Hud Sans"', fontSizePx: 16 }), (11.2 - 1.28) + 12.0);
    closeTo(provider('AV', { fontFamily: 'Hud Sans', faceIndex: 0, fontSizePx: 20 }), ((700 - 80) * 20 / 1000) + (750 * 20 / 1000));
    closeTo(provider('AV', { fontSizePx: 16, letterSpacing: 2 }), (11.2 - 1.28 + 2) + (12.0 + 2));
    closeTo(provider('AV', { fontSizePx: 16, letterSpacing: '0.5em' }), (11.2 - 1.28 + 8) + (12.0 + 8));
    closeTo(provider('AV', { font: '400 20px "Hud Sans", sans-serif' }), ((700 - 80) + 750) * 20 / 1000);

    assert.ok(Number.isNaN(provider('A', { fontFamily: 'Missing Font Family' })));
    assert.ok(Number.isNaN(provider('A', { fontKey: 'not-registered' })));
    assert.ok(Number.isNaN(provider('A', { fontSizePx: 16, letterSpacing: 'not-a-length' })));

    const run = provider.measureRun('AV中文A😀', { fontKey: 'hud', fontSizePx: 16, letterSpacing: 1 });
    assert.ok(run.ok);
    assert.equal(run.advances.length, run.codePointCount);
    assert.equal(run.advances.length, Array.from(run.text).length);
    assert.equal(run.codeUnitOffsets.length, run.codePointCount + 1);
    assert.equal(run.codeUnitOffsets[run.codePointCount], run.text.length);
    assert.equal(run.codePoints[5], 0x1f600);
    assert.equal(run.advances.length, 6);
    closeTo(run.advances[0], 11.2 - 1.28 + 1);
    closeTo(run.advances[1], 12.0 + 1);
    closeTo(run.width, run.advances.reduce((a, b) => a + b, 0));
    closeTo(run.baseAdvances[0], 11.2);
    closeTo(run.fontMetrics.ascent, 12.8);
    closeTo(run.fontMetrics.descent, 3.2);
    closeTo(run.fontMetrics.lineGap, 1.6);
    closeTo(run.fontMetrics.lineHeight, 17.6);
    closeTo(run.fontMetrics.baseline, 12.8);
  } finally {
    provider.dispose();
  }
});

test('measureRun scales font units to CSS px exactly at arbitrary fontSizePx and handles lineHeight override', () => {
  const ttf = buildHudFixtureFont();
  const provider = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontBytes: ttf, fontSizePx: 16 });
  try {
    const at20 = provider.measureRun('AV', { fontSizePx: 20 });
    closeTo(at20.advances[0], ((700 - 80) * 20) / 1000, 1e-6);
    closeTo(at20.baseAdvances[0], (700 * 20) / 1000, 1e-6);
    closeTo(at20.fontMetrics.ascent, 16);
    closeTo(at20.fontMetrics.descent, 4);
    closeTo(at20.fontMetrics.lineGap, 2);

    const customLh = provider.measureRun('A', { fontSizePx: 16, lineHeight: 24 });
    assert.equal(customLh.fontMetrics.lineHeight, 24);
    assert.equal(customLh.fontMetrics.lineBoxHeight, 24);
    assert.equal(customLh.fontMetrics.normalLineHeight, Math.fround(17.6));
    closeTo(customLh.fontMetrics.baseline, Math.fround((24 - 17.6) / 2 + 12.8), 1e-5);

    const missing = provider.measureRun('A', { fontKeyId: 9999 });
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, 'font-not-found');
    assert.ok(Number.isNaN(missing.width));
  } finally {
    provider.dispose();
  }
});

test('TTC faceIndex selection: in-memory TTC faces 0 and 1, context.faceIndex override, missing face returns NaN', () => {
  const face0 = buildCustomTtf({ unitsPerEm: 1000, ascender: 800, descender: -200, charAdvances: { A: 600 } });
  const face1 = buildCustomTtf({ unitsPerEm: 2000, ascender: 1600, descender: -400, charAdvances: { A: 600 } });
  const ttc = buildTtc([face0, face1]);

  const info0 = readSfntFaceInfo(ttc, 0);
  const info1 = readSfntFaceInfo(ttc, 1);
  assert.equal(info0.unitsPerEm, 1000);
  assert.equal(info1.unitsPerEm, 2000);
  assert.equal(readSfntFaceInfo(ttc, 2), null);

  const provider = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES });
  try {
    provider.registerFont('ttc-0', ttc, { faceIndex: 0, fontFamily: 'TTC Zero' });
    provider.registerFont('ttc-1', ttc, { faceIndex: 1, fontFamily: 'TTC One' });
    closeTo(provider('A', { fontKey: 'ttc-0', fontSizePx: 16 }), 9.6);
    closeTo(provider('A', { fontKey: 'ttc-1', fontSizePx: 16 }), 4.8);
    closeTo(provider('A', { fontFamily: 'TTC One', fontSizePx: 20 }), 6.0);
    closeTo(provider('A', { fontKey: 'ttc-0', faceIndex: 1, fontSizePx: 16 }), 4.8, 1e-4, 'context.faceIndex selects face 1 on same TTC');
    assert.ok(Number.isNaN(provider('A', { fontKey: 'ttc-0', faceIndex: 5, fontSizePx: 16 })), 'out-of-bounds faceIndex returns NaN');
    assert.equal(provider.measureRun('A', { fontKey: 'ttc-0', faceIndex: 5 }).reason, 'font-not-open');
  } finally {
    provider.dispose();
  }
});

test('createFontShaperAdvanceProvider from pre-opened shaper and from options.shaper', async () => {
  const shaper = await loadFontShaper(SHAPER_WASM_BYTES);
  shaper.openFont(buildMinimalTtf(), { fontSizePx: 16 });
  const provider = createFontShaperAdvanceProvider(shaper);
  try {
    closeTo(provider('A', {}), 9.6);
    const bundle = buildTextBundleFromShaper('AV中', { fontSizePx: 16 }, shaper);
    assert.equal(bundle.advances.length, 3);
    const refBundle = shaper.buildTextBundleAdvances('AV中');
    closeTo(bundle.advances.reduce((a, b) => a + b, 0), refBundle.advances.reduce((a, b) => a + b, 0), 1e-4, 'total kerned width matches FontShaper.buildTextBundleAdvances');
    closeTo(bundle.width, refBundle.advances.reduce((a, b) => a + b, 0), 1e-4);
    const standalone = measureRun('AV', { fontSizePx: 16, fontBytes: buildMinimalTtf(), wasmBytes: SHAPER_WASM_BYTES });
    closeTo(standalone.width, 9.6 + 9.92 - 0.8, 1e-4);
  } finally {
    provider.dispose();
  }
});

test('mock shaper unit test without any wasm or font bytes (clean-clone fallback pattern)', () => {
  const mockShaper = {
    face: { unitsPerEm: 1000, fontHash: 12345, ascenderPx: 12, descenderPx: -3, lineHeightPx: 15, fontSizePx: 16, faceIndex: 0 },
    openFont(bytes, { faceIndex = 0, fontSizePx = 16 } = {}) {
      this.face = { unitsPerEm: 1000, fontHash: 12345, ascenderPx: fontSizePx * 0.75, descenderPx: -fontSizePx * 0.1875, lineHeightPx: fontSizePx * 0.9375, fontSizePx, faceIndex };
      return this.face;
    },
    getAdvance(cp) {
      if (cp === 0x20) return this.face.fontSizePx * 0.25;
      if (cp > 0x7f) return NaN;
      return this.face.fontSizePx * 0.5;
    },
    getKerning(l, r) {
      return l === 65 && r === 86 ? -this.face.fontSizePx * 0.0625 : 0;
    },
  };
  const provider = createFontShaperAdvanceProvider({ shaper: mockShaper, fontSizePx: 16 });
  try {
    closeTo(provider('AV', { fontSizePx: 16 }), (8 - 1) + 8);
    assert.ok(Number.isNaN(provider('中', { fontSizePx: 16 })));
  } finally {
    provider.dispose();
  }
});

test('missingGlyphPolicy: glyph0 (default), missing (NaN), and fallback to CJK font entry', () => {
  const latin = buildCustomTtf({ unitsPerEm: 1000, glyph0Advance: 400, charAdvances: { A: 600 } });
  const cjk = buildCustomTtf({ unitsPerEm: 1000, glyph0Advance: 500, charAdvances: { 中: 1000, A: 600 } });
  const provider = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontBytes: latin, fontKey: 'latin', fontSizePx: 16 });
  try {
    provider.registerFont('cjk', cjk, { fontFamily: 'Fixture CJK' });
    closeTo(provider('A中', { fontKey: 'latin', fontSizePx: 16 }), 9.6 + 6.4, 1e-4, 'default glyph0 policy uses glyph0 advance 400 units');
    assert.ok(Number.isNaN(provider('A中', { fontKey: 'latin', fontSizePx: 16, missingGlyphPolicy: 'missing' })));
    closeTo(provider('中', { fontFamily: 'Fixture CJK', fontSizePx: 16 }), 16);
  } finally {
    provider.dispose();
  }
});

test('buildTextBundleFromShaper produces LK2-compatible TextBundle and 0px-identical wrap layout to manual advances bundle via mountTree', async () => {
  const text = 'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu, 中文测试换行。第二段 words keep wrapping across lines.';
  const provider = createFontShaperAdvanceProvider({
    wasmBytes: SHAPER_WASM_BYTES,
    fontBytes: buildHudFixtureFont(),
    fontFamily: 'Hud Sans',
    fontKey: 'hud',
    fontSizePx: 16,
    lineHeight: 22,
  });
  const session = await createAuditKernelSession(KERNEL_WASM_BYTES);
  try {
    for (const widthPx of [120, 180, 260]) {
      const bundle = buildTextBundleFromShaper(text, { fontFamily: 'Hud Sans', fontSizePx: 16, lineHeight: 22 }, provider);
      assert.ok(bundle);
      assert.equal(bundle.text, text);
      assert.equal(bundle.advances.length, Array.from(text).length);
      assert.equal(bundle.inline[0].advances.length, Array.from(text).length);
      assert.equal(bundle.fontMetrics.lineBoxHeight, 22);
      assert.ok(bundle.fontMetrics.ascent > 0 && bundle.fontMetrics.descent > 0);
      assert.deepEqual(normalizeTextBundle(bundle), normalizeTextBundle({
        text: bundle.text,
        inline: bundle.inline,
        textMetrics: bundle.textMetrics,
        fontMetrics: bundle.fontMetrics,
        metricsRev: bundle.metricsRev,
      }));
      assert.ok(encodeTextBundle(bundle).byteLength > 0);

      const manualNode = {
        text,
        advances: Array.from(bundle.advances),
        fontMetrics: { ...bundle.fontMetrics },
        textMetrics: { ...bundle.textMetrics },
      };
      const res = session.mountTree(`wrap-${widthPx}`, {
        viewport: { width: 800, height: 600, dpr: 1 },
        nodes: [
          { key: 'fromBridgeNode', tag: 'div', style: { display: 'block', width: `${widthPx}px`, fontSize: '16px', lineHeight: '22px' }, ...manualNode },
          { key: 'fromBridgeBundle', tag: 'div', style: { display: 'block', width: `${widthPx}px`, fontSize: '16px', lineHeight: '22px' }, textBundle: bundle },
        ],
      });
      assert.equal(res.status, 0);
      assert.equal(res.boxCount, 2);
      const soa = res.boxesSoA;
      const byKey = new Map(soa.nodeKeys.map((k, i) => [k, {
        x: soa.x[i], y: soa.y[i], w: soa.w[i], h: soa.h[i],
        contentX: soa.contentX[i], contentY: soa.contentY[i], contentW: soa.contentW[i], contentH: soa.contentH[i],
        baselineY: soa.baselineY[i], lineCount: soa.lineCount[i],
      }]));
      const a = byKey.get('fromBridgeNode');
      const b = byKey.get('fromBridgeBundle');
      assert.ok(a.h > 0 && a.w > 0 && a.lineCount >= 2, `expected multi-line wrap at width ${widthPx}, got lineCount=${a.lineCount} h=${a.h}`);
      assert.ok(a.w <= widthPx);
      for (const field of Object.keys(a)) {
        assert.equal(a[field], b[field], `box field ${field} must be exactly 0px difference at width ${widthPx}`);
      }
    }

    const bmpText = '一😀二😁三😂';
    const bmpBundle = buildTextBundleFromShaper(bmpText, { fontKey: 'hud', fontSizePx: 16 }, provider);
    assert.equal(bmpBundle.text.length, 9);
    assert.equal(bmpBundle.advances.length, 6);
    const cpLayout = session.mountTree('cp-alignment', {
      viewport: { width: 400, height: 300, dpr: 1 },
      nodes: [
        { key: 'manual', tag: 'div', style: { display: 'block', width: '30px', fontSize: '16px', lineHeight: '20px' }, text: bmpText, advances: bmpBundle.advances, fontMetrics: bmpBundle.fontMetrics, textMetrics: bmpBundle.textMetrics },
        { key: 'bridge', tag: 'div', style: { display: 'block', width: '30px', fontSize: '16px', lineHeight: '20px' }, textBundle: bmpBundle },
      ],
    });
    assert.equal(cpLayout.status, 0);
    assert.equal(cpLayout.boxesSoA.w[0], cpLayout.boxesSoA.w[1]);
    assert.equal(cpLayout.boxesSoA.h[0], cpLayout.boxesSoA.h[1]);
    assert.equal(cpLayout.boxesSoA.lineCount[0], cpLayout.boxesSoA.lineCount[1]);
    assert.throws(() => buildTextBundleFromShaper('A', { fontFamily: 'NotLoaded' }, provider), FontShaperBridgeError);
  } finally {
    session.disposeAll();
    provider.dispose();
  }
});

test('M26 text-l1 integration: createTextAdvanceProvider + measureSlotText + penRun with font shaper advance provider', () => {
  const provider = createFontShaperAdvanceProvider({
    wasmBytes: SHAPER_WASM_BYTES,
    fontBytes: buildHudFixtureFont(),
    fontKey: 'hud',
    fontKeyId: 1,
    fontFamily: 'Hud Sans',
    fontSizePx: 16,
  });
  try {
    const expectedDigits = provider.measureRun('1234', { fontKey: 'hud', fontSizePx: 16 }).width;
    closeTo(expectedDigits, 38.4);

    const penSpec = {
      fontKey: 'hud',
      fontKeyId: 1,
      fontSizePx: 16,
      ...provider.penRunSpec,
      fixedWidth: 200,
      availWidth: 200,
      intrinsicWidthIsolation: true,
      whiteSpace: 'nowrap',
      lineHeight: 20,
      baselineY: 16,
    };

    const viaCreate = createTextAdvanceProvider(penSpec);
    closeTo(viaCreate('1234', {}), expectedDigits);
    assert.ok(Number.isNaN(provider('1234', { fontFamily: 'Completely Missing Font' })));
    assert.ok(Number.isNaN(createTextAdvanceProvider({ ...penSpec, fontKeyId: 999 })('1234', {})));

    const slotOk = measureSlotText({ ...penSpec }, '1234');
    assert.equal(slotOk.tier, 1);
    assert.equal(slotOk.reason, 'ok');
    assert.equal(slotOk.usedMeasureText, false);
    closeTo(slotOk.width, expectedDigits);

    const slotMissingFont = measureSlotText({ ...penSpec, fontKeyId: 8888 }, '1234');
    assert.equal(slotMissingFont.tier, 2);
    assert.equal(slotMissingFont.reason, 'advance-missing');
    assert.equal(slotMissingFont.usedMeasureText, false);

    const slotNonIsolated = measureSlotText({ ...penSpec, intrinsicWidthIsolation: false }, '1234');
    assert.equal(slotNonIsolated.tier, 2);
    assert.equal(slotNonIsolated.reason, 'intrinsic-width-not-isolated');
    assert.ok(Number.isNaN(provider('1234', { intrinsicWidthIsolation: false })));
    assert.ok(Number.isNaN(provider('1234', { fontFamily: 'Not Installed', fontSizePx: 16 })));

    let measureTextCalls = 0;
    globalThis.measureText = () => { measureTextCalls += 1; throw new Error('measureText must never be called'); };
    globalThis.document = {
      createElement: () => {
        throw new Error('document.createElement must never be called in Node bridge tests');
      },
    };
    try {
      const runtime = createRuntime({
        templates: [{
          templateId: 'hud.font-bridge',
          componentShapeKey: 'shape:hud-font-bridge',
          skeletonElementCount: 1,
          fields: [
            { name: 'textWidth', type: 'f32', default: expectedDigits, byteOffset: 0 },
            { name: 'stateValue', type: 'u32', default: 0, byteOffset: 4 },
            { name: 'orderKey', type: 'u32', default: 0, byteOffset: 8 },
            { name: 'stateBValue', type: 'u32', default: 0, byteOffset: 12 },
          ],
          slots: [
            { name: 'label', type: 'text', fieldName: 'textWidth', intrinsicWidthIsolation: true },
            { name: 'looseLabel', type: 'text', fieldName: 'textWidth', intrinsicWidthIsolation: false },
          ],
        }],
        advanceProvider: provider,
        metricsRev: 1,
      });
      const h = runtime.mountInstance('hud.font-bridge', { textWidth: expectedDigits });
      const okRes = runtime.updateTextSlot(h, 'label', '4321');
      assert.equal(okRes.tier, 1);
      assert.equal(okRes.reason, 'ok');
      assert.ok(okRes.changed);

      const missingFontRes = runtime.updateTextSlot(h, 'label', '4321', {
        advanceProvider: (text, ctx) => provider(text, { ...ctx, fontKey: 'unknown-font' }),
      });
      assert.equal(missingFontRes.tier, 2);
      assert.equal(missingFontRes.reason, 'advance-provider-missing');

      const notIsolatedRes = runtime.updateTextSlot(h, 'looseLabel', '4321');
      assert.equal(notIsolatedRes.tier, 2);
      assert.equal(notIsolatedRes.reason, 'text-slot-not-isolated');
      assert.equal(measureTextCalls, 0);

      const measureProbe = measureSlotText(penSpec, '1234', { measureText: () => { measureTextCalls += 1; return { width: 0 }; } });
      assert.equal(measureProbe.tier, 1);
      assert.equal(measureProbe.usedMeasureText, false);
      assert.equal(measureTextCalls, 0);
    } finally {
      delete globalThis.measureText;
      delete globalThis.document;
    }

    const pen = penRun({ ...penSpec, advancesRef: provider.advancesRef, advanceProvider: undefined, text: 'AV' });
    assert.equal(pen.tier, 1);
    closeTo(pen.width, provider.measureRun('AV', { fontKey: 'hud', fontSizePx: 16 }).width, 1e-4);
  } finally {
    provider.dispose();
  }
});

test('L1 text-pack createTextSlotPacker with font shaper glyph provider: digit switches use Rust advances, measureText=0, kernelSteps=0', () => {
  const provider = createFontShaperAdvanceProvider({
    wasmBytes: SHAPER_WASM_BYTES,
    fontBytes: buildHudFixtureFont(),
    fontKey: 'hud',
    fontKeyId: 1,
    fontSizePx: 16,
  });
  let measureTextCalls = 0;
  globalThis.measureText = () => { measureTextCalls += 1; return 0; };
  globalThis.OffscreenCanvas = function ForbiddenCanvas() { throw new Error('canvas must never be constructed'); };
  try {
    const glyphProvider = createFontShaperGlyphProvider(provider, { fontSizePx: 16 });
    const pool = new Float32Array(64 * 32);
    const packer = createTextSlotPacker({
      slotByteOffsetInPool: 0,
      fixedWidthPx: 160,
      fixedHeightPx: 24,
      maxGlyphs: 16,
      target: { f32: pool, poolByteOffset: 0 },
      glyphProvider,
      fontKeyId: 1,
      fontSizePx: 16,
      lineHeightPx: 20,
    });

    const runA = packer.update('1234');
    const runB = packer.update('98765');
    const runC = packer.update('1234');

    assert.equal(runA.count, 4);
    assert.equal(runB.count, 5);
    assert.equal(runC.count, 4);
    for (const r of [runA, runB, runC]) {
      assert.equal(r.measureTextCalls, 0);
      assert.equal(r.measureText, 0);
      assert.equal(r.kernelSteps, 0);
      assert.equal(r.kernel_step, 0);
      assert.equal(r.tier, 1);
    }

    for (const [text, packed] of [['1234', runA], ['98765', runB]]) {
      for (let i = 0; i < text.length; i += 1) {
        const glyphWidth = Math.fround(packed.pack.pen.widths[i]);
        const expectedAdvance = provider.measureRun(text[i], { fontKey: 'hud', fontSizePx: 16, includeKerning: false }).baseAdvances[0];
        closeTo(glyphWidth, expectedAdvance, 1e-6, `glyph ${text[i]} width from Rust shaper`);
      }
    }
    assert.equal(measureTextCalls, 0);

    const atlasLike = {
      getGlyph: (_fk, cp) => ({ u0: cp / 1024, v0: 0, spanU: 0.01, spanV: 0.01, widthPx: 10, heightPx: 14, advance: 999 }),
      sizeBucketOf: () => 0,
    };
    const hybridGlyph = createFontShaperGlyphProvider(provider, { fontSizePx: 16, glyphTable: atlasLike });
    assert.equal(hybridGlyph.getGlyph(1, 65, 0).u0, 65 / 1024);
    assert.notEqual(hybridGlyph.resolveBaseAdvance(1, 65), 999);
  } finally {
    delete globalThis.measureText;
    delete globalThis.OffscreenCanvas;
    provider.dispose();
  }
});

test('createFontMetricsResolver returns kernel fontMetrics object and follows registered fonts and faceIndex', () => {
  const face0 = buildCustomTtf({ unitsPerEm: 1000, ascender: 800, descender: -200, lineGap: 0, charAdvances: { A: 500 } });
  const face1 = buildCustomTtf({ unitsPerEm: 1000, ascender: 1000, descender: -300, lineGap: 0, charAdvances: { A: 500 } });
  const ttc = buildTtc([face0, face1]);
  const resolver = createFontMetricsResolver({ wasmBytes: SHAPER_WASM_BYTES });
  try {
    resolver.registerFont('f0', ttc, { faceIndex: 0 });
    resolver.registerFont('f1', ttc, { faceIndex: 1 });
    const m0 = resolver({ fontKey: 'f0', fontSizePx: 20 });
    const m1 = resolver({ fontKey: 'f1', fontSizePx: 20 });
    closeTo(m0.ascent, 16);
    closeTo(m0.descent, 4);
    closeTo(m0.lineBoxHeight, 20);
    closeTo(m1.ascent, 20);
    closeTo(m1.descent, 6);
    closeTo(m1.lineBoxHeight, 26);
    assert.equal(resolver({ fontKey: 'missing-font' }), null);
  } finally {
    resolver.dispose();
  }
});

test('system fonts (when present) parse and provide advances', (t) => {
  const candidates = [
    ['C:/Windows/Fonts/arial.ttf', 0],
    ['C:/Windows/Fonts/msyh.ttc', 0],
    ['C:/Windows/Fonts/msyh.ttc', 1],
    ['C:/Windows/Fonts/DejaVuSans.ttf', 0],
    ['/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', 0],
    ['/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf', 0],
    ['/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', 0],
  ];
  const present = candidates.filter(([p]) => fs.existsSync(p));
  if (present.length === 0) {
    t.skip('no Windows system font files on this host');
    return;
  }
  const provider = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontSizePx: 16 });
  try {
    present.forEach(([p, fi], idx) => {
      provider.registerFont(`sys-${idx}`, fs.readFileSync(p), { faceIndex: fi, fontFamily: `SysFont${idx}` });
    });
    present.forEach(([_p, _fi], idx) => {
      const w = provider('AV 123', { fontFamily: `SysFont${idx}`, fontSizePx: 16 });
      assert.ok(Number.isFinite(w) && w > 10);
    });
  } finally {
    provider.dispose();
  }
});

// ---------- Round 1 review P1/P2 regression tests ----------

test('R1 P1-1a: direct kerningResolver, toAdvanceResolver spread and getKerning into penRun/measureSlotText give exact 21.6px kerned AV width', () => {
  // A=700, V=750, kern(A,V)=-100 @ upem=1000, size=16px -> 11.2 + 12.0 - 1.6 = 21.6px
  const ttf = buildCustomTtf({ unitsPerEm: 1000, ascender: 800, descender: -200, charAdvances: { A: 700, V: 750 }, kernUnits: { '65,86': -100 } });
  const p = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontBytes: ttf, fontKey: 'av', fontKeyId: 7, fontSizePx: 16 });
  try {
    assert.equal(p.kerningResolver.length, 3);

    const r1 = penRun({ text: 'AV', advancesRef: p.advancesRef, advanceResolverArg: 'fontKeyId_cp', kerningResolver: p.kerningResolver, whiteSpace: 'nowrap' });
    assert.equal(r1.tier, 1);
    closeTo(r1.width, 21.6, 1e-5, 'penRun with direct provider.kerningResolver');

    const r2 = penRun({ text: 'AV', ...p.toAdvanceResolver(), whiteSpace: 'nowrap' });
    assert.equal(r2.tier, 1);
    closeTo(r2.width, 21.6, 1e-5, 'penRun spreading provider.toAdvanceResolver()');

    const r2b = measureSlotText({ fontKeyId: 7, ...p.toAdvanceResolver(), intrinsicWidthIsolation: true, fixedWidth: true, lineHeight: 20 }, 'AV');
    assert.equal(r2b.tier, 1);
    closeTo(r2b.width, 21.6, 1e-5, 'measureSlotText spreading provider.toAdvanceResolver()');

    const r3 = penRun({ text: 'AV', advancesRef: p.advancesRef, advanceResolverArg: 'fontKeyId_cp', kerningResolver: p.getKerning, whiteSpace: 'nowrap' });
    assert.equal(r3.tier, 1);
    closeTo(r3.width, 21.6, 1e-5, 'penRun with direct provider.getKerning as kerningResolver');

    const r4 = penRun({ text: 'AV', advancesRef: p.advancesRef, advanceResolverArg: 'fontKeyId_cp', whiteSpace: 'nowrap' });
    assert.equal(r4.tier, 1);
    closeTo(r4.width, 21.6, 1e-5, 'penRun with provider.advancesRef auto-discovering getKerning');

    const r4b = measureSlotText({ fontKeyId: 7, advancesRef: p.advancesRef, advanceResolverArg: 'fontKeyId_cp', intrinsicWidthIsolation: true, whiteSpace: 'nowrap' }, 'AV');
    assert.equal(r4b.tier, 1);
    closeTo(r4b.width, 21.6, 1e-5, 'measureSlotText with advancesRef: provider.advancesRef auto getKerning');

    const viaCreate = createTextAdvanceProvider({ fontKeyId: 7, advancesRef: p.advancesRef, advanceResolverArg: 'fontKeyId_cp', intrinsicWidthIsolation: true, whiteSpace: 'nowrap' });
    closeTo(viaCreate('AV', {}), 21.6, 1e-5, 'createTextAdvanceProvider over advancesRef: provider.advancesRef');

    // 2-arg manual getKerning(left, right) uses default font and is non-throwing.
    closeTo(p.getKerning(65, 86), -1.6, 1e-5);
    closeTo(p.getKerning(7, 65, 86), -1.6, 1e-5);
  } finally {
    p.dispose();
  }
});

test('R1 P1-1b: createAdvanceCache().getKerning for non-default fontKeyId never throws TypeError, unknown font safe, includeKerning:false respected', () => {
  const ttf = buildCustomTtf({ unitsPerEm: 1000, ascender: 800, descender: -200, charAdvances: { A: 700, V: 750 }, kernUnits: { '65,86': -100 } });
  const p = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontBytes: ttf, fontKey: 'av3', fontKeyId: 3, fontSizePx: 16 });
  try {
    const cache = p.createAdvanceCache();
    assert.doesNotThrow(() => cache.getKerning(3, 65, 86));
    closeTo(cache.getKerning(3, 65, 86), -1.6, 1e-5);
    assert.equal(cache.getKerning(999, 65, 86), 0, 'unknown fontKeyId returns 0 instead of TypeError');
    assert.equal(p.getKerning(999, 65, 86), 0);
    assert.equal(p.getKerning(65, -5), 0);
    assert.equal(p.getKernForFont(999, 65, 86), 0);
    assert.equal(p.getKernForFont(3, 65, 86), Math.fround(-1.6));

    const pen = penRun({ text: 'AV', fontKeyId: 3, advancesRef: cache, advanceResolverArg: 'fontKeyId_cp', kerningResolver: cache._kerningResolver, whiteSpace: 'nowrap' });
    assert.equal(pen.tier, 1);
    closeTo(pen.width, 21.6, 1e-5);
  } finally {
    p.dispose();
  }

  const pNoKern = createFontShaperAdvanceProvider({
    wasmBytes: SHAPER_WASM_BYTES,
    fontBytes: ttf,
    fontKey: 'nokern',
    fontKeyId: 5,
    fontSizePx: 16,
    includeKerning: false,
  });
  try {
    assert.equal(pNoKern.hasKerning, false);
    assert.equal(pNoKern.getKerning(5, 65, 86), 0);
    assert.equal(pNoKern.getKerning(65, 86), 0);
    assert.equal(pNoKern.kern(65, 86, 5), 0);
    assert.equal(pNoKern.kerningResolver(5, 65, 86), 0);
    closeTo(pNoKern.measureRun('AV', { fontSizePx: 16 }).width, 23.2, 1e-5, 'includeKerning:false measureRun has no kern');
    closeTo(pNoKern.measureRun('AV', { fontSizePx: 16, includeKerning: true }).width, 21.6, 1e-5, 'per-call includeKerning:true override wins for explicit measureRun');
  } finally {
    pNoKern.dispose();
  }
});

test('R1 P1-1c: fontKeyId=0 fallback consistent across whole-text, measureRun and per-char paths', () => {
  const ttf = buildHudFixtureFont();
  const p = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontSizePx: 16 });
  try {
    p.registerFont('hud', ttf, { fontSizePx: 16 }); // auto fontKeyId=1, 0 unoccupied
    const byWholeFn = p('AV', { fontKeyId: 0, fontSizePx: 16 });
    const byMeasureRun = p.measureRun('AV', { fontKeyId: 0, fontSizePx: 16 });
    const byPerCharA = p.resolveBaseAdvance(0, 65);
    assert.ok(byMeasureRun.ok);
    assert.ok(Number.isFinite(byWholeFn));
    closeTo(byWholeFn, byMeasureRun.width, 1e-6);
    closeTo(byWholeFn, p('AV', { fontKey: 'hud', fontSizePx: 16 }), 1e-6);
    closeTo(byPerCharA, p.resolveBaseAdvance(byWholeFontId(p), 65), 1e-6);
  } finally {
    p.dispose();
  }
});

function byWholeFontId(p) {
  return p.listFonts()[0].fontKeyId;
}

test('R1 P1-2: TTC faceIndex override switches upem, advance, metrics, unitsPerEm and cmap consistently', () => {
  // face0: upem=1000, ascent=800, desc=-200 -> at 16px ascent=12.8, desc=3.2, lh=16; A=625->10px, no 'B'
  // face1: upem=2000, ascent=1800, desc=-200 -> at 16px ascent=14.4, desc=1.6, lh=16; A=500->4px, B=500->4px
  const face0 = buildCustomTtf({ unitsPerEm: 1000, ascender: 800, descender: -200, charAdvances: { A: 625 } });
  const face1 = buildCustomTtf({ unitsPerEm: 2000, ascender: 1800, descender: -200, charAdvances: { A: 500, B: 500 } });
  const ttc = buildTtc([face0, face1]);
  const p = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES });
  try {
    p.registerFont('ttc0', ttc, { faceIndex: 0, fontKey: 'ttc0', fontSizePx: 16 });
    p.registerFont('ttc1', ttc, { faceIndex: 1, fontKey: 'ttc1', fontSizePx: 16 });

    const directA = p.measureRun('A', { fontKey: 'ttc1', fontSizePx: 16 });
    const overrideA = p.measureRun('A', { fontKey: 'ttc0', faceIndex: 1, fontSizePx: 16 });
    closeTo(directA.width, 4, 1e-5);
    closeTo(overrideA.width, 4, 1e-5, 'upem=2000 scaling denominator used for override');
    closeTo(overrideA.ascent, 14.4, 1e-5);
    closeTo(overrideA.descent, 1.6, 1e-5);
    closeTo(overrideA.lineHeight, directA.lineHeight, 1e-5);
    assert.equal(overrideA.unitsPerEm, 2000);
    assert.equal(overrideA.fontMetrics.unitsPerEm ?? overrideA.unitsPerEm, 2000);
    assert.equal(overrideA.ascent, directA.ascent);
    assert.equal(overrideA.width, directA.width);

    const kern = createFontMetricsResolver(p);
    const fmOverride = kern({ fontKey: 'ttc0', faceIndex: 1, fontSizePx: 16 });
    closeTo(fmOverride.ascent, 14.4, 1e-5);
    closeTo(fmOverride.descent, 1.6, 1e-5);

    // cmap of target face: 'B' exists in face1, missing in face0.
    const bOnFace1 = p.measureRun('B', { fontKey: 'ttc0', faceIndex: 1, fontSizePx: 16, missingGlyphPolicy: 'missing' });
    assert.equal(bOnFace1.ok, true);
    closeTo(bOnFace1.width, 4, 1e-5);
    const bOnFace0 = p.measureRun('B', { fontKey: 'ttc0', faceIndex: 0, fontSizePx: 16, missingGlyphPolicy: 'missing' });
    assert.equal(bOnFace0.ok, false);
    assert.equal(bOnFace0.reason, 'advance-missing');

    assert.ok(Number.isNaN(p('A', { fontKey: 'ttc0', faceIndex: 99, fontSizePx: 16 })));
  } finally {
    p.dispose();
  }
});

test('R1 P1-2b: real msyh.ttc faceIndex:1 override matches directly registered face 1 (ascent=16.25)', (t) => {
  const p = 'C:/Windows/Fonts/msyh.ttc';
  if (!fs.existsSync(p)) {
    t.skip('msyh.ttc not present');
    return;
  }
  const bytes = fs.readFileSync(p);
  const bridge = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES });
  try {
    bridge.registerFont('ms0', bytes, { faceIndex: 0, fontSizePx: 16 });
    bridge.registerFont('ms1', bytes, { faceIndex: 1, fontSizePx: 16 });
    const direct = bridge.measureRun('中A', { fontKey: 'ms1', fontSizePx: 16 });
    const over = bridge.measureRun('中A', { fontKey: 'ms0', faceIndex: 1, fontSizePx: 16 });
    closeTo(direct.ascent, 16.25, 1e-4);
    closeTo(over.ascent, 16.25, 1e-4);
    assert.equal(over.width, direct.width);
    assert.equal(over.ascent, direct.ascent);
    assert.equal(over.descent, direct.descent);
    assert.equal(over.lineHeight, direct.lineHeight);
    assert.equal(over.unitsPerEm, direct.unitsPerEm);
  } finally {
    bridge.dispose();
  }
});

test('R1 P1-3: bounded shared instance pool — 50 font sizes create <=2 wasm instances per entry and exact values', () => {
  const ttf = buildCustomTtf({ unitsPerEm: 1000, ascender: 800, descender: -200, charAdvances: { A: 500, '中': 1000 } });
  const bridge = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES });
  try {
    bridge.registerFont('pool-font', ttf, { fontSizePx: 16 });
    const entry = bridge._bridgeCore.entries[0];
    assert.ok(entry.wasmInstanceCount <= 1, `entry creates at most 1 instance during registration, got ${entry.wasmInstanceCount}`);
    for (let size = 10; size < 60; size += 1) {
      const rA = bridge.measureRun('A', { fontKey: 'pool-font', fontSizePx: size });
      const rCjk = bridge.measureRun('中', { fontKey: 'pool-font', fontSizePx: size });
      closeTo(rA.width, (500 * size) / 1000, 1e-4, `A at ${size}px`);
      closeTo(rCjk.width, (1000 * size) / 1000, 1e-4, `CJK at ${size}px`);
      closeTo(rA.fontMetrics.ascent, (800 * size) / 1000, 1e-4, `ascent at ${size}px`);
    }
    assert.ok(entry.wasmInstanceCount <= 2, `entry wasm instance count must stay <= 2 after 50 sizes, got ${entry.wasmInstanceCount}`);
    assert.ok(bridge.createdInstanceCount <= 2, `bridge total created instances <= 2, got ${bridge.createdInstanceCount}`);
  } finally {
    bridge.dispose();
  }
});

test('R1 P1-3b: real msyh.ttc (18.8MB) 5 sizes external memory delta stays well below 60MB', (t) => {
  const p = 'C:/Windows/Fonts/msyh.ttc';
  if (!fs.existsSync(p)) {
    t.skip('msyh.ttc not present');
    return;
  }
  const bytes = fs.readFileSync(p);
  const bridge = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES });
  try {
    bridge.registerFont('msyh', bytes, { fontSizePx: 16 });
    forceFullGc();
    const before = process.memoryUsage().external;
    for (const size of [16, 17, 18, 19, 20]) {
      const r = bridge.measureRun('中', { fontKey: 'msyh', fontSizePx: size });
      assert.ok(r.ok && Number.isFinite(r.width));
    }
    forceFullGc();
    const after = process.memoryUsage().external;
    const deltaMb = (after - before) / (1024 * 1024);
    const rssDeltaMb = (process.memoryUsage().rss) / (1024 * 1024);
    assert.ok(bridge._bridgeCore.entries[0].wasmInstanceCount <= 2);
    console.log(`[M79 memory check] msyh 5 sizes external delta=${deltaMb.toFixed(2)} MB, total rss=${rssDeltaMb.toFixed(2)} MB, entry wasm instances=${bridge._bridgeCore.entries[0].wasmInstanceCount}`);
    assert.ok(deltaMb < 60, `external memory delta after 5 font sizes must be < 60 MB, got ${deltaMb.toFixed(2)} MB`);
  } finally {
    bridge.dispose();
  }
});

test('R1 P1-4a: missingGlyphPolicy missing/fallback work in real measureSlotText per-char path', () => {
  const latin = buildCustomTtf({ unitsPerEm: 1000, glyph0Advance: 400, charAdvances: { A: 600 } });
  const cjk = buildCustomTtf({ unitsPerEm: 1000, glyph0Advance: 500, charAdvances: { 中: 1000, A: 600 } });

  const pMissing = createFontShaperAdvanceProvider({
    wasmBytes: SHAPER_WASM_BYTES,
    fontBytes: latin,
    fontKey: 'latin',
    fontKeyId: 3,
    fontSizePx: 16,
    missingGlyphPolicy: 'missing',
  });
  try {
    pMissing.registerFont('cjk', cjk, { fontKey: 'cjk', fontKeyId: 4, fontSizePx: 16 });
    assert.equal(pMissing.resolveBaseAdvance(3, 0x4e2d), undefined, 'missing policy per-char returns undefined for unmapped cp');
    assert.ok(Number.isFinite(pMissing.resolveBaseAdvance(3, 65)));

    const mMiss = measureSlotText({
      fontKeyId: 3,
      advancesRef: pMissing.advancesRef,
      advanceResolverArg: 'fontKeyId_cp',
      whiteSpace: 'nowrap',
      intrinsicWidthIsolation: true,
    }, '中');
    assert.equal(mMiss.tier, 2, 'missing glyph must fall back to L2, not L1 glyph0');
    assert.equal(mMiss.reason, 'advance-missing');
    assert.equal(mMiss.usedMeasureText, false);

    const viaCreate = createTextAdvanceProvider({
      fontKeyId: 3,
      advancesRef: pMissing.advancesRef,
      advanceResolverArg: 'fontKeyId_cp',
      whiteSpace: 'nowrap',
      intrinsicWidthIsolation: true,
    });
    assert.ok(Number.isNaN(viaCreate('中', {})), 'missing glyph in createTextAdvanceProvider returns NaN');
  } finally {
    pMissing.dispose();
  }

  const pFallback = createFontShaperAdvanceProvider({
    wasmBytes: SHAPER_WASM_BYTES,
    fontBytes: latin,
    fontKey: 'latin',
    fontKeyId: 3,
    fontSizePx: 16,
    missingGlyphPolicy: 'fallback',
  });
  try {
    pFallback.registerFont('cjk', cjk, { fontKey: 'cjk', fontKeyId: 4, fontSizePx: 16 });
    assert.equal(pFallback.resolveBaseAdvance(3, 0x4e2d), 16, 'fallback per-char returns CJK fallback advance 16px');
    assert.equal(pFallback.measureRun('中', { fontKeyId: 3, fontSizePx: 16 }).width, 16);

    const mFb = measureSlotText({
      fontKeyId: 3,
      advancesRef: pFallback.advancesRef,
      advanceResolverArg: 'fontKeyId_cp',
      whiteSpace: 'nowrap',
      intrinsicWidthIsolation: true,
      lineHeight: 20,
    }, 'A中');
    assert.equal(mFb.tier, 1);
    closeTo(mFb.width, 9.6 + 16, 1e-5, 'measureSlotText per-char fallback gives A(9.6) + 中(16) = 25.6px');
    assert.equal(mFb.usedMeasureText, false);
  } finally {
    pFallback.dispose();
  }
});

test('R1 P1-4b: forFontSize / registerFontForSize scale per-char advances to target fontSize, fontKerning:none forwarded', () => {
  const ttf = buildCustomTtf({ unitsPerEm: 1000, ascender: 800, descender: -200, charAdvances: { A: 700, V: 750 }, kernUnits: { '65,86': -80 } });
  // At 24px: A=16.8px, V=18px, kern=-1.92px. At 16px: A=11.2px, V=12px, kern=-1.28px.
  const p24 = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontBytes: ttf, fontKey: 'hud24', fontKeyId: 9, fontSizePx: 24 });
  try {
    closeTo(p24.resolveBaseAdvance(9, 65), 16.8, 1e-5);
    const p16 = p24.forFontSize(16);
    closeTo(p16.resolveBaseAdvance(9, 65), 11.2, 1e-5, 'forFontSize(16) per-char A = 11.2px');
    closeTo(p16.measureRun('AV').baseAdvances[0], 11.2, 1e-5);

    const slotAt16 = measureSlotText({
      fontKeyId: 9,
      fontSizePx: 16,
      advancesRef: p16.advancesRef,
      advanceResolverArg: 'fontKeyId_cp',
      kerningResolver: p16.kerningResolver,
      whiteSpace: 'nowrap',
      intrinsicWidthIsolation: true,
    }, 'AV');
    assert.equal(slotAt16.tier, 1);
    closeTo(slotAt16.width, 21.92, 1e-5, 'forFontSize(16) penRun AV = 11.2 + 12 - 1.28 = 21.92px');

    const slotRaw24 = measureSlotText({
      fontKeyId: 9,
      advancesRef: p24.advancesRef,
      advanceResolverArg: 'fontKeyId_cp',
      whiteSpace: 'nowrap',
      intrinsicWidthIsolation: true,
    }, 'AV');
    closeTo(slotRaw24.width, 16.8 + 18 - 1.92, 1e-4, 'advancesRef object auto-discovers kern for AV');

    // registerFontForSize binds a separate fontKeyId at exact target size.
    p24.registerFontForSize('hud16-key', ttf, 16, { fontKeyId: 10, fontSizePx: 16 });
    closeTo(p24.resolveBaseAdvance(10, 65), 11.2, 1e-5);

    // fontKerning: 'none' forwarded in whole-text callable mode and equals measureRun.
    const p = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontBytes: ttf, fontKey: 'kn', fontSizePx: 16 });
    try {
      const wWhole = p('AV', { fontKerning: 'none' });
      const wRun = p.measureRun('AV', { fontKerning: 'none' }).width;
      assert.ok(Number.isFinite(wWhole));
      closeTo(wWhole, wRun, 1e-6);
      closeTo(wWhole, 11.2 + 12.0, 1e-5);
      closeTo(p('AV', { fontKerning: 'normal' }), 11.2 + 12.0 - 1.28, 1e-5);
    } finally {
      p.dispose();
    }
  } finally {
    p24.dispose();
  }
});

test('R1 P2-1: lineHeight string CSS units (1.5, 150%, 24px, 1.5em) and fallback to normalLineHeight', async () => {
  const provider = createFontShaperAdvanceProvider({
    wasmBytes: SHAPER_WASM_BYTES,
    fontBytes: buildHudFixtureFont(),
    fontSizePx: 16,
    lineHeight: 20,
  });
  const session = await createAuditKernelSession(KERNEL_WASM_BYTES);
  try {
    for (const [input, expectedPx] of [['1.5', 24], ['150%', 24], ['24px', 24], ['1.5em', 24], ['normal', null], ['bogus-unit', null]]) {
      const bundle = provider.buildTextBundle('line one\nline two', { fontSizePx: 16, lineHeight: input });
      if (expectedPx !== null) {
        closeTo(bundle.fontMetrics.lineBoxHeight, expectedPx, 1e-5, `lineHeight ${input} -> ${expectedPx}px`);
        assert.ok(bundle.fontMetrics.lineAscent > 0);
      } else {
        closeTo(bundle.fontMetrics.lineBoxHeight, bundle.fontMetrics.normalLineHeight, 1e-5, 'unrecognized lineHeight falls back to normalLineHeight');
        assert.ok(bundle.fontMetrics.lineAscent > 0);
      }
      const res = session.mountTree(`lh-${String(input).replace(/\W/g, '')}`, {
        viewport: { width: 400, height: 300, dpr: 1 },
        nodes: [{ key: 'p', tag: 'div', style: { display: 'block', width: '200px', fontSize: '16px' }, textBundle: bundle }],
      });
      assert.equal(res.status, 0);
      assert.ok(res.boxesSoA.h[0] > 0);
    }
  } finally {
    session.disposeAll();
    provider.dispose();
  }
});

test('R1 P2-2: explicit lineHeight syncs primary fields; buildTextBundleFromShaper merges 3rd/4th-arg bundleOptions; createFontMetricsResolver merges options on existing provider', async () => {
  const provider = createFontShaperAdvanceProvider({
    wasmBytes: SHAPER_WASM_BYTES,
    fontBytes: buildHudFixtureFont(),
    fontFamily: 'Hud Sans',
    fontKey: 'hud',
    fontSizePx: 16,
  });
  const session = await createAuditKernelSession(KERNEL_WASM_BYTES);
  try {
    const b1 = buildTextBundleFromShaper('A line of text that wraps into five lines inside a narrow box for measurement.', { fontFamily: 'Hud Sans', fontSizePx: 16 }, provider, { lineHeight: 30 });
    assert.equal(b1.fontMetrics.lineBoxHeight, 30);
    closeTo(b1.fontMetrics.lineAscent, Math.fround((30 - b1.fontMetrics.normalLineHeight) / 2 + b1.fontMetrics.ascent), 1e-5);
    assert.equal(b1.fontMetrics.primaryLineAscent, b1.fontMetrics.lineAscent);
    assert.equal(b1.fontMetrics.primaryNormalLineHeight, b1.fontMetrics.lineBoxHeight);

    const b2 = buildTextBundleFromShaper('hello world 中文', { fontFamily: 'Hud Sans', fontSizePx: 16, provider }, { lineHeight: '1.5' });
    assert.equal(b2.fontMetrics.lineBoxHeight, 24, '3rd-arg plain options with no fontBytes/shaper treated as bundle options');

    const b3 = buildTextBundleFromShaper('hello world', { fontFamily: 'Hud Sans', fontSizePx: 16 }, provider, { lineHeight: 40, metricsRev: 3 });
    assert.equal(b3.fontMetrics.lineBoxHeight, 40);
    assert.equal(b3.metricsRev, 3);

    const resolver = createFontMetricsResolver(provider, { lineHeight: 24 });
    try {
      const m = resolver({ fontFamily: 'Hud Sans', fontSizePx: 16 });
      assert.equal(m.lineBoxHeight, 24);
      closeTo(m.lineAscent, (24 - m.normalLineHeight) / 2 + m.ascent, 1e-4);
    } finally {
      // do not dispose the shared underlying provider via derived resolver
    }

    // 5 explicit lines in pre whitespace with lineHeight override -> exact 5 * 20 = 100px box height.
    const text5 = 'one\ntwo\nthree\nfour\nfive';
    const b5 = provider.buildTextBundle(text5, { fontFamily: 'Hud Sans', fontSizePx: 16, whiteSpace: 'pre', lineHeight: 20 }, { lineHeight: 20 });
    const res = session.mountTree('five-lines', {
      viewport: { width: 400, height: 300, dpr: 1 },
      nodes: [{ key: 'p', tag: 'div', style: { display: 'block', width: '200px', fontSize: '16px', lineHeight: '20px', whiteSpace: 'pre' }, textBundle: b5 }],
    });
    assert.equal(res.status, 0);
    closeTo(res.boxesSoA.h[0], 100, 0.5, `5 explicit lines at lineHeight 20px -> 100px height, lineCount=${res.boxesSoA.lineCount[0]}`);
  } finally {
    session.disposeAll();
    provider.dispose();
  }
});

// ---------- Round 2 review P1/P2 regression tests ----------

test('R2 P1-1a: callable provider behavior matrix — bare advancesRef/advanceProvider NEVER returns un-kerned tier=1; kern-aware forms give 21.6px', () => {
  const ttf = buildCustomTtf({ unitsPerEm: 1000, ascender: 800, descender: -200, charAdvances: { A: 700, V: 750 }, kernUnits: { '65,86': -100 } });
  const p = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontBytes: ttf, fontKey: 'av7', fontKeyId: 7, fontSizePx: 16 });
  try {
    // a) ...provider.toAdvanceResolver()
    const aPen = penRun({ text: 'AV', ...p.toAdvanceResolver(), whiteSpace: 'nowrap' });
    assert.equal(aPen.tier, 1);
    closeTo(aPen.width, 21.6, 1e-5);
    assert.equal(aPen.x[0], 0);
    closeTo(aPen.x[1], 9.6, 1e-5);
    const aSlot = measureSlotText({ fontKeyId: 7, ...p.toAdvanceResolver(), whiteSpace: 'nowrap', intrinsicWidthIsolation: true }, 'AV');
    assert.equal(aSlot.tier, 1);
    closeTo(aSlot.width, 21.6, 1e-5);

    // b1) advancesRef: provider (bare callable) — must NOT silently emit un-kerned L1 width; falls to tier 2 advance-missing.
    const b1Pen = penRun({ text: 'AV', advancesRef: p, advanceResolverArg: 'fontKeyId_cp', whiteSpace: 'nowrap' });
    assert.equal(b1Pen.tier, 2, 'bare callable advancesRef must refuse L1 when kerning enabled and prevCp unknown');
    assert.equal(b1Pen.reason, 'advance-missing');
    const b1Slot = measureSlotText({ fontKeyId: 7, advancesRef: p, advanceResolverArg: 'fontKeyId_cp', whiteSpace: 'nowrap', intrinsicWidthIsolation: true }, 'AV');
    assert.equal(b1Slot.tier, 2);
    assert.equal(b1Slot.reason, 'advance-missing');

    // b1b) explicit advanceResolverArg omitted (default ch): bare callable also refuses tier 1
    const b1DefaultKind = penRun({ text: 'AV', advancesRef: p, whiteSpace: 'nowrap' });
    assert.equal(b1DefaultKind.tier, 2);
    assert.equal(b1DefaultKind.reason, 'advance-missing');

    // b2) advancesRef: provider.advancesRef (object view)
    const b2Pen = penRun({ text: 'AV', advancesRef: p.advancesRef, advanceResolverArg: 'fontKeyId_cp', whiteSpace: 'nowrap' });
    assert.equal(b2Pen.tier, 1);
    closeTo(b2Pen.width, 21.6, 1e-5);
    const b2Slot = measureSlotText({ fontKeyId: 7, advancesRef: p.advancesRef, advanceResolverArg: 'fontKeyId_cp', whiteSpace: 'nowrap', intrinsicWidthIsolation: true }, 'AV');
    assert.equal(b2Slot.tier, 1);
    closeTo(b2Slot.width, 21.6, 1e-5);

    // b3) measureSlotText({ advanceProvider: provider }) bare callable -> tier 2 (never wrong L1 width).
    const b3Slot = measureSlotText({ fontKeyId: 7, advanceProvider: p, advanceResolverArg: 'fontKeyId_cp', whiteSpace: 'nowrap', intrinsicWidthIsolation: true }, 'AV');
    assert.equal(b3Slot.tier, 2);
    assert.equal(b3Slot.reason, 'advance-missing');
    // With providerKind:'text' pen-run intentionally rejects whole-text provider with its documented reason.
    const b3WholeSlot = measureSlotText({ fontKeyId: 7, advanceProvider: p, providerKind: 'text', whiteSpace: 'nowrap', intrinsicWidthIsolation: true }, 'AV');
    assert.equal(b3WholeSlot.tier, 2);
    assert.equal(b3WholeSlot.reason, 'whole-text-provider-not-char-advance');
    // Whole-text callable invoked as M20 (text, ctx) directly returns kerned 21.6px width.
    closeTo(p('AV', { fontSizePx: 16 }), 21.6, 1e-5, 'whole-text callable default returns kerned width');

    // b4) createTextAdvanceProvider({ advanceProvider: provider }) bare callable -> returns NaN (fallback).
    const b4Provider = createTextAdvanceProvider({ fontKeyId: 7, advanceProvider: p, advanceResolverArg: 'fontKeyId_cp', whiteSpace: 'nowrap', intrinsicWidthIsolation: true });
    assert.ok(Number.isNaN(b4Provider('AV', {})), 'createTextAdvanceProvider on bare callable provider returns NaN');
    const b4ObjectProvider = createTextAdvanceProvider({ fontKeyId: 7, advancesRef: p.advancesRef, advanceResolverArg: 'fontKeyId_cp', whiteSpace: 'nowrap', intrinsicWidthIsolation: true });
    closeTo(b4ObjectProvider('AV', {}), 21.6, 1e-5);

    // c1/c2) explicit kerningResolver: provider.kerningResolver or provider.getKerning
    const c1 = penRun({ text: 'AV', advancesRef: p.advancesRef, advanceResolverArg: 'fontKeyId_cp', kerningResolver: p.kerningResolver, whiteSpace: 'nowrap' });
    assert.equal(c1.tier, 1);
    closeTo(c1.width, 21.6, 1e-5);
    const c2 = measureSlotText({ fontKeyId: 7, advancesRef: p.advancesRef, advanceResolverArg: 'fontKeyId_cp', kerningResolver: p.getKerning, whiteSpace: 'nowrap', intrinsicWidthIsolation: true }, 'AV');
    assert.equal(c2.tier, 1);
    closeTo(c2.width, 21.6, 1e-5);

    // penRunSpec convenience getter / toPenRunSpec method
    const d1 = penRun({ text: 'AV', ...p.penRunSpec, whiteSpace: 'nowrap' });
    assert.equal(d1.tier, 1);
    closeTo(d1.width, 21.6, 1e-5);
    const d2 = penRun(p.toPenRunSpec('AV', { whiteSpace: 'nowrap' }));
    assert.equal(d2.tier, 1);
    closeTo(d2.width, 21.6, 1e-5);

    // includeKerning:false bare callable advancesRef is valid L1 (no kern to lose) -> 23.2px tier 1.
    const pNoKern = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontBytes: ttf, fontKeyId: 8, fontSizePx: 16, includeKerning: false });
    try {
      const rNoKern = penRun({ text: 'AV', advancesRef: pNoKern, advanceResolverArg: 'fontKeyId_cp', whiteSpace: 'nowrap' });
      assert.equal(rNoKern.tier, 1);
      closeTo(rNoKern.width, 23.2, 1e-5);
    } finally {
      pNoKern.dispose();
    }

    // p.kern length=2 convention
    assert.equal(p.kern.length, 2);
    closeTo(p.kern(65, 86), -1.6, 1e-5);
    closeTo(p.kern(65, 86, 7), -1.6, 1e-5, 'extra args ignored by length-2 kern');
    closeTo(p.getKernForFont(7, 65, 86), -1.6, 1e-5);
  } finally {
    p.dispose();
  }
});

test('R2 P1-1b: createFontShaperGlyphProvider works with M53 packTextRun, resolveKernDelta and createTextSlotPacker with kerned 21.6px', () => {
  const ttf = buildCustomTtf({ unitsPerEm: 1000, ascender: 800, descender: -200, charAdvances: { A: 700, V: 750 }, kernUnits: { '65,86': -100 } });
  const p = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontBytes: ttf, fontKey: 'av-gp', fontKeyId: 7, fontSizePx: 16 });
  try {
    const gp = createFontShaperGlyphProvider(p, { fontKeyId: 7 });
    assert.equal(gp.getKerning.length, 2);
    assert.equal(gp.kern.length, 2);
    closeTo(resolveKernDelta(gp, 7, 65, 86), -1.6, 1e-5);
    closeTo(gp.getKerning(65, 86), -1.6, 1e-5);

    const target = new Float32Array(64 * 32);
    const packed = packTextRun({ text: 'AV', fontKeyId: 7, fontSizePx: 16 }, gp, { targetF32: target });
    assert.equal(packed.tier, 1);
    assert.equal(packed.reason, 'ok');
    closeTo(packed.width, 21.6, 1e-5, 'packTextRun AV kerned width = 21.6');
    assert.equal(packed.pen.x.length, 2);
    closeTo(packed.pen.x[1], 9.6, 1e-5, 'second glyph x = 11.2 - 1.6 = 9.6px');
    assert.equal(packed.measureTextCalls, 0);
    assert.equal(packed.kernelSteps, 0);

    const slotPacker = createTextSlotPacker({
      slotByteOffsetInPool: 0,
      target: { f32: new Float32Array(64 * 32), poolByteOffset: 0 },
      fixedWidthPx: 120,
      maxGlyphs: 8,
      glyphProvider: gp,
      fontKeyId: 7,
      fontSizePx: 16,
      lineHeightPx: 20,
    });
    const slotRes = slotPacker.update('AV');
    assert.equal(slotRes.tier, 1);
    closeTo(slotRes.pack.width, 21.6, 1e-5);
    closeTo(slotRes.pack.pen.x[1], 9.6, 1e-5, 'slot packer second glyph x = 9.6px');
    assert.equal(slotRes.measureTextCalls, 0);
    assert.equal(slotRes.kernelSteps, 0);

    // Also without explicit opts.fontKeyId: defaults to provider.defaultFontKeyId
    const gpDefault = createFontShaperGlyphProvider(p);
    closeTo(resolveKernDelta(gpDefault, p.defaultFontKeyId, 65, 86), -1.6, 1e-5);
  } finally {
    p.dispose();
  }
});

test('R2 P1-2: numeric lineHeight 1.5 follows CSS/kernel 0<n<4 factor rule identically to string 1.5 in M71 mountTree', async () => {
  const provider = createFontShaperAdvanceProvider({
    wasmBytes: SHAPER_WASM_BYTES,
    fontBytes: buildHudFixtureFont(),
    fontSizePx: 16,
  });
  const session = await createAuditKernelSession(KERNEL_WASM_BYTES);
  try {
    const text = 'alpha beta gamma delta epsilon zeta\nsecond line';
    const bNum = buildTextBundleFromShaper(text, { fontSizePx: 16, lineHeight: 1.5 }, provider);
    const bStr = buildTextBundleFromShaper(text, { fontSizePx: 16, lineHeight: '1.5' }, provider);
    closeTo(bNum.fontMetrics.lineBoxHeight, 24, 1e-5);
    closeTo(bNum.fontMetrics.lineAscent, 16, 1e-4, 'lineAscent = (24-17.6)/2 + 12.8 = 16');
    assert.equal(bNum.fontMetrics.lineBoxHeight, bStr.fontMetrics.lineBoxHeight);
    assert.equal(bNum.fontMetrics.lineAscent, bStr.fontMetrics.lineAscent);
    assert.equal(bNum.fontMetrics.primaryLineAscent, bStr.fontMetrics.primaryLineAscent);
    assert.equal(bNum.fontMetrics.primaryNormalLineHeight, bStr.fontMetrics.primaryNormalLineHeight);

    for (const [label, lh] of [['numeric', 1.5], ['string', '1.5']]) {
      const b = buildTextBundleFromShaper(text, { fontSizePx: 16, lineHeight: lh }, provider);
      const res = session.mountTree('lh-15-' + label, {
        viewport: { width: 600, height: 400, dpr: 1 },
        nodes: [{ key: 'p', tag: 'div', style: { display: 'block', width: '400px', fontSize: '16px', whiteSpace: 'pre' }, textBundle: b }],
      });
      assert.equal(res.status, 0);
      closeTo(res.boxesSoA.h[0], 48, 0.5, label + ': 2 lines at 24px -> height 48');
      closeTo(res.boxesSoA.baselineY[0], 16, 0.5, label + ': first baseline at 16');
      if (label === 'numeric') {
        globalThis.__m79NumericBaseline = res.boxesSoA.baselineY[0];
        globalThis.__m79NumericHeight = res.boxesSoA.h[0];
      } else {
        assert.equal(res.boxesSoA.baselineY[0], globalThis.__m79NumericBaseline, 'numeric vs string 1.5 baseline exact match');
        assert.equal(res.boxesSoA.h[0], globalThis.__m79NumericHeight, 'numeric vs string 1.5 box height exact match');
      }
    }
    delete globalThis.__m79NumericBaseline;
    delete globalThis.__m79NumericHeight;

    // Explicit >=4 numeric still treated as px, and explicit '2px' string treated as px.
    assert.equal(buildTextBundleFromShaper('x', { fontSizePx: 16, lineHeight: 24 }, provider).fontMetrics.lineBoxHeight, 24);
    assert.equal(buildTextBundleFromShaper('x', { fontSizePx: 16, lineHeight: '2px' }, provider).fontMetrics.lineBoxHeight, 2);
  } finally {
    session.disposeAll();
    provider.dispose();
  }
});

test('R2 P2-a: derived views dispose() never destroys root provider core', () => {
  const ttf = buildHudFixtureFont();
  const p = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES, fontBytes: ttf, fontFamily: 'Hud Sans', fontKey: 'hud', fontSizePx: 16 });
  const view16 = p.forFontSize(16);
  const resolver = createFontMetricsResolver(p, { lineHeight: 24 });
  try {
    view16.dispose();
    resolver.dispose();
    view16.dispose();
    resolver.dispose();
    assert.doesNotThrow(() => p.measureRun('A', { fontFamily: 'Hud Sans', fontSizePx: 16 }));
    assert.ok(p.measureRun('A', { fontFamily: 'Hud Sans', fontSizePx: 16 }).ok);
    closeTo(p('A', { fontFamily: 'Hud Sans', fontSizePx: 16 }), p.measureRun('A', { fontFamily: 'Hud Sans', fontSizePx: 16 }).width, 1e-6);
    assert.equal(resolver({ fontFamily: 'Hud Sans', fontSizePx: 16 }).lineBoxHeight, 24, 'resolver still works after its own no-op dispose');
  } finally {
    p.dispose();
  }
  // Root provider disposal still disposes the core
  assert.throws(() => p.measureRun('A', { fontSizePx: 16 }), /disposed/i);
});

test('R2 P2-b: TTC faceIndex override per-char kerningResolver uses registered face kern; whole-text measureRun uses target face kern', () => {
  // face0 has no kern; face1 (upem 2000) has kern(A,B) = -200 units = -1.6px at 16px.
  const f0 = buildCustomTtf({ unitsPerEm: 2000, charAdvances: { A: 500, B: 500 } });
  const f1 = buildCustomTtf({ unitsPerEm: 2000, charAdvances: { A: 500, B: 500 }, kernUnits: { '65,66': -200 } });
  const ttc = buildTtc([f0, f1]);
  const p = createFontShaperAdvanceProvider({ wasmBytes: SHAPER_WASM_BYTES });
  try {
    p.registerFont('t0', ttc, { faceIndex: 0, fontKeyId: 11, fontSizePx: 16 });
    // Whole-text measureRun with faceIndex:1 computes target face kern (-1.6px): 4 + 4 - 1.6 = 6.4px.
    closeTo(p.measureRun('AB', { fontKey: 't0', faceIndex: 1, fontSizePx: 16 }).width, 6.4, 1e-5);
    // Per-char kerningResolver(fk, l, r) is bound to registered face (documented contract).
    assert.equal(p.kerningResolver(11, 65, 66), 0);
  } finally {
    p.dispose();
  }
});

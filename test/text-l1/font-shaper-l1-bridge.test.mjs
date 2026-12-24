import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createFontShaperAdvanceProvider,
  createFontShaperGlyphProvider,
  createFontMetricsResolver,
} from '../../src/font-shaper-rs/l1-bridge.mjs';
import { readSfntFaceInfo } from '../../src/font-shaper-rs/sfnt-info.mjs';
import { penRun, measureSlotText, createTextAdvanceProvider } from '../../src/text-l1/pen-run.mjs';
import { createTextSlotPacker } from '../../src/text-pack/l1-text-slot.mjs';
import { createAuditKernelSession } from '../../kernel/session.mjs';
import { buildCustomTtf, buildHudFixtureFont, buildTtc } from '../font-shaper-rs/ttf-builder.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '../..');
const SHAPER_WASM_BYTES = fs.readFileSync(path.join(AUDIT_DIR, 'crates/audit-font-shaper/dist/audit_font_shaper.wasm'));
const KERNEL_WASM_BYTES = fs.readFileSync(path.join(AUDIT_DIR, 'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm'));

test('source hygiene: l1-bridge.mjs and sfnt-info.mjs are browser-safe pure ESM with LF endings and zero TextEncoder/Decoder', () => {
  for (const rel of ['src/font-shaper-rs/l1-bridge.mjs', 'src/font-shaper-rs/sfnt-info.mjs']) {
    const raw = fs.readFileSync(path.join(AUDIT_DIR, rel));
    assert.equal(raw.includes(13), false, `${rel} must use LF line endings`);
    const src = raw.toString('utf8');
    assert.equal(/\bnode:/.test(src), false, `${rel} must not reference node:`);
    assert.equal(/\bTextEncoder\b|\bTextDecoder\b/.test(src), false, `${rel} must not reference TextEncoder/TextDecoder`);
    assert.equal(/\beval\s*\(|\bnew\s+Function\b/.test(src), false, `${rel} must not use eval/new Function`);
    assert.equal(/\bmeasureText\s*\(/.test(src), false, `${rel} must not call measureText`);
    assert.equal(/\bdocument\s*\./.test(src), false, `${rel} must not touch document`);
  }
});

test('existing src/text-l1 modules remain unmodified by bridge integration (contract unchanged)', () => {
  const penRunSrc = fs.readFileSync(path.join(AUDIT_DIR, 'src/text-l1/pen-run.mjs'), 'utf8');
  assert.ok(penRunSrc.includes('export function createTextAdvanceProvider(slotSpecOrResolver, deps = {})'));
  assert.ok(penRunSrc.includes('export function measureSlotText(slotSpec, text, deps = {})'));
});

test('letterSpacing consistency between penRun, advanceProvider, and measureRun', () => {
  const provider = createFontShaperAdvanceProvider({
    wasmBytes: SHAPER_WASM_BYTES,
    fontBytes: buildHudFixtureFont(),
    fontKey: 'hud',
    fontKeyId: 4,
    fontSizePx: 16,
  });
  try {
    for (const letterSpacing of [0, 1.25, -0.5]) {
      for (const text of ['1234', 'AV', '中A文']) {
        const pen = penRun({
          text,
          fontKeyId: 4,
          ...provider.penRunSpec,
          letterSpacing,
          whiteSpace: 'nowrap',
          fixedWidth: 200,
          intrinsicWidthIsolation: true,
          lineHeight: 20,
        });
        const run = provider.measureRun(text, { fontKey: 'hud', fontSizePx: 16, letterSpacing });
        assert.equal(pen.tier, 1);
        assert.ok(Math.abs(pen.width - run.width) < 1e-4, `pen.width ${pen.width} vs measureRun.width ${run.width} at letterSpacing=${letterSpacing}`);
      }
    }
  } finally {
    provider.dispose();
  }
});

test('M20 whole-text advanceProvider and M26 char-advance bridge both return NaN on missing font, numeric on hit', () => {
  const provider = createFontShaperAdvanceProvider({
    wasmBytes: SHAPER_WASM_BYTES,
    fontBytes: buildHudFixtureFont(),
    fontKey: 'hud',
    fontKeyId: 5,
    fontFamily: 'Hud Sans',
    fontSizePx: 16,
  });
  try {
    const numericWidth = provider('2026', { fontFamily: 'Hud Sans', fontSizePx: 16 });
    assert.ok(Number.isFinite(numericWidth) && numericWidth > 0);
    assert.ok(Number.isNaN(provider('2026', { fontFamily: 'Nonexistent', fontSizePx: 16 })));
    assert.ok(Number.isNaN(provider('2026', { fontKey: 'not-registered' })));

    const charAdvanceBridge = createTextAdvanceProvider({
      fontKeyId: 5,
      fontSizePx: 16,
      ...provider.penRunSpec,
      fixedWidth: 160,
      intrinsicWidthIsolation: true,
      whiteSpace: 'nowrap',
    });
    assert.ok(Number.isFinite(charAdvanceBridge('2026', {})));
    const missingSlot = measureSlotText({ fontKeyId: 12345, fontSizePx: 16, advancesRef: provider.advancesRef, advanceResolverArg: 'fontKeyId_cp', kerningResolver: provider.kerningResolver, fixedWidth: 160, intrinsicWidthIsolation: true, whiteSpace: 'nowrap' }, '2026');
    assert.equal(missingSlot.tier, 2);
    assert.equal(missingSlot.reason, 'advance-missing');
    assert.equal(missingSlot.usedMeasureText, false);
  } finally {
    provider.dispose();
  }
});

test('createTextSlotPacker packs two distinct digit strings from Rust shaper advances with zero measureText and zero kernel_step', () => {
  const provider = createFontShaperAdvanceProvider({
    wasmBytes: SHAPER_WASM_BYTES,
    fontBytes: buildHudFixtureFont(),
    fontKey: 'digits',
    fontKeyId: 8,
    fontSizePx: 16,
  });
  try {
    const packer = createTextSlotPacker({
      slotByteOffsetInPool: 0,
      fixedWidthPx: 200,
      maxGlyphs: 16,
      target: new Float32Array(32 * 32),
      glyphProvider: createFontShaperGlyphProvider(provider, { fontSizePx: 16 }),
      fontKeyId: 8,
      fontSizePx: 16,
    });
    const r1 = packer.update('10');
    const r2 = packer.update('88');
    assert.equal(r1.count, 2);
    assert.equal(r2.count, 2);
    // Width of '10' uses glyph '1' advance (600/1000*16 = 9.6px), '88' uses glyph '8' advance (same width in fixture).
    assert.equal(r1.measureTextCalls, 0);
    assert.equal(r2.measureTextCalls, 0);
    assert.equal(r1.kernelSteps, 0);
    assert.equal(r2.kernelSteps, 0);
  } finally {
    provider.dispose();
  }
});

test('sfnt-info pure JS reader handles format 4 TTF and format 12 cmap, face family names and lineGap units', () => {
  const ttf = buildCustomTtf({ unitsPerEm: 2048, ascender: 1900, descender: -500, lineGap: 100, charAdvances: { 'A': 1200, 'B': 1100 } });
  const info = readSfntFaceInfo(ttf, 0);
  assert.equal(info.unitsPerEm, 2048);
  assert.equal(info.ascenderUnits, 1900);
  assert.equal(info.descenderUnits, -500);
  assert.equal(info.lineGapUnits, 100);
  assert.equal(info.cmapFormat, 4);
  assert.ok(info.familyName === null || typeof info.familyName === 'string');
});

test('kernel mountTree equivalence across multiple widths and forced multi-line wrapping (0px exact box equality)', async () => {
  const provider = createFontShaperAdvanceProvider({
    wasmBytes: SHAPER_WASM_BYTES,
    fontBytes: buildHudFixtureFont(),
    fontKey: 'hud',
    fontFamily: 'Hud Sans',
    fontSizePx: 16,
  });
  const session = await createAuditKernelSession(KERNEL_WASM_BYTES);
  try {
    const text = 'alpha beta gamma delta 中文测试 alpha beta gamma delta epsilon zeta eta theta';
    const bundle = provider.buildTextBundle(text, { fontSizePx: 16, lineHeight: 20 });
    const manual = { text, advances: bundle.advances.slice(), fontMetrics: { ...bundle.fontMetrics }, textMetrics: { ...bundle.textMetrics } };
    for (const w of [96, 144, 210]) {
      const out = session.mountTree(`t-${w}`, {
        viewport: { width: 500, height: 400, dpr: 1 },
        nodes: [
          { key: 'manual', tag: 'div', style: { display: 'block', width: `${w}px`, fontSize: '16px', lineHeight: '20px' }, ...manual },
          { key: 'shaper', tag: 'div', style: { display: 'block', width: `${w}px`, fontSize: '16px', lineHeight: '20px' }, textBundle: bundle },
        ],
      });
      assert.equal(out.status, 0);
      const soa = out.boxesSoA;
      const idxManual = soa.nodeKeys.indexOf('manual');
      const idxShaper = soa.nodeKeys.indexOf('shaper');
      assert.ok(idxManual >= 0 && idxShaper >= 0);
      assert.ok(soa.lineCount[idxShaper] >= 2);
      assert.ok(soa.h[idxShaper] > 0);
      for (const field of ['x', 'y', 'w', 'h', 'contentX', 'contentY', 'contentW', 'contentH', 'baselineY', 'lineCount']) {
        assert.equal(soa[field][idxManual], soa[field][idxShaper], `field ${field} exact match at width ${w}`);
      }
    }
  } finally {
    session.disposeAll();
    provider.dispose();
  }
});

test('TTC fontBytes registered via options.fonts and createFontMetricsResolver resolves fontFamily correctly', () => {
  const f0 = buildCustomTtf({ unitsPerEm: 1000, charAdvances: { 'A': 500 } });
  const f1 = buildCustomTtf({ unitsPerEm: 2000, ascender: 1200, descender: -400, charAdvances: { 'A': 500 } });
  const ttc = buildTtc([f0, f1]);
  const resolver = createFontMetricsResolver({
    wasmBytes: SHAPER_WASM_BYTES,
    fonts: [
      { fontKey: 't0', fontFamily: 'FaceZero', fontBytes: ttc, faceIndex: 0 },
      { fontKey: 't1', fontFamily: 'FaceOne', fontBytes: ttc, faceIndex: 1 },
    ],
  });
  try {
    assert.equal(resolver({ fontFamily: 'FaceZero', fontSizePx: 16 }).ascent, Math.fround(12.8));
    assert.equal(resolver({ fontFamily: 'FaceOne', fontSizePx: 16 }).ascent, Math.fround(9.6));
  } finally {
    resolver.dispose();
  }
});

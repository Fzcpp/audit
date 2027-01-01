import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createAssemblyFontEngine } from '../../src/air-assembly/font-engine.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { createFontShaper } from '../../src/air-font/font-shaper.mjs';
import { buildCustomTtf } from './ttf-builder.mjs';

const DEFAULT_SOURCE_KEYS = ['bytes', 'family', 'familyKey', 'label', 'primary'];
const CORE_WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);

function bakeTtfFaceToFaf1(ttfBytes, family) {
  const shaper = createFontShaper({ wasmBytes: CORE_WASM_BYTES });
  try {
    const handle = shaper.openFace(ttfBytes, { family, fontSizePx: 16 });
    const m = shaper.getMetrics(handle);
    const toUnits = (px) => Math.round(px / (m.fontSizePx / m.unitsPerEm));
    const codePoints = [0x20, 0x41, 0x42, 0x56];
    return encodeFontAsset({
      version: 2,
      unitsPerEm: m.unitsPerEm,
      fontSizePx: m.fontSizePx,
      ascenderUnits: toUnits(m.ascent),
      descenderUnits: toUnits(m.descent),
      lineGapUnits: toUnits(m.lineGap),
      xHeightUnits: toUnits(m.xHeight || m.unitsPerEm * 0.5),
      faceIndex: 0,
      fontHash: (shaper.fontHash ? shaper.fontHash(handle) : toUnits(m.ascent) * 131 + codePoints[1]) >>> 0,
      metricAlgoVersion: 1,
      shapingFlags: 0,
      codePoints,
      advancesUnits: codePoints.map((cp) => toUnits(shaper.getAdvance(handle, cp))),
      coverageIntervals: [{ start: 0x20, end: 0x56 }],
    });
  } finally {
    shaper.dispose();
  }
}

function v2Bytes({ fontHash, advanceUnits, spaceUnits = 500, codePoints = [0x20, 0x41, 0x42], fontSizePx = 16 }) {
  return encodeFontAsset({
    version: 2,
    unitsPerEm: 1000,
    fontSizePx,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 0,
    xHeightUnits: 500,
    faceIndex: 0,
    fontHash,
    metricAlgoVersion: 1,
    shapingFlags: 0,
    codePoints,
    advancesUnits: codePoints.map((cp) => (cp === 0x20 ? spaceUnits : advanceUnits)),
  });
}

function close(actual, expected, label = '') {
  assert.ok(Math.abs(actual - expected) < 1e-6, `${label || 'close'}: expected ${expected}, got ${actual}`);
}

function widthAt(engine, text, style) {
  return engine.measureText(text, { sizePx: 16, whiteSpace: 'nowrap', ...style }).width;
}

test('M835: same-family weight 400/700 faces are matched per requested weight (400, 600, 700)', () => {
  // Baked fontSizePx 1000 so advanceUnits 600 -> 9.6px at sizePx 16, advanceUnits 820 -> 13.12px.
  // Scale is linear and exact in binary floating point for 16/1000 = 0.016? Use fontSizePx=100
  // so 1000-unit advance == 16px (exact powers of two / exact decimal ratios via unitsPerEm=1024).
  const b400 = v2Bytes({ fontHash: 0x400001, advanceUnits: 500 });
  const b700 = v2Bytes({ fontHash: 0x700001, advanceUnits: 800 });
  // With fontSizePx 16, unitsPerEm 1000: advance 500 -> 8px, advance 800 -> 12.8px.
  const engine = createAssemblyFontEngine({
    fontAsset: { bytes: b400, family: 'Inter', weight: 400 },
    fontAssets: [{ bytes: b700, family: 'Inter', weight: 700 }],
    fontFamily: 'Inter',
    defaultFontSizePx: 16,
  });
  try {
    const expected400 = 500 * (16 / 1000);
    const expected700 = 800 * (16 / 1000);
    close(widthAt(engine, 'A', { family: 'Inter', weight: 400 }), expected400, '400 regular advance');
    close(widthAt(engine, 'A', { family: 'Inter', weight: 700 }), expected700, '700 bold advance');
    // CSS Fonts 4 bucket for target 600 (> 500): weights >= 600 ascending come before < 600.
    close(widthAt(engine, 'A', { family: 'Inter', weight: 600 }), expected700, '600 matches 700 before 400');
    close(widthAt(engine, 'A', { family: 'Inter', weight: 450 }), expected400, '450 within [target,500] matches 400..500');
    close(widthAt(engine, 'A', { family: 'Inter', weight: 'bold' }), expected700, 'bold keyword -> 700');
    close(widthAt(engine, 'A', { family: 'Inter', weight: 'normal' }), expected400, 'normal keyword -> 400');

    // layoutText must agree with measureText (kernel chain order must not override face match).
    const laid700 = engine.layoutText({
      text: 'AA',
      font: { family: 'Inter', sizePx: 16, weight: 700 },
      whiteSpace: 'nowrap',
    });
    close(laid700.width, expected700 * 2, 'layoutText 700 width uses 700 face');
    assert.deepEqual(laid700.lines[0].glyphs.map((g) => g.fontId), [
      'Inter|700|normal|0', 'Inter|700|normal|0',
    ]);

    const laid400 = engine.layoutText({
      text: 'AA',
      font: { family: 'Inter', sizePx: 16, weight: 400 },
      whiteSpace: 'nowrap',
    });
    close(laid400.width, expected400 * 2, 'layoutText 400 width uses 400 face');

    // Primary descriptor weight=700 is also read from options.fontAsset.
    const boldPrimary = createAssemblyFontEngine({
      fontAsset: { bytes: b700, family: 'Inter', weight: 700 },
      fontAssets: [{ bytes: b400, family: 'Inter', weight: 400 }],
      fontFamily: 'Inter',
    });
    try {
      close(widthAt(boldPrimary, 'A', { family: 'Inter', weight: 700 }), expected700, 'primary descriptor weight 700 at 700');
      close(widthAt(boldPrimary, 'A', { family: 'Inter', weight: 400 }), expected400, 'primary descriptor weight 700 still matches 400 face at 400');
    } finally {
      boldPrimary.dispose();
    }
  } finally {
    engine.dispose();
  }
});

test('M835: bare FAF1 bytes default to weight 400 and equal explicit {bytes, family, weight: 400} descriptors', () => {
  const b400 = v2Bytes({ fontHash: 0x400100, advanceUnits: 640 });
  const b700 = v2Bytes({ fontHash: 0x700100, advanceUnits: 840 });

  const bare = createAssemblyFontEngine({
    fontAsset: b400,
    fontAssets: [{ bytes: b700, family: 'UI Sans', weight: 700 }],
    fontFamily: 'UI Sans',
    fontAssetFamily: 'UI Sans',
  });
  const explicit = createAssemblyFontEngine({
    fontAsset: { bytes: b400, family: 'UI Sans', weight: 400 },
    fontAssets: [{ bytes: b700, family: 'UI Sans', weight: 700 }],
    fontFamily: 'UI Sans',
  });
  try {
    for (const w of [300, 400, 500, 600, 700]) {
      const a = widthAt(bare, 'AB', { family: 'UI Sans', weight: w });
      const b = widthAt(explicit, 'AB', { family: 'UI Sans', weight: w });
      assert.equal(a, b, `bare vs explicit descriptor parity at weight ${w}`);
    }
    const sources = bare.getFontAssetSources();
    assert.equal(sources.length, 2);
    assert.deepEqual(Object.keys(sources[0]).sort(), DEFAULT_SOURCE_KEYS, 'default 400 source shape unchanged');
    assert.equal(Object.prototype.hasOwnProperty.call(sources[0], 'weight'), false);
    assert.equal(sources[1].weight, 700);
    assert.equal(Object.isFrozen(sources), true);
    assert.equal(Object.isFrozen(sources[0]), true);
  } finally {
    bare.dispose();
    explicit.dispose();
  }
});

test('M835: CSS family priority outranks weight match across different families', () => {
  // Family A only has weight 400 (advance 600 -> 9.6px); Family B only has weight 700 (advance 900 -> 14.4px).
  // Requesting weight 700 with family 'A, B' must pick family A's 400 face (family first, CSS Fonts 3.2).
  // Requesting family 'B, A' at weight 700 must pick B's 700 face.
  const engine = createAssemblyFontEngine({
    fontAsset: { bytes: v2Bytes({ fontHash: 0x11, advanceUnits: 600 }), family: 'FamilyA', weight: 400 },
    fontAssets: [{ bytes: v2Bytes({ fontHash: 0x22, advanceUnits: 900 }), family: 'FamilyB', weight: 700 }],
    fontFamily: 'FamilyA',
  });
  try {
    close(widthAt(engine, 'A', { family: 'FamilyA, FamilyB', weight: 700 }), 600 * (16 / 1000), 'family A preferred over family B');
    close(widthAt(engine, 'A', { family: 'FamilyB, FamilyA', weight: 700 }), 900 * (16 / 1000), 'family B first in family list wins');
  } finally {
    engine.dispose();
  }
});

test('M835: style matching prefers requested style group and normalizes style descriptors', () => {
  const regular = v2Bytes({ fontHash: 0x31, advanceUnits: 500 });
  const boldItalic = v2Bytes({ fontHash: 0x32, advanceUnits: 900 });
  const boldUpright = v2Bytes({ fontHash: 0x33, advanceUnits: 800 });
  const regularItalic = v2Bytes({ fontHash: 0x34, advanceUnits: 700 });

  const engine = createAssemblyFontEngine({
    fontAssets: [
      { asset: regular, family: 'StyleFace', weight: 400, style: 'normal' },
      { fontAsset: boldItalic, family: 'StyleFace', weight: 700, fontStyle: 'italic' },
      { asset: boldUpright, family: 'StyleFace', weight: 700 },
      { asset: regularItalic, family: 'StyleFace', weight: 400, style: 'italic' },
    ],
  });
  try {
    const sources = engine.getFontAssetSources();
    assert.equal(sources[0].weight, undefined, 'default 400 normal source keeps legacy shape');
    assert.equal(sources[1].weight, 700);
    assert.equal(sources[1].style, 'italic');
    assert.equal(Object.prototype.hasOwnProperty.call(sources[3], 'weight'), false, 'weight 400 italic omits default weight');
    assert.equal(sources[3].style, 'italic');

    close(widthAt(engine, 'A', { family: 'StyleFace', weight: 700, style: 'italic' }), 900 * 0.016, '700 italic -> boldItalic');
    close(widthAt(engine, 'A', { family: 'StyleFace', weight: 700, style: 'normal' }), 800 * 0.016, '700 normal -> boldUpright');
    close(widthAt(engine, 'A', { family: 'StyleFace', weight: 400, style: 'italic' }), 700 * 0.016, '400 italic -> regularItalic');
    close(widthAt(engine, 'A', { family: 'StyleFace', weight: 400, style: 'oblique 12deg' }), 700 * 0.016, 'oblique falls back to italic when no oblique face exists');
  } finally {
    engine.dispose();
  }
});

test('M835: same-family per-code-point fallback stays inside the family before trying other families', () => {
  // Regular 400 face covers A and B; bold 700 face covers only A (missing B); family B covers B at 700.
  const onlyA = [0x20, 0x41];
  const engine = createAssemblyFontEngine({
    fontAssets: [
      { bytes: v2Bytes({ fontHash: 0x41, advanceUnits: 600, codePoints: [0x20, 0x41, 0x42] }), family: 'First', weight: 400 },
      { bytes: v2Bytes({ fontHash: 0x42, advanceUnits: 800, codePoints: onlyA }), family: 'First', weight: 700 },
      { bytes: v2Bytes({ fontHash: 0x43, advanceUnits: 1200, codePoints: [0x20, 0x42] }), family: 'Second', weight: 700 },
    ],
    fontFamily: 'First',
  });
  try {
    close(widthAt(engine, 'A', { family: 'First, Second', weight: 700 }), 800 * 0.016, 'A uses First 700');
    // B is missing in First 700 -> falls back to First 400 (same family) before Second 700.
    close(widthAt(engine, 'B', { family: 'First, Second', weight: 700 }), 600 * 0.016, 'B falls back to First 400 within family First');
  } finally {
    engine.dispose();
  }
});

test('M835: single-weight FontAsset advance is unchanged for any requested weight (400 default zero regression)', () => {
  const bytes = v2Bytes({ fontHash: 0x55, advanceUnits: 636 });
  const engine = createAssemblyFontEngine({ fontAsset: bytes, fontFamily: 'SingleFace' });
  try {
    const reference = widthAt(engine, 'AB', { family: 'SingleFace', weight: 400 });
    for (const w of [100, 300, 400, 500, 600, 700, 900]) {
      assert.equal(widthAt(engine, 'AB', { family: 'SingleFace', weight: w }), reference, `single face unchanged at ${w}`);
    }
    assert.deepEqual(Object.keys(engine.getFontAssetSources()[0]).sort(), DEFAULT_SOURCE_KEYS);
  } finally {
    engine.dispose();
  }
});

test('M835: FAF1 assets baked from distinct TTF faces via fs_* wasm keep per-weight advances', () => {
  const ttf400 = buildCustomTtf({ unitsPerEm: 1000, charAdvances: { ' ': 250, A: 600, B: 610, V: 620 } });
  const ttf700 = buildCustomTtf({ unitsPerEm: 1000, charAdvances: { ' ': 290, A: 800, B: 810, V: 820 } });
  const b400 = bakeTtfFaceToFaf1(ttf400, 'BakedFace');
  const b700 = bakeTtfFaceToFaf1(ttf700, 'BakedFace');

  const engine = createAssemblyFontEngine({
    fontAsset: b400,
    fontAssets: [{ bytes: b700, family: 'BakedFace', weight: 700 }],
    fontFamily: 'BakedFace',
    fontAssetFamily: 'BakedFace',
  });
  try {
    close(widthAt(engine, 'A', { family: 'BakedFace', weight: 400 }), 9.6, 'baked regular A');
    close(widthAt(engine, 'A', { family: 'BakedFace', weight: 700 }), 12.8, 'baked bold A');
    close(widthAt(engine, 'A', { family: 'BakedFace', weight: 600 }), 12.8, 'baked 600 selects 700');
    assert.notEqual(widthAt(engine, 'B', { family: 'BakedFace', weight: 400 }), widthAt(engine, 'B', { family: 'BakedFace', weight: 700 }));
  } finally {
    engine.dispose();
  }
});

test('M835: system font optional integration matches DengXian regular vs bold when present', (t) => {
  const regularPath = 'C:/Windows/Fonts/Deng.ttf';
  const boldPath = 'C:/Windows/Fonts/Dengb.ttf';
  if (!fs.existsSync(regularPath) || !fs.existsSync(boldPath)) {
    t.skip('Deng.ttf / Dengb.ttf not installed on this host');
    return;
  }
  const b400 = bakeTtfFaceToFaf1(new Uint8Array(fs.readFileSync(regularPath)), 'DengXian');
  const b700 = bakeTtfFaceToFaf1(new Uint8Array(fs.readFileSync(boldPath)), 'DengXian');
  const engine = createAssemblyFontEngine({
    fontAsset: { bytes: b400, family: 'DengXian', weight: 400 },
    fontAssets: [{ bytes: b700, family: 'DengXian', weight: 700 }],
    fontFamily: 'DengXian',
  });
  try {
    const aRegular = widthAt(engine, 'A', { family: 'DengXian', weight: 400 });
    const aBold = widthAt(engine, 'A', { family: 'DengXian', weight: 700 });
    assert.notEqual(aRegular, aBold, 'DengXian regular and bold advances must differ');
    assert.ok(aBold > aRegular, 'DengXian bold A advance exceeds regular A advance');
    close(widthAt(engine, 'A', { family: 'DengXian', weight: 600 }), aBold, 'DengXian 600 selects 700');
  } finally {
    engine.dispose();
  }
});

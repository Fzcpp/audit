import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { createFontShaper } from '../../src/air-font/font-shaper.mjs';
import { layoutText, segmentFallbackRuns } from '../../src/air-font/text-layout.mjs';
import { createFontStack } from '../../src/air-font-stack/index.mjs';

// M913 review round 1 (rev-m913-vcb6) P1-1 regression: grapheme clusters
// at position 0 must never split across faces. The tracker was previously
// not fed the first code point, so its state lagged one code point behind
// and leading combining/VS/ZWJ/skin-tone/RI clusters split at their tail.

const SEG_PATH = 'C:/Windows/Fonts/segoeui.ttf';
const MSYH_PATH = 'C:/Windows/Fonts/msyh.ttc';
const hasRealFonts = existsSync(SEG_PATH) && existsSync(MSYH_PATH);

function wasmBytes() {
  return new Uint8Array(readFileSync(new URL(
    '../../crates/audit-font-shaper/dist/audit_font_shaper.wasm', import.meta.url,
  )));
}

function realFaces() {
  return [
    { family: 'Segoe UI', bytes: new Uint8Array(readFileSync(SEG_PATH)), weight: 400, style: 'normal', faceIndex: 0 },
    { family: 'Microsoft YaHei', bytes: new Uint8Array(readFileSync(MSYH_PATH)), weight: 400, style: 'normal', faceIndex: 0 },
  ];
}

test('M913 review P1-1 segmentFallbackRuns: position-0 clusters never split', () => {
  const tailResolver = (cp) => (cp === 0x301 || cp === 0xfe0f || cp === 0x200d || (cp >= 0x1f3fb && cp <= 0x1f3ff) ? 'TAIL' : 'BASE');

  const combining = segmentFallbackRuns('a\u0301', tailResolver);
  assert.deepEqual(combining.map((r) => r.text), ['a\u0301']);
  assert.deepEqual(combining.map((r) => r.fontId), ['BASE']);
  assert.deepEqual(combining[0].codePoints, [0x61, 0x301]);

  const vs16 = segmentFallbackRuns('\u2708\uFE0F', tailResolver);
  assert.deepEqual(vs16.map((r) => r.text), ['\u2708\uFE0F']);
  assert.deepEqual(vs16.map((r) => r.fontId), ['BASE']);

  const zwj = segmentFallbackRuns('\u{1F469}\u200D\u{1F4BB}', tailResolver);
  assert.deepEqual(zwj.map((r) => r.text), ['\u{1F469}\u200D\u{1F4BB}']);
  assert.deepEqual(zwj[0].codePoints, [0x1f469, 0x200d, 0x1f4bb]);

  const skin = segmentFallbackRuns('\u{1F44D}\u{1F3FD}', tailResolver);
  assert.deepEqual(skin.map((r) => r.text), ['\u{1F44D}\u{1F3FD}']);
  assert.deepEqual(skin[0].codePoints, [0x1f44d, 0x1f3fd]);

  const flag = segmentFallbackRuns('\u{1F1FA}\u{1F1F8}x', (cp) => (cp === 0x78 ? 'LAT' : (cp === 0x1f1f8 ? 'TAIL' : 'BASE')));
  assert.deepEqual(flag.map((r) => r.text), ['\u{1F1FA}\u{1F1F8}', 'x']);
  assert.deepEqual(flag.map((r) => r.fontId), ['BASE', 'LAT']);
  assert.deepEqual(flag[0].codePoints, [0x1f1fa, 0x1f1f8]);

  // A leading combining mark is its own one-code-point cluster and stays whole.
  const lone = segmentFallbackRuns('\u0301a', tailResolver);
  assert.deepEqual(lone.map((r) => r.text), ['\u0301', 'a']);
});

test('M913 review P1-1 layoutText: leading CJK combining cluster stays in one run', () => {
  const provider = {
    hasKerning: true,
    getAdvance(face, cp) {
      if (cp === 0x20) return 4;
      return cp >= 0x4e00 && cp <= 0x9fff ? 16 : 10;
    },
    getKern() { return -5; },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
    resolveForCodePoint(face, cp) {
      const cjk = cp >= 0x4e00 && cp <= 0x9fff;
      return { codePoint: cp, face: cjk ? 'CJK' : 'LAT', fontId: cjk ? 'CJK|400|normal|0' : 'LAT|400|normal|0', covered: true };
    },
  };
  const r = layoutText({
    text: '\u6700\u0301a',
    font: { family: 'LAT, CJK', familyList: ['LAT', 'CJK'], sizePx: 16 },
    metricsProvider: provider,
  });
  assert.deepEqual(r.runs.map((run) => run.text), ['\u6700\u0301', 'a']);
  assert.deepEqual(r.runs.map((run) => run.fontId), ['CJK|400|normal|0', 'LAT|400|normal|0']);
});

test('M913 review P1-1 segmentText: position-0 clusters never split (real fonts)', { skip: !hasRealFonts }, () => {
  const faces = realFaces();
  const stack = createFontStack({ faces });
  const byFace = new Map(faces.map((f) => [f.family, f]));
  const shaper = createFontShaper({ wasmBytes: wasmBytes() });
  try {
    shaper.openFace(faces[0].bytes, { family: 'Segoe UI', fontSizePx: 16, weight: 400, faceIndex: 0 });
    shaper.openFace(faces[1].bytes, { family: 'Microsoft YaHei', fontSizePx: 16, weight: 400, faceIndex: 0 });
    const provider = shaper.toFallbackMetricsProvider({
      coverage: {
        hasCodePoint(face, cp) {
          const f = byFace.get(face.family);
          return f ? stack.hasCodePoint(f, cp) : false;
        },
      },
    });
    const face = { family: 'Segoe UI', sizePx: 16 };

    const vsSeg = provider.segmentText('\u2708\uFE0F', face);
    assert.equal(vsSeg.length, 1);
    assert.equal(vsSeg[0].text, '\u2708\uFE0F');

    const zwjLead = provider.segmentText('\u{1F469}\u200D\u{1F4BB}', face);
    assert.equal(zwjLead.length, 1);
    assert.deepEqual(zwjLead[0].codePoints, [0x1f469, 0x200d, 0x1f4bb]);

    const skinLead = provider.segmentText('\u{1F44D}\u{1F3FD}', face);
    assert.equal(skinLead.length, 1);
    assert.deepEqual(skinLead[0].codePoints, [0x1f44d, 0x1f3fd]);

    const flagLead = provider.segmentText('\u{1F1FA}\u{1F1F8}', face);
    assert.equal(flagLead.length, 1);
    assert.deepEqual(flagLead[0].codePoints, [0x1f1fa, 0x1f1f8]);

    const leadMark = provider.segmentText('\u6700\u0301', face);
    assert.equal(leadMark.length, 1);
    assert.equal(leadMark[0].text, '\u6700\u0301');
    assert.equal(leadMark[0].fontId, 'Microsoft YaHei|400|normal|0');
  } finally {
    shaper.dispose();
  }
});

// M564 TEXTLAYOUTOPT: determinism and exact-output guard for the text-layout
// hot measurement path after reducing per-run allocations and adding bounded
// short-text preprocessing caches (applyTextTransform / normalizeWhiteSpaceText).
// The golden expectations below were captured from the pre-optimization module
// and must stay byte-identical across repeated calls, cache clears and option
// object mutations.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  layoutText,
  measureTextRun,
  applyTextTransform,
  clearTextLayoutMemoCaches,
  getTextLayoutMemoCacheStats,
} from '../../src/air-font/text-layout.mjs';

function makeProvider() {
  return {
    getMetrics(face) {
      const s = face.sizePx;
      return { ascent: s * 0.8, descent: s * 0.2, lineGap: 0 };
    },
    getAdvance(face, cp) {
      const s = face.sizePx;
      if (cp === 32) return s * 0.33;
      if (cp === 9) return s * 0.5;
      if (cp >= 0x2e80) return s * 1.0;
      if (cp >= 48 && cp <= 57) return s * 0.56;
      return s * 0.55;
    },
    getKern(face, a, b) {
      return a === 0x41 && b === 0x56 ? -0.5 : 0;
    },
  };
}

const GOLD_TEXT = '你好 world 123\n第二行 test';

function goldenOptions(provider) {
  return {
    text: GOLD_TEXT,
    font: { family: 'Golden', sizePx: 16, weight: 400 },
    maxWidth: 80,
    lineHeight: 1.4,
    letterSpacing: 0.25,
    wordSpacing: 1,
    metricsProvider: provider,
  };
}

function snapshotLayout(result) {
  return {
    lines: result.lines.map((line) => ({
      text: line.text,
      width: line.width,
      x: line.x,
      baselineY: line.baselineY,
      glyphs: line.glyphs.map((g) => [g.codePoint, g.advancePx, g.x]),
    })),
    rect: result.rect,
    width: result.width,
    height: result.height,
    glyphCount: result.glyphCount,
    lineHeightPx: result.lineHeightPx,
    ascentPx: result.ascentPx,
    descentPx: result.descentPx,
  };
}

function snapshotMeasure(result) {
  return {
    text: result.text,
    advances: result.advances,
    ascent: result.ascent,
    descent: result.descent,
    normalLineHeight: result.normalLineHeight,
    lineAscent: result.lineAscent,
    lineBoxHeight: result.lineBoxHeight,
    xHeight: result.xHeight,
  };
}

test('M564 mixed CJK/Latin wrap and measure match explicit golden geometry', () => {
  clearTextLayoutMemoCaches();
  const provider = makeProvider();
  const result = layoutText(goldenOptions(provider));
  assert.deepEqual(snapshotLayout(result), {
    lines: [
      {
        text: '你好',
        width: 32.5,
        x: 0,
        baselineY: 16,
        glyphs: [[20320, 16.25, 0], [22909, 16.25, 16.25]],
      },
      {
        text: 'world 123',
        width: 79.41,
        x: 0,
        baselineY: 38.4,
        glyphs: [
          [119, 9.05, 0],
          [111, 9.05, 9.05],
          [114, 9.05, 18.1],
          [108, 9.05, 27.150000000000002],
          [100, 9.05, 36.2],
          [32, 6.53, 45.25],
          [49, 9.21, 51.78],
          [50, 9.21, 60.99],
          [51, 9.21, 70.2],
        ],
      },
      {
        text: '第二行',
        width: 48.75,
        x: 0,
        baselineY: 60.8,
        glyphs: [[31532, 16.25, 0], [20108, 16.25, 16.25], [34892, 16.25, 32.5]],
      },
      {
        text: 'test',
        width: 36.2,
        x: 0,
        baselineY: 83.19999999999999,
        glyphs: [[116, 9.05, 0], [101, 9.05, 9.05], [115, 9.05, 18.1], [116, 9.05, 27.150000000000002]],
      },
    ],
    rect: { width: 79.41, height: 89.6 },
    width: 79.41,
    height: 89.6,
    glyphCount: 18,
    lineHeightPx: 22.4,
    ascentPx: 12.8,
    descentPx: 3.2,
  });

  const measured = measureTextRun({ ...goldenOptions(provider), fontSizePx: 16 });
  assert.deepEqual(snapshotMeasure(measured), {
    text: '你好world 123第二行test',
    advances: [16.25, 16.25, 9.05, 9.05, 9.05, 9.05, 9.05, 6.53, 9.21, 9.21, 9.21, 16.25, 16.25, 16.25, 9.05, 9.05, 9.05, 9.05],
    ascent: 12.8,
    descent: 3.2,
    normalLineHeight: 16,
    lineAscent: 16,
    lineBoxHeight: 22.4,
    xHeight: null,
  });
});

test('M564 repeated calls with fresh option objects and after cache clear stay identical', () => {
  clearTextLayoutMemoCaches();
  const provider = makeProvider();
  const first = layoutText(goldenOptions(provider));
  const firstMeasure = measureTextRun({ ...goldenOptions(provider), fontSizePx: 16 });
  for (let i = 0; i < 5; i += 1) {
    assert.deepEqual(layoutText(goldenOptions(provider)), first, `layout repeat ${i}`);
    assert.deepEqual(measureTextRun({ ...goldenOptions(provider), fontSizePx: 16 }), firstMeasure, `measure repeat ${i}`);
  }
  clearTextLayoutMemoCaches();
  assert.deepEqual(layoutText(goldenOptions(provider)), first, 'cold recompute matches warm result');
  assert.deepEqual(measureTextRun({ ...goldenOptions(provider), fontSizePx: 16 }), firstMeasure);
});

test('M564 pre-wrap tabs and hard breaks keep tab-stop advances', () => {
  clearTextLayoutMemoCaches();
  const provider = makeProvider();
  const result = layoutText({
    text: 'a\tb 中文\n第二行',
    font: { family: 'Golden', sizePx: 16, weight: 400 },
    whiteSpace: 'pre-wrap',
    maxWidth: 70,
    metricsProvider: provider,
  });
  assert.deepEqual({
    lines: result.lines.map((line) => ({
      text: line.text,
      width: line.width,
      glyphs: line.glyphs.map((g) => [g.codePoint, g.advancePx, g.x]),
    })),
    glyphCount: result.glyphCount,
    tabSize: result.tabSize,
  }, {
    lines: [
      {
        text: 'a\tb ',
        width: 56.31999999999999,
        glyphs: [[97, 8.8, 0], [9, 33.44, 8.8], [98, 8.8, 42.239999999999995], [32, 5.28, 51.03999999999999]],
      },
      { text: '中文', width: 32, glyphs: [[20013, 16, 0], [25991, 16, 16]] },
      { text: '第二行', width: 48, glyphs: [[31532, 16, 0], [20108, 16, 16], [34892, 16, 32]] },
    ],
    glyphCount: 9,
    tabSize: 42.24,
  });
});

test('M564 short-text preprocessing caches never leak across modes or mutate outputs', () => {
  clearTextLayoutMemoCaches();
  const source = 'mixed Case\tText  with  spaces';
  assert.equal(applyTextTransform(source, 'uppercase'), 'MIXED CASE\tTEXT  WITH  SPACES');
  assert.equal(applyTextTransform(source, 'lowercase'), 'mixed case\ttext  with  spaces');
  assert.equal(applyTextTransform(source, 'capitalize'), 'Mixed Case\tText  With  Spaces');
  assert.equal(applyTextTransform(source, 'none'), source);
  // Repeats hit the bounded cache and still return the exact same strings.
  assert.equal(applyTextTransform(source, 'uppercase'), 'MIXED CASE\tTEXT  WITH  SPACES');
  assert.equal(applyTextTransform(source, 'none'), source);

  const provider = makeProvider();
  const normal = layoutText({ ...goldenOptions(provider), whiteSpace: 'normal' });
  const preWrap = layoutText({ ...goldenOptions(provider), whiteSpace: 'pre-wrap' });
  const preLine = layoutText({ ...goldenOptions(provider), whiteSpace: 'pre-line' });
  assert.deepEqual(layoutText({ ...goldenOptions(provider), whiteSpace: 'normal' }), normal);
  assert.deepEqual(layoutText({ ...goldenOptions(provider), whiteSpace: 'pre-wrap' }), preWrap);
  assert.deepEqual(layoutText({ ...goldenOptions(provider), whiteSpace: 'pre-line' }), preLine);
  assert.equal(normal.whiteSpace, 'normal');
  assert.equal(preWrap.whiteSpace, 'pre-wrap');
  assert.equal(preLine.whiteSpace, 'pre-line');
});

test('M564 hot-path caches stay bounded and clear resets them', () => {
  clearTextLayoutMemoCaches();
  const provider = makeProvider();
  const font = { family: 'Golden', sizePx: 16, weight: 400 };
  for (let i = 0; i < 600; i += 1) {
    layoutText({ text: `label-${i}`, font, maxWidth: 80, metricsProvider: provider });
  }
  const stats = getTextLayoutMemoCacheStats();
  assert.ok(stats.wrapPlanEntries <= 512, `wrap memo bounded (${stats.wrapPlanEntries})`);
  clearTextLayoutMemoCaches();
  assert.equal(getTextLayoutMemoCacheStats().wrapPlanEntries, 0);
  assert.equal(getTextLayoutMemoCacheStats().wrapPlanChars, 0);
});

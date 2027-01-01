// M502: runTextLayout hot-path optimizations must keep layout output byte-identical
// across cache hits/misses and for options objects mutated in place between calls.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createAssemblyFontEngine,
  getFontEngineMemoStats,
  resetFontEngineMemoStats,
} from '../../src/air-assembly/font-engine.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';

function assetFor(advanceUnits) {
  return {
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 40,
    xHeightUnits: 500,
    faceIndex: 0,
    fontHash: 0x0badf00d,
    codePoints: [0x20, 0x41, 0x42, 0x56],
    advancesUnits: [250, advanceUnits, advanceUnits, advanceUnits],
    kernPairsUnits: [],
    coverageIntervals: [{ start: 0x20, end: 0x7e }],
  };
}

function createEngine() {
  return createAssemblyFontEngine({
    fontAsset: { family: 'TestSans', asset: encodeFontAsset(assetFor(620)) },
    fontAssets: { AltSans: encodeFontAsset(assetFor(500)) },
    fontFamily: 'TestSans',
    defaultFontSizePx: 20,
  });
}

function layoutInput(overrides = {}) {
  return {
    text: 'AB',
    font: { family: 'TestSans', sizePx: 20, weight: 400, style: 'normal' },
    whiteSpace: 'nowrap',
    lineHeightPx: 24,
    ...overrides,
  };
}

function snapshotLayout(result) {
  return {
    text: result.text,
    width: result.width,
    height: result.height,
    lineHeightPx: result.lineHeightPx,
    ascentPx: result.ascentPx,
    descentPx: result.descentPx,
    rect: { width: result.rect.width, height: result.rect.height },
    lines: result.lines.map((line) => ({
      text: line.text,
      x: line.x,
      y: line.y,
      width: line.width,
      height: line.height,
      lineTop: line.lineTop,
      baselineY: line.baselineY,
      glyphs: line.glyphs.map((glyph) => ({
        codePoint: glyph.codePoint,
        x: glyph.x,
        advancePx: glyph.advancePx,
        fontId: glyph.fontId,
      })),
    })),
  };
}

test('M502 repeated identical strings hit the cache and match a cold-engine layout exactly', () => {
  const warm = createEngine();
  const cold = createEngine();
  try {
    resetFontEngineMemoStats();
    const expected = snapshotLayout(cold.layoutText(layoutInput({ text: 'ABAB' })));
    const baseline = getFontEngineMemoStats().layout;
    const first = warm.layoutText(layoutInput({ text: 'ABAB' }));
    const afterFirst = getFontEngineMemoStats().layout;
    assert.equal(afterFirst.misses, baseline.misses + 1, 'first warm call misses');
    assert.equal(snapshotLayout(first).width, expected.width);

    for (let i = 0; i < 5; i += 1) {
      const again = warm.layoutText(layoutInput({ text: 'ABAB' }));
      assert.equal(again, first, 'repeated identical call returns the same cached instance');
      assert.deepEqual(snapshotLayout(again), expected, 'cached layout is byte-identical');
    }
    const afterRepeats = getFontEngineMemoStats().layout;
    assert.equal(afterRepeats.misses, afterFirst.misses, 'repeats do not recompute');
    assert.equal(afterRepeats.hits, afterFirst.hits + 5, 'repeats hit the cache');
  } finally {
    warm.dispose();
    cold.dispose();
  }
});

test('M502 alternating strings sharing prefixes never collide and match cold layouts', () => {
  const warm = createEngine();
  const cold = createEngine();
  const texts = ['AB', 'ABAB', 'ABABAB', 'A', 'AB A', 'ABAB A B'];
  try {
    const expected = texts.map((text) => snapshotLayout(cold.layoutText(layoutInput({
      text,
      whiteSpace: 'normal',
      maxWidth: 30,
    }))));
    for (let round = 0; round < 3; round += 1) {
      for (let i = 0; i < texts.length; i += 1) {
        const got = warm.layoutText(layoutInput({ text: texts[i], whiteSpace: 'normal', maxWidth: 30 }));
        assert.deepEqual(snapshotLayout(got), expected[i], `round ${round} text ${JSON.stringify(texts[i])}`);
      }
    }
  } finally {
    warm.dispose();
    cold.dispose();
  }
});

test('M502 mutating an options object in place never serves a stale cached layout', () => {
  const warm = createEngine();
  const cold = createEngine();
  try {
    const opts = layoutInput({ text: 'AB' });
    const first = snapshotLayout(warm.layoutText(opts));
    assert.deepEqual(first, snapshotLayout(cold.layoutText(layoutInput({ text: 'AB' }))));

    opts.text = 'ABAB';
    const second = snapshotLayout(warm.layoutText(opts));
    assert.notEqual(second.width, first.width, 'in-place text change widens the layout');
    assert.deepEqual(second, snapshotLayout(cold.layoutText(layoutInput({ text: 'ABAB' }))));

    opts.text = 'AB';
    const third = warm.layoutText(opts);
    assert.deepEqual(snapshotLayout(third), first, 'reverting text restores the exact original layout');

    opts.font.sizePx = 40;
    const sized = snapshotLayout(warm.layoutText(opts));
    assert.ok(Math.abs(sized.width - first.width * 2) < 1e-9, 'in-place fontSize change scales advances');
    assert.deepEqual(
      sized,
      snapshotLayout(cold.layoutText(layoutInput({
        text: 'AB',
        font: { family: 'TestSans', sizePx: 40, weight: 400, style: 'normal' },
      }))),
    );

    opts.font.family = 'AltSans';
    const alt = snapshotLayout(warm.layoutText(opts));
    assert.ok(alt.width < sized.width, 'in-place family change picks the smaller asset');
    assert.deepEqual(
      alt,
      snapshotLayout(cold.layoutText(layoutInput({
        text: 'AB',
        font: { family: 'AltSans', sizePx: 40, weight: 400, style: 'normal' },
      }))),
    );
  } finally {
    warm.dispose();
    cold.dispose();
  }
});

test('M502 in-place option field changes and unknown fields stay exact across the fast path', () => {
  const warm = createEngine();
  const cold = createEngine();
  try {
    const opts = layoutInput({ text: 'AB', letterSpacing: 1 });
    const base = snapshotLayout(warm.layoutText(opts));
    const repeat = warm.layoutText(opts);
    assert.deepEqual(snapshotLayout(repeat), base, 'same options object repeated is stable');

    opts.letterSpacing = 5;
    const tracked = snapshotLayout(warm.layoutText(opts));
    assert.ok(tracked.width > base.width, 'letterSpacing change widens the layout');
    assert.deepEqual(
      tracked,
      snapshotLayout(cold.layoutText(layoutInput({ text: 'AB', letterSpacing: 5 }))),
    );

    opts.textAlign = 'right';
    opts.width = 200;
    const aligned = snapshotLayout(warm.layoutText(opts));
    assert.deepEqual(
      aligned,
      snapshotLayout(cold.layoutText(layoutInput({ text: 'AB', letterSpacing: 5, textAlign: 'right', width: 200 }))),
    );

    const beforeUnknown = getFontEngineMemoStats().layout;
    const unknown = warm.layoutText({ ...layoutInput({ text: 'AB' }), someUnknownField: 1 });
    const afterUnknown = getFontEngineMemoStats().layout;
    assert.equal(afterUnknown.misses, beforeUnknown.misses, 'unknown field bypasses the cache');
    assert.deepEqual(
      snapshotLayout(unknown),
      snapshotLayout(cold.layoutText(layoutInput({ text: 'AB' }))),
    );
  } finally {
    warm.dispose();
    cold.dispose();
  }
});

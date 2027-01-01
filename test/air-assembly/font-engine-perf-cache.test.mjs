/**
 * M452: bounded memo / layout cache safety in the assembly font engine.
 *
 * Locks the three guarantees of the perf memos added to `src/air-assembly/font-engine.mjs`:
 *   1. Identical inputs hit the memo (counters advance) and return a value deepEqual to
 *      the first call's result;
 *   2. Changing ANY key input (fontSize / fontFamily / fontWeight / maxWidth / text, or a
 *      style field) misses the memo and immediately yields the new value — never a stale one;
 *   3. Callers mutating a returned record can never poison a later call: descriptors and
 *      family lists come back as fresh copies, and cached layout results are frozen
 *      read-only values.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createAssemblyFontEngine,
  fontDescriptorFromStyle,
  getFontEngineMemoStats,
  parseFamilyListInput,
  parseFontShorthand,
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

test('M452 parseFamilyListInput / parseFontShorthand memo hit on repeated input, fresh copies out', () => {
  resetFontEngineMemoStats();
  const first = parseFamilyListInput('Consolas, Segoe UI Symbol, sans-serif');
  const afterFirst = getFontEngineMemoStats().familyList;
  const second = parseFamilyListInput('Consolas, Segoe UI Symbol, sans-serif');
  const afterSecond = getFontEngineMemoStats().familyList;

  assert.deepEqual(second, first, 'memoized result equals the computed one');
  assert.equal(afterSecond.hits, afterFirst.hits + 1, 'second call hit the memo');
  assert.equal(afterSecond.misses, afterFirst.misses, 'no recompute on a hit');

  // Caller mutation must not poison the cache: names is a fresh array per call.
  first.names.push('Polluted');
  first.css = 'Polluted';
  const third = parseFamilyListInput('Consolas, Segoe UI Symbol, sans-serif');
  assert.deepEqual(third.names, ['Consolas', 'Segoe UI Symbol', 'sans-serif']);
  assert.equal(third.css, 'Consolas, Segoe UI Symbol, sans-serif');

  const arrFirst = parseFamilyListInput(['TestSans', 'FallbackSans']);
  const arrSecond = parseFamilyListInput(['TestSans', 'FallbackSans']);
  assert.deepEqual(arrSecond, arrFirst);
  assert.notEqual(arrSecond.names, arrFirst.names, 'array-form names is a fresh copy');
  arrFirst.names.length = 0;
  assert.deepEqual(parseFamilyListInput(['TestSans', 'FallbackSans']).names, ['TestSans', 'FallbackSans']);

  const sh1 = parseFontShorthand('700 12px Cascadia Code, Consolas, monospace', 16);
  const hitsBefore = getFontEngineMemoStats().shorthand.hits;
  const sh2 = parseFontShorthand('700 12px Cascadia Code, Consolas, monospace', 16);
  assert.deepEqual(sh2, sh1);
  assert.equal(getFontEngineMemoStats().shorthand.hits, hitsBefore + 1);
  // defaultSizePx is part of the key: an em-sized shorthand must not reuse a 16px parse.
  assert.notDeepEqual(parseFontShorthand('2em Arial', 16), parseFontShorthand('2em Arial', 32));
  sh1.sizePx = 999;
  assert.equal(parseFontShorthand('700 12px Cascadia Code, Consolas, monospace', 16).sizePx, 12);
});

test('M452 fontDescriptorFromStyle memo: hits, fresh copies, and immediate recompute on every key field', () => {
  resetFontEngineMemoStats();
  const style = { fontFamily: 'Segoe UI', fontSize: 14, fontWeight: 'bold', lineHeight: 1.4 };
  const first = fontDescriptorFromStyle(style, 'font', 16);
  const afterFirst = getFontEngineMemoStats().descriptor;
  const second = fontDescriptorFromStyle(style, 'font', 16);
  const afterSecond = getFontEngineMemoStats().descriptor;
  assert.deepEqual(second, first);
  assert.equal(afterSecond.hits, afterFirst.hits + 1, 'identical style object hits');
  assert.notEqual(second.familyList, first.familyList, 'familyList is a fresh array per call');

  // Fresh object with identical content (the per-frame case) also hits.
  const third = fontDescriptorFromStyle({ ...style }, 'font', 16);
  assert.deepEqual(third, first);
  assert.equal(getFontEngineMemoStats().descriptor.hits, afterSecond.hits + 1);

  // Mutating a returned descriptor must not poison later calls.
  first.familyList.push('Polluted');
  first.sizePx = 999;
  assert.equal(fontDescriptorFromStyle(style, 'font', 16).sizePx, 14);

  // Negative cases: every field that changes the output must recompute.
  const bySize = fontDescriptorFromStyle({ fontFamily: 'Segoe UI', fontSize: 22 }, 'font', 16);
  assert.equal(bySize.sizePx, 22);
  const byFamily = fontDescriptorFromStyle({ fontFamily: 'Consolas', fontSize: 14 }, 'font', 16);
  assert.equal(byFamily.family, 'Consolas');
  const byWeight = fontDescriptorFromStyle({ fontFamily: 'Segoe UI', fontSize: 14, fontWeight: 700 }, 'font', 16);
  assert.equal(byWeight.weight, 700);
  const byStyle = fontDescriptorFromStyle({ fontFamily: 'Segoe UI', fontSize: 14, fontStyle: 'italic' }, 'font', 16);
  assert.equal(byStyle.style, 'italic');
  const byLineHeight = fontDescriptorFromStyle({ fontFamily: 'Segoe UI', fontSize: 14, lineHeight: 30 }, 'font', 16);
  assert.equal(byLineHeight.lineHeightPx, 30);
  const byFamilyList = fontDescriptorFromStyle({ fontFamilyList: 'Consolas, monospace' }, 'font', 16);
  assert.deepEqual(byFamilyList.familyList, ['Consolas', 'monospace']);
  const byDefaultFamily = fontDescriptorFromStyle({ fontSize: 14 }, 'Fallback', 16);
  assert.equal(byDefaultFamily.family, 'Fallback');
  const byDefaultSize = fontDescriptorFromStyle({ fontFamily: 'Segoe UI' }, 'font', 33);
  assert.equal(byDefaultSize.sizePx, 33);

  // In-place mutation of the same style object is observed immediately (fingerprint mismatch).
  const mutable = { fontFamily: 'Segoe UI', fontSize: 14 };
  assert.equal(fontDescriptorFromStyle(mutable, 'font', 16).sizePx, 14);
  mutable.fontSize = 26;
  assert.equal(fontDescriptorFromStyle(mutable, 'font', 16).sizePx, 26);
  mutable.fontWeight = 'bold';
  assert.equal(fontDescriptorFromStyle(mutable, 'font', 16).weight, 700);
  mutable.fontFamily = 'Consolas';
  assert.equal(fontDescriptorFromStyle(mutable, 'font', 16).family, 'Consolas');
});

test('M452 descriptor without a family list: miss and hit both return unfrozen copies (mutability parity)', () => {
  const style = { fontSize: 18 };
  const first = fontDescriptorFromStyle(style, 'font', 16);
  assert.equal(first.familyList, null, 'no family list parsed');
  assert.equal(first.family, 'font');
  assert.equal(Object.isFrozen(first), false, 'first (cache miss) result must stay unfrozen');

  const second = fontDescriptorFromStyle(style, 'font', 16);
  assert.equal(Object.isFrozen(second), false, 'cache hit result must be unfrozen too');
  assert.notEqual(second, first, 'cache hit returns a fresh copy');

  first.sizePx = 999;
  first.weight = 700;
  first.extra = 'polluted';
  const third = fontDescriptorFromStyle(style, 'font', 16);
  assert.equal(third.sizePx, 18, 'mutating the miss result does not poison the cache');
  assert.equal(third.weight, 400);
  assert.equal(third.extra, undefined);
  assert.deepEqual(third, second);

  // A family list descriptor also returns unfrozen objects with a mutable names array.
  const withList = fontDescriptorFromStyle({ fontFamilyList: 'Consolas, monospace' }, 'font', 16);
  assert.equal(Object.isFrozen(withList), false);
  assert.equal(Object.isFrozen(withList.familyList), false);
  withList.familyList.push('Polluted');
  assert.deepEqual(
    fontDescriptorFromStyle({ fontFamilyList: 'Consolas, monospace' }, 'font', 16).familyList,
    ['Consolas', 'monospace'],
  );
});

test('M452 layoutText cache: identical inputs hit, changed text/maxWidth/size/family/weight recompute', () => {
  const engine = createEngine();
  try {
    resetFontEngineMemoStats();
    const first = engine.layoutText(layoutInput());
    const afterFirst = getFontEngineMemoStats().layout;
    const second = engine.layoutText(layoutInput());
    const afterSecond = getFontEngineMemoStats().layout;

    assert.deepEqual(second, first, 'cached layout deepEquals the computed one');
    assert.equal(afterSecond.hits, afterFirst.hits + 1, 'second identical layoutText hit the cache');
    assert.equal(afterSecond.misses, afterFirst.misses, 'no recompute on a hit');
    assert.equal(second.width, first.width);

    // Negative cases: each key input change must produce a new, correct layout.
    const changedText = engine.layoutText(layoutInput({ text: 'ABAB' }));
    assert.ok(changedText.width > first.width, 'changed text widens the layout');
    assert.equal(changedText.text, 'ABAB');

    const changedSize = engine.layoutText(layoutInput({
      font: { family: 'TestSans', sizePx: 40, weight: 400, style: 'normal' },
    }));
    assert.ok(Math.abs(changedSize.width - first.width * 2) < 1e-9, 'fontSize scales the advance');

    const changedWeight = engine.layoutText(layoutInput({
      font: { family: 'TestSans', sizePx: 20, weight: 700, style: 'normal' },
    }));
    assert.equal(changedWeight.lines[0].glyphs[0].fontId, 'TestSans|700|normal|0');

    const changedFamily = engine.layoutText(layoutInput({
      font: { family: 'AltSans', sizePx: 20, weight: 400, style: 'normal' },
    }));
    assert.ok(changedFamily.width < first.width, 'AltSans advance is smaller than TestSans');

    const wrapped = engine.layoutText(layoutInput({ text: 'A B A B', maxWidth: 30, whiteSpace: 'normal' }));
    assert.ok(wrapped.lines.length > 1, 'maxWidth change wraps the text');
    const wrappedAgain = engine.layoutText(layoutInput({ text: 'A B A B', maxWidth: 30, whiteSpace: 'normal' }));
    assert.deepEqual(wrappedAgain, wrapped);
    assert.notEqual(wrappedAgain.lines.length, 1);

    // Changing whiteSpace alone must not reuse the nowrap layout.
    const spaced = engine.layoutText(layoutInput({ text: 'A B', whiteSpace: 'normal' }));
    const nowrap = engine.layoutText(layoutInput({ text: 'A B', whiteSpace: 'nowrap' }));
    assert.equal(nowrap.lines.length, 1);
    assert.ok(spaced.lines.length >= 1);
  } finally {
    engine.dispose();
  }
});

test('M452 layoutText cache is read-only: mutating a returned result never poisons later calls', () => {
  const engine = createEngine();
  try {
    const first = engine.layoutText(layoutInput());
    assert.ok(Object.isFrozen(first), 'cached layout result is frozen');
    assert.ok(Object.isFrozen(first.lines), 'cached lines array is frozen');
    assert.ok(Object.isFrozen(first.lines[0].glyphs[0]), 'cached glyph is frozen');
    assert.throws(() => { first.width = 999; }, TypeError);
    assert.throws(() => { first.lines[0].glyphs[0].advancePx = 999; }, TypeError);

    const second = engine.layoutText(layoutInput());
    assert.equal(second.width, first.width);
    assert.notEqual(second.lines[0].glyphs[0].advancePx, 999);
  } finally {
    engine.dispose();
  }
});

test('M452 orderedCandidates memo: content-keyed hits across fresh face objects and recompute on change', () => {
  const engine = createEngine();
  try {
    resetFontEngineMemoStats();
    const faceA = { family: 'TestSans', fontFamily: 'TestSans', sizePx: 20, weight: 400, style: 'normal' };
    const faceB = { family: 'TestSans', fontFamily: 'TestSans', sizePx: 20, weight: 400, style: 'normal' };
    const advanceA = engine.metricsProvider.getAdvance(faceA, 0x41);
    const hitsAfterA = getFontEngineMemoStats().orderedCandidates.hits;
    const advanceB = engine.metricsProvider.getAdvance(faceB, 0x41);
    assert.equal(advanceB, advanceA, 'structurally equal faces return the same advance');
    assert.ok(
      getFontEngineMemoStats().orderedCandidates.hits > hitsAfterA,
      'fresh face object with identical content hits the candidate memo',
    );

    // A changed family must miss and resolve to the other asset.
    const altFace = { family: 'AltSans', fontFamily: 'AltSans', sizePx: 20, weight: 400, style: 'normal' };
    const altAdvance = engine.metricsProvider.getAdvance(altFace, 0x41);
    assert.ok(altAdvance < advanceA, 'AltSans advance differs from TestSans');

    // A changed size must recompute the scaled advance too.
    const bigFace = { family: 'TestSans', fontFamily: 'TestSans', sizePx: 40, weight: 400, style: 'normal' };
    assert.ok(Math.abs(engine.metricsProvider.getAdvance(bigFace, 0x41) - advanceA * 2) < 1e-9);
  } finally {
    engine.dispose();
  }
});

test('M452 memos stay bounded (FIFO cap) under many distinct inputs', () => {
  resetFontEngineMemoStats();
  for (let i = 0; i < 2600; i += 1) {
    parseFamilyListInput(`Family${i}, sans-serif`);
    fontDescriptorFromStyle({ fontFamily: `Family${i}`, fontSize: 10 + (i % 7) }, 'font', 16);
    parseFontShorthand(`${12 + (i % 5)}px Family${i}`, 16);
  }
  const stats = getFontEngineMemoStats();
  assert.ok(stats.familyList.size <= 2048, `familyList memo bounded, got ${stats.familyList.size}`);
  assert.ok(stats.descriptor.size <= 2048, `descriptor memo bounded, got ${stats.descriptor.size}`);
  assert.ok(stats.shorthand.size <= 4096, `shorthand memo bounded, got ${stats.shorthand.size}`);
});

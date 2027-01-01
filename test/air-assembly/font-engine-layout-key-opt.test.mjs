/**
 * M482: compact layout memo key + hit fast-path in the assembly font engine.
 *
 * Locks the two guarantees of the optimized `layoutMemoKey` / `runTextLayout`:
 *   1. The key is positionally encoded from only the fields actually supplied (no per-field
 *      name prefixes, no undefined placeholders), so the same layout input yields a much
 *      shorter key than the legacy full-field serialization while still hitting the cache;
 *   2. Collision safety is preserved: changing text, maxWidth, letterSpacing, fontSize,
 *      lineHeightPx, wordSpacing, whiteSpace, font weight/family, or an extra option field
 *      that text-layout reads immediately misses and returns the correct new layout.
 */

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

test('M482 layout memo key stays compact while identical inputs hit the cache', () => {
  const engine = createEngine();
  try {
    resetFontEngineMemoStats();
    const first = engine.layoutText(layoutInput());
    const afterFirst = getFontEngineMemoStats().layout;
    assert.equal(afterFirst.misses, 1, 'first call misses');
    assert.ok(afterFirst.keyLength > 0, 'key length is reported');
    // Legacy key encoded every one of the 16 opts + 31 font fields with names and
    // undefined placeholders (~700+ chars for this input). The compact key stays small.
    assert.ok(
      afterFirst.keyLength < 260,
      `compact layout memo key should be short, got ${afterFirst.keyLength}`,
    );

    const second = engine.layoutText(layoutInput());
    const afterSecond = getFontEngineMemoStats().layout;
    assert.equal(afterSecond.hits, afterFirst.hits + 1, 'second identical call hits the cache');
    assert.equal(afterSecond.misses, afterFirst.misses, 'hit does not recompute');
    assert.equal(second, first, 'cached hit returns the same frozen result instance');
    assert.equal(afterSecond.keyLength, afterFirst.keyLength, 'same input yields the same key length');
  } finally {
    engine.dispose();
  }
});

test('M482 changing any key field misses immediately and yields the correct layout', () => {
  const engine = createEngine();
  try {
    resetFontEngineMemoStats();
    const base = engine.layoutText(layoutInput());
    const baseStats = getFontEngineMemoStats().layout;

    // text
    const text = engine.layoutText(layoutInput({ text: 'ABAB' }));
    assert.ok(text.width > base.width, 'changed text widens the layout');
    assert.equal(text.text, 'ABAB');

    // letterSpacing
    const tracked = engine.layoutText(layoutInput({ letterSpacing: 5 }));
    assert.ok(tracked.width > base.width, 'letterSpacing widens the layout');
    assert.notEqual(tracked.width, base.width);

    // wordSpacing (passed through style/top-level option)
    const wordSpaced = engine.layoutText(layoutInput({ text: 'A B', wordSpacing: 10 }));
    const wordTight = engine.layoutText(layoutInput({ text: 'A B' }));
    assert.ok(wordSpaced.width > wordTight.width, 'wordSpacing widens the spaced layout');

    // fontSize
    const sized = engine.layoutText(layoutInput({
      font: { family: 'TestSans', sizePx: 40, weight: 400, style: 'normal' },
    }));
    assert.ok(Math.abs(sized.width - base.width * 2) < 1e-9, 'fontSize scales the advance');

    // maxWidth + whiteSpace (wrapping)
    const wrapped = engine.layoutText(layoutInput({ text: 'A B A B', maxWidth: 30, whiteSpace: 'normal' }));
    assert.ok(wrapped.lines.length > 1, 'maxWidth change wraps the text');
    const wrappedAgain = engine.layoutText(layoutInput({ text: 'A B A B', maxWidth: 30, whiteSpace: 'normal' }));
    assert.deepEqual(wrappedAgain, wrapped, 'repeated wrapped input hits and matches');
    const unwrapped = engine.layoutText(layoutInput({ text: 'A B A B', whiteSpace: 'nowrap' }));
    assert.equal(unwrapped.lines.length, 1, 'whiteSpace change is not served from the wrapped entry');

    // lineHeightPx
    const tall = engine.layoutText(layoutInput({ lineHeightPx: 48 }));
    assert.ok(Math.abs(tall.height - base.height * 2) < 1e-9, 'lineHeightPx changes the box height');

    // font weight / family
    const bold = engine.layoutText(layoutInput({
      font: { family: 'TestSans', sizePx: 20, weight: 700, style: 'normal' },
    }));
    assert.equal(bold.lines[0].glyphs[0].fontId, 'TestSans|700|normal|0');
    const alt = engine.layoutText(layoutInput({
      font: { family: 'AltSans', sizePx: 20, weight: 400, style: 'normal' },
    }));
    assert.ok(alt.width < base.width, 'AltSans advance is smaller than TestSans');

    // textAlign (with a fixed box width so alignment is observable)
    const alignedBase = engine.layoutText(layoutInput({ width: 200 }));
    const rightAligned = engine.layoutText(layoutInput({ width: 200, textAlign: 'right' }));
    assert.ok(rightAligned.lines[0].x > alignedBase.lines[0].x, 'textAlign changes glyph x');

    // Unknown option field skips the cache rather than risking a stale hit.
    const beforeUnknown = getFontEngineMemoStats().layout;
    const unknown = engine.layoutText(layoutInput({ someUnknownField: 1 }));
    const afterUnknown = getFontEngineMemoStats().layout;
    assert.equal(afterUnknown.misses, beforeUnknown.misses, 'unknown field bypasses the cache');
    assert.equal(afterUnknown.hits, beforeUnknown.hits, 'unknown field does not hit the cache');
    assert.deepEqual(unknown, base, 'bypassed layout is still correct');

    // Every distinct input above advanced the miss counter, none reused the base entry.
    const afterAll = getFontEngineMemoStats().layout;
    assert.ok(afterAll.misses > baseStats.misses, 'changed fields forced recomputation');
  } finally {
    engine.dispose();
  }
});

test('M482 returned cached layout is frozen and shared; hits never copy', () => {
  const engine = createEngine();
  try {
    resetFontEngineMemoStats();
    const first = engine.layoutText(layoutInput());
    assert.ok(Object.isFrozen(first), 'cached layout result is frozen');
    assert.ok(Object.isFrozen(first.lines[0].glyphs[0]), 'cached glyph is frozen');
    assert.throws(() => { first.width = 999; }, TypeError);
    const second = engine.layoutText(layoutInput());
    assert.equal(second, first, 'hit returns the same frozen instance (no clone on hit)');
  } finally {
    engine.dispose();
  }
});

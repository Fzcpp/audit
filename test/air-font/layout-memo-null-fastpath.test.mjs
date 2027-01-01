/**
 * M514: the last-call layout memo fast path must treat stored `null` field values as matching
 * `null` (e.g. `font.lineHeightPx: null`, the default when no line height is set), so repeated
 * identical calls reuse the cached key instead of rebuilding it on every call. Real value
 * changes (font size, line height) must still invalidate the memo and produce fresh layouts.
 *
 * The memo runs on internal copies of the caller's options, so a Proxy over the caller object
 * cannot observe it. Instead the test spies on `Object.keys`: a fast-path hit performs zero
 * enumerations of engine-owned objects (only the caller's own objects are copied), while a key
 * rebuild enumerates the internal opts/font copies.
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

const realObjectKeys = Object.keys;

function countInternalKeyEnumerations(callerObjects, fn) {
  let internal = 0;
  Object.keys = function spyKeys(target) {
    if (!callerObjects.includes(target)) internal += 1;
    return realObjectKeys(target);
  };
  try {
    return { result: fn(), internal };
  } finally {
    Object.keys = realObjectKeys;
  }
}

function nullLineHeightInput() {
  return {
    text: 'AB',
    font: { family: 'TestSans', sizePx: 20, weight: 400, style: 'normal', lineHeightPx: null },
    whiteSpace: 'nowrap',
    lineHeightPx: null,
  };
}

test('M514 repeated layout with null lineHeightPx fields stays on the last-call memo fast path', () => {
  const engine = createEngine();
  try {
    resetFontEngineMemoStats();
    const firstOpts = nullLineHeightInput();
    const cold = countInternalKeyEnumerations([firstOpts, firstOpts.font], () => engine.layoutText(firstOpts));
    assert.equal(getFontEngineMemoStats().layout.misses, 1, 'first call misses');
    assert.ok(cold.internal > 0, `cold call builds the key (enumerations ${cold.internal})`);

    const secondOpts = nullLineHeightInput();
    const second = countInternalKeyEnumerations([secondOpts, secondOpts.font], () => engine.layoutText(secondOpts));
    const afterSecond = getFontEngineMemoStats().layout;
    assert.equal(second.result, cold.result, 'identical repeat returns the cached frozen layout');
    assert.equal(afterSecond.hits, 1, 'repeat call hits the cache');
    assert.equal(afterSecond.misses, 1, 'repeat call does not recompute');
    assert.equal(second.internal, 0, 'null fields match so the fast path rebuilds no key');

    const thirdOpts = nullLineHeightInput();
    const third = countInternalKeyEnumerations([thirdOpts, thirdOpts.font], () => engine.layoutText(thirdOpts));
    assert.equal(third.result, cold.result, 'third identical call stays on the fast path');
    assert.equal(third.internal, 0, 'third call also skips key rebuilding');
    assert.equal(getFontEngineMemoStats().layout.hits, 2);

    const changedOpts = nullLineHeightInput();
    changedOpts.font.sizePx = 40;
    const changed = countInternalKeyEnumerations([changedOpts, changedOpts.font], () => engine.layoutText(changedOpts));
    const afterChanged = getFontEngineMemoStats().layout;
    assert.ok(changed.internal > 0, `changed font.sizePx rebuilds the key (enumerations ${changed.internal})`);
    assert.equal(afterChanged.misses, 2, 'changed font.sizePx misses');
    assert.equal(afterChanged.hits, 2, 'changed input does not hit the old entry');
    assert.ok(
      Math.abs(changed.result.width - cold.result.width * 2) < 1e-9,
      'changed font.sizePx scales the advance',
    );

    const changedRepeatOpts = nullLineHeightInput();
    changedRepeatOpts.font.sizePx = 40;
    const changedRepeat = countInternalKeyEnumerations(
      [changedRepeatOpts, changedRepeatOpts.font],
      () => engine.layoutText(changedRepeatOpts),
    );
    assert.equal(changedRepeat.result, changed.result, 'repeat of the changed input hits the cache');
    assert.equal(changedRepeat.internal, 0, 'repeat of the changed input reuses the memo');

    const tallOpts = nullLineHeightInput();
    tallOpts.lineHeightPx = 48;
    const tall = countInternalKeyEnumerations([tallOpts, tallOpts.font], () => engine.layoutText(tallOpts));
    assert.ok(tall.internal > 0, 'changed lineHeightPx (null -> 48) rebuilds the key');
    assert.notEqual(tall.result.height, cold.result.height, 'null lineHeightPx does not match 48');
    assert.equal(tall.result.text, 'AB');
  } finally {
    engine.dispose();
  }
});

test('M514 null never matches undefined, 0, or the string "null" in the layout memo', () => {
  const engine = createEngine();
  try {
    resetFontEngineMemoStats();
    const nullOpts = nullLineHeightInput();
    const nullLayout = engine.layoutText(nullOpts);
    const baseMisses = getFontEngineMemoStats().layout.misses;
    const baseHits = getFontEngineMemoStats().layout.hits;

    const zeroOpts = nullLineHeightInput();
    zeroOpts.lineHeightPx = 0;
    const zeroLayout = engine.layoutText(zeroOpts);
    let stats = getFontEngineMemoStats().layout;
    assert.equal(stats.misses, baseMisses + 1, 'lineHeightPx 0 misses against stored null');
    assert.equal(stats.hits, baseHits, 'lineHeightPx 0 does not hit the null entry');

    const stringOpts = nullLineHeightInput();
    stringOpts.lineHeightPx = 'null';
    const stringLayout = engine.layoutText(stringOpts);
    stats = getFontEngineMemoStats().layout;
    assert.equal(stats.misses, baseMisses + 2, 'lineHeightPx "null" misses against stored null');
    assert.equal(stats.hits, baseHits, 'lineHeightPx "null" does not hit the null entry');

    const undefinedOpts = nullLineHeightInput();
    undefinedOpts.lineHeightPx = undefined;
    engine.layoutText(undefinedOpts);
    stats = getFontEngineMemoStats().layout;
    assert.equal(stats.misses, baseMisses + 3, 'lineHeightPx undefined misses against stored null');
    assert.equal(stats.hits, baseHits, 'lineHeightPx undefined does not hit the null entry');

    assert.equal(zeroLayout.text, nullLayout.text);
    assert.equal(stringLayout.text, nullLayout.text);

    // Returning to the exact null input still hits the memo entry built for it.
    const backOpts = nullLineHeightInput();
    const back = engine.layoutText(backOpts);
    stats = getFontEngineMemoStats().layout;
    assert.equal(back, nullLayout, 'returning to the null input hits its cached layout');
    assert.equal(stats.hits, baseHits + 1);
  } finally {
    engine.dispose();
  }
});

test('M514 measureText with null lineHeightPx also stays on the last-call memo fast path', () => {
  const engine = createEngine();
  try {
    resetFontEngineMemoStats();
    const style = () => ({ family: 'TestSans', sizePx: 20, weight: 400, style: 'normal', lineHeightPx: null });

    const s1 = style();
    const cold = countInternalKeyEnumerations([s1], () => engine.measureText('AB', s1));
    assert.equal(getFontEngineMemoStats().layout.misses, 1, 'first measureText call misses');

    const s2 = style();
    const repeat = countInternalKeyEnumerations([s2], () => engine.measureText('AB', s2));
    const stats = getFontEngineMemoStats().layout;
    assert.equal(stats.hits, 1, 'repeat measureText call hits the cache');
    assert.equal(repeat.internal, 0, 'repeat measureText skips key rebuilding');
    assert.equal(repeat.result.width, cold.result.width);

    const s3 = style();
    s3.sizePx = 40;
    const resized = countInternalKeyEnumerations([s3], () => engine.measureText('AB', s3));
    assert.ok(resized.internal > 0, 'changed style sizePx rebuilds the key');
    assert.ok(Math.abs(resized.result.width - cold.result.width * 2) < 1e-9);
  } finally {
    engine.dispose();
  }
});

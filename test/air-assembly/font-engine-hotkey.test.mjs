/** M805 FONTKEY: family-list parsing, font descriptor and layout memo key parity. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAssemblyFontEngine,
  fontDescriptorFromStyle,
  getFontEngineMemoStats,
  parseFamilyListInput,
  resetFontEngineMemoStats,
} from '../../src/air-assembly/font-engine.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';

function assetFor(advanceUnits) {
  return {
    unitsPerEm: 1000, fontSizePx: 1000, ascenderUnits: 800, descenderUnits: 200, lineGapUnits: 40, xHeightUnits: 500,
    faceIndex: 0, fontHash: 0x0badf00d, codePoints: [0x20, 0x41, 0x42, 0x56], kernPairsUnits: [],
    advancesUnits: [250, advanceUnits, advanceUnits, advanceUnits], coverageIntervals: [{ start: 0x20, end: 0x7e }],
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

test('M805 parseFamilyListInput keeps quoted commas, fallbacks, spaces and duplicates stable', () => {
  resetFontEngineMemoStats();
  const input = ' "Foo, Bar" ,  Foo , "Bar Baz" , Foo , sans-serif ';
  const expected = {
    names: ['Foo, Bar', 'Foo', 'Bar Baz', 'Foo', 'sans-serif'],
    css: '"Foo, Bar", Foo, Bar Baz, Foo, sans-serif',
  };
  const first = parseFamilyListInput(input);
  assert.deepEqual(first, expected);
  assert.equal(getFontEngineMemoStats().familyList.misses, 1);
  first.names.push('MUTATED');
  for (let i = 0; i < 3; i += 1) assert.deepEqual(parseFamilyListInput(input), expected);
  assert.equal(getFontEngineMemoStats().familyList.hits, 3);
  assert.equal(getFontEngineMemoStats().familyList.misses, 1);
  assert.deepEqual(parseFamilyListInput(['Foo, Bar', 'serif']), parseFamilyListInput('"Foo, Bar", serif'));
  for (const empty of ['', null, undefined]) assert.equal(parseFamilyListInput(empty), null);
});

test('M805 fontDescriptorFromStyle parity across repeated and alternating families', () => {
  resetFontEngineMemoStats();
  const styleA = { fontFamily: '"Foo, Bar", serif', fontSize: 16, fontWeight: 600 };
  const first = fontDescriptorFromStyle(styleA, 'X', 16);
  assert.deepEqual(first, {
    family: 'Foo, Bar', familyList: ['Foo, Bar', 'serif'], familyCss: '"Foo, Bar", serif',
    weight: 600, style: 'normal', sizePx: 16, lineHeightPx: null,
  });
  assert.deepEqual(Object.keys(first).sort(),
    ['family', 'familyCss', 'familyList', 'lineHeightPx', 'sizePx', 'style', 'weight']);
  const styleB = { fontFamily: ['Alt', 'TestSans'], fontSize: 24, fontWeight: 700 };
  const b = fontDescriptorFromStyle(styleB, 'X', 16);
  assert.deepEqual([b.family, b.sizePx, b.weight], ['Alt', 24, 700]);
  for (let i = 0; i < 3; i += 1) {
    const aAgain = fontDescriptorFromStyle(styleA, 'X', 16);
    assert.deepEqual(aAgain, first);
    assert.notEqual(aAgain, first, 'cached hit returns a fresh clone');
    assert.deepEqual(fontDescriptorFromStyle(styleB, 'X', 16), b);
  }
  first.familyList.push('MUTATED');
  assert.deepEqual(fontDescriptorFromStyle(styleA, 'X', 16).familyList, ['Foo, Bar', 'serif']);
  assert.equal(fontDescriptorFromStyle({ fontFamily: '"Foo, Bar", serif', fontSize: 32, fontWeight: 600 }, 'X', 16).sizePx, 32);
  assert.equal(fontDescriptorFromStyle({ fontFamily: '"Foo, Bar", serif', fontSize: 16, fontWeight: 700 }, 'X', 16).weight, 700);
  assert.equal(fontDescriptorFromStyle({ fontFamily: '"Foo, Bar, serif"', fontSize: 16, fontWeight: 600 }, 'X', 16).family, 'Foo, Bar, serif');
  assert.equal(fontDescriptorFromStyle({ fontFamily: 'Other, serif', fontSize: 16, fontWeight: 600 }, 'X', 16).family, 'Other');
});

function layoutInput(overrides = {}) {
  return { text: 'AB', font: { family: 'TestSans', sizePx: 20, weight: 400, style: 'normal' }, whiteSpace: 'nowrap', lineHeightPx: 24, ...overrides };
}

test('M805 layout memo key alternates families and wordSpacing without stale hits', () => {
  const engine = createEngine();
  try {
    resetFontEngineMemoStats();
    const base = engine.layoutText(layoutInput());
    const altInput = layoutInput({ font: { family: 'AltSans', sizePx: 20, weight: 400, style: 'normal' } });
    const alt = engine.layoutText(altInput);
    assert.ok(alt.width < base.width, 'AltSans (advance 500) is narrower than TestSans (advance 620)');
    const sized = engine.layoutText(layoutInput({ font: { family: 'TestSans', sizePx: 40, weight: 400, style: 'normal' } }));
    assert.ok(sized.width > base.width, 'fontSize change yields a wider layout');
    const boldInput = layoutInput({ font: { family: 'TestSans', sizePx: 20, weight: 700, style: 'normal' } });
    const bold = engine.layoutText(boldInput);
    assert.notEqual(bold, base, 'weight change misses the memo and yields a distinct result');
    assert.ok(getFontEngineMemoStats().layout.misses >= 4, 'each changed key field recorded a miss');
    const wsNumber = engine.layoutText(layoutInput({ text: 'A B', wordSpacing: 10 }));
    const wsString = engine.layoutText(layoutInput({ text: 'A B', wordSpacing: '10px' }));
    const wsNone = engine.layoutText(layoutInput({ text: 'A B' }));
    assert.ok(wsNumber.width > wsNone.width, 'numeric wordSpacing widens the spaced layout');
    assert.ok(wsString.width >= wsNone.width);
    for (let i = 0; i < 3; i += 1) {
      assert.equal(engine.layoutText(layoutInput()).width, base.width);
      assert.equal(engine.layoutText(altInput).width, alt.width);
      assert.equal(engine.layoutText(boldInput).width, bold.width);
      assert.equal(engine.layoutText(layoutInput({ text: 'A B', wordSpacing: 10 })).width, wsNumber.width);
      assert.equal(engine.layoutText(layoutInput({ text: 'A B', wordSpacing: '10px' })).width, wsString.width);
    }
  } finally {
    engine.dispose();
  }
});

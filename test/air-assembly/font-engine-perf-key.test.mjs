/**
 * M662: targeted hot-path optimization of the assembly font engine layout memo key.
 *
 * Locks the guarantees of the fast single-pass `layoutMemoKey` path and the removal of the
 * redundant `safePlainCopy` of `font` / `style` in `layoutText`:
 *   1. Options that differ in ANY single field never share a memo result (no cross-style hits);
 *   2. Identical fields in fresh object/array references hit the memo and return the same value;
 *   3. Field insertion order does not change the memo entry;
 *   4. `layoutText` returns the expected `lines` / `rect` geometry for the FontAsset advances;
 *   5. Caller mutation of the options (or nested font fields) after a call never poisons the cache.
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

test('M662 layoutText geometry: lines/rect match the FontAsset advances', () => {
  const engine = createEngine();
  try {
    const result = engine.layoutText(layoutInput());
    assert.equal(result.text, 'AB');
    assert.equal(result.lines.length, 1);
    assert.ok(Math.abs(result.height - 24) < 1e-4, `height ${result.height}`);
    assert.equal(result.rect.width, result.width);
    assert.equal(result.rect.height, result.height);
    const line = result.lines[0];
    assert.equal(line.y, 0);
    assert.ok(Math.abs(line.height - 24) < 1e-4, `line height ${line.height}`);
    assert.equal(line.glyphs.length, 2);
    const advance = line.glyphs[0].advancePx;
    assert.ok(Math.abs(advance - 12.4) < 1e-4, `advance ${advance}`);
    assert.ok(Math.abs(line.glyphs[0].x) < 1e-4, `glyph0 x ${line.glyphs[0].x}`);
    assert.ok(Math.abs(line.glyphs[1].x - advance) < 1e-4, `glyph1 x ${line.glyphs[1].x}`);
    assert.ok(Math.abs(result.width - 2 * advance) < 1e-4, `width ${result.width}`);
  } finally {
    engine.dispose();
  }
});

test('M662 options differing in a single field never share a memo result', () => {
  const engine = createEngine();
  try {
    resetFontEngineMemoStats();
    const base = engine.layoutText(layoutInput());
    const alignedBase = engine.layoutText(layoutInput({ width: 200 }));
    const tight = engine.layoutText(layoutInput({ text: 'A B' }));
    assert.equal(getFontEngineMemoStats().layout.misses, 3, 'three distinct inputs miss');

    const variants = [
      ['text', layoutInput({ text: 'ABA' }), (r) => {
        assert.equal(r.text, 'ABA');
        assert.ok(r.width > base.width);
      }],
      ['letterSpacing', layoutInput({ letterSpacing: 4 }), (r) => {
        assert.ok(r.width > base.width);
      }],
      ['lineHeightPx', layoutInput({ lineHeightPx: 40 }), (r) => {
        assert.ok(r.height > base.height);
      }],
      ['wordSpacing', layoutInput({ text: 'A B', wordSpacing: 12 }), (r) => {
        assert.ok(r.width > tight.width);
      }],
      ['maxWidth', layoutInput({ text: 'A B A', maxWidth: 30, whiteSpace: 'normal' }), (r) => {
        assert.ok(r.lines.length > 1);
      }],
      ['whiteSpace', layoutInput({ text: 'A B A', maxWidth: 30, whiteSpace: 'nowrap' }), (r) => {
        assert.equal(r.lines.length, 1);
      }],
      ['textAlign', layoutInput({ width: 200, textAlign: 'right' }), (r) => {
        assert.ok(r.lines[0].x > alignedBase.lines[0].x);
      }],
      ['textTransform', layoutInput({ text: 'Ab', textTransform: 'uppercase' }), () => {}],
      ['font weight', layoutInput({ font: { family: 'TestSans', sizePx: 20, weight: 700, style: 'normal' } }), (r) => {
        assert.equal(r.lines[0].glyphs[0].fontId, 'TestSans|700|normal|0');
      }],
      ['font style', layoutInput({ font: { family: 'TestSans', sizePx: 20, weight: 400, style: 'italic' } }), () => {}],
      ['font size', layoutInput({ font: { family: 'TestSans', sizePx: 40, weight: 400, style: 'normal' } }), (r) => {
        assert.ok(Math.abs(r.width - base.width * 2) < 1e-4);
      }],
      ['font family', layoutInput({ font: { family: 'AltSans', sizePx: 20, weight: 400, style: 'normal' } }), (r) => {
        assert.ok(r.width < base.width);
      }],
      ['font familyList', layoutInput({
        font: { family: 'TestSans', familyList: ['AltSans', 'TestSans'], sizePx: 20, weight: 400, style: 'normal' },
      }), (r) => {
        assert.ok(r.width < base.width);
      }],
    ];

    for (const [name, input, check] of variants) {
      const before = getFontEngineMemoStats().layout;
      const result = engine.layoutText(input);
      const after = getFontEngineMemoStats().layout;
      assert.equal(after.misses, before.misses + 1, `${name}: single-field change misses the memo`);
      assert.equal(after.hits, before.hits, `${name}: no hit for a changed field`);
      assert.notEqual(result, base, `${name}: result is not the base entry`);
      check(result);
    }

    // The original shape still resolves to the original cached entry after all variants ran.
    const hitsBefore = getFontEngineMemoStats().layout.hits;
    assert.equal(engine.layoutText(layoutInput()), base);
    assert.equal(getFontEngineMemoStats().layout.hits, hitsBefore + 1);
  } finally {
    engine.dispose();
  }
});

test('M662 identical fields in fresh object/array references hit the memo (key order independent)', () => {
  const engine = createEngine();
  try {
    resetFontEngineMemoStats();
    const first = engine.layoutText(layoutInput());
    const afterFirst = getFontEngineMemoStats().layout;
    assert.equal(afterFirst.misses, 1);
    assert.ok(afterFirst.keyLength > 0, 'key length is reported');

    const second = engine.layoutText(layoutInput({
      font: { style: 'normal', weight: 400, sizePx: 20, familyList: ['TestSans'], family: 'TestSans' },
    }));
    assert.equal(second, first, 'fresh font object/array with identical content reuses the cached layout');
    const afterSecond = getFontEngineMemoStats().layout;
    assert.equal(afterSecond.hits, afterFirst.hits + 1);
    assert.equal(afterSecond.misses, afterFirst.misses);
    assert.equal(afterSecond.keyLength, afterFirst.keyLength, 'same input yields the same key length');

    const reordered = {
      lineHeightPx: 24,
      whiteSpace: 'nowrap',
      font: { style: 'normal', weight: 400, sizePx: 20, family: 'TestSans' },
      text: 'AB',
    };
    const third = engine.layoutText(reordered);
    assert.equal(third, first, 'field insertion order does not change the memo entry');
    assert.equal(getFontEngineMemoStats().layout.hits, afterSecond.hits + 1);

    // `style` fallback produces the same geometry as the explicit `font` descriptor.
    const viaStyle = engine.layoutText({
      text: 'AB',
      style: { fontFamily: 'TestSans', fontSize: 20, fontWeight: 400, fontStyle: 'normal' },
      whiteSpace: 'nowrap',
      lineHeightPx: 24,
    });
    assert.deepEqual(viaStyle.rect, first.rect);
    assert.deepEqual(viaStyle.lines, first.lines);
    assert.equal(viaStyle.lines[0].glyphs[0].fontId, first.lines[0].glyphs[0].fontId);
  } finally {
    engine.dispose();
  }
});

test('M662 caller mutation of options or nested font fields after a call never poisons the cache', () => {
  const engine = createEngine();
  try {
    resetFontEngineMemoStats();
    const opts = layoutInput();
    const first = engine.layoutText(opts);
    const hitsBefore = getFontEngineMemoStats().layout.hits;
    assert.equal(engine.layoutText(opts), first, 'repeat with unchanged object hits');
    assert.equal(getFontEngineMemoStats().layout.hits, hitsBefore + 1);

    opts.maxWidth = 30;
    opts.whiteSpace = 'normal';
    opts.text = 'A B A';
    const mutated = engine.layoutText(opts);
    assert.notEqual(mutated, first);
    assert.ok(mutated.lines.length > 1, 'mutated options are re-laid out, not served from the old entry');
    assert.equal(engine.layoutText(layoutInput()), first, 'original shape still hits its own entry');

    const fontOpts = layoutInput();
    const before = engine.layoutText(fontOpts);
    fontOpts.font.sizePx = 40;
    const after = engine.layoutText(fontOpts);
    assert.notEqual(after, before);
    assert.ok(Math.abs(after.width - before.width * 2) < 1e-4, 'mutated nested font size is observed');

    const arrFont = { family: 'TestSans', familyList: ['TestSans'], sizePx: 20, weight: 400, style: 'normal' };
    const arrOpts = layoutInput({ font: arrFont });
    const beforeArr = engine.layoutText(arrOpts);
    arrFont.familyList[0] = 'AltSans';
    const afterArr = engine.layoutText(arrOpts);
    assert.ok(afterArr.width < beforeArr.width, 'mutated nested familyList array is observed');
  } finally {
    engine.dispose();
  }
});

test('M662 unknown option fields skip the cache and hostile option objects never throw', () => {
  const engine = createEngine();
  try {
    resetFontEngineMemoStats();
    const a = engine.layoutText(layoutInput({ someUnknownOption: 1 }));
    const b = engine.layoutText(layoutInput({ someUnknownOption: 2 }));
    assert.notEqual(a, b, 'unknown option field is not cached');
    assert.deepEqual(a.rect, b.rect);

    const hostileOptions = new Proxy({ text: 'AB', lineHeightPx: 24, whiteSpace: 'nowrap' }, {
      get(target, prop) {
        if (prop === 'font') throw new Error('hostile font getter');
        return target[prop];
      },
      ownKeys() {
        throw new Error('hostile ownKeys trap');
      },
    });
    let hostileResult;
    assert.doesNotThrow(() => {
      hostileResult = engine.layoutText(hostileOptions);
    });
    assert.ok(Array.isArray(hostileResult.lines));

    // Raw `font` objects are no longer plain-copied by layoutText: throwing accessors must be
    // absorbed by the guarded descriptor readers.
    const hostileFont = {
      sizePx: 20,
      get family() {
        throw new Error('hostile family');
      },
      get fontFamily() {
        throw new Error('hostile fontFamily');
      },
      get fontFamilyList() {
        throw new Error('hostile familyList');
      },
    };
    let fontResult;
    assert.doesNotThrow(() => {
      fontResult = engine.layoutText({ text: 'AB', font: hostileFont, lineHeightPx: 24, whiteSpace: 'nowrap' });
    });
    assert.ok(Array.isArray(fontResult.lines));
    assert.ok(fontResult.width > 0);
  } finally {
    engine.dispose();
  }
});

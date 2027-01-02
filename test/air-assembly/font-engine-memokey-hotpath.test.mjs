/**
 * M730: hot-path allocation reduction in the assembly font engine layout memo key and
 * `safePlainCopy` / `measureText` input handling.
 *
 * Locks:
 *   1. Collision safety — changing any option or font-descriptor field that reaches text-layout
 *      changes the memo key (miss + distinct cache entry) and, where the field affects geometry,
 *      changes the measured/layout result;
 *   2. Alternating / interleaved inputs (including fields present on one input and absent on the
 *      next) reproduce the canonical key of their first call — the double-buffered key scratch
 *      never leaks stale slots into a later key;
 *   3. Array-valued memo fields (familyList / fontFamilyList) compare by content, miss on
 *      in-place mutation, and fail closed on throwing getters / proxy traps;
 *   4. `safePlainCopy` snapshot semantics stay intact for layoutText options (inherited and
 *      non-enumerable fields stay dropped; own `__proto__` stays a data property; unreadable
 *      own fields throw typed errors with `cause`) and measureText never mutates callers.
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

const BASE_FONT = { family: 'TestSans', sizePx: 20, weight: 400, style: 'normal' };

function layoutInput(overrides = {}) {
  return {
    text: 'AB',
    font: { ...BASE_FONT },
    whiteSpace: 'nowrap',
    lineHeightPx: 24,
    ...overrides,
  };
}

test('M730 every layout-affecting option field yields its own memo key and result', () => {
  const engine = createEngine();
  try {
    resetFontEngineMemoStats();
    const base = engine.layoutText(layoutInput());
    assert.equal(getFontEngineMemoStats().layout.misses, 1);

    const alignedBase = engine.layoutText(layoutInput({ width: 100 }));
    const wrappedBase = engine.layoutText(layoutInput({ text: 'A B A', maxWidth: 30, whiteSpace: 'normal' }));
    assert.ok(wrappedBase.lines.length > 1, 'wrapped base spans multiple lines');
    const spacedBase = engine.layoutText(layoutInput({ text: 'A B' }));
    const lhMultiplierBase = engine.layoutText({ text: 'AB', font: { ...BASE_FONT }, whiteSpace: 'nowrap', lineHeight: 1.2 });
    const tabBase = engine.layoutText(layoutInput({ text: 'A\tB' }));
    const fontLhBase = engine.layoutText({
      text: 'AB', font: { ...BASE_FONT, lineHeightPx: 24 }, whiteSpace: 'nowrap',
    });

    const variants = [
      ['text', layoutInput({ text: 'ABA' }), base, (r) => assert.ok(r.width > base.width)],
      ['letterSpacing', layoutInput({ letterSpacing: 4 }), base, (r) => assert.ok(r.width > base.width)],
      ['lineHeightPx', layoutInput({ lineHeightPx: 40 }), base, (r) => {
        assert.ok(r.height > base.height);
        assert.ok(Math.abs(r.height - 40) < 1e-4);
      }],
      ['lineHeight', { text: 'AB', font: { ...BASE_FONT }, whiteSpace: 'nowrap', lineHeight: 2.4 }, lhMultiplierBase, (r) => {
        assert.ok(r.height > lhMultiplierBase.height);
      }],
      ['whiteSpace', layoutInput({ text: 'A B A', maxWidth: 30, whiteSpace: 'nowrap' }), wrappedBase, (r) => {
        assert.equal(r.lines.length, 1);
      }],
      ['maxWidth', layoutInput({ text: 'A B A', maxWidth: 1000, whiteSpace: 'normal' }), wrappedBase, (r) => {
        assert.equal(r.lines.length, 1);
      }],
      ['textAlign', layoutInput({ width: 100, textAlign: 'right' }), alignedBase, (r) => {
        assert.ok(r.lines[0].x > alignedBase.lines[0].x);
      }],
      ['textTransform', layoutInput({ textTransform: 'uppercase' }), base, () => {}],
      ['width', layoutInput({ width: 200 }), alignedBase, (r) => assert.ok(r.width > alignedBase.width)],
      ['tabSize', layoutInput({ text: 'A\tB', tabSize: 2 }), tabBase, () => {}],
      ['includeKerning', layoutInput({ includeKerning: false }), base, () => {}],
      ['kerning', layoutInput({ kerning: false }), base, () => {}],
      ['fontKerning', layoutInput({ fontKerning: 'none' }), base, () => {}],
      ['tabularNumeric', layoutInput({ tabularNumeric: true }), base, () => {}],
      ['wordSpacing', layoutInput({ text: 'A B', wordSpacing: 12 }), spacedBase, (r) => {
        assert.ok(r.width > spacedBase.width);
      }],
      ['font family', layoutInput({ font: { ...BASE_FONT, family: 'AltSans' } }), base, (r) => {
        assert.ok(r.width < base.width);
      }],
      ['font familyList array', layoutInput({
        font: { family: 'TestSans', familyList: ['AltSans', 'TestSans'], sizePx: 20, weight: 400, style: 'normal' },
      }), base, (r) => assert.ok(r.width < base.width)],
      ['font weight', layoutInput({ font: { ...BASE_FONT, weight: 700 } }), base, (r) => {
        assert.equal(r.lines[0].glyphs[0].fontId, 'TestSans|700|normal|0');
      }],
      ['font style', layoutInput({ font: { ...BASE_FONT, style: 'italic' } }), base, (r) => {
        assert.notEqual(r.lines[0].glyphs[0].fontId, base.lines[0].glyphs[0].fontId);
      }],
      ['font sizePx', layoutInput({ font: { ...BASE_FONT, sizePx: 40 } }), base, (r) => {
        assert.ok(Math.abs(r.width - base.width * 2) < 1e-4);
      }],
      ['font lineHeightPx', {
        text: 'AB', font: { ...BASE_FONT, lineHeightPx: 48 }, whiteSpace: 'nowrap',
      }, fontLhBase, (r) => {
        assert.ok(r.height > fontLhBase.height);
        assert.ok(Math.abs(r.height - 48) < 1e-4);
      }],
    ];

    for (const [name, input, reference, check] of variants) {
      const before = getFontEngineMemoStats().layout;
      const result = engine.layoutText(input);
      const after = getFontEngineMemoStats().layout;
      assert.equal(after.misses, before.misses + 1, `${name}: single-field change misses the memo`);
      assert.equal(after.hits, before.hits, `${name}: no hit for a changed field`);
      assert.equal(after.size, before.size + 1, `${name}: distinct key creates its own cache entry`);
      assert.notEqual(result, reference, `${name}: result is not the reference entry`);
      check(result);
    }

    const hitsBefore = getFontEngineMemoStats().layout.hits;
    assert.equal(engine.layoutText(layoutInput()), base, 'original shape still resolves to its own entry');
    assert.equal(getFontEngineMemoStats().layout.hits, hitsBefore + 1);

    // `font.fontFamily` is an alias normalized into the same descriptor as `font.family`, so it
    // canonicalizes to the AltSans entry instead of creating a duplicate key.
    const altByAlias = engine.layoutText(layoutInput({
      font: { fontFamily: 'AltSans', sizePx: 20, weight: 400, style: 'normal' },
    }));
    const altByFamily = engine.layoutText(layoutInput({ font: { ...BASE_FONT, family: 'AltSans' } }));
    assert.equal(altByAlias, altByFamily, 'alias family fields canonicalize to the same descriptor entry');
    assert.notEqual(altByAlias, base);

    // The string CSS list and the equivalent name array normalize to the same descriptor entry.
    const listCss = engine.layoutText(layoutInput({
      font: { fontFamilyList: 'AltSans, TestSans', sizePx: 20, weight: 400, style: 'normal' },
    }));
    const listArray = engine.layoutText(layoutInput({
      font: { family: 'TestSans', familyList: ['AltSans', 'TestSans'], sizePx: 20, weight: 400, style: 'normal' },
    }));
    assert.equal(listCss, listArray, 'CSS list string and name array canonicalize to the same entry');
    assert.ok(listCss.width < base.width);

    // `font.fontSize` (number) normalizes to the same descriptor as `font.sizePx`.
    const sizeByAlias = engine.layoutText(layoutInput({
      font: { family: 'TestSans', fontSize: 40, weight: 400, style: 'normal' },
    }));
    const sizeBySizePx = engine.layoutText(layoutInput({ font: { ...BASE_FONT, sizePx: 40 } }));
    assert.equal(sizeByAlias, sizeBySizePx, 'fontSize and sizePx canonicalize to the same entry');
    assert.ok(Math.abs(sizeByAlias.width - base.width * 2) < 1e-4);
  } finally {
    engine.dispose();
  }
});

test('M730 array-valued family fields compare by content, miss on mutation and skip un-taggable arrays', () => {
  const engine = createEngine();
  try {
    resetFontEngineMemoStats();
    const arr = ['AltSans', 'TestSans'];
    const fontWith = (familyList) => ({ family: 'TestSans', familyList, sizePx: 20, weight: 400, style: 'normal' });
    const first = engine.layoutText(layoutInput({ font: fontWith(arr) }));
    const s1 = getFontEngineMemoStats().layout;
    assert.equal(s1.misses, 1);
    assert.ok(first.width < 24.8, `leading AltSans face wins the first-list lookup, got ${first.width}`);

    const fresh = engine.layoutText(layoutInput({ font: fontWith(['AltSans', 'TestSans']) }));
    assert.equal(fresh, first, 'equal fresh array content hits the same memo entry');
    assert.equal(getFontEngineMemoStats().layout.hits, s1.hits + 1);

    arr[0] = 'TestSans';
    const mutated = engine.layoutText(layoutInput({ font: fontWith(arr) }));
    assert.notEqual(mutated, first, 'in-place array mutation misses the memo');
    assert.ok(mutated.width > first.width, 'mutated familyList content changes the measured face');
    const s2 = getFontEngineMemoStats().layout;
    assert.equal(s2.misses, s1.misses + 1);
    assert.equal(s2.hits, s1.hits + 1);

    arr[0] = 'AltSans';
    assert.equal(engine.layoutText(layoutInput({ font: fontWith(arr) })), first, 'restored content hits the original entry');

    // Order is part of the content: a reordered list is a distinct layout input (distinct key).
    const reorderedBefore = getFontEngineMemoStats().layout;
    const reordered = engine.layoutText(layoutInput({ font: fontWith(['TestSans', 'AltSans']) }));
    assert.notEqual(reordered, first, 'reordered familyList yields its own entry');
    assert.equal(getFontEngineMemoStats().layout.misses, reorderedBefore.misses + 1);

    // An object-valued known option field is un-taggable: the cache is skipped, never stale.
    const untaggableBefore = getFontEngineMemoStats().layout;
    const objectValued = () => layoutInput({ lineHeightPx: { value: 24 } });
    let un1;
    let un2;
    assert.doesNotThrow(() => {
      un1 = engine.layoutText(objectValued());
      un2 = engine.layoutText(objectValued());
    });
    assert.notEqual(un1, un2, 'un-taggable object field input is never cached');
    assert.deepEqual(un1.rect, un2.rect, 'un-taggable input still lays out consistently');
    const untaggableAfter = getFontEngineMemoStats().layout;
    assert.equal(untaggableAfter.misses, untaggableBefore.misses, 'skipped input never records a miss');
    assert.equal(untaggableAfter.hits, untaggableBefore.hits, 'skipped input never hits the cache');

    // An array whose element getter throws must fail closed with a typed error (no default-family fallback).
    const hostileCause = new Error('hostile array element');
    const hostileArr = ['AltSans', 'TestSans'];
    Object.defineProperty(hostileArr, 0, {
      get() {
        throw hostileCause;
      },
      enumerable: true,
      configurable: true,
    });
    assert.throws(
      () => engine.layoutText(layoutInput({ font: fontWith(hostileArr) })),
      (err) => err && err.code === 'AIR_ASSEMBLY_INVALID_OPTIONS' && err.cause === hostileCause,
    );
  } finally {
    engine.dispose();
  }
});

test('M730 alternating and interleaved inputs reproduce canonical keys (no scratch slot leakage)', () => {
  const engine = createEngine();
  try {
    resetFontEngineMemoStats();
    const withList = layoutInput({
      font: { family: 'TestSans', familyList: ['TestSans', 'AltSans'], sizePx: 20, weight: 400, style: 'normal' },
    });
    const withAlt = layoutInput({
      text: 'ABA',
      letterSpacing: 2,
      font: { family: 'AltSans', familyList: ['AltSans', 'TestSans'], sizePx: 20, weight: 700, style: 'normal' },
    });
    const noList = layoutInput();
    const zeroLetterSpacing = layoutInput({ letterSpacing: 0 });

    const a1 = engine.layoutText(withList);
    const b1 = engine.layoutText(withAlt);
    const n1 = engine.layoutText(noList);
    const z1 = engine.layoutText(zeroLetterSpacing);
    assert.notEqual(a1, b1);
    assert.notEqual(a1, n1, 'familyList present vs absent never share an entry');
    assert.notEqual(n1, z1, 'letterSpacing absent vs explicit 0 never share an entry');
    const first = getFontEngineMemoStats().layout;
    assert.equal(first.misses, 4);
    assert.equal(first.hits, 0);

    // Revisit in a different order: each input hits the exact entry created on its first call.
    assert.equal(engine.layoutText(withAlt), b1);
    assert.equal(engine.layoutText(noList), n1);
    assert.equal(engine.layoutText(withList), a1);
    assert.equal(engine.layoutText(zeroLetterSpacing), z1);
    assert.equal(engine.layoutText(withList), a1);
    assert.equal(engine.layoutText(withAlt), b1);
    const revisited = getFontEngineMemoStats().layout;
    assert.equal(revisited.hits, 6);
    assert.equal(revisited.misses, 4);

    // Fresh objects with reordered keys and the same content still hit after the interleaving.
    const reordered = engine.layoutText({
      font: { style: 'normal', weight: 400, sizePx: 20, family: 'TestSans', familyList: ['TestSans', 'AltSans'] },
      lineHeightPx: 24,
      whiteSpace: 'nowrap',
      text: 'AB',
    });
    assert.equal(reordered, a1, 'key order does not change the canonical key');
    assert.equal(getFontEngineMemoStats().layout.hits, 7);
  } finally {
    engine.dispose();
  }
});

test('M730 equivalent inputs canonicalize to the same memo entry', () => {
  const engine = createEngine();
  try {
    resetFontEngineMemoStats();
    const base = engine.layoutText(layoutInput());
    const afterBase = getFontEngineMemoStats().layout;

    // wordSpacing px string normalizes to the same number as a numeric wordSpacing.
    const numeric = engine.layoutText(layoutInput({ text: 'A B', wordSpacing: 12 }));
    const pxString = engine.layoutText(layoutInput({ text: 'A B', wordSpacing: '12px' }));
    assert.deepEqual(pxString.rect, numeric.rect);
    assert.equal(getFontEngineMemoStats().layout.hits, afterBase.hits + 1, 'px string hits the numeric entry');

    // wordSpacing via style fallback produces the same normalized key as top-level wordSpacing.
    const viaStyle = engine.layoutText({
      text: 'A B',
      style: { fontFamily: 'TestSans', fontSize: 20, fontWeight: 400, style: 'normal', wordSpacing: 12 },
      whiteSpace: 'nowrap',
      lineHeightPx: 24,
    });
    assert.deepEqual(viaStyle.rect, numeric.rect);
    assert.equal(getFontEngineMemoStats().layout.hits, afterBase.hits + 2, 'style wordSpacing hits the same entry');

    // Null-prototype options are plain-copied and hit the plain-object entry.
    const nullProto = Object.assign(Object.create(null), layoutInput());
    assert.equal(engine.layoutText(nullProto), base, 'null-prototype options hit the same entry');

    // Non-enumerable and inherited option fields are not own data and stay dropped.
    const hidden = layoutInput();
    Object.defineProperty(hidden, 'letterSpacing', { value: 9, enumerable: false, configurable: true });
    assert.equal(engine.layoutText(hidden), base, 'non-enumerable field is dropped by the plain copy');
    const inherited = Object.create({ letterSpacing: 9 });
    Object.assign(inherited, layoutInput());
    assert.equal(engine.layoutText(inherited), base, 'inherited field is dropped by the plain copy');

    // Own `__proto__` data property is copied as data, never pollutes the prototype, and the
    // unknown key skips the cache instead of risking a stale hit.
    const protoKey = layoutInput();
    Object.defineProperty(protoKey, '__proto__', {
      value: { letterSpacing: 99 }, enumerable: true, writable: true, configurable: true,
    });
    let protoResult;
    assert.doesNotThrow(() => {
      protoResult = engine.layoutText(protoKey);
    });
    assert.deepEqual(protoResult.rect, base.rect, 'own __proto__ key does not change the layout');
    assert.equal(({}).letterSpacing, undefined, 'global Object.prototype is untouched');

    // Unreadable own option fields fail closed with a typed error (never silently defaulted).
    const letterSpacingCause = new Error('hostile letterSpacing');
    const unreadable = layoutInput();
    Object.defineProperty(unreadable, 'letterSpacing', {
      get() {
        throw letterSpacingCause;
      },
      enumerable: true,
      configurable: true,
    });
    assert.throws(
      () => engine.layoutText(unreadable),
      (err) => err && err.code === 'AIR_ASSEMBLY_INVALID_OPTIONS' && err.cause === letterSpacingCause,
    );
  } finally {
    engine.dispose();
  }
});

test('M730 measureText memo distinguishes every style/extra field and fails closed on hostile fields', () => {
  const engine = createEngine();
  try {
    resetFontEngineMemoStats();
    const baseStyle = { fontSize: 20, lineHeight: 24, whiteSpace: 'nowrap' };
    const base = engine.measureText('AB', baseStyle);
    assert.equal(getFontEngineMemoStats().layout.misses, 1);
    const spacedBase = engine.measureText('A B', baseStyle);
    const alignedBase = engine.measureText('AB', baseStyle, { width: 200 });
    const wrappedBase = engine.measureText('A B A', { fontSize: 20, lineHeight: 24, whiteSpace: 'normal' }, { maxWidth: 30 });
    assert.ok(wrappedBase.lines.length > 1, 'wrapped measure spans multiple lines');

    const variants = [
      ['text', 'ABA', baseStyle, undefined, base, (r) => assert.ok(r.width > base.width)],
      ['fontSize', 'AB', { ...baseStyle, fontSize: 40 }, undefined, base, (r) => {
        assert.ok(Math.abs(r.width - base.width * 2) < 1e-4);
      }],
      ['lineHeight', 'AB', { ...baseStyle, lineHeight: 48 }, undefined, base, (r) => {
        assert.ok(r.height > base.height);
        assert.ok(Math.abs(r.height - 48) < 1e-4);
      }],
      ['letterSpacing', 'AB', { ...baseStyle, letterSpacing: 4 }, undefined, base, (r) => {
        assert.ok(r.width > base.width);
      }],
      ['wordSpacing', 'A B', { ...baseStyle, wordSpacing: 10 }, undefined, spacedBase, (r) => {
        assert.ok(r.width > spacedBase.width);
      }],
      ['whiteSpace', 'A B A', { fontSize: 20, lineHeight: 24, whiteSpace: 'nowrap' }, { maxWidth: 30 }, wrappedBase, (r) => {
        assert.equal(r.lines.length, 1);
      }],
      ['maxWidth', 'A B A', { fontSize: 20, lineHeight: 24, whiteSpace: 'normal' }, { maxWidth: 1000 }, wrappedBase, (r) => {
        assert.equal(r.lines.length, 1);
      }],
      ['textAlign', 'AB', { ...baseStyle, textAlign: 'right' }, { width: 200 }, alignedBase, (r) => {
        assert.ok(r.lines[0].x > alignedBase.lines[0].x);
      }],
      ['textTransform', 'AB', { ...baseStyle, textTransform: 'uppercase' }, undefined, base, () => {}],
    ];

    for (const [name, text, style, extra, reference, check] of variants) {
      const before = getFontEngineMemoStats().layout;
      const result = engine.measureText(text, style, extra);
      const after = getFontEngineMemoStats().layout;
      assert.equal(after.misses, before.misses + 1, `${name}: single-field change misses the memo`);
      assert.equal(after.hits, before.hits, `${name}: no hit for a changed field`);
      assert.notEqual(result, reference, `${name}: fresh measure result object`);
      check(result);
    }

    // extra.maxWidth and the extra.width fallback canonicalize to the same opts.maxWidth.
    const beforeWidth = getFontEngineMemoStats().layout;
    const viaMaxWidth = engine.measureText('AB', baseStyle, { maxWidth: 200 });
    assert.deepEqual(viaMaxWidth, alignedBase, 'extra.maxWidth measures like extra.width');
    assert.equal(getFontEngineMemoStats().layout.hits, beforeWidth.hits + 1, 'extra.maxWidth hits the extra.width entry');
    const viaWidth = engine.measureText('A B A', { fontSize: 20, lineHeight: 24, whiteSpace: 'normal' }, { width: 30 });
    const afterWidth = getFontEngineMemoStats().layout;
    assert.deepEqual(viaWidth, wrappedBase, 'extra.width behaves like extra.maxWidth');
    assert.equal(afterWidth.hits, beforeWidth.hits + 2, 'extra.width hits the maxWidth entry');

    // Extra style fields that do not reach the layout descriptor never change the key.
    const colorOnly = { ...baseStyle, color: 'red', opacity: 0.5 };
    const colorBefore = getFontEngineMemoStats().layout;
    assert.deepEqual(engine.measureText('AB', colorOnly), base);
    assert.equal(getFontEngineMemoStats().layout.hits, colorBefore.hits + 1, 'non-layout style fields still hit');

    // A family field that reaches the descriptor is a distinct key but the same geometry for the
    // loaded face; unknown style keys are ignored by the key builder.
    const withFamily = { ...baseStyle, fontFamily: 'TestSans', color: 'blue' };
    const familyBefore = getFontEngineMemoStats().layout;
    const withFamilyResult = engine.measureText('AB', withFamily);
    assert.notEqual(withFamilyResult, base);
    assert.ok(Math.abs(withFamilyResult.width - base.width) < 1e-6);
    assert.equal(getFontEngineMemoStats().layout.misses, familyBefore.misses + 1);
    const familyHitBefore = getFontEngineMemoStats().layout.hits;
    assert.deepEqual(engine.measureText('AB', { ...withFamily, color: 'green' }), withFamilyResult,
      'other unknown fields around the same descriptor yield the same measure');
    assert.equal(getFontEngineMemoStats().layout.hits, familyHitBefore + 1,
      'other unknown fields around the same descriptor hit the entry');

    // A frozen style object is only read, never written.
    const frozen = Object.freeze({ ...baseStyle });
    assert.deepEqual(engine.measureText('AB', frozen), base, 'frozen style measures like its plain twin');

    // A null-prototype style object measures like its plain twin.
    const nullProtoStyle = Object.assign(Object.create(null), baseStyle);
    assert.deepEqual(engine.measureText('AB', nullProtoStyle), base, 'null-prototype style measures like its plain twin');

    // Calling measureText never mutates the caller's style/extra objects.
    const styleSnapshot = { fontSize: 20, lineHeight: 24, whiteSpace: 'normal', letterSpacing: 3, wordSpacing: 5 };
    const extraSnapshot = { maxWidth: 40 };
    const styleCopy = { ...styleSnapshot };
    const extraCopy = { ...extraSnapshot };
    engine.measureText('A B A', styleSnapshot, extraSnapshot);
    assert.deepEqual(styleSnapshot, styleCopy, 'style object is not mutated');
    assert.deepEqual(extraSnapshot, extraCopy, 'extra object is not mutated');

    // Hostile style/extra getters fail closed with a typed error (never fall back to defaults or extra.width).
    const hostileStyleCause = new Error('hostile letterSpacing');
    const hostileStyle = new Proxy({ fontSize: 20, lineHeight: 24, whiteSpace: 'nowrap' }, {
      get(target, prop) {
        if (prop === 'letterSpacing') throw hostileStyleCause;
        return target[prop];
      },
    });
    assert.throws(
      () => engine.measureText('AB', hostileStyle),
      (err) => err && err.code === 'AIR_ASSEMBLY_INVALID_OPTIONS' && err.cause === hostileStyleCause,
    );

    const maxWidthCause = new Error('hostile maxWidth');
    const hostileExtra = new Proxy({ width: 30 }, {
      get(target, prop) {
        if (prop === 'maxWidth') throw maxWidthCause;
        return target[prop];
      },
    });
    assert.throws(
      () => engine.measureText(
        'A B A',
        { fontSize: 20, lineHeight: 24, whiteSpace: 'normal' },
        hostileExtra,
      ),
      (err) => err && err.code === 'AIR_ASSEMBLY_INVALID_OPTIONS' && err.cause === maxWidthCause,
    );
    assert.deepEqual(
      engine.measureText('A B A', { fontSize: 20, lineHeight: 24, whiteSpace: 'normal' }, { width: 30 }),
      wrappedBase,
      'absent maxWidth still uses explicit extra.width',
    );
  } finally {
    engine.dispose();
  }
});

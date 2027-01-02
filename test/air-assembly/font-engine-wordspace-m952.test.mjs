import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createAssemblyFontEngine,
  fontDescriptorFromStyle,
  firstFontFamilyName,
  normalizeFontFamily,
  parseFamilyListInput,
} from '../../src/air-assembly/font-engine.mjs';
import { layoutText as rawLayoutText, applyTextTransform } from '../../src/air-font/text-layout.mjs';
import { TEXT_TRANSFORM } from '../../src/air-contracts/style-contract.mjs';
import { buildTestTtf } from './helpers.mjs';

const TEXT = 'alpha beta gamma';

function createStubShaper() {
  return {
    openFace() {
      return { faceId: 1 };
    },
    getAdvance(face, codePoint) {
      const size = Number(face && face.sizePx) > 0 ? Number(face.sizePx) : 20;
      return (codePoint === 32 ? 0.25 : 0.6) * size;
    },
    getKern() {
      return 0;
    },
    getMetrics(face) {
      const size = Number(face && face.sizePx) > 0 ? Number(face.sizePx) : 20;
      return { unitsPerEm: 1000, ascent: size * 0.8, descent: size * 0.2, lineGap: 0 };
    },
  };
}

function createEngine() {
  return createAssemblyFontEngine({
    shaper: createStubShaper(),
    fontFamily: 'TestSans',
    fontBytes: new Uint8Array([1, 2, 3, 4]),
    defaultFontSizePx: 20,
  });
}

function glyphXs(layoutResult) {
  return layoutResult.lines.flatMap((line) => line.glyphs.filter((g) => !g.hidden).map((g) => [g.char, g.x, g.advancePx]));
}

test('M952 measureText forwards wordSpacing=3px: exact multi-word width delta and parity with layoutText paint positions', () => {
  const engine = createEngine();
  try {
    const baseStyle = { fontFamily: 'TestSans', fontSize: 20, lineHeight: 24, letterSpacing: 0, whiteSpace: 'nowrap' };
    const m0 = engine.measureText(TEXT, { ...baseStyle, wordSpacing: 0 });
    const m3 = engine.measureText(TEXT, { ...baseStyle, wordSpacing: 3 });
    const mPx = engine.measureText(TEXT, { ...baseStyle, wordSpacing: '3px' });

    // 14 non-space chars * (0.6 * 20) + 2 spaces * (0.25 * 20) = 168 + 10 = 178.
    const expectedBaseWidth = rawLayoutText({
      text: TEXT,
      font: { family: 'TestSans', sizePx: 20 },
      letterSpacing: 0,
      wordSpacing: 0,
      whiteSpace: 'nowrap',
      lineHeightPx: 24,
      metricsProvider: engine.metricsProvider,
    }).width;
    assert.equal(m0.width, expectedBaseWidth);
    assert.equal(m0.width, 178);
    assert.equal(m3.width - m0.width, 6, 'two U+0020 word separators each gain exactly 3px');
    assert.equal(mPx.width - m0.width, 6, "'3px' string gains the same 6px");

    const paint0 = engine.layoutText({
      text: TEXT,
      font: { family: 'TestSans', sizePx: 20 },
      lineHeightPx: 24,
      letterSpacing: 0,
      wordSpacing: 0,
      whiteSpace: 'nowrap',
    });
    const paint3 = engine.layoutText({
      text: TEXT,
      font: { family: 'TestSans', sizePx: 20 },
      lineHeightPx: 24,
      letterSpacing: 0,
      wordSpacing: 3,
      whiteSpace: 'nowrap',
    });

    assert.equal(paint0.width, m0.width, 'paint layoutText and measureText agree at wordSpacing=0');
    assert.equal(paint3.width, m3.width, 'paint layoutText and measureText agree at wordSpacing=3');
    assert.equal(paint3.width - paint0.width, 6);

    const xs0 = glyphXs(paint0);
    const xs3 = glyphXs(paint3);
    assert.equal(xs0.length, xs3.length);
    let spacesBefore = 0;
    for (let i = 0; i < xs0.length; i += 1) {
      assert.equal(xs0[i][0], xs3[i][0]);
      const expectedShift = spacesBefore * 3;
      assert.equal(xs3[i][1] - xs0[i][1], expectedShift, `glyph ${xs0[i][0]} x shifts by preceding wordSpacing`);
      if (xs0[i][0] === ' ') {
        assert.equal(xs3[i][2] - xs0[i][2], 3, 'space advancePx grows by wordSpacing');
        spacesBefore += 1;
      }
    }
    assert.equal(spacesBefore, 2);
  } finally {
    engine.dispose();
  }
});

test('M952 wordSpacing default/0 unchanged and numeric string / px / em / % / negative / normal forms follow text-layout semantics', () => {
  const engine = createEngine();
  try {
    const style = { fontSize: 20, lineHeight: 24, whiteSpace: 'nowrap' };
    const baseline = engine.measureText(TEXT, style);
    assert.equal(baseline.width, 178);
    assert.deepEqual(engine.measureText(TEXT, { ...style, wordSpacing: 0 }), baseline);
    assert.deepEqual(engine.measureText(TEXT, { ...style, wordSpacing: '0' }), baseline);
    assert.deepEqual(engine.measureText(TEXT, { ...style, wordSpacing: 'normal' }), baseline);
    assert.deepEqual(engine.measureText(TEXT, { ...style, wordSpacing: '' }), baseline);
    assert.deepEqual(engine.measureText(TEXT, { ...style, wordSpacing: null }), baseline);
    assert.deepEqual(engine.measureText(TEXT, { ...style, wordSpacing: 'garbage' }), baseline);
    assert.deepEqual(engine.measureText(TEXT, { ...style, wordSpacing: Number.NaN }), baseline);

    for (const input of [3, '3', '3px']) {
      assert.equal(engine.measureText(TEXT, { ...style, wordSpacing: input }).width, 184, `wordSpacing=${String(input)} -> +6px`);
    }
    assert.equal(engine.measureText(TEXT, { ...style, wordSpacing: '0.15em' }).width, 184, '0.15em of 20px font = 3px per space');
    assert.equal(engine.measureText(TEXT, { ...style, wordSpacing: '15%' }).width, 184, '15% of 20px font = 3px per space');
    assert.equal(engine.measureText(TEXT, { ...style, wordSpacing: -2 }).width, 174, 'negative wordSpacing -2 narrows each of the 2 spaces by 2px');

    const fromStyle = engine.layoutText({
      text: TEXT,
      style: { fontSize: 20, lineHeight: 24, wordSpacing: '3px', whiteSpace: 'nowrap' },
    });
    assert.equal(fromStyle.width, engine.measureText(TEXT, { fontSize: 20, lineHeight: 24, wordSpacing: '3px', whiteSpace: 'nowrap' }).width);
    const topLevelWins = engine.layoutText({
      text: TEXT,
      font: { sizePx: 20 },
      lineHeightPx: 24,
      whiteSpace: 'nowrap',
      wordSpacing: 0,
      style: { wordSpacing: 99 },
    });
    assert.equal(topLevelWins.width, 178, 'explicit top-level wordSpacing=0 overrides options.style.wordSpacing');
  } finally {
    engine.dispose();
  }
});

function causeChainIncludes(err, text) {
  for (let cur = err; cur; cur = cur.cause) {
    if (typeof cur.message === 'string' && cur.message.includes(text)) return true;
  }
  return false;
}

function isInvalidOptionsCause(text) {
  return (err) => err && err.name === 'AirAssemblyError' && err.code === 'AIR_ASSEMBLY_INVALID_OPTIONS' && causeChainIncludes(err, text);
}

test('M952 hostile style records with throwing getters, ownKeys traps, Symbol/valueOf traps fail closed in measureText/layoutText', () => {
  const engine = createEngine();
  try {
    const descriptorReadKeys = new Set([
      'font', 'fontSize', 'family', 'fontFamily', 'fontFamilyList', 'familyList',
      'fontFamilyCss', 'familyCss', 'fontFamilyName', 'sizePx', 'fontSizePx',
      'weight', 'fontWeight', 'style', 'fontStyle', 'lineHeightPx', 'lineHeight',
    ]);
    const measureOnlyReadKeys = new Set(['letterSpacing', 'wordSpacing', 'whiteSpace', 'textAlign', 'textTransform', 'maxWidth']);
    const hostileKeys = [
      'fontFamily', 'fontFamilyList', 'familyList', 'fontFamilyCss', 'familyCss', 'family',
      'fontFamilyName', 'fontFamilyStrId', 'fontSize', 'fontSizePx', 'sizePx', 'fontWeight',
      'weight', 'style', 'lineHeight', 'letterSpacing', 'wordSpacing', 'whiteSpace', 'textAlign',
      'textTransform', 'text', 'maxWidth', 'metricsProvider',
    ];
    const cleanMeasure = engine.measureText(TEXT, { fontSize: 20, lineHeight: 24, wordSpacing: 3 });
    for (const badKey of hostileKeys) {
      const target = { fontSize: 20, lineHeight: 24, wordSpacing: 3, text: TEXT };
      const hostile = new Proxy(target, {
        get(t, prop) {
          if (prop === badKey) throw new Error(`hostile getter ${String(prop)}`);
          return t[prop];
        },
        ownKeys() {
          throw new Error('hostile ownKeys trap');
        },
        getOwnPropertyDescriptor() {
          throw new Error('hostile getOwnPropertyDescriptor trap');
        },
      });
      if (descriptorReadKeys.has(badKey) || measureOnlyReadKeys.has(badKey)) {
        assert.throws(() => engine.measureText(TEXT, hostile, hostile), isInvalidOptionsCause(`hostile getter ${badKey}`), `measureText with throwing ${badKey}`);
      } else {
        assert.deepEqual(engine.measureText(TEXT, hostile, hostile), cleanMeasure, `measureText never reads ${badKey}`);
      }
      assert.throws(() => engine.layoutText(hostile), isInvalidOptionsCause('hostile ownKeys trap'), `layoutText with throwing ownKeys (${badKey})`);
      if (descriptorReadKeys.has(badKey) || badKey === 'wordSpacing') {
        assert.throws(() => engine.layoutText({ text: TEXT, font: hostile, style: hostile }), isInvalidOptionsCause(`hostile getter ${badKey}`), `layoutText nested font/style ${badKey}`);
      } else {
        const nested = engine.layoutText({ text: TEXT, font: hostile, style: hostile });
        assert.ok(Number.isFinite(nested.width) && nested.width > 0, `layoutText nested never reads ${badKey}`);
      }
    }

    const proxyNoTrapThrow = new Proxy({}, {
      get() {
        throw new Error('every getter throws');
      },
      ownKeys() {
        return ['wordSpacing', 'fontSize', 'lineHeight'];
      },
      getOwnPropertyDescriptor() {
        return { enumerable: true, configurable: true };
      },
    });
    assert.throws(() => engine.measureText(TEXT, proxyNoTrapThrow, proxyNoTrapThrow), isInvalidOptionsCause('every getter throws'));
    assert.throws(() => engine.layoutText(proxyNoTrapThrow), isInvalidOptionsCause('every getter throws'));

    const symbolTrap = {
      [Symbol.toPrimitive]() {
        throw new Error('Symbol.toPrimitive trap');
      },
      valueOf() {
        throw new Error('valueOf trap');
      },
      toString() {
        throw new Error('toString trap');
      },
    };
    assert.throws(
      () => engine.measureText(symbolTrap, { fontSize: 20, wordSpacing: symbolTrap, letterSpacing: symbolTrap, lineHeight: symbolTrap }, { maxWidth: symbolTrap }),
      isInvalidOptionsCause('Symbol.toPrimitive trap'),
    );
    assert.throws(
      () => engine.measureText(TEXT, { fontSize: 20, letterSpacing: symbolTrap, lineHeight: 24 }),
      isInvalidOptionsCause('Symbol.toPrimitive trap'),
    );
    assert.throws(
      () => engine.layoutText({ text: symbolTrap, font: { sizePx: 20 }, wordSpacing: symbolTrap, letterSpacing: symbolTrap, lineHeightPx: symbolTrap }),
      isInvalidOptionsCause('Symbol.toPrimitive trap'),
    );

    const revocable = Proxy.revocable({ fontSize: 20, wordSpacing: 3 }, {});
    revocable.revoke();
    assert.throws(() => engine.measureText(TEXT, revocable.proxy, revocable.proxy), isInvalidOptionsCause('revoked'));
    assert.throws(() => engine.layoutText(revocable.proxy), isInvalidOptionsCause('revoked'));
  } finally {
    engine.dispose();
  }
});

test('M952 lifecycle guard still wins before hostile getters and disposal behavior is unchanged', () => {
  const gated = createAssemblyFontEngine({
    shaper: createStubShaper(),
    fontFamily: 'TestSans',
    fontBytes: new Uint8Array([1, 2, 3, 4]),
    fontGate() {
      throw new Error('font gate closed');
    },
  });
  try {
    assert.throws(() => gated.measureText('a b', { wordSpacing: 3 }), /font gate closed/);
    assert.throws(() => gated.layoutText({ text: 'a b', wordSpacing: 3 }), /font gate closed/);
  } finally {
    gated.dispose();
  }
  assert.throws(() => gated.measureText('a b', {}), /disposed/);
  assert.throws(() => gated.layoutText({ text: 'a b' }), /disposed/);
});

test('M952 textTransform is applied exactly once inside air-font text-layout and measurement uses the transformed string', () => {
  const engine = createEngine();
  try {
    assert.equal(applyTextTransform('hELLO wORLD nasa', 'capitalize'), 'HELLO WORLD Nasa', 'CSS capitalize uppercases first letter of each word and leaves other letters unchanged');
    const cases = [
      ['hElLo wOrLd', 'uppercase', 'HELLO WORLD', TEXT_TRANSFORM.UPPERCASE],
      ['HELLO World', 'lowercase', 'hello world', TEXT_TRANSFORM.LOWERCASE],
      ['straße élan 中文🚀', 'uppercase', 'STRASSE ÉLAN 中文🚀', TEXT_TRANSFORM.UPPERCASE],
      // Non-idempotent casing input: 'ß' -> uppercase 'SS'; if css-text/font-engine pre-transformed
      // and layoutText transformed a second time, 'ı' (dotless i, uppercase 'I', lowercase 'ı') or
      // length-changing ß chains would diverge. Use Greek with tonos/ypogegrammeni + 'İ' to catch double work:
      // 'ΐ' uppercase is 'Ϊ́' (decomposed). For layoutText single-pass, visualText must equal applyTextTransform(raw, mode).
      ['ΐ ß ﬀ', 'uppercase', applyTextTransform('ΐ ß ﬀ', 'uppercase'), TEXT_TRANSFORM.UPPERCASE],
    ];
    for (const [raw, modeName, expectedVisual, enumValue] of cases) {
      assert.equal(expectedVisual, applyTextTransform(raw, modeName));

      const direct = engine.layoutText({
        text: raw,
        font: { family: 'TestSans', sizePx: 20 },
        textTransform: modeName,
        whiteSpace: 'nowrap',
        letterSpacing: 0,
        wordSpacing: 0,
      });
      assert.equal(direct.text, raw, 'original text preserved');
      assert.equal(direct.originalText, raw);
      assert.equal(direct.visualText, expectedVisual, 'visualText transformed once (not re-transformed)');
      assert.equal(direct.textTransform, modeName);

      const viaEnum = engine.layoutText({
        text: raw,
        font: { family: 'TestSans', sizePx: 20 },
        textTransform: enumValue,
        whiteSpace: 'nowrap',
        letterSpacing: 0,
        wordSpacing: 0,
      });
      assert.equal(viaEnum.visualText, expectedVisual, 'numeric StyleRecord TEXT_TRANSFORM enum supported');

      const measured = engine.measureText(raw, {
        fontFamily: 'TestSans',
        fontSize: 20,
        lineHeight: 24,
        textTransform: modeName,
        whiteSpace: 'nowrap',
      });
      const measuredVisualOnce = engine.layoutText({
        text: expectedVisual,
        font: { family: 'TestSans', sizePx: 20 },
        textTransform: 'none',
        lineHeightPx: 24,
        whiteSpace: 'nowrap',
      });
      assert.equal(measured.width, measuredVisualOnce.width, `measurement for textTransform=${modeName} measures transformed string width`);
    }

    const rawSharpS = engine.measureText('ß', { fontSize: 20, textTransform: 'uppercase', whiteSpace: 'nowrap' });
    const upperOnce = engine.measureText('SS', { fontSize: 20, textTransform: 'none', whiteSpace: 'nowrap' });
    assert.equal(rawSharpS.width, upperOnce.width, 'ß uppercase expands to SS for measurement, measured once');
  } finally {
    engine.dispose();
  }
});

test('M952 review r1 P2-1: fontFamilyList/familyList Proxy traps fail closed on indexed reads and skip unused iterator', () => {
  const engine = createEngine();
  const multiEngine = createAssemblyFontEngine({
    shaper: createStubShaper(),
    fontFamily: 'TestSans',
    fontFaces: [
      { family: 'TestSans', bytes: buildTestTtf({ codePoints: [32, 97, 98], advances: [500, 600, 600] }), weight: 400 },
      { family: 'FallbackSans', bytes: buildTestTtf({ codePoints: [32, 97, 98], advances: [500, 600, 600] }), weight: 400 },
    ],
    fontFamilies: ['FallbackSans'],
    defaultFontSizePx: 20,
  });
  try {
    const throwingLengthProxy = new Proxy(['TestSans'], {
      get(t, k) {
        if (k === 'length') throw new Error('proxy length trap');
        return Reflect.get(t, k, t);
      },
      getOwnPropertyDescriptor(t, k) {
        if (k === 'length') throw new Error('proxy length descriptor trap');
        return Reflect.getOwnPropertyDescriptor(t, k);
      },
    });
    const throwingIteratorProxy = new Proxy(['TestSans'], {
      get(t, k) {
        if (k === Symbol.iterator) throw new Error('proxy iterator trap');
        return Reflect.get(t, k, t);
      },
    });
    const throwingElementProxy = new Proxy(['TestSans', 'FallbackSans'], {
      get(t, k) {
        if (k !== 'length') throw new Error(`proxy element trap ${String(k)}`);
        return t.length;
      },
      getOwnPropertyDescriptor(t, k) {
        if (k !== 'length') throw new Error(`proxy element descriptor trap ${String(k)}`);
        return Reflect.getOwnPropertyDescriptor(t, k);
      },
    });

    const defaultFamilyBaseline = engine.measureText('a b', { fontFamily: 'TestSans', fontSize: 20 });

    for (const [label, arrProxy] of [
      ['length get trap', throwingLengthProxy],
      ['Symbol.iterator trap', throwingIteratorProxy],
      ['element get trap', throwingElementProxy],
    ]) {
      const causeText = label === 'length get trap' ? 'proxy length trap'
        : label === 'element get trap' ? 'proxy element trap' : null;

      for (const field of ['fontFamilyList', 'familyList']) {
        const style = { [field]: arrProxy, fontFamily: 'FallbackSans', fontSize: 20, lineHeight: 24, whiteSpace: 'nowrap' };
        if (causeText === null) {
          // Readers index arrays by position rather than iterating, so an unused Symbol.iterator trap never fires.
          const measured = engine.measureText('a b', style);
          assert.ok(Number.isFinite(measured.width) && measured.width > 0, `measureText ${field} ${label}`);
          assert.doesNotThrow(() => engine.layoutText({ text: 'a b', font: style }), `layoutText font ${field} ${label}`);
          assert.doesNotThrow(() => engine.layoutText({ text: 'a b', style }), `layoutText style ${field} ${label}`);
          assert.doesNotThrow(() => multiEngine.measureText('a b', style), `multi-face measureText ${field} ${label}`);
          assert.doesNotThrow(() => multiEngine.layoutText({ text: 'a b', font: style }), `multi-face layoutText ${field} ${label}`);
          assert.doesNotThrow(() => fontDescriptorFromStyle(style, 'TestSans', 20), `fontDescriptorFromStyle ${field} ${label}`);
          assert.deepEqual(parseFamilyListInput(arrProxy), { names: ['TestSans'], css: 'TestSans' });
          assert.equal(firstFontFamilyName(arrProxy), 'TestSans');
          assert.equal(normalizeFontFamily(arrProxy, 'TestSans'), 'TestSans');
        } else {
          assert.throws(() => engine.measureText('a b', style), isInvalidOptionsCause(causeText), `measureText ${field} ${label}`);
          assert.throws(() => engine.layoutText({ text: 'a b', font: style }), isInvalidOptionsCause(causeText), `layoutText font ${field} ${label}`);
          assert.throws(() => engine.layoutText({ text: 'a b', style }), isInvalidOptionsCause(causeText), `layoutText style ${field} ${label}`);
          assert.throws(() => multiEngine.measureText('a b', style), isInvalidOptionsCause(causeText), `multi-face measureText ${field} ${label}`);
          assert.throws(() => multiEngine.layoutText({ text: 'a b', font: style }), isInvalidOptionsCause(causeText), `multi-face layoutText ${field} ${label}`);
          assert.throws(() => fontDescriptorFromStyle(style, 'TestSans', 20), isInvalidOptionsCause(causeText), `fontDescriptorFromStyle ${field} ${label}`);
          assert.throws(() => parseFamilyListInput(arrProxy), isInvalidOptionsCause(causeText), `parseFamilyListInput ${label}`);
          assert.throws(() => firstFontFamilyName(arrProxy), (err) => causeChainIncludes(err, causeText), `firstFontFamilyName ${label}`);
          assert.throws(() => normalizeFontFamily(arrProxy, 'TestSans'), (err) => causeChainIncludes(err, causeText), `normalizeFontFamily ${label}`);
        }
      }
      const bothFields = {
        fontFamilyList: arrProxy,
        familyList: arrProxy,
        fontFamily: 'FallbackSans',
        fontSize: 20,
        lineHeight: 24,
        whiteSpace: 'nowrap',
      };
      if (causeText === null) {
        assert.equal(engine.measureText('a b', bothFields).width, defaultFamilyBaseline.width, `both list fields iterator trap unused (${label})`);
        assert.doesNotThrow(() => engine.layoutText({ text: 'a b', font: bothFields }), `layoutText both list fields (${label})`);
      } else {
        assert.throws(() => engine.measureText('a b', bothFields), isInvalidOptionsCause(causeText), `both list fields hostile (${label})`);
        assert.throws(() => engine.layoutText({ text: 'a b', font: bothFields }), isInvalidOptionsCause(causeText), `layoutText both list fields hostile (${label})`);
      }
    }

    const validList = engine.measureText('a b', { fontFamilyList: ['TestSans', 'FallbackSans'], fontSize: 20 });
    assert.ok(Number.isFinite(validList.width) && validList.width > 0, 'normal array fontFamilyList behavior unchanged');
    assert.deepEqual(parseFamilyListInput(['TestSans', 'FallbackSans']), {
      names: ['TestSans', 'FallbackSans'],
      css: 'TestSans, FallbackSans',
    });
  } finally {
    engine.dispose();
    multiEngine.dispose();
  }
});

test('M952 review r1 P2-2: own enumerable "__proto__" key is copied as an own data property and never pollutes the local copy prototype', () => {
  const engine = createEngine();
  try {
    const baseline = engine.measureText('a b', { fontSize: 20, lineHeight: 24, whiteSpace: 'nowrap' });
    assert.equal(baseline.width, 29, "20px font: 2*0.6*20 + 0.25*20 = 24 + 5 = 29px baseline");
    const protoStyle = JSON.parse('{"__proto__":{"wordSpacing":50,"fontSize":40},"fontSize":20,"lineHeight":24,"whiteSpace":"nowrap"}');

    const measured = engine.measureText('a b', protoStyle);
    assert.equal(measured.width, baseline.width, 'prototype-injected wordSpacing=50 / fontSize=40 never leak into measurement');

    const paint = engine.layoutText({ text: 'a b', font: { sizePx: 20 }, lineHeightPx: 24, whiteSpace: 'nowrap' });
    assert.equal(paint.width, baseline.width);
    assert.equal(engine.layoutText({ ...protoStyle, text: 'a b' }).width, baseline.width, 'layoutText ignores prototype-injected wordSpacing from copied options');

    const protoOpts = JSON.parse('{"text":"a b","__proto__":{"wordSpacing":50,"sizePx":40},"font":{"sizePx":20},"lineHeightPx":24,"whiteSpace":"nowrap"}');
    assert.equal(engine.layoutText(protoOpts).width, baseline.width, 'layoutText top-level __proto__ never injects wordSpacing');

    const nestedPaint = engine.layoutText({ lineHeightPx: 24, text: 'a b', whiteSpace: 'nowrap', font: JSON.parse('{"__proto__":{"sizePx":40,"family":"EvilFont"},"sizePx":20}') });
    assert.equal(nestedPaint.width, baseline.width, 'layoutText nested font __proto__ never injects sizePx');

    assert.equal(Object.getPrototypeOf(Object.prototype), null, 'global Object.prototype unpolluted');
    assert.equal({}.wordSpacing, undefined, 'global Object.prototype has no wordSpacing');

    const strictProtoProxy = new Proxy({}, {
      ownKeys() {
        return ['__proto__', 'wordSpacing', 'fontSize'];
      },
      getOwnPropertyDescriptor(_t, key) {
        if (key === '__proto__' || key === 'wordSpacing' || key === 'fontSize') return { enumerable: true, configurable: true };
        return undefined;
      },
      get(_t, key) {
        if (key === '__proto__') return { wordSpacing: 99, fontSize: 99 };
        if (key === 'wordSpacing') return 3;
        if (key === 'fontSize') return 20;
        throw new Error(`unexpected get ${String(key)}`);
      },
    });
    assert.throws(() => engine.measureText('a b', strictProtoProxy), isInvalidOptionsCause('unexpected get font'));

    const protoProxy = new Proxy({}, {
      ownKeys() {
        return ['__proto__', 'wordSpacing', 'fontSize'];
      },
      getOwnPropertyDescriptor(_t, key) {
        if (key === '__proto__' || key === 'wordSpacing' || key === 'fontSize') return { enumerable: true, configurable: true };
        return undefined;
      },
      get(_t, key) {
        if (key === '__proto__') return { wordSpacing: 99, fontSize: 99 };
        if (key === 'wordSpacing') return 3;
        if (key === 'fontSize') return 20;
        return undefined;
      },
    });
    assert.equal(engine.measureText('a b', protoProxy).width, 32, 'own wordSpacing=3 on Proxy is honored (29 + 3px on 1 space) while __proto__ object is inert');

    assert.equal(fontDescriptorFromStyle(protoStyle).sizePx, 20, 'direct fontDescriptorFromStyle call with __proto__ key uses own fontSize');
  } finally {
    engine.dispose();
  }
});

test('M952 review r2 P2: revoked Proxy arrays in fontFamilyList/familyList fail closed on Array.isArray TypeError', () => {
  const engine = createEngine();
  const multiEngine = createAssemblyFontEngine({
    shaper: createStubShaper(),
    fontFamily: 'TestSans',
    fontFaces: [
      { family: 'TestSans', bytes: new Uint8Array([1, 2, 3, 4]) },
      { family: 'FallbackSans', bytes: new Uint8Array([5, 6, 7, 8]) },
    ],
    fontFamilies: ['FallbackSans'],
    defaultFontSizePx: 20,
  });
  const isRevokedTypeError = (err) => err instanceof TypeError && causeChainIncludes(err, 'revoked');
  try {
    const baseline = engine.measureText('a b', { fontFamily: 'TestSans', fontSize: 20, lineHeight: 24, whiteSpace: 'nowrap' });
    assert.equal(baseline.width, 29);

    for (const makeRevoked of [
      () => { const r = Proxy.revocable([], {}); r.revoke(); return r.proxy; },
      () => { const r = Proxy.revocable(['TestSans'], {}); r.revoke(); return r.proxy; },
      () => { const r = Proxy.revocable(Object.freeze(['FallbackSans']), {}); r.revoke(); return r.proxy; },
    ]) {
      const revoked = makeRevoked();

      assert.throws(() => parseFamilyListInput(revoked), isRevokedTypeError, 'parseFamilyListInput(revokedProxyArray) throws TypeError');
      assert.throws(() => firstFontFamilyName(revoked), isRevokedTypeError, 'firstFontFamilyName(revokedProxyArray) throws TypeError');
      assert.throws(() => normalizeFontFamily(revoked, 'TestSans'), isRevokedTypeError);
      assert.throws(() => normalizeFontFamily(revoked), isRevokedTypeError);

      for (const field of ['fontFamilyList', 'familyList']) {
        const style = { [field]: revoked, fontFamily: 'FallbackSans', fontSize: 20, lineHeight: 24, whiteSpace: 'nowrap' };
        assert.throws(() => engine.measureText('a b', style), isInvalidOptionsCause('revoked'), `measureText ${field} revoked fails closed`);
        assert.throws(() => engine.layoutText({ text: 'a b', font: style }), isInvalidOptionsCause('revoked'), `layoutText font ${field} revoked fails closed`);
        assert.throws(() => engine.layoutText({ text: 'a b', style }), isInvalidOptionsCause('revoked'), `layoutText style ${field} revoked fails closed`);
        assert.throws(() => engine.measureText('a b', { [field]: revoked, fontSize: 20 }), isInvalidOptionsCause('revoked'), `measureText ${field} revoked without fontFamily fails closed`);
        assert.throws(() => fontDescriptorFromStyle(style, 'TestSans', 20), isInvalidOptionsCause('revoked'), `fontDescriptorFromStyle ${field} revoked fails closed`);
        assert.throws(() => multiEngine.measureText('a b', style), isInvalidOptionsCause('revoked'), `multi-face measureText ${field} revoked fails closed`);
        assert.throws(() => multiEngine.layoutText({ text: 'a b', font: style }), isInvalidOptionsCause('revoked'), `multi-face layoutText font ${field} revoked fails closed`);
        assert.throws(() => multiEngine.resolveFaceSpec(style), isInvalidOptionsCause('revoked'), `multi-face resolveFaceSpec ${field} revoked fails closed`);
        assert.throws(() => multiEngine.resolveRasterFont(style, 97), isInvalidOptionsCause('revoked'), `multi-face resolveRasterFont ${field} revoked fails closed`);
        assert.throws(() => fontDescriptorFromStyle({ [field]: revoked, fontSize: 20 }, 'TestSans', 20), isInvalidOptionsCause('revoked'), `${field} revoked fails closed instead of defaultFamily`);
      }

      const bothRevoked = { fontFamilyList: revoked, familyList: makeRevoked(), fontFamily: 'TestSans', fontSize: 20, lineHeight: 24, whiteSpace: 'nowrap' };
      assert.throws(() => engine.measureText('a b', bothRevoked), isInvalidOptionsCause('revoked'), 'both fontFamilyList and familyList revoked fail closed');
    }

    const liveRevocable = Proxy.revocable(['FallbackSans', 'TestSans'], {});
    assert.deepEqual(parseFamilyListInput(liveRevocable.proxy), {
      names: ['FallbackSans', 'TestSans'],
      css: 'FallbackSans, TestSans',
    }, 'non-revoked Proxy array still parses normally');
    assert.equal(firstFontFamilyName(liveRevocable.proxy), 'FallbackSans');
    liveRevocable.revoke();
    assert.throws(() => parseFamilyListInput(liveRevocable.proxy), isRevokedTypeError, 'same Proxy array after revoke throws TypeError');
    assert.throws(() => firstFontFamilyName(liveRevocable.proxy), isRevokedTypeError, 'same Proxy array firstFontFamilyName after revoke throws TypeError');
  } finally {
    engine.dispose();
    multiEngine.dispose();
  }
});

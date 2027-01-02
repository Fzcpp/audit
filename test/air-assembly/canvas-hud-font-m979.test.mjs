import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { fontHasCodePoint } from '../../src/air-font-stack/index.mjs';
import {
  createAssemblyFontEngine,
  fontDescriptorFromStyle,
  normalizeRequestedFontWeight,
  parseFamilyListInput,
} from '../../src/air-assembly/font-engine.mjs';
import { buildTestTtf, readFontShaperWasm } from './helpers.mjs';

const WASM = readFontShaperWasm();
const WHITE_HEART = 0x2661;
const BLACK_HEART = 0x2665;
const CJK_DIAN = 0x70b9;

const LATIN_BYTES = buildTestTtf({ codePoints: [65], advances: [600] });
const LATIN_BOLD_BYTES = buildTestTtf({ codePoints: [65], advances: [900] });
const CJK_BYTES = buildTestTtf({ codePoints: [CJK_DIAN], advances: [1000] });
const SYMBOL_BYTES = buildTestTtf({ codePoints: [WHITE_HEART, BLACK_HEART], advances: [800, 800] });

function stubShaper() {
  return {
    openFace() {
      return {};
    },
    getAdvance(face) {
      const byFamily = { PrimarySans: 11, CjkFace: 22, 'Segoe UI Symbol': 33 };
      if (face && face.family === 'TestSans') return face.weight >= 700 ? 19 : 12;
      return byFamily[face && face.family] ?? 5;
    },
    getKern() {
      return 0;
    },
    getMetrics() {
      return { unitsPerEm: 1000, ascent: 16, descent: 4, lineGap: 0 };
    },
  };
}

function createSymbolEngine() {
  return createAssemblyFontEngine({
    shaper: stubShaper(),
    fontFaces: [
      { family: 'PrimarySans', bytes: LATIN_BYTES },
      { family: 'CjkFace', bytes: CJK_BYTES },
      { family: 'Segoe UI Symbol', bytes: SYMBOL_BYTES },
    ],
    fontFamilies: ['PrimarySans', 'CjkFace'],
  });
}

test('M979 fontFamilyList accepts comma string and preserves ordered families (array and string forms)', () => {
  assert.deepEqual(parseFamilyListInput('Consolas, Segoe UI Symbol, sans-serif'), {
    names: ['Consolas', 'Segoe UI Symbol', 'sans-serif'],
    css: 'Consolas, Segoe UI Symbol, sans-serif',
  });
  assert.deepEqual(parseFamilyListInput(['Consolas', 'Segoe UI Symbol', 'sans-serif']), {
    names: ['Consolas', 'Segoe UI Symbol', 'sans-serif'],
    css: 'Consolas, Segoe UI Symbol, sans-serif',
  });

  const fromStringList = fontDescriptorFromStyle(
    { fontFamilyList: "'Segoe UI', system-ui, sans-serif", fontSize: 16 },
    'Fallback',
    16,
  );
  assert.equal(fromStringList.family, 'Segoe UI');
  assert.deepEqual(fromStringList.familyList, ['Segoe UI', 'system-ui', 'sans-serif']);
  assert.equal(fromStringList.familyCss, 'Segoe UI, system-ui, sans-serif');

  const fromFamilyListString = fontDescriptorFromStyle(
    { familyList: "Consolas, 'Segoe UI Symbol', sans-serif", fontSize: 16 },
    'Fallback',
    16,
  );
  assert.equal(fromFamilyListString.family, 'Consolas');
  assert.deepEqual(fromFamilyListString.familyList, ['Consolas', 'Segoe UI Symbol', 'sans-serif']);

  const fromArrayList = fontDescriptorFromStyle(
    { fontFamilyList: ['Consolas', 'Segoe UI Symbol', 'sans-serif'], fontSize: 16 },
    'Fallback',
    16,
  );
  assert.deepEqual(fromArrayList.familyList, ['Consolas', 'Segoe UI Symbol', 'sans-serif']);
  assert.equal(fromArrayList.family, 'Consolas');

  // A string fontFamilyList must win over a single fontFamily fallback, not be dropped entirely.
  const winsOver = fontDescriptorFromStyle(
    { fontFamilyList: 'Consolas, sans-serif', fontFamily: 'Arial', fontSize: 16 },
    'Fallback',
    16,
  );
  assert.equal(winsOver.family, 'Consolas');
  assert.deepEqual(winsOver.familyList, ['Consolas', 'sans-serif']);
});

test('M979 font weight coercion: normal->400 (never bold), bold->700, strings and ranges parse', () => {
  assert.equal(normalizeRequestedFontWeight('normal'), 400);
  assert.equal(normalizeRequestedFontWeight('bold'), 700);
  assert.equal(normalizeRequestedFontWeight('bolder'), 700);
  assert.equal(normalizeRequestedFontWeight('lighter'), 300);
  assert.equal(normalizeRequestedFontWeight('400'), 400);
  assert.equal(normalizeRequestedFontWeight('700'), 700);
  assert.equal(normalizeRequestedFontWeight(700), 700);
  assert.equal(normalizeRequestedFontWeight('100 900'), 100);
  assert.equal(normalizeRequestedFontWeight(undefined), 400);
  assert.equal(normalizeRequestedFontWeight('garbage'), 400);
  assert.equal(normalizeRequestedFontWeight(0), 400);
  assert.equal(normalizeRequestedFontWeight(null), 400);

  assert.equal(fontDescriptorFromStyle({ fontWeight: 'normal' }, 'X', 16).weight, 400);
  assert.equal(fontDescriptorFromStyle({ fontWeight: 'bold' }, 'X', 16).weight, 700);
  assert.equal(fontDescriptorFromStyle({ fontWeight: '700' }, 'X', 16).weight, 700);
  assert.equal(fontDescriptorFromStyle({}, 'X', 16).weight, 400);
  assert.equal(fontDescriptorFromStyle({ weight: 'bold' }, 'X', 16).weight, 700);
  assert.equal(fontDescriptorFromStyle({ weight: 'normal' }, 'X', 16).weight, 400);
});

test("M979 string 'normal' weight selects the 400 face (not 700); explicit 700/bold selects bold face", () => {
  const engine = createAssemblyFontEngine({
    shaper: stubShaper(),
    fontFaces: [
      { family: 'TestSans', bytes: LATIN_BYTES, weight: 400 },
      { family: 'TestSans', bytes: LATIN_BOLD_BYTES, weight: 700 },
    ],
    fontFamilies: ['TestSans'],
  });
  try {
    assert.equal(
      engine.metricsProvider.getAdvance({ family: 'TestSans', fontWeight: 'normal', sizePx: 20 }, 65),
      12,
      "'normal' must select the regular 400 face, not bold",
    );
    assert.equal(
      engine.metricsProvider.getAdvance({ family: 'TestSans', fontWeight: 'bold', sizePx: 20 }, 65),
      19,
      "'bold' must select the 700 face",
    );
    assert.equal(
      engine.metricsProvider.getAdvance({ family: 'TestSans', fontWeight: '700', sizePx: 20 }, 65),
      19,
    );
    assert.equal(
      engine.metricsProvider.getAdvance({ family: 'TestSans', weight: 700, sizePx: 20 }, 65),
      19,
    );
    assert.equal(
      engine.metricsProvider.getAdvance({ family: 'TestSans', sizePx: 20 }, 65),
      12,
      'omitted weight defaults to regular 400',
    );

    const normalRaster = engine.resolveRasterFont(
      { family: 'TestSans', fontWeight: 'normal', style: 'normal', sizePx: 20 },
      65,
    );
    assert.equal(normalRaster.weight, 400, "'normal' raster descriptor carries numeric 400");
    const boldRaster = engine.resolveRasterFont(
      { family: 'TestSans', fontWeight: 'bold', style: 'normal', sizePx: 20 },
      65,
    );
    assert.equal(boldRaster.weight, 700);
  } finally {
    engine.dispose();
  }
});

test('M979 canvas2d-style CSS font shorthand weight keyword reaches the descriptor (pure parse level)', () => {
  // Canvas HUD code sets ctx.font = '400 16px sans-serif' / '16px sans-serif' / '700 16px ...';
  // the weight token is what font-engine receives as fontWeight. 'normal' shorthand still means 400.
  for (const [fontWeight, expected] of [
    ['normal', 400],
    ['bold', 700],
    ['400', 400],
    ['700', 700],
    [undefined, 400],
  ]) {
    const style = { fontFamily: 'Segoe UI, sans-serif', fontSize: 16 };
    if (fontWeight !== undefined) style.fontWeight = fontWeight;
    assert.equal(fontDescriptorFromStyle(style, 'X', 16).weight, expected, `fontWeight=${String(fontWeight)}`);
  }
});

test('M979 symbol codepoint falls back to a registered symbol face when primary and CJK faces lack it', () => {
  const engine = createSymbolEngine();
  try {
    assert.equal(
      fontHasCodePoint(LATIN_BYTES, WHITE_HEART),
      false,
      'fake primary face genuinely lacks U+2661',
    );
    assert.equal(fontHasCodePoint(CJK_BYTES, WHITE_HEART), false, 'fake CJK face lacks U+2661');
    assert.equal(fontHasCodePoint(SYMBOL_BYTES, WHITE_HEART), true);

    assert.equal(
      engine.metricsProvider.getAdvance({ family: 'PrimarySans', sizePx: 20 }, WHITE_HEART),
      33,
      'white heart advance comes from the symbol face, not the primary block',
    );
    const forCp = engine.metricsProvider.getAdvanceForCodePoint(
      { family: 'PrimarySans', sizePx: 20 },
      WHITE_HEART,
    );
    assert.equal(forCp.face, 'Segoe UI Symbol');
    assert.equal(forCp.covered, true);
    assert.equal(forCp.advance, 33);
    assert.equal(
      engine.metricsProvider.getFontId({ family: 'PrimarySans', sizePx: 20 }, WHITE_HEART),
      'Segoe UI Symbol|400|normal|0',
    );
    assert.equal(
      engine.resolveRasterFont(
        { family: 'PrimarySans', weight: 400, style: 'normal', sizePx: 20 },
        WHITE_HEART,
      ).family,
      'Segoe UI Symbol',
      'rasterization routes the heart to the symbol face family',
    );

    // Faces that already cover the code point are never overridden by the rescue.
    assert.equal(
      engine.metricsProvider.getAdvance({ family: 'PrimarySans', sizePx: 20 }, 65),
      11,
      'Latin A stays on the primary face',
    );
    assert.equal(
      engine.metricsProvider.getAdvance({ family: 'PrimarySans', sizePx: 20 }, CJK_DIAN),
      22,
      'CJK char stays on the CJK face',
    );
    assert.equal(
      engine.resolveRasterFont(
        { family: 'PrimarySans', weight: 400, style: 'normal', sizePx: 20 },
        CJK_DIAN,
      ).family,
      'CjkFace',
    );
  } finally {
    engine.dispose();
  }
});

test('M979 symbol rescue does not fire when no registered face covers the code point', () => {
  const engine = createAssemblyFontEngine({
    shaper: stubShaper(),
    fontFaces: [
      { family: 'PrimarySans', bytes: LATIN_BYTES },
      { family: 'CjkFace', bytes: CJK_BYTES },
    ],
    fontFamilies: ['PrimarySans', 'CjkFace'],
  });
  try {
    assert.equal(
      engine.metricsProvider.getAdvance({ family: 'PrimarySans', sizePx: 20 }, WHITE_HEART),
      11,
      'uncovered codepoint keeps the chain head (legacy behavior)',
    );
    const forCp = engine.metricsProvider.getAdvanceForCodePoint(
      { family: 'PrimarySans', sizePx: 20 },
      WHITE_HEART,
    );
    assert.equal(forCp.face, 'PrimarySans');
    assert.equal(forCp.covered, false);
  } finally {
    engine.dispose();
  }
});

test('M979 real Windows symbol/CJK faces cover hearts and CJK distinctly (guarded by fs.existsSync)', () => {
  const symbolPath = 'C:/Windows/Fonts/seguisym.ttf';
  const yaheiPath = 'C:/Windows/Fonts/msyh.ttc';
  const consolasPath = 'C:/Windows/Fonts/consola.ttf';
  if (!existsSync(symbolPath) || !existsSync(yaheiPath)) {
    // CI without Windows fonts: the fake-face tests above still pin the behavior.
    return;
  }
  const symbolBytes = readFileSync(symbolPath);
  const yaheiBytes = readFileSync(yaheiPath);
  assert.equal(fontHasCodePoint(symbolBytes, WHITE_HEART), true, 'Segoe UI Symbol covers U+2661');
  assert.equal(fontHasCodePoint(symbolBytes, BLACK_HEART), true, 'Segoe UI Symbol covers U+2665');
  assert.equal(fontHasCodePoint(yaheiBytes, CJK_DIAN, 0), true, 'Microsoft YaHei covers U+70B9');
  assert.equal(fontHasCodePoint(yaheiBytes, WHITE_HEART, 0), false, 'YaHei lacks the white heart');
  if (existsSync(consolasPath)) {
    const consolasBytes = readFileSync(consolasPath);
    assert.equal(
      fontHasCodePoint(consolasBytes, WHITE_HEART),
      false,
      'Consolas (monospace primary) lacks U+2661 — the exact HUD gap',
    );
    assert.equal(fontHasCodePoint(consolasBytes, BLACK_HEART), true);
  }

  const engine = createAssemblyFontEngine({
    shaper: stubShaper(),
    fontFaces: [
      { family: 'PrimarySans', bytes: LATIN_BYTES },
      { family: 'Microsoft YaHei', bytes: yaheiBytes },
      { family: 'Segoe UI Symbol', bytes: symbolBytes },
    ],
    fontFamilies: ['PrimarySans', 'Microsoft YaHei'],
  });
  try {
    assert.equal(
      engine.resolveRasterFont(
        { family: 'PrimarySans', weight: 400, style: 'normal', sizePx: 20 },
        WHITE_HEART,
      ).family,
      'Segoe UI Symbol',
      'real symbol face rescues the heart even outside the configured chain',
    );
    assert.equal(
      engine.resolveRasterFont(
        { family: 'PrimarySans', weight: 400, style: 'normal', sizePx: 20 },
        CJK_DIAN,
      ).family,
      'Microsoft YaHei',
      'real YaHei still owns the CJK hint glyphs',
    );
  } finally {
    engine.dispose();
  }
});

test('M979 hostile getters on fontFamilyList/fontWeight fail closed and clean styles default to regular weight', () => {
  const hasCause = (err, text) => {
    for (let cur = err; cur; cur = cur.cause) {
      if (typeof cur.message === 'string' && cur.message.includes(text)) return true;
    }
    return false;
  };
  const isInvalidOptionsWithCause = (text) => (err) => (
    err && err.name === 'AirAssemblyError' && err.code === 'AIR_ASSEMBLY_INVALID_OPTIONS' && hasCause(err, text)
  );
  const hostile = new Proxy(
    { fontFamilyList: ['Consolas'], fontWeight: 'bold', fontSize: 16 },
    {
      get(target, prop) {
        if (prop === 'fontFamilyList' || prop === 'fontWeight') throw new Error('hostile getter');
        return target[prop];
      },
    },
  );
  assert.throws(() => fontDescriptorFromStyle(hostile, 'X', 16), isInvalidOptionsWithCause('hostile getter'));
  assert.equal(fontDescriptorFromStyle({ fontFamilyList: ['Consolas'], fontSize: 16 }, 'X', 16).weight, 400);
  assert.equal(normalizeRequestedFontWeight({
    toString() {
      throw new Error('trap');
    },
  }), 400);
  assert.throws(() => fontDescriptorFromStyle({
    fontSize: {
      valueOf() {
        throw new Error('trap');
      },
    },
  }, 'X', 16), isInvalidOptionsWithCause('trap'));

  const engine = createAssemblyFontEngine({
    shaper: stubShaper(),
    fontFaces: [
      { family: 'TestSans', bytes: LATIN_BYTES, weight: 400 },
      { family: 'TestSans', bytes: LATIN_BOLD_BYTES, weight: 700 },
    ],
    fontFamilies: ['TestSans'],
  });
  try {
    assert.throws(() => engine.metricsProvider.getAdvance(hostile, 65), isInvalidOptionsWithCause('hostile getter'));
    assert.throws(() => engine.resolveRasterFont(hostile, WHITE_HEART), isInvalidOptionsWithCause('hostile getter'));
    assert.throws(() => engine.measureText('♥♡点击', hostile), isInvalidOptionsWithCause('hostile getter'));
  } finally {
    engine.dispose();
  }
});

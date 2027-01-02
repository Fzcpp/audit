import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import * as currentPublic from '../../src/air-platform/browser-glyph-rasterizer.mjs';

const BASELINE_COMMIT = 'd502aa1cfbf4f3cce89b33993b61824aa411d7f9';
const MODULE_PATH = 'src/air-platform/browser-glyph-rasterizer.mjs';
const HOOK_EXPORT = '\nexport { measureVerticalCell as __measureVerticalCell, applyContextState as __applyContextState };\n';

function importFromSource(source) {
  return import(`data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`);
}

const baselineSource = execFileSync('git', ['show', `${BASELINE_COMMIT}:${MODULE_PATH}`], {
  encoding: 'utf8',
  maxBuffer: 8 * 1024 * 1024,
});
const currentSource = readFileSync(new URL('../../src/air-platform/browser-glyph-rasterizer.mjs', import.meta.url), 'utf8');

const baselineFull = await importFromSource(baselineSource + HOOK_EXPORT);
const currentFull = await importFromSource(currentSource + HOOK_EXPORT);
const baselinePublic = await importFromSource(baselineSource);

function createSpyEnv(options = {}) {
  const state = {
    font: options.initialFont ?? '',
    textBaseline: '',
    textAlign: '',
    fillStyle: '',
    measureCalls: [],
    fontSets: [],
    fontReads: 0,
    fillTexts: [],
    measureImpl: options.measureImpl || null,
  };
  const ctx = {
    get font() { state.fontReads += 1; return state.font; },
    set font(value) { state.font = value; state.fontSets.push(value); },
    get textBaseline() { return state.textBaseline; },
    set textBaseline(value) { state.textBaseline = value; },
    get textAlign() { return state.textAlign; },
    set textAlign(value) { state.textAlign = value; },
    get fillStyle() { return state.fillStyle; },
    set fillStyle(value) { state.fillStyle = value; },
    measureText(text) {
      state.measureCalls.push({ text: String(text), font: state.font });
      if (state.measureImpl) return state.measureImpl(text, state.font, ctx);
      return defaultMeasure(text, state.font);
    },
    clearRect() {},
    fillText(text, x, y) { state.fillTexts.push([text, x, y, state.font]); },
    getImageData(x, y, w, h) {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let i = 0; i < w * h; i += 1) data[i * 4 + 3] = (i * 13 + 7) & 0xff;
      return { width: w, height: h, data };
    },
  };
  let canvasWidth = 0;
  let canvasHeight = 0;
  const canvas = {
    get width() { return canvasWidth; },
    set width(v) {
      if (v !== canvasWidth) {
        canvasWidth = v;
        if (options.resetOnResize) state.font = '';
      }
    },
    get height() { return canvasHeight; },
    set height(v) {
      if (v !== canvasHeight) {
        canvasHeight = v;
        if (options.resetOnResize) state.font = '';
      }
    },
    getContext(kind) { return kind === '2d' ? ctx : null; },
  };
  const env = {
    offscreenCanvasFactory() { return canvas; },
  };
  if (options.noMeasureText) delete ctx.measureText;
  return { env, ctx, state };
}

function defaultMeasure(text, font) {
  const m = /(\d+(?:\.\d+)?)px/.exec(String(font));
  const size = m ? Number(m[1]) : 16;
  const cp = String(text).codePointAt(0) || 0;
  const weightBoost = / 700 /.test(font) ? 1.5 : 0;
  const familyBoost = font.includes('Serif') ? 2.25 : 0;
  return {
    width: size * 0.6,
    actualBoundingBoxAscent: size * 0.78 + (cp % 7) * 0.5 + weightBoost + familyBoost,
    actualBoundingBoxDescent: (cp % 5) * 0.75 + size * 0.08 + familyBoost * 0.5,
  };
}

function summarizeGlyph(glyph) {
  return {
    key: glyph.key,
    codePoint: glyph.codePoint,
    family: glyph.family,
    weight: glyph.weight,
    style: glyph.style,
    sizePx: glyph.sizePx,
    font: glyph.font,
    width: glyph.width,
    height: glyph.height,
    bearingX: glyph.bearingX,
    baselineY: glyph.baselineY,
    padding: glyph.padding,
    data: Array.from(glyph.data),
    frozen: Object.isFrozen(glyph),
  };
}

function assertVerticalParityWithBaseline(fonts, codePoints, measureImpl, options = {}) {
  const baseEnv = createSpyEnv({ ...options, measureImpl });
  const currEnv = createSpyEnv({ ...options, measureImpl });
  const baseR = baselinePublic.createGlyphRasterizer({ env: baseEnv.env });
  const currR = currentPublic.createGlyphRasterizer({ env: currEnv.env });
  for (const font of fonts) {
    for (const cp of codePoints) {
      const want = summarizeGlyph(baseR.rasterizeGlyph(cp, font));
      const got = summarizeGlyph(currR.rasterizeGlyph(cp, font));
      assert.deepStrictEqual(got, want, `parity for cp=${cp} font=${JSON.stringify(font)}`);
    }
  }
  return { baseEnv, currEnv, baseR, currR };
}

test('module surface: public exports, fn.length and 40-hex baseline pin unchanged', () => {
  assert.match(BASELINE_COMMIT, /^[0-9a-f]{40}$/);
  assert.deepStrictEqual(Object.keys(currentPublic).sort(), Object.keys(baselinePublic).sort());
  assert.deepStrictEqual(Object.keys(currentPublic).sort(), [
    'DEFAULT_GLYPH_PADDING',
    'MAX_GLYPH_METRIC_RATIO',
    'MIN_GLYPH_DESCENT_RATIO',
    'buildGlyphFontString',
    'createGlyphRasterizer',
  ]);
  assert.equal(currentPublic.createGlyphRasterizer.length, baselinePublic.createGlyphRasterizer.length);
  assert.equal(currentPublic.buildGlyphFontString.length, baselinePublic.buildGlyphFontString.length);
  assert.equal(currentPublic.DEFAULT_GLYPH_PADDING, baselinePublic.DEFAULT_GLYPH_PADDING);
  assert.equal(currentSource.includes('\r'), false);
  assert.equal(/from\s+['"]node:/.test(currentSource), false);
});

test('measureVerticalCell cache: N repeats with identical font string drop measureText spy from N to 1 and match baseline deepStrictEqual', () => {
  const font = 'normal 400 16px "Inter"';
  const sizePx = 16;
  const N = 200;
  const baseSpy = createSpyEnv();
  baseSpy.ctx.font = font;
  const currSpy = createSpyEnv();
  currSpy.ctx.font = font;
  const currCache = new Map();

  for (let i = 0; i < N; i += 1) {
    const expected = baselineFull.__measureVerticalCell(baseSpy.ctx, '中', sizePx);
    const actual = currentFull.__measureVerticalCell(currSpy.ctx, '中', sizePx, currCache);
    assert.deepStrictEqual(actual, expected, `iteration ${i} metric parity`);
    assert.equal(actual.ascentRoom, 16);
    assert.ok(actual.descentRoom >= Math.ceil(sizePx * 0.25));
  }
  assert.equal(baseSpy.state.measureCalls.length, N, 'baseline re-measures every call');
  assert.equal(currSpy.state.measureCalls.length, 1, 'cached rasterizer measures once for N identical lookups');
  assert.ok(currCache.size <= 128);
});

test('key precision: different font strings, sizes, or texts never cross-contaminate; external ctx.font edits respected', () => {
  const cache = new Map();
  const spy = createSpyEnv();
  const baseSpy = createSpyEnv();
  const cases = [
    ['normal 400 16px "Inter"', '中', 16],
    ['normal 400 16px "Inter"', 'g', 16],
    ['normal 700 16px "Inter"', '中', 16],
    ['normal 400 20px "Inter"', '中', 20],
    ['normal 400 16px "Serif"', '中', 16],
    ['italic 400 16px "Inter"', '中', 16],
  ];
  for (const [fontString, text, sizePx] of cases) {
    spy.ctx.font = fontString;
    baseSpy.ctx.font = fontString;
    const expected = baselineFull.__measureVerticalCell(baseSpy.ctx, text, sizePx);
    const before = spy.state.measureCalls.length;
    const got1 = currentFull.__measureVerticalCell(spy.ctx, text, sizePx, cache);
    const got2 = currentFull.__measureVerticalCell(spy.ctx, text, sizePx, cache);
    assert.deepStrictEqual(got1, expected);
    assert.deepStrictEqual(got2, expected);
    assert.equal(spy.state.measureCalls.length - before, 1, `one measure per distinct key: ${fontString} ${text}`);
  }
  assert.equal(spy.state.measureCalls.length, cases.length);
  assert.equal(cache.size, cases.length);

  // External direct mutation of ctx.font to another font string must miss the old font's entry.
  spy.ctx.font = 'normal 900 24px "External"';
  baseSpy.ctx.font = 'normal 900 24px "External"';
  const extExpected = baselineFull.__measureVerticalCell(baseSpy.ctx, '中', 16);
  const extBefore = spy.state.measureCalls.length;
  const extGot = currentFull.__measureVerticalCell(spy.ctx, '中', 16, cache);
  assert.deepStrictEqual(extGot, extExpected);
  assert.equal(spy.state.measureCalls.length - extBefore, 1);
});

test('returned metric objects are fresh copies: mutating results never poisons cache hits', () => {
  const cache = new Map();
  const spy = createSpyEnv({ initialFont: 'normal 400 18px "Mono"' });
  const first = currentFull.__measureVerticalCell(spy.ctx, 'A', 18, cache);
  const clean = { ...first };
  const second = currentFull.__measureVerticalCell(spy.ctx, 'A', 18, cache);
  assert.notEqual(first, second, 'cache returns a fresh object reference on hit');
  assert.notEqual(first, cache.values().next().value, 'caller never receives the internal stored object');

  first.ascentRoom = -999;
  first.descentRoom = 99999;
  second.ascentRoom = 12345;
  const third = currentFull.__measureVerticalCell(spy.ctx, 'A', 18, cache);
  assert.deepStrictEqual(third, clean);
  assert.equal(spy.state.measureCalls.length, 1);
});

test('instance isolation, bounded capacity (<=128), clearCache and loadFont invalidation', async () => {
  // Bounded capacity and FIFO eviction of oldest key on the per-instance Map.
  const cache = new Map();
  const spy = createSpyEnv({ initialFont: 'normal 400 16px "Bound"' });
  for (let i = 0; i < 400; i += 1) {
    const out = currentFull.__measureVerticalCell(spy.ctx, String.fromCodePoint(0x41 + i), 16, cache);
    assert.ok(Number.isFinite(out.ascentRoom) && Number.isFinite(out.descentRoom));
    assert.ok(cache.size <= 128, `cache size ${cache.size} exceeds 128`);
  }
  assert.equal(cache.size, 128);
  assert.equal(spy.state.measureCalls.length, 400);

  // Two rasterizer instances sharing one env must not share vertical metrics.
  const shared = createSpyEnv();
  const r1 = currentPublic.createGlyphRasterizer({ env: shared.env });
  const r2 = currentPublic.createGlyphRasterizer({ env: shared.env });
  r1.rasterizeGlyph(0x41, { family: 'Shared', sizePx: 16 });
  r1.rasterizeGlyph(0x41, { family: 'Shared', sizePx: 16 });
  assert.equal(shared.state.measureCalls.length, 1);
  r2.rasterizeGlyph(0x41, { family: 'Shared', sizePx: 16 });
  assert.equal(shared.state.measureCalls.length, 2, 'second instance measures independently');

  // clearCache drops vertical metrics too (pinned by glyph-descent-headroom clearCache contract).
  r1.clearCache();
  r1.rasterizeGlyph(0x42, { family: 'Shared', sizePx: 16 });
  assert.equal(shared.state.measureCalls.length, 3);
  r1.rasterizeGlyph(0x41, { family: 'Shared', sizePx: 16 });
  assert.equal(shared.state.measureCalls.length, 4, 'clearCache cleared vertical cache entries');

  // FontFace registration invalidates vertical metrics cached for an uncached (failed-then-retried) rasterize.
  class FakeFontFace {
    constructor(family) { this.family = family; }
    async load() { return this; }
  }
  const fontEnv = createSpyEnv();
  fontEnv.env.FontFace = FakeFontFace;
  fontEnv.env.realDocument = { fonts: { add() {} } };
  let ascent = 12;
  fontEnv.state.measureImpl = (text, fontStr) => ({
    ...defaultMeasure(text, fontStr),
    actualBoundingBoxAscent: ascent,
  });
  const r3 = currentPublic.createGlyphRasterizer({ env: fontEnv.env });
  let failNextReadback = true;
  const origGetImageData = fontEnv.ctx.getImageData;
  fontEnv.ctx.getImageData = (...args) => {
    if (failNextReadback) {
      failNextReadback = false;
      throw new Error('transient readback failure');
    }
    return origGetImageData(...args);
  };
  assert.throws(() => r3.rasterizeGlyph(0x43, { family: 'Reloaded', sizePx: 16 }), /transient readback/);
  assert.equal(r3.getCacheSize(), 0);
  await r3.loadFont('Reloaded', new Uint8Array([1, 2, 3]));
  ascent = 34;
  const afterLoad = r3.rasterizeGlyph(0x43, { family: 'Reloaded', sizePx: 16 });
  assert.equal(afterLoad.baselineY, Math.ceil(16 * 1.4 + 1), 'loadFont cleared cached vertical metric before retry');
});

test('non-finite, hostile and throwing measurements are never cached and always match baseline fallback', () => {
  const badImpls = [
    () => { throw new Error('measure boom'); },
    () => null,
    () => ({ actualBoundingBoxAscent: NaN, actualBoundingBoxDescent: 2 }),
    () => ({ actualBoundingBoxAscent: 10, actualBoundingBoxDescent: Infinity }),
    () => ({ actualBoundingBoxAscent: -4, actualBoundingBoxDescent: 2 }),
    () => ({ get actualBoundingBoxAscent() { throw new Error('getter boom'); }, actualBoundingBoxDescent: 3 }),
    () => ({ actualBoundingBoxAscent: 1e12, actualBoundingBoxDescent: 1e12 }),
    () => ({ fontBoundingBoxAscent: 21, fontBoundingBoxDescent: 3.2 }),
  ];
  for (let idx = 0; idx < badImpls.length; idx += 1) {
    const impl = badImpls[idx];
    const cache = new Map();
    const baseSpy = createSpyEnv({ initialFont: 'normal 400 40px "Hostile"', measureImpl: impl });
    const currSpy = createSpyEnv({ initialFont: 'normal 400 40px "Hostile"', measureImpl: impl });
    for (let round = 0; round < 3; round += 1) {
      const expected = baselineFull.__measureVerticalCell(baseSpy.ctx, 'x', 40);
      const got = currentFull.__measureVerticalCell(currSpy.ctx, 'x', 40, cache);
      assert.deepStrictEqual(got, expected, `hostile case ${idx} round ${round}`);
      assert.ok(Number.isFinite(got.ascentRoom) && Number.isFinite(got.descentRoom));
    }
    const cacheable = idx === 6 || idx === 7;
    if (cacheable) {
      assert.equal(currSpy.state.measureCalls.length, 1, `finite case ${idx} cached once`);
    } else {
      assert.equal(currSpy.state.measureCalls.length, 3, `non-finite/throwing case ${idx} never cached`);
      assert.equal(cache.size, 0);
    }
  }
  const noMeasure = createSpyEnv({ noMeasureText: true });
  const out = currentFull.__measureVerticalCell(noMeasure.ctx, 'x', 20, new Map());
  assert.deepStrictEqual(out, { ascentRoom: 20, descentRoom: 5 });
});

test('public rasterizeGlyph parity + spy reduction vs fixed-sha baseline across font/size/text matrix', () => {
  const fonts = [
    { family: 'Inter', weight: 400, style: 'normal', sizePx: 14 },
    { family: 'Noto Sans SC', weight: 700, style: 'normal', sizePx: 16 },
    { family: 'Noto Sans SC', weight: 700, style: 'italic', sizePx: 40 },
    { family: 'Serif', weight: 300, sizePx: 21.5 },
  ];
  const cps = [0x41, 0x67, 0x4e2d, 0x1f600, 0x30, 0x20];
  const { baseEnv, currEnv } = assertVerticalParityWithBaseline(fonts, cps, defaultMeasure);

  // Distinct glyphs keep distinct ink metrics (g vs a parity), while repeated rasterization of the
  // same codePoint+font (e.g. uncached retries / shared-canvas first-screen loops) skips redundant
  // measureText and redundant ctx.font writes.
  const uniform = (text, fontStr) => {
    const m = /(\d+(?:\.\d+)?)px/.exec(fontStr);
    const size = m ? Number(m[1]) : 16;
    return { width: size * 0.6, actualBoundingBoxAscent: size * 0.8, actualBoundingBoxDescent: size * 0.12 };
  };
  const b2 = createSpyEnv({ measureImpl: uniform, resetOnResize: true });
  const c2 = createSpyEnv({ measureImpl: uniform, resetOnResize: true });
  const baseR2 = baselinePublic.createGlyphRasterizer({ env: b2.env });
  const currR2 = currentPublic.createGlyphRasterizer({ env: c2.env });
  const font = { family: 'Inter', weight: 400, style: 'normal', sizePx: 16 };
  for (let cp = 0x4e00; cp < 0x4e00 + 96; cp += 1) {
    const want = summarizeGlyph(baseR2.rasterizeGlyph(cp, font));
    const got = summarizeGlyph(currR2.rasterizeGlyph(cp, font));
    assert.deepStrictEqual(got, want);
    // Re-run uncached path by clearing glyph bitmap cache? clearCache also clears metrics, so instead
    // verify font setter skipped whenever height matches baseHeight and ctx.font persists.
  }
  assert.equal(b2.state.measureCalls.length, 96, 'baseline performs 96 synchronous measureText calls');
  assert.equal(c2.state.measureCalls.length, 96, 'distinct texts each measured once (ink parity preserved)');
  assert.ok(c2.state.fontSets.length < b2.state.fontSets.length, 'redundant ctx.font assignments skipped');

  // Uncached retries (transient getImageData failure bypasses glyph bitmap cache) hit vertical metric cache.
  const b3 = createSpyEnv({ measureImpl: uniform });
  const c3 = createSpyEnv({ measureImpl: uniform });
  for (const envObj of [b3, c3]) {
    let failsLeft = 19;
    const orig = envObj.ctx.getImageData;
    envObj.ctx.getImageData = (...args) => {
      if (failsLeft > 0) { failsLeft -= 1; throw new Error('transient'); }
      return orig(...args);
    };
  }
  const baseR3 = baselinePublic.createGlyphRasterizer({ env: b3.env });
  const currR3 = currentPublic.createGlyphRasterizer({ env: c3.env });
  for (let i = 0; i < 20; i += 1) {
    try { baseR3.rasterizeGlyph(0x4e2d, font); } catch {}
    try { currR3.rasterizeGlyph(0x4e2d, font); } catch {}
  }
  assert.deepStrictEqual(summarizeGlyph(currR3.rasterizeGlyph(0x4e2d, font)), summarizeGlyph(baseR3.rasterizeGlyph(0x4e2d, font)));
  assert.equal(b3.state.measureCalls.length, 20);
  assert.equal(c3.state.measureCalls.length, 1, '20 uncached attempts for same font+text only call measureText once');
  assert.ok(currEnv.state.measureCalls.length <= baseEnv.state.measureCalls.length);

  // Skipping redundant ctx.font assignment when ctx.font already equals target string:
  const preSet = createSpyEnv({ initialFont: 'normal 400 16px "Inter"' });
  preSet.ctx.font = 'normal 400 16px "Inter"';
  const setsBefore = preSet.state.fontSets.length;
  currentFull.__applyContextState(preSet.ctx, 'normal 400 16px "Inter"');
  currentFull.__applyContextState(preSet.ctx, 'normal 400 16px "Inter"');
  assert.equal(preSet.state.fontSets.length - setsBefore, 0, 'no duplicate ctx.font write when value already matches');
  currentFull.__applyContextState(preSet.ctx, 'italic 700 20px "Other"');
  assert.equal(preSet.state.font, 'italic 700 20px "Other"', 'changed font string is still assigned');
});

function assertCacheAndFontGuards(mod, baseMod) {
  const spy = createSpyEnv({ initialFont: 'normal 400 16px "CacheCheck"' });
  const baseSpy = createSpyEnv({ initialFont: 'normal 400 16px "CacheCheck"' });
  const cache = new Map();
  for (let i = 0; i < 50; i += 1) {
    const out = mod.__measureVerticalCell(spy.ctx, 'repeat', 16, cache);
    assert.deepStrictEqual(out, baseMod.__measureVerticalCell(baseSpy.ctx, 'repeat', 16));
  }
  assert.ok(spy.state.measureCalls.length < 50, `expected memoized measureText, got ${spy.state.measureCalls.length}`);

  // Distinct characters with different ink metrics under the same font must not share an entry.
  const s2 = createSpyEnv({ initialFont: 'normal 400 16px "CacheCheck"' });
  const b2 = createSpyEnv({ initialFont: 'normal 400 16px "CacheCheck"' });
  const cache2 = new Map();
  const gFirst = mod.__measureVerticalCell(s2.ctx, 'g', 16, cache2);
  const wFirst = mod.__measureVerticalCell(s2.ctx, 'W', 16, cache2);
  assert.deepStrictEqual(gFirst, baseMod.__measureVerticalCell(b2.ctx, 'g', 16));
  assert.deepStrictEqual(wFirst, baseMod.__measureVerticalCell(b2.ctx, 'W', 16));
  assert.notDeepStrictEqual(gFirst, wFirst, 'g and W have distinct ink metrics');

  // Redundant font writes skipped.
  const s3 = createSpyEnv({ initialFont: 'normal 400 16px "Same"' });
  mod.__applyContextState(s3.ctx, 'normal 400 16px "Same"');
  assert.equal(s3.state.fontSets.length, 0, 'expected skipped duplicate font assignment');
}

test('negative controls: source-level mutants that break caching, key scope, or font-write guard are caught', async () => {
  assertCacheAndFontGuards(currentFull, baselineFull);

  const cacheBypass = currentSource.replace(
    'if (useCache) {\n    const hit = verticalCache.get(cacheKey);',
    'if (false) {\n    const hit = verticalCache.get(cacheKey);',
  );
  assert.notEqual(cacheBypass, currentSource, 'mutant 1 replacement applied');
  const mutant1 = await importFromSource(cacheBypass + HOOK_EXPORT);
  assert.throws(() => assertCacheAndFontGuards(mutant1, baselineFull), /expected memoized measureText/);

  const keyOmitsText = currentSource.replace(
    'cacheKey = `${currentFont}\\u0000${sizePx}\\u0000${String(text)}`;',
    'cacheKey = `${currentFont}\\u0000${sizePx}`;',
  );
  assert.notEqual(keyOmitsText, currentSource, 'mutant 2 replacement applied');
  const mutant2 = await importFromSource(keyOmitsText + HOOK_EXPORT);
  assert.throws(() => assertCacheAndFontGuards(mutant2, baselineFull));

  const fontAlwaysAssigns = currentSource.replace('needsFontAssign = ctx.font !== fontString;', 'needsFontAssign = true;');
  assert.notEqual(fontAlwaysAssigns, currentSource, 'mutant 3 replacement applied');
  const mutant3 = await importFromSource(fontAlwaysAssigns + HOOK_EXPORT);
  assert.throws(() => assertCacheAndFontGuards(mutant3, baselineFull), /expected skipped duplicate font assignment/);

  // Negative parity check: wrong metric baseline must not pass deepStrictEqual comparison.
  const wrongSpy = createSpyEnv({ measureImpl: () => ({ actualBoundingBoxAscent: 999, actualBoundingBoxDescent: 999 }) });
  assert.throws(() => assert.deepStrictEqual(
    { ascentRoom: 40, descentRoom: 10 },
    baselineFull.__measureVerticalCell(wrongSpy.ctx, '中', 40),
  ));
});

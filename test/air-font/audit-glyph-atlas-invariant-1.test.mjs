import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ATLAS_ADD_ERROR,
  ATLAS_DEFAULTS,
  createGlyphAtlas,
  emitGlyphQuads,
  normalizeTextStrokeInput,
} from '../../src/air-font/glyph-atlas.mjs';
import { FONT_CORE_ERROR, FontCoreAdapterError } from '../../src/air-font/font-core-adapter.mjs';

function throwingGetterObject(props) {
  const obj = { ...props };
  for (const [name, factory] of Object.entries(props.__getters || {})) {
    Object.defineProperty(obj, name, { get: factory, enumerable: true, configurable: true });
  }
  delete obj.__getters;
  return obj;
}

function atlasWithA() {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64 });
  atlas.addGlyph({ key: 'a', codePoint: 97, width: 10, height: 10, baselineY: 9, advancePx: 10 });
  return atlas;
}

test('M1115 addGlyph rejects Symbol and throwing dimension getters via lastError instead of throwing', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64 });

  const symbolWidth = { key: 'sym-width', width: Symbol('w'), height: 5 };
  assert.equal(atlas.addGlyph(symbolWidth), null);
  assert.equal(atlas.lastError.code, ATLAS_ADD_ERROR.INVALID_DIMENSIONS);
  assert.equal(atlas.hasGlyph('sym-width'), false);

  const throwingWidth = { key: 'throw-width', height: 5 };
  Object.defineProperty(throwingWidth, 'width', { get() { throw new Error('width getter'); } });
  assert.equal(atlas.addGlyph(throwingWidth), null);
  assert.equal(atlas.lastError.code, ATLAS_ADD_ERROR.INVALID_DIMENSIONS);
  assert.equal(atlas.hasGlyph('throw-width'), false);

  const throwingKey = { width: 5, height: 5 };
  Object.defineProperty(throwingKey, 'key', { get() { throw new Error('key getter'); } });
  assert.equal(atlas.addGlyph(throwingKey), null);
  assert.equal(atlas.lastError.code, ATLAS_ADD_ERROR.INVALID_GLYPH);

  const proxy = new Proxy({ key: 'proxy', height: 5 }, {
    get(target, prop) {
      if (prop === 'width') throw new Error('proxy width');
      return target[prop];
    },
  });
  assert.equal(atlas.addGlyph(proxy), null);
  assert.equal(atlas.lastError.code, ATLAS_ADD_ERROR.INVALID_DIMENSIONS);
  assert.equal(atlas.getStats().glyphCount, 0);
});

test('M1115 addGlyph floors fractional pixel dimensions once and keeps -0 from leaking into UVs', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64 });
  const frac = atlas.addGlyph({ key: 'frac', width: 5.5, height: 5.9 });
  assert.ok(frac);
  assert.equal(frac.width, 5);
  assert.equal(frac.height, 5);

  const zero = atlas.addGlyph({ key: 'neg-zero', width: -0, height: 5 });
  assert.ok(zero);
  assert.equal(zero.width, 0);
  assert.equal(1 / zero.width, Infinity);
  assert.equal(Object.is(zero.u0, -0), false);
  assert.equal(Object.is(zero.u1, -0), false);
});

test('M1115 addGlyph normalizes invalid codePoint metadata instead of throwing from String.fromCodePoint', () => {
  const badCodePoints = [0x110000, -1, 97.5, NaN, Infinity, Symbol('cp'), 97n];
  for (let i = 0; i < badCodePoints.length; i += 1) {
    const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64 });
    const key = `bad-${i}`;
    const record = atlas.addGlyph({ key, codePoint: badCodePoints[i], width: 5, height: 5 });
    assert.ok(record, `index ${i} should record as a keyed glyph`);
    assert.equal(record.codePoint, null, `index ${i}`);
    assert.equal(record.char, undefined, `index ${i}`);
    assert.equal(atlas.getGlyph(badCodePoints[i]), null, `index ${i}`);
    assert.equal(atlas.hasGlyph(badCodePoints[i]), false, `index ${i}`);
  }

  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64 });
  const astral = atlas.addGlyph({ key: 'astral-bad', codePoint: 0x1f600, width: 5, height: 5 });
  assert.equal(astral.codePoint, 0x1f600);
  assert.equal(astral.char, '😀');
  assert.equal(atlas.getGlyph(0x1f600).key, 'astral-bad');
});

test('M1115 glyph keys stay usable for __proto__/constructor without prototype pollution', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64 });
  atlas.addGlyph({ key: '__proto__', codePoint: 111, width: 5, height: 5 });
  atlas.addGlyph({ key: 'constructor', codePoint: 99, width: 5, height: 5 });
  assert.equal(atlas.getGlyph('__proto__').key, '__proto__');
  assert.equal(atlas.getGlyph('constructor').key, 'constructor');
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
});

test('M1115 createGlyphAtlas validates hostile options with the documented error types', () => {
  assert.throws(() => createGlyphAtlas({ padding: Symbol('p') }), RangeError);
  assert.throws(() => createGlyphAtlas({ format: Symbol('f') }), RangeError);
  assert.throws(() => createGlyphAtlas({ overflowPolicy: Symbol('o') }), RangeError);

  const throwingOptions = {};
  Object.defineProperty(throwingOptions, 'maxWidth', {
    get() { throw new Error('options getter'); },
  });
  assert.throws(() => createGlyphAtlas(throwingOptions), RangeError);

  assert.equal(createGlyphAtlas({ maxWidth: Infinity }).maxWidth, ATLAS_DEFAULTS.maxWidth);
  assert.equal(createGlyphAtlas({ maxWidth: -0 === 0 ? Infinity : 0 }).maxWidth, ATLAS_DEFAULTS.maxWidth);
  assert.throws(() => createGlyphAtlas({ maxWidth: 0 }), RangeError);
  assert.throws(() => createGlyphAtlas({ maxPages: 0 }), RangeError);
  assert.throws(() => createGlyphAtlas({ overflowPolicy: 'drop' }), RangeError);
});

test('M1115 getGlyph/hasGlyph never throw for Symbol, BigInt, or throwing coercion keys', () => {
  const atlas = atlasWithA();
  const hostileValueOf = {
    valueOf() { throw new Error('valueOf'); },
    toString() { throw new Error('toString'); },
  };
  for (const key of [Symbol('a'), 97n, Object.create(null), hostileValueOf]) {
    assert.equal(atlas.getGlyph(key), null);
    assert.equal(atlas.hasGlyph(key), false);
  }
  assert.equal(atlas.getGlyph('a').key, 'a');
  assert.equal(atlas.keyForCodePoint(Symbol('x')), null);
  assert.equal(atlas.keyForCodePoint(97n), null);
  assert.equal(atlas.keyForCodePoint(-0), 'cp:0');
});

test('M1115 emitGlyphQuads treats invalid codePoint metadata as missing instead of throwing', () => {
  const atlas = atlasWithA();
  for (const cp of [Symbol('cp'), 97n, 0x110000, NaN, Infinity, -1, 97.5]) {
    const quads = emitGlyphQuads({
      lines: [{ baselineY: 10, glyphs: [{ codePoint: cp, x: 0 }] }],
      atlas,
    });
    assert.deepEqual(quads, [], `codePoint ${String(cp)}`);
  }

  const missing = emitGlyphQuads({
    lines: [{ baselineY: 10, glyphs: [{ key: 'nope', codePoint: Symbol('cp'), x: 0 }] }],
    atlas,
    skipMissing: false,
  });
  assert.equal(missing.length, 1);
  assert.equal(missing[0].missing, true);
  assert.equal(missing[0].key, 'nope');
});

test('M1115 emitGlyphQuads skips hostile glyph/line shapes instead of aborting the whole run', () => {
  const atlas = atlasWithA();

  const throwingX = { codePoint: 97 };
  Object.defineProperty(throwingX, 'x', { get() { throw new Error('x getter'); } });
  const lineWithBadGlyph = { baselineY: 10, glyphs: [throwingX, { codePoint: 97, x: 20 }] };
  const quads = emitGlyphQuads({ lines: [lineWithBadGlyph], atlas });
  assert.equal(quads.length, 1);
  assert.equal(quads[0].x, 20);

  const throwingGlyphs = { baselineY: 10 };
  Object.defineProperty(throwingGlyphs, 'glyphs', { get() { throw new Error('glyphs getter'); } });
  const mixed = emitGlyphQuads({
    lines: [throwingGlyphs, { baselineY: 10, glyphs: [{ codePoint: 97, x: 3 }] }],
    atlas,
  });
  assert.equal(mixed.length, 1);
  assert.equal(mixed[0].x, 3);

  const throwingLengthLines = new Proxy([{ baselineY: 10, glyphs: [{ codePoint: 97, x: 1 }] }], {
    get(target, prop) {
      if (prop === 'length') throw new Error('length getter');
      return target[prop];
    },
  });
  assert.deepEqual(emitGlyphQuads({ lines: throwingLengthLines, atlas }), []);
});

test('M1115 emitGlyphQuads survives throwing keyResolver, font getters, and Symbol origins', () => {
  const atlas = atlasWithA();

  const viaThrowingResolver = emitGlyphQuads({
    lines: [{ baselineY: 10, glyphs: [{ codePoint: 97, x: 0 }] }],
    atlas,
    keyResolver() { throw new Error('resolver'); },
  });
  assert.deepEqual(viaThrowingResolver, []);

  const throwingFont = {};
  Object.defineProperty(throwingFont, 'family', { get() { throw new Error('family getter'); } });
  const viaThrowingFont = emitGlyphQuads({
    lines: [{ baselineY: 10, glyphs: [{ codePoint: 97, x: 0 }] }],
    atlas,
    font: throwingFont,
  });
  assert.deepEqual(viaThrowingFont, []);

  const symbolOrigin = emitGlyphQuads({
    lines: [{ baselineY: 10, glyphs: [{ codePoint: 97, x: 0 }] }],
    atlas,
    originX: Symbol('origin'),
    originY: Symbol('origin'),
  });
  assert.equal(symbolOrigin.length, 1);
  assert.equal(symbolOrigin[0].x, 0);
  assert.equal(symbolOrigin[0].y, 1);
});

test('M1115 loadPresetPage rejects unfittable UV rectangles and hostile numeric fields without throwing', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64 });
  const result = atlas.loadPresetPage({
    width: 32,
    height: 32,
    glyphs: [
      { key: 'symbol-u0', u0: Symbol('u'), v0: 0, u1: 0.5, v1: 0.5 },
      { key: 'outside', x: 28, y: 28, width: 10, height: 10 },
      { key: 'ok', x: 2, y: 2, width: 5, height: 5 },
    ],
  });
  assert.deepEqual(result.glyphs.map((g) => g.key), ['ok']);
  assert.equal(atlas.getGlyph('symbol-u0'), null);
  assert.equal(atlas.getGlyph('outside'), null);
  assert.equal(atlas.getGlyph('ok').key, 'ok');
  assert.throws(
    () => createGlyphAtlas({ maxWidth: 64, maxHeight: 64 }).loadPresetPage({ width: Symbol('w'), height: 32, glyphs: [] }),
    RangeError,
  );
});

test('M1115 addGlyphFromPlatform validates codePoint shape and throws typed error on rasterizer failures', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64 });
  let calls = 0;
  const countingRasterizer = () => {
    calls += 1;
    return { width: 5, height: 5, bearingX: 0, baselineY: 5, advancePx: 5 };
  };

  assert.equal(atlas.addGlyphFromPlatform(countingRasterizer, 'ab', null), null);
  assert.equal(atlas.lastError.code, ATLAS_ADD_ERROR.INVALID_GLYPH);
  assert.equal(calls, 0);

  assert.equal(atlas.addGlyphFromPlatform(countingRasterizer, Symbol('cp'), null), null);
  assert.equal(atlas.lastError.code, ATLAS_ADD_ERROR.INVALID_GLYPH);
  assert.equal(calls, 0);

  assert.throws(
    () => atlas.addGlyphFromPlatform(() => { throw new Error('raster failed'); }, 97, null),
    (error) => error instanceof FontCoreAdapterError && error.code === FONT_CORE_ERROR.EXPORT_CALL_FAILED,
  );
  assert.equal(atlas.hasGlyph(97), false);

  assert.equal(atlas.addGlyphFromPlatform(countingRasterizer, 98, { family: Symbol('family') }), null);
  assert.equal(atlas.lastError.code, ATLAS_ADD_ERROR.INVALID_GLYPH);
  assert.equal(calls, 0);
});

test('M1153/ADR-037 ensureGlyph factory exceptions throw typed FontCoreAdapterError with cause and reject Symbol keys', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64 });
  const boom = new Error('factory');
  assert.throws(
    () => atlas.ensureGlyph('factory-throws', () => { throw boom; }),
    (error) => error instanceof FontCoreAdapterError
      && error.code === FONT_CORE_ERROR.INVALID_ARGUMENT
      && error.cause === boom,
  );
  assert.equal(atlas.hasGlyph('factory-throws'), false);

  assert.equal(atlas.ensureGlyph(Symbol('key'), () => ({ width: 5, height: 5 })), null);
  assert.equal(atlas.lastError.code, ATLAS_ADD_ERROR.INVALID_GLYPH);
  assert.equal(atlas.getStats().glyphCount, 0);
});

test('M1153/ADR-037 addGlyphFromPlatform propagates rasterizer exceptions as typed FontCoreAdapterError with cause', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64 });
  const boom = new Error('raster failed');
  assert.throws(
    () => atlas.addGlyphFromPlatform(() => { throw boom; }, 97, null),
    (error) => error instanceof FontCoreAdapterError
      && error.code === FONT_CORE_ERROR.EXPORT_CALL_FAILED
      && error.cause === boom,
  );
  assert.equal(atlas.hasGlyph(97), false);
});

test('M1115 normalizeTextStrokeInput remains total for hostile stroke shapes', () => {
  const throwingWidth = {};
  Object.defineProperty(throwingWidth, 'width', { get() { throw new Error('stroke width'); } });
  assert.equal(normalizeTextStrokeInput(throwingWidth, [1, 1, 1, 1]), null);
  assert.equal(normalizeTextStrokeInput({ width: Symbol('w'), color: [1, 1, 1, 1] }, [1, 1, 1, 1]), null);
  assert.deepEqual(
    normalizeTextStrokeInput({ width: 2, color: [1, 0, 0, 1] }, [1, 1, 1, 1]),
    { width: 2, color: [1, 0, 0, 1], visible: true },
  );
});

test('M1115 valid documented behavior remains byte-identical after hardening', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64 });
  const record = atlas.addGlyph({ key: 'm', codePoint: 109, width: 10, height: 10, bearingX: 1, baselineY: 9 });
  assert.ok(record);
  assert.equal(atlas.getGlyph('m').key, 'm');
  assert.equal(atlas.getGlyph(109).key, 'm');
  assert.equal(atlas.getGlyph('mm'), null);

  const quads = emitGlyphQuads({
    lines: [{ baselineY: 20, glyphs: [{ codePoint: 109, x: 3 }] }],
    atlas,
  });
  assert.equal(quads.length, 1);
  assert.equal(quads[0].x, 4);
  assert.equal(quads[0].y, 11);
  assert.equal(quads[0].w, 10);
  assert.equal(quads[0].h, 10);
});

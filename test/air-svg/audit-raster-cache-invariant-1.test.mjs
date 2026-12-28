import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSvgRasterCache,
  SvgRasterError,
} from '../../src/air-svg/raster-cache.mjs';
import { parseSvg, makeDoc, fakeDecoder } from './helpers.mjs';

const SIMPLE = '<svg viewBox="0 0 24 24"><path d="M0 0" fill="red"/></svg>';

function assertBadDims(err) {
  assert.ok(err instanceof SvgRasterError, `expected SvgRasterError, got ${err && err.constructor && err.constructor.name}: ${err && err.message}`);
  assert.equal(err.code, 'BAD_DIMENSIONS');
  return true;
}

function assertDecodeFailed(err) {
  assert.ok(err instanceof SvgRasterError, `expected SvgRasterError, got ${err && err.constructor && err.constructor.name}: ${err && err.message}`);
  assert.equal(err.code, 'DECODE_FAILED');
  return true;
}

// M1123: dpr must be a genuine number. Numeric strings, booleans,
// arrays, valueOf objects and BigInt previously coerced silently via
// Number(dpr); Symbol and throwing valueOf leaked raw errors.
test('M1123 invariant: non-number dpr values reject with BAD_DIMENSIONS', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  const bads = ['2', true, [2], { valueOf: () => 3 }, 2n, Symbol('dpr'), '', NaN, Infinity, -0, 0];
  for (const dpr of bads) {
    await assert.rejects(cache.rasterize(svg, { dpr }), assertBadDims);
  }
  assert.equal(calls.length, 0);
  assert.equal(cache.size(), 0);
});

test('M1123 invariant: throwing valueOf dpr rejects with BAD_DIMENSIONS (not the raw error)', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const { decodeImage } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  const evil = { valueOf() { throw new Error('boom-valueOf'); } };
  await assert.rejects(cache.rasterize(svg, { dpr: evil }), assertBadDims);
});

test('M1123 invariant: throwing opts getters reject with BAD_DIMENSIONS', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  for (const key of ['dpr', 'width', 'height', 'cssWidthPx', 'color', 'customProps']) {
    const opts = {};
    Object.defineProperty(opts, key, { get() { throw new Error(`getter-${key}`); } });
    await assert.rejects(cache.rasterize(svg, opts), assertBadDims);
  }
  assert.equal(calls.length, 0);
  assert.equal(cache.size(), 0);
});

// M1123: explicit width/height must be genuine numbers (registry
// normalizeExplicitDim precedent). Strings/objects previously flowed
// into the size derivation and produced keys like "truex24@1" or
// "[object Object]x24@1"; Symbol/BigInt leaked raw TypeErrors.
test('M1123 invariant: non-number explicit width/height reject with BAD_DIMENSIONS', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  const bads = [
    { width: '24', height: 24 },
    { width: true, height: 24 },
    { width: { valueOf: () => 24 }, height: 24 },
    { width: Symbol('w'), height: 24 },
    { width: 24n, height: 24 },
    { width: 24, height: '24' },
    { width: 24, height: Symbol('h') },
    { width: NaN, height: 24 },
    { width: Infinity, height: 24 },
    { width: -0, height: 24 },
    { width: 0, height: 24 },
  ];
  for (const opts of bads) {
    await assert.rejects(cache.rasterize(svg, opts), assertBadDims);
  }
  assert.equal(calls.length, 0);
  assert.equal(cache.size(), 0);
  assert.deepEqual(cache.keys(), []);
});

test('M1123 invariant: null/undefined explicit dims keep documented fallbacks', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  const res = await cache.rasterize(svg, { width: null, height: undefined, dpr: null });
  assert.equal(res.width, 24);
  assert.equal(res.height, 24);
  assert.equal(calls.length, 1);
});

// M1123: decoder result fields are read once behind a guard. Throwing
// getters, Symbol/BigInt dimensions and throwing valueOf previously
// leaked raw errors instead of DECODE_FAILED.
test('M1123 invariant: hostile decode results fail closed with DECODE_FAILED', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const throwingWidth = { image: 'x', height: 24 };
  Object.defineProperty(throwingWidth, 'width', { get() { throw new Error('w-getter'); } });
  const throwingImage = { width: 24, height: 24 };
  Object.defineProperty(throwingImage, 'image', { get() { throw new Error('img-getter'); } });
  const bads = [
    throwingWidth,
    throwingImage,
    { image: 'x', width: Symbol('w'), height: 24 },
    { image: 'x', width: 24, height: Symbol('h') },
    { image: 'x', width: 24n, height: 24 },
    { image: 'x', width: { valueOf() { throw new Error('vof'); } }, height: 24 },
    { image: 'x', width: Infinity, height: 24 },
    { image: 'x', width: -0, height: 24 },
    { image: 'x', width: NaN, height: 24 },
    new Proxy({ image: 'x', width: 24, height: 24 }, { get() { throw new Error('proxy-get'); } }),
  ];
  for (const bad of bads) {
    const cache = createSvgRasterCache({ decodeImage: async () => bad });
    await assert.rejects(cache.rasterize(svg), assertDecodeFailed);
    assert.equal(cache.size(), 0);
    assert.equal(cache.has(svg), false);
  }
});

test('M1123 invariant: decoder result numeric fields are read exactly once', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  let widthReads = 0;
  const result = { image: 'x', height: 24 };
  Object.defineProperty(result, 'width', {
    get() { widthReads += 1; return widthReads === 1 ? 24 : 1; },
  });
  const cache = createSvgRasterCache({ decodeImage: async () => result });
  const res = await cache.rasterize(svg);
  assert.equal(widthReads, 1);
  assert.equal(res.width, 24);
});

// M1123: a decoder throwing an object whose `message` getter throws
// must still surface a structured DECODE_FAILED (the cause is kept),
// and the wrapper message must not itself throw.
test('M1123 invariant: decode error with throwing message getter stays structured', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const bad = {};
  Object.defineProperty(bad, 'message', { get() { throw new Error('msg-getter'); } });
  const cache = createSvgRasterCache({ decodeImage: async () => { throw bad; } });
  await assert.rejects(cache.rasterize(svg), (err) => {
    assert.ok(err instanceof SvgRasterError);
    assert.equal(err.code, 'DECODE_FAILED');
    assert.equal(err.cause, bad);
    assert.match(err.message, /decodeImage failed/);
    return true;
  });
  assert.equal(cache.size(), 0);
});

test('M1123 invariant: non-Error decode throws keep cause and structured code', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  for (const thrown of ['plain-string-boom', Symbol('boom'), null, 42]) {
    const cache = createSvgRasterCache({ decodeImage: async () => { throw thrown; } });
    await assert.rejects(cache.rasterize(svg), (err) => {
      assert.ok(err instanceof SvgRasterError);
      assert.equal(err.code, 'DECODE_FAILED');
      assert.equal(err.cause, thrown);
      return true;
    });
    assert.equal(cache.size(), 0);
  }
});

// M1123: markDirty must never throw on a hostile tree. Throwing
// parentNode/childNodes getters truncate that walk branch; entries
// collected from other branches are still dropped.
test('M1123 invariant: markDirty never throws on throwing parentNode/childNodes getters', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const { decodeImage } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  await cache.rasterize(svg);
  assert.equal(cache.size(), 1);

  const evilParent = { childNodes: [] };
  Object.defineProperty(evilParent, 'parentNode', { get() { throw new Error('parent-getter'); } });
  assert.equal(cache.markDirty(evilParent), 0);
  assert.equal(cache.size(), 1);

  const evilKids = { parentNode: null };
  Object.defineProperty(evilKids, 'childNodes', { get() { throw new Error('kids-getter'); } });
  assert.equal(cache.markDirty(evilKids), 0);
  assert.equal(cache.size(), 1);

  // Hostile root whose childNodes getter throws, wrapping the cached svg:
  // the svg itself is unreachable from the hostile branch, so nothing drops
  // and nothing throws.
  const hostileRoot = {};
  Object.defineProperty(hostileRoot, 'childNodes', { get() { throw new Error('root-kids'); } });
  Object.defineProperty(hostileRoot, 'parentNode', { value: null });
  assert.equal(cache.markDirty(hostileRoot), 0);
  assert.equal(cache.size(), 1);

  // The real svg is still invalidated normally afterwards.
  assert.equal(cache.markDirty(svg), 1);
  assert.equal(cache.size(), 0);
});

test('M1123 invariant: markDirty hostile descendant branch does not block other drops', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const { decodeImage } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  await cache.rasterize(svg);

  const evilChild = { parentNode: null };
  Object.defineProperty(evilChild, 'childNodes', { get() { throw new Error('child-kids'); } });
  const host = { parentNode: null, childNodes: [evilChild, svg] };
  // Descendant walk visits svg (collected) and evilChild (throws on read);
  // the collected entry must still be dropped and no error escapes.
  assert.equal(cache.markDirty(host), 1);
  assert.equal(cache.size(), 0);
  assert.equal(cache.has(svg), false);
});

test('M1123 invariant: markDirty with Proxy childNodes does not throw', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const { decodeImage } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  await cache.rasterize(svg);
  const evil = {
    parentNode: null,
    childNodes: new Proxy([svg], { get() { throw new Error('len-get'); } }),
  };
  assert.doesNotThrow(() => cache.markDirty(evil));
  assert.equal(cache.size(), 1);
  assert.equal(cache.markDirty(svg), 1);
});

test('M1123 invariant: markDirty cyclic parentNode terminates without throwing', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const { decodeImage } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  await cache.rasterize(svg);
  const cyclic = { childNodes: [] };
  cyclic.parentNode = cyclic;
  assert.equal(cache.markDirty(cyclic), 0);
  assert.equal(cache.size(), 1);
});

// M1123: size derivation must not propagate hostile attribute-channel
// errors raw. A throwing `_attrs` getter previously escaped
// rasterize() as a bare Error from viewBoxSize before serialization
// even ran; with hardened reads the derivation degrades to the
// remaining channels (explicit size here) and rasterize proceeds
// through the serializer's own never-throws attribute handling.
test('M1123 invariant: throwing _attrs getter does not leak a raw error from size derivation', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  Object.defineProperty(svg, '_attrs', { get() { throw new Error('attrs-boom'); } });
  try {
    const res = await cache.rasterize(svg, { width: 10, height: 10 });
    assert.equal(res.width, 10);
    assert.equal(res.height, 10);
    assert.equal(calls.length, 1);
    assert.equal(cache.size(), 1);
  } finally {
    delete svg._attrs;
  }
});

test('M1123 invariant: throwing attr map keys never leak a raw error', async () => {
  const doc = makeDoc();
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  const svg = parseSvg(doc, SIMPLE);
  const keyObj = { toString() { throw new Error('key-tostring'); } };
  const originalAttrs = svg._attrs;
  svg._attrs = new Map([[keyObj, '9 9 9 9'], ...originalAttrs.entries()]);
  try {
    await assert.rejects(cache.rasterize(svg), (err) => {
      assert.ok(err instanceof SvgRasterError, `expected SvgRasterError, got ${err && err.constructor && err.constructor.name}: ${err && err.message}`);
      assert.equal(err.code, 'SERIALIZE_FAILED');
      return true;
    });
    assert.equal(calls.length, 0);
    assert.equal(cache.size(), 0);
  } finally {
    svg._attrs = originalAttrs;
  }
});

// M1123: constructor options getters must fail closed with the
// documented TypeError instead of leaking the hostile getter error.
test('M1123 invariant: throwing options getters fail closed with TypeError', () => {
  const badDecode = {};
  Object.defineProperty(badDecode, 'decodeImage', { get() { throw new Error('ctor-getter'); } });
  assert.throws(() => createSvgRasterCache(badDecode), (err) => {
    assert.ok(err instanceof TypeError);
    assert.match(err.message, /decodeImage function is required/);
    return true;
  });
  const badMax = { decodeImage: async () => ({ image: 'x', width: 1, height: 1 }) };
  Object.defineProperty(badMax, 'maxEntries', { get() { throw new Error('max-getter'); } });
  assert.throws(() => createSvgRasterCache(badMax), TypeError);
});

// M1123: sub-integer device sizes must reject as BAD_DIMENSIONS from
// this module instead of leaking serialize.mjs's RangeError wrapped
// as SERIALIZE_FAILED (zero-pixel bitmaps can never decode).
test('M1123 invariant: dimensions rounding to zero device pixels reject with BAD_DIMENSIONS', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  await assert.rejects(cache.rasterize(svg, { width: 0.4, height: 24 }), assertBadDims);
  await assert.rejects(cache.rasterize(svg, { width: 24, height: 24, dpr: 0.01 }), assertBadDims);
  assert.equal(calls.length, 0);
  assert.equal(cache.size(), 0);
});

// Preserved documented behavior: string decoded dimensions were
// accepted before (Number() coercion in the shape check) and stay
// accepted; fractional decoded sizes pass through as the reported
// bitmap size.
test('M1123 invariant: string decoded dimensions remain accepted (legacy behavior)', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const cache = createSvgRasterCache({
    decodeImage: async () => ({ image: 'x', width: '24', height: '24' }),
  });
  const res = await cache.rasterize(svg);
  assert.equal(res.width, 24);
  assert.equal(res.height, 24);
});

test('M1123 invariant: fractional decoded dimensions pass through', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const cache = createSvgRasterCache({
    decodeImage: async () => ({ image: 'x', width: 24.5, height: 24.9 }),
  });
  const res = await cache.rasterize(svg);
  assert.equal(res.width, 24.5);
  assert.equal(res.height, 24.9);
});

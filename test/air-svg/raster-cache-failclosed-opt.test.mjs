// M1179 / ADR-037: fail-closed raster-cache property, style and invalidation
// error propagation. Zero swallow catches, zero silent width fallback,
// zero silent invalidation truncation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createSvgRasterCache, SvgRasterError } from '../../src/air-svg/raster-cache.mjs';
import { svgCssWidthPxOf } from '../../src/air-svg/svg-query.mjs';
import { parseSvg, makeDoc, fakeDecoder } from './helpers.mjs';

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';
const SIMPLE = '<svg viewBox="0 0 24 24"><path d="M0 0" fill="red"/></svg>';
const FORBIDDEN_SWALLOWS = [
  'catch { return undefined; }',
  'catch { kids = []; }',
  'catch { cssWidthPx = null; }',
  'catch { vb = null; }',
  "return 'unknown error'",
];

function findSwallowPatterns(sourceText) {
  return FORBIDDEN_SWALLOWS.filter((needle) => sourceText.includes(needle));
}

test('M1179 source negative + mutation check: swallow catches absent and mutants detected', () => {
  assert.equal(BASE_SHA, '8af3cab29f07f0321006cf95a27db8d51891a256');
  const sourceUrl = new URL('../../src/air-svg/raster-cache.mjs', import.meta.url);
  const src = readFileSync(sourceUrl, 'utf8');
  assert.deepEqual(findSwallowPatterns(src), []);

  const mutants = [
    src.replace('return obj ? obj[key] : undefined;', 'try { return obj ? obj[key] : undefined; } catch { return undefined; }'),
    src.replace('const kids = Array.isArray(raw) ? [...raw] : [];', 'let kids = []; try { kids = [...raw]; } catch { kids = []; }'),
    src.replace('if (css && css.kind === \'px\' && css.value > 0) cssWidthPx = css.value;', 'try { if (css && css.kind === \'px\' && css.value > 0) cssWidthPx = css.value; } catch { cssWidthPx = null; }'),
  ];
  for (let i = 0; i < mutants.length; i += 1) {
    assert.notEqual(mutants[i], src, `mutant ${i} must apply to source`);
    assert.ok(findSwallowPatterns(mutants[i]).length > 0, `mutant ${i} must be detected by source guard`);
  }
});

test('ADR-037: hostile viewBox getAttribute getter/call throws -> rasterize rejects without fallback dims', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });

  const boom = new Error('viewBox-getAttribute-boom');
  const hostile = Object.create(svg);
  Object.defineProperty(hostile, 'getAttribute', {
    value(name) {
      if (name === 'viewBox' || name === 'viewbox') throw boom;
      return svg.getAttribute(name);
    },
  });
  await assert.rejects(cache.rasterize(hostile), (err) => err === boom);
  assert.equal(calls.length, 0);
  assert.equal(cache.size(), 0);

  const mapBoom = new Error('map-get-boom');
  const mapHostile = {
    getAttribute: () => null,
    get _attrs() { throw mapBoom; },
  };
  await assert.rejects(cache.rasterize(mapHostile), (err) => err === mapBoom);
  assert.equal(calls.length, 0);
});

test('ADR-037: hostile childNodes getter during markDirty throws instead of silently skipping invalidation', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  await cache.rasterize(svg);
  assert.equal(cache.size(), 1);

  const evilChild = { parentNode: null };
  Object.defineProperty(evilChild, 'childNodes', {
    get() { throw new Error('childNodes-boom'); },
  });
  const root = { parentNode: null, childNodes: [svg, evilChild] };

  assert.throws(() => cache.markDirty(root), /childNodes-boom/);

  const optsBoom = new Error('exact-getter-boom');
  const hostileOpts = {};
  Object.defineProperty(hostileOpts, 'exact', { get() { throw optsBoom; } });
  assert.throws(() => cache.markDirty(svg, hostileOpts), (err) => err === optsBoom);

  assert.equal(cache.markDirty(svg), 1);
  assert.equal(cache.size(), 0);
  await cache.rasterize(svg);
  assert.equal(calls.length, 2, 'fresh rasterize after clean invalidation re-decodes');
});

test('ADR-037: resolveStyle failure in CSS width lookup and svgCssWidthPxOf never silently substitutes width', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const styleBoom = new Error('resolveStyle-boom');

  assert.throws(
    () => svgCssWidthPxOf(svg, { resolveStyle: () => { throw styleBoom; } }),
    (err) => err === styleBoom || (err && (err.cause === styleBoom || (err.cause && err.cause.cause === styleBoom))),
  );

  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  await assert.rejects(
    cache.rasterize(svg, { resolveStyle: () => { throw styleBoom; } }),
    (err) => {
      const chain = [err, err && err.cause, err && err.cause && err.cause.cause];
      assert.ok(chain.includes(styleBoom), `original style error must be reachable, got ${err && err.message}`);
      return true;
    },
  );
  assert.equal(calls.length, 0, 'style failure must never decode a fallback-width bitmap');
  assert.equal(cache.size(), 0);
});

test('ADR-037: decodeImage rejection -> DECODE_FAILED with cause, entry evicted, clean retry', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const decodeBoom = new Error('codec-refused-frame');
  let attempts = 0;
  const cache = createSvgRasterCache({
    decodeImage: async () => {
      attempts += 1;
      if (attempts === 1) throw decodeBoom;
      return { image: 'second-try-bitmap', width: 24, height: 24 };
    },
  });

  await assert.rejects(cache.rasterize(svg), (err) => {
    assert.ok(err instanceof SvgRasterError);
    assert.equal(err.code, 'DECODE_FAILED');
    assert.equal(err.cause, decodeBoom);
    return true;
  });
  assert.equal(cache.size(), 0);
  assert.equal(cache.has(svg), false);

  const ok = await cache.rasterize(svg);
  assert.equal(ok.image, 'second-try-bitmap');
  assert.equal(attempts, 2);
});

test('ADR-037: throwing decoded result getters and options getters preserve cause and typed codes', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const getterBoom = new Error('decoded-width-getter-boom');
  const badDecoded = { image: 'x', height: 24 };
  Object.defineProperty(badDecoded, 'width', { get() { throw getterBoom; } });
  const cache = createSvgRasterCache({ decodeImage: async () => badDecoded });
  await assert.rejects(cache.rasterize(svg), (err) => {
    assert.ok(err instanceof SvgRasterError);
    assert.equal(err.code, 'DECODE_FAILED');
    assert.equal(err.cause, getterBoom);
    return true;
  });
  assert.equal(cache.size(), 0);

  const ctorBoom = new Error('ctor-decodeImage-getter-boom');
  const badOpts = {};
  Object.defineProperty(badOpts, 'decodeImage', { get() { throw ctorBoom; } });
  assert.throws(() => createSvgRasterCache(badOpts), (err) => {
    assert.ok(err instanceof TypeError);
    assert.equal(err.cause, ctorBoom);
    return true;
  });

  const optBoom = new Error('dpr-getter-boom');
  const rasterOpts = {};
  Object.defineProperty(rasterOpts, 'dpr', { get() { throw optBoom; } });
  await assert.rejects(cache.rasterize(svg, rasterOpts), (err) => {
    assert.ok(err instanceof SvgRasterError);
    assert.equal(err.code, 'BAD_DIMENSIONS');
    assert.equal(err.cause, optBoom);
    return true;
  });
});

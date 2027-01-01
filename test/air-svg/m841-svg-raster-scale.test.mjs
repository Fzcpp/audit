import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createSvgResourceRegistry } from '../../src/air-svg/registry.mjs';
import { createSvgRasterCache } from '../../src/air-svg/raster-cache.mjs';
import {
  svgIntrinsicSizeOf,
  svgAspectRatioOf,
  svgCssWidthPxOf,
} from '../../src/air-svg/svg-query.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import {
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const UNIT = { PX: 'px', PCT: '%', AUTO: 'auto', REM: 'rem' };
import { makeDoc, parseSvg, fakeDecoder, svgCore } from './helpers.mjs';

const previousInlineProvider = getInlineCoreAdapterProvider();

before(() => {
  setInlineCoreAdapterProvider({ exports: svgCore.exports, memory: svgCore.memory });
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

// M841: rasterize inline SVG at its layout/display size instead of the
// raw viewBox size when CSS scales it up (~9x for the boxhead logo).
// Registry default variants and direct raster-cache calls both upscale
// (never downscale) to a definite CSS width; explicit sizes always win.

const LOGO = '<svg viewBox="-0.5 -0.5 34.2 18.7"><path d="M0 0L1 1" stroke="red"/></svg>';
const PREFIX = 'data:image/svg+xml;charset=utf-8,';

function setupWithStyle(html, styleRecord) {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = html;
  doc.body.appendChild(host);
  const svg = host.firstChild;
  if (styleRecord) svg.styleRecord = styleRecord;
  const fake = fakeDecoder();
  const resolveStyle = styleRecord ? (node) => (node === svg ? styleRecord : null) : undefined;
  const registry = createSvgResourceRegistry({
    doc,
    decodeImage: fake.decodeImage,
    ...(resolveStyle ? { resolveStyle } : {}),
  });
  doc.flushDirtyBatch({ notify: false });
  return { doc, host, registry, fake, svg };
}

function widthRecord(unit, value) {
  return encodeStyleRecordV2({ width: { unit, value } });
}

test('M841 svgIntrinsicSizeOf / svgAspectRatioOf: pair, one-axis rescale, viewBox, failures', () => {
  const doc = makeDoc();
  const one = parseSvg(doc, '<svg width="32" viewBox="0 0 100 50"><path d="M0 0"/></svg>');
  assert.deepEqual(svgIntrinsicSizeOf(one), { width: 32, height: 16 });
  assert.deepEqual(svgAspectRatioOf(one), { width: 100, height: 50 });

  const pair = parseSvg(doc, '<svg width="48" height="48" viewBox="0 0 100 100"><path d="M0 0"/></svg>');
  assert.deepEqual(svgIntrinsicSizeOf(pair), { width: 48, height: 48 });

  const logo = parseSvg(doc, LOGO);
  assert.deepEqual(svgIntrinsicSizeOf(logo), { width: 34.2, height: 18.7 });
  assert.deepEqual(svgAspectRatioOf(logo), { width: 34.2, height: 18.7 });

  const lone = parseSvg(doc, '<svg width="32"><path d="M0 0"/></svg>');
  assert.equal(svgIntrinsicSizeOf(lone), null);
  assert.equal(svgAspectRatioOf(lone), null);

  const pct = parseSvg(doc, '<svg width="60%" viewBox="0 0 24 24"><path d="M0 0"/></svg>');
  assert.deepEqual(svgIntrinsicSizeOf(pct), { width: 24, height: 24 });

  const bad = parseSvg(doc, '<svg viewBox="0 0 0 10"><path d="M0 0"/></svg>');
  assert.equal(svgIntrinsicSizeOf(bad), null);
  assert.equal(svgAspectRatioOf(bad), null);

  assert.equal(svgIntrinsicSizeOf(null), null);
  assert.equal(svgIntrinsicSizeOf({ nodeType: 3 }), null);
});

test('M841 svgCssWidthPxOf: StyleRecord px/rem/em, PCT/AUTO unconvertible, inline style, absent', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, LOGO);

  assert.deepEqual(
    svgCssWidthPxOf(svg, { resolveStyle: () => widthRecord(UNIT.PX, 304) }),
    { kind: 'px', value: 304 },
  );
  assert.deepEqual(
    svgCssWidthPxOf(svg, { resolveStyle: () => widthRecord(UNIT.REM, 19), rootFontSize: 16 }),
    { kind: 'px', value: 304 },
  );
  assert.deepEqual(
    svgCssWidthPxOf(svg, { resolveStyle: () => widthRecord(UNIT.REM, 19) }),
    { kind: 'unconvertible', value: null },
  );
  assert.deepEqual(
    svgCssWidthPxOf(svg, { resolveStyle: () => widthRecord(UNIT.PCT, 100) }),
    { kind: 'unconvertible', value: null },
  );
  // AUTO width = no width declared: 'none', so an inline style can still win.
  assert.deepEqual(
    svgCssWidthPxOf(svg, { resolveStyle: () => widthRecord(UNIT.AUTO, 0) }),
    { kind: 'none', value: null },
  );
  assert.deepEqual(
    svgCssWidthPxOf(svg, { resolveStyle: () => ({ width: '304px' }) }),
    { kind: 'px', value: 304 },
  );
  assert.deepEqual(
    svgCssWidthPxOf(svg, { resolveStyle: () => ({ width: 'min(19rem, 100%)' }) }),
    { kind: 'unconvertible', value: null },
  );
  assert.deepEqual(svgCssWidthPxOf(svg), { kind: 'none', value: null });

  const styled = parseSvg(doc, '<svg viewBox="0 0 24 24" style="width: 120px"><path d="M0 0"/></svg>');
  assert.deepEqual(svgCssWidthPxOf(styled), { kind: 'px', value: 120 });
  const pctStyled = parseSvg(doc, '<svg viewBox="0 0 24 24" style="width: 50%"><path d="M0 0"/></svg>');
  assert.deepEqual(svgCssWidthPxOf(pctStyled), { kind: 'unconvertible', value: null });
});

test('M841 registry: CSS-definite width upscales the default raster variant (logo 34x19 -> 304x166)', async () => {
  const { registry, fake, svg } = setupWithStyle(LOGO, widthRecord(UNIT.PX, 304));
  const entry = registry.get(svg);
  assert.ok(entry);
  assert.equal(entry.width, 304);
  assert.equal(entry.height, 166);
  assert.match(entry.key, /:304x166@1\|/);

  const resource = await registry.ensure(svg);
  assert.deepEqual(fake.requests[0], { width: 304, height: 166, dpr: 1 });
  const markup = decodeURIComponent(fake.calls[0].slice(PREFIX.length));
  assert.match(markup, /<svg[^>]*width="304" height="166"/);
  assert.equal(resource.width, 304);
  assert.equal(resource.naturalWidth, 304);
  assert.equal(resource.naturalHeight, 166);
});

test('M841 registry: rem width converts with the default 16px root font size (19rem -> 304px)', async () => {
  const { registry, svg } = setupWithStyle(LOGO, widthRecord(UNIT.REM, 19));
  const entry = registry.get(svg);
  assert.equal(entry.width, 304);
  assert.equal(entry.height, 166);
  const resource = await registry.ensure(svg);
  assert.equal(resource.width, 304);
});

test('M841 registry: unconvertible / absent CSS width keeps the intrinsic (fractional) size', async () => {
  const pct = setupWithStyle(LOGO, widthRecord(UNIT.PCT, 100));
  const pctEntry = pct.registry.get(pct.svg);
  assert.equal(pctEntry.width, 34.2);
  assert.equal(pctEntry.height, 18.7);
  const pctResource = await pct.registry.ensure(pct.svg);
  // Resource width/height report the (fractional) logical spec size;
  // the decoded bitmap (naturalWidth/Height) is the rounded raster.
  assert.equal(pctResource.width, 34.2);
  assert.equal(pctResource.height, 18.7);
  assert.equal(pctResource.naturalWidth, 34);
  assert.equal(pctResource.naturalHeight, 19);
  assert.deepEqual(pct.fake.requests[0], { width: 34, height: 19, dpr: 1 });

  const plain = setupWithStyle(LOGO, null);
  const plainEntry = plain.registry.get(plain.svg);
  assert.equal(plainEntry.width, 34.2);
  assert.equal(plainEntry.height, 18.7);
});

test('M841 registry: authored pair / one-axis authored sizes are unchanged by the CSS upscale', async () => {
  const pair = setupWithStyle(
    '<svg width="48" height="48" viewBox="0 0 100 100"><path d="M0 0"/></svg>',
    widthRecord(UNIT.PX, 120),
  );
  const pairEntry = pair.registry.get(pair.svg);
  assert.equal(pairEntry.width, 120);
  assert.equal(pairEntry.height, 120);

  const one = setupWithStyle(
    '<svg width="32" viewBox="0 0 100 50"><path d="M0 0"/></svg>',
    null,
  );
  const oneEntry = one.registry.get(one.svg);
  assert.equal(oneEntry.width, 32);
  assert.equal(oneEntry.height, 16);
});

test('M841 registry: explicit ensure size wins over the CSS width; smaller explicit size still wins', async () => {
  const { registry, svg, fake } = setupWithStyle(LOGO, widthRecord(UNIT.PX, 304));

  const explicit = await registry.ensure(svg, { width: 100, height: 55 });
  assert.equal(explicit.width, 100);
  assert.deepEqual(fake.requests[fake.requests.length - 1], { width: 100, height: 55, dpr: 1 });

  const small = await registry.ensure(svg, { width: 20, height: 11 });
  assert.equal(small.width, 20);
  assert.deepEqual(fake.requests[fake.requests.length - 1], { width: 20, height: 11, dpr: 1 });

  // The default variant is unaffected by the explicit variants.
  assert.equal(registry.get(svg).width, 304);
});

test('M841 raster cache: cssWidthPx upscales only with no explicit size, caps at MAX_DIM*dpr', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, LOGO);
  const fake = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage: fake.decodeImage });

  const up = await cache.rasterize(svg, { cssWidthPx: 304 });
  assert.deepEqual(fake.requests[0], { width: 304, height: 166, dpr: 1 });
  assert.equal(up.width, 304);

  const explicit = await cache.rasterize(svg, { width: 50, height: 27, cssWidthPx: 304 });
  assert.deepEqual(fake.requests[1], { width: 50, height: 27, dpr: 1 });
  assert.equal(explicit.width, 50);

  const smaller = await cache.rasterize(svg, { cssWidthPx: 10 });
  assert.deepEqual(fake.requests[2], { width: 34, height: 19, dpr: 1 });
  assert.equal(smaller.width, 34);

  const capped = await cache.rasterize(svg, { cssWidthPx: 99999, dpr: 2 });
  // Logical cap is MAX_DIM/dpr = 4096 wide; device size 8192 x 4480
  // (height from the 4096x2240 logical size, rounding to device pixels).
  assert.deepEqual(fake.requests[3], { width: 8192, height: 4480, dpr: 2 });
  assert.equal(capped.width, 8192);
});

test('M841 raster cache: resolved-style CSS width upscales; percentage width does not', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, LOGO);
  const fake = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage: fake.decodeImage });

  const up = await cache.rasterize(svg, {
    resolveStyle: () => widthRecord(UNIT.PX, 200),
  });
  assert.deepEqual(fake.requests[0], { width: 200, height: 109, dpr: 1 });
  assert.equal(up.width, 200);

  const pct = await cache.rasterize(svg, {
    resolveStyle: () => widthRecord(UNIT.PCT, 100),
  });
  assert.deepEqual(fake.requests[1], { width: 34, height: 19, dpr: 1 });
  assert.equal(pct.width, 34);
});

test('M841 raster cache: one authored axis rescales through the viewBox aspect (32x16, not 32x50)', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg width="32" viewBox="0 0 100 50"><path d="M0 0"/></svg>');
  const fake = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage: fake.decodeImage });
  const out = await cache.rasterize(svg);
  assert.deepEqual(fake.requests[0], { width: 32, height: 16, dpr: 1 });
  assert.equal(out.width, 32);
  assert.equal(out.height, 16);
});

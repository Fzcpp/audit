// M1372: CSS-valued image sources in `air-assembly/image-resources.mjs`.
//
// Pure Node tests only (no Chrome/browser). Cover the render-path contract
// for sources collected from CSS `background-image` style values:
//   - pure gradients (`linear-gradient(...)`, `radial-gradient(...)`, ...)
//     and `none` are NOT fetchable URL image resources (no decode/texture);
//   - `url("assets/a b.png")` (quotes, spaces, parentheses inside the URL)
//     is unpacked intact — never truncated at an inner `)` (`icon(1).png`,
//     `data:image/svg+xml,...` payloads with parentheses);
//   - relative URLs resolve against `baseUrl` per WHATWG;
//   - the same URL used by two elements deduplicates to one decode/one
//     texture/one shared resource entry (every key still publishes);
//   - missing/empty `url()` (or malformed wrappers) is ignored cleanly
//     without creating a broken handle, while strict descriptor objects
//     keep throwing INVALID_OPTIONS.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  IMAGE_PAGE_BASE,
  createImageElementLike,
  createImageResourceLoader,
  extractCssUrlTarget,
  fetchableImageSourceOf,
  firstCssUrlTargetOf,
  isEmptyImageSource,
  isNonFetchableImageValue,
  normalizeImageDescriptors,
  resolveImageSource,
} from '../../src/air-assembly/image-resources.mjs';

const BASE = 'https://example.test/games/demo/';

function makeFakeTexturePipeline() {
  const textures = [];
  return {
    textures,
    createImageTexture(spec) {
      textures.push(spec);
      return { texId: textures.length, page: spec.page };
    },
  };
}

function makeRecordingLoader(descriptors, extra = {}) {
  const decodeCalls = [];
  const pipeline = makeFakeTexturePipeline();
  const loader = createImageResourceLoader({
    platform: {
      decodeImage(input) {
        decodeCalls.push(input);
        return Promise.resolve({ image: { decodedFrom: input }, width: 8, height: 6 });
      },
    },
    texturePipeline: pipeline,
    descriptors,
    ...extra,
  });
  return { loader, decodeCalls, pipeline };
}

test('pure gradients and none are not fetchable image resources', () => {
  const gradients = [
    'linear-gradient(90deg, #ff0000, #0000ff)',
    'radial-gradient(circle at center, red, blue)',
    'conic-gradient(from 45deg, red, blue)',
    'repeating-linear-gradient(45deg, red 0 10px, blue 10px 20px)',
    'repeating-radial-gradient(circle, red, blue)',
    '-webkit-linear-gradient(top, red, blue)',
    '  LINEAR-GRADIENT(RED, BLUE)  ',
    'none',
    'NONE',
  ];
  for (const value of gradients) {
    assert.equal(isNonFetchableImageValue(value), true, `gradient/none: ${value}`);
    assert.equal(isEmptyImageSource(value), true, `no fetchable source: ${value}`);
    assert.equal(fetchableImageSourceOf(value), null, `no URL to fetch: ${value}`);
    // Resolution must never turn a gradient into a hand-to-decoder URL.
    assert.equal(resolveImageSource(value, BASE), value.trim());
    assert.deepEqual(normalizeImageDescriptors([value]), [], `dropped: ${value}`);
  }
  assert.equal(isNonFetchableImageValue('assets/hero.png'), false);
  assert.equal(isNonFetchableImageValue('url(assets/hero.png)'), false);
  assert.equal(isNonFetchableImageValue('data:image/png;base64,AAAA'), false);
  assert.equal(isNonFetchableImageValue(123), false);
  assert.equal(isNonFetchableImageValue(null), false);
});

test('gradient-only descriptor lists load nothing and create no handles', async () => {
  const descriptors = normalizeImageDescriptors([
    'linear-gradient(90deg, red, blue)',
    'radial-gradient(circle, red, blue)',
    'none',
  ]);
  assert.deepEqual(descriptors, []);
  const { loader, decodeCalls, pipeline } = makeRecordingLoader(descriptors);
  assert.equal(loader.active, false);
  const result = await loader.load();
  assert.deepEqual(result, { ok: true, entries: [] });
  assert.deepEqual(decodeCalls, [], 'gradients never reach the decoder');
  assert.deepEqual(pipeline.textures, [], 'no textures uploaded');
  assert.deepEqual(loader.getStats(), { requested: 0, loaded: 0, pages: [] });
  // A gradient assigned to an element-like src settles broken, never loads.
  const element = loader.createImageElement({ src: 'linear-gradient(red, blue)' });
  await assert.rejects(element.decode(), (err) => err.name === 'EncodingError');
  assert.equal(element.complete, true);
  assert.equal(element.naturalWidth, 0);
  assert.equal(element.naturalHeight, 0);
});

test('mixed layer lists keep url() siblings and drop gradient layers', async () => {
  const descriptors = normalizeImageDescriptors([
    'linear-gradient(rgba(0,0,0,0.5), rgba(255,255,255,0.2))',
    'url(assets/card.png)',
    'radial-gradient(circle, red, blue)',
    'assets/plain.png',
  ]);
  assert.deepEqual(descriptors.map((d) => d.src), ['url(assets/card.png)', 'assets/plain.png']);
  assert.deepEqual(descriptors.map((d) => d.index), [0, 1]);
  const { loader, decodeCalls, pipeline } = makeRecordingLoader(descriptors, { baseUrl: BASE });
  const result = await loader.load();
  assert.equal(result.ok, true);
  assert.deepEqual(decodeCalls, [
    'https://example.test/games/demo/assets/card.png',
    'https://example.test/games/demo/assets/plain.png',
  ]);
  assert.equal(pipeline.textures.length, 2);
  assert.equal(loader.resourceMap['url(assets/card.png)'].page, IMAGE_PAGE_BASE);
  assert.equal(Object.prototype.hasOwnProperty.call(loader.resourceMap, 'linear-gradient(rgba(0,0,0,0.5), rgba(255,255,255,0.2))'), false);
});

test('extractCssUrlTarget unpacks quoted, spaced and parenthesised urls intact', () => {
  assert.equal(extractCssUrlTarget('url(assets/hero.png)'), 'assets/hero.png');
  assert.equal(extractCssUrlTarget('url("assets/a b.png")'), 'assets/a b.png');
  assert.equal(extractCssUrlTarget("url('assets/a b.png')"), 'assets/a b.png');
  assert.equal(extractCssUrlTarget('url(  "assets/a b.png"  )'), 'assets/a b.png');
  assert.equal(extractCssUrlTarget('URL(assets/hero.png)'), 'assets/hero.png');
  // Parentheses inside the (quoted or unquoted) URL are data, not truncation.
  assert.equal(extractCssUrlTarget('url(assets/icon(1).png)'), 'assets/icon(1).png');
  assert.equal(extractCssUrlTarget('url("assets/icon(1).png")'), 'assets/icon(1).png');
  assert.equal(extractCssUrlTarget('url(assets/a(b)c(d).png)'), 'assets/a(b)c(d).png');
  // Commas inside quotes never split the target.
  assert.equal(extractCssUrlTarget('url("assets/a,b.png")'), 'assets/a,b.png');
  // CSS escapes decode (escaped space and escaped quote stay in the name).
  assert.equal(extractCssUrlTarget(String.raw`url(assets/a\ b.png)`), 'assets/a b.png');
  assert.equal(extractCssUrlTarget(String.raw`url("assets/a\"b.png")`), 'assets/a"b.png');
  // Non-url values and malformed wrappers yield null.
  assert.equal(extractCssUrlTarget('assets/hero.png'), null);
  assert.equal(extractCssUrlTarget('linear-gradient(red, blue)'), null);
  assert.equal(extractCssUrlTarget('url(assets/hero.png) no-repeat'), null);
  assert.equal(extractCssUrlTarget('url("assets/hero.png'), null);
  assert.equal(extractCssUrlTarget('url(assets/hero.png'), null);
  assert.equal(extractCssUrlTarget(42), null);
});

test('shorthand/mixed layer text extracts its first url() target instead of dropping whole', async () => {
  // Bare-token strictness is preserved above; the scanner recovers the first
  // well-formed token from shorthand / comma-joined layer text.
  assert.equal(firstCssUrlTargetOf('url(assets/hero.png) no-repeat'), 'assets/hero.png');
  assert.equal(firstCssUrlTargetOf('linear-gradient(red, blue), url("assets/a b.png") center'), 'assets/a b.png');
  assert.equal(firstCssUrlTargetOf('url(assets/icon(1).png) repeat-x'), 'assets/icon(1).png');
  assert.equal(firstCssUrlTargetOf('URL(assets/hero.png)'), 'assets/hero.png');
  assert.equal(firstCssUrlTargetOf('url()'), null);
  assert.equal(firstCssUrlTargetOf('none'), null);
  assert.equal(firstCssUrlTargetOf('myurl(assets/hero.png)'), null, 'identifier-prefixed url( is not a token');
  assert.equal(firstCssUrlTargetOf(42), null);
  assert.equal(fetchableImageSourceOf('url(a.png) no-repeat'), 'a.png');
  assert.equal(fetchableImageSourceOf('linear-gradient(red, blue), url(b.png)'), 'b.png');
  assert.equal(isEmptyImageSource('url(a.png) no-repeat'), false);
  assert.equal(isEmptyImageSource('linear-gradient(red, blue), url(b.png)'), false);
  assert.equal(resolveImageSource('url(a.png) no-repeat', 'https://example.test/g/'), 'https://example.test/g/a.png');
  // A pure gradient layer list still yields nothing.
  assert.deepEqual(normalizeImageDescriptors(['linear-gradient(red, blue), radial-gradient(circle, red, blue)']), []);
  assert.deepEqual(normalizeImageDescriptors(['url() no-repeat']), []);

  const descriptors = normalizeImageDescriptors([
    'url(assets/hero.png) no-repeat',
    'linear-gradient(red, blue), url(assets/card.png)',
  ]);
  assert.deepEqual(descriptors.map((d) => d.src), ['url(assets/hero.png) no-repeat', 'linear-gradient(red, blue), url(assets/card.png)']);
  const { loader, decodeCalls, pipeline } = makeRecordingLoader(descriptors, { baseUrl: BASE });
  const result = await loader.load();
  assert.equal(result.ok, true);
  assert.deepEqual(decodeCalls, [
    'https://example.test/games/demo/assets/hero.png',
    'https://example.test/games/demo/assets/card.png',
  ]);
  assert.equal(pipeline.textures.length, 2);
  assert.equal(loader.resourceMap['url(assets/hero.png) no-repeat'].page, IMAGE_PAGE_BASE);
});

test('data: urls with parentheses survive url() unpacking and resolution intact', () => {
  const svg = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 (1) 2"/></svg>';
  const escaped = svg.replaceAll('"', String.raw`\"`);
  assert.equal(extractCssUrlTarget(`url("${escaped}")`), svg);
  assert.equal(extractCssUrlTarget(`url(${svg})`), svg);
  assert.equal(resolveImageSource(`url("${escaped}")`, BASE), svg);
  assert.equal(resolveImageSource(svg, BASE), svg);
  assert.equal(isEmptyImageSource(`url("${escaped}")`), false);
  // A data: source loads through the decoder verbatim (never base-resolved).
  const { loader, decodeCalls } = makeRecordingLoader(normalizeImageDescriptors([`url("${escaped}")`]), { baseUrl: BASE });
  return loader.load().then((result) => {
    assert.equal(result.ok, true);
    assert.deepEqual(decodeCalls, [svg]);
  });
});

test('relative urls resolve against baseUrl per WHATWG (spaces encoded, dots normalised)', async () => {
  assert.equal(resolveImageSource('url("assets/a b.png")', BASE), 'https://example.test/games/demo/assets/a%20b.png');
  assert.equal(resolveImageSource('url(assets/icon(1).png)', BASE), 'https://example.test/games/demo/assets/icon(1).png');
  assert.equal(resolveImageSource('assets/hero.png', BASE), 'https://example.test/games/demo/assets/hero.png');
  assert.equal(resolveImageSource('/root.png', BASE), 'https://example.test/root.png');
  assert.equal(resolveImageSource('../img/a.png', 'https://example.test/games/demo/page.html'), 'https://example.test/games/img/a.png');
  assert.equal(resolveImageSource('./hero.png', BASE), 'https://example.test/games/demo/hero.png');
  assert.equal(resolveImageSource('a.png?x=1&y=2#frag', BASE), 'https://example.test/games/demo/a.png?x=1&y=2#frag');
  assert.equal(resolveImageSource('//cdn.test/p.png', BASE), 'https://cdn.test/p.png');
  assert.equal(resolveImageSource('https://cdn.test/abs.png', BASE), 'https://cdn.test/abs.png');
  // Without an absolute base the unpacked target is used verbatim.
  assert.equal(resolveImageSource('url("assets/a b.png")', null), 'assets/a b.png');
  assert.equal(resolveImageSource('url("assets/a b.png")', 'relative/base/'), 'assets/a b.png');

  const descriptors = normalizeImageDescriptors(['url("assets/a b.png")', '../shared/tile.png']);
  const { loader, decodeCalls } = makeRecordingLoader(descriptors, { baseUrl: BASE });
  const result = await loader.load();
  assert.equal(result.ok, true);
  assert.deepEqual(decodeCalls, [
    'https://example.test/games/demo/assets/a%20b.png',
    'https://example.test/games/shared/tile.png',
  ]);
  // Published keys stay verbatim; only the decode input is resolved.
  assert.equal(loader.resourceMap['url("assets/a b.png")'].page, IMAGE_PAGE_BASE);
  assert.equal(loader.resourceMap['../shared/tile.png'].page, IMAGE_PAGE_BASE + 1);
});

test('duplicate url across two elements deduplicates to one decode and one shared entry', async () => {
  const descriptors = normalizeImageDescriptors(['hero.png', 'hero.png', './hero.png']);
  assert.equal(descriptors.length, 3);
  const { loader, decodeCalls, pipeline } = makeRecordingLoader(descriptors, { baseUrl: 'https://example.test/g/' });
  const result = await loader.load();
  assert.equal(result.ok, true);
  assert.deepEqual(decodeCalls, ['https://example.test/g/hero.png'], 'one decode for three uses');
  assert.equal(pipeline.textures.length, 1, 'one texture uploaded');
  assert.equal(pipeline.textures[0].page, IMAGE_PAGE_BASE);
  const shared = loader.resourceMap['hero.png'];
  assert.equal(shared.page, IMAGE_PAGE_BASE);
  assert.equal(loader.resourceMap['./hero.png'], shared, 'alias of the duplicate shares the entry object');
  assert.deepEqual(result.entries.map((e) => [e.src, e.page]), [
    ['hero.png', IMAGE_PAGE_BASE],
    ['hero.png', IMAGE_PAGE_BASE],
    ['./hero.png', IMAGE_PAGE_BASE],
  ]);
  assert.deepEqual(loader.getStats(), { requested: 3, loaded: 3, pages: [IMAGE_PAGE_BASE] });
});

test('dedup keys on resolved url plus texture parameters; different sampling loads separately', async () => {
  const descriptors = normalizeImageDescriptors([
    { src: 'hero.png', filter: 'linear' },
    { src: './hero.png', filter: 'linear' },
    { src: 'hero.png', filter: 'nearest' },
    'other.png',
  ]);
  const { loader, decodeCalls, pipeline } = makeRecordingLoader(descriptors, { baseUrl: 'https://example.test/g/' });
  const result = await loader.load();
  assert.equal(result.ok, true);
  assert.deepEqual(decodeCalls, [
    'https://example.test/g/hero.png',
    'https://example.test/g/hero.png',
    'https://example.test/g/other.png',
  ]);
  assert.equal(pipeline.textures.length, 3);
  assert.deepEqual(loader.getStats().pages, [IMAGE_PAGE_BASE, IMAGE_PAGE_BASE + 1, IMAGE_PAGE_BASE + 2]);
  assert.equal(loader.resourceMap['./hero.png'], loader.resourceMap['hero.png'], 'same-params duplicate shares the first entry');
  assert.equal(loader.resourceMap['hero.png'].filter, 'linear', 'first entry wins its key (user/first precedence)');
});

test('missing/empty url() and none are ignored cleanly without broken handles', async () => {
  const empties = ['', '   ', 'none', 'url()', 'url(   )', 'url("")', "url('')", 'url("   ")'];
  for (const value of empties) {
    assert.equal(isEmptyImageSource(value), true, `empty: ${JSON.stringify(value)}`);
    assert.deepEqual(normalizeImageDescriptors([value]), [], `dropped: ${JSON.stringify(value)}`);
    assert.deepEqual(normalizeImageDescriptors(value), [], `single dropped: ${JSON.stringify(value)}`);
  }
  // Unterminated wrappers are dropped too. Trailing shorthand text is NOT
  // malformed for recovery purposes: `url(a.png) no-repeat` keeps its url()
  // layer (covered by the shorthand test above).
  assert.deepEqual(normalizeImageDescriptors(['url("assets/hero.png']), []);

  const descriptors = normalizeImageDescriptors(['url()', 'none', '', 'assets/real.png']);
  assert.deepEqual(descriptors.map((d) => d.src), ['assets/real.png']);
  const { loader, decodeCalls, pipeline } = makeRecordingLoader(descriptors);
  const result = await loader.load();
  assert.equal(result.ok, true);
  assert.deepEqual(decodeCalls, ['assets/real.png']);
  assert.equal(pipeline.textures.length, 1);
  for (const key of ['url()', 'none', '']) {
    assert.equal(Object.prototype.hasOwnProperty.call(loader.resourceMap, key), false, `no broken entry for ${JSON.stringify(key)}`);
  }
  // Element-like handles for empty values settle broken with 0x0, no throw.
  const element = loader.createImageElement({ src: 'url()' });
  await assert.rejects(element.decode(), (err) => err.name === 'EncodingError');
  assert.equal(element.naturalWidth, 0);
  assert.equal(element.complete, true);
});

test('keyed fallback entries actually load: an unusable value over a usable key decodes the key', async () => {
  // Review P2-2: normalize kept the keyed entry (src='hero.png', gradient as
  // alias) but the loader skipped it on its gradient sourceInput — the
  // resource vanished silently. It must decode the key instead.
  const descriptors = normalizeImageDescriptors(new Map([
    ['hero.png', 'linear-gradient(red, blue)'],
    ['card.png', 'url()'],
    ['tile.png', 'assets/tile.png'],
  ]));
  const { loader, decodeCalls, pipeline } = makeRecordingLoader(descriptors, { baseUrl: 'https://example.test/g/' });
  const result = await loader.load();
  assert.equal(result.ok, true);
  assert.deepEqual(decodeCalls, [
    'https://example.test/g/hero.png',
    'https://example.test/g/card.png',
    'https://example.test/g/assets/tile.png',
  ]);
  assert.equal(pipeline.textures.length, 3);
  assert.equal(loader.resourceMap['hero.png'].page, IMAGE_PAGE_BASE);
  assert.equal(loader.resourceMap['card.png'].page, IMAGE_PAGE_BASE + 1);
  assert.equal(loader.resourceMap['tile.png'].page, IMAGE_PAGE_BASE + 2);
  assert.deepEqual(loader.getStats(), { requested: 3, loaded: 3, pages: [IMAGE_PAGE_BASE, IMAGE_PAGE_BASE + 1, IMAGE_PAGE_BASE + 2] });
  assert.deepEqual(loader.getEntries().map((e) => e.src), ['hero.png', 'card.png', 'tile.png']);
});

test('keyed string values that are unusable fall back to a usable key; objects stay strict', () => {
  const fromMap = normalizeImageDescriptors(new Map([
    ['hero.png', 'linear-gradient(red, blue)'],
    ['card.png', 'url()'],
    ['tile.png', 'assets/tile.png'],
  ]));
  assert.deepEqual(fromMap.map((d) => d.src), ['hero.png', 'card.png', 'tile.png']);
  assert.equal(fromMap[0].sourceInput, 'linear-gradient(red, blue)');
  // Both key and value unusable -> the entry is dropped, not thrown.
  assert.deepEqual(normalizeImageDescriptors(new Map([['none', 'url()']])), []);
  assert.deepEqual(normalizeImageDescriptors({ 'linear-gradient(red, blue)': 'radial-gradient(red, blue)' }), []);

  // Descriptor objects keep the strict INVALID_OPTIONS contract.
  assert.throws(
    () => normalizeImageDescriptors([{ src: '' }]),
    (err) => err.code === 'AIR_ASSEMBLY_INVALID_OPTIONS' && /src/.test(err.message),
  );
  assert.throws(
    () => normalizeImageDescriptors([{ src: '   ' }]),
    (err) => err.code === 'AIR_ASSEMBLY_INVALID_OPTIONS',
  );
  // Object descriptors with a url() src publish the unpacked url and keep
  // the wrapper reachable as an alias.
  const [unpacked] = normalizeImageDescriptors([{ src: 'url("assets/a b.png")' }]);
  assert.equal(unpacked.src, 'assets/a b.png');
  assert.deepEqual(unpacked.aliases, ['url("assets/a b.png")']);
});

test('dedup respects decode-hook identity and dimension hints (review P2-3)', async () => {
  const callsA = [];
  const callsB = [];
  const hookA = (input, descriptor) => {
    callsA.push(input);
    // Dimension-less result: normalizeDecoded falls back to the
    // per-descriptor width/height hints (hero.png hints are null here, so
    // inherit a fixed size), which is exactly the path that must not
    // share across differing hints (card.png 10x4 vs ./card.png 20x8).
    return Promise.resolve({
      image: { from: 'A', w: descriptor?.width, h: descriptor?.height },
      width: descriptor?.width ?? 8,
      height: descriptor?.height ?? 6,
    });
  };
  const hookB = (input) => {
    callsB.push(input);
    return Promise.resolve({ image: { from: 'B' }, width: 8, height: 6 });
  }; // hero.png carries no size hints, but hookB returns dims directly
  const pipeline = makeFakeTexturePipeline();
  const loader = createImageResourceLoader({
    platform: {
      decodeImage() {
        throw new Error('platform decoder must not run for hooked descriptors');
      },
    },
    texturePipeline: pipeline,
    baseUrl: 'https://example.test/g/',
    descriptors: normalizeImageDescriptors([
      { src: 'hero.png', decodeImage: hookA },
      { src: './hero.png', decodeImage: hookB },
      { src: 'hero.png', decodeImage: hookA },
      { src: 'card.png', width: 10, height: 4, decodeImage: hookA },
      { src: './card.png', width: 20, height: 8, decodeImage: hookA },
    ]),
  });
  const result = await loader.load();
  assert.equal(result.ok, true);
  assert.deepEqual(callsA, ['https://example.test/g/hero.png', 'https://example.test/g/card.png', 'https://example.test/g/card.png'],
    'distinct hook and differing size hints each decode; the identical-hook duplicate shares');
  assert.deepEqual(callsB, ['https://example.test/g/hero.png'], 'second distinct hook runs (never silently dropped)');
  assert.equal(pipeline.textures.length, 4, 'four decodes upload four textures');
  assert.equal(loader.resourceMap['hero.png'].page, IMAGE_PAGE_BASE, 'first hook wins its key');
  assert.equal(loader.resourceMap['./hero.png'].page, IMAGE_PAGE_BASE + 1, 'second hook gets its own page');
  assert.equal(loader.resourceMap['card.png'].width, 10, 'first size hint wins its key');
  assert.equal(loader.resourceMap['./card.png'].width, 20, 'differing size hint keeps its own dims');
  assert.deepEqual(loader.getStats(), {
    requested: 5,
    loaded: 5,
    pages: [IMAGE_PAGE_BASE, IMAGE_PAGE_BASE + 1, IMAGE_PAGE_BASE + 2, IMAGE_PAGE_BASE + 3],
  });
});

test('standalone createImageElementLike settles gradient/empty src broken without calling a permissive loader', async () => {
  let goodCalls = 0;
  const element = createImageElementLike({
    loadImage(src) {
      goodCalls += 1;
      return Promise.resolve({ image: { src }, width: 2, height: 2 });
    },
    src: 'linear-gradient(red, blue)',
  });
  await assert.rejects(element.decode(), (err) => err.name === 'EncodingError');
  assert.equal(element.complete, true);
  assert.equal(element.naturalWidth, 0);
  assert.equal(element.naturalHeight, 0);
  assert.equal(goodCalls, 0, 'gradient never reaches the injected loader');
  // Bare paths still load through the same permissive loader, and shorthand
  // text loads via its first url() target.
  element.src = 'assets/plain.png';
  await element.decode();
  assert.equal(element.naturalWidth, 2);
  assert.equal(goodCalls, 1);
  element.src = 'url()';
  await assert.rejects(element.decode(), (err) => err.name === 'EncodingError');
  assert.equal(goodCalls, 1, 'empty url() does not reach the loader either');
});

test('loader skips gradient/empty descriptors handed in directly (bypassing normalize)', async () => {
  const pipeline = makeFakeTexturePipeline();
  const decodeCalls = [];
  const loader = createImageResourceLoader({
    platform: {
      decodeImage(input) {
        decodeCalls.push(input);
        return Promise.resolve({ image: { input }, width: 2, height: 2 });
      },
    },
    texturePipeline: pipeline,
    descriptors: [
      { src: 'linear-gradient(red, blue)', sourceInput: null, bytes: null, image: null, width: null, height: null, aliases: [], filter: 'linear', wrap: 'clamp', imageRendering: 'auto', sampling: 'linear', decodeImage: null },
      { src: 'url()', sourceInput: null, bytes: null, image: null, width: null, height: null, aliases: [], filter: 'linear', wrap: 'clamp', imageRendering: 'auto', sampling: 'linear', decodeImage: null },
      { src: 'hero.png', sourceInput: 'hero.png', bytes: null, image: null, width: null, height: null, aliases: [], filter: 'linear', wrap: 'clamp', imageRendering: 'auto', sampling: 'linear', decodeImage: null },
    ],
  });
  const result = await loader.load();
  assert.equal(result.ok, true);
  assert.deepEqual(decodeCalls, ['hero.png'], 'only the fetchable descriptor decodes');
  assert.equal(pipeline.textures.length, 1);
  assert.equal(pipeline.textures[0].page, IMAGE_PAGE_BASE, 'skipped entries consume no page id');
  assert.equal(loader.resourceMap['linear-gradient(red, blue)'], undefined);
  assert.equal(loader.resourceMap['url()'], undefined);
});

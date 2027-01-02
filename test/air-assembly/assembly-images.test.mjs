import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { validateDiagnosticsSnapshot } from '../../src/air-contracts/diagnostics-contract.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import {
  IMAGE_PAGE_BASE,
  createImageResourceLoader,
  normalizeImageDescriptors,
  resolveImageSource,
} from '../../src/air-assembly/image-resources.mjs';
import {
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
  buildTestTtf,
  decodeDrawInstances,
  decodeNewInstances,
  drainFrames,
  colorMatches,
  assertClose,
} from './helpers.mjs';
import { createAir1RuntimeAssembly as createRealAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';

const CORE_V5_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
let coreModuleCache = null;
function kernelCoreBinding() {
  if (coreModuleCache === null) coreModuleCache = new WebAssembly.Module(fs.readFileSync(CORE_V5_URL));
  const instance = new WebAssembly.Instance(coreModuleCache, {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

const DEFAULT_FONT_ASSET_CACHE = new Map();
function collectCodePoints(sources) {
  const seen = new Set();
  for (let cp = 0x20; cp <= 0x7e; cp += 1) seen.add(cp);
  const addString = (value) => {
    if (typeof value !== 'string') return;
    for (const ch of value) {
      const cp = ch.codePointAt(0);
      if (!Number.isInteger(cp) || cp < 0x20 || (cp >= 0xd800 && cp <= 0xdfff)) continue;
      seen.add(cp);
    }
  };
  for (const source of sources) {
    if (Array.isArray(source)) {
      for (const item of source) addString(item);
    } else if (typeof source === 'string') {
      addString(source);
    } else if (source && typeof source === 'object') {
      try {
        addString(JSON.stringify(source));
      } catch {
        // ignore unserializable documents
      }
    }
  }
  return Array.from(seen).sort((a, b) => a - b);
}

function defaultTestFontAssetFor(sources) {
  const codePoints = collectCodePoints(sources);
  if (codePoints.length === 0) return null;
  const key = codePoints.join(',');
  let bytes = DEFAULT_FONT_ASSET_CACHE.get(key);
  if (!bytes) {
    bytes = encodeFontAsset({
      version: 2,
      unitsPerEm: 1000,
      fontSizePx: 1000,
      ascenderUnits: 800,
      descenderUnits: 200,
      lineGapUnits: 0,
      faceIndex: 0,
      fontHash: 0x05ec1735,
      codePoints,
      advancesUnits: codePoints.map(() => 500),
    });
    DEFAULT_FONT_ASSET_CACHE.set(key, bytes);
  }
  return bytes;
}

function collectInlineStyleTexts(html) {
  const out = [];
  const re = /<style[^>]*>([\s\S]*?)<\/style>/gi;
  const source = String(html);
  let match;
  while ((match = re.exec(source)) !== null) out.push(match[1]);
  return out;
}

function shouldInjectDefaultTestFontAsset(options) {
  const hasFontSource = (options.fontAsset !== undefined && options.fontAsset !== null)
    || (options.fontAssets !== undefined && options.fontAssets !== null)
    || (options.fontBytes !== undefined && options.fontBytes !== null)
    || (options.fontFaces !== undefined && options.fontFaces !== null)
    || (options.fontFamilies !== undefined && options.fontFamilies !== null)
    || (options.metricsProvider !== undefined && options.metricsProvider !== null);
  const shaperBytes = options.shaperWasmBytes;
  const hasShaperBytes = shaperBytes !== undefined && shaperBytes !== null
    && (shaperBytes.byteLength === undefined || shaperBytes.byteLength > 0);
  const hasShaperSource = hasShaperBytes
    || (options.shaper !== undefined && options.shaper !== null)
    || (options.shaperExports !== undefined && options.shaperExports !== null);
  return !hasFontSource && hasShaperSource;
}

function createAir1RuntimeAssembly(options = {}) {
  const html = typeof options.html === 'string' ? options.html : '';
  const injected = Array.isArray(options.cssTexts) ? options.cssTexts : [];
  const texts = [...collectInlineStyleTexts(html), ...injected];
  const baked = bakeCssTextsToPrecompiledTable(texts);
  const rest = {};
  for (const key of Object.keys(options)) {
    if (key === 'cssTexts' || key === 'precompiledRules') continue;
    rest[key] = options[key];
  }
  if (rest.unifiedCore === undefined) rest.unifiedCore = kernelCoreBinding();
  if (shouldInjectDefaultTestFontAsset(options)) {
    const asset = defaultTestFontAssetFor([html, texts, options.doc]);
    if (asset) rest.fontAsset = asset;
  }
  return createRealAir1RuntimeAssembly({ ...rest, precompiledRules: baked.bytes });
}

const WASM = readFontShaperWasm();
const TTF = buildTestTtf();

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // ignore cleanup errors in tests that already asserted
  }
}

function expectAssemblyError(fn, code, pattern) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `expected AirAssemblyError ${code}`);
  assert.equal(caught.name, 'AirAssemblyError');
  assert.equal(caught.code, code);
  if (pattern) assert.match(caught.message, pattern);
  return caught;
}

test('normalizeImageDescriptors accepts URL strings, arrays, Maps, keyed objects and aliases', () => {
  const array = normalizeImageDescriptors([
    'hero.png',
    { src: 'a.png', filter: 'nearest', wrap: 'repeat', aliases: ['assets/a.png'] },
    { src: 'inline.png', bytes: new Uint8Array([1, 2, 3]) },
  ]);
  assert.equal(array.length, 3);
  assert.equal(array[0].src, 'hero.png');
  assert.equal(array[0].bytes, null);
  assert.equal(array[0].filter, 'linear');
  assert.equal(array[0].wrap, 'clamp');
  assert.equal(array[1].filter, 'nearest');
  assert.equal(array[1].wrap, 'repeat');
  assert.deepEqual(array[1].aliases, ['assets/a.png']);
  assert.equal(array[2].bytes.byteLength, 3);

  const fromMap = normalizeImageDescriptors(new Map([
    ['m.png', { filter: 'nearest' }],
    ['bytes.png', new Uint8Array([9, 8])],
  ]));
  assert.equal(fromMap.length, 2);
  assert.equal(fromMap[0].src, 'm.png');
  assert.equal(fromMap[0].filter, 'nearest');
  assert.equal(fromMap[1].src, 'bytes.png');
  assert.equal(fromMap[1].bytes.byteLength, 2);

  const fromObject = normalizeImageDescriptors({
    'o.png': { image: { id: 'o' }, width: 4, height: 5, aliases: ['alt.png'] },
    'p.png': new Uint8Array([4, 5, 6]),
  });
  assert.equal(fromObject[0].src, 'o.png');
  assert.deepEqual(fromObject[0].image, { id: 'o' });
  assert.equal(fromObject[0].width, 4);
  assert.deepEqual(fromObject[0].aliases, ['alt.png']);
  assert.equal(fromObject[1].src, 'p.png');
  assert.equal(fromObject[1].bytes.byteLength, 3);

  const single = normalizeImageDescriptors('solo.png');
  assert.equal(single.length, 1);
  assert.equal(single[0].src, 'solo.png');
  assert.deepEqual(normalizeImageDescriptors(undefined), []);
  assert.deepEqual(normalizeImageDescriptors([]), []);
});

test('normalizeImageDescriptors rejects malformed descriptors with INVALID_OPTIONS', () => {
  const check = (images, pattern) => expectAssemblyError(
    () => normalizeImageDescriptors(images),
    AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
    pattern,
  );
  check(42, /options\.images/);
  check([null], /images\[0\]/);
  check([{}], /src/);
  check([{ src: '' }], /src/);
  check([{ src: 'x.png', filter: 'cubic' }], /filter/);
  check([{ src: 'x.png', wrap: 'mirror' }], /wrap/);
  check([{ src: 'x.png', aliases: [7] }], /aliases/);
  check([{ src: 'x.png', image: { id: 'x' } }], /width|height/);
  check([{ src: 'x.png', bytes: new Uint8Array(0) }], /bytes/);
  check([new Uint8Array([1, 2])], /without a src/);
  check(new Map([['', { filter: 'linear' }]]), /Map key/);
  check([{ src: 'x.png', decodeImage: 'no' }], /decodeImage/);
});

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

test('createImageResourceLoader decodes via platform hook, creates texture and publishes entries', async () => {
  const decodeCalls = [];
  const platform = {
    decodeImage(input) {
      decodeCalls.push(input);
      return Promise.resolve({ image: { decodedFrom: input }, width: 40, height: 20 });
    },
  };
  const pipeline = makeFakeTexturePipeline();
  const descriptors = normalizeImageDescriptors([{ src: 'hero.png', aliases: ['assets/hero.png'], filter: 'nearest' }]);
  const loader = createImageResourceLoader({
    platform,
    texturePipeline: pipeline,
    descriptors,
    resourceMap: undefined,
  });
  assert.equal(loader.active, true);
  assert.equal(loader.count, 1);
  const result = await loader.load();
  assert.equal(result.ok, true);
  assert.deepEqual(result.entries, [{ src: 'hero.png', page: IMAGE_PAGE_BASE, width: 40, height: 20 }]);
  assert.deepEqual(decodeCalls, ['hero.png']);
  assert.equal(pipeline.textures.length, 1);
  assert.equal(pipeline.textures[0].page, IMAGE_PAGE_BASE);
  assert.equal(pipeline.textures[0].width, 40);
  assert.equal(pipeline.textures[0].height, 20);
  assert.equal(pipeline.textures[0].filter, 'nearest');
  assert.equal(pipeline.textures[0].wrap, 'clamp');
  assert.deepEqual(pipeline.textures[0].source, { decodedFrom: 'hero.png' });
  const entry = loader.resourceMap['hero.png'];
  assert.equal(entry.page, IMAGE_PAGE_BASE);
  assert.equal(entry.textureRef, IMAGE_PAGE_BASE);
  assert.equal(entry.width, 40);
  assert.equal(entry.height, 20);
  assert.equal(entry.naturalWidth, 40);
  assert.equal(entry.naturalHeight, 20);
  assert.equal(loader.resourceMap['assets/hero.png'], entry, 'alias shares the entry');
  assert.deepEqual(loader.getStats(), { requested: 1, loaded: 1, pages: [IMAGE_PAGE_BASE] });
});

test('createImageResourceLoader merges into Map, plain-object and bySrc user maps with user precedence', async () => {
  const platform = { decodeImage: (input) => Promise.resolve({ image: { input }, width: 8, height: 6 }) };
  const userEntry = { page: 9, textureRef: 9, src: 'hero.png' };

  const userMap = new Map([['hero.png', userEntry], ['keep.png', 7]]);
  const mapLoader = createImageResourceLoader({
    platform,
    texturePipeline: makeFakeTexturePipeline(),
    descriptors: normalizeImageDescriptors(['hero.png', 'new.png']),
    resourceMap: userMap,
  });
  const mapResult = await mapLoader.load();
  assert.equal(mapResult.ok, true);
  assert.ok(mapLoader.resourceMap instanceof Map);
  assert.equal(mapLoader.resourceMap.get('hero.png'), userEntry, 'user Map entry wins');
  assert.equal(mapLoader.resourceMap.get('keep.png'), 7, 'unrelated user entries preserved');
  assert.equal(mapLoader.resourceMap.get('new.png').page, IMAGE_PAGE_BASE + 1);
  assert.equal(userMap.has('new.png'), false, 'user map is not mutated');

  const userObject = { bySrc: { 'hero.png': { page: 3, textureRef: 3 } }, 'keep.png': 5 };
  const objectLoader = createImageResourceLoader({
    platform,
    texturePipeline: makeFakeTexturePipeline(),
    descriptors: normalizeImageDescriptors(['hero.png', 'new.png']),
    resourceMap: userObject,
  });
  await objectLoader.load();
  assert.equal(objectLoader.resourceMap.bySrc['hero.png'].page, 3, 'bySrc entry still resolves');
  assert.equal(Object.prototype.hasOwnProperty.call(objectLoader.resourceMap, 'hero.png'), false, 'no direct override added');
  assert.equal(objectLoader.resourceMap['keep.png'], 5);
  assert.equal(objectLoader.resourceMap['new.png'].page, IMAGE_PAGE_BASE + 1);
  assert.equal(Object.prototype.hasOwnProperty.call(userObject, 'new.png'), false, 'user object not mutated');

  const arrayLoader = createImageResourceLoader({
    platform,
    texturePipeline: makeFakeTexturePipeline(),
    descriptors: normalizeImageDescriptors(['one.png']),
    resourceMap: [{ page: 1 }],
  });
  await arrayLoader.load();
  assert.equal(arrayLoader.resourceMap['0'].page, 1, 'array user map indexes preserved as own keys');
  assert.equal(arrayLoader.resourceMap['one.png'].page, IMAGE_PAGE_BASE);
});

test('createImageResourceLoader fails closed with typed errors on decode and upload failures', async () => {
  let uploadCalls = 0;
  const trackingPipeline = {
    createImageTexture(spec) {
      uploadCalls += 1;
      return makeFakeTexturePipeline().createImageTexture(spec);
    },
  };
  const decodeBoom = new Error('bad png');
  const decodeFailed = createImageResourceLoader({
    platform: { decodeImage: () => Promise.reject(decodeBoom) },
    texturePipeline: trackingPipeline,
    descriptors: normalizeImageDescriptors([{ src: 'bad.png' }]),
  });
  await assert.rejects(decodeFailed.load(), (err) => {
    assert.equal(err.name, 'AirAssemblyError');
    assert.equal(err.code, AIR_ASSEMBLY_ERROR.IMAGE_DECODE_FAILED);
    assert.match(err.message, /bad\.png.*bad png/);
    assert.equal(err.cause, decodeBoom);
    return true;
  });
  assert.equal(uploadCalls, 0, 'no fallback texture uploaded after decode failure');
  assert.equal(Object.prototype.hasOwnProperty.call(decodeFailed.resourceMap, 'bad.png'), false);
  assert.equal(decodeFailed.getStats().loaded, 0);

  const uploadBoom = new Error('budget exceeded');
  const uploadPipeline = {
    createImageTexture() {
      throw uploadBoom;
    },
  };
  const uploadFailed = createImageResourceLoader({
    platform: { decodeImage: () => Promise.resolve({ image: {}, width: 4, height: 4 }) },
    texturePipeline: uploadPipeline,
    descriptors: normalizeImageDescriptors([{ src: 'big.png' }]),
  });
  await assert.rejects(uploadFailed.load(), (err) => {
    assert.equal(err.code, AIR_ASSEMBLY_ERROR.IMAGE_DECODE_FAILED);
    assert.match(err.message, /texture upload failed.*budget exceeded/);
    assert.equal(err.cause, uploadBoom);
    return true;
  });
  assert.equal(Object.prototype.hasOwnProperty.call(uploadFailed.resourceMap, 'big.png'), false);
  assert.equal(uploadFailed.getStats().loaded, 0);

  const invalidDims = createImageResourceLoader({
    platform: { decodeImage: () => Promise.resolve({ image: {}, width: 0, height: 4 }) },
    texturePipeline: trackingPipeline,
    descriptors: normalizeImageDescriptors([{ src: 'zero.png' }]),
  });
  await assert.rejects(invalidDims.load(), (err) => {
    assert.equal(err.code, AIR_ASSEMBLY_ERROR.IMAGE_DECODE_FAILED);
    assert.ok(err.cause instanceof Error);
    assert.match(err.cause.message, /invalid dimensions/);
    return true;
  });
  assert.equal(uploadCalls, 0, 'invalid decode dimensions never reach texture upload');
  assert.equal(Object.prototype.hasOwnProperty.call(invalidDims.resourceMap, 'zero.png'), false);
  assert.equal(invalidDims.getStats().loaded, 0);
});

test('createImageResourceLoader skips decoding for pre-decoded descriptors and honors decode hooks', async () => {
  let platformCalls = 0;
  const loader = createImageResourceLoader({
    platform: { decodeImage: () => { platformCalls += 1; return Promise.resolve({ image: {}, width: 1, height: 1 }); } },
    texturePipeline: makeFakeTexturePipeline(),
    descriptors: normalizeImageDescriptors([{ src: 'pre.png', image: { id: 'pre' }, width: 16, height: 9 }]),
  });
  const result = await loader.load();
  assert.equal(result.ok, true);
  assert.equal(platformCalls, 0);
  assert.equal(loader.getStats().pages[0], IMAGE_PAGE_BASE);

  const calls = [];
  const hooked = createImageResourceLoader({
    platform: { decodeImage: () => { calls.push('platform'); return Promise.resolve({ image: {}, width: 1, height: 1 }); } },
    texturePipeline: makeFakeTexturePipeline(),
    decodeImage: (input) => { calls.push(['override', input]); return Promise.resolve({ image: { from: 'override' }, width: 5, height: 6, data: new Uint8Array(5 * 6 * 4) }); },
    descriptors: normalizeImageDescriptors([
      { src: 'own.png', decodeImage: (input) => { calls.push(['own', input]); return Promise.resolve({ image: { from: 'own' }, width: 3, height: 3 }); } },
      { src: 'override.png' },
    ]),
  });
  const hookedResult = await hooked.load();
  assert.equal(hookedResult.ok, true);
  assert.deepEqual(calls, [['own', 'own.png'], ['override', 'override.png']]);

  const disposedLoader = createImageResourceLoader({
    platform: { decodeImage: () => { calls.push('should-not-run'); return Promise.resolve({ image: {}, width: 1, height: 1 }); } },
    texturePipeline: makeFakeTexturePipeline(),
    descriptors: normalizeImageDescriptors(['late.png']),
  });
  assert.equal(disposedLoader.dispose().disposed, true);
  const lateResult = await disposedLoader.load();
  assert.equal(lateResult.ok, false);
  assert.equal(lateResult.disposed, true);
  assert.equal(calls.includes('should-not-run'), false);
});

test('assembly decodes options.images, binds texture page and renders img through render plan', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: { width: 400, height: 300, dpr: 1 },
    decodeImage: (src) => Promise.resolve({ image: { src, width: 40, height: 20 }, width: 40, height: 20 }),
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    images: [{ src: 'hero.png', aliases: ['assets/hero.png'] }],
    html: '<img src="hero.png" style="display: block; width: 40px; height: 20px">',
  });
  try {
    assert.equal(handle.imageState, 'pending');
    assert.deepEqual(handle.renderFrame(10), { rendered: false, reason: 'images-pending', pending: true });
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.equal(ready.loaded, false, 'font registration flag stays false without fontBytes');
    assert.equal(ready.images.ok, true);
    assert.deepEqual(ready.images.entries, [{ src: 'hero.png', page: IMAGE_PAGE_BASE, width: 40, height: 20 }]);
    assert.equal(handle.imageState, 'ready');
    assert.equal(platform.__state.decodeImageCalls.length, 1);
    assert.equal(platform.__state.decodeImageCalls[0], 'hero.png');
    assert.equal(handle.resourceMap['hero.png'].page, IMAGE_PAGE_BASE);
    assert.equal(handle.resourceMap['assets/hero.png'], handle.resourceMap['hero.png']);
    assert.equal(handle.resourceMap['hero.png'].naturalWidth, 40);
    assert.equal(handle.resourceMap['hero.png'].naturalHeight, 20);
    const stats = handle.getStats();
    assert.equal(stats.textures.imageTextures, 1);
    assert.equal(stats.textures.imageUploads, 1);
    assert.deepEqual(stats.textures.imagePages, [IMAGE_PAGE_BASE]);
    assert.deepEqual(stats.images, {
      state: 'ready',
      requested: 1,
      loaded: 1,
      pages: [IMAGE_PAGE_BASE],
      error: null,
    });
    const handleForPage = handle.textureManager.textures(IMAGE_PAGE_BASE);
    assert.ok(handleForPage, 'page binding resolves to GL texture handle');

    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    assert.equal(result.instanceCount, 1);
    assert.equal(result.drawCalls >= 1, true);
    const [quad] = decodeDrawInstances(gl);
    assert.equal(quad.params[0], RENDER_KIND.TEXTURE_QUAD);
    assert.equal(quad.params[1], IMAGE_PAGE_BASE, 'instance texOrAtlasPage carries the image page id');
    assertClose(assert, quad.posSize[0], 0);
    assertClose(assert, quad.posSize[1], 0);
    assertClose(assert, quad.posSize[2], 40);
    assertClose(assert, quad.posSize[3], 20);
    assert.deepEqual(validateDiagnosticsSnapshot(handle.diagnostics()), { ok: true, errors: [] });
    assert.equal(handle.diagnostics().error, null);
  } finally {
    closeHandle(handle);
  }
});

test('assembly holds pending image frames, buffers dirty delivery and releases frames on ready', async () => {
  const gl = createMockGL2({});
  let resolveDecode;
  const decodePromise = new Promise((resolve) => { resolveDecode = resolve; });
  const platform = createFakePlatform({
    gl,
    viewport: { width: 400, height: 300, dpr: 1 },
    decodeImage: () => decodePromise,
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    images: ['hero.png'],
    html: '<img src="hero.png" style="display:block;width:20px;height:20px"><div class="box" style="width:20px;height:10px;background:#ff0000"></div>',
  });
  try {
    const box = handle.doc.querySelector('.box');
    box.setAttribute('style', 'width:20px;height:10px;background:#0000ff');
    const drainedWhilePending = drainFrames(platform);
    assert.ok(drainedWhilePending.steps >= 1, 'dirty delivery tick ran');
    assert.equal(handle.diagnostics().frameCount, 0, 'no render frame while images are pending');
    assert.equal(gl.state.draws.length, 0);

    resolveDecode({ image: { id: 'hero' }, width: 20, height: 20 });
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    const afterReady = drainFrames(platform);
    assert.ok(afterReady.steps >= 1, 'held frame released after images decoded');
    assert.equal(handle.diagnostics().frameCount, 1);
    const instances = decodeDrawInstances(gl);
    assert.equal(instances.length, 2, 'image plus repainted blue box');
    assert.ok(instances.some((instance) => instance.params[0] === RENDER_KIND.TEXTURE_QUAD && instance.params[1] === IMAGE_PAGE_BASE));
    const blueBox = instances.find((instance) => instance.params[0] === RENDER_KIND.BOX);
    assert.ok(colorMatches(blueBox.color, [0, 0, 1, 1]));
  } finally {
    closeHandle(handle);
  }
});

test('assembly image decode failure fails closed with IMAGE_DECODE_FAILED diagnostics', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: { width: 400, height: 300, dpr: 1 },
    decodeImage: () => Promise.reject(new Error('bad png')),
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    images: [{ src: 'bad.png' }],
    html: '<img src="bad.png" style="width: 10px; height: 10px">',
  });
  try {
    await assert.rejects(handle.ready, (err) => {
      assert.equal(err.name, 'AirAssemblyError');
      assert.equal(err.code, AIR_ASSEMBLY_ERROR.IMAGE_DECODE_FAILED);
      assert.match(err.message, /bad\.png.*bad png/);
      assert.ok(err.cause instanceof Error);
      assert.match(err.cause.message, /bad png/);
      return true;
    });
    assert.notEqual(handle.imageState, 'ready');

    const result = handle.renderFrame(10);
    assert.equal(result.rendered, false);
    assert.equal(platform.__state.decodeImageCalls.length, 1);
    assert.equal(gl.state.draws.length, 0);
    assert.equal(handle.getStats().textures.imageTextures, 0);
    assert.equal(handle.resourceMap['bad.png'], undefined);
    const snapshot = handle.diagnostics();
    assert.deepEqual(validateDiagnosticsSnapshot(snapshot), { ok: true, errors: [] });
    assert.equal(snapshot.frameCount, 0);
    const again = handle.renderFrame(20);
    assert.equal(again.rendered, false);
    assert.equal(gl.state.draws.length, 0);
  } finally {
    closeHandle(handle);
  }
});

test('options.decodeImage override replaces platform.decodeImage', async () => {
  const gl = createMockGL2({});
  const calls = [];
  const platform = createFakePlatform({ gl, viewport: { width: 400, height: 300, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    images: ['custom.png'],
    decodeImage: (input) => {
      calls.push(input);
      return Promise.resolve({ image: { from: 'override' }, width: 12, height: 8 });
    },
    html: '<img src="custom.png" style="width:12px;height:8px">',
  });
  try {
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.deepEqual(calls, ['custom.png']);
    assert.equal(platform.__state.decodeImageCalls.length, 0, 'platform hook bypassed by override');
    assert.equal(handle.resourceMap['custom.png'].width, 12);
    assert.equal(handle.resourceMap['custom.png'].height, 8);
    assert.ok(handle.renderFrame(10).rendered);
  } finally {
    closeHandle(handle);
  }
});

test('descriptor bytes are handed to decodeImage as binary input', async () => {
  const gl = createMockGL2({});
  const seen = [];
  const encoded = new Uint8Array([137, 80, 78, 71, 13, 10]);
  const platform = createFakePlatform({
    gl,
    viewport: { width: 400, height: 300, dpr: 1 },
    decodeImage: (input) => {
      seen.push(input);
      return Promise.resolve({ image: { input }, width: 8, height: 6 });
    },
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    images: [{ src: 'inline.png', bytes: encoded }],
    html: '<img src="inline.png" style="width:8px;height:6px">',
  });
  try {
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0], encoded, 'decoder receives the encoded bytes object');
    assert.equal(handle.resourceMap['inline.png'].naturalWidth, 8);
    assert.equal(handle.getStats().textures.imageTextures, 1);
  } finally {
    closeHandle(handle);
  }
});

test('multiple images map to distinct reserved pages and render with distinct texture bindings', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: { width: 400, height: 300, dpr: 1 },
    decodeImage: (src) => Promise.resolve({
      image: { src },
      width: src === 'a.png' ? 20 : 30,
      height: src === 'a.png' ? 10 : 12,
    }),
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    images: ['a.png', 'b.png'],
    html: '<img src="a.png" style="display:block;width:20px;height:10px"><img src="b.png" style="display:block;width:30px;height:12px">',
  });
  try {
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.deepEqual(ready.images.entries.map((entry) => [entry.src, entry.page]), [
      ['a.png', IMAGE_PAGE_BASE],
      ['b.png', IMAGE_PAGE_BASE + 1],
    ]);
    assert.deepEqual(platform.__state.decodeImageCalls, ['a.png', 'b.png']);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    assert.equal(result.instanceCount, 2);
    const quads = decodeDrawInstances(gl).filter((instance) => instance.params[0] === RENDER_KIND.TEXTURE_QUAD);
    assert.equal(quads.length, 2);
    const first = quads.find((instance) => instance.params[1] === IMAGE_PAGE_BASE);
    const second = quads.find((instance) => instance.params[1] === IMAGE_PAGE_BASE + 1);
    assert.ok(first && second, 'both image pages emitted');
    assertClose(assert, first.posSize[2], 20);
    assertClose(assert, first.posSize[3], 10);
    assertClose(assert, second.posSize[1], 10, 1e-4, 'second block image stacks below first');
    assertClose(assert, second.posSize[2], 30);
    assertClose(assert, second.posSize[3], 12);
    const firstHandle = handle.textureManager.textures(IMAGE_PAGE_BASE);
    const secondHandle = handle.textureManager.textures(IMAGE_PAGE_BASE + 1);
    assert.ok(firstHandle && secondHandle && firstHandle !== secondHandle, 'distinct GL textures per image');
    assert.equal(handle.getStats().textures.imageTextures, 2);
  } finally {
    closeHandle(handle);
  }
});

test('images and glyphs coexist with disjoint glyph and image page ids', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: { width: 400, height: 300, dpr: 1 },
    decodeImage: (src) => Promise.resolve({ image: { src }, width: 24, height: 12 }),
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    fontFamily: 'TestSans',
    fontBytes: TTF,
    images: ['hero.png'],
    html: '<div style="font-family: TestSans; font-size: 20px; color: #fff; width: 200px; height: 30px">A</div><img src="hero.png" style="display:block;width:24px;height:12px">',
  });
  try {
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.equal(platform.__state.loadFontCalls.length, 1);
    assert.equal(platform.__state.decodeImageCalls.length, 1);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    assert.equal(result.drawnGlyphs, 1);
    const stats = handle.getStats();
    assert.equal(stats.textures.glyphPages, 1);
    assert.equal(stats.textures.imageTextures, 1);
    assert.deepEqual(stats.textures.imagePages, [IMAGE_PAGE_BASE]);
    const glyphHandle = handle.textureManager.textures(0);
    const imageHandle = handle.textureManager.textures(IMAGE_PAGE_BASE);
    assert.ok(glyphHandle && imageHandle && glyphHandle !== imageHandle);
    const instances = decodeDrawInstances(gl);
    assert.ok(instances.some((instance) => instance.params[0] === RENDER_KIND.GLYPH));
    assert.ok(instances.some((instance) => instance.params[0] === RENDER_KIND.TEXTURE_QUAD && instance.params[1] === IMAGE_PAGE_BASE));
  } finally {
    closeHandle(handle);
  }
});

test('assembly image loading fails closed when fontBytes loadFont also rejects before release', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: { width: 400, height: 300, dpr: 1 },
    loadFont: () => Promise.reject(new Error('no font host')),
    decodeImage: () => Promise.resolve({ image: { id: 'ok' }, width: 10, height: 10 }),
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    fontFamily: 'TestSans',
    fontBytes: TTF,
    images: ['ok.png'],
    html: '<div style="font-size: 20px">A</div>',
  });
  try {
    await assert.rejects(handle.ready, (err) => {
      assert.equal(err, handle.fontError);
      assert.equal(err.code, AIR_ASSEMBLY_ERROR.FONT_LOAD_FAILED);
      assert.equal(err.cause.message, 'no font host');
      return true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(handle.fontState, 'failed');
    assert.equal(handle.imageState, 'ready', 'image decode completed independently');
    assert.equal(handle.getStats().textures.imageTextures, 1);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, false);
    assert.equal(result.code, AIR_ASSEMBLY_ERROR.FONT_LOAD_FAILED);
    assert.equal(gl.state.draws.length, 0);
  } finally {
    closeHandle(handle);
  }
});

test('legacy assembly without images keeps resourceMap and image state untouched', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport: { width: 400, height: 300, dpr: 1 } });
  const userMap = { 'custom.png': { page: 4, textureRef: 4 } };
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: '<div style="width:10px;height:10px;background:#f00"></div>',
    resourceMap: userMap,
  });
  try {
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.equal('images' in ready, false, 'no images summary when options.images absent');
    assert.equal(handle.resourceMap, userMap, 'user resourceMap passed through by identity');
    assert.equal(handle.imageState, 'none');
    assert.equal(handle.imageError, null);
    assert.equal(platform.__state.decodeImageCalls.length, 0);
    const stats = handle.getStats();
    assert.deepEqual(stats.images, { state: 'none', requested: 0, loaded: 0, pages: [], error: null });
    assert.equal(stats.textures.imageTextures, 0);
    assert.equal(stats.textures.imageUploads, 0);
    assert.equal(handle.renderFrame(10).rendered, true);
  } finally {
    closeHandle(handle);
  }

  const noMapPlatform = createFakePlatform({ gl: createMockGL2({}), viewport: { width: 400, height: 300, dpr: 1 } });
  const noMapHandle = createAir1RuntimeAssembly({
    platform: noMapPlatform,
    shaperWasmBytes: WASM,
    html: '<div></div>',
  });
  try {
    assert.equal(noMapHandle.resourceMap, undefined);
    await noMapHandle.ready;
  } finally {
    closeHandle(noMapHandle);
  }
});

test('assembly merges images into a user resourceMap without overriding user entries', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: { width: 400, height: 300, dpr: 1 },
    decodeImage: (src) => Promise.resolve({ image: { src }, width: 10, height: 10 }),
  });
  const userMap = { 'hero.png': { page: 7, textureRef: 7, src: 'hero.png' }, 'keep.png': 3 };
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    images: ['hero.png', 'extra.png'],
    resourceMap: userMap,
    html: '<img src="extra.png" style="width:10px;height:10px">',
  });
  try {
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.equal(handle.resourceMap['hero.png'].page, 7, 'user entry wins for overlapping src');
    assert.equal(handle.resourceMap['keep.png'], 3);
    assert.equal(handle.resourceMap['extra.png'].page, IMAGE_PAGE_BASE + 1);
    assert.notEqual(handle.resourceMap, userMap, 'merged container is separate from the user object');
    assert.equal(Object.prototype.hasOwnProperty.call(userMap, 'extra.png'), false);
    assert.equal(handle.renderFrame(10).rendered, true);
  } finally {
    closeHandle(handle);
  }
});

test('dispose releases image textures and ignores late decode completion', async () => {
  const gl = createMockGL2({});
  let resolveDecode;
  const platform = createFakePlatform({
    gl,
    viewport: { width: 400, height: 300, dpr: 1 },
    decodeImage: () => new Promise((resolve) => { resolveDecode = resolve; }),
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    images: ['late.png'],
    html: '<div></div>',
  });
  handle.dispose();
  resolveDecode({ image: { id: 'late' }, width: 6, height: 6 });
  const ready = await handle.ready;
  assert.equal(ready.ok, false);
  assert.equal(ready.disposed, true);
  assert.equal(handle.textureManager.getStats().imageTextures, 0, 'no texture created after dispose');

  const gl2 = createMockGL2({});
  const platform2 = createFakePlatform({
    gl: gl2,
    viewport: { width: 400, height: 300, dpr: 1 },
    decodeImage: () => Promise.resolve({ image: { id: 'ready' }, width: 8, height: 8 }),
  });
  const disposedReady = createAir1RuntimeAssembly({
    platform: platform2,
    shaperWasmBytes: WASM,
    images: ['ready.png'],
    html: '<div></div>',
  });
  await disposedReady.ready;
  assert.equal(disposedReady.textureManager.getStats().imageTextures, 1);
  const managerStatsBefore = disposedReady.textureManager.manager.getStats();
  assert.equal(managerStatsBefore.textures, 1);
  disposedReady.dispose();
  assert.equal(disposedReady.textureManager.getStats().imageTextures, 0);
  assert.equal(disposedReady.textureManager.manager.getStats().textures, 0);
});

test('createImageTexture validates page collisions and dimensions, and is idempotent per page', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: { width: 400, height: 300, dpr: 1 },
    decodeImage: (src) => Promise.resolve({ image: { src }, width: 8, height: 8 }),
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    fontFamily: 'TestSans',
    fontBytes: TTF,
    images: ['hero.png'],
    html: '<div style="font-family: TestSans; font-size: 20px; color:#fff">A</div>',
  });
  try {
    await handle.ready;
    handle.renderFrame(10);
    assert.equal(handle.getStats().textures.glyphPages, 1, 'glyph page 0 exists');
    expectAssemblyError(
      () => handle.textureManager.createImageTexture({ page: 0, width: 4, height: 4, source: { id: 'x' } }),
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      /collides with a glyph atlas page/,
    );
    expectAssemblyError(
      () => handle.textureManager.createImageTexture({ page: -1, width: 4, height: 4, source: {} }),
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      /non-negative integer/,
    );
    expectAssemblyError(
      () => handle.textureManager.createImageTexture({ page: IMAGE_PAGE_BASE + 10, width: 0, height: 4, source: {} }),
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      /dimensions/,
    );
    expectAssemblyError(
      () => handle.textureManager.createImageTexture({ page: IMAGE_PAGE_BASE + 10, width: 4, height: 4 }),
      AIR_ASSEMBLY_ERROR.INVALID_OPTIONS,
      /source|data/,
    );
    const page = IMAGE_PAGE_BASE + 20;
    const first = handle.textureManager.createImageTexture({ page, width: 4, height: 4, source: { id: 'y' }, src: 'y.png' });
    const second = handle.textureManager.createImageTexture({ page, width: 4, height: 4, source: { id: 'y' } });
    assert.equal(second, first, 'same page returns existing image texture entry');
    assert.equal(first.page, page);
    assert.equal(handle.textureManager.getStats().imageTextures, 2);
  } finally {
    closeHandle(handle);
  }
});

test('normalizeImageDescriptors keeps keyed string values as sourceInput while the key stays src', () => {
  const fromMap = normalizeImageDescriptors(new Map([
    ['hero.png', 'https://cdn.example/hero.png'],
    ['local.png', 'assets/local.png'],
  ]));
  assert.equal(fromMap.length, 2);
  assert.equal(fromMap[0].src, 'hero.png');
  assert.equal(fromMap[0].sourceInput, 'https://cdn.example/hero.png');
  assert.deepEqual(fromMap[0].aliases, ['https://cdn.example/hero.png']);
  assert.equal(fromMap[1].src, 'local.png');
  assert.equal(fromMap[1].sourceInput, 'assets/local.png');
  assert.deepEqual(fromMap[1].aliases, ['assets/local.png']);

  const fromObject = normalizeImageDescriptors({ 'obj.png': 'assets/obj.png' });
  assert.equal(fromObject[0].src, 'obj.png');
  assert.equal(fromObject[0].sourceInput, 'assets/obj.png');

  const array = normalizeImageDescriptors(['solo.png', { src: 'desc.png' }, { src: 'raw.png', bytes: new Uint8Array([1, 2]) }]);
  assert.equal(array[0].src, 'solo.png');
  assert.equal(array[0].sourceInput, 'solo.png');
  assert.equal(array[1].sourceInput, null);
  assert.equal(array[2].sourceInput, null);
  assert.equal(array[2].bytes.byteLength, 2);
});

test('resolveImageSource resolves relative sources against an absolute base and keeps absolute/data links', () => {
  const base = 'https://example.test/games/demo/';
  assert.equal(resolveImageSource('assets/hero.png', base), 'https://example.test/games/demo/assets/hero.png');
  assert.equal(resolveImageSource('/root.png', base), 'https://example.test/root.png');
  assert.equal(resolveImageSource('https://cdn.test/abs.png', base), 'https://cdn.test/abs.png');
  assert.equal(resolveImageSource('data:image/png;base64,AAAA', base), 'data:image/png;base64,AAAA');
  assert.equal(resolveImageSource('//cdn.test/proto.png', base), 'https://cdn.test/proto.png');
  assert.equal(resolveImageSource('  hero.png  ', base), 'https://example.test/games/demo/hero.png');
  assert.equal(resolveImageSource('hero.png', ''), 'hero.png');
  assert.equal(resolveImageSource('hero.png', null), 'hero.png');
  assert.equal(resolveImageSource('hero.png', 'relative/base/'), 'hero.png');
  assert.equal(resolveImageSource(123, base), 123);
});

test('createImageResourceLoader never falls back to env.decodeImage when platform decode is missing or rejects', async () => {
  const calls = [];
  const env = {
    decodeImage(input) {
      calls.push(input);
      return Promise.resolve({ image: { fromEnv: input }, width: 7, height: 3 });
    },
  };
  let missingUploads = 0;
  const missingPlatform = createImageResourceLoader({
    platform: {},
    texturePipeline: {
      createImageTexture(spec) {
        missingUploads += 1;
        return makeFakeTexturePipeline().createImageTexture(spec);
      },
    },
    descriptors: normalizeImageDescriptors(['env-only.png']),
    env,
  });
  await assert.rejects(missingPlatform.load(), (err) => {
    assert.equal(err.name, 'AirAssemblyError');
    assert.equal(err.code, AIR_ASSEMBLY_ERROR.IMAGE_DECODE_FAILED);
    assert.match(err.message, /platform\.decodeImage is not available for env-only\.png/);
    return true;
  });
  assert.deepEqual(calls, [], 'env.decodeImage is never called when platform decoder is missing');
  assert.equal(missingUploads, 0);

  const rejectedCalls = [];
  const platformBoom = new Error('platform decode refused');
  const rejectingPlatform = createImageResourceLoader({
    platform: { decodeImage: () => Promise.reject(platformBoom) },
    texturePipeline: makeFakeTexturePipeline(),
    descriptors: normalizeImageDescriptors(['fallback.png']),
    env: {
      decodeImage(input) {
        rejectedCalls.push(input);
        return Promise.resolve({ image: { fallback: input }, width: 5, height: 4 });
      },
    },
  });
  await assert.rejects(rejectingPlatform.load(), (err) => {
    assert.equal(err.code, AIR_ASSEMBLY_ERROR.IMAGE_DECODE_FAILED);
    assert.equal(err.cause, platformBoom);
    return true;
  });
  assert.deepEqual(rejectedCalls, [], 'env.decodeImage is never called when platform decode rejects');

  const bothFailed = createImageResourceLoader({
    platform: { decodeImage: () => Promise.reject(new Error('platform failure')) },
    texturePipeline: makeFakeTexturePipeline(),
    descriptors: normalizeImageDescriptors(['both.png']),
    env: { decodeImage: () => Promise.reject(new Error('env failure')) },
  });
  await assert.rejects(bothFailed.load(), (err) => {
    assert.equal(err.code, AIR_ASSEMBLY_ERROR.IMAGE_DECODE_FAILED);
    assert.match(err.message, /platform failure/);
    assert.ok(err.cause instanceof Error);
    assert.equal(err.cause.message, 'platform failure');
    assert.equal(/env failure/.test(err.message), false);
    return true;
  });

  let envNotCalled = 0;
  const overrideBoom = new Error('override rejected');
  const overrideFailed = createImageResourceLoader({
    platform: { decodeImage: () => Promise.resolve({ image: {}, width: 1, height: 1 }) },
    texturePipeline: makeFakeTexturePipeline(),
    descriptors: normalizeImageDescriptors(['override.png']),
    decodeImage: () => Promise.reject(overrideBoom),
    env: { decodeImage: () => { envNotCalled += 1; return Promise.resolve({ image: {}, width: 1, height: 1 }); } },
  });
  await assert.rejects(overrideFailed.load(), (err) => {
    assert.equal(err.code, AIR_ASSEMBLY_ERROR.IMAGE_DECODE_FAILED);
    assert.equal(err.cause, overrideBoom);
    assert.match(err.message, /override rejected/);
    return true;
  });
  assert.equal(envNotCalled, 0, 'explicit decodeImage override failure is not masked by env fallback');
});

test('assembly rejects handle.ready when platform.decodeImage rejects and env.decodeImage is never used as fallback', async () => {
  const gl = createMockGL2({});
  let envCalls = 0;
  const envInputs = [];
  const platformBoom = new Error('platform decode refused');
  const platform = createFakePlatform({
    gl,
    viewport: { width: 400, height: 300, dpr: 1 },
    decodeImage: () => Promise.reject(platformBoom),
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    env: {
      decodeImage(input) {
        envCalls += 1;
        envInputs.push(input);
        return Promise.resolve({ image: { fromEnv: input }, width: 12, height: 8 });
      },
    },
    images: ['env.png'],
    html: '<img src="env.png" style="display:block;width:12px;height:8px">',
  });
  try {
    await assert.rejects(handle.ready, (err) => {
      assert.equal(err.name, 'AirAssemblyError');
      assert.equal(err.code, AIR_ASSEMBLY_ERROR.IMAGE_DECODE_FAILED);
      assert.equal(err.cause, platformBoom);
      return true;
    });
    assert.equal(envCalls, 0);
    assert.deepEqual(envInputs, []);
    assert.equal(platform.__state.decodeImageCalls.length, 1, 'platform decoder tried once without fallback');
    assert.equal(handle.resourceMap['env.png'], undefined);
    assert.notEqual(handle.imageState, 'ready');
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, false);
    assert.equal(gl.state.draws.length, 0);
    assert.equal(handle.getStats().textures.imageTextures, 0);
  } finally {
    closeHandle(handle);
  }
});

test('assembly prefers a working platform.decodeImage over env.decodeImage', async () => {
  const gl = createMockGL2({});
  let envCalls = 0;
  const platform = createFakePlatform({
    gl,
    viewport: { width: 400, height: 300, dpr: 1 },
    decodeImage: (src) => Promise.resolve({ image: { src }, width: 9, height: 6 }),
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    env: { decodeImage: () => { envCalls += 1; return Promise.resolve({ image: {}, width: 1, height: 1 }); } },
    images: ['primary.png'],
    html: '<div></div>',
  });
  try {
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.equal(envCalls, 0);
    assert.equal(platform.__state.decodeImageCalls.length, 1);
    assert.equal(handle.resourceMap['primary.png'].width, 9);
  } finally {
    closeHandle(handle);
  }
});

test('assembly resolves relative image sources against options.baseUrl while keeping declared keys', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: { width: 400, height: 300, dpr: 1 },
    decodeImage: (src) => Promise.resolve({ image: { src }, width: 10, height: 6 }),
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    baseUrl: 'https://example.test/games/demo/',
    images: [
      'assets/hero.png',
      { src: 'img/icon.png' },
      'https://cdn.test/abs.png',
      '/root.png',
    ],
    html: '<img src="assets/hero.png" style="display:block;width:10px;height:6px">',
  });
  try {
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.deepEqual(platform.__state.decodeImageCalls, [
      'https://example.test/games/demo/assets/hero.png',
      'https://example.test/games/demo/img/icon.png',
      'https://cdn.test/abs.png',
      'https://example.test/root.png',
    ]);
    assert.equal(handle.resourceMap['assets/hero.png'].page, IMAGE_PAGE_BASE);
    assert.equal(handle.resourceMap['img/icon.png'].page, IMAGE_PAGE_BASE + 1);
    assert.equal(handle.resourceMap['https://cdn.test/abs.png'].page, IMAGE_PAGE_BASE + 2);
    assert.equal(handle.resourceMap['/root.png'].page, IMAGE_PAGE_BASE + 3);
    assert.equal(handle.resourceMap['assets/hero.png'].naturalWidth, 10);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    const quads = decodeDrawInstances(gl).filter((instance) => instance.params[0] === RENDER_KIND.TEXTURE_QUAD);
    assert.equal(quads.length, 1);
    assert.equal(quads[0].params[1], IMAGE_PAGE_BASE);
  } finally {
    closeHandle(handle);
  }
});

test('assembly decodes Map string values from the value source, not the key', async () => {
  const gl = createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: { width: 400, height: 300, dpr: 1 },
    decodeImage: (src) => Promise.resolve({ image: { src }, width: 14, height: 9 }),
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    images: new Map([
      ['hero.png', 'https://cdn.example/hero.png'],
      ['local.png', 'assets/local.png'],
    ]),
    baseUrl: 'https://example.test/game/',
    html: '<img src="hero.png" style="display:block;width:14px;height:9px">',
  });
  try {
    const ready = await handle.ready;
    assert.equal(ready.ok, true);
    assert.deepEqual(platform.__state.decodeImageCalls, [
      'https://cdn.example/hero.png',
      'https://example.test/game/assets/local.png',
    ]);
    assert.equal(handle.resourceMap['hero.png'].page, IMAGE_PAGE_BASE);
    assert.equal(handle.resourceMap['hero.png'].width, 14);
    assert.equal(handle.resourceMap['https://cdn.example/hero.png'], handle.resourceMap['hero.png'], 'string value stays an alias');
    assert.equal(handle.resourceMap['local.png'].page, IMAGE_PAGE_BASE + 1);
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    const quads = decodeDrawInstances(gl).filter((instance) => instance.params[0] === RENDER_KIND.TEXTURE_QUAD);
    assert.equal(quads.length, 1);
    assert.equal(quads[0].params[1], IMAGE_PAGE_BASE);
  } finally {
    closeHandle(handle);
  }
});

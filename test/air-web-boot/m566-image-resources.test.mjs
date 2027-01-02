import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  createDocumentImageLoader,
  createSvgImageDecoder,
  decodeDataUrl,
  resolveDocumentImageUrl,
  seedBootResourceMap,
} from '../../src/air-web-boot/images.mjs';
import { IMAGE_PAGE_BASE } from '../../src/air-assembly/image-resources.mjs';
import {
  readLayoutWasm,
  createFakeEnv,
  createMockGL2,
  createRecordingEvaluator,
  createStubAssemblyFactory,
  readFontShaperWasm,
  utf8Bytes,
} from './helpers.mjs';
import { createAirGameBoot, readCoreWasm } from './helpers.mjs';

const WASM = readFontShaperWasm();
const LAYOUT_WASM = readLayoutWasm();
const BASE = 'https://games.test/game/index.html';
const CORE_V5_BYTES = new Uint8Array(readFileSync(fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
)));
const CORE_V5_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_V5_BYTES), {});
const INLINE_CORE_ADAPTER = createInlineCoreAdapter({
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
});
const ORIGINAL_INLINE_PROVIDER = getInlineCoreAdapterProvider();

test.before(() => {
  setInlineCoreAdapterProvider(() => INLINE_CORE_ADAPTER);
});

test.after(() => {
  setInlineCoreAdapterProvider(ORIGINAL_INLINE_PROVIDER);
});

function extractStyleTexts(html) {
  const out = [];
  const re = /<style[^>]*>([\s\S]*?)<\/style>/gi;
  let match;
  while ((match = re.exec(String(html || ''))) !== null) out.push(match[1]);
  return out;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flushAsync(turns = 10) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function bytesResponse(bytes, status = 200) {
  const view = bytes instanceof Uint8Array ? bytes : utf8Bytes(String(bytes));
  const copy = view.slice();
  return {
    ok: status < 400,
    status,
    arrayBuffer: () => Promise.resolve(copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength)),
  };
}

function resourceEntry(map, key) {
  if (map instanceof Map) return map.get(key);
  return map && typeof map === 'object' ? map[key] : undefined;
}

function createStubBoot(options = {}) {
  const envBundle = options.envBundle || createFakeEnv();
  const env = envBundle.env;
  if (typeof options.fetch === 'function') env.fetch = options.fetch;
  if (typeof options.decodeImage === 'function') env.decodeImage = options.decodeImage;
  if (typeof options.createImageBitmap === 'function') env.createImageBitmap = options.createImageBitmap;
  if (options.Blob !== undefined) env.Blob = options.Blob;
  const stub = options.stubAssembly || createStubAssemblyFactory(options.assemblyOptions || {});
  const boot = createAirGameBoot({
    env,
    host: options.host,
    baseUrl: options.baseUrl === undefined ? BASE : options.baseUrl,
    shaperWasmBytes: options.shaperWasmBytes,
    options: {
      html: options.html,
      mode: options.mode,
      evaluator: options.evaluator || createRecordingEvaluator().evaluate,
      coreWasm: readCoreWasm(),
      ...(options.bootOptions || {}),
      deps: { createAssembly: stub, ...(options.deps || {}) },
    },
  });
  return { boot, envBundle, stub, env };
}

function createRealBoot(options = {}) {
  const gl = options.gl || createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const env = envBundle.env;
  if (typeof options.fetch === 'function') env.fetch = options.fetch;
  if (typeof options.decodeImage === 'function') env.decodeImage = options.decodeImage;
  if (typeof options.createImageBitmap === 'function') env.createImageBitmap = options.createImageBitmap;
  if (options.Blob !== undefined) env.Blob = options.Blob;
  const boot = createAirGameBoot({
    env,
    baseUrl: options.baseUrl === undefined ? BASE : options.baseUrl,
    shaperWasmBytes: WASM,
    options: {
      html: options.html,
      mode: options.mode,
      precompiledRules: bakeCssTextsToPrecompiledTable(extractStyleTexts(options.html)).bytes,
      keyframes: bakeCssTextsToPrecompiledTable(extractStyleTexts(options.html)).keyframes,
      coreWasm: readCoreWasm(),
      evaluator: options.evaluator || createRecordingEvaluator().evaluate,
      ...(options.bootOptions || {}),
    },
  });
  return { boot, envBundle, gl, env };
}

// ---------------------------------------------------------------------------
// Pure helpers: URL resolution, data URLs, loader, resource map seeding
// ---------------------------------------------------------------------------

test('images: resolveDocumentImageUrl resolves relative srcs against the base and keeps data/absolute URLs', () => {
  assert.equal(resolveDocumentImageUrl('hero.png', BASE), 'https://games.test/game/hero.png');
  assert.equal(resolveDocumentImageUrl('./a/b.png', BASE), 'https://games.test/game/a/b.png');
  assert.equal(resolveDocumentImageUrl('/root.png', BASE), 'https://games.test/root.png');
  assert.equal(resolveDocumentImageUrl('https://cdn.test/x.png', BASE), 'https://cdn.test/x.png');
  assert.equal(resolveDocumentImageUrl('data:image/png;base64,AAAA', BASE), 'data:image/png;base64,AAAA');
  assert.equal(resolveDocumentImageUrl('  hero.png  ', BASE), 'https://games.test/game/hero.png');
  assert.equal(resolveDocumentImageUrl('hero.png', ''), 'hero.png');
  assert.equal(resolveDocumentImageUrl('', BASE), '');
  assert.equal(resolveDocumentImageUrl(null, BASE), '');
});

test('images: decodeDataUrl decodes percent-encoded SVG and base64 payloads without host decoders', () => {
  const markup = '<svg viewBox="0 0 1 1"><path d="M0 0"/></svg>';
  const encoded = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
  const svg = decodeDataUrl(encoded);
  assert.ok(svg);
  assert.equal(svg.mime, 'image/svg+xml');
  assert.equal(Buffer.from(svg.bytes).toString('utf8'), markup);
  assert.equal(svg.base64, false);

  const png = decodeDataUrl('data:image/png;base64,iVBORw0KGgo=');
  assert.ok(png);
  assert.equal(png.mime, 'image/png');
  assert.equal(png.base64, true);
  assert.deepEqual([...png.bytes], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  assert.equal(decodeDataUrl('data:,abc').mime, 'text/plain');
  assert.equal(decodeDataUrl('data:image/png;base64,***'), null);
  assert.equal(decodeDataUrl('https://games.test/x.png'), null);
  assert.equal(decodeDataUrl('data:image/png;base64'), null);
  assert.equal(decodeDataUrl(null), null);
});

test('images: createDocumentImageLoader fetches base-resolved bytes via env.fetch and decodes via platform.decodeImage', async () => {
  const fetched = [];
  const decoded = [];
  const loader = createDocumentImageLoader({
    env: {
      fetch(url) {
        fetched.push(url);
        return Promise.resolve(bytesResponse(new Uint8Array([1, 2, 3, 4])));
      },
    },
    platform: {
      async decodeImage(input) {
        decoded.push(input);
        return { image: { id: 'decoded' }, width: 8, height: 6 };
      },
    },
    baseUrl: BASE,
  });
  const result = await loader.load('hero.png', {});
  assert.deepEqual(fetched, ['https://games.test/game/hero.png']);
  assert.equal(decoded.length, 1);
  assert.ok(decoded[0] instanceof Uint8Array);
  assert.deepEqual([...decoded[0]], [1, 2, 3, 4]);
  assert.equal(result.image.id, 'decoded');
  assert.equal(result.width, 8);
  assert.equal(result.height, 6);
  assert.deepEqual(
    { loadCalls: loader.getStats().loadCalls, decoded: loader.getStats().decoded, failed: loader.getStats().failed, fetchCalls: loader.getStats().fetchCalls, pending: loader.getPending() },
    { loadCalls: 1, decoded: 1, failed: 0, fetchCalls: 1, pending: 0 },
  );
});

test('images: createDocumentImageLoader reads data URLs inline and falls back to env.createImageBitmap with a Blob', async () => {
  let fetchCalls = 0;
  const blobs = [];
  class FakeBlob {
    constructor(parts, opts) {
      this.parts = parts;
      this.type = opts && opts.type;
    }
  }
  const loader = createDocumentImageLoader({
    env: {
      fetch() { fetchCalls += 1; return Promise.reject(new Error('fetch should not run')); },
      Blob: FakeBlob,
      async createImageBitmap(input) {
        blobs.push(input);
        return { width: 12, height: 10 };
      },
    },
    baseUrl: BASE,
  });
  const result = await loader.load('data:image/png;base64,AAAA', {});
  assert.equal(fetchCalls, 0);
  assert.equal(blobs.length, 1);
  assert.ok(blobs[0] instanceof FakeBlob);
  assert.equal(blobs[0].type, 'image/png');
  assert.deepEqual([...blobs[0].parts[0]], [0, 0, 0]);
  assert.equal(result.width, 12);
  assert.equal(result.height, 10);
  assert.equal(loader.getStats().dataUrlCalls, 1);
  assert.equal(loader.getStats().decodeCalls, 1);
});

test('images: createDocumentImageLoader rejects on HTTP error, empty bytes, invalid decode and counts failures', async () => {
  const notFound = createDocumentImageLoader({
    env: { fetch: () => Promise.resolve(bytesResponse(new Uint8Array([1]), 404)) },
    platform: { decodeImage: () => ({ image: {}, width: 1, height: 1 }) },
    baseUrl: BASE,
  });
  await assert.rejects(() => notFound.load('missing.png', {}), (err) => err.code === 'AIR_WEB_BOOT_IMAGE_FETCH_FAILED' && /404/.test(err.cause.message));
  assert.equal(notFound.getStats().failed, 1);
  assert.equal(notFound.getPending(), 0);

  const empty = createDocumentImageLoader({
    env: { fetch: () => Promise.resolve(bytesResponse(new Uint8Array(0))) },
    platform: { decodeImage: () => ({ image: {}, width: 1, height: 1 }) },
    baseUrl: BASE,
  });
  await assert.rejects(() => empty.load('empty.png', {}), (err) => err.code === 'AIR_WEB_BOOT_IMAGE_FETCH_FAILED' && /empty bytes/.test(err.message));

  const badDecode = createDocumentImageLoader({
    env: { fetch: () => Promise.resolve(bytesResponse(new Uint8Array([9, 9]))) },
    platform: { decodeImage: () => ({ image: null, width: 0, height: 0 }) },
    baseUrl: BASE,
  });
  await assert.rejects(() => badDecode.load('bad.png', {}), /document image decode failed/);
  assert.equal(badDecode.getStats().failed, 1);
});

test('images: createDocumentImageLoader without fetch hands the resolved URL to the decoder', async () => {
  const seen = [];
  const loader = createDocumentImageLoader({
    env: {},
    platform: {
      decodeImage(url) {
        seen.push(url);
        return Promise.resolve({ image: { url }, width: 3, height: 4 });
      },
    },
    baseUrl: BASE,
  });
  const result = await loader.load('assets/x.png', {});
  assert.deepEqual(seen, ['https://games.test/game/assets/x.png']);
  assert.equal(result.width, 3);
  assert.equal(result.height, 4);
});

test('images: createSvgImageDecoder picks single canonical decoder (platform > createImageBitmap > env) and never falls back on failure', async () => {
  const bitmapInputs = [];
  const bitmapDecoder = createSvgImageDecoder({
    env: {
      Blob: class FakeBlob { constructor(parts, opts) { this.parts = parts; this.type = opts.type; } },
      async createImageBitmap(input) {
        bitmapInputs.push(input);
        return { width: 48, height: 36 };
      },
    },
  });
  const dataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent('<svg viewBox="0 0 24 24"></svg>')}`;
  const first = await bitmapDecoder(dataUrl, { width: 24, height: 24, dpr: 1 });
  assert.equal(bitmapInputs.length, 1);
  assert.equal(bitmapInputs[0].type, 'image/svg+xml');
  assert.equal(first.width, 48);
  assert.equal(first.height, 36);
  assert.equal(bitmapDecoder.getStats().createImageBitmap, 1);

  const platformInputs = [];
  const platformDecoder = createSvgImageDecoder({
    env: {},
    platform: {
      decodeImage(input) {
        platformInputs.push(input);
        return Promise.resolve({ image: { id: 'svg' }, width: 24, height: 24 });
      },
    },
  });
  const second = await platformDecoder(dataUrl, { width: 24, height: 24, dpr: 1 });
  assert.ok(platformInputs[0] instanceof Uint8Array);
  assert.equal(second.image.id, 'svg');
  assert.equal(platformDecoder.getStats().platform, 1);

  const envResult = await createSvgImageDecoder({
    env: { decodeImage: () => { throw new Error('boom'); } },
  })(dataUrl, { width: 24, height: 24, dpr: 1 }).then(() => null, (err) => err);
  assert.ok(envResult instanceof Error);
  assert.match(envResult.message, /svg image decode failed/);
});

test('images: seedBootResourceMap snapshots Map, array-like and plain-object maps without adopting them', () => {
  const userMap = new Map([['a.png', { page: 1 }], ['b.png', { page: 2 }]]);
  const seeded = seedBootResourceMap(userMap);
  assert.ok(seeded instanceof Map);
  assert.equal(seeded.get('a.png').page, 1);
  seeded.set('c.png', { page: 3 });
  userMap.set('d.png', { page: 4 });
  assert.equal(userMap.has('c.png'), false, 'caller Map is not mutated');
  assert.equal(seeded.has('d.png'), false, 'seeded snapshot is independent');

  const fromArray = seedBootResourceMap([{ page: 9 }]);
  assert.equal(fromArray.get('0').page, 9);

  const fromObject = seedBootResourceMap({ 'x.png': { page: 5 } });
  assert.equal(fromObject.get('x.png').page, 5);
  assert.equal(seedBootResourceMap(undefined).size, 0);
});

// ---------------------------------------------------------------------------
// Boot wiring: real VirtualDocument image loader + resourceMap
// ---------------------------------------------------------------------------

test('boot: real air-vnode doc image loader loads initial img src and exposes decoded resource in resourceMap', async () => {
  const fetchUrls = [];
  const decodeInputs = [];
  const html = '<html><body><img id="pic" src="hero.png" width="20" height="10"></body></html>';
  const { boot, stub } = createStubBoot({
    html,
    fetch(url) {
      fetchUrls.push(url);
      return Promise.resolve(bytesResponse(new Uint8Array([137, 80, 78, 71])));
    },
    decodeImage(input) {
      decodeInputs.push(input);
      return Promise.resolve({ image: { tag: 'decoded', bytes: input }, width: 32, height: 16 });
    },
  });
  try {
    await boot.init();
    assert.equal(boot.doc._imageLoader, boot.docImageLoader, 'doc.setImageLoader was wired');
    assert.equal(fetchUrls.length, 1);
    assert.equal(fetchUrls[0], 'https://games.test/game/hero.png');
    await flushAsync();
    const img = boot.doc.getElementById('pic');
    assert.equal(img.complete, true, 'vnode img marked complete after decode');
    assert.equal(img.naturalWidth, 32);
    assert.equal(img.naturalHeight, 16);
    assert.equal(img._decodedImage.image.tag, 'decoded');
    assert.ok(boot.doc.getDecodedImage('hero.png'), 'doc image cache populated by the vnode surface');
    assert.equal(stub.instances[0].record.options.resourceMap instanceof Map, true, 'assembly received the live boot Map');

    const first = boot.render(16);
    assert.equal(first.rendered, true);
    const resource = boot.resourceMap.get('hero.png');
    assert.ok(resource, 'decoded img resource visible in runtime resourceMap');
    assert.equal(resource.width, 32);
    assert.equal(resource.height, 16);
    assert.equal(resource.naturalWidth, 32);
    assert.equal(resource.naturalHeight, 16);
    assert.equal(resource.src, 'hero.png');
    assert.equal(resource.resourceId, 'hero.png');
    assert.equal(resource.image.tag, 'decoded');
    assert.equal(boot.resourceMap.get('https://games.test/game/hero.png'), resource, 'resolved URL alias shares the resource');
    assert.equal(stub.instances[0].record.options.resourceMap, boot.resourceMap, 'resourceMap object stays live across init and render');

    const diag = boot.getDiagnostics();
    assert.equal(diag.imageResources.state, 'ready');
    assert.equal(diag.imageResources.docImages.decoded, 1);
    assert.equal(diag.imageResources.docImages.failed, 0);
    assert.equal(diag.imageResources.resourceMap.syncedDoc >= 2, true);
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(diag)));
  } finally {
    boot.dispose();
  }
});

test('boot: pending document images gate render until decoded and diagnostics record gatedFrames', async () => {
  const gate = deferred();
  const html = '<html><body><img id="pic" src="hero.png"></body></html>';
  const { boot, stub } = createStubBoot({
    html,
    fetch: () => gate.promise,
    decodeImage: () => Promise.resolve({ image: { id: 'hero' }, width: 40, height: 20 }),
  });
  try {
    await boot.init();
    const gated = boot.render(16);
    assert.equal(gated.rendered, false);
    assert.equal(gated.pending, true);
    assert.equal(gated.reason, 'images-pending');
    assert.equal(stub.instances[0].record.renderFrameCalls.length, 0, 'assembly render held while image pending');
    assert.equal(boot.resourceMap.has('hero.png'), false);
    let diag = boot.getDiagnostics();
    assert.equal(diag.imageResources.state, 'pending');
    assert.equal(diag.imageResources.docImages.pending, 1);
    assert.equal(diag.imageResources.gatedFrames, 1);

    gate.resolve(bytesResponse(new Uint8Array([1, 2, 3])));
    await flushAsync();
    const second = boot.render(32);
    assert.equal(second.rendered, true);
    assert.equal(second.pending, undefined);
    assert.deepEqual(stub.instances[0].record.renderFrameCalls, [32]);
    assert.equal(boot.resourceMap.get('hero.png').image.id, 'hero');
    diag = boot.getDiagnostics();
    assert.equal(diag.imageResources.state, 'ready');
    assert.equal(diag.imageResources.docImages.pending, 0);
    assert.equal(diag.imageResources.gatedFrames, 1);
    assert.equal(stub.instances[0].record.layoutTreeCalls >= 1, true, 'layout ran once the image settled');
  } finally {
    boot.dispose();
  }
});

test('boot: multiple pending images keep the gate closed until every load settles', async () => {
  const firstGate = deferred();
  const secondGate = deferred();
  const html = '<html><body><img id="a" src="a.png"><img id="b" src="b.png"></body></html>';
  const { boot, stub } = createStubBoot({
    html,
    fetch: (url) => (url.endsWith('/a.png') ? firstGate.promise : secondGate.promise),
    decodeImage: (bytes) => Promise.resolve({ image: { bytes }, width: 5, height: 5 }),
  });
  try {
    await boot.init();
    assert.equal(boot.getDiagnostics().imageResources.docImages.pending, 2);
    assert.equal(boot.render(16).reason, 'images-pending');
    firstGate.resolve(bytesResponse(new Uint8Array([1])));
    await flushAsync();
    assert.equal(boot.render(24).reason, 'images-pending', 'second pending image still holds frames');
    assert.equal(stub.instances[0].record.renderFrameCalls.length, 0);
    secondGate.resolve(bytesResponse(new Uint8Array([2])));
    await flushAsync();
    const done = boot.render(32);
    assert.equal(done.rendered, true);
    assert.deepEqual(stub.instances[0].record.renderFrameCalls, [32]);
    assert.ok(boot.resourceMap.get('a.png'));
    assert.ok(boot.resourceMap.get('b.png'));
    assert.equal(boot.getDiagnostics().imageResources.gatedFrames, 2);
  } finally {
    boot.dispose();
  }
});

test('boot: img load event fires after deferred fetch resolves and cached decode dedups same-src images', async () => {
  const gate = deferred();
  let fetchCalls = 0;
  const html = '<html><body><img id="a" src="same.png"><img id="b" src="same.png"><script>listeners</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.__events = [];
      const a = record.win.document.getElementById('a');
      a.addEventListener('load', () => record.win.__events.push('load'));
      a.addEventListener('error', () => record.win.__events.push('error'));
    },
  });
  const { boot } = createStubBoot({
    html,
    evaluator: evaluator.evaluate,
    fetch() { fetchCalls += 1; return gate.promise; },
    decodeImage: () => Promise.resolve({ image: { id: 'same' }, width: 7, height: 9 }),
  });
  try {
    await boot.init();
    assert.equal(fetchCalls, 1, 'concurrent same-src loads share the in-flight request');
    assert.equal(boot.window.__events.length, 0);
    gate.resolve(bytesResponse(new Uint8Array([1, 2])));
    await flushAsync(16);
    assert.deepEqual(boot.window.__events, ['load']);
    assert.equal(boot.doc.getElementById('a').complete, true);
    assert.equal(boot.doc.getElementById('b').complete, true);
    assert.equal(boot.doc.getElementById('b').naturalWidth, 7);
    assert.equal(boot.doc.getElementById('a').naturalWidth, 7);
  } finally {
    boot.dispose();
  }
});

test('boot: failed image fetch fires error, settles the broken image complete, and counts failures without failing boot', async () => {
  const gate = deferred();
  const html = '<html><body><img id="pic" src="missing.png"><script>listeners</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.__events = [];
      const img = record.win.document.getElementById('pic');
      img.addEventListener('load', () => record.win.__events.push('load'));
      img.addEventListener('error', () => record.win.__events.push('error'));
    },
  });
  const { boot, stub } = createStubBoot({
    html,
    evaluator: evaluator.evaluate,
    fetch: () => gate.promise,
  });
  try {
    await boot.init();
    gate.resolve(bytesResponse(new Uint8Array([0]), 404));
    await flushAsync(12);
    assert.deepEqual(boot.window.__events, ['error']);
    const img = boot.doc.getElementById('pic');
    // WHATWG HTML img `complete`: a broken image after a fetch error reports
    // complete === true with naturalWidth === 0 (M1290); false only while loading.
    assert.equal(img.complete, true);
    assert.equal(img.naturalWidth, 0);
    assert.equal(boot.resourceMap.has('missing.png'), false);
    const rendered = boot.render(16);
    assert.equal(rendered.rendered, true, 'failed image does not gate frames forever');
    assert.equal(stub.instances[0].record.renderFrameCalls.length, 1);
    const diag = boot.getDiagnostics();
    assert.equal(diag.imageResources.docImages.failed, 1);
    assert.equal(diag.imageResources.docImages.decoded, 0);
    assert.deepEqual(diag.errors, []);
  } finally {
    boot.dispose();
  }
});

test('boot: base href resolves image fetches against the document base URL', async () => {
  const fetched = [];
  const html = '<html><head><base href="https://games.test/assets/"></head><body><img id="pic" src="logo.png"></body></html>';
  const { boot } = createStubBoot({
    html,
    fetch(url) {
      fetched.push(url);
      return Promise.resolve(bytesResponse(new Uint8Array([1])));
    },
    decodeImage: () => Promise.resolve({ image: { id: 'logo' }, width: 9, height: 9 }),
  });
  try {
    await boot.init();
    await flushAsync();
    assert.deepEqual(fetched, ['https://games.test/assets/logo.png']);
    assert.equal(boot.render(16).rendered, true);
    assert.ok(boot.resourceMap.get('logo.png'));
    assert.equal(boot.resourceMap.get('https://games.test/assets/logo.png'), boot.resourceMap.get('logo.png'));
  } finally {
    boot.dispose();
  }
});

test('boot: options.resourceMap caller entries seed the live map, win over decoded images, and stay unmutated', async () => {
  const userMap = new Map([
    ['hero.png', { page: 77, src: 'hero.png' }],
    ['preloaded.png', { page: 5 }],
  ]);
  const html = '<html><body><img id="pic" src="hero.png"></body></html>';
  const { boot } = createStubBoot({
    html,
    fetch: () => Promise.resolve(bytesResponse(new Uint8Array([1]))),
    decodeImage: () => Promise.resolve({ image: { id: 'hero' }, width: 12, height: 12 }),
    bootOptions: { resourceMap: userMap },
  });
  try {
    await boot.init();
    await flushAsync();
    assert.equal(boot.render(16).rendered, true);
    assert.equal(boot.resourceMap.get('hero.png').page, 77, 'caller entry wins over decoded document image');
    assert.equal(boot.resourceMap.get('preloaded.png').page, 5);
    assert.equal(userMap.size, 2, 'caller Map was not adopted or mutated');
    assert.equal(userMap.has('https://games.test/game/hero.png'), false);
    assert.ok(boot.resourceMap.has('https://games.test/game/hero.png'), 'resolved alias still lands on the boot map');
  } finally {
    boot.dispose();
  }
});

test('boot: options.images descriptor keys stay reserved so document image resources never shadow them', async () => {
  const html = '<html><body><img id="a" src="hero.png"><img id="b" src="alias.png"><img id="c" src="other.png"></body></html>';
  const { boot } = createStubBoot({
    html,
    fetch: () => Promise.resolve(bytesResponse(new Uint8Array([1]))),
    decodeImage: () => Promise.resolve({ image: { id: 'img' }, width: 4, height: 4 }),
    bootOptions: { images: [{ src: 'hero.png', aliases: ['alias.png'] }] },
  });
  try {
    await boot.init();
    await flushAsync();
    assert.equal(boot.render(16).rendered, true);
    assert.equal(boot.resourceMap.has('hero.png'), false);
    assert.equal(boot.resourceMap.has('alias.png'), false);
    assert.equal(boot.resourceMap.has('other.png'), true, 'non-reserved document image still syncs');
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// Inline SVG resource registry wiring
// ---------------------------------------------------------------------------

test('boot: inline SVG registry decodes via env.createImageBitmap and exposes resources in the runtime resourceMap', async () => {
  const gate = deferred();
  const bitmapInputs = [];
  class FakeBlob {
    constructor(parts, opts) {
      this.parts = parts;
      this.type = opts && opts.type;
    }
  }
  const html = '<html><body><svg id="icon" viewBox="0 0 24 24"><path d="M0 0h24v24z"/></svg></body></html>';
  const { boot, stub } = createStubBoot({
    html,
    Blob: FakeBlob,
    createImageBitmap(input) {
      bitmapInputs.push(input);
      return gate.promise;
    },
  });
  try {
    await boot.init();
    assert.ok(boot.svgRegistry, 'boot exposes the air-svg registry');
    assert.equal(boot.svgRegistry.size(), 1);
    assert.equal(stub.instances[0].record.options.resourceMap, boot.resourceMap, 'assembly received the live map that receives svg resources');
    assert.equal(boot.render(16).reason, 'images-pending', 'pending SVG decode gates the frame');
    assert.equal(bitmapInputs.length, 1);
    assert.ok(bitmapInputs[0] instanceof FakeBlob);
    assert.equal(bitmapInputs[0].type, 'image/svg+xml');
    assert.equal(Buffer.from(bitmapInputs[0].parts[0]).toString('utf8').includes('<svg'), true);

    gate.resolve({ image: { id: 'bitmap' }, width: 48, height: 48 });
    await flushAsync();
    const rendered = boot.render(32);
    assert.equal(rendered.rendered, true);
    assert.equal(boot.svgRegistry.resourceMap.size, 1);
    const [key, registryResource] = [...boot.svgRegistry.resourceMap.entries()][0];
    assert.match(key, /^svg:n\d+:24x24@1\|\|v1$/);
    const runtimeResource = boot.resourceMap.get(key);
    assert.ok(runtimeResource, 'svg resource visible in runtime resourceMap');
    assert.equal(runtimeResource, registryResource);
    assert.equal(runtimeResource.width, 24);
    assert.equal(runtimeResource.height, 24);
    assert.equal(runtimeResource.naturalWidth, 48);
    assert.equal(runtimeResource.naturalHeight, 48);
    assert.equal(runtimeResource.src, key);
    assert.equal(runtimeResource.resourceId, key);
    assert.equal(runtimeResource.image.id, 'bitmap');
    const diag = boot.getDiagnostics();
    assert.equal(diag.imageResources.svg.ready, 1);
    assert.equal(diag.imageResources.svg.decodeInFlight, 0);
    assert.equal(diag.imageResources.svg.decodedTotal, 1);
    assert.equal(stub.instances[0].record.renderFrameCalls.length, 1);
  } finally {
    boot.dispose();
  }
});

test('boot: SVG decode adapter decodes without createImageBitmap via platform.decodeImage canonical leg', async () => {
  const decodeInputs = [];
  const html = '<html><body><svg viewBox="0 0 16 16"><rect width="4" height="4"/></svg></body></html>';
  const { boot } = createStubBoot({
    html,
    decodeImage(input) {
      decodeInputs.push(input);
      return Promise.resolve({ image: { id: 'env-decode' }, width: 16, height: 16 });
    },
  });
  try {
    await boot.init();
    await flushAsync();
    assert.equal(boot.render(16).rendered, true);
    assert.equal(decodeInputs.length, 1);
    assert.ok(decodeInputs[0] instanceof Uint8Array);
    assert.equal(Buffer.from(decodeInputs[0]).toString('utf8').includes('<svg'), true);
    const [key, resource] = [...boot.svgRegistry.resourceMap.entries()][0];
    assert.match(key, /^svg:n\d+:16x16@1\|\|v1$/);
    assert.equal(resource.image.id, 'env-decode');
    assert.equal(boot.resourceMap.get(key), resource);
  } finally {
    boot.dispose();
  }
});

test('boot: SVG decode failure is counted without blocking frames or failing boot', async () => {
  const html = '<html><body><svg viewBox="0 0 12 12"><rect width="2" height="2"/></svg></body></html>';
  const { boot, stub } = createStubBoot({
    html,
    createImageBitmap: () => Promise.reject(new Error('svg decode boom')),
  });
  try {
    await boot.init();
    await flushAsync();
    const rendered = boot.render(16);
    assert.equal(rendered.rendered, true);
    assert.equal(stub.instances[0].record.renderFrameCalls.length, 1);
    const diag = boot.getDiagnostics();
    assert.equal(diag.imageResources.svg.error, 1);
    assert.equal(diag.imageResources.svg.failedTotal, 1);
    assert.match(String(diag.imageResources.svg.lastError), /svg decode boom/);
    assert.equal(boot.svgRegistry.resourceMap.size, 0);
    assert.equal(boot.resourceMap.size, 0);
    assert.deepEqual(diag.errors, []);
  } finally {
    boot.dispose();
  }
});

test('boot: script-added inline SVG gates until decoded, then a mutation drops the stale key and syncs the new one', async () => {
  const gates = [];
  const html = '<html><body><div id="host"></div></body></html>';
  const { boot, stub } = createStubBoot({
    html,
    createImageBitmap() {
      const gate = deferred();
      gates.push(gate);
      return gate.promise;
    },
  });
  const SVG_NS = 'http://www.w3.org/2000/svg';
  try {
    await boot.init();
    assert.equal(boot.render(16).rendered, true);
    assert.equal(stub.instances[0].record.renderFrameCalls.length, 1);
    assert.equal(gates.length, 0);

    const svg = boot.doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 10 10');
    const rect = boot.doc.createElementNS(SVG_NS, 'rect');
    rect.setAttribute('width', '2');
    rect.setAttribute('height', '2');
    svg.appendChild(rect);
    boot.doc.getElementById('host').appendChild(svg);

    const gated = boot.render(32);
    assert.equal(gated.reason, 'images-pending', 'newly added svg decode holds the frame');
    assert.equal(stub.instances[0].record.renderFrameCalls.length, 1);
    assert.equal(boot.svgRegistry.size(), 1);
    assert.equal(gates.length, 1);
    gates[0].resolve({ image: { id: 'first' }, width: 10, height: 10 });
    await flushAsync();
    assert.equal(boot.render(48).rendered, true);
    assert.equal(stub.instances[0].record.renderFrameCalls.length, 2);
    const firstKey = [...boot.svgRegistry.resourceMap.keys()][0];
    assert.match(firstKey, /^svg:n\d+:10x10@1\|\|v1$/);
    assert.ok(boot.resourceMap.has(firstKey));

    svg.setAttribute('viewBox', '0 0 20 20');
    const gated2 = boot.render(64);
    assert.equal(gated2.reason, 'images-pending', 'mutated svg is invalidated and re-decoded before rendering');
    assert.equal(gates.length, 2);
    assert.equal(boot.resourceMap.has(firstKey), false, 'stale svg key removed from the runtime map');
    assert.equal(boot.svgRegistry.resourceMap.has(firstKey), false);
    gates[1].resolve({ image: { id: 'second' }, width: 20, height: 20 });
    await flushAsync();
    assert.equal(boot.render(80).rendered, true);
    const secondKey = [...boot.svgRegistry.resourceMap.keys()][0];
    assert.match(secondKey, /:20x20@1\|\|v2$/);
    assert.notEqual(secondKey, firstKey);
    assert.equal(boot.resourceMap.has(firstKey), false);
    assert.equal(boot.resourceMap.get(secondKey).image.id, 'second');
    assert.equal(boot.getDiagnostics().imageResources.resourceMap.removed >= 1, true);
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// Disposal and real AIR1 runtime assembly integration
// ---------------------------------------------------------------------------

test('boot: dispose clears the doc image loader, disposes the SVG registry and keeps diagnostics JSON-safe', async () => {
  const html = '<html><body><img id="pic" src="hero.png"><svg viewBox="0 0 8 8"><rect width="2" height="2"/></svg></body></html>';
  const { boot } = createStubBoot({
    html,
    fetch: () => Promise.resolve(bytesResponse(new Uint8Array([1]))),
    decodeImage: () => Promise.resolve({ image: { id: 'hero' }, width: 8, height: 8 }),
    createImageBitmap: () => Promise.resolve({ width: 8, height: 8 }),
  });
  await boot.init();
  await flushAsync();
  assert.equal(boot.render(16).rendered, true);
  const registry = boot.svgRegistry;
  const loader = boot.docImageLoader;
  assert.ok(registry && loader);
  const disposed = boot.dispose();
  assert.equal(disposed.disposed, true);
  assert.equal(registry.disposed, true);
  assert.equal(registry.resourceMap.size, 0);
  assert.equal(boot.doc._imageLoader, null, 'doc image loader detached on dispose');
  assert.equal(boot.svgRegistry, null);
  assert.equal(boot.docImageLoader, null);
  assert.equal(boot.imageResources.state, 'ready');
  let diag = null;
  assert.doesNotThrow(() => { diag = boot.getDiagnostics(); JSON.parse(JSON.stringify(diag)); });
  assert.equal(diag.imageResources.docImages.decoded, 1);
  assert.equal(diag.imageResources.svg.decodedTotal, 1);
  assert.equal(boot.dispose().alreadyDisposed, true);
});

test('boot: real AIR1 runtime assembly shares the live resourceMap with decoded document image and SVG entries', async () => {
  const html = [
    '<html><body>',
    '<img id="pic" src="hero.png" style="width:20px;height:10px">',
    '<svg id="icon" viewBox="0 0 12 12" style="width:12px;height:12px"><rect width="4" height="4"/></svg>',
    '</body></html>',
  ].join('');
  const fetchUrls = [];
  const { boot } = createRealBoot({
    html,
    fetch(url) {
      fetchUrls.push(url);
      return Promise.resolve(bytesResponse(new Uint8Array([137, 80, 78, 71])));
    },
    decodeImage: () => Promise.resolve({ image: { id: 'decoded' }, width: 64, height: 32 }),
    bootOptions: { layoutWasmBytes: LAYOUT_WASM },
  });
  try {
    await boot.init();
    await flushAsync(16);
    const first = boot.render(16);
    assert.equal(first.rendered, true, 'real runtime renders a frame carrying uploaded document image and SVG textures');
    assert.equal(boot.runtimeHandle.resourceMap, boot.resourceMap, 'real runtime receives the boot live Map');
    assert.equal(boot.runtimeHandle.imageState, 'none', 'no options.images descriptors configured');
    assert.deepEqual(fetchUrls, ['https://games.test/game/hero.png']);
    const hero = resourceEntry(boot.runtimeHandle.resourceMap, 'hero.png');
    assert.ok(hero, 'document image resource visible through the real runtime resourceMap');
    assert.equal(hero.width, 64);
    assert.equal(hero.height, 32);
    assert.equal(hero.image.id, 'decoded');
    assert.equal(hero.textureRef >= IMAGE_PAGE_BASE + 0x10000, true, 'document image uploaded to an allocated boot texture page');
    assert.equal(hero.page, hero.textureRef);
    const svgKey = [...boot.svgRegistry.resourceMap.keys()][0];
    assert.ok(svgKey);
    const svgResource = boot.svgRegistry.resourceMap.get(svgKey);
    assert.equal(resourceEntry(boot.runtimeHandle.resourceMap, svgKey), svgResource);
    assert.equal(svgResource.textureRef >= IMAGE_PAGE_BASE + 0x10000, true, 'svg resource uploaded to an allocated boot texture page');
    assert.notEqual(svgResource.textureRef, hero.textureRef, 'svg and document image get distinct texture pages');
    assert.deepEqual(
      [hero.textureRef, svgResource.textureRef].sort((a, b) => a - b),
      [IMAGE_PAGE_BASE + 0x10000, IMAGE_PAGE_BASE + 0x10001],
    );
    assert.equal(boot.svgRegistry.entries.get(svgKey).textureRef, svgResource.textureRef, 'registry entry carries the texture binding');
    assert.equal(boot.svgRegistry.entries.get(svgKey).page, svgResource.page);
    const diag = boot.getDiagnostics();
    assert.equal(diag.imageResources.state, 'ready');
    assert.equal(diag.imageResources.docImages.decoded, 1);
    assert.equal(diag.imageResources.svg.ready, 1);
    assert.equal(diag.imageResources.resourceMap.syncedDoc >= 2, true);
    assert.equal(diag.imageResources.resourceMap.syncedSvg >= 1, true);
    assert.equal(diag.imageResources.textures.uploaded, 2);
    assert.equal(diag.imageResources.textures.failed, 0);
    assert.equal(diag.imageResources.textures.pages, 2);
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(diag)));
  } finally {
    boot.dispose();
  }
});

test('boot: real assembly with options.images keeps the descriptor texture entry over a matching document img', async () => {
  const html = '<html><body><img id="pic" src="hero.png" style="width:20px;height:10px"></body></html>';
  const { boot } = createRealBoot({
    html,
    fetch: () => Promise.resolve(bytesResponse(new Uint8Array([1, 2, 3]))),
    decodeImage: () => Promise.resolve({ image: { id: 'doc-decode' }, width: 8, height: 8 }),
    bootOptions: {
      images: [{ src: 'hero.png' }],
      decodeImage: () => ({ data: new Uint8Array(4 * 2 * 2), width: 2, height: 2 }),
    },
  });
  try {
    await boot.init();
    await flushAsync(16);
    assert.ok(boot.runtimeHandle.resourceMap, 'merged resource map exposed');
    assert.equal(boot.resourceMap, boot.runtimeHandle.resourceMap, 'boot resourceMap tracks the effective runtime map');
    assert.equal(boot.render(16).rendered, true);
    const hero = resourceEntry(boot.runtimeHandle.resourceMap, 'hero.png');
    assert.ok(hero, 'descriptor image entry restored in merged resource map');
    assert.equal(hero.page, IMAGE_PAGE_BASE);
    assert.equal(hero.textureRef, IMAGE_PAGE_BASE);
    assert.equal(hero.width, 2);
    assert.equal(hero.height, 2);
    assert.equal(hero.image, undefined, 'document image resource did not shadow the descriptor entry');
    const diag = boot.getDiagnostics();
    assert.equal(diag.imageResources.docImages.decoded, 1);
    assert.equal(diag.imageResources.resourceMap.syncedDoc, 0, 'reserved descriptor key skipped during doc sync');
  } finally {
    boot.dispose();
  }
});

test('boot: texture upload failure skips the affected resource without failing frames or spamming errors', async () => {
  const inner = createStubAssemblyFactory();
  const createAssembly = async (assemblyOptions) => {
    const h = await inner(assemblyOptions);
    h.textureManager = {
      createImageTexture() { throw new Error('texture upload boom'); },
      getTexture() { return null; },
    };
    return h;
  };
  const html = '<html><body><img id="pic" src="hero.png"></body></html>';
  const { boot } = createStubBoot({
    html,
    deps: { createAssembly },
    fetch: () => Promise.resolve(bytesResponse(new Uint8Array([1]))),
    decodeImage: () => Promise.resolve({ image: { id: 'hero' }, width: 16, height: 16 }),
  });
  try {
    await boot.init();
    await flushAsync();
    assert.equal(boot.render(16).rendered, true);
    assert.equal(boot.render(32).rendered, true);
    assert.equal(boot.resourceMap.has('hero.png'), false, 'failed upload resource is not inserted without a texture binding');
    assert.equal(boot.resourceMap.has('https://games.test/game/hero.png'), false);
    const diag = boot.getDiagnostics();
    assert.equal(diag.imageResources.textures.failed, 1, 'upload failure is counted once (no per-frame retry)');
    assert.equal(diag.imageResources.textures.uploaded, 0);
    assert.match(String(diag.imageResources.textures.lastError), /texture upload boom/);
    assert.deepEqual(diag.errors, []);
  } finally {
    boot.dispose();
  }
});

test('boot: plain-object runtime resourceMap targets receive live synced entries without clobbering existing keys', async () => {
  const targetMap = { keep: { page: 5 } };
  const inner = createStubAssemblyFactory();
  const createAssembly = async (assemblyOptions) => {
    const h = await inner(assemblyOptions);
    h.resourceMap = targetMap;
    return h;
  };
  const html = '<html><body><img id="pic" src="hero.png"></body></html>';
  const { boot } = createStubBoot({
    html,
    deps: { createAssembly },
    fetch: () => Promise.resolve(bytesResponse(new Uint8Array([1]))),
    decodeImage: () => Promise.resolve({ image: { id: 'hero' }, width: 10, height: 6 }),
  });
  try {
    await boot.init();
    await flushAsync();
    assert.equal(boot.resourceMap, targetMap, 'boot resourceMap tracks the plain-object runtime target');
    assert.equal(boot.render(16).rendered, true);
    assert.equal(Object.prototype.hasOwnProperty.call(targetMap, 'hero.png'), true);
    assert.equal(targetMap['hero.png'].width, 10);
    assert.equal(targetMap['hero.png'].height, 6);
    assert.equal(targetMap['https://games.test/game/hero.png'], targetMap['hero.png']);
    assert.equal(targetMap.keep.page, 5);
    assert.equal(boot.getDiagnostics().imageResources.resourceMap.size, 3);
  } finally {
    boot.dispose();
  }
});

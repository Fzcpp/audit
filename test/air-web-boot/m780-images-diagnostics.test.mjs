// M780: images.mjs follow-ups from the M711/M760 reports.
//
// M711 fixed SVG decode success on hosts whose Blob createImageBitmap rejects
// every input (headless Chrome) by adding an off-DOM <img> last-resort to the
// SVG adapter. M760 then showed the remaining diagnostics gaps: document
// images have no lastError in stats, the document loader has no <img> leg at
// all (data-URL portraits hit the same Blob rejection and fail closed), the
// SVG <img> leg never fires for byte/non-data input and has no timeout, and
// failure counts cannot separate decode causes. These tests pin the M780
// fixes in images.mjs only (boot.mjs stays with M763/M764).

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDocumentImageLoader,
  createSvgImageDecoder,
} from '../../src/air-web-boot/images.mjs';

const BASE = 'https://games.test/game/index.html';

function svgDataUrl(markup) {
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(markup).replace(/'/g, '%27');
}

const PLAY_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M8 5v14l11-7z"/></svg>';

// Fake off-DOM image element: assigning `src` starts the load; handlers fire
// on a microtask exactly like the real asynchronous load event.
function makeFakeImageClass(behavior = {}) {
  const instances = [];
  class FakeImage {
    constructor() {
      this.onload = null;
      this.onerror = null;
      this.naturalWidth = behavior.naturalWidth === undefined ? 24 : behavior.naturalWidth;
      this.naturalHeight = behavior.naturalHeight === undefined ? 24 : behavior.naturalHeight;
      this.width = this.naturalWidth;
      this.height = this.naturalHeight;
      instances.push(this);
    }

    set src(value) {
      this._src = value;
      if (behavior.neverSettles) return;
      queueMicrotask(() => {
        if (behavior.failLoad) {
          if (typeof this.onerror === 'function') this.onerror();
        } else if (typeof this.onload === 'function') {
          this.onload();
        }
      });
    }

    get src() { return this._src || ''; }
  }
  return { FakeImage, instances };
}

class FakeBlob {
  constructor(parts, opts) {
    this.parts = parts;
    this.type = opts && opts.type;
  }
}

// ---------------------------------------------------------------------------
// Document loader: lastError / lastFailure diagnostics
// ---------------------------------------------------------------------------

test('m780 doc loader: failed fetch records bounded lastError/lastFailure without trimming the rejection', async () => {
  const longCause = 'upstream exploded '.repeat(40);
  const loader = createDocumentImageLoader({
    env: { fetch: () => Promise.reject(new Error(longCause)) },
    baseUrl: BASE,
  });
  await assert.rejects(loader.load('hero.png', {}), (err) => {
    assert.match(err.message, /image fetch failed for https:\/\/games\.test\/game\/hero\.png/);
    assert.ok(err.message.includes('upstream exploded'), 'rejection keeps the full cause');
    return true;
  });
  const stats = loader.getStats();
  assert.equal(stats.failed, 1);
  assert.equal(stats.loadCalls, 1);
  assert.match(stats.lastError, /image fetch failed/);
  assert.ok(stats.lastError.length <= 241, `lastError bounded, got ${stats.lastError.length}`);
  assert.deepEqual(
    { src: stats.lastFailure.src, url: stats.lastFailure.url },
    { src: 'hero.png', url: 'https://games.test/game/hero.png' },
  );
  assert.equal(stats.lastFailure.message, stats.lastError);
  assert.equal(loader.getPending(), 0);
});

test('m780 doc loader: success does not clear the recorded failure and stats hand out copies', async () => {
  let fail = true;
  const loader = createDocumentImageLoader({
    env: {
      fetch: () => (fail
        ? Promise.reject(new Error('boom fetch'))
        : Promise.resolve({
          ok: true,
          status: 200,
          arrayBuffer: () => Promise.resolve(new Uint8Array([1, 2, 3]).buffer),
        })),
    },
    platform: {
      decodeImage: () => Promise.resolve({ image: { id: 'ok' }, width: 4, height: 4 }),
    },
    baseUrl: BASE,
  });
  await assert.rejects(loader.load('a.png', {}), /image fetch failed/);
  fail = false;
  const ok = await loader.load('b.png', {});
  assert.equal(ok.width, 4);
  const stats = loader.getStats();
  assert.equal(stats.failed, 1);
  assert.equal(stats.decoded, 1);
  assert.match(stats.lastError, /boom fetch/);
  assert.equal(stats.lastFailure.src, 'a.png');
  stats.lastFailure.src = 'mutated.png';
  assert.equal(loader.getStats().lastFailure.src, 'a.png', 'getStats returns a copy of lastFailure');
});

test('m780 doc loader: long data-URL rejections stay bounded in stats', async () => {
  const payload = 'A'.repeat(4000);
  const loader = createDocumentImageLoader({
    env: { Blob: FakeBlob },
    platform: { decodeImage: () => Promise.reject(new Error('decode exploded')) },
    baseUrl: BASE,
  });
  await assert.rejects(loader.load(`data:image/png;base64,${payload}`, {}), /document image decode failed/);
  const stats = loader.getStats();
  assert.ok(stats.lastError.length <= 241, `lastError bounded, got ${stats.lastError.length}`);
  assert.ok(stats.lastFailure.src.length > 1000, 'lastFailure keeps the source identity');
});

// ---------------------------------------------------------------------------
// Document loader: <img> last-resort leg (M711 host failure, document side)
// ---------------------------------------------------------------------------

test('m780 doc loader: data-URL decode survives Blob-rejecting hosts via the <img> element leg', async () => {
  const { FakeImage, instances } = makeFakeImageClass({ naturalWidth: 32, naturalHeight: 16 });
  const loader = createDocumentImageLoader({
    env: {
      Image: FakeImage,
      Blob: FakeBlob,
      async createImageBitmap(input) {
        if (input instanceof FakeImage) return { width: input.naturalWidth, height: input.naturalHeight };
        throw new Error('The source image could not be decoded.');
      },
    },
    platform: {
      decodeImage() { throw new Error('The source image could not be decoded.'); },
    },
    baseUrl: BASE,
  });
  const url = svgDataUrl(PLAY_ICON);
  const result = await loader.load(url, {});
  assert.equal(result.width, 32);
  assert.equal(result.height, 16);
  assert.equal(instances.length, 1);
  assert.equal(instances[0].src, url);
  const stats = loader.getStats();
  assert.equal(stats.imageElement, 1);
  assert.equal(stats.dataUrlCalls, 1);
  assert.equal(stats.decoded, 1);
  assert.equal(stats.failed, 0);
  assert.equal(stats.lastError, null);
});

test('m780 doc loader: URL-direct load falls back to the <img> element when no decoder leg works', async () => {
  const { FakeImage, instances } = makeFakeImageClass({ naturalWidth: 10, naturalHeight: 10 });
  const loader = createDocumentImageLoader({
    env: { Image: FakeImage },
    platform: {
      decodeImage() { throw new Error('The source image could not be decoded.'); },
    },
    baseUrl: BASE,
  });
  const result = await loader.load('assets/icon.png', {});
  assert.equal(result.image, instances[0]);
  assert.equal(instances[0].src, 'https://games.test/game/assets/icon.png');
  assert.equal(loader.getStats().imageElement, 1);
  assert.equal(loader.getStats().fetchCalls, 0);
});

test('m780 doc loader: fetched bytes never re-encode into the <img> leg', async () => {
  const { FakeImage, instances } = makeFakeImageClass({ naturalWidth: 8, naturalHeight: 8 });
  const loader = createDocumentImageLoader({
    env: {
      Image: FakeImage,
      fetch: () => Promise.resolve({
        ok: true,
        status: 200,
        arrayBuffer: () => Promise.resolve(new Uint8Array([137, 80, 78, 71]).buffer),
      }),
    },
    platform: { decodeImage: () => Promise.reject(new Error('decode exploded')) },
    baseUrl: BASE,
  });
  await assert.rejects(loader.load('remote.png', {}), /document image decode failed/);
  assert.equal(instances.length, 0, 'fetched payloads stop at the byte decoders');
  const stats = loader.getStats();
  assert.equal(stats.imageElement, 0);
  assert.match(stats.lastError, /decode exploded/);
});

test('m780 doc loader: <img> load failure records the element-leg cause in lastError', async () => {
  const { FakeImage } = makeFakeImageClass({ failLoad: true });
  const loader = createDocumentImageLoader({
    env: { Image: FakeImage, Blob: FakeBlob },
    platform: { decodeImage: () => Promise.reject(new Error('platform leg exploded')) },
    baseUrl: BASE,
  });
  await assert.rejects(loader.load(svgDataUrl(PLAY_ICON), {}), (err) => {
    assert.match(err.message, /document image decode failed/);
    assert.match(err.message, /platform leg exploded/, 'first decoder cause stays first in the rejection');
    return true;
  });
  const stats = loader.getStats();
  assert.equal(stats.failed, 1);
  assert.equal(stats.imageElement, 0);
  assert.match(stats.lastError, /platform leg exploded/);
});

test('m780 doc loader: hanging <img> load times out via imageElementTimeoutMs', async () => {
  const { FakeImage } = makeFakeImageClass({ neverSettles: true });
  const loader = createDocumentImageLoader({
    env: { Image: FakeImage, Blob: FakeBlob },
    platform: { decodeImage: () => Promise.reject(new Error('platform leg exploded')) },
    imageElementTimeoutMs: 15,
    baseUrl: BASE,
  });
  await assert.rejects(loader.load(svgDataUrl(PLAY_ICON), {}), /document image decode failed/);
  const stats = loader.getStats();
  assert.equal(stats.failed, 1);
  assert.equal(stats.imageElement, 0);
  assert.match(stats.lastError, /platform leg exploded/);
});

// ---------------------------------------------------------------------------
// SVG adapter: diagnostics, timeout, byte/URL element leg
// ---------------------------------------------------------------------------

test('m780 svg decoder: failure records bounded lastError/lastFailure and keeps counting', async () => {
  const decoder = createSvgImageDecoder({
    env: {
      async createImageBitmap() { throw new Error(`bitmap exploded ${'x'.repeat(600)}`); },
    },
  });
  await assert.rejects(decoder(svgDataUrl(PLAY_ICON), { width: 24, height: 24, dpr: 1 }), (err) => {
    assert.match(err.message, /svg image decode failed/);
    assert.ok(err.message.length <= 267, `rejection cause bounded (prefix + bounded cause), got ${err.message.length}`);
    assert.ok(err.message.endsWith('…'), 'rejection cause is explicitly truncated');
    assert.ok(err.message.includes('bitmap exploded'), 'rejection keeps the first cause');
    return true;
  });
  const stats = decoder.getStats();
  assert.equal(stats.calls, 1);
  assert.equal(stats.failed, 1);
  assert.ok(stats.lastError.length <= 241, `lastError bounded, got ${stats.lastError.length}`);
  assert.equal(stats.lastFailure.message, stats.lastError);
  assert.equal('src' in stats.lastFailure, false, 'svg lastFailure carries no source markup');
});

test('m780 svg decoder: hanging <img> load times out instead of holding the gate', async () => {
  const { FakeImage } = makeFakeImageClass({ neverSettles: true });
  const decoder = createSvgImageDecoder({
    env: { Image: FakeImage },
    imageElementTimeoutMs: 15,
  });
  await assert.rejects(
    decoder(svgDataUrl(PLAY_ICON), { width: 24, height: 24, dpr: 1 }),
    /svg image decode failed: image element load timed out/,
  );
  const stats = decoder.getStats();
  assert.equal(stats.imageElement, 0);
  assert.equal(stats.failed, 1);
  assert.match(stats.lastError, /image element load timed out/);
});

test('m780 svg decoder: byte input re-encodes to a data URL for the <img> leg', async () => {
  const { FakeImage, instances } = makeFakeImageClass({ naturalWidth: 24, naturalHeight: 24 });
  const bitmapInputs = [];
  const decoder = createSvgImageDecoder({
    env: {
      Image: FakeImage,
      Blob: FakeBlob,
      async createImageBitmap(input) {
        bitmapInputs.push(input);
        if (input instanceof FakeImage) return { width: input.naturalWidth, height: input.naturalHeight };
        throw new Error('The source image could not be decoded.');
      },
    },
    platform: { decodeImage: () => Promise.reject(new Error('The source image could not be decoded.')) },
  });
  const bytes = new TextEncoder().encode(PLAY_ICON);
  const result = await decoder(bytes, { width: 24, height: 24, dpr: 1 });
  assert.equal(result.width, 24);
  assert.equal(instances.length, 1);
  assert.ok(instances[0].src.startsWith('data:image/svg+xml'), `element src is a data URL: ${instances[0].src.slice(0, 60)}`);
  assert.ok(decodeURIComponent(instances[0].src.split(',').slice(1).join(',')).includes('<svg'));
  assert.equal(decoder.getStats().imageElement, 1);
});

test('m780 svg decoder: raster byte input re-encodes as base64 for the <img> leg', async () => {
  const { FakeImage, instances } = makeFakeImageClass({ naturalWidth: 3, naturalHeight: 2 });
  const decoder = createSvgImageDecoder({
    env: {
      Image: FakeImage,
      Blob: FakeBlob,
      async createImageBitmap(input) {
        if (input instanceof FakeImage) return { width: input.naturalWidth, height: input.naturalHeight };
        throw new Error('The source image could not be decoded.');
      },
    },
  });
  const pngBytes = new Uint8Array([137, 80, 78, 71]);
  const result = await decoder(pngBytes, { width: 3, height: 2, dpr: 1, mime: 'image/png' });
  assert.equal(result.width, 3);
  assert.ok(instances[0].src.startsWith('data:image/png;base64,'), instances[0].src);
  assert.equal(instances[0].src.split(',')[1], Buffer.from(pngBytes).toString('base64'));
  assert.equal(decoder.getStats().imageElement, 1);
});

test('m780 svg decoder: non-data URL strings load through the <img> leg', async () => {
  const { FakeImage, instances } = makeFakeImageClass({ naturalWidth: 12, naturalHeight: 12 });
  const decoder = createSvgImageDecoder({
    env: {
      Image: FakeImage,
      Blob: FakeBlob,
      async createImageBitmap(input) {
        if (input instanceof FakeImage) return { width: input.naturalWidth, height: input.naturalHeight };
        throw new Error('The source image could not be decoded.');
      },
    },
    platform: { decodeImage: () => Promise.reject(new Error('The source image could not be decoded.')) },
  });
  const result = await decoder('https://games.test/assets/icon.svg', { width: 12, height: 12, dpr: 1 });
  assert.equal(result.width, 12);
  assert.equal(instances[0].src, 'https://games.test/assets/icon.svg');
  assert.equal(decoder.getStats().imageElement, 1);
});

test('m780 svg decoder: relative string input never reaches the <img> leg', async () => {
  const { FakeImage, instances } = makeFakeImageClass({ naturalWidth: 12, naturalHeight: 12 });
  const decoder = createSvgImageDecoder({
    env: { Image: FakeImage },
    platform: { decodeImage: () => Promise.reject(new Error('platform leg exploded')) },
  });
  await assert.rejects(
    decoder('assets/icon.svg', { width: 12, height: 12, dpr: 1 }),
    /svg image decode failed: platform leg exploded/,
  );
  assert.equal(instances.length, 0);
  assert.equal(decoder.getStats().imageElement, 0);
});

test('m780 svg decoder: timeout option does not leak timers after a normal load', async () => {
  const { FakeImage } = makeFakeImageClass({ naturalWidth: 24, naturalHeight: 24 });
  const decoder = createSvgImageDecoder({
    env: { Image: FakeImage },
    imageElementTimeoutMs: 60000,
  });
  const result = await decoder(svgDataUrl(PLAY_ICON), { width: 24, height: 24, dpr: 1 });
  assert.equal(result.width, 24);
  assert.equal(decoder.getStats().imageElement, 1);
  assert.equal(decoder.getStats().lastError, null);
});

// ---------------------------------------------------------------------------
// M780 gap (4): malformed data: URLs fail closed, never reach fetch
// ---------------------------------------------------------------------------

test('m780 doc loader: invalid-base64 data URL fails closed with zero fetch calls', async () => {
  let fetchCalls = 0;
  const { FakeImage, instances } = makeFakeImageClass({ naturalWidth: 4, naturalHeight: 4 });
  const loader = createDocumentImageLoader({
    env: {
      Image: FakeImage,
      Blob: FakeBlob,
      fetch(url) {
        fetchCalls += 1;
        return Promise.reject(new Error(`unexpected fetch for ${url}`));
      },
      async createImageBitmap(input) {
        if (input instanceof FakeImage) return { width: input.naturalWidth, height: input.naturalHeight };
        throw new Error('should not reach a decoder leg');
      },
    },
    platform: {
      decodeImage() { throw new Error('should not reach a decoder leg'); },
    },
    baseUrl: BASE,
  });
  await assert.rejects(loader.load('data:image/png;base64,!bad!!', {}), (err) => {
    assert.match(err.message, /malformed data URL \(invalid base64 payload\)/);
    return true;
  });
  assert.equal(fetchCalls, 0, 'malformed data: URL must never be fetched as a remote URL');
  assert.equal(instances.length, 0, 'malformed data: URL must not reach the <img> leg');
  const stats = loader.getStats();
  assert.equal(stats.fetchCalls, 0);
  assert.equal(stats.dataUrlCalls, 0);
  assert.equal(stats.decodeCalls, 0);
  assert.equal(stats.failed, 1);
  assert.match(stats.lastError, /malformed data URL \(invalid base64 payload\)/);
  assert.equal(stats.lastFailure.src, 'data:image/png;base64,!bad!!');
  assert.equal(stats.imageElement, 0);
  assert.equal(loader.getPending(), 0);
});

test('m780 doc loader: missing-comma data URL fails closed with zero fetch calls', async () => {
  let fetchCalls = 0;
  const loader = createDocumentImageLoader({
    env: {
      fetch(url) {
        fetchCalls += 1;
        return Promise.reject(new Error(`unexpected fetch for ${url}`));
      },
    },
    baseUrl: BASE,
  });
  await assert.rejects(loader.load('data:image/png;base64', {}), (err) => {
    assert.match(err.message, /malformed data URL \(missing comma\)/);
    return true;
  });
  assert.equal(fetchCalls, 0);
  assert.equal(loader.getStats().fetchCalls, 0);
  assert.match(loader.getStats().lastError, /malformed data URL \(missing comma\)/);
  assert.equal(loader.getStats().failed, 1);
});

test('m780 doc loader: valid data URL and ordinary relative path still bypass/follow fetch normally', async () => {
  // Control: a valid data: URL decodes inline (fetch untouched) and a
  // relative path still fetches - the malformed guard must not over-block.
  const fetched = [];
  const loader = createDocumentImageLoader({
    env: {
      Blob: FakeBlob,
      fetch(url) {
        fetched.push(url);
        return Promise.resolve({
          ok: true,
          status: 200,
          arrayBuffer: () => Promise.resolve(new Uint8Array([1, 2]).buffer),
        });
      },
    },
    platform: {
      decodeImage: (input) => Promise.resolve({ image: { input }, width: 5, height: 5 }),
    },
    baseUrl: BASE,
  });
  const inline = await loader.load('data:image/png;base64,AAAA', {});
  assert.equal(inline.width, 5);
  assert.equal(fetched.length, 0);
  const remote = await loader.load('hero.png', {});
  assert.equal(remote.width, 5);
  assert.deepEqual(fetched, ['https://games.test/game/hero.png']);
  assert.equal(loader.getStats().failed, 0);
});

test('m780 svg decoder: invalid-base64 data URL fails closed before decoder legs and <img> leg', async () => {
  let decoderCalls = 0;
  const { FakeImage, instances } = makeFakeImageClass({ naturalWidth: 24, naturalHeight: 24 });
  const decoder = createSvgImageDecoder({
    env: {
      Image: FakeImage,
      Blob: FakeBlob,
      async createImageBitmap() { decoderCalls += 1; throw new Error('should not run'); },
    },
    platform: { decodeImage: () => { decoderCalls += 1; throw new Error('should not run'); } },
  });
  await assert.rejects(
    decoder('data:image/png;base64,!bad!!', { width: 24, height: 24, dpr: 1 }),
    (err) => {
      assert.match(err.message, /svg image decode failed: malformed data URL \(invalid base64 payload\)/);
      return true;
    },
  );
  assert.equal(decoderCalls, 0, 'malformed data: input must fail closed before any decoder leg');
  assert.equal(instances.length, 0, 'malformed data: input must not reach the <img> leg');
  const stats = decoder.getStats();
  assert.equal(stats.failed, 1);
  assert.equal(stats.calls, 1);
  assert.match(stats.lastError, /malformed data URL \(invalid base64 payload\)/);
  assert.equal(stats.imageElement, 0);
});

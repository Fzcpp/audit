// M780 + ADR-037: images.mjs diagnostics and single canonical decoder contract.
//
// ADR-037 removed all <img>/secondary-decoder fallback legs: both the document
// loader and the SVG adapter pick ONE canonical decoder up front and fail
// closed with typed AirWebBootError (code, details.url, cause) when fetch,
// decode or timeout fails. These tests pin bounded lastError/lastFailure
// diagnostics, cause preservation, explicit timeout budgets, and zero <img>
// instantiation across failure paths.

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

test('m780 doc loader: failed fetch records bounded lastError/lastFailure without trimming the rejection cause', async () => {
  const longCause = 'upstream exploded '.repeat(40);
  const loader = createDocumentImageLoader({
    env: { fetch: () => Promise.reject(new Error(longCause)) },
    baseUrl: BASE,
  });
  await assert.rejects(loader.load('hero.png', {}), (err) => {
    assert.equal(err.code, 'AIR_WEB_BOOT_IMAGE_FETCH_FAILED');
    assert.match(err.message, /image fetch failed for https:\/\/games\.test\/game\/hero\.png/);
    assert.ok(err.cause && String(err.cause.message).includes('upstream exploded'), 'rejection preserves full cause on err.cause');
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
  await assert.rejects(loader.load('a.png', {}), (err) => {
    assert.match(err.message, /image fetch failed/);
    assert.ok(err.cause && /boom fetch/.test(err.cause.message), 'fetch cause preserved');
    return true;
  });
  fail = false;
  const ok = await loader.load('b.png', {});
  assert.equal(ok.width, 4);
  const stats = loader.getStats();
  assert.equal(stats.failed, 1);
  assert.equal(stats.decoded, 1);
  assert.match(stats.lastError, /image fetch failed/);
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
// Document loader: single canonical decoder, no <img> last-resort leg (ADR-037)
// ---------------------------------------------------------------------------

test('m780 doc loader ADR-037: data-URL decode failure rejects typed without <img> element leg', async () => {
  const { FakeImage, instances } = makeFakeImageClass({ naturalWidth: 32, naturalHeight: 16 });
  let bitmapCalls = 0;
  const loader = createDocumentImageLoader({
    env: {
      Image: FakeImage,
      Blob: FakeBlob,
      async createImageBitmap() {
        bitmapCalls += 1;
        throw new Error('The source image could not be decoded.');
      },
    },
    platform: {
      decodeImage() { throw new Error('The source image could not be decoded.'); },
    },
    baseUrl: BASE,
  });
  const url = svgDataUrl(PLAY_ICON);
  await assert.rejects(loader.load(url, {}), (err) => {
    assert.equal(err.code, 'AIR_WEB_BOOT_IMAGE_DECODE_FAILED');
    assert.match(err.message, /document image decode failed/);
    assert.match(err.message, /The source image could not be decoded\./);
    assert.ok(err.cause, 'decode cause preserved');
    return true;
  });
  assert.equal(instances.length, 0);
  assert.equal(bitmapCalls, 0, 'canonical platform.decodeImage failure never switches to env.createImageBitmap');
  const stats = loader.getStats();
  assert.equal(stats.imageElement, 0);
  assert.equal(stats.dataUrlCalls, 1);
  assert.equal(stats.decoded, 0);
  assert.equal(stats.failed, 1);
  assert.match(stats.lastError, /^document image decode failed/);
  assert.ok(stats.lastError.length <= 241, `lastError bounded for long data URL, got ${stats.lastError.length}`);
});

test('m780 doc loader ADR-037: URL-direct load with failing canonical decoder fails closed (no <img> fallback)', async () => {
  const { FakeImage, instances } = makeFakeImageClass({ naturalWidth: 10, naturalHeight: 10 });
  const loader = createDocumentImageLoader({
    env: { Image: FakeImage },
    platform: {
      decodeImage() { throw new Error('The source image could not be decoded.'); },
    },
    baseUrl: BASE,
  });
  await assert.rejects(loader.load('assets/icon.png', {}), (err) => {
    assert.equal(err.code, 'AIR_WEB_BOOT_IMAGE_DECODE_FAILED');
    assert.equal(err.message, 'document image decode failed for https://games.test/game/assets/icon.png: The source image could not be decoded.');
    assert.ok(err.cause && err.cause.message === 'The source image could not be decoded.');
    return true;
  });
  assert.equal(instances.length, 0);
  assert.equal(loader.getStats().imageElement, 0);
  assert.equal(loader.getStats().fetchCalls, 0);
  assert.equal(loader.getStats().failed, 1);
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

test('m780 doc loader: decode failure records the canonical decoder cause in lastError without <img> retry', async () => {
  const { FakeImage, instances } = makeFakeImageClass({ failLoad: true });
  const loader = createDocumentImageLoader({
    env: { Image: FakeImage, Blob: FakeBlob },
    platform: { decodeImage: () => Promise.reject(new Error('platform leg exploded')) },
    baseUrl: BASE,
  });
  await assert.rejects(loader.load(svgDataUrl(PLAY_ICON), {}), (err) => {
    assert.match(err.message, /document image decode failed/);
    assert.match(err.message, /platform leg exploded/, 'canonical decoder cause stays first in the rejection');
    return true;
  });
  assert.equal(instances.length, 0);
  const stats = loader.getStats();
  assert.equal(stats.failed, 1);
  assert.equal(stats.imageElement, 0);
  assert.match(stats.lastError, /platform leg exploded/);
});

test('m780 doc loader ADR-037: imageElementTimeoutMs does not revive <img> leg; decoder failure fails closed', async () => {
  const { FakeImage, instances } = makeFakeImageClass({ neverSettles: true });
  const loader = createDocumentImageLoader({
    env: { Image: FakeImage, Blob: FakeBlob },
    platform: { decodeImage: () => Promise.reject(new Error('platform leg exploded')) },
    imageElementTimeoutMs: 15,
    baseUrl: BASE,
  });
  await assert.rejects(loader.load(svgDataUrl(PLAY_ICON), {}), /document image decode failed/);
  assert.equal(instances.length, 0);
  const stats = loader.getStats();
  assert.equal(stats.failed, 1);
  assert.equal(stats.imageElement, 0);
  assert.match(stats.lastError, /platform leg exploded/);
});

// ---------------------------------------------------------------------------
// SVG adapter: diagnostics, timeout, byte/URL canonical decode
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

test('m780 svg decoder ADR-037: hanging canonical decoder times out via decodeTimeoutMs instead of holding gate or using <img>', async () => {
  const { FakeImage, instances } = makeFakeImageClass({ neverSettles: true });
  const decoder = createSvgImageDecoder({
    env: { Image: FakeImage, Blob: FakeBlob, createImageBitmap: () => new Promise(() => {}) },
    decodeTimeoutMs: 15,
  });
  await assert.rejects(
    decoder(svgDataUrl(PLAY_ICON), { width: 24, height: 24, dpr: 1 }),
    (err) => {
      assert.equal(err.code, 'AIR_WEB_BOOT_IMAGE_DECODE_FAILED');
      assert.match(err.message, /svg image decode timed out after 15ms/);
      assert.equal(err.cause && err.cause.code, 'IMAGE_TIMEOUT');
      return true;
    },
  );
  assert.equal(instances.length, 0);
  const stats = decoder.getStats();
  assert.equal(stats.imageElement, 0);
  assert.equal(stats.failed, 1);
  assert.match(stats.lastError, /svg image decode timed out after 15ms/);
});

test('m780 svg decoder ADR-037: byte input goes to canonical createImageBitmap once and never <img> on failure', async () => {
  const { FakeImage, instances } = makeFakeImageClass({ naturalWidth: 24, naturalHeight: 24 });
  const bitmapInputs = [];
  const decoder = createSvgImageDecoder({
    env: {
      Image: FakeImage,
      Blob: FakeBlob,
      async createImageBitmap(input) {
        bitmapInputs.push(input);
        if (bitmapInputs.length === 1) return { width: 24, height: 24 };
        throw new Error('The source image could not be decoded.');
      },
    },
    platform: { decodeImage: () => Promise.reject(new Error('platform fallback must not run')) },
  });
  const bytes = new TextEncoder().encode(PLAY_ICON);
  const result = await decoder(bytes, { width: 24, height: 24, dpr: 1 });
  assert.equal(result.width, 24);
  assert.equal(bitmapInputs.length, 1);
  assert.ok(bitmapInputs[0] instanceof FakeBlob, 'byte input wrapped in a single Blob for canonical createImageBitmap');
  assert.equal(instances.length, 0);

  await assert.rejects(
    decoder(bytes, { width: 24, height: 24, dpr: 1 }),
    (err) => err.code === 'AIR_WEB_BOOT_IMAGE_DECODE_FAILED' && /svg image decode failed/.test(err.message),
  );
  assert.equal(instances.length, 0, 'byte decode failure never falls back to <img>');
  assert.equal(decoder.getStats().imageElement, 0);
});

test('m780 svg decoder ADR-037: raster byte input uses single Blob createImageBitmap call, no base64 <img> leg', async () => {
  const { FakeImage, instances } = makeFakeImageClass({ naturalWidth: 3, naturalHeight: 2 });
  const bitmapInputs = [];
  const decoder = createSvgImageDecoder({
    env: {
      Image: FakeImage,
      Blob: FakeBlob,
      async createImageBitmap(input) {
        bitmapInputs.push(input);
        return { width: 3, height: 2 };
      },
    },
  });
  const pngBytes = new Uint8Array([137, 80, 78, 71]);
  const result = await decoder(pngBytes, { width: 3, height: 2, dpr: 1, mime: 'image/png' });
  assert.equal(result.width, 3);
  assert.equal(bitmapInputs.length, 1);
  assert.ok(bitmapInputs[0] instanceof FakeBlob);
  assert.equal(bitmapInputs[0].type, 'image/png');
  assert.equal(instances.length, 0);
  assert.equal(decoder.getStats().imageElement, 0);
});

test('m780 svg decoder ADR-037: non-data URL string goes to canonical createImageBitmap once, never <img>', async () => {
  const { FakeImage, instances } = makeFakeImageClass({ naturalWidth: 12, naturalHeight: 12 });
  const bitmapInputs = [];
  const decoder = createSvgImageDecoder({
    env: {
      Image: FakeImage,
      Blob: FakeBlob,
      async createImageBitmap(input) {
        bitmapInputs.push(input);
        return { width: 12, height: 12 };
      },
    },
    platform: { decodeImage: () => Promise.reject(new Error('platform fallback must not run')) },
  });
  const result = await decoder('https://games.test/assets/icon.svg', { width: 12, height: 12, dpr: 1 });
  assert.equal(result.width, 12);
  assert.deepEqual(bitmapInputs, ['https://games.test/assets/icon.svg']);
  assert.equal(instances.length, 0);
  assert.equal(decoder.getStats().imageElement, 0);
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
  const { FakeImage, instances } = makeFakeImageClass({ naturalWidth: 24, naturalHeight: 24 });
  const decoder = createSvgImageDecoder({
    env: { Image: FakeImage, Blob: FakeBlob, async createImageBitmap() { return { width: 24, height: 24 }; } },
    decodeTimeoutMs: 60000,
  });
  const result = await decoder(svgDataUrl(PLAY_ICON), { width: 24, height: 24, dpr: 1 });
  assert.equal(result.width, 24);
  assert.equal(decoder.getStats().createImageBitmap, 1);
  assert.equal(decoder.getStats().imageElement, 0);
  assert.equal(instances.length, 0);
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

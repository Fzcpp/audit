// M891: clash-royale icon PNG decode media-gate stall.
//
// Diagnosis (real headless Chrome 159, serve-sample, clash site): the 8 icon
// PNGs (assets/models/icons/*.png, ~4-6KB each, 256x256) and 3 inline SVGs stay
// `pending` with `decoded 0` past the 5000ms media gate. Server side is fast
// (Node probe: 8 parallel GETs complete in ~70ms, `image/png`, keep-alive,
// correct bytes). URL resolution is correct
// (`http://127.0.0.1:<port>/game/clash-royale/assets/models/icons/<name>.png`).
// The stall is in the page legs: first-fetch/first-createImageBitmap in cold
// headless Chrome (SwiftShader) can exceed 10s, and `createDocumentImageLoader`
// had no liveness bound on its fetch/decode legs (only the `<img>` leg was
// bounded, and only when a caller passed `imageElementTimeoutMs` — boot passes
// none for the doc loader). A leg that never settles held `pending` forever;
// the gate's fail-open budget only renders frames without the images.
//
// Fix in images.mjs (this mission's scope):
//   - `options.fetchTimeoutMs` races the fetch + body-read legs; a timeout is
//     counted in `stats.fetchTimeouts` and fails closed with a `timed out`
//     cause in `lastError`/`lastFailure`.
//   - `options.decodeTimeoutMs` races every byte-decoder leg (platform / env /
//     createImageBitmap) and the post-`<img>` bitmap rasterisation, in both
//     the document loader and the SVG adapter.
//   - A fetched load whose decoder legs *timed out* (never settled) retries
//     through the off-DOM `<img>` element with the fetched bytes re-encoded to
//     a data URL whose mime is sniffed from the payload magic (PNG/JPEG/GIF/
//     WebP/SVG) instead of `application/octet-stream`, which browsers refuse.
//     Fetched loads that rejected with a real decode error keep the M780
//     behaviour (no re-encode).
//   - `undefined` budgets default to 15s (`IMAGE_LEG_TIMEOUT_DEFAULT_MS`):
//     cold first fetch/decode in headless Chrome was observed at ~10s, so the
//     default must clear cold warm-up while still bounding a wedged leg;
//     `null` disables the bound (historical behaviour). The sample runner
//     forwards explicit budgets via serve-sample/runner plumbing (see
//     test/air-sample-runner/m891-*.test.mjs) and the boot snapshot carries
//     `fetchTimeouts` for attribution.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDocumentImageLoader,
  createSvgImageDecoder,
} from '../../src/air-web-boot/images.mjs';

const BASE = 'https://games.test/game/index.html';
const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function svgDataUrl(markup) {
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(markup).replace(/'/g, '%27');
}

const PLAY_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M8 5v14l11-7z"/></svg>';

function makeFakeImageClass(behavior = {}) {
  const instances = [];
  class FakeImage {
    constructor() {
      this.onload = null;
      this.onerror = null;
      this.naturalWidth = behavior.naturalWidth === undefined ? 24 : behavior.naturalWidth;
      this.naturalHeight = behavior.naturalHeight === undefined ? 24 : behavior.naturalHeight;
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

function pngFetchResponse(bytes = PNG_MAGIC) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'image/png' },
    arrayBuffer: () => Promise.resolve(bytes.slice().buffer),
  };
}

const never = () => new Promise(() => {});

// ---------------------------------------------------------------------------
// Fetch leg bound (M891)
// ---------------------------------------------------------------------------

test('m891 doc loader: never-settling fetch times out via fetchTimeoutMs, counts fetchTimeouts and settles failed', async () => {
  const loader = createDocumentImageLoader({
    env: { fetch: never },
    fetchTimeoutMs: 20,
    baseUrl: BASE,
  });
  await assert.rejects(loader.load('assets/models/icons/unit_knight.png', {}), (err) => {
    assert.equal(err.code, 'AIR_WEB_BOOT_IMAGE_FETCH_FAILED');
    assert.match(err.message, /document image fetch timed out after 20ms/);
    assert.equal(err.cause && err.cause.code, 'IMAGE_TIMEOUT');
    return true;
  });
  const stats = loader.getStats();
  assert.equal(stats.fetchCalls, 1);
  assert.equal(stats.fetchTimeouts, 1);
  assert.equal(stats.failed, 1);
  assert.equal(stats.decodeCalls, 0, 'a timed-out fetch never reaches a decoder');
  assert.equal(loader.getPending(), 0, 'the media gate can settle after a fetch timeout');
  assert.match(stats.lastError, /timed out after 20ms/);
  assert.match(stats.lastFailure.message, /timed out/);
  assert.equal(stats.lastFailure.url, 'https://games.test/game/assets/models/icons/unit_knight.png');
});

test('m891 doc loader: slow body read (arrayBuffer never settles) is bounded by fetchTimeoutMs', async () => {
  const loader = createDocumentImageLoader({
    env: {
      fetch: () => Promise.resolve({
        ok: true,
        status: 200,
        arrayBuffer: never,
      }),
    },
    fetchTimeoutMs: 20,
    baseUrl: BASE,
  });
  await assert.rejects(loader.load('hero.png', {}), /document image fetch timed out after 20ms/);
  const stats = loader.getStats();
  assert.equal(stats.fetchTimeouts, 1);
  assert.equal(stats.failed, 1);
  assert.equal(loader.getPending(), 0);
});

test('m891 doc loader: fetchTimeoutMs does not disturb a normal fetch+decode', async () => {
  const loader = createDocumentImageLoader({
    env: { fetch: () => Promise.resolve(pngFetchResponse()) },
    platform: { decodeImage: () => Promise.resolve({ image: { id: 'ok' }, width: 256, height: 256 }) },
    fetchTimeoutMs: 5000,
    decodeTimeoutMs: 5000,
    baseUrl: BASE,
  });
  const ok = await loader.load('assets/models/icons/unit_knight.png', {});
  assert.equal(ok.width, 256);
  const stats = loader.getStats();
  assert.equal(stats.decoded, 1);
  assert.equal(stats.fetchTimeouts, 0);
  assert.equal(stats.failed, 0);
});

// ---------------------------------------------------------------------------
// Decode leg bound: fail-closed timeout, never <img> retry (ADR-037)
// ---------------------------------------------------------------------------

test('m891 doc loader ADR-037: never-settling canonical byte decoder times out fail-closed without <img> retry', async () => {
  const { FakeImage, instances } = makeFakeImageClass({ naturalWidth: 256, naturalHeight: 256 });
  let platformCalls = 0;
  let bitmapCalls = 0;
  const loader = createDocumentImageLoader({
    env: {
      Image: FakeImage,
      Blob: FakeBlob,
      fetch: () => Promise.resolve(pngFetchResponse()),
      createImageBitmap: () => { bitmapCalls += 1; return never(); },
    },
    platform: {
      decodeImage: () => { platformCalls += 1; return never(); },
    },
    decodeTimeoutMs: 20,
    baseUrl: BASE,
  });
  await assert.rejects(loader.load('assets/models/icons/unit_knight.png', {}), (err) => {
    assert.equal(err.code, 'AIR_WEB_BOOT_IMAGE_DECODE_FAILED');
    assert.equal(err.message, 'document image decode timed out after 20ms');
    assert.equal(err.cause && err.cause.code, 'IMAGE_TIMEOUT');
    return true;
  });
  assert.equal(platformCalls, 1, 'canonical platform.decodeImage invoked exactly once');
  assert.equal(bitmapCalls, 0, 'never falls back to env.createImageBitmap after platform timeout');
  assert.equal(instances.length, 0, 'never constructs <img> retry after decoder timeout');
  const stats = loader.getStats();
  assert.equal(stats.imageElement, 0);
  assert.equal(stats.decoded, 0);
  assert.equal(stats.failed, 1);
  assert.equal(loader.getPending(), 0);
});

test('m891 doc loader ADR-037: decoder timeout settles failed with timeout cause and imageElement stays 0', async () => {
  const { FakeImage, instances } = makeFakeImageClass({ failLoad: true });
  const loader = createDocumentImageLoader({
    env: {
      Image: FakeImage,
      Blob: FakeBlob,
      fetch: () => Promise.resolve(pngFetchResponse()),
      createImageBitmap: never,
    },
    platform: { decodeImage: never },
    decodeTimeoutMs: 20,
    imageElementTimeoutMs: 20,
    baseUrl: BASE,
  });
  await assert.rejects(loader.load('assets/models/icons/unit_knight.png', {}), (err) => {
    assert.equal(err.code, 'AIR_WEB_BOOT_IMAGE_DECODE_FAILED');
    assert.match(err.message, /document image decode timed out after 20ms/);
    assert.equal(err.cause && err.cause.code, 'IMAGE_TIMEOUT', 'timeout cause preserved');
    return true;
  });
  assert.equal(instances.length, 0);
  const stats = loader.getStats();
  assert.equal(stats.failed, 1);
  assert.equal(stats.imageElement, 0);
  assert.match(stats.lastError, /timed out/);
  assert.equal(loader.getPending(), 0);
});

test('m891 doc loader: fetched bytes that reject with a real decode error do NOT re-encode into the <img> leg (M780 preserved)', async () => {
  const { FakeImage, instances } = makeFakeImageClass({ naturalWidth: 8, naturalHeight: 8 });
  const loader = createDocumentImageLoader({
    env: {
      Image: FakeImage,
      fetch: () => Promise.resolve(pngFetchResponse()),
    },
    platform: { decodeImage: () => Promise.reject(new Error('decode exploded')) },
    decodeTimeoutMs: 5000,
    baseUrl: BASE,
  });
  await assert.rejects(loader.load('remote.png', {}), /document image decode failed.*decode exploded/);
  assert.equal(instances.length, 0, 'real decode rejections stop at the byte decoders');
  assert.equal(loader.getStats().imageElement, 0);
});

test('m891 doc loader ADR-037: never-settling decode with no element leg settles failed instead of holding pending', async () => {
  const loader = createDocumentImageLoader({
    env: { fetch: () => Promise.resolve(pngFetchResponse()) },
    platform: { decodeImage: never },
    decodeTimeoutMs: 20,
    baseUrl: BASE,
  });
  await assert.rejects(loader.load('assets/models/icons/unit_archer.png', {}), /document image decode timed out after 20ms/);
  assert.equal(loader.getPending(), 0);
  assert.equal(loader.getStats().failed, 1);
  assert.match(loader.getStats().lastError, /timed out/);
});

test('m891 doc loader ADR-037: data-URL load with never-settling decoders times out and fails closed without fallback', async () => {
  let bitmapCalls = 0;
  const loader = createDocumentImageLoader({
    env: { Blob: FakeBlob, createImageBitmap: () => { bitmapCalls += 1; return never(); } },
    platform: { decodeImage: never },
    decodeTimeoutMs: 20,
    baseUrl: BASE,
  });
  await assert.rejects(loader.load(svgDataUrl(PLAY_ICON), {}), (err) => {
    assert.equal(err.code, 'AIR_WEB_BOOT_IMAGE_DECODE_FAILED');
    assert.match(err.message, /document image decode timed out after 20ms/);
    assert.match(err.message, /timed out/);
    return true;
  });
  assert.equal(bitmapCalls, 0, 'env.createImageBitmap is not used as fallback after platform timeout');
  const stats = loader.getStats();
  assert.equal(stats.dataUrlCalls, 1);
  assert.equal(stats.failed, 1);
  assert.equal(loader.getPending(), 0);
});

test('m891 doc loader: fetchTimeoutMs null keeps explicit unbounded pending behaviour', async () => {
  const loader = createDocumentImageLoader({
    env: { fetch: never },
    fetchTimeoutMs: null,
    decodeTimeoutMs: null,
    baseUrl: BASE,
  });
  let settledErr = null;
  const pendingLoad = loader.load('assets/models/icons/unit_knight.png', {});
  pendingLoad.then(() => { settledErr = 'resolved'; }, (err) => { settledErr = err; });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(settledErr, null, 'explicit null budget neither resolves nor rejects within 60ms');
  assert.equal(loader.getPending(), 1, 'explicit null budget keeps pending behaviour');
  assert.equal(loader.getStats().decoded, 0);
  assert.equal(loader.getStats().failed, 0);
  assert.equal(loader.getStats().fetchTimeouts, 0);
});

// ---------------------------------------------------------------------------
// SVG adapter decode bound (M891)
// ---------------------------------------------------------------------------

test('m891 svg decoder ADR-037: never-settling canonical createImageBitmap times out without platform or <img> fallback', async () => {
  const { FakeImage, instances } = makeFakeImageClass({ naturalWidth: 64, naturalHeight: 64 });
  let platformCalls = 0;
  const decoder = createSvgImageDecoder({
    env: {
      Image: FakeImage,
      Blob: FakeBlob,
      createImageBitmap: (input) => {
        if (input instanceof FakeImage) return Promise.resolve({ width: 64, height: 64 });
        return never();
      },
    },
    platform: { decodeImage: () => { platformCalls += 1; return never(); } },
    decodeTimeoutMs: 20,
  });
  await assert.rejects(decoder(svgDataUrl(PLAY_ICON), { width: 64, height: 64, dpr: 1 }), (err) => {
    assert.equal(err.code, 'AIR_WEB_BOOT_IMAGE_DECODE_FAILED');
    assert.equal(err.message, 'svg image decode timed out after 20ms');
    assert.equal(err.cause && err.cause.code, 'IMAGE_TIMEOUT');
    return true;
  });
  assert.equal(instances.length, 0);
  assert.equal(platformCalls, 0, 'platform.decodeImage is not a fallback when createImageBitmap times out');
  assert.equal(decoder.getStats().imageElement, 0);
  assert.equal(decoder.getStats().failed, 1);
});

test('m891 svg decoder ADR-037: decoder timeout settles failed with timeout cause and never <img>', async () => {
  const { FakeImage, instances } = makeFakeImageClass({ neverSettles: true });
  const decoder = createSvgImageDecoder({
    env: { Image: FakeImage, Blob: FakeBlob, createImageBitmap: never },
    platform: { decodeImage: never },
    decodeTimeoutMs: 20,
    imageElementTimeoutMs: 20,
  });
  await assert.rejects(
    decoder(svgDataUrl(PLAY_ICON), { width: 24, height: 24, dpr: 1 }),
    (err) => {
      assert.equal(err.code, 'AIR_WEB_BOOT_IMAGE_DECODE_FAILED');
      assert.match(err.message, /^svg image decode timed out after 20ms$/);
      assert.equal(err.cause && err.cause.code, 'IMAGE_TIMEOUT');
      return true;
    },
  );
  assert.equal(instances.length, 0);
  const stats = decoder.getStats();
  assert.equal(stats.failed, 1);
  assert.match(stats.lastError, /timed out/);
});

test('m891 svg decoder: fast legs are unaffected by the decode budget', async () => {
  const decoder = createSvgImageDecoder({
    env: {
      async createImageBitmap() { return { width: 24, height: 24 }; },
    },
    decodeTimeoutMs: 5000,
  });
  const result = await decoder(svgDataUrl(PLAY_ICON), { width: 24, height: 24, dpr: 1 });
  assert.equal(result.width, 24);
  assert.equal(decoder.getStats().createImageBitmap, 1);
  assert.equal(decoder.getStats().failed, 0);
});

// M711: boxhead inline SVG raster decode regressions.
//
// M696 survey observed boxhead with images.svg.error=14 (every inline SVG
// failed with "decodeImage failed") while document <img> data-URL decodes
// succeeded. Root cause (verified in headless Chrome 159): createImageBitmap
// rejects Blob inputs (SVG and PNG alike) with InvalidStateError, while the
// same bytes decode through an <img> element. createSvgImageDecoder must
// therefore fall back to an off-DOM <img> load + createImageBitmap(img).

import test from 'node:test';
import assert from 'node:assert/strict';
import { createSvgImageDecoder } from '../../src/air-web-boot/images.mjs';
import { readFileSync } from 'node:fs';
import { createSvgRasterCache } from '../../src/air-svg/raster-cache.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';

function makeDoc() {
  return createVirtualDocument();
}

function parseSvg(doc, html) {
  const host = doc.createElement('div');
  host.innerHTML = html;
  const svg = host.firstChild;
  if (!svg) throw new Error(`parseSvg: no element parsed from ${html}`);
  return svg;
}

// Faithful boxhead shapes from games/boxhead/ui/core.js `BH.icon` / `BH.logo`.
const BH_ICONS = {
  play: '<path d="M8 5v14l11-7z"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1"/>',
  keys: '<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/>',
};
function bhIcon(name) {
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + BH_ICONS[name] + '</svg>';
}
const BH_LOGO = '<svg viewBox="-0.5 -0.5 34.2 18.7" role="img" aria-label="BOXHEAD">'
  + '<path d="M0 0h6v1.04h-6z" transform="translate(1.61 1.61)" fill="#7a1511"/>'
  + '<path d="M0 0h6v1.04h-6z" transform="translate(0.23 0.23)" fill="#c22b22"/>'
  + '<path d="M0 0h6v1.04h-6z" fill="#f4f0e6"/></svg>';

function svgDataUrl(markup) {
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(markup).replace(/'/g, '%27');
}

// Fake off-DOM image element: assigning `src` starts the load; handlers fire
// on a microtask exactly like the real asynchronous load event.
function makeCachedFakeImageClass(behavior = {}) {
  const instances = [];
  class FakeImage {
    constructor() {
      this.onload = null;
      this.onerror = null;
      this.naturalWidth = behavior.naturalWidth === undefined ? 24 : behavior.naturalWidth;
      this.naturalHeight = behavior.naturalHeight === undefined ? 24 : behavior.naturalHeight;
      this.complete = true;
      instances.push(this);
    }

    set src(value) { this._src = value; }

    get src() { return this._src || ''; }
  }
  return { FakeImage, instances };
}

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

test('m711: Blob createImageBitmap rejection (headless Chrome) falls back to <img> rasterize', async () => {
  const { FakeImage, instances } = makeFakeImageClass({ naturalWidth: 24, naturalHeight: 24 });
  const bitmapCalls = [];
  const decoder = createSvgImageDecoder({
    env: {
      Image: FakeImage,
      Blob: class FakeBlob { constructor(parts, opts) { this.parts = parts; this.type = opts && opts.type; } },
      async createImageBitmap(input) {
        bitmapCalls.push(input);
        if (input instanceof FakeImage) return { width: input.naturalWidth, height: input.naturalHeight, viaImg: true };
        throw new DOMException('The source image could not be decoded.', 'InvalidStateError');
      },
    },
    platform: {
      decodeImage() { throw new Error('platform bitmap leg must also fail like the host'); },
    },
  });

  const result = await decoder(svgDataUrl(bhIcon('play')), { width: 24, height: 24, dpr: 1 });
  assert.equal(result.width, 24);
  assert.equal(result.height, 24);
  assert.equal(result.image.viaImg, true);
  assert.equal(instances.length, 1);
  assert.ok(instances[0].src.startsWith('data:image/svg+xml'));
  assert.equal(bitmapCalls.length, 2, 'Blob attempt then img rasterize');
  const stats = decoder.getStats();
  assert.equal(stats.imageElement, 1);
  assert.equal(stats.createImageBitmap, 0);
  assert.equal(stats.failed, 0);
});

test('m711: without createImageBitmap the decoded <img> element itself is the image', async () => {
  const { FakeImage, instances } = makeFakeImageClass({ naturalWidth: 48, naturalHeight: 48 });
  const decoder = createSvgImageDecoder({ env: { Image: FakeImage } });
  const result = await decoder(svgDataUrl(bhIcon('gear')), { width: 24, height: 24, dpr: 1 });
  assert.equal(result.image, instances[0]);
  assert.equal(result.width, 48);
  assert.equal(result.height, 48);
  assert.equal(decoder.getStats().imageElement, 1);
});

test('m711: <img> without natural size falls back to the requested raster size', async () => {
  const { FakeImage } = makeFakeImageClass({ naturalWidth: 0, naturalHeight: 0 });
  const decoder = createSvgImageDecoder({ env: { Image: FakeImage } });
  const result = await decoder(svgDataUrl(bhIcon('keys')), { width: 36, height: 36, dpr: 1 });
  assert.equal(result.width, 36);
  assert.equal(result.height, 36);
  assert.equal(decoder.getStats().imageElement, 1);
});

test('m711: <img> load failure still fails closed with svg image decode failed', async () => {
  const { FakeImage } = makeFakeImageClass({ failLoad: true });
  const decoder = createSvgImageDecoder({
    env: {
      Image: FakeImage,
      async createImageBitmap() { throw new Error('The source image could not be decoded.'); },
    },
  });
  await assert.rejects(
    decoder(svgDataUrl(bhIcon('play')), { width: 24, height: 24, dpr: 1 }),
    /svg image decode failed/,
  );
  const stats = decoder.getStats();
  assert.equal(stats.imageElement, 0);
  assert.equal(stats.failed, 1);
});

test('m711: successful Blob createImageBitmap stays preferred and never constructs an <img>', async () => {
  const { FakeImage, instances } = makeFakeImageClass();
  const decoder = createSvgImageDecoder({
    env: {
      Image: FakeImage,
      Blob: class FakeBlob { constructor(parts, opts) { this.parts = parts; this.type = opts && opts.type; } },
      async createImageBitmap(input) {
        assert.ok(input instanceof Object && !(input instanceof FakeImage));
        return { width: 24, height: 24 };
      },
    },
  });
  const result = await decoder(svgDataUrl(bhIcon('play')), { width: 24, height: 24, dpr: 1 });
  assert.equal(result.width, 24);
  assert.equal(instances.length, 0);
  assert.equal(decoder.getStats().createImageBitmap, 1);
  assert.equal(decoder.getStats().imageElement, 0);
});

test('m711: boxhead icon + logo shapes rasterize end-to-end when Blob bitmaps are rejected', async () => {
  const { FakeImage } = makeFakeImageClass({ naturalWidth: 96, naturalHeight: 96 });
  const decoder = createSvgImageDecoder({
    env: {
      Image: FakeImage,
      Blob: class FakeBlob { constructor(parts, opts) { this.parts = parts; this.type = opts && opts.type; } },
      async createImageBitmap(input) {
        if (input instanceof FakeImage) return { width: input.naturalWidth, height: input.naturalHeight };
        throw new Error('The source image could not be decoded.');
      },
    },
    platform: {
      decodeImage() { throw new Error('The source image could not be decoded.'); },
    },
  });
  const svgCore = loadCoreWasm({
    wasmBytes: new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))),
    abi: 5,
  });
  const cache = createSvgRasterCache({ decodeImage: decoder, svgCore });
  const doc = makeDoc();
  for (const name of Object.keys(BH_ICONS)) {
    const svg = parseSvg(doc, bhIcon(name));
    const raster = await cache.rasterize(svg);
    assert.equal(raster.width, 96, `${name} icon decoded size`);
    assert.ok(raster.key.includes('24x24@1'), `${name} cache key carries logical size`);
  }
  const logoSvg = parseSvg(doc, BH_LOGO);
  const logo = await cache.rasterize(logoSvg);
  assert.equal(logo.width, 96);
  assert.ok(logo.key.includes('34.2x18.7@1'), 'logo cache key carries fractional viewBox size');
  assert.equal(decoder.getStats().imageElement, 4);
  assert.equal(decoder.getStats().failed, 0);
});

test('m711: already-complete cached <img> (no load event) still decodes', async () => {
  const { FakeImage, instances } = makeCachedFakeImageClass({ naturalWidth: 24, naturalHeight: 24 });
  const decoder = createSvgImageDecoder({ env: { Image: FakeImage } });
  const result = await decoder(svgDataUrl(bhIcon('play')), { width: 24, height: 24, dpr: 1 });
  assert.equal(result.image, instances[0]);
  assert.equal(result.width, 24);
  assert.equal(decoder.getStats().imageElement, 1);
});

test('m711: hostile env getters degrade to window.Image / requested size', async () => {
  const { FakeImage } = makeFakeImageClass({ naturalWidth: 0, naturalHeight: 0 });
  const env = { window: { Image: FakeImage } };
  Object.defineProperty(env, 'Image', { get() { throw new Error('hostile Image getter'); } });
  const decoder = createSvgImageDecoder({ env });
  const request = {};
  Object.defineProperty(request, 'width', { get() { throw new Error('hostile width getter'); } });
  Object.defineProperty(request, 'height', { value: 24 });
  await assert.rejects(
    decoder(svgDataUrl(bhIcon('play')), request),
    /svg image decode failed/,
  );
  const ok = await decoder(svgDataUrl(bhIcon('play')), { width: 24, height: 24, dpr: 1 });
  assert.equal(ok.width, 24);
  assert.equal(ok.height, 24);
});

test('m711: throwing <img> constructor fails closed without corrupting stats', async () => {
  class ThrowingImage { constructor() { throw new Error('image constructor unavailable'); } }
  const decoder = createSvgImageDecoder({ env: { Image: ThrowingImage } });
  await assert.rejects(
    decoder(svgDataUrl(bhIcon('play')), { width: 24, height: 24, dpr: 1 }),
    /svg image decode failed: image constructor unavailable/,
  );
  assert.equal(decoder.getStats().failed, 1);
  assert.equal(decoder.getStats().imageElement, 0);
});

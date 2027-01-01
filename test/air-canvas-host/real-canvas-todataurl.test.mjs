import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const DIST_V5_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const distV5Instance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(DIST_V5_URL)))),
  {},
);
const valueCoreAdapter = createValueCoreAdapter({
  exports: distV5Instance.exports,
  memory: distV5Instance.exports.memory,
});
const priorValueCoreProvider = getValueCoreAdapterProvider();

before(() => {
  setValueCoreAdapterProvider(valueCoreAdapter);
});
after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});
import { createCanvasBackend } from '../../src/air-canvas-host/canvas-backend.mjs';
import { CANVAS_HOST_ERROR_CODES as CODES } from '../../src/air-canvas-host/errors.mjs';
import {
  createFakeHostCanvas,
  createFakeHostCanvasFactory,
  createVirtualCanvasElement,
} from './helpers.mjs';

function makeFakeDocument() {
  const created = [];
  return {
    created,
    createElement(tag) {
      assert.equal(tag, 'canvas');
      const c = createFakeHostCanvas(300, 150);
      created.push(c);
      return c;
    },
  };
}

function makeOffscreenCanvasLike(width = 64, height = 64) {
  const canvas = {
    width,
    height,
    getContextCalls: [],
    convertToBlob() {
      return Promise.resolve({});
    },
    getContext(kind, attrs) {
      this.getContextCalls.push({ kind, attrs });
      return {
        canvas: this,
        fillRectCalls: 0,
        fillRect() { this.fillRectCalls += 1; },
        getImageData(x, y, w, h) {
          return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
        },
        putImageData() {},
        drawImage() {},
      };
    },
  };
  return canvas;
}

test('M559 env with both realDocument and OffscreenCanvas prefers the real canvas so toDataURL works synchronously', () => {
  const fakeDoc = makeFakeDocument();
  class FakeOffscreen {
    constructor(w, h) { this.width = w; this.height = h; }
    getContext(kind) { return kind === '2d' ? { canvas: this, fillRect() {} } : null; }
  }
  const backend = createCanvasBackend({
    env: { realDocument: fakeDoc, OffscreenCanvas: FakeOffscreen },
  });
  const el = createVirtualCanvasElement({ width: 120, height: 80 });

  const ctx = backend.getContext(el, '2d');
  assert.ok(ctx);
  assert.equal(ctx.canvas, fakeDoc.created[0], 'backing came from realDocument, not OffscreenCanvas');
  assert.equal(fakeDoc.created.length, 1);

  ctx.fillRect(0, 0, 10, 10);
  const url = backend.toDataURL(el, 'image/png');
  assert.match(url, /^data:image\/png;base64,/);
  assert.equal(backend.getStats().toDataURLFallbackEncodes, 0, 'synchronous encode on the primary backing');
});

test('M559 preferOffscreen:true restores OffscreenCanvas-first factory and toDataURL keeps the structured unsupported error without a real factory', () => {
  const fakeDoc = makeFakeDocument();
  class FakeOffscreen {
    constructor(w, h) {
      this.width = w;
      this.height = h;
      this.raw = { canvas: this, fillRect() {}, getImageData(x, y, w2, h2) { return { data: new Uint8ClampedArray(w2 * h2 * 4), width: w2, height: h2 }; } };
    }
    getContext(kind) { return kind === '2d' ? this.raw : null; }
    convertToBlob() { return Promise.resolve({}); }
  }
  const instances = [];
  class TrackedOffscreen extends FakeOffscreen {
    constructor(w, h) { super(w, h); instances.push(this); }
  }
  const backend = createCanvasBackend({
    env: { realDocument: fakeDoc, OffscreenCanvas: TrackedOffscreen },
    preferOffscreen: true,
  });
  const el = createVirtualCanvasElement({ width: 64, height: 64 });

  const ctx = backend.getContext(el, '2d');
  assert.ok(ctx);
  assert.equal(instances.length, 1, 'OffscreenCanvas used first under preferOffscreen');

  // The env still exposes a document factory, so toDataURL falls back to a copied
  // real backing instead of throwing.
  const url = backend.toDataURL(el, 'image/png');
  assert.match(url, /^data:image\/png;base64,/);
  assert.equal(backend.getStats().toDataURLFallbackEncodes, 1);
});

test('M559 OffscreenCanvas-only env without any real factory still throws TO_DATA_URL_UNSUPPORTED', () => {
  class FakeOffscreen {
    constructor(w, h) { this.width = w; this.height = h; }
    getContext(kind) { return kind === '2d' ? { canvas: this, fillRect() {} } : null; }
    convertToBlob() { return Promise.resolve({}); }
  }
  const backend = createCanvasBackend({ env: { OffscreenCanvas: FakeOffscreen } });
  const el = createVirtualCanvasElement({ width: 32, height: 32 });
  backend.getContext(el, '2d');
  assert.throws(
    () => backend.toDataURL(el, 'image/png'),
    (err) => err.code === CODES.TO_DATA_URL_UNSUPPORTED && /OffscreenCanvas/.test(err.message),
  );
});

test('M559 toDataURL copies an OffscreenCanvas drawing into a real backing via getImageData/putImageData when env has a document', () => {
  const offscreen = makeOffscreenCanvasLike(64, 64);
  const fakeDoc = makeFakeDocument();
  const backend = createCanvasBackend({
    createHostCanvas: () => offscreen,
    env: { realDocument: fakeDoc },
  });
  const el = createVirtualCanvasElement({ width: 64, height: 64 });

  const ctx = backend.getContext(el, '2d');
  ctx.fillRect(0, 0, 5, 5);

  const url1 = backend.toDataURL(el, 'image/png');
  assert.match(url1, /^data:image\/png;base64,/);
  assert.equal(fakeDoc.created.length, 1, 'one real encode backing minted');
  assert.equal(fakeDoc.created[0].toDataURLCalls.length, 1);
  assert.equal(backend.getStats().toDataURLFallbackEncodes, 1);

  const url2 = backend.toDataURL(el, 'image/jpeg', 0.5);
  assert.match(url2, /^data:image\/jpeg;base64,/);
  assert.equal(fakeDoc.created.length, 1, 'encode backing reused across calls');
  assert.equal(fakeDoc.created[0].toDataURLCalls.length, 2);
  assert.equal(fakeDoc.created[0].toDataURLCalls[1].type, 'image/jpeg');
  assert.equal(fakeDoc.created[0].toDataURLCalls[1].quality, 0.5);
  assert.equal(backend.getStats().toDataURLFallbackEncodes, 2);
});

test('M559 toDataURL fallback uses drawImage when the source context lacks getImageData', () => {
  const created = [];
  class OffscreenNoReadback {
    constructor(w, h) { this.width = w; this.height = h; }
    getContext(kind) {
      // No getImageData on purpose: the fallback must drawImage instead.
      return kind === '2d' ? { canvas: this, fillRect() {}, drawImage() {} } : null;
    }
    convertToBlob() { return Promise.resolve({}); }
  }
  const backend = createCanvasBackend({
    createHostCanvas: (w, h) => new OffscreenNoReadback(w, h),
    createRealCanvas: (w, h) => {
      const c = createFakeHostCanvas(w, h);
      created.push(c);
      return c;
    },
  });
  const el = createVirtualCanvasElement({ width: 48, height: 48 });
  backend.getContext(el, '2d');
  const url = backend.toDataURL(el, 'image/png');
  assert.match(url, /^data:image\/png;base64,/);
  assert.equal(created.length, 1);
  assert.equal(created[0].contexts2d[0].ops.filter((op) => op.name === 'drawImage').length, 1);
});

test('M559 explicit createHostCanvas returning OffscreenCanvas-like plus createRealCanvas option encodes via fallback', () => {
  const offscreen = makeOffscreenCanvasLike(40, 30);
  const realCalls = [];
  const backend = createCanvasBackend({
    createHostCanvas: () => offscreen,
    createRealCanvas: (w, h) => {
      realCalls.push({ w, h });
      return createFakeHostCanvas(w, h);
    },
  });
  const el = createVirtualCanvasElement({ width: 40, height: 30 });
  backend.getContext(el, '2d');
  const url = backend.toDataURL(el);
  assert.match(url, /^data:image\/png;base64,/);
  assert.deepEqual(realCalls, [{ w: 40, h: 30 }]);
});

test('M559 options.documentRef provides the real backing factory for both drawing and toDataURL fallback', () => {
  const fakeDoc = makeFakeDocument();
  const backend = createCanvasBackend({ documentRef: fakeDoc });
  const el = createVirtualCanvasElement({ width: 90, height: 60 });
  const ctx = backend.getContext(el, '2d');
  assert.equal(ctx.canvas, fakeDoc.created[0]);
  assert.match(backend.toDataURL(el), /^data:image\/png;base64,/);
});

test('M559 env.createCanvas is preferred over OffscreenCanvas when both exist (real canvas first)', () => {
  const real = [];
  class FakeOffscreen {
    constructor(w, h) { this.width = w; this.height = h; }
    getContext(kind) { return kind === '2d' ? { canvas: this, fillRect() {} } : null; }
  }
  const backend = createCanvasBackend({
    env: {
      createCanvas: (w, h) => {
        const c = createFakeHostCanvas(w, h);
        real.push(c);
        return c;
      },
      OffscreenCanvas: FakeOffscreen,
    },
  });
  const el = createVirtualCanvasElement({ width: 33, height: 22 });
  const ctx = backend.getContext(el, '2d');
  assert.equal(ctx.canvas, real[0]);
  assert.match(backend.toDataURL(el), /^data:/);
});

test('M559 toDataURL still throws TO_DATA_URL_UNSUPPORTED when the real factory mints a canvas without toDataURL', () => {
  const offscreen = makeOffscreenCanvasLike(20, 20);
  const backend = createCanvasBackend({
    createHostCanvas: () => offscreen,
    createRealCanvas: (w, h) => ({ width: w, height: h, getContext: () => ({ drawImage() {} }) }),
  });
  const el = createVirtualCanvasElement({ width: 20, height: 20 });
  backend.getContext(el, '2d');
  assert.throws(
    () => backend.toDataURL(el),
    (err) => err.code === CODES.TO_DATA_URL_UNSUPPORTED,
  );
});

test('M559 toDataURL fallback failure (pixel copy throws) keeps TO_DATA_URL_UNSUPPORTED instead of leaking the copy error', () => {
  const offscreen = {
    width: 16,
    height: 16,
    getContext() {
      return {
        canvas: this,
        fillRect() {},
        getImageData() { throw new Error('readback blocked'); },
        putImageData() {},
      };
    },
    convertToBlob() { return Promise.resolve({}); },
  };
  const backend = createCanvasBackend({
    createHostCanvas: () => offscreen,
    createRealCanvas: (w, h) => createFakeHostCanvas(w, h),
  });
  const el = createVirtualCanvasElement({ width: 16, height: 16 });
  backend.getContext(el, '2d');
  assert.throws(
    () => backend.toDataURL(el),
    (err) => err.code === CODES.TO_DATA_URL_UNSUPPORTED,
  );
  assert.equal(backend.getStats().toDataURLFallbackEncodes, 0);
});

test('M559 primary backing with toDataURL is unaffected by the fallback (no encode canvas minted)', () => {
  const factory = createFakeHostCanvasFactory();
  let realCalls = 0;
  const backend = createCanvasBackend({
    createHostCanvas: factory,
    createRealCanvas: (w, h) => {
      realCalls += 1;
      return createFakeHostCanvas(w, h);
    },
  });
  const el = createVirtualCanvasElement({ width: 100, height: 50 });
  backend.getContext(el, '2d');
  const url = backend.toDataURL(el, 'image/webp', 0.9);
  assert.match(url, /^data:image\/webp;base64,/);
  assert.equal(realCalls, 0, 'fallback factory untouched when primary backing encodes directly');
  assert.equal(backend.getStats().toDataURLFallbackEncodes, 0);
});

// ---- Round-1 review regressions (P2-4) ----

test('M559-R1 P2-4 preferOffscreen:true with only env.createCanvas still uses it (no FACTORY_MISSING)', () => {
  const real = [];
  const backend = createCanvasBackend({
    env: {
      createCanvas: (w, h) => {
        const c = createFakeHostCanvas(w, h);
        real.push(c);
        return c;
      },
    },
    preferOffscreen: true,
  });
  const el = createVirtualCanvasElement({ width: 40, height: 25 });
  const ctx = backend.getContext(el, '2d');
  assert.ok(ctx, 'preferOffscreen must not disable the only available factory');
  assert.equal(ctx.canvas, real[0]);
  assert.match(backend.toDataURL(el), /^data:image\/png;base64,/);
});

test('M559-R1 P2-4 options.createRealCanvas alone (no env) provides the drawing factory', () => {
  const real = [];
  const backend = createCanvasBackend({
    createRealCanvas: (w, h) => {
      const c = createFakeHostCanvas(w, h);
      real.push(c);
      return c;
    },
  });
  const el = createVirtualCanvasElement({ width: 50, height: 30 });
  const ctx = backend.getContext(el, '2d');
  assert.ok(ctx, 'options.createRealCanvas must join the main factory chain');
  assert.equal(ctx.canvas, real[0]);
  assert.match(backend.toDataURL(el), /^data:/);
});

test('M559-R1 P2-4 options.documentRef beats env.OffscreenCanvas like env.document does (real canvas first)', () => {
  const fakeDoc = makeFakeDocument();
  class FakeOffscreen {
    constructor(w, h) { this.width = w; this.height = h; }
    getContext(kind) { return kind === '2d' ? { canvas: this, fillRect() {} } : null; }
  }
  const backend = createCanvasBackend({
    env: { OffscreenCanvas: FakeOffscreen },
    documentRef: fakeDoc,
  });
  const el = createVirtualCanvasElement({ width: 70, height: 45 });
  const ctx = backend.getContext(el, '2d');
  assert.equal(ctx.canvas, fakeDoc.created[0], 'options.documentRef wins over env.OffscreenCanvas');
  assert.match(backend.toDataURL(el), /^data:image\/png;base64,/);
  assert.equal(backend.getStats().toDataURLFallbackEncodes, 0);
});

test('M559-R1 P2-4 options.createRealCanvas wins over env.OffscreenCanvas (same tier as env equivalents)', () => {
  const real = [];
  class FakeOffscreen {
    constructor(w, h) { this.width = w; this.height = h; }
    getContext(kind) { return kind === '2d' ? { canvas: this, fillRect() {} } : null; }
  }
  const backend = createCanvasBackend({
    env: { OffscreenCanvas: FakeOffscreen },
    createRealCanvas: (w, h) => {
      const c = createFakeHostCanvas(w, h);
      real.push(c);
      return c;
    },
  });
  const el = createVirtualCanvasElement({ width: 60, height: 20 });
  const ctx = backend.getContext(el, '2d');
  assert.equal(ctx.canvas, real[0]);
});

test('M559-R1 P2-4 preferOffscreen:true with options.offscreenCanvasCtor still prefers Offscreen over env.createCanvas', () => {
  const real = [];
  class OptsOffscreen {
    constructor(w, h) {
      this.width = w;
      this.height = h;
      this.raw = { canvas: this, fillRect() {}, getImageData(x, y, w2, h2) { return { data: new Uint8ClampedArray(w2 * h2 * 4), width: w2, height: h2 }; } };
    }
    getContext(kind) { return kind === '2d' ? this.raw : null; }
    convertToBlob() { return Promise.resolve({}); }
  }
  const backend = createCanvasBackend({
    env: {
      createCanvas: (w, h) => {
        const c = createFakeHostCanvas(w, h);
        real.push(c);
        return c;
      },
    },
    offscreenCanvasCtor: OptsOffscreen,
    preferOffscreen: true,
  });
  const el = createVirtualCanvasElement({ width: 36, height: 36 });
  const ctx = backend.getContext(el, '2d');
  assert.ok(ctx);
  assert.notEqual(ctx.canvas, real[0], 'Offscreen stays first under preferOffscreen when one exists');
  // env.createCanvas remains the real-canvas fallback factory for toDataURL encoding.
  assert.match(backend.toDataURL(el), /^data:image\/png;base64,/);
  assert.equal(real.length, 1);
});

test('M559 resize after fallback encode resizes the reused encode backing and re-encodes at the new size', () => {
  const offscreen = makeOffscreenCanvasLike(64, 64);
  const fakeDoc = makeFakeDocument();
  const backend = createCanvasBackend({
    createHostCanvas: () => offscreen,
    env: { document: fakeDoc },
  });
  const el = createVirtualCanvasElement({ width: 64, height: 64 });
  backend.getContext(el, '2d');
  backend.toDataURL(el);
  assert.equal(fakeDoc.created[0].width, 64);

  el.setAttribute('width', '128');
  el.setAttribute('height', '96');
  // Offscreen backing itself is also synced by ensureHostCanvas on toDataURL.
  backend.toDataURL(el);
  assert.equal(fakeDoc.created.length, 1, 'same encode backing reused');
  assert.equal(fakeDoc.created[0].width, 128);
  assert.equal(fakeDoc.created[0].height, 96);
});

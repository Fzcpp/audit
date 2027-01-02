import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createCanvasBackend, CANVAS_DEFAULT_WIDTH, CANVAS_DEFAULT_HEIGHT } from '../../src/air-canvas-host/canvas-backend.mjs';
import { CANVAS_HOST_ERROR_CODES as CODES } from '../../src/air-canvas-host/errors.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  createFakeHostCanvas,
  createFakeHostCanvasFactory,
  createVirtualCanvasElement,
} from './helpers.mjs';

const DIST_V5_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const distV5Exports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(DIST_V5_URL)))),
  {},
).exports;
const priorValueCoreProvider = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(
  createValueCoreAdapter({ exports: distV5Exports, memory: distV5Exports.memory }),
);
after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

test('2d context is created lazily with default 300x150 size and cached per element', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ id: 'main', tagName: 'CANVAS' });

  assert.equal(factory.calls.length, 0, 'factory not called before getContext');
  const ctx1 = backend.getContext(el, '2d');
  const ctx2 = backend.getContext(el, '2d', { alpha: false });

  assert.ok(ctx1, '2d context returned');
  assert.equal(ctx1, ctx2, 'same cached context instance on repeated calls');
  assert.equal(ctx1.canvas, factory.created[0], 'context.canvas points to host canvas');
  assert.equal(factory.calls.length, 1, 'host canvas created once');
  assert.equal(factory.calls[0].width, CANVAS_DEFAULT_WIDTH);
  assert.equal(factory.calls[0].height, CANVAS_DEFAULT_HEIGHT);
  assert.equal(factory.calls[0].element, el);
  assert.equal(factory.created[0].width, 300);
  assert.equal(factory.created[0].height, 150);
  assert.equal(factory.created[0].context2dAttempts, 1, 'host getContext called only once');
});

test('element width/height attributes size the host canvas, and changes propagate on next getContext', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 640, height: 360 });

  const ctx = backend.getContext(el, '2d');
  assert.equal(ctx.canvas.width, 640);
  assert.equal(ctx.canvas.height, 360);

  const beforeVersion = backend.getDirtyVersion(el);
  el.setAttribute('width', '1024');
  el.setAttribute('height', '768');
  const ctxAgain = backend.getContext(el, '2d');

  assert.equal(ctxAgain, ctx);
  assert.equal(factory.created.length, 1);
  assert.equal(ctx.canvas.width, 1024);
  assert.equal(ctx.canvas.height, 768);
  assert.ok(backend.getDirtyVersion(el) > beforeVersion, 'size change bumps dirty version');

  el.width = 320;
  el.height = 200;
  backend.getContext(el, '2d');
  assert.equal(ctx.canvas.width, 320);
  assert.equal(ctx.canvas.height, 200);
});

test('syncElement and getOrCreateHostCanvas size backing from attributes without extra context allocation', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: '120', height: '80' });

  const hostCanvas = backend.getOrCreateHostCanvas(el);
  assert.equal(hostCanvas.width, 120);
  assert.equal(hostCanvas.height, 80);

  el.setAttribute('width', '256');
  el.setAttribute('height', '64');
  assert.equal(backend.getHostCanvas(el).width, 120, 'getHostCanvas does not force sync before draw');
  assert.equal(backend.syncElement(el), true);
  assert.equal(backend.getHostCanvas(el).width, 256);
  assert.equal(backend.getHostCanvas(el).height, 64);
  assert.equal(factory.created.length, 1);
});

test('non-numeric, negative, or empty width/height fall back to HTML canvas defaults or zero', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ tagName: 'CANVAS', reflectProps: false });

  el.setAttribute('width', 'abc');
  el.setAttribute('height', '-5');
  backend.getContext(el, '2d');
  assert.equal(factory.created[0].width, 300);
  assert.equal(factory.created[0].height, 150);

  el.setAttribute('width', '0');
  el.setAttribute('height', '12.7');
  backend.getContext(el, '2d');
  // HTML canvas 0xN resets host backing to a non-zero minimum so GL upload never divides by zero,
  // while positive fractional values floor to integers.
  assert.equal(factory.created[0].height, 12);
});

test('host canvas larger initial default size is resized down to element size on creation', () => {
  const created = [];
  const backend = createCanvasBackend({
    createHostCanvas(w, h) {
      const c = createFakeHostCanvas(999, 888);
      created.push(c);
      return c;
    },
  });
  const el = createVirtualCanvasElement({ width: 64, height: 32 });
  backend.getContext(el, '2d');
  assert.equal(created[0].width, 64);
  assert.equal(created[0].height, 32);
});

test('webgl2 kind delegates to injected getWebGL2 and caches shared context per element', () => {
  const sharedGl = { isSharedWebGL2: true };
  const calls = [];
  const backend = createCanvasBackend({
    createHostCanvas: createFakeHostCanvasFactory(),
    getWebGL2(canvasEl, attrs) {
      calls.push({ canvasEl, attrs });
      return sharedGl;
    },
  });
  const mainCanvas = createVirtualCanvasElement({ id: 'stage', width: 800, height: 600 });

  const gl1 = backend.getContext(mainCanvas, 'webgl2', { alpha: true });
  const gl2 = backend.getContext(mainCanvas, 'webgl2', { alpha: false });
  assert.equal(gl1, sharedGl);
  assert.equal(gl2, sharedGl);
  assert.equal(calls.length, 1, 'webgl2 lookup cached per element');
  assert.equal(calls[0].canvasEl, mainCanvas);
  assert.equal(calls[0].attrs.alpha, true);
});

test('webgl2 kind returns null when no getWebGL2 is injected and caches that result', () => {
  const backend = createCanvasBackend({ createHostCanvas: createFakeHostCanvasFactory() });
  const el = createVirtualCanvasElement({ width: 100, height: 100 });
  assert.equal(backend.getContext(el, 'webgl2'), null);
  assert.equal(backend.getContext(el, 'webgl2'), null);
  assert.equal(backend.getStats().webgl2Requests, 2);
});

test('webgl2 getter throwing fails closed with structured cause error regardless of strictErrors', () => {
  const rootCause = new Error('GPU lost');
  const failingGetWebGL2 = () => {
    throw rootCause;
  };
  const factory = createFakeHostCanvasFactory();
  const b1 = createCanvasBackend({ getWebGL2: failingGetWebGL2, createHostCanvas: factory });
  const el1 = createVirtualCanvasElement({});
  assert.throws(
    () => b1.getContext(el1, 'webgl2'),
    (err) => err.code === CODES.WEBGL2_UNAVAILABLE && /GPU lost/.test(err.message) && err.cause === rootCause,
  );
  assert.equal(factory.calls.length, 0, 'no 2d factory fallback minted when webgl2 getter throws');

  const b2 = createCanvasBackend({ getWebGL2: failingGetWebGL2, strictErrors: true, createHostCanvas: factory });
  const el2 = createVirtualCanvasElement({});
  assert.throws(
    () => b2.getContext(el2, 'webgl2'),
    (err) => err.code === CODES.WEBGL2_UNAVAILABLE && /GPU lost/.test(err.message) && err.cause === rootCause,
  );
  assert.equal(factory.calls.length, 0);
});

test('unsupported context kinds (webgl, experimental-webgl, bitmaprenderer, 3d) return null without creating host canvas', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({});
  assert.equal(backend.getContext(el, 'webgl'), null);
  assert.equal(backend.getContext(el, 'experimental-webgl'), null);
  assert.equal(backend.getContext(el, 'bitmaprenderer'), null);
  assert.equal(backend.getContext(el, '3d'), null);
  assert.equal(factory.calls.length, 0);
});

test('missing factory throws structured ERR_AIR_CANVAS_FACTORY_MISSING for 2d getContext and toDataURL', () => {
  // Use env with no canvas providers (avoids accidentally picking a global document in Node).
  const backend = createCanvasBackend({ env: {} });
  const el = createVirtualCanvasElement({ width: 50, height: 50 });

  assert.throws(
    () => backend.getContext(el, '2d'),
    (err) => {
      assert.equal(err.name, 'AirCanvasHostError');
      assert.equal(err.code, CODES.FACTORY_MISSING);
      assert.equal(err.kind, '2d');
      assert.ok(err.details && err.details.operation === 'getContext');
      return true;
    },
  );
  assert.throws(
    () => backend.toDataURL(el),
    (err) => err.code === CODES.FACTORY_MISSING,
  );
});

test('factory returning invalid canvas or throwing produces structured FACTORY_FAILED error', () => {
  const badShape = createCanvasBackend({ createHostCanvas: () => ({ width: 10, height: 10 }) });
  assert.throws(
    () => badShape.getContext(createVirtualCanvasElement({}), '2d'),
    (err) => err.code === CODES.FACTORY_FAILED,
  );

  const throwing = createCanvasBackend({
    createHostCanvas() {
      throw new Error('oom canvas');
    },
  });
  assert.throws(
    () => throwing.getContext(createVirtualCanvasElement({}), '2d'),
    (err) => err.code === CODES.FACTORY_FAILED && /oom canvas/.test(err.message) && err.cause instanceof Error,
  );
});

test('host getContext returning null or throwing produces structured CONTEXT_2D_UNAVAILABLE error', () => {
  const nullCtxFactory = createFakeHostCanvasFactory({ canvasOptions: { failGetContext: true } });
  const b1 = createCanvasBackend({ createHostCanvas: nullCtxFactory });
  assert.throws(
    () => b1.getContext(createVirtualCanvasElement({}), '2d'),
    (err) => err.code === CODES.CONTEXT_2D_UNAVAILABLE,
  );

  const hostCanvas = createFakeHostCanvas(64, 64);
  hostCanvas.getContext = () => {
    throw new Error('context blocked');
  };
  const b2 = createCanvasBackend({ createHostCanvas: () => hostCanvas });
  assert.throws(
    () => b2.getContext(createVirtualCanvasElement({}), '2d'),
    (err) => err.code === CODES.CONTEXT_2D_UNAVAILABLE && /context blocked/.test(err.message),
  );
});

test('toDataURL delegates to host canvas toDataURL with default and explicit mime/quality, and reflects current size', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 200, height: 100 });

  const urlDefault = backend.toDataURL(el);
  assert.match(urlDefault, /^data:image\/png;base64,/);
  assert.equal(factory.created[0].toDataURLCalls.length, 1);
  assert.equal(factory.created[0].toDataURLCalls[0].type, 'image/png');
  assert.equal(factory.created[0].toDataURLCalls[0].quality, undefined);

  const urlJpeg = backend.toDataURL(el, 'image/jpeg', 0.8);
  assert.match(urlJpeg, /^data:image\/jpeg;base64,/);
  assert.equal(factory.created[0].toDataURLCalls[1].type, 'image/jpeg');
  assert.equal(factory.created[0].toDataURLCalls[1].quality, 0.8);

  const ctx = backend.getContext(el, '2d');
  ctx.fillRect(0, 0, 10, 10);
  el.setAttribute('width', '320');
  backend.getContext(el, '2d');
  const urlResized = backend.toDataURL(el, 'image/png');
  assert.notEqual(urlResized, urlDefault);
  assert.equal(factory.created[0].width, 320);
});

test('toDataURL works even before getContext is called (lazily creates host backing without forcing 2d context)', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 40, height: 20 });
  const url = backend.toDataURL(el, 'image/png');
  assert.match(url, /^data:image\/png;base64,/);
  assert.equal(factory.created.length, 1);
  assert.equal(factory.created[0].context2dAttempts, 0);
});

test('toDataURL propagates structured TO_DATA_URL_FAILED when host throws, and TO_DATA_URL_UNSUPPORTED when absent', () => {
  const throwingHost = createFakeHostCanvas(32, 32, { toDataURLThrows: new Error('SecurityError tainted') });
  const b1 = createCanvasBackend({ createHostCanvas: () => throwingHost });
  assert.throws(
    () => b1.toDataURL(createVirtualCanvasElement({}), 'image/png'),
    (err) => err.code === CODES.TO_DATA_URL_FAILED && /SecurityError tainted/.test(err.message),
  );

  const noMethodHost = createFakeHostCanvas(32, 32, { noToDataURL: true });
  const b2 = createCanvasBackend({ createHostCanvas: () => noMethodHost });
  assert.throws(
    () => b2.toDataURL(createVirtualCanvasElement({}), 'image/png'),
    (err) => err.code === CODES.TO_DATA_URL_UNSUPPORTED,
  );
});

test('OffscreenCanvas-like host without synchronous toDataURL throws structured error mentioning OffscreenCanvas', () => {
  const offscreenLike = {
    width: 64,
    height: 64,
    getContext() {
      return { canvas: this, fillRect() {} };
    },
    convertToBlob() {
      return Promise.resolve({});
    },
  };
  const backend = createCanvasBackend({ createHostCanvas: () => offscreenLike });
  assert.throws(
    () => backend.toDataURL(createVirtualCanvasElement({ width: 64, height: 64 })),
    (err) => err.code === CODES.TO_DATA_URL_UNSUPPORTED && /OffscreenCanvas/.test(err.message),
  );
});

test('context proxy tracks drawing mutations (skips non-painting calls) and forwards properties/methods to target', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 100, height: 50 });
  const ctx = backend.getContext(el, '2d');

  const v0 = backend.getDirtyVersion(el);
  ctx.fillStyle = '#ff0000';
  ctx.font = '16px sans-serif';
  ctx.fillRect(1, 2, 10, 20);
  ctx.fillText('hi', 5, 20);
  const v1 = backend.getDirtyVersion(el);
  assert.ok(v1 >= v0 + 2, 'two paint calls advance dirty version');
  assert.equal(ctx.fillStyle, '#ff0000');
  assert.equal(factory.created[0].contexts2d[0].fillStyle, '#ff0000', 'writes forwarded to real 2d target');
  assert.equal(factory.created[0].contexts2d[0].ops.length, 2);

  ctx.measureText('hello');
  ctx.getImageData(0, 0, 2, 2);
  ctx.save();
  ctx.restore();
  assert.equal(backend.getDirtyVersion(el), v1, 'read/state/path-only ops do not bump dirty version');
  assert.equal(ctx.canvas, factory.created[0], 'ctx.canvas exposed');
});

test('context proxy drawImage unwraps wx-style __raw and air host wrappers for native targets', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 100, height: 100 });
  const other = createVirtualCanvasElement({ width: 32, height: 32 });
  backend.getContext(other, '2d');

  const ctx = backend.getContext(el, '2d');
  const rawOtherHostCanvas = backend.getHostCanvas(other);
  ctx.drawImage(other, 0, 0);
  ctx.drawImage({ __raw: { width: 8, height: 8, native: true } }, 0, 0);
  const ops = factory.created[1].contexts2d[0].ops;
  assert.equal(ops[0].args[0], rawOtherHostCanvas, 'virtual element drawImage resolved to its host canvas');
  assert.equal(ops[1].args[0].native, true, '__raw wrapper unwrapped');
});

test('separate elements get independent host canvases and contexts; release() frees mapping', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const a = createVirtualCanvasElement({ width: 10, height: 10 });
  const b = createVirtualCanvasElement({ width: 20, height: 20 });

  const ctxA = backend.getContext(a, '2d');
  const ctxB = backend.getContext(b, '2d');
  assert.notEqual(ctxA, ctxB);
  assert.equal(factory.created.length, 2);

  assert.equal(backend.release(a), true);
  assert.equal(backend.release(a), false);
  const ctxA2 = backend.getContext(a, '2d');
  assert.equal(factory.created.length, 3, 'after release a new host canvas is created lazily');
  assert.notEqual(ctxA, ctxA2);
});

test('env-based factory resolution works for createCanvas, OffscreenCanvas ctor, and document.createElement without bare globals', () => {
  const envCreateCanvas = { createCanvas: (w, h) => createFakeHostCanvas(w, h) };
  const b1 = createCanvasBackend({ env: envCreateCanvas });
  assert.equal(b1.getContext(createVirtualCanvasElement({ width: 12, height: 13 }), '2d').canvas.width, 12);

  class FakeOffscreen {
    constructor(w, h) {
      this.width = w;
      this.height = h;
      this.ctx = { canvas: this, fillRect() {} };
    }
    getContext(kind) {
      return kind === '2d' ? this.ctx : null;
    }
  }
  const b2 = createCanvasBackend({ env: { OffscreenCanvas: FakeOffscreen } });
  assert.equal(b2.getContext(createVirtualCanvasElement({ width: 7, height: 9 }), '2d').canvas.width, 7);

  const fakeDoc = {
    createElement(tag) {
      assert.equal(tag, 'canvas');
      return createFakeHostCanvas(300, 150);
    },
  };
  const b3 = createCanvasBackend({ env: { document: fakeDoc } });
  assert.equal(b3.getContext(createVirtualCanvasElement({ width: 33, height: 44 }), '2d').canvas.height, 44);
});

test('getContext on non-object element throws structured INVALID_ELEMENT; dispose() prevents further use with DISPOSED code', () => {
  const backend = createCanvasBackend({ createHostCanvas: createFakeHostCanvasFactory() });
  assert.throws(
    () => backend.getContext(null, '2d'),
    (err) => err.code === CODES.INVALID_ELEMENT,
  );
  assert.equal(backend.getContext(createVirtualCanvasElement({}), 'webgl'), null);

  assert.doesNotThrow(() => backend.dispose());
  const el = createVirtualCanvasElement({});
  assert.throws(
    () => backend.getContext(el, '2d'),
    (err) => err.code === CODES.DISPOSED,
  );
  assert.throws(
    () => backend.toDataURL(el),
    (err) => err.code === CODES.DISPOSED,
  );
  assert.equal(backend.getStats().disposed, true);
});

test('readDimension tolerates _attrs-only objects without getAttribute and plain element objects with width/height numbers', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const attrsOnly = { tagName: 'CANVAS', _attrs: new Map() };
  // _attrs is not in fallback chain, attributes Map is; test attributes plain object:
  const plainObjAttrs = { tagName: 'CANVAS', attributes: { width: '77', height: '55' } };
  backend.getContext(attrsOnly, '2d');
  assert.equal(factory.created[0].width, 300);
  backend.getContext(plainObjAttrs, '2d');
  assert.equal(factory.created[1].width, 77);
  assert.equal(factory.created[1].height, 55);
});

test('matches air-vnode setCanvasBackend contract { getContext(canvasEl, kind, attrs), toDataURL(canvasEl, type, quality) }', () => {
  // Simulate M530 air-vnode VElement + VirtualDocument.setCanvasBackend wiring shape:
  // VElement exposes width/height getters (numeric, defaulting 300x150), getContext delegates to
  // document._canvasBackend.getContext(this, kind, attrs) when installed, and toDataURL delegates
  // to document._canvasBackend.toDataURL(this, type, quality).
  function makeHookedDocument() {
    let backend = null;
    return {
      setCanvasBackend(next) {
        backend = next;
      },
      createElement(tagName) {
        const el = createVirtualCanvasElement({ tagName: tagName.toUpperCase(), reflectProps: false });
        Object.defineProperty(el, 'width', {
          configurable: true,
          get() { return Number(el.getAttribute('width') || 300); },
          set(v) { el.setAttribute('width', v); },
        });
        Object.defineProperty(el, 'height', {
          configurable: true,
          get() { return Number(el.getAttribute('height') || 150); },
          set(v) { el.setAttribute('height', v); },
        });
        el.getContext = (kind, attrs) => (backend ? backend.getContext(el, kind, attrs) : null);
        el.toDataURL = (type, quality) => (backend ? backend.toDataURL(el, type, quality) : '');
        return el;
      },
    };
  }

  const doc = makeHookedDocument();
  const el = doc.createElement('canvas');
  el.setAttribute('id', 'game-canvas');
  el.setAttribute('width', '512');
  el.setAttribute('height', '384');

  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  assert.equal(typeof backend.getContext, 'function');
  assert.equal(typeof backend.toDataURL, 'function');

  doc.setCanvasBackend(backend);
  const ctx = el.getContext('2d', { alpha: true });
  assert.ok(ctx);
  assert.equal(backend.getHostCanvas(el).width, 512);
  assert.equal(backend.getHostCanvas(el).height, 384);

  el.width = 256;
  backend.getContext(el, '2d');
  assert.equal(backend.getHostCanvas(el).width, 256);
  assert.match(el.toDataURL(), /^data:image\/png;base64,/);
});

test('explicit width="0" attribute sets host canvas to 1px minimum backing (HTML 0 handling) and width removal restores 300 default', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 0, height: 0 });

  backend.getContext(el, '2d');
  assert.equal(factory.created[0].width, 1);
  assert.equal(factory.created[0].height, 1);

  el.removeAttribute('width');
  el.removeAttribute('height');
  backend.getContext(el, '2d');
  assert.equal(factory.created[0].width, 300);
  assert.equal(factory.created[0].height, 150);
});

test('context-mode exclusivity: 2d then webgl2 returns null for webgl2; webgl2 then 2d returns null for 2d', () => {
  const sharedGl = { isGL: true };
  const backend = createCanvasBackend({
    createHostCanvas: createFakeHostCanvasFactory(),
    getWebGL2: () => sharedGl,
  });

  const elA = createVirtualCanvasElement({ width: 50, height: 50 });
  assert.ok(backend.getContext(elA, '2d'));
  assert.equal(backend.getContext(elA, 'webgl2'), null, 'canvas already has 2d context');

  const elB = createVirtualCanvasElement({ width: 50, height: 50 });
  assert.equal(backend.getContext(elB, 'webgl2'), sharedGl);
  assert.equal(backend.getContext(elB, '2d'), null, 'canvas already has webgl2 context');
});

test('toDataURL on webgl2 passthrough delegates to gl.canvas (shared host canvas) when toDataURL is available', () => {
  const glHostCanvas = createFakeHostCanvas(800, 600);
  const sharedGl = { canvas: glHostCanvas, isGL: true };
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({
    createHostCanvas: factory,
    getWebGL2: () => sharedGl,
  });
  const el = createVirtualCanvasElement({ width: 800, height: 600 });

  backend.getContext(el, 'webgl2');
  const url = backend.toDataURL(el, 'image/png');
  assert.match(url, /^data:image\/png;base64,/);
  assert.equal(glHostCanvas.toDataURLCalls.length, 1, 'delegated to shared GL canvas, not a separate 2d canvas');
  assert.equal(factory.created.length, 0, 'no offscreen 2D host canvas created for webgl2-only element');
});

test('createHostCanvas signature receives (width, height, element) and injectable options.forwarded to host getContext', () => {
  const seen = [];
  const backend = createCanvasBackend({
    contextAttributes: { willReadFrequently: true },
    createHostCanvas(w, h, el) {
      seen.push([w, h, el]);
      return createFakeHostCanvas(w, h);
    },
  });
  const el = createVirtualCanvasElement({ width: 70, height: 40 });
  const ctx = backend.getContext(el, '2d', { alpha: false });
  assert.deepEqual(seen[0], [70, 40, el]);
  assert.ok(ctx);
  assert.deepEqual(backend.getStats().contextsCreated, 1);
  // Verify merged attrs forwarded to host canvas getContext('2d', attrs):
  const hostCanvas = backend.getHostCanvas(el);
  assert.deepEqual(hostCanvas.getContextCalls[0].attrs, { willReadFrequently: true, alpha: false });
});

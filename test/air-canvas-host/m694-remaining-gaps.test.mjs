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
import { createCanvasTexturePresenter } from '../../src/air-canvas-host/texture-presenter.mjs';
import { createFakeHostCanvasFactory, createVirtualCanvasElement, createMockGL } from './helpers.mjs';

function setupWithRaw(raw) {
  const host = { width: 20, height: 20, getContext: () => raw, toDataURL: () => 'data:,' };
  const backend = createCanvasBackend({ createHostCanvas: () => host });
  const el = createVirtualCanvasElement({ width: 20, height: 20 });
  const ctx = backend.getContext(el, '2d');
  return { backend, el, ctx, raw, host };
}

test('M694 host wrapping: a paint that throws on the host does not advance the dirty version', () => {
  const raw = {
    fillRect() { throw new Error('host boom'); },
    fill() { throw new Error('fill boom'); },
    measureText() { return { width: 1 }; },
  };
  const { backend, el, ctx } = setupWithRaw(raw);
  const v0 = backend.getDirtyVersion(el);
  assert.throws(() => ctx.fillRect(0, 0, 1, 1), /host boom/);
  assert.throws(() => ctx.fill(), /fill boom/);
  assert.equal(backend.getDirtyVersion(el), v0, 'failed paints never bump');
  // A nested read inside a throwing call stays non-painting and bump-free.
  assert.equal(ctx.measureText('x').width, 1);
  assert.equal(backend.getDirtyVersion(el), v0);
});

test('M694 host wrapping: a source resolver that throws does not advance the version and never reaches the host', () => {
  let mints = 0;
  let rawCalls = 0;
  const raw = { drawImage() { rawCalls += 1; }, fillRect() {} };
  const host = { width: 20, height: 20, getContext: () => raw, toDataURL: () => 'data:,' };
  const backend = createCanvasBackend({
    createHostCanvas: () => { mints += 1; if (mints > 1) throw new Error('mint boom'); return host; },
  });
  const el = createVirtualCanvasElement({ width: 20, height: 20 });
  const other = createVirtualCanvasElement({ width: 20, height: 20 });
  const ctx = backend.getContext(el, '2d');
  const v0 = backend.getDirtyVersion(el);
  assert.throws(() => ctx.drawImage(other, 0, 0), (err) => err.code === 'ERR_AIR_CANVAS_FACTORY_FAILED');
  assert.equal(rawCalls, 0, 'host drawImage never runs when resolution fails');
  assert.equal(backend.getDirtyVersion(el), v0, 'resolver failure never bumps');
});

test('M694 host wrapping: successful paints still bump exactly once per call', () => {
  const raw = { calls: 0, fillRect() { this.calls += 1; }, drawImage() { this.calls += 1; } };
  const { backend, el, ctx, host } = setupWithRaw(raw);
  const other = createVirtualCanvasElement({ width: 20, height: 20 });
  const v0 = backend.getDirtyVersion(el);
  ctx.fillRect(0, 0, 1, 1);
  ctx.drawImage(other, 0, 0);
  // drawImage resolves the other element through its own minted host (second mint).
  assert.equal(backend.getDirtyVersion(el), v0 + 2, 'one bump per successful paint');
  assert.ok(host);
});

test('M694 readback: toDataURLFallbackEncodes counts only successful fallback encodes', () => {
  const offscreen = {
    width: 8,
    height: 8,
    getContext: () => ({
      getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
      putImageData() {},
    }),
  };
  const badReal = {
    width: 8,
    height: 8,
    getContext: () => ({ putImageData() {} }),
    toDataURL() { throw new Error('encode boom'); },
  };
  const backend = createCanvasBackend({
    createHostCanvas: () => offscreen,
    createRealCanvas: () => badReal,
  });
  const el = createVirtualCanvasElement({ width: 8, height: 8 });
  // Mint the 2d context first so the fallback copy has a raw source context
  // and actually reaches the encode step (without it, tryEncodeViaRealBacking
  // returns null before encoding and the counter is never touched).
  backend.getContext(el, '2d');
  assert.throws(() => backend.toDataURL(el), (err) => err.code === 'ERR_AIR_CANVAS_TO_DATA_URL_UNSUPPORTED');
  assert.equal(backend.getStats().toDataURLFallbackEncodes, 0, 'a failed encode never counts');
});

test('M694/M707 presenter uploads: after backend dispose, host-canvas and cached-element uploads degrade; never-resolved elements fail structured', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 40, height: 40 });
  backend.getContext(el, '2d');
  const host = backend.getHostCanvas(el);
  const presenter = createCanvasTexturePresenter({ gl: createMockGL(), backend });
  const first = presenter.upload(el, {});
  assert.equal(first.reason, 'created');
  backend.dispose();
  // syncElement / getOrCreateHostCanvas / getDirtyVersion all reject DISPOSED.
  // M707 F2: upload(host) shares the element entry canonicalized on the backing
  // canvas; M707 F3: upload(el) degrades to the last-known element->canvas
  // cache. Both re-upload through the always-upload fallback (a dead backend
  // cannot report dirty versions); an element this presenter never resolved
  // has no cached backing and fails with the structured BACKING_UNAVAILABLE,
  // not a leaked DISPOSED.
  const again = presenter.upload(host, {});
  assert.equal(again.reason, 'uploaded', 'explicit host canvas shares the element entry after backend dispose (always-upload fallback)');
  assert.equal(again.entryId, first.entryId, 'host and element uploads share one entry');
  assert.equal(presenter.upload(host, {}).reason, 'uploaded', 'repeat explicit upload re-uploads via the always fallback');
  const cached = presenter.upload(el, {});
  assert.equal(cached.uploaded, true, 'previously resolved element uploads through the cached backing after dispose');
  assert.equal(cached.entryId, first.entryId);
  const never = createVirtualCanvasElement({ width: 12, height: 12 });
  assert.throws(
    () => presenter.upload(never, {}),
    (err) => err.code === 'ERR_AIR_CANVAS_BACKING_UNAVAILABLE',
  );
});

test('M694 presenter uploads: a non-DISPOSED sync failure still propagates', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 40, height: 40 });
  backend.getContext(el, '2d');
  const broken = {
    getContext: (...a) => backend.getContext(...a),
    getHostCanvas: (...a) => backend.getHostCanvas(...a),
    getDirtyVersion: (...a) => backend.getDirtyVersion(...a),
    syncElement() { throw new Error('sync boom'); },
  };
  const presenter = createCanvasTexturePresenter({ gl: createMockGL(), backend: broken });
  assert.throws(() => presenter.upload(el, {}), /sync boom/);
});

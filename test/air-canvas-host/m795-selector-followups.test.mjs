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
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { createCanvasBackend } from '../../src/air-canvas-host/canvas-backend.mjs';
import { createCanvasTexturePresenter } from '../../src/air-canvas-host/texture-presenter.mjs';
import {
  createMockGL,
  createFakeHostCanvas,
  createFakeHostCanvasFactory,
  createVirtualCanvasElement,
} from './helpers.mjs';

// M795 follow-ups after M753/M776 (presenter selector unification):
// - G1: buildQuadInstance/getQuadInstance resolved their texture page from
//   the primary entry only, so every non-primary selector spelling
//   ({ entryId } / { handle } / { texture } / { canvas } / an upload result)
//   silently borrowed the primary's page, and an unmatched selector did too.
// - G2: legacy draw({ handle }) passed a selector-shaped handle (upload
//   result, { entryId }, stale handle) through verbatim to drawFn/renderer
//   while pairing it with the primary entry's info (width/texId), so a
//   non-primary draw received A's dimensions for B's texture — or drew a
//   texture no entry owns instead of failing TEXTURE_NOT_READY.
// - G3: canvas-backend record lookups (markDirty / release / syncElement /
//   getDirtyVersion / getHostCanvas / toDataURL sizing) accepted the element
//   and its host canvas as aliases, but not `{ __raw }` / `{ canvas }`
//   wrappers of them; syncElement(host) also read width/height off the
//   backing itself (a no-op) instead of the record element's attributes.

function setupTwo() {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const canvasA = createFakeHostCanvas(10, 10);
  const canvasB = createFakeHostCanvas(20, 20);
  const rA = presenter.upload(canvasA, { frameId: 1 });
  const rB = presenter.upload(canvasB, { frameId: 1 });
  return { gl, presenter, canvasA, canvasB, rA, rB };
}

async function setupTwoManager() {
  const { createTextureManager } = await import('../../src/air-texture/texture-manager.mjs');
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const presenter = createCanvasTexturePresenter({ gl, textureManager: tm });
  const canvasA = createFakeHostCanvas(10, 10);
  const canvasB = createFakeHostCanvas(20, 20);
  const rA = presenter.upload(canvasA, { frameId: 1 });
  const rB = presenter.upload(canvasB, { frameId: 1 });
  assert.equal(typeof rA.texId, 'number', 'manager texIds are numeric pages');
  return { gl, presenter, canvasA, canvasB, rA, rB };
}

test('M795 G1 buildQuadInstance resolves the texture page from every selector spelling (manager path)', async () => {
  const { presenter, canvasB, rA, rB } = await setupTwoManager();
  const page = (opts) => presenter.buildQuadInstance({ rect: [0, 0, 5, 5], ...opts })[21];

  assert.equal(page({ useTexIdAsPage: true }), rA.texId, 'no selector keeps the primary page');
  assert.equal(page({ entryId: rB.entryId, useTexIdAsPage: true }), rB.texId, '{ entryId } resolves B');
  assert.equal(page({ id: rB.entryId, useTexIdAsPage: true }), rB.texId, '{ id } resolves B');
  assert.equal(page({ handle: rB.handle, useTexIdAsPage: true }), rB.texId, '{ handle } resolves B');
  assert.equal(page({ texture: rB.texture, useTexIdAsPage: true }), rB.texId, '{ texture } resolves B');
  assert.equal(page({ texId: rB.texId, useTexIdAsPage: true }), rB.texId, 'bare texId field resolves B');
  assert.equal(page({ canvas: canvasB, useTexIdAsPage: true }), rB.texId, '{ canvas } identity resolves B');
  assert.equal(page({ canvasEl: canvasB, useTexIdAsPage: true }), rB.texId, '{ canvasEl } identity resolves B');
  assert.equal(page({ element: canvasB, useTexIdAsPage: true }), rB.texId, '{ element } identity resolves B');
  assert.equal(page({ entryId: rB.entryId, texId: rB.texId, handle: rB.handle, useTexIdAsPage: true }), rB.texId, 'upload-result fields resolve B');
  assert.equal(presenter.getQuadInstance({ rect: [0, 0, 5, 5], entryId: rB.entryId, useTexIdAsPage: true })[21], rB.texId, 'getQuadInstance alias resolves B too');
});

test('M795 G1 explicit unmatched quad selectors never borrow the primary page; explicit texId/texturePage still win', async () => {
  const { gl, presenter, canvasB, rB } = await setupTwoManager();
  const page = (opts) => presenter.buildQuadInstance({ rect: [0, 0, 5, 5], ...opts })[21];
  const staleHandle = gl.createTexture();

  assert.equal(page({ entryId: 99999, useTexIdAsPage: true }), 0, 'stale { entryId } pages 0, never the primary');
  assert.equal(page({ entryId: 99999, handle: rB.handle, useTexIdAsPage: true }), 0, 'stale entryId decides over a live handle field');
  assert.equal(page({ handle: staleHandle, useTexIdAsPage: true }), 0, 'stale { handle } pages 0');
  assert.equal(page({ texture: staleHandle, canvas: canvasB, useTexIdAsPage: true }), 0, 'stale { texture, canvas } hybrid pages 0');
  assert.equal(page({ entryId: 99999, texId: rB.texId, useTexIdAsPage: true }), rB.texId, 'an explicit texId opt still wins over a stale entryId');

  // texturePage outright and aParams field overrides are untouched.
  assert.equal(page({ entryId: rB.entryId, texturePage: 7 }), 7, 'explicit texturePage wins');
  const overridden = presenter.buildQuadInstance({ rect: [0, 0, 5, 5], entryId: rB.entryId, useTexIdAsPage: true, aParams: [4, 9, -1, 0] });
  assert.equal(overridden[21], 9, 'aParams override still wins over the resolved page');
  assert.equal(overridden.length, INSTANCE_STRIDE_FLOATS);
});

test('M795 G2 legacy draw({ handle }) resolves selector-shaped handles to their owning entry info', () => {
  const { presenter, rA, rB } = setupTwo();
  const seen = [];
  const drawFn = (handle, info) => { seen.push({ handle, info }); return 'ok'; };

  presenter.draw({ drawFn, handle: rB });
  assert.equal(seen.at(-1).handle, rB.handle, 'upload-result handle resolves to B live handle');
  assert.equal(seen.at(-1).info.width, 20, 'info describes B, not the primary');
  assert.equal(seen.at(-1).info.texId, rB.texId);

  presenter.draw({ drawFn, handle: { entryId: rB.entryId } });
  assert.equal(seen.at(-1).handle, rB.handle, '{ entryId } handle resolves to B');
  assert.equal(seen.at(-1).info.width, 20);

  presenter.draw({ drawFn, handle: rB.handle });
  assert.equal(seen.at(-1).handle, rB.handle, 'live handle resolves B');
  assert.equal(seen.at(-1).info.width, 20, 'live-handle draw pairs B info, not primary info');

  // No handle at all keeps the primary path exactly as before.
  presenter.draw({ drawFn });
  assert.equal(seen.at(-1).handle, rA.handle);
  assert.equal(seen.at(-1).info.width, 10);
});

test('M795 G2 stale selector-shaped draw handles fail TEXTURE_NOT_READY and never reach drawFn', () => {
  const { gl, presenter, rB } = setupTwo();
  let called = false;
  const drawFn = () => { called = true; };

  assert.throws(
    () => presenter.draw({ drawFn, handle: gl.createTexture() }),
    (err) => err.code === 'ERR_AIR_CANVAS_TEXTURE_NOT_READY',
    'a stale raw handle no entry owns is not-ready, not a pass-through draw',
  );
  assert.throws(
    () => presenter.draw({ drawFn, handle: { entryId: 99999 } }),
    (err) => err.code === 'ERR_AIR_CANVAS_TEXTURE_NOT_READY',
  );
  assert.throws(
    () => presenter.draw({ drawFn, handle: { texture: gl.createTexture() } }),
    (err) => err.code === 'ERR_AIR_CANVAS_TEXTURE_NOT_READY',
  );
  assert.equal(called, false, 'drawFn never invoked for stale handles');

  // A disposed entry's upload result is stale too.
  assert.equal(presenter.dispose(rB), true);
  assert.throws(
    () => presenter.draw({ drawFn, handle: rB }),
    (err) => err.code === 'ERR_AIR_CANVAS_TEXTURE_NOT_READY',
    'disposed upload-result handle is not-ready',
  );
  assert.equal(called, false);
});

test('M795 G2 renderer targets receive the resolved entry handle/info from a selector handle', () => {
  const { presenter, rB } = setupTwo();

  let quadHandle = null;
  presenter.draw({ renderer: { drawTextureQuad: (h) => { quadHandle = h; } }, handle: rB });
  assert.equal(quadHandle, rB.handle, 'drawTextureQuad receives B live handle');

  let layer = null;
  presenter.draw({ renderer: { compositeLayer: (opts) => { layer = opts; } }, handle: { entryId: rB.entryId } });
  assert.equal(layer.handle, rB.handle);
  assert.equal(layer.width, 20, 'compositeLayer width describes B');
  assert.equal(layer.texId, rB.texId, 'compositeLayer texId describes B');
});

test('M795 G3 backend record lookups resolve { __raw } and { canvas } aliases', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 30, height: 30 });
  backend.getContext(el, '2d');
  const host = backend.getHostCanvas(el);
  const raw = { __raw: host };
  const wrapped = { canvas: host };

  assert.equal(backend.getHostCanvas(raw), host, 'getHostCanvas({ __raw: host }) resolves');
  assert.equal(backend.getHostCanvas(wrapped), host, 'getHostCanvas({ canvas: host }) resolves');
  assert.equal(backend.getDirtyVersion(raw), backend.getDirtyVersion(el), 'getDirtyVersion({ __raw }) matches the element version');
  assert.equal(backend.getDirtyVersion({ canvas: el }), backend.getDirtyVersion(el), 'getDirtyVersion({ canvas: el }) matches');

  const before = backend.getDirtyVersion(el);
  assert.equal(backend.markDirty(raw), true, 'markDirty({ __raw: host }) dirties the record');
  assert.equal(backend.getDirtyVersion(el), before + 1);
  assert.equal(backend.markDirty(wrapped), true, 'markDirty({ canvas: host }) dirties the record');
  assert.equal(backend.getDirtyVersion(el), before + 2);
  assert.equal(backend.markDirty({ element: el }), true, 'markDirty({ element }) dirties the record');

  assert.equal(backend.release(raw), true, 'release({ __raw: host }) releases the record');
  assert.equal(backend.getStats().trackedElements, 0);
  assert.equal(backend.markDirty(el), false, 'released record no longer resolves');
});

test('M795 G3 syncElement through a host/wrapper alias syncs from the element attributes', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 30, height: 30 });
  backend.getContext(el, '2d');
  const host = backend.getHostCanvas(el);
  assert.equal(host.width, 30);

  el.setAttribute('width', '60');
  el.setAttribute('height', '45');
  assert.equal(backend.syncElement(host), true, 'syncElement(host) resolves the record');
  assert.equal(host.width, 60, 'host alias syncs from element attributes, not the backing itself');
  assert.equal(host.height, 45);

  el.setAttribute('width', '75');
  assert.equal(backend.syncElement({ __raw: host }), true, 'syncElement({ __raw: host }) resolves the record');
  assert.equal(host.width, 75);

  el.setAttribute('width', '90');
  assert.equal(backend.syncElement({ canvas: host }), true, 'syncElement({ canvas: host }) resolves the record');
  assert.equal(host.width, 90);
  assert.equal(factory.created.length, 1, 'no extra host canvas minted by alias syncs');
});

test('M795 G3 toDataURL through a wrapper alias encodes the record backing', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 12, height: 9 });
  const ctx = backend.getContext(el, '2d');
  ctx.fillRect(0, 0, 12, 9);
  const host = backend.getHostCanvas(el);

  const viaElement = backend.toDataURL(el);
  assert.equal(backend.toDataURL(host), viaElement, 'toDataURL(host) matches toDataURL(element)');
  assert.equal(backend.toDataURL({ __raw: host }), viaElement, 'toDataURL({ __raw: host }) matches');
  assert.equal(backend.toDataURL({ canvas: host }), viaElement, 'toDataURL({ canvas: host }) matches');
});

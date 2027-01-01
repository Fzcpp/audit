import test from 'node:test';
import assert from 'node:assert/strict';
import { createCanvasBackend } from '../../src/air-canvas-host/canvas-backend.mjs';
import { createCanvasTexturePresenter, PRESENTER_ORIENTATION } from '../../src/air-canvas-host/texture-presenter.mjs';
import { CANVAS_HOST_ERROR_CODES as CODES } from '../../src/air-canvas-host/errors.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  GL,
  createMockGL,
  createFakeHostCanvas,
  createFakeHostCanvasFactory,
  createVirtualCanvasElement,
} from './helpers.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const valueCoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const valueCoreAdapter = createValueCoreAdapter({
  exports: valueCoreInstance.exports,
  memory: valueCoreInstance.exports.memory,
});
const priorValueCoreProvider = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(valueCoreAdapter);
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

test('presenter constructor validates gl and format with structured errors', () => {
  assert.throws(
    () => createCanvasTexturePresenter({}),
    (err) => err.code === CODES.GL_REQUIRED,
  );
  const gl = createMockGL();
  assert.throws(
    () => createCanvasTexturePresenter({ gl, format: 'rgba32f' }),
    (err) => err.code === CODES.INVALID_OPTIONS,
  );
  assert.throws(
    () => createCanvasTexturePresenter({ gl, maxSize: -4 }),
    (err) => err.code === CODES.INVALID_OPTIONS,
  );
});

test('presenter first upload calls texStorage2D RGBA8 + 7-arg texSubImage2D source overload and exposes texId/handle/info', () => {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 320, height: 180 });
  backend.getContext(el, '2d');

  const presenter = createCanvasTexturePresenter({ gl, backend });
  assert.equal(presenter.drawReady(), false);
  assert.equal(presenter.getTextureId(), null);
  assert.equal(presenter.getTextureInfo().ready, false);

  const res = presenter.upload(el, { frameId: 1 });
  assert.equal(res.ok, true);
  assert.equal(res.uploaded, true);
  assert.equal(res.skipped, false);
  assert.equal(res.width, 320);
  assert.equal(res.height, 180);
  assert.ok(res.texId);

  const storage = gl.callsTo('texStorage2D');
  assert.equal(storage.length, 1);
  assert.deepEqual(storage[0].args, [GL.TEXTURE_2D, 1, GL.RGBA8, 320, 180]);
  assert.equal(gl.callsTo('texImage2D').length, 0, 'immutable texStorage2D used instead of texImage2D');

  const subs = gl.callsTo('texSubImage2D');
  assert.equal(subs.length, 1);
  assert.equal(subs[0].args.length, 7, '7-arg source overload: (target, level, x, y, format, type, source)');
  assert.deepEqual(subs[0].args.slice(0, 6), [GL.TEXTURE_2D, 0, 0, 0, GL.RGBA, GL.UNSIGNED_BYTE]);
  assert.equal(subs[0].args[6], factory.created[0], 'source is the host 2D backing canvas, not the VElement');

  const handle = presenter.getTextureHandle();
  assert.equal(res.handle, handle);
  assert.equal(res.texture, handle);
  assert.ok(presenter.getTextureId());
  assert.equal(presenter.drawReady(), true);

  const info = presenter.getTextureInfo();
  assert.equal(info.width, 320);
  assert.equal(info.height, 180);
  assert.equal(info.format, 'rgba8');
  assert.equal(info.handle, handle);
  assert.equal(info.texId, presenter.getTextureId());
  assert.equal(info.origin, 'top-left');

  const subRecord = gl.textures[0].subUploads[0];
  assert.equal(subRecord.unpack[GL.UNPACK_FLIP_Y_WEBGL], false);
  assert.equal(subRecord.unpack[GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL], false);
  assert.equal(subRecord.unpack[GL.UNPACK_SKIP_PIXELS], 0);
  assert.equal(subRecord.unpack[GL.UNPACK_SKIP_ROWS], 0);
  assert.equal(subRecord.unpack[GL.UNPACK_ALIGNMENT], 1);
});

test('presenter skips upload when frameId unchanged and re-uploads via texSubImage2D (no new texStorage2D) on new frameId', () => {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 100, height: 50 });
  const ctx = backend.getContext(el, '2d');
  const presenter = createCanvasTexturePresenter({ gl, backend });

  const r1 = presenter.upload(el, { frameId: 10 });
  assert.equal(r1.uploaded, true);

  const r2 = presenter.upload(el, { frameId: 10 });
  assert.equal(r2.uploaded, false);
  assert.equal(r2.reason, 'unchanged');
  assert.equal(gl.callsTo('texSubImage2D').length, 1);
  assert.equal(gl.callsTo('texStorage2D').length, 1);

  ctx.fillRect(0, 0, 10, 10);
  const r3 = presenter.upload(el, { frameId: 11 });
  assert.equal(r3.uploaded, true);
  assert.equal(r3.reason, 'uploaded');
  assert.equal(gl.callsTo('texStorage2D').length, 1, 'same size reuses immutable storage');
  assert.equal(gl.callsTo('texSubImage2D').length, 2);
  assert.equal(gl.callsTo('texSubImage2D')[1].args.length, 7);
  assert.equal(presenter.getTextureInfo().width, 100);
});

test('presenter skips unchanged backend dirty version without explicit frameId and uploads when 2d drawing happens', () => {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 64, height: 64 });
  const ctx = backend.getContext(el, '2d');
  const presenter = createCanvasTexturePresenter({ gl });

  const r1 = presenter.upload(el, { backend });
  assert.equal(r1.uploaded, true);

  // Even though canvas context exists, if no drawing occurred version is unchanged -> skip.
  const r2 = presenter.upload(el, { backend });
  assert.equal(r2.uploaded, false);
  assert.equal(gl.callsTo('texSubImage2D').length, 1);

  ctx.fillRect(5, 5, 20, 20);
  const r3 = presenter.upload(el, { backend });
  assert.equal(r3.uploaded, true);
  assert.equal(gl.callsTo('texSubImage2D').length, 2);
});

test('presenter supports { canvasEl, frameId } descriptor, positional frameId, and { dirty } flags', () => {
  const gl = createMockGL();
  const hostCanvas = createFakeHostCanvas(48, 24);
  const presenter = createCanvasTexturePresenter({ gl });

  presenter.upload({ canvas: hostCanvas, frameId: 1 });
  assert.equal(gl.callsTo('texSubImage2D').length, 1);

  presenter.upload({ canvas: hostCanvas, frameId: 1 });
  assert.equal(gl.callsTo('texSubImage2D').length, 1, 'same frameId on descriptor skipped');

  presenter.upload({ canvas: hostCanvas, frameId: 2 });
  assert.equal(gl.callsTo('texSubImage2D').length, 2);

  presenter.upload(hostCanvas, 3);
  assert.equal(gl.callsTo('texSubImage2D').length, 3, 'numeric second arg treated as frameId');

  presenter.upload({ canvas: hostCanvas, dirty: false });
  assert.equal(gl.callsTo('texSubImage2D').length, 3, 'dirty:false skips');

  presenter.upload({ canvas: hostCanvas, dirty: true });
  assert.equal(gl.callsTo('texSubImage2D').length, 4, 'dirty:true uploads');
});

test('presenter raw host canvas without version signal never freezes (uploads each call unless frameId given)', () => {
  const gl = createMockGL();
  const hostCanvas = createFakeHostCanvas(32, 32);
  const presenter = createCanvasTexturePresenter({ gl });

  presenter.upload(hostCanvas);
  presenter.upload(hostCanvas);
  assert.equal(gl.callsTo('texSubImage2D').length, 2);

  presenter.upload(hostCanvas, { frameId: 'f1' });
  presenter.upload(hostCanvas, { frameId: 'f1' });
  assert.equal(gl.callsTo('texSubImage2D').length, 3);
});

test('presenter size change reallocates storage, deletes old texture, uploads new size, supports non-POT sizes', () => {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 300, height: 150 });
  backend.getContext(el, '2d');
  const presenter = createCanvasTexturePresenter({ gl, backend });

  presenter.upload(el, { frameId: 1 });
  const firstHandle = presenter.getTextureHandle();
  assert.equal(gl.callsTo('texStorage2D').length, 1);

  el.setAttribute('width', '333'); // non power of two
  el.setAttribute('height', '177');
  backend.getContext(el, '2d');
  const r2 = presenter.upload(el, { frameId: 2 });
  assert.equal(r2.uploaded, true);
  assert.equal(r2.reason, 'resized');
  assert.equal(r2.resized, true);

  const storage = gl.callsTo('texStorage2D');
  assert.equal(storage.length, 2);
  assert.deepEqual(storage[1].args, [GL.TEXTURE_2D, 1, GL.RGBA8, 333, 177]);
  assert.equal(firstHandle.deleted, true, 'old texture handle deleted on resize');
  const newHandle = presenter.getTextureHandle();
  assert.notEqual(newHandle, firstHandle);
  assert.equal(newHandle.deleted, false);

  const subs = gl.callsTo('texSubImage2D');
  assert.equal(subs.length, 2);
  assert.equal(subs[1].args[6], factory.created[0]);
  assert.equal(subs[1].args[6].width, 333);
  assert.equal(subs[1].args[6].height, 177);
  assert.equal(presenter.getTextureInfo().width, 333);
  assert.equal(presenter.getTextureInfo().height, 177);
});

test('presenter resize works with same frameId (size change forces upload even when frameId unchanged)', () => {
  const gl = createMockGL();
  const hostCanvas = createFakeHostCanvas(100, 100);
  const presenter = createCanvasTexturePresenter({ gl });

  presenter.upload(hostCanvas, { frameId: 5 });
  hostCanvas.width = 200;
  hostCanvas.height = 120;
  const res = presenter.upload(hostCanvas, { frameId: 5 });
  assert.equal(res.uploaded, true);
  assert.equal(res.width, 200);
  assert.deepEqual(gl.callsTo('texStorage2D')[1].args, [GL.TEXTURE_2D, 1, GL.RGBA8, 200, 120]);
});

test('presenter maxSize and MAX_TEXTURE_SIZE enforce structured SIZE_EXCEEDED error', () => {
  const gl = createMockGL({ maxTextureSize: 1024 });
  const presenterSmallCap = createCanvasTexturePresenter({ gl, maxSize: 128 });
  assert.throws(
    () => presenterSmallCap.upload(createFakeHostCanvas(256, 64)),
    (err) => err.code === CODES.SIZE_EXCEEDED && err.width === 256 && err.maxSize === 128,
  );

  const presenterFromGl = createCanvasTexturePresenter({ gl });
  assert.throws(
    () => presenterFromGl.upload(createFakeHostCanvas(64, 2048)),
    (err) => err.code === CODES.SIZE_EXCEEDED && err.maxSize === 1024,
  );
  assert.equal(presenterFromGl.getTextureInfo().ready, false);
});

test('presenter restores activeTexture, texture binding on upload unit and original unit, and UNPACK state', () => {
  const gl = createMockGL();
  // Caller sets dirty GL state on unit 3 before upload:
  gl.activeTexture(GL.TEXTURE0 + 3);
  const prevTex = gl.createTexture();
  gl.bindTexture(GL.TEXTURE_2D, prevTex);
  gl.pixelStorei(GL.UNPACK_ALIGNMENT, 8);
  gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, true);
  gl.pixelStorei(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.pixelStorei(GL.UNPACK_SKIP_PIXELS, 7);
  gl.pixelStorei(GL.UNPACK_SKIP_ROWS, 9);

  const prevTexUnit0 = gl.createTexture();
  gl.activeTexture(GL.TEXTURE0);
  gl.bindTexture(GL.TEXTURE_2D, prevTexUnit0);
  gl.activeTexture(GL.TEXTURE0 + 3);

  gl.resetCalls();
  const presenter = createCanvasTexturePresenter({ gl, unit: 0 });
  presenter.upload(createFakeHostCanvas(20, 10));

  assert.equal(gl.activeUnit, 3, 'original active texture unit restored');
  assert.equal(gl.getParameter(GL.TEXTURE_BINDING_2D), prevTex, 'binding on caller active unit 3 restored');
  gl.activeTexture(GL.TEXTURE0);
  assert.equal(gl.getParameter(GL.TEXTURE_BINDING_2D), prevTexUnit0, 'binding on unit 0 restored');
  assert.equal(gl.getParameter(GL.UNPACK_ALIGNMENT), 8);
  assert.equal(gl.getParameter(GL.UNPACK_FLIP_Y_WEBGL), true);
  assert.equal(gl.getParameter(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL), true);
  assert.equal(gl.getParameter(GL.UNPACK_SKIP_PIXELS), 7);
  assert.equal(gl.getParameter(GL.UNPACK_SKIP_ROWS), 9);
  gl.activeTexture(GL.TEXTURE0 + 3);
});

test('presenter restores GL state even when texSubImage2D throws and reports structured UPLOAD_FAILED', () => {
  const gl = createMockGL();
  gl.activeTexture(GL.TEXTURE0 + 2);
  gl.pixelStorei(GL.UNPACK_ALIGNMENT, 4);
  gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, true);

  const presenter = createCanvasTexturePresenter({ gl });
  gl.injectSubImageFailure(new Error('GPU upload boom'));

  assert.throws(
    () => presenter.upload(createFakeHostCanvas(16, 16)),
    (err) => {
      assert.equal(err.name, 'AirCanvasHostError');
      assert.equal(err.code, CODES.UPLOAD_FAILED);
      assert.ok(err.cause && /GPU upload boom/.test(err.cause.message));
      return true;
    },
  );

  assert.equal(gl.activeUnit, 2);
  assert.equal(gl.getParameter(GL.UNPACK_ALIGNMENT), 4);
  assert.equal(gl.getParameter(GL.UNPACK_FLIP_Y_WEBGL), true);
  assert.equal(presenter.getTextureInfo().ready, false);
  assert.equal(presenter.getTextureId(), null, 'failed allocation not leaked');
  assert.equal(gl.textures.every((t) => t.deleted), true, 'failed texture handle cleaned up');
  assert.equal(presenter.getStats().lastError.code, CODES.UPLOAD_FAILED);
  assert.equal(presenter.getErrors().length, 1);
});

const TEXTURE_MANAGER_URL = new URL('../../src/air-texture/texture-manager.mjs', import.meta.url);
const HAS_TEXTURE_MANAGER_MODULE = existsSync(fileURLToPath(TEXTURE_MANAGER_URL));

test('presenter works with injected textureManager surface including resize and dispose', async (t) => {
  const gl = createMockGL();
  let tm;
  if (HAS_TEXTURE_MANAGER_MODULE) {
    const { createTextureManager } = await import(TEXTURE_MANAGER_URL.href);
    tm = createTextureManager({ gl });
  } else {
    t.diagnostic('src/air-texture not present in temp subset; using contract-equivalent fake textureManager');
    tm = createContractFakeTextureManager(gl);
  }
  const hostCanvas = createFakeHostCanvas(40, 30);
  const presenter = createCanvasTexturePresenter({ gl, textureManager: tm });

  const r1 = presenter.upload(hostCanvas, { frameId: 1 });
  assert.ok(Number.isInteger(r1.texId) && r1.texId > 0, 'texId is numeric textureManager id');
  assert.equal(tm.has(r1.texId), true);
  assert.equal(presenter.getTextureHandle(), tm.getTextureHandle(r1.texId));
  assert.equal(gl.callsTo('texSubImage2D').length, 1);
  assert.equal(gl.callsTo('texSubImage2D')[0].args.length, 7);

  hostCanvas.width = 60;
  const r2 = presenter.upload(hostCanvas, { frameId: 2 });
  assert.notEqual(r2.texId, r1.texId);
  assert.equal(tm.has(r1.texId), false, 'old textureManager entry released on resize');
  assert.equal(tm.has(r2.texId), true);
  assert.equal(gl.callsTo('texStorage2D').length, 2);

  presenter.dispose();
  assert.equal(tm.has(r2.texId), false, 'dispose releases textureManager texture');
  assert.equal(tm.getStats().textures, 0);
});

test('presenter dispose deletes GL textures, is idempotent, and blocks further uploads with DISPOSED code', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const hostCanvas = createFakeHostCanvas(16, 16);
  presenter.upload(hostCanvas, { frameId: 1 });
  const handle = presenter.getTextureHandle();
  assert.equal(handle.deleted, false);

  assert.equal(presenter.dispose(), true);
  assert.equal(handle.deleted, true);
  assert.equal(presenter.getTextureId(), null);
  assert.equal(presenter.getTextureHandle(), null);
  assert.equal(presenter.drawReady(), false);
  assert.equal(presenter.getStats().disposed, true);
  assert.equal(presenter.dispose(), false, 'second dispose is a no-op');

  assert.throws(
    () => presenter.upload(hostCanvas, { frameId: 2 }),
    (err) => err.code === CODES.DISPOSED,
  );
});

test('presenter draw helper calls injected drawFn with texture handle and info, or errors structured when not ready / unsupported', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  assert.throws(
    () => presenter.draw({ drawFn: () => {} }),
    (err) => err.code === CODES.TEXTURE_NOT_READY,
  );

  presenter.upload(createFakeHostCanvas(24, 12), { frameId: 1 });
  let received = null;
  const out = presenter.draw({
    drawFn(handle, info, opts) {
      received = { handle, info, opts };
      return 'drawn';
    },
    rect: [0, 0, 24, 12],
  });
  assert.equal(out, 'drawn');
  assert.equal(received.handle, presenter.getTextureHandle());
  assert.equal(received.info.width, 24);

  assert.throws(
    () => presenter.draw({}),
    (err) => err.code === CODES.DRAW_TARGET_UNSUPPORTED,
  );
});

test('presenter buildQuadInstance and getUvTransform document top-left y-down convention consistently', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  assert.deepEqual(presenter.getUvTransform().uvRect, [0, 1, 1, 0]);

  presenter.upload(createFakeHostCanvas(200, 100), { frameId: 1 });
  const instance = presenter.buildQuadInstance([10, 20, 200, 100]);
  assert.equal(instance.length, INSTANCE_STRIDE_FLOATS);
  assert.deepEqual(Array.from(instance.slice(0, 4)), [10, 20, 200, 100]);
  assert.equal(instance[20], RENDER_KIND.TEXTURE_QUAD);
  assert.equal(instance[23], 0, 'flags=0 (no UV_FLIP_Y) for flipY:false texture');
  assert.deepEqual(Array.from(instance.slice(36, 40)), [0, 0, 1, 1]);

  assert.equal(PRESENTER_ORIENTATION.origin, 'top-left');
  assert.equal(presenter.getOrientation().unpackFlipY, false);
});

test('presenter format r8 uses R8 internalFormat, RED format, and UNPACK_ALIGNMENT=1', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl, format: 'r8' });
  presenter.upload(createFakeHostCanvas(5, 3), { frameId: 1 });
  assert.deepEqual(gl.callsTo('texStorage2D')[0].args, [GL.TEXTURE_2D, 1, GL.R8, 5, 3]);
  const sub = gl.callsTo('texSubImage2D')[0];
  assert.equal(sub.args.length, 7);
  assert.equal(sub.args[4], GL.RED);
  assert.equal(sub.args[5], GL.UNSIGNED_BYTE);
  assert.equal(gl.textures[0].subUploads[0].unpack[GL.UNPACK_ALIGNMENT], 1);
});

test('presenter flipY:true sets UNPACK_FLIP_Y_WEBGL=true during upload and reports bottom-left origin', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl, flipY: true });
  presenter.upload(createFakeHostCanvas(10, 10), { frameId: 1 });
  assert.equal(gl.textures[0].subUploads[0].unpack[GL.UNPACK_FLIP_Y_WEBGL], true);
  assert.equal(presenter.getTextureInfo().origin, 'bottom-left');
  assert.deepEqual(presenter.getUvTransform().uvRect, [0, 0, 1, 1]);
});

test('presenter upload(canvasEl, { backend, frameId }) resolves host canvas through air-vnode backend and syncs size', () => {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 120, height: 60 });
  backend.getContext(el, '2d');

  const presenter = createCanvasTexturePresenter({ gl });
  const r1 = presenter.upload(el, { backend, frameId: 1 });
  assert.equal(r1.uploaded, true);
  assert.equal(gl.callsTo('texSubImage2D')[0].args[6], factory.created[0]);

  // Resize element attr and upload with same frameId -> size sync reallocates.
  el.setAttribute('width', '160');
  const r2 = presenter.upload(el, { backend, frameId: 1 });
  assert.equal(r2.uploaded, true);
  assert.equal(r2.width, 160);
  assert.equal(factory.created[0].width, 160);
});

test('presenter upload(backend, frameId) uses primary element created by backend', () => {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 90, height: 30 });
  backend.getContext(el, '2d');

  const presenter = createCanvasTexturePresenter({ gl });
  const r1 = presenter.upload(backend, 1);
  assert.equal(r1.uploaded, true);
  assert.equal(r1.width, 90);
  assert.equal(r1.height, 30);
  assert.equal(presenter.upload(backend, 1).uploaded, false, 'same frameId with backend shorthand skips');
});

test('presenter upload with unresolved VElement and no backend throws structured BACKING_UNAVAILABLE', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const el = createVirtualCanvasElement({ width: 100, height: 50 });
  assert.throws(
    () => presenter.upload(el, { frameId: 1 }),
    (err) => err.code === CODES.BACKING_UNAVAILABLE,
  );
  assert.throws(
    () => presenter.upload(backendWithoutContexts(), {}),
    (err) => err.code === CODES.BACKING_UNAVAILABLE,
  );
});

function backendWithoutContexts() {
  return createCanvasBackend({ createHostCanvas: createFakeHostCanvasFactory() });
}

test('presenter upload with zero-size backing does not allocate texture and drawReady stays false', () => {
  const gl = createMockGL();
  const hostCanvas = createFakeHostCanvas(0, 0);
  const presenter = createCanvasTexturePresenter({ gl });
  const r = presenter.upload(hostCanvas, { frameId: 1 });
  assert.equal(r.uploaded, false);
  assert.equal(r.reason, 'zero-size');
  assert.equal(presenter.drawReady(), false);
  assert.equal(gl.callsTo('texStorage2D').length, 0);

  hostCanvas.width = 10;
  hostCanvas.height = 10;
  const r2 = presenter.upload(hostCanvas, { frameId: 2 });
  assert.equal(r2.uploaded, true);
  assert.equal(presenter.drawReady(), true);
});

test('presenter upload to non-default unit delegates to the manager unit-0 upload path and preserves unit 2 and caller active unit', () => {
  const gl = createMockGL();
  gl.activeTexture(GL.TEXTURE0 + 1);
  const presenter = createCanvasTexturePresenter({ gl, unit: 2 });
  presenter.upload(createFakeHostCanvas(8, 8), { frameId: 1 });

  const subCall = gl.callsTo('texSubImage2D')[0];
  assert.equal(subCall.activeUnit, 0, 'manager uploads on its canonical unit 0');
  assert.equal(subCall.args.length, 7);
  assert.equal(gl.textures[0].subUploads[0].activeUnit, 0, 'mock recorded subUpload on unit 0 with our texture bound');
  assert.equal(gl.activeUnit, 1, 'caller active unit 1 restored');
  assert.equal(gl.boundByUnit.get(2) || null, null, 'prior (empty) binding on unit 2 preserved');
  assert.equal(gl.boundByUnit.get(0) || null, null, 'prior (empty) unit 0 binding restored by the manager/restore wrapper');
});


test('presenter works with minimal air-vnode contract-only backend { getContext, toDataURL } via upload(backend, frameId)', () => {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const fullBackend = createCanvasBackend({ createHostCanvas: factory });
  // Only expose the two M530 contract methods to simulate pure contract object:
  const minimalBackend = {
    getContext: (el, kind, attrs) => fullBackend.getContext(el, kind, attrs),
    toDataURL: (el, type, quality) => fullBackend.toDataURL(el, type, quality),
  };
  const el = createVirtualCanvasElement({ width: 75, height: 25 });
  minimalBackend.getContext(el, '2d');

  const presenter = createCanvasTexturePresenter({ gl });
  const r1 = presenter.upload(minimalBackend, { canvasEl: el, frameId: 1 });
  assert.equal(r1.uploaded, true);
  assert.equal(r1.width, 75);
  assert.equal(r1.height, 25);
  assert.equal(gl.callsTo('texSubImage2D')[0].args.length, 7);
  assert.equal(gl.callsTo('texSubImage2D')[0].args[6], factory.created[0]);

  const r2 = presenter.upload(el, { backend: minimalBackend, frameId: 1 });
  assert.equal(r2.uploaded, false);
  assert.equal(gl.callsTo('texSubImage2D').length, 1, 'unchanged frameId skipped even for minimal backend');
});

test('presenter upload via getContext fallback finds ctx.canvas when backend has only getContext', () => {
  const gl = createMockGL();
  const hostCanvas = createFakeHostCanvas(20, 10);
  const fakeCtx = { canvas: hostCanvas };
  const backendOnlyGetContext = { getContext: () => fakeCtx };
  const el = createVirtualCanvasElement({ width: 20, height: 10 });
  const presenter = createCanvasTexturePresenter({ gl, backend: backendOnlyGetContext });

  const res = presenter.upload(el, { frameId: 1 });
  assert.equal(res.uploaded, true);
  assert.equal(gl.callsTo('texSubImage2D')[0].args[6], hostCanvas);
});

test('presenter draw delegates to renderer.compositeLayer with texture handle and orientation uvRect', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  presenter.upload(createFakeHostCanvas(32, 32), { frameId: 1 });

  let params = null;
  const out = presenter.draw({
    renderer: {
      compositeLayer(p) {
        params = p;
        return { ok: true };
      },
    },
    rect: [0, 0, 32, 32],
  });
  assert.deepEqual(out, { ok: true });
  assert.equal(params.handle, presenter.getTextureHandle());
  assert.equal(params.texture, presenter.getTextureHandle());
  assert.deepEqual(params.uvRect, [0, 1, 1, 0]);
});

test('presenter uploadAll(backend) uploads all initialized 2d canvases in one pass with shared frameId', () => {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const e1 = createVirtualCanvasElement({ width: 10, height: 20 });
  const e2 = createVirtualCanvasElement({ width: 30, height: 40 });
  backend.getContext(e1, '2d');
  backend.getContext(e2, '2d');

  const presenter = createCanvasTexturePresenter({ gl });
  const results1 = presenter.uploadAll(backend, { frameId: 'frame-A' });
  assert.equal(results1.length, 2);
  assert.ok(results1.every((r) => r.uploaded));
  assert.equal(gl.callsTo('texSubImage2D').length, 2);

  const results2 = presenter.uploadAll(backend, { frameId: 'frame-A' });
  assert.ok(results2.every((r) => !r.uploaded));
  assert.equal(gl.callsTo('texSubImage2D').length, 2, 'second pass with same frameId skips both');
});

test('presenter markDirty forces re-upload on same size without texStorage2D reallocation, and zero-size roundtrip re-allocates', () => {
  const gl = createMockGL();
  const hostCanvas = createFakeHostCanvas(20, 20);
  const presenter = createCanvasTexturePresenter({ gl });

  presenter.upload(hostCanvas, { frameId: 1 });
  assert.equal(presenter.markDirty(hostCanvas), true);
  presenter.upload(hostCanvas, { frameId: 1 });
  assert.equal(gl.callsTo('texStorage2D').length, 1, 'markDirty does not reallocate immutable storage');
  assert.equal(gl.callsTo('texSubImage2D').length, 2);

  hostCanvas.width = 0;
  hostCanvas.height = 0;
  presenter.upload(hostCanvas, { frameId: 2 });
  assert.equal(presenter.drawReady(), false);

  hostCanvas.width = 20;
  hostCanvas.height = 20;
  presenter.upload(hostCanvas, { frameId: 1 });
  assert.equal(gl.callsTo('texStorage2D').length, 2, 'zero-size roundtrip forces fresh storage allocation');
  assert.equal(presenter.drawReady(), true);
});

function createContractFakeTextureManager(gl) {
  const map = new Map();
  let nextId = 1;
  const activeNow = () => {
    const a = gl.getParameter(gl.ACTIVE_TEXTURE);
    return typeof a === 'number' && a >= gl.TEXTURE0 ? a : gl.TEXTURE0;
  };
  return {
    createTexture(opts) {
      const id = nextId++;
      const handle = gl.createTexture();
      const prevActive = activeNow();
      try {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, handle);
        gl.texStorage2D(gl.TEXTURE_2D, 1, opts.format === 'r8' ? gl.R8 : gl.RGBA8, opts.width, opts.height);
        if (opts.source) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, opts.source);
      } finally {
        gl.activeTexture(prevActive);
      }
      map.set(id, { handle, width: opts.width, height: opts.height, refCount: 1 });
      return id;
    },
    updateSubTexture(id, update) {
      const rec = map.get(id);
      if (!rec) throw new Error('contract fake textureManager: unknown texture');
      const prevActive = activeNow();
      try {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, rec.handle);
        if (update.source) {
          gl.texSubImage2D(gl.TEXTURE_2D, 0, update.x, update.y, update.width, update.height, gl.RGBA, gl.UNSIGNED_BYTE, update.source);
        }
      } finally {
        gl.activeTexture(prevActive);
      }
      return 0;
    },
    savePrimaryBinding() {
      const prevActive = activeNow();
      let bound = null;
      try {
        gl.activeTexture(gl.TEXTURE0);
        bound = gl.getParameter(gl.TEXTURE_BINDING_2D) || null;
      } finally {
        gl.activeTexture(prevActive);
      }
      return { known: true, handle: bound };
    },
    restorePrimaryBinding(saved) {
      const prevActive = activeNow();
      try {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, saved && saved.handle ? saved.handle : null);
      } finally {
        gl.activeTexture(prevActive);
      }
    },
    release(id) {
      const rec = map.get(id);
      if (!rec) return false;
      gl.deleteTexture(rec.handle);
      map.delete(id);
      return true;
    },
    has(id) {
      return map.has(id);
    },
    getTextureHandle(id) {
      return map.get(id).handle;
    },
    getTextureInfo(id) {
      const rec = map.get(id);
      return { texId: id, width: rec.width, height: rec.height };
    },
    bindTexture(id) {
      if (id === null) {
        gl.bindTexture(gl.TEXTURE_2D, null);
        return true;
      }
      gl.bindTexture(gl.TEXTURE_2D, map.get(id).handle);
      return true;
    },
    invalidateBindCache() {},
    getStats() {
      return { textures: map.size };
    },
  };
}

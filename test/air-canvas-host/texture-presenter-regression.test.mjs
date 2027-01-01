import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvasBackend } from '../../src/air-canvas-host/canvas-backend.mjs';
import { createCanvasTexturePresenter } from '../../src/air-canvas-host/texture-presenter.mjs';
import { CANVAS_HOST_ERROR_CODES as CODES } from '../../src/air-canvas-host/errors.mjs';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { VirtualDocument } from '../../src/air-vnode/document.mjs';
import { INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  GL,
  createMockGL,
  createFakeHostCanvas,
  createFakeHostCanvasFactory,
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

test('P2-1 draw and getTextureHandle refuse stale handle after zero-size transition and release old GPU texture', () => {
  const gl = createMockGL();
  const hostCanvas = createFakeHostCanvas(100, 50);
  const presenter = createCanvasTexturePresenter({ gl });
  const r1 = presenter.upload(hostCanvas, { frameId: 1 });
  assert.equal(presenter.drawReady(), true);
  const h1 = r1.handle;

  hostCanvas.width = 0;
  hostCanvas.height = 0;
  const r2 = presenter.upload(hostCanvas, { frameId: 2 });
  assert.equal(r2.reason, 'zero-size');
  assert.equal(r2.uploaded, false);
  assert.equal(r2.handle, null);
  assert.equal(r2.texture, null);
  assert.equal(r2.texId, null);
  assert.equal(h1.deleted, true, 'zero-size transition releases old GPU texture');
  assert.equal(presenter.getTextureHandle(), null);
  assert.equal(presenter.getTextureId(), null);
  assert.equal(presenter.getTextureInfo().handle, null);
  assert.equal(presenter.getTextureInfo().ready, false);
  assert.equal(presenter.drawReady(), false);

  let drew = false;
  assert.throws(
    () => presenter.draw({ drawFn() { drew = true; } }),
    (err) => err.name === 'AirCanvasHostError' && err.code === CODES.TEXTURE_NOT_READY,
  );
  assert.equal(drew, false, 'drawFn never invoked for zero-size not-ready entry');

  // Recover when backing becomes non-zero again.
  hostCanvas.width = 50;
  hostCanvas.height = 25;
  const r3 = presenter.upload(hostCanvas, { frameId: 3 });
  assert.equal(r3.uploaded, true);
  assert.equal(presenter.drawReady(), true);
  assert.ok(presenter.getTextureHandle());
});

test('P2-1 draw and getTextureHandle refuse stale handle after failed texSubImage2D and retry same frameId', () => {
  const gl = createMockGL();
  const hostCanvas = createFakeHostCanvas(100, 50);
  const presenter = createCanvasTexturePresenter({ gl });
  presenter.upload(hostCanvas, { frameId: 1 });
  const h1 = presenter.getTextureHandle();

  gl.injectSubImageFailure(new Error('device lost on sub image'));
  assert.throws(
    () => presenter.upload(hostCanvas, { frameId: 2 }),
    (err) => err.code === CODES.UPLOAD_FAILED,
  );
  assert.equal(presenter.getTextureInfo().ready, false);
  assert.equal(presenter.drawReady(), false);
  assert.equal(presenter.getTextureHandle(), null);
  assert.equal(presenter.getTextureId(), null);
  assert.equal(h1.deleted, false, 'old GL texture still allocated (not deleted) on failed content upload');

  let drew = false;
  assert.throws(
    () => presenter.draw({ drawFn() { drew = true; } }),
    (err) => err.code === CODES.TEXTURE_NOT_READY,
  );
  assert.equal(drew, false);

  // Same frameId retry must re-upload (not skip as unchanged).
  const r3 = presenter.upload(hostCanvas, { frameId: 2 });
  assert.equal(r3.uploaded, true);
  assert.equal(presenter.drawReady(), true);
  presenter.draw({ drawFn: (h) => { drew = h; } });
  assert.ok(drew);
});

test('P2-1 getTextureHandle(key) and getTextureHandle(entryLike) honor entry.ready', () => {
  const gl = createMockGL();
  const hostCanvas = createFakeHostCanvas(30, 30);
  const presenter = createCanvasTexturePresenter({ gl });
  const res = presenter.upload(hostCanvas, { key: 'ui', frameId: 1 });
  assert.ok(presenter.getTextureHandle('ui'));
  assert.ok(presenter.getTextureHandle({ key: 'ui', id: res.entryId }));
  assert.equal(presenter.getTextureHandle({ id: res.entryId }), presenter.getTextureHandle('ui'));

  gl.injectSubImageFailure(new Error('boom'));
  assert.throws(() => presenter.upload(hostCanvas, { key: 'ui', frameId: 2 }));
  assert.equal(presenter.getTextureHandle('ui'), null);
  assert.equal(presenter.getTextureHandle({ key: 'ui', id: res.entryId }), null);
  assert.ok(res.handle && res.handle.deleted === false);
});

test('P2-2 textureManager + unit:2 preserves unit 0 TEXTURE_BINDING_2D, unit 2 binding, active unit and UNPACK state', async (t) => {
  for (const [label, makeTm] of [
    ['real air-texture manager', (gl) => createTextureManager({ gl })],
    ['contract fake manager', (gl) => createContractFakeManager(gl)],
  ]) {
    const gl = createMockGL();
    const unit0Tex = gl.createTexture();
    const unit2Tex = gl.createTexture();
    gl.activeTexture(GL.TEXTURE0);
    gl.bindTexture(GL.TEXTURE_2D, unit0Tex);
    gl.activeTexture(GL.TEXTURE0 + 2);
    gl.bindTexture(GL.TEXTURE_2D, unit2Tex);
    gl.pixelStorei(GL.UNPACK_ALIGNMENT, 4);
    gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, true);
    gl.activeTexture(GL.TEXTURE0 + 5);

    const tm = makeTm(gl);
    const presenter = createCanvasTexturePresenter({ gl, textureManager: tm, unit: 2 });
    const hostCanvas = createFakeHostCanvas(64, 32);
    const r1 = presenter.upload(hostCanvas, { frameId: 1 });
    assert.equal(r1.uploaded, true, `${label}: first upload`);

    assert.equal(gl.activeUnit, 5, `${label}: active unit restored`);
    assert.equal(gl.boundByUnit.get(0), unit0Tex, `${label}: unit 0 binding preserved`);
    assert.equal(gl.boundByUnit.get(2), unit2Tex, `${label}: unit 2 binding preserved`);
    assert.equal(gl.getParameter(GL.UNPACK_ALIGNMENT), 4, `${label}: UNPACK_ALIGNMENT restored`);
    assert.equal(gl.getParameter(GL.UNPACK_FLIP_Y_WEBGL), true, `${label}: UNPACK_FLIP_Y restored`);

    hostCanvas.width = 128;
    const r2 = presenter.upload(hostCanvas, { frameId: 2 });
    assert.equal(r2.resized, true, `${label}: resize reallocates`);
    assert.equal(gl.activeUnit, 5, `${label}: active unit restored after resize`);
    assert.equal(gl.boundByUnit.get(0), unit0Tex, `${label}: unit 0 binding preserved after resize`);
    assert.equal(gl.boundByUnit.get(2), unit2Tex, `${label}: unit 2 binding preserved after resize`);

    // Also verify failure path preserves unit 0 binding.
    gl.injectSubImageFailure(new Error('fail on unit 2'));
    assert.throws(() => presenter.upload(hostCanvas, { frameId: 3 }), (err) => err.code === CODES.UPLOAD_FAILED);
    assert.equal(gl.activeUnit, 5, `${label}: active unit restored on failure`);
    assert.equal(gl.boundByUnit.get(0), unit0Tex, `${label}: unit 0 binding preserved on failure`);
    assert.equal(gl.boundByUnit.get(2), unit2Tex, `${label}: unit 2 binding preserved on failure`);
    t.diagnostic(label);
  }
});

test('P2-3 atomic resize direct GL: texStorage2D or texSubImage2D failure keeps old texture, handle, dimensions and drawability', () => {
  for (const failureKind of ['texStorage2D', 'texSubImage2D']) {
    const gl = createMockGL();
    const hostCanvas = createFakeHostCanvas(100, 80);
    const presenter = createCanvasTexturePresenter({ gl });
    presenter.upload(hostCanvas, { frameId: 1 });
    const h1 = presenter.getTextureHandle();
    const id1 = presenter.getTextureId();

    hostCanvas.width = 200;
    hostCanvas.height = 120;
    if (failureKind === 'texStorage2D') gl.injectTexStorageFailure(new Error('storage OOM'));
    else gl.injectSubImageFailure(new Error('resize subimage failed'));

    assert.throws(
      () => presenter.upload(hostCanvas, { frameId: 2 }),
      (err) => {
        assert.equal(err.code, CODES.UPLOAD_FAILED);
        assert.equal(err.previousWidth, 100);
        assert.equal(err.previousHeight, 80);
        return true;
      },
    );

    assert.equal(h1.deleted, false, `${failureKind}: old texture NOT pre-destroyed`);
    assert.equal(presenter.getTextureHandle(), h1, `${failureKind}: getTextureHandle returns live old handle`);
    assert.equal(presenter.getTextureId(), id1, `${failureKind}: getTextureId stays the old manager texId`);
    assert.equal(presenter.getTextureInfo().width, 100);
    assert.equal(presenter.getTextureInfo().height, 80);
    assert.equal(presenter.drawReady(), true, `${failureKind}: last good frame still drawable`);

    let drawnHandle = null;
    presenter.draw({ drawFn: (h) => { drawnHandle = h; } });
    assert.equal(drawnHandle, h1);

    // Partially created new texture must be cleaned up (no leaked live textures besides h1).
    assert.deepEqual(gl.textures.filter((tx) => !tx.deleted), [h1], `${failureKind}: only previous texture alive`);

    // Retry succeeds and deletes old texture AFTER new texture upload.
    gl.resetCalls();
    const r3 = presenter.upload(hostCanvas, { frameId: 3 });
    assert.equal(r3.uploaded, true);
    assert.equal(r3.resized, true);
    assert.notEqual(r3.handle, h1);
    assert.equal(h1.deleted, true, 'old texture deleted after successful atomic resize');
    assert.equal(r3.handle.deleted, false);
  }
});

test('P2-3 atomic resize textureManager: texStorage2D or texSubImage2D failure keeps tm.has(id1) and valid handle/id', () => {
  for (const failureKind of ['texStorage2D', 'texSubImage2D']) {
    const gl = createMockGL();
    const tm = createTextureManager({ gl });
    const hostCanvas = createFakeHostCanvas(100, 100);
    const presenter = createCanvasTexturePresenter({ gl, textureManager: tm });
    const r1 = presenter.upload(hostCanvas, { frameId: 1 });
    const id1 = r1.texId;
    const h1 = tm.getTextureHandle(id1);

    hostCanvas.width = 200;
    hostCanvas.height = 150;
    if (failureKind === 'texStorage2D') gl.injectTexStorageFailure(new Error('tm storage OOM'));
    else gl.injectSubImageFailure(new Error('presenter subimage failed'));

    assert.throws(
      () => presenter.upload(hostCanvas, { frameId: 2 }),
      (err) => err.name === 'AirCanvasHostError' && err.code === CODES.UPLOAD_FAILED,
    );

    assert.equal(tm.has(id1), true, `${failureKind}: old manager texture still registered`);
    assert.equal(h1.deleted, false, `${failureKind}: old GL handle not deleted`);
    assert.equal(presenter.getTextureId(), id1, `${failureKind}: getTextureId returns id1`);
    assert.equal(presenter.getTextureHandle(), h1, `${failureKind}: getTextureHandle returns h1`);
    assert.equal(presenter.drawReady(), true);
    assert.equal(tm.getStats().textures, 1, `${failureKind}: failed new manager texture cleaned up (no leak)`);
    assert.deepEqual(gl.textures.filter((tx) => !tx.deleted), [h1], `${failureKind}: only old GL texture alive`);

    // Retry succeeds: new texId registered, old released after upload.
    const r3 = presenter.upload(hostCanvas, { frameId: 3 });
    assert.equal(r3.uploaded, true);
    assert.notEqual(r3.texId, id1);
    assert.equal(tm.has(id1), false);
    assert.equal(tm.has(r3.texId), true);
    assert.equal(presenter.getTextureId(), r3.texId);
    assert.equal(presenter.getTextureHandle(), tm.getTextureHandle(r3.texId));
    assert.equal(tm.getStats().textures, 1);
  }
});

test('P2-3 resize old texture release happens strictly AFTER new texture upload (not pre-destroyed)', () => {
  const gl = createMockGL();
  const hostCanvas = createFakeHostCanvas(50, 50);
  const presenter = createCanvasTexturePresenter({ gl });
  presenter.upload(hostCanvas, { frameId: 1 });
  const h1 = presenter.getTextureHandle();

  hostCanvas.width = 80;
  gl.resetCalls();
  presenter.upload(hostCanvas, { frameId: 2 });

  const subIdx = gl.calls.findIndex((c) => c.method === 'texSubImage2D');
  const delIdx = gl.calls.findIndex((c) => c.method === 'deleteTexture' && c.args[0] === h1);
  assert.ok(subIdx >= 0, 'uploaded on new texture');
  assert.ok(delIdx > subIdx, 'old texture deleted only after new texture upload succeeds');
});

test('P2-3 stale external texId with released manager entry never throws raw Error from getTextureHandle or upload result', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const hostCanvas = createFakeHostCanvas(20, 20);
  const presenter = createCanvasTexturePresenter({ gl, textureManager: tm });
  presenter.upload(hostCanvas, { key: 'a', frameId: 1 });
  const texId = presenter.getTextureId('a');

  // External actor releases the underlying manager texture directly.
  tm.release(texId);
  assert.equal(tm.has(texId), false);
  assert.doesNotThrow(() => presenter.getTextureHandle('a'));
  assert.equal(presenter.getTextureHandle('a'), null);
  assert.equal(presenter.getTextureId('a'), null);
  assert.equal(presenter.getTextureInfo().handle, null);

  const r = presenter.upload(hostCanvas, { key: 'a', frameId: 1 });
  assert.equal(r.uploaded, true, 're-allocates cleanly when manager entry vanished');
  assert.ok(r.handle);
  assert.equal(presenter.getTextureId('a'), r.texId);

  // Invalid backend throws structured INVALID_BACKEND instead of raw TypeError.
  assert.throws(
    () => presenter.upload({ canvasEl: createFakeHostCanvas(10, 10), backend: { foo: 1 } }, { frameId: 1 }),
    (err) => err.code === CODES.INVALID_BACKEND,
  );
});

test('P2-4 buildQuadInstance normalizes partial aPosSize/instance options into a 44-float Float32Array', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  presenter.upload(createFakeHostCanvas(100, 50), { frameId: 1 });

  const onlyPos = presenter.buildQuadInstance({ aPosSize: [1, 2, 3, 4] });
  assert.ok(onlyPos instanceof Float32Array);
  assert.equal(onlyPos.length, INSTANCE_STRIDE_FLOATS);
  assert.deepEqual(Array.from(onlyPos.slice(0, 4)), [1, 2, 3, 4]);
  assert.deepEqual(Array.from(onlyPos.slice(4, 8)), [1, 0, 0, 1], 'aMatLoc1 default');
  assert.deepEqual(Array.from(onlyPos.slice(16, 20)), [1, 1, 1, 1], 'aColor default');
  assert.equal(onlyPos[20], RENDER_KIND.TEXTURE_QUAD);
  assert.equal(onlyPos[22], -1);
  assert.equal(onlyPos[23], 0);
  assert.deepEqual(Array.from(onlyPos.slice(32, 36)), [-1, -1, -1, -1], 'aClipRect default');
  assert.deepEqual(Array.from(onlyPos.slice(36, 40)), [0, 0, 1, 1], 'aUVRect default');

  const withEmptyInstance = presenter.buildQuadInstance({ aPosSize: [5, 6, 7, 8], instance: {} });
  assert.ok(withEmptyInstance instanceof Float32Array);
  assert.equal(withEmptyInstance.length, INSTANCE_STRIDE_FLOATS);
  assert.deepEqual(Array.from(withEmptyInstance.slice(0, 4)), [5, 6, 7, 8]);

  const partialFields = presenter.buildQuadInstance({
    aPosSize: [10, 20, 30, 40],
    instance: { aColor: [1, 0, 0, 0.5], aUVRect: [0, 1, 1, 0] },
  });
  assert.ok(partialFields instanceof Float32Array);
  assert.deepEqual(Array.from(partialFields.slice(0, 4)), [10, 20, 30, 40]);
  assert.deepEqual(Array.from(partialFields.slice(16, 20)), [1, 0, 0, 0.5]);
  assert.deepEqual(Array.from(partialFields.slice(36, 40)), [0, 1, 1, 0]);

  const instanceOnly = presenter.buildQuadInstance({ instance: { aPosSize: [9, 8, 7, 6], aParams: [RENDER_KIND.TEXTURE_QUAD, 3, -1, 16] } });
  assert.ok(instanceOnly instanceof Float32Array);
  assert.equal(instanceOnly.length, INSTANCE_STRIDE_FLOATS);
  assert.deepEqual(Array.from(instanceOnly.slice(0, 4)), [9, 8, 7, 6]);
  assert.deepEqual(Array.from(instanceOnly.slice(20, 24)), [RENDER_KIND.TEXTURE_QUAD, 3, -1, 16]);

  // Existing overloads still return stride-length Float32Array.
  assert.equal(presenter.buildQuadInstance([1, 2, 3, 4]).length, INSTANCE_STRIDE_FLOATS);
  assert.equal(presenter.buildQuadInstance({ x: 1, y: 2, width: 3, height: 4 }).length, INSTANCE_STRIDE_FLOATS);
  assert.equal(presenter.buildQuadInstance().length, INSTANCE_STRIDE_FLOATS);
});

test('P2-5 draw wraps drawFn, drawTextureQuad, compositeLayer and non-Error throws into DRAW_FAILED with cause and records error', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  presenter.upload(createFakeHostCanvas(16, 16), { frameId: 1 });

  const raw = new Error('gpu draw boom');
  assert.throws(
    () => presenter.draw({ drawFn() { throw raw; } }),
    (err) => {
      assert.equal(err.name, 'AirCanvasHostError');
      assert.equal(err.code, CODES.DRAW_FAILED);
      assert.equal(err.cause, raw);
      assert.equal(err.target, 'drawFn');
      assert.match(err.message, /gpu draw boom/);
      return true;
    },
  );

  assert.throws(
    () => presenter.draw({ renderer: { drawTextureQuad() { throw new Error('quad fail'); } } }),
    (err) => err.code === CODES.DRAW_FAILED && err.target === 'drawTextureQuad' && err.cause.message === 'quad fail',
  );
  assert.throws(
    () => presenter.draw({ renderer: { compositeLayer() { throw 'layer string failure'; } } }),
    (err) => err.code === CODES.DRAW_FAILED && err.target === 'compositeLayer' && err.cause === 'layer string failure' && /layer string failure/.test(err.message),
  );
  assert.throws(
    () => presenter.draw({ drawFn() { throw raw; } }),
    (err) => err.code === CODES.DRAW_FAILED,
  );

  // Already-structured AirCanvasHostError is preserved (not double-wrapped).
  assert.throws(
    () => presenter.draw({
      drawFn() {
        const e = new Error('inner structured');
        e.name = 'AirCanvasHostError';
        e.code = CODES.TEXTURE_NOT_READY;
        throw e;
      },
    }),
    (err) => err.code === CODES.TEXTURE_NOT_READY && err.message === 'inner structured',
  );

  assert.equal(presenter.getStats().lastError.code, CODES.TEXTURE_NOT_READY);
  assert.ok(presenter.getErrors().some((e) => e.code === CODES.DRAW_FAILED));
});

test('P2-5 every declared CANVAS_HOST_ERROR_CODES entry is used in src/air-canvas-host', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const srcDir = join(here, '..', '..', 'src', 'air-canvas-host');
  const allSrc = ['canvas-backend.mjs', 'texture-presenter.mjs', 'errors.mjs']
    .map((f) => readFileSync(join(srcDir, f), 'utf8'))
    .join('\n');
  for (const key of Object.keys(CODES)) {
    assert.ok(allSrc.includes(`CODES.${key}`), `error code ${key} must be referenced by src`);
  }
});

test('end-to-end M530 VirtualDocument -> canvasBackend -> presenter -> draw with real VElement sizes and drawImage bridge', () => {
  const doc = new VirtualDocument();
  const factory = createFakeHostCanvasFactory({ canvasOptions: { strictImageSource: true } });
  const backend = createCanvasBackend({ createHostCanvas: factory });
  doc.setCanvasBackend(backend);

  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl, backend });

  const sprite = doc.createElement('canvas');
  sprite.width = 32;
  sprite.height = 32;
  sprite.getContext('2d').fillRect(0, 0, 32, 32);

  const scene = doc.createElement('canvas');
  scene.width = 320;
  scene.height = 200;
  const sctx = scene.getContext('2d');
  sctx.drawImage(sprite, 10, 20);
  const sceneHost = backend.getHostCanvas(scene);
  assert.notEqual(sceneHost, factory.created[0], 'scene host canvas is distinct from sprite host canvas');
  assert.equal(sceneHost.contexts2d[0].ops.at(-1).args[0], backend.getHostCanvas(sprite));

  const r1 = presenter.upload(scene, { frameId: 1 });
  assert.equal(r1.width, 320);
  assert.equal(r1.height, 200);
  assert.equal(r1.uploaded, true);
  assert.equal(presenter.upload(scene, { frameId: 1 }).uploaded, false, 'same frameId skipped');
  assert.equal(presenter.draw({ drawFn: (h) => h }), presenter.getTextureHandle());
});

function createContractFakeManager(gl) {
  const map = new Map();
  let nextId = 1;
  function activeNow() {
    try {
      const a = gl.getParameter(gl.ACTIVE_TEXTURE);
      return typeof a === 'number' && a >= gl.TEXTURE0 ? a : gl.TEXTURE0;
    } catch {
      return gl.TEXTURE0;
    }
  }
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
      map.set(id, { handle });
      return id;
    },
    updateSubTexture(id, update) {
      const rec = map.get(id);
      if (!rec) throw new Error('contract fake manager: unknown texture');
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
    invalidateBindCache() {},
  };
}

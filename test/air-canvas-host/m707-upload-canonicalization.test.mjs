import test from 'node:test';
import assert from 'node:assert/strict';
import { createCanvasBackend } from '../../src/air-canvas-host/canvas-backend.mjs';
import { createCanvasTexturePresenter } from '../../src/air-canvas-host/texture-presenter.mjs';
import {
  createMockGL,
  createFakeHostCanvas,
  createFakeHostCanvasFactory,
  createVirtualCanvasElement,
} from './helpers.mjs';

function glTexturesAlive(gl) {
  return gl.textures.filter((t) => !t.deleted);
}

test('M707 F2: upload(el, { backend }) and upload(host) share one entry and one texture', () => {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 40, height: 30 });
  backend.getContext(el, '2d');
  const host = backend.getHostCanvas(el);
  const presenter = createCanvasTexturePresenter({ gl });

  const r1 = presenter.upload(el, { backend, frameId: 1 });
  assert.equal(r1.reason, 'created');
  const r2 = presenter.upload(host, { backend, frameId: 1 });
  assert.equal(r2.reason, 'unchanged', 'same backing + same frameId skips');
  assert.equal(r2.entryId, r1.entryId, 'host upload resolves the element entry');
  assert.equal(r2.handle, r1.handle);
  assert.equal(presenter.getStats().textures, 1, 'no duplicate entry minted for the host');
  assert.equal(gl.callsTo('texStorage2D').length, 1);

  const r3 = presenter.upload(host, { backend, frameId: 2 });
  assert.equal(r3.reason, 'uploaded');
  assert.equal(r3.entryId, r1.entryId);
  assert.equal(r3.handle, r1.handle);
  assert.equal(gl.callsTo('texStorage2D').length, 1, 'shared entry never reallocates storage for the same backing');
  assert.equal(glTexturesAlive(gl).length, 1, 'exactly one GPU texture exists for the backing');
  assert.equal(gl.callsTo('texSubImage2D').length, 2);
  assert.equal(gl.callsTo('texSubImage2D')[1].args[6], host, 'second upload reads the same host backing');
});

test('M707 F2 reverse order: upload(host) first then upload(el, { backend }) shares the entry and texture', () => {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 24, height: 16 });
  backend.getContext(el, '2d');
  const host = backend.getHostCanvas(el);
  const presenter = createCanvasTexturePresenter({ gl });

  const r1 = presenter.upload(host, { frameId: 1 });
  assert.equal(r1.reason, 'created');
  const r2 = presenter.upload(el, { backend, frameId: 1 });
  assert.equal(r2.reason, 'unchanged', 'element upload resolves the host-created entry on the same backing');
  assert.equal(r2.entryId, r1.entryId);
  assert.equal(r2.handle, r1.handle);
  assert.equal(presenter.getStats().textures, 1);
  assert.equal(glTexturesAlive(gl).length, 1);

  const r3 = presenter.upload(el, { backend, frameId: 2 });
  assert.equal(r3.reason, 'uploaded');
  assert.equal(r3.entryId, r1.entryId);
  assert.equal(r3.handle, r1.handle);
  assert.equal(glTexturesAlive(gl).length, 1);
});

test('M707 F2 descriptor styles resolve the same canonical entry as element and host uploads', () => {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 18, height: 12 });
  backend.getContext(el, '2d');
  const host = backend.getHostCanvas(el);
  const presenter = createCanvasTexturePresenter({ gl });

  const r1 = presenter.upload(el, { backend, frameId: 'f1' });
  assert.equal(r1.reason, 'created');
  for (const target of [{ canvas: host, frameId: 'f1' }, { source: host, frameId: 'f1' }, { canvasEl: host, backend, frameId: 'f1' }]) {
    const r = presenter.upload(target);
    assert.equal(r.entryId, r1.entryId, `descriptor ${JSON.stringify(Object.keys(target))} shares the canonical entry`);
    assert.equal(r.reason, 'unchanged');
  }
  assert.equal(presenter.getStats().textures, 1);
  assert.equal(glTexturesAlive(gl).length, 1);
});

test('M707 F2 markDirty matches both element and canvas identities after canonicalization', () => {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 20, height: 20 });
  backend.getContext(el, '2d');
  const host = backend.getHostCanvas(el);
  const presenter = createCanvasTexturePresenter({ gl });

  // Host-first order: the element identity was added after the host entry existed.
  presenter.upload(host, { frameId: 1 });
  presenter.upload(el, { backend, frameId: 1 });
  assert.equal(presenter.upload(el, { backend, frameId: 1 }).reason, 'unchanged');
  assert.equal(presenter.markDirty(el), true, 'markDirty(element) matches the host-created shared entry');
  assert.equal(presenter.upload(el, { backend, frameId: 1 }).reason, 'uploaded', 'element markDirty forces re-upload');
  assert.equal(presenter.markDirty(host), true, 'markDirty(host) matches the shared entry');
  assert.equal(presenter.upload(el, { backend, frameId: 1 }).reason, 'uploaded', 'host markDirty forces re-upload');
  assert.equal(presenter.upload(host, { frameId: 1 }).reason, 'unchanged', 'shared entry skips again once the dirty flag is consumed');
  assert.equal(presenter.markDirty(host), true);
  assert.equal(presenter.upload(host, { frameId: 1 }).reason, 'uploaded', 'host-style upload consumes the shared entry dirty flag too');

  const unrelated = createVirtualCanvasElement({ width: 8, height: 8 });
  assert.equal(presenter.markDirty(unrelated), false, 'unrelated targets never match');
  assert.equal(presenter.getStats().textures, 1);
});

test('M707 F2 dispose matches canvas or element identity and releases the shared texture once', () => {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 26, height: 18 });
  backend.getContext(el, '2d');
  const host = backend.getHostCanvas(el);
  const presenter = createCanvasTexturePresenter({ gl });

  // Entry created by host upload; disposed by element target.
  const r1 = presenter.upload(host, { frameId: 1 });
  presenter.upload(el, { backend, frameId: 1 });
  assert.equal(presenter.dispose(el), true, 'dispose(element) matches the host-created entry');
  assert.equal(r1.handle.deleted, true, 'shared GL texture released');
  assert.equal(presenter.getStats().textures, 0);
  assert.equal(presenter.dispose(el), false, 'entry is gone');
  const r2 = presenter.upload(el, { backend, frameId: 2 });
  assert.equal(r2.reason, 'created', 'post-dispose upload mints a fresh entry');
  assert.notEqual(r2.entryId, r1.entryId);

  // Entry created by element upload; disposed by canvas target.
  assert.equal(presenter.dispose(host), true, 'dispose(host) matches the element entry on that backing');
  assert.equal(r2.handle.deleted, true);
  assert.equal(presenter.getStats().textures, 0);
  const r3 = presenter.upload(host, { frameId: 3 });
  assert.equal(r3.reason, 'created');
  assert.equal(glTexturesAlive(gl).length, 1, 'only the fresh entry texture is alive');
});

test('M707 F2 two elements sharing one backing canvas share a single entry and both match markDirty/dispose', () => {
  const gl = createMockGL();
  const sharedHost = createFakeHostCanvas(32, 32);
  const backend = { getHostCanvas: () => sharedHost };
  const elA = createVirtualCanvasElement({ width: 32, height: 32 });
  const elB = createVirtualCanvasElement({ width: 32, height: 32 });
  const presenter = createCanvasTexturePresenter({ gl });

  const rA = presenter.upload(elA, { backend, frameId: 1 });
  assert.equal(rA.reason, 'created');
  const rB = presenter.upload(elB, { backend, frameId: 1 });
  assert.equal(rB.reason, 'unchanged', 'second element on the same backing resolves the shared entry');
  assert.equal(rB.entryId, rA.entryId);
  assert.equal(presenter.getStats().textures, 1);
  assert.equal(glTexturesAlive(gl).length, 1);

  assert.equal(presenter.markDirty(elA), true);
  assert.equal(presenter.upload(elB, { backend, frameId: 1 }).reason, 'uploaded', 'elA markDirty forces the shared entry');
  assert.equal(presenter.markDirty(elB), true);
  assert.equal(presenter.upload(elA, { backend, frameId: 1 }).reason, 'uploaded', 'elB markDirty forces the shared entry');
  assert.equal(presenter.dispose(elB), true, 'either element target disposes the shared entry');
  assert.equal(presenter.getStats().textures, 0);
  assert.equal(glTexturesAlive(gl).length, 0);
});

test('M707 F3 disposed backend: previously resolved element uploads via last-known backing; never-resolved fails structured', () => {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 40, height: 40 });
  backend.getContext(el, '2d');
  const host = backend.getHostCanvas(el);
  const presenter = createCanvasTexturePresenter({ gl });
  const untouched = createVirtualCanvasElement({ width: 40, height: 40 });

  const r1 = presenter.upload(el, { backend, frameId: 1 });
  assert.equal(r1.reason, 'created');
  backend.dispose();

  const r2 = presenter.upload(el, { backend, frameId: 2 });
  assert.equal(r2.uploaded, true, 'last-known backing is re-uploaded after dispose');
  assert.equal(r2.reason, 'uploaded');
  assert.equal(r2.entryId, r1.entryId);
  assert.equal(r2.handle, r1.handle);
  assert.equal(gl.callsTo('texStorage2D').length, 1, 'no reallocation for the cached backing');
  assert.equal(gl.callsTo('texSubImage2D').length, 2);
  assert.equal(gl.callsTo('texSubImage2D')[1].args[6], host, 'upload reads the cached host canvas');

  assert.throws(
    () => presenter.upload(untouched, { backend, frameId: 2 }),
    (err) => err.code === 'ERR_AIR_CANVAS_BACKING_UNAVAILABLE',
    'an element never resolved before dispose has no cached backing',
  );
});

test('M707 F3 disposed backend: upload(backend) falls back to the last element seen for that backend', () => {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 30, height: 20 });
  backend.getContext(el, '2d');
  const host = backend.getHostCanvas(el);
  const presenter = createCanvasTexturePresenter({ gl });

  const r1 = presenter.upload(backend, { frameId: 1 });
  assert.equal(r1.reason, 'created');
  backend.dispose();

  const r2 = presenter.upload(backend, { frameId: 2 });
  assert.equal(r2.uploaded, true, 'backend shorthand survives dispose via the remembered element + backing');
  assert.equal(r2.entryId, r1.entryId);
  assert.equal(r2.handle, r1.handle);
  assert.equal(gl.callsTo('texSubImage2D')[1].args[6], host);

  // A presenter that never saw the backend has no remembered element.
  const freshBackend = createCanvasBackend({ createHostCanvas: createFakeHostCanvasFactory() });
  freshBackend.dispose();
  const freshPresenter = createCanvasTexturePresenter({ gl: createMockGL() });
  assert.throws(
    () => freshPresenter.upload(freshBackend, { frameId: 1 }),
    (err) => err.code === 'ERR_AIR_CANVAS_BACKING_UNAVAILABLE',
    'no leaked DISPOSED and no phantom element for a backend never used before',
  );
});

test('M707 F3 disposed backend: uploadAll and descriptor backend shapes degrade without leaking DISPOSED', () => {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 22, height: 14 });
  backend.getContext(el, '2d');
  const host = backend.getHostCanvas(el);
  const presenter = createCanvasTexturePresenter({ gl });

  const r1 = presenter.upload({ backend }, { frameId: 1 });
  assert.equal(r1.reason, 'created');
  backend.dispose();

  const viaDescriptor = presenter.upload({ backend }, { frameId: 2 });
  assert.equal(viaDescriptor.uploaded, true, '{ backend } descriptor survives dispose via the remembered element');
  assert.equal(viaDescriptor.entryId, r1.entryId);
  assert.equal(gl.callsTo('texSubImage2D')[1].args[6], host);

  const many = presenter.uploadAll(backend, { frameId: 3 });
  assert.equal(many.length, 1, 'uploadAll(disposed backend) reuses the last element seen for it');
  assert.equal(many[0].uploaded, true);
  assert.equal(many[0].entryId, r1.entryId);

  const freshBackend = createCanvasBackend({ createHostCanvas: createFakeHostCanvasFactory() });
  freshBackend.dispose();
  const freshPresenter = createCanvasTexturePresenter({ gl: createMockGL() });
  assert.deepEqual(freshPresenter.uploadAll(freshBackend, { frameId: 1 }), [], 'never-used disposed backend uploads nothing, no DISPOSED leak');
  assert.throws(
    () => freshPresenter.upload({ backend: freshBackend }, { frameId: 1 }),
    (err) => err.code === 'ERR_AIR_CANVAS_BACKING_UNAVAILABLE',
    'never-used disposed backend descriptor fails structured, no DISPOSED leak',
  );
});

test('M707 F3 round-2: live-but-empty backend upload(backend) after release fails structured, never-resurrecting cache', () => {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 30, height: 20 });
  backend.getContext(el, '2d');
  const host = backend.getHostCanvas(el);
  const presenter = createCanvasTexturePresenter({ gl });

  const r1 = presenter.upload(el, { backend, frameId: 1 });
  assert.equal(r1.reason, 'created');
  assert.equal(gl.callsTo('texSubImage2D').length, 1);

  // Release the only element: the backend is still LIVE but empty. The
  // presenter has a cached element for this backend; the DISPOSED-only
  // gating must keep the backend-shorthand upload from resurrecting it.
  assert.equal(backend.release(el), true);
  assert.equal(backend.getHostCanvas(el), null, 'released record is gone, so a silent success would prove cache revival');
  assert.equal(backend.getStats().disposed, false, 'backend is live');

  assert.throws(
    () => presenter.upload(backend, { frameId: 2 }),
    (err) => err.code === 'ERR_AIR_CANVAS_BACKING_UNAVAILABLE',
    'live-but-empty backend shorthand fails structured rather than re-minting via the cache',
  );
  assert.equal(gl.callsTo('texSubImage2D').length, 1, 'failed shorthand uploads nothing');
  assert.equal(backend.getHostCanvas(el), null, 'record was not resurrected by the failed upload');

  // Explicit element uploads keep the base behavior: a live backend may
  // re-mint the record for an explicitly passed element (getContext path).
  const r2 = presenter.upload(el, { backend, frameId: 2 });
  assert.equal(r2.uploaded, true, 'explicit element shape may re-mint through the live backend');
  assert.notEqual(backend.getHostCanvas(el), null, 'explicit upload re-created the record');
  assert.equal(r2.entryId, r1.entryId, 'explicit shape still shares the canonical entry');
  assert.equal(gl.callsTo('texSubImage2D').length, 2);
  assert.equal(gl.callsTo('texSubImage2D')[1].args[6], backend.getHostCanvas(el));

  // And once the live backend holds the element again, shorthand works.
  const r3 = presenter.upload(backend, { frameId: 3 });
  assert.equal(r3.uploaded, true);
  assert.equal(r3.entryId, r1.entryId);
  assert.notEqual(backend.getHostCanvas(el), host, 'the explicit re-mint minted a fresh host backing');
});

test('M707 backend identity audit: canvas-backend markDirty/release also accept the minted host canvas', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 20, height: 20 });
  backend.getContext(el, '2d');
  const host = backend.getHostCanvas(el);
  const v0 = backend.getDirtyVersion(el);
  assert.equal(backend.markDirty(host), true, 'markDirty(host) matches the element record');
  assert.equal(backend.getDirtyVersion(el), v0 + 1, 'host markDirty bumps the element version');
  assert.equal(backend.release(host), true, 'release(host) releases the element record');
  assert.equal(backend.getDirtyVersion(el), null);
  assert.equal(backend.getHostCanvas(el), null);
});

test('M707 F3 cache only reacts to DISPOSED: non-DISPOSED resolver errors and live null resolutions still surface', () => {
  const gl = createMockGL();
  const host = createFakeHostCanvas(16, 16);
  const el = createVirtualCanvasElement({ width: 16, height: 16 });
  let mode = 'ok';
  const flaky = {
    getHostCanvas() {
      if (mode === 'throw') throw new Error('checked resolver boom');
      if (mode === 'null') return null;
      return host;
    },
  };
  const presenter = createCanvasTexturePresenter({ gl });

  const r1 = presenter.upload(el, { backend: flaky, frameId: 1 });
  assert.equal(r1.reason, 'created');

  mode = 'throw';
  assert.throws(
    () => presenter.upload(el, { backend: flaky, frameId: 2 }),
    /checked resolver boom/,
    'non-DISPOSED backend failures propagate even when a cached backing exists',
  );

  mode = 'null';
  assert.throws(
    () => presenter.upload(el, { backend: flaky, frameId: 2 }),
    (err) => err.code === 'ERR_AIR_CANVAS_BACKING_UNAVAILABLE',
    'a live backend that resolves nothing never falls back to the disposed cache',
  );
});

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

// M753 follow-ups from the latest presenter/backing reports (M707/M719):
// - G1: no-argument markDirty() targeted only the unkeyed primary entry, so a
//   keyed-only presenter reported false while its no-argument readbacks
//   (getTextureHandle/getTextureInfo) resolved the keyed entry fine.
// - G2: upload() result objects ({ entryId, texId, handle }) were not accepted
//   by the selector vocabulary even though live entries, { id }/{ key }
//   entry-likes, handles and texIds were (M719).
// - G3: a null selector could match a zero-size entry (texId null) in
//   markDirty, bypassing the no-argument primary resolution.
// - r2 (reviewer P2): a non-null id/entryId/key miss — or a named live
//   handle/texId — combined with a handle/texId field or a carried identity
//   must not fall through to a different entry (the M719 guard, restored
//   for all naming fields, in precedence order key > id > entryId > handle/texId).

test('M753 G1 no-argument markDirty dirties the resolved primary on a keyed-only presenter', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const canvas = createFakeHostCanvas(16, 16);
  presenter.upload(canvas, { key: 'only', frameId: 1 });

  assert.equal(presenter.getTextureHandle().handleId, 1, 'no-arg readback resolves the keyed entry');
  assert.equal(presenter.getTextureInfo().ready, true);
  assert.equal(presenter.markDirty(), true, 'no-arg markDirty targets the same resolved primary');
  assert.equal(presenter.upload(canvas, { key: 'only', frameId: 1 }).reason, 'uploaded', 'keyed entry re-uploads');
  assert.equal(presenter.upload(canvas, { key: 'only', frameId: 1 }).reason, 'unchanged', 'dirty flag consumed');
});

test('M753 G1 no-argument markDirty stays primary-only when a keyed sibling exists', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const plain = createFakeHostCanvas(10, 10);
  const keyed = createFakeHostCanvas(20, 20);
  presenter.upload(plain, { frameId: 1 });
  presenter.upload(keyed, { key: 'b', frameId: 1 });

  assert.equal(presenter.markDirty(), true);
  assert.equal(presenter.upload(plain, { frameId: 1 }).reason, 'uploaded', 'primary re-uploads');
  assert.equal(presenter.upload(keyed, { key: 'b', frameId: 1 }).reason, 'unchanged', 'keyed sibling untouched by primary markDirty');
});

test('M753 G1 no-argument markDirty follows the resolved primary after the unkeyed primary is disposed', () => {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const elA = createVirtualCanvasElement({ width: 20, height: 20 });
  const elB = createVirtualCanvasElement({ width: 20, height: 20 });
  backend.getContext(elA, '2d');
  backend.getContext(elB, '2d');
  const presenter = createCanvasTexturePresenter({ gl });
  const rA = presenter.upload(elA, { backend, frameId: 1 });
  const rB = presenter.upload(elB, { backend, frameId: 1 });

  assert.equal(presenter.dispose(elA), true);
  assert.equal(presenter.getTextureHandle(), rB.handle, 'readback resolves the remaining ready entry');
  assert.equal(presenter.markDirty(), true, 'no-arg markDirty follows the resolved primary (B)');
  assert.equal(presenter.upload(elB, { backend, frameId: 1 }).reason, 'uploaded', 'B re-uploads');
  assert.equal(rA.handle.deleted, true);
});

test('M753 G2 upload result objects resolve like live entries across readback/markDirty/dispose', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const canvasA = createFakeHostCanvas(10, 10);
  const canvasB = createFakeHostCanvas(10, 10);
  const rA = presenter.upload(canvasA, { frameId: 1 });
  const rB = presenter.upload(canvasB, { frameId: 1 });
  assert.notEqual(rB.entryId, rA.entryId);

  assert.equal(presenter.getTextureHandle(rB), rB.handle, 'getTextureHandle(uploadResultB) never falls back to primary A');
  assert.equal(presenter.getTextureId(rB), rB.texId);
  assert.equal(presenter.getTextureHandle({ entryId: rB.entryId }), rB.handle, 'bare { entryId } resolves too');

  assert.equal(presenter.markDirty(rB), true, 'markDirty(uploadResultB) dirties B');
  assert.equal(presenter.upload(canvasB, { frameId: 1 }).reason, 'uploaded', 'B re-uploads');
  assert.equal(presenter.upload(canvasA, { frameId: 1 }).reason, 'unchanged', 'A untouched');

  assert.equal(presenter.dispose(rB), true, 'dispose(uploadResultB) releases B only');
  assert.equal(rB.handle.deleted, true);
  assert.equal(rA.handle.deleted, false, 'A survives');
  assert.equal(presenter.getTextureHandle(rB), null, 'disposed result no longer resolves');
  assert.equal(presenter.markDirty(rB), false);
});

test('M753 G2 result-object spellings for a keyed entry resolve by entryId', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const canvas = createFakeHostCanvas(12, 12);
  const rKeyed = presenter.upload(canvas, { key: 'ui', frameId: 1 });

  assert.equal(presenter.markDirty({ entryId: rKeyed.entryId }), true);
  assert.equal(presenter.upload(canvas, { key: 'ui', frameId: 1 }).reason, 'uploaded');
  assert.equal(presenter.getTextureHandle(rKeyed), rKeyed.handle);
  assert.equal(presenter.dispose({ entryId: rKeyed.entryId }), true);
  assert.equal(rKeyed.handle.deleted, true);
});

test('M753 G3 null selectors take the no-argument path and never match a zero-size entry', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const zero = createFakeHostCanvas(0, 0);
  presenter.upload(zero, { frameId: 1 });
  assert.equal(presenter.getStats().textures, 1, 'zero-size upload keeps its entry');

  const canvas = createFakeHostCanvas(10, 10);
  const r = presenter.upload(canvas, { frameId: 1 });
  assert.equal(presenter.getStats().textures, 2);

  // null counts as "no argument" everywhere, exactly like undefined.
  assert.equal(presenter.getTextureHandle(null), presenter.getTextureHandle(), 'null readback resolves the primary');
  assert.equal(presenter.markDirty(null), true, 'null markDirty targets the resolved primary');
  assert.equal(presenter.upload(canvas, { frameId: 1 }).reason, 'uploaded', 'primary re-uploads after null markDirty');
  const zeroAgain = presenter.upload(zero, { frameId: 1 });
  assert.equal(zeroAgain.reason, 'zero-size', 'zero entry was not dirtied into a texture');
  assert.equal(zeroAgain.handle, null);
  assert.equal(r.handle.deleted, false);
});

test('M753 r2 stale entryId/id+handle hybrids never fall through to a different entry (reviewer P2)', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const canvasA = createFakeHostCanvas(10, 10);
  const canvasB = createFakeHostCanvas(10, 10);
  const rA = presenter.upload(canvasA, { frameId: 1 });
  const rB = presenter.upload(canvasB, { frameId: 1 });

  // A non-null entryId/id/key miss must not let a live handle field name B
  // (key > id > entryId precedence: the first naming field decides).
  assert.equal(presenter.getTextureHandle({ entryId: 99999, handle: rB.handle }), null, 'stale {entryId, handle} must not resolve to B');
  assert.equal(presenter.getTextureHandle({ id: 99999, handle: rB.handle }), null, 'stale {id, handle} must not resolve to B');
  assert.equal(presenter.getTextureHandle({ key: 'missing', handle: rB.handle }), null, 'stale {key, handle} must not resolve to B');
  assert.equal(presenter.getTextureId({ entryId: 99999, texId: rB.texId }), null, 'stale {entryId, texId} must not resolve to B');
  assert.equal(presenter.markDirty({ entryId: 99999, handle: rB.handle }), false, 'stale-entryId markDirty must not dirty B');
  assert.equal(presenter.dispose({ entryId: 99999, handle: rB.handle }), false, 'stale-entryId dispose must not release B');
  assert.equal(rB.handle.deleted, false, 'B survives the guarded hybrids');

  // The consistent shapes still resolve exactly as before.
  assert.equal(presenter.getTextureHandle({ entryId: rB.entryId, handle: rB.handle }), rB.handle, 'consistent {entryId, handle} still resolves to B');
  assert.equal(presenter.getTextureHandle({ id: rB.entryId, handle: rA.handle }), rB.handle, 'a matching earlier naming field (id) decides over a disagreeing handle');
  assert.equal(presenter.getTextureHandle(rB), rB.handle, 'the real upload result still resolves to B');
  assert.equal(presenter.getTextureHandle(), rA.handle, 'primary A is untouched');
});

test('M753 r2 stale handle/texId hybrids never fall through to a carried identity', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const canvasA = createFakeHostCanvas(10, 10);
  const canvasB = createFakeHostCanvas(10, 10);
  const rA = presenter.upload(canvasA, { frameId: 1 });
  const rB = presenter.upload(canvasB, { frameId: 1 });

  const staleHandle = gl.createTexture(); // a texture no entry owns
  assert.equal(presenter.getTextureHandle({ handle: staleHandle, canvas: canvasB }), null, 'stale {handle, canvas} must not resolve to B');
  assert.equal(presenter.markDirty({ handle: staleHandle, element: canvasB }), false, 'stale-handle markDirty must not dirty B');
  assert.equal(presenter.dispose({ handle: staleHandle, element: canvasB }), false, 'stale-handle dispose must not release B');
  assert.equal(presenter.dispose({ texId: 99999, canvas: canvasB }), false, 'stale {texId, canvas} dispose must not release B');
  assert.equal(presenter.getTextureHandle({ texId: 99999, canvas: canvasB }), null, 'stale {texId, canvas} must not resolve to B');
  assert.equal(rA.handle.deleted, false, 'A survives');
  assert.equal(rB.handle.deleted, false, 'B survives');
  assert.equal(presenter.upload(canvasB, { frameId: 1 }).reason, 'unchanged', 'B was not dirtied by any guarded hybrid');

  // Null/absent naming fields still defer to identity (M719), and a matching
  // handle still wins over a carried identity.
  assert.equal(presenter.getTextureHandle({ entryId: null, canvas: canvasB }), rB.handle, 'null entryId defers to identity');
  assert.equal(presenter.getTextureHandle({ handle: rB.handle, canvas: canvasA }), rB.handle, 'live handle names its own entry');
  assert.equal(presenter.getTextureHandle({ texId: rB.texId, canvas: canvasA }), rB.handle, 'live texId names its own entry');
});

test('M753 G1/G3 empty presenter: markDirty()/markDirty(null) report false and readbacks stay null', () => {
  const presenter = createCanvasTexturePresenter({ gl: createMockGL() });
  assert.equal(presenter.markDirty(), false);
  assert.equal(presenter.markDirty(null), false);
  assert.equal(presenter.getTextureHandle(), null);
  assert.equal(presenter.getTextureHandle(null), null);
  assert.equal(presenter.getTextureInfo().ready, false);
});

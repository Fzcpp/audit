import test from 'node:test';
import assert from 'node:assert/strict';
import { createCanvasTexturePresenter } from '../../src/air-canvas-host/texture-presenter.mjs';
import {
  createMockGL,
  createFakeHostCanvas,
} from './helpers.mjs';

// M776 follow-ups after the M753 presenter fixes (M707/M719/M753):
// - G1: getTextureInfo() ignored every selector and always reported the
//   primary entry, so a non-primary entry's dimensions/readiness were
//   unreachable through the info readback (and a miss leaked the primary).
// - G2: drawReady(selector) did not exist — an explicit selector still
//   answered with the primary's readiness.
// - G3: upload results carry the live handle as `texture` too, but only
//   `handle`/`texId` fields were accepted as selectors.
// - G4: dispose(null) destroyed the whole presenter, unlike every other
//   readback/dirty surface where null means "no argument -> primary" and
//   an explicit null per-entry selector is unmatched/false.
// - G5: primitive readback selectors matched on bare truthiness of the
//   stored handle, so a stale stored handle after a manager re-mint could
//   name an entry whose live handle had moved on (the live handle is the
//   authority; a numeric/string primitive names an entry only by strict
//   equality with a live texId/handle).

function setupTwo() {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const canvasA = createFakeHostCanvas(10, 10);
  const canvasB = createFakeHostCanvas(20, 20);
  const rA = presenter.upload(canvasA, { frameId: 1 });
  const rB = presenter.upload(canvasB, { frameId: 1 });
  return { gl, presenter, canvasA, canvasB, rA, rB };
}

test('M776 G1 getTextureInfo(selector) resolves the selected entry across every selector shape', () => {
  const { presenter, canvasB, rB } = setupTwo();

  assert.equal(presenter.getTextureInfo().width, 10, 'no-arg info still reports the primary entry');
  assert.equal(presenter.getTextureInfo().ready, true);

  assert.equal(presenter.getTextureInfo(rB).width, 20, 'upload-result selector reports entry B');
  assert.equal(presenter.getTextureInfo(rB).texId, rB.texId);
  assert.equal(presenter.getTextureInfo(rB).handle, rB.handle);
  assert.equal(presenter.getTextureInfo({ entryId: rB.entryId }).width, 20);
  assert.equal(presenter.getTextureInfo({ id: rB.entryId }).width, 20);
  assert.equal(presenter.getTextureInfo({ handle: rB.handle }).width, 20);
  assert.equal(presenter.getTextureInfo({ texture: rB.texture }).width, 20, '{ texture } alias resolves its owning entry');
  assert.equal(presenter.getTextureInfo(rB.handle).width, 20, 'bare live handle resolves B');
  assert.equal(presenter.getTextureInfo(rB.texId).width, 20, 'bare texId resolves B');
  assert.equal(presenter.getTextureInfo(canvasB).width, 20, 'backing identity resolves B');
  assert.equal(presenter.getTextureInfo(null).width, 10, 'null keeps the no-argument primary path');
});

test('M776 G1 explicit unmatched getTextureInfo selectors never leak the primary entry', () => {
  const { presenter, gl, canvasB } = setupTwo();
  const staleHandle = gl.createTexture();

  const unmatched = [99999, 'no-such-key', { id: 99999 }, { entryId: 99999 }, { handle: staleHandle }, { texture: staleHandle }, { entryId: 99999, handle: presenter.getTextureHandle(canvasB) }];
  for (let i = 0; i < unmatched.length; i += 1) {
    const info = presenter.getTextureInfo(unmatched[i]);
    assert.equal(info.ready, false, `unmatched selector #${i} reports not-ready`);
    assert.equal(info.handle, null);
    assert.equal(info.texId, null);
    assert.equal(info.width, 0, 'unmatched selector must not leak the primary width');
  }
});

test('M776 G1/G2 getTextureInfo and drawReady follow a disposed primary to the remaining ready entry', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const rA = presenter.upload(createFakeHostCanvas(10, 10), { frameId: 1 });
  const rB = presenter.upload(createFakeHostCanvas(20, 20), { frameId: 1 });

  assert.equal(presenter.dispose(rA), true);
  // No-argument readbacks resolve the oldest ready entry (M753) ...
  assert.equal(presenter.getTextureInfo().width, 20);
  assert.equal(presenter.getTextureInfo().handle, rB.handle);
  assert.equal(presenter.drawReady(), true);
  // ... while an explicit selector for the disposed entry is not-ready.
  assert.equal(presenter.getTextureInfo(rA).ready, false);
  assert.equal(presenter.drawReady(rA), false, 'drawReady(disposed result) is false, never the sibling readiness');
  assert.equal(presenter.drawReady(rB), true);
  assert.equal(presenter.drawReady({ entryId: rB.entryId }), true);
  assert.equal(presenter.drawReady(99999), false);
  assert.equal(presenter.drawReady(null), true, 'null drawReady keeps the no-argument primary path');
});

test('M776 G3 { texture } selectors resolve like live entries across readback/markDirty/dispose', () => {
  const { presenter, canvasA, canvasB, rA, rB } = setupTwo();

  assert.equal(presenter.getTextureHandle({ texture: rB.texture }), rB.handle);
  assert.equal(presenter.getTextureId({ texture: rB.texture }), rB.texId);
  assert.equal(presenter.markDirty({ texture: rB.texture }), true, 'markDirty({ texture }) dirties B');
  assert.equal(presenter.upload(canvasB, { frameId: 1 }).reason, 'uploaded', 'B re-uploads');
  assert.equal(presenter.upload(canvasA, { frameId: 1 }).reason, 'unchanged', 'A untouched');

  assert.equal(presenter.dispose({ texture: rB.texture }), true, 'dispose({ texture }) releases B only');
  assert.equal(rB.handle.deleted, true);
  assert.equal(rA.handle.deleted, false, 'A survives');
  assert.equal(presenter.getTextureHandle({ texture: rB.texture }), null, 'disposed { texture } no longer resolves');
});

test('M776 G3 stale { texture } hybrids never fall through to a carried identity or another field', () => {
  const { presenter, gl, canvasB, rA, rB } = setupTwo();
  const staleHandle = gl.createTexture(); // a texture no entry owns

  assert.equal(presenter.getTextureHandle({ texture: staleHandle, canvas: canvasB }), null, 'stale {texture, canvas} must not resolve to B');
  assert.equal(presenter.markDirty({ texture: staleHandle, element: canvasB }), false);
  assert.equal(presenter.dispose({ texture: staleHandle, element: canvasB }), false);
  assert.equal(presenter.getTextureHandle({ entryId: 99999, texture: rB.texture }), null, 'stale entryId decides over a live texture field');
  assert.equal(rA.handle.deleted, false, 'A survives the guarded hybrids');
  assert.equal(rB.handle.deleted, false, 'B survives the guarded hybrids');
  assert.equal(presenter.upload(canvasB, { frameId: 1 }).reason, 'unchanged', 'B was not dirtied by any guarded hybrid');

  // A null texture field counts as absent and defers to identity (M719), and
  // a live texture still wins over a carried identity naming another entry.
  assert.equal(presenter.getTextureHandle({ texture: null, canvas: canvasB }), rB.handle, 'null texture defers to identity');
  assert.equal(presenter.getTextureHandle({ texture: rB.texture, canvas: setupTwo().canvasA }), rB.handle, 'live texture names its own entry');
});

test('M776 G4 dispose(null) is an unmatched selector (false) and never tears down the presenter', () => {
  const { presenter, canvasA, canvasB, rA, rB } = setupTwo();

  assert.equal(presenter.dispose(null), false, 'explicit null dispose releases nothing');
  assert.equal(presenter.getStats().disposed, false, 'presenter stays alive after dispose(null)');
  assert.equal(presenter.getStats().textures, 2, 'both entries survive');
  assert.equal(rA.handle.deleted, false);
  assert.equal(rB.handle.deleted, false);
  assert.equal(presenter.markDirty(null), true, 'null markDirty still targets the resolved primary');
  assert.equal(presenter.upload(canvasA, { frameId: 1 }).reason, 'uploaded', 'primary re-uploads after null markDirty');
  assert.equal(presenter.upload(canvasB, { frameId: 1 }).reason, 'unchanged', 'sibling untouched');

  // The no-argument form still disposes the whole presenter.
  assert.equal(presenter.dispose(), true);
  assert.equal(presenter.getStats().disposed, true);
  assert.equal(rA.handle.deleted, true);
  assert.equal(rB.handle.deleted, true);
});

test('M776 G5 primitive readback selectors match only by strict equality with a live texId/handle', () => {
  const { presenter, rA, rB } = setupTwo();

  // Live spellings still resolve their owning entry.
  assert.equal(presenter.getTextureHandle(rB.handle), rB.handle);
  assert.equal(presenter.getTextureHandle(rB.texId), rB.handle);
  assert.equal(presenter.getTextureId(rB.handle), rB.texId);

  // Falsy / cross-type primitives are explicit selectors that match nothing;
  // in particular a bare numeric entryId is not a texId/handle selector.
  for (const selector of [0, false, '', '1', 99999]) {
    assert.equal(presenter.getTextureHandle(selector), null, `getTextureHandle(${JSON.stringify(selector)}) matches nothing`);
    assert.equal(presenter.getTextureId(selector), null);
    assert.equal(presenter.markDirty(selector), false, `markDirty(${JSON.stringify(selector)}) dirties nothing`);
    assert.equal(presenter.getTextureInfo(selector).ready, false);
  }
  assert.equal(presenter.getTextureHandle(rB.entryId === rB.texId ? 99999 : rB.entryId), null, 'bare numeric entryId does not resolve (not a texId/handle)');
  assert.equal(rA.handle.deleted, false);
  assert.equal(rB.handle.deleted, false);
});

test('M776 G5 textureManager re-mint: live handle/texId are the authority, stale stored values do not resolve', async () => {
  const { createTextureManager } = await import('../../src/air-texture/texture-manager.mjs');
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const presenter = createCanvasTexturePresenter({ gl, textureManager: tm });
  const host = createFakeHostCanvas(30, 30);
  const rKeyed = presenter.upload(host, { frameId: 1, key: 'x' });
  const staleTexId = rKeyed.texId;
  const staleHandle = rKeyed.handle;

  // Resize the keyed entry: the manager re-mints a fresh texId/handle and
  // releases the old texture, so the first result's fields go stale.
  host.width = 40;
  const rResized = presenter.upload(host, { frameId: 1, key: 'x' });
  assert.notEqual(rResized.texId, staleTexId, 'resize re-mints the manager texId');
  assert.notEqual(rResized.handle, staleHandle, 'resize re-mints the manager handle');

  assert.equal(presenter.getTextureHandle(rResized.handle), rResized.handle, 'live handle resolves the entry');
  assert.equal(presenter.getTextureHandle(rResized.texId), rResized.handle, 'live texId resolves the entry');
  assert.equal(presenter.getTextureHandle(staleHandle), null, 'stale manager handle resolves nothing');
  assert.equal(presenter.getTextureHandle(staleTexId), null, 'stale manager texId resolves nothing');
  assert.equal(presenter.getTextureHandle({ handle: staleHandle }), null, 'stale { handle } resolves nothing');
  assert.equal(presenter.getTextureHandle({ entryId: rResized.entryId, handle: staleHandle }), rResized.handle, 'matching entryId decides over the stale handle field');
  assert.equal(presenter.getTextureHandle(rKeyed), rResized.handle, 'the original upload result still resolves by entryId to the live handle');
  assert.equal(presenter.markDirty(staleTexId), false, 'stale texId dirties nothing');
  assert.equal(presenter.drawReady(staleTexId), false);
  assert.deepEqual(presenter.getTextureInfo({ entryId: rResized.entryId }).width, 40);
});

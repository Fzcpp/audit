import test from 'node:test';
import assert from 'node:assert/strict';
import { createCanvasBackend } from '../../src/air-canvas-host/canvas-backend.mjs';
import { createCanvasTexturePresenter } from '../../src/air-canvas-host/texture-presenter.mjs';
import {
  createMockGL,
  createFakeHostCanvasFactory,
  createVirtualCanvasElement,
} from './helpers.mjs';

// M719 follow-ups from M707: canonical selectors across getTextureHandle /
// getTextureId / markDirty / dispose(target). Element and minted-host-canvas
// identities are the selectors callers actually hold after an upload in
// either style (M707 F2); these tests pin that every readback/dirty/dispose
// surface resolves them to the same entry instead of the primary texture.

function setupTwo() {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const elA = createVirtualCanvasElement({ width: 20, height: 20 });
  const elB = createVirtualCanvasElement({ width: 20, height: 20 });
  backend.getContext(elA, '2d');
  backend.getContext(elB, '2d');
  const hostA = backend.getHostCanvas(elA);
  const hostB = backend.getHostCanvas(elB);
  const presenter = createCanvasTexturePresenter({ gl });
  const rA = presenter.upload(elA, { backend, frameId: 1 });
  const rB = presenter.upload(elB, { backend, frameId: 1 });
  return { gl, backend, elA, elB, hostA, hostB, presenter, rA, rB };
}

test('M719 getTextureHandle/getTextureId resolve element and host identities to their own entry, never the primary', () => {
  const { presenter, elA, elB, hostA, hostB, rA, rB } = setupTwo();
  assert.notEqual(rA.handle, rB.handle, 'two elements mint two textures');
  assert.equal(presenter.getTextureHandle(elA), rA.handle);
  assert.equal(presenter.getTextureHandle(elB), rB.handle, 'non-primary element selector must not fall back to primary (A)');
  assert.equal(presenter.getTextureHandle(hostA), rA.handle);
  assert.equal(presenter.getTextureHandle(hostB), rB.handle, 'non-primary host selector must not fall back to primary (A)');
  assert.equal(presenter.getTextureId(elB), rB.texId);
  assert.equal(presenter.getTextureId(hostB), rB.texId);
  assert.equal(presenter.getTextureHandle(), rA.handle, 'no-arg readback still returns the primary entry');
  assert.equal(presenter.getTextureId(), rA.texId);
});

test('M719 unmatched selectors resolve to null, never to the primary texture', () => {
  const { presenter } = setupTwo();
  const unrelated = createVirtualCanvasElement({ width: 9, height: 9 });
  assert.equal(presenter.getTextureHandle(unrelated), null, 'unknown element must not return the primary texture');
  assert.equal(presenter.getTextureHandle('no-such-key'), null, 'unknown key must not return the primary texture');
  assert.equal(presenter.getTextureHandle({ id: 99999 }), null);
  assert.equal(presenter.getTextureHandle({}), null);
  assert.equal(presenter.getTextureId(unrelated), null);
  assert.equal(presenter.getTextureId('no-such-key'), null);
});

test('M719 getTextureHandle accepts live handle / texId selectors for non-primary entries', () => {
  const { presenter, rA, rB } = setupTwo();
  assert.equal(presenter.getTextureHandle(rB.handle), rB.handle);
  assert.equal(presenter.getTextureHandle(rB.texId), rB.handle);
  assert.equal(presenter.getTextureHandle(rA.handle), rA.handle);
  assert.equal(presenter.getTextureId(rB.handle), rB.texId);
  assert.equal(presenter.getTextureId(rB.texId), rB.texId);
});

test('M719 r2 markDirty accepts live handle / texId selectors (non-primary) like dispose does', () => {
  const { presenter, backend, elB, rA, rB } = setupTwo();
  assert.equal(presenter.markDirty(rB.handle), true, 'markDirty(handleB) must dirty the non-primary entry');
  assert.equal(presenter.upload(elB, { backend, frameId: 1 }).reason, 'uploaded', 'handle markDirty forces re-upload');
  assert.equal(presenter.markDirty(rB.texId), true, 'markDirty(texIdB) matches the entry that owns the texId');
  assert.equal(presenter.upload(elB, { backend, frameId: 1 }).reason, 'uploaded', 'texId markDirty forces re-upload');
  assert.equal(presenter.getTextureHandle(elB), rB.handle, 'entry is still live after handle/texId markDirty');
});

test('M719 r2 textureManager numeric texId / handle selectors dirty their own entry in markDirty', async () => {
  const { createTextureManager } = await import('../../src/air-texture/texture-manager.mjs');
  const { createFakeHostCanvas } = await import('./helpers.mjs');
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const presenter = createCanvasTexturePresenter({ gl, textureManager: tm });
  const host = createFakeHostCanvas(30, 30);
  const rPlain = presenter.upload(host, { frameId: 1 });
  const rKeyed = presenter.upload(host, { frameId: 1, key: 'x' });
  assert.equal(typeof rKeyed.texId, 'number', 'manager path mints numeric texIds distinct from handles');
  assert.notEqual(rKeyed.texId, rKeyed.handle);
  assert.notEqual(rPlain.texId, rKeyed.texId);

  assert.equal(presenter.markDirty(rKeyed.texId), true, 'markDirty(numeric texId) hits the owning entry');
  assert.equal(presenter.upload(host, { frameId: 1, key: 'x' }).reason, 'uploaded', 'numeric texId markDirty forces re-upload');
  assert.equal(presenter.markDirty(rKeyed.handle), true, 'markDirty(manager handle) hits the owning entry');
  assert.equal(presenter.upload(host, { frameId: 1, key: 'x' }).reason, 'uploaded');
  assert.equal(presenter.markDirty(999999), false, 'stale numeric texId must not dirty anything');
});

test('M719 r2 null id/key hybrids and plain {element}/{canvas} wrappers resolve by identity; explicit-id miss stays guarded', () => {
  const { presenter, backend, elB, hostB, rB } = setupTwo();

  // Reviewer P2 probe shape: { id: null, element: elB } must resolve to B.
  assert.equal(presenter.getTextureHandle({ id: null, element: elB }), rB.handle, '{id:null, element} resolves by element identity');
  assert.equal(presenter.markDirty({ id: null, element: elB }), true);
  assert.equal(presenter.upload(elB, { backend, frameId: 1 }).reason, 'uploaded', '{id:null} hybrid markDirty forces re-upload');
  assert.equal(presenter.getTextureId({ id: null, element: elB }), rB.texId);
  assert.equal(presenter.getTextureHandle({ key: null, canvas: hostB }), rB.handle, '{key:null, canvas} resolves by backing identity');
  assert.equal(presenter.markDirty({ key: null, canvas: hostB }), true);
  assert.equal(presenter.getTextureHandle({ element: elB }), rB.handle, 'plain {element} wrapper resolves by identity');
  assert.equal(presenter.markDirty({ element: elB }), true);
  assert.equal(presenter.getTextureHandle({ canvas: hostB }), rB.handle, 'plain {canvas} wrapper resolves by backing identity');
  assert.equal(presenter.markDirty({ canvas: hostB }), true);

  // Explicit non-null id miss must still never fall through to identity.
  assert.equal(presenter.getTextureHandle({ id: 99999, element: elB }), null, 'explicit {id:99999} miss must not degrade to identity');
  assert.equal(presenter.markDirty({ id: 99999, element: elB }), false);
  assert.equal(presenter.dispose({ id: 99999, element: elB }), false);
  assert.equal(rB.handle.deleted, false, 'explicit-id miss must not delete the identity-matched entry');
  assert.equal(presenter.getTextureHandle(elB), rB.handle, 'B is still live after guarded misses');
});

test('M719 markDirty/dispose accept { id } and { key } entry-likes like getTextureHandle does', () => {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 24, height: 16 });
  backend.getContext(el, '2d');
  const presenter = createCanvasTexturePresenter({ gl });
  const r = presenter.upload(el, { backend, frameId: 1, key: 'ui' });

  assert.equal(presenter.markDirty({ id: r.entryId }), true, 'markDirty({ id }) matches the keyed entry');
  assert.equal(presenter.upload(el, { backend, frameId: 1, key: 'ui' }).reason, 'uploaded', '{ id } markDirty forces re-upload');
  assert.equal(presenter.markDirty({ key: 'ui' }), true, 'markDirty({ key }) matches the keyed entry');
  assert.equal(presenter.upload(el, { backend, frameId: 1, key: 'ui' }).reason, 'uploaded', '{ key } markDirty forces re-upload');
  assert.equal(presenter.markDirty('ui'), true, 'markDirty(string key) matches the keyed entry');
  assert.equal(presenter.upload(el, { backend, frameId: 1, key: 'ui' }).reason, 'uploaded');

  assert.equal(presenter.dispose({ id: r.entryId }), true, 'dispose({ id }) releases the entry');
  assert.equal(r.handle.deleted, true);
  assert.equal(presenter.getStats().textures, 0);

  const r2 = presenter.upload(el, { backend, frameId: 2, key: 'ui' });
  assert.equal(presenter.dispose({ key: 'ui' }), true, 'dispose({ key }) releases the entry');
  assert.equal(r2.handle.deleted, true);
  assert.equal(presenter.getStats().textures, 0);
});

test('M719 dispose(element) releases every entry sharing that identity (keyed + unkeyed)', () => {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 28, height: 18 });
  const other = createVirtualCanvasElement({ width: 12, height: 12 });
  backend.getContext(el, '2d');
  backend.getContext(other, '2d');
  const presenter = createCanvasTexturePresenter({ gl });

  // Plain first, then keyed: the keyed upload selects its own key:* entry
  // (M707 contract), so one element legitimately backs two entries here.
  const rPlain = presenter.upload(el, { backend, frameId: 1 });
  const rKeyed = presenter.upload(el, { backend, frameId: 1, key: 'ui' });
  const rOther = presenter.upload(other, { backend, frameId: 1 });
  assert.equal(presenter.getStats().textures, 3, 'keyed and unkeyed uploads of one element are distinct entries');
  assert.notEqual(rKeyed.entryId, rPlain.entryId);

  assert.equal(presenter.dispose(el), true);
  assert.equal(rKeyed.handle.deleted, true, 'keyed sibling sharing the element is released in the same call');
  assert.equal(rPlain.handle.deleted, true);
  assert.equal(rOther.handle.deleted, false, 'unrelated entry survives');
  assert.equal(presenter.getStats().textures, 1);
  assert.equal(presenter.getTextureHandle(el), null, 'disposed identity no longer resolves after the release-all call');
  assert.equal(presenter.getTextureHandle(other), rOther.handle);
});

test('M719 dispose(hostCanvas) also releases every entry on that backing', () => {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 22, height: 14 });
  backend.getContext(el, '2d');
  const host = backend.getHostCanvas(el);
  const presenter = createCanvasTexturePresenter({ gl });

  const rPlain = presenter.upload(el, { backend, frameId: 1 });
  const rKeyed = presenter.upload(el, { backend, frameId: 1, key: 'ui' });
  assert.equal(presenter.getStats().textures, 2);
  assert.notEqual(rKeyed.entryId, rPlain.entryId);

  assert.equal(presenter.dispose(host), true);
  assert.equal(rKeyed.handle.deleted, true);
  assert.equal(rPlain.handle.deleted, true);
  assert.equal(presenter.getStats().textures, 0);
});

test('M719 selectors work in host-first order (entry created by upload(host), read back by element)', () => {
  const gl = createMockGL();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 26, height: 20 });
  backend.getContext(el, '2d');
  const host = backend.getHostCanvas(el);
  const presenter = createCanvasTexturePresenter({ gl });

  const r1 = presenter.upload(host, { frameId: 1 });
  presenter.upload(el, { backend, frameId: 1 });
  assert.equal(presenter.getTextureHandle(el), r1.handle, 'element selector resolves the host-created entry');
  assert.equal(presenter.getTextureHandle(host), r1.handle);
  assert.equal(presenter.markDirty(el), true);
  assert.equal(presenter.dispose(el), true);
  assert.equal(r1.handle.deleted, true);
  assert.equal(presenter.getStats().textures, 0);
  const r2 = presenter.upload(host, { frameId: 2 });
  assert.equal(r2.reason, 'created', 'post-dispose re-upload mints a fresh entry');
  assert.notEqual(r2.entryId, r1.entryId);
});

test('M719 wx shim now provides roundRect/ellipse/createConicGradient and a real save/restore stack (M694 F1 recheck)', async () => {
  const { createWxEnv } = await import('../../src/platform/wx/wx-env.mjs');
  const { wx } = createWxEnv();
  const canvas = wx.createCanvas();
  const ctx = canvas.getContext('2d');
  assert.ok(ctx, 'wx env must mint a 2d canvas context for the M694/F1 recheck');
  assert.equal(typeof ctx.roundRect, 'function', 'wx 2d shim provides roundRect');
  assert.equal(typeof ctx.ellipse, 'function', 'wx 2d shim provides ellipse');
  assert.equal(typeof ctx.createConicGradient, 'function', 'wx 2d shim provides createConicGradient');
  const conic = ctx.createConicGradient(0, 0, 0);
  assert.equal(typeof conic.addColorStop, 'function');

  ctx.globalAlpha = 0.25;
  ctx.fillStyle = '#112233';
  ctx.save();
  ctx.globalAlpha = 0.75;
  ctx.fillStyle = '#445566';
  ctx.restore();
  assert.equal(ctx.globalAlpha, 0.25, 'wx save/restore stack restores alpha (no longer stateless no-ops)');
  assert.equal(ctx.fillStyle, '#112233', 'wx save/restore stack restores fillStyle');
});

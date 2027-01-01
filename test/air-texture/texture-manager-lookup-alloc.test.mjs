// M776: texture-manager cache lookup hot path keeps per-caller-key variants
// in a nested Map<callerKeyString, Map<variantCode, texId>> so a lookup no
// longer builds a composite string key with array join. These tests pin the
// behavioral equivalence of that nested index: keyed dedupe, variant
// isolation, bare-key resolution order, index maintenance on destroy /
// zero-ref parking / applyTextureParams slot moves, and the legacy
// ERR_AIR_TEXTURE_KEY_MISMATCH details payload.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createMockGL } from './helpers.mjs';

test('identical options dedupe under one caller key; numeric and string spellings share the bucket', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });

  const a = tm.createTexture({ key: 7, width: 2, height: 2 });
  const b = tm.createTexture({ key: '7', width: 2, height: 2 });
  assert.equal(b, a, 'String(key) bucket keeps numeric and string spellings equivalent');
  assert.equal(tm.getTextureInfo(a).refCount, 2);
  assert.equal(gl.callsTo('texStorage2D').length, 1);
  // The stored caller key keeps strict identity: a bare string lookup does
  // not match a record created with a numeric key (pre-existing contract).
  assert.equal(tm.has('7'), false);
  // Number lookups are texId lookups only.
  assert.equal(tm.has(a), true);
  assert.equal(tm.has({ texId: a }).valueOf(), true);
  assert.equal(tm.getTextureInfo({ texId: a }).texId, a);
});

test('string URL keys keep exact identity and do not alias variants', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });

  const u1 = tm.createTexture({ key: 'https://example.test/a.png', width: 2, height: 2 });
  const u1Again = tm.createTexture({ key: 'https://example.test/a.png', width: 2, height: 2 });
  const u2 = tm.createTexture({ key: 'https://example.test/a.png?v=2', width: 2, height: 2 });
  assert.equal(u1Again, u1);
  assert.notEqual(u2, u1);
  assert.equal(tm.getTextureInfo('https://example.test/a.png').texId, u1);
  assert.equal(tm.getTextureInfo('https://example.test/a.png?v=2').texId, u2);
  assert.equal(tm.has('https://example.test/missing.png'), false);
});

test('variants of one caller key resolve to distinct records; bare key resolves oldest live texId', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });

  const lin = tm.createTexture({ key: 'v', width: 2, height: 2 });
  const near = tm.createTexture({ key: 'v', width: 2, height: 2, minFilter: 'nearest', magFilter: 'nearest' });
  const srgb = tm.createTexture({ key: 'v', width: 2, height: 2, colorSpace: 'srgb' });
  const flipped = tm.createTexture({ key: 'v', width: 2, height: 2, flipY: true });
  const rep = tm.createTexture({ key: 'v', width: 2, height: 2, wrapS: 'repeat', wrapT: 'mirrored-repeat' });
  const mip = tm.createTexture({ key: 'v', width: 2, height: 2, minFilter: 'linear-mipmap-linear' });

  const ids = [lin, near, srgb, flipped, rep, mip];
  assert.equal(new Set(ids).size, 6, 'every distinct option tuple gets its own record');
  assert.equal(tm.getTextureInfo(lin).colorSpace, 'linear');
  assert.equal(tm.getTextureInfo(srgb).colorSpace, 'srgb');
  assert.equal(tm.getTextureInfo(near).minFilter, 'nearest');
  assert.equal(tm.getTextureInfo(mip).minFilter, 'linear-mipmap-linear');
  assert.equal(tm.getTextureInfo(rep).wrapS, 'repeat');
  assert.equal(tm.getTextureInfo(rep).wrapT, 'mirrored-repeat');

  // Bare key resolves the oldest live record, then the next after release.
  assert.equal(tm.getTextureInfo('v').texId, lin);
  tm.release(lin);
  assert.equal(tm.getTextureInfo('v').texId, near);
  tm.release(near);
  assert.equal(tm.getTextureInfo('v').texId, srgb);

  // Identical tuple still dedupes onto the surviving variant.
  assert.equal(tm.createTexture({ key: 'v', width: 2, height: 2, colorSpace: 'srgb' }), srgb);
  // Released variant slots were removed: recreating them makes fresh texIds.
  const lin2 = tm.createTexture({ key: 'v', width: 2, height: 2 });
  assert.notEqual(lin2, lin);
  assert.equal(tm.getTextureInfo('v').texId, srgb, 'oldest live texId still wins bare-key lookup');
});

test('destroying every variant clears the nested bucket (no ghost key)', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });

  const a = tm.createTexture({ key: 'k', width: 2, height: 2 });
  const b = tm.createTexture({ key: 'k', width: 2, height: 2, minFilter: 'nearest', magFilter: 'nearest' });
  assert.equal(tm.release(a), true);
  assert.equal(tm.release(b), true);
  assert.equal(tm.has('k'), false);
  assert.equal(tm.getStats().textures, 0);

  const c = tm.createTexture({ key: 'k', width: 2, height: 2 });
  assert.notEqual(c, a);
  assert.equal(tm.has('k'), true);
  assert.equal(tm.getTextureInfo('k').texId, c);
});

test('releaseToZero parked records are retired, not handed back, on the next keyed create', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });

  const a = tm.createTexture({ key: 'parked', width: 2, height: 2 });
  assert.equal(tm.releaseToZero(a), true);
  const b = tm.createTexture({ key: 'parked', width: 2, height: 2 });
  assert.notEqual(b, a, 'zero-ref record is destroyed and replaced');
  assert.equal(tm.getTextureInfo(b).refCount, 1);
  assert.equal(tm.getStats().textures, 1);
});

test('applyTextureParams moves the variant slot: old tuple becomes free, new tuple dedupes', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });

  const a = tm.createTexture({ key: 'm', width: 2, height: 2 });
  const moved = tm.applyTextureParams(a, { minFilter: 'nearest', magFilter: 'nearest' });
  assert.equal(moved.issued, 2);

  // Re-creating with the updated tuple hits the moved record.
  assert.equal(tm.createTexture({ key: 'm', width: 2, height: 2, minFilter: 'nearest', magFilter: 'nearest' }), a);
  // The vacated original tuple creates a fresh record instead of aliasing.
  const b = tm.createTexture({ key: 'm', width: 2, height: 2 });
  assert.notEqual(b, a);
  assert.equal(tm.getTextureInfo(b).minFilter, 'linear');
  assert.equal(tm.getTextureInfo(a).minFilter, 'nearest');
  // Bare key resolves oldest live record (a, the moved one).
  assert.equal(tm.getTextureInfo('m').texId, a);
});

test('applyTextureParams collision reports the legacy composite requested spelling and owner texId', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });

  const a = tm.createTexture({ key: 'b', width: 2, height: 2 });
  const b = tm.createTexture({ key: 'b', width: 2, height: 2, minFilter: 'nearest', magFilter: 'nearest' });
  assert.throws(
    () => tm.applyTextureParams(a, { minFilter: 'nearest', magFilter: 'nearest' }),
    (err) => err.code === 'ERR_AIR_TEXTURE_KEY_MISMATCH'
      && err.field === 'params'
      && err.key === 'b'
      && err.existing === b
      && err.requested === 'blinear00clampclampnearestnearest0'
      && /would collide with texture/.test(err.message),
  );
  // Failed move leaves the record's own slot untouched.
  assert.equal(tm.createTexture({ key: 'b', width: 2, height: 2 }), a);
  assert.equal(tm.getTextureInfo(a).refCount, 2);
});

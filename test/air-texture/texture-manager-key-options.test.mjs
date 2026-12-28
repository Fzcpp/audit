// M1277: texture-manager keyed cache identity for upload/sampling options.
//
// createTextureManager used to cache by `key` alone: two materials sharing
// one image (same key) with different colorSpace ('srgb' vs 'linear'),
// flipY, premultiplyAlpha, wrapS/wrapT, min/mag filter, or mipmaps collided
// on the first texture's GL handle and sampled with the wrong parameters
// (dark/black from a mismatched colorSpace, flipped or repeat-wrapped
// sampling, premultiply double-application). Each option family now has
// its own key space (or a structured ERR_AIR_TEXTURE_KEY_MISMATCH) and
// its own per-texture parameter application, while identical options on
// the same key still dedupe onto one record with a bumped refCount.
//
// Pure-Node tests with a fake source object + recording mock GL; all
// helpers are self-contained in this file.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { GL, createMockGL } from './helpers.mjs';

// A fake native image/canvas source handle. The manager unwraps
// `source.__raw` when present, so this also exercises that path.
function fakeSource(id) {
  return { __raw: { kind: 'fake-image', id, width: 2, height: 2 } };
}

// helpers.mjs getParameter returns null for UNPACK pnames, so the manager
// cannot snapshot/restore caller UNPACK state against it. These two tests
// need real readback to prove per-upload pins restore — delegate to the
// mock's pixelStore map (same shape as the texture-presenter mock).
function enableUnpackReadback(gl) {
  gl.getParameter = (pname) => {
    if (pname === GL.ACTIVE_TEXTURE) return GL.TEXTURE0 + gl.activeUnit;
    if (gl.pixelStore.has(pname)) return gl.pixelStore.get(pname);
    return null;
  };
}

const SRGB8_ALPHA8 = 0x8c43; // WebGL2 GL.SRGB8_ALPHA8 (mock omits the constant, so the fallback must be this enum)
const RGBA8 = 0x8058; // GL.RGBA8 (linear storage)

function storageFormats(gl) {
  return gl.callsTo('texStorage2D').map((c) => c.args[2]);
}

function subUploadsFor(gl, handle) {
  return handle.subUploads;
}

test('identical options on the same key dedupe onto one record (refCount bumps, one upload)', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const src = fakeSource('hero');

  const a = tm.createTexture({ key: 'hero', width: 2, height: 2, source: src, colorSpace: 'srgb', flipY: true });
  const b = tm.createTexture({ key: 'hero', width: 2, height: 2, source: src, colorSpace: 'srgb', flipY: true });
  assert.equal(b, a, 'identical options reuse the cache entry');
  assert.equal(tm.getTextureInfo(a).refCount, 2);
  assert.equal(gl.callsTo('texStorage2D').length, 1);
  assert.equal(tm.getTextureHandle(a), tm.getTextureHandle(b));

  // Defaulted spellings of the same effective options still dedupe.
  const c = tm.createTexture({ key: 'hero', width: 2, height: 2, source: src, colorSpace: 'SRGB', flipY: 1 });
  assert.equal(c, a, 'case/truthy variants of the same effective options dedupe');
  assert.equal(tm.getTextureInfo(a).refCount, 3);
});

test('colorSpace: srgb vs linear/no-color-space on the same source+key do not collide', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const src = fakeSource('hero');

  const srgb = tm.createTexture({ key: 'hero', width: 2, height: 2, source: src, colorSpace: 'srgb' });
  const linear = tm.createTexture({ key: 'hero', width: 2, height: 2, source: src, colorSpace: 'linear' });
  assert.notEqual(linear, srgb, 'different colorSpace must not share a texture record');
  assert.notEqual(tm.getTextureHandle(linear), tm.getTextureHandle(srgb), 'different colorSpace gets its own GL handle');
  assert.equal(tm.getTextureInfo(srgb).colorSpace, 'srgb');
  assert.equal(tm.getTextureInfo(linear).colorSpace, 'linear');

  // The srgb texture really uploaded as sRGB-aware internal format, the
  // linear one as plain RGBA8.
  const formats = storageFormats(gl);
  assert.equal(formats.length, 2);
  assert.ok(formats.includes(SRGB8_ALPHA8), `srgb storage format present in ${formats.join(',')}`);
  assert.ok(formats.includes(RGBA8), `linear storage format present in ${formats.join(',')}`);

  // Omitting colorSpace resolves to the historical default (linear RGBA8
  // storage, pinned by the existing manager tests) and dedupes with the
  // explicit linear entry, never with the srgb one.
  const def = tm.createTexture({ key: 'hero', width: 2, height: 2, source: src });
  assert.equal(def, linear, 'no colorSpace resolves to the linear default storage');
  assert.equal(tm.getTextureInfo(linear).refCount, 2);
  assert.equal(tm.getTextureInfo(srgb).refCount, 1, 'srgb entry untouched by the linear dedupe hit');

  // Standard canvas colorSpace spellings ('linear-srgb', 'display-p3')
  // map to linear storage instead of throwing, and dedupe with the
  // explicit linear entry.
  const linearSrgb = tm.createTexture({ key: 'hero', width: 2, height: 2, source: src, colorSpace: 'linear-srgb' });
  assert.equal(linearSrgb, linear, "'linear-srgb' resolves to the linear entry");
  const displayP3 = tm.createTexture({ key: 'hero', width: 2, height: 2, source: src, colorSpace: 'display-p3' });
  assert.equal(displayP3, linear, "'display-p3' resolves to the linear entry");
  assert.equal(tm.getTextureInfo(displayP3).colorSpace, 'linear');

  // Truly unknown color spaces are rejected loudly.
  assert.throws(
    () => tm.createTexture({ key: 'hero', width: 2, height: 2, source: src, colorSpace: 'bogus-space' }),
    /colorSpace/,
  );
});

test('flipY: true vs false on the same source+key upload independently (UNPACK_FLIP_Y per upload)', () => {
  const gl = createMockGL();
  enableUnpackReadback(gl);
  const tm = createTextureManager({ gl });
  const src = fakeSource('hero');

  const plain = tm.createTexture({ key: 'hero', width: 2, height: 2, source: src, flipY: false });
  const flipped = tm.createTexture({ key: 'hero', width: 2, height: 2, source: src, flipY: true });
  assert.notEqual(flipped, plain, 'different flipY must not share a texture record');
  assert.notEqual(tm.getTextureHandle(flipped), tm.getTextureHandle(plain));

  const plainUploads = subUploadsFor(gl, tm.getTextureHandle(plain));
  const flippedUploads = subUploadsFor(gl, tm.getTextureHandle(flipped));
  assert.equal(plainUploads.length, 1);
  assert.equal(flippedUploads.length, 1);
  // helpers.mjs records the upload-time UNPACK tuple by field name.
  assert.equal(plainUploads[0].unpack.flipY, false, 'unflipped upload pins flipY off');
  assert.equal(flippedUploads[0].unpack.flipY, true, 'flipped upload pins flipY on');
  assert.equal(tm.getTextureInfo(flipped).flipY, true);
  assert.equal(tm.getTextureInfo(plain).flipY, false);

  // The flipped texture's upload must restore the caller's UNPACK state.
  assert.equal(gl.pixelStore.get(GL.UNPACK_FLIP_Y_WEBGL), false, 'caller UNPACK_FLIP_Y restored after upload');

  // Identical flipY dedupes again without corrupting the sibling entry.
  const again = tm.createTexture({ key: 'hero', width: 2, height: 2, source: src, flipY: true });
  assert.equal(again, flipped);
  assert.equal(tm.getTextureInfo(flipped).refCount, 2);
  assert.equal(tm.getTextureInfo(plain).refCount, 1);
});

test('premultiplyAlpha: true vs false on pixel data applies per-texture transforms without cross-contamination', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const pixels = new Uint8Array([
    200, 100, 50, 128, // top-left
    10, 20, 30, 255, // top-right
    40, 50, 60, 0, // bottom-left
    90, 80, 70, 64, // bottom-right
  ]);

  const plain = tm.createTexture({ key: 'sprite', width: 2, height: 2, data: pixels, premultiplyAlpha: false });
  const premul = tm.createTexture({ key: 'sprite', width: 2, height: 2, data: pixels, premultiplyAlpha: true });
  assert.notEqual(premul, plain, 'different premultiplyAlpha must not share a texture record');
  assert.notEqual(tm.getTextureHandle(premul), tm.getTextureHandle(plain));

  const plainBacking = Array.from(tm.getTextureHandle(plain).backing);
  const premulBacking = Array.from(tm.getTextureHandle(premul).backing);
  assert.deepEqual(plainBacking, Array.from(pixels), 'unpremultiplied texture keeps raw bytes');
  assert.notDeepEqual(premulBacking, plainBacking, 'premultiplied texture differs');
  // rgb * alpha/255 per pixel (rounded like the in-process transforms).
  assert.deepEqual(premulBacking.slice(0, 4), [100, 50, 25, 128]);
  assert.deepEqual(premulBacking.slice(4, 8), [10, 20, 30, 255], 'opaque pixel unchanged');
  assert.deepEqual(premulBacking.slice(8, 12), [0, 0, 0, 0], 'transparent pixel zeroes rgb');
  assert.deepEqual(premulBacking.slice(12, 16), [23, 20, 18, 64]);
  assert.equal(tm.getTextureInfo(premul).premultiplyAlpha, true);
  assert.equal(tm.getTextureInfo(plain).premultiplyAlpha, false);

  // Source arrays are never mutated in place.
  assert.deepEqual(Array.from(pixels.slice(0, 4)), [200, 100, 50, 128]);
});

test('premultiplyAlpha on native sources pins UNPACK_PREMULTIPLY_ALPHA per upload', () => {
  const gl = createMockGL();
  enableUnpackReadback(gl);
  const tm = createTextureManager({ gl });
  const src = fakeSource('hero');

  const plain = tm.createTexture({ key: 'hero', width: 2, height: 2, source: src });
  const premul = tm.createTexture({ key: 'hero', width: 2, height: 2, source: src, premultiplyAlpha: true });
  assert.notEqual(premul, plain);
  assert.equal(subUploadsFor(gl, tm.getTextureHandle(premul))[0].unpack.premultiplyAlpha, true);
  assert.equal(subUploadsFor(gl, tm.getTextureHandle(plain))[0].unpack.premultiplyAlpha, false);
  assert.equal(gl.pixelStore.get(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL), false, 'caller state restored');
});

test('wrapS/wrapT: per-axis wraps key separately and apply per-texture texParameteri', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const src = fakeSource('tile');

  const base = tm.createTexture({ key: 'tile', width: 2, height: 2, source: src });
  const wrapSRepeat = tm.createTexture({ key: 'tile', width: 2, height: 2, source: src, wrapS: 'repeat' });
  const wrapTRepeat = tm.createTexture({ key: 'tile', width: 2, height: 2, source: src, wrapT: 'repeat' });
  const bothRepeat = tm.createTexture({ key: 'tile', width: 2, height: 2, source: src, wrapS: 'repeat', wrapT: 'repeat' });
  // Legacy `wrap: 'repeat'` spells both axes — under the key's legacy
  // anchor contract it only agrees with an anchor that is itself
  // both-repeat (see texture-manager-review-fixes P2-3). Verify the
  // legacy spelling dedupes with the explicit pair on a fresh key
  // anchored both-repeat.
  const legacyAnchor = tm.createTexture({ key: 'tile-legacy', width: 2, height: 2, source: src, wrapS: 'repeat', wrapT: 'repeat' });
  const legacyRepeat = tm.createTexture({ key: 'tile-legacy', width: 2, height: 2, source: src, wrap: 'repeat' });
  assert.equal(legacyRepeat, legacyAnchor, 'legacy both-axis wrap matches the explicit pair');

  // All four per-axis combinations are distinct records/handles.
  const ids = [base, wrapSRepeat, wrapTRepeat, bothRepeat];
  assert.equal(new Set(ids).size, 4, 'each wrapS/wrapT combination is its own cache entry');
  assert.equal(new Set(ids.map((id) => tm.getTextureHandle(id))).size, 4);
  assert.equal(legacyRepeat, legacyAnchor);

  const paramsOf = (id) => tm.getTextureHandle(id).params;
  assert.equal(paramsOf(base)[GL.TEXTURE_WRAP_S], GL.CLAMP_TO_EDGE);
  assert.equal(paramsOf(base)[GL.TEXTURE_WRAP_T], GL.CLAMP_TO_EDGE);
  assert.equal(paramsOf(wrapSRepeat)[GL.TEXTURE_WRAP_S], GL.REPEAT);
  assert.equal(paramsOf(wrapSRepeat)[GL.TEXTURE_WRAP_T], GL.CLAMP_TO_EDGE);
  assert.equal(paramsOf(wrapTRepeat)[GL.TEXTURE_WRAP_S], GL.CLAMP_TO_EDGE);
  assert.equal(paramsOf(wrapTRepeat)[GL.TEXTURE_WRAP_T], GL.REPEAT);
  assert.equal(paramsOf(bothRepeat)[GL.TEXTURE_WRAP_S], GL.REPEAT);
  assert.equal(paramsOf(bothRepeat)[GL.TEXTURE_WRAP_T], GL.REPEAT);

  // Re-applying one texture's params never leaks onto a sibling.
  tm.applyTextureParams(wrapSRepeat);
  assert.equal(paramsOf(wrapTRepeat)[GL.TEXTURE_WRAP_S], GL.CLAMP_TO_EDGE);
  assert.equal(paramsOf(wrapTRepeat)[GL.TEXTURE_WRAP_T], GL.REPEAT);

  assert.throws(
    () => tm.createTexture({ key: 'tile', width: 2, height: 2, source: src, wrapS: 'sideways' }),
    /wrapS/,
  );
});

test('minFilter/magFilter: separate filters key separately and apply per-texture', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const src = fakeSource('hero');

  const base = tm.createTexture({ key: 'hero', width: 2, height: 2, source: src });
  const nearestMag = tm.createTexture({ key: 'hero', width: 2, height: 2, source: src, magFilter: 'nearest' });
  const nearestMin = tm.createTexture({ key: 'hero', width: 2, height: 2, source: src, minFilter: 'nearest' });
  // Legacy `filter: 'nearest'` spells both axes nearest — but the key's
  // anchor contract (see texture-manager-review-fixes P2-3) rejects a
  // legacy spelling that disagrees with the first record under the key.
  // The explicit per-axis pair below is the supported way to reach the
  // both-nearest variant under a shared key; the legacy spelling is
  // verified dedupe-equal further down.
  const bothNearest = tm.createTexture({ key: 'hero', width: 2, height: 2, source: src, minFilter: 'nearest', magFilter: 'nearest' });

  const ids = [base, nearestMag, nearestMin, bothNearest];
  assert.equal(new Set(ids).size, 4, 'each min/mag combination is its own cache entry');
  assert.equal(new Set(ids.map((id) => tm.getTextureHandle(id))).size, 4);
  // The explicit pair dedupes with itself...
  assert.equal(tm.createTexture({ key: 'hero', width: 2, height: 2, source: src, minFilter: 'nearest', magFilter: 'nearest' }), bothNearest);
  // ...and the legacy both-axes spelling agrees with it when the anchor
  // itself is both-nearest (fresh key, no conflicting anchor).
  const legacy = tm.createTexture({ key: 'hero-legacy', width: 2, height: 2, source: src, filter: 'nearest' });
  assert.equal(tm.createTexture({ key: 'hero-legacy', width: 2, height: 2, source: src, minFilter: 'nearest', magFilter: 'nearest' }), legacy);

  const paramsOf = (id) => tm.getTextureHandle(id).params;
  assert.equal(paramsOf(base)[GL.TEXTURE_MAG_FILTER], GL.LINEAR);
  assert.equal(paramsOf(base)[GL.TEXTURE_MIN_FILTER], GL.LINEAR);
  assert.equal(paramsOf(nearestMag)[GL.TEXTURE_MAG_FILTER], GL.NEAREST);
  assert.equal(paramsOf(nearestMag)[GL.TEXTURE_MIN_FILTER], GL.LINEAR);
  assert.equal(paramsOf(nearestMin)[GL.TEXTURE_MAG_FILTER], GL.LINEAR);
  assert.equal(paramsOf(nearestMin)[GL.TEXTURE_MIN_FILTER], GL.NEAREST);
  assert.equal(paramsOf(bothNearest)[GL.TEXTURE_MAG_FILTER], GL.NEAREST);
  assert.equal(paramsOf(bothNearest)[GL.TEXTURE_MIN_FILTER], GL.NEAREST);

  // getTextureInfo reports the effective per-axis filters.
  assert.equal(tm.getTextureInfo(nearestMag).magFilter, 'nearest');
  assert.equal(tm.getTextureInfo(nearestMag).minFilter, 'linear');
  assert.equal(tm.getTextureInfo(nearestMin).magFilter, 'linear');
  assert.equal(tm.getTextureInfo(nearestMin).minFilter, 'nearest');
});

test('mipmaps: true allocates a mipmapped chain + generateMipmap, false stays single-level; they do not collide', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const src = fakeSource('hero');
  // The shared mock GL has no generateMipmap; record it locally.
  const genCalls = [];
  gl.generateMipmap = (target) => { genCalls.push(target); };

  const single = tm.createTexture({ key: 'hero', width: 4, height: 4, source: src, mipmaps: false });
  const mip = tm.createTexture({ key: 'hero', width: 4, height: 4, source: src, mipmaps: true, minFilter: 'linear-mipmap-linear' });
  assert.notEqual(mip, single, 'mipmapped variant must not collide with the single-level one');
  assert.notEqual(tm.getTextureHandle(mip), tm.getTextureHandle(single));

  const storages = gl.callsTo('texStorage2D').map((c) => c.args);
  assert.equal(storages.length, 2);
  const levels = storages.map((args) => args[1]).sort();
  assert.deepEqual(levels, [1, 3], 'single-level = 1 level, 4x4 mipmapped = 3 levels');
  assert.equal(genCalls.length, 1, 'only the mipmapped texture generates mips');
  assert.equal(genCalls[0], GL.TEXTURE_2D);
  assert.equal(tm.getTextureInfo(mip).mipmaps, true);
  assert.equal(tm.getTextureInfo(single).mipmaps, false);
  // helpers.mjs GL has no LINEAR_MIPMAP_LINEAR constant; 0x2703 is the WebGL2 enum.
  assert.equal(tm.getTextureHandle(mip).params[GL.TEXTURE_MIN_FILTER], 0x2703);

  // mipmaps:true alone resolves the min filter to linear-mipmap-linear and
  // therefore dedupes with the explicit mipmapped variant above.
  const mipDefault = tm.createTexture({ key: 'hero', width: 4, height: 4, source: src, mipmaps: true });
  assert.equal(mipDefault, mip, 'mipmaps:true defaults to a mipmapped min filter');

  // mipmaps:true with an explicit non-mipmap min filter is contradictory:
  // surface it loudly instead of silently resolving to something else.
  assert.throws(
    () => tm.createTexture({ key: 'hero', width: 4, height: 4, source: src, mipmaps: true, minFilter: 'linear' }),
    /mipmaps/,
  );
});

test('unknown colorSpace values fail loudly and leave refCounts untouched', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const src = fakeSource('hero');

  const srgb = tm.createTexture({ key: 'hero', width: 2, height: 2, source: src, colorSpace: 'srgb' });
  assert.throws(
    () => tm.createTexture({ key: 'hero', width: 2, height: 2, source: src, colorSpace: 'bogus-space' }),
    /colorSpace/,
  );
  assert.equal(tm.getTextureInfo(srgb).refCount, 1, 'failed creates never bump refCount');
  assert.equal(tm.getStats().textures, 1);
});

test('unkeyed textures never dedupe: same source + different options always allocate fresh handles', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const src = fakeSource('hero');

  const a = tm.createTexture({ width: 2, height: 2, source: src, colorSpace: 'srgb' });
  const b = tm.createTexture({ width: 2, height: 2, source: src, colorSpace: 'srgb' });
  assert.notEqual(b, a, 'no key means no cache lookup at all');
  assert.equal(gl.callsTo('texStorage2D').length, 2);
});

test('combined options: colorSpace + flipY + wrap + filter variants coexist independently', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const src = fakeSource('hero');

  const dark = tm.createTexture({
    key: 'hero', width: 2, height: 2, source: src,
    colorSpace: 'linear', flipY: true, wrapS: 'repeat', minFilter: 'nearest',
  });
  const bright = tm.createTexture({
    key: 'hero', width: 2, height: 2, source: src,
    colorSpace: 'srgb', flipY: false, wrapS: 'clamp', minFilter: 'linear',
  });
  assert.notEqual(dark, bright);

  // Each keeps its own storage format, params and unpack state.
  assert.equal(storageFormats(gl).includes(SRGB8_ALPHA8), true);
  assert.equal(tm.getTextureHandle(dark).params[GL.TEXTURE_MIN_FILTER], GL.NEAREST);
  assert.equal(tm.getTextureHandle(dark).params[GL.TEXTURE_WRAP_S], GL.REPEAT);
  assert.equal(tm.getTextureHandle(bright).params[GL.TEXTURE_MIN_FILTER], GL.LINEAR);
  assert.equal(tm.getTextureHandle(bright).params[GL.TEXTURE_WRAP_S], GL.CLAMP_TO_EDGE);
  assert.equal(subUploadsFor(gl, tm.getTextureHandle(dark))[0].unpack.flipY, true);
  assert.equal(subUploadsFor(gl, tm.getTextureHandle(bright))[0].unpack.flipY, false);
  assert.equal(tm.getTextureInfo(dark).colorSpace, 'linear');
  assert.equal(tm.getTextureInfo(bright).colorSpace, 'srgb');

  // Re-requesting either variant exactly reuses its own entry.
  assert.equal(tm.createTexture({
    key: 'hero', width: 2, height: 2, source: src,
    colorSpace: 'linear', flipY: true, wrapS: 'repeat', minFilter: 'nearest',
  }), dark);
  assert.equal(tm.getTextureInfo(dark).refCount, 2);
  assert.equal(tm.getTextureInfo(bright).refCount, 1);
});

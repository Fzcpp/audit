// M1279: image-resource-uploader pixelStorei restore + invalid-image checks.
//
// The uploader shares one WebGL context with the game's own renderer
// (Three.js) and the AIR compositor. Its texture-manager upload paths pin
// the UNPACK_* tuple (FLIP_Y / PREMULTIPLY off, ALIGNMENT 1, skips 0) and
// bind on unit 0. If any uploader operation leaves those flags or bindings
// behind, the game's next texture upload inherits the wrong flip /
// premultiply / row alignment and its textures distort.
//
// These tests use a recording mock GL whose getParameter reports the LIVE
// pixelStorei values (FLIP_Y_WEBGL = 37440, PREMULTIPLY_ALPHA_WEBGL =
// 37441, ALIGNMENT = 3317, plus the two skips), seeded with hostile host
// values (flip/premultiply true, alignment 4, skips set) and host textures
// bound on unit 0 and on the pre-upload active unit. After every uploader
// operation the prior host pixelStorei values must be visible again (via
// getParameter and the recorded pixelStorei call log), and the pinned
// values must have been in effect while texSubImage2D ran.
//
// Ready-state checks: incomplete images (naturalWidth/naturalHeight 0 with
// complete false, or a decode that rejects) fail closed per the documented
// contract — a recorded structured error, nothing published, no texture
// created, host GL state untouched, and a previously published entry for
// the same src unpublished. Pure Node, self-contained helpers.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createImageResourceUploader } from '../../src/air-texture/image-resource-uploader.mjs';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createMockGL, GL } from './helpers.mjs';

const TEXTURE_BINDING_2D = 0x8069;

// The three pnames the mission calls out, pinned as literals so the
// recording mock cannot silently drift from the WebGL2 enum values.
const PN_FLIP_Y = 37440; // UNPACK_FLIP_Y_WEBGL (0x9240)
const PN_PREMULTIPLY = 37441; // UNPACK_PREMULTIPLY_ALPHA_WEBGL (0x9241)
const PN_ALIGNMENT = 3317; // UNPACK_ALIGNMENT (0x0cf5)
const PN_SKIP_PIXELS = GL.UNPACK_SKIP_PIXELS;
const PN_SKIP_ROWS = GL.UNPACK_SKIP_ROWS;

const HOST_UNPACK = Object.freeze({
  [PN_FLIP_Y]: true,
  [PN_PREMULTIPLY]: true,
  [PN_ALIGNMENT]: 4,
  [PN_SKIP_PIXELS]: 3,
  [PN_SKIP_ROWS]: 2,
});

const PINNED_UNPACK = Object.freeze({
  [PN_FLIP_Y]: false,
  [PN_PREMULTIPLY]: false,
  [PN_ALIGNMENT]: 1,
  [PN_SKIP_PIXELS]: 0,
  [PN_SKIP_ROWS]: 0,
});

function createRecordingGL() {
  const gl = createMockGL();
  gl.TEXTURE_BINDING_2D = TEXTURE_BINDING_2D;
  gl.getParameter = function getParameter(pname) {
    gl.calls.push({ method: 'getParameter', args: [pname], activeUnit: gl.activeUnit });
    if (pname === GL.ACTIVE_TEXTURE) return GL.TEXTURE0 + gl.activeUnit;
    if (pname === TEXTURE_BINDING_2D) return gl.boundByUnit.get(gl.activeUnit) || null;
    if (gl.pixelStore.has(pname)) return gl.pixelStore.get(pname);
    return null;
  };
  return gl;
}

function seedHostState(gl, activeUnitIndex = 3) {
  const unit0Tex = { hostTex: 'unit0-host-texture' };
  const activeTex = activeUnitIndex === 0 ? unit0Tex : { hostTex: `unit${activeUnitIndex}-host-texture` };
  gl.activeTexture(GL.TEXTURE0);
  gl.bindTexture(GL.TEXTURE_2D, unit0Tex);
  if (activeUnitIndex !== 0) {
    gl.activeTexture(GL.TEXTURE0 + activeUnitIndex);
    gl.bindTexture(GL.TEXTURE_2D, activeTex);
  }
  gl.pixelStorei(PN_FLIP_Y, true);
  gl.pixelStorei(PN_PREMULTIPLY, true);
  gl.pixelStorei(PN_ALIGNMENT, 4);
  gl.pixelStorei(PN_SKIP_PIXELS, 3);
  gl.pixelStorei(PN_SKIP_ROWS, 2);
  return { activeUnitIndex, unit0Tex, activeTex };
}

function readUnpackViaGetParameter(gl) {
  return {
    [PN_FLIP_Y]: gl.getParameter(PN_FLIP_Y),
    [PN_PREMULTIPLY]: gl.getParameter(PN_PREMULTIPLY),
    [PN_ALIGNMENT]: gl.getParameter(PN_ALIGNMENT),
    [PN_SKIP_PIXELS]: gl.getParameter(PN_SKIP_PIXELS),
    [PN_SKIP_ROWS]: gl.getParameter(PN_SKIP_ROWS),
  };
}

function assertHostPixelStoreRestored(gl, label) {
  assert.deepEqual(
    readUnpackViaGetParameter(gl),
    { ...HOST_UNPACK },
    `${label}: getParameter reports the prior host pixelStorei values again`,
  );
}

function assertHostBindingsRestored(gl, host, label) {
  assert.equal(gl.activeUnit, host.activeUnitIndex, `${label}: ACTIVE_TEXTURE restored`);
  assert.equal(gl.boundByUnit.get(0) || null, host.unit0Tex, `${label}: unit 0 binding restored`);
  assert.equal(
    gl.boundByUnit.get(host.activeUnitIndex) || null,
    host.activeTex,
    `${label}: pre-upload active unit binding restored`,
  );
}

function assertPinnedDuringUploads(handle, label) {
  assert.ok(handle.subUploads.length >= 1, `${label}: upload reached texSubImage2D`);
  for (const up of handle.subUploads) {
    assert.equal(up.unpack.flipY, PINNED_UNPACK[PN_FLIP_Y], `${label}: FLIP_Y pinned during upload`);
    assert.equal(up.unpack.premultiplyAlpha, PINNED_UNPACK[PN_PREMULTIPLY], `${label}: PREMULTIPLY pinned during upload`);
    assert.equal(up.unpack.alignment, PINNED_UNPACK[PN_ALIGNMENT], `${label}: ALIGNMENT pinned during upload`);
    assert.equal(up.unpack.skipPixels, PINNED_UNPACK[PN_SKIP_PIXELS], `${label}: SKIP_PIXELS pinned during upload`);
    assert.equal(up.unpack.skipRows, PINNED_UNPACK[PN_SKIP_ROWS], `${label}: SKIP_ROWS pinned during upload`);
  }
}

function makeDoc(initial = {}) {
  const cache = new Map(Object.entries(initial));
  return {
    imageCache: cache,
    getDecodedImage(src) {
      const v = cache.get(String(src));
      return v === undefined ? null : v;
    },
  };
}

test('M1279 native-source upload pins pixelStorei during upload and restores prior host values after', () => {
  const gl = createRecordingGL();
  const host = seedHostState(gl, 3);
  const tm = createTextureManager({ gl });
  const doc = makeDoc({ 'icon.png': { image: { native: 'icon', width: 4, height: 2 }, width: 4, height: 2, src: 'icon.png' } });
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  const callsBefore = gl.callsTo('pixelStorei').length;
  uploader.upload('icon.png');

  assertPinnedDuringUploads(tm.getTextureHandle(uploader.getEntry('icon.png').texId), 'native create');
  assertHostPixelStoreRestored(gl, 'native create');
  assertHostBindingsRestored(gl, host, 'native create');
  // The restore must be visible in the recorded set-call log too: the last
  // pixelStorei call per pname after the upload returns the host value.
  const tail = gl.callsTo('pixelStorei').slice(callsBefore);
  for (const pname of [PN_FLIP_Y, PN_PREMULTIPLY, PN_ALIGNMENT]) {
    const sets = tail.filter((c) => c.args[0] === pname);
    assert.ok(sets.length >= 1, `pixelStorei(${pname}) was set during/after upload`);
    assert.equal(sets[sets.length - 1].args[1], HOST_UNPACK[pname], `last pixelStorei(${pname}) after upload is the host value`);
  }
});

test('M1279 pixel-data create and in-place update restore prior host pixelStorei values', () => {
  const gl = createRecordingGL();
  const host = seedHostState(gl, 2);
  const tm = createTextureManager({ gl });
  const entry = { data: new Uint8Array(2 * 2 * 4).fill(200), width: 2, height: 2, src: 'px.png' };
  const doc = makeDoc({ 'px.png': entry });
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  uploader.upload('px.png');
  const texId = uploader.getEntry('px.png').texId;
  assertPinnedDuringUploads(tm.getTextureHandle(texId), 'pixel create');
  assertHostPixelStoreRestored(gl, 'pixel create');
  assertHostBindingsRestored(gl, host, 'pixel create');

  entry.data = new Uint8Array(2 * 2 * 4).fill(90);
  entry.version = 1;
  uploader.upload('px.png');
  assert.equal(uploader.getEntry('px.png').texId, texId, 'pixel update stayed in place');
  assertPinnedDuringUploads(tm.getTextureHandle(texId), 'pixel in-place update');
  assertHostPixelStoreRestored(gl, 'pixel in-place update');
  assertHostBindingsRestored(gl, host, 'pixel in-place update');
});

test('M1279 re-create (entry swapped) restores host pixelStorei and releases the old texture inside the preserved window', () => {
  const gl = createRecordingGL();
  const host = seedHostState(gl, 3);
  const tm = createTextureManager({ gl });
  const doc = makeDoc({});
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  doc.imageCache.set('swap.png', { image: { native: 'v1', width: 2, height: 2 }, width: 2, height: 2, src: 'swap.png' });
  uploader.upload('swap.png');
  const firstTexId = uploader.getEntry('swap.png').texId;
  assertHostPixelStoreRestored(gl, 'swap first upload');

  doc.imageCache.set('swap.png', { image: { native: 'v2', width: 4, height: 2 }, width: 4, height: 2, src: 'swap.png' });
  uploader.upload('swap.png');
  assert.notEqual(uploader.getEntry('swap.png').texId, firstTexId, 'swapped entry re-created its texture');
  assert.equal(tm.has(firstTexId), false, 'previous texture released on re-create');
  assertHostPixelStoreRestored(gl, 'swap re-create');
  assertHostBindingsRestored(gl, host, 'swap re-create');
});

test('M1279 release (and dispose) do not leak pinned pixelStorei values even when the manager release dirties GL', () => {
  const gl = createRecordingGL();
  const host = seedHostState(gl, 3);
  let nextId = 1;
  const dirtyReleaseManager = {
    gl,
    createTexture() {
      return nextId++;
    },
    release() {
      // A manager whose release path touches unpack state (e.g. a deferred
      // flush inside delete) must not leave the pinned tuple behind.
      gl.pixelStorei(PN_FLIP_Y, false);
      gl.pixelStorei(PN_PREMULTIPLY, false);
      gl.pixelStorei(PN_ALIGNMENT, 1);
      gl.pixelStorei(PN_SKIP_PIXELS, 0);
      gl.pixelStorei(PN_SKIP_ROWS, 0);
    },
  };
  const doc = makeDoc({ 'r.png': { image: { width: 2, height: 2 }, width: 2, height: 2 } });
  const uploader = createImageResourceUploader({ textureManager: dirtyReleaseManager, doc });

  uploader.upload('r.png');
  assertHostPixelStoreRestored(gl, 'after upload with dirty-release manager');
  uploader.release('r.png');
  assertHostPixelStoreRestored(gl, 'after release with dirty-release manager');
  assertHostBindingsRestored(gl, host, 'after release');

  uploader.upload('r.png');
  uploader.dispose();
  assertHostPixelStoreRestored(gl, 'after dispose with dirty-release manager');
});

test('M1279 failed upload (texSubImage2D throws) still restores prior host pixelStorei values', () => {
  const gl = createRecordingGL();
  const host = seedHostState(gl, 3);
  const tm = createTextureManager({ gl });
  const doc = makeDoc({ 'x.png': { image: { width: 2, height: 2 }, width: 2, height: 2 } });
  const uploader = createImageResourceUploader({ textureManager: tm, doc });
  const origSub = gl.texSubImage2D;
  gl.texSubImage2D = function throwingSubImage() {
    throw new Error('simulated device upload failure');
  };
  try {
    assert.throws(() => uploader.upload('x.png'), /simulated device upload failure/);
  } finally {
    gl.texSubImage2D = origSub;
  }
  assertHostPixelStoreRestored(gl, 'failed upload');
  assertHostBindingsRestored(gl, host, 'failed upload');
  assert.equal(uploader.has('x.png'), false, 'failed upload published nothing');
  assert.ok(uploader.getError('x.png'), 'failed upload recorded an error');
});

test('M1279 partially unreadable host pixelStorei restores every readable pname (unreadable ones are never guessed)', () => {
  const gl = createRecordingGL();
  const host = seedHostState(gl, 3);
  // Minimal-mock style: getParameter cannot report the three named flags
  // (returns null for those pnames) while the skips stay readable. The
  // uploader's raw save captures only the readable subset; restore must
  // put those host values back (never invent values for unreadable
  // pnames — the texture-manager contract is "omit unknown, never guess").
  const origGet = gl.getParameter;
  gl.getParameter = function getParameterNullNamedFlags(pname) {
    if (pname === PN_FLIP_Y || pname === PN_PREMULTIPLY || pname === PN_ALIGNMENT) {
      return null;
    }
    return origGet.call(gl, pname);
  };
  const tm = createTextureManager({ gl });
  const doc = makeDoc({ 'n.png': { image: { width: 2, height: 2 }, width: 2, height: 2 } });
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  uploader.upload('n.png');

  assert.equal(gl.pixelStore.get(PN_SKIP_PIXELS), HOST_UNPACK[PN_SKIP_PIXELS], 'SKIP_PIXELS host value restored');
  assert.equal(gl.pixelStore.get(PN_SKIP_ROWS), HOST_UNPACK[PN_SKIP_ROWS], 'SKIP_ROWS host value restored');
  assert.equal(gl.activeUnit, host.activeUnitIndex, 'ACTIVE_TEXTURE restored');
  assert.equal(gl.boundByUnit.get(0) || null, host.unit0Tex, 'unit 0 binding restored');
});

test('M1279 incomplete image (naturalWidth 0, complete false) fails closed without uploading garbage or touching host state', () => {
  const gl = createRecordingGL();
  const host = seedHostState(gl, 3);
  const tm = createTextureManager({ gl });
  const doc = makeDoc({
    'broken.png': {
      image: { naturalWidth: 0, naturalHeight: 0, complete: false },
      naturalWidth: 0,
      naturalHeight: 0,
      src: 'broken.png',
    },
  });
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  assert.throws(
    () => uploader.upload('broken.png'),
    (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_DIMS',
  );
  assert.equal(uploader.getError('broken.png').code, 'ERR_AIR_TEXTURE_IMAGE_DIMS');
  assert.equal(uploader.has('broken.png'), false, 'nothing published for the incomplete image');
  assert.equal(uploader.resourceMap.has('broken.png'), false);
  assert.equal(tm.getStats().textures, 0, 'no GL texture created for the incomplete image');
  assert.equal(gl.callsTo('texSubImage2D').length, 0, 'no texSubImage2D issued');
  assertHostPixelStoreRestored(gl, 'incomplete image');
  assertHostBindingsRestored(gl, host, 'incomplete image');
});

test('M1279 zero explicit dims fail closed with DIMS and no upload, even when a previous entry exists', () => {
  const gl = createRecordingGL();
  const host = seedHostState(gl, 3);
  const tm = createTextureManager({ gl });
  const doc = makeDoc({ 'z.png': { image: { width: 2, height: 2 }, width: 2, height: 2, src: 'z.png' } });
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  uploader.upload('z.png');
  assert.equal(uploader.has('z.png'), true);
  const subsAfterGood = gl.callsTo('texSubImage2D').length;

  // The cached image broke (e.g. the element was reset before decode):
  // the next sync upload must fail closed and unpublish the stale entry.
  doc.imageCache.set('z.png', { image: { naturalWidth: 0, naturalHeight: 0, complete: false }, width: 0, height: 0, src: 'z.png' });
  assert.throws(
    () => uploader.upload('z.png'),
    (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_DIMS',
  );
  assert.equal(uploader.has('z.png'), false, 'stale entry unpublished on dims failure');
  assert.equal(uploader.resourceMap.has('z.png'), false);
  assert.equal(gl.callsTo('texSubImage2D').length, subsAfterGood, 'no garbage upload attempted');
  assertHostPixelStoreRestored(gl, 'dims failure after good upload');
  assertHostBindingsRestored(gl, host, 'dims failure after good upload');
});

test('M1279 decode rejection (doc getter throws) records the error, publishes nothing, and leaves host state intact', () => {
  const gl = createRecordingGL();
  const host = seedHostState(gl, 3);
  const tm = createTextureManager({ gl });
  const doc = {
    getDecodedImage() {
      throw new Error('decode rejected');
    },
  };
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  assert.throws(() => uploader.upload('rej.png'), /decode rejected/);
  assert.equal(uploader.getError('rej.png').message, 'decode rejected');
  assert.equal(uploader.has('rej.png'), false);
  assert.equal(tm.getStats().textures, 0, 'no texture created for a rejected decode');
  assert.equal(gl.callsTo('texSubImage2D').length, 0);
  assertHostPixelStoreRestored(gl, 'decode rejection');
  assertHostBindingsRestored(gl, host, 'decode rejection');
});

test('M1279 undersized pixel data fails closed (recorded, unpublished) without a partial upload or leaked pins', () => {
  const gl = createRecordingGL();
  const host = seedHostState(gl, 3);
  const tm = createTextureManager({ gl });
  const doc = makeDoc({
    'short.png': { data: new Uint8Array(4), width: 2, height: 2, src: 'short.png' },
  });
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  assert.throws(() => uploader.upload('short.png'));
  assert.ok(uploader.getError('short.png'), 'undersized data failure recorded per src');
  assert.equal(uploader.has('short.png'), false);
  assert.equal(uploader.resourceMap.has('short.png'), false);
  assert.equal(gl.callsTo('texSubImage2D').length, 0, 'no partial texSubImage2D for undersized data');
  assertHostPixelStoreRestored(gl, 'undersized pixel data');
  assertHostBindingsRestored(gl, host, 'undersized pixel data');
});

test('M1279 missing decoded entry fails closed with MISSING and untouched host state', () => {
  const gl = createRecordingGL();
  const host = seedHostState(gl, 3);
  const tm = createTextureManager({ gl });
  const uploader = createImageResourceUploader({ textureManager: tm, doc: makeDoc({}) });

  assert.throws(
    () => uploader.upload('absent.png'),
    (err) => err.code === 'ERR_AIR_TEXTURE_IMAGE_MISSING',
  );
  assert.equal(uploader.getError('absent.png').code, 'ERR_AIR_TEXTURE_IMAGE_MISSING');
  assert.equal(gl.callsTo('texSubImage2D').length, 0);
  assertHostPixelStoreRestored(gl, 'missing decoded entry');
  assertHostBindingsRestored(gl, host, 'missing decoded entry');
});

// M1054: image texture upload premultiply / flipY / filter / GL-state audit.
//
// Convention (read from air-render/shaders.mjs + air-render/batch.mjs +
// air-assembly/texture-pipeline.mjs): by default AIR TEXTURE_QUAD samples a
// texel, multiplies by vColor, then runs `toPremul` (rgb * a) ONCE before
// the (ONE, ONE_MINUS_SRC_ALPHA) blend, and batch packing never sets
// UV_FLIP_Y. Default uploads are therefore UNPREMULTIPLIED and UNFLIPPED
// (texture-manager pins UNPACK_PREMULTIPLY_ALPHA_WEBGL / UNPACK_FLIP_Y_WEBGL
// off and has no support for either flag).
//
// Explicit `premultiplyAlpha: true` / `flipY: true` hints on pixel-data
// (`data`) entries are an explicit OPT-OUT of that AIR batch convention:
// bytes are transformed ONCE in-process and createTexture is always called
// with `premultiplyAlpha: false, flipY: false` so GL never transforms them a
// second time. Native sources never transform (applied false/false).
//
// These tests pin with recording mock GL (with real getParameter over all
// 5 UNPACK_* states, ACTIVE_TEXTURE and per-unit TEXTURE_BINDING_2D):
//  1. pixelStorei values live at texSubImage2D are pinned (flipY=false,
//     premultiply=false, alignment=1, skips=0) even under hostile prior host
//     values;
//  2. AFTER every upload (uploader native create, pixel create, pixel
//     in-place updateSubTexture, error/throw paths, registry.load) the
//     prior host pixelStorei flags, TEXTURE_BINDING_2D on unit 0 AND on the
//     pre-upload active unit, and ACTIVE_TEXTURE are all restored;
//  3. filter/wrap defaults (LINEAR + CLAMP_TO_EDGE) and opt-in NEAREST/REPEAT
//     reach texParameteri, and pixel-data transforms run ONCE in-process
//     (source buffer never mutated, GL flags stay false);
//  4. hint flips bust uploader dedupe (re-create, not in-place update),
//     identical re-uploads dedupe with zero redundant GL uploads, and
//     registry defaults/dedup/re-register release behave cleanly;
//  5. published resourceMap snapshots keep the pinned 12 enumerable keys
//     (frozen) while exposing applied/requested hints on property access
//     and via getEntry().

import test from 'node:test';
import assert from 'node:assert/strict';
import { createImageResourceUploader } from '../../src/air-texture/image-resource-uploader.mjs';
import { createImageRegistry } from '../../src/air-texture/image-registry.mjs';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createMockGL, GL } from './helpers.mjs';

const TEXTURE_BINDING_2D = 0x8069;

function createStateTrackingGL() {
  const gl = createMockGL();
  gl.TEXTURE_BINDING_2D = TEXTURE_BINDING_2D;
  gl.isEnabled = function isEnabled() { return false; };
  gl.getParameter = function getParameter(pname) {
    gl.calls.push({ method: 'getParameter', args: [pname], activeUnit: gl.activeUnit });
    if (pname === GL.ACTIVE_TEXTURE) return GL.TEXTURE0 + gl.activeUnit;
    if (pname === TEXTURE_BINDING_2D) return gl.boundByUnit.get(gl.activeUnit) || null;
    if (gl.pixelStore.has(pname)) return gl.pixelStore.get(pname);
    return null;
  };
  return gl;
}

function makeFakeDoc(initial = {}) {
  const cache = new Map(Object.entries(initial));
  return {
    imageCache: cache,
    getDecodedImage(src) {
      const v = cache.get(String(src));
      return v === undefined ? null : v;
    },
  };
}

function makeFakeManager() {
  let nextId = 1;
  const created = [];
  const released = [];
  const updates = [];
  return {
    created,
    released,
    updates,
    createTexture(opts) {
      const texId = nextId;
      nextId += 1;
      created.push({ texId, opts });
      return texId;
    },
    release(texId) {
      released.push(texId);
    },
    updateSubTexture(texId, opts) {
      updates.push({ texId, opts });
    },
    getTextureHandle(texId) {
      return { texId };
    },
  };
}

const EXPECTED_RESOURCE_KEYS = [
  'filter', 'height', 'image', 'imageRendering', 'naturalHeight', 'naturalWidth',
  'page', 'resourceId', 'sampling', 'src', 'textureRef', 'width',
];

function setHostileHostState(gl, activeUnitIndex = 3) {
  const gameTex0 = { hostTex: 'unit0-game-tex' };
  const gameTexActive = activeUnitIndex === 0 ? gameTex0 : { hostTex: `unit${activeUnitIndex}-game-tex` };
  gl.activeTexture(GL.TEXTURE0);
  gl.bindTexture(GL.TEXTURE_2D, gameTex0);
  if (activeUnitIndex !== 0) {
    gl.activeTexture(GL.TEXTURE0 + activeUnitIndex);
    gl.bindTexture(GL.TEXTURE_2D, gameTexActive);
  }
  gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, true);
  gl.pixelStorei(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.pixelStorei(GL.UNPACK_ALIGNMENT, 4);
  gl.pixelStorei(GL.UNPACK_SKIP_PIXELS, 3);
  gl.pixelStorei(GL.UNPACK_SKIP_ROWS, 2);
  return {
    activeUnitEnum: GL.TEXTURE0 + activeUnitIndex,
    activeUnitIndex,
    unit0Tex: gameTex0,
    activeUnitTex: gameTexActive,
    unpack: {
      flipY: true,
      premultiplyAlpha: true,
      alignment: 4,
      skipPixels: 3,
      skipRows: 2,
    },
  };
}

function readUnpackNow(gl) {
  return {
    flipY: gl.getParameter(GL.UNPACK_FLIP_Y_WEBGL),
    premultiplyAlpha: gl.getParameter(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL),
    alignment: gl.getParameter(GL.UNPACK_ALIGNMENT),
    skipPixels: gl.getParameter(GL.UNPACK_SKIP_PIXELS),
    skipRows: gl.getParameter(GL.UNPACK_SKIP_ROWS),
  };
}

function assertUploadUnpackPinned(textureHandle, label) {
  assert.ok(textureHandle.subUploads.length >= 1, `${label}: at least one texSubImage2D upload recorded`);
  for (const up of textureHandle.subUploads) {
    assert.equal(up.unpack.flipY, false, `${label}: UNPACK_FLIP_Y_WEBGL=false during upload`);
    assert.equal(up.unpack.premultiplyAlpha, false, `${label}: UNPACK_PREMULTIPLY_ALPHA_WEBGL=false during upload`);
    assert.equal(up.unpack.alignment, 1, `${label}: UNPACK_ALIGNMENT=1 during upload`);
    assert.equal(up.unpack.skipPixels, 0, `${label}: UNPACK_SKIP_PIXELS=0 during upload`);
    assert.equal(up.unpack.skipRows, 0, `${label}: UNPACK_SKIP_ROWS=0 during upload`);
  }
}

function assertHostStateRestored(gl, prior, label) {
  assert.equal(gl.getParameter(GL.ACTIVE_TEXTURE), prior.activeUnitEnum, `${label}: ACTIVE_TEXTURE restored to pre-upload unit`);
  assert.equal(gl.boundByUnit.get(0) || null, prior.unit0Tex, `${label}: unit 0 TEXTURE_BINDING_2D restored to host texture`);
  assert.equal(
    gl.boundByUnit.get(prior.activeUnitIndex) || null,
    prior.activeUnitTex,
    `${label}: active/pre-upload unit ${prior.activeUnitIndex} TEXTURE_BINDING_2D restored to host texture`,
  );
  assert.deepEqual(readUnpackNow(gl), prior.unpack, `${label}: all 5 UNPACK_* pixelStorei flags restored to prior host values`);
  const savedUnit = gl.getParameter(GL.ACTIVE_TEXTURE);
  try {
    gl.activeTexture(GL.TEXTURE0);
    assert.equal(gl.getParameter(TEXTURE_BINDING_2D), prior.unit0Tex, `${label}: unit 0 binding verified via getParameter(TEXTURE_BINDING_2D)`);
    if (prior.activeUnitIndex !== 0) {
      gl.activeTexture(GL.TEXTURE0 + prior.activeUnitIndex);
      assert.equal(gl.getParameter(TEXTURE_BINDING_2D), prior.activeUnitTex, `${label}: active unit binding verified via getParameter(TEXTURE_BINDING_2D)`);
    }
  } finally {
    gl.activeTexture(savedUnit);
  }
  assert.equal(gl.getParameter(GL.ACTIVE_TEXTURE), prior.activeUnitEnum, `${label}: ACTIVE_TEXTURE still restored after readback`);
}

test('M1054 uploader native-source upload pins unpack during upload and restores host GL state after; LINEAR/CLAMP defaults', () => {
  const gl = createStateTrackingGL();
  const prior = setHostileHostState(gl, 3);
  const tm = createTextureManager({ gl });
  const image = { native: 'hero', width: 4, height: 2 };
  const doc = makeFakeDoc({ 'hero.png': { image, width: 4, height: 2, src: 'hero.png' } });
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  const resource = uploader.upload('hero.png');

  const handle = tm.getTextureHandle(uploader.getEntry('hero.png').texId);
  assertUploadUnpackPinned(handle, 'uploader native source');
  assert.equal(handle.params[GL.TEXTURE_MIN_FILTER], GL.LINEAR, 'MIN_FILTER defaults to LINEAR');
  assert.equal(handle.params[GL.TEXTURE_MAG_FILTER], GL.LINEAR, 'MAG_FILTER defaults to LINEAR');
  assert.equal(handle.params[GL.TEXTURE_WRAP_S], GL.CLAMP_TO_EDGE, 'WRAP_S defaults to CLAMP_TO_EDGE');
  assert.equal(handle.params[GL.TEXTURE_WRAP_T], GL.CLAMP_TO_EDGE, 'WRAP_T defaults to CLAMP_TO_EDGE');
  assert.equal(resource.premultiplyAlpha, false, 'applied premultiplyAlpha is false');
  assert.equal(resource.flipY, false, 'applied flipY is false');
  assert.equal(resource.requestedPremultiplyAlpha, false);
  assert.equal(resource.requestedFlipY, false);
  assert.deepEqual(Object.keys(resource).sort(), EXPECTED_RESOURCE_KEYS, 'resourceMap snapshot keeps pinned 12 enumerable keys');
  assert.equal(Object.isFrozen(resource), true);

  assertHostStateRestored(gl, prior, 'uploader native create (active unit 3)');
});

test('M1054 uploader restores host GL state when active unit was already unit 0', () => {
  const gl = createStateTrackingGL();
  const prior = setHostileHostState(gl, 0);
  const tm = createTextureManager({ gl });
  const uploader = createImageResourceUploader({
    textureManager: tm,
    doc: makeFakeDoc({ 'hero.png': { image: { width: 2, height: 2 }, width: 2, height: 2 } }),
  });

  uploader.upload('hero.png');

  assertUploadUnpackPinned(tm.getTextureHandle(uploader.getEntry('hero.png').texId), 'uploader native source on unit 0');
  assertHostStateRestored(gl, prior, 'uploader native create (active unit 0)');
});

test('M1054 uploader restores host GL state after pixel-data create, in-place updateSubTexture, and on upload failure', () => {
  const gl = createStateTrackingGL();
  const prior = setHostileHostState(gl, 3);
  const tm = createTextureManager({ gl });
  const entry = { data: new Uint8Array(2 * 2 * 4).fill(200), width: 2, height: 2, src: 'px.png' };
  const doc = makeFakeDoc({ 'px.png': entry });
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  uploader.upload('px.png');
  const texId = uploader.getEntry('px.png').texId;
  const handle = tm.getTextureHandle(texId);
  assert.equal(handle.subUploads.length, 1, 'pixel create uploaded once');
  assertUploadUnpackPinned(handle, 'pixel-data create');
  assertHostStateRestored(gl, prior, 'pixel-data create');

  entry.data = new Uint8Array(2 * 2 * 4).fill(90);
  entry.version = 1;
  const updated = uploader.upload('px.png');
  assert.equal(updated.page, handle ? uploader.getEntry('px.png').page : -1, 'page identity preserved');
  assert.equal(uploader.getEntry('px.png').texId, texId, 'in-place updateSubTexture reuses the same texture');
  assert.equal(handle.subUploads.length, 2, 'updateSubTexture issued a second texSubImage2D on the same texture');
  assertUploadUnpackPinned(handle, 'pixel-data in-place updateSubTexture');
  assertHostStateRestored(gl, prior, 'pixel-data in-place updateSubTexture');

  // Failure inside manager.updateSubTexture (texSubImage2D throws mid-upload):
  // finally-restore must still put host flags and bindings back.
  const origSub = gl.texSubImage2D;
  let injectedThrows = 0;
  gl.texSubImage2D = function throwingSubImage(...args) {
    injectedThrows += 1;
    throw new Error('simulated device upload failure');
  };
  try {
    assert.throws(() => uploader.updateImageTexture(uploader.getEntry('px.png').page), /simulated device upload failure/);
  } finally {
    gl.texSubImage2D = origSub;
  }
  assert.equal(injectedThrows, 1, 'texSubImage2D was actually invoked and threw');
  assertHostStateRestored(gl, prior, 'failed in-place updateSubTexture (exception path)');
  assert.equal(uploader.has('px.png'), false, 'failed update failed closed and unpublished the stale entry');
});

test('M1054 uploader dedupes identical re-uploads without touching GL state', () => {
  const gl = createStateTrackingGL();
  const prior = setHostileHostState(gl, 2);
  const tm = createTextureManager({ gl });
  const doc = makeFakeDoc({ 'd.png': { image: { width: 2, height: 2 }, width: 2, height: 2 } });
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  const first = uploader.upload('d.png');
  const subsAfterFirst = gl.callsTo('texSubImage2D').length;
  const pixelStoreCallsAfterFirst = gl.callsTo('pixelStorei').length;
  assertHostStateRestored(gl, prior, 'first upload');

  const second = uploader.upload('d.png');
  assert.equal(second, first, 'dedupe hit returns identical frozen resource');
  assert.equal(gl.callsTo('texSubImage2D').length, subsAfterFirst, 'dedupe hit issues zero texSubImage2D');
  assert.equal(gl.callsTo('pixelStorei').length, pixelStoreCallsAfterFirst, 'dedupe hit issues zero pixelStorei calls');
  assertHostStateRestored(gl, prior, 'deduped second upload');
});

test('M1054 uploader works with options.gl-built manager and restores its state too', () => {
  const gl = createStateTrackingGL();
  const prior = setHostileHostState(gl, 4);
  const uploader = createImageResourceUploader({
    gl,
    doc: makeFakeDoc({ 'auto.png': { image: { width: 2, height: 2 }, width: 2, height: 2 } }),
  });

  const resource = uploader.upload('auto.png');
  assert.ok(resource && resource.page >= 65536, 'internal manager from options.gl uploaded the image');
  const handle = uploader.getTextureHandle(resource.page);
  assert.ok(handle && handle.subUploads.length === 1, 'internal manager uploaded through GL');
  assertUploadUnpackPinned(handle, 'options.gl internal manager');
  assertHostStateRestored(gl, prior, 'options.gl internal manager create');
});

test('M1054 custom manager without gl falls back to manager saveUploadContextForDraw/restoreUploadContextForDraw', () => {
  const tokens = [{ savedId: 1 }];
  const calls = [];
  const customManager = {
    createTexture() {
      calls.push('create');
      return 77;
    },
    release() {},
    saveUploadContextForDraw() {
      calls.push('save');
      return tokens[0];
    },
    restoreUploadContextForDraw(ctx) {
      calls.push(['restore', ctx]);
    },
  };
  const uploader = createImageResourceUploader({
    textureManager: customManager,
    doc: makeFakeDoc({ 'm.png': { image: { width: 2, height: 2 }, width: 2, height: 2 } }),
  });
  uploader.upload('m.png');
  assert.deepEqual(calls, ['save', 'create', ['restore', tokens[0]]], 'manager context saved before create and restored in finally');

  calls.length = 0;
  const throwingManager = {
    ...customManager,
    createTexture() {
      calls.push('create-throw');
      throw new Error('custom manager create failed');
    },
  };
  const uploader2 = createImageResourceUploader({
    textureManager: throwingManager,
    doc: makeFakeDoc({ 'm2.png': { image: { width: 2, height: 2 }, width: 2, height: 2 } }),
  });
  assert.throws(() => uploader2.upload('m2.png'), /custom manager create failed/);
  assert.deepEqual(calls, ['save', 'create-throw', ['restore', tokens[0]]], 'restore still runs when createTexture throws');
});

test('M1054 custom manager exposing gl that dirties all state without restoring is fully cleaned up by uploader and registry', async () => {
  const makeDirtyingManager = () => {
    const state = { next: 1 };
    const rawManager = {
      gl: null,
      createTexture(opts) {
        const gl = rawManager.gl;
        // Simulate a manager that binds on unit 0, switches active unit to 1,
        // binds on unit 1, and pins unpack state WITHOUT restoring any of it.
        gl.activeTexture(GL.TEXTURE0);
        const h = { dirtyTex: state.next++ };
        gl.bindTexture(GL.TEXTURE_2D, h);
        gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, false);
        gl.pixelStorei(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        gl.pixelStorei(GL.UNPACK_ALIGNMENT, 1);
        gl.pixelStorei(GL.UNPACK_SKIP_PIXELS, 0);
        gl.pixelStorei(GL.UNPACK_SKIP_ROWS, 0);
        gl.activeTexture(GL.TEXTURE0 + 1);
        gl.bindTexture(GL.TEXTURE_2D, h);
        rawManager.lastHandle = h;
        return state.next;
      },
      release() {},
    };
    return rawManager;
  };

  // Uploader (uses manager.gl even when options.gl is not passed):
  {
    const gl = createStateTrackingGL();
    const prior = setHostileHostState(gl, 3);
    const mgr = makeDirtyingManager();
    mgr.gl = gl;
    const uploader = createImageResourceUploader({
      textureManager: mgr,
      doc: makeFakeDoc({ 'dirty.png': { image: { width: 2, height: 2 }, width: 2, height: 2 } }),
    });
    uploader.upload('dirty.png');
    assertHostStateRestored(gl, prior, 'uploader with non-restoring custom manager (mode gl via manager.gl)');
  }

  // Registry (uses options.gl / manager.gl):
  {
    const gl = createStateTrackingGL();
    const prior = setHostileHostState(gl, 3);
    const mgr = makeDirtyingManager();
    mgr.gl = gl;
    const registry = createImageRegistry({
      textureManager: mgr,
      decodeImageBytes: async () => ({ image: { width: 2, height: 2 }, width: 2, height: 2 }),
    });
    registry.registerResource('dirty', { mime: 'image/png', bytes: new Uint8Array([1]) });
    await registry.load('dirty');
    assertHostStateRestored(gl, prior, 'registry with non-restoring custom manager');
  }
});

test('M1054 uploader pixelated hint selects NEAREST filters; wrap repeat forwards REPEAT to both axes', () => {
  const gl = createStateTrackingGL();
  const prior = setHostileHostState(gl, 5);
  const tm = createTextureManager({ gl });
  const doc = makeFakeDoc({
    'pix.png': { image: { native: 'pix', width: 2, height: 2 }, width: 2, height: 2, src: 'pix.png', imageRendering: 'pixelated' },
  });
  const uploader = createImageResourceUploader({ textureManager: tm, doc, wrap: 'repeat' });

  const resource = uploader.upload('pix.png');

  const handle = tm.getTextureHandle(uploader.getEntry('pix.png').texId);
  assertUploadUnpackPinned(handle, 'uploader pixelated');
  assert.equal(handle.params[GL.TEXTURE_MIN_FILTER], GL.NEAREST, 'pixelated hint -> MIN_FILTER NEAREST');
  assert.equal(handle.params[GL.TEXTURE_MAG_FILTER], GL.NEAREST, 'pixelated hint -> MAG_FILTER NEAREST');
  assert.equal(handle.params[GL.TEXTURE_WRAP_S], GL.REPEAT, 'wrap repeat -> WRAP_S REPEAT');
  assert.equal(handle.params[GL.TEXTURE_WRAP_T], GL.REPEAT, 'wrap repeat -> WRAP_T REPEAT');
  assert.equal(resource.sampling, 'nearest');
  assert.equal(resource.filter, 'nearest');
  assertHostStateRestored(gl, prior, 'uploader pixelated/repeat create');
});

test('M1054 uploader pixel-data premultiply+flipY transforms bytes once in-process (opt-out); GL create flags stay false', () => {
  const manager = makeFakeManager();
  // 2x2 RGBA, semi-transparent reds: premultiply halves rgb at alpha=128.
  const top = new Uint8Array([200, 100, 50, 128, 10, 20, 30, 255]);
  const bottom = new Uint8Array([40, 60, 80, 64, 90, 110, 130, 0]);
  const data = new Uint8Array(16);
  data.set(top, 0);
  data.set(bottom, 8);
  const original = new Uint8Array(data);
  const doc = makeFakeDoc({
    'px.png': { data, width: 2, height: 2, src: 'px.png', premultiplyAlpha: true, flipY: true },
  });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const resource = uploader.upload('px.png');

  assert.equal(manager.created.length, 1);
  const opts = manager.created[0].opts;
  assert.equal(opts.premultiplyAlpha, false, 'create forwards GL premultiplyAlpha false (bytes already transformed in-process)');
  assert.equal(opts.flipY, false, 'create forwards GL flipY false (rows already reversed in-process)');
  const uploaded = opts.data;
  assert.notEqual(uploaded, data, 'transformed copy is uploaded, not the source buffer');
  assert.deepEqual(new Uint8Array(data), original, 'source bytes are never mutated');
  // Former bottom row: [40,60,80,64] -> [10,15,20,64]; [90,110,130,0] -> [0,0,0,0]
  // Former top row:    [200,100,50,128] -> [100,50,25,128]; alpha 255 unchanged.
  assert.deepEqual(Array.from(uploaded), [
    10, 15, 20, 64, 0, 0, 0, 0,
    100, 50, 25, 128, 10, 20, 30, 255,
  ], 'premultiply + flipY applied exactly once in-process');
  // Applied state (pixel transform actually applied) vs requested hints:
  assert.equal(resource.premultiplyAlpha, true, 'pixel-data applied premultiply state recorded on resource');
  assert.equal(resource.flipY, true, 'pixel-data applied flipY state recorded on resource');
  assert.equal(resource.requestedPremultiplyAlpha, true);
  assert.equal(resource.requestedFlipY, true);
  assert.deepEqual(Object.keys(resource).sort(), EXPECTED_RESOURCE_KEYS, 'even with opt-in hints, enumerable keys stay the 12 render-plan keys');
  const entry = uploader.getEntry('px.png');
  assert.equal(entry.premultiplyAlpha, true);
  assert.equal(entry.flipY, true);
  assert.equal(entry.requestedPremultiplyAlpha, true);
  assert.equal(entry.requestedFlipY, true);
});

test('M1054 uploader pixel-data real-GL upload through texture-manager lands with transformed bytes (no double premultiply)', () => {
  const gl = createStateTrackingGL();
  const prior = setHostileHostState(gl, 1);
  const tm = createTextureManager({ gl });
  const data = new Uint8Array([200, 100, 50, 128, 40, 60, 80, 64]); // 2x1
  const uploader = createImageResourceUploader({
    textureManager: tm,
    doc: makeFakeDoc({ 'px.png': { data, width: 2, height: 1, premultiplyAlpha: true } }),
  });

  uploader.upload('px.png');
  const entry = uploader.getEntry('px.png');
  const handle = tm.getTextureHandle(entry.texId);
  assertUploadUnpackPinned(handle, 'pixel-data premultiply real GL upload');
  assert.deepEqual(Array.from(handle.backing), [100, 50, 25, 128, 10, 15, 20, 64], 'GPU backing received premultiplied-once texels with UNPACK pin off');
  assert.equal(entry.premultiplyAlpha, true);
  assert.equal(entry.flipY, false);
  assertHostStateRestored(gl, prior, 'pixel-data premultiply real GL upload');
});

test('M1054 uploader native-source premultiply/flipY hint is recorded but never applied at upload', () => {
  const manager = makeFakeManager();
  const image = { native: 'icon', width: 3, height: 3 };
  const doc = makeFakeDoc({
    'icon.png': { image, width: 3, height: 3, src: 'icon.png', premultiply: true, flipY: true },
  });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const resource = uploader.upload('icon.png');

  assert.equal(manager.created.length, 1);
  assert.equal(manager.created[0].opts.premultiplyAlpha, false, 'native source never forwards premultiply true');
  assert.equal(manager.created[0].opts.flipY, false, 'native source never forwards flipY true');
  assert.equal(manager.created[0].opts.source, image, 'source handle passed through untouched');
  assert.equal(resource.premultiplyAlpha, false, 'published applied state stays false under the manager pin');
  assert.equal(resource.flipY, false);
  assert.equal(resource.requestedPremultiplyAlpha, true, 'requested hint is echoed');
  assert.equal(resource.requestedFlipY, true);
});

test('M1054 uploader dedupes identical re-uploads but a premultiply hint flip re-creates the texture', () => {
  const manager = makeFakeManager();
  const entry = { image: { native: 'a', width: 2, height: 2 }, width: 2, height: 2, src: 'a.png' };
  const doc = makeFakeDoc({ 'a.png': entry });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const first = uploader.upload('a.png');
  const second = uploader.upload('a.png');
  assert.equal(second, first, 'identical re-upload dedupes to the same frozen resource');
  assert.equal(manager.created.length, 1, 'no redundant create on dedupe hit');
  assert.equal(uploader.getStats().dedupeHits, 1);

  entry.premultiplyAlpha = true;
  const third = uploader.upload('a.png');
  assert.notEqual(third, first, 'hint flip publishes a fresh resource snapshot');
  assert.equal(manager.created.length, 2, 'hint flip re-creates the texture (no stale dedupe)');
  assert.equal(manager.released.length, 1, 'previous texture released on recreate');
  assert.equal(third.requestedPremultiplyAlpha, true);
  assert.equal(uploader.getEntry('a.png').requestedPremultiplyAlpha, true);
  assert.equal(third.premultiplyAlpha, false, 'still a native source: applied stays false');
});

test('M1054 uploader in-place pixel update carries transformed bytes and honors hint identity', () => {
  const manager = makeFakeManager();
  const data = new Uint8Array([100, 100, 100, 128]);
  const entry = { data, width: 1, height: 1, src: 'px.png', premultiplyAlpha: true };
  const doc = makeFakeDoc({ 'px.png': entry });
  const uploader = createImageResourceUploader({ textureManager: manager, doc });

  const first = uploader.upload('px.png');
  assert.equal(manager.created.length, 1);
  assert.deepEqual(Array.from(manager.created[0].opts.data), [50, 50, 50, 128], 'premultiplied once at create');
  assert.equal(manager.created[0].opts.premultiplyAlpha, false, 'GL flag false at create');

  // Same entry object, same dims, new bytes (version bump so fingerprint differs) -> in-place update.
  entry.data = new Uint8Array([200, 0, 0, 128]);
  entry.version = 2;
  const second = uploader.upload('px.png');
  assert.equal(manager.created.length, 1, 'pixel update stays in place (no recreate)');
  assert.equal(manager.updates.length, 1);
  assert.deepEqual(Array.from(manager.updates[0].opts.data), [100, 0, 0, 128], 'in-place bytes premultiplied exactly once');
  assert.deepEqual(Array.from(entry.data), [200, 0, 0, 128], 'caller buffer still untouched');
  assert.equal(second.page, first.page, 'page identity preserved across in-place update');
  assert.equal(second.premultiplyAlpha, true, 'applied premultiply stays true on resource');

  // Hint flip with identical dims/bytes must re-create, never update in place.
  entry.premultiplyAlpha = false;
  const third = uploader.upload('px.png');
  assert.equal(manager.created.length, 2, 'premultiply hint flip re-creates texture');
  assert.equal(manager.updates.length, 1, 'hint flip does not use updateSubTexture');
  assert.equal(third.premultiplyAlpha, false);
});

test('M1054 registry native load pins unpack during upload and restores host GL state (unit 0 and active unit) afterwards', async () => {
  for (const activeUnitIndex of [0, 3]) {
    const gl = createStateTrackingGL();
    const prior = setHostileHostState(gl, activeUnitIndex);
    const tm = createTextureManager({ gl });
    const registry = createImageRegistry({
      textureManager: tm,
      decodeImageBytes: async () => ({ image: { width: 4, height: 2 }, width: 4, height: 2 }),
    });
    registry.registerResource('hero', { mime: 'image/png', bytes: new Uint8Array([1]) });

    const texId = await registry.load('hero');

    const handle = tm.getTextureHandle(texId);
    assertUploadUnpackPinned(handle, `registry native source (unit ${activeUnitIndex})`);
    assert.equal(handle.params[GL.TEXTURE_MIN_FILTER], GL.LINEAR);
    assert.equal(handle.params[GL.TEXTURE_MAG_FILTER], GL.LINEAR);
    assert.equal(handle.params[GL.TEXTURE_WRAP_S], GL.CLAMP_TO_EDGE);
    assert.equal(handle.params[GL.TEXTURE_WRAP_T], GL.CLAMP_TO_EDGE);
    assertHostStateRestored(gl, prior, `registry.load (active unit ${activeUnitIndex})`);
  }
});

test('M1054 registry restores host GL state after pixel-data load and when createTexture fails', async () => {
  const gl = createStateTrackingGL();
  const prior = setHostileHostState(gl, 3);
  const tm = createTextureManager({ gl });
  const okRegistry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async () => ({ data: new Uint8Array(2 * 2 * 4).fill(120), width: 2, height: 2 }),
  });
  okRegistry.registerResource('px', { mime: 'image/raw', bytes: new Uint8Array([1]) });
  const texId = await okRegistry.load('px');
  const handle = tm.getTextureHandle(texId);
  assertUploadUnpackPinned(handle, 'registry pixel-data create');
  assertHostStateRestored(gl, prior, 'registry pixel-data create');

  // Failing create path (manager throws): prior host state must still be restored.
  const failingTm = createTextureManager({ gl });
  const origCreate = failingTm.createTexture;
  failingTm.createTexture = function wrappedCreate(opts) {
    gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    return origCreate.call(this, opts);
  };
  const origSub = gl.texSubImage2D;
  gl.texSubImage2D = function throwingSubImage() {
    throw new Error('registry simulated upload failure');
  };
  const badRegistry = createImageRegistry({
    textureManager: failingTm,
    decodeImageBytes: async () => ({ data: new Uint8Array(4 * 4 * 4).fill(10), width: 4, height: 4 }),
  });
  badRegistry.registerResource('bad', { mime: 'image/raw', bytes: new Uint8Array([1]) });
  await assert.rejects(badRegistry.load('bad'), /registry simulated upload failure/);
  gl.texSubImage2D = origSub;
  assertHostStateRestored(gl, prior, 'registry failed create (exception path)');
  assert.equal(badRegistry.getState('bad'), 'error');
});

test('M1054 registry manager-helper fallback (custom manager without gl) saves/restores around createTexture', async () => {
  const token = { token: true };
  const calls = [];
  const registry = createImageRegistry({
    textureManager: {
      createTexture() {
        calls.push('create');
        return 5;
      },
      release() {},
      saveUploadContextForDraw() {
        calls.push('save');
        return token;
      },
      restoreUploadContextForDraw(t) {
        calls.push(['restore', t]);
      },
    },
    decodeImageBytes: async () => ({ image: { width: 2, height: 2 }, width: 2, height: 2 }),
  });
  registry.registerResource('m', { mime: 'image/png', bytes: new Uint8Array([1]) });
  await registry.load('m');
  assert.deepEqual(calls, ['save', 'create', ['restore', token]]);
});

test('M1054 registry-level filter/wrap defaults are forwarded when the entry carries none', async () => {
  const gl = createStateTrackingGL();
  const prior = setHostileHostState(gl, 2);
  const tm = createTextureManager({ gl });
  const registry = createImageRegistry({
    textureManager: tm,
    filter: 'nearest',
    wrap: 'repeat',
    decodeImageBytes: async () => ({ image: { width: 2, height: 2 }, width: 2, height: 2 }),
  });
  registry.registerResource('pix', { mime: 'image/png', bytes: new Uint8Array([1]) });

  const texId = await registry.load('pix');

  const info = tm.getTextureInfo(texId);
  assert.equal(info.filter, 'nearest', 'registry filter default reaches the manager');
  assert.equal(info.wrap, 'repeat', 'registry wrap default reaches the manager');
  const handle = tm.getTextureHandle(texId);
  assert.equal(handle.params[GL.TEXTURE_MIN_FILTER], GL.NEAREST);
  assert.equal(handle.params[GL.TEXTURE_WRAP_S], GL.REPEAT);
  assertHostStateRestored(gl, prior, 'registry nearest/repeat load');
});

test('M1054 registry pixel-data load transforms in-process once (opt-out) with GL flags false; native hint never applies', async () => {
  const created = [];
  const fakeManager = {
    createTexture(opts) {
      created.push(opts);
      return created.length;
    },
    release() {},
  };
  const data = new Uint8Array([200, 100, 50, 128, 40, 60, 80, 64]); // 2x1
  const registry = createImageRegistry({
    textureManager: fakeManager,
    premultiplyAlpha: true,
    flipY: true,
    decodeImageBytes: async () => ({ data, width: 2, height: 1 }),
  });
  registry.registerResource('px', { mime: 'image/png', bytes: new Uint8Array([1]) });

  await registry.load('px');

  assert.equal(created.length, 1);
  assert.equal(created[0].premultiplyAlpha, false, 'GL premultiplyAlpha stays false (transform already applied in-process)');
  assert.equal(created[0].flipY, false, 'GL flipY stays false (rows already reversed in-process)');
  assert.deepEqual(Array.from(created[0].data), [100, 50, 25, 128, 10, 15, 20, 64], 'rgb premultiplied and rows flipped exactly once in-process');
  assert.deepEqual(Array.from(data), [200, 100, 50, 128, 40, 60, 80, 64], 'decoder buffer untouched');

  // Native source with a true hint: recorded request, applied false at upload.
  const sourceCreated = [];
  const sourceManager = {
    createTexture(opts) {
      sourceCreated.push(opts);
      return sourceCreated.length;
    },
    release() {},
  };
  const native = { width: 2, height: 2 };
  const registry2 = createImageRegistry({
    textureManager: sourceManager,
    decodeImageBytes: async () => ({ image: native, width: 2, height: 2, premultiplyAlpha: true, flipY: true }),
  });
  registry2.registerResource('icon', { mime: 'image/png', bytes: new Uint8Array([1]) });
  await registry2.load('icon');
  assert.equal(sourceCreated[0].premultiplyAlpha, false, 'native decode hint never forwards premultiply true');
  assert.equal(sourceCreated[0].flipY, false, 'native decode hint never forwards flipY true');
  assert.equal(sourceCreated[0].source, native);
});

test('M1054 registry dedupes concurrent/duplicate loads to one decode and one upload', async () => {
  const gl = createStateTrackingGL();
  const prior = setHostileHostState(gl, 3);
  const tm = createTextureManager({ gl });
  let decodeCalls = 0;
  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async () => {
      decodeCalls += 1;
      return { image: { width: 2, height: 2 }, width: 2, height: 2 };
    },
  });
  registry.registerResource('card', { mime: 'image/png', bytes: new Uint8Array([1]) });

  const [t1, t2] = await Promise.all([registry.load('card'), registry.load('card')]);
  const t3 = await registry.load('card');

  assert.equal(t1, t2);
  assert.equal(t3, t1, 'settled load reuses the cached texture (no re-decode)');
  assert.equal(decodeCalls, 1, 'exactly one decode for deduped loads');
  assert.equal(gl.callsTo('texSubImage2D').length, 1, 'exactly one GL upload for deduped loads');
  assert.equal(tm.getStats().textures, 1);
  assertHostStateRestored(gl, prior, 'registry deduped loads');
});

test('M1054 registry re-register replaces the entry and releases the old GL texture exactly once; dispose/release frees it', async () => {
  const gl = createStateTrackingGL();
  const prior = setHostileHostState(gl, 3);
  const tm = createTextureManager({ gl });
  const registry = createImageRegistry({
    textureManager: tm,
    decodeImageBytes: async () => ({ image: { width: 2, height: 2 }, width: 2, height: 2 }),
  });
  registry.registerResource('card', { mime: 'image/png', bytes: new Uint8Array([1]) });
  const first = await registry.load('card');
  assert.equal(gl.callsTo('deleteTexture').length, 0);

  registry.registerResource('card', { mime: 'image/png', bytes: new Uint8Array([2]) });
  assert.equal(gl.callsTo('deleteTexture').length, 1, 'replaced texture deleted exactly once');
  assert.equal(tm.has(first), false, 'old texId no longer live after replacement');
  assert.equal(registry.get('card'), null, 'new entry starts unloaded');

  const second = await registry.load('card');
  assert.notEqual(second, first);
  assert.equal(tm.getStats().textures, 1, 'only the replacement texture is live');
  assertHostStateRestored(gl, prior, 'registry re-register and reload');

  assert.equal(registry.release('card'), true, 'release removes entry');
  assert.equal(tm.has(second), false, 'release deletes the GL texture');
  assert.equal(tm.getStats().textures, 0, 'no GL textures leaked after release');
  assertHostStateRestored(gl, prior, 'after registry.release');
});

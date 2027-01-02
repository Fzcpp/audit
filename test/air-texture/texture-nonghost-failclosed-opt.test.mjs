// ADR-037 M1148: texture non-ghost fail-closed opt verification.
// Verifies atlas-texture-uploader.mjs and image-registry.mjs cut silent fallback
// rect caches, queue-failure fallback caches, swallow catches and implicit decode
// retries, using typed errors with code/cause and deterministic cleanup.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  createGlyphAtlasUploader,
  createAtlasTextureUploader,
} from '../../src/air-texture/atlas-texture-uploader.mjs';
import { createImageRegistry } from '../../src/air-texture/image-registry.mjs';

const BASE_SHA = '9e1954575bb3ee67a2e12cdb690132455c01de2e';
const UPLOADER_SRC_URL = new URL('../../src/air-texture/atlas-texture-uploader.mjs', import.meta.url);
const REGISTRY_SRC_URL = new URL('../../src/air-texture/image-registry.mjs', import.meta.url);

const GLC = Object.freeze({
  TEXTURE_2D: 0x0de1,
  ACTIVE_TEXTURE: 0x84e0,
  TEXTURE_BINDING_2D: 0x8069,
  TEXTURE0: 0x84c0,
  UNPACK_ALIGNMENT: 0x0cf5,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_SKIP_ROWS: 0x0cf6,
  UNPACK_ROW_LENGTH: 0x0cf2,
});

function createGL() {
  let activeUnit = 0;
  const pixelStore = new Map([
    [GLC.UNPACK_ALIGNMENT, 4],
    [GLC.UNPACK_FLIP_Y_WEBGL, true],
    [GLC.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true],
    [GLC.UNPACK_SKIP_PIXELS, 0],
    [GLC.UNPACK_SKIP_ROWS, 0],
    [GLC.UNPACK_ROW_LENGTH, 0],
  ]);
  const boundByUnit = new Map([[0, { hostTex: 1 }], [3, { hostTex: 4 }]]);
  const textures = [];
  let failSubImage = false;
  let subCalls = 0;
  return {
    ...GLC,
    pixelStore,
    boundByUnit,
    textures,
    get activeUnitIndex() { return activeUnit; },
    set failNext(v) { failSubImage = v; },
    get subCalls() { return subCalls; },
    getParameter(pname) {
      if (pname === GLC.ACTIVE_TEXTURE) return GLC.TEXTURE0 + activeUnit;
      if (pname === GLC.TEXTURE_BINDING_2D) return boundByUnit.get(activeUnit) || null;
      return pixelStore.get(pname) ?? null;
    },
    activeTexture(unit) { activeUnit = unit - GLC.TEXTURE0; },
    bindTexture(_target, handle) { boundByUnit.set(activeUnit, handle); },
    pixelStorei(pname, value) { pixelStore.set(pname, value); },
    createTexture() { const h = { backing: null, deleted: false }; textures.push(h); return h; },
    deleteTexture(h) { h.deleted = true; },
    bindBuffer() {},
    texStorage2D() {},
    texParameteri() {},
    texImage2D() {},
    texSubImage2D(_target, _level, _x, _y, w, h, _format, _type, data) {
      subCalls += 1;
      if (failSubImage) return false;
      const bound = boundByUnit.get(activeUnit);
      if (bound) bound.lastUpload = { w, h, bytes: data.byteLength };
      return true;
    },
    drawArrays() {},
  };
}

function assertUploaderSourceClean(src) {
  assert.ok(!src.includes('\r'), 'uploader source is LF only');
  assert.ok(!/(?:from|import)\s*[\x27"]node:/.test(src), 'uploader source has no node: imports');
  assert.ok(!/TextEncoder|TextDecoder/.test(src), 'uploader source has no TextEncoder/TextDecoder');
  assert.ok(!src.includes('fallbackRectsByPage'), 'fallbackRectsByPage cache fully removed');
  assert.ok(!src.includes('rememberUnsentRects'), 'rememberUnsentRects retry bookkeeping removed');
  assert.ok(!src.includes('flushFallbackRects'), 'flushFallbackRects entry point removed');
  assert.ok(!src.includes('best-effort'), 'no best-effort swallow markers remain');
  const catchRe = /catch\s*\([^)]*\)\s*\{/g;
  let m;
  let count = 0;
  while ((m = catchRe.exec(src)) !== null) {
    count += 1;
    const bodyStart = m.index + m[0].length;
    let depth = 1;
    let i = bodyStart;
    while (i < src.length && depth > 0) {
      if (src[i] === '{') depth += 1;
      else if (src[i] === '}') depth -= 1;
      i += 1;
    }
    const body = src.slice(bodyStart, i - 1);
    assert.ok(
      body.includes('throw ') || body.includes('firstError = err') || body.includes('pendingError = err') || body.includes('teardownError = err'),
      `every catch in uploader must rethrow or defer to typed cleanup throw, got: ${body.slice(0, 80)}`,
    );
  }
  assert.ok(count >= 10, 'scanned catch blocks present');
}

function assertRegistrySourceClean(src) {
  assert.ok(!src.includes('\r'), 'registry source is LF only');
  assert.ok(!/\bnode:/.test(src), 'registry source has no node: imports');
  assert.ok(!/TextEncoder|TextDecoder/.test(src), 'registry source has no TextEncoder/TextDecoder');
  assert.ok(!src.includes('releaseTextureBestEffort'), 'best-effort texture release helper removed');
  assert.ok(!src.includes('releaseTexturePropagating'), 'old dual release helper removed');
  assert.ok(src.includes('class ImageRegistryError extends Error'), 'typed ImageRegistryError class defined');
  assert.ok(src.includes("'ERR_AIR_TEXTURE_UNREGISTERED'"), 'unregistered resource typed code present');
}

test('M1148 ADR-037 source invariants hold at BASE_SHA ' + BASE_SHA, () => {
  assert.equal(BASE_SHA.length, 40);
  const uploaderSrc = readFileSync(UPLOADER_SRC_URL, 'utf8');
  const registrySrc = readFileSync(REGISTRY_SRC_URL, 'utf8');
  assertUploaderSourceClean(uploaderSrc);
  assertRegistrySourceClean(registrySrc);

  assert.equal(typeof createGlyphAtlasUploader, 'function');
  assert.equal(createGlyphAtlasUploader.length, 0);
  assert.equal(createAtlasTextureUploader, createGlyphAtlasUploader);
  assert.equal(createImageRegistry.length, 0);
});

test('M1148 mutation negative: source guard rejects reintroduced fallback rect cache and swallow catch', () => {
  const uploaderSrc = readFileSync(UPLOADER_SRC_URL, 'utf8');
  const registrySrc = readFileSync(REGISTRY_SRC_URL, 'utf8');

  const mutatedFallback = uploaderSrc.replace(
    'const localDirtyRectsByPage = new Map();',
    'const localDirtyRectsByPage = new Map(); const fallbackRectsByPage = new Map();',
  );
  assert.notEqual(mutatedFallback, uploaderSrc);
  assert.throws(() => assertUploaderSourceClean(mutatedFallback), /fallbackRectsByPage cache fully removed/);

  const mutatedSwallow = uploaderSrc.replace(
    'throw toUploaderError(err, \'ERR_AIR_ATLAS_QUEUE_FAILED\', \'atlas-texture-uploader: queueAtlasUpdate failed\');',
    'return;',
  );
  assert.notEqual(mutatedSwallow, uploaderSrc);
  assert.throws(() => assertUploaderSourceClean(mutatedSwallow), /every catch in uploader must rethrow/);

  const mutatedBestEffort = registrySrc.replace('function releaseTextureStrict(texId) {', 'function releaseTextureBestEffort(texId) {');
  assert.throws(() => assertRegistrySourceClean(mutatedBestEffort), /best-effort texture release helper removed/);
});

test('M1148 atlas uploader fails closed on queue false-return with zero fallback updateSubTexture and zero retry', () => {
  const gl = createGL();
  let queueResult = true;
  const uploads = [];
  const manager = {
    createTexture(opts) { return { id: 7, w: opts.width, h: opts.height }; },
    updateSubTexture(texId, u) { uploads.push({ texId, x: u.x, y: u.y }); return 1; },
    queueAtlasUpdate() { return queueResult; },
    flushAtlasUploads() { return { uploaded: 0, bytes: 0 }; },
    hasPendingAtlasUploads() { return false; },
    release() {},
    getTextureHandle() { return { id: 7 }; },
    bindTexture() { return true; },
  };
  const page = { width: 16, height: 16, format: 'r8', pageIndex: 0, data: new Uint8Array(256).fill(3) };
  const up = createGlyphAtlasUploader({ page, textureManager: manager, gl });
  up.flush();

  queueResult = false;
  page.data.fill(99, 5, 200);
  assert.throws(
    () => up.markDirty(0, { x: 1, y: 1, w: 2, h: 2 }),
    (err) => err && err.name === 'AtlasTextureUploaderError' && err.code === 'ERR_AIR_ATLAS_QUEUE_FAILED',
  );
  assert.equal(up.flush().textureUploads, 0, 'no fallback rect upload happened on later flush');
  assert.deepEqual(uploads, [], 'updateSubTexture never substituted as fallback path after queue failure');
  assert.equal(up.getStats().pendingDirtyPages, 0, 'no pending local fallback cache accumulated');
  up.destroyAll();
});

test('M1148 atlas uploader texSubImage2D false return throws typed error and restores GL state deterministically', () => {
  const gl = createGL();
  gl.activeTexture(GLC.TEXTURE0 + 3);
  const page = { width: 16, height: 16, format: 'r8', pageIndex: 0, data: new Uint8Array(256).fill(10) };
  const up = createGlyphAtlasUploader({ page, gl });
  up.flush();

  up.invalidate(0);
  gl.failNext = true;
  assert.throws(
    () => up.flush(),
    (err) => err && err.name === 'AtlasTextureUploaderError' && err.code === 'ERR_AIR_ATLAS_UPLOAD_FAILED',
  );
  gl.failNext = false;

  assert.equal(gl.activeUnitIndex, 3, 'caller active unit restored in finally');
  assert.equal(gl.getParameter(GLC.ACTIVE_TEXTURE), GLC.TEXTURE0 + 3);
  assert.equal(gl.pixelStore.get(GLC.UNPACK_ALIGNMENT), 4, 'UNPACK_ALIGNMENT restored');
  assert.equal(gl.pixelStore.get(GLC.UNPACK_FLIP_Y_WEBGL), true, 'UNPACK_FLIP_Y_WEBGL restored');
  const subsAfterFail = gl.subCalls;
  assert.equal(up.flush().textureUploads, 1, 'explicit full-page flag retries full page, not fallback rects');
  assert.ok(gl.subCalls >= subsAfterFail, 'subsequent flush ran cleanly');
  up.destroyAll();
});

test('M1148 image-registry load/acquire fail closed with typed errors, sticky failure and no decode retry', async () => {
  let decodeCalls = 0;
  const released = [];
  const registry = createImageRegistry({
    textureManager: {
      createTexture() { return { tex: 1 }; },
      release(id) { released.push(id); },
    },
    decodeImageBytes: async () => {
      decodeCalls += 1;
      const err = new Error('corrupt image payload');
      err.code = 'ERR_CORRUPT_IMAGE';
      throw err;
    },
  });

  await assert.rejects(
    registry.load('never-registered'),
    (err) => err && err.name === 'ImageRegistryError' && err.code === 'ERR_AIR_TEXTURE_UNREGISTERED',
  );
  await assert.rejects(
    registry.acquire('never-registered'),
    (err) => err && err.name === 'ImageRegistryError' && err.code === 'ERR_AIR_TEXTURE_UNREGISTERED',
  );

  registry.registerResource('bad', { mime: 'image/png', bytes: new Uint8Array([1, 2]) });
  await assert.rejects(registry.load('bad'), /corrupt image payload/);
  await assert.rejects(registry.load('bad'), /corrupt image payload/);
  await assert.rejects(registry.acquire('bad'), /corrupt image payload/);
  assert.equal(decodeCalls, 1, 'neither load nor acquire silently retries a failed decode');
  assert.equal(registry.getState('bad'), 'error');
  assert.equal(registry.get('bad'), null, 'no fake default texture handle published on failure');
});

test('M1148 image-registry releaseAll cleans every texture even when one release throws, then throws typed error', async () => {
  const attempts = [];
  let throwFor = 'tex-a';
  const registry = createImageRegistry({
    textureManager: {
      createTexture(opts) { return opts.width === 1 ? 'tex-a' : 'tex-b'; },
      release(id) {
        attempts.push(id);
        if (id === throwFor) throw new Error('host release failed for ' + id);
      },
    },
  });

  registry.registerResource('a', { source: {}, width: 1, height: 1 });
  registry.registerResource('b', { source: {}, width: 2, height: 1 });
  await registry.load('a');
  await registry.load('b');

  assert.throws(
    () => registry.releaseAll(),
    (err) => err && err.name === 'ImageRegistryError' && err.code === 'ERR_AIR_TEXTURE_RELEASE_FAILED'
      && err.cause && /host release failed for tex-a/.test(err.cause.message),
  );
  assert.deepEqual(attempts.sort(), ['tex-a', 'tex-b'], 'cleanup attempted on every owned texture before throwing');
  assert.equal(registry.has('a'), false);
  assert.equal(registry.has('b'), false);
  assert.equal(registry.getStats().resources, 0);

  throwFor = 'tex-b';
  registry.registerResource('b2', { source: {}, width: 2, height: 1 });
  await registry.load('b2');
  assert.throws(
    () => registry.release('b2'),
    (err) => err && err.name === 'ImageRegistryError' && err.code === 'ERR_AIR_TEXTURE_RELEASE_FAILED',
  );
});

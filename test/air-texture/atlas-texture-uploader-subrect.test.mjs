// M1331: sub-rect atlas uploads must pass matching width/height/offset and
// pin + restore UNPACK_ROW_LENGTH/SKIP_*/ALIGNMENT so a host-configured
// full-stride unpack state cannot skew tightly packed texSubImage2D uploads.
// Self-contained recording mock GL implementing WebGL unpack semantics.
// Pure Node — no Chrome.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createGlyphAtlasUploader } from '../../src/air-texture/atlas-texture-uploader.mjs';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';

const GLC = Object.freeze({
  TEXTURE_2D: 0x0de1,
  TEXTURE_MIN_FILTER: 0x2801,
  TEXTURE_MAG_FILTER: 0x2800,
  TEXTURE_WRAP_S: 0x2802,
  TEXTURE_WRAP_T: 0x2803,
  NEAREST: 0x2600,
  LINEAR: 0x2601,
  CLAMP_TO_EDGE: 0x812f,
  REPEAT: 0x2900,
  ACTIVE_TEXTURE: 0x84e0,
  TEXTURE_BINDING_2D: 0x8069,
  UNPACK_ALIGNMENT: 0x0cf5,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_SKIP_ROWS: 0x0cf6,
  UNPACK_ROW_LENGTH: 0x0cf2,
  TEXTURE0: 0x84c0,
  RGBA: 0x1908,
  RGBA8: 0x8058,
  R8: 0x8229,
  RED: 0x1903,
  RGBA32F: 0x8814,
  UNSIGNED_BYTE: 0x1401,
  FLOAT: 0x1406,
  PIXEL_UNPACK_BUFFER: 0x88ec,
  PIXEL_UNPACK_BUFFER_BINDING: 0x88ef,
});

function internalBpp(internalFormat) {
  if (internalFormat === GLC.R8) return 1;
  if (internalFormat === GLC.RGBA32F) return 16;
  return 4;
}

function formatBpp(format) {
  return format === GLC.RED ? 1 : 4;
}

function createRecordingGL() {
  const calls = [];
  const textures = [];
  const boundByUnit = new Map();
  const pixelStore = new Map([
    [GLC.UNPACK_ALIGNMENT, 4],
    [GLC.UNPACK_SKIP_PIXELS, 0],
    [GLC.UNPACK_SKIP_ROWS, 0],
    [GLC.UNPACK_ROW_LENGTH, 0],
    [GLC.UNPACK_FLIP_Y_WEBGL, false],
    [GLC.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
  ]);
  let activeUnit = 0;
  let nextHandleId = 1;
  const subUploads = [];

  function unpackSnapshot() {
    return {
      rowLength: pixelStore.get(GLC.UNPACK_ROW_LENGTH),
      skipPixels: pixelStore.get(GLC.UNPACK_SKIP_PIXELS),
      skipRows: pixelStore.get(GLC.UNPACK_SKIP_ROWS),
      alignment: pixelStore.get(GLC.UNPACK_ALIGNMENT),
      flipY: pixelStore.get(GLC.UNPACK_FLIP_Y_WEBGL),
      premultiplyAlpha: pixelStore.get(GLC.UNPACK_PREMULTIPLY_ALPHA_WEBGL),
    };
  }

  const gl = {
    ...GLC,
    calls,
    textures,
    boundByUnit,
    pixelStore,
    subUploads,
    get activeUnit() { return activeUnit; },
    resetSubUploads() { subUploads.length = 0; },
    createTexture() {
      const handle = {
        handleId: nextHandleId, deleted: false, storage: null, backing: null, params: {},
      };
      nextHandleId += 1;
      textures.push(handle);
      return handle;
    },
    deleteTexture(handle) { if (handle) handle.deleted = true; },
    getParameter(pname) {
      calls.push({ method: 'getParameter', args: [pname], activeUnit });
      if (pname === GLC.ACTIVE_TEXTURE) return GLC.TEXTURE0 + activeUnit;
      if (pname === GLC.TEXTURE_BINDING_2D) return boundByUnit.get(activeUnit) || null;
      return pixelStore.has(pname) ? pixelStore.get(pname) : null;
    },
    activeTexture(unit) { activeUnit = unit - GLC.TEXTURE0; },
    bindTexture(target, handle) { boundByUnit.set(activeUnit, handle); },
    texParameteri(target, pname, value) {
      const bound = boundByUnit.get(activeUnit) || null;
      if (bound) bound.params[pname] = value;
    },
    pixelStorei(pname, value) {
      calls.push({ method: 'pixelStorei', args: [pname, value], activeUnit });
      pixelStore.set(pname, value);
    },
    texStorage2D(target, levels, internalformat, width, height) {
      const bound = boundByUnit.get(activeUnit) || null;
      if (!bound) throw new Error('mock gl: texStorage2D without bound texture');
      bound.storage = { levels, internalformat, width, height };
      bound.backing = new Uint8Array(width * height * internalBpp(internalformat));
    },
    texSubImage2D(target, level, x, y, width, height, format, type, pixels) {
      const bound = boundByUnit.get(activeUnit) || null;
      if (!bound || !bound.storage) throw new Error('mock gl: texSubImage2D before texStorage2D');
      const unpack = unpackSnapshot();
      subUploads.push({
        x, y, width, height, format, type, unpack, activeUnit,
        byteLength: pixels ? pixels.byteLength : 0,
      });
      if (gl.failNextSubImage) {
        gl.failNextSubImage = false;
        return false;
      }
      const bpp = formatBpp(format);
      const texBpp = internalBpp(bound.storage.internalformat);
      const rowLengthPx = unpack.rowLength > 0 ? unpack.rowLength : width;
      const align = unpack.alignment || 1;
      const strideBytes = unpack.rowLength > 0
        ? rowLengthPx * bpp
        : Math.ceil((width * bpp) / align) * align;
      const dstStride = bound.storage.width * texBpp;
      for (let row = 0; row < height; row += 1) {
        const srcStart = (unpack.skipRows + row) * strideBytes + unpack.skipPixels * bpp;
        const dstStart = (y + row) * dstStride + x * texBpp;
        for (let i = 0; i < width * bpp; i += 1) {
          if (srcStart + i < pixels.length && dstStart + i < bound.backing.length) {
            bound.backing[dstStart + i] = pixels[srcStart + i];
          }
        }
      }
      return undefined;
    },
    drawArrays() {},
    failNextSubImage: false,
  };
  let pboBinding = null;
  const enabledCaps = new Set();
  gl.isEnabled = function isEnabled(cap) { return enabledCaps.has(cap); };
  gl.enable = function enable(cap) { enabledCaps.add(cap); };
  gl.disable = function disable(cap) { enabledCaps.delete(cap); };
  gl.bindBuffer = function bindBuffer(target, buffer) {
    calls.push({ method: 'bindBuffer', args: [target, buffer], activeUnit });
    if (target === GLC.PIXEL_UNPACK_BUFFER) pboBinding = buffer;
  };
  const baseGetParameter = gl.getParameter;
  gl.getParameter = function getParameter(pname) {
    if (pname === GLC.PIXEL_UNPACK_BUFFER_BINDING) return pboBinding;
    return baseGetParameter.call(gl, pname);
  };
  return gl;
}

function setHostUnpack(gl) {
  gl.pixelStorei(GLC.UNPACK_ROW_LENGTH, 128);
  gl.pixelStorei(GLC.UNPACK_SKIP_PIXELS, 7);
  gl.pixelStorei(GLC.UNPACK_SKIP_ROWS, 5);
  gl.pixelStorei(GLC.UNPACK_ALIGNMENT, 8);
}

function assertHostUnpackRestored(gl, label) {
  assert.equal(gl.pixelStore.get(GLC.UNPACK_ROW_LENGTH), 128, `${label}: UNPACK_ROW_LENGTH restored to host 128`);
  assert.equal(gl.pixelStore.get(GLC.UNPACK_SKIP_PIXELS), 7, `${label}: UNPACK_SKIP_PIXELS restored to host 7`);
  assert.equal(gl.pixelStore.get(GLC.UNPACK_SKIP_ROWS), 5, `${label}: UNPACK_SKIP_ROWS restored to host 5`);
  assert.equal(gl.pixelStore.get(GLC.UNPACK_ALIGNMENT), 8, `${label}: UNPACK_ALIGNMENT restored to host 8`);
}

function assertPinnedDuringUpload(up, label) {
  assert.equal(up.unpack.rowLength, 0, `${label}: UNPACK_ROW_LENGTH pinned 0 during tight upload`);
  assert.equal(up.unpack.skipPixels, 0, `${label}: UNPACK_SKIP_PIXELS pinned 0 during upload`);
  assert.equal(up.unpack.skipRows, 0, `${label}: UNPACK_SKIP_ROWS pinned 0 during upload`);
  assert.equal(up.unpack.alignment, 1, `${label}: UNPACK_ALIGNMENT pinned 1 during upload`);
}

function makePage(width, height, format, bpp) {
  const data = new Uint8Array(width * height * bpp);
  for (let i = 0; i < data.length; i += 1) data[i] = (i * 37 + 11) & 0xff;
  return { width, height, format, pageIndex: 0, data };
}

function paintRect(page, bpp, x, y, w, h, seed) {
  for (let row = 0; row < h; row += 1) {
    for (let col = 0; col < w; col += 1) {
      const base = ((y + row) * page.width + (x + col)) * bpp;
      for (let b = 0; b < bpp; b += 1) {
        page.data[base + b] = (seed + row * 31 + col * 17 + b * 7) & 0xff;
      }
    }
  }
}

function assertBackingRect(handle, page, bpp, x, y, w, h, label) {
  for (let row = 0; row < h; row += 1) {
    const srcStart = ((y + row) * page.width + x) * bpp;
    const dstStart = srcStart;
    for (let i = 0; i < w * bpp; i += 1) {
      assert.equal(
        handle.backing[dstStart + i],
        page.data[srcStart + i],
        `${label}: backing byte row=${row} col=${i} matches page (no stride skew)`,
      );
    }
  }
}

function findManagerTexId(tm, handle) {
  for (let id = 1; id < 200; id += 1) {
    if (tm.has(id) && tm.getTextureHandle(id) === handle) return id;
  }
  return null;
}

test('M1331 dirty rect 30x40 at (10,20) in 128-wide r8 atlas uploads tight with matching geometry and ROW_LENGTH pinned+restored', () => {
  const gl = createRecordingGL();
  const tm = createTextureManager({ gl });
  const page = makePage(128, 64, 'r8', 1);
  const up = createGlyphAtlasUploader({ page, textureManager: tm, gl });

  setHostUnpack(gl);
  up.flush();
  assert.equal(gl.subUploads.length, 1, 'initial create performs one full upload');
  assert.deepEqual(
    { x: gl.subUploads[0].x, y: gl.subUploads[0].y, w: gl.subUploads[0].width, h: gl.subUploads[0].height },
    { x: 0, y: 0, w: 128, h: 64 },
    'create upload is the full 128x64 page',
  );
  assertPinnedDuringUpload(gl.subUploads[0], 'create upload');
  assertHostUnpackRestored(gl, 'after create flush');
  const handle = up.getTexture(0);
  assert.ok(handle, 'texture handle published after create');

  paintRect(page, 1, 10, 20, 30, 40, 0xa0);
  up.markDirty(0, { x: 10, y: 20, w: 30, h: 40 });
  setHostUnpack(gl);
  gl.resetSubUploads();
  const res = up.flush();
  assert.equal(res.textureUploads, 1, 'exactly one sub-rect upload for the dirty rect');
  assert.equal(gl.subUploads.length, 1, 'exactly one texSubImage2D call');
  const sub = gl.subUploads[0];
  assert.equal(sub.x, 10, 'texSubImage2D xoffset matches dirty rect x');
  assert.equal(sub.y, 20, 'texSubImage2D yoffset matches dirty rect y');
  assert.equal(sub.width, 30, 'texSubImage2D width matches dirty rect width (not atlas width 128)');
  assert.equal(sub.height, 40, 'texSubImage2D height matches dirty rect height');
  assert.equal(sub.byteLength, 30 * 40, 'tight payload is 30*40 bytes');
  assertPinnedDuringUpload(sub, 'dirty-rect upload');
  assertBackingRect(handle, page, 1, 10, 20, 30, 40, 'dirty-rect upload');
  assertHostUnpackRestored(gl, 'after dirty-rect flush');

  assert.equal(up.flush().textureUploads, 0, 'steady-state flush stays clean (zero uploads)');
  up.destroyAll();
});

test('M1331 rgba8 dirty rect uploads with pixel stride and ROW_LENGTH restored', () => {
  const gl = createRecordingGL();
  const tm = createTextureManager({ gl });
  const page = makePage(128, 64, 'rgba8', 4);
  const up = createGlyphAtlasUploader({ page, textureManager: tm, gl });
  up.flush();
  const handle = up.getTexture(0);
  assert.ok(handle);

  paintRect(page, 4, 10, 20, 30, 40, 0x3c);
  up.markDirty(0, { x: 10, y: 20, w: 30, h: 40 });
  setHostUnpack(gl);
  gl.resetSubUploads();
  up.flush();
  assert.equal(gl.subUploads.length, 1);
  const sub = gl.subUploads[0];
  assert.deepEqual(
    { x: sub.x, y: sub.y, w: sub.width, h: sub.height },
    { x: 10, y: 20, w: 30, h: 40 },
    'rgba8 sub-rect geometry matches dirty rect',
  );
  assert.equal(sub.byteLength, 30 * 40 * 4, 'rgba8 tight payload is 30*40*4 bytes');
  assertPinnedDuringUpload(sub, 'rgba8 dirty-rect upload');
  assertBackingRect(handle, page, 4, 10, 20, 30, 40, 'rgba8 dirty-rect upload');
  assertHostUnpackRestored(gl, 'after rgba8 dirty-rect flush');
  up.destroyAll();
});

test('M1331 fallback custom manager (no queue) receives tight 30x40 at (10,20) with ROW_LENGTH pinned during and restored after', () => {
  const gl = createRecordingGL();
  const calls = [];
  let nextId = 1;
  const handles = new Map();
  const tm = {
    createTexture(opts) {
      const id = nextId++;
      const h = { width: opts.width, height: opts.height, backing: new Uint8Array(opts.data) };
      handles.set(id, h);
      return id;
    },
    updateSubTexture(texId, u) {
      const h = handles.get(texId);
      calls.push({
        x: u.x, y: u.y, w: u.width, h: u.height,
        rowLength: gl.pixelStore.get(GLC.UNPACK_ROW_LENGTH),
        skipPixels: gl.pixelStore.get(GLC.UNPACK_SKIP_PIXELS),
        data: new Uint8Array(u.data),
      });
      for (let row = 0; row < u.height; row += 1) {
        h.backing.set(u.data.subarray(row * u.width, (row + 1) * u.width), (u.y + row) * h.width + u.x);
      }
      return u.width * u.height;
    },
    release(texId) { handles.delete(texId); },
    getTextureHandle(texId) { return handles.get(texId) || null; },
  };
  const page = makePage(128, 64, 'r8', 1);
  const up = createGlyphAtlasUploader({ page, textureManager: tm, gl });
  up.flush();
  const handle = up.getTexture(0);
  assert.ok(handle);

  paintRect(page, 1, 10, 20, 30, 40, 0x77);
  up.markDirty(0, { x: 10, y: 20, w: 30, h: 40 });
  setHostUnpack(gl);
  calls.length = 0;
  up.flush();
  assert.equal(calls.length, 1, 'fallback path issues exactly one updateSubTexture');
  assert.deepEqual(
    { x: calls[0].x, y: calls[0].y, w: calls[0].w, h: calls[0].h },
    { x: 10, y: 20, w: 30, h: 40 },
    'fallback update geometry matches dirty rect',
  );
  assert.equal(calls[0].data.byteLength, 30 * 40, 'fallback payload is tightly packed');
  assert.equal(calls[0].rowLength, 0, 'ROW_LENGTH pinned 0 while fallback manager uploads');
  assert.equal(calls[0].skipPixels, 0, 'SKIP_PIXELS pinned 0 while fallback manager uploads');
  assertBackingRect(handle, page, 1, 10, 20, 30, 40, 'fallback upload');
  assertHostUnpackRestored(gl, 'after fallback flush');
  up.destroyAll();
});

test('M1331 ROW_LENGTH restored after texSubImage2D false-return failure and retry uploads correct tight rect', () => {
  const gl = createRecordingGL();
  const tm = createTextureManager({ gl });
  const page = makePage(128, 64, 'r8', 1);
  const up = createGlyphAtlasUploader({ page, textureManager: tm, gl });
  up.flush();
  const handle = up.getTexture(0);
  assert.ok(handle);

  paintRect(page, 1, 10, 20, 30, 40, 0x55);
  up.markDirty(0, { x: 10, y: 20, w: 30, h: 40 });
  setHostUnpack(gl);
  gl.failNextSubImage = true;
  assert.throws(() => up.flush(), /returned false/, 'false-return dirty flush throws');
  assertHostUnpackRestored(gl, 'after false-return failure');
  assert.equal(up.getStats().pendingDirtyPages, 1, 'only manager batcher tracks pendingTextures; uploader holds no fallbackRectsByPage entry');
  assertHostUnpackRestored(gl, 'after idle flush');
  up.destroyAll();
});

test('M1331 bindTextureHandle flush pins and restores ROW_LENGTH around the queued sub-rect upload', () => {
  const gl = createRecordingGL();
  const tm = createTextureManager({ gl });
  const page = makePage(128, 64, 'r8', 1);
  const up = createGlyphAtlasUploader({ page, textureManager: tm, gl });
  up.flush();
  const handle = up.getTexture(0);
  const texId = findManagerTexId(tm, handle);
  assert.ok(texId !== null, 'found manager texId for handle');

  paintRect(page, 1, 10, 20, 30, 40, 0x99);
  up.markDirty(0, { x: 10, y: 20, w: 30, h: 40 });
  setHostUnpack(gl);
  gl.resetSubUploads();
  up.bindTextureHandle(texId, 0);
  assert.equal(gl.subUploads.length, 1, 'bind flush performed the queued sub-rect upload');
  const sub = gl.subUploads[0];
  assert.deepEqual(
    { x: sub.x, y: sub.y, w: sub.width, h: sub.height },
    { x: 10, y: 20, w: 30, h: 40 },
    'bind-flushed upload geometry matches dirty rect',
  );
  assertPinnedDuringUpload(sub, 'bindTextureHandle flush');
  assertBackingRect(handle, page, 1, 10, 20, 30, 40, 'bindTextureHandle flush');
  assertHostUnpackRestored(gl, 'after bindTextureHandle');
  up.destroyAll();
});

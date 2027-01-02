// M984/M1260: atlas-texture-uploader dirty-rect dedupe/coalesce/staging behavior.
// Self-contained behavioral checks (no child_process / git baseline subprocess):
// concrete call counts, rect heads, tight pixel bytes, GL unpack-state hygiene,
// full-page escalation, and ADR-037 fail-closed error codes with no retry.
// Pure Node — no Chrome.

import test from 'node:test';
import assert from 'node:assert/strict';

import * as optimizedModule from '../../src/air-texture/atlas-texture-uploader.mjs';
import { createGlyphAtlasUploader } from '../../src/air-texture/atlas-texture-uploader.mjs';
import { createGlyphAtlas } from '../../src/air-font/glyph-atlas.mjs';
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
  UNSIGNED_BYTE: 0x1401,
  PIXEL_UNPACK_BUFFER: 0x88ec,
  PIXEL_UNPACK_BUFFER_BINDING: 0x88ef,
});

function channelsOf(format) {
  return format === GLC.RED ? 1 : 4;
}

function formatEnums(format) {
  return format === 'rgba8'
    ? { internalformat: GLC.RGBA8, format: GLC.RGBA, bpp: 4 }
    : { internalformat: GLC.R8, format: GLC.RED, bpp: 1 };
}

function createRecordingGL() {
  const pixelStore = new Map([
    [GLC.UNPACK_ALIGNMENT, 4],
    [GLC.UNPACK_SKIP_PIXELS, 0],
    [GLC.UNPACK_SKIP_ROWS, 0],
    [GLC.UNPACK_ROW_LENGTH, 0],
    [GLC.UNPACK_FLIP_Y_WEBGL, false],
    [GLC.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
  ]);
  const boundByUnit = new Map();
  const handles = new Map();
  let activeUnit = GLC.TEXTURE0;
  let nextId = 1;
  const uploads = [];
  let failSubImageOnce = false;
  let failSubImageAlways = false;
  let nullHandleOnce = false;

  const currentBound = () => boundByUnit.get(activeUnit) || null;

  function blit(b, x, y, width, height, format, pixels) {
    if (!b || !b.backing || !pixels) return;
    const srcCh = channelsOf(format);
    const dstCh = b.channels;
    const align = pixelStore.get(GLC.UNPACK_ALIGNMENT) || 1;
    const rowLength = pixelStore.get(GLC.UNPACK_ROW_LENGTH) || 0;
    const skipPixels = pixelStore.get(GLC.UNPACK_SKIP_PIXELS) || 0;
    const skipRows = pixelStore.get(GLC.UNPACK_SKIP_ROWS) || 0;
    const flipY = pixelStore.get(GLC.UNPACK_FLIP_Y_WEBGL) === true;
    const effRowLength = rowLength > 0 ? rowLength : width;
    const strideBytes = Math.ceil((effRowLength * srcCh) / align) * align;
    const baseOffset = (skipRows * effRowLength + skipPixels) * srcCh;
    for (let row = 0; row < height; row += 1) {
      const srcRow = flipY ? height - 1 - row : row;
      for (let col = 0; col < width; col += 1) {
        const dstIdx = ((y + row) * b.width + (x + col)) * dstCh;
        const srcIdx = baseOffset + srcRow * strideBytes + col * srcCh;
        if (dstIdx < 0 || dstIdx + dstCh > b.backing.length || srcIdx < 0 || srcIdx + dstCh > pixels.length) continue;
        for (let c = 0; c < dstCh && c < srcCh; c += 1) b.backing[dstIdx + c] = pixels[srcIdx + c];
      }
    }
  }

  const gl = {
    ...GLC,
    uploads,
    pixelStore,
    resetUploads() { uploads.length = 0; },
    failNextSubImage() { failSubImageOnce = true; },
    failAllSubImages() { failSubImageAlways = true; },
    returnNullHandleNext() { nullHandleOnce = true; },
    createTexture() {
      if (nullHandleOnce) {
        nullHandleOnce = false;
        return null;
      }
      const handle = { id: nextId++, deleted: false, width: 0, height: 0, channels: 1, backing: null, allocated: false };
      handles.set(handle.id, handle);
      return handle;
    },
    deleteTexture(handle) { if (handle) handle.deleted = true; },
    activeTexture(unit) { activeUnit = unit; },
    bindTexture(_target, handle) { boundByUnit.set(activeUnit, handle || null); },
    texParameteri() {},
    pixelStorei(pname, value) { pixelStore.set(pname, value); },
    getParameter(pname) {
      if (pname === GLC.ACTIVE_TEXTURE) return activeUnit;
      if (pname === GLC.TEXTURE_BINDING_2D) return currentBound();
      if (pname === GLC.PIXEL_UNPACK_BUFFER_BINDING) return null;
      if (pixelStore.has(pname)) return pixelStore.get(pname);
      return null;
    },
    texStorage2D(_target, _levels, internalformat, width, height) {
      const b = currentBound();
      b.width = width;
      b.height = height;
      b.channels = internalformat === GLC.R8 ? 1 : 4;
      b.backing = new Uint8Array(width * height * b.channels);
      b.allocated = true;
    },
    texImage2D(target, level, internalformat, ...rest) {
      const [width, height, _border, format, type, pixels] = rest;
      const b = currentBound();
      b.width = width;
      b.height = height;
      b.channels = channelsOf(format);
      b.backing = new Uint8Array(width * height * b.channels);
      uploads.push({
        method: 'texImage2D',
        head: [target, level, internalformat, width, height, _border, format, type],
        bytes: pixels ? Array.from(new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength)) : null,
      });
      blit(b, 0, 0, width, height, format, pixels);
    },
    texSubImage2D(target, level, ...rest) {
      const [x, y, width, height, format, type, pixels] = rest;
      const b = currentBound();
      uploads.push({
        method: 'texSubImage2D',
        head: [target, level, x, y, width, height, format, type],
        bytes: pixels ? Array.from(new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength)) : null,
        unpackAlignment: pixelStore.get(GLC.UNPACK_ALIGNMENT),
        unpackRowLength: pixelStore.get(GLC.UNPACK_ROW_LENGTH),
        unpackSkipPixels: pixelStore.get(GLC.UNPACK_SKIP_PIXELS),
        unpackSkipRows: pixelStore.get(GLC.UNPACK_SKIP_ROWS),
      });
      if (failSubImageOnce || failSubImageAlways) {
        failSubImageOnce = false;
        return false;
      }
      blit(b, x, y, width, height, format, pixels);
      return undefined;
    },
    drawArrays() {},
  };
  const enabledCaps = new Set();
  gl.isEnabled = function isEnabled(cap) { return enabledCaps.has(cap); };
  gl.enable = function enable(cap) { enabledCaps.add(cap); };
  gl.disable = function disable(cap) { enabledCaps.delete(cap); };
  return gl;
}

function makeGlyph(key, cp, w, h, seed) {
  const data = new Uint8Array(w * h);
  for (let i = 0; i < data.length; i += 1) data[i] = ((seed * 31 + i * 17 + 13) & 0xff) || 1;
  return { key, codePoint: cp, width: w, height: h, data, bearingX: 1, baselineY: h - 2, advancePx: w + 2 };
}

function paintBytes(view, width, bpp, x, y, w, h, seed) {
  for (let row = 0; row < h; row += 1) {
    for (let col = 0; col < w; col += 1) {
      const base = ((y + row) * width + (x + col)) * bpp;
      if (base < 0 || base + bpp > view.length) continue;
      for (let b = 0; b < bpp; b += 1) view[base + b] = (seed + row * 29 + col * 13 + b * 41) & 0xff;
    }
  }
}

function expectedTightRectBytes(view, width, bpp, rect) {
  const out = [];
  for (let row = 0; row < rect.h; row += 1) {
    const start = ((rect.y + row) * width + rect.x) * bpp;
    for (let i = 0; i < rect.w * bpp; i += 1) out.push(view[start + i]);
  }
  return out;
}

function expectedFullUpload(format, width, height, data) {
  const { format: glFormat } = formatEnums(format);
  return {
    method: 'texSubImage2D',
    head: [GLC.TEXTURE_2D, 0, 0, 0, width, height, glFormat, GLC.UNSIGNED_BYTE],
    bytes: Array.from(data.subarray(0, width * height * channelsOf(glFormat))),
    unpackAlignment: 1,
    unpackRowLength: 0,
    unpackSkipPixels: 0,
    unpackSkipRows: 0,
  };
}

function expectedSubUpload(format, rect, bytes) {
  const { format: glFormat } = formatEnums(format);
  return {
    method: 'texSubImage2D',
    head: [GLC.TEXTURE_2D, 0, rect.x, rect.y, rect.w, rect.h, glFormat, GLC.UNSIGNED_BYTE],
    bytes,
    unpackAlignment: 1,
    unpackRowLength: 0,
    unpackSkipPixels: 0,
    unpackSkipRows: 0,
  };
}

function isUploaderError(code) {
  return (err) => Boolean(err) && err.name === 'AtlasTextureUploaderError' && err.code === code;
}

function makeFallbackManager(realManager) {
  return {
    createTexture: (opts) => realManager.createTexture(opts),
    updateSubTexture: (texId, u) => realManager.updateSubTexture(texId, u),
    release: (texId) => realManager.release(texId),
    getTextureHandle: (texId) => realManager.getTextureHandle(texId),
    has: (texId) => realManager.has(texId),
    bindTexture: (texId, unit) => realManager.bindTexture(texId, unit),
    invalidateUnitZeroBindingCache: () => {
      if (typeof realManager.invalidateUnitZeroBindingCache === 'function') {
        realManager.invalidateUnitZeroBindingCache();
      }
    },
  };
}

test('M984 exports surface unchanged', () => {
  assert.deepEqual(Object.keys(optimizedModule).sort(), ['createAtlasTextureUploader', 'createGlyphAtlasUploader', 'default']);
  assert.equal(optimizedModule.default, optimizedModule.createGlyphAtlasUploader);
  assert.equal(createGlyphAtlasUploader, optimizedModule.createGlyphAtlasUploader);
});

test('M984 queue path: initial create + coalesced dirty rects issue exact texSubImage2D calls, tight bytes and UNPACK restore', () => {
  const gl = createRecordingGL();
  const width = 16;
  const height = 16;
  const page = { width, height, format: 'r8', pageIndex: 0, data: new Uint8Array(width * height) };
  const realManager = createTextureManager({ gl });
  const uploader = createGlyphAtlasUploader({ page, textureManager: realManager, gl });
  try {
    assert.equal(uploader.flush().textureUploads, 1);
    assert.deepEqual(gl.uploads, [expectedFullUpload('r8', width, height, page.data)]);
    assert.ok(gl.uploads[0].bytes.every((b) => b === 0));
    assert.equal(uploader.getStats().totalFullUploads, 1);

    gl.resetUploads();
    assert.deepEqual(uploader.flush(), { textureUploads: 0, uploaded: 0, bytes: 0 });
    assert.equal(gl.uploads.length, 0, 'idle flush issues zero GL uploads');

    paintBytes(page.data, width, 1, 0, 0, 4, 4, 10);
    paintBytes(page.data, width, 1, 2, 2, 4, 4, 50);
    uploader.markDirty(0, { x: 0, y: 0, w: 4, h: 4 });
    uploader.markDirty(0, { x: 2, y: 2, w: 4, h: 4 });
    uploader.markDirty(0, { x: 0, y: 0, w: 4, h: 4 });
    gl.pixelStorei(GLC.UNPACK_ROW_LENGTH, 131);
    gl.pixelStorei(GLC.UNPACK_SKIP_PIXELS, 3);
    gl.pixelStorei(GLC.UNPACK_SKIP_ROWS, 2);
    gl.pixelStorei(GLC.UNPACK_ALIGNMENT, 4);

    const merged = { x: 0, y: 0, w: 6, h: 6 };
    const r = uploader.flush();
    assert.deepEqual(r, { textureUploads: 1, uploaded: 1, bytes: 36 });
    assert.deepEqual(gl.uploads, [
      expectedSubUpload('r8', merged, expectedTightRectBytes(page.data, width, 1, merged)),
    ]);
    assert.equal(gl.pixelStore.get(GLC.UNPACK_ROW_LENGTH), 131);
    assert.equal(gl.pixelStore.get(GLC.UNPACK_SKIP_PIXELS), 3);
    assert.equal(gl.pixelStore.get(GLC.UNPACK_SKIP_ROWS), 2);
    assert.equal(gl.pixelStore.get(GLC.UNPACK_ALIGNMENT), 4);

    gl.resetUploads();
    assert.equal(uploader.flush().textureUploads, 0, 'shadow dedupe: same dirty mark after upload is clean');
    assert.equal(gl.uploads.length, 0);

    paintBytes(page.data, width, 1, 0, 0, 16, 16, 77);
    uploader.markDirty(0, { x: 0, y: 0, w: 16, h: 16 });
    assert.equal(uploader.flush().textureUploads, 1);
    assert.deepEqual(gl.uploads, [expectedFullUpload('r8', width, height, page.data)], 'full-page dirty escalates to 1 full transfer');
  } finally {
    uploader.destroyAll();
    realManager.destroyAll();
  }
});

test('M984 local path (custom manager without queue): exact coalesce/merge/clamp/staging and full-page threshold', () => {
  const gl = createRecordingGL();
  const cases = [
    { format: 'r8', bpp: 1, width: 32, height: 32, offset: 1 },
    { format: 'rgba8', bpp: 4, width: 20, height: 20, offset: 3 },
  ];

  for (const c of cases) {
    const raw = new ArrayBuffer(c.width * c.height * c.bpp + 16);
    const view = new Uint8Array(raw, c.offset, c.width * c.height * c.bpp);
    const page = { width: c.width, height: c.height, format: c.format, pageIndex: 0, data: view };
    const realManager = createTextureManager({ gl });
    const manager = makeFallbackManager(realManager);
    const uploader = createGlyphAtlasUploader({ page, textureManager: manager, gl, maxRects: 4 });
    try {
      gl.resetUploads();
      assert.equal(uploader.flush().textureUploads, 1);
      assert.deepEqual(gl.uploads, [expectedFullUpload(c.format, c.width, c.height, view)]);
      assert.equal(uploader.getStats().pendingDirtyPages, 0);

      gl.resetUploads();
      paintBytes(view, c.width, c.bpp, 0, 0, 4, 4, 11);
      paintBytes(view, c.width, c.bpp, 2, 2, 4, 4, 71);
      paintBytes(view, c.width, c.bpp, 12, 12, 4, 4, 131);
      uploader.markDirty(0, { x: 0, y: 0, w: 4, h: 4 });
      uploader.markDirty(0, { x: 2, y: 2, w: 4, h: 4 });
      uploader.markDirty(0, { x: 12, y: 12, w: 4, h: 4 });
      uploader.markDirty(0, { x: -10, y: -10, w: 3, h: 3 });
      uploader.markDirty(0, { x: 0, y: 0, w: 0, h: 5 });
      gl.pixelStorei(GLC.UNPACK_ROW_LENGTH, 77);
      gl.pixelStorei(GLC.UNPACK_SKIP_PIXELS, 5);
      gl.pixelStorei(GLC.UNPACK_SKIP_ROWS, 6);
      gl.pixelStorei(GLC.UNPACK_ALIGNMENT, 4);

      const expectedLocal = [
        { x: 0, y: 0, w: 6, h: 6 },
        { x: 12, y: 12, w: 4, h: 4 },
      ].map((r) => expectedSubUpload(c.format, r, expectedTightRectBytes(view, c.width, c.bpp, r)));
      const r1 = uploader.flush();
      assert.equal(r1.textureUploads, 2);
      assert.equal(r1.bytes, (36 + 16) * c.bpp);
      assert.deepEqual(gl.uploads, expectedLocal, `${c.format}: far rects stay separate, overlapping merge, OOB/zero dropped, tight staging`);
      assert.equal(gl.pixelStore.get(GLC.UNPACK_ROW_LENGTH), 77);
      assert.equal(gl.pixelStore.get(GLC.UNPACK_SKIP_PIXELS), 5);
      assert.equal(gl.pixelStore.get(GLC.UNPACK_SKIP_ROWS), 6);
      assert.equal(gl.pixelStore.get(GLC.UNPACK_ALIGNMENT), 4);

      gl.resetUploads();
      assert.equal(uploader.flush().textureUploads, 0);
      assert.equal(gl.uploads.length, 0, 'local dirty list drained on success');

      paintBytes(view, c.width, c.bpp, 0, 0, c.width, c.height, 0xab);
      uploader.markDirty(0, { x: 0, y: 0, w: c.width, h: c.height });
      gl.resetUploads();
      assert.equal(uploader.flush().textureUploads, 1, `${c.format}: dirtyArea > 0.6*pageArea escalates locally`);
      assert.deepEqual(gl.uploads, [expectedFullUpload(c.format, c.width, c.height, view)]);
    } finally {
      uploader.destroyAll();
      realManager.destroyAll();
    }
  }
});

test('M984 local maxRects cap merges to <= maxRects with exact uploaded pixel coverage', () => {
  const gl = createRecordingGL();
  const width = 64;
  const height = 64;
  const data = new Uint8Array(width * height);
  const page = { width, height, format: 'r8', pageIndex: 0, data };
  const realManager = createTextureManager({ gl });
  const uploader = createGlyphAtlasUploader({ page, textureManager: makeFallbackManager(realManager), gl, maxRects: 2 });
  try {
    uploader.flush();
    gl.resetUploads();
    const spots = [
      { x: 1, y: 1, w: 2, h: 2 },
      { x: 30, y: 1, w: 2, h: 2 },
      { x: 60, y: 1, w: 2, h: 2 },
      { x: 1, y: 30, w: 2, h: 2 },
      { x: 30, y: 30, w: 2, h: 2 },
      { x: 60, y: 60, w: 2, h: 2 },
    ];
    spots.forEach((r, i) => {
      paintBytes(data, width, 1, r.x, r.y, r.w, r.h, 20 + i * 17);
      uploader.markDirty(0, r);
    });
    assert.equal(uploader.flush().textureUploads, 2);
    assert.equal(gl.uploads.length, 2);
    const handle = uploader.getTextureHandle(0);
    for (const r of spots) {
      for (let row = 0; row < r.h; row += 1) {
        for (let col = 0; col < r.w; col += 1) {
          const idx = (r.y + row) * width + (r.x + col);
          assert.equal(handle.backing[idx], data[idx], `GPU backing updated at (${r.x + col},${r.y + row})`);
        }
      }
    }
  } finally {
    uploader.destroyAll();
    realManager.destroyAll();
  }
});

test('M984 glyphQueueFrames: addGlyph batching, zero per-glyph GL calls, idle zero-upload frames, clear teardown', () => {
  for (const format of ['r8', 'rgba8']) {
    const { format: glFormat, bpp } = formatEnums(format);
    const gl = createRecordingGL();
    const atlas = createGlyphAtlas({ maxWidth: 128, maxHeight: 96, padding: 1, format, maxPages: 2 });
    const uploader = createGlyphAtlasUploader({ atlas, gl });
    try {
      const g0 = makeGlyph(`g0_${format}`, 0x41, 9, 7, 3);
      atlas.addGlyph(g0);
      assert.equal(gl.uploads.length, 0, 'addGlyph never uploads directly to GL');
      const p0 = atlas.getPages()[0];
      assert.equal(atlas.getPages().length, 1);

      assert.equal(uploader.flush().textureUploads, 1, 'initial page create uploads once');
      assert.deepEqual(gl.uploads, [expectedFullUpload(format, 128, 96, p0.data)]);
      assert.equal(uploader.getTexture(0), uploader.getTexture(0));
      gl.resetUploads();

      for (let f = 0; f < 8; f += 1) {
        const beforeCount = gl.uploads.length;
        for (let k = 0; k < 6; k += 1) {
          atlas.addGlyph(makeGlyph(`f${f}_${k}_${format}`, 0x50 + f * 10 + k, 3 + ((f + k) % 11), 2 + ((f * 3 + k) % 9), f * 17 + k));
        }
        assert.equal(gl.uploads.length, beforeCount, 'per-glyph adds issue zero immediate GL uploads');

        const pages = atlas.getPages();
        for (const p of pages) {
          uploader.markDirty(p.pageIndex ?? 0, { x: 0, y: 0, w: 7, h: 5 });
          uploader.markDirty(p.pageIndex ?? 0, { x: 1, y: 1, w: 12, h: 9 });
        }
        gl.pixelStorei(GLC.UNPACK_ROW_LENGTH, 131);
        gl.pixelStorei(GLC.UNPACK_ALIGNMENT, 4);
        const r = uploader.flush();
        assert.ok(r.textureUploads <= pages.length * 4, `coalesced uploads bounded by maxRects per page, got ${r.textureUploads}`);
        const frameUploads = gl.uploads.slice(beforeCount);
        assert.equal(frameUploads.length, r.textureUploads);
        assert.equal(r.bytes, frameUploads.reduce((s, u) => s + u.bytes.length, 0));
        for (const u of frameUploads) {
          assert.equal(u.method, 'texSubImage2D');
          assert.equal(u.head[0], GLC.TEXTURE_2D);
          assert.equal(u.head[1], 0);
          assert.equal(u.head[6], glFormat);
          assert.equal(u.head[7], GLC.UNSIGNED_BYTE);
          assert.equal(u.head[4] * u.head[5] * bpp, u.bytes.length, 'payload byteLength equals tight rect w*h*bpp');
          assert.equal(u.unpackAlignment, 1);
          assert.equal(u.unpackRowLength, 0);
          assert.equal(u.unpackSkipPixels, 0);
          assert.equal(u.unpackSkipRows, 0);
          assert.ok(u.head[2] >= 0 && u.head[3] >= 0 && u.head[2] + u.head[4] <= 128 && u.head[3] + u.head[5] <= 96);
        }
        assert.equal(gl.pixelStore.get(GLC.UNPACK_ROW_LENGTH), 131);
        assert.equal(gl.pixelStore.get(GLC.UNPACK_ALIGNMENT), 4);

        gl.resetUploads();
        assert.deepEqual(uploader.flush(), { textureUploads: 0, uploaded: 0, bytes: 0 }, 'second flush on unchanged frame uploads nothing');
        assert.equal(gl.uploads.length, 0);
      }

      gl.resetUploads();
      const liveTexIdsBeforeClear = atlas.getPages().map((_, i) => uploader.getTexture(i));
      assert.ok(liveTexIdsBeforeClear.every((h) => h && !h.deleted));
      atlas.clear();
      assert.deepEqual(uploader.flush(), { textureUploads: 0, uploaded: 0, bytes: 0 });
      assert.equal(gl.uploads.length, 0);
      assert.equal(uploader.getTexture(0), null);
      assert.equal(liveTexIdsBeforeClear[0].deleted, true, 'vanishing atlas page releases its GPU texture');
    } finally {
      uploader.destroyAll();
    }
  }
});

test('M984 failure path fails closed: texSubImage2D false return throws typed error with no fallback queue or hidden retry', () => {
  const width = 64;
  const height = 64;
  const page = { width, height, format: 'r8', pageIndex: 0, data: new Uint8Array(width * height) };
  const gl = createRecordingGL();
  const realManager = createTextureManager({ gl });
  const uploader = createGlyphAtlasUploader({ page, textureManager: realManager, gl });
  try {
    assert.equal(uploader.flush().textureUploads, 1);
    gl.resetUploads();

    const rects = [
      { x: 2, y: 3, w: 7, h: 9 },
      { x: 31, y: 5, w: 11, h: 8 },
      { x: 50, y: 40, w: 12, h: 10 },
    ];
    for (const r of rects) {
      paintBytes(page.data, width, 1, r.x, r.y, r.w, r.h, r.x * 3);
      uploader.markDirty(0, r);
    }
    const queuedBefore = realManager.getAtlasDirtyStats().queuedDirtyRects;
    gl.failNextSubImage();
    assert.throws(() => uploader.flush(), isUploaderError('ERR_AIR_ATLAS_UPLOAD_FAILED'));
    assert.equal(gl.uploads.length, 1, 'failed batch issues exactly 1 texSubImage2D — zero retry loop');
    assert.equal(uploader.getStats().pendingDirtyPages, 1, 'only manager batcher tracks pendingTextures; uploader has no fallbackRectsByPage queue');

    gl.failAllSubImages();
    gl.resetUploads();
    assert.throws(() => uploader.flush(), isUploaderError('ERR_AIR_ATLAS_UPLOAD_FAILED'), 'persistent false return keeps failing closed without fallback');
    assert.equal(gl.uploads.length, 1, 'subsequent failed flush still does not fan out to fallback rects');
    assert.ok(realManager.getAtlasDirtyStats().queuedDirtyRects >= queuedBefore);
  } finally {
    uploader.destroyAll();
    realManager.destroyAll();
  }
});

test('M984 negative/mutation fault cases: createTexture null handle, queue false/throw, updateSubTexture false, invalid options', () => {
  const width = 16;
  const height = 16;
  const page = { width, height, format: 'r8', pageIndex: 0, data: new Uint8Array(width * height) };

  {
    const gl = createRecordingGL();
    gl.returnNullHandleNext();
    const realManager = createTextureManager({ gl });
    const uploader = createGlyphAtlasUploader({ page, textureManager: realManager, gl });
    try {
      assert.throws(() => uploader.flush(), isUploaderError('ERR_AIR_ATLAS_CREATE_FAILED'));
      assert.equal(uploader.getTexture(0), null, 'failed createTexture leaves no phantom texture entry');
    } finally {
      uploader.destroyAll();
      realManager.destroyAll();
    }
  }

  for (const mode of ['false', 'throw']) {
    const gl = createRecordingGL();
    const pageLocal = { width, height, format: 'r8', pageIndex: 0, data: new Uint8Array(width * height) };
    const calls = [];
    const manager = {
      createTexture() { return { fakeHandle: true }; },
      updateSubTexture(_texId, u) {
        calls.push({ x: u.x, y: u.y, width: u.width, height: u.height, byteLength: u.data.byteLength });
        if (mode === 'false') return false;
        throw new Error('injected updateSubTexture failure');
      },
      release() {},
    };
    const uploader = createGlyphAtlasUploader({ page: pageLocal, textureManager: manager, gl });
    try {
      assert.equal(uploader.flush().textureUploads, 1);
      uploader.markDirty(0, { x: 2, y: 3, w: 4, h: 5 });
      assert.throws(() => uploader.flush(), isUploaderError('ERR_AIR_ATLAS_UPLOAD_FAILED'), `updateSubTexture ${mode} -> typed upload failure`);
      assert.equal(calls.length, 1, 'exactly 1 dirty updateSubTexture attempt, zero retries');
      assert.deepEqual(calls[0], { x: 2, y: 3, width: 4, height: 5, byteLength: 20 });
    } finally {
      uploader.destroyAll();
    }
  }

  for (const mode of ['false', 'throw']) {
    const gl = createRecordingGL();
    const pageQ = { width, height, format: 'r8', pageIndex: 0, data: new Uint8Array(width * height) };
    let queueCalls = 0;
    const manager = {
      createTexture() { return 7; },
      updateSubTexture() { return 256; },
      queueAtlasUpdate() {
        queueCalls += 1;
        if (mode === 'false') return false;
        throw new Error('injected queueAtlasUpdate failure');
      },
      flushAtlasUploads() { return { uploaded: 0, rects: 0, bytes: 0 }; },
      hasPendingAtlasUploads() { return false; },
      release() {},
    };
    const uploader = createGlyphAtlasUploader({ page: pageQ, textureManager: manager, gl });
    try {
      uploader.flush();
      pageQ.data[17] = 99;
      assert.throws(() => uploader.markDirty(0, { x: 1, y: 1, w: 2, h: 2 }), isUploaderError('ERR_AIR_ATLAS_QUEUE_FAILED'), `queueAtlasUpdate ${mode} -> ERR_AIR_ATLAS_QUEUE_FAILED at mark time, never diverted to local fallback`);
      assert.equal(queueCalls, 1);
      assert.equal(uploader.getStats().pendingDirtyPages, 0, 'failed queueAtlasUpdate leaves no local dirty fallback entry');
    } finally {
      uploader.destroyAll();
    }
  }

  assert.throws(() => createGlyphAtlasUploader(null), TypeError);
  assert.throws(() => createGlyphAtlasUploader({}), TypeError);
  assert.throws(
    () => createGlyphAtlasUploader({ page, textureManager: { createTexture() {} } }),
    TypeError,
  );
});

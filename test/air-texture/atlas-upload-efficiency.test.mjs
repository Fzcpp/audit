// M573: glyph atlas upload efficiency — pure-Node mock GL bandwidth accounting.
// Simulates 60 frames with 1-2 atlas pages and 2 small glyph dirty rects per
// dirty frame (alternating idle frames), and pins:
// - idle frames issue ZERO texture uploads (dirty set fully cleared on flush);
// - small dirty rects upload via tight local texSubImage2D, never a full-page
//   texImage2D / full-size retransmit, and stay far below 25% of page bytes;
// - dirty rects never accumulate across frames (per-frame bytes stay flat);
// - the fallback manager path reuses one staging Uint8Array across frames.
// Pure Node — no Chrome.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createGlyphAtlasUploader } from '../../src/air-texture/atlas-texture-uploader.mjs';
import { createGlyphAtlas } from '../../src/air-font/glyph-atlas.mjs';
import { GL } from './helpers.mjs';

function createPixelMockGL() {
  const boundByUnit = new Map();
  let activeUnit = GL.TEXTURE0;
  let nextId = 1;
  const textures = [];
  const pixelStore = new Map([
    [GL.UNPACK_ALIGNMENT, 4],
    [GL.UNPACK_SKIP_PIXELS, 0],
    [GL.UNPACK_SKIP_ROWS, 0],
    [0x0cf2, 0], // UNPACK_ROW_LENGTH
  ]);
  const uploads = [];

  function currentBound() {
    return boundByUnit.get(activeUnit) || null;
  }

  function channelsOf(format) {
    return format === GL.RED ? 1 : 4;
  }

  function record(kind, x, y, w, h, bytes, pixels) {
    uploads.push({
      kind,
      x,
      y,
      w,
      h,
      bytes,
      buffer: pixels && pixels.buffer ? pixels.buffer : null,
    });
  }

  function writeSubPixels(b, x, y, width, height, format, pixels) {
    if (!pixels) return;
    const srcChannels = channelsOf(format);
    const dstChannels = b.channels;
    const align = pixelStore.get(GL.UNPACK_ALIGNMENT) || 1;
    const rowLength = pixelStore.get(0x0cf2) || 0;
    const skipPixels = pixelStore.get(GL.UNPACK_SKIP_PIXELS) || 0;
    const skipRows = pixelStore.get(GL.UNPACK_SKIP_ROWS) || 0;
    const effectiveRowLength = rowLength > 0 ? rowLength : width;
    const rowBytes = effectiveRowLength * srcChannels;
    const srcStride = Math.ceil(rowBytes / align) * align;
    const baseOffset = (skipRows * effectiveRowLength + skipPixels) * srcChannels;
    for (let row = 0; row < height; row += 1) {
      for (let col = 0; col < width; col += 1) {
        const dstIdx = ((y + row) * b.width + (x + col)) * dstChannels;
        if (dstIdx < 0 || dstIdx + dstChannels > b.backing.length) continue;
        const srcIdx = baseOffset + row * srcStride + col * srcChannels;
        if (srcChannels === dstChannels) {
          if (srcIdx < pixels.length) b.backing[dstIdx] = pixels[srcIdx];
        } else if (dstChannels === 1) {
          if (srcIdx + 3 < pixels.length) b.backing[dstIdx] = pixels[srcIdx + 3];
        }
      }
    }
  }

  const gl = {
    ...GL,
    textures,
    boundByUnit,
    pixelStore,
    uploads,
    resetUploads() {
      uploads.length = 0;
    },
    takeUploads() {
      return uploads.splice(0, uploads.length);
    },
    createTexture() {
      const handle = {
        id: nextId++,
        deleted: false,
        width: 0,
        height: 0,
        channels: 1,
        backing: null,
        params: {},
      };
      textures.push(handle);
      return handle;
    },
    deleteTexture(handle) {
      if (handle) handle.deleted = true;
    },
    activeTexture(unitEnum) {
      activeUnit = unitEnum;
    },
    getParameter(pname) {
      if (pname === GL.ACTIVE_TEXTURE) return activeUnit;
      if (pname === GL.TEXTURE_BINDING_2D) return currentBound();
      if (pixelStore.has(pname)) return pixelStore.get(pname);
      return null;
    },
    bindTexture(target, handle) {
      boundByUnit.set(activeUnit, handle || null);
    },
    texParameteri(target, pname, value) {
      const b = currentBound();
      if (b) b.params[pname] = value;
    },
    pixelStorei(pname, value) {
      pixelStore.set(pname, value);
    },
    texStorage2D(target, levels, internalformat, width, height) {
      const b = currentBound();
      assert.ok(b, 'texStorage2D requires bound texture');
      b.width = width;
      b.height = height;
      b.channels = internalformat === GL.R8 ? 1 : 4;
      b.backing = new Uint8Array(width * height * b.channels);
    },
    texImage2D(target, level, internalformat, ...rest) {
      const b = currentBound();
      assert.ok(b, 'texImage2D requires bound texture');
      const [width, height, _border, format, _type, pixels] = rest;
      b.width = width;
      b.height = height;
      b.channels = channelsOf(format);
      b.backing = new Uint8Array(width * height * b.channels);
      const bytes = pixels && pixels.byteLength ? pixels.byteLength : 0;
      record('image', 0, 0, width, height, bytes, pixels);
      writeSubPixels(b, 0, 0, width, height, format, pixels);
    },
    texSubImage2D(target, level, ...rest) {
      const b = currentBound();
      assert.ok(b && b.backing, 'texSubImage2D requires allocated backing');
      if (rest.length === 5) {
        const [x, y, format, _type, source] = rest;
        const bytes = source.width * source.height * channelsOf(format);
        record('sub', x, y, source.width, source.height, bytes, null);
        writeSubPixels(b, x, y, source.width, source.height, format, null);
        return;
      }
      const [x, y, width, height, format, _type, pixels] = rest;
      const bytes = pixels && pixels.byteLength ? pixels.byteLength : width * height * channelsOf(format);
      record('sub', x, y, width, height, bytes, pixels);
      writeSubPixels(b, x, y, width, height, format, pixels);
    },
    drawArrays() {},
  };
  return gl;
}

function makeGlyph(key, cp, w, h, seed) {
  const data = new Uint8Array(w * h);
  for (let i = 0; i < data.length; i += 1) data[i] = ((seed * 31 + i * 17 + 13) & 0xff) || 1;
  return {
    key,
    codePoint: cp,
    width: w,
    height: h,
    data,
    bearingX: 1,
    baselineY: h - 2,
    advancePx: w + 2,
  };
}

function isFullPageUpload(u, width, height) {
  return u.w === width && u.h === height && u.x === 0 && u.y === 0;
}

test('M573 60-frame glyph atlas: idle frames upload 0 bytes and 2-glyph dirty frames stay local sub-rect (<25% page)', () => {
  const W = 256;
  const H = 256;
  const pageBytes = W * H;
  const gl = createPixelMockGL();
  const atlas = createGlyphAtlas({ maxWidth: W, maxHeight: H, padding: 2, format: 'r8', maxPages: 2 });
  const uploader = createGlyphAtlasUploader({ atlas, gl });

  for (let i = 0; i < 30; i += 1) {
    atlas.addGlyph(makeGlyph(`seed${i}`, 0x20 + i, 12, 14, i + 1));
  }
  uploader.sync();
  gl.resetUploads();

  const dirtyBytes = [];
  let cp = 0x4e00;
  for (let f = 0; f < 60; f += 1) {
    const added = [];
    if (f % 2 === 0) {
      for (let k = 0; k < 2; k += 1) {
        const info = atlas.addGlyph(makeGlyph(`f${f}_${k}`, cp++, 12, 14, f * 7 + k + 3));
        assert.ok(info, `frame ${f}: glyph ${k} placed on a page`);
        added.push(info);
      }
    }
    const res = uploader.sync();
    const uploads = gl.takeUploads();

    if (f % 2 === 1) {
      assert.equal(res.textureUploads, 0, `idle frame ${f}: 0 textureUploads`);
      assert.equal(uploads.length, 0, `idle frame ${f}: 0 GL uploads`);
      continue;
    }

    assert.ok(uploads.length >= 1, `dirty frame ${f}: uploaded the 2 new glyphs`);
    assert.ok(uploads.length <= 4, `dirty frame ${f}: <=4 coalesced uploads, got ${uploads.length}`);
    assert.equal(res.textureUploads, uploads.length, `dirty frame ${f}: reported uploads match GL calls`);

    let bytes = 0;
    for (const u of uploads) {
      assert.equal(u.kind, 'sub', `dirty frame ${f}: dirty rect uses texSubImage2D (no full-page texImage2D)`);
      assert.equal(isFullPageUpload(u, W, H), false, `dirty frame ${f}: no full-page retransmit`);
      assert.ok(u.w * u.h < 0.05 * pageBytes, `dirty frame ${f}: rect ${u.w}x${u.h} stays local`);
      bytes += u.bytes;
    }
    assert.ok(bytes > 0, `dirty frame ${f}: uploaded bytes > 0`);
    assert.ok(bytes < 0.25 * pageBytes, `dirty frame ${f}: ${bytes}B < 25% of page (${0.25 * pageBytes}B)`);
    dirtyBytes.push(bytes);

    // Every newly placed glyph cell is covered by an uploaded rect of THIS
    // frame's flush (dirty rects are per-frame, not cumulative across frames).
    for (const g of added) {
      const covered = uploads.some((u) => g.x >= u.x && g.y >= u.y
        && g.x + g.width <= u.x + u.w && g.y + g.height <= u.y + u.h);
      assert.equal(covered, true, `dirty frame ${f}: glyph (${g.x},${g.y},${g.width}x${g.height}) covered by a local upload`);
    }
  }

  // Per-frame bytes stay flat (no cross-frame dirty accumulation).
  assert.ok(dirtyBytes.length === 30);
  const minBytes = Math.min(...dirtyBytes);
  const maxBytes = Math.max(...dirtyBytes);
  assert.ok(maxBytes <= 4 * minBytes, `per-frame dirty bytes flat across 30 dirty frames (min ${minBytes}, max ${maxBytes})`);
  assert.equal(gl.uploads.filter((u) => u.kind === 'image').length, 0, 'zero texImage2D uploads over 60 frames');

  assert.equal(uploader.getStats().pendingDirtyPages, 0, 'no pending dirty pages after flush');
  assert.deepEqual(uploader.getTexture(0).backing, atlas.getPages()[0].data, 'GPU atlas matches CPU page');
  uploader.destroyAll();
});

test('M573 2 atlas pages 60-frame markDirty: idle 0 uploads, 2 local 8x8 texSubImage2D per dirty frame, no accumulation', () => {
  const W = 256;
  const H = 256;
  const pageBytes = W * H;
  const gl = createPixelMockGL();
  const mkPage = (idx) => ({ width: W, height: H, format: 'r8', pageIndex: idx, data: new Uint8Array(W * H) });
  const pages = [mkPage(0), mkPage(1)];
  const uploader = createGlyphAtlasUploader({ atlas: { getPages: () => pages }, gl });

  uploader.sync();
  gl.resetUploads();

  const rect0 = { x: 10, y: 20, w: 8, h: 8 };
  const rect1 = { x: 30, y: 50, w: 8, h: 8 };
  const dirtyFrames = [];
  for (let f = 0; f < 60; f += 1) {
    if (f % 2 === 0) {
      pages[0].data[rect0.y * W + rect0.x] = ((f + 1) & 0xff) || 1;
      pages[1].data[rect1.y * W + rect1.x] = ((f + 2) & 0xff) || 1;
      uploader.markDirty(0, rect0);
      uploader.markDirty(1, rect1);
    }
    const res = uploader.sync();
    const uploads = gl.takeUploads();

    if (f % 2 === 1) {
      assert.equal(res.textureUploads, 0, `idle frame ${f}: 0 textureUploads`);
      assert.equal(uploads.length, 0, `idle frame ${f}: 0 GL uploads`);
      continue;
    }

    assert.equal(uploads.length, 2, `dirty frame ${f}: one texSubImage2D per dirty page`);
    assert.equal(res.textureUploads, 2, `dirty frame ${f}: 2 textureUploads`);
    let bytes = 0;
    for (const u of uploads) {
      assert.equal(u.kind, 'sub', `dirty frame ${f}: local texSubImage2D`);
      assert.equal(u.w, 8, `dirty frame ${f}: rect width stays 8 (not merged to page)`);
      assert.equal(u.h, 8, `dirty frame ${f}: rect height stays 8 (not merged to page)`);
      assert.equal(isFullPageUpload(u, W, H), false, `dirty frame ${f}: no full-page retransmit`);
      bytes += u.bytes;
    }
    assert.equal(bytes, 2 * 8 * 8, `dirty frame ${f}: 128 uploaded bytes`);
    assert.ok(bytes < 0.25 * pageBytes, `dirty frame ${f}: 128B < 25% of page`);
    dirtyFrames.push({ rects: uploads.map((u) => ({ x: u.x, y: u.y })), bytes });
  }

  assert.equal(dirtyFrames.length, 30);
  for (const frame of dirtyFrames) {
    assert.deepEqual(
      frame.rects.slice().sort((a, b) => (a.x - b.x) || (a.y - b.y)),
      [{ x: rect0.x, y: rect0.y }, { x: rect1.x, y: rect1.y }],
      'each dirty frame uploads only its own two rects (dirty set cleared per flush)',
    );
    assert.equal(frame.bytes, 128, 'per-frame bytes flat: no cross-frame accumulation');
  }
  assert.equal(gl.uploads.filter((u) => u.kind === 'image').length, 0, 'zero texImage2D uploads over 60 frames');
  assert.equal(uploader.getStats().pendingDirtyPages, 0, 'no pending dirty pages after flush');
  assert.deepEqual(uploader.getTexture(0).backing, pages[0].data, 'page 0 GPU pixels match CPU');
  assert.deepEqual(uploader.getTexture(1).backing, pages[1].data, 'page 1 GPU pixels match CPU');

  // Re-marking the same rect with unchanged bytes dedupes to zero uploads.
  uploader.markDirty(0, rect0);
  const dup = uploader.sync();
  assert.equal(dup.textureUploads, 0, 'unchanged duplicate dirty rect uploads nothing');
  assert.equal(gl.takeUploads().length, 0, 'unchanged duplicate dirty rect issues 0 GL calls');
  uploader.destroyAll();
});

test('M573 fallback manager path reuses one staging Uint8Array across 60 frames (no per-frame allocation)', () => {
  const W = 256;
  const H = 256;
  const gl = createPixelMockGL();
  const calls = [];
  const handles = new Map();
  let nextId = 1;
  const tm = {
    createTexture(opts) {
      const id = nextId++;
      const handle = { width: opts.width, height: opts.height, backing: new Uint8Array(opts.data) };
      handles.set(id, handle);
      return id;
    },
    updateSubTexture(texId, u) {
      const handle = handles.get(texId);
      calls.push({
        x: u.x,
        y: u.y,
        w: u.width,
        h: u.height,
        len: u.data.byteLength,
        buffer: u.data.buffer,
        offset: u.data.byteOffset,
      });
      const rowBytes = u.width;
      for (let row = 0; row < u.height; row += 1) {
        const src = row * rowBytes;
        const dst = (u.y + row) * handle.width + u.x;
        handle.backing.set(u.data.subarray(src, src + rowBytes), dst);
      }
      return u.width * u.height;
    },
    release(texId) {
      handles.delete(texId);
    },
    getTextureHandle(texId) {
      return handles.get(texId) || null;
    },
  };
  const page = { width: W, height: H, format: 'r8', pageIndex: 0, data: new Uint8Array(W * H) };
  const uploader = createGlyphAtlasUploader({ page, textureManager: tm, gl });
  uploader.flush();

  const stagingBuffers = new Set();
  const frames = [];
  for (let f = 0; f < 60; f += 1) {
    calls.length = 0;
    if (f % 2 === 0) {
      page.data[(20 + (f % 30)) * W + 10] = ((f + 7) & 0xff) || 1;
      uploader.markDirty(0, { x: 10, y: 20 + (f % 30), w: 8, h: 8 });
      uploader.markDirty(0, { x: 40, y: 60 + (f % 30), w: 8, h: 8 });
    }
    uploader.flush();
    for (const c of calls) stagingBuffers.add(c.buffer);
    frames.push({
      calls: calls.length,
      bytes: calls.reduce((sum, c) => sum + c.len, 0),
      offsets: calls.map((c) => c.offset),
    });
  }

  const dirty = frames.filter((_, i) => i % 2 === 0);
  const idle = frames.filter((_, i) => i % 2 === 1);
  assert.equal(idle.filter((x) => x.calls > 0).length, 0, 'all 30 idle frames issue 0 uploads');
  for (const frame of dirty) {
    assert.equal(frame.calls, 2, 'dirty frame: 2 local sub-rect uploads');
    assert.equal(frame.bytes, 2 * 8 * 8, 'dirty frame: 128 uploaded bytes');
    assert.equal(new Set(frame.offsets).size, 2, 'two rects in one frame use distinct staging slices');
  }
  assert.equal(stagingBuffers.size, 1, `staging buffer reused across all 60 frames (got ${stagingBuffers.size} distinct ArrayBuffers)`);
  assert.deepEqual(uploader.getTexture(0).backing, page.data, 'GPU page matches CPU page after 60 frames');
  assert.equal(uploader.getStats().pendingDirtyPages, 0, 'no pending dirty pages after flush');
  uploader.destroyAll();
});

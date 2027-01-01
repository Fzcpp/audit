// M775: hot-path allocation reduction regressions for atlas-texture-uploader.
// Exercises the fallback (no manager queue) flush path: staging loop, tight
// sub-rect payloads, shadow refresh, failure-retry bookkeeping and GL state
// restore must be byte-for-byte equivalent to the previous implementation.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createGlyphAtlasUploader } from '../../src/air-texture/atlas-texture-uploader.mjs';

const GLC = Object.freeze({
  TEXTURE_2D: 0x0de1,
  ACTIVE_TEXTURE: 0x84e0,
  TEXTURE_BINDING_2D: 0x8069,
  UNPACK_ALIGNMENT: 0x0cf5,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_SKIP_ROWS: 0x0cf6,
  UNPACK_ROW_LENGTH: 0x0cf2,
  TEXTURE0: 0x84c0,
});

function createMockGL() {
  const pixelStore = new Map([
    [GLC.UNPACK_ALIGNMENT, 4],
    [GLC.UNPACK_SKIP_PIXELS, 0],
    [GLC.UNPACK_SKIP_ROWS, 0],
    [GLC.UNPACK_ROW_LENGTH, 0],
    [GLC.UNPACK_FLIP_Y_WEBGL, false],
    [GLC.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
  ]);
  let activeUnit = 0;
  const boundByUnit = new Map();
  const gl = {
    ...GLC,
    pixelStore,
    getParameter(pname) {
      if (pname === GLC.ACTIVE_TEXTURE) return GLC.TEXTURE0 + activeUnit;
      if (pname === GLC.TEXTURE_BINDING_2D) return boundByUnit.get(activeUnit) || null;
      return pixelStore.has(pname) ? pixelStore.get(pname) : null;
    },
    activeTexture(unit) { activeUnit = unit - GLC.TEXTURE0; },
    bindTexture(target, handle) { boundByUnit.set(activeUnit, handle); },
    pixelStorei(pname, value) { pixelStore.set(pname, value); },
  };
  return gl;
}

function createFallbackManager() {
  const handles = new Map();
  const calls = [];
  let nextId = 1;
  const manager = {
    calls,
    handles,
    failNext: false,
    createTexture(opts) {
      const id = nextId++;
      handles.set(id, {
        width: opts.width,
        height: opts.height,
        backing: new Uint8Array(opts.data),
      });
      return id;
    },
    updateSubTexture(texId, u) {
      const h = handles.get(texId);
      calls.push({
        x: u.x,
        y: u.y,
        width: u.width,
        height: u.height,
        byteLength: u.data.byteLength,
        data: new Uint8Array(u.data),
      });
      if (manager.failNext) {
        manager.failNext = false;
        return false;
      }
      const rowBytes = u.width * (h.backing.length / (h.width * h.height));
      for (let row = 0; row < u.height; row += 1) {
        h.backing.set(
          u.data.subarray(row * rowBytes, (row + 1) * rowBytes),
          (u.y + row) * h.width * (h.backing.length / (h.width * h.height)) + u.x * (h.backing.length / (h.width * h.height)),
        );
      }
      return u.width * u.height;
    },
    release(texId) { handles.delete(texId); },
    getTextureHandle(texId) { return handles.get(texId) || null; },
  };
  return manager;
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

function tightBytes(page, bpp, x, y, w, h) {
  const out = new Uint8Array(w * h * bpp);
  for (let row = 0; row < h; row += 1) {
    for (let col = 0; col < w; col += 1) {
      const src = ((y + row) * page.width + (x + col)) * bpp;
      for (let b = 0; b < bpp; b += 1) {
        out[(row * w + col) * bpp + b] = page.data[src + b];
      }
    }
  }
  return out;
}

function assertBackingRect(handle, page, bpp, x, y, w, h, label) {
  for (let row = 0; row < h; row += 1) {
    for (let col = 0; col < w; col += 1) {
      const srcBase = ((y + row) * page.width + (x + col)) * bpp;
      const dstBase = ((y + row) * handle.width + (x + col)) * bpp;
      for (let b = 0; b < bpp; b += 1) {
        assert.equal(
          handle.backing[dstBase + b],
          page.data[srcBase + b],
          `${label}: byte mismatch row=${row} col=${col} b=${b}`,
        );
      }
    }
  }
}

test('M775 fallback flush: multiple disjoint rw/rgba rects upload exact tight payloads, coords and backing', () => {
  for (const [format, bpp] of [['r8', 1], ['rgba8', 4]]) {
    const gl = createMockGL();
    const manager = createFallbackManager();
    const page = makePage(128, 64, format, bpp);
    const up = createGlyphAtlasUploader({ page, textureManager: manager, gl });
    up.flush();
    const handle = up.getTexture(0);
    assert.ok(handle, `${format}: handle published`);
    manager.calls.length = 0;

    const rects = [
      { x: 4, y: 3, w: 11, h: 7 },
      { x: 70, y: 30, w: 9, h: 13 },
      { x: 100, y: 5, w: 6, h: 6 },
    ];
    rects.forEach((r, i) => paintRect(page, bpp, r.x, r.y, r.w, r.h, 0x20 + i * 41));
    for (const r of rects) up.markDirty(0, r);
    const res = up.flush();
    assert.equal(res.textureUploads, rects.length, `${format}: one upload per disjoint rect`);
    assert.equal(manager.calls.length, rects.length, `${format}: manager received every rect`);

    const byKey = new Map(manager.calls.map((c) => [`${c.x},${c.y},${c.width},${c.height}`, c]));
    for (const r of rects) {
      const key = `${r.x},${r.y},${r.w},${r.h}`;
      const call = byKey.get(key);
      assert.ok(call, `${format}: upload for ${key} present with exact coords/size`);
      assert.equal(call.byteLength, r.w * r.h * bpp, `${format}: ${key} tight byte length`);
      const expected = tightBytes(page, bpp, r.x, r.y, r.w, r.h);
      assert.deepEqual(call.data, expected, `${format}: ${key} tight pixel data`);
      assertBackingRect(handle, page, bpp, r.x, r.y, r.w, r.h, `${format} ${key}`);
    }
    assert.equal(up.flush().textureUploads, 0, `${format}: steady-state flush is clean`);
    up.destroyAll();
  }
});

test('M775 fallback flush: false-return retains remaining rects in order and retries identically', () => {
  const gl = createMockGL();
  const manager = createFallbackManager();
  const page = makePage(128, 64, 'r8', 1);
  const up = createGlyphAtlasUploader({ page, textureManager: manager, gl });
  up.flush();
  const handle = up.getTexture(0);
  assert.ok(handle);
  manager.calls.length = 0;

  const rects = [
    { x: 2, y: 2, w: 10, h: 6 },
    { x: 64, y: 20, w: 8, h: 8 },
    { x: 110, y: 40, w: 5, h: 5 },
  ];
  rects.forEach((r, i) => paintRect(page, 1, r.x, r.y, r.w, r.h, 0x60 + i * 23));
  for (const r of rects) up.markDirty(0, r);

  // Fail on the second updateSubTexture: first rect succeeds, second returns false.
  const origUpdate = manager.updateSubTexture.bind(manager);
  let seen = 0;
  manager.updateSubTexture = (texId, u) => {
    seen += 1;
    if (seen === 2) {
      manager.calls.push({ x: u.x, y: u.y, width: u.width, height: u.height, byteLength: u.data.byteLength, data: new Uint8Array(u.data) });
      return false;
    }
    return origUpdate(texId, u);
  };

  assert.throws(() => up.flush(), /returned false/, 'false return throws');
  assert.ok(up.getStats().pendingDirtyPages >= 1, 'unsent rects stay pending');

  // Retry: succeed, and verify the recovered rects are exactly the unsent two, with exact data.
  manager.updateSubTexture = origUpdate;
  manager.calls.length = 0;
  const retry = up.flush();
  assert.equal(retry.textureUploads, 2, 'retry uploads the remaining two rects');
  assert.equal(manager.calls.length, 2, 'retry issues two updateSubTexture calls');

  const pairs = manager.calls.map((c) => `${c.x},${c.y},${c.width},${c.height}`).sort();
  const expectedKeys = [rects[1], rects[2]].map((r) => `${r.x},${r.y},${r.w},${r.h}`).sort();
  assert.deepEqual(pairs, expectedKeys, 'retried geometry matches unsent rects exactly');

  for (const r of rects) {
    assertBackingRect(handle, page, 1, r.x, r.y, r.w, r.h, `after retry ${r.x},${r.y}`);
  }
  assert.equal(up.flush().textureUploads, 0, 'post-retry flush is clean');
  up.destroyAll();
});

test('M775 queue path: shadow dedup still skips byte-identical re-marks and picks up changed bytes (clipped rect fed directly)', () => {
  const gl = createMockGL();
  const page = makePage(64, 32, 'r8', 1);
  const handles = new Map();
  let nextId = 1;
  const pending = new Map();
  const calls = [];
  const manager = {
    createTexture(opts) {
      const id = nextId++;
      handles.set(id, { width: opts.width, height: opts.height, backing: new Uint8Array(opts.data) });
      return id;
    },
    updateSubTexture(texId, u) {
      const h = handles.get(texId);
      calls.push({ x: u.x, y: u.y, width: u.width, height: u.height, data: new Uint8Array(u.data) });
      const bpp = h.backing.length / (h.width * h.height);
      for (let row = 0; row < u.height; row += 1) {
        h.backing.set(
          u.data.subarray(row * u.width * bpp, (row + 1) * u.width * bpp),
          ((u.y + row) * h.width + u.x) * bpp,
        );
      }
      return u.width * u.height;
    },
    queueAtlasUpdate(texId, rect) {
      const list = pending.get(texId) || [];
      list.push({ x: rect.x, y: rect.y, w: rect.w, h: rect.h, page: rect.page });
      pending.set(texId, list);
      return true;
    },
    hasPendingAtlasUploads(texId) {
      if (texId === undefined) return pending.size > 0;
      const list = pending.get(texId);
      return !!(list && list.length > 0);
    },
    flushAtlasUploads(texId) {
      const list = texId === undefined ? [] : (pending.get(texId) || []);
      if (list.length === 0) return { uploaded: 0, bytes: 0 };
      let uploaded = 0;
      let bytes = 0;
      for (const r of list) {
        const src = page.data;
        const tight = new Uint8Array(r.w * r.h);
        for (let row = 0; row < r.h; row += 1) {
          for (let col = 0; col < r.w; col += 1) {
            tight[row * r.w + col] = src[(r.y + row) * page.width + r.x + col];
          }
        }
        manager.updateSubTexture(texId, { x: r.x, y: r.y, width: r.w, height: r.h, data: tight });
        uploaded += 1;
        bytes += tight.length;
      }
      pending.delete(texId);
      return { uploaded, bytes };
    },
    release(texId) { handles.delete(texId); },
    getTextureHandle(texId) { return handles.get(texId) || null; },
  };
  const up = createGlyphAtlasUploader({ page, textureManager: manager, gl });
  up.flush();
  const handle = up.getTexture(0);
  assert.ok(handle);
  calls.length = 0;

  const rect = { x: 8, y: 8, w: 12, h: 10 };
  paintRect(page, 1, rect.x, rect.y, rect.w, rect.h, 0x11);
  up.markDirty(0, rect);
  up.flush();
  assert.equal(calls.length, 1, 'first dirty rect uploads once');
  assertBackingRect(handle, page, 1, rect.x, rect.y, rect.w, rect.h, 'first upload');

  // Same bytes, re-marked: shadow matches, so no new queue/upload.
  up.markDirty(0, rect);
  up.flush();
  assert.equal(calls.length, 1, 'identical re-mark is deduped against shadow');

  // Change one byte and re-mark: must upload again with the new byte reflected.
  page.data[rect.y * page.width + rect.x] ^= 0xff;
  up.markDirty(0, rect);
  up.flush();
  assert.equal(calls.length, 2, 'changed byte triggers a new upload');
  assert.equal(calls[1].data[0], page.data[rect.y * page.width + rect.x], 'changed byte uploaded');
  assertBackingRect(handle, page, 1, rect.x, rect.y, rect.w, rect.h, 'second upload');
  up.destroyAll();
});

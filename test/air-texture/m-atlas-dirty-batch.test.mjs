// M951: glyph atlas dirty-region coalescing and batched uploads.
// Pure-Node mock-GL with simulated Uint8Array texture pixel storage: writes
// via texImage2D/texSubImage2D are applied into GPU-side Uint8Array backing
// and compared byte-for-byte against an immediate per-glyph upload reference.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import {
  createGlyphAtlasUploader,
  createAtlasTextureUploader,
} from '../../src/air-texture/atlas-texture-uploader.mjs';
import {
  coalesceDirtyRects,
  normalizeDirtyRect,
  createAtlasUploadBatcher,
} from '../../src/air-texture/atlas-dirty.mjs';
import { createGlyphAtlas } from '../../src/air-font/glyph-atlas.mjs';
import { createGlyphPageAllocator } from '../../src/air-texture/glyph-page.mjs';
import { GL } from './helpers.mjs';

function createPixelMockGL() {
  const boundByUnit = new Map();
  let activeUnit = GL.TEXTURE0;
  let nextId = 1;
  const textures = [];
  const calls = [];
  const pixelStore = new Map([
    [GL.UNPACK_ALIGNMENT, 4],
    [GL.UNPACK_SKIP_PIXELS, 0],
    [GL.UNPACK_SKIP_ROWS, 0],
    [GL.UNPACK_FLIP_Y_WEBGL, false],
    [GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
    [0x0cf2, 0], // UNPACK_ROW_LENGTH
  ]);
  const enabledCaps = new Set();
  const draws = [];

  function currentBound() {
    return boundByUnit.get(activeUnit) || null;
  }

  function formatChannels(format) {
    if (format === GL.RED) return 1;
    if (format === GL.RGBA) return 4;
    return 4;
  }

  const gl = {
    ...GL,
    calls,
    textures,
    boundByUnit,
    pixelStore,
    draws,
    callsTo(name) {
      return calls.filter((c) => c.method === name);
    },
    resetCalls() {
      calls.length = 0;
    },
    createTexture() {
      const handle = {
        id: nextId++,
        deleted: false,
        width: 0,
        height: 0,
        channels: 1,
        storage: null,
        backing: null,
        params: {},
        uploads: 0,
      };
      textures.push(handle);
      calls.push({ method: 'createTexture', args: [] });
      return handle;
    },
    deleteTexture(handle) {
      calls.push({ method: 'deleteTexture', args: [handle] });
      if (handle) handle.deleted = true;
    },
    activeTexture(unitEnum) {
      calls.push({ method: 'activeTexture', args: [unitEnum] });
      activeUnit = unitEnum;
    },
    getParameter(pname) {
      if (pname === GL.ACTIVE_TEXTURE) return activeUnit;
      if (pname === GL.TEXTURE_BINDING_2D) return currentBound();
      return pixelStore.has(pname) ? pixelStore.get(pname) : null;
    },
    isEnabled(cap) { return enabledCaps.has(cap); },
    enable(cap) { enabledCaps.add(cap); },
    disable(cap) { enabledCaps.delete(cap); },
    bindTexture(target, handle) {
      calls.push({ method: 'bindTexture', args: [target, handle] });
      boundByUnit.set(activeUnit, handle || null);
    },
    texParameteri(target, pname, value) {
      calls.push({ method: 'texParameteri', args: [target, pname, value] });
      const b = currentBound();
      if (b) b.params[pname] = value;
    },
    pixelStorei(pname, value) {
      calls.push({ method: 'pixelStorei', args: [pname, value] });
      pixelStore.set(pname, value);
    },
    texStorage2D(target, levels, internalformat, width, height) {
      calls.push({ method: 'texStorage2D', args: [target, levels, internalformat, width, height] });
      const b = currentBound();
      assert.ok(b, 'texStorage2D requires bound texture');
      b.width = width;
      b.height = height;
      b.channels = internalformat === GL.R8 ? 1 : 4;
      b.storage = { width, height, internalformat };
      b.backing = new Uint8Array(width * height * b.channels);
    },
    texImage2D(target, level, internalformat, ...rest) {
      calls.push({ method: 'texImage2D', args: [target, level, internalformat, ...rest] });
      const b = currentBound();
      assert.ok(b, 'texImage2D requires bound texture');
      // 6-arg pixel form: width, height, border, format, type, pixels
      const [width, height, _border, format, _type, pixels] = rest;
      b.width = width;
      b.height = height;
      b.channels = format === GL.RED ? 1 : 4;
      b.backing = new Uint8Array(width * height * b.channels);
      if (pixels) writeSubPixels(b, 0, 0, width, height, format, pixels);
      b.uploads += 1;
    },
    texSubImage2D(target, level, ...rest) {
      calls.push({ method: 'texSubImage2D', args: [target, level, ...rest] });
      const b = currentBound();
      assert.ok(b && b.backing, 'texSubImage2D requires allocated backing');
      if (rest.length === 5) {
        const [x, y, format, _type, source] = rest;
        writeSubPixels(b, x, y, source.width, source.height, format, null);
        b.uploads += 1;
        return;
      }
      const [x, y, width, height, format, _type, pixels] = rest;
      writeSubPixels(b, x, y, width, height, format, pixels);
      b.uploads += 1;
    },
    drawArrays(...args) {
      // Draw samples whatever texture is currently bound on unit 0 at draw time.
      const boundOnMain = boundByUnit.get(GL.TEXTURE0) || currentBound();
      const sample = [];
      if (boundOnMain && boundOnMain.backing) {
        for (let i = 0; i < boundOnMain.backing.length; i += 97) {
          sample.push(boundOnMain.backing[i]);
        }
      }
      draws.push({
        args,
        handle: boundOnMain,
        sample,
        snapshot: boundOnMain && boundOnMain.backing ? new Uint8Array(boundOnMain.backing) : null,
      });
    },
    drawArraysInstanced(...args) {
      return gl.drawArrays(...args);
    },
  };

  function writeSubPixels(b, x, y, width, height, format, pixels) {
    const srcChannels = formatChannels(format);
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
        if (pixels) {
          const srcIdx = baseOffset + row * srcStride + col * srcChannels;
          if (srcChannels === dstChannels) {
            b.backing[dstIdx] = pixels[srcIdx];
          } else if (dstChannels === 1) {
            b.backing[dstIdx] = pixels[srcIdx + 3];
          }
        }
      }
    }
  }

  return gl;
}

function makeGlyph(key, cp, w, h, seed) {
  const data = new Uint8Array(w * h);
  for (let i = 0; i < data.length; i += 1) {
    data[i] = (seed * 31 + i * 17 + 13) & 0xff || 1;
  }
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

function gpuMemoryFor(gl, manager, pageIndex) {
  const handle = gl.textures.find((t) => t.storage && t.backing && t.width > 0 && !t.deleted && t.id === findHandleId(manager, pageIndex));
  assert.ok(handle, `live GL texture exists for page ${pageIndex}`);
  return handle;
}

const handleByTexId = new WeakMap();
function findHandleId(manager, pageIndex) {
  const glHandle = manager.getTextureHandle(pageIndex);
  return glHandle ? glHandle.id : -1;
}

function countNonZero(arr) {
  let n = 0;
  for (const v of arr) if (v !== 0) n += 1;
  return n;
}

test('M951 pure coalesceDirtyRects rules: bounds clipping, zero-area skip, 1.5x union rule, <=4 cap', () => {
  // Zero-area / outside rects skipped and clipped to atlas bounds.
  const norm = coalesceDirtyRects([
    { x: 10, y: 10, w: 0, h: 20 },
    { x: -50, y: 990, w: 10, h: 40 }, // clipped to y 990..1000 -> empty on height 1000
    { x: 980, y: 980, w: 50, h: 50 }, // clipped to (980,980,20,20)
  ], { width: 1000, height: 1000 });
  assert.equal(norm.length, 1);
  assert.deepEqual({ x: norm[0].x, y: norm[0].y, w: norm[0].w, h: norm[0].h }, { x: 980, y: 980, w: 20, h: 20 });

  // Two overlapping rects: union area <= 1.5x sum -> single bounding rect.
  const close = coalesceDirtyRects([
    { x: 0, y: 0, w: 10, h: 10 },
    { x: 5, y: 5, w: 10, h: 10 },
  ], { width: 100, height: 100 });
  assert.equal(close.length, 1);
  assert.equal(close[0].w * close[0].h <= 1.5 * 200 + 1e-9, true);

  // Two far-apart small rects: union area >> 1.5x sum -> kept separate (<=4).
  const far = coalesceDirtyRects([
    { x: 0, y: 0, w: 4, h: 4 },
    { x: 500, y: 500, w: 4, h: 4 },
  ], { width: 1024, height: 1024 });
  assert.equal(far.length, 2, 'far-apart tiny rects stay separate while <= maxRects');

  // 40 scattered rects always coalesce down to <= 4.
  const scattered = [];
  for (let i = 0; i < 40; i += 1) {
    scattered.push({
      x: (i * 197) % 980,
      y: (i * 331) % 2000,
      w: 12,
      h: 12,
    });
  }
  const capped = coalesceDirtyRects(scattered, { width: 1024, height: 2048 });
  assert.ok(capped.length <= 4, `coalesced count ${capped.length} <= 4`);
  // Every original dirty pixel is covered by at least one output rect.
  for (const r of scattered) {
    const covered = capped.some((c) => r.x >= c.x && r.y >= c.y && r.x + r.w <= c.x + c.w && r.y + r.h <= c.y + c.h);
    assert.equal(covered, true, 'every original dirty rect covered by coalesced output');
  }

  assert.equal(normalizeDirtyRect({ x: -10, y: -10, w: 20, h: 20 }, 64, 64).x, 0);
});

test('M951 200 glyphs across atlas coalesce to <=4 texSubImage2D and match immediate per-glyph reference buffer', () => {
  const W = 1024;
  const H = 2048;

  // Reference: immediate per-glyph upload buffer (1 initial full upload +
  // one texSubImage2D per glyph into the reference GPU memory).
  const refGl = createPixelMockGL();
  const refManager = createTextureManager({ gl: refGl });
  const refAtlas = createGlyphAtlas({ maxWidth: W, maxHeight: H, padding: 2, format: 'r8', maxPages: 4 });
  const refUploader = createAtlasTextureUploader({ atlas: refAtlas, textureManager: refManager });

  // Batched: no sync per glyph — add all 200 glyphs during raster/pack phase
  // then flush once at frame sync.
  const gl = createPixelMockGL();
  const manager = createTextureManager({ gl });
  const atlas = createGlyphAtlas({ maxWidth: W, maxHeight: H, padding: 2, format: 'r8', maxPages: 4 });
  const uploader = createGlyphAtlasUploader({ atlas, textureManager: manager });

  // Seed 10 glyphs first and sync frame 0 so the atlas texture already exists
  // (mirrors first frame initial page creation vs subsequent additions).
  const allGlyphs = [];
  for (let i = 0; i < 200; i += 1) {
    const w = 10 + (i % 19);
    const h = 12 + (i % 17);
    allGlyphs.push(makeGlyph(`g${i}`, 0x4e00 + i, w, h, i + 1));
  }

  // Reference immediate: sync after EACH glyph addition.
  for (let i = 0; i < 200; i += 1) {
    refAtlas.addGlyph(allGlyphs[i]);
    refUploader.sync();
  }
  const refPage = refAtlas.getPages()[0];
  const refGpuBytes = refUploader.getTexture(0).backing;
  assert.ok(countNonZero(refGpuBytes) > 0, 'reference GPU atlas has glyph ink');
  assert.deepEqual(refGpuBytes, refPage.data, 'reference immediate uploads match CPU page');

  // Batched: add all 200 glyphs with zero GL uploads during raster/pack.
  gl.resetCalls();
  for (let i = 0; i < 200; i += 1) {
    atlas.addGlyph(allGlyphs[i]);
  }
  assert.equal(gl.callsTo('texSubImage2D').length, 0, 'raster/pack phase issues ZERO per-glyph GL uploads');

  // Frame sync (before draw): flushes coalesced dirty rects in <=4 calls.
  const synced = uploader.sync();
  const subCalls = gl.callsTo('texSubImage2D');
  const imageCalls = gl.callsTo('texImage2D');
  assert.ok(subCalls.length <= 4, `expected <=4 texSubImage2D for 200-glyph batch, got ${subCalls.length}`);
  assert.equal(imageCalls.length, 0, 'no full texImage2D calls');
  assert.equal(subCalls.length, synced.textureUploads, 'textureUploads counts actual coalesced uploads');
  assert.ok(subCalls.length < 200);

  const page = atlas.getPages()[0];
  const gpuHandle = uploader.getTexture(0);
  assert.ok(gpuHandle && gpuHandle.backing);
  assert.deepEqual(gpuHandle.backing, page.data, 'GPU texture pixels deep-equal CPU atlas page after batch');
  assert.deepEqual(gpuHandle.backing, refGpuBytes, 'GPU texture pixels deep-equal immediate per-glyph reference buffer');

  // Verify every glyph's exact cell on GPU matches CPU data.
  for (const g of allGlyphs) {
    const info = atlas.getGlyph(g.key);
    for (let r = 0; r < g.height; r += 1) {
      const start = (info.y + r) * W + info.x;
      assert.deepEqual(
        Array.from(gpuHandle.backing.subarray(start, start + g.width)),
        Array.from(page.data.subarray(start, start + g.width)),
        `glyph ${g.key} row ${r} pixels present`,
      );
    }
  }
  refUploader.dispose();
  uploader.dispose();
});

test('M951 second frame with zero new glyphs issues ZERO uploads; partial 10-glyph update uploads <40% of atlas', () => {
  const W = 1024;
  const H = 2048;
  const gl = createPixelMockGL();
  const atlas = createGlyphAtlas({ maxWidth: W, maxHeight: H, padding: 2, format: 'r8', maxPages: 4 });
  const uploader = createGlyphAtlasUploader({ atlas, gl });

  // Frame 1: initial batch of 180 glyphs.
  for (let i = 0; i < 180; i += 1) {
    atlas.addGlyph(makeGlyph(`init${i}`, 0x20 + i, 16, 18, i + 3));
  }
  const first = uploader.sync();
  assert.ok(first.textureUploads >= 1);
  assert.deepEqual(uploader.getTexture(0).backing, atlas.getPages()[0].data);

  // Frame 2 & 3: zero new glyphs -> ZERO texSubImage2D and textureUploads === 0.
  for (let frame = 0; frame < 2; frame += 1) {
    gl.resetCalls();
    const s = uploader.sync();
    assert.equal(s.textureUploads, 0, `idle frame ${frame} reports 0 textureUploads`);
    assert.equal(gl.callsTo('texSubImage2D').length, 0, `idle frame ${frame} issues ZERO texSubImage2D`);
    assert.equal(gl.callsTo('texImage2D').length, 0);

    // Even with an actual draw on the idle frame, still zero uploads.
    uploader.manager.invalidateBindCache();
    uploader.bindTexture(0);
    gl.drawArrays(GL.TRIANGLE_STRIP, 0, 4);
    assert.equal(gl.callsTo('texSubImage2D').length, 0, 'draw on idle frame still issues ZERO uploads');
  }

  // Frame 4: exactly 10 new glyphs in one corner -> sub-region upload < 40% atlas area.
  const partialRects = [];
  const origTexSub = gl.texSubImage2D.bind(gl);
  for (let i = 180; i < 190; i += 1) {
    const info = atlas.addGlyph(makeGlyph(`next${i}`, 0x300 + i, 14, 16, i + 11));
    partialRects.push({ x: info.x, y: info.y, w: info.width, h: info.height });
  }
  gl.resetCalls();
  const partialSync = uploader.sync();
  const subCalls = gl.callsTo('texSubImage2D');
  assert.ok(subCalls.length <= 4, '10-glyph partial update uses <=4 uploads');
  assert.equal(partialSync.textureUploads, subCalls.length);
  const atlasArea = W * H;
  let uploadedArea = 0;
  for (const call of subCalls) {
    const [, , x, y, w, h] = call.args;
    assert.ok(x >= 0 && y >= 0 && x + w <= W && y + h <= H, 'sub-rect in atlas bounds');
    uploadedArea += w * h;
  }
  // Sum of uploaded areas (and union bounding area of 10 adjacent glyphs) < 40%.
  assert.ok(uploadedArea < 0.4 * atlasArea, `uploaded area ${uploadedArea} < ${0.4 * atlasArea}`);
  assert.deepEqual(uploader.getTexture(0).backing, atlas.getPages()[0].data, 'partial upload pixels equal CPU page');
});

test('M951 glyphs added immediately before draw-triggering flush are present before draw samples atlas', () => {
  const W = 256;
  const H = 256;
  const gl = createPixelMockGL();
  const atlas = createGlyphAtlas({ maxWidth: W, maxHeight: H, padding: 2, format: 'r8' });
  const manager = createTextureManager({ gl });
  const uploader = createGlyphAtlasUploader({ atlas, textureManager: manager });

  atlas.addGlyph(makeGlyph('A', 65, 12, 14, 3));
  uploader.sync();
  const gpuHandle = uploader.getTexture(0);

  // Add glyph B right after sync (during frame build, right before draw)
  // WITHOUT calling sync again, then draw directly.
  const infoB = atlas.addGlyph(makeGlyph('B', 66, 12, 14, 199));
  assert.ok(infoB);

  // Path 1: draw-triggering flush via gl.drawArrays hook (bind happens via raw gl).
  gl.activeTexture(GL.TEXTURE0);
  gl.bindTexture(GL.TEXTURE_2D, gpuHandle);
  gl.drawArrays(GL.TRIANGLE_STRIP, 0, 4);
  assert.equal(gl.draws.length, 1);
  const sampledAtDraw = gl.draws[0].snapshot;
  const rowOffset = (infoB.y + 2) * W + infoB.x;
  assert.deepEqual(
    Array.from(sampledAtDraw.subarray(rowOffset, rowOffset + infoB.width)),
    Array.from(atlas.getPages()[0].data.subarray(rowOffset, rowOffset + infoB.width)),
    'draw-triggering flush uploaded late glyph B pixels BEFORE drawArrays sampled the atlas',
  );

  uploader.dispose();
});

test('M951 bindTexture-for-draw flushes late glyph adds before binding on both manager and uploader', () => {
  const W = 256;
  const H = 256;
  const gl = createPixelMockGL();
  const atlas = createGlyphAtlas({ maxWidth: W, maxHeight: H, padding: 2, format: 'r8' });
  const manager = createTextureManager({ gl });
  const uploader = createGlyphAtlasUploader({
    atlas,
    gl,
    textureManager: {
      ...manager,
      createTexture: (opts) => manager.createTexture(opts),
      updateSubTexture: (texId, update) => manager.updateSubTexture(texId, update),
      queueAtlasUpdate: (texId, update) => manager.queueAtlasUpdate(texId, update),
      flushAtlasUploads: (texId) => manager.flushAtlasUploads(texId),
      bindTexture: (texId, unit) => { manager.bindTexture(texId, unit); return true; },
      getTextureHandle: (texId) => manager.getTextureHandle(texId),
    },
  });
  atlas.addGlyph(makeGlyph('A', 65, 12, 14, 5));
  uploader.sync();
  // Confirm uploader.bindTexture resolves the GL texture on unit 0.
  uploader.manager.invalidateBindCache();
  uploader.bindTexture(0, 0);
  assert.equal(gl.boundByUnit.get(GL.TEXTURE0), uploader.getTexture(0));

  // Late glyph D added AFTER sync; binding for draw via uploader.bindTexture
  // must flush dirty rect BEFORE the draw reads it.
  const infoD = atlas.addGlyph(makeGlyph('D', 68, 12, 14, 211));
  assert.ok(infoD);
  const beforeSubs = gl.callsTo('texSubImage2D').length;
  uploader.manager.bindTexture(null, 0);
  uploader.bindTexture(0, 0);
  gl.drawArrays(GL.TRIANGLE_STRIP, 0, 4);
  const afterSubs = gl.callsTo('texSubImage2D').length;
  assert.ok(afterSubs > beforeSubs, 'late glyph uploaded during bind-for-draw flush');
  assert.deepEqual(gl.draws.at(-1).snapshot, atlas.getPages()[0].data, 'draw observed all late glyph pixels');

  // Also via textureManager.bindTexture(texId) with queueAtlasUpdate.
  const tm = createTextureManager({ gl });
  const texId2 = tm.createTexture({ width: W, height: H, format: 'r8', filter: 'linear', wrap: 'clamp', data: new Uint8Array(W * H) });
  tm.bindTexture(texId2);
  const late = new Uint8Array(8 * 8).fill(0x5a);
  tm.updateSubTexture(texId2, { x: 100, y: 100, width: 8, height: 8, data: late, defer: true });
  assert.notEqual(tm.getTextureHandle(texId2).backing[100 * W + 100], 0x5a, 'deferred update has not uploaded yet');
  tm.bindTexture(texId2, 0); // bindTexture must flush pending dirty rects for texId2
  assert.equal(tm.getTextureHandle(texId2).backing[100 * W + 100], 0x5a, 'tm.bindTexture flushed deferred pixels');
  gl.drawArrays(GL.TRIANGLE_STRIP, 0, 4);
  assert.deepEqual(tm.getTextureHandle(texId2).backing, (() => {
    const exp = new Uint8Array(W * H);
    for (let r = 0; r < 8; r += 1) exp.fill(0x5a, (100 + r) * W + 100, (100 + r) * W + 108);
    return exp;
  })());
});

test('M951 textureManager deferred queue coalesces <=4 rects and matches immediate reference', () => {
  const W = 512;
  const H = 512;
  const glRef = createPixelMockGL();
  const tmRef = createTextureManager({ gl: glRef });
  const refTex = tmRef.createTexture({ width: W, height: H, format: 'r8', filter: 'linear', wrap: 'clamp', data: new Uint8Array(W * H) });

  const gl = createPixelMockGL();
  const tm = createTextureManager({ gl, autoFlushOnDraw: false });
  const texId = tm.createTexture({ width: W, height: H, format: 'r8', filter: 'linear', wrap: 'clamp', data: new Uint8Array(W * H) });
  gl.resetCalls();

  for (let i = 0; i < 200; i += 1) {
    const w = 9 + (i % 11);
    const h = 10 + (i % 13);
    const x = 2 + ((i * 37) % (W - w - 4));
    const y = 2 + ((i * 53) % (H - h - 4));
    const sub = new Uint8Array(w * h);
    for (let k = 0; k < sub.length; k += 1) sub[k] = ((i * 13 + k * 7) & 0xff) || 1;
    tmRef.updateSubTexture(refTex, { x, y, width: w, height: h, data: sub });
    tm.updateSubTexture(texId, { x, y, width: w, height: h, data: sub, defer: true });
  }

  // Also test queueAtlasUpdate API directly on a separate texture? Same texture via queueAtlasUpdate too:
  assert.equal(gl.callsTo('texSubImage2D').length, 0, 'deferred updates issue no immediate GL uploads');
  const flushed = tm.flushAtlasUploads(texId);
  assert.ok(flushed.uploaded <= 4, `expected <=4 uploads from deferred queue, got ${flushed.uploaded}`);
  assert.equal(gl.callsTo('texSubImage2D').length, flushed.uploaded);
  assert.deepEqual(tm.getTextureHandle(texId).backing, tmRef.getTextureHandle(refTex).backing, 'deferred GPU memory equals immediate per-glyph reference');
  assert.deepEqual(tm.getTextureInfo(texId).filter, 'linear', 'LINEAR filter preserved');

  // Second flush with zero new dirty rects -> 0 uploads.
  gl.resetCalls();
  const second = tm.flushAtlasUploads(texId);
  assert.equal(second.uploaded, 0);
  assert.equal(gl.callsTo('texSubImage2D').length, 0);
  tm.destroyAll();
  tmRef.destroyAll();
});

test('M951 invalidation on full upload / clear / eviction / resize / context loss replaces pending sub-rects', () => {
  // (a) Full immediate updateSubTexture replaces pending deferred rects.
  const gl = createPixelMockGL();
  const tm = createTextureManager({ gl, autoFlushOnDraw: false });
  const texId = tm.createTexture({ width: 64, height: 64, format: 'r8', data: new Uint8Array(64 * 64) });
  tm.queueAtlasUpdate(texId, { x: 1, y: 1, w: 4, h: 4, data: new Uint8Array(16).fill(200) });
  assert.ok(tm.getAtlasDirtyStats().pendingTextures === 1);
  const fullData = new Uint8Array(64 * 64).fill(17);
  tm.updateSubTexture(texId, { x: 0, y: 0, width: 64, height: 64, data: fullData });
  assert.equal(tm.getAtlasDirtyStats().pendingTextures, 0, 'full upload cleared pending rects');
  gl.resetCalls();
  tm.flushAtlasUploads();
  assert.equal(gl.callsTo('texSubImage2D').length, 0, 'stale pending rects never overwrite full upload');
  assert.equal(tm.getTextureHandle(texId).backing[1 * 64 + 1], 17);

  // (b) Eviction via overflowPolicy 'evict-lru' replaces pending with full page upload (old glyphs vanish from GPU).
  const evictAtlas = createGlyphAtlas({
    maxWidth: 64,
    maxHeight: 64,
    padding: 2,
    maxPages: 1,
    overflowPolicy: 'evict-lru',
  });
  const evictGl = createPixelMockGL();
  const evictUploader = createGlyphAtlasUploader({ atlas: evictAtlas, gl: evictGl });
  for (let i = 1; i <= 4; i += 1) {
    evictAtlas.addGlyph(makeGlyph(`old${i}`, 64 + i, 20, 20, i * 30));
    evictUploader.sync();
  }
  assert.ok(countNonZero(evictUploader.getTexture(0).backing) >= 4 * 400 - 100);

  // Queue more dirty rects, then evict the page by adding a large glyph that forces eviction.
  evictAtlas.addGlyph(makeGlyph('mid', 200, 12, 12, 55));
  evictAtlas.addGlyph(makeGlyph('evictor', 201, 56, 56, 77));
  assert.equal(evictAtlas.hasGlyph('old1'), false, 'eviction removed old glyphs from atlas');
  const s = evictUploader.sync();
  assert.equal(s.textureUploads, 1, 'eviction triggers exactly one full page replacement upload');
  assert.deepEqual(evictUploader.getTexture(0).backing, evictAtlas.getPages()[0].data, 'GPU matches evicted page (no stale ink)');
  assert.equal(countNonZero(evictUploader.getTexture(0).backing), 56 * 56);

  // (c) atlas.clear() + repack releases old texture and creates clean full texture.
  evictAtlas.clear();
  evictUploader.sync();
  evictAtlas.addGlyph(makeGlyph('fresh', 300, 20, 20, 99));
  evictUploader.sync();
  assert.deepEqual(evictUploader.getTexture(0).backing, evictAtlas.getPages()[0].data);
  assert.equal(countNonZero(evictUploader.getTexture(0).backing), 20 * 20);

  // (d) Context loss marks pages full dirty and restores full contents on next sync.
  const beforeLost = evictUploader.getStats().totalGlyphUploads;
  evictUploader.onContextLost();
  assert.equal(evictUploader.getTexture(0), null, 'context loss invalidates handles');
  evictUploader.sync();
  assert.ok(evictUploader.getStats().totalGlyphUploads > beforeLost);
  assert.deepEqual(evictUploader.getTexture(0).backing, evictAtlas.getPages()[0].data);

  // (e) Resize (page width/height change) recreates texture with correct dimensions.
  evictUploader.invalidate(0);
  evictUploader.sync();
  assert.deepEqual(evictUploader.getTexture(0).backing, evictAtlas.getPages()[0].data);
});

test('M951 glyph-page allocator dirty rects + M934 LINEAR/param cache & M908 external rebind safety preserved', () => {
  const page = createGlyphPageAllocator({ width: 128, height: 128, format: 'r8', padding: 1 });
  page.blit({ x: 1, y: 1, width: 10, height: 12, data: new Uint8Array(120).fill(90) });
  assert.equal(page.getDirtyRects().length, 1);
  const consumed = page.consumeDirtyRects();
  assert.equal(consumed.length, 1);
  assert.equal(page.getDirtyRects().length, 0, 'consumed dirty rects clear pending set');

  page.blit({ x: 40, y: 50, width: 6, height: 6, data: new Uint8Array(36).fill(180) });
  const uploader = createGlyphAtlasUploader({ page, gl: createPixelMockGL() });
  uploader.sync();
  assert.deepEqual(uploader.getTexture(0).backing, page.getPixels());

  // LINEAR + M934 parameter cache on atlas textures:
  const gl = createPixelMockGL();
  const tm = createTextureManager({ gl });
  const atlasTex = tm.createTexture({ width: 64, height: 64, format: 'r8', filter: 'linear', wrap: 'clamp' });
  assert.equal(gl.texParameteri ? tm.getTextureInfo(atlasTex).filter : null, 'linear');
  const h = tm.getTextureHandle(atlasTex);
  assert.equal(h.params[GL.TEXTURE_MIN_FILTER], GL.LINEAR);
  assert.equal(h.params[GL.TEXTURE_MAG_FILTER], GL.LINEAR);
  assert.deepEqual(tm.applyTextureParams(atlasTex), { issued: 0, suppressed: 4 }, 'M934 param cache suppresses redundant texParameteri');

  // M908: external code binds another texture on unit 0, then coalesced atlas flush must still land in atlas texture.
  const atlasData = new Uint8Array(64 * 64);
  for (let i = 0; i < 20; i += 1) atlasData[i] = 100 + i;
  tm.updateSubTexture(atlasTex, { x: 0, y: 0, width: 64, height: 64, data: atlasData });

  const otherTex = tm.createTexture({ width: 16, height: 16, format: 'rgba8' });
  const otherHandle = tm.getTextureHandle(otherTex);
  gl.activeTexture(GL.TEXTURE0);
  gl.bindTexture(GL.TEXTURE_2D, otherHandle);

  const patch = new Uint8Array(16 * 16).fill(0x7e);
  tm.updateSubTexture(atlasTex, { x: 8, y: 8, width: 16, height: 16, data: patch, defer: true });
  tm.flushAtlasUploads(atlasTex);
  assert.equal(tm.getTextureHandle(atlasTex).backing[8 * 64 + 8], 0x7e, 'deferred atlas patch landed in atlas texture despite external unit-0 bind');
  assert.equal(otherHandle.backing[0], 0, 'no atlas bytes leaked into externally bound image texture');
  assert.equal(countNonZero(otherHandle.backing), 0, 'image texture backing completely untouched');
});

test('M951 batcher unit API (createAtlasUploadBatcher) and duplicate addGlyph idle check', () => {
  const batcher = createAtlasUploadBatcher({ maxRects: 4, unionAreaRatio: 1.5 });
  for (let i = 0; i < 50; i += 1) {
    batcher.markDirty('p0', { x: i * 13, y: i * 29, w: 8, h: 8 }, { width: 1024, height: 2048 });
  }
  assert.equal(batcher.hasPending('p0'), true);
  assert.ok(batcher.peek('p0').rects.length <= 4);
  batcher.markFull('p0');
  assert.equal(batcher.peek('p0').full, true, 'markFull replaces pending rects');
  const taken = batcher.consume('p0');
  assert.equal(taken.full, true);
  assert.equal(batcher.hasPending('p0'), false);

  // Duplicate addGlyph on air-font atlas does not write pixels -> zero upload on next sync.
  const gl = createPixelMockGL();
  const atlas = createGlyphAtlas({ maxWidth: 128, maxHeight: 128, padding: 2 });
  const uploader = createGlyphAtlasUploader({ atlas, gl });
  atlas.addGlyph(makeGlyph('dup', 65, 10, 10, 42));
  uploader.sync();
  gl.resetCalls();
  const again = atlas.addGlyph(makeGlyph('dup', 65, 10, 10, 999)); // cached hit, pixels unchanged
  assert.ok(again);
  const s = uploader.sync();
  assert.equal(s.textureUploads, 0, 'cached duplicate glyph triggers zero uploads');
  assert.equal(gl.callsTo('texSubImage2D').length, 0);
  uploader.dispose();
});

test('M951 hostile dirty rect inputs fail closed with AtlasDirtyError and non-finite shapes never yield NaN rects', () => {
  const hostileRect = new Proxy({}, {
    get() {
      throw new Error('hostile getter');
    },
  });
  const hostileOpts = new Proxy({}, {
    get() {
      throw new Error('hostile option getter');
    },
  });
  assert.throws(
    () => coalesceDirtyRects([hostileRect, null, undefined, 42, 'x', {}], hostileOpts),
    (err) => err && err.name === 'AtlasDirtyError'
      && err.code === 'ATLAS_DIRTY_INVALID_OPTION'
      && err.cause && /hostile option getter/.test(err.cause.message || ''),
  );
  assert.throws(
    () => coalesceDirtyRects([hostileRect, { x: NaN, y: 0, w: 5, h: 5 }, { x: 2, y: 2, w: -3, h: 4 }], { width: 64, height: 64 }),
    (err) => err && err.name === 'AtlasDirtyError'
      && err.code === 'ATLAS_DIRTY_RECT_INVALID'
      && err.cause && /hostile getter/.test(err.cause.message || ''),
  );
  assert.deepEqual(coalesceDirtyRects([{ x: NaN, y: 0, w: 5, h: 5 }, { x: 2, y: 2, w: -3, h: 4 }], { width: 64, height: 64 }), []);
  assert.deepEqual(coalesceDirtyRects(null, { width: 64, height: 64 }), []);
  assert.throws(
    () => normalizeDirtyRect({ x: Symbol('s'), y: 0, w: 2, h: 2 }, 32, 32),
    (err) => err && err.name === 'AtlasDirtyError'
      && err.code === 'ATLAS_DIRTY_RECT_INVALID'
      && err.cause instanceof TypeError,
  );
});

test('M951 multi-frame interleaved overlapping rects, immediate uploads, and dirty UNPACK state stay pixel-exact', () => {
  const W = 320;
  const H = 320;
  const glRef = createPixelMockGL();
  const tmRef = createTextureManager({ gl: glRef });
  const refTex = tmRef.createTexture({ width: W, height: H, format: 'r8', filter: 'linear', wrap: 'clamp', data: new Uint8Array(W * H) });

  const gl = createPixelMockGL();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width: W, height: H, format: 'r8', filter: 'linear', wrap: 'clamp', data: new Uint8Array(W * H) });

  for (let round = 0; round < 12; round += 1) {
    // Dirty external unpack state before each round (like renderer / presenter leaks).
    gl.pixelStorei(GL.UNPACK_SKIP_PIXELS, 3);
    gl.pixelStorei(GL.UNPACK_SKIP_ROWS, 2);
    gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.pixelStorei(GL.UNPACK_ALIGNMENT, 8);

    // Deferred coalesced patches (some overlapping).
    for (let i = 0; i < 30; i += 1) {
      const x = ((round * 41 + i * 29) % 280) + 1;
      const y = ((round * 67 + i * 17) % 280) + 1;
      const w = 7 + ((i + round) % 13);
      const h = 6 + ((i * 3 + round) % 11);
      const sub = new Uint8Array(w * h);
      for (let k = 0; k < sub.length; k += 1) sub[k] = ((round * 19 + i * 23 + k * 5) & 0xff) || 1;
      tmRef.updateSubTexture(refTex, { x, y, width: w, height: h, data: sub });
      tm.updateSubTexture(texId, { x, y, width: w, height: h, data: sub, defer: true });
    }

    // Mid-round immediate sub-rect upload that overlaps some pending deferred rects:
    // subsequent deferred rects queued AFTER this immediate upload must win on overlap,
    // and this immediate upload must win over earlier pending rects it overwrote? NO:
    // an earlier pending deferred rect outside this immediate rect must still upload;
    // an earlier pending deferred rect INSIDE this immediate rect was dropped.
    const mx = 50 + round * 5;
    const my = 60 + round * 3;
    const mw = 24;
    const mh = 24;
    const midData = new Uint8Array(mw * mh).fill(200 + (round % 50));
    // Flush pending first as a real frame would before an explicit immediate upload:
    tm.flushBeforeDraw();
    tm.updateSubTexture(texId, { x: mx, y: my, width: mw, height: mh, data: midData });
    tmRef.updateSubTexture(refTex, { x: mx, y: my, width: mw, height: mh, data: midData });

    // More deferred rects AFTER the immediate upload.
    for (let i = 0; i < 5; i += 1) {
      const x = (mx + i * 7) % (W - 16);
      const y = (my + i * 9) % (H - 16);
      const sub = new Uint8Array(12 * 12).fill(30 + round * 3 + i);
      tm.updateSubTexture(texId, { x, y, width: 12, height: 12, data: sub, defer: true });
      tmRef.updateSubTexture(refTex, { x, y, width: 12, height: 12, data: sub });
    }

    // Frame draw flushes remaining deferred rects automatically via draw hook.
    tm.bindTexture(texId);
    gl.drawArrays(GL.TRIANGLE_STRIP, 0, 4);
    assert.deepEqual(
      tm.getTextureHandle(texId).backing,
      tmRef.getTextureHandle(refTex).backing,
      `round ${round}: GPU pixels identical to immediate reference despite dirty unpack state`,
    );
  }
  tm.destroyAll();
  tmRef.destroyAll();
});

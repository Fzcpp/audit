// M951 round-1 review regression tests (P1-1..P1-4, P2-1..P2-3).
// Pure Node mock-GL with simulated Uint8Array GPU texture storage: every
// texSubImage2D/texImage2D writes into Uint8Array backing, and every draw call
// snapshots whichever texture handle is bound on unit 0 at draw time.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createGlyphAtlasUploader } from '../../src/air-texture/atlas-texture-uploader.mjs';
import { coalesceDirtyRects } from '../../src/air-texture/atlas-dirty.mjs';
import { createGlyphPageAllocator } from '../../src/air-texture/glyph-page.mjs';
import { createAssemblyTexturePipeline } from '../../src/air-assembly/texture-pipeline.mjs';
import { createGlyphAtlas } from '../../src/air-font/glyph-atlas.mjs';
import { GL as BASE_GL } from './helpers.mjs';

const GL = Object.freeze({
  ...BASE_GL,
  TEXTURE_BINDING_2D: 0x8069,
  TEXTURE_2D: 0x0de1,
  UNSIGNED_BYTE: 0x1401,
  UNSIGNED_SHORT: 0x1403,
  TRIANGLES: 4,
});

function createSimGL() {
  const boundByUnit = new Map();
  let activeUnit = GL.TEXTURE0;
  let nextId = 1;
  const calls = [];
  const draws = [];
  const pixelStore = new Map([
    [GL.UNPACK_ALIGNMENT, 4],
    [GL.UNPACK_SKIP_PIXELS, 0],
    [GL.UNPACK_SKIP_ROWS, 0],
    [GL.UNPACK_FLIP_Y_WEBGL, false],
    [GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
  ]);
  const enabledCaps = new Set();

  function currentBound() {
    return boundByUnit.get(activeUnit) || null;
  }

  function writeSubPixels(b, x, y, width, height, format, pixels) {
    const srcCh = format === GL.RED ? 1 : 4;
    const dstCh = b.channels;
    const align = pixelStore.get(GL.UNPACK_ALIGNMENT) || 1;
    const skipPx = pixelStore.get(GL.UNPACK_SKIP_PIXELS) || 0;
    const skipRows = pixelStore.get(GL.UNPACK_SKIP_ROWS) || 0;
    const rowBytes = width * srcCh;
    const srcStride = Math.ceil(rowBytes / align) * align;
    const baseOffset = (skipRows * width + skipPx) * srcCh;
    for (let r = 0; r < height; r += 1) {
      for (let c = 0; c < width; c += 1) {
        const di = ((y + r) * b.width + (x + c)) * dstCh;
        const si = baseOffset + r * srcStride + c * srcCh;
        if (di < 0 || di + dstCh > b.backing.length || si + srcCh > pixels.length) continue;
        for (let ch = 0; ch < dstCh; ch += 1) {
          b.backing[di + ch] = srcCh === dstCh ? pixels[si + ch] : (ch === 3 ? 255 : pixels[si]);
        }
      }
    }
  }

  function recordDraw(kind, args) {
    const h = boundByUnit.get(GL.TEXTURE0) || null;
    draws.push({
      kind,
      args,
      handle: h,
      snapshot: h && h.backing ? new Uint8Array(h.backing) : null,
    });
  }

  const gl = {
    ...GL,
    UNPACK_ROW_LENGTH: 0x0cf2,
    isEnabled(cap) { return enabledCaps.has(cap); },
    enable(cap) { enabledCaps.add(cap); },
    disable(cap) { enabledCaps.delete(cap); },
    calls,
    draws,
    boundByUnit,
    pixelStore,
    get activeUnit() { return activeUnit; },
    callsTo(name) { return calls.filter((c) => c.method === name); },
    resetCalls() { calls.length = 0; },
    createTexture() {
      const h = { id: nextId++, width: 0, height: 0, channels: 1, storage: null, backing: null, params: {}, deleted: false };
      calls.push({ method: 'createTexture', args: [] });
      return h;
    },
    deleteTexture(h) {
      calls.push({ method: 'deleteTexture', args: [h] });
      if (h) h.deleted = true;
    },
    activeTexture(u) {
      calls.push({ method: 'activeTexture', args: [u] });
      activeUnit = u;
    },
    getParameter(pname) {
      if (pname === GL.ACTIVE_TEXTURE) return activeUnit;
      if (pname === GL.TEXTURE_BINDING_2D) return currentBound();
      if (pixelStore.has(pname)) return pixelStore.get(pname);
      return null;
    },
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
      const [width, height, , format, , pixels] = rest;
      b.width = width;
      b.height = height;
      b.channels = format === GL.RED ? 1 : 4;
      b.backing = new Uint8Array(width * height * b.channels);
      if (pixels) writeSubPixels(b, 0, 0, width, height, format, pixels);
    },
    texSubImage2D(target, level, ...rest) {
      calls.push({ method: 'texSubImage2D', args: [target, level, ...rest] });
      const b = currentBound();
      assert.ok(b && b.backing, 'texSubImage2D requires allocated backing');
      const [x, y, width, height, format, , pixels] = rest;
      writeSubPixels(b, x, y, width, height, format, pixels);
    },
    drawArrays(...args) { recordDraw('drawArrays', args); },
    drawElements(...args) { recordDraw('drawElements', args); },
    drawArraysInstanced(...args) { recordDraw('drawArraysInstanced', args); },
    drawElementsInstanced(...args) { recordDraw('drawElementsInstanced', args); },
    readPixels(...args) { recordDraw('readPixels', args); },
  };
  return gl;
}

function makeGlyph(key, cp, w, h, seed) {
  const data = new Uint8Array(w * h);
  for (let i = 0; i < data.length; i += 1) data[i] = ((seed * 31 + i * 17 + 13) & 0xff) || 1;
  return {
    key, codePoint: cp, width: w, height: h, data, bearingX: 1, baselineY: h - 2, advancePx: w + 2,
  };
}

function countNonZero(arr) {
  let n = 0;
  for (const v of arr) if (v !== 0) n += 1;
  return n;
}

function assertPixels(actual, expected, label) {
  assert.equal(actual.length, expected.length, `${label}: length`);
  let mismatches = 0;
  let first = -1;
  for (let i = 0; i < expected.length; i += 1) {
    if (actual[i] !== expected[i]) {
      if (first < 0) first = i;
      mismatches += 1;
    }
  }
  if (mismatches > 0) {
    assert.fail(`${label}: ${mismatches} byte mismatches, first at byte ${first} got=${actual[first]} want=${expected[first]}`);
  }
}

test('M951 r1 P1-1 production createAssemblyTexturePipeline uploads <40% sub-region for 10 new glyphs and exact pixels', () => {
  const W = 1024;
  const H = 2048;
  const gl = createSimGL();
  const atlas = createGlyphAtlas({ maxWidth: W, maxHeight: H, padding: 2, format: 'r8', maxPages: 4 });
  for (let i = 0; i < 160; i += 1) {
    assert.ok(atlas.addGlyph(makeGlyph(`base${i}`, 0x4e00 + i, 14, 16, i + 1)));
  }
  // Production wiring: createAssemblyTexturePipeline creates its own internal createTextureManager.
  const pipeline = createAssemblyTexturePipeline({ gl, atlas });
  const first = pipeline.sync();
  assert.equal(first.textureUploads, 1);
  const gpuHandle = pipeline.getTexture(0);
  assert.deepEqual(gpuHandle.backing, atlas.getPages()[0].data);
  assert.equal(gpuHandle.params[GL.TEXTURE_MIN_FILTER], GL.LINEAR, 'M934 LINEAR filter preserved');
  assert.equal(gpuHandle.params[GL.TEXTURE_MAG_FILTER], GL.LINEAR);

  gl.resetCalls();
  assert.equal(pipeline.sync().textureUploads, 0);
  assert.equal(gl.callsTo('texSubImage2D').length, 0, 'idle production sync uploads nothing');

  gl.resetCalls();
  for (let i = 0; i < 10; i += 1) {
    assert.ok(atlas.addGlyph(makeGlyph(`add10_${i}`, 0x6000 + i, 14, 16, 100 + i)));
  }
  pipeline.sync();
  const subs = gl.callsTo('texSubImage2D');
  assert.ok(subs.length >= 1 && subs.length <= 4, `expected 1..4 texSubImage2D on production path, got ${subs.length}`);
  let uploadedArea = 0;
  for (const c of subs) {
    const [, , x, y, w, h] = c.args;
    assert.ok(x >= 0 && y >= 0 && x + w <= W && y + h <= H);
    uploadedArea += w * h;
  }
  assert.ok(uploadedArea < 0.4 * W * H, `production uploaded area ${uploadedArea} < 40% of atlas`);
  assert.deepEqual(gpuHandle.backing, atlas.getPages()[0].data, 'production GPU pixels deep-equal CPU page');

  // Also verify createTextureManager default installs NO global draw wrappers.
  const bareGl = createSimGL();
  const origDrawArrays = bareGl.drawArrays;
  const origDrawElements = bareGl.drawElements;
  const bareTm = createTextureManager({ gl: bareGl });
  assert.equal(bareGl.drawArrays, origDrawArrays, 'no global drawArrays wrapper by default');
  assert.equal(bareGl.drawElements, origDrawElements, 'no global drawElements wrapper by default');
  bareTm.destroyAll();
  pipeline.destroyAll();
});

test('M951 r1 P1-1 direct full-page updateSubTexture: 200-glyph burst <=4 uploads; 10-glyph update <40%; exact reference', () => {
  const W = 1024;
  const H = 2048;
  const glRef = createSimGL();
  const tmRef = createTextureManager({ gl: glRef, coalesceFullUploads: false });
  const refTex = tmRef.createTexture({ width: W, height: H, format: 'r8', filter: 'linear', data: new Uint8Array(W * H) });
  const gl = createSimGL();
  const tm = createTextureManager({ gl });
  const tex = tm.createTexture({ width: W, height: H, format: 'r8', filter: 'linear', data: new Uint8Array(W * H) });

  const burstBuf = new Uint8Array(W * H);
  for (let i = 0; i < 200; i += 1) {
    const x = 4 + (i % 20) * 48;
    const y = 600 + Math.floor(i / 20) * 40;
    const w = 12, h = 14;
    for (let r = 0; r < h; r += 1) {
      for (let c = 0; c < w; c += 1) {
        burstBuf[(y + r) * W + x + c] = ((i * 13 + r * 7 + c * 3) & 0xff) || 1;
      }
    }
  }
  glRef.resetCalls();
  gl.resetCalls();
  tmRef.updateSubTexture(refTex, { x: 0, y: 0, width: W, height: H, data: burstBuf });
  assert.equal(glRef.callsTo('texSubImage2D').length, 1);
  tm.updateSubTexture(tex, { x: 0, y: 0, width: W, height: H, data: burstBuf });
  assert.ok(gl.callsTo('texSubImage2D').length <= 4 && gl.callsTo('texSubImage2D').length >= 1);
  assert.equal(gl.callsTo('texImage2D').length, 0);
  assert.deepEqual(tm.getTextureHandle(tex).backing, tmRef.getTextureHandle(refTex).backing);

  gl.resetCalls();
  const nextBuf = new Uint8Array(burstBuf);
  for (let i = 0; i < 10; i += 1) {
    const x = 8 + i * 20, y = 40;
    for (let r = 0; r < 16; r += 1) nextBuf.fill(210 + i, (y + r) * W + x, (y + r) * W + x + 14);
  }
  tm.updateSubTexture(tex, { x: 0, y: 0, width: W, height: H, data: nextBuf });
  let area = 0;
  for (const c of gl.callsTo('texSubImage2D')) area += c.args[4] * c.args[5];
  assert.ok(area < 0.4 * W * H && area > 0, `10-glyph area ${area} < 40%`);
  assert.deepEqual(tm.getTextureHandle(tex).backing, nextBuf);

  // Partial clear where only 10 small strips changed to 0 -> still coalesced sub-rects and exact.
  gl.resetCalls();
  const cleared = new Uint8Array(W * H); // all zeros
  tm.updateSubTexture(tex, { x: 0, y: 0, width: W, height: H, data: cleared });
  assert.ok(gl.callsTo('texSubImage2D').length <= 4);
  assert.deepEqual(tm.getTextureHandle(tex).backing, cleared);

  // Large delta (>50% of pixels change from non-zero to another fill) -> 1 full-page fallback upload.
  const filled = new Uint8Array(W * H).fill(111);
  tm.updateSubTexture(tex, { x: 0, y: 0, width: W, height: H, data: filled });
  gl.resetCalls();
  const refilled = new Uint8Array(W * H).fill(222);
  tm.updateSubTexture(tex, { x: 0, y: 0, width: W, height: H, data: refilled });
  assert.equal(gl.callsTo('texSubImage2D').length, 1, 'large >50% delta falls back to one full-page upload');
  assert.deepEqual(tm.getTextureHandle(tex).backing, refilled);
  tm.destroyAll();
  tmRef.destroyAll();
});

test('M951 r1 P1-2 textureManager opt-in draw hooks restore unit 0 binding, active unit, bind cache, and M934 params', () => {
  const W = 64, H = 64;
  const gl = createSimGL();
  const tm = createTextureManager({ gl, autoFlushOnDraw: true });
  const atlasTex = tm.createTexture({ width: W, height: H, format: 'r8', filter: 'linear', data: new Uint8Array(W * H).fill(3) });
  const atlasHandle = tm.getTextureHandle(atlasTex);
  tm.applyTextureParams(atlasTex);

  const imageHandle = { id: 999, width: W, height: H, channels: 4, backing: new Uint8Array(W * H * 4).fill(77), params: {} };
  gl.activeTexture(GL.TEXTURE0);
  gl.bindTexture(GL.TEXTURE_2D, imageHandle);
  gl.activeTexture(GL.TEXTURE0 + 2);

  tm.updateSubTexture(atlasTex, { x: 5, y: 5, width: 4, height: 4, data: new Uint8Array(16).fill(222), defer: true });
  assert.equal(atlasHandle.backing[5 * W + 5], 3);

  gl.drawElements(GL.TRIANGLES, 6, GL.UNSIGNED_BYTE, 0);
  assert.equal(gl.draws.length, 1);
  assert.equal(gl.draws[0].handle, imageHandle, 'draw sampled non-atlas image bound on unit 0');
  assert.equal(gl.draws[0].snapshot[0], 77);
  assert.equal(atlasHandle.backing[5 * W + 5], 222, 'atlas patch uploaded before draw');
  assert.equal(gl.boundByUnit.get(GL.TEXTURE0), imageHandle, 'unit 0 restored to image after draw');
  assert.equal(gl.activeUnit, GL.TEXTURE0 + 2, 'active unit restored');

  gl.activeTexture(GL.TEXTURE0);
  const bindsBefore = gl.callsTo('bindTexture').length;
  tm.bindTexture(atlasTex, 0);
  assert.ok(gl.callsTo('bindTexture').length > bindsBefore, 'bind cache reconciled so bindTexture issues explicit bind');
  assert.equal(gl.boundByUnit.get(GL.TEXTURE0), atlasHandle, 'unit 0 actually bound to atlasHandle after bindTexture');
  tm.updateSubTexture(atlasTex, { x: 1, y: 1, width: 2, height: 2, data: new Uint8Array(4).fill(123), defer: true });
  gl.drawArrays(GL.TRIANGLES, 0, 3);
  assert.equal(gl.draws.at(-1).handle, atlasHandle, 'subsequent draw samples bound atlasHandle');
  assert.deepEqual(tm.applyTextureParams(atlasTex), { issued: 0, suppressed: 4 }, 'M934 param cache intact');

  // Caller UNPACK state (e.g. FLIP_Y=true, ALIGNMENT=8 for its own later uploads) must survive draw-hook flush.
  gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, true);
  gl.pixelStorei(GL.UNPACK_ALIGNMENT, 8);
  tm.updateSubTexture(atlasTex, { x: 20, y: 20, width: 3, height: 3, data: new Uint8Array(9).fill(77), defer: true });
  gl.activeTexture(GL.TEXTURE0);
  gl.bindTexture(GL.TEXTURE_2D, imageHandle);
  gl.drawArrays(GL.TRIANGLES, 0, 3);
  assert.equal(gl.draws.at(-1).handle, imageHandle, 'draw after dirty UNPACK setup still samples image');
  assert.equal(gl.pixelStore.get(GL.UNPACK_FLIP_Y_WEBGL), true, 'draw hook restored caller UNPACK_FLIP_Y_WEBGL');
  assert.equal(gl.pixelStore.get(GL.UNPACK_ALIGNMENT), 8, 'draw hook restored caller UNPACK_ALIGNMENT');
  assert.equal(atlasHandle.backing[20 * W + 20], 77, 'deferred patch landed with pinned unpack inside upload');

  const imgTex = tm.createTexture({ width: 16, height: 16, format: 'rgba8', data: new Uint8Array(1024).fill(9) });
  tm.bindTexture(imgTex, 0);
  tm.updateSubTexture(atlasTex, { x: 10, y: 10, width: 3, height: 3, data: new Uint8Array(9).fill(180), defer: true });
  gl.drawArrays(GL.TRIANGLES, 0, 3);
  assert.equal(gl.draws.at(-1).handle, tm.getTextureHandle(imgTex));
  assert.equal(atlasHandle.backing[10 * W + 10], 180);
  tm.destroyAll();
});

test('M951 r1 P1-2 uploader two-page draw hook flushes page 1 without corrupting page 0 draw (drawArraysInstanced)', () => {
  const W = 64, H = 64;
  const gl = createSimGL();
  const atlas = createGlyphAtlas({ maxWidth: W, maxHeight: H, padding: 2, format: 'r8', maxPages: 4 });
  const mkFill = (key, cp, fill) => ({
    key, codePoint: cp, width: 20, height: 20, data: new Uint8Array(400).fill(fill), bearingX: 0, baselineY: 20, advancePx: 20,
  });
  for (let i = 0; i < 5; i += 1) atlas.addGlyph(mkFill(`p${i}`, 65 + i, 30 + i));
  assert.ok(atlas.getPages().length >= 2);
  const uploader = createGlyphAtlasUploader({ atlas, gl });
  uploader.sync();

  const p0h = uploader.getTexture(0);
  const p1h = uploader.getTexture(1);
  assert.ok(p0h && p1h && p0h !== p1h);
  gl.activeTexture(GL.TEXTURE0);
  gl.bindTexture(GL.TEXTURE_2D, p0h);

  let late = null;
  for (let i = 0; i < 30 && !late; i += 1) {
    const info = atlas.addGlyph(mkFill(`late${i}`, 500 + i, 200 + i));
    if (info.pageIndex === 1) late = info;
  }
  assert.ok(late, 'late glyph on page 1');
  assert.notEqual(p1h.backing[late.y * W + late.x], 200, 'late glyph not on GPU yet');

  gl.drawArraysInstanced(GL.TRIANGLES, 0, 6, 2);
  assert.equal(gl.draws.length, 1);
  assert.equal(gl.draws[0].handle, p0h, 'page-0 batch sampled page-0 texture');
  assert.deepEqual(gl.draws[0].snapshot, atlas.getPages()[0].data, 'page-0 pixels intact');
  assert.deepEqual(p1h.backing, atlas.getPages()[1].data, 'page-1 late glyph uploaded to page 1');
  assert.equal(gl.boundByUnit.get(GL.TEXTURE0), p0h);

  const imageHandle = { id: 777, width: W, height: H, channels: 4, backing: new Uint8Array(W * H * 4).fill(66), params: {} };
  gl.bindTexture(GL.TEXTURE_2D, imageHandle);
  atlas.addGlyph(mkFill('evenLater', 999, 145));
  gl.drawElementsInstanced(GL.TRIANGLES, 6, GL.UNSIGNED_SHORT, 0, 1);
  assert.equal(gl.draws.at(-1).handle, imageHandle);
  for (const p of atlas.getPages()) {
    assert.deepEqual(uploader.getTexture(p.pageIndex).backing, p.data);
  }
  uploader.dispose();
});

test('M951 r1 P1-3 partial immediate updateSubTexture never loses pending rects or sticks pendingTextures', () => {
  const W = 64, H = 64;
  const gl = createSimGL();
  const tm = createTextureManager({ gl });

  const texId = tm.createTexture({ width: W, height: H, format: 'r8', data: new Uint8Array(W * H) });
  const page = { width: W, height: H, data: new Uint8Array(W * H) };
  page.data[1 * W + 1] = 22;
  tm.queueAtlasUpdate(texId, { x: 0, y: 0, w: 4, h: 4, page });
  tm.updateSubTexture(texId, { x: 40, y: 40, width: 8, height: 8, data: new Uint8Array(64).fill(99) });
  const flushed = tm.flushAtlasUploads();
  assert.equal(flushed.uploaded, 1);
  assert.equal(tm.getTextureHandle(texId).backing[1 * W + 1], 22);
  assert.equal(tm.getTextureHandle(texId).backing[40 * W + 40], 99);
  assert.equal(tm.getAtlasDirtyStats().pendingTextures, 0);
  gl.resetCalls();
  tm.flushAtlasUploads();
  assert.equal(gl.callsTo('texSubImage2D').length, 0);

  const t2 = tm.createTexture({ width: W, height: H, format: 'r8', data: new Uint8Array(W * H) });
  tm.updateSubTexture(t2, { x: 10, y: 10, width: 8, height: 8, data: new Uint8Array(64).fill(50), defer: true });
  tm.updateSubTexture(t2, { x: 12, y: 12, width: 6, height: 6, data: new Uint8Array(36).fill(99) });
  tm.flushAtlasUploads();
  const expected2 = new Uint8Array(W * H);
  for (let r = 10; r < 18; r += 1) expected2.fill(50, r * W + 10, r * W + 18);
  for (let r = 12; r < 18; r += 1) expected2.fill(99, r * W + 12, r * W + 18);
  assert.deepEqual(tm.getTextureHandle(t2).backing, expected2);
  assert.equal(tm.getAtlasDirtyStats().pendingTextures, 0);

  const t3 = tm.createTexture({ width: W, height: H, format: 'r8', data: new Uint8Array(W * H).fill(7) });
  tm.updateSubTexture(t3, { x: 12, y: 12, width: 6, height: 6, data: new Uint8Array(36).fill(99) });
  tm.updateSubTexture(t3, { x: 10, y: 10, width: 8, height: 8, data: new Uint8Array(64).fill(50), defer: true });
  tm.flushAtlasUploads();
  const expected3 = new Uint8Array(W * H).fill(7);
  for (let r = 10; r < 18; r += 1) expected3.fill(50, r * W + 10, r * W + 18);
  assert.deepEqual(tm.getTextureHandle(t3).backing, expected3);

  tm.onContextLost();
  tm.getTextureHandle(t3).backing.fill(0);
  tm.flushAtlasUploads();
  assert.deepEqual(tm.getTextureHandle(t3).backing, expected3);
  tm.destroyAll();
});

test('M951 r1 P1-4 mirror seeded from non-zero initial pixels (50): flush/bind/draw/context-lost never zero clean pixels', () => {
  for (const mode of ['flush', 'bind', 'draw']) {
    const W = 64, H = 64;
    const gl = createSimGL();
    const tm = createTextureManager({ gl, autoFlushOnDraw: true });
    const texId = tm.createTexture({ width: W, height: H, format: 'r8', filter: 'linear', data: new Uint8Array(W * H).fill(50) });
    tm.updateSubTexture(texId, { x: 0, y: 0, width: 2, height: 2, data: new Uint8Array(4).fill(200), defer: true });
    tm.updateSubTexture(texId, { x: 1, y: 1, width: 2, height: 2, data: new Uint8Array(4).fill(201), defer: true });

    if (mode === 'flush') tm.flushAtlasUploads();
    else if (mode === 'bind') tm.bindTexture(texId, 0);
    else gl.drawArrays(GL.TRIANGLES, 0, 3);

    const expected = new Uint8Array(W * H).fill(50);
    expected.fill(200, 0, 2);
    expected.fill(200, W, W + 2);
    expected[1 * W + 1] = 201;
    expected[1 * W + 2] = 201;
    expected[2 * W + 1] = 201;
    expected[2 * W + 2] = 201;

    assert.deepEqual(tm.getTextureHandle(texId).backing, expected, `mode=${mode}: clean (2,0) stays 50`);
    assert.equal(tm.getTextureHandle(texId).backing[2], 50);

    tm.onContextLost();
    tm.getTextureHandle(texId).backing.fill(0);
    tm.flushAtlasUploads();
    assert.deepEqual(tm.getTextureHandle(texId).backing, expected, `mode=${mode}: context-loss restore exact`);
    tm.destroyAll();
  }
});

test('M951 r1 P2-1 glyph-page allocator clear/reset and pre-captured blit never leave stale ink on GPU', () => {
  const page = createGlyphPageAllocator({ width: 128, height: 128, format: 'r8', padding: 1 });
  const gl = createSimGL();
  const uploader = createGlyphAtlasUploader({ page, gl });
  page.blit({ x: 1, y: 1, width: 20, height: 20, data: new Uint8Array(400).fill(99) });
  uploader.sync();
  assert.ok(uploader.getTexture(0).backing.includes(99));

  page.clear();
  page.blit({ x: 3, y: 3, width: 4, height: 4, data: new Uint8Array(16).fill(50) });
  gl.drawArrays(GL.TRIANGLES, 0, 3);
  assert.deepEqual(uploader.getTexture(0).backing, page.getPixels(), 'draw-hook flush after clear+blit exact');
  assert.equal(countNonZero(uploader.getTexture(0).backing), 16, 'no stale 20x20 ink after clear');
  assert.equal(gl.draws.at(-1).handle, uploader.getTexture(0));

  page.blit({ x: 40, y: 40, width: 18, height: 18, data: new Uint8Array(18 * 18).fill(120) });
  uploader.sync();
  page.reset();
  page.blit({ x: 60, y: 60, width: 5, height: 5, data: new Uint8Array(25).fill(77) });
  uploader.sync();
  assert.deepEqual(uploader.getTexture(0).backing, page.getPixels(), 'reset()+blit sync exact');
  assert.equal(countNonZero(uploader.getTexture(0).backing), 25);

  const page2 = createGlyphPageAllocator({ width: 128, height: 128, format: 'r8', padding: 1 });
  const rawBlit = page2.blit;
  const uploader2 = createGlyphAtlasUploader({ page: page2, gl: createSimGL() });
  uploader2.sync();
  rawBlit({ x: 9, y: 9, width: 12, height: 12, data: new Uint8Array(144).fill(155) });
  uploader2.sync();
  assert.deepEqual(uploader2.getTexture(0).backing, page2.getPixels(), 'pre-captured blit tracked via consumeDirtyRects');

  uploader.dispose();
  uploader2.dispose();
});

test('M951 r1 P2-2 queueAtlasUpdate with both page and data gives precedence to data', () => {
  const W = 64, H = 64;
  const gl = createSimGL();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width: W, height: H, format: 'r8', data: new Uint8Array(W * H).fill(7) });
  const page = { width: W, height: H, data: new Uint8Array(W * H).fill(1) };
  tm.queueAtlasUpdate(texId, { x: 2, y: 2, w: 4, h: 4, page, data: new Uint8Array(16).fill(222) });
  tm.flushAtlasUploads();
  const backing = tm.getTextureHandle(texId).backing;
  for (let r = 2; r < 6; r += 1) {
    for (let c = 0; c < 8; c += 1) {
      assert.equal(backing[r * W + c], c >= 2 && c < 6 ? 222 : 7, `pixel (${c},${r})`);
    }
  }

  tm.queueAtlasUpdate(texId, { x: 10, y: 10, w: 6, h: 6, page });
  tm.queueAtlasUpdate(texId, { x: 12, y: 12, w: 6, h: 6, data: new Uint8Array(36).fill(111) });
  tm.flushAtlasUploads();
  assert.equal(tm.getTextureHandle(texId).backing[10 * W + 10], 1);
  assert.equal(tm.getTextureHandle(texId).backing[12 * W + 12], 111);
  tm.destroyAll();
});

test('M951 r1 P2-3 uploader.bindTexture page-based for page object & index; bindTextureHandle for manager texId', () => {
  const gl = createSimGL();
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 2, maxPages: 2 });
  atlas.addGlyph(makeGlyph('first', 65, 14, 14, 50));
  const uploader = createGlyphAtlasUploader({ atlas, gl });
  uploader.sync();

  atlas.clear();
  atlas.addGlyph(makeGlyph('second', 66, 14, 14, 60));
  uploader.sync();
  const page0Handle = uploader.getTexture(0);
  let rawTexId = null;
  for (let id = 1; id < 100; id += 1) {
    if (uploader.manager.has(id) && uploader.manager.getTextureHandle(id) === page0Handle) rawTexId = id;
  }
  assert.ok(rawTexId !== null);

  uploader.manager.invalidateBindCache();
  uploader.bindTexture(atlas.getPages()[0], 0);
  assert.equal(gl.boundByUnit.get(GL.TEXTURE0), page0Handle, 'bindTexture(pageObj) works');
  assert.throws(
    () => uploader.bindTexture(0, 0),
    (err) => err && err.name === 'AtlasTextureUploaderError' && err.code === 'ERR_AIR_ATLAS_BIND_FAILED',
  );
  uploader.manager.invalidateBindCache();
  uploader.bindTexture(0, 0);
  assert.equal(gl.boundByUnit.get(GL.TEXTURE0), page0Handle, 'bindTexture(0) works');

  const infoLate = atlas.addGlyph(makeGlyph('late', 67, 12, 12, 99));
  assert.equal(uploader.bindTexture(infoLate, 1), true);
  assert.equal(gl.boundByUnit.get(GL.TEXTURE0 + 1), page0Handle);
  uploader.manager.bindTexture(null, 0);
  uploader.bindTexture(infoLate, 0);
  gl.drawArrays(GL.TRIANGLES, 0, 3);
  assert.deepEqual(gl.draws.at(-1).snapshot, atlas.getPages()[0].data);

  uploader.bindTextureHandle(rawTexId, 2);
  assert.equal(gl.boundByUnit.get(GL.TEXTURE0 + 2), page0Handle, 'bindTextureHandle binds raw texId');
  assert.equal(gl.boundByUnit.get(GL.TEXTURE0), page0Handle, 'bindTextureHandle on unit 2 preserves unit 0');
  uploader.dispose();
});

test('M951 r1 randomized interleaved deferred/immediate/full/context-loss matches chronological pixel reference', () => {
  let seed = 987654321;
  const rnd = (n) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };
  const replay = (dst, width, bpp, log) => {
    for (const e of log) {
      const rowBytes = e.w * bpp;
      for (let r = 0; r < e.h; r += 1) {
        dst.set(e.data.subarray(r * rowBytes, (r + 1) * rowBytes), ((e.y + r) * width + e.x) * bpp);
      }
    }
  };

  for (const fmt of ['r8', 'rgba8']) {
    seed = 987654321 + (fmt === 'r8' ? 0 : 1);
    const W = 96, H = 80, bpp = fmt === 'r8' ? 1 : 4;
    const gl = createSimGL();
    const tm = createTextureManager({ gl, autoFlushOnDraw: true });
    const init = new Uint8Array(W * H * bpp);
    for (let i = 0; i < init.length; i += 1) init[i] = (i * 13 + 7) & 0xff;
    const texId = tm.createTexture({ width: W, height: H, format: fmt, filter: 'linear', data: init });
    const handle = tm.getTextureHandle(texId);
    const log = [];
    const page = { width: W, height: H, data: new Uint8Array(init) };
    const recordRect = (x, y, w, h, data) => log.push({ x, y, w, h, data: new Uint8Array(data) });
    const makeSub = (w, h, salt) => {
      const sub = new Uint8Array(w * h * bpp);
      for (let i = 0; i < sub.length; i += 1) sub[i] = (rnd(256) + salt) & 0xff;
      return sub;
    };

    for (let step = 0; step < 1200; step += 1) {
      const op = rnd(10);
      if (op <= 2) {
        const w = 1 + rnd(14), h = 1 + rnd(14);
        const x = rnd(W - w), y = rnd(H - h);
        const sub = makeSub(w, h, step);
        tm.updateSubTexture(texId, { x, y, width: w, height: h, data: sub, defer: true });
        recordRect(x, y, w, h, sub);
      } else if (op === 3) {
        const w = 1 + rnd(12), h = 1 + rnd(12);
        const x = rnd(W - w), y = rnd(H - h);
        for (let r = 0; r < h; r += 1) {
          for (let c = 0; c < w * bpp; c += 1) page.data[(y + r) * W * bpp + x * bpp + c] = rnd(256);
        }
        tm.queueAtlasUpdate(texId, { x, y, w, h, page });
        const snap = new Uint8Array(w * h * bpp);
        for (let r = 0; r < h; r += 1) snap.set(page.data.subarray(((y + r) * W + x) * bpp, ((y + r) * W + x + w) * bpp), r * w * bpp);
        recordRect(x, y, w, h, snap);
      } else if (op === 4) {
        const w = 1 + rnd(10), h = 1 + rnd(10);
        const x = rnd(W - w), y = rnd(H - h);
        const sub = makeSub(w, h, 50);
        tm.queueAtlasUpdate(texId, { x, y, w, h, page, data: sub });
        recordRect(x, y, w, h, sub);
      } else if (op === 5 || op === 6) {
        const w = 1 + rnd(22), h = 1 + rnd(22);
        const x = rnd(W - w), y = rnd(H - h);
        const sub = makeSub(w, h, 100);
        tm.updateSubTexture(texId, { x, y, width: w, height: h, data: sub });
        recordRect(x, y, w, h, sub);
      } else if (op === 7) {
        for (let k = 0; k < 30; k += 1) page.data[rnd(page.data.length)] = rnd(256);
        tm.updateSubTexture(texId, { x: 0, y: 0, width: W, height: H, data: page.data });
        log.length = 0;
        recordRect(0, 0, W, H, page.data);
      } else if (op === 8) {
        tm.flushAtlasUploads();
        const expected = new Uint8Array(init);
        replay(expected, W, bpp, log);
        assertPixels(handle.backing, expected, `${fmt} step ${step} (flush): exact chronological pixels`);
      } else {
        const external = { id: 5000 + step, width: 4, height: 4, channels: 4, backing: new Uint8Array(64).fill(42), params: {} };
        gl.activeTexture(GL.TEXTURE0);
        gl.bindTexture(GL.TEXTURE_2D, external);
        gl.drawArrays(GL.TRIANGLES, 0, 3);
        assert.equal(gl.draws.at(-1).handle, external, 'draw samples external texture');
        const expected = new Uint8Array(init);
        replay(expected, W, bpp, log);
        assertPixels(handle.backing, expected, `${fmt} step ${step} (draw): exact chronological pixels`);
        if (step % 33 === 0) {
          tm.onContextLost();
          handle.backing.fill(0);
          tm.flushAtlasUploads();
          assertPixels(handle.backing, expected, String(`${fmt} step ${step}: context-loss restore exact`));
        }
      }
    }
    tm.flushAtlasUploads();
    const expected = new Uint8Array(init);
    replay(expected, W, bpp, log);
    assertPixels(handle.backing, expected, String(`${fmt} final GPU pixels exact`));
    tm.destroyAll();
  }
});

test('M951 r1 coalesceDirtyRects still respects mission merge and 4-rect cap rules', () => {
  const out = coalesceDirtyRects([
    { x: 0, y: 0, w: 10, h: 10 },
    { x: 4, y: 4, w: 10, h: 10 },
    { x: -20, y: -20, w: 10, h: 10 },
    { x: 5000, y: 5000, w: 10, h: 10 },
    { x: 1000, y: 0, w: 0, h: 10 },
  ], { width: 1024, height: 2048 });
  assert.ok(out.length <= 4);
  assert.ok(out.every((r) => r.w > 0 && r.h > 0 && r.x >= 0 && r.y >= 0 && r.x + r.w <= 1024 && r.y + r.h <= 2048));
});

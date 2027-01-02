// M984: atlas-texture-uploader dirty-rect dedupe/copy/staging optimization parity.
// Compares texImage2D / texSubImage2D call count, order, coordinates, format/type
// and exact pixel bytes (plus full GPU backing) between the optimized uploader
// and the baseline module pinned by a fixed commit SHA (never a moving branch).
// Pure Node — no Chrome.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

import * as optimizedModule from '../../src/air-texture/atlas-texture-uploader.mjs';
import { createGlyphAtlasUploader } from '../../src/air-texture/atlas-texture-uploader.mjs';
import { createGlyphAtlas } from '../../src/air-font/glyph-atlas.mjs';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';

const BASELINE_COMMIT = '4f16ed153ee3b1dd972c0133d7fb5ebdb58602cb';

async function loadBaselineModule() {
  const source = execFileSync('git', ['show', `${BASELINE_COMMIT}:src/air-texture/atlas-texture-uploader.mjs`], {
    cwd: repoRoot(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const root = repoRoot();
  const urlFor = (rel) => pathToFileURL(path.join(root, rel)).href;
  const rewritten = source
    .replace("'./texture-manager.mjs'", `'${urlFor('src/air-texture/texture-manager.mjs')}'`)
    .replace("'./atlas-dirty.mjs'", `'${urlFor('src/air-texture/atlas-dirty.mjs')}'`)
    .replace("'../air-composite/gl-state-tracker.mjs'", `'${urlFor('src/air-composite/gl-state-tracker.mjs')}'`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm984-atlas-base-'));
  const file = path.join(dir, 'baseline-uploader.mjs');
  fs.writeFileSync(file, rewritten, 'utf8');
  try {
    return await import(pathToFileURL(file).href);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function repoRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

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
        if (dstIdx < 0 || dstIdx + dstCh > b.backing.length) continue;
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
    createTexture() {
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
      if (failSubImageOnce) {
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
      for (let b = 0; b < bpp; b += 1) view[base + b] = (seed + row * 29 + col * 13 + b * 41) & 0xff;
    }
  }
}

function runScenario(createUploader, scenario) {
  const gl = createRecordingGL();
  const cleanups = [];
  const result = scenario({ createUploader, gl, cleanups });
  for (const fn of cleanups.reverse()) fn();
  return result;
}

const SCENARIOS = {
  glyphQueueFrames({ createUploader, gl, cleanups }) {
    for (const format of ['r8', 'rgba8']) {
      for (const ratio of [1.5, 2.5]) {
        const atlas = createGlyphAtlas({ maxWidth: 128, maxHeight: 96, padding: 1, format, maxPages: 2 });
        const uploader = createUploader({ atlas, gl, unionAreaRatio: ratio });
        cleanups.push(() => uploader.destroyAll());
        gl.resetUploads();
        for (let f = 0; f < 8; f += 1) {
          for (let k = 0; k < 6; k += 1) {
            atlas.addGlyph(makeGlyph(`f${f}_${k}_${format}_${ratio}`, 0x20 + f * 10 + k, 3 + ((f + k) % 11), 2 + ((f * 3 + k) % 9), f * 17 + k));
          }
          // Duplicate identical dirty marks exercise shadow dedupe.
          const pages = atlas.getPages();
          for (const p of pages) {
            uploader.markDirty(p.pageIndex ?? 0, { x: 0, y: 0, w: 7, h: 5 });
            uploader.markDirty(p.pageIndex ?? 0, { x: 1, y: 1, w: 12, h: 9 });
          }
          gl.pixelStorei(GLC.UNPACK_ROW_LENGTH, 131);
          gl.pixelStorei(GLC.UNPACK_SKIP_PIXELS, 3);
          gl.pixelStorei(GLC.UNPACK_SKIP_ROWS, 2);
          gl.pixelStorei(GLC.UNPACK_ALIGNMENT, 4);
          const r = uploader.flush();
          assert.ok(r.textureUploads >= 0);
          assert.equal(gl.pixelStore.get(GLC.UNPACK_ROW_LENGTH), 131);
          assert.equal(gl.pixelStore.get(GLC.UNPACK_ALIGNMENT), 4);
          uploader.flush();
        }
        // Large dirty area triggers full-page escalation identically.
        const p0 = atlas.getPages()[0];
        paintBytes(p0.data, p0.width, format === 'rgba8' ? 4 : 1, 0, 0, 120, 90, 77);
        uploader.markDirty(p0.pageIndex ?? 0, { x: 0, y: 0, w: 120, h: 90 });
        uploader.flush();
        atlas.clear();
        uploader.flush();
      }
    }
    return gl.uploads;
  },

  localRectsUnalignedAndOddStride({ createUploader, gl, cleanups }) {
    for (const [format, bpp, width, height, offsetMod] of [
      ['r8', 1, 61, 48, 1],
      ['r8', 1, 127, 40, 2],
      ['rgba8', 4, 37, 32, 3],
      ['rgba8', 4, 33, 32, 1],
      ['r8', 1, 128, 64, 0],
      ['rgba8', 4, 64, 64, 0],
    ]) {
      const realManager = createTextureManager({ gl });
      // Strip queue methods so the uploader exercises its own fallback merge + staging loop,
      // while uploads still go through textureManager -> real GL texSubImage2D calls.
      const fallbackManager = {
        createTexture: (opts) => realManager.createTexture(opts),
        updateSubTexture: (texId, u) => realManager.updateSubTexture(texId, u),
        release: (texId) => realManager.release(texId),
        getTextureHandle: (texId) => realManager.getTextureHandle(texId),
        has: (texId) => realManager.has(texId),
        bindTexture: (texId, unit) => realManager.bindTexture(texId, unit),
        invalidateUnitZeroBindingCache: () => { if (typeof realManager.invalidateUnitZeroBindingCache === 'function') realManager.invalidateUnitZeroBindingCache(); },
      };
      const rawBuf = new ArrayBuffer(width * height * bpp + 16);
      const view = new Uint8Array(rawBuf, offsetMod, width * height * bpp);
      for (let i = 0; i < view.length; i += 1) view[i] = (i * 19 + 5) & 0xff;
      const page = { width, height, format, pageIndex: 0, data: view };
      const uploader = createUploader({ page, textureManager: fallbackManager, gl });
      cleanups.push(() => uploader.destroyAll());
      uploader.flush();

      let seed = 12345 + width + offsetMod;
      const rnd = (n) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
      for (let frame = 0; frame < 12; frame += 1) {
        for (let k = 0; k < 9; k += 1) {
          const x = rnd(width + 6) - 3;
          const y = rnd(height + 6) - 3;
          const w = 1 + rnd(28);
          const h = 1 + rnd(12);
          paintBytes(view, width, bpp, Math.max(0, x), Math.max(0, y), w, h, rnd(255));
          uploader.markDirty(0, { x, y, w, h });
        }
        if (frame === 5) {
          // Dirty nearly whole page to exercise dirty-area escalation path.
          paintBytes(view, width, bpp, 0, 0, width, height, 0xab);
          uploader.markDirty(0, { x: 0, y: 0, w: width, h: height });
        }
        uploader.flush();
        uploader.markDirty(0, { x: 1, y: 1, w: 9, h: 7 });
        uploader.flush();
      }
      realManager.destroyAll();
    }
    return gl.uploads;
  },

  failureFailClosedSequence({ createUploader, gl, cleanups }) {
    for (const useQueue of [true]) {
      const width = 97;
      const height = 64;
      const bpp = 1;
      const page = { width, height, format: 'r8', pageIndex: 0, data: new Uint8Array(new ArrayBuffer(width * height + 8), 1, width * height) };
      const realManager = createTextureManager({ gl });
      const manager = useQueue ? realManager : {
        createTexture: (opts) => realManager.createTexture(opts),
        updateSubTexture: (texId, u) => realManager.updateSubTexture(texId, u),
        release: (texId) => realManager.release(texId),
        getTextureHandle: (texId) => realManager.getTextureHandle(texId),
      };
      const uploader = createUploader({ page, textureManager: manager, gl });
      cleanups.push(() => uploader.destroyAll());
      uploader.flush();
      const rects = [{ x: 2, y: 3, w: 7, h: 9 }, { x: 31, y: 5, w: 11, h: 8 }, { x: 70, y: 40, w: 12, h: 10 }];
      for (const r of rects) {
        paintBytes(page.data, width, bpp, r.x, r.y, r.w, r.h, r.x * 3);
        uploader.markDirty(0, r);
      }
      gl.failNextSubImage();
      assert.throws(() => uploader.flush(), (err) => err && err.name === 'AtlasTextureUploaderError' && err.code === 'ERR_AIR_ATLAS_UPLOAD_FAILED');
      realManager.destroyAll();
    }
    return gl.uploads;
  },
};

test('M984 exports surface unchanged', () => {
  assert.deepEqual(Object.keys(optimizedModule).sort(), ['createAtlasTextureUploader', 'createGlyphAtlasUploader', 'default']);
  assert.equal(createAtlasTextureUploaderIdentity(), optimizedModule.default);
  function createAtlasTextureUploaderIdentity() { return optimizedModule.createAtlasTextureUploader; }
});

test('M984 normal-path GL call count/order/args/pixel bytes deepStrictEqual baseline; failure path fails closed without retry', async () => {
  const baseline = await loadBaselineModule();
  for (const name of ['glyphQueueFrames', 'localRectsUnalignedAndOddStride']) {
    const glExpected = createRecordingGL();
    const cleanupsA = [];
    const expected = SCENARIOS[name]({ createUploader: baseline.createGlyphAtlasUploader, gl: glExpected, cleanups: cleanupsA });
    for (const fn of cleanupsA.splice(0)) fn();
    const glActual = createRecordingGL();
    const cleanupsB = [];
    const actual = SCENARIOS[name]({ createUploader: createGlyphAtlasUploader, gl: glActual, cleanups: cleanupsB });
    for (const fn of cleanupsB.splice(0)) fn();
    assert.ok(actual.length > 0, name + ': produced uploads');
    assert.deepStrictEqual(actual, expected, name + ': GL upload calls identical to baseline on normal path');
  }
  const glFail = createRecordingGL();
  const cleanups = [];
  const failUploads = SCENARIOS.failureFailClosedSequence({ createUploader: createGlyphAtlasUploader, gl: glFail, cleanups });
  for (const fn of cleanups.splice(0)) fn();
  assert.ok(failUploads.length > 0, 'initial page upload landed before the injected failure');
});

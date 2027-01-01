import test from 'node:test';
import assert from 'node:assert/strict';

import { createAssemblyTexturePipeline } from '../../src/air-assembly/texture-pipeline.mjs';
import { invalidateAtlasContent, trackAtlasMutations } from '../../src/air-assembly/atlas-tracker.mjs';
import { createGlyphPageSurface } from '../../src/air-texture/atlas-dirty.mjs';

function bppOf(format) {
  return format === 'r8' || format === 'alpha' ? 1 : 4;
}

function asU8(data) {
  if (data instanceof Uint8Array) return data;
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function instrumentDirtyQueue(surface) {
  surface.__getDirtyCalls = 0;
  surface.__consumeDirtyCalls = 0;
  const origGet = surface.getDirtyRects;
  const origConsume = surface.consumeDirtyRects;
  surface.getDirtyRects = function trackedGetDirty() {
    surface.__getDirtyCalls += 1;
    return origGet.apply(this, arguments);
  };
  surface.consumeDirtyRects = function trackedConsumeDirty() {
    surface.__consumeDirtyCalls += 1;
    return origConsume.apply(this, arguments);
  };
  return surface;
}

function makePage(pageIndex, width, height, format = 'r8', seed = 1) {
  const surface = instrumentDirtyQueue(createGlyphPageSurface({ width, height, format, padding: 2, gap: 2 }));
  surface.pageIndex = pageIndex;
  surface.format = format;
  surface.glyphCount = 0;
  fillRandom(surface.data, seed);
  return surface;
}

function fillRandom(target, seed) {
  let s = (seed >>> 0) || 1;
  for (let i = 0; i < target.length; i += 1) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    target[i] = s >>> 24;
  }
}

function blitPattern(page, x, y, w, h, seed) {
  const bpp = bppOf(page.format);
  const scratch = new Uint8Array(w * h * bpp);
  fillRandom(scratch, seed);
  page.writeSubRect(x, y, w, h, scratch);
}

function createMirrorManager(options = {}) {
  const textures = new Map();
  const createCalls = [];
  const updateCalls = [];
  const releaseCalls = [];
  let nextTexId = 1;

  return {
    textures,
    createCalls,
    updateCalls,
    releaseCalls,
    createTexture(opts) {
      const texId = nextTexId;
      nextTexId += 1;
      const bpp = bppOf(opts.format);
      const byteLength = opts.width * opts.height * bpp;
      const rec = {
        texId,
        width: opts.width,
        height: opts.height,
        format: opts.format,
        bpp,
        bytes: new Uint8Array(byteLength),
        released: false,
        handle: { texId, width: opts.width, height: opts.height, format: opts.format },
      };
      if (opts.data) {
        rec.bytes.set(asU8(opts.data).subarray(0, byteLength), 0);
      }
      textures.set(texId, rec);
      createCalls.push({ texId, width: opts.width, height: opts.height, format: opts.format, bytes: byteLength });
      return texId;
    },
    updateSubTexture(texId, update) {
      if (options.failUpdate && options.failUpdate(update, updateCalls.length)) {
        throw new Error('injected updateSubTexture failure');
      }
      const rec = textures.get(texId);
      if (!rec || rec.released) throw new Error(`updateSubTexture on unknown texture ${texId}`);
      const { x, y, width, height, data } = update;
      assert.ok(Number.isInteger(x) && x >= 0, 'x is a non-negative integer');
      assert.ok(Number.isInteger(y) && y >= 0, 'y is a non-negative integer');
      assert.ok(Number.isInteger(width) && width > 0, 'width is a positive integer');
      assert.ok(Number.isInteger(height) && height > 0, 'height is a positive integer');
      assert.ok(x + width <= rec.width && y + height <= rec.height, 'sub-rect within texture bounds');
      const bpp = rec.bpp;
      const view = asU8(data);
      assert.equal(view.byteLength, width * height * bpp, 'update data tightly packed width x height');
      const rowBytes = width * bpp;
      for (let row = 0; row < height; row += 1) {
        const dstStart = ((y + row) * rec.width + x) * bpp;
        rec.bytes.set(view.subarray(row * rowBytes, (row + 1) * rowBytes), dstStart);
      }
      updateCalls.push({ texId, x, y, width, height, bytes: view.byteLength, byteOffset: view.byteOffset });
      return view.byteLength;
    },
    release(texId) {
      releaseCalls.push(texId);
      const rec = textures.get(texId);
      if (rec) rec.released = true;
      return true;
    },
    getTextureHandle(texId) {
      const rec = textures.get(texId);
      if (!rec || rec.released) throw new Error(`unknown texture ${texId}`);
      return rec.handle;
    },
    getStats() {
      return { textures: textures.size };
    },
    destroyAll() {
      for (const rec of textures.values()) rec.released = true;
      textures.clear();
    },
  };
}

function mirrorOf(manager, pipeline, pageIndex) {
  const handle = pipeline.getTexture(pageIndex);
  assert.ok(handle, `handle for page ${pageIndex}`);
  const rec = manager.textures.get(handle.texId);
  assert.ok(rec && !rec.released, `live texture ${handle.texId} for page ${pageIndex}`);
  return rec;
}

function makeFakeAtlas(pages) {
  const atlas = {
    getPages() {
      return pages;
    },
    addGlyph(fn) {
      return fn();
    },
    clear(fn) {
      for (const p of pages) {
        if (p && typeof p.reset === 'function') p.reset();
      }
      if (fn) fn();
      return true;
    },
  };
  trackAtlasMutations(atlas);
  return atlas;
}

function makeRng(seed) {
  let s = seed >>> 0 || 1;
  return function nextRandom() {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 0x100000000;
  };
}

test('single-band glyph addition uploads >=80% fewer bytes and band slices are zero-copy', () => {
  const width = 512;
  const height = 512;
  const fullBytes = width * height;
  const pages = [makePage(0, width, height, 'r8', 11)];
  const atlas = makeFakeAtlas(pages);
  const manager = createMirrorManager();
  const pipeline = createAssemblyTexturePipeline({ gl: {}, manager, atlas });
  try {
    assert.equal(pipeline.sync().textureUploads, 1);
    assert.equal(manager.updateCalls.length, 0);
    const page = pages[0];
    const hashesAfterCreate = pipeline.getStats().contentHashes;
    assert.equal(pipeline.sync().textureUploads, 0);
    assert.equal(pipeline.getStats().contentHashes, hashesAfterCreate, 'unchanged signature/token skips hashing');

    atlas.addGlyph(() => {
      const spot = page.alloc(20, 20);
      blitPattern(page, spot.x, spot.y, 20, 20, 99);
      page.glyphCount += 1;
    });
    assert.equal(pipeline.sync().textureUploads, 1);
    assert.equal(manager.updateCalls.length, 1);
    const call = manager.updateCalls[0];
    assert.equal(call.x, 0);
    assert.equal(call.width, width);
    assert.ok(call.height > 0 && call.height <= 32);
    assert.equal(call.byteOffset, page.data.byteOffset + call.y * width, 'subarray shares page.data buffer at y offset');
    assert.ok(call.bytes <= fullBytes * 0.2, `uploaded ${call.bytes} <= 20% of ${fullBytes}`);
    assert.deepEqual(mirrorOf(manager, pipeline, 0).bytes, page.data);

    const hashesAfterGlyph = pipeline.getStats().contentHashes;
    atlas.addGlyph(() => {
      page.shelf.cursorX += 3;
    });
    assert.equal(pipeline.sync().textureUploads, 0, 'cursor move with unchanged pixels uploads 0 bytes');
    assert.equal(manager.updateCalls.length, 1, 'token/cursor change with identical pixels issues no updateSubTexture');
    assert.equal(pipeline.getStats().contentHashes, hashesAfterGlyph + 1, 'triggered band-hash batch counted');

    page.data[300 * width + 17] ^= 0xff;
    assert.equal(pipeline.sync().textureUploads, 0, 'raw edit without invalidation is not hashed or uploaded');
    assert.equal(pipeline.getStats().contentHashes, hashesAfterGlyph + 1);
    invalidateAtlasContent(atlas, page);
    assert.equal(pipeline.sync().textureUploads, 1, 'token bump re-hashes bands and uploads the changed band');
    assert.deepEqual(mirrorOf(manager, pipeline, 0).bytes, page.data);
    assert.equal(page.__getDirtyCalls, 0, 'never calls getDirtyRects');
    assert.equal(page.__consumeDirtyCalls, 0, 'never calls consumeDirtyRects');
  } finally {
    pipeline.dispose();
  }
});

test('multi-band separated edits coalesce contiguous runs; full clear produces one full-page span', () => {
  const width = 128;
  const height = 160;
  const pages = [makePage(0, width, height, 'r8', 5)];
  const atlas = makeFakeAtlas(pages);
  const manager = createMirrorManager();
  const pipeline = createAssemblyTexturePipeline({ gl: {}, manager, atlas });
  try {
    pipeline.sync();
    const page = pages[0];
    manager.updateCalls.length = 0;

    page.data.fill(0);
    atlas.clear();
    assert.equal(pipeline.sync().textureUploads, 1, 'full-page clear with all bands changed is a single span');
    assert.deepEqual(manager.updateCalls.map((c) => [c.x, c.y, c.width, c.height]), [[0, 0, width, height]]);

    manager.updateCalls.length = 0;
    page.data.fill(7, 0, 10 * width);
    page.data.fill(9, 65 * width, 95 * width);
    invalidateAtlasContent(atlas, page);
    assert.equal(pipeline.sync().textureUploads, 2, 'two separated dirty regions produce two contiguous spans');
    const ys = manager.updateCalls.map((c) => [c.y, c.height]);
    assert.deepEqual(ys, [[0, 32], [64, 32]]);
    assert.deepEqual(mirrorOf(manager, pipeline, 0).bytes, page.data);

    const missingPage = { pageIndex: 7, width: 32, height: 32, format: 'r8', data: null };
    pages.push(missingPage);
    assert.equal(pipeline.sync().textureUploads, 0, '!bytes page is skipped without upload');
    assert.equal(pipeline.getTexture(7), null);
  } finally {
    pipeline.dispose();
  }
});

test('dimension and format changes releaseEntry and recreate; partial upload failure retries cleanly', () => {
  let failNext = false;
  const pages = [makePage(0, 64, 70, 'r8', 3)];
  const atlas = makeFakeAtlas(pages);
  const manager = createMirrorManager({
    failUpdate(update) {
      if (!failNext) return false;
      if (update.y !== 64) return false;
      failNext = false;
      return true;
    },
  });
  const pipeline = createAssemblyTexturePipeline({ gl: {}, manager, atlas });
  try {
    pipeline.sync();
    assert.equal(manager.createCalls.length, 1);
    const page = pages[0];
    const initialCopy = new Uint8Array(page.data);

    page.data.fill(21, 0, 8 * 64);
    page.data.fill(22, 66 * 64, 70 * 64);
    invalidateAtlasContent(atlas, page);
    failNext = true;
    assert.throws(() => pipeline.sync(), /updateSubTexture failed/);
    const afterFail = mirrorOf(manager, pipeline, 0).bytes;
    assert.deepEqual(afterFail.subarray(0, 32 * 64), page.data.subarray(0, 32 * 64), 'committed span applied');
    assert.deepEqual(afterFail.subarray(64 * 64, 70 * 64), initialCopy.subarray(64 * 64, 70 * 64), 'failed span not committed');
    assert.equal(pipeline.sync().textureUploads, 1, 'retry uploads only remaining uncommitted band span');
    assert.deepEqual(mirrorOf(manager, pipeline, 0).bytes, page.data, 'GPU mirror converged after retry');

    const oldTexId = mirrorOf(manager, pipeline, 0).texId;
    page.format = 'rgba8';
    Object.defineProperty(page, 'data', { value: new Uint8Array(64 * 70 * 4).fill(123), configurable: true });
    assert.equal(pipeline.sync().textureUploads, 1, 'format change recreates texture and counts 1 create upload');
    assert.ok(manager.releaseCalls.includes(oldTexId), 'old texture released on format change');
    const rgbaRec = mirrorOf(manager, pipeline, 0);
    assert.notEqual(rgbaRec.texId, oldTexId);
    assert.equal(rgbaRec.bpp, 4);
    assert.deepEqual(rgbaRec.bytes, page.data);

    page.width = 96;
    page.height = 45;
    Object.defineProperty(page, 'data', { value: new Uint8Array(96 * 45 * 4).fill(77), configurable: true });
    assert.equal(pipeline.sync().textureUploads, 1);
    const resizedRec = mirrorOf(manager, pipeline, 0);
    assert.equal(resizedRec.width, 96);
    assert.equal(resizedRec.height, 45);
    assert.deepEqual(resizedRec.bytes, page.data);
    assert.deepEqual(page.__consumeDirtyCalls, 0);
  } finally {
    pipeline.dispose();
  }
});

test('atlas without page tracking falls back to per-sync band hashing with sub-rect uploads', () => {
  const rawPages = [makePage(0, 96, 96, 'r8', 19)];
  let returnArray = false;
  const atlas = {
    getPages() {
      return returnArray ? rawPages : null;
    },
  };
  const manager = createMirrorManager();
  const pipeline = createAssemblyTexturePipeline({ gl: {}, manager, atlas });
  try {
    returnArray = true;
    assert.equal(pipeline.sync().textureUploads, 1, 'initial create uploads once');
    assert.equal(pipeline.sync().textureUploads, 0, 'unchanged page hashes and uploads nothing');
    manager.updateCalls.length = 0;
    rawPages[0].data.fill(200, 33 * 96, 60 * 96);
    assert.equal(pipeline.sync().textureUploads, 1, 'untracked raw edit detected by band hash without token bump');
    assert.deepEqual(manager.updateCalls.map((c) => [c.y, c.height]), [[32, 32]]);
    assert.deepEqual(mirrorOf(manager, pipeline, 0).bytes, rawPages[0].data);
  } finally {
    pipeline.dispose();
  }
});

test('>=100 randomized mutation sequences keep GPU mirror byte-identical to page.data', () => {
  const SEQUENCES = 120;
  const STEPS = 18;
  let totalSingleGlyphChecks = 0;

  for (let seq = 0; seq < SEQUENCES; seq += 1) {
    const rng = makeRng(0x9e3779b9 ^ (seq * 2654435761));
    const widthChoices = [48, 64, 80, 96];
    const heightChoices = [37, 64, 70, 96, 100];
    const formatChoices = ['r8', 'rgba8'];
    let width = widthChoices[Math.floor(rng() * widthChoices.length)];
    let height = heightChoices[Math.floor(rng() * heightChoices.length)];
    let format = formatChoices[Math.floor(rng() * formatChoices.length)];
    const pages = [makePage(0, width, height, format, 1000 + seq)];
    const atlas = makeFakeAtlas(pages);
    const manager = createMirrorManager();
    const pipeline = createAssemblyTexturePipeline({ gl: {}, manager, atlas });

    try {
      pipeline.sync();
      for (const p of pages) assert.deepEqual(mirrorOf(manager, pipeline, p.pageIndex).bytes, p.data);
      let nextPageIndex = 1;

      for (let step = 0; step < STEPS; step += 1) {
        const op = Math.floor(rng() * 9);
        const updatesBefore = manager.updateCalls.length;
        const uploadsBeforeStats = pipeline.getStats().totalGlyphUploads;

        if (op === 0) {
          // Shelf glyph addition into a live page (or create a second page when missing).
          if (pages.length < 2 && rng() < 0.4) {
            const newFormat = rng() < 0.5 ? 'r8' : 'rgba8';
            const base = pages[0];
            const np = makePage(nextPageIndex, base.width, base.height, newFormat, seq * 97 + step);
            nextPageIndex += 1;
            pages.push(np);
            atlas.addGlyph(() => {
              np.glyphCount = 0;
            });
          } else {
            const page = pages[Math.floor(rng() * pages.length)];
            atlas.addGlyph(() => {
              const gw = 6 + Math.floor(rng() * 10);
              const gh = 6 + Math.floor(rng() * 10);
              const spot = page.alloc(gw, gh) || { x: 2, y: 2 };
              blitPattern(page, spot.x, spot.y, gw, gh, seq * 1000 + step * 7 + 1);
              page.glyphCount += 1;
            });
          }
        } else if (op === 1) {
          // Cursor moves without pixel writes: token/signature trigger must cause 0 uploads.
          const page = pages[Math.floor(rng() * pages.length)];
          atlas.addGlyph(() => {
            page.shelf.cursorX = (page.shelf.cursorX + 1 + Math.floor(rng() * 5)) % Math.max(1, page.width);
            page.shelf.shelfHeight = Math.floor(rng() * 12);
          });
        } else if (op === 2) {
          // Multi-band random rect edits through a tracked atlas mutation.
          const page = pages[Math.floor(rng() * pages.length)];
          const regions = 1 + Math.floor(rng() * 4);
          atlas.addGlyph(() => {
            for (let r = 0; r < regions; r += 1) {
              const rx = Math.floor(rng() * Math.max(1, page.width - 8));
              const ry = Math.floor(rng() * Math.max(1, page.height - 6));
              const rw = Math.min(page.width - rx, 4 + Math.floor(rng() * 24));
              const rh = Math.min(page.height - ry, 3 + Math.floor(rng() * 30));
              blitPattern(page, rx, ry, rw, rh, seq * 31337 + step * 31 + r);
            }
            page.glyphCount += 1;
          });
        } else if (op === 3) {
          // Out-of-band raw byte writes with explicit token bump (no structural change).
          const page = pages[Math.floor(rng() * pages.length)];
          const writes = 1 + Math.floor(rng() * 6);
          for (let w = 0; w < writes; w += 1) {
            const idx = Math.floor(rng() * page.data.length);
            page.data[idx] = (page.data[idx] + 1 + Math.floor(rng() * 254)) & 0xff;
          }
          invalidateAtlasContent(atlas, page);
        } else if (op === 4) {
          // Pure invalidation or dirtyFull without pixel change: band hashes prove 0 uploads.
          const page = pages[Math.floor(rng() * pages.length)];
          if (rng() < 0.5) {
            invalidateAtlasContent(atlas, page);
          } else {
            pipeline.invalidate();
          }
        } else if (op === 5) {
          // Full clear / reset.
          atlas.clear(() => {
            for (const p of pages) p.glyphCount = 0;
          });
          if (rng() < 0.5) {
            const page = pages[0];
            atlas.addGlyph(() => {
              const spot = page.alloc(12, 12) || { x: 2, y: 2 };
              blitPattern(page, spot.x, spot.y, 12, 12, seq * 77 + step);
              page.glyphCount = 1;
            });
          }
        } else if (op === 6) {
          // No-op syncs (run twice to verify both immediate and idle behavior).
          pipeline.sync();
          assert.equal(pipeline.sync().textureUploads, 0, `seq ${seq} step ${step} no-op sync uploads 0`);
          assert.equal(manager.updateCalls.length, updatesBefore, `seq ${seq} step ${step} no-op updateSubTexture calls`);
          continue;
        } else if (op === 7) {
          // Page resize (dimension change triggers releaseEntry + createTexture).
          const page = pages[Math.floor(rng() * pages.length)];
          const wPool = widthChoices.filter((w) => w !== page.width);
          const hPool = heightChoices.filter((h) => h !== page.height);
          const newW = wPool[Math.floor(rng() * wPool.length)];
          const newH = hPool[Math.floor(rng() * hPool.length)];
          const oldTexId = mirrorOf(manager, pipeline, page.pageIndex).texId;
          const fresh = makePage(page.pageIndex, newW, newH, page.format, seq * 500 + step);
          const idx = pages.indexOf(page);
          pages[idx] = fresh;
          assert.equal(pipeline.sync().textureUploads, 1, `seq ${seq} resize uploads via createTexture once`);
          assert.ok(manager.releaseCalls.includes(oldTexId), 'resize released old texture');
          assert.equal(manager.updateCalls.length, updatesBefore, 'resize uses createTexture, not updateSubTexture');
          assert.deepEqual(mirrorOf(manager, pipeline, page.pageIndex).bytes, fresh.data);
          continue;
        } else {
          // Format change (r8 <-> rgba8) recreates texture with matching byte layout.
          const page = pages[Math.floor(rng() * pages.length)];
          const nextFormat = page.format === 'r8' ? 'rgba8' : 'r8';
          const oldTexId = mirrorOf(manager, pipeline, page.pageIndex).texId;
          const fresh = makePage(page.pageIndex, page.width, page.height, nextFormat, seq * 613 + step);
          fresh.glyphCount = page.glyphCount;
          fresh.shelf.cursorX = page.shelf.cursorX;
          fresh.shelf.cursorY = page.shelf.cursorY;
          fresh.shelf.shelfHeight = page.shelf.shelfHeight;
          pages[pages.indexOf(page)] = fresh;
          format = nextFormat;
          assert.equal(pipeline.sync().textureUploads, 1, `seq ${seq} format change uploads via createTexture once`);
          assert.ok(manager.releaseCalls.includes(oldTexId), 'format change released old texture');
          assert.deepEqual(mirrorOf(manager, pipeline, page.pageIndex).bytes, fresh.data);
          continue;
        }

        const createsBefore = manager.createCalls.length;
        const res = pipeline.sync();
        const created = manager.createCalls.length - createsBefore;
        const updatesIssued = manager.updateCalls.slice(updatesBefore);
        const totalStatDelta = pipeline.getStats().totalGlyphUploads - uploadsBeforeStats;
        assert.equal(res.textureUploads, created + updatesIssued.length, `seq ${seq} step ${step}: sync().textureUploads equals create + updateSubTexture calls (created=${created}, updated=${updatesIssued.length})`);
        assert.equal(totalStatDelta, created + updatesIssued.length, `seq ${seq} step ${step}: stats count every real texture upload`);

        if (op === 1 || op === 4 || op === 6) {
          assert.equal(updatesIssued.length, 0, `seq ${seq} step ${step} (op ${op}): unchanged pixels upload 0 bytes even when token/invalidation changed`);
        }
        for (const p of pages) {
          const rec = mirrorOf(manager, pipeline, p.pageIndex);
          assert.equal(rec.width, p.width);
          assert.equal(rec.height, p.height);
          assert.equal(rec.bpp, bppOf(p.format));
          assert.deepEqual(rec.bytes, p.data, `seq ${seq} step ${step} op ${op}: GPU mirror byte-identical for page ${p.pageIndex}`);
          assert.equal(p.__getDirtyCalls, 0, 'pipeline never reads getDirtyRects');
          assert.equal(p.__consumeDirtyCalls, 0, 'pipeline never consumes dirty rects');
        }
      }

      // Dedicated single-glyph byte-saving check on a >=192px-tall first page.
      let base = pages[0];
      if (base.width < 64 || base.height < 192) {
        const replacement = makePage(0, 64, 192, base.format, seq * 811 + 5);
        pages[0] = replacement;
        base = replacement;
        assert.equal(pipeline.sync().textureUploads, 1, 'single-glyph setup recreate uploads once');
      }
      const beforeSingle = manager.updateCalls.length;
      atlas.addGlyph(() => {
        const gx = 2 + Math.floor(rng() * (base.width - 14));
        const gy = base.height - 20;
        blitPattern(base, gx, gy, 10, 10, seq * 999 + 7);
        base.glyphCount += 1;
        base.shelf.cursorX = (gx + 12) % base.width;
      });
      pipeline.sync();
      const singleCalls = manager.updateCalls.slice(beforeSingle);
      assert.ok(singleCalls.length >= 1, `seq ${seq}: single-glyph change uploads at least one band span`);
      const singleBytes = singleCalls.reduce((sum, c) => sum + c.bytes, 0);
      const fullPageBytes = base.width * base.height * bppOf(base.format);
      assert.ok(
        singleBytes <= fullPageBytes * 0.2,
        `seq ${seq}: single-glyph upload ${singleBytes}B <= 20% of full page ${fullPageBytes}B`,
      );
      assert.deepEqual(mirrorOf(manager, pipeline, base.pageIndex).bytes, base.data);
      totalSingleGlyphChecks += 1;
      assert.ok(nextPageIndex >= 1);
    } finally {
      pipeline.dispose();
    }
  }
  assert.equal(totalSingleGlyphChecks, SEQUENCES);
});

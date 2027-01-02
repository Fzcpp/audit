import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import * as currentMod from '../../src/air-texture/atlas-dirty.mjs';
import { createGlyphAtlas } from '../../src/air-font/glyph-atlas.mjs';

async function loadBaselineModule() {
  const { execFileSync } = await import('node:child_process');
  const source = execFileSync('git', ['show', 'audit-tower-base:src/air-texture/atlas-dirty.mjs'], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const dir = mkdtempSync(join(tmpdir(), 'atlas-dirty-baseline-'));
  const file = join(dir, 'atlas-dirty-baseline.mjs');
  writeFileSync(file, source, 'utf8');
  try {
    return {
      mod: await import(pathToFileURL(file).href),
      cleanup() {
        rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function rectsOverlap(a, b) {
  return a.w > 0 && a.h > 0 && b.w > 0 && b.h > 0
    && a.x < b.x + b.w && b.x < a.x + a.w
    && a.y < b.y + b.h && b.y < a.y + a.h;
}

function snapshotSurfaceState(surface) {
  return {
    shelf: { ...surface.shelf },
    dirty: surface.getDirtyRects(),
    data: Uint8Array.from(surface.getPixels()),
  };
}

function assertSurfaceStateEqual(actual, expected, label) {
  assert.deepEqual(actual.shelf, expected.shelf, `${label}: shelf cursor state`);
  assert.deepEqual(actual.dirty, expected.dirty, `${label}: dirty rects`);
  assert.deepEqual(actual.data, expected.data, `${label}: pixels`);
}

function referenceAllocOnState(state, padding, gap, maxX, maxY, rectWidth, rectHeight) {
  let nextX = state.cursorX;
  let nextY = state.cursorY;
  let nextRowHeight = Math.max(state.shelfHeight, rectHeight);
  if (nextX + rectWidth > maxX && nextX > padding) {
    nextX = padding;
    nextY = state.cursorY + state.shelfHeight + gap;
    nextRowHeight = rectHeight;
  }
  if (nextX + rectWidth > maxX || nextY + rectHeight > maxY) return null;
  state.cursorX = nextX + rectWidth + gap;
  state.cursorY = nextY;
  state.shelfHeight = nextRowHeight;
  return { x: nextX, y: nextY };
}

test('atlas-dirty exports are unchanged from audit-tower-base', async (t) => {
  const { mod: baseline, cleanup } = await loadBaselineModule();
  t.after(cleanup);
  assert.deepEqual(Object.keys(currentMod).sort(), Object.keys(baseline).sort());
});

test('createGlyphPageSurface.alloc matches audit-tower-base across 20k+ varied, ultra-wide/tall, overflow and reset placements', async (t) => {
  const { mod: baseline, cleanup } = await loadBaselineModule();
  t.after(cleanup);

  const configs = [
    { width: 256, height: 256, padding: 2, format: 'r8' },
    { width: 128, height: 64, padding: 1, gap: 3, format: 'rgba8' },
    { width: 64, height: 64, padding: 0, gap: 0, format: 'alpha' },
    { width: 96, height: 48, padding: 4, gap: 1, format: 'rgba' },
  ];

  let totalCalls = 0;
  let nullCalls = 0;
  let resetCount = 0;
  let blitCount = 0;

  for (let c = 0; c < configs.length; c += 1) {
    const cfg = configs[c];
    const padding = cfg.padding ?? 0;
    const gap = cfg.gap === undefined ? padding : cfg.gap;
    const maxX = cfg.width - padding;
    const maxY = cfg.height - padding;
    const cur = currentMod.createGlyphPageSurface(cfg);
    const base = baseline.createGlyphPageSurface(cfg);
    const refState = { cursorX: padding, cursorY: padding, shelfHeight: 0 };
    const rng = makeRng(0xc0ffee00 + c * 7919);

    for (let step = 0; step < 5600; step += 1) {
      totalCalls += 1;
      if (step > 0 && step % 700 === 0) {
        resetCount += 1;
        const curResetShelf = cur.reset();
        const baseResetShelf = base.reset();
        assert.deepEqual(curResetShelf, baseResetShelf);
        assert.notEqual(curResetShelf, baseResetShelf);
        assert.equal(cur.shelf, curResetShelf);
        refState.cursorX = padding;
        refState.cursorY = padding;
        refState.shelfHeight = 0;
        assertSurfaceStateEqual(snapshotSurfaceState(cur), snapshotSurfaceState(base), `reset ${resetCount}`);
      }

      // Occasionally mutate caller-visible shelf fields externally (supported mutable state contract).
      if (rng() < 0.003) {
        const cx = Math.floor(rng() * (cfg.width / 2));
        const cy = Math.floor(rng() * (cfg.height / 2));
        const sh = Math.floor(rng() * 20);
        cur.shelf.cursorX = base.shelf.cursorX = refState.cursorX = cx;
        cur.shelf.cursorY = base.shelf.cursorY = refState.cursorY = cy;
        cur.shelf.shelfHeight = base.shelf.shelfHeight = refState.shelfHeight = sh;
      }

      const kind = rng();
      let w;
      let h;
      if (kind < 0.14) {
        w = cfg.width + Math.floor(rng() * 40) - 5;
        h = 2 + Math.floor(rng() * 30);
      } else if (kind < 0.28) {
        w = 1 + Math.floor(rng() * 3);
        h = Math.max(1, cfg.height - 2 - Math.floor(rng() * 12));
      } else if (kind < 0.36) {
        w = Math.max(1, maxX - padding);
        h = 1 + Math.floor(rng() * Math.max(1, cfg.height >> 2));
      } else if (kind < 0.38) {
        w = 0;
        h = Math.floor(rng() * 20);
      } else {
        w = 1 + Math.floor(rng() * Math.max(1, (cfg.width >> 1) - 2));
        h = 1 + Math.floor(rng() * Math.max(1, (cfg.height >> 1) - 2));
      }

      const curResult = cur.alloc(w, h);
      const baseResult = base.alloc(w, h);
      const refResult = referenceAllocOnState(refState, padding, gap, maxX, maxY, w, h);
      assert.deepEqual(curResult, baseResult, `surface ${c} step ${step} alloc(${w},${h}) result`);
      assert.deepEqual(curResult, refResult, `surface ${c} step ${step} alloc(${w},${h}) reference formula`);
      assertSurfaceStateEqual(snapshotSurfaceState(cur), snapshotSurfaceState(base), `surface ${c} step ${step}`);
      assert.deepEqual({ ...cur.shelf }, refState);

      if (curResult === null) {
        nullCalls += 1;
      } else {
        assert.deepEqual(Object.keys(curResult), ['x', 'y']);
        if (rng() < 0.5) {
          blitCount += 1;
          const pixels = new Uint8Array(w * h).fill((step % 250) + 1);
          cur.writeSubRect(curResult.x, curResult.y, w, h, pixels);
          base.writeSubRect(baseResult.x, baseResult.y, w, h, pixels);
          assertSurfaceStateEqual(snapshotSurfaceState(cur), snapshotSurfaceState(base), `surface ${c} step ${step} after blit`);
        }
      }
    }

    // Clean non-overlap sweep (no external cursor edits, no resets until page fills): every pair of
    // placed rects on the page must be disjoint.
    const cleanCur = currentMod.createGlyphPageSurface(cfg);
    const cleanBase = baseline.createGlyphPageSurface(cfg);
    const cleanRef = { cursorX: padding, cursorY: padding, shelfHeight: 0 };
    const live = [];
    const cleanRng = makeRng(0x1234abcd + c);
    for (let i = 0; i < 1500; i += 1) {
      const w = 1 + Math.floor(cleanRng() * Math.max(1, Math.floor((maxX - padding) / 4)));
      const h = 1 + Math.floor(cleanRng() * Math.max(1, Math.floor((cfg.height - 2 * padding) / 6)));
      const a = cleanCur.alloc(w, h);
      const b = cleanBase.alloc(w, h);
      const r = referenceAllocOnState(cleanRef, padding, gap, maxX, maxY, w, h);
      assert.deepEqual(a, b);
      assert.deepEqual(a, r);
      if (a) {
        const rect = { x: a.x, y: a.y, w, h };
        for (const other of live) {
          assert.equal(rectsOverlap(rect, other), false, `clean sweep rect overlap: ${JSON.stringify(rect)} vs ${JSON.stringify(other)}`);
        }
        live.push(rect);
      }
    }
    assert.ok(live.length >= 8, `clean sweep on cfg ${c} placed ${live.length} glyphs`);
  }

  assert.ok(totalCalls >= 20000, `expected >=20000 alloc calls, got ${totalCalls}`);
  assert.ok(nullCalls > 1000, `expected substantial overflow null returns, got ${nullCalls}`);
  assert.ok(resetCount >= 20, `expected multiple resets, got ${resetCount}`);
  assert.ok(blitCount > 200, `expected hundreds of blits, got ${blitCount}`);
});

test('custom shelf object identity and shared external shelf objects behave identically to baseline', async (t) => {
  const { mod: baseline, cleanup } = await loadBaselineModule();
  t.after(cleanup);

  const sharedShelf = { cursorX: 5, cursorY: 7, shelfHeight: 11, extra: 1 };
  const optsA = { width: 100, height: 80, padding: 3, gap: 2, shelf: sharedShelf };
  const optsB = { width: 100, height: 80, padding: 3, gap: 2, shelf: sharedShelf };
  const curA = currentMod.createGlyphPageSurface(optsA);
  const curB = currentMod.createGlyphPageSurface(optsB);
  const baseShared = { cursorX: 5, cursorY: 7, shelfHeight: 11, extra: 1 };
  const baseA = baseline.createGlyphPageSurface({ ...optsA, shelf: baseShared });
  const baseB = baseline.createGlyphPageSurface({ ...optsB, shelf: baseShared });

  for (let i = 0; i < 200; i += 1) {
    const targetCur = i % 3 === 0 ? curB : curA;
    const targetBase = i % 3 === 0 ? baseB : baseA;
    const w = (i * 13) % 55;
    const h = (i * 7) % 30;
    assert.deepEqual(targetCur.alloc(w, h), targetBase.alloc(w, h));
    assert.equal(targetCur.shelf, sharedShelf);
    assert.deepEqual(sharedShelf, baseShared);
    assert.equal(curA.shelf, curB.shelf);
  }
});

// Independent re-implementation of glyph-atlas.mjs's placement policy on top of an arbitrary
// createGlyphPageSurface export. Driving this with baseline's vs current's surface factory
// compares createGlyphPageSurface.alloc directly through the real addGlyph call pattern
// (page scan order, new page creation, whole-page LRU eviction + reset, re-insertion).
function createAtlasDrivenBySurface(createSurface, cfg) {
  const { maxWidth, maxHeight, padding = 0, maxPages = 16, overflowPolicy = 'fail' } = cfg;
  const pages = [];
  const glyphs = new Map();
  let clock = 0;

  function makePage() {
    const surface = createSurface({ width: maxWidth, height: maxHeight, padding });
    const page = { pageIndex: pages.length, surface, preset: false, glyphCount: 0, lastUsed: 0 };
    pages.push(page);
    return page;
  }

  function fitsBlankPage(w, h) {
    return padding + w <= maxWidth - padding && padding + h <= maxHeight - padding;
  }

  function pickEvictionVictim() {
    let victim = null;
    let victimOldest = Infinity;
    for (const p of pages) {
      if (p.preset) continue;
      let use = Infinity;
      for (const rec of glyphs.values()) {
        if (rec.pageIndex === p.pageIndex && rec.lastUsed < use) use = rec.lastUsed;
      }
      if (!victim || use < victimOldest) {
        victim = p;
        victimOldest = use;
      }
    }
    return victim;
  }

  function clearDynamicPage(page) {
    for (const [k, rec] of Array.from(glyphs.entries())) {
      if (rec.pageIndex === page.pageIndex) glyphs.delete(k);
    }
    page.glyphCount = 0;
    page.surface.reset();
  }

  function ensureSpaceFor(w, h) {
    for (let i = pages.length - 1; i >= 0; i -= 1) {
      const p = pages[i];
      if (p.preset) continue;
      const spot = p.surface.alloc(w, h);
      if (spot) return { page: p, spot };
    }
    if (!fitsBlankPage(w, h)) return null;
    if (pages.length < maxPages) {
      const page = makePage();
      const spot = page.surface.alloc(w, h);
      if (spot) return { page, spot };
      pages.pop();
      return null;
    }
    if (overflowPolicy === 'evict-lru') {
      const victim = pickEvictionVictim();
      if (victim) {
        clearDynamicPage(victim);
        const spot = victim.surface.alloc(w, h);
        if (spot) return { page: victim, spot };
      }
    }
    return null;
  }

  return {
    addGlyph(g) {
      const { key, width, height } = g;
      const existing = glyphs.get(key);
      if (existing) {
        existing.lastUsed = ++clock;
        return { ...existing };
      }
      if (width === 0 || height === 0) {
        let page = null;
        for (let i = pages.length - 1; i >= 0; i -= 1) {
          if (!pages[i].preset) { page = pages[i]; break; }
        }
        if (!page) page = pages.length < maxPages ? makePage() : pages[0];
        page.glyphCount += 1;
        const rec = { key, pageIndex: page.pageIndex, x: 0, y: 0, width, height, lastUsed: ++clock };
        glyphs.set(key, rec);
        return { ...rec };
      }
      if (!fitsBlankPage(width, height)) return null;
      const placed = ensureSpaceFor(width, height);
      if (!placed) return null;
      const { page, spot } = placed;
      page.glyphCount += 1;
      const rec = { key, pageIndex: page.pageIndex, x: spot.x, y: spot.y, width, height, lastUsed: ++clock };
      glyphs.set(key, rec);
      return { ...rec };
    },
    getGlyph(key) {
      const rec = glyphs.get(key);
      if (!rec) return null;
      rec.lastUsed = ++clock;
      return { ...rec };
    },
    hasGlyph(key) {
      return glyphs.has(key);
    },
    liveGlyphs() {
      return Array.from(glyphs.values(), (r) => ({ ...r }));
    },
    pageCount() {
      return pages.length;
    },
  };
}

test('20k randomized addGlyph placements (ultra-wide/narrow, multi-page, LRU eviction + re-insert, fail overflow) match baseline alloc 1:1 with no live overlaps', async (t) => {
  const { mod: baseline, cleanup } = await loadBaselineModule();
  t.after(cleanup);

  const configs = [
    { maxWidth: 64, maxHeight: 64, padding: 2, maxPages: 4, overflowPolicy: 'evict-lru' },
    { maxWidth: 96, maxHeight: 64, padding: 1, maxPages: 3, overflowPolicy: 'fail' },
    { maxWidth: 128, maxHeight: 128, padding: 0, maxPages: 6, overflowPolicy: 'evict-lru' },
  ];

  for (let c = 0; c < configs.length; c += 1) {
    const cfg = configs[c];
    const curAtlas = createAtlasDrivenBySurface(currentMod.createGlyphPageSurface, cfg);
    const baseAtlas = createAtlasDrivenBySurface(baseline.createGlyphPageSurface, cfg);
    const prodAtlas = createGlyphAtlas(cfg);
    const rng = makeRng(0x5eed0000 + c);

    let placedNew = 0;
    let nullResults = 0;
    let cacheHits = 0;
    let evictionsSeen = 0;
    let oversized = 0;

    for (let step = 0; step < 8000; step += 1) {
      const key = `k${Math.floor(rng() * 1400)}`;
      const mode = rng();
      let w;
      let h;
      if (mode < 0.04) {
        w = cfg.maxWidth + 10;
        h = 12;
        oversized += 1;
      } else if (mode < 0.12) {
        w = Math.max(0, cfg.maxWidth - 2 * (cfg.padding ?? 0));
        h = 3 + Math.floor(rng() * 12);
      } else if (mode < 0.2) {
        w = 1 + Math.floor(rng() * 2);
        h = 12 + Math.floor(rng() * 24);
      } else if (mode < 0.23) {
        w = 0;
        h = 0;
      } else {
        w = 3 + Math.floor(rng() * 22);
        h = 3 + Math.floor(rng() * 22);
      }

      const beforeLive = baseAtlas.liveGlyphs();
      const beforeKeys = new Set(beforeLive.map((r) => r.key));
      const beforeCount = beforeLive.length;

      const curRes = curAtlas.addGlyph({ key, width: w, height: h });
      const baseRes = baseAtlas.addGlyph({ key, width: w, height: h });
      assert.deepEqual(curRes, baseRes, `cfg ${c} step ${step} addGlyph(${key},${w},${h})`);

      if (curRes === null) {
        nullResults += 1;
        if (cfg.overflowPolicy === 'fail' && w > 0 && h > 0) {
          assert.equal(curAtlas.hasGlyph(key), false);
        }
      } else {
        if (beforeKeys.has(key)) cacheHits += 1;
        else placedNew += 1;
      }

      const afterLive = curAtlas.liveGlyphs();
      const afterKeys = new Set(afterLive.map((r) => r.key));
      for (const bk of beforeKeys) {
        if (!afterKeys.has(bk)) evictionsSeen += 1;
      }
      assert.equal(curAtlas.pageCount(), baseAtlas.pageCount());
      assert.equal(afterLive.length, baseAtlas.liveGlyphs().length);

      // Non-overlap invariant among all currently live non-zero glyphs (every step, sampled pairs or full scan on small live set).
      if (step % 5 === 0) {
        const unique = new Map();
        for (const r of afterLive) {
          if (r.width === 0 || r.height === 0) continue;
          unique.set(`${r.pageIndex}:${r.x}:${r.y}:${r.width}:${r.height}`, r);
        }
        const rects = Array.from(unique.values());
        assert.ok(rects.length <= beforeCount + 1);
        for (let i = 0; i < rects.length; i += 1) {
          const a = rects[i];
          assert.ok(a.x >= 0 && a.y >= 0, 'non-negative origin');
          assert.ok(a.x + a.width <= cfg.maxWidth, 'within page width');
          assert.ok(a.y + a.height <= cfg.maxHeight, 'within page height');
          for (let j = i + 1; j < rects.length; j += 1) {
            const b = rects[j];
            if (a.pageIndex !== b.pageIndex) continue;
            assert.equal(
              rectsOverlap({ x: a.x, y: a.y, w: a.width, h: a.height }, { x: b.x, y: b.y, w: b.width, h: b.height }),
              false,
              `cfg ${c} step ${step}: rects overlap on page ${a.pageIndex}: [${a.x},${a.y},${a.width},${a.height}] vs [${b.x},${b.y},${b.width},${b.height}]`,
            );
          }
        }
      }

      // Also exercise the production createGlyphAtlas path with identical stream and check its invariants.
      const prodRes = prodAtlas.addGlyph({ key, width: w, height: h });
      if (prodRes === null) {
        assert.ok(w + 2 * (cfg.padding ?? 0) > cfg.maxWidth || h + 2 * (cfg.padding ?? 0) > cfg.maxHeight || cfg.overflowPolicy === 'fail');
      }
    }

    assert.ok(placedNew >= 250, `cfg ${c}: expected >=250 distinct placements across loop, got ${placedNew}`);
    assert.ok(curAtlas.pageCount() >= 2, `cfg ${c}: expected multiple pages allocated, got ${curAtlas.pageCount()}`);
    assert.ok(oversized > 200, `cfg ${c}: expected oversized glyphs exercised, got ${oversized}`);
    if (cfg.overflowPolicy === 'fail') {
      assert.ok(nullResults > 1000, `cfg ${c}: expected overflow failures, got ${nullResults}`);
    } else {
      assert.ok(evictionsSeen > 50, `cfg ${c}: expected evictions, got ${evictionsSeen}`);
      assert.ok(cacheHits > 100, `cfg ${c}: expected cache hits, got ${cacheHits}`);
    }
  }
});

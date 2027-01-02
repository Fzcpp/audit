import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as glyphAtlasModule from '../../src/air-font/glyph-atlas.mjs';

const { createGlyphAtlas } = glyphAtlasModule;
const BASELINE_SHA = '1d9c7063593848c37db4be84c0d1eb9646527444';
const ATLAS_FAST_DESCRIPTION = 'airFontAtlasFastLookup';

function fastLookupFor(atlas) {
  const sym = Object.getOwnPropertySymbols(atlas).find((s) => s.description === ATLAS_FAST_DESCRIPTION);
  assert.ok(sym, 'ATLAS_FAST symbol hook present');
  return atlas[sym];
}

function snapshotGlyphInfo(info) {
  if (!info) return null;
  return {
    key: info.key,
    pageIndex: info.pageIndex,
    x: info.x,
    y: info.y,
    u0: info.u0,
    v0: info.v0,
    u1: info.u1,
    v1: info.v1,
    width: info.width,
    height: info.height,
    bearingX: info.bearingX,
    anchorX: info.anchorX,
    anchorY: info.anchorY,
    penOffsetX: info.penOffsetX,
    baselineY: info.baselineY,
    advancePx: info.advancePx,
    advanceSource: info.advanceSource,
    codePoint: info.codePoint,
    char: info.char,
    preset: info.preset,
  };
}

function loadBaselineCreateGlyphAtlas() {
  const here = dirname(fileURLToPath(import.meta.url));
  const srcDir = join(here, '..', '..', 'src', 'air-font');
  const source = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-font/glyph-atlas.mjs`], {
    cwd: srcDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const rewritten = source.replace(
    /(from\s+)(['"])(\.{1,2}\/[^'"]+)\2/g,
    (_m, prefix, _quote, spec) => `${prefix}'${pathToFileURL(join(srcDir, spec)).href}'`,
  );
  const dir = mkdtempSync(join(tmpdir(), 'glyph-atlas-m1007-baseline-'));
  const file = join(dir, 'glyph-atlas-baseline.mjs');
  writeFileSync(file, rewritten, 'utf8');
  return {
    dir,
    load: () => import(pathToFileURL(file).href),
  };
}

function populatePlatformAlias(atlas, codePoint, tag = 'F') {
  const font = { family: tag, sizePx: 16 };
  const provisionalKey = `${tag}|400|normal|16|${codePoint}`;
  const rasterize = (cp) => ({ width: 6, height: 6, key: `raster-${tag}-${cp}`, advancePx: cp % 13 });
  const info = atlas.addGlyphFromPlatform(rasterize, codePoint, font);
  assert.ok(info, `platform glyph added for ${provisionalKey}`);
  return { provisionalKey, canonicalKey: info.key, codePoint, char: String.fromCodePoint(codePoint) };
}

test('M1007: module export surface unchanged and memo hit returns rec without extra glyphs.get', () => {
  assert.equal(glyphAtlasModule.default, glyphAtlasModule.createGlyphAtlas);
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1, maxPages: 8 });
  const entry = populatePlatformAlias(atlas, 97);
  const fast = fastLookupFor(atlas);

  const canonicalRec = fast.getRecord(entry.canonicalKey);
  assert.ok(canonicalRec);
  const aliasRec = fast.getRecord(entry.provisionalKey);
  assert.equal(aliasRec, canonicalRec, 'alias fallback returns exact internal rec reference');
  assert.equal(fast.getRecord(entry.codePoint), canonicalRec);
  assert.equal(fast.getRecord(entry.char), canonicalRec);

  const origGet = Map.prototype.get;
  let directGetCount = 0;
  Map.prototype.get = function countingGet(k, ...rest) {
    if (k === entry.canonicalKey) directGetCount += 1;
    return origGet.call(this, k, ...rest);
  };
  try {
    for (let i = 0; i < 50; i += 1) {
      assert.equal(fast.getRecord(entry.provisionalKey), canonicalRec);
    }
  } finally {
    Map.prototype.get = origGet;
  }
  assert.ok(directGetCount <= 5, `fallback memo hit skips canonical glyphs.get (saw ${directGetCount} canonical gets)`);
});

test('M1007 teeth: evict-lru page eviction never returns stale cached rec via alias/cp/negative memo', () => {
  const opts = { maxWidth: 32, maxHeight: 32, padding: 1, maxPages: 1, overflowPolicy: 'evict-lru' };
  const cachedAtlas = createGlyphAtlas(opts);
  const freshAtlas = createGlyphAtlas(opts);
  const probes = [97, 98, 99, 'a', 'b', 'F|400|normal|16|97', 'F|400|normal|16|98', 'raster-F-97', 'raster-F-98', 'never-key', 12345];

  const seedAtlas = (atlas) => {
    atlas.addGlyphFromPlatform(
      (cp) => ({ width: 14, height: 14, key: `raster-F-${cp}`, advancePx: cp, source: { tag: `src-${cp}` } }),
      97,
      { family: 'F', sizePx: 16 },
    );
    atlas.addGlyphFromPlatform(
      (cp) => ({ width: 14, height: 14, key: `raster-F-${cp}`, advancePx: cp, source: { tag: `src-${cp}` } }),
      98,
      { family: 'F', sizePx: 16 },
    );
  };
  seedAtlas(cachedAtlas);
  seedAtlas(freshAtlas);

  for (const k of probes) cachedAtlas.getGlyph(k);
  assert.equal(cachedAtlas.getGlyph('F|400|normal|16|97').key, 'raster-F-97');
  assert.deepEqual(cachedAtlas.getSource('F|400|normal|16|97'), { tag: 'src-97' });
  assert.equal(cachedAtlas.getGlyph('never-key'), null);

  assert.ok(cachedAtlas.addGlyph({ key: 'incoming-big', codePoint: 500, width: 30, height: 30, advancePx: 31 }));
  assert.ok(freshAtlas.addGlyph({ key: 'incoming-big', codePoint: 500, width: 30, height: 30, advancePx: 31 }));

  for (const k of probes) {
    const cachedInfo = cachedAtlas.getGlyph(k);
    const freshInfo = freshAtlas.getGlyph(k);
    assert.deepEqual(snapshotGlyphInfo(cachedInfo), snapshotGlyphInfo(freshInfo), `post-evict getGlyph(${String(k)}) matches fresh atlas`);
    assert.deepEqual(cachedAtlas.getSource(k), freshAtlas.getSource(k), `post-evict getSource(${String(k)}) matches fresh atlas`);
  }
  const cachedFast = fastLookupFor(cachedAtlas);
  const freshFast = fastLookupFor(freshAtlas);
  for (const k of probes) {
    const r1 = cachedFast.getRecord(k);
    const r2 = freshFast.getRecord(k);
    assert.equal(r1 === null, r2 === null, `post-evict rec presence matches for ${String(k)}`);
  }
  assert.equal(cachedAtlas.getGlyph('raster-F-97'), null, 'evicted glyph never resurrected from rec memo');
  assert.equal(cachedAtlas.getGlyph('F|400|normal|16|97'), null, 'evicted alias never resolves stale target');
  assert.equal(cachedAtlas.getGlyph(97), null, 'evicted cp fallback never resolves stale cpFirstKey');

  for (const k of probes) cachedAtlas.getGlyph(k);
  cachedAtlas.clear();
  freshAtlas.clear();
  for (const k of probes) assert.equal(cachedAtlas.getGlyph(k), null, `post-clear empty for ${String(k)}`);
  cachedAtlas.addGlyph({ key: 'after-clear', codePoint: 97, width: 10, height: 10 });
  assert.equal(cachedAtlas.getGlyph('a').key, 'after-clear');
});

test('M1007 teeth: >5000 distinct keys FIFO churn keeps prior lookups exact and negative cache fresh', () => {
  const atlas = createGlyphAtlas({ maxWidth: 256, maxHeight: 256, padding: 1, maxPages: 64 });
  for (let i = 0; i < 40; i += 1) {
    populatePlatformAlias(atlas, 0x4e00 + i, 'Churn');
  }
  const tracked = [];
  for (let i = 0; i < 40; i += 1) {
    const cp = 0x4e00 + i;
    const aliasKey = `Churn|400|normal|16|${cp}`;
    assert.equal(atlas.getGlyph(aliasKey).codePoint, cp);
    assert.equal(atlas.getGlyph(cp).codePoint, cp);
    assert.equal(atlas.getGlyph(`missing-${cp}`), null);
    tracked.push({ cp, aliasKey });
  }

  for (let i = 0; i < 5600; i += 1) {
    assert.equal(atlas.getGlyph(0x200000 + i), null);
    if (i % 7 === 0) assert.equal(atlas.getGlyph(`absent-alias-${i}`), null);
  }

  for (const { cp, aliasKey } of tracked) {
    assert.equal(atlas.getGlyph(aliasKey).key, `raster-Churn-${cp}`);
    assert.equal(atlas.getGlyph(cp).key, `raster-Churn-${cp}`);
    assert.equal(atlas.getGlyph(String.fromCodePoint(cp)).key, `raster-Churn-${cp}`);
  }
  assert.equal(atlas.getGlyph('absent-alias-5600'), null);

  populatePlatformAlias(atlas, 0x3000, 'Late');
  assert.equal(atlas.getGlyph('Late|400|normal|16|12288').key, 'raster-Late-12288');
  assert.equal(atlas.getGlyph(0x3000).key, 'raster-Late-12288');
});

test('M1007: 2000-step random add/replace/evict/clear/query sequence matches pinned baseline sha', async () => {
  const baseline = loadBaselineCreateGlyphAtlas();
  let baselineCreate;
  try {
    ({ createGlyphAtlas: baselineCreate } = await baseline.load());
  } finally {
    // Module stays cached in this process; remove temp source dir after import resolves.
  }
  const opts = { maxWidth: 48, maxHeight: 48, padding: 1, maxPages: 4, overflowPolicy: 'evict-lru' };
  const baseAtlas = baselineCreate(opts);
  const curAtlas = createGlyphAtlas(opts);
  const baseFast = fastLookupFor(baseAtlas);
  const curFast = fastLookupFor(curAtlas);

  let seed = 0x5eed1007;
  const rand = (n) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };

  try {
    for (let step = 0; step < 2000; step += 1) {
      const op = rand(100);
      let label = '';
      if (op < 38) {
        const cp = 90 + rand(40);
        const key = rand(4) === 0 ? `shared-${rand(6)}` : `k-${rand(70)}`;
        const w = 4 + rand(16);
        const h = 4 + rand(16);
        const desc = { key, codePoint: cp, width: w, height: h, advancePx: (cp % 17) + 1 };
        label = `add ${key} cp=${cp}`;
        assert.deepEqual(snapshotGlyphInfo(baseAtlas.addGlyph(desc)), snapshotGlyphInfo(curAtlas.addGlyph(desc)), `step ${step} ${label}`);
      } else if (op < 52) {
        const cp = 90 + rand(40);
        const tag = `F${rand(3)}`;
        const font = { family: tag, sizePx: 16 };
        const rBase = baseAtlas.addGlyphFromPlatform(
          (c) => ({ width: 8, height: 8, key: `${tag}-raster-${c}`, advancePx: c % 11 }),
          cp,
          font,
        );
        const rCur = curAtlas.addGlyphFromPlatform(
          (c) => ({ width: 8, height: 8, key: `${tag}-raster-${c}`, advancePx: c % 11 }),
          cp,
          font,
        );
        label = `platform ${tag} ${cp}`;
        assert.deepEqual(snapshotGlyphInfo(rBase), snapshotGlyphInfo(rCur), `step ${step} ${label}`);
      } else if (op < 56) {
        label = 'clear';
        baseAtlas.clear();
        curAtlas.clear();
      } else {
        const kind = rand(8);
        const queryKey = kind === 0
          ? 90 + rand(40)
          : kind === 1
            ? String.fromCodePoint(90 + rand(40))
            : kind === 2
              ? `F${rand(3)}|400|normal|16|${90 + rand(40)}`
              : kind === 3
                ? `F${rand(3)}-raster-${90 + rand(40)}`
                : kind === 4
                  ? `k-${rand(70)}`
                  : kind === 5
                    ? `shared-${rand(6)}`
                    : kind === 6
                      ? { weird: step }
                      : null;
        label = `query ${String(queryKey)}`;
        const bInfo = baseAtlas.getGlyph(queryKey);
        const cInfo = curAtlas.getGlyph(queryKey);
        assert.deepEqual(snapshotGlyphInfo(cInfo), snapshotGlyphInfo(bInfo), `step ${step} ${label} getGlyph`);
        assert.equal(curAtlas.hasGlyph(queryKey), baseAtlas.hasGlyph(queryKey), `step ${step} ${label} hasGlyph`);
        assert.equal(curAtlas.getSource(queryKey), baseAtlas.getSource(queryKey), `step ${step} ${label} getSource`);
        const bRec = baseFast.getRecord(queryKey);
        const cRec = curFast.getRecord(queryKey);
        if (bRec === null) {
          assert.equal(cRec, null, `step ${step} ${label} rec null`);
        } else {
          assert.ok(cRec !== null, `step ${step} ${label} rec non-null`);
          assert.deepEqual(Object.keys(cRec), Object.keys(bRec), `step ${step} ${label} rec keys`);
          for (const field of Object.keys(bRec)) {
            assert.deepStrictEqual(cRec[field], bRec[field], `step ${step} ${label} rec.${field}`);
          }
          if (typeof queryKey === 'string' || typeof queryKey === 'number') {
            const bDirectRec = baseFast.getRecord(bRec.key);
            const cDirectRec = curFast.getRecord(cRec.key);
            assert.equal(bDirectRec, bRec, `step ${step} ${label} baseline direct rec identity`);
            assert.equal(cDirectRec, cRec, `step ${step} ${label} direct rec identity matches fallback rec`);
          }
        }
      }
      assert.deepEqual(curAtlas.getStats(), baseAtlas.getStats(), `step ${step} stats`);
    }
  } finally {
    rmSync(baseline.dir, { recursive: true, force: true });
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import * as currentMod from '../../src/air-texture/atlas-dirty.mjs';

const BASELINE_SHA = '131d7509a203f128c4ae5271bca90f2f9b2c4e43';
const RECT_KEYS = ['x', 'y', 'w', 'h', 'width', 'height'];

async function loadBaseline(t) {
  const { execFileSync } = await import('node:child_process');
  const source = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-texture/atlas-dirty.mjs`], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const dir = mkdtempSync(join(tmpdir(), 'atlas-dirty-opt-base-'));
  const file = join(dir, 'atlas-dirty-baseline.mjs');
  writeFileSync(file, source, 'utf8');
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return import(pathToFileURL(file).href);
}

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function assertRectShapes(rects, label) {
  assert.ok(Array.isArray(rects), `${label}: array`);
  for (let i = 0; i < rects.length; i += 1) {
    assert.deepStrictEqual(Object.keys(rects[i]), RECT_KEYS, `${label}: rect ${i} keys/order`);
  }
}

function assertSnapshotShapes(snap, label) {
  assert.deepStrictEqual(Object.keys(snap), ['full', 'rects'], `${label}: snapshot keys`);
  assertRectShapes(snap.rects, label);
}

function batcherSummary(b) {
  const keys = b.pendingKeys();
  return {
    pendingKeys: keys,
    hasAnyPending: b.hasAnyPending(),
    entries: keys.map((k) => ({ key: k, hasPending: b.hasPending(k), peek: b.peek(k) })),
  };
}

test('M992 exports and ATLAS_DIRTY_DEFAULTS match pinned baseline sha', async (t) => {
  const base = await loadBaseline(t);
  assert.deepStrictEqual(Object.keys(currentMod).sort(), Object.keys(base).sort());
  assert.deepStrictEqual(currentMod.ATLAS_DIRTY_DEFAULTS, base.ATLAS_DIRTY_DEFAULTS);
  assert.ok(Object.isFrozen(currentMod.ATLAS_DIRTY_DEFAULTS));
});

test('M992 coalesceDirtyRects matches pinned baseline and returns fresh canonical rects', async (t) => {
  const base = await loadBaseline(t);
  const rng = makeRng(0x992c0a1);

  const fixedInputs = [
    [[], {}],
    [null, {}],
    [undefined, { width: 32, height: 32 }],
    [[{ x: -5, y: -5, w: 10, h: 10 }, { x: 0, y: 0, w: 2, h: 2 }], { width: 64, height: 64 }],
    [[{ x: 0, y: 0, w: 2, h: 2 }, { x: 10, y: 0, w: 2, h: 2 }, { x: 5, y: 0, w: 3, h: 2 }], { width: 64, height: 64, unionAreaRatio: 1.2 }],
    [[{ x: 0, y: 0, w: 1, h: 1 }, { x: 1, y: 0, w: 1, h: 1 }], { width: 64, height: 64 }],
    [[{ x: 0, y: 0, w: 2, h: 2 }, { x: 2, y: 2, w: 2, h: 2 }], { width: 64, height: 64, unionAreaRatio: 4 }],
    [[{ x: 1.9, y: 2.2, w: 10.2, h: 3.3, width: 99, height: 99 }], { atlasWidth: 20, atlasHeight: 20 }],
    [[null, 42, 'bad', { x: NaN, y: 0, w: 3, h: 3 }, { x: 2, y: 2, width: 4, height: 5 }], { width: 50, height: 50, maxRects: 1 }],
  ];
  for (let i = 0; i < fixedInputs.length; i += 1) {
    const [rects, opts] = fixedInputs[i];
    const want = base.coalesceDirtyRects(rects, opts);
    const got = currentMod.coalesceDirtyRects(rects, opts);
    assert.deepStrictEqual(got, want, `fixed case ${i}`);
    assertRectShapes(got, `fixed case ${i}`);
  }

  for (let iter = 0; iter < 600; iter += 1) {
    const count = Math.floor(rng() * 80);
    const rects = [];
    for (let i = 0; i < count; i += 1) {
      const cluster = rng() < 0.7;
      const x = cluster ? Math.floor(rng() * 20) - 3 : Math.floor(rng() * 140) - 20;
      const y = cluster ? Math.floor(rng() * 20) - 3 : Math.floor(rng() * 140) - 20;
      rects.push({
        x: rng() < 0.2 ? x + 0.5 : x,
        y: rng() < 0.2 ? y + 0.25 : y,
        w: rng() < 0.05 ? 0 : 1 + Math.floor(rng() * 18),
        h: rng() < 0.05 ? -2 : 1 + Math.floor(rng() * 18),
      });
    }
    const opts = {
      width: 64 + Math.floor(rng() * 64),
      height: 64 + Math.floor(rng() * 64),
      maxRects: [1, 2, 4, 8][Math.floor(rng() * 4)],
      unionAreaRatio: [0.8, 1, 1.5, 2.5][Math.floor(rng() * 4)],
    };
    const want = base.coalesceDirtyRects(rects, opts);
    const got = currentMod.coalesceDirtyRects(rects, opts);
    assert.deepStrictEqual(got, want, `random case ${iter}`);
    assertRectShapes(got, `random case ${iter}`);

    const again = currentMod.coalesceDirtyRects(rects, opts);
    assert.notStrictEqual(got, again);
    if (got.length > 0) {
      assert.notStrictEqual(got[0], again[0]);
      got[0].x = 99999;
      assert.deepStrictEqual(again, want, `fresh reference at case ${iter}`);
    }
  }
});

test('M992 createAtlasUploadBatcher 500-step random mark/peek/consume/restore/clear matches pinned baseline', async (t) => {
  const base = await loadBaseline(t);
  const seeds = [0x9920001, 0x9920002, 0x9920003, 0x9920004];
  const keys = ['a', 'b', 'c', 1, 2, 'page-0'];

  for (let s = 0; s < seeds.length; s += 1) {
    const seed = seeds[s];
    const rng = makeRng(seed);
    const opt = s === 0 ? { maxRects: 3, unionAreaRatio: 1.25 } : (s === 1 ? { maxRects: 1 } : {});
    const cur = currentMod.createAtlasUploadBatcher({ ...opt });
    const ref = base.createAtlasUploadBatcher({ ...opt });
    assert.strictEqual(cur.maxRects, ref.maxRects);
    assert.strictEqual(cur.unionAreaRatio, ref.unionAreaRatio);

    const curSnaps = [];
    const refSnaps = [];

    for (let step = 0; step < 500; step += 1) {
      const op = Math.floor(rng() * 10);
      const key = keys[Math.floor(rng() * keys.length)];

      if (op <= 3) {
        const kind = Math.floor(rng() * 6);
        let rect;
        if (kind === 0) rect = null;
        else if (kind === 1) rect = undefined;
        else if (kind === 2) rect = { x: 9999, y: 9999, w: 5, h: 5 };
        else if (kind === 3) rect = { x: -4, y: -3, w: 12, h: 11 };
        else {
          rect = {
            x: Math.floor(rng() * 64),
            y: Math.floor(rng() * 64),
            w: 1 + Math.floor(rng() * 14),
            h: 1 + Math.floor(rng() * 14),
          };
        }
        const metaKind = Math.floor(rng() * 4);
        let meta;
        if (metaKind === 0) meta = undefined;
        else if (metaKind === 1) meta = { width: 64, height: 64 };
        else if (metaKind === 2) meta = { width: 40 + Math.floor(rng() * 30), height: 40 + Math.floor(rng() * 30) };
        else meta = { atlasWidth: 80, atlasHeight: 80, tag: step };

        const got = cur.markDirty(key, rect, meta);
        const want = ref.markDirty(key, rect, meta);
        assert.strictEqual(got, want, `seed ${seed} step ${step} markDirty`);
      } else if (op === 4) {
        const got = cur.markFull(key, { width: 64, height: 64 });
        const want = ref.markFull(key, { width: 64, height: 64 });
        assert.strictEqual(got, want, `seed ${seed} step ${step} markFull`);
      } else if (op === 5) {
        const got = cur.peek(key);
        const want = ref.peek(key);
        assert.deepStrictEqual(got, want, `seed ${seed} step ${step} peek`);
        assertSnapshotShapes(got, 'peek');
        const got2 = cur.peek(key);
        assert.deepStrictEqual(got2, want);
        assert.notStrictEqual(got.rects, got2.rects);
        if (got.rects.length > 0) assert.notStrictEqual(got.rects[0], got2.rects[0]);
        if (curSnaps.length < 64) {
          curSnaps.push(got);
          refSnaps.push(want);
        }
      } else if (op === 6) {
        const got = cur.consume(key);
        const want = ref.consume(key);
        assert.deepStrictEqual(got, want, `seed ${seed} step ${step} consume`);
        assertSnapshotShapes(got, 'consume');
        assert.deepStrictEqual(cur.peek(key), ref.peek(key));
        assert.strictEqual(cur.hasPending(key), ref.hasPending(key));
        if (curSnaps.length < 64) {
          curSnaps.push(got);
          refSnaps.push(want);
        }
      } else if (op === 7) {
        let got;
        let want;
        if (curSnaps.length > 0 && rng() < 0.75) {
          const idx = Math.floor(rng() * curSnaps.length);
          got = cur.restore(key, curSnaps[idx]);
          want = ref.restore(key, refSnaps[idx]);
        } else {
          const snap = { full: rng() < 0.15, rects: [{ x: 3, y: 4, w: 9, h: 8, width: 9, height: 8 }] };
          got = cur.restore(key, snap);
          want = ref.restore(key, snap);
        }
        assert.strictEqual(got, want, `seed ${seed} step ${step} restore`);
      } else if (op === 8) {
        const clearAll = rng() < 0.08;
        if (clearAll) {
          cur.clear();
          ref.clear();
        } else {
          cur.clear(key);
          ref.clear(key);
        }
      } else {
        assert.strictEqual(cur.hasPending(key), ref.hasPending(key));
        assert.strictEqual(cur.hasAnyPending(), ref.hasAnyPending());
      }

      assert.deepStrictEqual(batcherSummary(cur), batcherSummary(ref), `seed ${seed} step ${step} summary`);
      const curKeys = cur.pendingKeys();
      for (let i = 0; i < curKeys.length; i += 1) {
        assertSnapshotShapes(cur.peek(curKeys[i]), 'summary peek');
      }
    }
  }
});

test('M992 createGlyphPageSurface 500 random dirty/consume/reset steps match pinned baseline', async (t) => {
  const base = await loadBaseline(t);
  const configs = [
    { width: 128, height: 128, format: 'r8', padding: 1 },
    { width: 96, height: 96, format: 'rgba8', padding: 2, gap: 3 },
  ];

  for (let c = 0; c < configs.length; c += 1) {
    const seed = 0x9925000 + c;
    const rng = makeRng(seed);
    const cur = currentMod.createGlyphPageSurface(configs[c]);
    const ref = base.createGlyphPageSurface(configs[c]);
    const maxX = configs[c].width - 20;
    const maxY = configs[c].height - 20;
    const srcA = new Uint8Array(32 * 32 * cur.channels);
    const srcB = new Uint8Array(32 * 32 * ref.channels);

    for (let step = 0; step < 500; step += 1) {
      const op = Math.floor(rng() * 10);

      if (op <= 4) {
        const x = Math.floor(rng() * maxX);
        const y = Math.floor(rng() * maxY);
        const w = 1 + Math.floor(rng() * 16);
        const h = 1 + Math.floor(rng() * 16);
        for (let k = 0; k < srcA.length; k += 1) {
          const v = rng() < 0.7 ? 0 : 1 + Math.floor(rng() * 254);
          srcA[k] = v;
          srcB[k] = v;
        }
        const got = cur.blitRect(x, y, w, h, srcA, 32);
        const want = ref.blitRect(x, y, w, h, srcB, 32);
        assert.deepStrictEqual(got, want, `surface c=${c} step=${step} blitRect`);
      } else if (op === 5) {
        const x = Math.floor(rng() * maxX);
        const y = Math.floor(rng() * maxY);
        const w = 1 + Math.floor(rng() * 16);
        const h = 1 + Math.floor(rng() * 16);
        srcA.fill(step % 3 === 0 ? 0 : 7);
        srcB.fill(step % 3 === 0 ? 0 : 7);
        const got = cur.writeSubRect(x, y, w, h, srcA);
        const want = ref.writeSubRect(x, y, w, h, srcB);
        assert.strictEqual(got, want, `surface c=${c} step=${step} writeSubRect`);
      } else if (op === 6) {
        cur.markFullDirty();
        ref.markFullDirty();
      } else if (op === 7) {
        const got = cur.getDirtyRects();
        const want = ref.getDirtyRects();
        assert.deepStrictEqual(got, want, `surface c=${c} step=${step} getDirtyRects`);
        assertRectShapes(got, 'surface getDirtyRects');
        const gotAgain = cur.getDirtyRects();
        assert.deepStrictEqual(gotAgain, want);
        if (got.length > 0) assert.notStrictEqual(got[0], gotAgain[0]);
      } else if (op === 8) {
        const got = cur.consumeDirtyRects();
        const want = ref.consumeDirtyRects();
        assert.deepStrictEqual(got, want, `surface c=${c} step=${step} consumeDirtyRects`);
        assert.deepStrictEqual(cur.getDirtyRects(), ref.getDirtyRects());
      } else {
        cur.reset();
        ref.reset();
        assert.deepStrictEqual({ ...cur.shelf }, { ...ref.shelf });
        assert.deepStrictEqual(cur.getDirtyRects(), ref.getDirtyRects());
        assert.deepStrictEqual(cur.consumeDirtyRects(), ref.consumeDirtyRects());
        assert.deepStrictEqual(cur.getDirtyRects(), []);
        assert.deepStrictEqual(ref.getDirtyRects(), []);
      }

      assert.deepStrictEqual(cur.getDirtyRects(), ref.getDirtyRects(), `surface c=${c} step=${step} dirty state`);
      assert.deepStrictEqual({ ...cur.shelf }, { ...ref.shelf });
      assert.deepStrictEqual(cur.getPixels(), ref.getPixels());
    }
  }
});

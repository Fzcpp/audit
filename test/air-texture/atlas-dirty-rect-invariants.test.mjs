// M1278: atlas-dirty rect union/clamping/empty-dirty invariants.
// Pure Node only (no GL/browser): exercises normalizeDirtyRect,
// coalesceDirtyRects, createAtlasUploadBatcher and
// extractTightlyPackedSubRect from src/air-texture/atlas-dirty.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeDirtyRect,
  coalesceDirtyRects,
  createAtlasUploadBatcher,
  extractTightlyPackedSubRect,
} from '../../src/air-texture/atlas-dirty.mjs';

function assertInBounds(r, W, H, label = 'rect') {
  assert.ok(Number.isInteger(r.x) && Number.isInteger(r.y), `${label}: integer origin`);
  assert.ok(Number.isInteger(r.w) && Number.isInteger(r.h), `${label}: integer size`);
  assert.ok(r.x >= 0 && r.y >= 0, `${label}: no negative x/y (${r.x},${r.y})`);
  assert.ok(r.w > 0 && r.h > 0, `${label}: positive area`);
  assert.ok(r.x + r.w <= W && r.y + r.h <= H, `${label}: within [0,${W}]x[0,${H}] (x+w=${r.x + r.w}, y+h=${r.y + r.h})`);
  assert.equal(r.width, r.w, `${label}: width mirrors w`);
  assert.equal(r.height, r.h, `${label}: height mirrors h`);
}

// Independent reference clamp: a (possibly fractional) rect covers pixels
// [floor(x), ceil(x+w)) x [floor(y), ceil(y+h)); intersect with the atlas.
function referenceClamp(rect, W, H) {
  const w0 = rect.w !== undefined ? rect.w : rect.width;
  const h0 = rect.h !== undefined ? rect.h : rect.height;
  const left = Math.max(0, Math.floor(rect.x));
  const top = Math.max(0, Math.floor(rect.y));
  const right = Math.min(W, Math.ceil(rect.x + w0));
  const bottom = Math.min(H, Math.ceil(rect.y + h0));
  if (right <= left || bottom <= top) return null;
  return { x: left, y: top, w: right - left, h: bottom - top, width: right - left, height: bottom - top };
}

function coversAllPixels(clamped, outputs) {
  for (let y = clamped.y; y < clamped.y + clamped.h; y += 1) {
    for (let x = clamped.x; x < clamped.x + clamped.w; x += 1) {
      const hit = outputs.some((o) => x >= o.x && x < o.x + o.w && y >= o.y && y < o.y + o.h);
      if (!hit) return { x, y };
    }
  }
  return null;
}

test('M1278 normalizeDirtyRect clamps negative/overflow coords to [0,W]x[0,H]', () => {
  const cases = [
    // [rect, W, H, expected {x,y,w,h} | null]
    [{ x: -10, y: -10, w: 20, h: 20 }, 64, 64, { x: 0, y: 0, w: 10, h: 10 }],
    [{ x: -5, y: 10, w: 20, h: 10 }, 64, 64, { x: 0, y: 10, w: 15, h: 10 }],
    [{ x: 10, y: -5, w: 10, h: 20 }, 64, 64, { x: 10, y: 0, w: 10, h: 15 }],
    [{ x: 60, y: 0, w: 20, h: 10 }, 64, 64, { x: 60, y: 0, w: 4, h: 10 }],
    [{ x: 0, y: 60, w: 10, h: 20 }, 64, 64, { x: 0, y: 60, w: 10, h: 4 }],
    [{ x: -100, y: -100, w: 1000, h: 1000 }, 64, 64, { x: 0, y: 0, w: 64, h: 64 }],
    [{ x: 54, y: 54, w: 10, h: 10 }, 64, 64, { x: 54, y: 54, w: 10, h: 10 }], // ends exactly at edge: kept whole
    [{ x: -20, y: 0, w: 10, h: 10 }, 64, 64, null], // fully left of atlas
    [{ x: 0, y: -20, w: 10, h: 10 }, 64, 64, null], // fully above atlas
    [{ x: 100, y: 0, w: 10, h: 10 }, 64, 64, null], // fully right of atlas
    [{ x: 0, y: 100, w: 10, h: 10 }, 64, 64, null], // fully below atlas
    [{ x: 64, y: 0, w: 10, h: 10 }, 64, 64, null], // origin on right edge: zero columns
    [{ x: 0, y: 64, w: 10, h: 10 }, 64, 64, null], // origin on bottom edge: zero rows
    [{ x: 0, y: 0, w: 0, h: 10 }, 64, 64, null], // zero width
    [{ x: 0, y: 0, w: 10, h: 0 }, 64, 64, null], // zero height
    [{ x: 10, y: 0, w: -5, h: 10 }, 64, 64, null], // negative width
    [{ x: 0, y: 0, w: 10, h: 10 }, 0, 64, null], // zero-width atlas
    [{ x: 0, y: 0, w: 10, h: 10 }, 64, 0, null], // zero-height atlas
    [{ x: 0, y: 0, width: 10, height: 12 }, 64, 64, { x: 0, y: 0, w: 10, h: 12 }], // width/height form
  ];
  for (const [rect, W, H, expected] of cases) {
    const got = normalizeDirtyRect(rect, W, H);
    if (expected === null) {
      assert.equal(got, null, `${JSON.stringify(rect)} in ${W}x${H} must normalize to null`);
    } else {
      assert.deepEqual(
        { x: got.x, y: got.y, w: got.w, h: got.h },
        expected,
        `${JSON.stringify(rect)} in ${W}x${H}`,
      );
      assertInBounds(got, W, H, JSON.stringify(rect));
      assert.equal(got.width, got.w);
      assert.equal(got.height, got.h);
    }
    // Cross-check against the independent floor/ceil reference clamp.
    assert.deepEqual(got, referenceClamp(rect, W, H), `reference clamp mismatch for ${JSON.stringify(rect)}`);
  }
});

test('M1278 normalizeDirtyRect fractional rects cover every touched pixel (ceil right/bottom)', () => {
  const cases = [
    // [1.9,12.1) x [2.9,13.7) touches columns 1..12, rows 2..13.
    [{ x: 1.9, y: 2.9, w: 10.2, h: 10.8 }, 64, 64, { x: 1, y: 2, w: 12, h: 12 }],
    [{ x: -2.5, y: -1.5, w: 10, h: 10 }, 64, 64, { x: 0, y: 0, w: 8, h: 9 }],
    [{ x: -0.5, y: 0, w: 1, h: 2 }, 64, 64, { x: 0, y: 0, w: 1, h: 2 }],
    [{ x: -0.9, y: 0, w: 0.5, h: 2 }, 64, 64, null], // interval entirely left of pixel 0
    [{ x: 63.5, y: 0, w: 4, h: 4 }, 64, 64, { x: 63, y: 0, w: 1, h: 4 }], // clamped at right edge
    [{ x: 2, y: 2, w: 10, h: 10 }, 64, 64, { x: 2, y: 2, w: 10, h: 10 }], // integers stay exact, no overshoot
  ];
  for (const [rect, W, H, expected] of cases) {
    const got = normalizeDirtyRect(rect, W, H);
    if (expected === null) {
      assert.equal(got, null, `${JSON.stringify(rect)} must normalize to null`);
    } else {
      assert.deepEqual({ x: got.x, y: got.y, w: got.w, h: got.h }, expected, JSON.stringify(rect));
    }
    assert.deepEqual(got, referenceClamp(rect, W, H), `reference clamp mismatch for ${JSON.stringify(rect)}`);
  }
});

test('M1278 coalesceDirtyRects: overlapping/contained/edge-adjacent merge exactly, disjoint stay separate', () => {
  const opts = { width: 64, height: 64 };

  // Overlapping: union covers both, single rect.
  let out = coalesceDirtyRects([{ x: 0, y: 0, w: 10, h: 10 }, { x: 5, y: 5, w: 10, h: 10 }], opts);
  assert.equal(out.length, 1);
  assert.deepEqual({ x: out[0].x, y: out[0].y, w: out[0].w, h: out[0].h }, { x: 0, y: 0, w: 15, h: 15 });

  // Contained: inner rect absorbed, outer unchanged.
  out = coalesceDirtyRects([{ x: 0, y: 0, w: 10, h: 10 }, { x: 2, y: 2, w: 3, h: 3 }], opts);
  assert.equal(out.length, 1);
  assert.deepEqual({ x: out[0].x, y: out[0].y, w: out[0].w, h: out[0].h }, { x: 0, y: 0, w: 10, h: 10 });

  // Edge-adjacent (share a full edge): waste-free merge in both input orders.
  for (const rects of [
    [{ x: 0, y: 0, w: 10, h: 10 }, { x: 10, y: 0, w: 10, h: 10 }],
    [{ x: 10, y: 0, w: 10, h: 10 }, { x: 0, y: 0, w: 10, h: 10 }],
    [{ x: 0, y: 0, w: 10, h: 10 }, { x: 0, y: 10, w: 10, h: 10 }],
  ]) {
    out = coalesceDirtyRects(rects, opts);
    assert.equal(out.length, 1, `edge-adjacent ${JSON.stringify(rects)} merges to one rect`);
    assert.equal(out[0].w * out[0].h, 200, 'edge-adjacent union has no wasted pixels');
  }

  // Corner-only touch: bounding-box union wastes the two empty quadrants
  // (area 400 vs summed 200, ratio 2 > 1.5) so rects must stay separate.
  out = coalesceDirtyRects([{ x: 0, y: 0, w: 10, h: 10 }, { x: 10, y: 10, w: 10, h: 10 }], opts);
  assert.equal(out.length, 2, 'corner-only touch must not force a wasteful merge');
  out = coalesceDirtyRects([{ x: 0, y: 0, w: 2, h: 2 }, { x: 2, y: 2, w: 2, h: 2 }], opts);
  assert.equal(out.length, 2, 'tiny corner-touch squares stay separate (union ratio 2 > 1.5)');

  // Disjoint far rects: both preserved separately (count <= maxRects).
  out = coalesceDirtyRects([{ x: 0, y: 0, w: 4, h: 4 }, { x: 30, y: 30, w: 4, h: 4 }], opts);
  assert.equal(out.length, 2);
  for (const src of [{ x: 0, y: 0 }, { x: 30, y: 30 }]) {
    assert.ok(out.some((o) => o.x === src.x && o.y === src.y && o.w === 4 && o.h === 4), `disjoint rect at ${src.x},${src.y} preserved`);
  }

  // Every output in bounds for a mixed hostile batch.
  out = coalesceDirtyRects([
    { x: -10, y: -10, w: 30, h: 30 },
    { x: 50, y: 50, w: 30, h: 30 },
    { x: -99, y: 0, w: 10, h: 10 },
    { x: 0, y: 0, w: 0, h: 5 },
  ], opts);
  assert.ok(out.length >= 1);
  for (const r of out) assertInBounds(r, 64, 64);
});

test('M1278 coalesceDirtyRects randomized invariants: in-bounds, integer, full pixel coverage, count cap', () => {
  let seed = 987654321;
  const rnd = (n) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };
  for (const maxRects of [4, 1, 2]) {
    for (let trial = 0; trial < 120; trial += 1) {
      const W = 64;
      const H = 48;
      const rects = [];
      const nRects = 1 + rnd(20);
      for (let i = 0; i < nRects; i += 1) {
        // Mix integer and fractional coords, including negative/overflow.
        const frac = rnd(3) === 0;
        rects.push({
          x: rnd(90) - 15 + (frac ? 0.35 : 0),
          y: rnd(80) - 15 + (frac ? 0.65 : 0),
          w: rnd(25) + (frac ? 0.5 : 0),
          h: rnd(25) + (frac ? 0.25 : 0),
        });
      }
      const out = coalesceDirtyRects(rects, { width: W, height: H, maxRects });
      assert.ok(out.length <= maxRects, `count ${out.length} <= maxRects ${maxRects} (trial ${trial})`);
      for (const o of out) assertInBounds(o, W, H, `trial ${trial} maxRects=${maxRects}`);
      for (const src of rects) {
        const clamped = referenceClamp(src, W, H);
        if (!clamped) continue;
        const missing = coversAllPixels(clamped, out);
        assert.equal(missing, null, `trial ${trial}: pixel ${JSON.stringify(missing)} of ${JSON.stringify(src)} uncovered by ${JSON.stringify(out)}`);
      }
    }
  }
});

test('M1278 empty dirty handling: no rects in, no rects out, nothing pending', () => {
  assert.deepEqual(coalesceDirtyRects([], { width: 64, height: 64 }), []);
  assert.deepEqual(coalesceDirtyRects(null, { width: 64, height: 64 }), []);
  assert.deepEqual(coalesceDirtyRects(undefined, { width: 64, height: 64 }), []);
  assert.deepEqual(
    coalesceDirtyRects([{ x: -99, y: 0, w: 10, h: 10 }, { x: 0, y: 0, w: 0, h: 0 }, null, 42], { width: 64, height: 64 }),
    [],
    'all-invalid batch coalesces to empty list',
  );

  const batcher = createAtlasUploadBatcher();
  assert.deepEqual(batcher.peek('never-seen'), { full: false, rects: [] });
  assert.equal(batcher.hasPending('never-seen'), false);
  assert.deepEqual(batcher.pendingKeys(), []);
  assert.deepEqual(batcher.consume('never-seen'), { full: false, rects: [] }, 'consume of unknown key is an empty snapshot');
  assert.equal(batcher.hasPending('never-seen'), false, 'consume of unknown key creates no pending state');

  // Fully-out-of-atlas rect: rejected, marks nothing pending.
  assert.equal(batcher.markDirty('k', { x: -99, y: 0, w: 10, h: 10 }, { width: 64, height: 64 }), false);
  assert.equal(batcher.hasPending('k'), false);
  assert.deepEqual(batcher.peek('k'), { full: false, rects: [] });

  // Zero-area rect: rejected the same way.
  assert.equal(batcher.markDirty('k', { x: 0, y: 0, w: 0, h: 10 }, { width: 64, height: 64 }), false);
  assert.equal(batcher.hasPending('k'), false);
});

test('M1278 batcher marks dirty only until successful consume; failed upload keeps dirty for retry', () => {
  const batcher = createAtlasUploadBatcher();
  batcher.markDirty('page0', { x: -5, y: -5, w: 20, h: 20 }, { width: 64, height: 64 });
  assert.equal(batcher.hasPending('page0'), true);
  const before = batcher.peek('page0');
  assert.deepEqual(
    before.rects.map((r) => ({ x: r.x, y: r.y, w: r.w, h: r.h })),
    [{ x: 0, y: 0, w: 15, h: 15 }],
    'negative-origin dirty rect clamped at mark time',
  );

  // Peek must not clear: a caller that uploads from a peek snapshot and then
  // fails (uploadFn returns false) still has the dirty rects pending.
  const attempt = (uploadFn) => {
    const snapshot = batcher.peek('page0');
    let ok;
    try {
      ok = uploadFn(snapshot.rects);
    } catch (_err) {
      ok = false;
    }
    if (ok === true) {
      batcher.consume('page0');
      return true;
    }
    batcher.restore('page0', snapshot);
    return false;
  };

  assert.equal(attempt(() => false), false, 'upload returning false fails the attempt');
  assert.equal(batcher.hasPending('page0'), true, 'dirty remains pending after failed upload');
  assert.deepEqual(batcher.peek('page0'), before, 'retry snapshot identical to first attempt');

  assert.equal(attempt(() => { throw new Error('GL error'); }), false, 'throwing upload fails the attempt');
  assert.equal(batcher.hasPending('page0'), true, 'dirty remains pending after throwing upload');
  assert.deepEqual(batcher.peek('page0'), before);

  assert.equal(attempt(() => true), true, 'successful upload consumes');
  assert.equal(batcher.hasPending('page0'), false);
  assert.deepEqual(batcher.peek('page0'), { full: false, rects: [] });
});

test('M1278 batcher restore after failure merges rects dirtied during the failed attempt', () => {
  const batcher = createAtlasUploadBatcher();
  batcher.markDirty('k', { x: 0, y: 0, w: 5, h: 5 }, { width: 64, height: 64 });
  const snapshot = batcher.peek('k');
  batcher.consume('k');
  // A new glyph lands while the (failing) upload is in flight.
  batcher.markDirty('k', { x: 20, y: 20, w: 5, h: 5 }, { width: 64, height: 64 });
  batcher.restore('k', snapshot);
  const after = batcher.peek('k');
  assert.equal(batcher.hasPending('k'), true);
  assert.equal(coversAllPixels({ x: 0, y: 0, w: 5, h: 5 }, after.rects), null, 'restored pre-attempt rect covered');
  assert.equal(coversAllPixels({ x: 20, y: 20, w: 5, h: 5 }, after.rects), null, 'during-attempt rect not dropped by restore');

  // Full snapshots restore as full.
  const b2 = createAtlasUploadBatcher();
  b2.markFull('p');
  const fullSnap = b2.peek('p');
  b2.consume('p');
  assert.equal(b2.hasPending('p'), false);
  b2.restore('p', fullSnap);
  assert.deepEqual(b2.peek('p'), { full: true, rects: [] });

  // Restoring an empty snapshot is a no-op that leaves nothing pending.
  const b3 = createAtlasUploadBatcher();
  assert.equal(b3.restore('e', { full: false, rects: [] }), true);
  assert.equal(b3.hasPending('e'), false);
  assert.deepEqual(b3.pendingKeys(), []);
  assert.equal(b3.restore('e', null), false, 'null snapshot restore rejected');
});

test('M1278 batcher peek/consume snapshots are isolated from internal state', () => {
  const batcher = createAtlasUploadBatcher();
  batcher.markDirty('k', { x: 0, y: 0, w: 5, h: 5 }, { width: 64, height: 64 });
  const snap = batcher.peek('k');
  snap.rects[0].x = 999;
  snap.rects.push({ x: 1, y: 1, w: 1, h: 1, width: 1, height: 1 });
  assert.deepEqual(
    batcher.peek('k').rects.map((r) => ({ x: r.x, y: r.y, w: r.w, h: r.h })),
    [{ x: 0, y: 0, w: 5, h: 5 }],
    'mutating a peek snapshot must not corrupt pending state',
  );
});

test('M1278 extractTightlyPackedSubRect: exact bytes for in-bounds rects, null for out-of-bounds', () => {
  const W = 16;
  const pixels = new Uint8Array(W * 16);
  for (let i = 0; i < pixels.length; i += 1) pixels[i] = i & 0xff;

  const got = extractTightlyPackedSubRect(pixels, W, { x: 2, y: 3, w: 4, h: 2 });
  const expected = new Uint8Array(8);
  for (let r = 0; r < 2; r += 1) {
    expected.set(pixels.subarray((3 + r) * W + 2, (3 + r) * W + 6), r * 4);
  }
  assert.deepEqual(got, expected, 'tightly packed rows copied exactly (no stride leak)');

  // width/height field form accepted.
  assert.deepEqual(extractTightlyPackedSubRect(pixels, W, { x: 2, y: 3, width: 4, height: 2 }), expected);

  // Out-of-bounds / empty rects rejected rather than clamped into wrong bytes.
  assert.equal(extractTightlyPackedSubRect(pixels, W, { x: -1, y: 0, w: 4, h: 2 }), null);
  assert.equal(extractTightlyPackedSubRect(pixels, W, { x: 14, y: 0, w: 4, h: 2 }), null, 'x+w beyond atlas width');
  assert.equal(extractTightlyPackedSubRect(pixels, W, { x: 0, y: 0, w: 0, h: 2 }), null);
  assert.equal(extractTightlyPackedSubRect(pixels, W, { x: 0, y: 0, w: 4, h: 0 }), null);
  assert.equal(extractTightlyPackedSubRect(pixels, W, { x: 0, y: 100, w: 4, h: 2 }), null, 'rows beyond pixel buffer');
  assert.equal(extractTightlyPackedSubRect(null, W, { x: 0, y: 0, w: 4, h: 2 }), null);
});

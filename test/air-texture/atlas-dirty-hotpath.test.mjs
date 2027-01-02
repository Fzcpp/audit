import test from 'node:test';
import assert from 'node:assert/strict';
import { coalesceDirtyRects, ATLAS_DIRTY_DEFAULTS } from '../../src/air-texture/atlas-dirty.mjs';

// HOTB05: coalesceDirtyRects folds in a single pass with in-place rect
// updates. These tests pin numeric equivalence against an allocation-heavy
// reference implementation of the original algorithm, plus shape/determinism.

function referenceCoalesce(rects, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const read = (k) => { try { return opts[k]; } catch (_e) { return undefined; } };
  const rawW = read('width') !== undefined ? read('width') : read('atlasWidth');
  const rawH = read('height') !== undefined ? read('height') : read('atlasHeight');
  const aw = rawW !== undefined ? rawW : 0x7fffffff;
  const ah = rawH !== undefined ? rawH : 0x7fffffff;
  const mrNum = opts.maxRects === undefined || opts.maxRects === null ? ATLAS_DIRTY_DEFAULTS.maxRects : Number(opts.maxRects);
  const maxRects = Number.isInteger(mrNum) && mrNum >= 1 ? mrNum : ATLAS_DIRTY_DEFAULTS.maxRects;
  const ratioNum = opts.unionAreaRatio === undefined || opts.unionAreaRatio === null ? ATLAS_DIRTY_DEFAULTS.unionAreaRatio : Number(opts.unionAreaRatio);
  const ratio = ratioNum > 0 ? ratioNum : ATLAS_DIRTY_DEFAULTS.unionAreaRatio;

  const clamp = (v, lo, hi) => { const n = Math.floor(Number(v)); if (!Number.isFinite(n)) return lo; return n < lo ? lo : (n > hi ? hi : n); };
  const norm = (rect) => {
    if (!rect || typeof rect !== 'object') return null;
    let x = Number(rect.x); let y = Number(rect.y);
    let w = rect.w !== undefined ? Number(rect.w) : (rect.width !== undefined ? Number(rect.width) : NaN);
    let h = rect.h !== undefined ? Number(rect.h) : (rect.height !== undefined ? Number(rect.height) : NaN);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return null;
    if (x < 0) { w += x; x = 0; }
    if (y < 0) { h += y; y = 0; }
    const nx = Math.floor(x); const ny = Math.floor(y);
    const nw = Math.ceil(x + w) - nx; const nh = Math.ceil(y + h) - ny;
    const cx = clamp(nx, 0, aw); const cy = clamp(ny, 0, ah);
    const r = clamp(nx + nw, 0, aw); const b = clamp(ny + nh, 0, ah);
    if (r - cx <= 0 || b - cy <= 0) return null;
    return { x: cx, y: cy, w: r - cx, h: b - cy, width: r - cx, height: b - cy };
  };
  const unionRect = (a, b) => {
    const x = Math.min(a.x, b.x); const y = Math.min(a.y, b.y);
    const w = Math.max(a.x + a.w, b.x + b.w) - x; const h = Math.max(a.y + a.h, b.y + b.h) - y;
    return { x, y, w, h, width: w, height: h };
  };
  const area = (r) => r.w * r.h;
  const uArea = (a, b) => (Math.max(a.x + a.w, b.x + b.w) - Math.min(a.x, b.x)) * (Math.max(a.y + a.h, b.y + b.h) - Math.min(a.y, b.y));
  const ratioOf = (a, b) => { const s = area(a) + area(b); return s > 0 ? uArea(a, b) / s : Infinity; };
  const shareEdge = (a, b) => {
    const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
    const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    return (ox > 0 && oy >= 0) || (oy > 0 && ox >= 0);
  };
  const edgeDist = (a, b) => {
    const dx = Math.max(0, Math.max(a.x - (b.x + b.w), b.x - (a.x + a.w)));
    const dy = Math.max(0, Math.max(a.y - (b.y + b.h), b.y - (a.y + a.h)));
    return dx * dx + dy * dy;
  };

  const list = [];
  for (const item of rects) { const n = norm(item); if (n) list.push(n); }
  const merged = [];
  for (const item of list) {
    let current = item; let i = 0;
    while (i < merged.length) {
      const other = merged[i];
      if (shareEdge(current, other) || ratioOf(current, other) <= ratio) {
        current = unionRect(current, other); merged.splice(i, 1); i = 0; continue;
      }
      i += 1;
    }
    merged.push(current);
  }
  const areas = merged.map(area);
  while (merged.length > maxRects) {
    let bi = 0; let bj = 1; let bc = Infinity;
    for (let i = 0; i < merged.length; i += 1) {
      const a = merged[i]; const ar = a.x + a.w; const ab = a.y + a.h;
      for (let j = i + 1; j < merged.length; j += 1) {
        const b = merged[j];
        const ua = (Math.max(ar, b.x + b.w) - Math.min(a.x, b.x)) * (Math.max(ab, b.y + b.h) - Math.min(a.y, b.y));
        const extra = ua - areas[i] - areas[j];
        const cost = extra >= 0 ? extra : edgeDist(a, b) + ua * 1e-3;
        if (cost < bc) { bc = cost; bi = i; bj = j; }
      }
    }
    const combined = unionRect(merged[bi], merged[bj]);
    merged.splice(bj, 1); areas.splice(bj, 1);
    merged[bi] = combined; areas[bi] = combined.w * combined.h;
  }
  return merged.map((r) => ({ x: r.x, y: r.y, w: r.w, h: r.h, width: r.w, height: r.h }));
}

function lcg(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 0x100000000; };
}

test('HOTB05 coalesce: overlapping and edge-adjacent rects merge into tight union', () => {
  const out = coalesceDirtyRects([
    { x: 0, y: 0, w: 10, h: 10 },
    { x: 10, y: 0, w: 5, h: 10 },
    { x: 100, y: 100, w: 4, h: 4 },
  ]);
  assert.deepEqual(out, [
    { x: 0, y: 0, w: 15, h: 10, width: 15, height: 10 },
    { x: 100, y: 100, w: 4, h: 4, width: 4, height: 4 },
  ]);
});

test('HOTB05 coalesce: ratio rule absorbs nearby rects, drops out-of-bounds and zero-area', () => {
  const out = coalesceDirtyRects([
    { x: 0, y: 0, w: 10, h: 10 },
    { x: 11, y: 0, w: 10, h: 10 },
    { x: -5, y: -5, w: 5, h: 5 },
    { x: 999, y: 999, w: 10, h: 10 },
    { x: 5, y: 5, w: 0, h: 0 },
  ], { width: 100, height: 100 });
  assert.deepEqual(out, [{ x: 0, y: 0, w: 21, h: 10, width: 21, height: 10 }]);
});

test('HOTB05 coalesce: maxRects fold picks the minimal extra-area pair deterministically', () => {
  const input = [
    { x: 0, y: 0, w: 2, h: 2 },
    { x: 50, y: 50, w: 2, h: 2 },
    { x: 55, y: 50, w: 2, h: 2 },
    { x: 200, y: 200, w: 2, h: 2 },
    { x: 400, y: 400, w: 2, h: 2 },
  ];
  const out = coalesceDirtyRects(input, { maxRects: 3, unionAreaRatio: 1.01 });
  assert.equal(out.length, 3);
  assert.deepEqual(out, [
    { x: 0, y: 0, w: 57, h: 52, width: 57, height: 52 },
    { x: 200, y: 200, w: 2, h: 2, width: 2, height: 2 },
    { x: 400, y: 400, w: 2, h: 2, width: 2, height: 2 },
  ]);
  assert.deepEqual(out, referenceCoalesce(input, { maxRects: 3, unionAreaRatio: 1.01 }));
});

test('HOTB05 coalesce: returned rects are fresh objects with the documented shape', () => {
  const src = { x: 3, y: 4, width: 7, height: 8 };
  const out = coalesceDirtyRects([src]);
  assert.equal(out.length, 1);
  assert.notEqual(out[0], src);
  assert.deepEqual(Object.keys(out[0]).sort(), ['h', 'height', 'w', 'width', 'x', 'y']);
  assert.deepEqual(out[0], { x: 3, y: 4, w: 7, h: 8, width: 7, height: 8 });
  assert.equal(src.width, 7);
  assert.equal(src.x, 3);
});

test('HOTB05 coalesce: degenerate inputs match reference and hostile proxy fails closed', () => {
  assert.deepEqual(coalesceDirtyRects(null), []);
  assert.deepEqual(coalesceDirtyRects(undefined), []);
  assert.deepEqual(coalesceDirtyRects([]), []);
  const fractional = [
    { x: 1.9, y: 2.2, w: 10.2, h: 3.3 },
    { x: 12.1, y: 2.2, w: 4.4, h: 3.3 },
    { x: 1.9, y: 2.2, w: 2, h: 2 },
  ];
  assert.deepEqual(coalesceDirtyRects(fractional), referenceCoalesce(fractional));

  const cause = new Error('hostile');
  const hostile = new Proxy([{ x: 0, y: 0, w: 4, h: 4 }, { x: 2, y: 2, w: 4, h: 4 }], {
    get(target, prop, receiver) {
      if (prop === 'length') throw cause;
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.throws(() => coalesceDirtyRects(hostile), (err) => err.code === 'ATLAS_DIRTY_LIST_INVALID' && err.cause === cause);
  assert.deepEqual(coalesceDirtyRects([{ x: 0, y: 0, w: 4, h: 4 }]), [{ x: 0, y: 0, w: 4, h: 4, width: 4, height: 4 }]);
});

test('HOTB05 coalesce: randomized equivalence with reference over 200 cases', () => {
  const rnd = lcg(0x679);
  for (let c = 0; c < 200; c += 1) {
    const n = 1 + Math.floor(rnd() * 24);
    const rects = [];
    for (let i = 0; i < n; i += 1) {
      rects.push({
        x: Math.floor(rnd() * 60) - 4,
        y: Math.floor(rnd() * 60) - 4,
        w: 1 + Math.floor(rnd() * 20),
        h: 1 + Math.floor(rnd() * 20),
      });
    }
    const options = {
      width: 48 + Math.floor(rnd() * 32),
      height: 48 + Math.floor(rnd() * 32),
      maxRects: 1 + Math.floor(rnd() * 5),
      unionAreaRatio: 1 + rnd() * 1.2,
    };
    const got = coalesceDirtyRects(rects, options);
    const want = referenceCoalesce(rects, options);
    assert.deepEqual(got, want, `case ${c}`);
    assert.ok(got.length <= options.maxRects, `case ${c} maxRects bound`);
  }
});

test('HOTB05 coalesce: deterministic across repeated calls (no shared mutable state)', () => {
  const input = [
    { x: 0, y: 0, w: 10, h: 10 },
    { x: 20, y: 0, w: 10, h: 10 },
    { x: 40, y: 0, w: 10, h: 10 },
    { x: 60, y: 0, w: 10, h: 10 },
    { x: 80, y: 0, w: 10, h: 10 },
    { x: 100, y: 0, w: 10, h: 10 },
  ];
  const first = coalesceDirtyRects(input, { maxRects: 2, unionAreaRatio: 1.01 });
  const second = coalesceDirtyRects(input, { maxRects: 2, unionAreaRatio: 1.01 });
  assert.deepEqual(first, second);
  assert.equal(first.length, 2);
  assert.deepEqual(input[0], { x: 0, y: 0, w: 10, h: 10 });
});

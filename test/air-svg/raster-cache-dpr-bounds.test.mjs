import test from 'node:test';
import assert from 'node:assert/strict';
import { createSvgRasterCache } from '../../src/air-svg/raster-cache.mjs';
import { parseSvg, makeDoc, deferred } from './helpers.mjs';

// M1319: size/DPR key separation + maxEntries bounds invariants.
// Pure Node, counting fake decoders only (no Chrome).

const SIMPLE = '<svg viewBox="0 0 24 24"><path d="M0 0" fill="red"/></svg>';
const PREFIX = 'data:image/svg+xml;charset=utf-8,';

function countingDecoder() {
  const requests = [];
  const calls = [];
  const decodeImage = async (src, request) => {
    calls.push(src);
    requests.push({ ...request });
    return {
      image: `img-${request.width}x${request.height}@${request.dpr}`,
      width: request.width,
      height: request.height,
    };
  };
  return { decodeImage, requests, calls };
}

function markupOf(src) {
  return decodeURIComponent(src.slice(PREFIX.length));
}

// --- 24x24 vs 48x48 must never return a wrong-sized bitmap ---

test('M1319: 48x48 then 24x24 return their own sizes (large-first order)', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const fake = countingDecoder();
  const cache = createSvgRasterCache({ decodeImage: fake.decodeImage });

  const large = await cache.rasterize(svg, { width: 48, height: 48 });
  const small = await cache.rasterize(svg, { width: 24, height: 24 });

  assert.equal(large.width, 48);
  assert.equal(large.height, 48);
  assert.equal(small.width, 24);
  assert.equal(small.height, 24);
  assert.notEqual(large.key, small.key);
  assert.match(large.key, /^48x48@1\|/);
  assert.match(small.key, /^24x24@1\|/);
  assert.deepEqual(fake.requests, [
    { width: 48, height: 48, dpr: 1 },
    { width: 24, height: 24, dpr: 1 },
  ]);
  // Re-requesting either size still returns that size's bitmap.
  assert.equal((await cache.rasterize(svg, { width: 48, height: 48 })).width, 48);
  assert.equal((await cache.rasterize(svg, { width: 24, height: 24 })).width, 24);
  assert.equal(fake.requests.length, 2);
});

test('M1319: 24x24 then 48x48 return their own sizes (small-first order)', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const fake = countingDecoder();
  const cache = createSvgRasterCache({ decodeImage: fake.decodeImage });

  const small = await cache.rasterize(svg, { width: 24, height: 24 });
  const large = await cache.rasterize(svg, { width: 48, height: 48 });

  assert.equal(small.width, 24);
  assert.equal(large.width, 48);
  assert.notEqual(small.image, large.image);
  assert.equal(cache.size(), 2);
  assert.deepEqual(fake.requests.map((r) => r.width), [24, 48]);
});

// --- dpr 1 vs 2: physical (device-pixel) dimensions per contract ---

test('M1319: dpr 1 vs 2 rasterize distinct physical sizes for one logical size', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const fake = countingDecoder();
  const cache = createSvgRasterCache({ decodeImage: fake.decodeImage });

  const at1 = await cache.rasterize(svg, { width: 24, height: 24, dpr: 1 });
  const at2 = await cache.rasterize(svg, { width: 24, height: 24, dpr: 2 });

  assert.equal(at1.width, 24);
  assert.equal(at2.width, 48);
  assert.equal(at2.height, 48);
  assert.match(at1.key, /^24x24@1\|/);
  assert.match(at2.key, /^24x24@2\|/);
  assert.deepEqual(fake.requests, [
    { width: 24, height: 24, dpr: 1 },
    { width: 48, height: 48, dpr: 2 },
  ]);
  // The serialized root carries the device-pixel size per variant.
  assert.match(markupOf(fake.calls[0]), /width="24" height="24"/);
  assert.match(markupOf(fake.calls[1]), /width="48" height="48"/);
  // Each DPR variant keeps serving its own physical size afterwards.
  assert.equal((await cache.rasterize(svg, { width: 24, height: 24, dpr: 1 })).width, 24);
  assert.equal((await cache.rasterize(svg, { width: 24, height: 24, dpr: 2 })).width, 48);
  assert.equal(fake.requests.length, 2);
});

test('M1319: same physical size via different logical+dpr stays two entries', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const fake = countingDecoder();
  const cache = createSvgRasterCache({ decodeImage: fake.decodeImage });

  const a = await cache.rasterize(svg, { width: 48, height: 48, dpr: 1 });
  const b = await cache.rasterize(svg, { width: 24, height: 24, dpr: 2 });

  assert.equal(a.width, 48);
  assert.equal(b.width, 48);
  assert.notEqual(a.key, b.key);
  assert.equal(fake.requests.length, 2);
  assert.equal(cache.size(), 2);
});

test('M1319: fractional dpr rounds the device size (10x6 @1.5 -> 15x9)', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const fake = countingDecoder();
  const cache = createSvgRasterCache({ decodeImage: fake.decodeImage });

  const res = await cache.rasterize(svg, { width: 10, height: 6, dpr: 1.5 });
  assert.deepEqual(fake.requests, [{ width: 15, height: 9, dpr: 1.5 }]);
  assert.equal(res.width, 15);
  assert.equal(res.height, 9);
  assert.match(res.key, /^10x6@1\.5\|/);
  assert.match(markupOf(fake.calls[0]), /width="15" height="9"/);
});

// --- identical key avoids re-rasterizing ---

test('M1319: identical sequential requests decode exactly once', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const fake = countingDecoder();
  const cache = createSvgRasterCache({ decodeImage: fake.decodeImage });

  const first = await cache.rasterize(svg, { width: 24, height: 24, dpr: 2 });
  const second = await cache.rasterize(svg, { width: 24, height: 24, dpr: 2 });
  const implicitDefault = await cache.rasterize(svg, { width: 24, height: 24 });

  assert.equal(first.width, 48);
  assert.deepEqual(second, first);
  assert.equal(implicitDefault.width, 24);
  assert.equal(fake.requests.length, 2);
  assert.equal(cache.size(), 2);
});

test('M1319: concurrent identical requests share one in-flight decode', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const gate = deferred();
  let decodes = 0;
  const cache = createSvgRasterCache({
    decodeImage: async (src, request) => {
      decodes += 1;
      await gate.promise;
      return { image: 'shared', width: request.width, height: request.height };
    },
  });

  const pending = [
    cache.rasterize(svg),
    cache.rasterize(svg, { dpr: 1 }),
    cache.rasterize(svg, { width: 24, height: 24, dpr: 1 }),
  ];
  gate.resolve();
  const results = await Promise.all(pending);

  assert.equal(decodes, 1);
  for (const r of results) {
    assert.equal(r.width, 24);
    assert.deepEqual(r, results[0]);
  }
  assert.equal(cache.size(), 1);
});

test('M1319: distinct nodes with identical markup+size share one decode', async () => {
  const doc = makeDoc();
  const svgA = parseSvg(doc, SIMPLE);
  const svgB = parseSvg(doc, SIMPLE);
  const fake = countingDecoder();
  const cache = createSvgRasterCache({ decodeImage: fake.decodeImage });

  await cache.rasterize(svgA);
  await cache.rasterize(svgB);
  await cache.rasterize(svgB, { width: 48, height: 48 });

  assert.equal(fake.requests.length, 2);
  assert.equal(cache.has(svgA), true);
  assert.equal(cache.has(svgB), true);
});

// --- maxEntries eviction stays bounded ---

test('M1319: sequential inserts stay within maxEntries; evicted entries re-decode', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const fake = countingDecoder();
  const cache = createSvgRasterCache({ decodeImage: fake.decodeImage, maxEntries: 3 });
  assert.equal(cache.maxEntries, 3);

  for (const size of [10, 20, 30, 40, 50]) {
    const r = await cache.rasterize(svg, { width: size, height: size });
    assert.equal(r.width, size);
    assert.ok(cache.size() <= 3, `size ${cache.size()} exceeded bound 3`);
  }
  assert.equal(cache.size(), 3);
  assert.equal(fake.requests.length, 5);

  // The two least-recently-inserted (10, 20) were evicted: re-decode.
  // The retained newest (50) is served from cache with no new decode.
  const before = fake.requests.length;
  await cache.rasterize(svg, { width: 50, height: 50 });
  assert.equal(fake.requests.length, before);
  await cache.rasterize(svg, { width: 10, height: 10 });
  assert.equal(fake.requests.length, before + 1);
  assert.ok(cache.size() <= 3);
});

test('M1319: concurrent burst settles back within maxEntries without losing waiters', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const gate = deferred();
  const requests = [];
  const cache = createSvgRasterCache({
    maxEntries: 2,
    decodeImage: async (src, request) => {
      requests.push({ ...request });
      await gate.promise;
      return { image: `img-${request.width}`, width: request.width, height: request.height };
    },
  });

  const pending = [10, 20, 30, 40, 50].map((s) => cache.rasterize(svg, { width: s, height: s }));
  // In-flight entries are never evicted mid-decode: the burst may exceed
  // the bound while pending, but every waiter resolves at its own size.
  assert.equal(cache.size(), 5);
  gate.resolve();
  const results = await Promise.all(pending);
  assert.deepEqual(results.map((r) => r.width), [10, 20, 30, 40, 50]);
  assert.equal(requests.length, 5);
  // Once settled, the bound is restored.
  assert.ok(cache.size() <= 2, `settled size ${cache.size()} exceeded bound 2`);
  assert.equal(cache.size(), 2);
});

test('M1319: overflow while one decode is in flight does not break its waiter', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const gate = deferred();
  let first = true;
  const cache = createSvgRasterCache({
    maxEntries: 1,
    decodeImage: async (src, request) => {
      if (first) {
        first = false;
        await gate.promise;
      }
      return { image: `img-${request.width}`, width: request.width, height: request.height };
    },
  });

  const pendingSlow = cache.rasterize(svg, { width: 10, height: 10 });
  const fast = await cache.rasterize(svg, { width: 20, height: 20 });
  assert.equal(fast.width, 20);

  gate.resolve();
  const slow = await pendingSlow;
  assert.equal(slow.width, 10);
  assert.ok(cache.size() <= 1, `settled size ${cache.size()} exceeded bound 1`);
});

test('M1319: eviction keeps has() and markDirty() consistent for every linked node', async () => {
  const doc = makeDoc();
  const svgA = parseSvg(doc, SIMPLE);
  const svgB = parseSvg(doc, '<svg viewBox="0 0 10 10"><circle r="3"/></svg>');
  const fake = countingDecoder();
  const cache = createSvgRasterCache({ decodeImage: fake.decodeImage, maxEntries: 1 });

  await cache.rasterize(svgA);
  assert.equal(cache.has(svgA), true);

  // Inserting svgB's entry evicts svgA's settled entry.
  await cache.rasterize(svgB);
  assert.equal(cache.size(), 1);
  assert.equal(cache.has(svgA), false);
  assert.equal(cache.has(svgB), true);
  // markDirty on the evicted node is a harmless no-op, not a stale leak.
  assert.equal(cache.markDirty(svgA), 0);
  assert.equal(cache.has(svgB), true);

  // A shared entry (identical markup, two nodes) evicted via a third size
  // unlinks both nodes.
  const svgC = parseSvg(doc, SIMPLE);
  const shared = createSvgRasterCache({ decodeImage: fake.decodeImage, maxEntries: 2 });
  await shared.rasterize(svgA);
  await shared.rasterize(svgC);
  assert.equal(shared.size(), 1);
  await shared.rasterize(svgB);
  await shared.rasterize(svgB, { width: 20, height: 20 });
  assert.equal(shared.has(svgA), false);
  assert.equal(shared.has(svgC), false);
});

// --- CSS upscale caps both device axes (tall aspect must not throw) ---

test('M1319: tall-aspect CSS upscale caps height at MAX_DIM instead of rejecting', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 10 1000"><path d="M0 0"/></svg>');
  const fake = countingDecoder();
  const cache = createSvgRasterCache({ decodeImage: fake.decodeImage });

  const res = await cache.rasterize(svg, { cssWidthPx: 5000 });
  const req = fake.requests[0];
  assert.ok(req.width <= 8192 && req.height <= 8192, `request ${req.width}x${req.height} exceeds MAX_DIM`);
  assert.equal(req.height, 8192);
  assert.equal(res.width, req.width);
  assert.equal(res.height, req.height);
  // Aspect preserved: 81x8192 is the 10:1000 ratio at the height cap.
  assert.equal(req.width, 81);
});

test('M1319: tall-aspect CSS upscale at dpr 2 caps the device height', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 10 1000"><path d="M0 0"/></svg>');
  const fake = countingDecoder();
  const cache = createSvgRasterCache({ decodeImage: fake.decodeImage });

  const res = await cache.rasterize(svg, { cssWidthPx: 5000, dpr: 2 });
  const req = fake.requests[0];
  assert.equal(req.height, 8192);
  assert.equal(req.dpr, 2);
  assert.equal(res.height, 8192);
  assert.ok(req.width <= 8192);
});

test('M1319: wide-aspect CSS upscale is unchanged by the both-axis cap', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="-0.5 -0.5 34.2 18.7"><path d="M0 0L1 1" stroke="red"/></svg>');
  const fake = countingDecoder();
  const cache = createSvgRasterCache({ decodeImage: fake.decodeImage });

  const res = await cache.rasterize(svg, { cssWidthPx: 304 });
  assert.deepEqual(fake.requests[0], { width: 304, height: 166, dpr: 1 });
  assert.equal(res.width, 304);
  assert.equal(res.height, 166);
});

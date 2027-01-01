import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createSvgRasterCache, SvgRasterError } from '../../src/air-svg/raster-cache.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { parseSvg, makeDoc, deferred, fakeDecoder, svgCore } from './helpers.mjs';

const previousInlineProvider = getInlineCoreAdapterProvider();

before(() => {
  setInlineCoreAdapterProvider({ exports: svgCore.exports, memory: svgCore.memory });
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

const SIMPLE = '<svg viewBox="0 0 24 24"><path d="M0 0" fill="red"/></svg>';

test('rasterize decodes once and serves later calls from cache', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });

  const first = await cache.rasterize(svg);
  const second = await cache.rasterize(svg);
  assert.equal(calls.length, 1);
  assert.deepEqual(second, first);
  assert.equal(first.width, 24);
  assert.equal(first.height, 24);
  assert.ok(first.key.includes('24x24@1'));
  assert.ok(calls[0].startsWith('data:image/svg+xml'));
  assert.equal(
    decodeURIComponent(calls[0].slice('data:image/svg+xml;charset=utf-8,'.length)),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">'
      + '<path d="M0 0" fill="red"/></svg>',
  );
  assert.equal(cache.size(), 1);
  assert.equal(cache.has(svg), true);
});

test('distinct sizes, dpr and colors produce distinct cache keys', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });

  await cache.rasterize(svg, { width: 24, height: 24 });
  await cache.rasterize(svg, { width: 48, height: 48 });
  await cache.rasterize(svg, { width: 24, height: 24, dpr: 2 });
  await cache.rasterize(svg, { width: 24, height: 24, color: '#ff0000' });
  assert.equal(calls.length, 4);
  assert.equal(cache.size(), 4);
  const keys = cache.keys();
  assert.equal(new Set(keys).size, 4);
  assert.ok(keys.some((k) => k.startsWith('24x24@1|')));
  assert.ok(keys.some((k) => k.startsWith('48x48@1|')));
  assert.ok(keys.some((k) => k.startsWith('24x24@2|')));
  assert.ok(keys.some((k) => k.startsWith('24x24@1|#ff0000|')));
});

test('concurrent rasterize calls for the same key dedupe to one decode', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const gate = deferred();
  let decodes = 0;
  const cache = createSvgRasterCache({
    decodeImage: async () => {
      decodes += 1;
      await gate.promise;
      return { image: 'shared', width: 24, height: 24 };
    },
  });

  const p1 = cache.rasterize(svg);
  const p2 = cache.rasterize(svg);
  const p3 = cache.rasterize(svg, { dpr: 1 });
  gate.resolve();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(decodes, 1);
  assert.deepEqual(r1, r2);
  assert.deepEqual(r2, r3);
  assert.notEqual(r1, r2);
});

test('different nodes with identical markup share one cache entry', async () => {
  const doc = makeDoc();
  const svgA = parseSvg(doc, SIMPLE);
  const svgB = parseSvg(doc, SIMPLE);
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });

  await cache.rasterize(svgA);
  await cache.rasterize(svgB);
  assert.equal(calls.length, 1);
  assert.equal(cache.size(), 1);
  assert.equal(cache.has(svgA), true);
  assert.equal(cache.has(svgB), true);
});

test('markup changes (mutation) produce a new key and a fresh decode', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });

  const before = await cache.rasterize(svg);
  svg.firstChild.setAttribute('fill', 'blue');
  const after = await cache.rasterize(svg);
  assert.equal(calls.length, 2);
  assert.notEqual(after.key, before.key);
  assert.match(after.key, /fill="blue"/);
  assert.equal(cache.size(), 2);
});

test('markDirty invalidates every entry for the node and forces re-decode', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const other = parseSvg(doc, '<svg viewBox="0 0 10 10"><circle r="3"/></svg>');
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });

  await cache.rasterize(svg);
  await cache.rasterize(svg, { dpr: 2 });
  await cache.rasterize(other);
  assert.equal(cache.size(), 3);

  assert.equal(cache.markDirty(svg), 2);
  assert.equal(cache.size(), 1);
  assert.equal(cache.has(svg), false);
  assert.equal(cache.has(other), true);

  await cache.rasterize(svg);
  assert.equal(calls.length, 4);
  assert.equal(cache.markDirty(makeDoc().createElement('div')), 0);
});

test('markDirty during an in-flight decode rejects the waiter with STALE', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const gate = deferred();
  let decodes = 0;
  const cache = createSvgRasterCache({
    decodeImage: async () => {
      decodes += 1;
      await gate.promise;
      return { image: 'late', width: 24, height: 24 };
    },
  });

  const pending = cache.rasterize(svg);
  assert.equal(cache.markDirty(svg), 1);
  gate.resolve();
  await assert.rejects(pending, (err) => {
    assert.ok(err instanceof SvgRasterError);
    assert.equal(err.code, 'STALE');
    return true;
  });
  assert.equal(cache.size(), 0);

  const fresh = await cache.rasterize(svg);
  assert.equal(fresh.image, 'late');
  assert.equal(decodes, 2);
});

test('decode failure rejects with DECODE_FAILED and is not cached', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  let attempts = 0;
  const cache = createSvgRasterCache({
    decodeImage: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('codec exploded');
      return { image: 'recovered', width: 24, height: 24 };
    },
  });

  await assert.rejects(cache.rasterize(svg), (err) => {
    assert.ok(err instanceof SvgRasterError);
    assert.equal(err.code, 'DECODE_FAILED');
    assert.match(err.message, /codec exploded/);
    assert.equal(err.cause && err.cause.message, 'codec exploded');
    return true;
  });
  assert.equal(cache.size(), 0);

  const ok = await cache.rasterize(svg);
  assert.equal(ok.image, 'recovered');
  assert.equal(attempts, 2);
});

test('malformed decode results fail closed with DECODE_FAILED', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const bads = [
    null,
    { width: 24, height: 24 },
    { image: 'x', width: 0, height: 24 },
    { image: 'x', width: 'wide', height: 24 },
  ];
  for (const bad of bads) {
    const cache = createSvgRasterCache({ decodeImage: async () => bad });
    await assert.rejects(cache.rasterize(svg), (err) => {
      assert.ok(err instanceof SvgRasterError);
      assert.equal(err.code, 'DECODE_FAILED');
      return true;
    });
    assert.equal(cache.size(), 0);
  }
});

test('rasterize rejects undeterminable or invalid dimensions', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg><path d="M0 0"/></svg>');
  const { decodeImage, calls, requests } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });

  await assert.rejects(cache.rasterize(svg), (err) => {
    assert.ok(err instanceof SvgRasterError);
    assert.equal(err.code, 'BAD_DIMENSIONS');
    return true;
  });
  const ok = await cache.rasterize(svg, { width: 12, height: 9 });
  assert.equal(ok.width, 12);
  assert.equal(ok.height, 9);
  assert.deepEqual(requests[0], { width: 12, height: 9, dpr: 1 });
  assert.equal(calls.length, 1);

  await assert.rejects(cache.rasterize(svg, { width: 12, height: 9, dpr: 0 }), /dpr/);
  await assert.rejects(cache.rasterize(svg, { width: 99999, height: 9 }), /width\/height/);
  await assert.rejects(cache.rasterize(null), /<svg> node is required/);
});

test('serialization failures surface as SERIALIZE_FAILED with the cause attached', async () => {
  const cache = createSvgRasterCache({
    decodeImage: async () => ({ image: 'x', width: 1, height: 1 }),
  });
  const notSvg = makeDoc().createElement('div');
  await assert.rejects(cache.rasterize(notSvg, { width: 8, height: 8 }), (err) => {
    assert.ok(err instanceof SvgRasterError);
    assert.equal(err.code, 'SERIALIZE_FAILED');
    assert.ok(err.cause instanceof TypeError);
    return true;
  });
});

test('createSvgRasterCache requires a decodeImage function', () => {
  assert.throws(() => createSvgRasterCache(), /decodeImage/);
  assert.throws(() => createSvgRasterCache({ decodeImage: 'nope' }), /decodeImage/);
});

test('clear() drops all entries and stales in-flight decodes', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const gate = deferred();
  let decodes = 0;
  const cache = createSvgRasterCache({
    decodeImage: async () => {
      decodes += 1;
      await gate.promise;
      return { image: 'x', width: 24, height: 24 };
    },
  });

  const pending = cache.rasterize(svg);
  cache.clear();
  assert.equal(cache.size(), 0);
  gate.resolve();
  await assert.rejects(pending, (err) => err instanceof SvgRasterError && err.code === 'STALE');
  assert.equal(cache.size(), 0);
  assert.equal(decodes, 1);
});

test('rasterize forwards resolveStyle so computed colors reach the decoder', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" fill="red"/></svg>');
  const path = svg.firstChild;
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });

  await cache.rasterize(svg, {
    resolveStyle: new Map([[path, { fill: '#00ff00' }]]),
  });
  assert.equal(calls.length, 1);
  const markup = decodeURIComponent(calls[0].slice('data:image/svg+xml;charset=utf-8,'.length));
  assert.match(markup, /fill="#00ff00"/);
  assert.doesNotMatch(markup, /fill="red"/);
});


test('rasterize honors dpr in markup, decodeImage request and decoded pixel size (P1-5)', async () => {
  const doc = makeDoc();
  const svgA = parseSvg(doc, SIMPLE);
  const svgB = parseSvg(doc, SIMPLE);
  const { decodeImage, calls, requests } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });

  const r1 = await cache.rasterize(svgA, { dpr: 1 });
  const r2 = await cache.rasterize(svgB, { dpr: 2 });
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0], calls[1]);
  assert.deepEqual(requests[0], { width: 24, height: 24, dpr: 1 });
  assert.deepEqual(requests[1], { width: 48, height: 48, dpr: 2 });
  const prefix = 'data:image/svg+xml;charset=utf-8,';
  const markup1 = decodeURIComponent(calls[0].slice(prefix.length));
  const markup2 = decodeURIComponent(calls[1].slice(prefix.length));
  assert.match(markup1, /viewBox="0 0 24 24" width="24" height="24"/);
  assert.match(markup2, /viewBox="0 0 24 24" width="48" height="48"/);
  assert.equal(r1.width, 24);
  assert.equal(r1.height, 24);
  assert.equal(r2.width, 48);
  assert.equal(r2.height, 48);
});

test('rasterize requests rounded pixel dimensions for explicit size and fractional dpr (P1-5)', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const { decodeImage, calls, requests } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });

  const res = await cache.rasterize(svg, { width: 10, height: 6, dpr: 1.5 });
  assert.deepEqual(requests[0], { width: 15, height: 9, dpr: 1.5 });
  const markup = decodeURIComponent(calls[0].slice('data:image/svg+xml;charset=utf-8,'.length));
  assert.match(markup, /width="15" height="9"/);
  assert.equal(res.width, 15);
  assert.equal(res.height, 9);
});

test('decodeImage resolving smaller than requested pixels fails closed (P1-5)', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const cache = createSvgRasterCache({
    decodeImage: async () => ({ image: 'small', width: 24, height: 24 }),
  });
  await assert.rejects(cache.rasterize(svg, { dpr: 2 }), (err) => {
    assert.ok(err instanceof SvgRasterError);
    assert.equal(err.code, 'DECODE_FAILED');
    assert.match(err.message, /smaller than requested/);
    return true;
  });
  assert.equal(cache.size(), 0);
  assert.equal(cache.has(svg), false);
});

test('rasterize reports decoded pixel dimensions when the decoder returns a larger bitmap (P1-5)', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  const cache = createSvgRasterCache({
    decodeImage: async (src, request) => ({
      image: 'big',
      width: request.width * 2,
      height: request.height * 2,
    }),
  });
  const res = await cache.rasterize(svg, { dpr: 1 });
  assert.equal(res.width, 48);
  assert.equal(res.height, 48);
  assert.equal(res.image, 'big');
});

test('shared cache entry markDirty clears has() and size() for every linked node (P2-1)', async () => {
  const doc = makeDoc();
  const nodeA = parseSvg(doc, SIMPLE);
  const nodeB = parseSvg(doc, SIMPLE);
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });

  await cache.rasterize(nodeA);
  await cache.rasterize(nodeB);
  assert.equal(cache.size(), 1);
  assert.equal(cache.has(nodeA), true);
  assert.equal(cache.has(nodeB), true);
  assert.equal(cache.markDirty(nodeA), 1);
  assert.equal(cache.size(), 0);
  assert.equal(cache.has(nodeA), false);
  assert.equal(cache.has(nodeB), false);
  assert.equal(cache.markDirty(nodeB), 0);

  await cache.rasterize(nodeB);
  assert.equal(calls.length, 2);
  assert.equal(cache.size(), 1);
  assert.equal(cache.has(nodeB), true);
  assert.equal(cache.has(nodeA), false);
});

test('shared cache entry decode failure cleans every linked node (P2-1)', async () => {
  const doc = makeDoc();
  const nodeA = parseSvg(doc, SIMPLE);
  const nodeB = parseSvg(doc, SIMPLE);
  let decodes = 0;
  const cache = createSvgRasterCache({
    decodeImage: async () => {
      decodes += 1;
      throw new Error('shared boom');
    },
  });

  const [rA, rB] = await Promise.allSettled([
    cache.rasterize(nodeA),
    cache.rasterize(nodeB),
  ]);
  assert.equal(decodes, 1);
  assert.equal(rA.status, 'rejected');
  assert.equal(rB.status, 'rejected');
  assert.equal(rA.reason.code, 'DECODE_FAILED');
  assert.equal(rB.reason.code, 'DECODE_FAILED');
  assert.equal(cache.size(), 0);
  assert.equal(cache.has(nodeA), false);
  assert.equal(cache.has(nodeB), false);
  assert.equal(cache.markDirty(nodeA), 0);
  assert.equal(cache.markDirty(nodeB), 0);
});

test('stale shared in-flight decode does not drop a newer entry for the same key (P2-1)', async () => {
  const doc = makeDoc();
  const nodeA = parseSvg(doc, SIMPLE);
  const nodeB = parseSvg(doc, SIMPLE);
  const gates = [deferred(), deferred()];
  let decodes = 0;
  const cache = createSvgRasterCache({
    decodeImage: async (src, request) => {
      const index = decodes;
      decodes += 1;
      await gates[index].promise;
      return { image: `img${index}`, width: request.width, height: request.height };
    },
  });

  const pendingA = cache.rasterize(nodeA);
  const pendingB = cache.rasterize(nodeB);
  assert.equal(decodes, 1);
  assert.equal(cache.markDirty(nodeA), 1);
  assert.equal(cache.has(nodeA), false);
  assert.equal(cache.has(nodeB), false);

  const freshB = cache.rasterize(nodeB);
  assert.equal(decodes, 2);
  gates[0].resolve();
  await assert.rejects(pendingA, (err) => err.code === 'STALE');
  await assert.rejects(pendingB, (err) => err.code === 'STALE');
  gates[1].resolve();
  const fresh = await freshB;
  assert.equal(fresh.image, 'img1');
  assert.equal(cache.size(), 1);
  assert.equal(cache.has(nodeB), true);
  assert.equal(cache.has(nodeA), false);
});


test('rasterize forwards real kernel class color/opacity rules into markup (P1-4)', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path class="icon" d="M0 0" fill="currentColor"/></svg>');
  const h = createKernelTestHarness([
    { selector: '.icon', declarations: { color: '#00ff00', opacity: '0.5' } },
  ]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const { decodeImage, calls } = fakeDecoder();
    const cache = createSvgRasterCache({ decodeImage });

    await cache.rasterize(svg, { resolveStyle: h.kernel });
    assert.equal(calls.length, 1);
    const markup = decodeURIComponent(calls[0].slice('data:image/svg+xml;charset=utf-8,'.length));
    assert.match(markup, /<path class="icon" d="M0 0" fill="rgb\(0, 255, 0\)" color="rgb\(0, 255, 0\)" opacity="0\.5"/);
  } finally {
    h.dispose();
  }
});

// StyleRecord v2 has no SVG fill/stroke carrier word, so rasterize cannot
// forward stylesheet fill/stroke paints yet (same documented carrier gap as
// m566/m674). Kept as an honest todo so the gap stays visible.
test('rasterize forwards real kernel class fill/stroke rules into markup (P1-4)', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 SVG fill/stroke 槽位（同 m566）' }, async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path class="icon" d="M0 0" fill="red"/></svg>');
  const h = createKernelTestHarness([
    { selector: '.icon', declarations: { fill: '#00ff00', stroke: '#0000ff' } },
  ]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const { decodeImage, calls } = fakeDecoder();
    const cache = createSvgRasterCache({ decodeImage });

    await cache.rasterize(svg, { resolveStyle: h.kernel });
    assert.equal(calls.length, 1);
    const markup = decodeURIComponent(calls[0].slice('data:image/svg+xml;charset=utf-8,'.length));
    assert.match(markup, /<path class="icon" d="M0 0" fill="#00ff00" stroke="#0000ff"/);
    assert.doesNotMatch(markup, /fill="red"/);
  } finally {
    h.dispose();
  }
});

test('P2-2: rasterize wraps unpaired surrogates in SERIALIZE_FAILED SvgRasterError', async () => {
  const doc = makeDoc();
  const lone = String.fromCharCode(0xd800);
  const svgText = parseSvg(doc, '<svg viewBox="0 0 24 24"><text>' + lone + '</text></svg>');
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  await assert.rejects(cache.rasterize(svgText), (err) => {
    assert.ok(err instanceof SvgRasterError);
    assert.equal(err.code, 'SERIALIZE_FAILED');
    assert.ok(err.cause instanceof TypeError);
    assert.match(err.message, /surrogate/);
    return true;
  });
  assert.equal(calls.length, 0);
  assert.equal(cache.size(), 0);
  assert.equal(cache.has(svgText), false);

  const svgAttr = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0"/></svg>');
  svgAttr.firstChild.setAttribute('data-x', lone);
  await assert.rejects(cache.rasterize(svgAttr), (err) => {
    assert.ok(err instanceof SvgRasterError);
    assert.equal(err.code, 'SERIALIZE_FAILED');
    assert.ok(err.cause instanceof TypeError);
    return true;
  });
  assert.equal(calls.length, 0);
  assert.equal(cache.size(), 0);
  assert.equal(cache.has(svgAttr), false);
});

test('P2-2: rasterize strips XML-invalid control characters from the encoded markup', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0"/></svg>');
  svg.firstChild.setAttribute(
    'data-x',
    'a' + String.fromCharCode(0) + 'b' + String.fromCharCode(0x1f) + 'c',
  );
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  const res = await cache.rasterize(svg);
  assert.equal(calls.length, 1);
  const markup = decodeURIComponent(calls[0].slice('data:image/svg+xml;charset=utf-8,'.length));
  assert.match(markup, /data-x="abc"/);
  assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(markup), false);
  assert.equal(res.width, 24);
  assert.equal(res.height, 24);
});

test('R3-P1-1: rasterize never forwards a comment-inside-url style payload to decodeImage', async () => {
  const doc = makeDoc();
  const css = '.a { fill: url(/*); background-image: url(https://evil.example/a.png); } */#x); }';
  const svg = parseSvg(
    doc,
    `<svg viewBox="0 0 24 24"><style>${css}</style><rect width="10" height="10"/></svg>`,
  );
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  const res = await cache.rasterize(svg, { width: 24, height: 24, dpr: 1 });
  assert.equal(calls.length, 1);
  const markup = decodeURIComponent(calls[0].slice('data:image/svg+xml;charset=utf-8,'.length));
  assert.doesNotMatch(markup, /evil\.example|<style|cursor/i);
  assert.match(markup, /<rect width="10" height="10"\/>/);
  assert.equal(typeof res.image, 'string');
});

test('R4-P1-1: rasterize strips XML-invalid characters before sanitizing so split tokens never reach decodeImage', async () => {
  const doc = makeDoc();
  const ff = String.fromCharCode(0x0c);
  const fffe = String.fromCharCode(0xfffe);
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24">'
    + '<style>.a { cursor: u' + fffe + 'rl(https://evil.example/c.png); }</style>'
    + '<path d="M0 0" fill="u' + fffe + 'rl(https://evil.example/raster.svg#g)"/>'
    + '<rect width="3" cursor="image-' + ff + 'set(&quot;https://evil.example/c.png&quot; 1x), auto"/>'
    + '</svg>',
  );
  const { decodeImage, calls } = fakeDecoder();
  const cache = createSvgRasterCache({ decodeImage });
  const res = await cache.rasterize(svg, { width: 24, height: 24, dpr: 1 });
  assert.equal(calls.length, 1);
  const markup = decodeURIComponent(calls[0].slice('data:image/svg+xml;charset=utf-8,'.length));
  assert.doesNotMatch(markup, /evil\.example|<style|url\(https|image-set/i);
  assert.match(markup, /<path d="M0 0"\/>/);
  assert.match(markup, /<rect width="3"\/>/);
  assert.equal(res.width, 24);
  assert.equal(res.height, 24);

  const colorSvg = parseSvg(doc, '<svg viewBox="0 0 24 24"><rect width="3"/></svg>');
  await assert.rejects(
    cache.rasterize(colorSvg, { color: 'u' + fffe + 'rl(https://evil.example/color)' }),
    (err) => err instanceof SvgRasterError
      && err.code === 'SERIALIZE_FAILED'
      && err.cause instanceof TypeError,
  );
  assert.equal(calls.length, 1);
});

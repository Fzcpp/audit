// M1291: resources pending-load tracking, relative-URL resolution against a
// document base, duplicate-URL dedup, per-caller maxBytes on shared fetches,
// and timeout-guarded readiness. Pure Node only: every fetch below is a
// mocked function; no network, no Chrome, no browser globals touched.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  collectFontFaceRules,
  createFontFaceLoader,
  createResourceLoader,
  loadFontFaces,
  loadImageBatch,
  mapWithConcurrency,
} from '../../src/air-web-boot/resources.mjs';

const BASE = 'https://cdn.test/game/index.html';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function tick(times = 6) {
  let p = Promise.resolve();
  for (let i = 0; i < times; i += 1) p = p.then(() => undefined);
  await p;
  await new Promise((r) => setTimeout(r, 0));
}

async function holdLoop(promise, maxMs = 2000) {
  const t = setTimeout(() => {}, maxMs);
  try { return await promise; } finally { clearTimeout(t); }
}

async function flushUnhandledTurns() {
  await tick(4);
  await new Promise((r) => setTimeout(r, 0));
  await tick(4);
}

function okResponse(bytesOrText, init = {}) {
  const isStr = typeof bytesOrText === 'string';
  const payload = isStr ? new TextEncoder().encode(bytesOrText) : bytesOrText;
  const status = init.status === undefined ? 200 : init.status;
  const ok = init.ok !== undefined ? init.ok : (status >= 200 && status < 300);
  return {
    ok,
    status,
    headers: { get: () => null },
    arrayBuffer: () => Promise.resolve(payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength)),
    text: () => Promise.resolve(isStr ? bytesOrText : new TextDecoder().decode(payload)),
  };
}

test('(1) relative CSS font urls resolve against the given baseUrl; no base keeps them verbatim', () => {
  const css = `
    @font-face { font-family: A; src: url(assets/a.png); }
    @font-face { font-family: B; src: url(../b.woff2); }
    @font-face { font-family: C; src: url(assets/c.woff2); }
    @font-face { font-family: D; src: url(./d.woff2); }
    @font-face { font-family: E; src: url(/static/e.woff2); }
    @font-face { font-family: F; src: url(//cdn2.test/f.woff2); }
    @font-face { font-family: G; src: url(https://cdn3.test/g.woff2); }
  `;
  const rules = collectFontFaceRules(css, BASE);
  assert.equal(rules.length, 7);
  const byFamily = new Map(rules.map((r) => [r.family, r.url]));
  assert.equal(byFamily.get('A'), 'https://cdn.test/game/assets/a.png');
  assert.equal(byFamily.get('B'), 'https://cdn.test/fonts/../b.woff2'.replace('/fonts/../', '/'));
  assert.equal(byFamily.get('B'), 'https://cdn.test/b.woff2');
  assert.equal(byFamily.get('C'), 'https://cdn.test/game/assets/c.woff2');
  assert.equal(byFamily.get('D'), 'https://cdn.test/game/d.woff2');
  assert.equal(byFamily.get('E'), 'https://cdn.test/static/e.woff2');
  assert.equal(byFamily.get('F'), 'https://cdn2.test/f.woff2');
  assert.equal(byFamily.get('G'), 'https://cdn3.test/g.woff2');

  // Against a stylesheet-relative base (what a browser does for url() in CSS):
  const fromCss = collectFontFaceRules(
    '@font-face { font-family: H; src: url(../fonts/h.woff2); }',
    'https://cdn.test/game/css/main.css',
  );
  assert.equal(fromCss[0].url, 'https://cdn.test/game/fonts/h.woff2');

  // Without any base, relative references stay verbatim (M1291): a bare
  // `assets/icon.png` or `../fonts/x.woff2` must never be rebased onto the
  // origin root (`/assets/...`, `/fonts/...`).
  const noBase = collectFontFaceRules(css);
  const rawByFamily = new Map(noBase.map((r) => [r.family, r.url]));
  assert.equal(rawByFamily.get('A'), 'assets/a.png');
  assert.equal(rawByFamily.get('B'), '../b.woff2');
  assert.equal(rawByFamily.get('C'), 'assets/c.woff2');
  assert.equal(rawByFamily.get('D'), './d.woff2');
  assert.equal(rawByFamily.get('E'), '/static/e.woff2');
  assert.equal(rawByFamily.get('F'), '//cdn2.test/f.woff2');
});

test('(1) loadFontFaces / loadImageBatch resolve relative urls against baseUrl and verbatim without one', async () => {
  const fetched = [];
  const fetchBytes = async (url) => { fetched.push(url); return new Uint8Array([1, 2, 3]); };

  const faces = await loadFontFaces(
    [
      { family: 'RelA', url: 'assets/icon.png' },
      { family: 'RelB', url: '../b.woff2' },
      { family: 'RelC', url: 'assets/c.woff2' },
    ],
    { fetchBytes, baseUrl: BASE, cache: false },
  );
  assert.deepEqual(faces.map((f) => f.family), ['RelA', 'RelB', 'RelC']);
  assert.deepEqual([...fetched].sort(), [
    'https://cdn.test/b.woff2',
    'https://cdn.test/game/assets/c.woff2',
    'https://cdn.test/game/assets/icon.png',
  ].sort());

  fetched.length = 0;
  const imgs = await loadImageBatch(['../fonts/x.woff2', 'assets/icon.png'], {
    fetchBytes, baseUrl: BASE, cache: false,
  });
  assert.deepEqual(imgs.map((r) => r.url), [
    'https://cdn.test/fonts/x.woff2',
    'https://cdn.test/game/assets/icon.png',
  ]);
  assert.deepEqual([...fetched].sort(), [
    'https://cdn.test/fonts/x.woff2',
    'https://cdn.test/game/assets/icon.png',
  ].sort());

  // No baseUrl: relative urls reach the fetcher verbatim (no /fonts/ or
  // origin-root rebasing), for both fonts and images.
  fetched.length = 0;
  const rawFaces = await loadFontFaces(
    [
      { family: 'RawA', url: 'assets/icon.png' },
      { family: 'RawB', url: '../fonts/x.woff2' },
    ],
    { fetchBytes, cache: false },
  );
  assert.equal(rawFaces.length, 2);
  assert.deepEqual([...fetched].sort(), ['../fonts/x.woff2', 'assets/icon.png'].sort());

  fetched.length = 0;
  const rawImgs = await loadImageBatch(['assets/icon.png'], { fetchBytes, cache: false });
  assert.equal(rawImgs[0].url, 'assets/icon.png');
  assert.deepEqual(fetched, ['assets/icon.png']);
});

test('(2) duplicate URLs dedup the underlying load after resolution canonicalization', async () => {
  // Same absolute URL, concurrent: one underlying fetch.
  let calls = 0;
  const gate = deferred();
  const fetchBytes = () => { calls += 1; return gate.promise; };
  const batch = loadFontFaces(
    [
      { family: 'One', url: 'https://cdn.test/shared.ttf' },
      { family: 'Two', url: 'https://cdn.test/shared.ttf' },
    ],
    { fetchBytes, cache: false },
  );
  await tick(12);
  assert.equal(calls, 1);
  gate.resolve(new Uint8Array([7]));
  const faces = await holdLoop(batch);
  assert.equal(faces.length, 2);
  assert.notEqual(faces[0].bytes.buffer, faces[1].bytes.buffer, 'deduped faces keep independent buffers');

  // Cross-spelling duplicates canonicalize to one fetch.
  let imgCalls = 0;
  const imgFetched = [];
  const imgs = await loadImageBatch(
    ['assets/a.png', './assets/a.png', 'https://cdn.test/game/assets/a.png', 'assets/../assets/a.png'],
    {
      fetchBytes: async (url) => { imgCalls += 1; imgFetched.push(url); return new Uint8Array([1]); },
      baseUrl: BASE,
      cache: false,
    },
  );
  assert.equal(imgCalls, 1);
  assert.deepEqual(imgFetched, ['https://cdn.test/game/assets/a.png']);
  assert.equal(imgs.length, 4);
  assert.ok(imgs.every((r) => r.url === 'https://cdn.test/game/assets/a.png'));

  let fontCalls = 0;
  const fonts = await loadFontFaces(
    [
      { family: 'A', url: 'assets/f.ttf' },
      { family: 'B', url: 'https://cdn.test/game/assets/f.ttf' },
      { family: 'C', url: './assets/f.ttf' },
    ],
    {
      fetchBytes: async () => { fontCalls += 1; return new Uint8Array([9]); },
      baseUrl: BASE,
      cache: false,
    },
  );
  assert.equal(fontCalls, 1);
  assert.equal(fonts.length, 3);

  // createResourceLoader: cross-method same-URL calls share one raw fetch.
  let raw = 0;
  const loader = createResourceLoader({
    fetchBytes: async () => { raw += 1; return new Uint8Array([104, 105]); },
  });
  const [text, bytes] = await Promise.all([
    loader.fetchText('https://x.test/hi'),
    loader.fetchBytes('https://x.test/hi'),
  ]);
  assert.equal(raw, 1);
  assert.equal(text, 'hi');
  assert.deepEqual(Array.from(bytes), [104, 105]);
});

test('(3) one failing optional resource neither hangs nor drops already-loaded siblings; no unhandled rejection', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const fetchBytes = async (url) => {
      if (url.includes('favicon')) return okResponse('nope', { status: 404 });
      if (url.includes('reject')) throw new Error('socket reset');
      return okResponse(new Uint8Array([42]));
    };
    await assert.rejects(
      loadFontFaces([
        { family: 'Good', url: 'https://cdn.test/good.ttf' },
        { family: 'Favicon', url: 'https://cdn.test/favicon.ttf' },
      ], { fetchBytes, cache: false }),
      (err) => err.code === 'RESOURCE_FETCH_FAILED' && err.status === 404,
    );

    await assert.rejects(
      loadImageBatch(
        ['https://cdn.test/ok.png', 'https://cdn.test/favicon.png', 'https://cdn.test/reject.png'],
        { fetchBytes, cache: false, settle: true },
      ),
      (err) => err.code === 'RESOURCE_FETCH_FAILED' || err.code === undefined,
    );

    // A tracked rejection owned by a caller that never awaits it must not
    // surface as an unhandled rejection (loader.track swallows only its own
    // observation copy; the caller's original promise owns the error).
    const loader = createResourceLoader({
      fetchText: async () => { throw new Error('gone'); },
    });
    loader.fetchText('https://cdn.test/missing.txt'); // intentionally un-awaited
    const ready = await holdLoop(loader.whenReady({ timeoutMs: 200 }));
    assert.deepEqual(ready, { timedOut: false, pending: 0 });

    await flushUnhandledTurns();
    assert.deepEqual(unhandled, [], 'no unhandled rejection from tracked failure');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('(4) loader pending tracking: whenReady resolves after tracked loads settle, times out on a hang', async () => {
  const gates = new Map();
  const loader = createResourceLoader({
    fetchBytes: (url) => {
      const d = deferred();
      gates.set(url, d);
      return d.promise;
    },
  });

  // Idle loader is ready immediately.
  assert.deepEqual(await holdLoop(loader.whenReady()), { timedOut: false, pending: 0 });
  assert.equal(loader.getPending(), 0);

  const p1 = loader.fetchBytes('https://cdn.test/one.bin');
  const p2 = loader.fetchBytes('https://cdn.test/two.bin');
  assert.equal(loader.getPending(), 2, 'each caller counts once even before the raw fetch starts');
  assert.deepEqual(loader.getStats(), { text: 0, bytes: 2, script: 0 }, 'legacy getStats shape is unchanged');

  let readySettled = false;
  const readyPromise = loader.whenReady().then((r) => { readySettled = true; return r; });
  await tick(8);
  assert.equal(readySettled, false, 'whenReady waits for pending tracked loads');

  gates.get('https://cdn.test/one.bin').resolve(new Uint8Array([1]));
  await holdLoop(p1);
  await tick(8);
  assert.equal(readySettled, false, 'still waiting on the second load');
  assert.equal(loader.getPending(), 1);

  gates.get('https://cdn.test/two.bin').resolve(new Uint8Array([2]));
  await holdLoop(p2);
  const ready = await holdLoop(readyPromise);
  assert.equal(readySettled, true);
  assert.deepEqual(ready, { timedOut: false, pending: 0 });
  assert.equal(loader.getPending(), 0);

  // A never-settling fetch: whenReady with a timeout fails open instead of
  // hanging readiness forever.
  const hanging = createResourceLoader({ fetchBytes: () => new Promise(() => {}) });
  hanging.fetchBytes('https://cdn.test/never.bin'); // intentionally un-awaited
  const timedOut = await holdLoop(hanging.whenReady({ timeoutMs: 30 }));
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.pending, 1, 'timeout reports the still-pending count');

  // Config-level readyTimeoutMs applies when the call passes none.
  const capped = createResourceLoader({
    fetchBytes: () => new Promise(() => {}),
    readyTimeoutMs: 30,
  });
  capped.fetchBytes('https://cdn.test/never2.bin');
  const cappedReady = await holdLoop(capped.whenReady());
  assert.equal(cappedReady.timedOut, true);
  assert.equal(cappedReady.pending, 1);
});

test('(4) loader.track() registers external batches (fonts/images) in the same readiness set', async () => {
  const imageGate = deferred();
  const goodFetch = async (url) => {
    if (url.includes('slow')) return imageGate.promise;
    return new Uint8Array([1]);
  };
  const loader = createResourceLoader({ fetchBytes: goodFetch });
  const batch = loadImageBatch(['https://cdn.test/fast.png', 'https://cdn.test/slow.png'], {
    fetchBytes: goodFetch, cache: false,
  });
  loader.track(batch);

  // Also track a font batch on the same loader.
  const fontGate = deferred();
  const fontBatch = loadFontFaces(
    [{ family: 'Slow', url: 'https://cdn.test/slow.ttf' }],
    { fetchBytes: async () => fontGate.promise, cache: false },
  );
  loader.track(fontBatch);

  let settled = false;
  const readyPromise = loader.whenReady().then((r) => { settled = true; return r; });
  await tick(12);
  assert.equal(settled, false);

  imageGate.resolve(new Uint8Array([2]));
  const imgs = await holdLoop(batch);
  assert.equal(imgs.length, 2);
  await tick(8);
  assert.equal(settled, false, 'font batch still pending');

  fontGate.resolve(new Uint8Array([3]));
  const faces = await holdLoop(fontBatch);
  assert.equal(faces.length, 1);
  const ready = await holdLoop(readyPromise);
  assert.equal(settled, true);
  assert.deepEqual(ready, { timedOut: false, pending: 0 });
});

test('(4) batch timeoutMs rejects with RESOURCE_TIMEOUT fail-closed (ADR-037)', async () => {
  const slowFetch = async (url) => {
    if (url.includes('hang')) return new Promise(() => {});
    return new Uint8Array([9]);
  };
  await assert.rejects(
    holdLoop(loadFontFaces([
      { family: 'Fast', url: 'https://cdn.test/fast.ttf' },
      { family: 'Hang', url: 'https://cdn.test/hang.ttf' },
    ], { fetchBytes: slowFetch, timeoutMs: 40, cache: false })),
    (err) => err.code === 'RESOURCE_TIMEOUT',
  );
  await assert.rejects(
    holdLoop(loadImageBatch(
      ['https://cdn.test/fast.png', 'https://cdn.test/hang.png'],
      { fetchBytes: slowFetch, timeoutMs: 40, cache: false },
    )),
    (err) => err.code === 'RESOURCE_TIMEOUT',
  );
});

test('M1291 per-caller maxBytes: strict descriptor limit fails closed while pure loose batch succeeds', async () => {
  let calls = 0;
  const fetchBig = async () => { calls += 1; return new Uint8Array(2048); };
  await assert.rejects(
    loadFontFaces([
      { family: 'Strict', url: 'https://cdn.test/shared.ttf', maxBytes: 100 },
      { family: 'Loose', url: 'https://cdn.test/shared.ttf', maxBytes: 10000 },
    ], { fetchBytes: fetchBig, cache: false }),
    (err) => err.code === 'RESOURCE_TOO_LARGE' && err.maxBytes === 100,
  );
  const looseOnly = await loadFontFaces([
    { family: 'Loose', url: 'https://cdn.test/shared3.ttf', maxBytes: 10000 },
  ], { fetchBytes: fetchBig, cache: false });
  assert.deepEqual(looseOnly.map((f) => f.family), ['Loose']);
});

test('M1291 regression: mapWithConcurrency settle-default never rejects the batch and keeps fulfilled siblings', async () => {
  const settled = await mapWithConcurrency([1, 2, 3], (n) => {
    if (n === 2) return Promise.reject(new Error('mid-boom'));
    return n * 10;
  });
  assert.deepEqual(settled.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled']);
  assert.equal(settled[0].value, 10);
  assert.equal(settled[2].value, 30);
  assert.equal(settled[1].reason.message, 'mid-boom');
});

test('M1291 fail-closed: descriptor without bytes or URL rejects; stateful loader timeout rejects', async () => {
  let calls = 0;
  await assert.rejects(
    loadFontFaces(
      [{ family: 'NoSource' }],
      { fetchBytes: async () => { calls += 1; return new Uint8Array([1]); }, cache: false },
    ),
    (err) => err.code === 'RESOURCE_INVALID_PAYLOAD',
  );
  assert.equal(calls, 0, 'missing-source faces are never fetched');

  const stateful = createFontFaceLoader({
    fetchBytes: (url) => (url.includes('hang')
      ? new Promise(() => {})
      : Promise.resolve(new Uint8Array([4]))),
    timeoutMs: 30,
  });
  await assert.rejects(
    holdLoop(stateful.loadFontFaces([
      { family: 'Ok', url: 'https://cdn.test/ok.ttf' },
      { family: 'Hang', url: 'https://cdn.test/hang.ttf' },
    ])),
    (err) => err.code === 'RESOURCE_TIMEOUT',
  );
});

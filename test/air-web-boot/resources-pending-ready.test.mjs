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
    const faces = await loadFontFaces([
      { family: 'Good', url: 'https://cdn.test/good.ttf' },
      { family: 'Favicon', url: 'https://cdn.test/favicon.ttf' },
      { family: 'Reject', url: 'https://cdn.test/reject.ttf' },
      { family: 'Good2', url: 'https://cdn.test/good2.ttf' },
    ], { fetchBytes, cache: false });
    assert.deepEqual(faces.map((f) => f.family), ['Good', 'Good2'], 'loaded siblings survive one failure');
    assert.equal(faces.failed, 2);
    assert.equal(faces.skipped.length, 2);
    assert.equal(faces.errors[0].code, 'RESOURCE_FETCH_FAILED');
    assert.equal(faces.errors[0].status, 404);
    assert.equal(faces.errors[1].message, 'socket reset');

    const imgs = await loadImageBatch(
      ['https://cdn.test/ok.png', 'https://cdn.test/favicon.png', 'https://cdn.test/reject.png'],
      { fetchBytes, cache: false, settle: true },
    );
    assert.deepEqual(imgs.map((r) => r.ok), [true, false, false]);
    assert.equal(imgs[1].error.code, 'RESOURCE_FETCH_FAILED');
    assert.equal(imgs[2].error.message, 'socket reset');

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

test('(4) batch timeoutMs fails optional items open with RESOURCE_TIMEOUT instead of hanging; required still throws', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const slowFetch = async (url) => {
      if (url.includes('hang')) return new Promise(() => {});
      if (url.includes('late')) {
        await new Promise((r) => setTimeout(r, 60));
        return new Uint8Array([5]);
      }
      return new Uint8Array([9]);
    };

    const t0 = Date.now();
    const faces = await holdLoop(loadFontFaces([
      { family: 'Fast', url: 'https://cdn.test/fast.ttf' },
      { family: 'Hang', url: 'https://cdn.test/hang.ttf' },
    ], { fetchBytes: slowFetch, timeoutMs: 40, cache: false }));
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 500, `batch must not hang on the stuck fetch (got ${elapsed}ms)`);
    assert.deepEqual(faces.map((f) => f.family), ['Fast']);
    assert.equal(faces.failed, 1);
    assert.equal(faces.skipped[0].reason, 'fetch-failed');
    assert.equal(faces.errors[0].code, 'RESOURCE_TIMEOUT');

    // A late-settling abandoned fetch resolves quietly (no unhandled
    // rejection, no delivered face).
    const late = await holdLoop(loadFontFaces(
      [{ family: 'Late', url: 'https://cdn.test/late.ttf' }],
      { fetchBytes: slowFetch, timeoutMs: 20, cache: false },
    ));
    assert.equal(late.length, 0);
    assert.equal(late.errors[0].code, 'RESOURCE_TIMEOUT');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(late.length, 0, 'late bytes are not delivered after timeout');

    const imgs = await holdLoop(loadImageBatch(
      ['https://cdn.test/fast.png', 'https://cdn.test/hang.png'],
      { fetchBytes: slowFetch, timeoutMs: 40, cache: false, settle: true },
    ));
    assert.deepEqual(imgs.map((r) => r.ok), [true, false]);
    assert.equal(imgs[1].error.code, 'RESOURCE_TIMEOUT');

    // required: true still fails closed on timeout.
    await assert.rejects(
      holdLoop(loadFontFaces(
        [{ family: 'Must', url: 'https://cdn.test/hang.ttf' }],
        { fetchBytes: slowFetch, timeoutMs: 30, required: true, cache: false },
      )),
      (err) => err && err.code === 'RESOURCE_TIMEOUT',
    );
    await assert.rejects(
      holdLoop(loadImageBatch(
        ['https://cdn.test/hang.png'],
        { fetchBytes: slowFetch, timeoutMs: 30, required: true, cache: false },
      )),
      (err) => err && err.code === 'RESOURCE_TIMEOUT',
    );

    await flushUnhandledTurns();
    assert.deepEqual(unhandled, [], 'abandoned late fetches never reject unhandled');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('M1291 regression: strict-first concurrent same-URL faces do not poison the looser sibling (per-caller maxBytes)', async () => {
  let calls = 0;
  const fetchBig = async () => { calls += 1; return new Uint8Array(2048); };
  const faces = await loadFontFaces([
    { family: 'Strict', url: 'https://cdn.test/shared.ttf', maxBytes: 100 },
    { family: 'Loose', url: 'https://cdn.test/shared.ttf', maxBytes: 10000 },
  ], { fetchBytes: fetchBig, cache: false });
  assert.equal(calls, 1, 'one shared underlying fetch');
  assert.deepEqual(faces.map((f) => f.family), ['Loose'], 'loose sibling loads despite strict first caller');
  assert.equal(faces.failed, 1);
  assert.equal(faces.skipped[0].family, 'Strict');
  assert.equal(faces.skipped[0].reason, 'too-large');
  assert.equal(faces.errors[0].code, 'RESOURCE_TOO_LARGE');
  assert.equal(faces.errors[0].maxBytes, 100);

  // Reverse order still works (the documented M950 P2-1 case).
  const reversed = await loadFontFaces([
    { family: 'Loose', url: 'https://cdn.test/shared2.ttf', maxBytes: 10000 },
    { family: 'Strict', url: 'https://cdn.test/shared2.ttf', maxBytes: 100 },
  ], { fetchBytes: fetchBig, cache: false });
  assert.deepEqual(reversed.map((f) => f.family), ['Loose']);
  assert.equal(reversed.failed, 1);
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

test('M1291 regression: descriptor without bytes or URL is missing-source; stateful loader forwards timeoutMs', async () => {
  let calls = 0;
  const faces = await loadFontFaces(
    [{ family: 'NoSource' }],
    { fetchBytes: async () => { calls += 1; return new Uint8Array([1]); }, cache: false },
  );
  assert.equal(faces.length, 0);
  assert.equal(faces.failed, 1);
  assert.equal(faces.skipped[0].reason, 'missing-source');
  assert.equal(calls, 0, 'missing-source faces are never fetched');

  const stateful = createFontFaceLoader({
    fetchBytes: (url) => (url.includes('hang')
      ? new Promise(() => {})
      : Promise.resolve(new Uint8Array([4]))),
    timeoutMs: 30,
  });
  const viaLoader = await holdLoop(stateful.loadFontFaces([
    { family: 'Ok', url: 'https://cdn.test/ok.ttf' },
    { family: 'Hang', url: 'https://cdn.test/hang.ttf' },
  ]));
  assert.deepEqual(viaLoader.map((f) => f.family), ['Ok']);
  assert.equal(viaLoader.errors[0].code, 'RESOURCE_TIMEOUT');
});

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

import { createAirWebHost } from '../../src/air-webhost/index.mjs';

import {
  DEFAULT_RESOURCE_CONCURRENCY,
  createFontFaceLoader,
  createResourceLoader,
  collectFontFaceRules,
  collectUsedFontFamilies,
  filterFontFaceDescriptors,
  loadFontFaces,
  loadImageBatch,
  mapWithConcurrency,
  parseFontFamilyList,
} from '../../src/air-web-boot/resources.mjs';
import { createAirGameBoot } from './helpers.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createFakeEnv, createFetchTable, createStubAssemblyFactory } from './helpers.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const BASE = 'https://games.test/box/';

const CORE_V5_BYTES = new Uint8Array(
  readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)),
);
const CORE_V5_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(CORE_V5_BYTES),
  {},
).exports;
const INLINE_CORE_ADAPTER = createInlineCoreAdapter({
  exports: CORE_V5_EXPORTS,
  memory: CORE_V5_EXPORTS.memory,
});
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: CORE_V5_EXPORTS,
  memory: CORE_V5_EXPORTS.memory,
});
const INITIAL_INLINE_PROVIDER = getInlineCoreAdapterProvider();
const INITIAL_VALUE_PROVIDER = getValueCoreAdapterProvider();

before(() => {
  setInlineCoreAdapterProvider(INLINE_CORE_ADAPTER);
  setValueCoreAdapterProvider(VALUE_CORE_ADAPTER);
});

after(() => {
  setInlineCoreAdapterProvider(INITIAL_INLINE_PROVIDER);
  setValueCoreAdapterProvider(INITIAL_VALUE_PROVIDER);
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function tick(times = 4) {
  let p = Promise.resolve();
  for (let i = 0; i < times; i += 1) p = p.then(() => undefined);
  return p;
}

function okResponse(bytesOrText, init = {}) {
  const isStr = typeof bytesOrText === 'string';
  const payload = isStr ? new TextEncoder().encode(bytesOrText) : bytesOrText;
  const status = init.status === undefined ? 200 : init.status;
  const ok = init.ok !== undefined ? init.ok : (status >= 200 && status < 300);
  const extraHeaders = init.contentLength !== undefined ? { 'content-length': String(init.contentLength) } : {};
  return {
    ok,
    status,
    headers: { get: (k) => (String(k).toLowerCase() in extraHeaders ? extraHeaders[String(k).toLowerCase()] : null) },
    arrayBuffer: () => Promise.resolve(payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength)),
    text: () => Promise.resolve(isStr ? bytesOrText : new TextDecoder().decode(payload)),
  };
}

test('bounded concurrency starts 6 fetches before any resolves and preserves result order (concurrency default 6)', async () => {
  const gates = [];
  const started = [];
  let maxInFlight = 0;
  let inFlight = 0;
  const fetchBytes = (url) => {
    const d = deferred();
    gates.push(d);
    started.push(url);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    return d.promise.finally(() => { inFlight -= 1; });
  };

  const urls = Array.from({ length: 12 }, (_, i) => `https://cdn.test/font-${i}.ttf`);
  const batchPromise = loadFontFaces(urls.map((url, i) => ({ family: `F${i}`, url, weight: 400 })), {
    fetchBytes,
    cache: false,
  });

  await tick(12);
  assert.equal(DEFAULT_RESOURCE_CONCURRENCY, 6);
  assert.equal(started.length, 6, 'all 6 workers must start before any fetch resolves');
  assert.equal(maxInFlight, 6);
  assert.deepEqual(started, urls.slice(0, 6));

  // Resolve first wave in reverse order so completion order differs from input order.
  for (let i = 5; i >= 0; i -= 1) {
    gates[i].resolve(new Uint8Array([i + 1]));
    await tick(4);
  }
  await tick(8);
  assert.equal(started.length, 12, 'remaining 6 start after slots free');
  for (let i = 6; i < 12; i += 1) gates[i].resolve(new Uint8Array([i + 1]));
  const faces = await batchPromise;

  assert.equal(maxInFlight, 6, 'in-flight count never exceeds configured concurrency');
  assert.deepEqual(faces.map((f) => f.family), urls.map((_, i) => `F${i}`));
  assert.deepEqual(faces.map((f) => f.bytes[0]), urls.map((_, i) => i + 1));
  assert.equal(faces.loaded, 12);
  assert.equal(faces.failed, 0);
});

test('explicit concurrency override and deterministic wall-time overlap', async () => {
  const gates = [];
  const fetchBytes = () => {
    const d = deferred();
    gates.push(d);
    return d.promise;
  };
  const p = loadFontFaces(
    Array.from({ length: 5 }, (_, i) => ({ family: `C${i}`, url: `/c${i}.ttf` })),
    { fetchBytes, concurrency: 3, baseUrl: BASE, cache: false },
  );
  await tick(8);
  assert.equal(gates.length, 3, 'concurrency:3 starts exactly 3 requests');
  gates[0].resolve(new Uint8Array([10]));
  await tick(8);
  assert.equal(gates.length, 4, 'completing one request admits the next');
  for (let i = 1; i < gates.length; i += 1) gates[i].resolve(new Uint8Array([10]));
  await tick(8);
  for (let i = 0; i < gates.length; i += 1) gates[i].resolve(new Uint8Array([10]));
  await p;

  const t0 = Date.now();
  await mapWithConcurrency([1, 2, 3, 4, 5, 6, 7, 8], () => new Promise((res) => setTimeout(res, 40)), { concurrency: 6 });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 250, `8 x 40ms at concurrency 6 should overlap (<250ms, serial would be >=320ms), got ${elapsed}ms`);
});

test('mapWithConcurrency never rejects on worker failure by default, and fails closed with required:true', async () => {
  const settled = await mapWithConcurrency([1, 2, 3, 4], (n) => {
    if (n === 2) throw new Error('boom-2');
    if (n === 4) return Promise.reject(new Error('boom-4'));
    return n * 10;
  });
  assert.equal(settled.length, 4);
  assert.deepEqual(settled.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled', 'rejected']);
  assert.equal(settled[0].value, 10);
  assert.equal(settled[1].reason.message, 'boom-2');
  assert.equal(settled[3].error.message, 'boom-4');

  await assert.rejects(
    mapWithConcurrency([1, 2], (n) => (n === 2 ? Promise.reject(new Error('required-fail')) : n), { required: true }),
    /required-fail/,
  );
  assert.throws(() => mapWithConcurrency(null, null), /worker must be a function/);
});

test('duplicate URL fetched & arrayBuffer-read at most once across concurrent and sequential font face calls; buffers non-shared', async () => {
  let fetchCalls = 0;
  let arrayBufferReads = 0;
  const bytes = new Uint8Array([10, 20, 30, 40]);
  const fetchImpl = async (url) => {
    fetchCalls += 1;
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => {
        arrayBufferReads += 1;
        return bytes.buffer.slice(0);
      },
    };
  };

  const entries = [
    { family: 'Microsoft YaHei', url: '/fonts/msyh.ttc', weight: 400, faceIndex: 0 },
    { family: 'Microsoft YaHei UI', url: '/fonts/msyh.ttc', weight: 400, faceIndex: 1 },
    { family: 'Microsoft YaHei Bold', url: '/fonts/msyh.ttc', weight: 700 },
    { family: 'FallbackAlias', file: 'msyh.ttc', weight: 400 },
    { family: 'ExplicitSameUrl', src: '/fonts/msyh.ttc', weight: 500 },
  ];
  const faces = await loadFontFaces(entries, { env: { fetch: fetchImpl }, baseUrl: BASE });
  assert.equal(faces.length, 5);
  assert.equal(fetchCalls, 1, '5 concurrent descriptors sharing one TTF issue one fetch');
  assert.equal(arrayBufferReads, 1, 'arrayBuffer read once');

  assert.notEqual(faces[0].bytes.buffer, faces[1].bytes.buffer, 'faces do not share ArrayBuffer instances');
  assert.notEqual(faces[0].bytes, faces[1].bytes);
  faces[0].bytes[0] = 0xff;
  assert.equal(faces[1].bytes[0], 10, 'mutating one face bytes does not affect sibling face');
  assert.equal(bytes[0], 10, 'mutating returned face bytes does not corrupt source buffer');

  // Sequential repeat through default cache: still 1 fetch.
  const second = await loadFontFaces(entries, { env: { fetch: fetchImpl }, baseUrl: BASE });
  assert.equal(second.length, 5);
  assert.equal(fetchCalls, 1, 'sequential loadFontFaces for same URLs hits per-fetcher cache');

  const sharedLoader = createFontFaceLoader({ fetch: fetchImpl, baseUrl: BASE });
  const before = fetchCalls;
  await sharedLoader.loadFontFaces(entries);
  await sharedLoader.loadFontFaces(entries);
  assert.equal(fetchCalls, before + 1, 'createFontFaceLoader caches successful URLs across sequential calls');
  sharedLoader.clearCache();
  assert.equal(sharedLoader.getStats().cachedUrls, 0);
});

test('failed URL fetch cleans in-flight dedup entry and retries on later call (both loadFontFaces and createResourceLoader)', async () => {
  let fontAttempts = 0;
  const fontFetch = async () => {
    fontAttempts += 1;
    if (fontAttempts === 1) throw new Error('transient network down');
    return okResponse(new Uint8Array([7, 8, 9]));
  };
  const manifest = [{ family: 'RetryFace', url: 'https://cdn.test/retry.ttf' }];
  const first = await loadFontFaces(manifest, { fetch: fontFetch });
  assert.equal(first.length, 0, 'optional face fails open on first network reject');
  assert.equal(first.failed, 1);
  assert.equal(first.skipped.length, 1);
  assert.equal(first.skipped[0].reason, 'fetch-failed');

  const second = await loadFontFaces(manifest, { fetch: fontFetch });
  assert.equal(second.length, 1, 'second call retries failed URL and succeeds');
  assert.equal(second.faces[0].bytes[2], 9);
  assert.equal(fontAttempts, 2);

  let rawAttempts = 0;
  const loader = createResourceLoader({
    fetchBytes: async (url) => {
      rawAttempts += 1;
      if (rawAttempts === 1) throw new Error('offline once');
      return new Uint8Array([1, 2, 3, 4]);
    },
  });
  const r1 = await Promise.allSettled([loader.fetchBytes('https://cdn.test/a.bin'), loader.fetchBytes('https://cdn.test/a.bin')]);
  assert.equal(r1[0].status, 'rejected');
  assert.equal(r1[1].status, 'rejected');
  assert.equal(rawAttempts, 1, 'concurrent identical fetchBytes dedup to one underlying fetch');
  const r2 = await Promise.all([loader.fetchBytes('https://cdn.test/a.bin'), loader.fetchBytes('https://cdn.test/a.bin')]);
  assert.equal(rawAttempts, 2, 'failed dedup entry removed so later concurrent pair retries once');
  assert.deepEqual(Array.from(r2[0]), [1, 2, 3, 4]);
  r2[0][0] = 99;
  assert.equal(r2[1][0], 1, 'concurrent byte callers receive independent buffers');
  assert.deepEqual(loader.getStats(), { text: 0, bytes: 4, script: 0 });
});

test('one failing optional face never rejects batch or blocks other faces; required face and options.required fail closed', async () => {
  const fetchBytes = async (url) => {
    if (url.includes('bad')) return okResponse('not found', { status: 404 });
    if (url.includes('reject')) throw new Error('socket hang up');
    if (url.includes('big')) return okResponse(new Uint8Array(128), { contentLength: 128 });
    return okResponse(new Uint8Array([42, 43]));
  };
  const manifest = {
    fonts: [
      { family: 'GoodA', url: 'https://cdn.test/good-a.ttf' },
      { family: 'MissingB', url: 'https://cdn.test/bad.ttf' },
      { family: 'RejectC', url: 'https://cdn.test/reject.ttf' },
      { family: 'HugeD', url: 'https://cdn.test/big.ttf', maxBytes: 64 },
      { family: 'GoodE', url: 'https://cdn.test/good-e.ttf', weight: 700, style: 'italic' },
    ],
  };
  const faces = await loadFontFaces(manifest, { fetchBytes, cache: false });
  assert.deepEqual(faces.map((f) => f.family), ['GoodA', 'GoodE']);
  assert.equal(faces[1].weight, 700);
  assert.equal(faces[1].style, 'italic');
  assert.equal(faces.failed, 3);
  assert.equal(faces.skipped.length, 3);
  assert.equal(faces.skipped.some((s) => s.reason === 'too-large'), true);
  assert.equal(faces.skipped.filter((s) => s.reason === 'fetch-failed').length, 2);

  const oversized = await loadFontFaces(
    [{ family: 'TooBig', url: 'https://cdn.test/big.ttf' }],
    { fetchBytes, maxBytes: 64, cache: false },
  );
  assert.equal(oversized.length, 0);
  assert.equal(oversized.failed, 1);
  assert.equal(oversized.skipped[0].reason, 'too-large');
  assert.equal(oversized.errors[0].code, 'RESOURCE_TOO_LARGE');

  // Per-descriptor required: true rejects the whole batch even when sibling optional faces succeed.
  await assert.rejects(
    loadFontFaces([
      { family: 'OptionalOk', url: 'https://cdn.test/good-a.ttf' },
      { family: 'MustHave', url: 'https://cdn.test/bad.ttf', required: true },
    ], { fetchBytes, cache: false }),
    (err) => err && err.code === 'RESOURCE_FETCH_FAILED' && err.status === 404,
  );

  // Batch-level required: true fails closed on any failed face.
  await assert.rejects(
    loadFontFaces([{ family: 'Opt', url: 'https://cdn.test/bad.ttf' }], { fetchBytes, required: true, cache: false }),
    (err) => err && err.code === 'RESOURCE_FETCH_FAILED',
  );

  // Manifest non-ok fails open (empty result) by default, fails closed when required: true.
  const badManifestFetch = async () => okResponse('denied', { status: 403 });
  const openRes = await loadFontFaces('https://cdn.test/fonts/manifest', { fetch: badManifestFetch });
  assert.equal(openRes.length, 0);
  assert.equal(openRes.enabled, false);
  assert.equal(openRes.skipped[0].reason, 'manifest-failed');
  await assert.rejects(
    loadFontFaces('https://cdn.test/fonts/manifest', { fetch: badManifestFetch, required: true }),
    (err) => err && err.code === 'RESOURCE_FETCH_FAILED' && err.status === 403,
  );

  // Malformed JSON manifest never throws for optional default.
  const badJson = await loadFontFaces('https://cdn.test/fonts/manifest', {
    fetch: async () => okResponse('{not json'),
  });
  assert.equal(badJson.length, 0);
  assert.equal(badJson.enabled, false);

  // Hostile Proxy rejection: never-throws on hostile rejection reason or throwing getter.
  const hostileProxy = new Proxy({}, { get() { throw new Error('proxy trap'); } });
  const hostileRes = await loadFontFaces([hostileProxy, null, 42], { fetchBytes, cache: false });
  assert.equal(hostileRes.length, 0);
  assert.equal(hostileRes.failed, 3);
});

test('usedFamilies, families, filter, and skipUnreferenced options filter unused font family URLs without fetching them', async () => {
  const fetched = [];
  const fetchBytes = async (url) => {
    fetched.push(url);
    return new Uint8Array([1, 2, 3]);
  };
  const manifest = {
    fonts: [
      { family: 'Microsoft YaHei', file: 'msyh.ttc', weight: 400, faceIndex: 0 },
      { family: 'Microsoft YaHei UI', file: 'msyh.ttc', weight: 400, faceIndex: 1 },
      { family: 'Segoe UI', file: 'segoeui.ttf', weight: 400 },
      { family: 'Segoe UI', file: 'segoeuib.ttf', weight: 700 },
      { family: 'SimHei', file: 'simhei.ttf', weight: 400 },
      { family: 'Bahnschrift', file: 'bahnschrift.ttf', weight: 400 },
      { family: 'Consolas', file: 'consola.ttf', weight: 400 },
    ],
  };

  const used = await loadFontFaces(manifest, {
    fetchBytes,
    baseUrl: BASE,
    usedFamilies: ['"Segoe UI"', 'Microsoft YaHei'],
    cache: false,
  });
  assert.deepEqual(used.map((f) => f.family), ['Microsoft YaHei', 'Segoe UI', 'Segoe UI']);
  assert.equal(used.length, 3);
  assert.equal(used.skipped.filter((s) => s.reason === 'unreferenced-family').length, 4);
  assert.equal(used.failed, 0, 'usedFamilies-filtered faces are skips, not failures');
  // msyh.ttc + segoeui.ttf + segoeuib.ttf = 3 distinct files fetched, zero SimHei/Bahnschrift/Consolas files.
  assert.deepEqual(fetched.sort(), [
    'https://games.test/fonts/msyh.ttc',
    'https://games.test/fonts/segoeui.ttf',
    'https://games.test/fonts/segoeuib.ttf',
  ].sort());

  fetched.length = 0;
  const filtered = await loadFontFaces(manifest.fonts, {
    fetchBytes,
    baseUrl: BASE,
    filter: (face) => face.weight === 700 || face.family === 'Consolas',
    cache: false,
  });
  assert.deepEqual(filtered.map((f) => f.family), ['Segoe UI', 'Consolas']);

  fetched.length = 0;
  const doc = buildDocumentFromHtml(
    '<!DOCTYPE html><html><head><style>.unused{font-family:"Bahnschrift",sans-serif}</style></head>'
      + '<body><div style="font-family: \'Microsoft YaHei\', sans-serif"><span>你好</span></div>'
      + '<p style="font-family: \'Segoe UI\', sans-serif">hello</p>'
      + '<script>var s = "ignore";</script></body></html>',
  );
  const lazy = await loadFontFaces(manifest.fonts, {
    fetchBytes,
    baseUrl: BASE,
    skipUnreferenced: true,
    doc,
    cache: false,
  });
  assert.ok(lazy.length > 0 && lazy.every((f) => f.family === 'Segoe UI' || f.family === 'Microsoft YaHei'));
  assert.ok(!fetched.some((u) => u.includes('simhei') || u.includes('bahnschrift')), 'unreferenced font URLs never fetched');
  assert.ok(fetched.some((u) => u.endsWith('/segoeui.ttf')));

  // Empty usedFamilies with skipUnreferenced:false stays non-destructive (usage unknown).
  fetched.length = 0;
  const emptyUsed = await loadFontFaces(manifest.fonts, { fetchBytes, baseUrl: BASE, usedFamilies: [], cache: false });
  assert.equal(emptyUsed.length, manifest.fonts.length);

  // filterFontFaceDescriptors is pure and never mutates input.
  const copy = manifest.fonts.slice();
  const subset = filterFontFaceDescriptors(copy, { usedFamilies: 'Consolas' });
  assert.equal(subset.length, 1);
  assert.deepEqual(manifest.fonts, copy);
});

test('collectUsedFontFamilies resolves inline styles, resolved style objects and parent inheritance on text nodes; omits generic families', () => {
  const doc = buildDocumentFromHtml(
    '<html><body style="font-family: Bahnschrift, sans-serif">'
      + '<p id="a">plain inherited</p>'
      + '<p id="b" style="font-family: &quot;Microsoft YaHei&quot;, Consolas, monospace">mixed</p>'
      + '<div id="c"></div>'
      + '</body></html>',
  );
  const pC = doc.getElementById('c');
  const span = doc.createElement('span');
  span.textContent = 'styled by resolver';
  pC.appendChild(span);
  const families = collectUsedFontFamilies(doc, {
    resolveStyle: (node) => (node.id === 'c' || (node.parentNode && node.parentNode.id === 'c')
      ? { fontFamily: 'Consolas, monospace', fontFamilyList: ['Consolas', 'monospace'] }
      : null),
  });
  assert.deepEqual(families.sort(), ['Bahnschrift', 'Consolas', 'Microsoft YaHei'].sort());

  assert.deepEqual(parseFontFamilyList('"Segoe UI", Microsoft YaHei, sans-serif'), ['Segoe UI', 'Microsoft YaHei', 'sans-serif']);
  assert.deepEqual(parseFontFamilyList('"Unclosed'), []);
  assert.deepEqual(parseFontFamilyList({ toString() { throw new Error('bad'); } }), []);
});

test('collectFontFaceRules extracts @font-face descriptors with src url, weight, style and resolves relative URLs', () => {
  const css = `
    /* @font-face { font-family: "CommentedOut"; src: url(ignored.ttf); } */
    @font-face {
      font-family: "Game Sans";
      src: local("Game Sans"), url("../fonts/game-sans.woff2") format("woff2"), url(game-fallback.ttf);
      font-weight: 700;
      font-style: italic;
    }
    @font-face { font-family: 'CJK'; src: url(/static/cjk.ttc); font-weight: 400; }
  `;
  const rules = collectFontFaceRules(css, 'https://games.test/box/css/main.css');
  assert.equal(rules.length, 2);
  assert.equal(rules[0].family, 'Game Sans');
  assert.equal(rules[0].weight, 700);
  assert.equal(rules[0].style, 'italic');
  assert.equal(rules[0].url, 'https://games.test/box/fonts/game-sans.woff2');
  assert.equal(rules[1].family, 'CJK');
  assert.equal(rules[1].url, 'https://games.test/static/cjk.ttc');
  assert.deepEqual(collectFontFaceRules(null), []);
  assert.deepEqual(collectFontFaceRules('@font-face { broken'), []);
});

test('loadImageBatch runs bounded parallel fetches with URL dedup and per-item failure isolation', async () => {
  const gates = new Map();
  let fetchCalls = 0;
  const fetchBytes = (url) => {
    fetchCalls += 1;
    const d = deferred();
    gates.set(url, d);
    return d.promise;
  };
  const batchP = loadImageBatch(
    ['a.png', 'b.png', 'a.png', 'missing.png', 'c.png'],
    { fetchBytes, baseUrl: BASE, concurrency: 4 },
  );
  await tick(20);
  // 5 items at concurrency 4: workers 0..3 start (a, b, a, missing); a.png is deduped so
  // 3 distinct fetches run immediately and c.png starts as soon as a slot frees.
  assert.equal(fetchCalls, 3);
  assert.equal(gates.size, 3);
  gates.get(`${BASE}a.png`).resolve(new Uint8Array([1]));
  await tick(20);
  assert.equal(fetchCalls, 4, 'c.png starts once a.png workers settle');
  assert.ok(gates.has(`${BASE}c.png`));
  gates.get(`${BASE}b.png`).resolve(new Uint8Array([2]));
  gates.get(`${BASE}missing.png`).reject(new Error('img 404'));
  gates.get(`${BASE}c.png`).resolve(new Uint8Array([3]));
  const results = await batchP;
  assert.deepEqual(results.map((r) => r.src), ['a.png', 'b.png', 'a.png', 'c.png']);
  assert.ok(results.every((r) => r.ok));
});

test('legacy createResourceLoader behavior preserved: precedence, return types, getStats and failure wrapping', async () => {
  const order = [];
  const loader = createResourceLoader({
    fetchText: async (url) => { order.push(['text', url]); return `text:${url}`; },
    fetchBytes: async (url) => { order.push(['bytes', url]); return new Uint8Array([65, 66]); },
    loadScriptBytes: async (url) => { order.push(['script', url]); return new Uint8Array([67]); },
  });
  assert.equal(loader.hasAnyLoader(), true);
  assert.equal(await loader.fetchText('https://x.test/a.css'), 'text:https://x.test/a.css');
  const b = await loader.fetchBytes('https://x.test/a.ttf');
  assert.ok(b instanceof Uint8Array);
  assert.deepEqual(Array.from(b), [65, 66]);
  const s = await loader.loadScriptBytes('https://x.test/a.js');
  assert.deepEqual(Array.from(s), [67]);
  assert.deepEqual(order, [
    ['text', 'https://x.test/a.css'],
    ['bytes', 'https://x.test/a.ttf'],
    ['script', 'https://x.test/a.js'],
  ]);
  assert.deepEqual(loader.getStats(), { text: 1, bytes: 1, script: 1 });

  // Script loader precedence: scriptBytesFn -> fetchBytesFn -> fetchTextFn -> env.fetch
  const scriptOnly = createResourceLoader({ loadScriptBytes: () => new Uint8Array([77]) });
  assert.deepEqual(Array.from(await scriptOnly.loadScriptBytes('u')), [77]);
  const textOnly = createResourceLoader({ fetchText: () => 'var ok = 1;' });
  assert.ok(textOnly.hasAnyLoader());
  // Base contract: fetchText-sourced script data stays a string end-to-end
  // (`loadedValueToScriptData` returns strings unchanged); callers decode it.
  const textScript = await textOnly.loadScriptBytes('u');
  assert.equal(typeof textScript, 'string');
  assert.equal(textScript, 'var ok = 1;');
  assert.equal(await textOnly.fetchText('u'), 'var ok = 1;');

  const noLoader = createResourceLoader({});
  assert.equal(noLoader.hasAnyLoader(), false);
  await assert.rejects(noLoader.fetchText('u'), /no fetchText\/fetchBytes\/env\.fetch loader available/);
  await assert.rejects(noLoader.fetchBytes('u'), /no fetchBytes\/fetchText\/env\.fetch loader available/);
  await assert.rejects(noLoader.loadScriptBytes('u'), /no script loader available/);

  const nonOk = createResourceLoader({
    fetchBytes: () => okResponse('forbidden', { status: 403 }),
  });
  await assert.rejects(nonLoaderCall(nonOk), (err) => err && err.code === 'RESOURCE_FETCH_FAILED' && err.status === 403);

  // Legacy boot integration via createAirGameBoot (HTML + external CSS + external script) unchanged.
  const html = '<!DOCTYPE html><html><head><link rel="stylesheet" href="a.css"><script src="game.js"></script></head><body><div id="x">hi</div></body></html>';
  const fetchTable = createFetchTable({
    [BASE]: html,
    [`${BASE}a.css`]: '#x{color:red}',
    [`${BASE}game.js`]: 'window.__loaded = 1;',
  });
  const { env } = createFakeEnv();
  const createAssembly = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env,
    baseUrl: BASE,
    fetchText: fetchTable.fetchText,
    fetchBytes: fetchTable.fetchBytes,
    options: { deps: { createAssembly }, evaluator: () => undefined },
  });
  try {
    await boot.init();
    assert.deepEqual(boot.cssTexts, [], 'no runtime CSS text collection');
    assert.equal(fetchTable.requests.some((r) => String(r.url).includes('a.css')), false, 'external stylesheet never fetched');
    assert.ok(createAssembly.instances[0].record.options.precompiledRules, 'baked precompiled rules reach the assembly');
    assert.equal(boot.doc.getElementById('x').textContent, 'hi');
    assert.equal(createAssembly.instances.length, 1);
  } finally {
    boot.dispose();
  }
});

function nonLoaderCall(loader) {
  return loader.fetchBytes('https://x.test/403.ttf');
}

// ---------------------------------------------------------------------------
// M950 r1 review regressions (P1-1 / P1-2 / P1-3 / P2-1 / P2-2 / P2-3)
// ---------------------------------------------------------------------------

const WASM_ANSWER = Uint8Array.from([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7f,
  0x03, 0x02, 0x01, 0x00,
  0x07, 0x0a, 0x01, 0x06, 0x61, 0x6e, 0x73, 0x77, 0x65, 0x72, 0x00, 0x00,
  0x0a, 0x06, 0x01, 0x04, 0x00, 0x41, 0x2a, 0x0b,
]);

function wasmResponse(bytes) {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return {
    ok: true,
    status: 200,
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/wasm' : null) },
    arrayBuffer: () => Promise.resolve(copy.buffer),
    text: () => Promise.resolve(''),
  };
}

test('P1-1: loader.loadScriptBytes preserves Response Content-Type so Wasm source imports work through boot wiring', async () => {
  const loader = createResourceLoader({ fetchBytes: async () => wasmResponse(WASM_ANSWER) });
  const direct = await loader.loadScriptBytes('https://example.com/app/wasm-binary');
  assert.equal(typeof direct.arrayBuffer, 'function', 'Response-like passes through untouched (base contract)');
  assert.equal(direct.headers.get('content-type'), 'application/wasm');

  const doc = buildDocumentFromHtml(
    '<!DOCTYPE html><html><head></head><body>'
      + '<script type="module">'
      + 'window.__p = import.source("./wasm-binary");'
      + 'window.__p.then((m) => { window.__answer = WebAssembly.Module.exports(m)[0].name; }, (e) => { window.__answer = "err:" + e.message; });'
      + 'export const v = 1;'
      + '</script></body></html>',
  );
  const host = createAirWebHost({ doc, viewport: { width: 800, height: 600, dpr: 1 }, baseUrl: 'https://example.com/app/index.html' });
  const context = vm.createContext(host.window);
  const evaluator = (code, _ctx, meta) => vm.runInContext(code, context, { filename: meta && meta.moduleUrl ? meta.moduleUrl : undefined });
  try {
    const summary = await host.runScripts({
      evaluator,
      loadBytes: (url, meta) => loader.loadScriptBytes(url, meta),
    });
    assert.equal(summary.failed, 0, JSON.stringify(summary.errors));
    await tick(10);
    assert.equal(host.window.__answer, 'answer');
  } finally {
    host.dispose();
  }
});

test('P1-2: legacy precedence/return shapes match base exactly (fetchText never falls back to loadScriptBytes; strings stay strings)', async () => {
  // only loadScriptBytes: fetchText must reject and never call it (base behavior)
  let scriptCalls = 0;
  const scriptOnly = createResourceLoader({
    loadScriptBytes: async () => { scriptCalls += 1; return new Uint8Array([65]); },
  });
  await assert.rejects(scriptOnly.fetchText('https://x.test/only-script'), /no fetchText\/fetchBytes\/env\.fetch loader available/);
  assert.equal(scriptCalls, 0);
  // ...while fetchBytes/loadScriptBytes do use it (base precedence)
  assert.deepEqual(Array.from(await scriptOnly.fetchBytes('https://x.test/a')), [65]);
  assert.deepEqual(Array.from(await scriptOnly.loadScriptBytes('https://x.test/a')), [65]);
  assert.equal(scriptCalls, 2);

  // only fetchText (strings): fetchBytes/loadScriptBytes return the string unchanged
  const textOnly = createResourceLoader({ fetchText: async () => 'var x = 1;' });
  const b = await textOnly.fetchBytes('u');
  assert.equal(typeof b, 'string');
  assert.equal(b, 'var x = 1;');
  const s = await textOnly.loadScriptBytes('u2');
  assert.equal(typeof s, 'string');
  assert.equal(s, 'var x = 1;');
  assert.equal(await textOnly.fetchText('u'), 'var x = 1;');

  // only fetchBytes returning Response-like: loadScriptBytes passes it through
  const resp = wasmResponse(WASM_ANSWER);
  const bytesOnly = createResourceLoader({ fetchBytes: async () => resp });
  assert.equal(await bytesOnly.loadScriptBytes('https://x.test/w'), resp);
  assert.equal(await bytesOnly.fetchBytes('https://x.test/w2'), resp);
  // fetchText decodes the same Response body to text (base loadedValueToText path)
  const asResp = createResourceLoader({ fetchBytes: async () => okResponse(new Uint8Array([104, 105])) });
  assert.equal(await asResp.fetchText('https://x.test/t'), 'hi');
});

test('P1-3 + P2-2: loadFontFaces forwards resolveStyle/getStyle/resolveFontFamily; generic-only doc with skipUnreferenced loads nothing', async () => {
  const fetched = [];
  const fetchBytes = async (url) => { fetched.push(url); return new Uint8Array([1]); };
  const manifest = [
    { family: 'Segoe UI', file: 'segoeui.ttf' },
    { family: 'SimHei', file: 'simhei.ttf' },
  ];

  const doc = buildDocumentFromHtml('<html><body><div id="d">hello</div></body></html>');
  const segoeOnly = await loadFontFaces(manifest, {
    fetchBytes,
    baseUrl: BASE,
    skipUnreferenced: true,
    doc,
    resolveStyle: (el) => (el.id === 'd' ? { fontFamily: 'Segoe UI' } : null),
    cache: false,
  });
  assert.deepEqual(segoeOnly.map((f) => f.family), ['Segoe UI']);
  assert.deepEqual(fetched, ['https://games.test/fonts/segoeui.ttf']);
  assert.equal(segoeOnly.skipped.length, 1);
  assert.equal(segoeOnly.skipped[0].reason, 'unreferenced-family');
  assert.equal(segoeOnly.failed, 0);

  // getStyle alias forwards too
  fetched.length = 0;
  const viaGetStyle = await loadFontFaces(manifest, {
    fetchBytes,
    baseUrl: BASE,
    skipUnreferenced: true,
    doc,
    getStyle: (el) => (el.id === 'd' ? { fontFamily: 'SimHei' } : null),
    cache: false,
  });
  assert.deepEqual(viaGetStyle.map((f) => f.family), ['SimHei']);

  // resolveFontFamily hook forwards too
  fetched.length = 0;
  const viaHook = await loadFontFaces(manifest, {
    fetchBytes,
    baseUrl: BASE,
    skipUnreferenced: true,
    doc,
    resolveFontFamily: (el) => (el.id === 'd' ? 'Segoe UI' : null),
    cache: false,
  });
  assert.deepEqual(viaHook.map((f) => f.family), ['Segoe UI']);

  // P2-2: generic-only page + skipUnreferenced => zero custom fonts fetched
  fetched.length = 0;
  const genericDoc = buildDocumentFromHtml('<html><body><div style="font-family: sans-serif">plain</div></body></html>');
  const genericOnly = await loadFontFaces(manifest, {
    fetchBytes,
    baseUrl: BASE,
    skipUnreferenced: true,
    doc: genericDoc,
    cache: false,
  });
  assert.equal(genericOnly.length, 0);
  assert.equal(fetched.length, 0, 'no font URL fetched for generic-only page');
  assert.equal(genericOnly.skipped.length, 2);
  assert.ok(genericOnly.skipped.every((x) => x.reason === 'unreferenced-family'));

  // filterFontFaceDescriptors directly: empty derived set with skipFlag filters all
  assert.equal(filterFontFaceDescriptors(manifest, { skipUnreferenced: true, doc: genericDoc }).length, 0);
});

test('P2-1: maxBytes enforced per caller (cache hit, dedup, descriptor-vs-batch minimum) for fonts and loader', async () => {
  // --- fonts: cache hit respects stricter later limit ---
  let fontCalls = 0;
  const bigBytes = new Uint8Array(2048);
  const fontFetch = async () => { fontCalls += 1; return okResponse(bigBytes); };
  const entry = [{ family: 'Big', url: 'https://cdn.test/big.ttf' }];
  const firstLoad = await loadFontFaces(entry, { fetch: fontFetch, maxBytes: 10000 });
  assert.equal(firstLoad.length, 1);
  assert.equal(fontCalls, 1);
  const cachedStrict = await loadFontFaces(entry, { fetch: fontFetch, maxBytes: 100 });
  assert.equal(cachedStrict.length, 0, 'cache hit must still enforce current caller maxBytes');
  assert.equal(cachedStrict.failed, 1);
  assert.equal(cachedStrict.skipped[0].reason, 'too-large');
  assert.equal(cachedStrict.errors[0].code, 'RESOURCE_TOO_LARGE');
  assert.equal(cachedStrict.errors[0].maxBytes, 100);
  assert.equal(fontCalls, 1, 'served from cache, no second fetch');

  // --- fonts: descriptor maxBytes larger than batch maxBytes => batch (minimum) wins ---
  const descLoose = await loadFontFaces(
    [{ family: 'Big2', url: 'https://cdn.test/big2.ttf', maxBytes: 999999 }],
    { fetch: fontFetch, maxBytes: 100, cache: false },
  );
  assert.equal(descLoose.length, 0);
  assert.equal(descLoose.errors[0].maxBytes, 100);

  // --- fonts: concurrent same-URL with different limits: strict caller fails, loose succeeds ---
  const concurrent = await loadFontFaces(
    [
      { family: 'Loose', url: 'https://cdn.test/shared.ttf', maxBytes: 10000 },
      { family: 'Strict', url: 'https://cdn.test/shared.ttf', maxBytes: 100 },
    ],
    { fetch: fontFetch, cache: false },
  );
  assert.deepEqual(concurrent.map((f) => f.family), ['Loose']);
  assert.equal(concurrent.failed, 1);
  assert.equal(fontCalls, 3, 'one shared fetch for the concurrent pair (big, big2, shared)');

  // --- loader: concurrent fetchBytes with different meta limits ---
  const loader = createResourceLoader({ fetchBytes: async () => new Uint8Array(10) });
  const settled = await Promise.allSettled([
    loader.fetchBytes('https://cdn.test/ten', { maxBytes: 1000 }),
    loader.fetchBytes('https://cdn.test/ten', { maxBytes: 1 }),
  ]);
  assert.equal(settled[0].status, 'fulfilled');
  assert.equal(settled[1].status, 'rejected');
  assert.equal(settled[1].reason.code, 'RESOURCE_TOO_LARGE');
  assert.equal(settled[1].reason.maxBytes, 1);

  // loader config maxBytes also applies per caller
  const capped = createResourceLoader({ fetchBytes: async () => new Uint8Array(50), maxBytes: 10 });
  await assert.rejects(capped.fetchBytes('https://cdn.test/fifty'), (err) => err && err.code === 'RESOURCE_TOO_LARGE' && err.maxBytes === 10);
});

test('P2-3: errors stay in descriptor order aligned with skipped; filter-only skips labeled filtered-out; diagnostics consistent', async () => {
  // Deferred failures completing out of order must still report in index order.
  const gates = new Map();
  const fetchBytes = (url) => {
    const d = deferred();
    gates.set(url, d);
    return d.promise;
  };
  const batch = loadFontFaces(
    [
      { family: 'SlowFail0', url: 'https://cdn.test/s0.ttf' },
      { family: 'FastFail1', url: 'https://cdn.test/s1.ttf' },
      { family: 'Good2', url: 'https://cdn.test/g2.ttf' },
    ],
    { fetchBytes, cache: false },
  );
  await tick(20);
  gates.get('https://cdn.test/s1.ttf').reject(new Error('fail-1'));
  await tick(4);
  gates.get('https://cdn.test/s0.ttf').reject(new Error('fail-0'));
  gates.get('https://cdn.test/g2.ttf').resolve(new Uint8Array([9]));
  const faces = await batch;
  assert.deepEqual(faces.map((f) => f.family), ['Good2']);
  assert.equal(faces.failed, 2);
  assert.deepEqual(faces.skipped.map((x) => x.index), [0, 1]);
  assert.deepEqual(faces.errors.map((e) => e.message), ['fail-0', 'fail-1']);
  assert.equal(faces.errors[0], faces.skipped[0].error);
  assert.equal(faces.errors[1], faces.skipped[1].error);

  // Custom filter without usedFamilies/skipUnreferenced => reason filtered-out, not unreferenced-family
  const filteredOnly = await loadFontFaces(
    [
      { family: 'KeepMe', url: 'https://cdn.test/keep.ttf' },
      { family: 'DropMe', url: 'https://cdn.test/drop.ttf' },
    ],
    { fetchBytes: async () => new Uint8Array([1]), filter: (face) => face.family === 'KeepMe', cache: false },
  );
  assert.deepEqual(filteredOnly.map((f) => f.family), ['KeepMe']);
  assert.equal(filteredOnly.skipped.length, 1);
  assert.equal(filteredOnly.skipped[0].reason, 'filtered-out');
  assert.equal(filteredOnly.failed, 0);

  // Bare URL strings in an array are invalid descriptors (documented behavior)
  const bareUrls = await loadFontFaces(['/a.ttf', '/b.ttf'], {
    fetchBytes: async () => new Uint8Array([1]),
    cache: false,
  });
  assert.equal(bareUrls.length, 0);
  assert.equal(bareUrls.failed, 2);
  assert.ok(bareUrls.skipped.every((x) => x.reason === 'invalid-entry'));

  // loadImageBatch settle:false throws (as implemented and now documented)
  await assert.rejects(
    loadImageBatch(['https://cdn.test/missing.png'], {
      fetchBytes: async () => { throw new Error('img boom'); },
      settle: false,
      cache: false,
    }),
    /img boom/,
  );
});

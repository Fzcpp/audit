// M1290: virtual HTMLImageElement complete / naturalWidth / load-error / src
// reassignment contract for air-web-boot images.mjs (createDocumentImageElement
// and documentLoader.createImageElement).
//
// Three.js WebGLTextures.setTexture2D skips texture upload when
// `image === null || image.complete === false`, so the element surface backed
// by the document image loader must:
//   - flip complete true only when a request settles: naturalWidth > 0 on
//     success, and complete true / naturalWidth 0 for a broken image per HTML
//     spec;
//   - reset complete to false when `src` changes and ignore stale settlements
//     from the superseded source (out-of-order response guard);
//   - fire load/error exactly once per request, deferred to a microtask so
//     cached/instant data URLs still let `img.src = url; img.onload = fn;` run;
//   - keep the loaded state when an identical `src` is assigned twice.
//
// Pure Node: mock loaders and mocked fetch/decode legs only; no real network,
// no browser launch.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDocumentImageElement,
  createDocumentImageLoader,
} from '../../src/air-web-boot/images.mjs';

const BASE = 'https://games.test/game/index.html';

function deferred() {
  let resolveFn;
  let rejectFn;
  const promise = new Promise((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

function tick() {
  return new Promise((resolve) => { setImmediate(resolve); });
}

test('M1290 element: initial load flips complete true with naturalWidth > 0 and fires load once', async () => {
  const pending = deferred();
  const calls = [];
  const img = createDocumentImageElement({
    loader(src, el) {
      calls.push({ src, el });
      return pending.promise;
    },
  });
  assert.equal(img.src, '');
  assert.equal(img.complete, true, 'empty image is complete per HTML spec');
  assert.equal(img.naturalWidth, 0);
  assert.equal(img.naturalHeight, 0);
  assert.equal(img.decodedImage, null);

  const events = [];
  img.addEventListener('load', () => events.push('listener-load'));
  img.onload = () => events.push('onload');
  img.onerror = () => events.push('onerror');

  img.src = 'icons/icon-a.png';
  assert.equal(img.src, 'icons/icon-a.png');
  assert.equal(img.complete, false, 'pending load is not complete');
  assert.equal(img.naturalWidth, 0);
  assert.equal(img.naturalHeight, 0);
  assert.equal(img.decodedImage, null);
  assert.deepEqual(events, [], 'src setter never fires events synchronously');
  assert.equal(calls.length, 0, 'loader runs from a microtask, not inside the setter');

  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].src, 'icons/icon-a.png');
  assert.equal(calls[0].el, img);
  assert.equal(img.complete, false, 'still pending while the loader has not settled');
  assert.deepEqual(events, []);

  const handle = { id: 'a' };
  pending.resolve({ image: handle, width: 48, height: 32 });
  await tick();
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 48);
  assert.equal(img.naturalHeight, 32);
  assert.deepEqual(img.decodedImage, {
    image: handle,
    width: 48,
    height: 32,
    naturalWidth: 48,
    naturalHeight: 32,
    src: 'icons/icon-a.png',
  });
  assert.deepEqual(events, ['listener-load', 'onload']);
  assert.equal(calls.length, 1, 'one request per src assignment');
  await img.decode();
});

test('M1290 element: src reassignment resets complete and ignores a stale response from the old src', async () => {
  const requests = new Map();
  const calls = [];
  const img = createDocumentImageElement({
    loader(src) {
      calls.push(src);
      const d = deferred();
      requests.set(src, d);
      return d.promise;
    },
  });
  const events = [];
  img.addEventListener('load', () => events.push('load'));
  img.addEventListener('error', () => events.push('error'));

  img.src = 'old-icon.png';
  assert.equal(img.complete, false);
  await tick();
  assert.deepEqual(calls, ['old-icon.png'], 'old request is in flight');
  img.src = 'new-icon.png';
  assert.equal(img.complete, false, 'reassignment stays pending');
  assert.equal(img.naturalWidth, 0);
  await tick();
  assert.deepEqual(calls, ['old-icon.png', 'new-icon.png']);

  requests.get('new-icon.png').resolve({ image: { id: 'new' }, width: 64, height: 48 });
  await tick();
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 64);
  assert.equal(img.naturalHeight, 48);
  assert.equal(img.decodedImage.src, 'new-icon.png');
  assert.deepEqual(events, ['load']);

  // The OLD response arrives AFTER the new one: it must be ignored entirely.
  requests.get('old-icon.png').resolve({ image: { id: 'old' }, width: 16, height: 16 });
  await tick();
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 64, 'stale response must not clobber the new naturalWidth');
  assert.equal(img.naturalHeight, 48);
  assert.equal(img.decodedImage.image.id, 'new');
  assert.deepEqual(events, ['load'], 'stale success fires no second load');
});

test('M1290 element: stale rejection from the old src neither errors nor un-completes the active load', async () => {
  const requests = new Map();
  const img = createDocumentImageElement({
    loader(src) {
      const d = deferred();
      requests.set(src, d);
      return d.promise;
    },
  });
  const events = [];
  img.addEventListener('load', () => events.push('load'));
  img.addEventListener('error', () => events.push('error'));

  img.src = 'old.png';
  await tick();
  img.src = 'new.png';
  await tick();
  requests.get('old.png').reject(new Error('old 404'));
  await tick();
  assert.equal(img.complete, false, 'new src stays pending after the stale rejection');
  assert.deepEqual(events, []);

  requests.get('new.png').resolve({ image: { id: 'new' }, width: 32, height: 32 });
  await tick();
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 32);
  assert.deepEqual(events, ['load']);

  // Reverse order: the new request fails first (broken), then the old one
  // resolves late — the stale success must not resurrect the superseded load.
  const requests2 = new Map();
  const img2 = createDocumentImageElement({
    loader(src) {
      const d = deferred();
      requests2.set(src, d);
      return d.promise;
    },
  });
  const events2 = [];
  img2.addEventListener('load', () => events2.push('load'));
  img2.addEventListener('error', () => events2.push('error'));
  img2.src = 'stale.png';
  await tick();
  img2.src = 'fresh.png';
  await tick();
  requests2.get('fresh.png').reject(new Error('fresh 404'));
  await tick();
  assert.equal(img2.complete, true, 'broken image is complete');
  assert.equal(img2.naturalWidth, 0);
  assert.deepEqual(events2, ['error']);
  requests2.get('stale.png').resolve({ image: { id: 'stale' }, width: 99, height: 99 });
  await tick();
  assert.equal(img2.naturalWidth, 0, 'late stale success must not resurrect a superseded request');
  assert.equal(img2.decodedImage, null);
  assert.deepEqual(events2, ['error']);
});

test('M1290 element: failed load fires error once, leaves complete true with naturalWidth 0 and rejects decode()', async () => {
  let rejectLoad = null;
  const img = createDocumentImageElement({
    loader: () => new Promise((resolve, reject) => { rejectLoad = reject; }),
  });
  const events = [];
  img.addEventListener('error', (e) => events.push({ from: 'listener', hasError: Boolean(e.error) }));
  img.onerror = (e) => events.push({ from: 'onerror', type: e.type, target: e.target });
  img.addEventListener('load', () => events.push({ from: 'load' }));

  img.src = 'missing.png';
  const decodePromise = img.decode();
  assert.equal(img.complete, false);
  await tick();
  assert.equal(typeof rejectLoad, 'function', 'loader started on the microtask after src assignment');
  rejectLoad(new Error('404 not found'));
  await tick();

  assert.equal(img.complete, true, 'broken image is complete per HTML spec');
  assert.equal(img.naturalWidth, 0);
  assert.equal(img.naturalHeight, 0);
  assert.equal(img.decodedImage, null);
  assert.deepEqual(events, [
    { from: 'listener', hasError: true },
    { from: 'onerror', type: 'error', target: img },
  ]);
  await assert.rejects(decodePromise, (err) => Boolean(err) && err.name === 'EncodingError');
  await assert.rejects(Promise.resolve().then(() => img.decode()), (err) => Boolean(err) && err.name === 'EncodingError');
});

test('M1290 element: results without positive dimensions settle as broken (complete true, naturalWidth 0)', async () => {
  const img = createDocumentImageElement({
    loader: () => ({ image: { id: 'bad' }, width: 0, height: 0 }),
  });
  let loads = 0;
  let errors = 0;
  img.addEventListener('load', () => { loads += 1; });
  img.addEventListener('error', () => { errors += 1; });
  img.src = 'zero.png';
  await tick();
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 0);
  assert.equal(img.decodedImage, null);
  assert.equal(loads, 0);
  assert.equal(errors, 1);
});

test('M1290 element: synchronous loader throw settles asynchronously as a single error event', async () => {
  const img = createDocumentImageElement({
    loader() { throw new Error('sync boom'); },
  });
  const events = [];
  img.onerror = (e) => events.push(e.error);
  img.onload = () => events.push('load');
  img.src = 'throw.png';
  assert.deepEqual(events, [], 'loader throw must not fire error synchronously from the setter');
  assert.equal(img.complete, false);
  await tick();
  assert.equal(events.length, 1);
  assert.ok(events[0] instanceof Error);
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 0);
});

test('M1290 element: re-setting identical src keeps loaded state without reload or second load event', async () => {
  let calls = 0;
  const img = createDocumentImageElement({
    loader() {
      calls += 1;
      return Promise.resolve({ image: { id: 'same' }, width: 20, height: 10 });
    },
  });
  let loads = 0;
  img.addEventListener('load', () => { loads += 1; });
  img.src = 'same.png';
  assert.equal(img.complete, false);
  img.src = 'same.png';
  assert.equal(img.complete, false);
  await tick();
  assert.equal(calls, 1, 'identical src while pending invokes the loader once');
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 20);
  assert.equal(loads, 1);

  img.src = 'same.png';
  assert.equal(img.complete, true, 'identical src must not wipe the loaded state');
  assert.equal(img.naturalWidth, 20);
  assert.equal(img.decodedImage.src, 'same.png');
  await tick();
  assert.equal(calls, 1, 'identical src does not invoke the loader again');
  assert.equal(loads, 1, 'identical src does not fire a second load');
  assert.equal(img.complete, true);
});

test('M1290 element: same src retries after failure; empty src resets to complete empty state without events', async () => {
  let attempt = 0;
  const img = createDocumentImageElement({
    loader() {
      attempt += 1;
      return attempt === 1
        ? Promise.reject(new Error('first attempt fails'))
        : Promise.resolve({ image: { id: 'retry' }, width: 30, height: 15 });
    },
  });
  const events = [];
  img.onerror = () => events.push('error');
  img.onload = () => events.push('load');
  img.src = 'retry.png';
  await tick();
  assert.deepEqual(events, ['error']);
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 0);

  img.src = 'retry.png';
  assert.equal(img.complete, false, 'retry after failure is pending again');
  await tick();
  assert.equal(attempt, 2);
  assert.deepEqual(events, ['error', 'load']);
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 30);
  assert.equal(img.naturalHeight, 15);

  img.src = '';
  assert.equal(img.src, '');
  assert.equal(img.complete, true, 'empty src is complete');
  assert.equal(img.naturalWidth, 0);
  assert.equal(img.naturalHeight, 0);
  assert.equal(img.decodedImage, null);
  await tick();
  assert.deepEqual(events, ['error', 'load'], 'empty src fires no events');
});

test('M1290 element: cached/instant data URL settles on a microtask so late-attached handlers still fire load once', async () => {
  const calls = [];
  const img = createDocumentImageElement({
    loader(src) {
      calls.push(src);
      return { image: { id: 'cached', src }, width: 16, height: 12 };
    },
  });
  let lateOnload = 0;
  let listenerLoad = 0;
  img.addEventListener('load', () => { listenerLoad += 1; });
  img.src = 'data:image/png;base64,AAAA';
  assert.equal(img.complete, false, 'instant data URL still starts pending');
  assert.equal(listenerLoad, 0, 'load never fires synchronously from the src setter');
  img.onload = () => { lateOnload += 1; };
  assert.equal(listenerLoad, 0, 'microtask deferral covers handlers attached after the setter');
  await tick();
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 16);
  assert.equal(img.naturalHeight, 12);
  assert.equal(listenerLoad, 1);
  assert.equal(lateOnload, 1);
  assert.deepEqual(calls, ['data:image/png;base64,AAAA']);
});

test('M1290 element: reassigning src rejects the superseded decode() and resolves the new one', async () => {
  const requests = new Map();
  const img = createDocumentImageElement({
    loader(src) {
      const d = deferred();
      requests.set(src, d);
      return d.promise;
    },
  });
  img.src = 'first.png';
  const firstDecode = img.decode();
  img.src = 'second.png';
  const secondDecode = img.decode();
  await assert.rejects(
    firstDecode,
    (err) => Boolean(err) && err.name === 'EncodingError' && /superseded/.test(err.message),
  );
  let secondResolved = false;
  secondDecode.then(() => { secondResolved = true; });
  requests.get('second.png').resolve({ image: { id: 'second' }, width: 8, height: 8 });
  await tick();
  await secondDecode;
  assert.equal(secondResolved, true);
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 8);
});

test('M1290 element: document loader integration decodes data URLs, switches src and reports failures with complete true', async () => {
  const fetched = [];
  const fetchedDeferred = new Map();
  const loader = createDocumentImageLoader({
    env: {
      fetch(url) {
        fetched.push(url);
        const d = deferred();
        fetchedDeferred.set(url, d);
        return d.promise;
      },
    },
    platform: {
      async decodeImage(input) {
        const bytes = input instanceof Uint8Array ? input : null;
        if (!bytes || bytes.length === 0) throw new Error('no bytes');
        if (bytes[0] === 0x89) return { image: { id: 'png' }, width: 40, height: 30 };
        if (bytes[0] === 0x01) return { image: { id: 'rel' }, width: 12, height: 8 };
        throw new Error('unknown payload');
      },
    },
    baseUrl: BASE,
  });
  const img = loader.createImageElement();
  const events = [];
  img.addEventListener('load', () => events.push('load'));
  img.addEventListener('error', () => events.push('error'));

  // Inline data URL: decoded through platform.decodeImage, no fetch.
  img.src = 'data:image/png;base64,iVBORw0KGgo=';
  assert.equal(img.complete, false);
  await tick();
  assert.equal(fetched.length, 0);
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 40);
  assert.equal(img.naturalHeight, 30);
  assert.equal(img.decodedImage.src, 'data:image/png;base64,iVBORw0KGgo=');
  assert.deepEqual(events, ['load']);

  // Relative URL: resolved against baseUrl, fetched via env.fetch (mock, no network).
  img.src = 'hero.png';
  assert.equal(img.complete, false);
  assert.equal(img.naturalWidth, 0);
  await tick();
  const relUrl = 'https://games.test/game/hero.png';
  assert.deepEqual(fetched, [relUrl]);
  fetchedDeferred.get(relUrl).resolve({
    ok: true,
    status: 200,
    arrayBuffer: () => Promise.resolve(Uint8Array.from([0x01, 0x02, 0x03]).buffer),
  });
  await tick();
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 12);
  assert.equal(img.naturalHeight, 8);
  assert.equal(img.decodedImage.image.id, 'rel');
  assert.deepEqual(events, ['load', 'load']);

  // Stale fetch response from a superseded src must not overwrite the newer data URL load.
  img.src = 'slow.png';
  await tick();
  const slowUrl = 'https://games.test/game/slow.png';
  assert.ok(fetchedDeferred.has(slowUrl));
  img.src = 'data:image/png;base64,iVBORw0KGgo=';
  assert.equal(img.complete, false);
  await tick();
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 40);
  assert.deepEqual(events, ['load', 'load', 'load']);
  fetchedDeferred.get(slowUrl).resolve({
    ok: true,
    status: 200,
    arrayBuffer: () => Promise.resolve(Uint8Array.from([0x01, 0x02]).buffer),
  });
  await tick();
  assert.equal(img.naturalWidth, 40, 'stale fetched response ignored after src changed');
  assert.equal(img.decodedImage.image.id, 'png');
  assert.deepEqual(events, ['load', 'load', 'load']);

  // Failed fetch: error once, broken image stays complete with naturalWidth 0.
  img.src = 'broken.png';
  await tick();
  const brokenUrl = 'https://games.test/game/broken.png';
  fetchedDeferred.get(brokenUrl).resolve({
    ok: false,
    status: 404,
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
  });
  await tick();
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 0);
  assert.equal(img.decodedImage, null);
  assert.deepEqual(events, ['load', 'load', 'load', 'error']);
  assert.equal(loader.getStats().failed, 1);
  assert.equal(loader.getPending(), 0);
});

test('M1290 element: without an explicit loader it builds a document loader from the remaining options', async () => {
  const img = createDocumentImageElement({
    env: {
      fetch() { throw new Error('fetch must not run for inline data URLs'); },
    },
    platform: {
      async decodeImage() { return { image: { id: 'inline' }, width: 22, height: 11 }; },
    },
    baseUrl: BASE,
  });
  img.src = 'data:image/png;base64,AAAA';
  await tick();
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 22);
  assert.equal(img.naturalHeight, 11);
});

test('M1290 element: initial src option loads asynchronously and resolves complete true', async () => {
  let calls = 0;
  const img = createDocumentImageElement({
    src: 'initial.png',
    loader(src) {
      calls += 1;
      return Promise.resolve({ image: { src }, width: 9, height: 7 });
    },
  });
  assert.equal(img.src, 'initial.png');
  assert.equal(img.complete, false);
  await tick();
  assert.equal(calls, 1);
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 9);
  assert.equal(img.naturalHeight, 7);
});

test('M1290 element: Three.js setTexture2D complete guard passes after load and after a broken load', async () => {
  // Three.js WebGLTextures.setTexture2D skips upload when `image === null || image.complete === false`.
  const uploadAllowed = (image) => image !== null && image.complete !== false;
  let fail = false;
  const img = createDocumentImageElement({
    loader() {
      if (fail) return Promise.reject(new Error('broken'));
      return Promise.resolve({ image: { id: 'tex' }, width: 128, height: 64 });
    },
  });
  img.src = 'texture.png';
  assert.equal(uploadAllowed(img), false, 'pending texture must keep setTexture2D from uploading');
  await tick();
  assert.equal(uploadAllowed(img), true);
  assert.ok(img.naturalWidth > 0);

  // After a broken load the element is complete per spec (naturalWidth 0), so the
  // uploader is not left skipping forever on a stale incomplete flag.
  fail = true;
  img.src = 'broken-texture.png';
  assert.equal(uploadAllowed(img), false, 'new src resets complete to false');
  await tick();
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 0);
  assert.equal(uploadAllowed(img), true);
});

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  IMAGE_PAGE_BASE,
  createImageElementLike,
  createImageEncodingError,
  createImageResourceLoader,
  normalizeImageDescriptors,
} from '../../src/air-assembly/image-resources.mjs';

function tick() {
  return new Promise((resolve) => { setTimeout(resolve, 0); });
}

async function flushMicrotasks(count = 4) {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
}

test('M984 src setter never fires onload synchronously: src-then-onload pattern catches async success', async () => {
  const img = createImageElementLike({
    loadImage: (src) => ({ image: { src }, width: 320, height: 180 }),
  });
  let loads = 0;
  let errors = 0;
  img.src = 'sprites/hero.png';
  // Classic race pattern: handler attached AFTER the assignment must still fire.
  img.onload = (event) => {
    loads += 1;
    assert.equal(event.type, 'load');
    assert.equal(event.target, img);
    assert.equal(img.complete, true);
  };
  img.onerror = () => { errors += 1; };
  assert.equal(loads, 0, 'load must not fire synchronously inside src=');
  assert.equal(img.complete, false, 'pending while the (microtask-deferred) load runs');
  assert.equal(img.naturalWidth, 0);
  await flushMicrotasks();
  await tick();
  assert.equal(loads, 1);
  assert.equal(errors, 0);
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 320);
  assert.equal(img.naturalHeight, 180);
  assert.equal(img.src, 'sprites/hero.png');
  assert.equal(img.currentSrc, 'sprites/hero.png');
  assert.equal(img.decodedImage.width, 320);
  assert.equal(img.decodedImage.height, 180);
  assert.equal(img.decodedImage.src, 'sprites/hero.png');
});

test('M984 synchronous loader result still settles asynchronously (never inside the setter)', async () => {
  const img = createImageElementLike({
    loadImage: () => ({ width: 10, height: 20 }),
  });
  const seen = [];
  img.addEventListener('load', () => seen.push('listener'));
  img.src = 'sync.png';
  img.onload = () => seen.push('onload');
  assert.deepEqual(seen, []);
  await flushMicrotasks();
  assert.deepEqual(seen, ['listener', 'onload']);
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 10);
  assert.equal(img.naturalHeight, 20);
});

test('M984 decode() always returns a Promise, resolves after a microtask on a loaded image', async () => {
  const img = createImageElementLike({
    loadImage: () => ({ width: 8, height: 9 }),
  });
  img.src = 'cached.png';
  await img.decode();
  assert.equal(img.complete, true);

  let settled = false;
  let settledValue = 'unset';
  const promise = img.decode();
  assert.equal(typeof promise.then, 'function', 'decode() returns a thenable');
  assert.ok(promise instanceof Promise);
  promise.then((value) => { settled = true; settledValue = value; });
  assert.equal(settled, false, 'already-complete decode must settle in a microtask, not synchronously');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, true);
  assert.equal(settledValue, undefined);
});

test('M984 decode() started while pending resolves when the load succeeds', async () => {
  let resolveLoad = null;
  const img = createImageElementLike({
    loadImage: () => new Promise((resolve) => { resolveLoad = resolve; }),
  });
  img.src = 'slow.png';
  let loads = 0;
  img.onload = () => { loads += 1; };
  const promise = img.decode();
  assert.ok(promise instanceof Promise);
  await flushMicrotasks();
  assert.equal(typeof resolveLoad, 'function');
  resolveLoad({ width: 33, height: 44 });
  const value = await promise;
  assert.equal(value, undefined);
  assert.equal(loads, 1);
  assert.equal(img.naturalWidth, 33);
  assert.equal(img.naturalHeight, 44);
});

test('M984 broken image: decode() rejects with EncodingError, error fires (never onload), complete=true, natural=0', async () => {
  const boom = new Error('network 404');
  const img = createImageElementLike({
    loadImage: () => Promise.reject(boom),
  });
  let loads = 0;
  let errors = 0;
  let errorEvent = null;
  img.src = 'missing.png';
  img.onload = () => { loads += 1; };
  img.onerror = (event) => { errors += 1; errorEvent = event; };
  assert.equal(loads, 0);
  assert.equal(errors, 0);
  const promise = img.decode();
  assert.ok(promise instanceof Promise);
  await assert.rejects(promise, (err) => {
    assert.equal(err.name, 'EncodingError');
    assert.ok(err instanceof Error);
    return true;
  });
  assert.equal(loads, 0, 'broken load must never fire onload');
  assert.equal(errors, 1);
  assert.equal(errorEvent.type, 'error');
  assert.equal(errorEvent.target, img);
  assert.equal(errorEvent.error.name, 'EncodingError');
  assert.equal(img.complete, true, 'broken-settled image is complete per spec');
  assert.equal(img.naturalWidth, 0);
  assert.equal(img.naturalHeight, 0);
  assert.equal(img.decodedImage, null);

  // Repeated decode() after failure settles (rejects) instead of hanging or throwing.
  await assert.rejects(img.decode(), /network 404|image load failed/);
});

test('M984 decode() on empty src rejects asynchronously with EncodingError (never sync throw)', async () => {
  const img = createImageElementLike({ loadImage: () => ({ width: 1, height: 1 }) });
  assert.equal(img.src, '');
  assert.equal(img.complete, true);
  let promise;
  assert.doesNotThrow(() => { promise = img.decode(); });
  assert.ok(promise instanceof Promise);
  await assert.rejects(promise, (err) => err.name === 'EncodingError');
});

test('M984 loader sync throw and invalid result both settle as error, never sync inside setter', async () => {
  const throwing = createImageElementLike({
    loadImage: () => { throw new Error('decode exploded'); },
  });
  let loads = 0;
  let errors = 0;
  throwing.src = 'bad.png';
  throwing.onload = () => { loads += 1; };
  throwing.onerror = () => { errors += 1; };
  assert.equal(errors, 0, 'sync loader throw must not fire error inside src=');
  await assert.rejects(throwing.decode(), /decode exploded/);
  assert.equal(loads, 0);
  assert.equal(errors, 1);
  assert.equal(throwing.complete, true);
  assert.equal(throwing.naturalWidth, 0);

  const invalid = createImageElementLike({
    loadImage: () => ({ image: {} }),
  });
  let invalidErrors = 0;
  invalid.src = 'nodims.png';
  invalid.onerror = () => { invalidErrors += 1; };
  await assert.rejects(invalid.decode(), (err) => err.name === 'EncodingError');
  assert.equal(invalidErrors, 1);
  assert.equal(invalid.complete, true);
  assert.equal(invalid.naturalWidth, 0);
});

test('M984 rapid src switch A->B ignores late A completion: only B fires, exactly once', async () => {
  const resolvers = new Map();
  const img = createImageElementLike({
    loadImage: (src) => new Promise((resolve) => { resolvers.set(src, resolve); }),
  });
  const events = [];
  img.addEventListener('load', (event) => events.push(`load:${event.target.src}`));
  img.addEventListener('error', () => events.push('error'));

  img.src = 'a.png';
  await flushMicrotasks();
  // A's loader is in flight; switching src supersedes it before it settles.
  assert.equal(typeof resolvers.get('a.png'), 'function');
  img.src = 'b.png';
  assert.equal(img.src, 'b.png');
  assert.equal(img.complete, false);
  await flushMicrotasks();
  assert.equal(typeof resolvers.get('b.png'), 'function', 'B loader started after the switch');

  // Late A completion (superseded generation) must be ignored entirely.
  resolvers.get('a.png')({ width: 111, height: 111 });
  await flushMicrotasks();
  await tick();
  assert.deepEqual(events, []);
  assert.equal(img.complete, false, 'still waiting on B');
  assert.equal(img.naturalWidth, 0);

  resolvers.get('b.png')({ width: 64, height: 32 });
  await img.decode();
  assert.deepEqual(events, ['load:b.png']);
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 64);
  assert.equal(img.naturalHeight, 32);
});

test('M984 superseded decode() waiter rejects instead of resolving from the stale load', async () => {
  const resolvers = new Map();
  const img = createImageElementLike({
    loadImage: (src) => new Promise((resolve) => { resolvers.set(src, resolve); }),
  });
  img.src = 'first.png';
  const firstDecode = img.decode();
  img.src = 'second.png';
  await assert.rejects(firstDecode, (err) => err.name === 'EncodingError');
  await flushMicrotasks();
  resolvers.get('second.png')({ width: 5, height: 6 });
  await img.decode();
  assert.equal(img.naturalWidth, 5);
  assert.equal(img.naturalHeight, 6);
});

test('M984 complete/naturalWidth transitions: pending -> loaded, and same-src re-set is a no-op', async () => {
  let calls = 0;
  let resolveLoad = null;
  const img = createImageElementLike({
    loadImage: () => {
      calls += 1;
      return new Promise((resolve) => { resolveLoad = resolve; });
    },
  });
  assert.equal(img.complete, true, 'empty image is complete');
  assert.equal(img.naturalWidth, 0);
  img.src = 'anim.png';
  assert.equal(img.complete, false);
  assert.equal(img.naturalWidth, 0);
  assert.equal(img.naturalHeight, 0);
  await flushMicrotasks();
  assert.equal(calls, 1);
  resolveLoad({ width: 200, height: 100 });
  await img.decode();
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 200);
  assert.equal(img.naturalHeight, 100);

  img.src = 'anim.png';
  await flushMicrotasks();
  await tick();
  assert.equal(calls, 1, 'same src while loaded must not reload');
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 200);
});

test('M984 failed src retries on re-assignment; empty src resets without events', async () => {
  let attempts = 0;
  const img = createImageElementLike({
    loadImage: () => {
      attempts += 1;
      return attempts === 1
        ? Promise.reject(new Error('temporary'))
        : Promise.resolve({ width: 12, height: 13 });
    },
  });
  const events = [];
  img.addEventListener('load', () => events.push('load'));
  img.addEventListener('error', () => events.push('error'));
  img.src = 'flaky.png';
  await assert.rejects(img.decode(), /temporary/);
  assert.equal(img.complete, true);
  assert.deepEqual(events, ['error']);

  img.src = 'flaky.png';
  assert.equal(img.complete, false, 'retry returns to pending');
  await img.decode();
  assert.equal(attempts, 2);
  assert.deepEqual(events, ['error', 'load']);
  assert.equal(img.naturalWidth, 12);

  img.src = '';
  assert.equal(img.src, '');
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 0);
  assert.equal(img.naturalHeight, 0);
  assert.equal(img.decodedImage, null);
  await flushMicrotasks();
  assert.deepEqual(events, ['error', 'load'], 'empty reset fires no events');
});

test('M984 hostile inputs propagate or settle as typed EncodingError without fallback', async () => {
  const getterBoom = new Error('hostile getter');
  const hostileLoader = {
    get loadImage() { throw getterBoom; },
  };
  assert.throws(() => createImageElementLike(hostileLoader), (err) => err === getterBoom);

  assert.doesNotThrow(() => createImageElementLike(null));
  assert.doesNotThrow(() => createImageElementLike(undefined));
  assert.doesNotThrow(() => createImageElementLike(42));
  assert.doesNotThrow(() => createImageElementLike(Symbol('loader')));

  const bare = createImageElementLike();
  assert.doesNotThrow(() => { bare.src = Symbol('src'); });
  assert.equal(bare.src, 'Symbol(src)');
  await assert.rejects(bare.decode(), (err) => err.name === 'EncodingError' && err.code === 'AIR_ASSEMBLY_IMAGE_DECODE_FAILED');

  const toStringBoom = new Error('hostile toString');
  const proxySrc = {
    toString() { throw toStringBoom; },
    valueOf() { throw new Error('hostile valueOf'); },
  };
  assert.throws(() => { bare.src = proxySrc; }, (err) => err === toStringBoom);

  const freshEmpty = createImageElementLike();
  await assert.rejects(freshEmpty.decode(), (err) => err.name === 'EncodingError');

  const nanDims = createImageElementLike({
    loadImage: () => ({ width: NaN, height: Infinity }),
  });
  nanDims.src = 'nan.png';
  await assert.rejects(nanDims.decode(), (err) => err.name === 'EncodingError');
  assert.equal(nanDims.complete, true);
  assert.equal(nanDims.naturalWidth, 0);

  const noLoader = createImageElementLike({});
  let noLoaderErrors = 0;
  noLoader.src = 'nowhere.png';
  noLoader.onerror = () => { noLoaderErrors += 1; };
  await assert.rejects(noLoader.decode(), (err) => err.name === 'EncodingError');
  assert.equal(noLoaderErrors, 1);
});

test('M984 consumer handler errors propagate to decode() rejection', async () => {
  const listenerBoom = new Error('listener bug');
  const img = createImageElementLike({ loadImage: () => ({ width: 3, height: 4 }) });
  img.src = 'throwy.png';
  img.onload = () => { throw new Error('consumer bug'); };
  img.addEventListener('load', () => { throw listenerBoom; });
  await assert.rejects(img.decode(), (err) => err === listenerBoom);
});

test('M984 EncodingError factory shape is DOMException-like', () => {
  const err = createImageEncodingError('broken pixels', new Error('cause'));
  assert.ok(err instanceof Error);
  assert.equal(err.name, 'EncodingError');
  assert.equal(err.message, 'broken pixels');
  assert.equal(err.code, 'AIR_ASSEMBLY_IMAGE_DECODE_FAILED');
  assert.ok(err.cause instanceof Error);
});

test('M984 createImageResourceLoader.createImageElement routes through the assembly decoder', async () => {
  const descriptors = normalizeImageDescriptors(['hero.png']);
  const loader = createImageResourceLoader({
    descriptors,
    platform: {
      decodeImage: async (input) => ({ image: { input }, width: 48, height: 24 }),
    },
    texturePipeline: { createImageTexture: () => {} },
  });
  assert.equal(typeof loader.createImageElement, 'function');
  const img = loader.createImageElement();
  let loads = 0;
  img.src = 'hero.png';
  img.onload = () => { loads += 1; };
  assert.equal(loads, 0, 'still async through the assembly decoder');
  await img.decode();
  assert.equal(loads, 1);
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 48);
  assert.equal(img.naturalHeight, 24);

  const emptyLoader = createImageResourceLoader({ descriptors: [] });
  assert.equal(emptyLoader.active, false);
  assert.equal(typeof emptyLoader.createImageElement, 'function');
  const unbacked = emptyLoader.createImageElement();
  unbacked.src = 'anything.png';
  await assert.rejects(unbacked.decode(), (err) => err.name === 'EncodingError');
});

test('M984 loader.createImageElement honours explicit decodeImage/loader over the assembly decoder', async () => {
  let assemblyCalls = 0;
  const activeLoader = createImageResourceLoader({
    descriptors: normalizeImageDescriptors(['hero.png']),
    platform: {
      decodeImage: async () => {
        assemblyCalls += 1;
        return { image: {}, width: 48, height: 24 };
      },
    },
    texturePipeline: { createImageTexture: () => {} },
  });

  // Explicit decodeImage wins (review r1 P2-1: was silently ignored).
  let decodeImageCalls = 0;
  const byDecodeImage = activeLoader.createImageElement({
    decodeImage: async () => {
      decodeImageCalls += 1;
      return { image: {}, width: 7, height: 7 };
    },
  });
  byDecodeImage.src = 'hero.png';
  await byDecodeImage.decode();
  assert.equal(decodeImageCalls, 1);
  assert.equal(assemblyCalls, 0);
  assert.equal(byDecodeImage.naturalWidth, 7);

  // Explicit loader ({ decodeImage } / { load } shapes and bare function) wins.
  let loaderCalls = 0;
  const byLoaderObject = activeLoader.createImageElement({
    loader: {
      decodeImage: async () => {
        loaderCalls += 1;
        return { image: {}, width: 9, height: 9 };
      },
    },
  });
  byLoaderObject.src = 'hero.png';
  await byLoaderObject.decode();
  assert.equal(loaderCalls, 1);
  assert.equal(assemblyCalls, 0);
  assert.equal(byLoaderObject.naturalWidth, 9);

  const byLoaderLoad = activeLoader.createImageElement({
    loader: { load: async () => ({ image: {}, width: 11, height: 11 }) },
  });
  byLoaderLoad.src = 'hero.png';
  await byLoaderLoad.decode();
  assert.equal(byLoaderLoad.naturalWidth, 11);

  const byLoaderFunction = activeLoader.createImageElement({
    loader: async () => ({ image: {}, width: 13, height: 13 }),
  });
  byLoaderFunction.src = 'hero.png';
  await byLoaderFunction.decode();
  assert.equal(byLoaderFunction.naturalWidth, 13);

  // Explicit loadImage still wins over the assembly decoder.
  const byLoadImage = activeLoader.createImageElement({
    loadImage: async () => ({ image: {}, width: 15, height: 15 }),
  });
  byLoadImage.src = 'hero.png';
  await byLoadImage.decode();
  assert.equal(byLoadImage.naturalWidth, 15);
  assert.equal(assemblyCalls, 0);

  // No explicit loader: the assembly decoder still serves the element.
  const routed = activeLoader.createImageElement();
  routed.src = 'hero.png';
  await routed.decode();
  assert.equal(assemblyCalls, 1);
  assert.equal(routed.naturalWidth, 48);

  // Empty facade: an explicit decodeImage/loader is honoured instead of
  // silently failing through the unavailable assembly decoder.
  const emptyLoader = createImageResourceLoader({ descriptors: [] });
  let emptyDecodeCalls = 0;
  const emptyByDecode = emptyLoader.createImageElement({
    decodeImage: async () => {
      emptyDecodeCalls += 1;
      return { image: {}, width: 21, height: 21 };
    },
  });
  emptyByDecode.src = 'anything.png';
  await emptyByDecode.decode();
  assert.equal(emptyDecodeCalls, 1);
  assert.equal(emptyByDecode.naturalWidth, 21);

  const emptyByLoader = emptyLoader.createImageElement({
    loader: async () => ({ image: {}, width: 23, height: 23 }),
  });
  emptyByLoader.src = 'anything.png';
  await emptyByLoader.decode();
  assert.equal(emptyByLoader.naturalWidth, 23);
});

test('M984 loader facade keeps its established shape (new createImageElement is additive)', async () => {
  const loader = createImageResourceLoader({
    descriptors: normalizeImageDescriptors(['a.png']),
    platform: { decodeImage: async () => ({ image: {}, width: 2, height: 2 }) },
    texturePipeline: { createImageTexture: () => {} },
  });
  assert.equal(loader.active, true);
  assert.equal(loader.count, 1);
  const result = await loader.load();
  assert.equal(result.ok, true);
  assert.deepEqual(loader.getStats(), { requested: 1, loaded: 1, pages: [IMAGE_PAGE_BASE] });
  assert.deepEqual(Object.keys(loader).sort(), [
    'active',
    'count',
    'createImageElement',
    'descriptors',
    'dispose',
    'getEntries',
    'getStats',
    'load',
    'resourceMap',
  ]);
});

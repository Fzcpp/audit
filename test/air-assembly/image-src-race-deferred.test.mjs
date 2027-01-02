import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createImageElementLike,
  createImageResourceLoader,
  normalizeImageDescriptors,
} from '../../src/air-assembly/image-resources.mjs';

// M1050: rapid `<img>` src changes (card-icon / avatar / preview swaps on
// state change or list scroll) must never let a superseded request's late
// fetch/decode completion overwrite the current image, fire a misleading
// load/error for the stale src, or leak the pending slot (which would keep
// the boot media gate held until its 5000ms timeout). All loads below are
// controllable deferred promises resolved out of order — no network, no
// Chrome. The M984 contracts (decode() always a Promise, superseded waiters
// reject with EncodingError, completion never synchronous from the setter)
// are preserved and re-asserted here under race interleavings.

function tick() {
  return new Promise((resolve) => { setTimeout(resolve, 0); });
}

async function flushMicrotasks(count = 6) {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
}

/** Loader whose per-src completions are deferreds the test settles by hand. */
function deferredLoader() {
  const calls = [];
  const pendingBySrc = new Map();
  const loadImage = (src) => {
    calls.push(src);
    return new Promise((resolve, reject) => {
      pendingBySrc.set(src, { resolve, reject });
    });
  };
  return { calls, pendingBySrc, loadImage };
}

function recordEvents(img, events) {
  img.addEventListener('load', (event) => events.push(`load:${event.target.src}`));
  img.addEventListener('error', () => events.push('error'));
}

test('M1050 B resolves before late A: final image is B, exactly one load, no stale error', async () => {
  const { calls, pendingBySrc, loadImage } = deferredLoader();
  const img = createImageElementLike({ loadImage });
  const events = [];
  recordEvents(img, events);

  img.src = 'a.png';
  await flushMicrotasks();
  img.src = 'b.png';
  await flushMicrotasks();
  assert.deepEqual(calls, ['a.png', 'b.png']);
  assert.equal(img.complete, false, 'pending on B');

  // B (current src) settles first.
  pendingBySrc.get('b.png').resolve({ width: 64, height: 32 });
  await img.decode();
  assert.deepEqual(events, ['load:b.png']);
  assert.equal(img.naturalWidth, 64);
  assert.equal(img.naturalHeight, 32);
  assert.equal(img.decodedImage.src, 'b.png');

  // Stale A completes LAST: must not overwrite texture dims or refire load.
  pendingBySrc.get('a.png').resolve({ width: 111, height: 222 });
  await flushMicrotasks();
  await tick();
  assert.deepEqual(events, ['load:b.png'], 'late A completion fires nothing');
  assert.equal(img.src, 'b.png');
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 64, 'stale A dims must not overwrite B');
  assert.equal(img.naturalHeight, 32);
  assert.equal(img.decodedImage.width, 64);
  assert.equal(img.decodedImage.src, 'b.png');
});

test('M1050 stale A rejection after B loaded fires no error and keeps B complete', async () => {
  const { pendingBySrc, loadImage } = deferredLoader();
  const img = createImageElementLike({ loadImage });
  const events = [];
  recordEvents(img, events);

  img.src = 'a.png';
  await flushMicrotasks();
  img.src = 'b.png';
  await flushMicrotasks();
  pendingBySrc.get('b.png').resolve({ width: 40, height: 41 });
  await img.decode();

  // The superseded request aborting/failing late must stay silent: firing
  // `error` here would flip a healthy B image to broken for consumers.
  pendingBySrc.get('a.png').reject(new Error('stale A aborted'));
  await flushMicrotasks();
  await tick();
  assert.deepEqual(events, ['load:b.png']);
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 40);
  assert.equal(img.naturalHeight, 41);
  await img.decode();
  assert.equal(img.naturalWidth, 40, 'current B decode still resolves');
});

test('M1050 src cleared mid-flight: late completion dropped, empty state, pending slot freed for next load', async () => {
  const { pendingBySrc, loadImage } = deferredLoader();
  const img = createImageElementLike({ loadImage });
  const events = [];
  recordEvents(img, events);

  img.src = 'a.png';
  const waiter = img.decode();
  // Attach the rejection expectation before clearing so the superseded
  // waiter rejection is observed (M984 contract).
  const waiterRejection = assert.rejects(waiter, (err) => err.name === 'EncodingError');
  await flushMicrotasks();
  assert.equal(img.complete, false, 'A in flight');

  img.src = '';
  await waiterRejection;
  assert.equal(img.src, '');
  assert.equal(img.complete, true, 'cleared image is empty-complete, not stuck pending');
  assert.equal(img.naturalWidth, 0);
  assert.equal(img.decodedImage, null);

  // Late A resolution must not resurrect bytes or fire load.
  pendingBySrc.get('a.png').resolve({ width: 90, height: 91 });
  await flushMicrotasks();
  await tick();
  assert.deepEqual(events, [], 'no load/error for the cleared src');
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 0);
  await assert.rejects(img.decode(), (err) => err.name === 'EncodingError');

  // Pending accounting: the superseded request decremented exactly once —
  // a fresh load completes normally instead of hanging behind a leaked
  // pending slot (media-gate-stuck symptom).
  img.src = 'c.png';
  assert.equal(img.complete, false);
  await flushMicrotasks();
  pendingBySrc.get('c.png').resolve({ width: 7, height: 8 });
  await img.decode();
  assert.deepEqual(events, ['load:c.png']);
  assert.equal(img.naturalWidth, 7);
  assert.equal(img.naturalHeight, 8);
});

test('M1050 src cleared mid-flight then stale rejection arrives: no spurious error', async () => {
  const { pendingBySrc, loadImage } = deferredLoader();
  const img = createImageElementLike({ loadImage });
  const events = [];
  recordEvents(img, events);

  img.src = 'a.png';
  await flushMicrotasks();
  img.src = '';
  pendingBySrc.get('a.png').reject(new Error('aborted after clear'));
  await flushMicrotasks();
  await tick();
  assert.deepEqual(events, [], 'superseded rejection after clear must be silent');
  assert.equal(img.src, '');
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 0);
});

test('M1050 clear-then-reassign B quickly: stale A rejection stays silent, B loads', async () => {
  const { pendingBySrc, loadImage } = deferredLoader();
  const img = createImageElementLike({ loadImage });
  const events = [];
  recordEvents(img, events);

  img.src = 'a.png';
  await flushMicrotasks();
  img.src = '';
  img.src = 'b.png';
  await flushMicrotasks();
  pendingBySrc.get('a.png').reject(new Error('stale abort'));
  await flushMicrotasks();
  await tick();
  assert.deepEqual(events, []);
  assert.equal(img.complete, false, 'still pending on B, not broken by stale reject');

  pendingBySrc.get('b.png').resolve({ width: 21, height: 22 });
  await img.decode();
  assert.deepEqual(events, ['load:b.png']);
  assert.equal(img.naturalWidth, 21);
});

test('M1050 triple rapid switch A->B->C resolved in reverse order: only C lands', async () => {
  const { calls, pendingBySrc, loadImage } = deferredLoader();
  const img = createImageElementLike({ loadImage });
  const events = [];
  recordEvents(img, events);

  img.src = 'a.png';
  await flushMicrotasks();
  img.src = 'b.png';
  await flushMicrotasks();
  img.src = 'c.png';
  await flushMicrotasks();
  assert.deepEqual(calls, ['a.png', 'b.png', 'c.png']);

  pendingBySrc.get('c.png').resolve({ width: 300, height: 301 });
  await img.decode();
  assert.deepEqual(events, ['load:c.png']);

  pendingBySrc.get('b.png').resolve({ width: 200, height: 201 });
  pendingBySrc.get('a.png').reject(new Error('stale A failure'));
  await flushMicrotasks();
  await tick();
  assert.deepEqual(events, ['load:c.png'], 'stale completions fire nothing, in any order');
  assert.equal(img.src, 'c.png');
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 300);
  assert.equal(img.naturalHeight, 301);
  assert.equal(img.decodedImage.src, 'c.png');
});

test('M1050 superseded decode() waiter rejects once; new decode() tracks the current src', async () => {
  const { pendingBySrc, loadImage } = deferredLoader();
  const img = createImageElementLike({ loadImage });

  img.src = 'a.png';
  const waiterA = img.decode();
  let waiterASettles = 0;
  waiterA.then(
    () => { waiterASettles += 1; },
    () => { waiterASettles += 1; },
  );
  const waiterARejection = assert.rejects(waiterA, (err) => err.name === 'EncodingError');
  await flushMicrotasks();

  img.src = 'b.png';
  await waiterARejection;
  await flushMicrotasks();
  assert.equal(waiterASettles, 1, 'superseded waiter settles exactly once');

  const waiterB = img.decode();
  await flushMicrotasks();
  pendingBySrc.get('b.png').resolve({ width: 55, height: 56 });
  assert.equal(await waiterB, undefined);
  assert.equal(img.naturalWidth, 55);

  // Late stale A settle must not re-settle or disturb anything.
  pendingBySrc.get('a.png').resolve({ width: 99, height: 99 });
  await flushMicrotasks();
  await tick();
  assert.equal(waiterASettles, 1);
  assert.equal(img.naturalWidth, 55);
});

test('M1050 reassigning src inside the load handler: A waiter resolves (not rejected as superseded)', async () => {
  const { pendingBySrc, loadImage } = deferredLoader();
  const img = createImageElementLike({ loadImage });
  const events = [];
  recordEvents(img, events);
  // Consumer pattern: on A's load, immediately swap to B (list recycling).
  img.addEventListener('load', (event) => {
    if (event.target.src === 'a.png') img.src = 'b.png';
  });

  img.src = 'a.png';
  let waiterState = 'pending';
  const waiter = img.decode();
  waiter.then(
    () => { waiterState = 'resolved'; },
    () => { waiterState = 'rejected'; },
  );
  await flushMicrotasks();
  pendingBySrc.get('a.png').resolve({ width: 10, height: 11 });
  await flushMicrotasks();
  await tick();
  assert.equal(img.src, 'b.png');
  assert.equal(img.complete, false, 'B load started by the handler must be pending, not clobbered by A settlement');
  // A's decode() waiter must RESOLVE from A's own successful load: the
  // handler's src swap starts a new generation and must not retroactively
  // reject this loaded image's waiter as "superseded" — rejecting it would
  // break `await img.decode()` in the canonical onload-swap pattern.
  // (Settle order vs handler dispatch is unobservable either way — promise
  // reactions are microtask-deferred — so this asserts the outcome, not
  // the ordering; the base code already honored it via the
  // `status === 'pending'` supersede guard.)
  assert.equal(waiterState, 'resolved');

  await flushMicrotasks();
  pendingBySrc.get('b.png').resolve({ width: 20, height: 21 });
  await img.decode();
  assert.deepEqual(events, ['load:a.png', 'load:b.png']);
  assert.equal(img.naturalWidth, 20);
  assert.equal(img.naturalHeight, 21);
});

test('M1050 reassigning src inside the error handler: stale settle must not reject the new decode()', async () => {
  const { pendingBySrc, loadImage } = deferredLoader();
  const img = createImageElementLike({ loadImage });
  const events = [];
  recordEvents(img, events);
  img.addEventListener('error', (event) => {
    if (event.target.src === 'a.png') img.src = 'b.png';
  });

  img.src = 'a.png';
  await flushMicrotasks();
  pendingBySrc.get('a.png').reject(new Error('A 404'));
  await flushMicrotasks();
  await tick();
  assert.equal(img.src, 'b.png');
  assert.equal(img.complete, false, 'B pending after handler swap');

  await flushMicrotasks();
  pendingBySrc.get('b.png').resolve({ width: 31, height: 32 });
  // The new generation's decode() must resolve from B, not reject with A's error.
  await img.decode();
  assert.deepEqual(events, ['error', 'load:b.png']);
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 31);
  assert.equal(img.naturalHeight, 32);
});

test('M1284 src reassigned during decode validation gap: stale load never commits over new src', async () => {
  const { pendingBySrc, loadImage } = deferredLoader();
  const img = createImageElementLike({ loadImage });
  const events = [];
  recordEvents(img, events);

  img.src = 'a.png';
  const waiterA = img.decode();
  await flushMicrotasks();
  const stalePayload = {
    image: { id: 'a-image' },
    height: 20,
    get width() {
      if (img.src === 'a.png') img.src = 'b.png';
      return 50;
    },
  };
  pendingBySrc.get('a.png').resolve(stalePayload);
  await flushMicrotasks(8);

  assert.equal(img.src, 'b.png');
  assert.equal(img.naturalWidth, 0, 'stale A must not commit naturalWidth after src changed to B');
  assert.equal(img.naturalHeight, 0, 'stale A must not commit naturalHeight after src changed to B');
  assert.equal(img.decodedImage, null, 'stale A must not commit decodedImage after src changed to B');
  assert.deepEqual(events, [], 'stale A must not fire a load event carrying B src');
  await assert.rejects(waiterA, (err) => err.name === 'EncodingError');

  pendingBySrc.get('b.png').resolve({ image: { id: 'b-image' }, width: 12, height: 13 });
  await img.decode();
  assert.equal(img.naturalWidth, 12);
  assert.equal(img.naturalHeight, 13);
  assert.deepEqual(events, ['load:b.png']);
});

test('M1050 same-src re-set while pending is a no-op (loader called once, waiter survives)', async () => {
  const { calls, pendingBySrc, loadImage } = deferredLoader();
  const img = createImageElementLike({ loadImage });
  const events = [];
  recordEvents(img, events);

  img.src = 'a.png';
  const waiter = img.decode();
  await flushMicrotasks();
  img.src = 'a.png';
  img.src = 'a.png';
  await flushMicrotasks();
  assert.deepEqual(calls, ['a.png'], 'duplicate pending src must not restart the load');

  pendingBySrc.get('a.png').resolve({ width: 44, height: 45 });
  assert.equal(await waiter, undefined, 'original waiter still resolves');
  assert.deepEqual(events, ['load:a.png']);
});

test('M1050 assembly-loader element: rapid A->B with deferred decode keeps B dims/texture source', async () => {
  const pendingBySrc = new Map();
  const loader = createImageResourceLoader({
    descriptors: normalizeImageDescriptors(['a.png', 'b.png']),
    platform: {
      decodeImage: (input) => new Promise((resolve) => {
        pendingBySrc.set(input, resolve);
      }),
    },
    texturePipeline: { createImageTexture: () => {} },
  });
  const img = loader.createImageElement();
  const events = [];
  recordEvents(img, events);

  img.src = 'a.png';
  await flushMicrotasks();
  img.src = 'b.png';
  await flushMicrotasks();
  assert.equal(typeof pendingBySrc.get('a.png'), 'function');
  assert.equal(typeof pendingBySrc.get('b.png'), 'function');

  pendingBySrc.get('b.png')({ image: { tag: 'B' }, width: 66, height: 67 });
  await img.decode();
  assert.deepEqual(events, ['load:b.png']);
  assert.equal(img.naturalWidth, 66);
  assert.equal(img.decodedImage.image.tag, 'B');

  pendingBySrc.get('a.png')({ image: { tag: 'A' }, width: 111, height: 112 });
  await flushMicrotasks();
  await tick();
  assert.deepEqual(events, ['load:b.png'], 'stale assembly decode fires nothing');
  assert.equal(img.naturalWidth, 66, 'stale A dims must not overwrite B');
  assert.equal(img.decodedImage.image.tag, 'B');
  assert.equal(img.complete, true);
});

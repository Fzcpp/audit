import test from 'node:test';
import assert from 'node:assert/strict';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';

function tick() {
  return new Promise((resolve) => { setTimeout(resolve, 0); });
}

test('M559 img.src with a synchronous loader completes, sets natural size, fires load, marks dirty and caches', () => {
  const d = createVirtualDocument();
  const calls = [];
  d.setImageLoader({
    load(src, img) {
      calls.push({ src, isImg: img && img._tagLower });
      return { image: { src }, width: 320, height: 180 };
    },
  });
  d.body.appendChild(d.createElement('div'));
  d.flushDirtyBatch();

  const img = d.createElement('img');
  d.body.appendChild(img);
  const events = [];
  img.addEventListener('load', function onLoad(e) {
    events.push({ type: e.type, self: this === img, target: e.target === img, completeAtEvent: img.complete });
  });

  img.src = 'sprites/portrait.png?x=1';
  assert.deepEqual(calls, [{ src: 'sprites/portrait.png?x=1', isImg: 'img' }]);
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 320);
  assert.equal(img.naturalHeight, 180);
  assert.deepEqual(events, [{ type: 'load', self: true, target: true, completeAtEvent: true }]);

  const batch = d.flushDirtyBatch();
  const rec = batch.find((r) => r.node === img);
  assert.ok(rec && (rec.mask & DIRTY.ATTR) !== 0, 'load completion marks the img dirty');

  const decoded = d.getDecodedImage('sprites/portrait.png?x=1');
  assert.ok(decoded, 'decoded image published to the document cache');
  assert.equal(decoded.width, 320);
  assert.equal(decoded.height, 180);
  assert.equal(decoded.image.src, 'sprites/portrait.png?x=1');
  assert.equal(decoded.src, 'sprites/portrait.png?x=1');
  assert.equal(d.getDecodedImageFor(img), decoded);
  assert.equal(d.getDecodedImage('never-loaded.png'), null);
});

test('M559 async loader: img stays incomplete until resolve, then completes and fires load once', async () => {
  const d = createVirtualDocument();
  let resolveLoad = null;
  d.setImageLoader({
    load() {
      return new Promise((resolve) => { resolveLoad = resolve; });
    },
  });
  const img = d.createElement('img');
  d.body.appendChild(img);
  let loadCount = 0;
  let errorCount = 0;
  img.onload = () => { loadCount += 1; };
  img.onerror = () => { errorCount += 1; };

  img.src = 'async.png';
  assert.equal(img.complete, false);
  assert.equal(loadCount, 0);

  resolveLoad({ width: 64, height: 32 });
  await tick();
  await tick();
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 64);
  assert.equal(img.naturalHeight, 32);
  assert.equal(loadCount, 1);
  assert.equal(errorCount, 0);
  // No image handle in the result: the result object itself is the handle.
  assert.equal(d.getDecodedImageFor(img).image.width, 64);
});

test('M559 loader rejection fires error with the underlying error, keeps natural size 0 and does not cache', async () => {
  const d = createVirtualDocument();
  const boom = new Error('network 404');
  d.setImageLoader({ load: () => Promise.reject(boom) });
  const img = d.createElement('img');
  d.body.appendChild(img);
  const seen = [];
  img.addEventListener('error', function onError(e) {
    seen.push({ self: this === img, hasError: e.error === boom, complete: img.complete });
  });

  img.src = 'missing.png';
  assert.equal(img.complete, false);
  await tick();
  await tick();
  // WHATWG HTML img `complete`: a broken image after a fetch error is
  // complete === true with naturalWidth === 0 (M1290); false only while
  // loading or with no src. Three.js skips upload while complete === false.
  assert.deepEqual(seen, [{ self: true, hasError: true, complete: true }]);
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 0);
  assert.equal(img.naturalHeight, 0);
  assert.equal(d.getDecodedImage('missing.png'), null);
});

test('M559 synchronous loader throw fires error synchronously', () => {
  const d = createVirtualDocument();
  const boom = new Error('decode exploded');
  d.setImageLoader({ load() { throw boom; } });
  const img = d.createElement('img');
  d.body.appendChild(img);
  let caught = null;
  img.onerror = (e) => { caught = e.error; };
  img.src = 'bad.png';
  assert.equal(caught, boom);
  // Broken image (sync throw): complete === true, naturalWidth === 0 per HTML spec (M1290).
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 0);
});

test('M559 loader returning an invalid result (no dimensions) fires error', () => {
  const d = createVirtualDocument();
  d.setImageLoader({ load: () => ({ image: {} }) });
  const img = d.createElement('img');
  d.body.appendChild(img);
  let errorSeen = false;
  let loadSeen = false;
  img.onerror = () => { errorSeen = true; };
  img.onload = () => { loadSeen = true; };
  img.src = 'nodims.png';
  assert.equal(errorSeen, true);
  assert.equal(loadSeen, false);
  // Broken image (invalid loader result): complete === true per HTML spec (M1290).
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 0);
});

test('M559 without a loader img stays incomplete with zero natural size and no events (legacy behavior)', () => {
  const d = createVirtualDocument();
  const img = d.createElement('img');
  d.body.appendChild(img);
  let events = 0;
  img.onload = () => { events += 1; };
  img.onerror = () => { events += 1; };
  img.src = 'no-loader.png';
  assert.equal(img.complete, false);
  assert.equal(img.naturalWidth, 0);
  assert.equal(events, 0);
  assert.equal(d.getDecodedImageFor(img), null);
});

test('M559 setImageLoader(null) disables loading; setting a loader afterwards does not retro-load', () => {
  const d = createVirtualDocument();
  let calls = 0;
  d.setImageLoader({ load() { calls += 1; return { width: 10, height: 10 }; } });
  d.setImageLoader(null);
  const img = d.createElement('img');
  d.body.appendChild(img);
  img.src = 'disabled.png';
  assert.equal(calls, 0);
  assert.equal(img.complete, false);

  d.setImageLoader({ load() { calls += 1; return { width: 10, height: 10 }; } });
  assert.equal(img.complete, false, 'no retroactive load on loader injection');
  img.src = 'enabled.png';
  assert.equal(calls, 1);
  assert.equal(img.complete, true);
});

test('M559 second img with the same src hits the document cache without re-invoking the loader', () => {
  const d = createVirtualDocument();
  let calls = 0;
  d.setImageLoader({
    load(src) {
      calls += 1;
      return { image: { src }, width: 100, height: 50 };
    },
  });
  const first = d.createElement('img');
  d.body.appendChild(first);
  first.src = 'shared.png';
  assert.equal(calls, 1);

  const second = d.createElement('img');
  d.body.appendChild(second);
  let secondLoaded = false;
  second.onload = () => { secondLoaded = true; };
  second.src = 'shared.png';
  assert.equal(calls, 1, 'cache hit skips the loader');
  assert.equal(secondLoaded, true);
  assert.equal(second.complete, true);
  assert.equal(second.naturalWidth, 100);
  assert.equal(d.getDecodedImageFor(second), d.getDecodedImageFor(first));
});

test('M559 changing src resets natural size, completes the new load and fires load again', () => {
  const d = createVirtualDocument();
  d.setImageLoader({
    load(src) {
      return { width: src === 'a.png' ? 10 : 20, height: src === 'a.png' ? 5 : 8 };
    },
  });
  const img = d.createElement('img');
  d.body.appendChild(img);
  let loads = 0;
  img.onload = () => { loads += 1; };

  img.src = 'a.png';
  assert.equal(img.naturalWidth, 10);
  img.src = 'b.png';
  assert.equal(img.naturalWidth, 20);
  assert.equal(img.naturalHeight, 8);
  assert.equal(loads, 2);
  assert.equal(d.getDecodedImage('a.png').width, 10);
  assert.equal(d.getDecodedImage('b.png').width, 20);
});

test('M559 stale async result is dropped when src changes mid-flight', async () => {
  const d = createVirtualDocument();
  const pending = new Map();
  d.setImageLoader({
    load(src) {
      return new Promise((resolve) => { pending.set(src, resolve); });
    },
  });
  const img = d.createElement('img');
  d.body.appendChild(img);
  let loads = 0;
  let errors = 0;
  img.onload = () => { loads += 1; };
  img.onerror = () => { errors += 1; };

  img.src = 'slow.png';
  img.src = 'fast.png';
  pending.get('fast.png')({ width: 40, height: 40 });
  await tick();
  await tick();
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 40);
  assert.equal(loads, 1);

  pending.get('slow.png')({ width: 999, height: 999 });
  await tick();
  await tick();
  assert.equal(img.naturalWidth, 40, 'stale result must not overwrite the current image');
  assert.equal(loads, 1);
  assert.equal(errors, 0);
  assert.equal(d.getDecodedImage('slow.png'), null, 'stale result is not cached');
});

test('M559 data URL src passes through the loader verbatim (no resolver mangling)', () => {
  const d = createVirtualDocument();
  const seen = [];
  d.setImageLoader({
    decodeImage(src) {
      seen.push(src);
      return { width: 1, height: 1 };
    },
  });
  const img = d.createElement('img');
  d.body.appendChild(img);
  const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';
  img.src = dataUrl;
  assert.deepEqual(seen, [dataUrl]);
  assert.equal(img.complete, true);
});

test('M559 platform-shaped decodeImage loader is supported (single src argument)', () => {
  const d = createVirtualDocument();
  const args = [];
  d.setImageLoader({
    decodeImage(...rest) {
      args.push(rest);
      return { image: { ok: true }, width: 7, height: 9 };
    },
  });
  const img = d.createElement('img');
  d.body.appendChild(img);
  img.src = 'platform.png';
  assert.deepEqual(args, [['platform.png']]);
  assert.equal(img.naturalWidth, 7);
  assert.equal(img.naturalHeight, 9);
});

test('M559 bare function loader is supported', () => {
  const d = createVirtualDocument();
  d.setImageLoader((src, img) => {
    assert.equal(img._tagLower, 'img');
    return { width: 3, height: 4 };
  });
  const img = d.createElement('img');
  d.body.appendChild(img);
  img.src = 'fn.png';
  assert.equal(img.complete, true);
  assert.equal(img.naturalHeight, 4);
});

test('M559 parsed markup <img src> loads through the owner document loader', () => {
  const d = createVirtualDocument();
  const loaded = [];
  d.setImageLoader({
    load(src) {
      loaded.push(src);
      return { width: 48, height: 24 };
    },
  });
  d.body.innerHTML = '<img id="pic" src="parsed.png" width="48" height="24">';
  const img = d.getElementById('pic');
  assert.deepEqual(loaded, ['parsed.png']);
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 48);
  assert.equal(img.naturalHeight, 24);
});

test('M559 img created before the loader was set loads when appended after setImageLoader only after src re-set; parse without loader stays incomplete', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<img id="early" src="early.png">';
  const img = d.getElementById('early');
  assert.equal(img.complete, false);

  let calls = 0;
  d.setImageLoader({ load() { calls += 1; return { width: 11, height: 12 }; } });
  assert.equal(calls, 0, 'setter injection alone does not retro-load parsed imgs');
  img.src = 'early.png';
  assert.equal(calls, 1);
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 11);
});

test('M559 same-src re-set is a no-op for loading (no duplicate loader call, no duplicate load event)', () => {
  const d = createVirtualDocument();
  let calls = 0;
  let loads = 0;
  d.setImageLoader({ load() { calls += 1; return { width: 5, height: 5 }; } });
  const img = d.createElement('img');
  d.body.appendChild(img);
  img.onload = () => { loads += 1; };
  img.src = 'same.png';
  img.src = 'same.png';
  img.setAttribute('src', 'same.png');
  assert.equal(calls, 1);
  assert.equal(loads, 1);
  assert.equal(img.complete, true);
});

test('M559 clearing src (empty string / removeAttribute) completes with zero natural size and no events', () => {
  const d = createVirtualDocument();
  d.setImageLoader({ load: () => ({ width: 30, height: 30 }) });
  const img = d.createElement('img');
  d.body.appendChild(img);
  let events = 0;
  img.onload = () => { events += 1; };
  img.onerror = () => { events += 1; };

  img.src = 'will-clear.png';
  assert.equal(events, 1);
  assert.equal(img.naturalWidth, 30);

  img.src = '';
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 0);
  assert.equal(img.naturalHeight, 0);
  assert.equal(events, 1, 'clearing src fires no load/error');
  assert.equal(d.getDecodedImageFor(img), null);

  img.src = 'again.png';
  assert.equal(events, 2);
  img.removeAttribute('src');
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 0);
  assert.equal(events, 2);
});

test('M559 constructor options.imageLoader is honored by createVirtualDocument', () => {
  const d = createVirtualDocument(null, {
    imageLoader: { load: () => ({ width: 21, height: 22 }) },
  });
  const img = d.createElement('img');
  d.body.appendChild(img);
  img.src = 'ctor.png';
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 21);
  assert.equal(img.naturalHeight, 22);
});

test('M559 setDecodedImage pre-seeds the cache so a later img with that src completes without the loader', () => {
  const d = createVirtualDocument();
  let calls = 0;
  d.setImageLoader({ load() { calls += 1; return { width: 1, height: 1 }; } });
  const entry = d.setDecodedImage('seeded.png', { image: { seeded: true }, width: 200, height: 100 });
  assert.ok(entry);
  const img = d.createElement('img');
  d.body.appendChild(img);
  img.src = 'seeded.png';
  assert.equal(calls, 0);
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 200);
  assert.equal(d.getDecodedImage('seeded.png').image.seeded, true);
});

test('M559 img without ownerDocument loader path: new VElement-free img via document createElement still loads end to end (doc-sync reflected fields)', () => {
  const d = createVirtualDocument();
  d.setImageLoader({ load: () => ({ width: 64, height: 64 }) });
  const img = d.createElement('img');
  d.body.appendChild(img);
  img.src = 'sync-fields.png';
  // doc-sync mirrors these reflected fields onto the assembly mirror node.
  assert.equal(img._imgComplete, true);
  assert.equal(img._naturalWidth, 64);
  assert.equal(img._naturalHeight, 64);
});

// ---- Round-1 review regressions (P2-1 / P2-2 / P2-3) ----

test('M559-R1 P2-1 setDecodedImage pre-seed is honored with no loader installed', () => {
  const d = createVirtualDocument();
  // No loader at all: the pre-seeded cache alone must complete the img.
  const entry = d.setDecodedImage('seeded-no-loader.png', { width: 64, height: 32 });
  assert.ok(entry);
  const img = d.createElement('img');
  d.body.appendChild(img);
  let loads = 0;
  img.onload = () => { loads += 1; };
  img.src = 'seeded-no-loader.png';
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 64);
  assert.equal(img.naturalHeight, 32);
  assert.equal(loads, 1);
  assert.equal(d.getDecodedImage('seeded-no-loader.png'), entry);
});

test('M559-R1 P2-1 raw decoded handle passed to setDecodedImage is preserved as image (non-null)', () => {
  const d = createVirtualDocument();
  const bitmap = { width: 64, height: 32, close() {} };
  const entry = d.setDecodedImage('raw-handle.png', bitmap);
  assert.ok(entry);
  assert.equal(entry.image, bitmap, 'raw handle becomes the image, not null');
  assert.equal(entry.width, 64);
  assert.equal(entry.height, 32);
  assert.equal(entry.src, 'raw-handle.png');
  assert.equal(d.getDecodedImage('raw-handle.png').image, bitmap);

  const img = d.createElement('img');
  d.body.appendChild(img);
  img.src = 'raw-handle.png';
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 64);
  assert.equal(img._decodedImage.image, bitmap);
  assert.equal(img._decodedImage, entry);
});

test('M559-R1 P2-1 direct doc.imageCache prefill is honored like setDecodedImage', () => {
  const d = createVirtualDocument();
  const handle = { kind: 'bitmap' };
  d.imageCache.set('direct.png', { image: handle, width: 10, height: 20, src: 'direct.png' });
  const img = d.createElement('img');
  d.body.appendChild(img);
  img.src = 'direct.png';
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 10);
  assert.equal(img.naturalHeight, 20);
  assert.equal(img._decodedImage.image, handle);
});

test('M559-R1 P2-2 retrying a failed src after recovery actually reloads', async () => {
  const d = createVirtualDocument();
  let failing = true;
  let calls = 0;
  d.setImageLoader({
    load() {
      calls += 1;
      return failing ? Promise.reject(new Error('network down')) : { width: 80, height: 40 };
    },
  });
  const img = d.createElement('img');
  d.body.appendChild(img);
  let loads = 0;
  let errors = 0;
  img.onload = () => { loads += 1; };
  img.onerror = () => { errors += 1; };

  img.src = 'a.png';
  await tick();
  await tick();
  // Broken image settles complete === true (HTML spec, M1290); the retry
  // below still re-invokes the loader because _imgLoadedOnce stays false.
  assert.equal(img.complete, true);
  assert.equal(errors, 1);

  // Same-src change in between, then the same failed src again after recovery:
  // the failure must not leave a stale loaded marker blocking the retry.
  failing = false;
  img.src = 'b.png';
  assert.equal(img.complete, true);
  assert.equal(loads, 1);
  img.src = 'b.png';
  assert.equal(calls, 2, 'still-loaded same src is a no-op');
  assert.equal(loads, 1);

  // Direct same-src retry sequence of the review probe: a ok -> b fails -> b again.
  const d2 = createVirtualDocument();
  let calls2 = 0;
  let failB = true;
  d2.setImageLoader({
    load(src) {
      calls2 += 1;
      if (src === 'b.png' && failB) return Promise.reject(new Error('flaky'));
      return { width: 12, height: 6 };
    },
  });
  const img2 = d2.createElement('img');
  d2.body.appendChild(img2);
  img2.src = 'a.png';
  assert.equal(img2.complete, true);
  img2.src = 'b.png';
  await tick();
  await tick();
  assert.equal(img2.complete, true, 'broken image is complete per HTML spec (M1290)');
  const callsBeforeRetry = calls2;
  failB = false;
  img2.src = 'b.png';
  assert.equal(calls2, callsBeforeRetry + 1, 'failed src re-set re-invokes the loader');
  assert.equal(img2.complete, true);
  assert.equal(img2.naturalWidth, 12);
});

test('M559-R1 P2-2 retrying the same loader-less src after a loader is installed actually loads', () => {
  const d = createVirtualDocument();
  let calls = 0;
  d.setImageLoader({ load() { calls += 1; return { width: 30, height: 30 }; } });
  const img = d.createElement('img');
  d.body.appendChild(img);
  img.src = 'a.png';
  assert.equal(img.complete, true);

  d.setImageLoader(null);
  img.src = 'b.png';
  assert.equal(img.complete, false, 'loader-less src stays incomplete');

  d.setImageLoader({ load() { calls += 1; return { width: 44, height: 22 }; } });
  img.src = 'b.png';
  assert.equal(calls, 2, 'loader-less src re-set retries once a loader exists');
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 44);
  assert.equal(img.naturalHeight, 22);
});

test('M559-R1 P2-2 removeAttribute then re-setting the same src reloads (no stale loaded marker)', () => {
  const d = createVirtualDocument();
  let calls = 0;
  let loads = 0;
  d.setImageLoader({ load() { calls += 1; return { width: 9, height: 9 }; } });
  const img = d.createElement('img');
  d.body.appendChild(img);
  img.onload = () => { loads += 1; };
  img.src = 'phoenix.png';
  assert.equal(loads, 1);
  img.removeAttribute('src');
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 0);
  img.src = 'phoenix.png';
  // Cache hit completes it again (load fires for this img); still complete.
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 9);
  assert.equal(loads, 2);
});

test('M559-R1 P2-3 two imgs sharing one in-flight src resolve together from a single loader call', async () => {
  const d = createVirtualDocument();
  let calls = 0;
  let resolveLoad = null;
  d.setImageLoader({
    load() {
      calls += 1;
      return new Promise((resolve) => { resolveLoad = resolve; });
    },
  });
  const img1 = d.createElement('img');
  d.body.appendChild(img1);
  const img2 = d.createElement('img');
  d.body.appendChild(img2);
  let loads1 = 0;
  let loads2 = 0;
  img1.onload = () => { loads1 += 1; };
  img2.onload = () => { loads2 += 1; };

  img1.src = 'shared.png';
  img2.src = 'shared.png';
  assert.equal(calls, 1, 'second img joins the in-flight load instead of re-invoking');
  assert.equal(img1.complete, false);
  assert.equal(img2.complete, false);

  resolveLoad({ width: 55, height: 33 });
  await tick();
  await tick();
  assert.equal(img1.complete, true);
  assert.equal(img2.complete, true, 'second img never hangs incomplete');
  assert.equal(img2.naturalWidth, 55);
  assert.equal(img2.naturalHeight, 33);
  assert.equal(loads1, 1);
  assert.equal(loads2, 1);
  assert.deepEqual(d.getDecodedImageFor(img1), d.getDecodedImageFor(img2));
  assert.equal(d.getDecodedImage('shared.png').width, 55);
});

test('M559-R1 P2-3 re-setting the same src while still loading does not start a second load', async () => {
  const d = createVirtualDocument();
  let calls = 0;
  let resolveLoad = null;
  d.setImageLoader({
    load() {
      calls += 1;
      return new Promise((resolve) => { resolveLoad = resolve; });
    },
  });
  const img = d.createElement('img');
  d.body.appendChild(img);
  let loads = 0;
  img.onload = () => { loads += 1; };

  img.src = 'pending.png';
  img.src = 'pending.png';
  img.setAttribute('src', 'pending.png');
  assert.equal(calls, 1, 'same-src re-set while pending is a no-op');
  assert.equal(img.complete, false);

  resolveLoad({ width: 17, height: 18 });
  await tick();
  await tick();
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 17);
  assert.equal(loads, 1);
});

test('M559-R1 P2-3 shared in-flight failure reaches both imgs and a later retry succeeds', async () => {
  const d = createVirtualDocument();
  let calls = 0;
  let mode = 'pending';
  let settle = null;
  d.setImageLoader({
    load() {
      calls += 1;
      if (mode === 'ok') return { width: 21, height: 11 };
      return new Promise((resolve, reject) => { settle = { resolve, reject }; });
    },
  });
  const img1 = d.createElement('img');
  d.body.appendChild(img1);
  const img2 = d.createElement('img');
  d.body.appendChild(img2);
  let errors1 = 0;
  let errors2 = 0;
  img1.onerror = () => { errors1 += 1; };
  img2.onerror = () => { errors2 += 1; };

  img1.src = 'flaky-shared.png';
  img2.src = 'flaky-shared.png';
  assert.equal(calls, 1);
  settle.reject(new Error('down'));
  await tick();
  await tick();
  assert.equal(errors1, 1);
  assert.equal(errors2, 1, 'shared failure fires error on both imgs');
  // Broken images (shared failure): complete === true per HTML spec (M1290).
  assert.equal(img1.complete, true);
  assert.equal(img2.complete, true);
  assert.equal(d.getDecodedImage('flaky-shared.png'), null);

  mode = 'ok';
  img2.src = 'flaky-shared.png';
  assert.equal(calls, 2, 'in-flight entry was cleared on failure so retry re-invokes');
  assert.equal(img2.complete, true);
  assert.equal(img2.naturalWidth, 21);
});

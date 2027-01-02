import test from 'node:test';
import assert from 'node:assert/strict';

import {
  IMAGE_PAGE_BASE,
  createImageElementLike,
  createImageResourceLoader,
  normalizeImageDescriptors,
  resolveObjectFitConcrete,
} from '../../src/air-assembly/image-resources.mjs';
import fs from 'node:fs';
import { createRustLayout, setDefaultLayoutWasmSource } from '../../src/air-layout/rust-layout.mjs';

setDefaultLayoutWasmSource(new Uint8Array(fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))));
const rustLayout = createRustLayout();
const layoutTree = (root, options) => rustLayout.layoutTree(root, options);
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';

// M1076: intrinsic dimensions exposed by image-resources handles and resource-map
// entries, pre-decode / post-decode / on-error, and how they feed layout's
// `aspect-ratio: auto` replaced-intrinsic consumer. Pure Node mock decode — no Chrome.

async function flushMicrotasks(count = 6) {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
}

function assertSafeZeroPair(obj, label = 'dims') {
  assert.equal(typeof obj.naturalWidth, 'number', `${label}.naturalWidth type`);
  assert.equal(typeof obj.naturalHeight, 'number', `${label}.naturalHeight type`);
  assert.equal(Number.isNaN(obj.naturalWidth), false, `${label}.naturalWidth NaN`);
  assert.equal(Number.isNaN(obj.naturalHeight), false, `${label}.naturalHeight NaN`);
  assert.equal(obj.naturalWidth, 0, `${label}.naturalWidth`);
  assert.equal(obj.naturalHeight, 0, `${label}.naturalHeight`);
}

function ratioOrZero(w, h) {
  return h > 0 && Number.isFinite(w) && Number.isFinite(h) ? w / h : 0;
}

function makeStyleRecord({ display = 'block', width, height, aspectRatio } = {}) {
  return encodeStyleRecordV2({ display, width, height, aspectRatio });
}

function layoutImageBox({ naturalWidth = 0, naturalHeight = 0, width, height, aspectRatio = 'auto', getIntrinsicSize } = {}) {
  const img = {
    tag: 'IMG',
    nodeType: 1,
    naturalWidth,
    naturalHeight,
    childNodes: [],
    styleRecordV2: makeStyleRecord({ display: 'block', width, height, aspectRatio }),
  };
  const root = {
    tag: 'DIV',
    nodeType: 1,
    childNodes: [img],
    styleRecordV2: makeStyleRecord({ display: 'block', width: 300 }),
  };
  const result = layoutTree(root, {
    getStyleRecord: (node) => node.styleRecordV2,
    getStyleRecordV2: (node) => node.styleRecordV2,
    viewport: { width: 300, height: 600 },
    ...(getIntrinsicSize ? { getIntrinsicSize } : {}),
  });
  const box = result.nodes.get(img);
  assert.ok(box, 'img box exists');
  assert.equal(Number.isNaN(box.w) || Number.isNaN(box.h), false, 'layout box never NaN');
  return box;
}

test('M1076 element-like pre-decode is 0/0, post-decode {width:120,height:80} exposes natural 120/80 and ratio 1.5', async () => {
  let resolveDecode = null;
  let loaderCalls = 0;
  const rawDecoded = { width: 120, height: 80 };
  const img = createImageElementLike({
    loadImage: () => {
      loaderCalls += 1;
      return new Promise((resolve) => { resolveDecode = resolve; });
    },
  });

  assertSafeZeroPair(img, 'initial');
  assert.equal(ratioOrZero(img.naturalWidth, img.naturalHeight), 0);

  img.src = 'hero.png';
  assert.equal(img.complete, false);
  assertSafeZeroPair(img, 'pending');
  await flushMicrotasks();
  assert.equal(loaderCalls, 1, 'deferred mock loader invoked once');
  assertSafeZeroPair(img, 'in-flight decode');
  assert.equal(resolveDecode !== null, true);

  let loadedNaturalAtEvent = null;
  img.onload = () => {
    loadedNaturalAtEvent = { w: img.naturalWidth, h: img.naturalHeight };
  };
  resolveDecode(rawDecoded);
  await img.decode();

  assert.deepEqual(loadedNaturalAtEvent, { w: 120, h: 80 }, 'onload observes updated intrinsic dims');
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 120);
  assert.equal(img.naturalHeight, 80);
  assert.equal(Number.isInteger(img.naturalWidth), true);
  assert.equal(Number.isInteger(img.naturalHeight), true);
  assert.equal(img.naturalWidth / img.naturalHeight, 1.5);
  assert.equal(img.decodedImage.width, 120);
  assert.equal(img.decodedImage.height, 80);
  assert.equal(img.decodedImage.naturalWidth, 120);
  assert.equal(img.decodedImage.naturalHeight, 80);
  assert.equal(img.decodedImage.image, rawDecoded, 'bare {width,height} decode object is itself the image handle');

  const fit = resolveObjectFitConcrete({
    fit: 'contain',
    contentRect: { x: 0, y: 0, w: 300, h: 300 },
    natural: { naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight },
  });
  assert.equal(fit.broken, false);
  assert.deepEqual(fit.naturalSize, { width: 120, height: 80 });
  assert.equal(fit.concreteRect.w, 300);
  assert.equal(fit.concreteRect.h, 200, 'contain preserves the 1.5 intrinsic ratio');
});

test('M1076 failed load and invalid decode dimensions stay safe 0/0 on element-like handles (never NaN, negative, or partial)', async () => {
  const rejecting = createImageElementLike({
    loadImage: () => Promise.reject(new Error('404 not found')),
  });
  let errorCount = 0;
  let loadCount = 0;
  rejecting.onload = () => { loadCount += 1; };
  rejecting.onerror = () => {
    errorCount += 1;
    assertSafeZeroPair(rejecting, 'inside onerror');
  };
  rejecting.src = 'missing.png';
  assertSafeZeroPair(rejecting, 'pending before rejection');
  await assert.rejects(rejecting.decode(), (err) => err.name === 'EncodingError');
  assert.equal(errorCount, 1);
  assert.equal(loadCount, 0);
  assert.equal(rejecting.complete, true);
  assertSafeZeroPair(rejecting, 'broken');
  assert.equal(rejecting.decodedImage, null);
  assert.equal(ratioOrZero(rejecting.naturalWidth, rejecting.naturalHeight), 0);

  const invalidPayloads = [
    { width: 0, height: 80 },
    { width: 120, height: 0 },
    { width: 0, height: 0 },
    { width: -12, height: 80 },
    { width: 120, height: -4 },
    { width: NaN, height: 80 },
    { width: Infinity, height: 80 },
    { width: 120, height: 'not-a-number' },
    { width: 0.4, height: 90 },
    { width: 120, height: 0.4 },
  ];
  for (const payload of invalidPayloads) {
    const img = createImageElementLike({ loadImage: () => payload });
    img.src = 'bad-dims.png';
    await assert.rejects(img.decode(), (err) => err.name === 'EncodingError', `payload ${JSON.stringify(payload)}`);
    assertSafeZeroPair(img, `after ${JSON.stringify(payload)}`);
    assert.equal(img.decodedImage, null);
  }

  const fractional = createImageElementLike({ loadImage: () => ({ width: 120.75, height: 80.5 }) });
  fractional.src = 'frac.png';
  await fractional.decode();
  assert.equal(fractional.naturalWidth, 120);
  assert.equal(fractional.naturalHeight, 80);
});

test('M1076 loader.createImageElement decodes bare {width:120,height:80} through assembly decoder with 0 -> 120/80 transition', async () => {
  let resolveDecode = null;
  const loader = createImageResourceLoader({
    descriptors: normalizeImageDescriptors(['unused-batch.png']),
    decodeImage: () => new Promise((resolve) => { resolveDecode = resolve; }),
    texturePipeline: { createImageTexture: () => {} },
  });
  const img = loader.createImageElement();
  assertSafeZeroPair(img, 'element before src');
  img.src = 'assets/card.png';
  assertSafeZeroPair(img, 'element pending');
  await flushMicrotasks();
  assert.equal(typeof resolveDecode, 'function');
  resolveDecode({ width: 120, height: 80 });
  await img.decode();
  assert.equal(img.naturalWidth, 120);
  assert.equal(img.naturalHeight, 80);
  assert.equal(img.naturalWidth / img.naturalHeight, 1.5);

  const failLoader = createImageResourceLoader({
    descriptors: normalizeImageDescriptors(['unused-batch.png']),
    decodeImage: () => Promise.reject(new Error('decode boom')),
    texturePipeline: { createImageTexture: () => {} },
  });
  const failedImg = failLoader.createImageElement();
  failedImg.src = 'broken.png';
  assertSafeZeroPair(failedImg, 'assembly element before failure');
  await assert.rejects(failedImg.decode(), /decode boom/);
  assertSafeZeroPair(failedImg, 'assembly element after failure');
  assert.equal(failedImg.complete, true);
});

test('M1076 batch resourceMap and getEntries omit keys pre-load/on-error and publish 120x80 natural dims when ready', async () => {
  const uploadSpecs = [];
  const loader = createImageResourceLoader({
    descriptors: normalizeImageDescriptors([{ src: 'cards/front.png', aliases: ['front'] }]),
    decodeImage: async (input) => {
      assert.equal(input, 'cards/front.png');
      return { width: 120, height: 80 };
    },
    texturePipeline: {
      createImageTexture: (spec) => { uploadSpecs.push(spec); return { page: spec.page }; },
    },
  });

  assert.equal(loader.resourceMap['cards/front.png'], undefined, 'documented absent before load');
  assert.equal(loader.resourceMap.front, undefined, 'alias documented absent before load');
  assert.deepEqual(loader.getEntries(), []);
  assert.deepEqual(loader.getStats(), { requested: 1, loaded: 0, pages: [] });

  const result = await loader.load();
  assert.equal(result.ok, true);
  assert.deepEqual(result.entries, [{ src: 'cards/front.png', page: IMAGE_PAGE_BASE, width: 120, height: 80 }]);
  assert.equal(uploadSpecs.length, 1);
  assert.equal(uploadSpecs[0].width, 120);
  assert.equal(uploadSpecs[0].height, 80);

  const entry = loader.resourceMap['cards/front.png'];
  assert.ok(entry);
  assert.equal(entry.width, 120);
  assert.equal(entry.height, 80);
  assert.equal(entry.naturalWidth, 120);
  assert.equal(entry.naturalHeight, 80);
  assert.equal(entry.naturalWidth / entry.naturalHeight, 1.5);
  assert.equal(entry.textureRef, IMAGE_PAGE_BASE);
  assert.equal(loader.resourceMap.front, entry, 'alias resolves the same ready entry');
  assert.deepEqual(loader.getEntries(), [{
    src: 'cards/front.png',
    page: IMAGE_PAGE_BASE,
    width: 120,
    height: 80,
    naturalWidth: 120,
    naturalHeight: 80,
  }]);
});

test('M1076 batch failure paths reject with typed error and never publish partial/NaN/negative dims', async () => {
  for (const mode of ['reject', 'zero-dims', 'negative-dims', 'nan-dims', 'upload-throw']) {
    const descriptors = normalizeImageDescriptors([
      { src: `${mode}.png`, aliases: [`${mode}-alias`] },
      { src: 'second.png' },
    ]);
    let uploadCalls = 0;
    const loader = createImageResourceLoader({
      descriptors,
      decodeImage: async () => {
        if (mode === 'reject') throw new Error('network fail');
        if (mode === 'zero-dims') return { width: 0, height: 80 };
        if (mode === 'negative-dims') return { width: -5, height: 80 };
        if (mode === 'nan-dims') return { width: NaN, height: 80 };
        return { width: 120, height: 80 };
      },
      texturePipeline: {
        createImageTexture: () => {
          uploadCalls += 1;
          if (mode === 'upload-throw') throw new Error('gpu budget');
        },
      },
    });
    assert.equal(loader.resourceMap[`${mode}.png`], undefined);
    await assert.rejects(loader.load(), (err) => {
      assert.equal(err.name, 'AirAssemblyError');
      assert.equal(err.code, 'AIR_ASSEMBLY_IMAGE_DECODE_FAILED');
      assert.ok(err.cause instanceof Error, `${mode} error carries cause`);
      if (mode === 'reject') assert.match(err.cause.message, /network fail/);
      else if (mode === 'upload-throw') assert.match(err.cause.message, /gpu budget/);
      else assert.match(err.cause.message, /invalid dimensions/);
      return true;
    });
    if (mode !== 'upload-throw') {
      assert.equal(uploadCalls, 0, `${mode}: failed decode never uploads texture`);
    } else {
      assert.equal(uploadCalls, 1, 'upload attempted once, never retried');
    }
    for (const key of [`${mode}.png`, `${mode}-alias`, 'second.png']) {
      assert.equal(loader.resourceMap[key], undefined, `${mode}: ${key} stays unpublished`);
    }
    assert.deepEqual(loader.getEntries(), []);
    assert.equal(loader.getStats().loaded, 0);
  }

  const userEntry = { width: 7, height: 3, naturalWidth: 7, naturalHeight: 3, textureRef: 99 };
  const userMapLoader = createImageResourceLoader({
    descriptors: normalizeImageDescriptors(['shared.png']),
    decodeImage: async () => ({ naturalWidth: 120, naturalHeight: 80, source: { tag: 'bitmap' } }),
    texturePipeline: { createImageTexture: () => {} },
    resourceMap: new Map([['shared.png', userEntry]]),
  });
  assert.equal(userMapLoader.resourceMap.get('shared.png'), userEntry, 'user entry wins pre-load');
  const res = await userMapLoader.load();
  assert.equal(res.ok, true, 'naturalWidth/naturalHeight decode fields accepted');
  assert.equal(userMapLoader.resourceMap.get('shared.png'), userEntry, 'user entry wins post-load');

  const natFieldsLoader = createImageResourceLoader({
    descriptors: normalizeImageDescriptors(['nat.png']),
    decodeImage: async () => ({ naturalWidth: 120, naturalHeight: 80 }),
    texturePipeline: { createImageTexture: () => {} },
  });
  const natRes = await natFieldsLoader.load();
  assert.equal(natRes.ok, true);
  assert.equal(natFieldsLoader.resourceMap['nat.png'].naturalWidth, 120);
  assert.equal(natFieldsLoader.resourceMap['nat.png'].naturalHeight, 80);
});

test('M1076 layout aspect-ratio:auto consumes handle/resource naturalWidth & naturalHeight and updates ratio after decode', async () => {
  let resolveDecode = null;
  const img = createImageElementLike({
    loadImage: () => new Promise((resolve) => { resolveDecode = resolve; }),
  });

  const pre = layoutImageBox({ naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight, width: 150 });
  assert.equal(pre.w, 150);
  assert.equal(pre.h, 0, 'before decode 0/0 supplies no intrinsic ratio and never NaN height');

  img.src = 'card.png';
  await flushMicrotasks();
  const pending = layoutImageBox({ naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight, width: 150 });
  assert.equal(pending.h, 0, 'while pending 0/0 keeps layout ratio-free without NaN');

  resolveDecode({ width: 120, height: 80 });
  await img.decode();
  const post = layoutImageBox({ naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight, width: 150 });
  assert.equal(post.w, 150);
  assert.equal(post.h, 100, 'decoded 120x80 gives width 150 -> height 100');
  assert.equal(post.w / post.h, 1.5, 'layout box aspect ratio equals 1.5');

  const viaSizeHook = layoutImageBox({
    width: 150,
    getIntrinsicSize: () => ({ width: img.naturalWidth, height: img.naturalHeight }),
  });
  assert.equal(viaSizeHook.h, 100);

  const batchLoader = createImageResourceLoader({
    descriptors: normalizeImageDescriptors(['batch.png']),
    decodeImage: async () => ({ width: 120, height: 80 }),
    texturePipeline: { createImageTexture: () => {} },
  });
  const preBatch = layoutImageBox({
    width: 150,
    getIntrinsicSize: () => {
      const entry = batchLoader.resourceMap['batch.png'];
      return entry ? { width: entry.naturalWidth, height: entry.naturalHeight } : null;
    },
  });
  assert.equal(preBatch.h, 0, 'batch resourceMap key absent pre-load -> no ratio');
  await batchLoader.load();
  const postBatch = layoutImageBox({
    width: 150,
    getIntrinsicSize: () => {
      const entry = batchLoader.resourceMap['batch.png'];
      return entry ? { width: entry.naturalWidth, height: entry.naturalHeight } : null;
    },
  });
  assert.equal(postBatch.h, 100, 'batch resourceMap entry present post-load -> ratio 1.5');

  const brokenImg = createImageElementLike({ loadImage: () => Promise.reject(new Error('fail')) });
  brokenImg.src = 'err.png';
  await assert.rejects(brokenImg.decode());
  const brokenBox = layoutImageBox({
    naturalWidth: brokenImg.naturalWidth,
    naturalHeight: brokenImg.naturalHeight,
    width: 150,
  });
  assert.equal(brokenBox.h, 0, 'broken image stays 0/0 and never feeds NaN into layout');
});

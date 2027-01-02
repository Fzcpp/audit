// ADR-037: BOOTRESFAILCLOSED — resources.mjs / images.mjs / layout.mjs fail-closed single-path contracts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import {
  createResourceLoader,
  createWasmLoader,
  fetchWasmWithLoader,
  loadFontFaces,
  loadImageBatch,
} from '../../src/air-web-boot/resources.mjs';
import {
  createDocumentImageLoader,
  createSvgImageDecoder,
  resourceTargetGet,
} from '../../src/air-web-boot/images.mjs';
import { createLayoutFeedback } from '../../src/air-web-boot/layout.mjs';
import { AirWebBootError } from '../../src/air-web-boot/errors.mjs';

const BASE_SHA = 'd0e1246cb677a628ceeb5e79377a452792691ac0';

const DECODE_ASYNC_SHA256 = '33fa2884770e396ffd966331fa2fa4cb16830b4bbce2eaa063dbd926773832e3';
const GET_RECT_SHA256 = '44c20e6e319446d88092bbb15df6529f7d481072a4494bc9d18a5edfac8436a0';
const WASM_SINGLE_PATH_SHA256 = '82341c55eb03c8ffd1efb69dd2dd45d6c19b35543854f538f46ba6c6b000307f';

function readSrc(rel) {
  return readFileSync(fileURLToPath(new URL(`../../src/air-web-boot/${rel}`, import.meta.url)), 'utf8');
}

function sliceBetween(text, startMarker, endMarker) {
  const s = text.indexOf(startMarker);
  assert.notEqual(s, -1, `missing start marker ${startMarker}`);
  const e = text.indexOf(endMarker, s);
  assert.notEqual(e, -1, `missing end marker ${endMarker}`);
  return text.slice(s, e);
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function wasmBytes(tag = 0xaa) {
  return Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, tag]);
}

const PLAIN = 'https://cdn.test/game/audit_core.wasm';
const BR = `${PLAIN}.br`;

test('ADR-037 source pins: fixed 40-hex BASE_SHA, clean catch hygiene, single-path function body hashes', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  const resources = readSrc('resources.mjs');
  const images = readSrc('images.mjs');
  const layout = readSrc('layout.mjs');

  assert.equal(sliceBetween(images, '  async function decodeAsync(input, meta) {', '\n  function load(src, img)').length > 0, true);
  assert.equal(
    sha256(sliceBetween(images, '  async function decodeAsync(input, meta) {', '\n  function load(src, img)')),
    DECODE_ASYNC_SHA256,
  );
  assert.equal(
    sha256(sliceBetween(layout, '  function getRect(node) {', '\n  function provider(node)')),
    GET_RECT_SHA256,
  );
  assert.equal(
    sha256(sliceBetween(resources, 'function selectWasmBrFormat(', '\nexport function createWasmLoader(')),
    WASM_SINGLE_PATH_SHA256,
  );

  // No catch returns a fallback/default/null swallow in the three modules.
  for (const [name, text] of [['resources.mjs', resources], ['images.mjs', images], ['layout.mjs', layout]]) {
    assert.equal(/catch\s*(?:\([^)]*\))?\s*\{\s*(?:\/\*[\s\S]*?\*\/\s*)?\}/.test(text), false, `${name} empty catch`);
    assert.equal(/catch\s*\([^)]*\)\s*\{\s*(?:\/\/[^\n]*\n\s*)*return\s+(?:null|undefined|false|0|\[\]|fallback)/.test(text), false, `${name} catch-return swallow`);
  }
  assert.equal(images.includes('loadImageElement('), false, '<img> retry leg removed from images.mjs');
  assert.equal(layout.includes('rootFallback(node)'), false, 'rootFallback helper removed from layout.mjs');
  assert.equal(layout.includes('callFallback('), false, 'callFallback helper removed from layout.mjs');
});

test('mutation negative: re-inserting a wasm.br fallback or secondary decoder catch tripwires source contract', () => {
  const images = readSrc('images.mjs');
  const resources = readSrc('resources.mjs');
  const layout = readSrc('layout.mjs');

  const mutatedImages = images.replace(
    '  function load(src, img)',
    '  async function fallbackDecode(input) { try { return await canonicalDecoder(input); } catch { return null; } }\n  function load(src, img)',
  );
  assert.notEqual(sha256(sliceBetween(mutatedImages, '  async function decodeAsync(input, meta) {', '\n  function load(src, img)')), DECODE_ASYNC_SHA256);
  assert.equal(/catch\s*\{\s*return null;\s*\}/.test(mutatedImages), true, 'mutation introduces forbidden catch-return null');

  const mutatedResources = resources.replace(
    'throw wrapPlainWasmError(err, plainUrl);',
    'return fetchWasmWithLoaderImpl(plainUrl + ".br", { ...meta, preferBr: true }, { fetchBytes });',
  );
  assert.notEqual(mutatedResources, resources, 'mutation must apply');

  const mutatedLayout = layout.replace('    stats.misses += 1;\n    return null;', '    return rootFallback(node);');
  assert.notEqual(sha256(sliceBetween(mutatedLayout, '  function getRect(node) {', '\n  function provider(node)')), GET_RECT_SHA256);
});

test('fail-closed wasm: plain fetch failure never requests .wasm.br even when brotli is injected', async () => {
  const plain = wasmBytes();
  const calls = [];
  const loader = createResourceLoader({
    fetchBytes: (url) => {
      calls.push(url);
      if (url === BR) return Promise.resolve(wasmBytes(0xbb));
      return Promise.reject(new Error('plain 404'));
    },
    decompressBrotli: () => plain,
  });
  await assert.rejects(loader.fetchWasm(PLAIN), (err) => {
    assert.ok(err instanceof AirWebBootError);
    assert.equal(err.code, 'AIR_WEB_BOOT_WASM_FETCH_FAILED');
    assert.equal(err.details.url, PLAIN);
    assert.equal(err.cause.message, 'plain 404');
    return true;
  });
  assert.deepEqual(calls, [PLAIN], 'brotli variant is never probed after plain failure');

  // Invalid plain magic also fails closed without switching to .wasm.br.
  const badMagic = createWasmLoader({
    fetchBytes: (url) => {
      calls.push(`loader:${url}`);
      return Promise.resolve(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    },
    decompressBrotli: () => plain,
  });
  await assert.rejects(badMagic.fetchWasm(PLAIN), (err) => err.code === 'AIR_WEB_BOOT_WASM_INVALID');
  assert.deepEqual(calls.slice(1), [`loader:${PLAIN}`]);
});

test('fail-closed wasm: explicit preferBr=true selects ONLY .wasm.br and fails closed without touching plain on failure', async () => {
  const plain = wasmBytes();
  const calls = [];
  const fetchBytes = (url) => {
    calls.push(url);
    if (url === PLAIN) return Promise.resolve(plain);
    return Promise.reject(new Error('br 404'));
  };
  const loader = createResourceLoader({ fetchBytes, decompressBrotli: () => plain });
  await assert.rejects(loader.fetchWasm(PLAIN, { preferBr: true }), (err) => {
    assert.equal(err.code, 'AIR_WEB_BOOT_WASM_FETCH_FAILED');
    assert.equal(err.details.url, BR);
    assert.ok(err.cause);
    return true;
  });
  assert.deepEqual(calls, [BR], 'only .wasm.br requested');

  // Corrupt brotli decompress failure must not fall back to plain either.
  const standaloneCalls = [];
  await assert.rejects(
    fetchWasmWithLoader(PLAIN, { preferBr: true, decompressBrotli: () => { throw new Error('corrupt br'); } }, {
      fetchBytes: (url) => {
        standaloneCalls.push(url);
        return Promise.resolve(url === BR ? new Uint8Array([9, 9]) : plain);
      },
    }),
    (err) => {
      assert.equal(err.code, 'AIR_WEB_BOOT_WASM_BR_DECOMPRESS_FAILED');
      assert.equal(err.details.url, BR);
      assert.match(err.cause.message, /corrupt br/);
      return true;
    },
  );
  assert.deepEqual(standaloneCalls, [BR]);

  // Explicit .wasm.br URL succeeds directly via brotli in one fetch.
  const okCalls = [];
  const ok = await createResourceLoader({
    fetchBytes: (url) => { okCalls.push(url); return Promise.resolve(new Uint8Array([1, 2])); },
    decompressBrotli: () => plain,
  }).fetchWasm(BR);
  assert.equal(ok.source, 'br');
  assert.equal(ok.url, BR);
  assert.deepEqual(okCalls, [BR]);
});

test('fail-closed fonts & image batches: optional font fetch/size/manifest/timeout failures reject typed, only unrequested skip allowed', async () => {
  await assert.rejects(
    loadFontFaces([{ family: 'Opt', url: 'https://cdn.test/opt.ttf' }], {
      fetchBytes: () => Promise.reject(new Error('network down')),
      cache: false,
    }),
    (err) => {
      assert.equal(err.code, 'RESOURCE_FETCH_FAILED');
      assert.ok(err.url);
      assert.equal(err.cause.message, 'network down');
      return true;
    },
  );

  await assert.rejects(
    loadFontFaces([{ family: 'Big', url: 'https://cdn.test/big.ttf' }], {
      fetchBytes: () => Promise.resolve(new Uint8Array(512)),
      maxBytes: 16,
      cache: false,
    }),
    (err) => err.code === 'RESOURCE_TOO_LARGE' && err.maxBytes === 16,
  );

  await assert.rejects(
    loadFontFaces('https://cdn.test/fonts.json', {
      fetch: () => Promise.resolve({ ok: false, status: 404 }),
      cache: false,
    }),
    (err) => err.code === 'RESOURCE_FETCH_FAILED',
  );

  await assert.rejects(
    loadFontFaces([{ family: 'Slow', url: 'https://cdn.test/slow.ttf' }], {
      fetchBytes: () => new Promise(() => {}),
      timeoutMs: 25,
      cache: false,
    }),
    (err) => err.code === 'RESOURCE_TIMEOUT',
  );

  // Non-error absence: an explicitly unreferenced family is filtered before any request.
  const fetched = [];
  const filtered = await loadFontFaces([
    { family: 'Unused', url: 'https://cdn.test/unused.ttf' },
    { family: 'Used', bytes: wasmBytes() },
  ], {
    usedFamilies: ['Used'],
    fetchBytes: (u) => { fetched.push(u); return Promise.resolve(wasmBytes()); },
  });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].family, 'Used');
  assert.equal(filtered.skipped.length, 1);
  assert.equal(filtered.skipped[0].reason, 'unreferenced-family');
  assert.equal(filtered.errors.length, 0);
  assert.deepEqual(fetched, []);

  // loadImageBatch fails closed instead of dropping failed entries.
  await assert.rejects(
    loadImageBatch(['https://cdn.test/a.png', 'https://cdn.test/b.png'], {
      fetchBytes: (u) => (u.endsWith('b.png') ? Promise.reject(new Error('404 b')) : Promise.resolve(wasmBytes())),
    }),
    (err) => err.url === 'https://cdn.test/b.png',
  );
});

test('fail-closed images: single canonical decoder — secondary decoders and <img> retries are NEVER called on primary failure', async () => {
  const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';
  let platformCalls = 0;
  let envDecodeCalls = 0;
  let bitmapCalls = 0;
  let imageCtorCalls = 0;
  class FakeImage {
    constructor() { imageCtorCalls += 1; }
  }
  const boom = new Error('platform decode boom');
  const env = {
    fetch: () => Promise.resolve({ ok: true, arrayBuffer: () => Promise.resolve(wasmBytes().buffer) }),
    decodeImage: async () => { envDecodeCalls += 1; return { image: {}, width: 2, height: 2 }; },
    createImageBitmap: async () => { bitmapCalls += 1; return { width: 2, height: 2 }; },
    Image: FakeImage,
    Blob,
  };
  const loader = createDocumentImageLoader({
    env,
    platform: { decodeImage: async () => { platformCalls += 1; throw boom; } },
  });
  await assert.rejects(loader.load(dataUrl, null), (err) => {
    assert.ok(err instanceof AirWebBootError);
    assert.equal(err.code, 'AIR_WEB_BOOT_IMAGE_DECODE_FAILED');
    assert.equal(err.cause, boom);
    return true;
  });
  assert.equal(platformCalls, 1);
  assert.equal(envDecodeCalls, 0, 'env.decodeImage fallback leg never invoked');
  assert.equal(bitmapCalls, 0, 'createImageBitmap fallback leg never invoked');
  assert.equal(imageCtorCalls, 0, '<img> element retry never constructed');

  // SVG decoder: env.createImageBitmap fails -> must NOT fall through to platform.decodeImage or <img>.
  platformCalls = 0;
  bitmapCalls = 0;
  const svgDecoder = createSvgImageDecoder({
    env: {
      Blob,
      Image: FakeImage,
      createImageBitmap: async () => { bitmapCalls += 1; throw new Error('blob bitmap rejected'); },
      decodeImage: async () => { platformCalls += 1; return { image: {}, width: 4, height: 4 }; },
    },
  });
  await assert.rejects(svgDecoder(dataUrl, { width: 16, height: 16 }), (err) => {
    assert.ok(err instanceof AirWebBootError);
    assert.equal(err.code, 'AIR_WEB_BOOT_IMAGE_DECODE_FAILED');
    assert.match(err.cause.message, /blob bitmap rejected/);
    return true;
  });
  assert.equal(bitmapCalls, 1);
  assert.equal(platformCalls, 0, 'platform.decodeImage fallback leg never invoked after createImageBitmap failure');
  assert.equal(imageCtorCalls, 0);
  assert.equal(svgDecoder.getStats().failed, 1);
  assert.match(svgDecoder.getStats().lastError, /blob bitmap rejected/);
});

test('fail-closed layout: fallback option is never invoked and rootFallback is never served; runtime/flush errors throw typed with cause', () => {
  const doc = {
    documentElement: { nodeType: 1, tagName: 'HTML' },
    body: { nodeType: 1, tagName: 'BODY' },
  };
  let fallbackCalls = 0;
  const fb = createLayoutFeedback({
    doc,
    getViewport: () => ({ width: 1280, height: 720 }),
    fallback: () => { fallbackCalls += 1; return { x: 0, y: 0, width: 99, height: 99 }; },
  });
  fb.attach();
  try {
    assert.equal(fb.getRect(doc.body), null, 'no root viewport fallback rect for missing body box');
    assert.equal(fallbackCalls, 0, 'injected fallback never called');
  } finally {
    fb.detach();
  }

  const boom = new Error('getLayoutBox crashed');
  const fb2 = createLayoutFeedback({ doc, getViewport: () => ({ width: 800, height: 600 }) });
  fb2.attachAssembly({ runtime: { getLayoutBox: () => { throw boom; } } });
  try {
    assert.throws(() => fb2.getRect(doc.body), (err) => {
      assert.equal(err.name, 'AirWebLayoutError');
      assert.equal(err.code, 'AIR_WEB_BOOT_LAYOUT_QUERY_FAILED');
      assert.equal(err.cause, boom);
      return true;
    });
  } finally {
    fb2.detach();
  }

  const flushBoom = new Error('flush exploded');
  const dirtyDoc = { hasPendingDirty: () => true };
  const fb3 = createLayoutFeedback({ doc: dirtyDoc, flushGeometry: () => { throw flushBoom; } });
  assert.throws(() => fb3.getRect({ nodeType: 1 }), (err) => {
    assert.equal(err.code, 'AIR_WEB_BOOT_LAYOUT_FLUSH_FAILED');
    assert.equal(err.cause, flushBoom);
    return true;
  });
});

test('fail-closed resourceTarget & hostile getters: exceptions propagate as typed errors, never swallowed to undefined/false', () => {
  const evil = new Proxy({}, {
    get() { throw new Error('proxy trap boom'); },
  });
  assert.throws(() => resourceTargetGet(evil, 'k'), (err) => {
    assert.ok(err instanceof AirWebBootError);
    assert.equal(err.code, 'AIR_WEB_BOOT_RESOURCE_TARGET_FAILED');
    assert.match(err.cause.message, /proxy trap boom/);
    return true;
  });
});

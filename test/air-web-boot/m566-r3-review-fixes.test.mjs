import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import { IMAGE_PAGE_BASE } from '../../src/air-assembly/image-resources.mjs';
import { buildRenderPlan } from '../../src/air-runtime/render-plan.mjs';
import {
  createFakeEnv,
  createFakeHost,
  createMockGL2,
  createRecordingEvaluator,
  createStubAssemblyFactory,
  readFontShaperWasm,
  utf8Bytes,
  readLayoutWasm,
} from './helpers.mjs';

const WASM = readFontShaperWasm();
const LAYOUT_WASM = readLayoutWasm();
const BASE = 'https://games.test/game/index.html';

async function flushAsync(turns = 16) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

function bytesResponse(bytes, status = 200) {
  const view = bytes instanceof Uint8Array ? bytes : utf8Bytes(String(bytes));
  const copy = view.slice();
  return {
    ok: status < 400,
    status,
    arrayBuffer: () => Promise.resolve(copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength)),
  };
}

function resourceEntry(map, key) {
  if (map instanceof Map) return map.get(key);
  return map && typeof map === 'object' ? map[key] : undefined;
}

function createStubBoot(options = {}) {
  const env = createFakeEnv().env;
  if (typeof options.fetch === 'function') env.fetch = options.fetch;
  if (typeof options.decodeImage === 'function') env.decodeImage = options.decodeImage;
  const stub = createStubAssemblyFactory(options.assemblyOptions || {});
  const boot = createAirGameBoot({
    env,
    baseUrl: options.baseUrl === undefined ? BASE : options.baseUrl,
    options: {
      html: options.html,
      mode: options.mode,
      evaluator: options.evaluator || createRecordingEvaluator().evaluate,
      ...(options.bootOptions || {}),
      deps: { createAssembly: stub, ...(options.deps || {}) },
    },
  });
  return { boot, env };
}

function createRealBoot(options = {}) {
  const gl = createMockGL2({});
  const env = createFakeEnv({ gl }).env;
  if (typeof options.fetch === 'function') env.fetch = options.fetch;
  if (typeof options.decodeImage === 'function') env.decodeImage = options.decodeImage;
  if (typeof options.createImageBitmap === 'function') env.createImageBitmap = options.createImageBitmap;
  const boot = createAirGameBoot({
    env,
    host: options.host || undefined,
    viewport: options.viewport || undefined,
    baseUrl: options.baseUrl === undefined ? BASE : options.baseUrl,
    shaperWasmBytes: WASM,
    options: {
      html: options.html,
      mode: options.mode,
      evaluator: options.evaluator || createRecordingEvaluator().evaluate,
      ...(options.bootOptions || {}),
    },
  });
  return { boot, env, gl };
}

function planForBoot(boot) {
  const handle = boot.runtimeHandle;
  const viewport = boot.viewport;
  return buildRenderPlan({
    root: handle.root,
    styleOf: (node) => (typeof handle.styleResolver.styleOf === 'function'
      ? handle.styleResolver.styleOf(node)
      : handle.styleResolver.resolveNode(node, { viewport })),
    layoutOf: (node) => handle.runtime.getLayoutBox(node),
    resourceMap: boot.resourceMap,
    viewport,
  });
}

function docDescriptor() {
  return {
    src: 'https://cdn.test/hero.png',
    decodeImage: () => ({ data: new Uint8Array(4 * 2 * 2), width: 2, height: 2 }),
  };
}

// ---------------------------------------------------------------------------
// Finding 1(a): <base href> transitions move <img src> in/out of a descriptor
// URL; the verbatim src key must follow the transition (doc <-> doc-alias).
// ---------------------------------------------------------------------------

test('m566 r3 Finding 1a: base change out of a descriptor URL rebinds the img src key to the document image', async () => {
  const fetchUrls = [];
  const html = '<html><head><base id="b" href="https://cdn.test/"></head><body><img id="pic" src="hero.png" style="width:20px;height:10px"></body></html>';
  const { boot } = createRealBoot({
    html,
    fetch(url) {
      fetchUrls.push(url);
      return Promise.resolve(bytesResponse(new Uint8Array([1, 2, 3])));
    },
    decodeImage: () => Promise.resolve({ image: { id: 'doc-hero' }, width: 8, height: 8 }),
    bootOptions: { images: [docDescriptor()] },
  });
  try {
    await boot.init();
    await flushAsync();
    assert.equal(boot.render(16).rendered, true);
    const descriptor = resourceEntry(boot.runtimeHandle.resourceMap, 'https://cdn.test/hero.png');
    assert.ok(descriptor, 'descriptor entry present');
    assert.equal(descriptor.page, IMAGE_PAGE_BASE);
    assert.equal(resourceEntry(boot.runtimeHandle.resourceMap, 'hero.png'), descriptor, 'initially the doc-alias binds the descriptor');
    assert.equal(planForBoot(boot).images[0].textureRef, IMAGE_PAGE_BASE, 'initial quad binds the descriptor texture');

    const baseEl = boot.doc.getElementById('b');
    baseEl.setAttribute('href', 'https://games.test/game/');
    await flushAsync();
    assert.equal(boot.render(32).rendered, true);

    const docEntry = resourceEntry(boot.runtimeHandle.resourceMap, 'hero.png');
    assert.ok(docEntry, 'hero.png key still published');
    assert.notEqual(docEntry, descriptor, 'hero.png key no longer points at the descriptor after the base change');
    assert.equal(docEntry.image.id, 'doc-hero', 'hero.png key now wraps the document image');
    assert.notEqual(docEntry.page, IMAGE_PAGE_BASE, 'document image got its own texture page');
    assert.equal(
      resourceEntry(boot.runtimeHandle.resourceMap, 'https://games.test/game/hero.png'),
      docEntry,
      'resolved alias follows the new document resource',
    );
    assert.equal(boot.resourceMap.has('https://cdn.test/hero.png'), true, 'descriptor raw key stays published');
    assert.equal(resourceEntry(boot.runtimeHandle.resourceMap, 'https://cdn.test/hero.png'), descriptor, 'descriptor entry itself untouched');
    const plan = planForBoot(boot);
    assert.equal(plan.images.length, 1);
    assert.equal(plan.images[0].textureRef, docEntry.page, 'quad now binds the document texture, not the stale descriptor');
    assert.equal(fetchUrls.includes('https://cdn.test/hero.png'), true, 'document image fetched against the old <base> at first');
    assert.equal(boot.getDiagnostics().imageResources.textures.uploaded, 1, 'exactly one document texture upload');
  } finally {
    boot.dispose();
  }
});

test('m566 r3 Finding 1a: base change into a descriptor URL rebinds the img src key to the descriptor', async () => {
  const fetchUrls = [];
  const html = '<html><head><base id="b" href="https://games.test/game/"></head><body><img id="pic" src="hero.png" style="width:20px;height:10px"></body></html>';
  const { boot } = createRealBoot({
    html,
    fetch(url) {
      fetchUrls.push(url);
      return Promise.resolve(bytesResponse(new Uint8Array([1, 2, 3])));
    },
    decodeImage: () => Promise.resolve({ image: { id: 'doc-hero' }, width: 8, height: 8 }),
    bootOptions: { images: [docDescriptor()] },
  });
  try {
    await boot.init();
    await flushAsync();
    assert.equal(boot.render(16).rendered, true);
    const descriptor = resourceEntry(boot.runtimeHandle.resourceMap, 'https://cdn.test/hero.png');
    assert.ok(descriptor, 'descriptor entry present');
    const initial = resourceEntry(boot.runtimeHandle.resourceMap, 'hero.png');
    assert.ok(initial, 'hero.png key published initially');
    assert.notEqual(initial, descriptor, 'initially hero.png is its own document resource');
    assert.equal(initial.image.id, 'doc-hero');
    const initialPage = initial.page;
    assert.equal(planForBoot(boot).images[0].textureRef, initialPage, 'initial quad binds the document texture');

    const baseEl = boot.doc.getElementById('b');
    baseEl.setAttribute('href', 'https://cdn.test/');
    await flushAsync();
    assert.equal(boot.render(32).rendered, true);

    assert.equal(resourceEntry(boot.runtimeHandle.resourceMap, 'hero.png'), descriptor, 'hero.png key now aliases the descriptor');
    assert.equal(resourceEntry(boot.runtimeHandle.resourceMap, 'https://cdn.test/hero.png'), descriptor, 'resolved key aliases the descriptor too');
    const plan = planForBoot(boot);
    assert.equal(plan.images.length, 1);
    assert.equal(plan.images[0].textureRef, IMAGE_PAGE_BASE, 'quad now binds the descriptor texture');
    assert.notEqual(plan.images[0].textureRef, initialPage, 'stale document page no longer bound');
    assert.equal(boot.getDiagnostics().imageResources.textures.uploaded, 1, 'no second document upload after the transition');
    assert.equal(fetchUrls.includes('https://games.test/game/hero.png'), true, 'initial document fetch used the old base');
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// Finding 1(b): descriptor-owned raw src keys never upload an unbindable
// resolved alias; the quad textureRef documents the intended binding.
// ---------------------------------------------------------------------------

test('m566 r3 Finding 1b: base-divergent img with descriptor-owned raw src binds the descriptor quad and uploads nothing extra', async () => {
  const fetchUrls = [];
  const html = '<html><head><base href="https://cdn.example.com/assets/"></head><body><img id="pic" src="hero.png" style="width:20px;height:10px"></body></html>';
  const { boot } = createRealBoot({
    html,
    fetch(url) {
      fetchUrls.push(url);
      return Promise.resolve(bytesResponse(new Uint8Array([1, 2, 3])));
    },
    decodeImage: () => Promise.resolve({ image: { id: 'doc-cdn' }, width: 8, height: 8 }),
    bootOptions: {
      layoutWasmBytes: LAYOUT_WASM,
      images: [{
        src: 'hero.png',
        decodeImage: () => ({ data: new Uint8Array(4 * 2 * 2), width: 2, height: 2 }),
      }],
    },
  });
  try {
    await boot.init();
    await flushAsync();
    assert.equal(boot.render(16).rendered, true);
    assert.deepEqual(fetchUrls, ['https://cdn.example.com/assets/hero.png'], 'document img still resolves against <base href>');
    const descriptor = resourceEntry(boot.runtimeHandle.resourceMap, 'hero.png');
    assert.ok(descriptor, 'descriptor raw key published');
    assert.equal(descriptor.page, IMAGE_PAGE_BASE);
    assert.equal(
      resourceEntry(boot.runtimeHandle.resourceMap, 'https://cdn.example.com/assets/hero.png'),
      undefined,
      'no resolved-alias entry: render-plan binds verbatim src, so it could never be reached',
    );
    const diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.textures.uploaded, 0, 'no unbindable texture page allocated');
    assert.equal(diag.resourceMap.syncedDoc, 0, 'no document resource synced under any key');
    const plan = planForBoot(boot);
    assert.equal(plan.images.length, 1, 'one image quad emitted');
    assert.equal(plan.images[0].textureRef, IMAGE_PAGE_BASE, 'quad textureRef is the descriptor page (verbatim src lookup)');
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// Finding 2: two same-turn <base href> writes must not serve a stale base to
// the second image load; timer ticks without <base> must not re-walk.
// ---------------------------------------------------------------------------

test('m566 r3 Finding 2: second same-turn <base href> write is honored by a later image load in the same turn', async () => {
  const fetchUrls = [];
  const html = '<html><head><base id="b" href="https://one.test/"></head><body><img id="p1" src="a.png"><img id="p2" src="b.png"></body></html>';
  const { boot } = createStubBoot({
    html,
    fetch(url) {
      fetchUrls.push(url);
      return Promise.resolve(bytesResponse(new Uint8Array([1])));
    },
    decodeImage: () => Promise.resolve({ image: { id: 'img' }, width: 4, height: 4 }),
  });
  try {
    await boot.init();
    await flushAsync();
    assert.equal(boot.render(16).rendered, true);
    assert.deepEqual([...fetchUrls].sort(), ['https://one.test/a.png', 'https://one.test/b.png'], 'initial loads use the first base');
    fetchUrls.length = 0;

    const baseEl = boot.doc.getElementById('b');
    const p1 = boot.doc.getElementById('p1');
    const p2 = boot.doc.getElementById('p2');
    baseEl.setAttribute('href', 'https://two.test/');
    p1.setAttribute('src', 'next1.png');
    await flushAsync(4);
    assert.equal(fetchUrls.includes('https://two.test/next1.png'), true, 'first load in the turn uses the intermediate base');
    baseEl.setAttribute('href', 'https://three.test/');
    p2.setAttribute('src', 'next2.png');
    await flushAsync();
    assert.equal(boot.render(32).rendered, true);
    assert.equal(fetchUrls.includes('https://three.test/next2.png'), true, 'second load uses the latest same-turn base, not the stale cached one');
    assert.equal(fetchUrls.includes('https://two.test/next2.png'), false, 'stale intermediate base never serves the second load');
    assert.equal(boot.getDiagnostics().imageResources.baseUrl.url, 'https://three.test/', 'cached base url reflects the final href');
  } finally {
    boot.dispose();
  }
});

test('m566 r3 Finding 2: textContent timer ticks with no <base> element cause zero base re-walks', async () => {
  const imgs = Array.from({ length: 20 }, (_, i) => `<img id="i${i}" src="t${i}.png" width="4" height="4">`).join('');
  const { boot } = createStubBoot({
    html: `<html><body><div id="timer">0</div>${imgs}</body></html>`,
    fetch: () => Promise.resolve(bytesResponse(new Uint8Array([1]))),
    decodeImage: () => Promise.resolve({ image: { id: 'img' }, width: 4, height: 4 }),
  });
  try {
    await boot.init();
    await flushAsync(40);
    assert.equal(boot.render(16).rendered, true);
    const resolvesBefore = boot.getDiagnostics().imageResources.baseUrl.resolves;
    const timer = boot.doc.getElementById('timer');
    for (let frame = 0; frame < 10; frame += 1) {
      timer.textContent = String(frame + 1);
      assert.ok(boot.render(32 + frame * 16));
    }
    assert.equal(
      boot.getDiagnostics().imageResources.baseUrl.resolves,
      resolvesBefore,
      'TEXT|CHILD_LIST ticks on a <base>-free document never re-walk for the base URL',
    );
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// Finding 3(a): viewport resize with @media-dependent SVG styles refreshes
// the SVG registry (resolver cache invalidated) so keys track the cascade.
// ---------------------------------------------------------------------------

test('m566 r3 Finding 3a: viewport resize refreshes @media-dependent svg resource keys', async () => {
  const html = [
    '<html><head><style>',
    'svg { color: rgb(255, 0, 0); }',
    '@media (max-width: 500px) { svg { color: rgb(0, 0, 255); } }',
    '</style></head><body>',
    '<svg id="icon" viewBox="0 0 12 12" style="width:12px;height:12px"><path d="M0 0h12v12z"/></svg>',
    '</body></html>',
  ].join('');
  const decodeInputs = [];
  const envBundle = createFakeEnv({ width: 1000, height: 800, dpr: 1 });
  const hostBundle = createFakeHost({ gl: envBundle.gl, width: 1000, height: 800, dpr: 1 });
  envBundle.env.createImageBitmap = (input) => {
    decodeInputs.push(input);
    return Promise.resolve({ image: { id: 'svg-bitmap' }, width: 24, height: 24 });
  };
  const boot = createAirGameBoot({
    env: envBundle.env,
    host: hostBundle.host,
    viewport: { width: 1000, height: 800, dpr: 1 },
    baseUrl: BASE,
    shaperWasmBytes: WASM,
    options: {
      html,
      evaluator: createRecordingEvaluator().evaluate,
    },
  });
  try {
    await boot.init();
    await flushAsync(30);
    assert.equal(boot.render(16).rendered, true);
    const keysBefore = [...boot.svgRegistry.resourceMap.keys()];
    assert.equal(keysBefore.length, 1, 'one svg resource at wide viewport');
    assert.match(keysBefore[0], /rgb\(255%2C%200%2C%200\)/, 'wide viewport uses the base svg color');
    const decodesBefore = decodeInputs.length;

    hostBundle.emitResize({ width: 400, height: 800, dpr: 1 });
    await flushAsync(30);
    const resized = boot.render(32);
    assert.equal(resized.rendered, false, 'media-dependent svg change gates a frame until decoded');
    assert.equal(resized.reason, 'images-pending');
    await flushAsync(30);
    assert.equal(boot.render(48).rendered, true, 'frame renders after the refreshed svg decodes');

    const keysAfter = [...boot.svgRegistry.resourceMap.keys()];
    assert.equal(keysAfter.length, 1, 'one svg resource after resize');
    assert.notEqual(keysAfter[0], keysBefore[0], 'svg key changed with the viewport cascade');
    assert.match(keysAfter[0], /rgb\(0%2C%200%2C%20255\)/, 'narrow viewport uses the @media svg color');
    assert.equal(decodeInputs.length > decodesBefore, true, 'refreshed svg entry was decoded');
    assert.equal(boot.resourceMap.has(keysBefore[0]), false, 'stale wide-viewport key pruned from the resource map');
    assert.equal(boot.resourceMap.has(keysAfter[0]), true, 'new narrow-viewport key published');
  } finally {
    boot.dispose();
  }
});

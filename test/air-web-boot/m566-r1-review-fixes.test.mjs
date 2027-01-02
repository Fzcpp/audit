import test from 'node:test';
import assert from 'node:assert/strict';

import { createSvgResolverBridge, resolveDocumentImageUrl } from '../../src/air-web-boot/images.mjs';
import { IMAGE_PAGE_BASE } from '../../src/air-assembly/image-resources.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { serializeSvgNode } from '../../src/air-svg/svg-serialize.mjs';
import { CORE_ABI_VERSION, loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  createInlineCoreAdapter,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  createValueCoreAdapter,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import {
  createFakeEnv,
  createMockGL2,
  createRecordingEvaluator,
  createStubAssemblyFactory,
  utf8Bytes,
} from './helpers.mjs';
import { createAirGameBoot, readCoreWasm } from './helpers.mjs';

const BASE = 'https://games.test/game/index.html';
const CORE_WASM = readCoreWasm();
// Kernel-only CSSOM (ADR-033): inline style writes and value parsing require
// the kernel inline/value core adapters bound before the resolver runs.
const CORE_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});
setInlineCoreAdapterProvider(createInlineCoreAdapter({
  exports: CORE_INSTANCE.exports,
  memory: CORE_INSTANCE.exports.memory,
}));
setValueCoreAdapterProvider(createValueCoreAdapter({
  exports: CORE_INSTANCE.exports,
  memory: CORE_INSTANCE.exports.memory,
}));

function extractStyleTexts(html) {
  const out = [];
  const re = /<style[^>]*>([\s\S]*?)<\/style>/gi;
  let match;
  while ((match = re.exec(String(html || ''))) !== null) out.push(match[1]);
  return out;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flushAsync(turns = 12) {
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

function createStubBoot(options = {}) {
  const envBundle = createFakeEnv();
  const env = envBundle.env;
  if (typeof options.fetch === 'function') env.fetch = options.fetch;
  if (typeof options.decodeImage === 'function') env.decodeImage = options.decodeImage;
  if (typeof options.createImageBitmap === 'function') env.createImageBitmap = options.createImageBitmap;
  if (options.Blob !== undefined) env.Blob = options.Blob;
  const stub = options.stubAssembly || createStubAssemblyFactory(options.assemblyOptions || {});
  const boot = createAirGameBoot({
    env,
    host: options.host,
    baseUrl: options.baseUrl === undefined ? BASE : options.baseUrl,
    shaperWasmBytes: options.shaperWasmBytes,    options: {
      html: options.html,
      mode: options.mode,
      evaluator: options.evaluator || createRecordingEvaluator().evaluate,
      coreWasm: readCoreWasm(),
      ...(options.bootOptions || {}),
      deps: { createAssembly: stub, ...(options.deps || {}) },
    },
  });
  return { boot, envBundle, stub, env };
}

function createRealBoot(options = {}) {
  const gl = options.gl || createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const env = envBundle.env;
  if (typeof options.fetch === 'function') env.fetch = options.fetch;
  if (typeof options.decodeImage === 'function') env.decodeImage = options.decodeImage;
  if (typeof options.createImageBitmap === 'function') env.createImageBitmap = options.createImageBitmap;
  if (options.Blob !== undefined) env.Blob = options.Blob;
  const html = options.html;
  const baked = bakeCssTextsToPrecompiledTable(extractStyleTexts(html));
  const boot = createAirGameBoot({
    env,
    baseUrl: options.baseUrl === undefined ? BASE : options.baseUrl,
    options: {
      html,
      mode: options.mode,
      evaluator: options.evaluator || createRecordingEvaluator().evaluate,
      // ADR-033 kernel-only final form: boot is fail-closed prebaked — inline
      // <style> texts are baked offline into APR1 v1 bytes, the @keyframes
      // sidecar rides `keyframes`, and the committed ABI 5 dist core is
      // supplied explicitly.
      precompiledRules: baked.bytes,
      keyframes: baked.keyframes,
      coreWasm: CORE_WASM,
      ...(options.bootOptions || {}),
    },
  });
  return { boot, envBundle, gl, env };
}

function resourceEntry(map, key) {
  if (map instanceof Map) return map.get(key);
  return map && typeof map === 'object' ? map[key] : undefined;
}

function kernelSvgView(rules, viewport) {
  const harness = createKernelTestHarness(rules);
  const resolveOptionsOf = (options) => ({
    viewport: options && options.viewport && typeof options.viewport === 'object'
      ? options.viewport
      : viewport,
    allowNodeErrors: true,
  });
  const rootOf = (node) => {
    let cur = node;
    let top = node;
    const seen = new Set();
    while (cur && typeof cur === 'object' && !seen.has(cur)) {
      seen.add(cur);
      top = cur;
      if (!cur.parentNode) break;
      cur = cur.parentNode;
    }
    return top;
  };
  return {
    get kernelFacade() { return harness.kernel; },
    resolveTree: (root, opts) => harness.resolveTree(root, resolveOptionsOf(opts)),
    resolveNode: (node, opts) => {
      harness.resolveTree(rootOf(node), resolveOptionsOf(opts));
      return harness.getStyleRecordV2(node);
    },
    resolvePseudo: (node, pseudo, opts) => {
      harness.resolveTree(rootOf(node), resolveOptionsOf(opts));
      return harness.getStyleRecordV2(node, pseudo);
    },
    getStyleRecordV2: (node, pseudo) => harness.getStyleRecordV2(node, pseudo),
    getStyleRecordV2SideTables: () => harness.getStyleRecordV2SideTables(),
    getComputedBox: (node, pseudo) => harness.getComputedBox(node, pseudo),
    getPseudoContent: (node, pseudo, opts) => harness.getPseudoContent(node, pseudo, resolveOptionsOf(opts)),
    getPseudoRules: (...args) => harness.getPseudoRules(...args),
    invalidate: () => 0,
    dispose: () => harness.dispose(),
  };
}

// ---------------------------------------------------------------------------
// P2-1: lazy live-node style bridge for the air-svg resource registry
// ---------------------------------------------------------------------------

test('m566 r1 P2-1: createSvgResolverBridge resolves the same-tree node through the injected kernel resolver', () => {
  const doc = buildDocumentFromHtml(
    '<html><head></head><body><svg class="icon" viewBox="0 0 24 24"><path class="paint" d="M0 0h24v24z"/></svg></body></html>',
  );
  const svg = doc.querySelector('svg');
  const viewport = { width: 100, height: 100, dpr: 1 };
  const resolver = kernelSvgView([
    { selector: '.icon', declarations: { color: 'rgb(10, 20, 30)' } },
    { selector: '.paint', declarations: { fill: '#00ff00' } },
  ], viewport);

  let available = false;
  const bridge = createSvgResolverBridge({
    getResolver: () => (available ? resolver : null),
    getResolveOptions: () => ({ viewport }),
  });

  assert.equal(bridge.resolveNode(svg), null, 'no resolver before the assembly exists');
  assert.deepEqual(bridge._rules, [], 'kernel resolver view exposes no JS rule list');
  assert.equal(bridge._cache.get(svg), undefined, 'kernel resolver view exposes no JS cache entry');
  assert.equal(bridge._cache instanceof Map, true, 'air-svg resolver-entry reader requires a Map cache');

  available = true;
  const record = bridge.resolveNode(svg);
  assert.ok(record, 'StyleRecord resolved once the resolver exists');
  assert.equal(record.length, 128, 'kernel-only resolver returns a 128-word StyleRecord v2 row');
  assert.equal(resolver.getStyleRecordV2(svg), record, 'same v2 row for the same live svg node');
  assert.equal(bridge._cache.get(svg), undefined, 'kernel v2 rows have no JS effective map entry');
  assert.equal(bridge._rules.length, 0, 'no JS rules surface on the kernel resolver view');

  const svgCore = loadCoreWasm({ wasmBytes: readCoreWasm(), abi: CORE_ABI_VERSION });
  const markup = serializeSvgNode(svg, { resolveStyle: bridge, svgCore });
  assert.match(markup, /<svg[^>]*color="rgb\(10, 20, 30\)"/);
  // StyleRecord v2 has no SVG fill carrier: the stylesheet fill declaration
  // cannot reach standalone SVG markup on the kernel-only path (finding
  // 20270101-wk-fma-41041); the cascade color still bakes.
  assert.match(markup, /<path[^>]*color="rgb\(10, 20, 30\)"/);
  resolver.dispose();
});

test('m566 r1 P2-1: createSvgResolverBridge returns null before a resolver exists and propagates throwing resolve options', () => {
  const doc = buildDocumentFromHtml('<html><body><svg viewBox="0 0 4 4"><rect width="1" height="1"/></svg></body></html>');
  const svg = doc.querySelector('svg');
  const viewportError = new Error('no viewport');
  let supplied = null;
  let throwOptions = true;
  const bridge = createSvgResolverBridge({
    getResolver: () => supplied,
    getResolveOptions: () => {
      if (throwOptions) throw viewportError;
      return { viewport: { width: 100, height: 100, dpr: 1 } };
    },
  });
  assert.equal(bridge.resolveNode(svg), null);
  assert.equal(bridge._cache.get(svg), undefined);
  assert.equal(bridge.resolveNode(null), null);
  supplied = kernelSvgView([{ selector: 'svg', declarations: { color: 'rgb(1, 2, 3)' } }], { width: 100, height: 100 });
  assert.throws(() => bridge.resolveNode(svg), (err) => err === viewportError, 'throwing getResolveOptions propagates without fallback');
  assert.equal(bridge.resolveNode(null), null, 'null node short-circuits before resolve options');
  throwOptions = false;
  const record = bridge.resolveNode(svg);
  assert.ok(record, 'same-tree node resolves once a resolver exists and options succeed');
  assert.equal(record.length, 128);
  assert.equal(supplied.getStyleRecordV2(svg), record);
  supplied.dispose();
});

test('m566 r1 P2-1: real AIR1 assembly bakes cascade colors and authored fills into inline SVG registry keys and decoded markup', async () => {
  const html = [
    '<html><head><style>',
    '.icon { color: rgb(255, 0, 0); }',
    '.icon-alt { color: rgb(0, 0, 255); }',
    '.paint { fill: #00ff00; }',
    '</style></head><body>',
    '<svg id="icon" class="icon" viewBox="0 0 12 12" style="width:12px;height:12px">',
    '<path class="paint" fill="#00ff00" d="M0 0h12v12z"/></svg>',
    '</body></html>',
  ].join('');
  const decodeInputs = [];
  const { boot } = createRealBoot({
    html,
    createImageBitmap(input) {
      decodeInputs.push(input);
      return Promise.resolve({ image: { id: 'svg-bitmap' }, width: 24, height: 24 });
    },
  });
  try {
    await boot.init();
    await flushAsync(16);
    assert.equal(boot.render(16).rendered, true);
    const keys = [...boot.svgRegistry.resourceMap.keys()];
    assert.equal(keys.length, 1);
    const svgKey = keys[0];
    assert.match(svgKey, /\|rgb\(255%2C%200%2C%200\)\|v\d+$/, 'cascade class color reaches the registry key');
    assert.equal(boot.svgRegistry.entries.get(svgKey).color, 'rgb(255, 0, 0)');
    assert.equal(decodeInputs.length, 1, 'deferred ensure decodes once with resolved styles (no un-styled double decode)');
    const markup = Buffer.from(decodeInputs[0]).toString('utf8');
    assert.match(markup, /<svg[^>]*color="rgb\(255, 0, 0\)"/);
    // StyleRecord v2 has no SVG fill word: a stylesheet `fill` declaration is
    // not representable on the kernel-only path, so the authored fill attribute
    // is preserved on the decoded markup while the cascade `color` is baked.
    assert.match(markup, /<path[^>]*fill="#00ff00"/);
    assert.match(markup, /<path[^>]*color="rgb\(255, 0, 0\)"/);
    const resource = resourceEntry(boot.runtimeHandle.resourceMap, svgKey);
    assert.ok(resource, 'styled svg resource visible in the runtime resourceMap');
    assert.equal(resource.color, undefined);
    assert.equal(resource.naturalWidth, 24);
    assert.equal(resource.textureRef >= IMAGE_PAGE_BASE + 0x10000, true);

    // A cascade-only class change must invalidate the registry signature and re-decode.
    // Kernel-only style resolution is frame-driven: converge the class
    // mutation through the runtime's synchronous pass so the kernel snapshot
    // carries the new cascade color, then mark the svg with a structural dirty
    // record so boot refreshes the registry against that fresh snapshot.
    const svg = boot.doc.getElementById('icon');
    svg.setAttribute('class', 'icon-alt');
    const sync = boot.runtimeHandle.runtime.ensureLayoutCurrent(24);
    assert.equal(sync.updated, true, 'class mutation converged synchronously');
    svg.setAttribute('data-svg-refresh', '1');
    const gated = boot.render(32);
    assert.equal(gated.rendered, false, 'styled svg re-decode holds the frame');
    assert.equal(gated.reason, 'images-pending');
    await flushAsync();
    assert.equal(boot.render(48).rendered, true);
    assert.equal(decodeInputs.length, 2);
    const keysAfter = [...boot.svgRegistry.resourceMap.keys()];
    assert.equal(keysAfter.length, 1);
    assert.match(keysAfter[0], /\|rgb\(0%2C%200%2C%20255\)\|v\d+$/, 'class change bumps the color key segment and version');
    assert.notEqual(keysAfter[0], svgKey);
    const markupAfter = Buffer.from(decodeInputs[1]).toString('utf8');
    assert.match(markupAfter, /<svg[^>]*color="rgb\(0, 0, 255\)"/);
    assert.match(markupAfter, /<path[^>]*color="rgb\(0, 0, 255\)"/);
    assert.equal(boot.resourceMap.has(svgKey), false, 'stale styled svg key pruned from resourceMap');
    assert.equal(boot.resourceMap.has(keysAfter[0]), true);
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// P2-2: cached document base URL with targeted invalidation
// ---------------------------------------------------------------------------

test('m566 r1 P2-2: clean frames never re-resolve the document base URL; base mutations invalidate the cache once', async () => {
  const fetchUrls = [];
  const html = '<html><head></head><body><img id="pic" src="hero.png" width="8" height="8"></body></html>';
  const { boot } = createStubBoot({
    html,
    fetch(url) {
      fetchUrls.push(url);
      return Promise.resolve(bytesResponse(new Uint8Array([1, 2, 3])));
    },
    decodeImage: () => Promise.resolve({ image: { id: 'img' }, width: 8, height: 8 }),
  });
  try {
    await boot.init();
    await flushAsync();
    assert.equal(boot.render(16).rendered, true);
    assert.deepEqual(fetchUrls, ['https://games.test/game/hero.png']);
    let diag = boot.getDiagnostics();
    const baseResolves = diag.imageResources.baseUrl.resolves;
    assert.equal(baseResolves >= 1, true, 'base resolved during init');
    assert.equal(diag.imageResources.baseUrl.url, BASE);

    for (let i = 0; i < 5; i += 1) assert.equal(boot.render(32 + i * 16).rendered, true);
    diag = boot.getDiagnostics();
    assert.equal(diag.imageResources.baseUrl.resolves, baseResolves, 'idle frames reuse the cached base URL');
    assert.equal(diag.imageResources.baseUrl.liveDocImages, 1);

    const base = boot.doc.createElement('base');
    base.setAttribute('href', 'https://cdn.test/');
    boot.doc.head.appendChild(base);
    assert.equal(boot.render(128).rendered, true);
    diag = boot.getDiagnostics();
    assert.equal(diag.imageResources.baseUrl.resolves, baseResolves + 1, 'head child-list dirty record invalidated the cache');
    assert.equal(diag.imageResources.baseUrl.url, 'https://cdn.test/');

    const pic = boot.doc.getElementById('pic');
    pic.setAttribute('src', 'next.png');
    await flushAsync();
    assert.equal(boot.render(144).rendered, true);
    assert.equal(fetchUrls[1], 'https://cdn.test/next.png', 'new relative src resolves against the mutated <base href>');
    diag = boot.getDiagnostics();
    assert.equal(diag.imageResources.baseUrl.resolves, baseResolves + 1, 'src change did not recompute the cached base');
    assert.equal(boot.resourceMap.has('https://cdn.test/next.png'), true);
    assert.equal(boot.resourceMap.has('https://games.test/game/next.png'), false);

    base.setAttribute('href', 'https://cdn2.test/assets/');
    assert.equal(boot.render(160).rendered, true);
    diag = boot.getDiagnostics();
    assert.equal(diag.imageResources.baseUrl.resolves, baseResolves + 2, 'base href attribute change invalidated the cache');
    assert.equal(diag.imageResources.baseUrl.url, 'https://cdn2.test/assets/');
    assert.equal(boot.resourceMap.has('https://cdn2.test/assets/next.png'), true);

    boot.doc.head.removeChild(base);
    assert.equal(boot.render(176).rendered, true);
    diag = boot.getDiagnostics();
    assert.equal(diag.imageResources.baseUrl.resolves, baseResolves + 3, 'base removal invalidated the cache');
    assert.equal(diag.imageResources.baseUrl.url, BASE);
    assert.equal(boot.resourceMap.has('https://games.test/game/next.png'), true);
    assert.equal(boot.resourceMap.has('https://cdn2.test/assets/next.png'), false);
  } finally {
    boot.dispose();
  }
});

test('m566 r1 P2-2: script-added base href is picked up for later image loads and base cache invalidation', async () => {
  const fetchUrls = [];
  const evaluator = createRecordingEvaluator({
    run(record) {
      if (!String(record.code).includes('add-base')) return undefined;
      const liveDoc = record.win.document;
      const base = liveDoc.createElement('base');
      base.setAttribute('href', 'https://script.test/');
      liveDoc.head.appendChild(base);
      const img = liveDoc.createElement('img');
      img.setAttribute('src', 'hero.png');
      liveDoc.body.appendChild(img);
      return undefined;
    },
  });
  const html = '<html><head></head><body><script>/* add-base */</script></body></html>';
  const { boot } = createStubBoot({
    html,
    evaluator: evaluator.evaluate,
    fetch(url) {
      fetchUrls.push(url);
      return Promise.resolve(bytesResponse(new Uint8Array([1])));
    },
    decodeImage: () => Promise.resolve({ image: { id: 'img' }, width: 6, height: 6 }),
  });
  try {
    await boot.init();
    await flushAsync();
    assert.deepEqual(fetchUrls, ['https://script.test/hero.png']);
    assert.equal(boot.render(16).rendered, true);
    assert.equal(boot.getDiagnostics().imageResources.baseUrl.url, 'https://script.test/');
    assert.equal(boot.resourceMap.has('https://script.test/hero.png'), true);
    assert.equal(boot.resourceMap.has('https://games.test/game/hero.png'), false);
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// P2-3: stale document-image resource keys are pruned; descriptor keys reserved resolved
// ---------------------------------------------------------------------------

test('m566 r1 P2-3: changing an img src or removing the img prunes stale resourceMap keys while the cache stays append-only', async () => {
  const html = '<html><body><img id="a" src="a.png"><img id="b" src="b.png"></body></html>';
  const { boot } = createStubBoot({
    html,
    fetch: () => Promise.resolve(bytesResponse(new Uint8Array([1, 2]))),
    decodeImage: () => Promise.resolve({ image: { id: 'img' }, width: 4, height: 4 }),
  });
  const resolved = (src) => resolveDocumentImageUrl(src, BASE);
  try {
    await boot.init();
    await flushAsync();
    assert.equal(boot.render(16).rendered, true);
    for (const key of ['a.png', 'b.png', resolved('a.png'), resolved('b.png')]) {
      assert.equal(boot.resourceMap.has(key), true, `initial key ${key} present`);
    }
    assert.equal(boot.resourceMap.size, 4);

    const a = boot.doc.getElementById('a');
    const b = boot.doc.getElementById('b');
    a.setAttribute('src', 'c.png');
    await flushAsync();
    assert.equal(boot.render(32).rendered, true);
    assert.equal(boot.resourceMap.has('a.png'), false, 'replaced raw src key pruned');
    assert.equal(boot.resourceMap.has(resolved('a.png')), false, 'replaced resolved alias pruned');
    assert.equal(boot.resourceMap.has('c.png'), true);
    assert.equal(boot.resourceMap.has(resolved('c.png')), true);
    assert.equal(boot.resourceMap.has('b.png'), true);
    assert.equal(boot.resourceMap.has(resolved('b.png')), true);
    assert.equal(boot.resourceMap.size, 4, 'three live images map to four keys');
    assert.equal(boot.doc.imageCache.has('a.png'), true, 'vnode imageCache remains append-only');

    b.parentNode.removeChild(b);
    assert.equal(boot.render(48).rendered, true);
    assert.equal(boot.resourceMap.has('b.png'), false, 'removed img raw key pruned');
    assert.equal(boot.resourceMap.has(resolved('b.png')), false, 'removed img alias pruned');
    assert.equal(boot.resourceMap.size, 2);
    const diag = boot.getDiagnostics();
    assert.equal(diag.imageResources.baseUrl.liveDocImages, 1);
    assert.equal(diag.imageResources.resourceMap.removed >= 4, true, 'pruned keys counted in diagnostics');
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(diag)));

    // Re-attaching an img with a previously loaded src reuses the cached decoded resource.
    a.setAttribute('src', 'a.png');
    assert.equal(boot.render(64).rendered, true);
    assert.equal(boot.resourceMap.has('a.png'), true);
    assert.equal(boot.resourceMap.has(resolved('a.png')), true);
  } finally {
    boot.dispose();
  }
});

test('m566 r1 P2-3: resolved descriptor URLs reserve the absolute img src form and alias doc images to the descriptor entry', async () => {
  const html = '<html><body><img id="pic" src="https://games.test/game/hero.png" style="width:20px;height:10px"></body></html>';
  const { boot } = createRealBoot({
    html,
    fetch: () => Promise.resolve(bytesResponse(new Uint8Array([1, 2, 3]))),
    decodeImage: () => Promise.resolve({ image: { id: 'doc-decode' }, width: 8, height: 8 }),
    bootOptions: {
      images: [{ src: 'hero.png' }],
      decodeImage: () => ({ data: new Uint8Array(4 * 2 * 2), width: 2, height: 2 }),
    },
  });
  try {
    await boot.init();
    await flushAsync(16);
    assert.equal(boot.render(16).rendered, true);
    const descriptor = resourceEntry(boot.runtimeHandle.resourceMap, 'hero.png');
    assert.ok(descriptor, 'descriptor entry published under its raw src');
    assert.equal(descriptor.page, IMAGE_PAGE_BASE);
    assert.equal(descriptor.image, undefined, 'descriptor entry was not shadowed');
    assert.equal(
      resourceEntry(boot.runtimeHandle.resourceMap, 'https://games.test/game/hero.png'),
      descriptor,
      'absolute img src aliases the descriptor entry instead of being omitted',
    );
    const diag = boot.getDiagnostics();
    assert.equal(diag.imageResources.resourceMap.syncedDoc, 0);
    assert.equal(diag.imageResources.resourceMap.aliasedDoc >= 1, true);
    assert.equal(diag.imageResources.textures.uploaded, 0, 'no duplicate document-image texture uploaded');
  } finally {
    boot.dispose();
  }
});

test('m566 r1 P2-3: relative descriptor src reserves its resolved URL against a relative img src duplicate', async () => {
  const html = '<html><body><img id="pic" src="hero.png" style="width:20px;height:10px"></body></html>';
  const { boot } = createRealBoot({
    html,
    fetch: () => Promise.resolve(bytesResponse(new Uint8Array([1, 2, 3]))),
    decodeImage: () => Promise.resolve({ image: { id: 'doc-decode' }, width: 8, height: 8 }),
    bootOptions: {
      images: [{ src: 'https://games.test/game/hero.png' }],
      decodeImage: () => ({ data: new Uint8Array(4 * 2 * 2), width: 2, height: 2 }),
    },
  });
  try {
    await boot.init();
    await flushAsync(16);
    assert.equal(boot.render(16).rendered, true);
    const descriptor = resourceEntry(boot.runtimeHandle.resourceMap, 'https://games.test/game/hero.png');
    assert.ok(descriptor, 'absolute descriptor entry published');
    assert.equal(descriptor.page, IMAGE_PAGE_BASE);
    assert.equal(boot.resourceMap.has('hero.png'), true, 'relative img src aliases the descriptor entry');
    assert.equal(resourceEntry(boot.runtimeHandle.resourceMap, 'hero.png'), descriptor);
    assert.equal(boot.getDiagnostics().imageResources.resourceMap.syncedDoc, 0);
    assert.equal(boot.getDiagnostics().imageResources.resourceMap.aliasedDoc >= 1, true);
    assert.equal(boot.getDiagnostics().imageResources.textures.uploaded, 0);
  } finally {
    boot.dispose();
  }
});

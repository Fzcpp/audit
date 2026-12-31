import test from 'node:test';
import assert from 'node:assert/strict';


import { createSvgResolverBridge, resolveDocumentImageUrl } from '../../src/air-web-boot/images.mjs';
import { IMAGE_PAGE_BASE } from '../../src/air-assembly/image-resources.mjs';
import { buildRenderPlan } from '../air-runtime/oracle/render-plan-oracle.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { StyleResolver } from '../../src/air-style/index.mjs';
import {
  createFakeEnv,
  createMockGL2,
  createRecordingEvaluator,
  createStubAssemblyFactory,
  readFontShaperWasm,
  utf8Bytes,
  readLayoutWasm,
} from './helpers.mjs';
import { createAirGameBoot } from './helpers.mjs';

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

// ---------------------------------------------------------------------------
// P2-1-new: descriptor-covered document images keep their DOM src render-plan quads
// ---------------------------------------------------------------------------

test('m566 r2 P2-1: all descriptor/img spelling combinations emit one render-plan image quad via aliased resourceMap keys', async () => {
  const cases = [
    {
      label: 'absolute img + relative descriptor',
      img: 'https://games.test/game/hero.png',
      descriptor: 'hero.png',
      keys: ['hero.png', 'https://games.test/game/hero.png'],
    },
    {
      label: 'relative img + absolute descriptor',
      img: 'hero.png',
      descriptor: 'https://games.test/game/hero.png',
      keys: ['https://games.test/game/hero.png', 'hero.png'],
    },
    {
      label: 'dot-relative img + relative descriptor',
      img: './hero.png',
      descriptor: 'hero.png',
      keys: ['hero.png', './hero.png', 'https://games.test/game/hero.png'],
    },
  ];
  for (const item of cases) {
    let descriptorDecodes = 0;
    const { boot } = createRealBoot({
      html: `<html><body><img id="pic" src="${item.img}" style="width:20px;height:10px"></body></html>`,
      fetch: () => Promise.resolve(bytesResponse(new Uint8Array([1, 2, 3]))),
      decodeImage: () => Promise.resolve({ image: { id: 'doc-decode' }, width: 8, height: 8 }),
      bootOptions: {
        images: [{
          src: item.descriptor,
          decodeImage: () => {
            descriptorDecodes += 1;
            return { data: new Uint8Array(4 * 2 * 2), width: 2, height: 2 };
          },
        }],
      },
    });
    try {
      await boot.init();
      await flushAsync();
      const rendered = boot.render(16);
      assert.equal(rendered.rendered, true, `${item.label}: frame renders`);
      assert.equal(descriptorDecodes, 1, `${item.label}: descriptor decoded once`);
      const plan = planForBoot(boot);
      assert.equal(plan.images.length, 1, `${item.label}: render plan emits one image quad for <img>`);
      const keys = [...boot.resourceMap.keys()].sort();
      assert.deepEqual(keys, item.keys.slice().sort(), `${item.label}: resourceMap keys`);
      const descriptor = resourceEntry(boot.runtimeHandle.resourceMap, item.descriptor);
      assert.ok(descriptor, `${item.label}: descriptor entry present`);
      assert.equal(descriptor.page, IMAGE_PAGE_BASE, `${item.label}: descriptor texture kept`);
      for (const key of item.keys) {
        assert.equal(resourceEntry(boot.runtimeHandle.resourceMap, key), descriptor, `${item.label}: key ${key} aliases descriptor entry`);
      }
      const diag = boot.getDiagnostics().imageResources;
      assert.equal(diag.resourceMap.syncedDoc, 0, `${item.label}: no duplicate document-image entry`);
      assert.equal(diag.resourceMap.aliasedDoc >= 1, true, `${item.label}: aliases counted`);
      assert.equal(diag.textures.uploaded, 0, `${item.label}: no duplicate texture upload`);
    } finally {
      boot.dispose();
    }
  }
});

test('m566 r2 P2-1: descriptors resolve against baseUrlResolved while document images use <base href>; aliases follow each URL', async () => {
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
    assert.deepEqual(fetchUrls, ['https://cdn.example.com/assets/hero.png'], 'document img resolves against <base href>');
    const descriptor = resourceEntry(boot.runtimeHandle.resourceMap, 'hero.png');
    assert.ok(descriptor, 'descriptor raw key published');
    assert.equal(descriptor.page, IMAGE_PAGE_BASE, 'descriptor decoded against baseUrlResolved');
    assert.equal(descriptor.image, undefined);
    // m566 r3 Finding 1(b): the render plan binds document images by their verbatim DOM src
    // ('hero.png'), which is descriptor-owned here, so the quad binds the descriptor texture.
    // Boot must not upload a second document texture under the <base>-resolved URL: no quad can
    // ever bind that key for this spelling, so the resolved alias is not published. (air-vnode
    // also keys doc.imageCache by raw src and never reloads on <base> change, so the skipped
    // upload would have wrapped the same cached bytes anyway.)
    const cdnEntry = resourceEntry(boot.runtimeHandle.resourceMap, 'https://cdn.example.com/assets/hero.png');
    assert.equal(cdnEntry, undefined, 'no unbindable resolved-alias upload when the raw src key is descriptor-owned');
    assert.equal(boot.resourceMap.has('https://games.test/game/hero.png'), false, 'descriptor was not reserved against the document <base>');
    const diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.textures.uploaded, 0, 'no second texture uploaded for the unbindable alias');
    const plan = planForBoot(boot);
    assert.equal(plan.images.length, 1, 'img still emits exactly one image quad');
    assert.equal(plan.images[0].textureRef, IMAGE_PAGE_BASE, 'quad binds the descriptor texture via the verbatim src key');
  } finally {
    boot.dispose();
  }
  const abs = createRealBoot({
    html,
    fetch: () => Promise.resolve(bytesResponse(new Uint8Array([1, 2, 3]))),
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
    await abs.boot.init();
    await flushAsync();
    const img = abs.boot.doc.getElementById('pic');
    img.setAttribute('src', 'https://games.test/game/hero.png');
    await flushAsync();
    assert.equal(abs.boot.render(16).rendered, true);
    const descriptor = resourceEntry(abs.boot.runtimeHandle.resourceMap, 'hero.png');
    assert.equal(
      resourceEntry(abs.boot.runtimeHandle.resourceMap, 'https://games.test/game/hero.png'),
      descriptor,
      'absolute img URL resolving to the descriptor decode URL aliases the descriptor entry even with <base href>',
    );
    assert.equal(abs.boot.getDiagnostics().imageResources.textures.uploaded, 0, 'no document texture when only the absolute descriptor URL is used');
    assert.equal(planForBoot(abs.boot).images.length, 1);
  } finally {
    abs.boot.dispose();
  }
});

test('m566 r2 P2-1: descriptor alias keys are pruned when the img src leaves the descriptor URL', async () => {
  const { boot } = createRealBoot({
    html: '<html><body><img id="pic" src="https://games.test/game/hero.png" style="width:20px;height:10px"></body></html>',
    fetch: () => Promise.resolve(bytesResponse(new Uint8Array([1, 2, 3]))),
    decodeImage: () => Promise.resolve({ image: { id: 'other-doc' }, width: 6, height: 6 }),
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
    assert.equal(boot.resourceMap.has('https://games.test/game/hero.png'), true, 'alias present initially');
    assert.equal(boot.resourceMap.has('hero.png'), true);
    const pic = boot.doc.getElementById('pic');
    pic.setAttribute('src', 'other.png');
    await flushAsync();
    assert.ok(boot.render(32).rendered);
    assert.equal(boot.resourceMap.has('https://games.test/game/hero.png'), false, 'stale descriptor alias pruned');
    assert.equal(boot.resourceMap.has('hero.png'), true, 'descriptor raw key stays');
    assert.equal(boot.resourceMap.has('other.png'), true);
    assert.equal(boot.resourceMap.has(resolveDocumentImageUrl('other.png', BASE)), true);
    assert.equal(boot.getDiagnostics().imageResources.resourceMap.removed >= 1, true);
    assert.equal(planForBoot(boot).images.length, 1, 'new img still renders an image quad');
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// P2-2-new: SVG refresh gating, reset-rule scan filtering, non-retaining bridge cache
// ---------------------------------------------------------------------------

test('m566 r2 P2-2: timer-only dirty frames skip svg refresh/signature work and stay within the frame budget', async () => {
  const icons = Array.from({ length: 24 }, (_, i) => (
    `<svg class="ic" viewBox="0 0 24 24" style="width:12px;height:12px"><path d="M0 0h${i + 1}v4z"/><g><circle cx="1" cy="1" r="1"/><rect width="2" height="2"/></g></svg>`
  )).join('');
  const rules = Array.from({ length: 300 }, (_, i) => (
    `.r${i} { color: rgb(${i % 255}, 0, 0); } .r${i} > span { margin: ${i % 4}px; padding: ${i % 3}px; }`
  )).join('\n');
  const html = `<html><head><style>${rules}</style></head><body><div id="timer">0</div>${icons}</body></html>`;
  const { boot } = createRealBoot({
    html,
    createImageBitmap: () => Promise.resolve({ image: { id: 'svg' }, width: 24, height: 24 }),
  });
  const previousStackTraceLimit = Error.stackTraceLimit;
  try {
    await boot.init();
    await flushAsync(30);
    assert.equal(boot.render(16).rendered, true);
    assert.equal(boot.svgRegistry.size(), 24);
    const registry = boot.svgRegistry;
    // Deterministic work counters (M1163). The M1136 same-process CPU-ratio
    // calibration still flaked on the shared 2-core CI runner (timer cpu
    // 65ms vs forced-refresh cpu 17ms; process.cpuUsage() includes concurrent
    // GC/JIT threads), so the wall/CPU ratio pass/fail gate is replaced by
    // exact work accounting. `registry.refresh` reconciles every registered
    // svg through signatureOf -> styleSignatureFor -> bridge resolveNode +
    // _cache.get per subtree node (24 svgs x 5 nodes = 120 bridge lookups
    // with the fixture below); a timer-only frame must pay zero of that
    // refresh work. The bridge reads the assembly resolver cache through
    // `cachedEntry` (images.mjs) once per svg-subtree node, while a timer
    // frame's own layout pipeline reads the same cache through resolver
    // internals — the counter therefore attributes a cache get to the bridge
    // only when its stack passes through `cachedEntry`, which the layout
    // path never does.
    const resolver = boot.runtimeHandle.styleResolver;
    const resolverCache = resolver._cache;
    const asmSvgSubtree = new Set();
    for (const asmNode of resolverCache.keys()) {
      if (!asmNode || typeof asmNode !== 'object' || asmNode.localName !== 'svg') continue;
      const stack = [asmNode];
      while (stack.length > 0) {
        const current = stack.pop();
        if (!current || typeof current !== 'object' || asmSvgSubtree.has(current)) continue;
        asmSvgSubtree.add(current);
        for (const child of current.childNodes || []) stack.push(child);
      }
    }
    assert.equal(asmSvgSubtree.size >= 24, true, `resolver cache exposes the 24 svg subtrees (got ${asmSvgSubtree.size} nodes)`);
    let svgCacheGets = 0;
    // M313: the bridge attribution only needs the immediate call frames
    // (`cache.get` <- `cachedEntry` <- `resolveEntry`); the default 10-frame
    // stack capture under node --test made the spy itself dominate the timer
    // loop, so cap the captured stack to those frames while the spy is active.
    Error.stackTraceLimit = 3;
    const originalCacheGet = resolverCache.get.bind(resolverCache);
    resolverCache.get = (node) => {
      const entry = originalCacheGet(node);
      if (asmSvgSubtree.has(node)) {
        const stackText = new Error().stack || '';
        if (stackText.includes('cachedEntry')) svgCacheGets += 1;
      }
      return entry;
    };
    let refreshCalls = 0;
    const originalRefresh = registry.refresh.bind(registry);
    registry.refresh = (...args) => {
      refreshCalls += 1;
      return originalRefresh(...args);
    };
    const keysBefore = [...registry.resourceMap.keys()].join('|');
    const decodedBefore = boot.getDiagnostics().imageResources.svg.decodedTotal;
    const timer = boot.doc.getElementById('timer');
    const frameMs = [];
    const timerSvgCacheBefore = svgCacheGets;
    for (let frame = 0; frame < 20; frame += 1) {
      timer.textContent = String(frame + 1);
      const t0 = performance.now();
      const result = boot.render(32 + frame * 16);
      frameMs.push(performance.now() - t0);
      assert.equal(result.rendered, true, `timer frame ${frame} renders`);
    }
    const avgMs = frameMs.reduce((sum, value) => sum + value, 0) / frameMs.length;
    // Loose smoke ceiling only (catches pathological O(N^2) hangs; CI jitter
    // on a shared runner must never fail this). The strict gates below are
    // the deterministic work counters.
    assert.equal(avgMs < 500, true, `timer frames stay below the loose 500ms smoke ceiling (timer wall avg=${avgMs.toFixed(2)}ms)`);
    assert.equal(refreshCalls, 0, 'timer-only dirty records do not refresh the svg registry');
    assert.equal(svgCacheGets, timerSvgCacheBefore, `timer-only frames perform zero svg-subtree resolver cache lookups (got ${svgCacheGets - timerSvgCacheBefore})`);
    assert.equal([...registry.resourceMap.keys()].join('|'), keysBefore, 'svg keys unchanged');
    assert.equal(boot.getDiagnostics().imageResources.svg.decodedTotal, decodedBefore, 'no svg re-decode');
    // Non-vacuity: the forced-refresh calibration must provably do the work
    // the timer loop skipped. Each registry.refresh() reconciles all 24 svgs
    // (summary.unchanged===24, nothing re-registered) and reads the resolver
    // cache once per svg-subtree node, so 2 refreshes must add >=240 svg
    // cache gets. If the boot gating regressed to refresh-on-timer-frame,
    // the timer-loop assertions above fail; if refresh stopped doing
    // signature work, this calibration fails.
    const forcedSummaries = [];
    const forcedMs = [];
    for (let frame = 0; frame < 2; frame += 1) {
      const t0 = performance.now();
      forcedSummaries.push(registry.refresh());
      forcedMs.push(performance.now() - t0);
    }
    assert.equal(refreshCalls, 2, 'forced-refresh calibration actually ran registry.refresh per iteration');
    assert.equal(forcedSummaries.every((summary) => summary && summary.unchanged === 24), true, `forced refresh reconciles all 24 svgs unchanged (${forcedSummaries.map((s) => s && s.unchanged).join(',')})`);
    assert.equal(svgCacheGets >= timerSvgCacheBefore + 240, true, `forced refresh performs per-svg signature work the timer loop skipped (timer svg cache gets=0, forced total=${svgCacheGets - timerSvgCacheBefore} for 2 refreshes; timer wall avg=${avgMs.toFixed(2)}ms, forced wall avg=${(forcedMs.reduce((sum, value) => sum + value, 0) / forcedMs.length).toFixed(2)}ms)`);
    registry.refresh = function (...args) {
      return originalRefresh(...args);
    };
    // One more timer frame after restoring the unwrapped refresh: still zero
    // refresh calls and zero svg-subtree lookups.
    const afterCalibSvgCacheBefore = svgCacheGets;
    timer.textContent = 'after-calibration';
    assert.equal(boot.render(11000).rendered, true, 'timer frame after calibration still renders');
    assert.equal(refreshCalls, 2, 'timer-only frame after calibration still skips registry.refresh');
    assert.equal(svgCacheGets, afterCalibSvgCacheBefore, 'timer-only frame after calibration still does zero svg-subtree resolver cache lookups');
  } finally {
    Error.stackTraceLimit = previousStackTraceLimit;
    boot.dispose();
  }
});

test('m566 r2 P2-2: live svg style bridge exposes only reset-relevant resolver rules to air-svg', () => {
  const doc = buildDocumentFromHtml('<html><body><svg class="ic" viewBox="0 0 10 10"><path class="p" d="M0 0h1v1z"/></svg></body></html>');
  const svg = doc.querySelector('svg');
  const path = doc.querySelector('path');
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.ic', declarations: { color: 'rgb(1, 2, 3)' } },
    { selector: '.p', declarations: { fill: '#00ff00', 'stroke-width': '2px' } },
  ]);
  const bridge = createSvgResolverBridge({
    getResolver: () => resolver,
    getResolveOptions: () => ({ viewport: { width: 10, height: 10, dpr: 1 } }),
  });
  assert.deepEqual(bridge._rules, [], 'normal stylesheet rules are not scanned per svg node');

  resolver.setRules([
    { selector: '.ic', declarations: { color: 'rgb(1, 2, 3)' } },
    { selector: '.p', declarations: { fill: 'inherit' } },
    { selector: '.p', declarations: { 'stroke-width': '2px' } },
    { selector: '.p', declarations: 'opacity: initial' },
    { selector: '.p', declarations: 'stroke: var(--ink)' },
  ]);
  const rules = bridge._rules;
  assert.equal(rules.length, 4, 'reset-capable rules are kept when a reset keyword exists');
  assert.equal(rules.every((rule) => rule.declarations.some((decl) => ['fill', 'stroke', 'opacity', 'fill-opacity', 'stroke-opacity', 'stroke-width'].includes(decl.prop))), true);
  assert.equal(rules.some((rule) => rule.declarations.some((decl) => decl.prop === 'color')), false, 'unrelated color rule dropped');

  resolver.setRules([
    { selector: '.ic', declarations: { color: 'rgb(1, 2, 3)' } },
    { selector: '.p', declarations: 'stroke-width: 3px !important' },
  ]);
  assert.equal(bridge._rules.length, 1, 'important reset-capable rule kept for inline reset precedence');
  assert.equal(bridge._rules[0].declarations[0].important, true);
  assert.ok(bridge.resolveNode(svg));
  assert.ok(bridge._cache.get(path) === undefined || bridge._cache.get(path).effective instanceof Map);
});

test('m566 r2 P2-2: live svg style bridge cache does not retain detached live nodes', () => {
  const doc = buildDocumentFromHtml('<html><body><div id="host"></div></body></html>');
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: 'path', declarations: { fill: 'red' } }]);
  const bridge = createSvgResolverBridge({
    getResolver: () => resolver,
    getResolveOptions: () => ({ viewport: { width: 100, height: 100, dpr: 1 } }),
  });
  assert.equal(bridge._cache instanceof Map, true, 'air-svg resolver-entry reader requires Map');
  const host = doc.getElementById('host');
  const svgNs = 'http://www.w3.org/2000/svg';
  for (let round = 0; round < 10; round += 1) {
    for (let i = 0; i < 50; i += 1) {
      const svg = doc.createElementNS(svgNs, 'svg');
      svg.setAttribute('viewBox', '0 0 4 4');
      const path = doc.createElementNS(svgNs, 'path');
      path.setAttribute('d', `M0 0h${i % 4 + 1}v1z`);
      svg.appendChild(path);
      host.appendChild(svg);
      assert.ok(bridge.resolveNode(svg), 'live node resolves through the bridge');
      bridge._cache.get(svg);
      bridge._cache.get(path);
    }
    assert.equal(bridge._cache.size, 0, `round ${round}: no live nodes accumulated in the cache`);
    host.innerHTML = '';
  }
  assert.equal(bridge._cache.size, 0, 'cache size stays zero after detaching every resolved subtree');
  assert.equal([...bridge._cache.keys()].length, 0);
  assert.equal(bridge._cache.has({}), false);
});

test('m566 r2 P2-2: svg refresh still runs for ancestor cascade changes, removals and newly inserted svgs', async () => {
  const html = [
    '<html><head><style>',
    '.wrap { color: rgb(255, 0, 0); }',
    '.wrap-blue { color: rgb(0, 0, 255); }',
    '</style></head><body>',
    '<div id="wrap" class="wrap"><svg id="icon" viewBox="0 0 12 12" style="width:12px;height:12px"><path d="M0 0h12v12z"/></svg></div>',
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
    await flushAsync();
    assert.equal(boot.render(16).rendered, true);
    assert.equal(decodeInputs.length, 1);
    const firstKey = [...boot.svgRegistry.resourceMap.keys()][0];
    assert.match(firstKey, /rgb\(255%2C%200%2C%200\)/);

    const wrap = boot.doc.getElementById('wrap');
    wrap.setAttribute('class', 'wrap-blue');
    const gated = boot.render(32);
    assert.equal(gated.rendered, false, 'ancestor class change invalidates the svg signature');
    assert.equal(gated.reason, 'images-pending');
    await flushAsync();
    assert.equal(boot.render(48).rendered, true);
    const secondKey = [...boot.svgRegistry.resourceMap.keys()][0];
    assert.notEqual(secondKey, firstKey);
    assert.match(secondKey, /rgb\(0%2C%200%2C%20255\)/);
    assert.equal(decodeInputs.length, 2);
    assert.equal(boot.resourceMap.has(firstKey), false, 'stale key pruned');

    const svgNs = 'http://www.w3.org/2000/svg';
    const extra = boot.doc.createElementNS(svgNs, 'svg');
    extra.setAttribute('viewBox', '0 0 8 8');
    extra.setAttribute('style', 'width:8px;height:8px');
    const rect = boot.doc.createElementNS(svgNs, 'rect');
    rect.setAttribute('width', '2');
    rect.setAttribute('height', '2');
    extra.appendChild(rect);
    boot.doc.body.appendChild(extra);
    assert.equal(boot.render(64).rendered, false, 'new svg registers and gates until decoded');
    await flushAsync();
    assert.equal(boot.render(80).rendered, true);
    assert.equal(boot.svgRegistry.size(), 2);

    const icon = boot.doc.getElementById('icon');
    icon.parentNode.removeChild(icon);
    assert.equal(boot.render(96).rendered, true);
    assert.equal(boot.svgRegistry.size(), 1, 'removed svg is dropped from the registry');
    assert.equal(boot.resourceMap.has(secondKey), false, 'removed svg resource pruned');
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// P2-3-new: base URL cache invalidation for nested base edits and pending dirty scans
// ---------------------------------------------------------------------------

test('m566 r2 P2-3: removing or moving a nested <base> invalidates the base cache for later image loads', async () => {
  const variants = [
    ['innerHTML clear', (doc, wrap, base) => { wrap.innerHTML = ''; }],
    ['textContent clear', (doc, wrap, base) => { wrap.textContent = ''; }],
    ['base.remove', (doc, wrap, base) => { base.remove(); }],
    ['wrap.removeChild', (doc, wrap, base) => { wrap.removeChild(base); }],
    ['move base into detached node', (doc, wrap, base) => { const detached = doc.createElement('div'); detached.appendChild(base); }],
  ];
  for (const [label, mutate] of variants) {
    const fetchUrls = [];
    const html = '<html><body><div id="w"><base href="https://one.test/"></div><img id="pic" src="a.png"></body></html>';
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
      assert.equal(fetchUrls[0], 'https://one.test/a.png', `${label}: nested base applied initially`);
      assert.equal(boot.getDiagnostics().imageResources.baseUrl.url, 'https://one.test/');
      const wrap = boot.doc.getElementById('w');
      const base = wrap.getElementsByTagName('base')[0];
      mutate(boot.doc, wrap, base);
      const pic = boot.doc.getElementById('pic');
      pic.setAttribute('src', 'next.png');
      await flushAsync();
      assert.equal(boot.render(32).rendered, true);
      assert.equal(fetchUrls[fetchUrls.length - 1], 'https://games.test/game/next.png', `${label}: next img uses the page base`);
      assert.equal(boot.getDiagnostics().imageResources.baseUrl.url, BASE, `${label}: cached base url refreshed`);
    } finally {
      boot.dispose();
    }
  }
});

test('m566 r2 P2-3: 200-img init bounds base DOM walks and a 50 img.src burst forces zero extra walks', async () => {
  const imgs = Array.from({ length: 200 }, (_, i) => `<img id="i${i}" src="i${i}.png" width="4" height="4">`).join('');
  const fetchUrls = [];
  const { boot } = createStubBoot({
    html: `<html><body>${imgs}</body></html>`,
    fetch(url) {
      fetchUrls.push(url);
      return Promise.resolve(bytesResponse(new Uint8Array([1])));
    },
    decodeImage: () => Promise.resolve({ image: { id: 'img' }, width: 4, height: 4 }),
  });
  try {
    await boot.init();
    await flushAsync(40);
    assert.equal(boot.render(16).rendered, true);
    let diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.baseUrl.liveDocImages, 200);
    assert.equal(diag.baseUrl.resolves <= 4, true, `init performs bounded base walks (got ${diag.baseUrl.resolves})`);
    assert.equal(fetchUrls.length, 200);
    const resolvesBefore = diag.baseUrl.resolves;

    for (let i = 0; i < 50; i += 1) {
      boot.doc.getElementById(`i${i}`).setAttribute('src', `burst${i}.png`);
    }
    await flushAsync(40);
    assert.equal(boot.render(32).rendered, true);
    diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.baseUrl.resolves, resolvesBefore, '50 synchronous img.src sets cause zero additional base walks');
    assert.equal(fetchUrls.includes('https://games.test/game/burst49.png'), true);
    assert.equal(boot.resourceMap.has('burst49.png'), true);
    assert.equal(boot.resourceMap.has('https://games.test/game/burst49.png'), true);
    assert.equal(boot.resourceMap.has('i0.png'), false, 'replaced src keys pruned');
  } finally {
    boot.dispose();
  }
});

// M821: assembly-only hosts emit inline `<svg>` quads (M809/M784 gap), and
// the M790 `text-overflow` forwarding chain stays pinned from the svg side.
//
// Before M821 `createAir1RuntimeAssembly` never created an svg registry,
// never stamped an `svgResourceOf` bridge, and never merged decoded svg
// resources into the render-plan `resourceMap`, so `air-runtime`'s M764
// svg emission had no bridge and every assembly-only host painted zero svg
// quads. The boot path (`air-web-boot`) already owned that wiring; M821
// mirrors it inside `air-assembly` (svg-resources.mjs + assembly.mjs).
//
// Chain pinned here, end to end:
//   inline `<svg>` in assembly html
//     -> assembly svg registry scan + decode (`platform.decodeImage`)
//     -> texture-pipeline upload under SVG_PAGE_BASE
//     -> merged `deps.resourceMap` entry + `svgResourceOf` bridge
//     -> render-plan TEXTURE_QUAD (params kind 4 = TEXTURE_QUAD, page stamped)
//     -> GL instanced draw carrying the svg texture page
//
// `options.svg: false` and explicit caller bridges keep the legacy
// bridge-less behaviour; decode failures fail closed (`SVG_DECODE_FAILED`)
// instead of presenting frames without the svg texture.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createAir1RuntimeAssembly } from './helpers.mjs';
import {
  SVG_PAGE_BASE,
  normalizeSvgOptions,
} from '../../src/air-assembly/svg-resources.mjs';
import { createFakePlatform, createMockGL2, readFontShaperWasm, buildTestTtf, decodeNewInstances } from './helpers.mjs';
import { installSvgCoreForTest } from './real-core-test-helper.mjs';

// M214/M318: production SVG serialization/registry routes through the unified
// core `air_svg_*` namespace; bind the committed unified core
// (`crates/audit-core/dist/audit_core.wasm`) via the shared test helper like boot.mjs.
installSvgCoreForTest();

const WASM = readFontShaperWasm();
const VP = { width: 300, height: 200, dpr: 1 };
const SVG_HTML = '<div><svg width="32" height="32" viewBox="0 0 32 32"><rect x="0" y="0" width="32" height="32" fill="#ff0000"/></svg><div>Hi</div></div>';
const SVG_CSS = 'svg{width:32px;height:32px}';

function buildAssembly(options = {}) {
  const gl = options.gl || createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: { ...VP },
    ...(options.platformOptions || {}),
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    fontBytes: buildTestTtf({ codePoints: [72, 105], advances: [1000, 1000] }),
    html: options.html || SVG_HTML,
    cssTexts: options.cssTexts === undefined ? [SVG_CSS] : options.cssTexts,
    svg: options.svg,
    svgResources: options.svgResources,
    svgResourceOf: options.svgResourceOf,
    resourceMap: options.resourceMap,
    layoutOptions: options.layoutOptions,
  });
  return { gl, platform, handle };
}

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // Ignore cleanup errors in tests that already asserted.
  }
}

// ---------------------------------------------------------------------------
// Unit: svg option normalization
// ---------------------------------------------------------------------------

test('M821 normalizeSvgOptions: default on, false disables, objects validated', () => {
  assert.deepEqual({ ...normalizeSvgOptions(undefined) }, {
    maxEntries: undefined, dpr: undefined, decodeTimeoutMs: undefined, decodeImage: null, timers: null,
  });
  assert.equal(normalizeSvgOptions(false), null);
  assert.equal(normalizeSvgOptions(true).decodeImage, null);
  const tuned = normalizeSvgOptions({ maxEntries: 8, dpr: 2, decodeTimeoutMs: 250 });
  assert.equal(tuned.maxEntries, 8);
  assert.equal(tuned.dpr, 2);
  assert.equal(tuned.decodeTimeoutMs, 250);
  assert.equal(normalizeSvgOptions({ decodeTimeoutMs: Infinity }).decodeTimeoutMs, undefined);
  assert.throws(() => normalizeSvgOptions({ maxEntries: 0 }), /maxEntries/);
  assert.throws(() => normalizeSvgOptions({ dpr: -1 }), /dpr/);
  assert.throws(() => normalizeSvgOptions({ decodeImage: 42 }), /decodeImage/);
  assert.throws(() => normalizeSvgOptions('yes'), /options\.svg/);
});

// ---------------------------------------------------------------------------
// Assembly playout: inline svg emits a textured quad
// ---------------------------------------------------------------------------

test('M821 assembly-only host emits one textured svg quad (no boot plan path)', async () => {
  const { gl, platform, handle } = buildAssembly();
  try {
    assert.ok(handle.svgResources, 'assembly svg loader is active by default');
    assert.equal(handle.svgState, 'pending');
    const ready = await handle.ready;
    assert.equal(ready.ok, true, `ready failed: ${ready.error && ready.error.message}`);
    assert.equal(handle.svgState, 'ready');
    assert.ok(platform.__state.decodeImageCalls.length >= 1,
      'svg markup was decoded through platform.decodeImage');
    const stats = handle.getStats();
    assert.equal(stats.svg.requested, 1);
    assert.equal(stats.svg.loaded, 1);
    assert.equal(stats.svg.pages.length, 1);
    assert.ok(stats.svg.pages[0] >= SVG_PAGE_BASE, 'svg texture lives in the reserved page space');

    const from = gl.state.draws.length;
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    const instances = decodeNewInstances(gl, from);
    // params[0] is the render kind (4 = TEXTURE_QUAD); params[1] is the page.
    const svgInstances = instances.filter((inst) => inst.params && inst.params[0] === 4);
    assert.equal(svgInstances.length, 1, 'exactly one svg texture quad');
    assert.equal(svgInstances[0].params[1], stats.svg.pages[0], 'quad binds the uploaded svg page');
    assert.deepEqual([...svgInstances[0].posSize], [0, 0, 32, 32]);
    const imageRuns = handle.diagnostics().renderedRuns.filter((run) => run.kind === 'image');
    assert.equal(imageRuns.length, 1, 'diagnostics report the svg as an image run');
    assert.deepEqual([...imageRuns[0].rect], [0, 0, 32, 32]);
  } finally {
    closeHandle(handle);
  }
});

test('M821 svgResourceOf bridge resolves the assembly svg node to its registry key', async () => {
  const { handle } = buildAssembly();
  try {
    assert.equal((await handle.ready).ok, true);
    const svgNode = [...handle.svgResources.registry.entries.values()][0].node;
    const key = handle.svgResources.svgResourceOf(svgNode);
    assert.equal(typeof key, 'string');
    assert.ok(key.startsWith('svg:'), `registry key shape: ${key}`);
    const resource = handle.resourceMap instanceof Map
      ? handle.resourceMap.get(key)
      : handle.resourceMap[key];
    assert.ok(resource, 'ready entry merged into the render-plan resourceMap');
    assert.equal(resource.textureRef, resource.page);
    assert.equal(handle.svgResources.svgResourceOf(handle.root), null, 'non-svg nodes resolve null');
  } finally {
    closeHandle(handle);
  }
});

test('M821 options.svg:false keeps the legacy bridge-less plan (zero svg quads)', async () => {
  const { gl, platform, handle } = buildAssembly({ svg: false });
  try {
    assert.equal(handle.svgResources, null);
    assert.equal(handle.svgState, 'none');
    assert.equal((await handle.ready).ok, true);
    assert.equal(platform.__state.decodeImageCalls.length, 0, 'no svg decode attempted');
    const from = gl.state.draws.length;
    assert.equal(handle.renderFrame(10).rendered, true);
    const svgInstances = decodeNewInstances(gl, from)
      .filter((inst) => inst.params && inst.params[0] === 4);
    assert.equal(svgInstances.length, 0, 'bridge-less host paints no svg quad');
  } finally {
    closeHandle(handle);
  }
});

test('M821 explicit caller svgResourceOf wins and suppresses the assembly registry', async () => {
  const callerKey = 'svg:caller-owned';
  const { handle } = buildAssembly({
    svgResourceOf: () => callerKey,
    resourceMap: {
      [callerKey]: {
        image: { src: 'caller' },
        width: 32,
        height: 32,
        naturalWidth: 32,
        naturalHeight: 32,
        src: callerKey,
        resourceId: callerKey,
        textureRef: 4242,
        page: 4242,
      },
    },
  });
  try {
    assert.equal(handle.svgResources, null, 'caller bridge suppresses assembly svg wiring');
    assert.equal((await handle.ready).ok, true);
    // The bridge rides on the effective resourceMap (the only channel
    // air-runtime forwards to buildRenderPlan).
    assert.equal(typeof handle.resourceMap.svgResourceOf, 'function');
    assert.equal(handle.resourceMap.svgResourceOf({}), callerKey);
    // The caller-owned page 4242 has no GL texture in this fixture, so the
    // frame fails closed on the missing binding — proof the plan actually
    // resolved the caller bridge to a textured quad (a bridge-less plan
    // would render the text-only frame successfully).
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, false);
    assert.match(String(result.error), /texture page 4242/);
    // The caller-owned page really is the one the plan binds.
    assert.equal(
      handle.resourceMap[callerKey].textureRef,
      4242,
      'caller resource entry is untouched by assembly wiring',
    );
  } finally {
    closeHandle(handle);
  }
});

test('M821 svg decode failure fails closed with SVG_DECODE_FAILED', async () => {
  const { handle } = buildAssembly({
    platformOptions: {
      decodeImage: () => Promise.reject(new Error('svg decode boom')),
    },
  });
  try {
    const ready = await handle.ready;
    assert.equal(ready.ok, false);
    assert.ok(ready.error, 'ready carries the svg failure');
    assert.equal(handle.svgState, 'failed');
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, false, 'frames fail closed instead of painting without the svg');
  } finally {
    closeHandle(handle);
  }
});

test('M821 pages without inline svg keep the default path byte-identical', async () => {
  const { platform, handle } = buildAssembly({
    html: '<div>Hi</div>',
    cssTexts: [],
  });
  try {
    // No sized inline svg in the doc: the wiring stays off entirely and the
    // handle keeps its pre-M821 shape (svgResources null, svg stats zeroed).
    assert.equal(handle.svgResources, null);
    assert.equal(handle.getStats().svg.requested, 0);
    assert.equal(handle.getStats().svg.state, 'none');
    assert.equal((await handle.ready).ok, true);
    assert.equal(platform.__state.decodeImageCalls.length, 0, 'nothing to decode');
    assert.equal(handle.renderFrame(10).rendered, true);
  } finally {
    closeHandle(handle);
  }
});

// ---------------------------------------------------------------------------
// Ellipsis cross-check (M790) from the svg host: the layout hook chain the
// svg wiring must not disturb. The full M790 suite stays in
// m790-text-overflow-ellipsis.test.mjs; here we pin that an assembly host
// carrying BOTH an inline svg and a text-overflow declaration still clamps
// the text box while emitting the svg quad.
// ---------------------------------------------------------------------------

test('M821+M790 host with svg and ellipsis clamps text and emits the svg quad', async () => {
  const { gl, handle } = buildAssembly({
    html: '<div><svg width="32" height="32" viewBox="0 0 32 32"><rect x="0" y="0" width="32" height="32" fill="#ff0000"/></svg><div class="c" style="width:60px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:10px">ABCDEFGHIJ</div></div>',
  });
  try {
    assert.equal((await handle.ready).ok, true);
    const from = gl.state.draws.length;
    assert.equal(handle.renderFrame(10).rendered, true);
    const svgInstances = decodeNewInstances(gl, from)
      .filter((inst) => inst.params && inst.params[0] === 4);
    assert.equal(svgInstances.length, 1, 'svg quad emitted alongside ellipsis text');
    // The text node box is clamped by the M790 hook chain.
    let textNode = null;
    (function walk(node) {
      if (!node || typeof node !== 'object' || textNode) return;
      if (node.nodeType === 3) { textNode = node; return; }
      for (const child of node.childNodes || []) walk(child);
    }(handle.root));
    assert.ok(textNode, 'text node found');
    const box = handle.runtime.getLayoutBox(textNode);
    assert.ok(box, 'text box exposed after frame');
    // The M790 clamp bounds the box to the 60px container; with the fixture
    // font (10px advances at 10px font-size) the truncated prefix + ellipsis
    // measures 55px, inside the container (the m790 suite pins the exact
    // 60px clamp with its deterministic measurer).
    assert.ok(box.w <= 60 && box.w > 0, `ellipsis clamp bounds the box to the container (w=${box.w})`);
    assert.ok(box.w < 80, 'full untruncated run width does not survive');
  } finally {
    closeHandle(handle);
  }
});

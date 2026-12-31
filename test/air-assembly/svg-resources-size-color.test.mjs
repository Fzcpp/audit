// M1374: svg-resources size/color contract, pure Node (no browser).
//
// Covers the render path `createAssemblySvgResources` -> registry ->
// serializer -> host decoder: intrinsic size derivation (explicit
// width/height, viewBox fallback, single-axis rescale, CSS-width
// upscale), fill/stroke/viewBox preservation in the shipped markup,
// per-node/per-color key separation (no color collision), degenerate
// decode reports failing closed, and texture-upload failures failing
// closed (never merging a pageless resource for the plan to draw at
// page 0).
import test from 'node:test';
import assert from 'node:assert/strict';

import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import {
  SVG_PAGE_BASE,
  createAssemblySvgResources,
  normalizeSvgOptions,
} from '../../src/air-assembly/svg-resources.mjs';
import { installSvgCoreForTest } from './real-core-test-helper.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import fs from 'node:fs';

// M214/M318: createAssemblySvgResources -> registry -> serializer route
// through the unified core `air_svg_*` namespace; bind the committed dist-v3
// core like boot.mjs (no JS serializer fallback exists).
installSvgCoreForTest();

// Kernel-only CSSOM: inline-style signatures route through the inline core
// adapter provider; bind it to the same committed dist-v5 core.
const SVG_INLINE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(fs.readFileSync(
    new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
  ))),
  {},
).exports;
const SVG_INLINE_CORE_ADAPTER = createInlineCoreAdapter({
  exports: SVG_INLINE_CORE_EXPORTS,
  memory: SVG_INLINE_CORE_EXPORTS.memory,
});
const priorInlineProvider = getInlineCoreAdapterProvider();
setInlineCoreAdapterProvider(SVG_INLINE_CORE_ADAPTER);
test.after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
});

function markupOf(dataUrl) {
  return decodeURIComponent(dataUrl.slice('data:image/svg+xml;charset=utf-8,'.length));
}

function buildLoader(html, opts = {}) {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  host.innerHTML = html;
  doc.body.appendChild(host);
  const calls = [];
  const pipeline = opts.pipeline || {
    created: [],
    createImageTexture(spec) { this.created.push(spec); return spec; },
  };
  const decodeImage = opts.decodeImage || (async (src, meta) => {
    calls.push({ src, meta, markup: markupOf(src) });
    return { image: `img:${calls.length}`, width: meta.width, height: meta.height };
  });
  const loader = createAssemblySvgResources({
    doc,
    styleResolver: opts.styleResolver,
    texturePipeline: pipeline,
    decodeImage,
    svgOptions: opts.svgOptions,
    viewport: opts.viewport,
  });
  return { doc, host, calls, pipeline, loader };
}

function entriesOf(loader) {
  return [...loader.registry.entries.values()];
}

function mergedKeys(loader) {
  return loader.resourceMap instanceof Map
    ? [...loader.resourceMap.keys()]
    : Object.keys(loader.resourceMap);
}

test('M1374 size: explicit width/height 32 with viewBox 24 rasterizes 32x32', async () => {
  const { calls, pipeline, loader } = buildLoader(
    '<svg width="32" height="32" viewBox="0 0 24 24"><path d="M1 1h5" fill="#f00"/></svg>',
  );
  try {
    const summary = await loader.load();
    assert.equal(summary.ok, true);
    assert.equal(summary.error, 0);
    const [entry] = entriesOf(loader);
    assert.equal(entry.width, 32);
    assert.equal(entry.height, 32);
    assert.equal(entry.status, 'ready');
    assert.deepEqual(calls.map((c) => c.meta), [{ width: 32, height: 32, dpr: 1 }]);
    assert.match(calls[0].markup, /width="32" height="32" viewBox="0 0 24 24"/);
    assert.equal(pipeline.created.length, 1);
    assert.equal(pipeline.created[0].page, SVG_PAGE_BASE);
    assert.equal(pipeline.created[0].width, 32);
    assert.equal(pipeline.created[0].height, 32);
    const key = loader.svgResourceOf(entry.node);
    assert.equal(typeof key, 'string');
    const resource = loader.resourceMap[key];
    assert.equal(resource.textureRef, SVG_PAGE_BASE);
    assert.equal(resource.page, SVG_PAGE_BASE);
    assert.equal(resource.width, 32);
    assert.equal(resource.height, 32);
  } finally {
    loader.dispose();
  }
});

test('M1374 size: viewBox-only 64x32 (no width/height) yields non-zero 64x32 raster', async () => {
  const { calls, loader } = buildLoader(
    '<svg viewBox="0 0 64 32"><path d="M1 1h5" fill="#f00"/></svg>',
  );
  try {
    const summary = await loader.load();
    assert.equal(summary.ok, true);
    const [entry] = entriesOf(loader);
    assert.equal(entry.width, 64);
    assert.equal(entry.height, 32);
    assert.ok(entry.width > 0 && entry.height > 0, 'non-zero positive size');
    assert.deepEqual(calls.map((c) => c.meta), [{ width: 64, height: 32, dpr: 1 }]);
    assert.match(calls[0].markup, /viewBox="0 0 64 32"/);
    assert.match(calls[0].markup, /width="64" height="32"/);
  } finally {
    loader.dispose();
  }
});

test('M1374 size: single authored width rescales through the viewBox aspect', async () => {
  const { calls, loader } = buildLoader(
    '<svg width="32" viewBox="0 0 64 32"><path d="M1 1h5" fill="#f00"/></svg>',
  );
  try {
    await loader.load();
    const [entry] = entriesOf(loader);
    assert.equal(entry.width, 32);
    assert.equal(entry.height, 16);
    assert.deepEqual(calls.map((c) => c.meta), [{ width: 32, height: 16, dpr: 1 }]);
  } finally {
    loader.dispose();
  }
});

test('M1374 size: definite CSS width upscales a viewBox-only svg (never downscales)', async () => {
  const { calls, loader } = buildLoader(
    '<svg viewBox="0 0 64 32" style="width:128px"><path d="M1 1h5" fill="#f00"/></svg>',
  );
  try {
    await loader.load();
    const [entry] = entriesOf(loader);
    assert.equal(entry.width, 128);
    assert.equal(entry.height, 64);
    assert.deepEqual(calls.map((c) => c.meta), [{ width: 128, height: 64, dpr: 1 }]);
  } finally {
    loader.dispose();
  }
});

test('M1374 size: stylesheet CSS width via resolver upscales; CSS height-only keeps viewBox size', async () => {
  const resolver = createKernelTestHarness([{ selector: '.logo', declarations: { width: '128px' } }]);
  const wide = buildLoader(
    '<svg class="logo" viewBox="0 0 64 32"><path d="M1 1h5" fill="#f00"/></svg>',
    { styleResolver: resolver },
  );
  try {
    wide.doc.documentElement && resolver.resolveTree(wide.doc.documentElement, { viewport: { width: 300, height: 200 } });
    await wide.loader.load();
    const [entry] = entriesOf(wide.loader);
    assert.equal(entry.width, 128);
    assert.equal(entry.height, 64);
  } finally {
    wide.loader.dispose();
    resolver.dispose();
  }

  const resolver2 = createKernelTestHarness([{ selector: '.tall', declarations: { height: '128px' } }]);
  const tall = buildLoader(
    '<svg class="tall" viewBox="0 0 64 32"><path d="M1 1h5" fill="#f00"/></svg>',
    { styleResolver: resolver2 },
  );
  try {
    tall.doc.documentElement && resolver2.resolveTree(tall.doc.documentElement, { viewport: { width: 300, height: 200 } });
    await tall.loader.load();
    const [entry] = entriesOf(tall.loader);
    // svgCssWidthPxOf only reads `width`: a height-only declaration
    // keeps the intrinsic viewBox size (documented contract).
    assert.equal(entry.width, 64);
    assert.equal(entry.height, 32);
  } finally {
    tall.loader.dispose();
    resolver2.dispose();
  }
});

test('M1374 size: percentage width/height attrs fall back to the viewBox size', async () => {
  const { calls, loader } = buildLoader(
    '<svg width="100%" height="100%" viewBox="0 0 24 24"><path d="M1 1h5" fill="#f00"/></svg>',
  );
  try {
    const summary = await loader.load();
    assert.equal(summary.ok, true);
    const [entry] = entriesOf(loader);
    assert.equal(entry.width, 24);
    assert.equal(entry.height, 24);
    assert.deepEqual(calls.map((c) => c.meta), [{ width: 24, height: 24, dpr: 1 }]);
  } finally {
    loader.dispose();
  }
});

test('M1374 size: no size source at all fails closed (BAD_DIMENSIONS, no decode)', async () => {
  const { calls, loader } = buildLoader(
    '<svg><path d="M1 1h5" fill="#f00"/></svg>',
  );
  try {
    const summary = await loader.load();
    assert.equal(summary.ok, false);
    assert.equal(summary.error, 1);
    assert.equal(calls.length, 0, 'never decodes a 0x0 raster');
    const [entry] = entriesOf(loader);
    assert.equal(entry.status, 'error');
    assert.equal(entry.width, null);
    assert.equal(entry.height, null);
    assert.equal(entry.error.code, 'BAD_DIMENSIONS');
    const failure = loader.failure();
    assert.ok(failure);
    assert.equal(failure.code, AIR_ASSEMBLY_ERROR.SVG_DECODE_FAILED);
  } finally {
    loader.dispose();
  }
});

test('M1374 size: fractional viewBox keeps a positive rounded raster', async () => {
  const { calls, loader } = buildLoader(
    '<svg viewBox="0 0 34.2 18.7"><path d="M1 1h5" fill="#f00"/></svg>',
  );
  try {
    await loader.load();
    const [entry] = entriesOf(loader);
    assert.equal(entry.width, 34.2);
    assert.equal(entry.height, 18.7);
    assert.deepEqual(calls.map((c) => c.meta), [{ width: 34, height: 19, dpr: 1 }]);
  } finally {
    loader.dispose();
  }
});

test('M1374 color: path fill/stroke attributes and root viewBox survive serialization', async () => {
  const { calls, loader } = buildLoader(
    '<svg viewBox="0 0 24 24" width="32" height="32">'
      + '<path d="M2 2h9" fill="#00ff00" stroke="#0000ff" stroke-width="2"/></svg>',
  );
  try {
    await loader.load();
    assert.equal(calls.length, 1);
    assert.match(calls[0].markup, /viewBox="0 0 24 24"/);
    assert.match(
      calls[0].markup,
      /<path d="M2 2h9" fill="#00ff00" stroke="#0000ff" stroke-width="2"\/>/,
    );
  } finally {
    loader.dispose();
  }
});

test('M1374 color: two svgs differing only by fill produce distinct keys, decodes and pages', async () => {
  const { calls, pipeline, loader } = buildLoader(
    '<svg viewBox="0 0 24 24"><path d="M1 1h5" fill="#111111"/></svg>'
      + '<svg viewBox="0 0 24 24"><path d="M1 1h5" fill="#222222"/></svg>',
  );
  try {
    const summary = await loader.load();
    assert.equal(summary.ok, true);
    const entries = entriesOf(loader);
    assert.equal(entries.length, 2);
    const keys = entries.map((e) => e.key);
    assert.notEqual(keys[0], keys[1], 'no color collision on registry keys');
    assert.equal(calls.length, 2, 'each color decodes separately');
    assert.match(calls[0].markup, /fill="#111111"/);
    assert.match(calls[1].markup, /fill="#222222"/);
    assert.equal(pipeline.created.length, 2);
    assert.notEqual(pipeline.created[0].page, pipeline.created[1].page);
    assert.deepEqual(mergedKeys(loader).sort(), [...keys].sort());
    for (const entry of entries) {
      const resource = loader.resourceMap[entry.key];
      assert.ok(resource, `merged resource for ${entry.key}`);
      assert.equal(resource.page, entry.page);
    }
  } finally {
    loader.dispose();
  }
});

test('M1374 color: currentColor with different root colors keys and bakes distinctly', async () => {
  const { calls, loader } = buildLoader(
    '<svg viewBox="0 0 24 24" style="color:#111111"><path d="M1 1h5" fill="currentColor"/></svg>'
      + '<svg viewBox="0 0 24 24" style="color:#222222"><path d="M1 1h5" fill="currentColor"/></svg>',
  );
  try {
    await loader.load();
    const entries = entriesOf(loader);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].color, '#111111');
    assert.equal(entries[1].color, '#222222');
    assert.notEqual(entries[0].key, entries[1].key);
    assert.match(calls[0].markup, /fill="#111111"/);
    assert.match(calls[1].markup, /fill="#222222"/);
    assert.equal(calls.length, 2);
  } finally {
    loader.dispose();
  }
});

test('M1374 color: identical svgs share one decode but keep distinct node keys/pages', async () => {
  const { calls, pipeline, loader } = buildLoader(
    '<svg viewBox="0 0 24 24"><path d="M1 1h5" fill="#f00"/></svg>'
      + '<svg viewBox="0 0 24 24"><path d="M1 1h5" fill="#f00"/></svg>',
  );
  try {
    await loader.load();
    const entries = entriesOf(loader);
    assert.equal(entries.length, 2);
    assert.notEqual(entries[0].key, entries[1].key, 'per-node identity token');
    assert.equal(calls.length, 1, 'identical markup/size/color shares the raster');
    assert.equal(pipeline.created.length, 2);
    assert.notEqual(pipeline.created[0].page, pipeline.created[1].page);
  } finally {
    loader.dispose();
  }
});

test('M1374 decode: a 0x0 bitmap report fails closed instead of uploading a blank page', async () => {
  const { pipeline, loader } = buildLoader(
    '<svg width="32" height="32" viewBox="0 0 24 24"><path d="M1 1h5" fill="#f00"/></svg>',
    { decodeImage: async () => ({ image: 'blank', width: 0, height: 0 }) },
  );
  try {
    const summary = await loader.load();
    assert.equal(summary.ok, false);
    assert.equal(loader.getStats().error, 1);
    assert.equal(pipeline.created.length, 0, 'no texture uploaded for a degenerate bitmap');
    assert.equal(loader.failure()?.code, AIR_ASSEMBLY_ERROR.SVG_DECODE_FAILED);
  } finally {
    loader.dispose();
  }
});

test('M1374 upload: pipeline throw fails closed — pageless resource never merges', async () => {
  const pipeline = {
    created: [],
    fail: true,
    createImageTexture(spec) {
      this.created.push(spec);
      if (this.fail) throw new Error('gl upload boom');
      return spec;
    },
  };
  const { loader } = buildLoader(
    '<svg width="32" height="32" viewBox="0 0 24 24"><path d="M1 1h5" fill="#f00"/></svg>',
    { pipeline },
  );
  try {
    const summary = await loader.load();
    assert.equal(summary.ok, false, 'load reports the upload failure');
    assert.equal(summary.uploadFailed, 1);
    const stats = loader.getStats();
    assert.equal(stats.uploadFailed, 1);
    assert.equal(stats.pages.length, 0);
    const failure = loader.failure();
    assert.ok(failure, 'failure() fails frames closed');
    assert.equal(failure.code, AIR_ASSEMBLY_ERROR.SVG_DECODE_FAILED);
    assert.match(failure.message, /gl upload boom/);
    const [entry] = entriesOf(loader);
    assert.equal(entry.status, 'ready', 'decode itself succeeded');
    assert.equal(loader.resourceMap[entry.key], undefined,
      'pageless resource stays out of the render-plan map (no page-0 quad)');
    // The failed page id was not burned: once the pipeline recovers,
    // the next sync uploads at the same first page and the failure clears.
    pipeline.fail = false;
    const synced = loader.sync();
    assert.equal(synced.ok, true);
    assert.equal(loader.failure(), null);
    const uploaded = pipeline.created[pipeline.created.length - 1];
    assert.equal(uploaded.page, SVG_PAGE_BASE);
    assert.ok(loader.resourceMap[entry.key], 'resource merges after successful retry');
    assert.equal(loader.resourceMap[entry.key].page, SVG_PAGE_BASE);
  } finally {
    loader.dispose();
  }
});

test('M1374 dpr: viewport dpr supplies the default raster dpr; explicit svg dpr wins', async () => {
  const html = '<svg width="32" height="32" viewBox="0 0 24 24"><path d="M1 1h5" fill="#f00"/></svg>';

  const hiDpr = buildLoader(html, { viewport: { width: 800, height: 600, dpr: 2 } });
  try {
    await hiDpr.loader.load();
    const [entry] = entriesOf(hiDpr.loader);
    assert.equal(entry.dpr, 2);
    assert.deepEqual(hiDpr.calls.map((c) => c.meta), [{ width: 64, height: 64, dpr: 2 }]);
    assert.match(hiDpr.calls[0].markup, /width="64" height="64"/);
  } finally {
    hiDpr.loader.dispose();
  }

  const explicit = buildLoader(html, {
    viewport: { width: 800, height: 600, dpr: 2 },
    svgOptions: normalizeSvgOptions({ dpr: 3 }),
  });
  try {
    await explicit.loader.load();
    const [entry] = entriesOf(explicit.loader);
    assert.equal(entry.dpr, 3);
    assert.deepEqual(explicit.calls.map((c) => c.meta), [{ width: 96, height: 96, dpr: 3 }]);
  } finally {
    explicit.loader.dispose();
  }
});

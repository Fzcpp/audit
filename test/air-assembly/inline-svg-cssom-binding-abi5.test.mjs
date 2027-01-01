// M166 INLREG: inline core adapter binding for SVG cssText serialization.
//
// `createAssemblySvgResources` builds an air-svg registry whose style signature
// reads `VStyleDeclaration.cssText`, which is kernel-only (no JS serializer
// fallback). A host that configured the SVG core via `configureSvgCore` but did
// not manually install an inline core provider beforehand must still construct
// the loader, serialize inline CSSOM `cssText`, and decode inline SVG cleanly.
// The loader installs the inline provider from the configured SVG core for its
// own lifetime and restores the previous provider on dispose() (and on a
// construction failure). An explicit `inlineCore: null` leaves the provider
// untouched so CSSOM stays fail-closed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { createFakePlatform, createMockGL2 } from './helpers.mjs';
import {
  InlineCoreAdapterError,
  getInlineCoreAdapterProvider,
  resolveInlineCoreAdapter,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  clearConfiguredSvgCore,
  configureSvgCore,
} from '../../src/air-svg/svg-core-adapter.mjs';
import { createSvgResourceRegistry } from '../../src/air-svg/registry.mjs';
import {
  SVG_PAGE_BASE,
  createAssemblySvgResources,
  normalizeSvgOptions,
} from '../../src/air-assembly/svg-resources.mjs';

const WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const wasmBytes = new Uint8Array(fs.readFileSync(WASM_URL));
const wasmInstance = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {});
const wasmExports = wasmInstance.exports;
const unifiedCore = loadCoreWasm({ wasmBytes, abi: 5 });

// Markup carries no inline `style` attribute: parsing an inline style needs the
// kernel provider, and these tests deliberately start with no provider bound.
const SVG_HTML = '<svg width="32" height="32" viewBox="0 0 32 32">'
  + '<rect width="32" height="32" fill="#ff0000"/></svg>';

const initialProvider = getInlineCoreAdapterProvider();

test.afterEach(() => {
  setInlineCoreAdapterProvider(initialProvider);
  clearConfiguredSvgCore();
});

function configureCore() {
  configureSvgCore({
    exports: wasmExports,
    memory: wasmExports.memory,
    capabilities: wasmExports.air_core_capabilities() >>> 0,
  });
}

function buildDoc(html = SVG_HTML) {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  host.innerHTML = html;
  doc.body.appendChild(host);
  return doc;
}

function buildLoader(doc, extra = {}) {
  const decoded = [];
  const pipeline = {
    created: [],
    createImageTexture(spec) { this.created.push(spec); return spec; },
  };
  const loader = createAssemblySvgResources({
    doc,
    texturePipeline: pipeline,
    decodeImage: async (src, meta) => {
      decoded.push({ src, meta });
      return { image: `img:${decoded.length}`, width: meta.width, height: meta.height };
    },
    viewport: { width: 300, height: 200, dpr: 1 },
    ...extra,
  });
  return { decoded, pipeline, loader };
}

test('M166 default loader binds inline provider from configured SVG core and serializes cssText', async () => {
  configureCore();
  setInlineCoreAdapterProvider(null);
  assert.equal(getInlineCoreAdapterProvider(), null, 'precondition: no inline provider bound');
  const doc = buildDoc();

  const { loader } = buildLoader(doc);
  try {
    assert.equal(loader.active, true, 'loader is active');
    assert.notEqual(getInlineCoreAdapterProvider(), null, 'loader installed the inline core provider');
    assert.ok(resolveInlineCoreAdapter(), 'resolved adapter is live');

    const svg = doc.body.firstChild.firstChild;
    assert.equal(svg.tagName.toLowerCase(), 'svg');
    svg.style.cssText = 'color: red; margin: 1px 2px';
    assert.equal(
      svg.style.cssText,
      'color: red; margin-top: 1px; margin-right: 2px; margin-bottom: 1px; margin-left: 2px',
      'inline CSSOM cssText serializes through the kernel',
    );
    loader.sync();

    const summary = await loader.load();
    assert.equal(summary.ok, true);
    assert.equal(summary.error, 0);
    assert.equal(loader.getStats().loaded, 1);
    const [entry] = [...loader.registry.entries.values()];
    assert.equal(entry.status, 'ready');
    assert.equal(entry.width, 32);
    assert.equal(entry.height, 32);
    assert.equal(loader.resourceMap[loader.svgResourceOf(entry.node)].page, SVG_PAGE_BASE);
  } finally {
    loader.dispose();
  }
  assert.equal(getInlineCoreAdapterProvider(), null, 'dispose restores the previous (unbound) provider');
});

test('M166 dispose restores the exact previous inline provider', async () => {
  configureCore();
  const sentinel = { exports: wasmExports, memory: wasmExports.memory };
  setInlineCoreAdapterProvider(sentinel);
  const doc = buildDoc();
  const { loader } = buildLoader(doc);
  try {
    assert.equal(getInlineCoreAdapterProvider(), sentinel, 'existing provider is left in place');
    const svg = doc.body.firstChild.firstChild;
    assert.equal(svg.style.cssText, '', 'cssText serializes through the pre-bound sentinel provider');
    const summary = await loader.load();
    assert.equal(summary.ok, true);
  } finally {
    loader.dispose();
  }
  assert.equal(getInlineCoreAdapterProvider(), sentinel, 'previous provider restored on dispose');
});

test('M166 explicit inlineCore: null keeps the unbound CSSOM fail-closed contract', () => {
  configureCore();
  setInlineCoreAdapterProvider(null);
  const doc = buildDoc();
  // The registry's style signature reads kernel-only cssText; with the
  // explicit opt-out no provider is installed, so construction fails closed
  // and the module provider stays unset.
  assert.throws(
    () => buildLoader(doc, { inlineCore: null }),
    (err) => err && err.cause instanceof InlineCoreAdapterError,
    'loader construction fails closed while inlineCore: null disables the provider',
  );
  assert.equal(getInlineCoreAdapterProvider(), null, 'inlineCore: null never installs a provider');
  const svg = doc.body.firstChild.firstChild;
  assert.throws(
    () => svg.style.cssText,
    (err) => err instanceof InlineCoreAdapterError,
    'cssText getter fails closed while inlineCore: null disables the provider',
  );
});

test('M166 construction failure restores the previous inline provider', () => {
  configureCore();
  setInlineCoreAdapterProvider(null);
  const doc = buildDoc();
  // maxEntries 0 fails inside createSvgResourceRegistry after the loader has
  // installed the inline provider; construction failure must roll it back.
  assert.throws(
    () => createAssemblySvgResources({
      doc,
      texturePipeline: { createImageTexture(spec) { return spec; } },
      decodeImage: async (src, meta) => ({ image: 'img', width: meta.width, height: meta.height }),
      svgOptions: { maxEntries: 0 },
    }),
    /inline svg registry construction failed/,
  );
  assert.equal(getInlineCoreAdapterProvider(), null, 'failed construction rolls the provider back');
});

test('M166 registry construction without any configured SVG core still fails closed', () => {
  clearConfiguredSvgCore();
  setInlineCoreAdapterProvider(null);
  const doc = buildDoc();
  assert.throws(
    () => createSvgResourceRegistry({
      doc,
      decodeImage: async (src, meta) => ({ image: 'img', width: meta.width, height: meta.height }),
    }),
    (err) => err instanceof InlineCoreAdapterError,
    'unbound registry CSSOM stays fail-closed (no JS fallback)',
  );
  assert.deepEqual({ ...normalizeSvgOptions(undefined) }, {
    maxEntries: undefined,
    dpr: undefined,
    decodeTimeoutMs: undefined,
    decodeImage: null,
    timers: null,
  });
});

test('M166 default createAir1RuntimeAssembly serializes inline CSSOM cssText and restores provider on dispose', async () => {
  configureCore();
  setInlineCoreAdapterProvider(null);
  const platform = createFakePlatform({ gl: createMockGL2({}), viewport: { width: 300, height: 200, dpr: 1 } });
  const handle = createAir1RuntimeAssembly({
    platform,
    html: '<div><svg width="32" height="32" viewBox="0 0 32 32">'
      + '<rect width="32" height="32" fill="#ff0000"/></svg></div>',
    precompiledRules: bakeCssTextsToPrecompiledTable([]).bytes,
    unifiedCore,
    fontAsset: encodeFontAsset({
      unitsPerEm: 1000,
      fontSizePx: 1000,
      ascenderUnits: 800,
      descenderUnits: 200,
      lineGapUnits: 40,
      xHeightUnits: 500,
      faceIndex: 0,
      fontHash: 0x0badf00d,
      codePoints: [0x20, 0x41],
      advancesUnits: [250, 620],
      kernPairsUnits: [],
      coverageIntervals: [{ start: 0x20, end: 0x7e }],
    }),
  });
  try {
    assert.notEqual(getInlineCoreAdapterProvider(), null, 'default assembly binds the inline provider');
    const ready = await handle.ready;
    assert.equal(ready.ok, true, `assembly ready: ${ready.error && ready.error.message}`);
    assert.ok(handle.svgResources, 'assembly svg loader is active');
    assert.equal(handle.getStats().svg.requested, 1);
    assert.equal(handle.getStats().svg.loaded, 1);
    const svg = handle.doc.querySelector('svg');
    assert.ok(svg, 'inline svg element is present');
    svg.style.cssText = 'color: red; margin: 1px 2px';
    assert.equal(
      svg.style.cssText,
      'color: red; margin-top: 1px; margin-right: 2px; margin-bottom: 1px; margin-left: 2px',
      'inline CSSOM cssText serializes through the kernel',
    );
  } finally {
    handle.dispose();
  }
  assert.equal(getInlineCoreAdapterProvider(), null, 'dispose restores the previous provider');
});

/**
 * ADR-037 fail-closed contract tests for src/air-assembly/svg-resources.mjs.
 * Verifies swallow catches and error fallbacks are gone: registry getters,
 * refresh, bridge stamping, texture upload, timer service and teardown
 * failures surface typed errors with cause (or rethrow after deterministic
 * cleanup), never silently falling back to a pageless / bridge-less path.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import * as svgResourcesModule from '../../src/air-assembly/svg-resources.mjs';
import {
  SVG_PAGE_BASE,
  createAssemblySvgResources,
  hasExplicitSvgBridge,
  normalizeSvgOptions,
  stampAssemblySvgBridge,
} from '../../src/air-assembly/svg-resources.mjs';
import { installSvgCoreForTest } from './real-core-test-helper.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';

installSvgCoreForTest();

const SVG_INLINE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(fs.readFileSync(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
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
    calls.push({ src, meta });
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

const ICON_HTML = '<svg width="32" height="32" viewBox="0 0 24 24"><path d="M1 1h5" fill="#f00"/></svg>';

test('BASE_SHA literal and public export names / .length stay unchanged', () => {
  assert.equal(BASE_SHA, '60fd7707415d3928815a1e07062d46d5e45c8c6e');
  assert.deepEqual(Object.keys(svgResourcesModule).sort(), [
    'AIR_ASSEMBLY_ERROR',
    'SVG_PAGE_BASE',
    'createAssemblySvgResources',
    'default',
    'hasExplicitSvgBridge',
    'normalizeSvgOptions',
    'stampAssemblySvgBridge',
  ]);
  assert.equal(normalizeSvgOptions.length, 1);
  assert.equal(hasExplicitSvgBridge.length, 1);
  assert.equal(stampAssemblySvgBridge.length, 2);
  assert.equal(createAssemblySvgResources.length, 0);
  assert.equal(svgResourcesModule.default.length, 0);
});

test('mutation negative: throwing registry.get inside svgResourceOf throws typed error with cause, never null bridge fallback', () => {
  const { loader } = buildLoader(ICON_HTML);
  try {
    const node = [...loader.registry.entries.values()][0].node;
    assert.equal(typeof loader.svgResourceOf(node), 'string');
    const boom = new Error('registry get boom');
    let fallbackBridgeCalls = 0;
    const fallbackBridge = () => { fallbackBridgeCalls += 1; return null; };
    loader.registry.get = () => { throw boom; };
    assert.throws(
      () => loader.svgResourceOf(node) ?? fallbackBridge(),
      (err) => {
        assert.equal(err.code, AIR_ASSEMBLY_ERROR.SVG_DECODE_FAILED);
        assert.equal(err.cause, boom);
        assert.match(err.message, /registry get boom/);
        return true;
      },
    );
    assert.equal(fallbackBridgeCalls, 0, 'bridge-less null fallback must never run on registry error');
  } finally {
    loader.dispose();
  }
});

test('mutation negative: non-definable bridge target throws typed cause instead of returning false fallback', () => {
  const target = {};
  Object.defineProperty(target, 'svgResourceOf', {
    value: () => 'caller',
    configurable: false,
    writable: false,
    enumerable: false,
  });
  assert.throws(
    () => stampAssemblySvgBridge(target, () => 'assembly'),
    (err) => {
      assert.equal(err.code, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS);
      assert.ok(err.cause instanceof TypeError, `cause should be the defineProperty TypeError, got ${err.cause}`);
      return true;
    },
  );
  assert.equal(target.svgResourceOf(), 'caller', 'original non-configurable bridge stays untouched');
});

test('mutation negative: registry.refresh and ensure throw typed errors with cause and skip decode fallback', async () => {
  const { calls, loader } = buildLoader(ICON_HTML);
  try {
    await loader.load();
    assert.equal(calls.length, 1);
    const refreshBoom = new Error('registry refresh boom');
    let ensureCalls = 0;
    const origEnsure = loader.registry.ensure.bind(loader.registry);
    loader.registry.ensure = (...args) => { ensureCalls += 1; return origEnsure(...args); };
    loader.registry.refresh = () => { throw refreshBoom; };
    assert.throws(
      () => loader.sync(),
      (err) => {
        assert.equal(err.code, AIR_ASSEMBLY_ERROR.SVG_DECODE_FAILED);
        assert.equal(err.cause, refreshBoom);
        return true;
      },
    );
    assert.equal(calls.length, 1, 'decode must not run as a fallback after refresh failure');
    assert.equal(ensureCalls, 0, 'ensure fallback must not run after refresh failure');
  } finally {
    loader.dispose();
  }
});

test('mutation negative: throwing timers.setTimeout surfaces failure with cause instead of unbounded decode fallback', async () => {
  const timerBoom = new Error('host setTimeout boom');
  const timers = {
    setTimeout() { throw timerBoom; },
    clearTimeout() {},
  };
  const { loader } = buildLoader(ICON_HTML, {
    svgOptions: normalizeSvgOptions({ decodeTimeoutMs: 50, timers }),
  });
  try {
    const summary = await loader.load();
    assert.equal(summary.ok, false, 'timer failure must fail load closed');
    const failure = loader.failure();
    assert.ok(failure);
    assert.equal(failure.code, AIR_ASSEMBLY_ERROR.SVG_DECODE_FAILED);
    assert.equal(failure.cause, timerBoom);
  } finally {
    loader.dispose();
  }
});

test('mutation negative: throwing timers.clearTimeout in dispose still runs finally cleanup and rethrows', async () => {
  const clearBoom = new Error('host clearTimeout boom');
  let clearCalls = 0;
  const timers = {
    setTimeout() { return { id: 1 }; },
    clearTimeout() { clearCalls += 1; throw clearBoom; },
  };
  const decodeImage = () => new Promise(() => {});
  const { loader } = buildLoader(ICON_HTML, {
    decodeImage,
    svgOptions: normalizeSvgOptions({ decodeTimeoutMs: 5000, timers }),
  });
  const registry = loader.registry;
  loader.sync();
  assert.throws(
    () => loader.dispose(),
    (err) => err === clearBoom,
  );
  assert.equal(clearCalls, 1);
  assert.equal(registry.disposed, true, 'registry teardown must run in finally despite timer clear error');
  assert.deepEqual(loader.dispose(), { disposed: true, alreadyDisposed: true });
  assert.equal(loader.svgResourceOf({}), null);
});

test('invalid upload dimensions fail closed with typed SVG_DECODE_FAILED and no page-0 merge', async () => {
  const { loader, pipeline } = buildLoader(ICON_HTML);
  try {
    await loader.load();
    assert.equal(pipeline.created.length, 1);
    const [entry] = [...loader.registry.entries.values()];
    delete entry.resource.textureRef;
    delete entry.resource.page;
    entry.resource.naturalWidth = 0;
    entry.resource.naturalHeight = 0;
    assert.throws(
      () => loader.sync(),
      (err) => {
        assert.equal(err.code, AIR_ASSEMBLY_ERROR.SVG_DECODE_FAILED);
        assert.match(err.message, /invalid dimensions 0x0/);
        return true;
      },
    );
    assert.equal(loader.getStats().uploadFailed, 1);
    assert.equal(pipeline.created.length, 1, 'no texture uploaded for degenerate upload size');
  } finally {
    loader.dispose();
  }
});

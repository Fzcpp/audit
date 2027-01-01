/**
 * M477 PARSE-1a: air-web-boot production wiring for the Rust selector kernels.
 *
 * Covers:
 *   - boot.mjs wires `doc.setQueryCoreProvider(() => boot.core)` next to the
 *     hit-core provider: document querySelector/querySelectorAll/matches route
 *     through the selector-query kernel when the unified core advertises the
 *     query exports (dist), the provider is cleared on dispose, and the
 *     document keeps working on the JS matcher oracle without a bound core;
 *   - a partial ABI 5 core surface without the selector-query / selector-parse
 *     exports fails closed at boot core load (ABI 5 only, live function export
 *     surface required), boot.core stays null and the document queries fall back
 *     to the JS matcher oracle without any kernel call;
 *   - boot resolves the kernel selector parser from the core (selector-parse
 *     exports) and injects it into the style resolver after assembly
 *     creation; a core without the surface resolves no parser (null) and no
 *     parser is injected;
 *   - keyless kernel-only boot (M346 retired `styleKernelMode`/`renderPlanMode`:
 *     non-null legacy keys now fail closed with AIR_WEB_BOOT_INVALID_OPTIONS):
 *     the real-assembly kernel-only boot on the committed dist core parses/
 *     queries lazily through the kernel (boot init runs no eager selector
 *     parse; the first real document selector query parses and queries via
 *     the Rust selector kernel), renders the fixture, and resolves the
 *     StyleRecord v2 paint words for the fixture stylesheet.
 *
 * The committed dist core advertises the live ABI 5 capability mask
 * (`CORE_CAPABILITY_BITS_V5.KNOWN_MASK`); fixtures wrap its exports with that
 * mask while keeping every real wasm function (and shared memory) intact.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { parseSelectorList, SELECTOR_KERNEL_FUNCTION_EXPORTS } from '../../src/air-style/selector.mjs';
import { resolveStyleCoreSelectorParser } from '../../src/air-style/style-core-adapter.mjs';
import {
  STYLE_V2_ENUM,
  STYLE_V2_KIND,
  STYLE_V2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { QUERY_CORE_REQUIRED_EXPORTS } from '../../src/air-vnode/query-core-adapter.mjs';
import {
  CORE_ABI_VERSION_V5,
  CORE_CAPABILITY_BITS_V5,
  CORE_FUNCTION_EXPORTS_V5,
  CORE_FUNCTION_EXPORT_COUNT_V5,
} from '../../src/air-kernel-core/core-loader.mjs';
import { CORE_KNOWN_MASK_V5 } from '../../src/air-kernel-core/capability-router.mjs';
import { AIR_WEB_BOOT_ERROR as CODES, isAirWebBootError } from '../../src/air-web-boot/errors.mjs';
import {
  createAirGameBoot,
  createFakeEnv,
  createMockGL2,
  createStubAssemblyFactory,
} from './helpers.mjs';

const CORE_V5_PATH = fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));

const KNOWN_MASK_V5 = CORE_CAPABILITY_BITS_V5.KNOWN_MASK;

function instantiate(path) {
  const bytes = new Uint8Array(readFileSync(path));
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  return instance.exports;
}

const coreV5 = instantiate(CORE_V5_PATH);

// Live ABI 5 pins: the committed dist artifact reports the live core ABI
// version and capability mask, exposes the live function surface, and every
// selector-query / selector-parse export is part of that function surface.
assert.equal(coreV5.air_core_abi_version(), CORE_ABI_VERSION_V5);
assert.equal(coreV5.air_core_capabilities() >>> 0, KNOWN_MASK_V5);
assert.equal(KNOWN_MASK_V5, CORE_KNOWN_MASK_V5);
assert.equal(CORE_FUNCTION_EXPORT_COUNT_V5, CORE_FUNCTION_EXPORTS_V5.length);
assert.equal(
  Object.keys(coreV5).filter((key) => typeof coreV5[key] === 'function').length,
  CORE_FUNCTION_EXPORT_COUNT_V5,
  'committed dist exposes the live ABI 5 function surface',
);
for (const name of [...QUERY_CORE_REQUIRED_EXPORTS, ...SELECTOR_KERNEL_FUNCTION_EXPORTS]) {
  assert.ok(CORE_FUNCTION_EXPORTS_V5.includes(name), `${name} is part of the ABI 5 function surface`);
  assert.equal(typeof coreV5[name], 'function', `committed dist exposes ${name}`);
}

/**
 * Wrap the real dist exports: count selector parse/query kernel calls,
 * optionally drop named exports to build a partial surface, and pin
 * air_core_capabilities() to the live known mask.
 */
function wrapExports(realExports, counts, { drop = [] } = {}) {
  const wrapped = {};
  for (const key of Object.keys(realExports)) {
    if (drop.includes(key)) continue;
    if (key === 'air_style_selector_parse') {
      wrapped[key] = (...args) => {
        counts.parses += 1;
        return realExports[key](...args);
      };
    } else if (key === 'air_style_selector_query') {
      wrapped[key] = (...args) => {
        counts.queries += 1;
        return realExports[key](...args);
      };
    } else {
      wrapped[key] = realExports[key];
    }
  }
  wrapped.air_core_capabilities = () => KNOWN_MASK_V5;
  return wrapped;
}

function coreV5Handle(counts, options = {}) {
  const capabilities = KNOWN_MASK_V5;
  const exportsObj = wrapExports(coreV5, counts, options);
  return { exports: exportsObj, memory: coreV5.memory, capabilities };
}

function expectBootError(fn, code, label) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `${label}: expected a typed AirWebBootError`);
  assert.equal(isAirWebBootError(caught), true, `${label}: typed AirWebBootError (got ${caught && caught.name}: ${caught && caught.message})`);
  assert.equal(caught.code, code, `${label}: error code`);
  return caught;
}

const QUERY_HTML = [
  '<html><body>',
  '<div id="root"><ul id="list">',
  '<li id="a" class="item card" data-n="1">one</li>',
  '<li id="b" class="card" data-n="2">two</li>',
  '<li id="c" class="item card" data-n="3">three</li>',
  '</ul></div>',
  '</body></html>',
].join('');

const STYLED_HTML = '<html><head><style>.box{width:120px;height:40px;background:#ff0000}</style></head><body><div class="box"></div></body></html>';
const STYLED_CSS = '.box{width:120px;height:40px;background:#ff0000}';

function idsOf(nodes) {
  return [...nodes].map((node) => node.id);
}

test('M477 boot wires setQueryCoreProvider and document queries use the kernel query adapter', async () => {
  const counts = { parses: 0, queries: 0 };
  const handle = coreV5Handle(counts);
  const stub = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    options: {
      html: QUERY_HTML,
      unifiedCore: handle,
      deps: { createAssembly: stub },
    },
  });
  const oracle = buildDocumentFromHtml(QUERY_HTML);
  try {
    await boot.init();
    assert.equal(boot.state, 'ready');
    assert.ok(boot.core, 'core handle resolved');
    assert.equal(boot.core.capabilities >>> 0, KNOWN_MASK_V5);
    assert.equal(boot.core.exports.air_core_abi_version(), CORE_ABI_VERSION_V5);
    assert.equal(boot.core.exports.air_core_capabilities() >>> 0, KNOWN_MASK_V5);
    assert.equal(typeof boot.doc._queryCoreProvider, 'function', 'boot wired the document query core provider');

    const beforeAll = counts.queries;
    const all = boot.doc.querySelectorAll('li.item');
    assert.deepEqual(idsOf(all), idsOf(oracle.querySelectorAll('li.item')), 'querySelectorAll matches the JS oracle');
    assert.deepEqual(idsOf(all), ['a', 'c']);
    assert.ok(counts.queries > beforeAll, 'document querySelectorAll called the selector-query kernel');

    const beforeOne = counts.queries;
    const one = boot.doc.querySelector('li[data-n="2"]');
    assert.equal(one && one.id, 'b');
    assert.ok(counts.queries > beforeOne, 'document querySelector called the selector-query kernel');

    const beforeMatches = counts.queries;
    assert.equal(boot.doc.getElementById('b').matches('li.item'), false);
    assert.equal(boot.doc.getElementById('a').matches('li.item'), true);
    assert.ok(counts.queries > beforeMatches, 'element.matches called the selector-query kernel');

    // Kernel-first (#id also routes through the selector-query kernel while bound, M533).
    const beforeFast = counts.queries;
    assert.strictEqual(boot.doc.querySelector('#a'), boot.doc.getElementById('a'));
    assert.ok(counts.queries > beforeFast, '#id queries route to the selector-query kernel while bound');
  } finally {
    boot.dispose();
  }
  assert.equal(boot.doc._queryCoreProvider, null, 'dispose clears the document query core provider');
  const afterDispose = counts.queries;
  const fallback = boot.doc.querySelectorAll('li.item');
  assert.deepEqual(idsOf(fallback), ['a', 'c'], 'document queries keep working on the JS matcher fallback after dispose');
  assert.equal(counts.queries, afterDispose, 'cleared provider no longer routes queries to the kernel');
});

test('M477 partial core without selector-query exports fails closed at load and the document keeps the JS query matcher', async () => {
  const counts = { parses: 0, queries: 0 };
  const handle = coreV5Handle(counts, { drop: QUERY_CORE_REQUIRED_EXPORTS });
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    options: {
      html: QUERY_HTML,
      unifiedCore: handle,
      deps: { createAssembly: createStubAssemblyFactory() },
    },
  });
  try {
    await assert.rejects(
      () => boot.init(),
      (err) => {
        assert.equal(isAirWebBootError(err), true, 'typed AirWebBootError');
        assert.equal(err.code, CODES.CORE_WASM_LOAD_FAILED, 'partial ABI 5 surface fails closed at core load');
        assert.equal(err.details.coreCode, 'CORE_LOADER_MISSING_EXPORT', 'core-loader reports the missing selector-query exports');
        for (const name of QUERY_CORE_REQUIRED_EXPORTS) {
          assert.ok(err.details.cause.missing.includes(name), `missing export ${name} reported`);
        }
        return true;
      },
      'selector-query surface is required on the ABI 5 core',
    );
    assert.equal(boot.state, 'failed');
    assert.equal(boot.core, null, 'no core handle is bound');
    assert.equal(boot.unifiedCore, null);
    assert.equal(boot.doc._queryCoreProvider, null, 'failed init leaves no query core provider bound');
    assert.deepEqual(idsOf(boot.doc.querySelectorAll('li.item')), ['a', 'c'], 'JS matcher fallback answers document queries');
    assert.equal(counts.queries, 0, 'no selector-query kernel call without a bound core');
    assert.equal(counts.parses, 0, 'no selector-parse kernel call without a bound core');
  } finally {
    boot.dispose();
  }
});

test('M477 boot passes the kernel selector parser into the style resolver when the core exposes selector-parse', async () => {
  const counts = { parses: 0, queries: 0 };
  const handle = coreV5Handle(counts);
  const captured = [];
  const baseFactory = createStubAssemblyFactory();
  const createAssembly = async (assemblyOptions) => {
    const instance = await baseFactory(assemblyOptions);
    instance.styleResolver = {
      setSelectorParser(parser) {
        captured.push(parser);
        return this;
      },
    };
    return instance;
  };
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    options: {
      html: QUERY_HTML,
      unifiedCore: handle,
      deps: { createAssembly },
    },
  });
  try {
    await boot.init();
    assert.equal(captured.length, 1, 'boot injected the kernel selector parser once');
    const parser = captured[0];
    assert.ok(parser && parser.mode === 'kernel', 'injected parser is the kernel selector parser');
    assert.equal(parser.abiVersion, 1);
    const selector = 'ul > li.item:first-child';
    const parsesBefore = counts.parses;
    assert.deepEqual(parser.parseSelectorList(selector), parseSelectorList(selector));
    assert.equal(counts.parses, parsesBefore + 1, 'kernel parse export exercised through the injected parser');
  } finally {
    boot.dispose();
  }
});

test('M477 partial core without selector-parse exports resolves no parser and injects none', async () => {
  const counts = { parses: 0, queries: 0 };
  const handle = coreV5Handle(counts, { drop: SELECTOR_KERNEL_FUNCTION_EXPORTS });
  // The style-core adapter resolves no selector parser for a surface without
  // the 8 selector-parse exports (JS fallback contract).
  assert.equal(resolveStyleCoreSelectorParser(handle), null, 'no selector-parse surface resolves the JS fallback');
  const captured = [];
  const baseFactory = createStubAssemblyFactory();
  const createAssembly = async (assemblyOptions) => {
    const instance = await baseFactory(assemblyOptions);
    instance.styleResolver = {
      setSelectorParser(parser) {
        captured.push(parser);
        return this;
      },
    };
    return instance;
  };
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    options: {
      html: QUERY_HTML,
      unifiedCore: handle,
      deps: { createAssembly },
    },
  });
  try {
    await assert.rejects(
      () => boot.init(),
      (err) => {
        assert.equal(isAirWebBootError(err), true, 'typed AirWebBootError');
        assert.equal(err.code, CODES.CORE_WASM_LOAD_FAILED, 'partial ABI 5 surface fails closed at core load');
        assert.equal(err.details.coreCode, 'CORE_LOADER_MISSING_EXPORT');
        for (const name of SELECTOR_KERNEL_FUNCTION_EXPORTS) {
          assert.ok(err.details.cause.missing.includes(name), `missing export ${name} reported`);
        }
        return true;
      },
      'selector-parse surface is required on the ABI 5 core',
    );
    assert.equal(boot.core, null);
    assert.equal(captured.length, 0, 'no selector parser injected without a bound core');
    assert.equal(counts.parses, 0);
  } finally {
    boot.dispose();
  }
});

test('M477 real-assembly kernel-only boot: kernel selector parse/query, rendering and StyleRecord v2 paint words', async () => {
  const baked = bakeCssTextsToPrecompiledTable([STYLED_CSS]);

  // Terminal contract (M346): kernel is the only mode, so the boot options carry
  // no legacy styleKernelMode/renderPlanMode keys — the kernel selector
  // parse/query path still executes.
  const counts = { parses: 0, queries: 0 };
  const handle = coreV5Handle(counts);
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const boot = createAirGameBoot({
    env: envBundle.env,
    options: {
      html: STYLED_HTML,
      precompiledRules: baked.bytes,
      keyframes: baked.keyframes,
      unifiedCore: handle,
    },
  });
  let kernelRow;
  try {
    await boot.init();
    const runtimeHandle = boot.runtimeHandle;
    assert.ok(runtimeHandle, 'real assembly handle exposed');
    assert.equal(boot.getDiagnostics().state, 'ready', 'boot reaches ready on the keyless kernel-only path');
    assert.equal('styleKernelMode' in runtimeHandle, false, 'handle exposes no styleKernelMode getter');
    assert.equal('renderPlanMode' in runtimeHandle, false, 'handle exposes no renderPlanMode getter');
    assert.equal('styleKernelMode' in runtimeHandle.runtime, false, 'runtime exposes no styleKernelMode getter');
    assert.equal('renderPlanMode' in runtimeHandle.runtime, false, 'runtime exposes no renderPlanMode getter');
    assert.equal(runtimeHandle.styleResolver.name, 'style-kernel-resolver', 'kernel style resolver view active');
    assert.equal(runtimeHandle.styleResolver.mode, 'unified-core', 'kernel resolver bound to the unified core');
    assert.ok(runtimeHandle.styleKernelFacade, 'kernel style facade exposed');
    assert.ok(runtimeHandle.runtime.renderPlanCore, 'kernel render-plan core adapter bound');
    assert.equal(runtimeHandle.runtime.renderPlanCore.mode, 'core', 'render-plan adapter is the kernel core adapter');
    // Lazy kernel selector parsing (94ecc520 retired the JS selector parser):
    // boot/assembly init parses no selectors eagerly; the kernel resolver view
    // has no JS `setSelectorParser` injection path and parsing happens on the
    // first real selector query below.
    assert.equal(typeof runtimeHandle.styleResolver.setSelectorParser, 'undefined', 'kernel resolver view has no JS parser injection');
    assert.equal(counts.parses, 0, 'boot init runs no eager selector parse');
    assert.equal(counts.queries, 0, 'boot init runs no selector query');

    const frame = runtimeHandle.renderFrame(16);
    assert.equal(frame && frame.rendered, true, 'kernel-only assembly renders the fixture');
    assert.equal(frame.instanceCount, 1);
    assert.equal(frame.error, undefined);
    const stats = runtimeHandle.getStats();
    assert.equal(stats.kernelPlanBuilds, 1, 'frame built through the kernel render-plan adapter');
    assert.equal(stats.kernelFallbacks, 0, 'no JS render-plan fallback');
    assert.equal(stats.renderPlan.mode, 'kernel', 'render-plan telemetry reports kernel mode');
    assert.equal(counts.parses, 0, 'rendering precompiled rules runs no selector parse');
    assert.equal(counts.queries, 0, 'rendering runs no selector query');
    assert.equal(boot.doc.querySelectorAll('.box').length, 1);
    assert.equal(counts.parses, 1, 'first selector query lazily parsed the selector through the kernel selector-parse export');
    assert.equal(counts.queries, 1, 'document querySelectorAll used the selector-query kernel');
    const queryBefore = counts.queries;
    assert.ok(boot.doc.querySelector('.box'), 'document querySelector finds the styled box through the kernel');
    assert.ok(counts.queries > queryBefore, 'document querySelector used the selector-query kernel');

    // Kernel-mode resolver view: no JS selector parser injection path exists
    // on the kernel resolver (selector parsing is kernel-owned), and the
    // resolved StyleRecord v2 paint words match the CSS-spec literals for
    // `.box{width:120px;height:40px;background:#ff0000}`.
    const resolver = runtimeHandle.styleResolver;
    assert.ok(resolver, 'style resolver exposed');
    assert.equal('styleKernelMode' in resolver, false, 'kernel resolver view exposes no styleKernelMode getter');
    assert.equal(resolver.name, 'style-kernel-resolver');
    assert.equal(resolver.mode, 'unified-core');
    assert.equal(resolver.recordWords, 128);
    assert.equal(typeof resolver.setSelectorParser, 'undefined', 'kernel resolver view has no JS parser injection');
    assert.equal('selectorParser' in resolver, false);
    const boxEl = boot.doc.querySelector('.box');
    kernelRow = resolver.getStyleRecordV2(boxEl);
    assert.ok(kernelRow, 'kernel resolver returns the 128-word StyleRecord v2 row');
    assert.equal(kernelRow.length, 128);

    // Paint words: display (block), opacity (1.0), border style (none),
    // visibility (visible), background color rgb(255, 0, 0), radius (0).
    assert.equal(kernelRow[STYLE_V2_WORD.DISPLAY] >>> 0, STYLE_V2_ENUM.display.block, 'display word is block');
    assert.equal(kernelRow[STYLE_V2_WORD.OPACITY_KIND] >>> 0, STYLE_V2_KIND.scalar.value, 'opacity kind scalar');
    const opacity = new Float32Array(new Uint32Array([kernelRow[STYLE_V2_WORD.OPACITY_VALUE] >>> 0]).buffer)[0];
    assert.ok(Math.abs(opacity - 1) < 1e-6, `opacity defaults to 1, got ${opacity}`);
    assert.equal(kernelRow[STYLE_V2_PAINT_WORD.BORDER_STYLE] >>> 0, 0, 'border-style none');
    assert.equal(kernelRow[STYLE_V2_PAINT_WORD.VISIBILITY] >>> 0, 0, 'visibility visible');
    const f32At = (word) => new Float32Array(new Uint32Array([kernelRow[word] >>> 0]).buffer)[0];
    assert.ok(Math.abs(f32At(STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R) - 1) < 1e-6, 'background red channel = 1');
    assert.equal(kernelRow[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G] >>> 0, 0, 'background green channel = 0');
    assert.equal(kernelRow[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B] >>> 0, 0, 'background blue channel = 0');
    assert.ok(Math.abs(f32At(STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A) - 1) < 1e-6, 'background alpha = 1');
    for (const word of [
      STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_LEFT,
      STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_RIGHT,
      STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_RIGHT,
      STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_LEFT,
    ]) {
      assert.equal(kernelRow[word] >>> 0, 0, `border radius word ${word} is 0`);
    }
  } finally {
    boot.dispose();
  }
  assert.ok(kernelRow, 'kernel StyleRecord v2 row was captured');
});

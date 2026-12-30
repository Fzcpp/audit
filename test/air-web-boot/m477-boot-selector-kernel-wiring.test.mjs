/**
 * M477 PARSE-1a: air-web-boot production wiring for the Rust selector kernels.
 *
 * Covers:
 *   - boot.mjs wires `doc.setQueryCoreProvider(() => boot.core)` next to the
 *     hit-core provider: document querySelector/querySelectorAll/matches route
 *     through the selector-query kernel when the unified core advertises the
 *     query exports (dist-v5), fall back to the JS matcher oracle without them
 *     (dist-v4), and the provider is cleared on dispose;
 *   - boot resolves the kernel selector parser from the core (selector-parse
 *     exports) and injects it into the JS StyleResolver after assembly
 *     creation; cores without the surface keep the JS oracle parser;
 *   - real-assembly `styleKernelMode: 'js'` boot parses the installed rules
 *     through the kernel parser and resolves/renders identically to the
 *     dist-v4 JS-oracle fallback.
 *
 * The committed dist-v5 core advertises capabilities 0x3fffffe; the M464 pin
 * sync is a sibling task, so the fixtures wrap its exports with the ABI v5
 * mask this base's core-loader accepts (0xfffffe) while keeping every real
 * wasm function (and shared memory) intact.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import {
  createAirGameBoot,
  createFakeEnv,
  createMockGL2,
  createStubAssemblyFactory,
} from './helpers.mjs';

const CORE_V4_PATH = fileURLToPath(new URL('../../crates/audit-core/dist-v4/audit_core.wasm', import.meta.url));
const CORE_V5_PATH = fileURLToPath(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url));

function instantiate(path) {
  const bytes = new Uint8Array(readFileSync(path));
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  return instance.exports;
}

const coreV4 = instantiate(CORE_V4_PATH);
const coreV5 = instantiate(CORE_V5_PATH);

function wrapExports(realExports, counts, capabilities) {
  const wrapped = {};
  for (const key of Object.keys(realExports)) {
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
  wrapped.air_core_capabilities = () => capabilities;
  return wrapped;
}

function coreV5Handle(counts) {
  const capabilities = 0xfffffe;
  const exportsObj = wrapExports(coreV5, counts, capabilities);
  return { exports: exportsObj, memory: coreV5.memory, capabilities };
}

function coreV4Handle(counts) {
  const capabilities = 0x7ffe;
  const exportsObj = wrapExports(coreV4, counts, capabilities);
  return { exports: exportsObj, memory: coreV4.memory, capabilities };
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
    assert.equal(boot.core.capabilities, 0xfffffe);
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

    // #id fast path stays on the JS side (no kernel call).
    const beforeFast = counts.queries;
    assert.strictEqual(boot.doc.querySelector('#a'), boot.doc.getElementById('a'));
    assert.equal(counts.queries, beforeFast, '#id fast path must not call the kernel');
  } finally {
    boot.dispose();
  }
  assert.equal(boot.doc._queryCoreProvider, null, 'dispose clears the document query core provider');
  const afterDispose = counts.queries;
  const fallback = boot.doc.querySelectorAll('li.item');
  assert.deepEqual(idsOf(fallback), ['a', 'c'], 'document queries keep working on the JS matcher fallback after dispose');
  assert.equal(counts.queries, afterDispose, 'cleared provider no longer routes queries to the kernel');
});

test('M477 boot without selector-query exports keeps the JS query matcher', async () => {
  const counts = { parses: 0, queries: 0 };
  const handle = coreV4Handle(counts);
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    options: {
      html: QUERY_HTML,
      unifiedCore: handle,
      deps: { createAssembly: createStubAssemblyFactory() },
    },
  });
  try {
    await boot.init();
    assert.deepEqual(idsOf(boot.doc.querySelectorAll('li.item')), ['a', 'c']);
    assert.equal(counts.queries, 0, 'dist-v4 core has no query exports: JS matcher fallback is used');
    assert.equal(counts.parses, 0);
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

test('M477 boot without selector-parse exports leaves the JS resolver parser fallback', async () => {
  const counts = { parses: 0, queries: 0 };
  const handle = coreV4Handle(counts);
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
    assert.equal(captured.length, 0, 'no selector parser injected without selector-parse exports');
    assert.equal(counts.parses, 0);
  } finally {
    boot.dispose();
  }
});

test('M477 real-assembly styleKernelMode js: kernel selector parser parses rules and resolution matches the JS fallback', async () => {
  const baked = bakeCssTextsToPrecompiledTable([STYLED_CSS]);

  const runOnce = async (coreHandle, counts) => {
    const gl = createMockGL2({});
    const envBundle = createFakeEnv({ gl });
    const boot = createAirGameBoot({
      env: envBundle.env,
      options: {
        html: STYLED_HTML,
        precompiledRules: baked.bytes,
        keyframes: baked.keyframes,
        unifiedCore: coreHandle,
        styleKernelMode: 'js',
      },
    });
    try {
      await boot.init();
      const handle = boot.runtimeHandle;
      assert.ok(handle, 'real assembly handle exposed');
      const frame = handle.renderFrame(16);
      return {
        selectorParser: handle.styleResolver.selectorParser,
        parses: counts.parses,
        queries: counts.queries,
        boxCount: boot.doc.querySelectorAll('.box').length,
        rendered: frame && frame.rendered,
        instanceCount: frame && frame.instanceCount,
        error: frame && frame.error,
        styleKernelMode: boot.getDiagnostics().styleKernelMode,
      };
    } finally {
      boot.dispose();
    }
  };

  const v5Counts = { parses: 0, queries: 0 };
  const v5Run = await runOnce(coreV5Handle(v5Counts), v5Counts);
  assert.equal(v5Run.styleKernelMode, 'js');
  assert.ok(v5Run.selectorParser !== null, 'dist-v5 core injects the kernel selector parser into StyleResolver');
  assert.equal(v5Run.selectorParser.mode, 'kernel');
  assert.ok(v5Run.parses > 0, 'installed rules were parsed through the kernel selector-parse export');
  assert.ok(v5Run.queries > 0, 'document querySelectorAll used the selector-query kernel');
  assert.equal(v5Run.boxCount, 1);
  assert.equal(v5Run.rendered, true, 'JS style mode renders the fixture');
  assert.equal(v5Run.error, undefined);

  const v4Counts = { parses: 0, queries: 0 };
  const v4Run = await runOnce(coreV4Handle(v4Counts), v4Counts);
  assert.equal(v4Run.selectorParser, null, 'dist-v4 core keeps the JS oracle selector parser');
  assert.equal(v4Run.parses, 0);
  assert.equal(v4Run.queries, 0);
  assert.equal(v4Run.boxCount, 1);
  assert.equal(v4Run.rendered, true);
  assert.equal(v4Run.error, undefined);
  assert.equal(
    v5Run.instanceCount,
    v4Run.instanceCount,
    'kernel-parsed rules resolve to the same frame instance count as the JS oracle',
  );
});

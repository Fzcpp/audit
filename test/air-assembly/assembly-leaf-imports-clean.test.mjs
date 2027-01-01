// ASMLEAF (M19, ADR-033 Phase 0 step 3): assembly.mjs imports the media-query
// leaf and the StyleRecord v2 interner leaf directly instead of routing through
// the air-style resolver / style-record-v2-emit re-export facades.
//
// 1. Source assertions: assembly.mjs import specifiers stay inside the exact
//    positive leaf allowlist (no retired resolver / style-record-v2-emit
//    facades); matchesMedia comes from ../air-style/media-query.mjs and
//    getStyleRecordV2Interner from ../air-contracts/style-side-tables-core.mjs;
//    kernel-resolver.mjs stays. The named export surface is unchanged.
// 2. Leaf behavior on real code: matchesMedia evaluates media queries against
//    viewports; getStyleRecordV2Interner returns the live string->id interner
//    attached to a side-tables container.
// 3. Real dist unified core (ABI 5): createAir1RuntimeAssembly constructs
//    with bound inline/value adapters, resolves @media rules through the style
//    kernel, renders, and seeds the kernel side-table interner through
//    getStyleRecordV2Interner (font-family pool -> id 1).
// 4. Explicit options.inlineCore: null / options.valueCore: null keep disabling
//    the providers for the assembly scope (unbound CSSOM fails closed with
//    InlineCoreAdapterError, value core resolves null even though the unified
//    core carries the value exports), and dispose restores prior providers.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import * as assembly from '../../src/air-assembly/assembly.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  InlineCoreAdapterError,
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  resolveValueCoreAdapter,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { matchesMedia } from '../../src/air-style/media-query.mjs';
import {
  createSideTables,
  getStyleRecordV2Interner,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { createFakePlatform, createMockGL2 } from './helpers.mjs';

const ASSEMBLY_SOURCE_URL = new URL('../../src/air-assembly/assembly.mjs', import.meta.url);
const DIST_V5_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const VIEWPORT = { width: 300, height: 200, dpr: 1 };
const FONT_FAMILY_LIST = '"Test Family", sans-serif';

const EXPECTED_EXPORT_KEYS = [
  'AIR1_ASSEMBLY_VERSION',
  'RENDER_PLAN_MODE_KERNEL',
  'STYLE_KERNEL_MODE_KERNEL',
  'createAir1RuntimeAssembly',
  'decodePrecompiledRules',
  'default',
  'normalizePrecompiledRulesOption',
];

const ASSEMBLY_IMPORT_ALLOWLIST = Object.freeze([
  '../air-composite/composite-pipeline.mjs',
  '../air-contracts/platform-contract.mjs',
  '../air-contracts/style-record-v2.mjs',
  '../air-contracts/style-side-tables-core.mjs',
  '../air-layout/engine.mjs',
  '../air-layout/rust-layout.mjs',
  '../air-render/renderer.mjs',
  '../air-runtime/render-plan-anim-records.mjs',
  '../air-runtime/render-plan-pack.mjs',
  '../air-runtime/runtime.mjs',
  '../air-style/kernel-common.mjs',
  '../air-style/kernel-resolver.mjs',
  '../air-style/media-query.mjs',
  '../air-style/value-core-adapter.mjs',
  '../air-vnode/html-builder.mjs',
  '../air-vnode/inline-core-adapter.mjs',
  '../air-vnode/query-core-adapter.mjs',
  './background-geometry.mjs',
  './background-layers-adapter.mjs',
  './clip-path.mjs',
  './errors.mjs',
  './font-engine.mjs',
  './image-resources.mjs',
  './layout-options.mjs',
  './platform-view.mjs',
  './pseudo-elements.mjs',
  './svg-resources.mjs',
  './texture-pipeline.mjs',
]);

function isAllowedAssemblyImport(specifier) {
  return ASSEMBLY_IMPORT_ALLOWLIST.includes(specifier);
}

const INITIAL_INLINE_PROVIDER = getInlineCoreAdapterProvider();
const INITIAL_VALUE_PROVIDER = getValueCoreAdapterProvider();

test.afterEach(() => {
  setInlineCoreAdapterProvider(INITIAL_INLINE_PROVIDER);
  setValueCoreAdapterProvider(INITIAL_VALUE_PROVIDER);
});

let coreCache = null;
function distV5Core() {
  if (coreCache === null) {
    const buf = fs.readFileSync(DIST_V5_URL);
    const wasmBytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
    coreCache = loadCoreWasm({ wasmBytes, abi: 5 });
  }
  return coreCache;
}

function loadWasmExports() {
  const buf = fs.readFileSync(DIST_V5_URL);
  const wasmBytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
  return new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {}).exports;
}

function testFontAsset() {
  return encodeFontAsset({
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
  });
}

function closeHandle(handle) {
  try {
    if (handle) handle.dispose();
  } catch (_disposeError) {
    // best-effort teardown
  }
}

function readWordAsFloat(row, wordIndex) {
  const bits = new Uint32Array([row[wordIndex] >>> 0]);
  return new Float32Array(bits.buffer)[0];
}

function makeAssemblyOptions(extra = {}) {
  const core = distV5Core();
  const baked = bakeCssTextsToPrecompiledTable([
    `#box { width: 120px; height: 40px; background-color: #204060; font-family: ${FONT_FAMILY_LIST}; }`,
    '@media (min-width: 900px) { #box { width: 240px; } }',
  ]);
  const platform = createFakePlatform({ gl: createMockGL2({}), viewport: VIEWPORT });
  return {
    platform,
    doc: buildDocumentFromHtml('<div id="box"></div>'),
    precompiledRules: baked.bytes,
    unifiedCore: core,
    fontAsset: testFontAsset(),
    viewport: VIEWPORT,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// 1. Source assertions: leaf imports only, no retired facade imports
// ---------------------------------------------------------------------------

test('ASMLEAF assembly.mjs imports only allowlisted leaf modules (matchesMedia and getStyleRecordV2Interner included)', () => {
  const source = fs.readFileSync(ASSEMBLY_SOURCE_URL, 'utf8');
  const specifiers = [...source.matchAll(/(?:from\s+|import\s*)['"]([^'"]+)['"]/g)].map((match) => match[1]);

  for (const specifier of specifiers) {
    assert.equal(
      isAllowedAssemblyImport(specifier),
      true,
      `assembly.mjs import specifier must be on the positive allowlist (got ${specifier})`,
    );
  }
  assert.deepEqual(
    [...new Set(specifiers)].sort(),
    [...ASSEMBLY_IMPORT_ALLOWLIST].sort(),
    'assembly.mjs import specifier set equals the positive allowlist',
  );
  assert.equal(
    isAllowedAssemblyImport('./evil-external-value-parser.mjs'),
    false,
    'allowlist predicate rejects a forged specifier outside the allowlist',
  );

  assert.ok(specifiers.includes('../air-style/media-query.mjs'), 'matchesMedia leaf module is imported');
  assert.ok(
    specifiers.includes('../air-contracts/style-side-tables-core.mjs'),
    'style-side-tables-core leaf module is imported',
  );
  assert.ok(specifiers.includes('../air-style/kernel-resolver.mjs'), 'kernel-resolver.mjs import is preserved');
  assert.match(
    source,
    /import\s*\{\s*matchesMedia\s*\}\s*from\s*'\.\.\/air-style\/media-query\.mjs';/,
    'matchesMedia comes from ../air-style/media-query.mjs',
  );
  assert.match(
    source,
    /import\s*\{\s*getStyleRecordV2Interner\s*\}\s*from\s*'\.\.\/air-contracts\/style-side-tables-core\.mjs';/,
    'getStyleRecordV2Interner comes from ../air-contracts/style-side-tables-core.mjs',
  );

  const withoutKernelResolver = source.replace(/kernel-resolver\.mjs/g, '');
  assert.equal(withoutKernelResolver.includes('resolver.mjs'), false, 'no stale resolver.mjs comment mentions remain');
  assert.equal(source.includes('style-record-v2-emit'), false, 'no stale style-record-v2-emit comment mentions remain');
  assert.equal(source.includes('\r'), false, 'assembly.mjs stays LF-only');
  assert.equal(/\bfrom\s+['"]node:/.test(source), false, 'assembly.mjs has no node: imports');

  assert.deepEqual(Object.keys(assembly).sort(), [...EXPECTED_EXPORT_KEYS].sort(), 'named export surface is unchanged');
  assert.equal(assembly.default, assembly.createAir1RuntimeAssembly, 'default export is createAir1RuntimeAssembly');
});

// ---------------------------------------------------------------------------
// 2. Leaf module behavior (same references the old facades re-exported)
// ---------------------------------------------------------------------------

test('ASMLEAF leaf matchesMedia and getStyleRecordV2Interner behave for real', () => {
  assert.equal(typeof matchesMedia, 'function', 'matchesMedia is a leaf function export');
  assert.equal(typeof getStyleRecordV2Interner, 'function', 'getStyleRecordV2Interner is a leaf function export');

  assert.equal(matchesMedia('(min-width: 600px)', { width: 800, height: 600 }), true);
  assert.equal(matchesMedia('(min-width: 900px)', { width: 800, height: 600 }), false);
  assert.equal(matchesMedia('(max-width: 600px)', { width: 800, height: 600 }), false);
  assert.equal(matchesMedia('(min-width: 900px), (max-width: 600px)', { width: 500, height: 900 }), true);
  assert.equal(matchesMedia('screen and (min-height: 500px)', { width: 800, height: 600 }), true);
  assert.equal(
    matchesMedia('(prefers-reduced-motion: reduce)', { width: 800, height: 600, prefersReducedMotion: true }),
    true,
  );
  assert.equal(matchesMedia('(prefers-reduced-motion: reduce)', { width: 800, height: 600 }), false);
  assert.equal(matchesMedia({ minWidth: 700 }, { width: 800, height: 600 }), true);
  assert.equal(matchesMedia({ minWidth: 900 }, { width: 800, height: 600 }), false);
  assert.equal(matchesMedia('', { width: 800, height: 600 }), true);
  assert.equal(matchesMedia(null, { width: 800, height: 600 }), true);

  const tables = createSideTables();
  const first = getStyleRecordV2Interner(tables);
  const second = getStyleRecordV2Interner(tables);
  assert.equal(first, second, 'interner is stable per side-tables container');
  assert.deepEqual(
    Object.keys(first).sort(),
    ['fontFamilies', 'gridLineNames', 'keyframes', 'properties', 'resources'],
  );
  for (const map of Object.values(first)) {
    assert.ok(map instanceof Map, 'interner slots are live string -> id Maps');
  }
  assert.throws(
    () => getStyleRecordV2Interner(null),
    (error) => error instanceof TypeError && /side-tables container/.test(error.message),
    'null tables fail closed with TypeError',
  );
});

// ---------------------------------------------------------------------------
// 3. Real dist assembly: construction, media style resolution, interner seed
// ---------------------------------------------------------------------------

test('ASMLEAF real dist assembly constructs, resolves media styles, and seeds the side-table interner', async () => {
  const core = distV5Core();
  assert.equal(typeof core.exports.air_core_abi_version, 'function');
  assert.equal(core.exports.air_core_abi_version() >>> 0, 5, 'committed dist core reports ABI 5');

  const wasmExports = loadWasmExports();
  const inlineBinding = { exports: wasmExports, memory: wasmExports.memory };
  const valueBinding = { exports: wasmExports, memory: wasmExports.memory };
  assert.ok(createInlineCoreAdapter(inlineBinding), 'inline adapter binds the dist exports');
  assert.ok(createValueCoreAdapter(valueBinding), 'value adapter binds the dist exports');

  for (const [viewport, expectedWidth] of [
    [{ width: 300, height: 200, dpr: 1 }, 120],
    [{ width: 1000, height: 700, dpr: 1 }, 240],
  ]) {
    const handle = createAir1RuntimeAssembly(makeAssemblyOptions({
      platform: createFakePlatform({ gl: createMockGL2({}), viewport }),
      viewport,
      inlineCore: inlineBinding,
      valueCore: valueBinding,
    }));
    try {
      const ready = await handle.ready;
      assert.equal(ready.ok, true, `assembly ready resolves ok at ${viewport.width}px`);

      const frame = handle.renderFrame(16);
      assert.equal(frame.rendered, true, `kernel frame renders at ${viewport.width}px: ${frame.error}`);

      // The assembly seeds the decoded kernel string pools into the live
      // string->id interner through the leaf `getStyleRecordV2Interner` on the
      // snapshot the frame's layout pass consumed.
      const tables = handle.styleResolver.getStyleRecordV2SideTables();
      assert.ok(Array.isArray(tables.fontFamilies), 'kernel side tables carry a fontFamilies pool');
      assert.ok(tables.fontFamilies.includes(FONT_FAMILY_LIST), 'font-family list is interned in the kernel pool');
      const interner = getStyleRecordV2Interner(tables);
      assert.equal(
        interner.fontFamilies.get(FONT_FAMILY_LIST),
        tables.fontFamilies.indexOf(FONT_FAMILY_LIST) + 1,
        'assembly seeded the live interner from the kernel pool via the leaf getStyleRecordV2Interner',
      );

      const box = handle.doc.getElementById('box');
      assert.ok(box, 'document element exists');
      const row = handle.styleResolver.getStyleRecordV2(box);
      assert.ok(row && row.length >= 128, '128-word StyleRecord v2 row is present');
      assert.equal(row[STYLE_V2_WORD.WIDTH_UNIT] >>> 0, 1, 'width unit is px from the kernel row');
      assert.equal(
        readWordAsFloat(row, STYLE_V2_WORD.WIDTH_VALUE),
        expectedWidth,
        `@media (min-width: 900px) resolves width ${expectedWidth}px at ${viewport.width}px viewport`,
      );
      assert.equal(readWordAsFloat(row, STYLE_V2_WORD.HEIGHT_VALUE), 40, 'height resolves to 40px');

      const tree = handle.styleResolver.resolveTree(handle.doc.documentElement);
      assert.ok(tree.stylesV2, 'resolveTree returns v2 rows');
      assert.deepEqual(tree.nodeErrors, [], 'kernel resolveTree reports no node errors');
      assert.equal(handle.getStats().css.precompiled, true, 'style path is the precompiled APR1 kernel path');
      assert.equal(handle.getStats().css.ruleCount, 2, 'both baked rules are loaded');
    } finally {
      closeHandle(handle);
    }
  }
});

// ---------------------------------------------------------------------------
// 4. Explicit inlineCore/valueCore null keeps disabling providers (fail-closed)
// ---------------------------------------------------------------------------

test('ASMLEAF explicit inlineCore: null and valueCore: null keep the unbound fail-closed contract', () => {
  const core = distV5Core();
  const wasmExports = loadWasmExports();
  const inlineSentinel = { exports: wasmExports, memory: wasmExports.memory };
  const valueSentinel = { exports: wasmExports, memory: wasmExports.memory };

  setInlineCoreAdapterProvider(null);
  setValueCoreAdapterProvider(null);

  assert.throws(
    () => createAir1RuntimeAssembly(makeAssemblyOptions({
      html: '<div id="box" style="color: red"></div>',
      doc: null,
      inlineCore: null,
    })),
    (error) => error
      && error.name === 'AirAssemblyError'
      && error.code === AIR_ASSEMBLY_ERROR.RUNTIME_FAILED
      && error.cause instanceof InlineCoreAdapterError,
    'inlineCore: null with an inline style attribute fails closed with InlineCoreAdapterError cause',
  );
  assert.equal(getInlineCoreAdapterProvider(), null, 'failed unbound construction leaves the inline provider unset');

  const handle = createAir1RuntimeAssembly(makeAssemblyOptions({
    inlineCore: null,
    valueCore: null,
  }));
  try {
    assert.equal(getInlineCoreAdapterProvider(), null, 'inlineCore: null disables the inline provider for the scope');
    assert.equal(getValueCoreAdapterProvider(), null, 'valueCore: null disables the value provider for the scope');
    assert.equal(resolveValueCoreAdapter(), null, 'value core resolves null even though the unified core has the exports');
    assert.throws(
      () => handle.doc.createElement('div').style.setProperty('color', 'red'),
      InlineCoreAdapterError,
      'style.setProperty fails closed while inlineCore: null disables the provider',
    );
    assert.throws(
      () => { handle.doc.createElement('div').style.cssText = 'color: red'; },
      InlineCoreAdapterError,
      'style.cssText fails closed while inlineCore: null disables the provider',
    );
  } finally {
    closeHandle(handle);
  }

  // Prior providers are preserved and restored across an explicit-null scope.
  setInlineCoreAdapterProvider(inlineSentinel);
  setValueCoreAdapterProvider(valueSentinel);
  const scoped = createAir1RuntimeAssembly(makeAssemblyOptions({
    inlineCore: null,
    valueCore: null,
  }));
  try {
    assert.equal(getInlineCoreAdapterProvider(), null, 'explicit null replaces the sentinel inside the scope');
    assert.equal(getValueCoreAdapterProvider(), null, 'explicit valueCore null replaces the sentinel inside the scope');
  } finally {
    closeHandle(scoped);
  }
  assert.equal(getInlineCoreAdapterProvider(), inlineSentinel, 'sentinel inline provider restored after dispose');
  assert.equal(getValueCoreAdapterProvider(), valueSentinel, 'sentinel value provider restored after dispose');
  assert.equal(core.exports.air_core_abi_version() >>> 0, 5, 'shared dist core stays usable');
});

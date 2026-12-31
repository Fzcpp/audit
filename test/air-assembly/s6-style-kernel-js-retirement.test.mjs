// S6-5 / M508: retire the explicit `styleKernelMode: 'js'` production oracle
// branch in `createAir1RuntimeAssembly` (ADR-030/ADR-032 terminal state).
//
// 1. `normalizeStyleKernelModeOption` accepts undefined/null (default
//    `'kernel'`) or `'kernel'` ONLY; `'js'` and any other non-null value fail
//    closed with typed `AirAssemblyError(AIR_ASSEMBLY_ERROR.INVALID_OPTIONS)`
//    explaining that the `'js'` mode is retired and the unified style kernel is
//    the only production style resolver.
// 2. A real kernel-mode assembly on the committed dist-v5 unified core resolves
//    a simple element from the Rust style kernel (128-word v2 row, expected
//    background-color / font-size via `getStyleRecordV2`), exposes
//    `handle.styleKernelMode === 'kernel'`, resolves `handle.ready` ok, serves
//    `::before` content from the kernel SCT1 content rows (M540 retired the JS
//    content delegate), and renders.
// 3. `src/air-assembly/assembly.mjs` keeps its named-export set minus the
//    retired `STYLE_KERNEL_MODE_JS` / `RENDER_PLAN_MODE_JS` constants (M562),
//    has 0 `node:` imports, and stays LF-only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import { createAir1RuntimeAssembly as createRealAssembly } from '../../src/air-assembly/assembly.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { decodeStyleRecordV2Fields } from '../../src/air-style/style-record-v2-emit.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { createFakePlatform, createMockGL2 } from './helpers.mjs';
import { createAir1RuntimeAssembly as createHelperAssembly } from './helpers.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const ASSEMBLY_PATH = path.join(AUDIT_ROOT, 'src', 'air-assembly', 'assembly.mjs');
const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const CORE_WASM_REL = 'crates/audit-core/dist-v5/audit_core.wasm';
const EXPECTED_NAMED_EXPORTS = [
  'AIR1_ASSEMBLY_VERSION',
  'RENDER_PLAN_MODE_KERNEL',
  'STYLE_KERNEL_MODE_KERNEL',
  'createAir1RuntimeAssembly',
  'decodePrecompiledRules',
  'default',
  'normalizePrecompiledRulesOption',
];

let coreCache = null;
function distV5Core() {
  if (coreCache === null) {
    const buf = fs.readFileSync(path.join(AUDIT_ROOT, ...CORE_WASM_REL.split('/')));
    const wasmBytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
    coreCache = loadCoreWasm({ wasmBytes, abi: 5 });
  }
  return coreCache;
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

function baseOptions(overrides = {}) {
  const platform = createFakePlatform({ gl: createMockGL2({}), viewport: VIEWPORT });
  const doc = buildDocumentFromHtml('<div id="box" class="box">hi</div>');
  return {
    platform,
    doc,
    precompiledRules: bakeCssTextsToPrecompiledTable(['.box { width: 120px; height: 40px }']).bytes,
    unifiedCore: distV5Core(),
    fontAsset: testFontAsset(),
    viewport: VIEWPORT,
    ...overrides,
  };
}

function expectInvalidOptions(fn, label) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `${label}: expected AirAssemblyError(INVALID_OPTIONS)`);
  assert.equal(caught.name, 'AirAssemblyError', `${label}: expected AirAssemblyError, got ${caught.name}: ${caught.message}`);
  assert.equal(caught.code, AIR_ASSEMBLY_ERROR.INVALID_OPTIONS, `${label}: expected typed INVALID_OPTIONS, got ${caught.code}: ${caught.message}`);
  assert.match(caught.message, /styleKernelMode/, `${label}: message names options.styleKernelMode`);
  assert.match(caught.message, /retired/, `${label}: message explains the js mode is retired`);
  assert.match(caught.message, /kernel is the only production style resolver|unified style kernel is the only production style resolver/, `${label}: message names the unified style kernel as the only production resolver`);
  return caught;
}

function closeHandle(handle) {
  try {
    if (handle) handle.dispose();
  } catch (_disposeError) {
    // best-effort teardown
  }
}

// ---------------------------------------------------------------------------
// 1. styleKernelMode 'js' (and every other non-kernel value) fails closed
// ---------------------------------------------------------------------------

test('M508 assembly rejects styleKernelMode js and every other non-kernel value with typed INVALID_OPTIONS', () => {
  for (const [label, value] of [
    ['js', 'js'],
    ['JS', 'JS'],
    ['empty string', ''],
    ['zero', 0],
    ['false', false],
    ['empty object', {}],
    ['wasm', 'wasm'],
  ]) {
    expectInvalidOptions(
      () => createRealAssembly(baseOptions({ styleKernelMode: value })),
      label,
    );
  }
});

test('M508 assembly rejects styleKernelMode js through the test helper passthrough too', () => {
  // helpers.mjs defaults omitted renderPlanMode to 'js' (itself retired); pass
  // explicit kernel renderPlanMode and APR1 bytes so the styleKernelMode check
  // is what rejects the call.
  const options = baseOptions({ styleKernelMode: 'js', renderPlanMode: 'kernel' });
  expectInvalidOptions(() => createHelperAssembly(options), 'helper passthrough');
  const baked = bakeCssTextsToPrecompiledTable(['.box { width: 120px; height: 40px }']);
  expectInvalidOptions(
    () => createHelperAssembly({
      platform: createFakePlatform({ gl: createMockGL2({}), viewport: VIEWPORT }),
      doc: buildDocumentFromHtml('<div class="box">hi</div>'),
      precompiledRules: baked.bytes,
      unifiedCore: distV5Core(),
      fontAsset: testFontAsset(),
      renderPlanMode: 'kernel',
      styleKernelMode: 'js',
    }),
    'helper APR1 bytes path',
  );
});

test('M508 assembly still accepts omitted, null and kernel styleKernelMode', async () => {
  for (const [label, value] of [
    ['omitted', undefined],
    ['null', null],
    ['kernel', 'kernel'],
  ]) {
    const options = baseOptions();
    if (value !== undefined) options.styleKernelMode = value;
    const handle = createRealAssembly(options);
    try {
      assert.equal(handle.styleKernelMode, 'kernel', `${label}: resolves to kernel mode`);
      assert.notEqual(handle.styleKernelFacade, null, `${label}: kernel facade constructed`);
    } finally {
      closeHandle(handle);
    }
  }
});

// ---------------------------------------------------------------------------
// 2. Real kernel-mode assembly on committed dist-v5 resolves from Rust kernel
// ---------------------------------------------------------------------------

test('M508 kernel-mode assembly resolves v2 rows from the Rust style kernel and ready resolves ok', async () => {
  const css = [
    '.box { width: 120px; height: 40px; margin-left: 10px; padding-top: 5px; background-color: rgb(255, 0, 0); font-size: 20px; }',
    '.box::before { content: "x"; }',
  ];
  const baked = bakeCssTextsToPrecompiledTable(css);
  const doc = buildDocumentFromHtml('<div id="box" class="box">hi</div>');
  const platform = createFakePlatform({ gl: createMockGL2({}), viewport: VIEWPORT });
  const handle = createRealAssembly({
    platform,
    doc,
    precompiledRules: baked.bytes,
    unifiedCore: distV5Core(),
    fontAsset: testFontAsset(),
    viewport: VIEWPORT,
  });
  try {
    assert.equal(handle.styleKernelMode, 'kernel', 'kernel is the only active style kernel mode');
    assert.equal(handle.styleResolver.styleKernelMode, 'kernel');
    assert.equal(handle.styleResolver.name, 'style-kernel-resolver');
    assert.equal(handle.styleResolver.kernelFacade, handle.styleKernelFacade);
    assert.equal(handle.styleKernelFacade.report().mode, 'unified-core');
    assert.equal(handle.styleKernelFacade.report().hasContentDelegate, false, 'M540 removed the lazy JS content delegate');
    assert.equal(handle.styleKernelFacade.report().hasKernelContent, true, 'kernel SCT1 content rows are the content source');

    const ready = await handle.ready;
    assert.equal(ready.ok, true, `handle.ready resolves ok: ${ready.error && ready.error.message}`);
    assert.equal(ready.loaded, false);

    const box = doc.getElementById('box');
    const resolved = handle.styleResolver.resolveTree(handle.root, { viewport: VIEWPORT });
    assert.equal(resolved.nodeErrors.length, 0, 'no kernel row errors');
    assert.equal(resolved.styles, null, 'kernel mode emits no v1 80-word styles map');
    assert.equal(resolved.sideTables, null, 'kernel mode emits no v1 side tables');
    assert.ok(resolved.stylesV2 instanceof Map, 'kernel mode emits the v2 row map');

    const row = handle.styleResolver.getStyleRecordV2(box);
    assert.ok(row instanceof Uint32Array, 'getStyleRecordV2 returns a Uint32Array row');
    assert.equal(row.length, 128, 'v2 row is 128 words');
    const sideTables = handle.styleResolver.getStyleRecordV2SideTables();
    const fields = decodeStyleRecordV2Fields(row, sideTables);
    assert.deepEqual(fields.paint.background, [1, 0, 0, 1], 'background-color resolved by the Rust style kernel');
    assert.equal(fields.scalars.fontSize.kind, 1, 'font-size scalar kind set');
    assert.equal(fields.scalars.fontSize.value, 20, 'font-size 20px resolved by the Rust style kernel');
    assert.deepEqual(fields.lengths.width, { unit: 1, value: 120 }, 'width 120px resolved');
    assert.deepEqual(fields.lengths.marginLeft, { unit: 1, value: 10 }, 'margin-left 10px resolved');
    assert.deepEqual(fields.lengths.paddingTop, { unit: 1, value: 5 }, 'padding-top 5px resolved');
    assert.equal(row[STYLE_V2_WORD.FONT_SIZE_KIND], 1, 'raw word 75 carries the font-size kind');
    assert.equal(handle.styleResolver.getStyleRecordV2Error(box), null, 'no row error recorded');

    const pseudoContent = handle.styleResolver.getPseudoContent(box, '::before', { viewport: VIEWPORT });
    assert.ok(pseudoContent && pseudoContent.text === 'x', 'kernel SCT1 content rows serve ::before content');

    const frame = handle.renderFrame(16);
    assert.equal(
      frame.rendered,
      true,
      `kernel mode renders frames: phase=${frame.phase} code=${frame.code} error=${frame.error}`,
    );
    const layoutBox = handle.runtime.getLayoutBox(box);
    assert.ok(layoutBox, 'layout box produced');
    assert.equal(layoutBox.w, 120, 'layout width from the kernel v2 row');
    assert.equal(layoutBox.h, 45, 'layout height from the kernel v2 row (40 + 5 padding)');
  } finally {
    closeHandle(handle);
  }
});

// ---------------------------------------------------------------------------
// 3. Source invariants: exports unchanged, no node: imports, LF
// ---------------------------------------------------------------------------

test('M508/M562 assembly.mjs named exports equal the tower base minus the two retired js mode constants', async () => {
  const current = await import(pathToFileURL(ASSEMBLY_PATH).href);
  assert.deepEqual(Object.keys(current).sort(), EXPECTED_NAMED_EXPORTS, 'current named export set');
  assert.equal('STYLE_KERNEL_MODE_JS' in current, false, 'STYLE_KERNEL_MODE_JS export removed');
  assert.equal('RENDER_PLAN_MODE_JS' in current, false, 'RENDER_PLAN_MODE_JS export removed');
  assert.equal(current.STYLE_KERNEL_MODE_KERNEL, 'kernel');
  assert.equal(current.RENDER_PLAN_MODE_KERNEL, 'kernel');

  const baseSource = execFileSync('git', ['show', 'audit-tower-base:src/air-assembly/assembly.mjs'], {
    cwd: AUDIT_ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const baseExports = [...baseSource.matchAll(/^export\s+(?:const|function|class)\s+([A-Za-z0-9_$]+)/gm)]
    .map((match) => match[1]);
  const hasDefault = /^export\s+default\s+/m.test(baseSource);
  const baseSet = [...baseExports, ...(hasDefault ? ['default'] : [])]
    .filter((name) => name !== 'STYLE_KERNEL_MODE_JS' && name !== 'RENDER_PLAN_MODE_JS')
    .sort();
  assert.deepEqual(Object.keys(current).sort(), baseSet, 'named export set matches base minus retired js constants');
  assert.equal(baseSource.includes('\r'), false, 'base source is LF');
});

test('M508/M562 assembly.mjs has 0 node: imports, no retired js mode constants, and LF line endings', () => {
  const bytes = fs.readFileSync(ASSEMBLY_PATH);
  const source = bytes.toString('utf8');
  assert.equal(/\bfrom\s+['"]node:/.test(source), false, 'no node: module imports');
  assert.equal(/\brequire\(\s*['"]node:/.test(source), false, 'no node: require calls');
  assert.equal(source.includes('\r'), false, 'LF-only line endings');
  assert.equal(bytes.includes(0x0d), false, 'no CR bytes');
  assert.equal(/export\s+const\s+STYLE_KERNEL_MODE_JS\b/.test(source), false, 'STYLE_KERNEL_MODE_JS not exported');
  assert.equal(/export\s+const\s+RENDER_PLAN_MODE_JS\b/.test(source), false, 'RENDER_PLAN_MODE_JS not exported');
  assert.match(source, /export const STYLE_KERNEL_MODE_KERNEL = 'kernel';/);
  assert.equal(/styleKernelMode === STYLE_KERNEL_MODE_JS/.test(source), false, 'no js-mode branch remains');
  assert.equal(/styleKernelMode must be 'js' or 'kernel'/.test(source), false, 'stale js-or-kernel error text removed');
});

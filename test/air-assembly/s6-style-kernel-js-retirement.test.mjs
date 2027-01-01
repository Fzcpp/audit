// S6-5 / M508: the explicit legacy `styleKernelMode: 'js'` production oracle
// branch is gone from `createAir1RuntimeAssembly` (ADR-030/ADR-032 terminal
// state: kernel-only with no JS engine fallback path).
//
// 1. The style resolver is kernel-only with no JS engine fallback path: legacy
//    mode option keys on the JS options object are ignored and the pure kernel
//    path still executes (the kernel facade is constructed and resolves rows).
// 2. A real kernel-mode assembly on the committed dist unified core resolves
//    a simple element from the Rust style kernel (128-word v2 row, expected
//    background-color / font-size via `getStyleRecordV2`), exposes the kernel
//    facade and frozen resolver view, resolves `handle.ready` ok, serves
//    `::before` content from the kernel SCT1 content rows (M540 retired the JS
//    content delegate), and renders.
// 3. `src/air-assembly/assembly.mjs` keeps its named-export set minus the
//    retired mode constants (M562), has 0 `node:` imports, and stays LF-only.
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
import { STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { readV2F32 } from '../../src/air-runtime/style-record-v2-normalize.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { createFakePlatform, createMockGL2 } from './helpers.mjs';
import { createAir1RuntimeAssembly as createHelperAssembly } from './helpers.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const ASSEMBLY_PATH = path.join(AUDIT_ROOT, 'src', 'air-assembly', 'assembly.mjs');
const VIEWPORT = { width: 800, height: 600, dpr: 1 };
const CORE_WASM_REL = 'crates/audit-core/dist/audit_core.wasm';
const EXPECTED_NAMED_EXPORTS = [
  'AIR1_ASSEMBLY_VERSION',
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
// 1. Legacy mode keys are ignored: the kernel path always executes
// ---------------------------------------------------------------------------

test('M508 assembly ignores legacy styleKernelMode keys and always runs the pure kernel path', () => {
  for (const [label, value] of [
    ['js', 'js'],
    ['JS', 'JS'],
    ['empty string', ''],
    ['zero', 0],
    ['false', false],
    ['empty object', {}],
    ['wasm', 'wasm'],
  ]) {
    const handle = createRealAssembly(baseOptions({ styleKernelMode: value }));
    try {
      assert.notEqual(handle.styleKernelFacade, null, `${label}: kernel facade constructed`);
      assert.equal(handle.styleResolver.name, 'style-kernel-resolver', `${label}: kernel resolver view active`);
      assert.equal(handle.styleResolver.kernelFacade, handle.styleKernelFacade, `${label}: resolver backed by the kernel facade`);
      const resolved = handle.styleResolver.resolveTree(handle.root, { viewport: VIEWPORT });
      assert.equal(resolved.nodeErrors.length, 0, `${label}: kernel resolveTree has no node errors`);
      assert.ok(resolved.stylesV2 instanceof Map, `${label}: kernel v2 rows produced`);
      const frame = handle.renderFrame(16);
      assert.equal(frame.rendered, true, `${label}: kernel frame renders: ${frame.error}`);
      assert.equal(handle.getStats().kernelPlanBuilds, 1, `${label}: frame built through the kernel adapter`);
    } finally {
      closeHandle(handle);
    }
  }
});

test('M508 assembly ignores legacy styleKernelMode js through the test helper passthrough too', () => {
  const options = baseOptions({ styleKernelMode: 'js', renderPlanMode: 'kernel' });
  const handle = createHelperAssembly(options);
  try {
    assert.notEqual(handle.styleKernelFacade, null, 'helper passthrough: kernel facade constructed');
    assert.equal(handle.styleResolver.name, 'style-kernel-resolver', 'helper passthrough: kernel resolver view active');
    assert.equal(handle.renderFrame(16).rendered, true, 'helper passthrough: kernel frame renders');
  } finally {
    closeHandle(handle);
  }
  const baked = bakeCssTextsToPrecompiledTable(['.box { width: 120px; height: 40px }']);
  const handle2 = createHelperAssembly({
    platform: createFakePlatform({ gl: createMockGL2({}), viewport: VIEWPORT }),
    doc: buildDocumentFromHtml('<div class="box">hi</div>'),
    precompiledRules: baked.bytes,
    unifiedCore: distV5Core(),
    fontAsset: testFontAsset(),
    renderPlanMode: 'kernel',
    styleKernelMode: 'js',
  });
  try {
    assert.notEqual(handle2.styleKernelFacade, null, 'helper APR1 bytes path: kernel facade constructed');
    assert.ok(handle2.runtime.renderPlanCore, 'helper APR1 bytes path: kernel render-plan adapter resolved');
    assert.equal(handle2.renderFrame(16).rendered, true, 'helper APR1 bytes path: kernel frame renders');
  } finally {
    closeHandle(handle2);
  }
});

test('M508 assembly still accepts omitted, null and legacy kernel styleKernelMode values on the kernel path', async () => {
  for (const [label, value] of [
    ['omitted', undefined],
    ['null', null],
    ['kernel', 'kernel'],
  ]) {
    const options = baseOptions();
    if (value !== undefined) options.styleKernelMode = value;
    const handle = createRealAssembly(options);
    try {
      assert.equal('styleKernelMode' in handle, false, `${label}: no legacy mode knob on the handle`);
      assert.notEqual(handle.styleKernelFacade, null, `${label}: kernel facade constructed`);
      assert.equal(handle.styleResolver.name, 'style-kernel-resolver', `${label}: kernel resolver view active`);
      assert.equal((await handle.ready).ok, true, `${label}: kernel ready resolves ok`);
    } finally {
      closeHandle(handle);
    }
  }
});

// ---------------------------------------------------------------------------
// 2. Real kernel-mode assembly on committed dist resolves from Rust kernel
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
    assert.equal('styleKernelMode' in handle, false, 'no legacy style mode knob on the handle');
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
    assert.deepEqual(
      [
        readV2F32(row, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R),
        readV2F32(row, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G),
        readV2F32(row, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B),
        readV2F32(row, STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A),
      ],
      [1, 0, 0, 1],
      'background-color resolved by the Rust style kernel',
    );
    assert.equal(row[STYLE_V2_WORD.FONT_SIZE_KIND], 1, 'font-size scalar kind set');
    assert.equal(readV2F32(row, STYLE_V2_WORD.FONT_SIZE_VALUE), 20, 'font-size 20px resolved by the Rust style kernel');
    assert.deepEqual(
      { unit: row[STYLE_V2_WORD.WIDTH_UNIT], value: readV2F32(row, STYLE_V2_WORD.WIDTH_VALUE) },
      { unit: 1, value: 120 },
      'width 120px resolved',
    );
    assert.deepEqual(
      { unit: row[STYLE_V2_WORD.MARGIN_LEFT_UNIT], value: readV2F32(row, STYLE_V2_WORD.MARGIN_LEFT_VALUE) },
      { unit: 1, value: 10 },
      'margin-left 10px resolved',
    );
    assert.deepEqual(
      { unit: row[STYLE_V2_WORD.PADDING_TOP_UNIT], value: readV2F32(row, STYLE_V2_WORD.PADDING_TOP_VALUE) },
      { unit: 1, value: 5 },
      'padding-top 5px resolved',
    );
    assert.ok(Array.isArray(sideTables.resources), 'kernel side tables decoded');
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

test('M508/M562 assembly.mjs named exports equal the tower base minus the retired mode constants', async () => {
  const current = await import(pathToFileURL(ASSEMBLY_PATH).href);
  assert.deepEqual(Object.keys(current).sort(), EXPECTED_NAMED_EXPORTS, 'current named export set');
  assert.equal('STYLE_KERNEL_MODE_JS' in current, false, 'STYLE_KERNEL_MODE_JS export removed');
  assert.equal('RENDER_PLAN_MODE_JS' in current, false, 'RENDER_PLAN_MODE_JS export removed');
  assert.equal('STYLE_KERNEL_MODE_KERNEL' in current, false, 'STYLE_KERNEL_MODE_KERNEL export removed');
  assert.equal('RENDER_PLAN_MODE_KERNEL' in current, false, 'RENDER_PLAN_MODE_KERNEL export removed');

  const baseSource = execFileSync('git', ['show', 'audit-tower-base:src/air-assembly/assembly.mjs'], {
    cwd: AUDIT_ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const baseExports = [...baseSource.matchAll(/^export\s+(?:const|function|class)\s+([A-Za-z0-9_$]+)/gm)]
    .map((match) => match[1]);
  const hasDefault = /^export\s+default\s+/m.test(baseSource);
  const RETIRED_MODE_EXPORTS = new Set([
    'STYLE_KERNEL_MODE_JS',
    'RENDER_PLAN_MODE_JS',
    'STYLE_KERNEL_MODE_KERNEL',
    'RENDER_PLAN_MODE_KERNEL',
  ]);
  const baseSet = [...baseExports, ...(hasDefault ? ['default'] : [])]
    .filter((name) => !RETIRED_MODE_EXPORTS.has(name))
    .sort();
  assert.deepEqual(Object.keys(current).sort(), baseSet, 'named export set matches base minus retired mode constants');
  assert.equal(baseSource.includes('\r'), false, 'base source is LF');
});

test('M508/M562 assembly.mjs has 0 node: imports, no retired mode option keys, and LF line endings', () => {
  const bytes = fs.readFileSync(ASSEMBLY_PATH);
  const source = bytes.toString('utf8');
  assert.equal(/\bfrom\s+['"]node:/.test(source), false, 'no node: module imports');
  assert.equal(/\brequire\(\s*['"]node:/.test(source), false, 'no node: require calls');
  assert.equal(source.includes('\r'), false, 'LF-only line endings');
  assert.equal(bytes.includes(0x0d), false, 'no CR bytes');
  assert.equal(/export\s+const\s+STYLE_KERNEL_MODE_JS\b/.test(source), false, 'STYLE_KERNEL_MODE_JS not exported');
  assert.equal(/export\s+const\s+RENDER_PLAN_MODE_JS\b/.test(source), false, 'RENDER_PLAN_MODE_JS not exported');
  assert.equal(/export\s+const\s+STYLE_KERNEL_MODE_KERNEL\b/.test(source), false, 'STYLE_KERNEL_MODE_KERNEL not exported');
  assert.equal(/export\s+const\s+RENDER_PLAN_MODE_KERNEL\b/.test(source), false, 'RENDER_PLAN_MODE_KERNEL not exported');
  assert.equal(/\bstyleKernelMode\b/.test(source), false, 'no legacy style mode option key remains');
  assert.equal(/\brenderPlanMode\b/.test(source), false, 'no legacy render-plan mode option key remains');
  assert.equal(/\brenderPlanFallback\b/.test(source), false, 'no legacy render-plan fallback option key remains');
  assert.equal(/\blegacyWasm\b/.test(source), false, 'no legacy wasm option key remains');
  assert.equal(/\bshaperWasmBytes\b/.test(source), false, 'no legacy shaper wasm option key remains');
  assert.equal(/\blayoutWasmUrl\b/.test(source), false, 'no legacy layout wasm url option key remains');
});

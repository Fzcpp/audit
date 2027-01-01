// M292: the AIR1 runtime assembly never reads or writes the module-global
// default layout wasm registry (`src/air-layout/rust-layout.mjs`
// setDefaultLayoutWasmSource / hasDefaultLayoutWasmSource). The assembly uses
// only its explicit kernel/unified-core layout adapter binding; the ambient
// registry exports stay in rust-layout.mjs for Scope-external layout tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import {
  clearDefaultLayoutWasmExports,
  hasDefaultLayoutWasmSource,
  setDefaultLayoutWasmSource,
} from '../../src/air-layout/rust-layout.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { createFakePlatform, createMockGL2 } from '../air-assembly/helpers.mjs';

const ASSEMBLY_SOURCE_URL = new URL('../../src/air-assembly/assembly.mjs', import.meta.url);
const RUST_LAYOUT_SOURCE_URL = new URL('../../src/air-layout/rust-layout.mjs', import.meta.url);
const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const VIEWPORT = { width: 300, height: 200, dpr: 1 };
const BOX_HTML = '<div id="box" style="width:120px;height:40px;background:#ff0000"></div>';
const EMPTY_RULES = bakeCssTextsToPrecompiledTable([]).bytes;
const CORE_BYTES = new Uint8Array(fs.readFileSync(CORE_WASM_URL));

const TEST_FONT_ASSET = encodeFontAsset({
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

function freshCoreBinding() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(CORE_BYTES), {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

function makePlatform() {
  return createFakePlatform({ gl: createMockGL2({}), viewport: VIEWPORT });
}

function closeHandle(handle) {
  try {
    if (handle) handle.dispose();
  } catch (_disposeError) {
    // best-effort teardown
  }
}

test('M292 assembly.mjs has no production dependency on the test-only default layout wasm registry', () => {
  const source = fs.readFileSync(ASSEMBLY_SOURCE_URL, 'utf8');
  for (const token of [
    'hasDefaultLayoutWasmSource',
    'setDefaultLayoutWasmSource',
    'setDefaultLayoutWasmExports',
    'clearDefaultLayoutWasmExports',
    'defaultWasmExports',
    'defaultWasmSource',
    'defaultWasmInstantiated',
  ]) {
    assert.equal(source.includes(token), false, `assembly.mjs must not reference ${token}`);
  }
  const specifiers = [...source.matchAll(/(?:from\s+|import\s*)['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.equal(
    specifiers.includes('../air-layout/rust-layout.mjs'),
    false,
    'assembly.mjs must not import the rust-layout default registry module directly',
  );
  assert.equal(/\bfrom\s+['"]node:/.test(source), false, 'assembly.mjs has no node: imports');
  assert.equal(source.includes('\r'), false, 'assembly.mjs stays LF-only');

  // The ambient registry exports remain in rust-layout.mjs for the
  // Scope-external layout tests; the production assembly path never uses them.
  const rustSource = fs.readFileSync(RUST_LAYOUT_SOURCE_URL, 'utf8');
  for (const exportName of [
    'setDefaultLayoutWasmSource',
    'setDefaultLayoutWasmExports',
    'clearDefaultLayoutWasmExports',
    'hasDefaultLayoutWasmSource',
  ]) {
    assert.ok(
      new RegExp(`export function ${exportName}\\(`).test(rustSource),
      `rust-layout.mjs keeps the ${exportName} export for Scope-external tests`,
    );
  }
});

test('M292 assembly fails closed without an explicit layout source even when the ambient default registry is populated', async () => {
  clearDefaultLayoutWasmExports();
  setDefaultLayoutWasmSource(CORE_BYTES);
  assert.equal(hasDefaultLayoutWasmSource(), true, 'ambient default layout registry is populated before construction');

  const handle = createAir1RuntimeAssembly({
    platform: makePlatform(),
    html: '<div id="box"></div>',
    precompiledRules: EMPTY_RULES,
    styleKernel: freshCoreBinding(),
    fontAsset: TEST_FONT_ASSET,
    viewport: VIEWPORT,
  });
  try {
    assert.equal(hasDefaultLayoutWasmSource(), true, 'assembly construction leaves the ambient registry populated');

    const ready = await handle.ready;
    assert.equal(ready.ok, false, 'assembly ready fails closed without an explicit layout source');
    assert.ok(ready.layoutWasm && ready.layoutWasm.ok === false, 'ready reports a layoutWasm failure');
    assert.equal(
      ready.layoutWasm.error && ready.layoutWasm.error.code,
      AIR_ASSEMBLY_ERROR.LAYOUT_WASM_FAILED,
      'layoutWasm failure carries LAYOUT_WASM_FAILED',
    );
    assert.match(ready.error.message, /no layout wasm source/);

    const frame = handle.renderFrame(16);
    assert.equal(frame.rendered, false, 'frame fails closed instead of reading the ambient default registry');
    assert.equal(frame.code, AIR_ASSEMBLY_ERROR.LAYOUT_WASM_FAILED);
    assert.equal(hasDefaultLayoutWasmSource(), true, 'frame leaves the ambient registry untouched');
  } finally {
    closeHandle(handle);
    clearDefaultLayoutWasmExports();
  }
});

test('M292 explicit unified-core binding drives layout while the ambient default registry stays clear and untouched', () => {
  clearDefaultLayoutWasmExports();
  assert.equal(hasDefaultLayoutWasmSource(), false, 'ambient default layout registry starts clear');

  const handle = createAir1RuntimeAssembly({
    platform: makePlatform(),
    html: BOX_HTML,
    precompiledRules: EMPTY_RULES,
    unifiedCore: freshCoreBinding(),
    fontAsset: TEST_FONT_ASSET,
    viewport: VIEWPORT,
  });
  try {
    assert.equal(
      hasDefaultLayoutWasmSource(),
      false,
      'assembly construction registers no ambient default layout source',
    );
    assert.equal(handle.layoutEngine.source, 'wasm', 'layout engine runs on the explicit unified-core binding');

    const frame = handle.renderFrame(16);
    assert.equal(frame.rendered, true, frame.error || 'explicit unified-core frame renders');
    const box = handle.runtime.getLayoutBox(handle.doc.getElementById('box'));
    assert.ok(box, 'box laid out from the explicit unified-core binding');
    assert.equal(box.w, 120);
    assert.equal(box.h, 40);
    assert.equal(hasDefaultLayoutWasmSource(), false, 'layout pass leaves the ambient registry clear');
  } finally {
    closeHandle(handle);
    clearDefaultLayoutWasmExports();
  }
});

test('M292 explicit layout binding ignores a populated ambient default layout registry', () => {
  clearDefaultLayoutWasmExports();
  setDefaultLayoutWasmSource(new Uint8Array([1, 2, 3, 4]));
  assert.equal(hasDefaultLayoutWasmSource(), true, 'ambient registry holds an invalid sentinel source');

  const handle = createAir1RuntimeAssembly({
    platform: makePlatform(),
    html: BOX_HTML,
    precompiledRules: EMPTY_RULES,
    unifiedCore: freshCoreBinding(),
    fontAsset: TEST_FONT_ASSET,
    viewport: VIEWPORT,
  });
  try {
    const frame = handle.renderFrame(16);
    assert.equal(frame.rendered, true, frame.error || 'explicit binding renders despite the ambient sentinel');
    const box = handle.runtime.getLayoutBox(handle.doc.getElementById('box'));
    assert.ok(box && box.w === 120 && box.h === 40, 'layout geometry comes from the explicit binding');
    assert.equal(hasDefaultLayoutWasmSource(), true, 'ambient registry sentinel stays untouched');
  } finally {
    closeHandle(handle);
    clearDefaultLayoutWasmExports();
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import * as ns from '../../src/air-assembly/assembly.mjs';
import { AIR_ASSEMBLY_ERROR, AirAssemblyError } from '../../src/air-assembly/errors.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { createFakePlatform, createMockGL2, buildTestTtf } from './helpers.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';
const ASSEMBLY_URL = new URL('../../src/air-assembly/assembly.mjs', import.meta.url);
const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const VIEWPORT = { width: 400, height: 300, dpr: 1 };
const EMPTY_RULES = bakeCssTextsToPrecompiledTable(['#box { width: 40px; height: 20px; }']).bytes;
const TTF = buildTestTtf();

let coreBindingCache = null;
function coreBinding() {
  if (coreBindingCache === null) {
    const buf = fs.readFileSync(CORE_WASM_URL);
    coreBindingCache = loadCoreWasm({
      wasmBytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice(),
      abi: 5,
    });
  }
  return coreBindingCache;
}

function testFontAsset() {
  return encodeFontAsset({
    version: 2,
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 0,
    faceIndex: 0,
    fontHash: 0x05123777,
    codePoints: [0x20, 0x41],
    advancesUnits: [250, 620],
  });
}

test('M1231 ADR-037 pass 2 source hygiene, BASE_SHA pin, and unchanged export arity', () => {
  assert.equal(BASE_SHA, '60fd7707415d3928815a1e07062d46d5e45c8c6e');
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  const raw = fs.readFileSync(ASSEMBLY_URL, 'utf8');
  assert.equal(raw.includes('\r'), false, 'pure LF line endings');
  assert.equal(/from\s*['"]node:/.test(raw), false, 'no node: imports in assembly.mjs');
  assert.equal(/catch\s*\{/.test(raw), false, 'no parameterless swallow catch');
  assert.equal(/catch\s*\([^)]*\)\s*\{\s*\}/.test(raw), false, 'no empty catch body');
  assert.deepEqual(Object.keys(ns).sort(), [
    'AIR1_ASSEMBLY_VERSION',
    'createAir1RuntimeAssembly',
    'decodePrecompiledRules',
    'default',
    'normalizePrecompiledRulesOption',
  ]);
  assert.equal(ns.createAir1RuntimeAssembly.length, 0);
  assert.equal(ns.default.length, 0);
  assert.equal(ns.decodePrecompiledRules.length, 1);
  assert.equal(ns.normalizePrecompiledRulesOption.length, 1);
  assert.equal(ns.default, ns.createAir1RuntimeAssembly);
});

test('M1231 mutation negative: platform.loadFont rejection rejects handle.ready with typed cause and never falls back to substitute glyphs', async () => {
  let fallbackRasterCalls = 0;
  let loadFontCalls = 0;
  const hostBoom = new Error('mutated host font loader failure');
  const gl = createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: VIEWPORT,
    loadFont: () => {
      loadFontCalls += 1;
      return Promise.reject(hostBoom);
    },
    rasterizeGlyph: () => {
      fallbackRasterCalls += 1;
      return null;
    },
  });
  const handle = ns.createAir1RuntimeAssembly({
    platform,
    unifiedCore: coreBinding(),
    fontAsset: testFontAsset(),
    fontBytes: TTF,
    fontFamily: 'TestSans',
    precompiledRules: EMPTY_RULES,
    viewport: VIEWPORT,
    html: '<div style="font-family: TestSans; font-size: 20px">A</div>',
  });
  try {
    let rejected = null;
    await assert.rejects(handle.ready, (err) => {
      rejected = err;
      assert.ok(err instanceof AirAssemblyError);
      assert.equal(err.code, AIR_ASSEMBLY_ERROR.FONT_LOAD_FAILED);
      assert.equal(err.cause, hostBoom);
      return true;
    });
    assert.equal(handle.fontState, 'failed');
    assert.equal(handle.fontError, rejected);
    assert.equal(loadFontCalls, 1, 'loadFont never retried on a fallback path');
    assert.equal(fallbackRasterCalls, 0, 'fallback glyph raster path never invoked');
  } finally {
    handle.dispose();
  }
});

test('M1231 mutation negative: platform.decodeImage rejection rejects handle.ready with typed cause and never uses env.decodeImage fallback', async () => {
  let envFallbackCalls = 0;
  const decodeBoom = new Error('mutated decoder failure');
  const platform = createFakePlatform({
    gl: createMockGL2({}),
    viewport: VIEWPORT,
    decodeImage: () => Promise.reject(decodeBoom),
  });
  const handle = ns.createAir1RuntimeAssembly({
    platform,
    unifiedCore: coreBinding(),
    fontAsset: testFontAsset(),
    env: {
      decodeImage() {
        envFallbackCalls += 1;
        return Promise.resolve({ image: {}, width: 4, height: 4 });
      },
    },
    images: ['mutated.png'],
    precompiledRules: EMPTY_RULES,
    viewport: VIEWPORT,
    html: '<img src="mutated.png" style="width:4px;height:4px">',
  });
  try {
    await assert.rejects(handle.ready, (err) => {
      assert.ok(err instanceof AirAssemblyError);
      assert.equal(err.code, AIR_ASSEMBLY_ERROR.IMAGE_DECODE_FAILED);
      return true;
    });
    assert.equal(handle.imageState, 'failed');
    assert.ok(handle.imageError.cause, 'typed image error carries cause chain');
    assert.equal(envFallbackCalls, 0, 'env.decodeImage fallback never invoked');
  } finally {
    handle.dispose();
  }
});

test('M1231 mutation negative: missing layout core rejects handle.ready with LAYOUT_WASM_FAILED and no fallback engine', async () => {
  const core = coreBinding();
  const handle = ns.createAir1RuntimeAssembly({
    platform: createFakePlatform({ gl: createMockGL2({}), viewport: VIEWPORT }),
    styleKernel: { core: { exports: core.exports, memory: core.memory } },
    fontAsset: testFontAsset(),
    precompiledRules: EMPTY_RULES,
    viewport: VIEWPORT,
    html: '<div id="box">A</div>',
  });
  try {
    await assert.rejects(handle.ready, (err) => {
      assert.ok(err instanceof AirAssemblyError);
      assert.equal(err.code, AIR_ASSEMBLY_ERROR.LAYOUT_WASM_FAILED);
      return true;
    });
    assert.throws(() => handle.layoutEngine.layoutTree(handle.root, {}), (err) => (
      err instanceof AirAssemblyError && err.code === AIR_ASSEMBLY_ERROR.LAYOUT_WASM_FAILED
    ));
  } finally {
    handle.dispose();
  }
});

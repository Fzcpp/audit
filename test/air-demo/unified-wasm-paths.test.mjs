import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync } from 'node:zlib';

import {
  DEFAULT_CORE_URL,
  DEFAULT_CORE_BR_URL,
  CORE_WASM_RELATIVE_PATH,
  CORE_WASM_BR_RELATIVE_PATH,
  fetchCoreWasm,
  bootAir1StaticDemo,
  buildDemoHtml,
  DEMO_CSS_TEXTS,
  getDemoPrecompiledRules,
} from '../../demo/air1-static/boot.mjs';
import { fetchWasmWithLoader } from '../../src/air-web-boot/resources.mjs';
import { ATLAS_PLAN_ABI, hasAtlasPlanExports, createAtlasPlanKernel } from '../../src/air-texture/atlas-plan-kernel.mjs';
import {
  bakeFontAsset,
  DEFAULT_WASM_PATH,
  FAF1_CLI_HELP,
} from '../../tools/font-asset-bake/bake-font-asset.mjs';
import { advanceForCodePoint } from '../../tools/font-asset-bake/font-asset-format.mjs';
import {
  FONT_SHAPER_WASM_REL,
  OWN_KERNEL_WASM_REL,
  buildPrototypePath,
  resolveOwnRustAssets,
} from '../../tools/mountir/own-rust-assets.mjs';
import { bakeCssTextsToPrecompiled } from '../../tools/air-compiler/bake-rules.mjs';
import { createFakeEnv, createMockGL2 } from '../air-web-boot/helpers.mjs';
import { buildMinimalTtf } from '../air-font/fixture.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TEST_DIR, '..', '..');
const DIST_V5_REL = 'crates/audit-core/dist/audit_core.wasm';
const DIST_V5_BR_REL = 'crates/audit-core/dist/audit_core.wasm.br';
const DELETED_CORE_SUBSTR = 'audit-core/dist-v5/audit_core.wasm';

function readRepoFile(rel) {
  return fs.readFileSync(path.join(ROOT, rel));
}

function readCoreWasm() {
  return new Uint8Array(readRepoFile(DIST_V5_REL));
}

test('WP-UNI (a): demo boot.mjs references dist paths only and .br twin round-trips byte-identical', () => {
  const source = fs.readFileSync(path.join(ROOT, 'demo', 'air1-static', 'boot.mjs'), 'utf8');
  assert.equal(source.includes(DELETED_CORE_SUBSTR), false, 'demo boot must not reference retired audit-core/dist-v5');
  assert.equal(source.includes('audit-core/dist-v1/'), false, 'demo boot must not reference retired audit-core/dist-v1/');
  assert.equal(source.includes('audit-core/dist-v2/'), false, 'demo boot must not reference retired audit-core/dist-v2/');
  assert.equal(source.includes('audit-core/dist-v3/'), false, 'demo boot must not reference retired audit-core/dist-v3/');
  assert.equal(source.includes('audit-core/dist-v4/'), false, 'demo boot must not reference retired audit-core/dist-v4/');
  assert.equal(source.includes('crates/audit-font-shaper/dist/'), false, 'demo boot must not reference standalone font dist');
  assert.equal(source.includes('LEGACY_SHAPER_URL'), false, 'demo boot must not retain legacy standalone shaper URL');
  assert.ok(source.includes('../../crates/audit-core/dist/audit_core.wasm'), 'demo boot references dist wasm path');
  assert.ok(source.includes('../../crates/audit-core/dist/audit_core.wasm.br'), 'demo boot references dist .wasm.br path');

  assert.equal(CORE_WASM_RELATIVE_PATH, DIST_V5_REL);
  assert.equal(CORE_WASM_BR_RELATIVE_PATH, DIST_V5_BR_REL);
  assert.ok(DEFAULT_CORE_URL.endsWith(DIST_V5_REL));
  assert.ok(DEFAULT_CORE_BR_URL.endsWith(DIST_V5_BR_REL));
  assert.ok(fs.existsSync(new URL(DEFAULT_CORE_URL)));
  assert.ok(fs.existsSync(new URL(DEFAULT_CORE_BR_URL)));

  const plain = readRepoFile(DIST_V5_REL);
  const compressed = readRepoFile(DIST_V5_BR_REL);
  const decompressed = brotliDecompressSync(compressed);
  assert.equal(decompressed.length, plain.length);
  assert.ok(decompressed.equals(plain), '.wasm.br decompresses byte-identical to committed .wasm');
});

test('WP-UNI (a): demo fetchCoreWasm selects dist brotli and never falls back to plain on failure', async () => {
  const plain = readRepoFile(DIST_V5_REL);
  const compressed = readRepoFile(DIST_V5_BR_REL);

  const brCalls = [];
  const brResult = await fetchCoreWasm(async (url) => {
    const u = String(url);
    brCalls.push(u);
    if (u === DEFAULT_CORE_BR_URL) {
      return { ok: true, status: 200, arrayBuffer: async () => compressed };
    }
    return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
  }, {
    decompressBr: (bytes) => new Uint8Array(brotliDecompressSync(bytes)),
  });
  assert.equal(brResult.source, 'br');
  assert.equal(brResult.url, DEFAULT_CORE_BR_URL);
  assert.equal(Buffer.from(brResult.bytes).equals(plain), true);
  assert.deepEqual(brCalls, [DEFAULT_CORE_BR_URL]);

  const failCalls = [];
  await assert.rejects(
    fetchCoreWasm(async (url) => {
      const u = String(url);
      failCalls.push(u);
      if (u === DEFAULT_CORE_URL) {
        return { ok: true, status: 200, arrayBuffer: async () => plain };
      }
      return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
    }, {
      decompressBr: (bytes) => new Uint8Array(brotliDecompressSync(bytes)),
    }),
    (err) => err && err.code === 'AIR_WEB_BOOT_WASM_FETCH_FAILED' && err.details && err.details.url === DEFAULT_CORE_BR_URL,
  );
  assert.deepEqual(failCalls, [DEFAULT_CORE_BR_URL], 'plain .wasm is never fetched as a fallback');

  const plainCalls = [];
  const plainResult = await fetchWasmWithLoader(DEFAULT_CORE_URL, { preferBr: false }, {
    fetchBytes: async (url) => {
      plainCalls.push(String(url));
      return { ok: true, status: 200, arrayBuffer: async () => plain };
    },
  });
  assert.equal(plainResult.source, 'plain');
  assert.equal(plainResult.url, DEFAULT_CORE_URL);
  assert.equal(Buffer.from(plainResult.bytes).equals(plain), true);
  assert.deepEqual(plainCalls, [DEFAULT_CORE_URL]);
});

test('WP-UNI (a): demo precompiled rules match DEMO_CSS_TEXTS and boot instantiates committed dist once', async () => {
  const baked = await bakeCssTextsToPrecompiled([...DEMO_CSS_TEXTS]);
  assert.deepEqual(Array.from(getDemoPrecompiledRules()), Array.from(baked));

  const coreBytes = readCoreWasm();
  const gl = createMockGL2({});
  const fake = createFakeEnv({ gl });
  const raf = (cb) => { setTimeout(() => cb(16), 1); return 1; };
  const fetchStub = async () => ({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) });
  const env = {
    ...fake.env,
    realDocument: fake.env.document,
    globalThis,
    window: fake.env.window || globalThis,
    requestAnimationFrame: raf,
    cancelAnimationFrame: () => {},
    fetch: fetchStub,
  };
  const fakeWindow = { location: { search: '', href: 'http://127.0.0.1/' }, requestAnimationFrame: raf };
  const fakeGlobal = { ...globalThis, document: fake.env.document, window: fakeWindow };
  const result = await bootAir1StaticDemo({
    globalThis: fakeGlobal,
    document: fake.env.document,
    window: fakeWindow,
    env,
    disableFont: true,
    coreWasmBytes: coreBytes,
    fetch: fetchStub,
    minFrames: 2,
  });
  try {
    assert.equal(result.ok, true, `demo boot failed: ${result.error}`);
    assert.equal(result.state.ready, true);
    assert.equal(result.state.core.loaded, true);
    assert.equal(result.state.core.capabilities, 0x7ffffffe);
    assert.ok(result.state.core.url.endsWith(DIST_V5_REL), `core loaded from ${result.state.core.url}`);
    assert.equal(result.state.coreUrl.endsWith(DIST_V5_REL), true);
    assert.equal(result.state.failedFrames, 0);
    assert.ok(result.state.framesRendered >= 2);
    assert.ok(result.handle.fontEngine, 'assembly handle exposes fontEngine bound to unifiedCore');
  } finally {
    result.handle.dispose();
  }
  assert.equal(buildDemoHtml({ includeText: false }).includes('demo-label'), false);
});

test('WP-UNI (b): committed dist exports all required fs_*, all 3 fs_atlas_plan* functions and ABI 5', () => {
  const bytes = readCoreWasm();
  const mod = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(mod).length, 0, 'dist must have 0 imports');
  const names = new Set(WebAssembly.Module.exports(mod).map((entry) => entry.name));

  const requiredFontShaperFunctions = [
    'fs_input_capacity',
    'fs_input_ensure_capacity',
    'fs_input_ptr',
    'fs_parse_face',
    'fs_units_per_em',
    'fs_font_hash',
    'fs_ascender_px',
    'fs_descender_px',
    'fs_line_height_px',
    'fs_advance_of',
    'fs_kern_of',
    'fs_output_ptr',
    'fs_fill_advances',
    'fs_check_shaping',
    'fs_glyph_bbox',
    'fs_atlas_plan',
    'fs_atlas_plan_output_ptr',
    'fs_atlas_plan_output_len',
  ];
  for (const name of requiredFontShaperFunctions) {
    assert.equal(names.has(name), true, `dist missing export ${name}`);
  }
  for (const name of ['fs_atlas_plan', 'fs_atlas_plan_output_ptr', 'fs_atlas_plan_output_len']) {
    assert.equal(names.has(name), true, `dist missing atlas-plan export ${name}`);
  }
  assert.ok(names.has('memory'), 'dist exports memory');
  assert.ok(names.has('air_core_abi_version'), 'dist exports air_core_abi_version');

  const instance = new WebAssembly.Instance(mod, {});
  assert.equal(instance.exports.air_core_abi_version(), 5);
  assert.equal(hasAtlasPlanExports(instance.exports), true);

  const kernel = createAtlasPlanKernel(instance);
  const plan = kernel.plan({ pageWidth: 32, pageHeight: 32, padding: 1, maxPages: 1, glyphs: [[4, 4], [6, 4]] });
  assert.equal(plan.ok, true);
  assert.equal(plan.placedCount, 2);
});

test('WP-UNI (c): ATLAS_PLAN_ABI.ARTIFACT is the unified dist path and exists on disk', () => {
  assert.equal(ATLAS_PLAN_ABI.ARTIFACT, DIST_V5_REL);
  assert.ok(fs.existsSync(path.join(ROOT, ATLAS_PLAN_ABI.ARTIFACT)));
  const kernelSource = fs.readFileSync(path.join(ROOT, 'src', 'air-texture', 'atlas-plan-kernel.mjs'), 'utf8');
  assert.equal(/from\s+['"]node:/.test(kernelSource), false, 'atlas-plan-kernel.mjs must have 0 node: imports');
});

test('WP-UNI (d): bake-font-asset default wasm path resolves and runs production bake + metric calls', async () => {
  const expectedDefault = path.resolve(ROOT, DIST_V5_REL);
  assert.equal(path.resolve(DEFAULT_WASM_PATH), expectedDefault);
  assert.equal(fs.existsSync(DEFAULT_WASM_PATH), true);
  assert.ok(FAF1_CLI_HELP.includes(DIST_V5_REL));
  assert.equal(FAF1_CLI_HELP.includes('crates/audit-font-shaper/dist/'), false);
  assert.equal(path.resolve(ROOT, FONT_SHAPER_WASM_REL), expectedDefault);
  assert.equal(fs.existsSync(OWN_KERNEL_WASM_REL) || fs.existsSync(path.join(ROOT, OWN_KERNEL_WASM_REL)), true);

  const defaultBytes = readRepoFile(FONT_SHAPER_WASM_REL);
  const { instance } = await WebAssembly.instantiate(defaultBytes);
  assert.equal(instance.exports.air_core_abi_version(), 5);
  const ptr = instance.exports.fs_input_ensure_capacity(64);
  assert.ok(ptr > 0 && ptr % 64 === 0);

  const fontBytes = buildMinimalTtf({ unitsPerEm: 1000 });
  const defaultBake = await bakeFontAsset({
    fontBytes,
    fontSizePx: 1000,
    codePoints: [65, 86],
    kernScope: 'all',
  });
  assert.equal(defaultBake.meta.unitsPerEm, 1000);
  assert.equal(advanceForCodePoint(defaultBake.asset, 65), 600);
  assert.equal(advanceForCodePoint(defaultBake.asset, 86), 620);

  const explicitBake = await bakeFontAsset({
    fontBytes,
    wasmPath: path.join(ROOT, DIST_V5_REL),
    fontSizePx: 1000,
    codePoints: [65, 86],
    kernScope: 'all',
  });
  assert.deepEqual(Array.from(defaultBake.bytes), Array.from(explicitBake.bytes));

  const assets = resolveOwnRustAssets({ kernelMode: 'own-rust' }, ROOT);
  assert.equal(OWN_KERNEL_WASM_REL, DIST_V5_REL);
  assert.equal(FONT_SHAPER_WASM_REL, DIST_V5_REL);
  assert.equal(assets.ownRust.kernelWasm.path, DIST_V5_REL);
  assert.equal(assets.ownRust.fontShaperWasm.path, DIST_V5_REL);
  assert.equal(fs.existsSync(path.join(ROOT, assets.ownRust.kernelWasm.path)), true);
  assert.equal(fs.existsSync(path.join(ROOT, assets.ownRust.fontShaperWasm.path)), true);
  assert.ok(buildPrototypePath({ kernelMode: 'own-rust' }).includes(encodeURIComponent('dist')));
});

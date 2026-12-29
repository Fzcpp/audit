// M183: unified `audit_core.wasm` (+ `.wasm.br`) is the default web
// boot/assembly source. The real AIR1 assembly resolves the default core
// candidates when no explicit core form / legacy wasm input is supplied, fails
// closed on fetch/load failures, forwards the core to layout/font/render
// capabilities, and stops fetching the standalone layout/shaper wasm by
// default. Explicit legacy inputs (layout/shaper bytes) and the explicit
// `legacyWasm: true` option keep the legacy standalone path. Pure Node with
// mocked fetch/GL; no browser, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { brotliDecompressSync } from 'node:zlib';

import {
  createAirGameBoot,
  resolveCoreWasmUrl,
  resolveCoreWasmUrlCandidates,
} from '../../src/air-web-boot/index.mjs';
import { AIR_WEB_BOOT_ERROR as CODES, isAirWebBootError } from '../../src/air-web-boot/errors.mjs';
import { AirFontShaper } from '../../src/air-font/font-shaper.mjs';
import { resolveRenderPlanKernel } from '../../src/air-runtime/index.mjs';
import {
  clearDefaultLayoutWasmExports,
  setDefaultLayoutWasmSource,
} from '../../src/air-layout/rust-layout.mjs';
import {
  buildTestTtf,
  createFakeEnv,
  createMockGL2,
  readFontShaperWasm,
  readLayoutWasm,
} from './helpers.mjs';

const BASE = 'https://games.test/m183/index.html';
const CORE_URL = resolveCoreWasmUrl(BASE);
const CORE_BR_URL = `${CORE_URL}.br`;
const LAYOUT_DEFAULT_URL = 'https://games.test/crates/audit-layout-kernel/dist/audit_layout_kernel.wasm';
const SIMPLE_HTML = '<html><body><p>m183</p></body></html>';
const BOX_HTML = '<html><body><div id="box" style="width:120px;height:40px;font-family:TestSans;font-size:20px;background:#ff0000">A</div></body></html>';

function readDist(rel) {
  const buf = readFileSync(new URL(`../../${rel}`, import.meta.url));
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
}

const CORE_BYTES = readDist('crates/audit-core/dist/audit_core.wasm');
const CORE_BR_BYTES = readDist('crates/audit-core/dist/audit_core.wasm.br');

function restoreDefaultLayoutWasm() {
  setDefaultLayoutWasmSource(readLayoutWasm());
}

test('M183 default real-assembly boot fetches audit_core.wasm and forwards layout/font/render capabilities', async () => {
  clearDefaultLayoutWasmExports();
  const calls = [];
  const ttf = buildTestTtf();
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const resolverSources = [];
  let boot;
  try {
    boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl: BASE,
      fetchBytes: (url) => {
        calls.push(String(url));
        if (url === CORE_URL) return Promise.resolve(CORE_BYTES);
        return Promise.reject(new Error(`404 ${url}`));
      },
      options: {
        html: BOX_HTML,
        fontBytes: ttf,
        fontFamily: 'TestSans',
        renderPlanKernelResolver: (source) => {
          resolverSources.push(source);
          return resolveRenderPlanKernel(source);
        },
      },
    });
    await boot.init();
    assert.ok(boot.core, 'default boot loads the unified core');
    assert.equal(boot.unifiedCore, boot.core, 'unifiedCore aliases core');
    assert.equal(boot.core.capabilities, 0x7e);
    assert.deepEqual(calls, [CORE_URL], 'only the default core candidate is fetched (no standalone layout/shaper wasm)');
    assert.equal(calls.some((url) => url.includes('audit_layout_kernel') || url.includes('audit_font_shaper')), false);
    const diag = boot.getDiagnostics().core;
    assert.equal(diag.enabled, true);
    assert.equal(diag.source, 'plain');
    assert.equal(diag.url, CORE_URL);
    assert.equal(diag.capabilities, 0x7e);
    const handle = boot.runtimeHandle;
    assert.ok(handle, 'real assembly handle exposed');
    assert.equal(handle.shaper instanceof AirFontShaper, true, 'font engine wraps the core FONT namespace');
    assert.equal(handle.shaper.exports, boot.core.exports, 'font shaper shares the boot core exports');
    const kernel = handle.runtime.renderPlanKernel;
    assert.ok(kernel, 'RENDER-capable default core resolves the runtime render-plan kernel');
    assert.equal(kernel.mode, 'unified-core');
    assert.equal(resolverSources.length, 1);
    assert.equal(resolverSources[0].unifiedCore, boot.core);
    const frame = boot.render(16);
    assert.equal(frame.rendered, true, 'default core boot renders a frame');
    assert.ok(gl.state.draws.length >= 1);
    const box = handle.runtime.getLayoutBox(boot.doc.getElementById('box'));
    assert.ok(box && box.w === 120 && box.h === 40, `box laid out via core layout, got ${box && box.w}x${box && box.h}`);
  } finally {
    if (boot) boot.dispose();
    restoreDefaultLayoutWasm();
  }
});

test('M183 default boot falls back to audit_core.wasm.br after a plain 404 (fail-closed br path)', async () => {
  clearDefaultLayoutWasmExports();
  const calls = [];
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const ttf = buildTestTtf();
  let boot;
  try {
    boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl: BASE,
      fetchBytes: (url) => {
        calls.push(String(url));
        if (url === CORE_BR_URL) return Promise.resolve(CORE_BR_BYTES);
        return Promise.reject(new Error(`404 ${url}`));
      },
      options: {
        html: BOX_HTML,
        fontBytes: ttf,
        fontFamily: 'TestSans',
        decompressBrotli: (bytes) => new Uint8Array(brotliDecompressSync(Buffer.from(bytes))),
      },
    });
    await boot.init();
    assert.equal(boot.core.capabilities, 0x7e);
    assert.deepEqual(calls.slice(0, 2), [CORE_URL, CORE_BR_URL], 'plain candidate probed first, then the .wasm.br twin');
    const diag = boot.getDiagnostics().core;
    assert.equal(diag.enabled, true);
    assert.equal(diag.source, 'br');
    assert.equal(diag.url, CORE_BR_URL);
    assert.equal(diag.compressedBytes, CORE_BR_BYTES.byteLength);
    assert.equal(diag.decompressedBytes, CORE_BYTES.byteLength);
    const frame = boot.render(16);
    assert.equal(frame.rendered, true, 'brotli-loaded core renders a frame');
  } finally {
    if (boot) boot.dispose();
    restoreDefaultLayoutWasm();
  }
});

test('M183 default boot fails closed CORE_WASM_FETCH_FAILED when no core candidate resolves (no standalone fallback)', async () => {
  clearDefaultLayoutWasmExports();
  const calls = [];
  const envBundle = createFakeEnv({ gl: createMockGL2({}) });
  let boot;
  try {
    boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl: BASE,
      fetchBytes: (url) => {
        calls.push(String(url));
        return Promise.reject(new Error(`404 ${url}`));
      },
      options: { html: SIMPLE_HTML },
    });
    await assert.rejects(boot.init(), (err) => {
      assert.equal(isAirWebBootError(err), true);
      assert.equal(err.code, CODES.CORE_WASM_FETCH_FAILED);
      return true;
    });
    assert.equal(boot.state, 'failed');
    assert.equal(boot.core, null);
    assert.equal(boot.runtimeHandle, null);
    assert.deepEqual(calls, resolveCoreWasmUrlCandidates(BASE), 'all default core candidates probed');
    assert.equal(calls.some((url) => url.includes('audit_layout_kernel')), false, 'no standalone layout kernel fetch on the default path');
  } finally {
    if (boot) boot.dispose();
    restoreDefaultLayoutWasm();
  }
});

test('M183 explicit legacy layout/shaper bytes skip the default core and keep the standalone path', async () => {
  clearDefaultLayoutWasmExports();
  const calls = [];
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const shaperBytes = readFontShaperWasm();
  const layoutBytes = readLayoutWasm();
  let boot;
  try {
    boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl: BASE,
      fetchBytes: (url) => {
        calls.push(String(url));
        return Promise.reject(new Error(`unexpected fetch ${url}`));
      },
      shaperWasmBytes: shaperBytes,
      layoutWasmBytes: layoutBytes,
      options: { html: BOX_HTML },
    });
    await boot.init();
    assert.equal(boot.core, null, 'explicit legacy wasm inputs keep the legacy path (no core)');
    assert.deepEqual(calls, [], 'no core or standalone layout wasm is fetched');
    assert.deepEqual(boot.getDiagnostics().core, { enabled: false, source: null, url: null, capabilities: null });
    const frame = boot.render(16);
    assert.equal(frame.rendered, true, 'legacy bytes boot renders');
  } finally {
    if (boot) boot.dispose();
    restoreDefaultLayoutWasm();
  }
});

test('M183 legacyWasm: true opts into the legacy standalone layout fetch and rejects invalid/conflicting shapes', async () => {
  clearDefaultLayoutWasmExports();
  const calls = [];
  const gl = createMockGL2({});
  const envBundle = createFakeEnv({ gl });
  const layoutBytes = readLayoutWasm();
  let boot;
  try {
    boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl: BASE,
      fetchBytes: (url) => {
        calls.push(String(url));
        if (url === LAYOUT_DEFAULT_URL) return Promise.resolve(layoutBytes);
        return Promise.reject(new Error(`404 ${url}`));
      },
      shaperWasmBytes: readFontShaperWasm(),
      options: { html: BOX_HTML, legacyWasm: true },
    });
    await boot.init();
    assert.equal(boot.core, null, 'legacyWasm: true disables the default core');
    assert.deepEqual(calls, [LAYOUT_DEFAULT_URL], 'legacy option fetches the standalone layout kernel only');
    const frame = boot.render(16);
    assert.equal(frame.rendered, true, 'legacy option boot renders');
  } finally {
    if (boot) boot.dispose();
    restoreDefaultLayoutWasm();
  }

  const env = createFakeEnv().env;
  assert.throws(
    () => createAirGameBoot({ env, baseUrl: BASE, options: { html: SIMPLE_HTML, legacyWasm: 'yes' } }),
    (err) => isAirWebBootError(err) && err.code === CODES.INVALID_OPTIONS,
  );
  assert.throws(
    () => createAirGameBoot({
      env,
      baseUrl: BASE,
      options: { html: SIMPLE_HTML, legacyWasm: true, coreWasmUrl: CORE_URL },
    }),
    (err) => isAirWebBootError(err) && err.code === CODES.INVALID_OPTIONS,
  );
});

test('M183 explicit legacy shaper bytes without a layout source fail closed on assembly ready (no default standalone fetch)', async () => {
  clearDefaultLayoutWasmExports();
  const calls = [];
  const envBundle = createFakeEnv({ gl: createMockGL2({}) });
  let boot;
  try {
    boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl: BASE,
      fetchBytes: (url) => {
        calls.push(String(url));
        return Promise.reject(new Error(`404 ${url}`));
      },
      shaperWasmBytes: readFontShaperWasm(),
      options: { html: SIMPLE_HTML },
    });
    await assert.rejects(boot.init(), (err) => {
      assert.equal(isAirWebBootError(err), true);
      assert.equal(err.code, CODES.ASSEMBLY_FAILED);
      assert.ok(err.cause && err.cause.code === 'AIR_ASSEMBLY_LAYOUT_WASM_FAILED', `expected layout wasm failure cause, got ${err.cause && err.cause.code}`);
      return true;
    });
    assert.deepEqual(calls, [], 'no core fetch and no standalone layout kernel fetch');
    assert.equal(boot.state, 'failed');
  } finally {
    if (boot) boot.dispose();
    restoreDefaultLayoutWasm();
  }
});

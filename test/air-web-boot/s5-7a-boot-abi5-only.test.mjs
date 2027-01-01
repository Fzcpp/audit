// M503 S5-7a: air-web-boot unified core loading is strictly ABI 5 only.
//
// Pins the boot core path against the committed dist artifact
// (crates/audit-core/dist/audit_core.wasm, air_core_abi_version() = 5,
// air_core_capabilities() = 0x7ffffffe, 300 exports) so the web boot path
// stays valid both on the current core-loader (ABI 1..5 profiles) and after
// the ABI 1-4 retirement (M483):
//   - default real-assembly init (kernel-only render-plan/style paths, no
//     explicit mode option) fetches only the dist core candidate and
//     loads core abi 5 / capabilities 0x7ffffffe;
//   - boot passes the single candidate profile `abi: [5]` to the core loader;
//   - retired ABI v4 / v3 core artifacts, a synthetic abi 3/4 probe on a full
//     v5 export surface, and non-v5 capability masks all fail closed with
//     typed AIR_WEB_BOOT_CORE_WASM_* errors and never expose a boot.core.
// Pure Node with mocked fetch/GL; no browser, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createAirGameBoot } from '../../src/air-web-boot/boot.mjs';
import { resolveCoreWasmUrl } from '../../src/air-web-boot/resources.mjs';
import { AIR_WEB_BOOT_ERROR as CODES, isAirWebBootError } from '../../src/air-web-boot/errors.mjs';
import {
  CORE_ABI_VERSION_V5,
  CORE_CAPABILITY_BITS_V5,
} from '../../src/air-kernel-core/core-loader.mjs';
import { AUDIT_CORE_V5_ADDITIVE_EXPORTS } from '../../src/platform/wx/wx-wasm-loader.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { createFakeEnv, createMockGL2 } from './helpers.mjs';

const BASE = 'https://games.test/s5-7a/index.html';
const CORE_V5_URL = resolveCoreWasmUrl(BASE);
const CORE_V5_BYTES = readDist('crates/audit-core/dist/audit_core.wasm');
// In-memory retired-core fixtures built from the committed dist (retired
// dist-v1..dist-v5 unified core artifacts are deleted and never read): export section
// filtered to drop the 95 additive v5 slice names so core-loader reports
// CORE_LOADER_MISSING_EXPORT against its ABI 5 surface.
const CORE_V4_BYTES = makeReducedCoreBytes();
const CORE_V3_BYTES = makeReducedCoreBytes();

function readLeb(bytes, offset) {
  let value = 0;
  let shift = 0;
  let pos = offset;
  for (;;) {
    const b = bytes[pos++];
    value |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: value >>> 0, next: pos };
    shift += 7;
  }
}

function encodeLeb(value) {
  const out = [];
  let v = value >>> 0;
  for (;;) {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
    if (v === 0) return out;
  }
}

function makeReducedCoreBytes() {
  const drop = new Set(AUDIT_CORE_V5_ADDITIVE_EXPORTS);
  const sections = [];
  let offset = 8;
  while (offset < CORE_V5_BYTES.length) {
    const id = CORE_V5_BYTES[offset++];
    const sizeInfo = readLeb(CORE_V5_BYTES, offset);
    offset = sizeInfo.next;
    let payload = CORE_V5_BYTES.slice(offset, offset + sizeInfo.value);
    offset += sizeInfo.value;
    if (id === 7) {
      const countInfo = readLeb(payload, 0);
      let p = countInfo.next;
      const kept = [];
      for (let i = 0; i < countInfo.value; i += 1) {
        const start = p;
        const lenInfo = readLeb(payload, p);
        p = lenInfo.next + lenInfo.value;
        const name = Buffer.from(payload.buffer, payload.byteOffset + lenInfo.next, lenInfo.value).toString('utf8');
        const kind = payload[p++];
        p = readLeb(payload, p).next;
        if (!drop.has(name)) kept.push(payload.slice(start, p));
      }
      payload = Buffer.concat([Buffer.from(encodeLeb(kept.length)), ...kept]);
    }
    sections.push(Buffer.concat([Buffer.from([id, ...encodeLeb(payload.length)]), payload]));
  }
  return new Uint8Array(Buffer.concat([Buffer.from(CORE_V5_BYTES.slice(0, 8)), ...sections]));
}

const CSS = '.box{width:120px;height:40px;background:#ff0000}';
const HTML = `<html><head><style>${CSS}</style></head><body><div class="box">A</div></body></html>`;
const BAKED = bakeCssTextsToPrecompiledTable([CSS]);

function readDist(rel) {
  const buf = readFileSync(new URL(`../../${rel}`, import.meta.url));
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
}

function testFontAsset() {
  return encodeFontAsset({
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 0,
    faceIndex: 0,
    fontHash: 0x05ec1735,
    codePoints: [0x20, 0x41],
    advancesUnits: [500, 500],
  });
}

function baseBootOptions(extra = {}) {
  return {
    html: HTML,
    precompiledRules: BAKED.bytes,
    keyframes: BAKED.keyframes,
    fontAsset: testFontAsset(),
    ...extra,
  };
}

function instantiateV5Exports() {
  const module = new WebAssembly.Module(CORE_V5_BYTES);
  return new WebAssembly.Instance(module, {}).exports;
}

function v5ExportsWith(overrides = {}) {
  const real = instantiateV5Exports();
  const graft = {};
  for (const key of Object.keys(real)) graft[key] = real[key];
  return { exports: { ...graft, ...overrides }, memory: real.memory };
}

test('M503/M518 boot core ABI pins: core-loader v5 constants match committed dist (abi 5 / caps 0x7ffffffe)', () => {
  assert.equal(CORE_ABI_VERSION_V5, 5);
  assert.equal(CORE_CAPABILITY_BITS_V5.KNOWN_MASK, 0x7ffffffe);
  assert.equal(CORE_CAPABILITY_BITS_V5.RESERVED, 0x1);
  assert.match(CORE_V5_URL, /\/crates\/audit-core\/dist\/audit_core\.wasm$/);
  const probe = instantiateV5Exports();
  assert.equal(probe.air_core_abi_version(), CORE_ABI_VERSION_V5);
  assert.equal(probe.air_core_capabilities() >>> 0, CORE_CAPABILITY_BITS_V5.KNOWN_MASK);
});

test('M503/M518 default boot init (kernel-only default) loads real dist core abi 5 / caps 0x7ffffffe and fetches only the dist URL', async () => {
  const calls = [];
  const envBundle = createFakeEnv({ gl: createMockGL2({}) });
  let boot;
  try {
    boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl: BASE,
      fetchBytes: (url) => {
        calls.push(String(url));
        if (url === CORE_V5_URL) return Promise.resolve(CORE_V5_BYTES);
        return Promise.reject(new Error(`404 ${url}`));
      },
      options: baseBootOptions(),
    });
    await boot.init();
    assert.equal(boot.state, 'ready');
    assert.ok(boot.core, 'default boot resolves the dist unified core');
    assert.equal(boot.unifiedCore, boot.core, 'unifiedCore aliases core');
    assert.equal(boot.core.exports.air_core_abi_version(), 5, 'core reports ABI 5');
    assert.equal(boot.core.exports.air_core_capabilities() >>> 0, 0x7ffffffe, 'core reports caps 0x7ffffffe');
    assert.equal(boot.core.capabilities >>> 0, 0x7ffffffe, 'boot handle carries caps 0x7ffffffe');
    assert.ok(
      typeof boot.core.exports.air_style_selector_query === 'function',
      'ABI v5-only selector-query export is present on the loaded core',
    );
    assert.ok(Object.keys(boot.core.exports).length >= 298, 'ABI v5 export surface (297 functions + memory + linker globals)');

    assert.deepEqual(calls, [CORE_V5_URL], 'only the dist core candidate is fetched');
    assert.equal(calls.some((url) => url.includes('dist-v3') || url.includes('dist-v4')), false, 'no retired core URL fetched');
    assert.equal(calls.some((url) => url.includes('audit_layout_kernel')), false, 'no standalone layout kernel fetch');

    const diag = boot.getDiagnostics();
    assert.deepEqual(
      {
        enabled: diag.core.enabled,
        source: diag.core.source,
        url: diag.core.url,
        capabilities: diag.core.capabilities,
        abiVersion: diag.core.abiVersion,
      },
      {
        enabled: true,
        source: 'plain',
        url: CORE_V5_URL,
        capabilities: 0x7ffffffe,
        abiVersion: 5,
      },
    );
    assert.equal(diag.renderPlan.mode, 'kernel', 'render-plan telemetry reports kernel mode');
    assert.equal('renderPlanMode' in diag, false, 'terminal diagnostics expose no renderPlanMode knob');
    assert.equal('styleKernelMode' in diag, false, 'terminal diagnostics expose no styleKernelMode knob');

    const frame = boot.render(16);
    assert.equal(frame.rendered, true, 'default kernel-only boot renders a frame from the ABI v5 core');
  } finally {
    if (boot) boot.dispose();
  }
});

test('M503 boot passes the single ABI 5 candidate profile to the core loader', async () => {
  const calls = [];
  const envBundle = createFakeEnv({ gl: createMockGL2({}) });
  const real = instantiateV5Exports();
  let seenCoreOptions = null;
  let boot;
  try {
    boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl: BASE,
      fetchBytes: (url) => {
        calls.push(String(url));
        if (url === CORE_V5_URL) return Promise.resolve(CORE_V5_BYTES);
        return Promise.reject(new Error(`404 ${url}`));
      },
      options: baseBootOptions({
        deps: {
          loadCoreWasm: async (coreOptions) => {
            seenCoreOptions = coreOptions;
            return { exports: real, memory: real.memory, capabilities: 0x7ffffffe };
          },
        },
      }),
    });
    await boot.init();
    assert.ok(seenCoreOptions, 'injected core loader was used');
    assert.deepEqual(seenCoreOptions.abi, [CORE_ABI_VERSION_V5], 'boot requests the ABI 5 profile only');
    assert.deepEqual(seenCoreOptions.abi, [5]);
    assert.equal(boot.core.exports, real, 're-validated injected v5 handle is exposed as boot.core');
    assert.equal(boot.core.capabilities >>> 0, 0x7ffffffe);
    assert.equal(boot.core.exports.air_core_abi_version(), 5);
  } finally {
    if (boot) boot.dispose();
  }
});

test('M503 retired ABI v4 / v3 core artifacts fail closed typed on the boot core path', async () => {
  for (const [label, bytes] of [['dist-v4', CORE_V4_BYTES], ['dist-v3', CORE_V3_BYTES]]) {
    const envBundle = createFakeEnv({ gl: createMockGL2({}) });
    const boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl: BASE,
      fetchBytes: () => Promise.reject(new Error('no fetch expected for prebuilt core bytes')),
      options: baseBootOptions({ coreWasm: bytes }),
    });
    try {
      await assert.rejects(
        boot.init(),
        (err) => {
          assert.equal(isAirWebBootError(err), true, `${label}: typed boot error`);
          assert.equal(err.code, CODES.CORE_WASM_LOAD_FAILED, `${label}: CORE_WASM_LOAD_FAILED`);
          assert.equal(err.details.coreCode, 'CORE_LOADER_MISSING_EXPORT', `${label}: core-loader rejects against the ABI v5 export surface`);
          return true;
        },
        `${label} core must not load`,
      );
      assert.equal(boot.state, 'failed');
      assert.equal(boot.core, null, `${label}: no core handle exposed`);
      assert.equal(boot.unifiedCore, null);
    } finally {
      boot.dispose();
    }
  }
});

test('M503 synthetic ABI 4 / ABI 3 version probe on a full v5 export surface fails closed typed', async () => {
  for (const abi of [4, 3]) {
    const envBundle = createFakeEnv({ gl: createMockGL2({}) });
    const handle = v5ExportsWith({ air_core_abi_version: () => abi });
    const boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl: BASE,
      fetchBytes: () => Promise.reject(new Error('no fetch expected for prebuilt core exports')),
      options: baseBootOptions({ coreWasm: { exports: handle.exports } }),
    });
    try {
      await assert.rejects(
        boot.init(),
        (err) => {
          assert.equal(isAirWebBootError(err), true, `abi ${abi}: typed boot error`);
          assert.equal(err.code, CODES.CORE_WASM_LOAD_FAILED, `abi ${abi}: CORE_WASM_LOAD_FAILED`);
          assert.equal(err.details.coreCode, 'CORE_LOADER_ABI_VERSION_MISMATCH', `abi ${abi}: ABI mismatch against the ABI 5 profile`);
          return true;
        },
        `abi ${abi} probe must not load`,
      );
      assert.equal(boot.state, 'failed');
      assert.equal(boot.core, null, `abi ${abi}: no core handle exposed`);
    } finally {
      boot.dispose();
    }
  }
});

test('M503/M518 ABI 5 capability mask contract: accepts 0x7ffffffe only, rejects v4 0x7ffe and unknown bits typed', async () => {
  // v4 mask 0x7ffe on a full v5 surface: passes core-loader's known-mask check
  // (it is a subset of 0x7ffffffe) and is rejected by the boot-owned ABI v5 pin.
  {
    const envBundle = createFakeEnv({ gl: createMockGL2({}) });
    const handle = v5ExportsWith({ air_core_capabilities: () => 0x7ffe });
    const boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl: BASE,
      fetchBytes: () => Promise.reject(new Error('no fetch expected for prebuilt core exports')),
      options: baseBootOptions({ coreWasm: { exports: handle.exports } }),
    });
    try {
      await assert.rejects(
        boot.init(),
        (err) => {
          assert.equal(isAirWebBootError(err), true);
          assert.equal(err.code, CODES.CORE_WASM_INVALID, 'boot-owned capability pin rejects the v4 mask');
          assert.equal(err.details.capabilities, 0x7ffe);
          assert.equal(err.details.required, 0x7ffffffe);
          assert.equal(err.details.known, 0x7ffffffe);
          assert.equal(err.details.missing >>> 0, (0x7ffffffe & ~0x7ffe) >>> 0);
          return true;
        },
      );
      assert.equal(boot.core, null);
    } finally {
      boot.dispose();
    }
  }
  // Unknown bit 31 (0x80000000) outside the v5 known mask: core-loader rejects typed.
  {
    const envBundle = createFakeEnv({ gl: createMockGL2({}) });
    const handle = v5ExportsWith({ air_core_capabilities: () => 0x80000000 | 0x7ffffffe });
    const boot = createAirGameBoot({
      env: envBundle.env,
      baseUrl: BASE,
      fetchBytes: () => Promise.reject(new Error('no fetch expected for prebuilt core exports')),
      options: baseBootOptions({ coreWasm: { exports: handle.exports } }),
    });
    try {
      await assert.rejects(
        boot.init(),
        (err) => {
          assert.equal(isAirWebBootError(err), true);
          assert.equal(err.code, CODES.CORE_WASM_LOAD_FAILED);
          assert.equal(err.details.coreCode, 'CORE_LOADER_INVALID_CAPABILITIES');
          return true;
        },
      );
      assert.equal(boot.core, null);
    } finally {
      boot.dispose();
    }
  }
});

test('M503/M555 ABI 5 core-only dist artifact exists and retired fixture bytes are in-memory synthetic', () => {
  const v5Path = fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
  assert.ok(v5Path.length > 0);
  for (const dir of ['dist-v1', 'dist-v2', 'dist-v3', 'dist-v4', 'dist-v5']) {
    assert.equal(existsSync(fileURLToPath(new URL(`../../crates/audit-core/${dir}/audit_core.wasm`, import.meta.url))), false, `${dir} artifact must not exist`);
  }
  assert.ok(CORE_V4_BYTES.byteLength > 0, 'synthetic retired-ABI fixture bytes built in memory');
  assert.ok(CORE_V3_BYTES.byteLength > 0, 'synthetic retired-ABI fixture bytes built in memory');
});

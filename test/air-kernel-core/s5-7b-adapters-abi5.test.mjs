// M484 (S5-7b): the five namespace adapters (style / font / svg / hit / anim)
// bind the unified core ABI v5 ONLY.
//
// Accepts: the committed crates/audit-core/dist/audit_core.wasm
// (air_core_abi_version() == 5, air_core_capabilities() == 0x7ffffffe) is
// accepted by every adapter, and each adapter's ABI/known-mask constants
// pin the exact dist value.
//
// Rejects: synthetic ABI 4 core bindings (and ABI 1..3) fail closed with each
// adapter's typed core-ABI error code; out-of-mask / reserved-bit capability
// masks fail closed too.
//
// The rejection cases are synthetic on top of the real dist exports/memory
// (no dependency on retired legacy dist artifacts), so this test stays valid
// with crates/audit-core/dist as the only canonical core dist.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  STYLE_CORE_ABI_VERSION,
  STYLE_CORE_ABI_VERSION_V5,
  STYLE_CORE_KNOWN_CAPABILITIES,
  STYLE_CORE_KNOWN_CAPABILITIES_V5,
  STYLE_CORE_SUPPORTED_ABI_VERSIONS,
  STYLE_CORE_ADAPTER_ERROR,
  StyleCoreAdapterError,
  createStyleCoreAdapter,
} from '../../src/air-style/style-core-adapter.mjs';
import {
  FONT_CORE_ABI_VERSION,
  FONT_CORE_ABI_VERSION_V5,
  FONT_CORE_KNOWN_CAPABILITIES,
  FONT_CORE_KNOWN_CAPABILITIES_V5,
  FONT_CORE_SUPPORTED_ABI_VERSIONS,
  FONT_CORE_ERROR,
  FontCoreAdapterError,
  createFontCoreAdapter,
} from '../../src/air-font/font-core-adapter.mjs';
import {
  SVG_CORE_CORE_ABI_VERSION,
  SVG_CORE_CORE_ABI_VERSION_V5,
  SVG_CORE_KNOWN_CAPABILITIES,
  SVG_CORE_KNOWN_CAPABILITIES_V5,
  SVG_CORE_CORE_SUPPORTED_ABI_VERSIONS,
  SVG_CORE_ERROR,
  SvgCoreAdapterError,
  createSvgCoreAdapter,
} from '../../src/air-svg/svg-core-adapter.mjs';
import {
  HIT_CORE_ABI_VERSION,
  HIT_CORE_ABI_VERSION_V5,
  HIT_CORE_KNOWN_CAPABILITIES_V5,
  HIT_CORE_SUPPORTED_ABI_VERSIONS,
  HIT_CORE_ADAPTER_ERROR,
  HitCoreAdapterError,
  createHitCoreAdapter,
  validateHitCore,
} from '../../src/air-input/hit-core-adapter.mjs';
import {
  ANIM_KERNEL_CORE_ABI_VERSION,
  ANIM_KERNEL_CORE_ABI_VERSION_V5,
  ANIM_KERNEL_KNOWN_CAPABILITIES,
  ANIM_KERNEL_KNOWN_CAPABILITIES_V5,
  ANIM_KERNEL_SUPPORTED_CORE_ABI_VERSIONS,
  ANIM_KERNEL_ERROR,
  AnimKernelAdapterError,
  createAnimKernelAdapter,
  probeAnimV2Support,
  validateAnimKernelCore,
} from '../../src/air-runtime/anim-kernel-adapter.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const DIST_V5 = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist', 'audit_core.wasm');

const V5_BYTES = fs.readFileSync(DIST_V5);

const DIST_V5_CAPABILITIES = 0x7ffffffe;

// Real committed dist core, loaded through the canonical core loader.
const CORE_V5 = loadCoreWasm({ wasmBytes: V5_BYTES, abi: 5 });

/**
 * Synthetic core binding: real dist exports/memory with the ABI probe and
 * capability mask overridden to simulate an older-ABI or malformed core.
 */
function syntheticCore(abi, caps) {
  const exportsObj = Object.create(CORE_V5.exports);
  Object.defineProperty(exportsObj, 'air_core_abi_version', { value: () => abi });
  Object.defineProperty(exportsObj, 'air_core_capabilities', { value: () => caps });
  return { exports: exportsObj, memory: CORE_V5.memory, capabilities: caps };
}

const ADAPTERS = Object.freeze([
  {
    name: 'style-core-adapter',
    create: (core) => createStyleCoreAdapter({ core }),
    ErrorClass: StyleCoreAdapterError,
    abiErrorCode: STYLE_CORE_ADAPTER_ERROR.CORE_ABI_VERSION_MISMATCH,
    capsErrorCode: STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
  },
  {
    name: 'font-core-adapter',
    create: (core) => createFontCoreAdapter({ core }),
    ErrorClass: FontCoreAdapterError,
    abiErrorCode: FONT_CORE_ERROR.CORE_ABI_VERSION_MISMATCH,
    capsErrorCode: FONT_CORE_ERROR.CAPABILITIES_INVALID,
  },
  {
    name: 'svg-core-adapter',
    create: (core) => createSvgCoreAdapter({ core }),
    ErrorClass: SvgCoreAdapterError,
    abiErrorCode: SVG_CORE_ERROR.CORE_ABI_VERSION_MISMATCH,
    capsErrorCode: SVG_CORE_ERROR.CAPABILITIES_INVALID,
  },
  {
    name: 'hit-core-adapter',
    create: (core) => createHitCoreAdapter({ core }),
    ErrorClass: HitCoreAdapterError,
    abiErrorCode: HIT_CORE_ADAPTER_ERROR.CORE_ABI_VERSION_MISMATCH,
    capsErrorCode: HIT_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
  },
  {
    name: 'anim-kernel-adapter',
    create: (core) => createAnimKernelAdapter({ core }),
    ErrorClass: AnimKernelAdapterError,
    abiErrorCode: ANIM_KERNEL_ERROR.CORE_ABI_VERSION_MISMATCH,
    capsErrorCode: ANIM_KERNEL_ERROR.CAPABILITIES_INVALID,
  },
]);

test('M484 S5-7b adapter constants pin ABI 5 only and the dist known mask 0x7ffffffe', () => {
  assert.equal(CORE_V5.exports.air_core_abi_version(), 5);
  assert.equal(CORE_V5.exports.air_core_capabilities(), DIST_V5_CAPABILITIES);

  assert.equal(STYLE_CORE_ABI_VERSION, 5);
  assert.equal(STYLE_CORE_ABI_VERSION_V5, 5);
  assert.deepEqual([...STYLE_CORE_SUPPORTED_ABI_VERSIONS], [5]);
  assert.equal(STYLE_CORE_KNOWN_CAPABILITIES, DIST_V5_CAPABILITIES);
  assert.equal(STYLE_CORE_KNOWN_CAPABILITIES_V5, DIST_V5_CAPABILITIES);

  assert.equal(FONT_CORE_ABI_VERSION, 5);
  assert.equal(FONT_CORE_ABI_VERSION_V5, 5);
  assert.deepEqual([...FONT_CORE_SUPPORTED_ABI_VERSIONS], [5]);
  assert.equal(FONT_CORE_KNOWN_CAPABILITIES, DIST_V5_CAPABILITIES);
  assert.equal(FONT_CORE_KNOWN_CAPABILITIES_V5, DIST_V5_CAPABILITIES);

  assert.equal(SVG_CORE_CORE_ABI_VERSION, 5);
  assert.equal(SVG_CORE_CORE_ABI_VERSION_V5, 5);
  assert.deepEqual([...SVG_CORE_CORE_SUPPORTED_ABI_VERSIONS], [5]);
  assert.equal(SVG_CORE_KNOWN_CAPABILITIES, DIST_V5_CAPABILITIES);
  assert.equal(SVG_CORE_KNOWN_CAPABILITIES_V5, DIST_V5_CAPABILITIES);

  assert.equal(HIT_CORE_ABI_VERSION, 5);
  assert.equal(HIT_CORE_ABI_VERSION_V5, 5);
  assert.deepEqual([...HIT_CORE_SUPPORTED_ABI_VERSIONS], [5]);
  assert.equal(HIT_CORE_KNOWN_CAPABILITIES_V5, DIST_V5_CAPABILITIES);

  assert.equal(ANIM_KERNEL_CORE_ABI_VERSION, 5);
  assert.equal(ANIM_KERNEL_CORE_ABI_VERSION_V5, 5);
  assert.deepEqual([...ANIM_KERNEL_SUPPORTED_CORE_ABI_VERSIONS], [5]);
  assert.equal(ANIM_KERNEL_KNOWN_CAPABILITIES, DIST_V5_CAPABILITIES);
  assert.equal(ANIM_KERNEL_KNOWN_CAPABILITIES_V5, DIST_V5_CAPABILITIES);
});

test('M484 S5-7b all five adapters accept the real committed dist core', () => {
  assert.equal(createSvgCoreAdapter.length, 1);
  assert.equal(createHitCoreAdapter.length, 1);
  assert.equal(validateHitCore.length, 1);
  const style = createStyleCoreAdapter({ core: CORE_V5 });
  assert.equal(style.mode, 'unified-core');
  assert.equal(style.coreAbiVersion, 5);
  assert.equal(style.capabilities, DIST_V5_CAPABILITIES);
  assert.equal(style.report().coreAbiVersion, 5);
  assert.equal(style.report().capabilities, DIST_V5_CAPABILITIES);

  const font = createFontCoreAdapter({ core: CORE_V5 });
  assert.equal(font.mode, 'unified-core');
  assert.equal(font.coreAbiVersion, 5);
  assert.equal(font.capabilities, DIST_V5_CAPABILITIES);
  assert.equal(font.describe().coreAbiVersion, 5);
  assert.equal(font.describe().capabilities, DIST_V5_CAPABILITIES);

  const svg = createSvgCoreAdapter({ core: CORE_V5 });
  assert.equal(svg.coreAbiVersion, 5);
  assert.equal(svg.capabilities, DIST_V5_CAPABILITIES);
  assert.equal(svg.report().coreAbiVersion, 5);
  assert.equal(svg.report().capabilities, DIST_V5_CAPABILITIES);

  const hit = createHitCoreAdapter({ core: CORE_V5 });
  assert.equal(hit.abiVersion, 5);
  assert.equal(hit.capabilities, DIST_V5_CAPABILITIES);
  assert.equal(hit.report().abiVersion, 5);
  assert.equal(hit.report().capabilities, DIST_V5_CAPABILITIES);
  assert.equal(hit.dispose(), true);

  const anim = createAnimKernelAdapter({ core: CORE_V5 });
  assert.equal(anim.coreAbiVersion, 5);
  assert.equal(anim.capabilities, DIST_V5_CAPABILITIES);
  assert.equal(anim.report().coreAbiVersion, 5);
  assert.equal(anim.report().capabilities, DIST_V5_CAPABILITIES);
  assert.equal(anim.animV2Supported, true);
});

test('M484 S5-7b synthetic ABI 4 (and legacy ABI 1..3) cores are rejected by every adapter with its typed error', () => {
  for (const abi of [4, 3, 2, 1]) {
    const core = syntheticCore(abi, 0x7ffe);
    for (const adapter of ADAPTERS) {
      assert.throws(
        () => adapter.create(core),
        (err) => {
          assert.ok(
            err instanceof adapter.ErrorClass,
            `${adapter.name} ABI ${abi}: expected ${adapter.ErrorClass.name}, got ${err && err.name}: ${err && err.message}`,
          );
          assert.equal(
            err.code,
            adapter.abiErrorCode,
            `${adapter.name} ABI ${abi}: code ${err.code} != ${adapter.abiErrorCode}`,
          );
          return true;
        },
        `${adapter.name} must reject core ABI ${abi}`,
      );
    }
  }
});

test('M484 S5-7b an ABI 4 core carrying the legacy 0x7ffe mask is rejected by every adapter', () => {
  const v4Core = syntheticCore(4, 0x7ffe);
  assert.equal(v4Core.exports.air_core_abi_version(), 4);
  assert.equal(v4Core.exports.air_core_capabilities(), 0x7ffe);
  for (const adapter of ADAPTERS) {
    assert.throws(
      () => adapter.create(v4Core),
      (err) => err instanceof adapter.ErrorClass && err.code === adapter.abiErrorCode,
      `${adapter.name} must reject an ABI 4 core with the legacy 0x7ffe mask`,
    );
  }
});

test('M484 S5-7b ABI 5 masks outside the dist known mask or with reserved bit 0 fail closed', () => {
  const coreAbi5 = (caps) => syntheticCore(5, caps);
  // 0x80000001 sets reserved bit 0 and bit 31 (outside 0x7ffffffe).
  for (const adapter of ADAPTERS) {
    for (const caps of [0x80000001, 0x7fffffd]) {
      assert.throws(
        () => adapter.create(coreAbi5(caps)),
        (err) => {
          assert.ok(
            err instanceof adapter.ErrorClass,
            `${adapter.name} caps 0x${caps.toString(16)}: expected ${adapter.ErrorClass.name}, got ${err && err.name}`,
          );
          assert.equal(
            err.code,
            adapter.capsErrorCode,
            `${adapter.name} caps 0x${caps.toString(16)}: code ${err.code} != ${adapter.capsErrorCode}`,
          );
          return true;
        },
        `${adapter.name} must reject capability mask 0x${caps.toString(16)}`,
      );
    }
  }
});

test('M484 S5-7b hit/anim validators reject ABI 4 without creating sessions', () => {
  assert.throws(
    () => validateHitCore({ core: syntheticCore(4, 0x7ffe) }),
    (err) => err instanceof HitCoreAdapterError && err.code === HIT_CORE_ADAPTER_ERROR.CORE_ABI_VERSION_MISMATCH,
  );
  assert.throws(
    () => validateAnimKernelCore(syntheticCore(4, 0x7ffe)),
    (err) => err instanceof AnimKernelAdapterError && err.code === ANIM_KERNEL_ERROR.CORE_ABI_VERSION_MISMATCH,
  );
  assert.throws(
    () => probeAnimV2Support({ core: syntheticCore(4, 0x7ffe) }),
    (err) => err instanceof AnimKernelAdapterError && err.code === ANIM_KERNEL_ERROR.CORE_ABI_VERSION_MISMATCH,
  );
  const ok = validateHitCore({ core: CORE_V5 });
  assert.equal(ok.abiVersion, 5);
  assert.equal(ok.capabilities, DIST_V5_CAPABILITIES);
  assert.equal(validateAnimKernelCore(CORE_V5).coreAbiVersion, 5);
});

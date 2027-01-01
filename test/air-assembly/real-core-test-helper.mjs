/**
 * M318: shared unified-core test binding for air-assembly tests whose
 * production entry points route through the unified core namespaces now that
 * the legacy JS fallbacks are gone:
 *   - SVG serialization / registry (`air_svg_*`) resolves the module-level core
 *     installed with `configureSvgCore` (air-web-boot boot.mjs binds the same
 *     loaded core once the unified core is ready);
 *   - animation / transition sampling (`air_anim_*`) resolves the module-level
 *     adapter installed with `setAnimKernelAdapter` (boot.mjs and wx-air-boot
 *     bind the same loaded core).
 *
 * The committed ABI v5 core (`crates/audit-core/dist/audit_core.wasm`) is
 * loaded through the existing `src/air-kernel-core` loader: tests never take a
 * parallel wasm loading path, and no JS metric/sampling fallback is revived.
 */
import fs from 'node:fs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  clearConfiguredSvgCore,
  configureSvgCore,
  getConfiguredSvgCore,
} from '../../src/air-svg/svg-core-adapter.mjs';
import { createAnimKernelAdapter } from '../../src/air-runtime/anim-kernel-adapter.mjs';
import {
  getAnimKernelAdapter,
  setAnimKernelAdapter,
} from '../../src/air-runtime/render-plan-anim-records.mjs';

export const TEST_CORE_V3_WASM_URL = new URL(
  '../../crates/audit-core/dist/audit_core.wasm',
  import.meta.url,
);

export const TEST_CORE_V4_WASM_URL = new URL(
  '../../crates/audit-core/dist/audit_core.wasm',
  import.meta.url,
);

export function readTestCoreV4WasmBytes() {
  return new Uint8Array(fs.readFileSync(TEST_CORE_V4_WASM_URL));
}

export function loadTestUnifiedCoreV4() {
  return loadCoreWasm({ wasmBytes: readTestCoreV4WasmBytes(), abi: 5 });
}

export function readTestCoreV3WasmBytes() {
  return new Uint8Array(fs.readFileSync(TEST_CORE_V3_WASM_URL));
}

export function loadTestUnifiedCoreV3() {
  return loadCoreWasm({ wasmBytes: readTestCoreV3WasmBytes(), abi: 5 });
}

/** Install the module-level SVG unified-core binding; returns a cleanup hook. */
export function installSvgCoreForTest() {
  const adapter = configureSvgCore(loadTestUnifiedCoreV3());
  return () => {
    if (getConfiguredSvgCore() === adapter) clearConfiguredSvgCore();
  };
}

/** Install the module-level animation kernel adapter binding; returns a cleanup hook. */
export function installAnimKernelAdapterForTest() {
  const adapter = createAnimKernelAdapter({ core: loadTestUnifiedCoreV3() });
  setAnimKernelAdapter(adapter);
  return () => {
    if (getAnimKernelAdapter() === adapter) setAnimKernelAdapter(null);
  };
}

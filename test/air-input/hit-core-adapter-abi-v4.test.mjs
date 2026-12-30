// M376: hit-core-adapter accepts unified core ABI v4 (caps 0x7ffe) as
// v3-or-better while keeping v2/v3 validation unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  createHitCoreAdapter,
  validateHitCore,
  HitCoreAdapterError,
  HIT_CORE_ADAPTER_ERROR,
  HIT_CORE_ABI_VERSION_V4,
  HIT_CORE_ABI_VERSION_V5,
  HIT_CORE_KNOWN_CAPABILITIES_V4,
  HIT_CORE_KNOWN_CAPABILITIES_V5,
  HIT_CORE_SUPPORTED_ABI_VERSIONS,
} from '../../src/air-input/hit-core-adapter.mjs';

const CORE_V3_PATH = new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url);
const v3Core = loadCoreWasm({ wasmBytes: readFileSync(CORE_V3_PATH), abi: 3 });

function coreWithProbes(abi, caps) {
  const exportsObj = Object.create(v3Core.exports);
  Object.defineProperty(exportsObj, 'air_core_abi_version', { value: () => abi });
  Object.defineProperty(exportsObj, 'air_core_capabilities', { value: () => caps });
  return { exports: exportsObj, memory: v3Core.memory, capabilities: caps };
}

test('M376 hit-core-adapter accepts core ABI v4 with caps 0x7ffe', () => {
  assert.equal(HIT_CORE_ABI_VERSION_V4, 4);
  assert.equal(HIT_CORE_KNOWN_CAPABILITIES_V4, 0x7ffe);
  assert.equal(HIT_CORE_ABI_VERSION_V5, 5);
  assert.equal(HIT_CORE_KNOWN_CAPABILITIES_V5, 0x3fffffe);
  assert.deepEqual([...HIT_CORE_SUPPORTED_ABI_VERSIONS], [2, 3, 4, 5]);

  const v4 = validateHitCore({ core: coreWithProbes(4, 0x7ffe) });
  assert.equal(v4.abiVersion, 4);
  assert.equal(v4.capabilities, 0x7ffe);
  assert.equal(v4.hasHitTest, true);

  const adapter = createHitCoreAdapter({ core: coreWithProbes(4, 0x7ffe) });
  assert.equal(adapter.abiVersion, 4);
  assert.equal(adapter.capabilities, 0x7ffe);
  assert.equal(adapter.dispose(), true);

  // M444/M456: core ABI v5 (caps 0x3fffffe) is accepted as v3-or-better.
  const v5 = validateHitCore({ core: coreWithProbes(5, 0x3fffffe) });
  assert.equal(v5.abiVersion, 5);
  assert.equal(v5.capabilities, 0x3fffffe);
  assert.equal(v5.hasHitTest, true);
  const adapterV5 = createHitCoreAdapter({ core: coreWithProbes(5, 0x3fffffe) });
  assert.equal(adapterV5.abiVersion, 5);
  assert.equal(adapterV5.capabilities, 0x3fffffe);
  assert.equal(adapterV5.dispose(), true);
  // Subset masks inside the v5 known mask stay accepted (0xfffffe pre-M456).
  const v5Subset = validateHitCore({ core: coreWithProbes(5, 0xfffffe) });
  assert.equal(v5Subset.abiVersion, 5);
  assert.equal(v5Subset.capabilities, 0xfffffe);

  // v3 stays unchanged: 0x1ffe accepted, 0x7ffe rejected as unknown bits.
  const v3 = validateHitCore({ core: coreWithProbes(3, 0x1ffe) });
  assert.equal(v3.abiVersion, 3);
  assert.equal(v3.capabilities, 0x1ffe);
  assert.throws(
    () => validateHitCore({ core: coreWithProbes(3, 0x7ffe) }),
    (err) => err instanceof HitCoreAdapterError
      && err.code === HIT_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID
      && /unknown bits/.test(err.message),
  );
  // v4 rejects bits above 0x7ffe and reserved bit 0.
  assert.throws(
    () => validateHitCore({ core: coreWithProbes(4, 0xfffe) }),
    (err) => err instanceof HitCoreAdapterError
      && err.code === HIT_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID
      && /unknown bits/.test(err.message),
  );
  assert.throws(
    () => validateHitCore({ core: coreWithProbes(4, 0x7fff) }),
    (err) => err instanceof HitCoreAdapterError
      && err.code === HIT_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID
      && /reserved bit 0/.test(err.message),
  );
  // v4 without CAP_HIT_TEST (0x100) fails closed as CAPABILITY_MISSING.
  assert.throws(
    () => validateHitCore({ core: coreWithProbes(4, 0x7efe) }),
    (err) => err instanceof HitCoreAdapterError
      && err.code === HIT_CORE_ADAPTER_ERROR.CAPABILITY_MISSING,
  );
  // v5 rejects bits above 0x3fffffe and reserved bit 0, and requires CAP_HIT_TEST.
  assert.throws(
    () => validateHitCore({ core: coreWithProbes(5, 0x7fffffe) }),
    (err) => err instanceof HitCoreAdapterError
      && err.code === HIT_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID
      && /unknown bits/.test(err.message),
  );
  assert.throws(
    () => validateHitCore({ core: coreWithProbes(5, 0x3fffffe & ~0x100) }),
    (err) => err instanceof HitCoreAdapterError
      && err.code === HIT_CORE_ADAPTER_ERROR.CAPABILITY_MISSING,
  );
  // abi 6 and v1 stay rejected as CORE_ABI_VERSION_MISMATCH.
  for (const abi of [6, 1]) {
    assert.throws(
      () => validateHitCore({ core: coreWithProbes(abi, 0x7ffe) }),
      (err) => err instanceof HitCoreAdapterError
        && err.code === HIT_CORE_ADAPTER_ERROR.CORE_ABI_VERSION_MISMATCH,
    );
  }
});

test('M471 hit-core-adapter accepts the committed dist-v5 (abi 5 / caps 0x3fffffe)', () => {
  const bytes = readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url));
  const instance = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(bytes)));
  const core = {
    exports: instance.exports,
    memory: instance.exports.memory,
    capabilities: instance.exports.air_core_capabilities(),
  };
  assert.equal(core.capabilities, 0x3fffffe);
  const validated = validateHitCore({ core });
  assert.equal(validated.abiVersion, 5);
  assert.equal(validated.capabilities, 0x3fffffe);
  assert.equal(validated.hasHitTest, true);
  const adapter = createHitCoreAdapter({ core });
  try {
    assert.equal(adapter.abiVersion, 5);
    assert.equal(adapter.capabilities, 0x3fffffe);
  } finally {
    assert.equal(adapter.dispose(), true);
  }
});

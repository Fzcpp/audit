// Terminal ABI5 hit-core-adapter contract (ADR-033): hit-core-adapter binds
// unified core ABI v5 (dist-v5, caps 0x7ffffffe) only. Historical ABI 1-4
// versions and masks are rejected fail-closed via synthetic probe values
// layered over the committed dist-v5 exports (never loading legacy artifacts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { loadCoreWasm, CORE_ABI_VERSION } from '../../src/air-kernel-core/core-loader.mjs';
import {
  createHitCoreAdapter,
  validateHitCore,
  HitCoreAdapterError,
  HIT_CORE_ADAPTER_ERROR,
  HIT_CORE_ABI_VERSION,
  HIT_CORE_ABI_VERSION_V5,
  HIT_CORE_KNOWN_CAPABILITIES_V5,
  HIT_CORE_SUPPORTED_ABI_VERSIONS,
} from '../../src/air-input/hit-core-adapter.mjs';

const CORE_V5_PATH = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const core5 = loadCoreWasm({ wasmBytes: readFileSync(CORE_V5_PATH), abi: 5 });

function coreWithProbes(abi, caps, wrapperCaps = caps) {
  const exportsObj = { ...core5.exports };
  exportsObj.air_core_abi_version = () => abi;
  exportsObj.air_core_capabilities = () => caps;
  return { exports: exportsObj, memory: core5.memory, capabilities: wrapperCaps };
}

function expectHitError(fn, code, messagePattern) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof HitCoreAdapterError, `expected HitCoreAdapterError, got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.code, code, `expected ${code}, got ${err.code} (${err.message})`);
    if (messagePattern) assert.match(err.message, messagePattern);
    return true;
  });
}

test('hit-core-adapter contract is ABI5-only with caps 0x7ffffffe', () => {
  assert.equal(CORE_ABI_VERSION, 5);
  assert.equal(HIT_CORE_ABI_VERSION, 5);
  assert.equal(HIT_CORE_ABI_VERSION_V5, 5);
  assert.equal(HIT_CORE_KNOWN_CAPABILITIES_V5, 0x7ffffffe);
  assert.deepEqual([...HIT_CORE_SUPPORTED_ABI_VERSIONS], [5]);
});

test('hit-core-adapter accepts real dist-v5 and ABI5 capability subsets through validate and adapter', () => {
  const realValidated = validateHitCore({ core: core5 });
  assert.equal(realValidated.abiVersion, 5);
  assert.equal(realValidated.capabilities, 0x7ffffffe);
  assert.equal(realValidated.hasHitTest, true);

  const realAdapter = createHitCoreAdapter({ core: core5 });
  try {
    assert.equal(realAdapter.abiVersion, 5);
    assert.equal(realAdapter.capabilities, 0x7ffffffe);
  } finally {
    assert.equal(realAdapter.dispose(), true);
  }

  for (const caps of [0x7ffffffe, 0xfffffe, 0x7ffffffa, 0x100, 0x3fffffe]) {
    const validated = validateHitCore({ core: coreWithProbes(5, caps) });
    assert.equal(validated.abiVersion, 5);
    assert.equal(validated.capabilities, caps);
    assert.equal(validated.hasHitTest, true);

    const adapter = createHitCoreAdapter({ core: coreWithProbes(5, caps) });
    try {
      assert.equal(adapter.abiVersion, 5);
      assert.equal(adapter.capabilities, caps);
    } finally {
      assert.equal(adapter.dispose(), true);
    }
  }
});

test('hit-core-adapter rejects ABI 1-4 and non-ABI5 versions fail-closed via synthetic version probes', () => {
  const historicalMasks = new Map([
    [1, 0x7e],
    [2, 0xffe],
    [3, 0x1ffe],
    [4, 0x7ffe],
  ]);
  for (const [abi, caps] of historicalMasks) {
    expectHitError(
      () => validateHitCore({ core: coreWithProbes(abi, caps) }),
      HIT_CORE_ADAPTER_ERROR.CORE_ABI_VERSION_MISMATCH,
      /unsupported/,
    );
    expectHitError(
      () => createHitCoreAdapter({ core: coreWithProbes(abi, caps) }),
      HIT_CORE_ADAPTER_ERROR.CORE_ABI_VERSION_MISMATCH,
    );
  }

  for (const abi of [0, 6, 7, -1]) {
    expectHitError(
      () => validateHitCore({ core: coreWithProbes(abi, 0x7ffffffe) }),
      HIT_CORE_ADAPTER_ERROR.CORE_ABI_VERSION_MISMATCH,
    );
  }

  // Synthetic non-ABI5 version probes over full dist-v5 export tables must also
  // fail at validate time (never reaching the wasm calls).
  const v4Exports = coreWithProbes(4, 0x7ffe).exports;
  assert.equal(v4Exports.air_hit_abi_version(), core5.exports.air_hit_abi_version());
  expectHitError(
    () => validateHitCore({ core: { exports: v4Exports, memory: core5.memory, capabilities: 0x7ffe } }),
    HIT_CORE_ADAPTER_ERROR.CORE_ABI_VERSION_MISMATCH,
  );
});

test('hit-core-adapter ABI5 capability validation rejects unknown bits, reserved bit 0, missing CAP_HIT_TEST and wrapper mismatch', () => {
  for (const mask of [0x80000000, 0x80000400]) {
    expectHitError(
      () => validateHitCore({ core: coreWithProbes(5, mask) }),
      HIT_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
      /unknown bits/,
    );
  }

  expectHitError(
    () => validateHitCore({ core: coreWithProbes(5, 0x7fffffff) }),
    HIT_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
    /reserved bit 0/,
  );

  for (const mask of [0x7ffffffe & ~0x100, 0, 0x7ffffffe ^ 0x100]) {
    expectHitError(
      () => validateHitCore({ core: coreWithProbes(5, mask) }),
      HIT_CORE_ADAPTER_ERROR.CAPABILITY_MISSING,
      /CAP_HIT_TEST/,
    );
  }

  expectHitError(
    () => validateHitCore({ core: coreWithProbes(5, 0x7ffffffe, 0x7ffffffa) }),
    HIT_CORE_ADAPTER_ERROR.CAPABILITIES_MISMATCH,
    /disagrees/,
  );

  const missingHit = { ...core5.exports };
  delete missingHit.air_hit_test;
  expectHitError(
    () => validateHitCore({ core: { exports: missingHit, memory: core5.memory, capabilities: 0x7ffffffe } }),
    HIT_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
  );

  const wrongHitAbi = coreWithProbes(5, 0x7ffffffe).exports;
  wrongHitAbi.air_hit_abi_version = () => 2;
  expectHitError(
    () => validateHitCore({ core: { exports: wrongHitAbi, memory: core5.memory, capabilities: 0x7ffffffe } }),
    HIT_CORE_ADAPTER_ERROR.HIT_ABI_VERSION_MISMATCH,
  );
});

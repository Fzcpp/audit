import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  CAPABILITY_ROUTER_ERROR,
  CORE_CAP,
  CORE_KNOWN_MASK,
  CapabilityRouterError,
  canUseCore,
  createCapabilityRouter,
  isValidCapabilities,
  readCapabilitiesFromExports,
  resolveCapabilities,
} from '../../src/air-kernel-core/capability-router.mjs';
import {
  CORE_HANDOFF_CAPABILITY,
  CORE_HANDOFF_DESC_WORDS,
  CORE_HANDOFF_ERROR,
  CoreHandoffError,
  createCoreHandoffBinding,
} from '../../src/air-kernel-core/handoff-segments.mjs';

export const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';

const WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const WASM_BYTES = new Uint8Array(readFileSync(WASM_URL));
const FULL_MASK = CORE_KNOWN_MASK;

function liveExports(overrides = {}) {
  const wasm = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {}).exports;
  const out = { memory: wasm.memory };
  for (const key of Object.keys(wasm)) {
    if (key !== 'memory') out[key] = wasm[key];
  }
  return Object.assign(out, overrides);
}

test('router: throwing kernel capability probe surfaces typed CapabilityRouterError with cause and zero fallback route use', () => {
  const trap = new Error('kernel capability trap');
  let fallbackTableReads = 0;
  const coreTables = {};
  Object.defineProperty(coreTables, 'layout', {
    enumerable: true,
    get() {
      fallbackTableReads += 1;
      return { fallback: true };
    },
  });
  const exportsObj = {
    air_core_capabilities() {
      throw trap;
    },
  };
  assert.throws(
    () => createCapabilityRouter({ exports: exportsObj, coreTables }),
    (err) => {
      assert.ok(err instanceof CapabilityRouterError);
      assert.equal(err.code, CAPABILITY_ROUTER_ERROR.CAPABILITIES_UNAVAILABLE);
      assert.equal(err.cause, trap);
      return true;
    },
  );
  assert.throws(
    () => readCapabilitiesFromExports(exportsObj),
    (err) => err instanceof CapabilityRouterError
      && err.code === CAPABILITY_ROUTER_ERROR.CAPABILITIES_UNAVAILABLE
      && err.cause === trap,
  );
  assert.equal(fallbackTableReads, 0, 'fallback table getter never invoked on probe failure');
});

test('router: hostile export/options getters and proxy traps never swallow or fall back', () => {
  const getterTrap = new Error('hostile air_core_capabilities getter');
  let fallbackReads = 0;
  const hostileExports = {};
  Object.defineProperty(hostileExports, 'air_core_capabilities', {
    get() {
      throw getterTrap;
    },
  });
  const fallbackTables = new Proxy({}, {
    get(target, prop) {
      fallbackReads += 1;
      return { fallback: prop };
    },
  });
  assert.throws(
    () => resolveCapabilities(hostileExports),
    (err) => err instanceof CapabilityRouterError
      && err.code === CAPABILITY_ROUTER_ERROR.CAPABILITIES_UNAVAILABLE
      && err.cause === getterTrap,
  );
  assert.throws(
    () => createCapabilityRouter({ exports: hostileExports, coreTables: fallbackTables }),
    (err) => err instanceof CapabilityRouterError
      && err.code === CAPABILITY_ROUTER_ERROR.CAPABILITIES_UNAVAILABLE
      && err.cause === getterTrap,
  );
  assert.equal(fallbackReads, 0, 'fallback tables never touched');

  const optsTrap = new Error('options abi trap');
  const hostileOpts = {};
  Object.defineProperty(hostileOpts, 'abi', {
    get() {
      throw optsTrap;
    },
  });
  assert.throws(
    () => isValidCapabilities(FULL_MASK, hostileOpts),
    (err) => err === optsTrap,
    'hostile options getter error propagates unchanged, not swallowed as false',
  );
  assert.equal(isValidCapabilities(FULL_MASK, { abi: 4 }), false);
  assert.equal(isValidCapabilities(FULL_MASK, { abi: 5 }), true);
  assert.equal(isValidCapabilities(CORE_CAP.LAYOUT | CORE_CAP.STYLE), true);
});

test('router: fail-closed ABI 5, bit=0 reserved bit, unknown bits and route-not-found contracts hold', () => {
  assert.equal(BASE_SHA, '8af3cab29f07f0321006cf95a27db8d51891a256');
  assert.equal(canUseCore(CORE_CAP.LAYOUT, 'layout'), true);
  assert.equal(canUseCore(CORE_CAP.LAYOUT, 'style'), false);
  for (const badMask of [1, 0x80000000, -1, 1.5, NaN]) {
    assert.throws(
      () => canUseCore(badMask, 'layout'),
      (err) => err instanceof CapabilityRouterError
        && err.code === CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
    );
  }
  const router = createCapabilityRouter({ capabilities: CORE_CAP.LAYOUT, coreTables: { style: { legacy: true } } });
  assert.equal(router.route('style'), null);
  assert.equal(router.route('bogus'), null);
});

test('handoff: throwing kernel probes propagate original error unchanged (no wrap/fallback swallow)', () => {
  for (const exportName of ['air_core_abi_version', 'air_core_capabilities', 'air_arena_handoff_abi_version']) {
    const trap = new Error(`kernel trap in ${exportName}`);
    const ex = liveExports({
      [exportName]: () => {
        throw trap;
      },
    });
    assert.throws(
      () => createCoreHandoffBinding({ exports: ex, memory: ex.memory }),
      (err) => err === trap,
      `${exportName} trap propagates raw`,
    );
  }
  const getterTrap = new Error('memory getter trap');
  const ex = liveExports();
  const badExports = { ...ex };
  Object.defineProperty(badExports, 'memory', {
    get() {
      throw getterTrap;
    },
  });
  assert.throws(
    () => createCoreHandoffBinding({ exports: badExports }),
    (err) => err === getterTrap,
  );
});

test('handoff: throwing scratch resolver, memory.buffer getter and segment_desc export never invoke fallback paths', () => {
  const ex = liveExports();
  const scratchTrap = new Error('scratch resolver boom');
  let kernelDescCalls = 0;
  const exWithCountingDesc = {
    ...ex,
    air_arena_segment_desc(...args) {
      kernelDescCalls += 1;
      return ex.air_arena_segment_desc(...args);
    },
  };
  const scratchBinding = createCoreHandoffBinding(
    { exports: exWithCountingDesc, memory: ex.memory },
    { descScratch: () => { throw scratchTrap; } },
  );
  assert.throws(() => scratchBinding.desc(1), (err) => err === scratchTrap);
  assert.throws(() => scratchBinding.tryDesc(1), (err) => err === scratchTrap);
  assert.equal(kernelDescCalls, 0, 'kernel desc never called when scratch resolver throws');

  const bufTrap = new Error('memory.buffer getter boom');
  const badMemory = {};
  Object.defineProperty(badMemory, 'buffer', {
    get() {
      throw bufTrap;
    },
  });
  let badBufDescCalls = 0;
  const exWithMemory = {
    ...ex,
    memory: badMemory,
    air_arena_segment_desc(id, ptr) {
      badBufDescCalls += 1;
      new Uint32Array(ex.memory.buffer, ptr, CORE_HANDOFF_DESC_WORDS).set([1, 1, 1, 1, 1, 1024, 512, 4]);
      return 0;
    },
  };
  assert.throws(
    () => createCoreHandoffBinding({ exports: exWithMemory }, { descScratchPtr: 1024 }),
    (err) => err === bufTrap,
    'memory.buffer getter throw during binding validation propagates raw',
  );
  assert.equal(badBufDescCalls, 0, 'kernel desc never invoked for invalid memory');

  const detachedTrap = new Error('segment_desc trap');
  const trapExports = liveExports({ air_arena_segment_desc: () => { throw detachedTrap; } });
  const liveDescTrapBinding = createCoreHandoffBinding(
    { exports: trapExports, memory: trapExports.memory },
    { descScratchPtr: 65536 },
  );
  assert.throws(() => liveDescTrapBinding.desc(1), (err) => err === detachedTrap);
  assert.throws(() => liveDescTrapBinding.bytes(1), (err) => err === detachedTrap);
  assert.throws(() => liveDescTrapBinding.readSegment(1), (err) => err === detachedTrap);
  assert.ok(CORE_HANDOFF_CAPABILITY > 0);
  assert.ok(CORE_HANDOFF_ERROR.SEGMENT_ERROR.length > 0);
  assert.ok(CoreHandoffError.prototype instanceof Error);
});

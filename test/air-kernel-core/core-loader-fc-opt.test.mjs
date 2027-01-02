import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  CORE_ABI_VERSION,
  CORE_FUNCTION_EXPORTS_V5,
  CORE_LOADER_ERROR,
  CoreLoaderError,
  loadCoreWasm,
  loadCoreWasmAsync,
  validateCoreExports,
} from '../../src/air-kernel-core/core-loader.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';
const SRC_URL = new URL('../../src/air-kernel-core/core-loader.mjs', import.meta.url);

function createValidExports() {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const exportsObj = { memory };
  for (const name of CORE_FUNCTION_EXPORTS_V5) {
    exportsObj[name] = () => 0;
  }
  exportsObj.air_core_abi_version = () => CORE_ABI_VERSION;
  exportsObj.air_core_capabilities = () => 0x7ffffffe;
  return exportsObj;
}

function assertCoreLoaderError(fn, code, cause) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof CoreLoaderError, `expected CoreLoaderError, got ${caught}`);
  assert.equal(caught.code, code);
  if (cause !== undefined) assert.equal(caught.cause, cause);
  return caught;
}

test('ADR-037 baseline pin and source hygiene: no swallow catches or fallback returns', () => {
  assert.equal(BASE_SHA, '60fd7707415d3928815a1e07062d46d5e45c8c6e');
  const source = readFileSync(SRC_URL, 'utf8');
  assert.ok(!source.includes('\r'), 'core-loader.mjs must use pure LF');
  assert.ok(!/\bcatch\s*\{\s*\}/.test(source), 'empty catch block forbidden');
  assert.ok(!/\bcatch\s*\{[^}]*\breturn\b/.test(source), 'catch returning fallback value forbidden');
  assert.ok(!/\bcatch\s*\{[^}]*\bcontinue\b/.test(source), 'catch skipping item forbidden');
  assert.ok(!/\binstance\s*=\s*undefined\b/.test(source), 'instance fallback to undefined forbidden');
  assert.ok(!/catch\s*\{\s*\/\/\s*fall through/.test(source), 'fall-through catch comment forbidden');
});

test('mutation negative: throwing export getter fails closed with cause and never invokes fallback loader', () => {
  const hostError = new Error('host export getter trapped');
  const mock = createValidExports();
  Object.defineProperty(mock, 'air_render_build', {
    configurable: true,
    enumerable: true,
    get() {
      throw hostError;
    },
  });
  let fallbackInstantiateCalls = 0;
  const err = assertCoreLoaderError(
    () => loadCoreWasm({
      exports: mock,
      instantiate: () => {
        fallbackInstantiateCalls += 1;
        return { exports: createValidExports() };
      },
    }),
    CORE_LOADER_ERROR.INVALID_EXPORT_TYPE,
    hostError,
  );
  assert.equal(err.exportName, 'air_render_build');
  assert.equal(fallbackInstantiateCalls, 0);
});

test('mutation negative: throwing non-memory extra export getter never gets skipped by extra-memory scan', () => {
  const hostError = new Error('extra export getter trapped');
  const mock = createValidExports();
  let extraReads = 0;
  Object.defineProperty(mock, 'extra_table_like_export', {
    configurable: true,
    enumerable: true,
    get() {
      extraReads += 1;
      throw hostError;
    },
  });
  assertCoreLoaderError(
    () => validateCoreExports(mock),
    CORE_LOADER_ERROR.INVALID_EXPORTS,
    hostError,
  );
  assert.ok(extraReads >= 1, 'extra export getter must actually be read');
});

test('mutation negative: throwing memory.buffer getter fails closed with typed error and cause', () => {
  const hostError = new Error('memory buffer getter trapped');
  const mock = createValidExports();
  mock.memory = {
    grow() {},
    get buffer() {
      throw hostError;
    },
  };
  assertCoreLoaderError(
    () => validateCoreExports(mock),
    CORE_LOADER_ERROR.INVALID_MEMORY,
    hostError,
  );
});

test('mutation negative: throwing instance.exports getter propagates instead of falling back to other probes', () => {
  const hostError = new Error('instance.exports getter trapped');
  const instanceLike = {};
  Object.defineProperty(instanceLike, 'exports', {
    get() {
      throw hostError;
    },
  });
  assert.throws(
    () => loadCoreWasm({ instance: instanceLike }),
    (err) => err === hostError,
  );

  let byteFallbackCalls = 0;
  const wrapped = {
    get instance() {
      throw hostError;
    },
  };
  assert.throws(
    () => loadCoreWasm({
      loadBytes: () => {
        byteFallbackCalls += 1;
        return wrapped;
      },
    }),
    (err) => err === hostError,
  );
  assert.equal(byteFallbackCalls, 1);
});

test('mutation negative: throwing kernel exports air_core_abi_version and air_core_capabilities fail closed with cause', () => {
  const abiError = new Error('kernel abi_version trap');
  const mockAbi = createValidExports();
  mockAbi.air_core_abi_version = () => {
    throw abiError;
  };
  assertCoreLoaderError(
    () => validateCoreExports(mockAbi),
    CORE_LOADER_ERROR.EXPORT_CALL_FAILED,
    abiError,
  );

  const capError = new Error('kernel capabilities trap');
  const mockCaps = createValidExports();
  mockCaps.air_core_capabilities = () => {
    throw capError;
  };
  assertCoreLoaderError(
    () => validateCoreExports(mockCaps),
    CORE_LOADER_ERROR.EXPORT_CALL_FAILED,
    capError,
  );
});

test('single-path instantiate: injected instantiate failure never falls back to WebAssembly.Instance or .instantiate', () => {
  const wasmBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const injectError = new Error('injected instantiate failed');
  let ctorCalls = 0;
  let staticInstantiateCalls = 0;
  const fakeWA = {
    Instance: function FakeInstance() {
      ctorCalls += 1;
      return { exports: createValidExports() };
    },
    instantiate() {
      staticInstantiateCalls += 1;
      return Promise.resolve({ exports: createValidExports() });
    },
  };
  assertCoreLoaderError(
    () => loadCoreWasm({
      wasmBytes,
      WebAssembly: fakeWA,
      instantiate() {
        throw injectError;
      },
    }),
    CORE_LOADER_ERROR.WASM_INSTANTIATE_FAILED,
    injectError,
  );
  assert.equal(ctorCalls, 0);
  assert.equal(staticInstantiateCalls, 0);
});

test('single-path async instantiate: WA.instantiate rejection never falls back to WA.Instance constructor', async () => {
  const wasmBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const asyncError = new Error('WA.instantiate rejected');
  let ctorCalls = 0;
  const fakeWA = {
    Instance: function FakeInstance() {
      ctorCalls += 1;
      return { exports: createValidExports() };
    },
    async instantiate() {
      throw asyncError;
    },
  };
  await assert.rejects(
    loadCoreWasmAsync({ wasmBytes, WebAssembly: fakeWA }),
    (err) => err instanceof CoreLoaderError
      && err.code === CORE_LOADER_ERROR.WASM_INSTANTIATE_FAILED
      && err.cause === asyncError,
  );
  assert.equal(ctorCalls, 0);
});

test('loadBytes failure never falls back to lower-priority byte loader keys', () => {
  const readError = new Error('primary loadBytes failed');
  let fallbackLoaderReads = 0;
  const opts = {
    loadBytes() {
      throw readError;
    },
  };
  Object.defineProperty(opts, 'loadWasmBytes', {
    enumerable: true,
    get() {
      fallbackLoaderReads += 1;
      return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    },
  });
  assertCoreLoaderError(
    () => loadCoreWasm(opts),
    CORE_LOADER_ERROR.INVALID_WASM_SOURCE,
    readError,
  );
  assert.equal(fallbackLoaderReads, 0);
});

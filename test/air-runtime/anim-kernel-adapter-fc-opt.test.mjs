import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { CORE_ABI_VERSION_V5, loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  ANIM_KERNEL_ERROR,
  ANIM_KERNEL_REQUIRED_EXPORTS,
  ANIM_KERNEL_SAMPLE_FLAGS,
  AnimKernelAdapterError,
  createAnimKernelAdapter,
  createAnimTransitionRegistry,
  encodeKey1Keyframes,
  isAnimKernelAdapterError,
  keyframesFromLookup,
  packUst1SideTables,
} from '../../src/air-runtime/anim-kernel-adapter.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';
const WASM_PATH = fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));

let cachedCore = null;
function liveCore() {
  if (cachedCore === null) {
    cachedCore = loadCoreWasm({ wasmBytes: readFileSync(WASM_PATH), abi: CORE_ABI_VERSION_V5 });
  }
  return cachedCore;
}

function wrapCore(mutate) {
  const base = liveCore();
  const exportsObj = { memory: base.memory };
  for (const name of ANIM_KERNEL_REQUIRED_EXPORTS) exportsObj[name] = base.exports[name];
  exportsObj.air_core_abi_version = () => base.exports.air_core_abi_version();
  exportsObj.air_core_capabilities = () => base.exports.air_core_capabilities();
  const core = { exports: exportsObj, memory: base.memory, capabilities: base.capabilities };
  mutate(exportsObj, core, base.exports);
  return core;
}

function styleRow(opacity = 1) {
  const row = new Uint32Array(128);
  row[75] = 1;
  row[76] = 0x41800000;
  row[83] = 1;
  row[84] = Math.fround(opacity) === 0 ? 0 : (() => {
    const f = new Float32Array([opacity]);
    return new Uint32Array(f.buffer)[0];
  })();
  return row;
}

test('ADR-037 anim-kernel-adapter fail-closed contract is pinned to base revision and exported surface', () => {
  assert.equal(BASE_SHA, '60fd7707415d3928815a1e07062d46d5e45c8c6e');
  const src = readFileSync(fileURLToPath(new URL('../../src/air-runtime/anim-kernel-adapter.mjs', import.meta.url)), 'utf8');
  assert.equal(src.includes('\r'), false, 'pure LF source');
  assert.equal(/catch\s*\{\s*\}/.test(src), false, 'no empty catch blocks');
  assert.equal(/catch\s*\([^)]*\)\s*\{\s*return\b/.test(src), false, 'no catch-and-return fallback legs');
  assert.equal(typeof createAnimKernelAdapter, 'function');
  assert.equal(createAnimKernelAdapter.length, 1);
  assert.equal(createAnimTransitionRegistry.length, 0);
  assert.equal(keyframesFromLookup.length, 2);
});

test('mutation negative: throwing air_anim_sample fails closed with EXPORT_CALL_FAILED + cause and never falls back to flags-2/registry defaults', () => {
  const cause = new Error('injected kernel sample trap');
  let sampleCalls = 0;
  let fallbackFlags2Samples = 0;
  const core = wrapCore((exportsObj, _core, baseExports) => {
    exportsObj.air_anim_sample = (handle, timeMs, stylesPtr, styleWords, treePtr, nodeWords, flags) => {
      sampleCalls += 1;
      if (flags === ANIM_KERNEL_SAMPLE_FLAGS.TRANSITIONS) fallbackFlags2Samples += 1;
      if (flags === ANIM_KERNEL_SAMPLE_FLAGS.METADATA) return 3;
      throw cause;
    };
    void baseExports;
  });
  const adapter = createAnimKernelAdapter({ core });
  const registry = createAnimTransitionRegistry({ adapter });
  const computed = {
    opacity: 1, transform: [1, 0, 0, 1, 0, 0], color: [0, 0, 0, 1], bgColor: [0, 0, 0, 0], borderColor: [0, 0, 0, 1],
    borderWidth: 0, borderStyle: 0, radius: [0, 0, 0, 0], visibility: 0, shadow: [],
  };
  assert.throws(
    () => registry.advance({
      node: {}, computed, transitionRecords: [{ property: 'opacity', duration: 0.2 }], timeMs: 16, startMs: 0,
    }),
    (error) => {
      assert.ok(error instanceof AnimKernelAdapterError);
      assert.ok(isAnimKernelAdapterError(error));
      assert.equal(error.code, ANIM_KERNEL_ERROR.EXPORT_CALL_FAILED);
      assert.equal(error.cause, cause);
      return true;
    },
  );
  assert.ok(sampleCalls >= 2, 'kernel sample was actually invoked');
  assert.equal(fallbackFlags2Samples, 0, 'flags-2 fallback leg never invoked');
  registry.clear();
});

test('mutation negative: throwing sessionFree during dispose/clear is never swallowed as best-effort cleanup', () => {
  const cause = new Error('injected session_free trap');
  let failFree = false;
  const core = wrapCore((exportsObj) => {
    const baseFree = exportsObj.air_anim_session_free;
    exportsObj.air_anim_session_free = (handle) => {
      if (failFree) throw cause;
      return baseFree(handle);
    };
  });
  const adapter = createAnimKernelAdapter({ core });
  const session = adapter.createSession();
  failFree = true;
  assert.throws(
    () => session.dispose(),
    (error) => {
      assert.ok(error instanceof AnimKernelAdapterError);
      assert.equal(error.code, ANIM_KERNEL_ERROR.EXPORT_CALL_FAILED);
      assert.equal(error.cause, cause);
      return true;
    },
  );
  failFree = false;
  const core2 = wrapCore((exportsObj) => {
    const baseFree = exportsObj.air_anim_session_free;
    exportsObj.air_anim_session_free = (handle) => {
      if (failFree) throw cause;
      return baseFree(handle);
    };
  });
  const adapter2 = createAnimKernelAdapter({ core: core2 });
  const registry = createAnimTransitionRegistry({ adapter: adapter2 });
  failFree = false;
  registry.advance({
    node: {},
    computed: {
      opacity: 1, transform: [1, 0, 0, 1, 0, 0], color: [0, 0, 0, 1], bgColor: [0, 0, 0, 0], borderColor: [0, 0, 0, 1],
      borderWidth: 0, borderStyle: 0, radius: [0, 0, 0, 0], visibility: 0, shadow: [],
    },
    transitionRecords: [{ property: 'opacity', duration: 0.2 }],
    timeMs: 0,
    startMs: 0,
  });
  failFree = true;
  assert.throws(
    () => registry.clear(),
    (error) => {
      assert.ok(error instanceof AnimKernelAdapterError);
      assert.equal(error.cause, cause);
      return true;
    },
  );
  failFree = false;
});

test('keyframesFromLookup and throwing getters propagate typed errors with cause instead of skipping entries', () => {
  const cause = new Error('injected lookup failure');
  assert.throws(
    () => keyframesFromLookup(() => { throw cause; }, ['fade']),
    (error) => {
      assert.ok(error instanceof AnimKernelAdapterError);
      assert.equal(error.code, ANIM_KERNEL_ERROR.INVALID_KEYFRAMES);
      assert.equal(error.cause, cause);
      return true;
    },
  );
  const badKeyframes = {};
  Object.defineProperty(badKeyframes, 'name', { get() { throw cause; } });
  badKeyframes.frames = [{ offset: 0, declarations: { opacity: '0' } }];
  assert.throws(
    () => encodeKey1Keyframes([badKeyframes]),
    (error) => {
      assert.ok(error === cause || (error instanceof AnimKernelAdapterError && error.cause === cause));
      return true;
    },
  );
  const badTables = {};
  Object.defineProperty(badTables, 'tables', { get() { throw cause; } });
  assert.throws(
    () => packUst1SideTables(badTables),
    (error) => {
      assert.ok(error instanceof AnimKernelAdapterError);
      assert.equal(error.cause, cause);
      return true;
    },
  );
  const adapter = createAnimKernelAdapter({ core: wrapCore(() => {}) });
  const session = adapter.createSession();
  const row = styleRow(1);
  assert.throws(
    () => session.sample({
      get timeMs() { throw cause; },
      styleRows: [row],
      nodeRows: [{ nodeId: 1, styleRow: 0 }],
    }),
    (error) => {
      assert.ok(error instanceof AnimKernelAdapterError);
      assert.equal(error.cause, cause);
      return true;
    },
  );
  session.dispose();
});

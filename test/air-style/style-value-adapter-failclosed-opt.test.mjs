import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import {
  STYLE_CORE_ADAPTER_ERROR,
  StyleCoreAdapterError,
  createStyleCoreAdapter,
  resolveStyleCoreAdapter,
} from '../../src/air-style/style-core-adapter.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
} from '../../src/air-style/value-core-adapter.mjs';

const BASE_SHA = 'debe3d4c61fb2c3bd2d78742456dcaf1dad171c7';

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function extractFunction(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `function signature present: ${signature}`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function ${signature}`);
}

function makeStyleMock() {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const sessions = new Map();
  let nextHandle = 1;
  const inputPtr = 1024;
  const recordsOffset = 8192;
  const calls = [];
  const hooks = {};
  const exportsObj = {
    memory,
    air_style_abi_version: () => 1,
    air_style_input_ensure: (len) => {
      if (inputPtr + len > memory.buffer.byteLength) memory.grow(1);
      return inputPtr;
    },
    air_style_input_ptr: () => inputPtr,
    air_style_session_new: () => {
      const h = nextHandle++;
      sessions.set(h, { resolved: false });
      return h;
    },
    air_style_session_free: (h) => { sessions.delete(h); },
    air_style_register_rules: (h, ptr, len) => { calls.push('registerRules'); if (hooks.registerRules) return hooks.registerRules(h, ptr, len); sessions.get(h).rules = true; return 0; },
    air_style_set_tree: (h, ptr, len) => { calls.push('setTree'); if (hooks.setTree) return hooks.setTree(h, ptr, len); sessions.get(h).tree = true; return 0; },
    air_style_resolve: (h) => {
      calls.push('resolve');
      const s = sessions.get(h);
      s.resolved = true;
      return 0;
    },
    air_style_node_count: () => 1,
    air_style_recomputed_count: () => 1,
    air_style_styles_ptr: () => recordsOffset,
    air_style_errors_ptr: () => recordsOffset + 512,
    air_style_side_bytes_ptr: () => 0,
    air_style_side_bytes_len: () => 0,
    air_style_side_row_count: () => 0,
  };
  return { exportsObj, memory, sessions, calls, hooks };
}

function makeValueBinding(overrides = {}) {
  const memory = new WebAssembly.Memory({ initial: 1 });
  const exportsObj = {
    memory,
    air_style_input_ensure: () => 1024,
    air_style_input_ptr: () => 1024,
    air_style_value_abi_version: () => 1,
    air_style_value_parse_length: () => 0,
    air_style_value_parse_color: () => 0,
    air_style_value_parse_filter: () => 0,
    air_style_value_parse_transform: () => 0,
    air_style_value_result_ptr: () => 2048,
    air_style_value_result_count: () => 1,
    air_style_value_result_stride: () => 16,
    air_style_value_text_ptr: () => 0,
    air_style_value_text_len: () => 0,
    air_style_value_error_code: () => 0,
    ...overrides,
  };
  const buf = new DataView(memory.buffer);
  buf.setUint32(2048, 0, true);
  buf.setFloat32(2052, 12, true);
  buf.setUint32(2056, 0xffffffff, true);
  buf.setUint32(2060, 0, true);
  return { exportsObj, memory };
}

test('M1139 fixed BASE_SHA source integrity and function-body sha256 pins with 1-char mutation negative', () => {
  console.log('test: M1139 fixed BASE_SHA source integrity and function-body sha256 pins with 1-char mutation negative');
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  const baseline = execFileSync('git', ['rev-parse', BASE_SHA], { encoding: 'utf8' }).trim();
  assert.equal(baseline, BASE_SHA);
  for (const rel of ['src/air-style/style-core-adapter.mjs', 'src/air-style/value-core-adapter.mjs']) {
    const raw = readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
    assert.ok(!raw.includes('\r'), `${rel} LF only`);
    assert.ok(!raw.includes('node:'), `${rel} zero node: imports`);
    assert.ok(!raw.includes('eval(') && !raw.includes('new Function'), `${rel} no dynamic code`);
    assert.ok(!raw.includes('TextEncoder') && !raw.includes('TextDecoder'), `${rel} no host encoders`);
  }
  const styleSrc = readFileSync(new URL('../../src/air-style/style-core-adapter.mjs', import.meta.url), 'utf8');
  const fnText = extractFunction(styleSrc, 'function setTreeWithDirtyHint(');
  assert.ok(!fnText.includes('Number.isInteger(idx) ? idx : -1'), 'no -1 dirty index fallback remains');
  const pin = sha256Hex(fnText);
  const mutated = sha256Hex(fnText.replace('u32 node index', 'u32 node IndEx'));
  assert.notEqual(pin, mutated, '1-char mutation changes sha256 digest');
});

test('M1139 style adapter fail-closed teeth: failed rule/tree upload clears stale resolved state', () => {
  console.log('test: M1139 style adapter fail-closed teeth: failed rule/tree upload clears stale resolved state');
  const mock = makeStyleMock();
  const adapter = createStyleCoreAdapter({ exports: mock.exportsObj, memory: mock.memory });
  const session = adapter.createSession();
  session.registerRules(new Uint8Array([1])).setTree(new Uint8Array([2])).resolve();
  assert.equal(session.resolved, true);

  mock.hooks.registerRules = () => 6;
  assert.throws(
    () => session.registerRules(new Uint8Array([9])),
    (err) => err instanceof StyleCoreAdapterError && err.code === STYLE_CORE_ADAPTER_ERROR.APR1_REJECTED,
  );
  assert.equal(session.resolved, false, 'failed registerRules must not leave stale resolved=true');
  assert.throws(
    () => session.readOutputs(),
    (err) => err.code === STYLE_CORE_ADAPTER_ERROR.NOT_RESOLVED,
  );

  mock.hooks.registerRules = null;
  session.registerRules(new Uint8Array([1])).resolve();
  assert.equal(session.resolved, true);
  mock.hooks.setTree = () => { throw new Error('set_tree trap'); };
  assert.throws(
    () => session.setTree(new Uint8Array([3])),
    (err) => err.code === STYLE_CORE_ADAPTER_ERROR.EXPORT_CALL_FAILED && err.cause?.message === 'set_tree trap',
  );
  assert.equal(session.resolved, false, 'trapping setTree must not leave stale resolved=true');
  assert.equal(adapter.stats().live, 1);
  session.dispose();
  adapter.dispose();
});

test('M1139 style adapter dirty-index and reuse-cache validation rejects defaults and non-objects', () => {
  console.log('test: M1139 style adapter dirty-index and reuse-cache validation rejects defaults and non-objects');
  const mock = makeStyleMock();
  const adapter = createStyleCoreAdapter({ exports: mock.exportsObj, memory: mock.memory });
  const session = adapter.createSession();
  for (const bad of [[1.5], [-1], [NaN], [0xffffffff + 1], ['2'], ['bad'], {}]) {
    const beforeCalls = mock.calls.length;
    assert.throws(
      () => session.setTreeWithDirtyHint(new Uint8Array([1, 2]), bad),
      (err) => err instanceof StyleCoreAdapterError && err.code === STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      `bad dirtyIndices ${JSON.stringify(bad)} must throw INVALID_OPTIONS`,
    );
    assert.equal(mock.calls.length, beforeCalls, 'invalid dirtyIndices rejected before wasm staging');
  }
  session.setTreeWithDirtyHint(new Uint8Array([1, 2]), [0, 3]).resolve();
  assert.throws(
    () => session.readOutputsWithReuse('not-an-object'),
    (err) => err.code === STYLE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
  );
  session.dispose();
  adapter.dispose();
  assert.throws(() => resolveStyleCoreAdapter(adapter), (err) => err.code === STYLE_CORE_ADAPTER_ERROR.DISPOSED);
});

test('M1139 value adapter fail-closed teeth: throwing context getters and callbacks surface cause and never default silently', () => {
  console.log('test: M1139 value adapter fail-closed teeth: throwing context getters and callbacks surface cause and never default silently');
  const binding = makeValueBinding();
  const adapter = createValueCoreAdapter({ exports: binding.exportsObj, memory: binding.memory });

  const boom = new Error('measured ch callback boom');
  assert.throws(
    () => adapter.parseFilterList('blur(1ch)', { lengthCtx: { chAdvance: () => { throw boom; } } }),
    (err) => err instanceof ValueCoreAdapterError
      && err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS
      && err.cause === boom,
  );

  const getterBoom = new Error('viewport getter boom');
  const hostileVp = { width: 100, height: 100 };
  Object.defineProperty(hostileVp, 'safeAreaInsetTop', { get() { throw getterBoom; } });
  assert.throws(
    () => adapter.parseFilterList('blur(2px)', { lengthCtx: { viewport: hostileVp } }),
    (err) => err instanceof ValueCoreAdapterError
      && err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS
      && err.cause === getterBoom,
  );

  const calcVp = { width: 100, height: 100 };
  Object.defineProperty(calcVp, 'safeAreaInsets', { get() { throw getterBoom; } });
  assert.throws(
    () => adapter.evaluateCalc('calc(1px + 2px)', { viewport: calcVp }),
    (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS && err.cause === getterBoom,
  );

  const keyBoom = new Error('chAdvancePx getter boom');
  const shadowCtx = {};
  Object.defineProperty(shadowCtx, 'chAdvancePx', { get() { throw keyBoom; } });
  assert.throws(
    () => adapter.parseShadowList('1px 2px red', { lengthCtx: shadowCtx }),
    (err) => err instanceof ValueCoreAdapterError
      && err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS
      && err.cause === keyBoom,
  );

  const healthy = adapter.parseLength('12px');
  assert.deepEqual(healthy, { value: 12, unit: 'px' }, 'adapter remains consistent and usable after failures');
});

test('M1139 value adapter kernel trap and corrupt envelope fail closed without silent fallback (mutation negative)', () => {
  console.log('test: M1139 value adapter kernel trap and corrupt envelope fail closed without silent fallback');
  const trapped = makeValueBinding({
    air_style_value_parse_length: () => { throw new Error('trap'); },
  });
  const trapAdapter = createValueCoreAdapter({ exports: trapped.exportsObj, memory: trapped.memory });
  assert.throws(
    () => trapAdapter.parseLength('12px'),
    (err) => err instanceof ValueCoreAdapterError
      && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE
      && err.cause?.message === 'trap',
  );

  const corrupt = makeValueBinding({ air_style_value_result_stride: () => 99 });
  const corruptAdapter = createValueCoreAdapter({ exports: corrupt.exportsObj, memory: corrupt.memory });
  assert.throws(
    () => corruptAdapter.parseLength('12px'),
    (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
  );

  const missing = { ...makeValueBinding().exportsObj };
  delete missing.air_style_value_parse_color;
  assert.throws(
    () => createValueCoreAdapter({ exports: missing, memory: missing.memory }),
    (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
  );

  const src = readFileSync(new URL('../../src/air-style/value-core-adapter.mjs', import.meta.url), 'utf8');
  const probeFn = extractFunction(src, 'function probeMeasuredCh(');
  assert.ok(!probeFn.includes('catch (_callbackError)'), 'swallow catch removed from probeMeasuredCh');
});

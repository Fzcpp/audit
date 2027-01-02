import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  normalizeStyle,
  normalizeTextDecoration,
  normalizeSelectionStyle,
  normalizeTextShadowLayers,
  normalizeTextOverflow,
  normalizeFilterChain,
  normalizeTextStrokeRecord,
  resolveDecorationForPaint,
  mergeV2HostExtrasFields,
} from '../../src/air-runtime/render-plan-style.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const BASE_SHA = '60fd7707415d3928815a1e07062d46d5e45c8c6e';
const SRC_URL = new URL('../../src/air-runtime/render-plan-style.mjs', import.meta.url);
const INITIAL_PROVIDER = getValueCoreAdapterProvider();
const wasmBytes = readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const realExports = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {}).exports;

function makeFaultExports(faultKey, faultError, counters) {
  const out = { memory: realExports.memory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory') continue;
    const impl = realExports[key];
    if (typeof impl === 'function' && key.startsWith('air_style_value_')) {
      out[key] = (...args) => {
        counters[key] = (counters[key] || 0) + 1;
        if (key === faultKey) throw faultError;
        return impl.apply(realExports, args);
      };
    } else if (typeof impl === 'function') {
      out[key] = (...args) => impl.apply(realExports, args);
    } else {
      out[key] = impl;
    }
  }
  return out;
}

function withFaultAdapter(faultKey, faultError, counters, fn) {
  const adapter = createValueCoreAdapter({
    exports: makeFaultExports(faultKey, faultError, counters),
    memory: realExports.memory,
  });
  setValueCoreAdapterProvider(adapter);
  try {
    return fn();
  } finally {
    setValueCoreAdapterProvider(INITIAL_PROVIDER);
  }
}

test('BASE_SHA pin and module source contract (pure LF, no node: imports, zero swallow catches, export count stable)', async () => {
  assert.equal(BASE_SHA, '60fd7707415d3928815a1e07062d46d5e45c8c6e');
  const source = readFileSync(SRC_URL, 'utf8');
  assert.equal(source.includes('\r'), false);
  assert.equal(/\bfrom\s+['"]node:/.test(source), false);
  assert.equal(/\btry\s*\{/.test(source), false, 'render-plan-style has no swallowing try blocks left');
  assert.equal(/\bcatch\s*\(/.test(source), false, 'render-plan-style has no catch handlers left');
  const mod = await import(SRC_URL.href);
  assert.equal(Object.keys(mod).length, 51, 'export surface stays unchanged');
});

test('mutation negative: throwing selectionStyle getter propagates original coded error with cause and never invokes field fallback spy', () => {
  const rootCause = new Error('root host storage failure');
  const hostFault = new Error('selectionStyle getter exploded', { cause: rootCause });
  hostFault.code = 'HOST_SELECTION_GETTER_FAILED';
  let backgroundFallbackReads = 0;
  const raw = {
    get selectionStyle() {
      throw hostFault;
    },
    get backgroundColor() {
      backgroundFallbackReads += 1;
      return '#00ff00';
    },
  };
  assert.throws(
    () => normalizeSelectionStyle(raw),
    (err) => err === hostFault
      && err.code === 'HOST_SELECTION_GETTER_FAILED'
      && err.cause === rootCause,
  );
  assert.equal(backgroundFallbackReads, 0, 'selectionStyle failure must not fall back to backgroundColor');
});

test('mutation negative: kernel parseColor fault propagates typed ValueCoreAdapterError with cause and skips inherited decoration fallback spy', () => {
  const kernelBoom = new Error('injected kernel parse_color trap fault');
  const counters = {};
  let inheritedFallbackReads = 0;
  const inheritedRecord = new Proxy({ lines: ['underline'], style: 'solid', color: [0, 0, 0, 1], thickness: 1, offset: 0 }, {
    get(target, prop, receiver) {
      inheritedFallbackReads += 1;
      return Reflect.get(target, prop, receiver);
    },
  });
  withFaultAdapter('air_style_value_parse_color', kernelBoom, counters, () => {
    assert.throws(
      () => resolveDecorationForPaint('underline #ff8800', null, 16, 16, [0, 0, 0, 1], inheritedRecord),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE
        && err.cause === kernelBoom,
    );
  });
  assert.ok((counters.air_style_value_parse_color || 0) > 0, 'kernel parseColor was reached');
  assert.equal(inheritedFallbackReads, 0, 'inherited decoration fallback must never run on rawValue kernel fault');
});

test('mutation negative: kernel parseShadowList fault in normalizeStyle textShadow propagates and never invokes side-table shadow fallback spy', () => {
  const kernelBoom = new Error('injected parseShadowList trap fault');
  const counters = {};
  let shadowTableReads = 0;
  const sideTables = {
    shadow: new Proxy([{ textShadow: [{ x: 9, y: 9, blur: 9, color: [1, 1, 1, 1] }] }], {
      get(target, prop, receiver) {
        shadowTableReads += 1;
        return Reflect.get(target, prop, receiver);
      },
    }),
  };
  withFaultAdapter('air_style_value_parse_shadow_list', kernelBoom, counters, () => {
    assert.throws(
      () => normalizeStyle({ textShadow: '1px 2px 3px red', textShadowRef: undefined }, sideTables),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE
        && err.cause === kernelBoom,
    );
  });
  assert.ok((counters.air_style_value_parse_shadow_list || 0) > 0, 'kernel parseShadowList was reached');
  assert.equal(shadowTableReads, 0, 'side-table shadow fallback must never run when explicit textShadow faults');
});

test('hostile getter and Proxy faults propagate across filter, stroke, text-overflow, text-decoration and v2 extras merges', () => {
  const proxyFault = new Error('proxy trap fault', { cause: new Error('proxy root') });
  proxyFault.code = 'PROXY_TRAP_FAULT';
  const hostileProxy = new Proxy({}, {
    get() {
      throw proxyFault;
    },
    ownKeys() {
      throw proxyFault;
    },
  });

  assert.throws(() => normalizeTextOverflow(hostileProxy), (err) => err === proxyFault && err.cause.message === 'proxy root');
  assert.throws(() => normalizeTextStrokeRecord(hostileProxy), (err) => err === proxyFault);
  assert.throws(() => normalizeFilterChain([hostileProxy]), (err) => err === proxyFault);
  assert.throws(() => normalizeTextDecoration(hostileProxy), (err) => err === proxyFault);
  assert.throws(
    () => mergeV2HostExtrasFields({ fontSize: 16, filter: [], clipPath: null, textDecoration: null }, hostileProxy, new Uint32Array(128)),
    (err) => err === proxyFault,
  );
  assert.throws(
    () => normalizeStyle({ textDecoration: 'underline red' }, undefined, hostileProxy),
    (err) => err !== undefined,
  );
});

test('in-memory source mutation guard rejects reintroduced swallow catch patterns', () => {
  const source = readFileSync(SRC_URL, 'utf8');
  const anchor = 'export function normalizeTextOverflow(raw) {';
  assert.ok(source.includes(anchor), 'anchor exists in fail-closed source');
  const mutated = source.replace(
    anchor,
    `${anchor}\n  try { return normalizeTextOverflowInner(raw); } catch (_e) { return null; }`,
  );
  assert.notEqual(mutated, source);
  assert.equal(/\bcatch\s*\(/.test(mutated), true, 'guard detects reintroduced swallow catch');
  assert.equal(/\bcatch\s*\(/.test(source), false, 'delivered source remains free of catch handlers');
});

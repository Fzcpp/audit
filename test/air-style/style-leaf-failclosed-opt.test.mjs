import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import * as kernelCommon from '../../src/air-style/kernel-common.mjs';
import * as transformPercent from '../../src/air-style/transform-percent.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';
const KERNEL_COMMON_PATH = 'src/air-style/kernel-common.mjs';
const TRANSFORM_PERCENT_PATH = 'src/air-style/transform-percent.mjs';

const EXPECTED_KERNEL_COMMON_EXPORTS = {
  STYLE_KERNEL_PSEUDO_BITS: undefined,
  STYLE_KERNEL_PSEUDO_STATE_MASK: undefined,
  STYLE_KERNEL_RESOLVER_ABI_VERSION: undefined,
  STYLE_KERNEL_RESOLVER_ERROR: undefined,
  STYLE_KERNEL_RESOLVER_NAME: undefined,
  STYLE_KERNEL_ROW_ERROR: undefined,
  ByteReader: 2,
  ByteWriter: 0,
  StyleKernelResolverError: 2,
  bitsFromF32: 1,
  f32FromBits: 1,
  hexToBytes: 1,
  isBytesLike: 1,
  isObjectLike: 1,
  toUint8Array: 1,
  u32ArraysEqual: 2,
};

const EXPECTED_TRANSFORM_PERCENT_EXPORTS = {
  cleanMatrix: 1,
  parseLengthMemo: 1,
  parseTransformLength: 5,
  parseTransformTranslateParts: 4,
  resolveTransformPercentMatrix: 3,
};

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);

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

function assertNoCatchSwallow(source) {
  assert.ok(!source.includes('catch {'), 'no binding-less catch blocks');
  assert.ok(!source.includes('catch (_recordError)'), 'record getter swallow catch removed');
  assert.ok(!source.includes('// fall through'), 'toUint8Array swallow comment removed');
  const catches = source.match(/\bcatch\b/g) || [];
  for (const fnMatch of source.matchAll(/\bcatch\s*\([^)]*\)\s*\{([\s\S]*?)\n\s*\}/g)) {
    assert.ok(fnMatch[1].includes('throw '), 'every catch block must rethrow typed error');
  }
  return catches.length;
}

function readSrc(rel) {
  return readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
}

test('M1171 fixed BASE_SHA provenance, export keys and fn.length unchanged, LF/hygiene and mutation negative', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  const baseline = execFileSync('git', ['rev-parse', BASE_SHA], { encoding: 'utf8' }).trim();
  assert.equal(baseline, BASE_SHA);

  const kernelSrc = readSrc(KERNEL_COMMON_PATH);
  const percentSrc = readSrc(TRANSFORM_PERCENT_PATH);
  for (const src of [kernelSrc, percentSrc]) {
    assert.ok(!src.includes('\r'), 'src uses LF only');
    assert.ok(!src.includes('node:'), 'src imports no node: builtin');
    assert.ok(!src.includes('eval(') && !src.includes('new ' + 'Function'), 'no dynamic code');
    assert.ok(!src.includes('TextEncoder') && !src.includes('TextDecoder'), 'no host encoders');
  }

  const actualKernelExports = {};
  for (const key of Object.keys(kernelCommon)) {
    const value = kernelCommon[key];
    actualKernelExports[key] = typeof value === 'function' ? value.length : undefined;
  }
  const actualPercentExports = {};
  for (const key of Object.keys(transformPercent)) {
    actualPercentExports[key] = typeof transformPercent[key] === 'function'
      ? transformPercent[key].length
      : undefined;
  }
  assert.deepEqual(actualKernelExports, EXPECTED_KERNEL_COMMON_EXPORTS);
  assert.deepEqual(actualPercentExports, EXPECTED_TRANSFORM_PERCENT_EXPORTS);

  assert.equal(assertNoCatchSwallow(percentSrc), 0, 'transform-percent has zero catch blocks');
  assert.equal(assertNoCatchSwallow(kernelSrc), 2, 'kernel-common retains only rethrowing catches');

  const fnText = extractFunction(percentSrc, 'export function resolveTransformPercentMatrix(');
  assert.ok(!fnText.includes('try {') && !fnText.includes('catch'));
  const digest = sha256Hex(fnText);
  const oneCharMutated = fnText.replace('record.pctW', 'record.pctw');
  assert.notEqual(oneCharMutated, fnText);
  assert.notEqual(sha256Hex(oneCharMutated), digest, '1-char mutation changes sha256');

  const swallowMutated = percentSrc.replace(
    '  matrix = record.matrix;',
    '  try {\n    matrix = record.matrix;\n  } catch (_recordError) {\n    return null;\n  }',
  );
  assert.notEqual(swallowMutated, percentSrc, 'mutation anchor matched');
  assert.throws(() => assertNoCatchSwallow(swallowMutated), 'reintroduced catch swallow is caught');

  const kernelMutated = kernelSrc.replace(
    '    tag = Object.prototype.toString.call(value);\n  } catch (err) {\n    throw bytesLikeError(\'isBytesLike',
    '    tag = Object.prototype.toString.call(value);\n  } catch {\n    return false;\n    throw bytesLikeError(\'isBytesLike',
  );
  assert.notEqual(kernelMutated, kernelSrc, 'kernel mutation anchor matched');
  assert.throws(() => assertNoCatchSwallow(kernelMutated), 'kernel catch returning false is caught');
});

test('M1171 kernel-common isBytesLike/toUint8Array propagate brand inspection faults typed with cause', () => {
  const { isBytesLike, toUint8Array } = kernelCommon;
  const plainBytes = new Uint8Array([1, 2, 3, 4]);
  assert.equal(isBytesLike(plainBytes), true);
  assert.equal(isBytesLike(plainBytes.buffer), true);
  assert.equal(isBytesLike(new DataView(plainBytes.buffer, 1, 2)), true);
  assert.equal(toUint8Array(plainBytes), plainBytes);
  assert.deepEqual([...toUint8Array(plainBytes.buffer)], [1, 2, 3, 4]);
  assert.deepEqual([...toUint8Array(new DataView(plainBytes.buffer, 1, 2))], [2, 3]);

  assert.equal(isBytesLike(null), false);
  assert.equal(isBytesLike(undefined), false);
  assert.equal(isBytesLike('abcd'), false);
  assert.equal(isBytesLike(123), false);
  assert.equal(isBytesLike({}), false);
  assert.equal(toUint8Array(null), null);
  assert.equal(toUint8Array('abcd'), null);
  assert.equal(toUint8Array({}), null);

  const tagCause = new Error('toStringTag getter boom');
  const hostileTag = new Proxy({}, {
    get(target, prop, receiver) {
      if (prop === Symbol.toStringTag) throw tagCause;
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.throws(
    () => isBytesLike(hostileTag),
    (err) => err instanceof TypeError
      && err.code === 'STYLE_KERNEL_BYTES_INVALID'
      && err.cause === tagCause,
    'isBytesLike must not swallow toStringTag errors into false',
  );
  assert.throws(
    () => toUint8Array(hostileTag),
    (err) => err instanceof TypeError
      && err.code === 'STYLE_KERNEL_BYTES_INVALID'
      && err.cause === tagCause,
    'toUint8Array must not swallow toStringTag errors into null',
  );
});

test('M1171 transform-percent resolveTransformPercentMatrix propagates hostile getters/proxies while keeping grammar null', () => {
  const { resolveTransformPercentMatrix } = transformPercent;
  assert.deepEqual(
    resolveTransformPercentMatrix({ matrix: [1, 0, 0, 1, 5, 6], pctW: [50, 0], pctH: [0, 25] }, 200, 100),
    [1, 0, 0, 1, 105, 31],
  );

  assert.equal(resolveTransformPercentMatrix(null, 200, 100), null);
  assert.equal(resolveTransformPercentMatrix(undefined, 200, 100), null);
  assert.equal(resolveTransformPercentMatrix('translateX(50%)', 200, 100), null);
  assert.equal(resolveTransformPercentMatrix([1, 0, 0], 200, 100), null);
  assert.equal(resolveTransformPercentMatrix([1, 0, 0, 1, NaN, 0], 200, 100), null);
  assert.equal(resolveTransformPercentMatrix({ matrix: [1, 0, 0, 1, 0, Infinity] }, 200, 100), null);
  assert.equal(resolveTransformPercentMatrix({ matrix: null }, 200, 100), null);

  const matrixCause = new Error('matrix getter boom');
  const hostileMatrix = {};
  Object.defineProperty(hostileMatrix, 'matrix', { get() { throw matrixCause; } });
  assert.throws(() => resolveTransformPercentMatrix(hostileMatrix, 200, 100), (err) => err === matrixCause);

  for (const field of ['pctW', 'pctH', 'pctX', 'pctY']) {
    const cause = new Error(`${field} getter boom`);
    const record = { matrix: [1, 0, 0, 1, 0, 0] };
    Object.defineProperty(record, field, { get() { throw cause; } });
    assert.throws(() => resolveTransformPercentMatrix(record, 200, 100), (err) => err === cause);
  }

  const pairCause = new Error('coefficient element valueOf boom');
  const badPairRecord = {
    matrix: [1, 0, 0, 1, 0, 0],
    pctW: [{ valueOf() { throw pairCause; } }, 0],
  };
  assert.throws(() => resolveTransformPercentMatrix(badPairRecord, 200, 100), (err) => err === pairCause);

  const elemCause = new Error('matrix entry Number() coercion boom');
  const badMatrixRecord = {
    matrix: [1, 0, { valueOf() { throw elemCause; } }, 1, 0, 0],
  };
  assert.throws(() => resolveTransformPercentMatrix(badMatrixRecord, 200, 100), (err) => err === elemCause);

  const proxyCause = new Error('record proxy get trap boom');
  const proxyRecord = new Proxy({ matrix: [1, 0, 0, 1, 0, 0] }, {
    get(target, prop, receiver) {
      if (prop === 'pctW') throw proxyCause;
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.throws(() => resolveTransformPercentMatrix(proxyRecord, 200, 100), (err) => err === proxyCause);
});

function makeFaultBinding(hooks) {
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
    air_style_value_resolve_length: () => 0,
    air_style_value_result_ptr: () => 2048,
    air_style_value_result_count: () => 1,
    air_style_value_result_stride: () => 16,
    air_style_value_text_ptr: () => 0,
    air_style_value_text_len: () => 0,
    air_style_value_error_code: () => 0,
    ...hooks,
  };
  const buf = new DataView(memory.buffer);
  buf.setUint32(2048, 0, true);
  buf.setFloat32(2052, 12, true);
  buf.setUint32(2056, 0xffffffff, true);
  buf.setUint32(2060, 0, true);
  return { exportsObj, memory, buf };
}

test('M1171 transform-percent length helpers keep pure grammar null and propagate adapter/wasm faults', () => {
  const {
    parseLengthMemo,
    parseTransformLength,
    parseTransformTranslateParts,
  } = transformPercent;
  const initialProvider = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider(null);
    assert.throws(
      () => parseLengthMemo('13px'),
      (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
      'unbound adapter fails closed rather than falling back',
    );

    const wasmTrap = new Error('wasm parseLength trap');
    const trappedParse = makeFaultBinding({
      air_style_value_parse_length: (ptr, len) => {
        const text = Buffer.from(trappedParse.memory.buffer, ptr, len).toString('utf8');
        if (text.includes('trap-parse')) throw wasmTrap;
        return 0;
      },
    });
    setValueCoreAdapterProvider({ exports: trappedParse.exportsObj, memory: trappedParse.memory });
    assert.throws(
      () => parseLengthMemo('trap-parse-1171'),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE
        && err.cause === wasmTrap,
      'parseLength wasm trap surfaces as typed KERNEL_FAILURE with cause, never null',
    );

    const resolveTrap = new Error('wasm resolve_length trap');
    const trappedResolve = makeFaultBinding({
      air_style_value_resolve_length: () => { throw resolveTrap; },
    });
    setValueCoreAdapterProvider({ exports: trappedResolve.exportsObj, memory: trappedResolve.memory });
    assert.throws(
      () => parseTransformLength('8px', 16, 16, { width: 800, height: 600 }, 500),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE
        && err.cause === resolveTrap,
    );

    const partsTrap = makeFaultBinding({
      air_style_value_resolve_length: () => { throw resolveTrap; },
    });
    setValueCoreAdapterProvider({ exports: partsTrap.exportsObj, memory: partsTrap.memory });
    assert.throws(
      () => parseTransformTranslateParts('calc(50% - 10px)', 16, 16, { width: 800, height: 600 }),
      (err) => err instanceof ValueCoreAdapterError
        && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE
        && err.cause === resolveTrap,
    );

    const wasmModule = new WebAssembly.Module(new Uint8Array(readFileSync(WASM_PATH)));
    const wasmInstance = new WebAssembly.Instance(wasmModule, {});
    const realAdapter = createValueCoreAdapter({
      exports: wasmInstance.exports,
      memory: wasmInstance.exports.memory,
    });
    setValueCoreAdapterProvider(() => realAdapter);
    assert.equal(parseLengthMemo('10'), null);
    assert.equal(parseTransformLength('10', 16, 16, { width: 800, height: 600 }, 500), null);
    assert.equal(parseTransformLength('auto', 16, 16, { width: 800, height: 600 }, 500), null);
    assert.equal(parseTransformLength('not-a-length-1171', 16, 16, { width: 800, height: 600 }, 500), null);
    assert.equal(parseTransformLength('12px', 16, 16, { width: 800, height: 600 }, 500), 12);
    assert.equal(parseTransformTranslateParts('min(10%, 5px)', 16, 16, { width: 800, height: 600 }), null);
    assert.deepEqual(parseTransformTranslateParts('calc(50% - 13px)', 16, 16, { width: 800, height: 600 }), { abs: -13, pct: 50 });
  } finally {
    setValueCoreAdapterProvider(initialProvider);
  }
});

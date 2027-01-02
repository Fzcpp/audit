/**
 * M1204 SRCFIX_CLIP_KW ADR-037 fail-closed verification:
 *   1. Fixed literal BASE_SHA export/arity parity and function-body sha256 pins
 *      with 1-character mutation negatives (and source-slice reintroduction of
 *      the `keywordCodes` ReferenceError caught by the pin).
 *   2. `offset` clip values (`{ type: 'offset', keyword, offset }`) encode with
 *      the exact original ABI keyword codes (left=1, right=2, top=3, bottom=4,
 *      center=5) and resolve through value-core `resolveClipPath` and assembly
 *      `resolveClipPathString` / `resolveClipPathForBox` without ReferenceError.
 *   3. Frozen / non-extensible caller `ctx` objects passed to assembly clip-path
 *      resolution succeed and are never mutated (`refBoxUsed` not added).
 *   4. Genuine kernel/decode failures still throw typed `ValueCoreAdapterError`
 *      / `ClipPathError` / `ClipPathKernelError` preserving `cause` (zero silent
 *      fallback).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

import * as currentValueMod from '../../src/air-style/value-core-adapter.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  clearClipPathKernel,
  configureClipPathKernel,
  resolveClipPathForBox,
  resolveClipPathString,
} from '../../src/air-assembly/clip-path.mjs';

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';
const VALUE_REL = 'src/air-style/value-core-adapter.mjs';
const CLIP_REL = 'src/air-assembly/clip-path.mjs';
const WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const WASM_BYTES = readFileSync(WASM_URL);
const REAL_EXPORTS = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {}).exports;

const ENCODE_CLIP_VALUE_SHA = 'b251e8cd3b996c509a13ef23c0ccd64511e69addc2eeee76216008db0dd82845';
const RESOLVE_FOR_BOX_SHA = '7229ae9a98ceb15b3771b2330e0c389be281f2bae7ecacd49cd31778ec8b2570';

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function extractFunction(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `function signature present: ${signature}`);
  const open = source.indexOf(') {', start) + 2;
  assert.ok(open >= 2, `opening brace found for ${signature}`);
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

function wrapExports(overrides) {
  const out = {};
  for (const key of Reflect.ownKeys(REAL_EXPORTS)) {
    out[key] = REAL_EXPORTS[key];
  }
  return Object.assign(out, overrides);
}

test('M1204 BASE_SHA export/arity parity, function sha pins and source-mutation negative', async () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.equal(execFileSync('git', ['rev-parse', BASE_SHA], { encoding: 'utf8' }).trim(), BASE_SHA);
  const baseValueSrc = execFileSync('git', ['show', `${BASE_SHA}:${VALUE_REL}`], { encoding: 'utf8' });
  const baseClipSrc = execFileSync('git', ['show', `${BASE_SHA}:${CLIP_REL}`], { encoding: 'utf8' });
  assert.ok(baseValueSrc.includes('const code = keywordCodes[value.keyword];'), 'baseline carried the keywordCodes bug');
  assert.ok(baseClipSrc.includes('context.refBoxUsed = refBox'), 'baseline mutated caller ctx');

  const curValueSrc = readFileSync(new URL(`../../${VALUE_REL}`, import.meta.url), 'utf8');
  const curClipSrc = readFileSync(new URL(`../../${CLIP_REL}`, import.meta.url), 'utf8');
  assert.ok(!curValueSrc.includes('\r') && !curClipSrc.includes('\r'), 'pure LF sources');

  const baseValueMod = await import(`data:text/javascript;base64,${Buffer.from(baseValueSrc, 'utf8').toString('base64')}`);
  assert.deepEqual(Object.keys(currentValueMod).sort(), Object.keys(baseValueMod).sort(), 'value-core exports unchanged');
  for (const key of Object.keys(baseValueMod)) {
    if (typeof baseValueMod[key] === 'function') {
      assert.equal(currentValueMod[key].length, baseValueMod[key].length, `${key}.length unchanged`);
    }
  }

  const encodeFn = extractFunction(curValueSrc, 'function encodeClipValueRecord(');
  assert.ok(!encodeFn.includes('keywordCodes['), 'undefined keywordCodes identifier is gone');
  assert.ok(encodeFn.includes('CLIP_POSITION_KEYWORD_CODES[value.keyword]'), 'offset uses CLIP_POSITION_KEYWORD_CODES');
  assert.ok(!encodeFn.includes('try') && !encodeFn.includes('catch'), 'no try/catch fallback in encodeClipValueRecord');
  assert.equal(sha256Hex(encodeFn), ENCODE_CLIP_VALUE_SHA, 'encodeClipValueRecord sha256 pin');

  const mutatedCodeRef = encodeFn.replace('CLIP_POSITION_KEYWORD_CODES[value.keyword]', 'keywordCodes[value.keyword]');
  assert.notEqual(sha256Hex(mutatedCodeRef), ENCODE_CLIP_VALUE_SHA, '1-line keywordCodes reintroduction changes pin');
  const mutatedOneChar = encodeFn.replace("'clip-value-kind'", "'clip-value-knd'");
  assert.notEqual(sha256Hex(mutatedOneChar), ENCODE_CLIP_VALUE_SHA, '1-char mutation changes sha256 pin');

  const resolveForBoxFn = extractFunction(curClipSrc, 'export function resolveClipPathForBox(');
  assert.equal(sha256Hex(resolveForBoxFn), RESOLVE_FOR_BOX_SHA, 'resolveClipPathForBox sha256 pin');
  assert.notEqual(
    sha256Hex(resolveForBoxFn.replace('Object.isExtensible(callerContext)', 'true')),
    RESOLVE_FOR_BOX_SHA,
    'mutating frozen-context guard changes sha256 pin',
  );
});

test('M1204 keyword and offset clip values resolve with exact ABI keyword codes (no ReferenceError)', () => {
  const adapter = createValueCoreAdapter({ exports: REAL_EXPORTS, memory: REAL_EXPORTS.memory });
  const box = { width: 200, height: 100 };

  const expectedOffsetX = { left: 20, right: 180 };
  for (const [keyword, centerX] of Object.entries(expectedOffsetX)) {
    const parsed = adapter.parseClipPath(`circle(10px at ${keyword} 20px top 30px)`);
    assert.deepEqual(parsed.position.x, {
      type: 'offset', keyword, offset: { type: 'length', value: 20, unit: 'px' },
    });
    assert.deepEqual(adapter.resolveClipPath(parsed, box), { type: 'circle', radius: 10, centerX, centerY: 30 });
  }

  const syntheticOffset = {
    type: 'ellipse',
    radiusX: { type: 'keyword', value: 'closest-side' },
    radiusY: { type: 'keyword', value: 'farthest-side' },
    position: {
      x: { type: 'offset', keyword: 'left', offset: { type: 'length', value: 10, unit: 'px' } },
      y: { type: 'offset', keyword: 'bottom', offset: { type: 'length', value: 5, unit: 'px' } },
    },
  };
  assert.deepEqual(adapter.resolveClipPath(syntheticOffset, box), {
    type: 'ellipse', radiusX: 10, radiusY: 95, centerX: 10, centerY: 95,
  });

  const savedProvider = getValueCoreAdapterProvider();
  clearClipPathKernel();
  try {
    setValueCoreAdapterProvider(() => adapter);
    const viaString = resolveClipPathString('circle(10px at left 20px top 30px)', { x: 0, y: 0, w: 200, h: 100 });
    assert.ok(viaString && viaString.type === 'circle');
    assert.equal(viaString.radius, 10);
    assert.equal(viaString.center.x, 20);
    assert.equal(viaString.center.y, 30);

    assert.throws(
      () => adapter.resolveClipPath({
        ...syntheticOffset,
        position: { ...syntheticOffset.position, x: { type: 'offset', keyword: 'bogus', offset: { type: 'length', value: 1, unit: 'px' } } },
      }, box),
      (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
    );
  } finally {
    setValueCoreAdapterProvider(savedProvider);
    clearClipPathKernel();
  }
});

test('M1204 frozen and non-extensible caller ctx resolve without mutation or ClipPathError', () => {
  const box = { x: 10, y: 20, w: 200, h: 100 };
  const savedProvider = getValueCoreAdapterProvider();
  clearClipPathKernel();
  try {
    setValueCoreAdapterProvider(() => createValueCoreAdapter({ exports: REAL_EXPORTS, memory: REAL_EXPORTS.memory }));
    const frozen = Object.freeze({ fontSize: 12, rootFontSize: 16, viewport: Object.freeze({ width: 300, height: 200 }) });
    assert.equal(Object.prototype.hasOwnProperty.call(frozen, 'refBoxUsed'), false);
    const resolved = resolveClipPathString('circle(20px at 50% 50%)', box, frozen);
    assert.ok(resolved && resolved.type === 'circle');
    assert.equal(resolved.radius, 20);
    assert.equal(resolved.center.x, 110);
    assert.equal(resolved.center.y, 70);
    assert.equal(Object.isFrozen(frozen), true);
    assert.equal(Object.prototype.hasOwnProperty.call(frozen, 'refBoxUsed'), false, 'no refBoxUsed added to frozen ctx');

    const nonExtensible = Object.preventExtensions({ fontSize: 14 });
    const direct = resolveClipPathForBox({ type: 'circle', radius: { type: 'length', value: 15, unit: 'px' }, position: { x: { type: 'keyword', value: 'left' }, y: { type: 'keyword', value: 'top' } } }, box, nonExtensible);
    assert.ok(direct && direct.radius === 15);
    assert.equal(Object.prototype.hasOwnProperty.call(nonExtensible, 'refBoxUsed'), false);

    configureClipPathKernel({
      kernelFirst: true,
      resolveClipPath() {
        return { type: 'circle', center: { x: 50, y: 60 }, radius: 10 };
      },
    });
    const kernelFrozen = Object.freeze({ fontSize: 12 });
    const viaKernel = resolveClipPathForBox({ type: 'circle' }, box, kernelFrozen);
    assert.ok(viaKernel && viaKernel.radius === 10);
    assert.equal(Object.isFrozen(kernelFrozen), true);
    assert.equal(Object.prototype.hasOwnProperty.call(kernelFrozen, 'refBoxUsed'), false);
  } finally {
    setValueCoreAdapterProvider(savedProvider);
    clearClipPathKernel();
  }
});

test('M1204 genuine kernel/decode faults throw typed errors with cause and zero silent fallback', () => {
  const box = { width: 200, height: 100 };
  const parsed = {
    type: 'circle',
    radius: { type: 'length', value: 10, unit: 'px' },
    position: {
      x: { type: 'offset', keyword: 'left', offset: { type: 'length', value: 20, unit: 'px' } },
      y: { type: 'keyword', value: 'top' },
    },
  };

  const trapBoom = new Error('resolve_clip_path wasm trap');
  const trapping = createValueCoreAdapter({
    exports: wrapExports({ air_style_value_resolve_clip_path: () => { throw trapBoom; } }),
    memory: REAL_EXPORTS.memory,
  });
  assert.throws(
    () => trapping.resolveClipPath(parsed, box),
    (err) => err instanceof ValueCoreAdapterError
      && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE
      && err.cause === trapBoom,
  );

  const badStatus = createValueCoreAdapter({
    exports: wrapExports({ air_style_value_resolve_clip_path: () => 9 }),
    memory: REAL_EXPORTS.memory,
  });
  assert.throws(
    () => badStatus.resolveClipPath(parsed, box),
    (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
  );

  const badStride = createValueCoreAdapter({
    exports: wrapExports({ air_style_value_result_stride: () => 99 }),
    memory: REAL_EXPORTS.memory,
  });
  assert.throws(
    () => badStride.resolveClipPath(parsed, box),
    (err) => err instanceof ValueCoreAdapterError && err.code === VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
  );

  clearClipPathKernel();
  const getterBoom = new Error('fontSize getter boom');
  const hostileCtx = { fontSize: 12 };
  Object.defineProperty(hostileCtx, 'fontSize', { get() { throw getterBoom; } });
  assert.throws(
    () => resolveClipPathForBox({ type: 'circle' }, { x: 0, y: 0, w: 100, h: 100 }, hostileCtx),
    (err) => err.name === 'ClipPathError' && err.code === 'CLIP_PATH_ERROR'
      && err.reason === 'resolve-failed' && err.cause === getterBoom,
  );

  const adapterThrow = new Error('custom adapter cannot encode this record');
  configureClipPathKernel({
    resolveClipPath() { throw adapterThrow; },
  });
  try {
    assert.throws(
      () => resolveClipPathForBox({ type: 'circle' }, { x: 0, y: 0, w: 100, h: 100 }, {}),
      (err) => err.name === 'ClipPathKernelError' && err.code === 'CLIP_PATH_KERNEL_ERROR'
        && err.cause === adapterThrow,
    );
  } finally {
    clearClipPathKernel();
  }
});

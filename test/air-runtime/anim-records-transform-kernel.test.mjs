import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  VALUE_CORE_ADAPTER_ERROR,
  VALUE_CORE_FUNCTION_EXPORTS,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { parseCssTransformList } from '../../src/air-contracts/transform-parse.mjs';
import * as animRecords from '../../src/air-runtime/render-plan-anim-records.mjs';
import { sampleAnimatedStyle } from '../../src/air-runtime/render-plan-anim-records.mjs';
import { normalizeMatrix } from '../../src/air-runtime/render-plan-base.mjs';

// Resolver-free transform parse reference: the canonical pure-JS transform
// leaf (CSS-spec skewY = tan(a)) is normalized into the resolver
// `parseTransform` shape (bare 6-matrix, or { matrix, pctW, pctH } with a
// percent translate).
function leafParseTransform(raw, ctx) {
  const leaf = parseCssTransformList(raw, {
    viewport: ctx.viewport,
    fontSize: ctx.parentFontSize,
    rootFontSize: ctx.rootFontSize,
  });
  if (leaf === null) return null;
  if (!leaf.hasPercent) return leaf.matrix.slice();
  return { matrix: leaf.matrix.slice(), pctW: leaf.pctW.slice(), pctH: leaf.pctH.slice() };
}

const MODULE_URL = new URL('../../src/air-runtime/render-plan-anim-records.mjs', import.meta.url);
const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const wasmBytes = new Uint8Array(readFileSync(WASM_PATH));
const wasmModule = new WebAssembly.Module(wasmBytes);

const TRANSFORM_EXPORT = 'air_style_value_parse_transform';
assert.ok(VALUE_CORE_FUNCTION_EXPORTS.includes(TRANSFORM_EXPORT));

const spyInstance = new WebAssembly.Instance(wasmModule, {});
const oracleInstance = new WebAssembly.Instance(wasmModule, {});
const faultInstance = new WebAssembly.Instance(wasmModule, {});

// Plain wrapper object (a raw Proxy over the wasm exports table is rejected by
// JS Proxy invariants: wasm export properties are non-configurable data props).
// `air_style_value_error_code` mirrors the status returned by every
// status-returning value export, so faulting one endpoint never poisons the
// animation shorthand parse that runs on the same bound adapter.
const VALUE_ERROR_SLOT_ACCESSORS = new Set([
  'air_style_value_abi_version',
  'air_style_value_error_code',
  'air_style_value_result_count',
  'air_style_value_result_ptr',
  'air_style_value_result_stride',
  'air_style_value_text_len',
  'air_style_value_text_ptr',
]);
function mirrorsErrorSlot(key) {
  return key.startsWith('air_style_value_') && !VALUE_ERROR_SLOT_ACCESSORS.has(key);
}
function wrapExports(instanceExports, overrides = {}) {
  let lastErrorCode = 0;
  const out = { memory: instanceExports.memory };
  for (const key of Object.keys(instanceExports)) {
    if (key === 'memory' || key === 'air_style_value_error_code') continue;
    const raw = instanceExports[key];
    out[key] = typeof raw === 'function'
      ? (...args) => {
        const status = raw(...args);
        if (mirrorsErrorSlot(key)) lastErrorCode = status >>> 0;
        return status;
      }
      : raw;
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (key === 'air_style_value_error_code') continue;
    out[key] = (...args) => {
      const status = value(...args);
      if (mirrorsErrorSlot(key)) lastErrorCode = status >>> 0;
      return status;
    };
  }
  out.air_style_value_error_code = () => lastErrorCode;
  return out;
}

const kernelCalls = { transform: 0 };
const spiedExports = wrapExports(spyInstance.exports, {
  [TRANSFORM_EXPORT]: (...args) => {
    kernelCalls.transform += 1;
    return spyInstance.exports[TRANSFORM_EXPORT](...args);
  },
});

const countingAdapter = createValueCoreAdapter({
  exports: spiedExports,
  memory: spyInstance.exports.memory,
});
const realAdapter = createValueCoreAdapter({
  exports: oracleInstance.exports,
  memory: oracleInstance.exports.memory,
});

const INITIAL_PROVIDER = getValueCoreAdapterProvider();

test.afterEach(() => {
  setValueCoreAdapterProvider(INITIAL_PROVIDER);
});

function withProvider(provider, fn) {
  const previous = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(provider);
  try {
    return fn();
  } finally {
    setValueCoreAdapterProvider(previous);
  }
}

const SAMPLE_VIEWPORT = { width: 800, height: 600 };
const SAMPLE_ROOT_FONT_SIZE = 10;
const SAMPLE_PARENT_FONT_SIZE = 20;
const ADAPTER_CTX = {
  parentFontSize: SAMPLE_PARENT_FONT_SIZE,
  rootFontSize: SAMPLE_ROOT_FONT_SIZE,
  viewport: SAMPLE_VIEWPORT,
};
const ORACLE_CTX = {
  parentFontSize: SAMPLE_PARENT_FONT_SIZE,
  rootFontSize: SAMPLE_ROOT_FONT_SIZE,
  viewport: SAMPLE_VIEWPORT,
};
const IDENTITY = [1, 0, 0, 1, 0, 0];

const BASE_EXPORT_KEYS = [
  'animationRecordIsRunning',
  'applyTransitionStyleOverrides',
  'captureTransitionComputed',
  'createTransitionRegistry',
  'createTransitionRegistryOracle',
  'defaultAnimKernelAdapter',
  'getAnimKernelAdapter',
  'hasRunningAnimationRecord',
  'keyframesLookupOf',
  'normalizeAnimKernelSourceValue',
  'resolveAnimationRecordsForStyle',
  'resolveTransitionRecordsForStyle',
  'sampleAnimatedStyle',
  'setAnimKernelAdapter',
];

function propertyFrames(prop, valueA, valueB = valueA) {
  return new Map([['k', [
    { offset: 0, declarations: { [prop]: valueA } },
    { offset: 1, declarations: { [prop]: valueB } },
  ]]]);
}

function sampleTransform(valueA, valueB = valueA, timeMs = 500, extraStyle = {}) {
  return sampleAnimatedStyle({
    style: { animation: 'k 1s linear', fontSize: SAMPLE_PARENT_FONT_SIZE, ...extraStyle },
    keyframesOf: propertyFrames('transform', valueA, valueB),
    timeMs,
    viewport: SAMPLE_VIEWPORT,
    rootFontSize: SAMPLE_ROOT_FONT_SIZE,
  });
}

function assertClose(actual, expected, label, eps = 1e-5) {
  assert.equal(typeof actual, 'number', `${label}: expected number, got ${actual}`);
  assert.ok(Number.isFinite(actual), `${label}: expected finite number, got ${actual}`);
  assert.ok(
    Math.abs(actual - expected) <= eps * Math.max(1, Math.abs(expected)),
    `${label}: expected ~${expected}, got ${actual}`,
  );
}

function assertMatrixClose(actual, expected, label, eps = 1e-5) {
  assert.ok(Array.isArray(actual) && actual.length === 6, `${label}: expected 6-element matrix, got ${JSON.stringify(actual)}`);
  for (let i = 0; i < 6; i += 1) assertClose(actual[i], expected[i], `${label}[${i}]`, eps);
}

function mixMatrices(a, b, f) {
  return a.map((v, i) => v + (b[i] - v) * f);
}

function assertTypedError(fn, code) {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof ValueCoreAdapterError, `expected ValueCoreAdapterError, got ${caught}`);
  assert.equal(caught.name, 'ValueCoreAdapterError');
  if (code !== undefined) assert.equal(caught.code, code);
  return caught;
}

function isIdentityKeywordOrEmpty(raw) {
  const text = raw.trim();
  return text === '' || text.toLowerCase() === 'none';
}

test('M584 kernel-only source: zero resolver.mjs / parseCssTransform references and identical named exports', () => {
  const source = readFileSync(fileURLToPath(MODULE_URL), 'utf8');
  assert.equal(source.includes('resolver.mjs'), false, 'render-plan-anim-records.mjs must not reference resolver.mjs');
  assert.equal(source.includes('parseCssTransform'), false, 'render-plan-anim-records.mjs must not reference parseCssTransform');
  assert.deepEqual(Object.keys(animRecords).sort(), [...BASE_EXPORT_KEYS].sort());
});

test('M584 kernel spy: sampleAnimatedStyle interpolates transform endpoints via air_style_value_parse_transform', () => {
  kernelCalls.transform = 0;
  const out = withProvider(countingAdapter, () =>
    sampleTransform('translate(10px, 20px) rotate(45deg)', 'scale(2)', 500));

  const adapterA = normalizeMatrix(realAdapter.parseTransform('translate(10px, 20px) rotate(45deg)', ADAPTER_CTX));
  const adapterB = normalizeMatrix(realAdapter.parseTransform('scale(2)', ADAPTER_CTX));
  const leafA = normalizeMatrix(leafParseTransform('translate(10px, 20px) rotate(45deg)', ORACLE_CTX));
  const leafB = normalizeMatrix(leafParseTransform('scale(2)', ORACLE_CTX));

  assert.ok(kernelCalls.transform > 0, `expected transform kernel calls > 0, got ${kernelCalls.transform}`);
  assertMatrixClose(out.transform, mixMatrices(adapterA, adapterB, 0.5), 'midpoint vs adapter');
  assertMatrixClose(out.transform, mixMatrices(leafA, leafB, 0.5), 'midpoint vs transform leaf');

  kernelCalls.transform = 0;
  const atStart = withProvider(countingAdapter, () =>
    sampleTransform('translate(10px, 20px) rotate(45deg)', 'scale(2)', 0));
  assertMatrixClose(atStart.transform, leafA, 'start endpoint vs transform leaf');
  assert.ok(kernelCalls.transform > 0, 'start endpoint reaches transform kernel');

  kernelCalls.transform = 0;
  const nearEnd = withProvider(countingAdapter, () =>
    sampleTransform('scale(2)', 'scale(2)', 999));
  assertMatrixClose(nearEnd.transform, leafB, 'constant scale(2) sample vs transform leaf');
  assert.ok(kernelCalls.transform > 0, 'late active sample reaches transform kernel');
});

// CSS Transforms Level 1 skewY(a) = matrix(1, tan(a), 0, 1, 0, 0), pinned as a
// handwritten spec literal so the parity loop never depends on a JS oracle for
// the one function the legacy resolver got wrong.
const CSS_SPEC_TRANSFORM_EXPECTATIONS = new Map([
  ['skewY(-10deg)', [1, Math.tan(-10 * Math.PI / 180), 0, 1, 0, 0]],
]);

test('M584 parity: >=50 transform strings match adapter.parseTransform and transform leaf (CSS-spec skewY) through sampleAnimatedStyle', () => {
  const transformCases = [
    'matrix(1, 0, 0, 1, 10, 20)', 'matrix(1, 2, 3, 4, 5, 6)', 'matrix(-1, 0, 0, -1, -10, -20)',
    'matrix(0.5, 0.5, -0.5, 0.5, 0, 0)',
    'matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,10,20,0,1)', 'matrix3d(1,0,0,0,0,1,0,0,0,0,2,0,10,20,0,1)',
    'translate(10px, 20px)', 'translate(10px)', 'translateX(15px)', 'translateY(25px)',
    'translateX(-5.5px)', 'translateY(.05em)', 'translate(0)', 'translate(-10.5px, +3.25px)',
    'TRANSLATE(10PX, 20PX)', 'translate(50%)', 'translate(10%, 20%)', 'translate(10%, 20px)',
    'scale(2) translateX(50%)', 'translateZ(10px)', 'translate3d(10px, 20px, 30px)', 'translate3d(10%, 5%, 2px)',
    'scale(2)', 'scale(2, 3)', 'scaleX(1.5)', 'scaleY(0.5)', 'scale(-1)', 'scale(0)', 'scale(0.25, -4)',
    'scaleZ(2)', 'scale3d(2, 3, 4)',
    'rotate(45deg)', 'rotate(0.5turn)', 'rotate(1rad)', 'rotate(-0.25turn)', 'rotate(180deg)',
    'rotate(-90deg)', 'rotate(0deg)', 'rotate(1.5707963267948966rad)', 'rotate(3.141592653589793rad)',
    'rotateZ(30deg)', 'rotateX(0deg)', 'rotateX(45deg)', 'rotateY(0deg)', 'rotateY(30deg)',
    'rotate3d(0, 0, 1, 45deg)', 'rotate3d(1, 0, 0, 45deg)',
    'skew(10deg, 20deg)', 'skewX(15deg)', 'skewY(-10deg)', 'skew(0.1turn)', 'skew(0.1turn, 5deg)',
    'perspective(500px)', 'perspective(500px) rotateY(10deg)',
    'translate(2em)', 'translate(2rem)', 'translate(1vw, 2vh)', 'translate(1.5rem, 2.5em)',
    'translate(calc(10px + 1em), 2rem)', 'scale(calc(1 + 0.5))', 'rotate(calc(45))', 'rotate(calc(45deg))',
    'translate(5vw) translate(3vh)',
    'translate(10px, 20px) rotate(45deg)', 'rotate(30deg) translate(10px)',
    'matrix(1, 0, 0, 1, 10, 20) translate(5px)', 'scale(2) rotate(45deg) translate(3px, 4px) skewX(10deg)',
    'translate(10px, 20%) rotate(10deg)', 'translate(10px, 20%) scale(2)', 'rotate(0.125turn) scale(1.25)',
    'Rotate(45DEG)',
    'none', 'NONE', ' none ', '', '   ',
    'invalid', 'translate()', 'translate(10px,', 'translate(abc)', 'translate(10px, 20px, 30px)',
    'rotate(10px)', 'rotate()', 'scale(1, 2, 3)', 'matrix(1,2,3)', 'matrix(1,2,3,4,5,6,7)',
    'foo(1px)', '10px', 'rotate(10deg) garbage', 'translate(10px))', 'translate((10px)',
  ];
  assert.ok(transformCases.length >= 50, `expected >= 50 transform strings, got ${transformCases.length}`);

  for (const raw of transformCases) {
    const specMatrix = CSS_SPEC_TRANSFORM_EXPECTATIONS.get(raw) || null;
    const leafParsed = specMatrix ? null : leafParseTransform(raw, ORACLE_CTX);
    const expectedMatrix = isIdentityKeywordOrEmpty(raw)
      ? IDENTITY
      : (specMatrix || normalizeMatrix(leafParsed));

    if (!isIdentityKeywordOrEmpty(raw)) {
      const adapterParsed = realAdapter.parseTransform(raw, ADAPTER_CTX);
      const adapterMatrix = normalizeMatrix(adapterParsed);
      if (specMatrix) {
        // skewY is pinned to the handwritten CSS Transforms Level 1 spec
        // literal (matrix(1, tan(a), 0, 1, 0, 0)).
        assertMatrixClose(adapterMatrix, specMatrix, `adapter CSS-spec parity ${JSON.stringify(raw)}`);
        assert.equal(Array.isArray(adapterParsed) && Object.prototype.hasOwnProperty.call(adapterParsed, 'matrix'), false);
      } else if (leafParsed === null) {
        assert.equal(adapterMatrix, null, `adapter null parity for invalid ${JSON.stringify(raw)}`);
      } else {
        assertMatrixClose(adapterMatrix, normalizeMatrix(leafParsed), `adapter direct parity ${JSON.stringify(raw)}`);
        assert.equal(Array.isArray(adapterParsed) && Object.prototype.hasOwnProperty.call(adapterParsed, 'matrix'), false);
        const apW = adapterParsed.pctW || [0, 0];
        const apH = adapterParsed.pctH || [0, 0];
        const opW = leafParsed.pctW || [0, 0];
        const opH = leafParsed.pctH || [0, 0];
        for (let k = 0; k < 2; k += 1) {
          assertClose(apW[k], opW[k], `pctW[${k}] ${raw}`);
          assertClose(apH[k], opH[k], `pctH[${k}] ${raw}`);
        }
      }
    }

    kernelCalls.transform = 0;
    const out = withProvider(countingAdapter, () => sampleTransform(raw, raw, 0));
    if (expectedMatrix === null) {
      assert.equal(
        out === null || out.transform === undefined,
        true,
        `invalid transform ${JSON.stringify(raw)} must be omitted (never identity fallback)`,
      );
    } else {
      assert.ok(out && Array.isArray(out.transform), `valid transform ${JSON.stringify(raw)} must produce transform`);
      assertMatrixClose(out.transform, expectedMatrix, `sampled transform ${JSON.stringify(raw)}`);
    }

    if (isIdentityKeywordOrEmpty(raw)) {
      assert.equal(kernelCalls.transform, 0, `identity keyword/empty ${JSON.stringify(raw)} short-circuits without kernel parse`);
    } else {
      assert.ok(kernelCalls.transform > 0, `string ${JSON.stringify(raw)} must reach parse_transform kernel`);
    }
  }
});

test('M584 non-string / structured matrix inputs keep existing handling without transform kernel calls', () => {
  kernelCalls.transform = 0;
  withProvider(countingAdapter, () => {
    assert.deepEqual(sampleTransform([2, 0, 0, 2, 5, 6], [2, 0, 0, 2, 5, 6], 0).transform, [2, 0, 0, 2, 5, 6]);
    assert.deepEqual(sampleTransform({ matrix: [1, 0, 0, 1, 3, 4] }, { matrix: [1, 0, 0, 1, 3, 4] }, 0).transform, [1, 0, 0, 1, 3, 4]);
    assert.deepEqual(sampleTransform({ a: 1, b: 0, c: 0, d: 1, tx: 7, ty: 8 }, { a: 1, b: 0, c: 0, d: 1, tx: 7, ty: 8 }, 0).transform, [1, 0, 0, 1, 7, 8]);
    assert.deepEqual(sampleTransform('none', 'none', 0).transform, IDENTITY);
  });
  assert.equal(
    kernelCalls.transform,
    0,
    'structured matrix and identity keyword endpoints never reach the transform kernel',
  );
});

test('M584 unbound fail-closed: string transform paths throw ValueCoreAdapterError with 0 kernel calls', () => {
  kernelCalls.transform = 0;
  // The animation shorthand parse is kernel-only too, so an unbound provider
  // fails closed there first (typed unbound reason, no JS fallback).
  const unbound = assertTypedError(
    () => withProvider(null, () => sampleTransform('translate(10px, 20px) rotate(45deg)', 'scale(2)', 500)),
    VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
  );
  assert.equal(unbound.details.operation, 'parseAnimationShorthand', 'unbound fails at the shorthand parse');
  assert.equal(unbound.reason, 'value-core-adapter-unbound', 'unbound reason');
  withProvider(null, () => {
    assertTypedError(
      () => sampleTransform('translate(10px, 20px) rotate(45deg)', 'scale(2)', 500),
      VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    );
    assertTypedError(() => sampleTransform('translate(10px, 20px)', 'translate(30px, 40px)', 0), VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS);
    assertTypedError(() => sampleTransform('scale(2)', 'scale(2)', 999), VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS);
    assertTypedError(() => sampleTransform('matrix(1,0,0,1,5,6)', 'matrix(1,0,0,1,5,6)', 0), VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS);
    assertTypedError(() => sampleTransform('perspective(500px)', 'none', 0), VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS);
  });
  withProvider(() => null, () => {
    assertTypedError(() => sampleTransform('rotate(45deg)', 'scale(2)', 500), VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS);
  });
  withProvider({ exports: { memory: oracleInstance.exports.memory }, memory: oracleInstance.exports.memory }, () => {
    assertTypedError(() => sampleTransform('translate(10px)', 'scale(2)', 500));
  });
  assert.equal(kernelCalls.transform, 0, 'unbound transform must never call kernel or JS transform fallback');
});

test('M584 fault injection: status 11 + error_code 11 on transform parse export throws ValueCoreAdapterError out of entry', () => {
  let faultCalls = 0;
  // Only the transform endpoint faults: the animation shorthand parse on the same
  // bound adapter must still succeed through the real kernel, so the error-code
  // export mirrors the status of the most recent parse rather than a constant 11.
  const oobTransformAdapter = createValueCoreAdapter({
    exports: wrapExports(faultInstance.exports, {
      [TRANSFORM_EXPORT]: () => {
        faultCalls += 1;
        return 11;
      },
    }),
    memory: faultInstance.exports.memory,
  });

  for (const timeMs of [0, 500, 999]) {
    const before = faultCalls;
    const caught = assertTypedError(
      () => withProvider(oobTransformAdapter, () =>
        sampleTransform('translate(10px, 20px) rotate(45deg)', 'scale(2)', timeMs)),
      VALUE_CORE_ADAPTER_ERROR.OOB,
    );
    assert.equal(caught.status, 11);
    assert.equal(caught.details.operation, 'parseTransform');
    assert.ok(faultCalls > before, `fault export invoked at timeMs=${timeMs}`);
  }

  const throwTransformAdapter = createValueCoreAdapter({
    exports: wrapExports(faultInstance.exports, {
      [TRANSFORM_EXPORT]: () => {
        throw new Error('injected transform kernel trap');
      },
    }),
    memory: faultInstance.exports.memory,
  });
  assertTypedError(
    () => withProvider(throwTransformAdapter, () =>
      sampleTransform('translate(10px, 20px) rotate(45deg)', 'scale(2)', 500)),
    VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
  );

  const recovered = withProvider(realAdapter, () =>
    sampleTransform('translate(10px, 20px) rotate(45deg)', 'scale(2)', 500));
  const adapterA = normalizeMatrix(realAdapter.parseTransform('translate(10px, 20px) rotate(45deg)', ADAPTER_CTX));
  const adapterB = normalizeMatrix(realAdapter.parseTransform('scale(2)', ADAPTER_CTX));
  assertMatrixClose(recovered.transform, mixMatrices(adapterA, adapterB, 0.5), 'recovered midpoint');
  assert.equal(getValueCoreAdapterProvider(), INITIAL_PROVIDER);
});

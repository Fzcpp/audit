/**
 * KT03 kernel-only verification: style value kernel transform list / matrix
 * parsing on the committed unified core `crates/audit-core/dist-v5/audit_core.wasm`.
 *
 * Exercises the Rust kernel directly (through `air_style_value_parse_transform`
 * and the other value-parse exports) and cross-checks the public
 * `src/air-style/value-core-adapter.mjs` facade over the same committed wasm.
 * No JS parser oracle is imported: every expectation is a literal number
 * derived from CSS Transforms Level 1 / CSS Color 4 semantics with an f32
 * tolerance of 1e-4, and the adapter output is compared with the raw wasm
 * record words decoded from linear memory.
 *
 * Transform record layout (48 bytes, little-endian):
 *   words 0..5   f32 matrix [a, b, c, d, tx, ty]
 *   words 6..9   f32 percent-translate coefficients [pctWx, pctWy, pctHx, pctHy]
 *   word 10      u32 hasPercent (0 | 1)
 *   word 11      u32 reserved (must be 0)
 *
 * Kernel status codes (air_style_value_parse_* return value and
 * air_style_value_error_code slot): 0 ok, 1 empty input, 2 invalid value,
 * 3 invalid UTF-8, 4 bounded limit, 11 out-of-bounds span, 12 misaligned span.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  VALUE_CORE_ADAPTER_ERROR,
  VALUE_CORE_STRIDE,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  resolveValueCoreAdapter,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
);
const ADAPTER_SOURCE_PATH = fileURLToPath(
  new URL('../../src/air-style/value-core-adapter.mjs', import.meta.url),
);
const PINNED_WASM_SHA256 = 'f584076556eccbb12d5498cf69c4c8cb9d43c207049c0219374ecadb1cc01c4b';
const PINNED_EXPORT_COUNT = 291;
const TRANSFORM_STRIDE = 48;
const FILTER_STRIDE = 44;
const LENGTH_STRIDE = 16;
const COLOR_STRIDE = 16;
const NO_TEXT = 0xffffffff;
const F32_TOLERANCE = 1e-4;

const wasmBytes = new Uint8Array(readFileSync(WASM_PATH));
const wasmModule = new WebAssembly.Module(wasmBytes);

function freshExports() {
  return new WebAssembly.Instance(wasmModule, {}).exports;
}

const realExports = freshExports();
const adapter = createValueCoreAdapter({ exports: realExports, memory: realExports.memory });

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function close(actual, expected, label, eps = F32_TOLERANCE) {
  assert.equal(typeof actual, 'number', `${label}: expected number, got ${typeof actual}`);
  assert.ok(Number.isFinite(actual), `${label}: expected finite number, got ${actual}`);
  assert.ok(
    Math.abs(actual - expected) <= eps * Math.max(1, Math.abs(expected)),
    `${label}: expected ~${expected} (+/-${eps}), got ${actual}`,
  );
}

function assertMatrixClose(actual, expected, label) {
  assert.ok(actual && actual.length === 6, `${label}: expected 6-tuple, got ${JSON.stringify(actual)}`);
  for (let i = 0; i < 6; i += 1) close(actual[i], expected[i], `${label}[${i}]`);
}

function f32(value) {
  const buffer = new ArrayBuffer(4);
  new DataView(buffer).setFloat32(0, value, true);
  return new DataView(buffer).getFloat32(0, true);
}

function bitsOfF32(value) {
  const buffer = new ArrayBuffer(4);
  new DataView(buffer).setFloat32(0, value, true);
  return new DataView(buffer).getUint32(0, true);
}

/**
 * Stage UTF-8 text through the shared Style input scratch and invoke one
 * value-parse export. Views are created after `air_style_input_ensure` so a
 * memory.grow during staging cannot leave a detached buffer.
 */
function directCall(exports, exportName, text, extraArgs) {
  const bytes = encoder.encode(text);
  let ptr = 0;
  if (bytes.length > 0) {
    ptr = exports.air_style_input_ensure(bytes.length) >>> 0;
    assert.notEqual(ptr, 0, `air_style_input_ensure(${bytes.length}) returned 0`);
    new Uint8Array(exports.memory.buffer, ptr, bytes.length).set(bytes);
  }
  const status = exports[exportName](ptr, bytes.length, ...extraArgs) >>> 0;
  const errorCode = exports.air_style_value_error_code() >>> 0;
  const count = exports.air_style_value_result_count() >>> 0;
  const stride = exports.air_style_value_result_stride() >>> 0;
  const resultPtr = exports.air_style_value_result_ptr() >>> 0;
  const textPtr = exports.air_style_value_text_ptr() >>> 0;
  const textLen = exports.air_style_value_text_len() >>> 0;
  return { status, errorCode, count, stride, resultPtr, textPtr, textLen };
}

function decodeTransformRecord(exports, resultPtr) {
  const view = new DataView(exports.memory.buffer, resultPtr, TRANSFORM_STRIDE);
  const floats = [];
  for (let i = 0; i < 10; i += 1) floats.push(view.getFloat32(i * 4, true));
  return {
    matrix: floats.slice(0, 6),
    pctW: [floats[6], floats[7]],
    pctH: [floats[8], floats[9]],
    hasPercent: view.getUint32(40, true),
    reserved: view.getUint32(44, true),
  };
}

function directTransform(text, ctx = {}) {
  const parentFontSize = ctx.parentFontSize === undefined ? 16 : ctx.parentFontSize;
  const rootFontSize = ctx.rootFontSize === undefined ? 16 : ctx.rootFontSize;
  const viewportWidth = ctx.viewport ? ctx.viewport.width : 0;
  const viewportHeight = ctx.viewport ? ctx.viewport.height : 0;
  const envelope = directCall(realExports, 'air_style_value_parse_transform', text, [
    parentFontSize, rootFontSize, viewportWidth, viewportHeight,
  ]);
  const record = envelope.status === 0
    ? decodeTransformRecord(realExports, envelope.resultPtr)
    : null;
  return { ...envelope, record };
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

test('KT03 dist-v5 surface: 291 exports, 0 imports, pinned sha256, value ABI 1 and transform export present', () => {
  assert.equal(wasmBytes.length > 0, true, 'committed dist-v5 wasm must be non-empty');
  assert.deepEqual(
    Array.from(wasmBytes.slice(0, 8)),
    [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00],
    'wasm magic + version 1',
  );
  assert.deepEqual(WebAssembly.Module.imports(wasmModule), [], 'dist-v5 must have 0 imports');
  assert.equal(
    createHash('sha256').update(wasmBytes).digest('hex'),
    PINNED_WASM_SHA256,
    'dist-v5 bytes must match the pinned artifact hash',
  );

  const names = WebAssembly.Module.exports(wasmModule).map((entry) => entry.name);
  assert.equal(names.length, PINNED_EXPORT_COUNT, 'dist-v5 export count');
  assert.equal(Object.keys(realExports).length, PINNED_EXPORT_COUNT);
  assert.equal(
    names.filter((name) => name.startsWith('air_style_value_')).length,
    20,
    '11 base values-parse + 9 values-parse-ext exports',
  );
  for (const required of [
    'air_style_value_parse_transform',
    'air_style_value_parse_length',
    'air_style_value_parse_color',
    'air_style_value_parse_filter',
    'air_style_value_abi_version',
    'air_style_value_result_ptr',
    'air_style_value_result_count',
    'air_style_value_result_stride',
    'air_style_value_text_ptr',
    'air_style_value_text_len',
    'air_style_value_error_code',
    'air_style_input_ensure',
    'air_style_input_ptr',
  ]) {
    assert.equal(typeof realExports[required], 'function', `${required} must be exported`);
  }
  assert.equal(names.some((name) => name.startsWith('air_style_extras_')), false, 'unmerged M591 extras must not be referenced');
  assert.equal(realExports.air_style_value_abi_version() >>> 0, 1, 'values-parse ABI version');
  assert.equal(realExports.air_style_abi_version() >>> 0, 1, 'style kernel ABI version');
  assert.equal(realExports.air_core_abi_version() >>> 0, 5, 'unified core ABI version');
  assert.equal(realExports.air_core_capabilities() >>> 0, 0x7ffffffe, 'unified core capabilities');

  // WebAssembly export bindings are non-writable own properties, so fault
  // injection must copy them into a plain wrapper object.
  const descriptor = Object.getOwnPropertyDescriptor(realExports, 'air_style_value_parse_transform');
  assert.equal(descriptor.writable, false, 'wasm export must be non-writable');
  assert.equal(descriptor.configurable, false, 'wasm export must be non-configurable');

  assert.equal(adapter.name, 'value-core-adapter');
  assert.equal(adapter.abiVersion, 1);
  assert.equal(adapter.exports, realExports);
  assert.equal(adapter.memory, realExports.memory);
  assert.equal(Object.isFrozen(adapter), true);
});

test('KT03 direct wasm transform record: translate/scale chain matches literal f32 matrix and zero percent words', () => {
  const result = directTransform('translate(10px, 20px) scale(2)');
  assert.equal(result.status, 0, 'status must be OK');
  assert.equal(result.errorCode, 0, 'error slot must be clear');
  assert.equal(result.count, 1, 'exactly one transform record');
  assert.equal(result.stride, TRANSFORM_STRIDE, 'transform record stride is 48 bytes');
  assert.notEqual(result.resultPtr, 0);
  assert.equal(result.resultPtr % 4, 0, 'result pointer must be 4-byte aligned');
  assert.equal(result.textPtr, 0, 'transform parse emits no auxiliary text');
  assert.equal(result.textLen, 0);

  // M = T(10, 20) * S(2, 2) = [2, 0, 0, 2, 10, 20]
  assert.deepEqual(result.record.matrix.map(f32), [2, 0, 0, 2, 10, 20]);
  assert.deepEqual(result.record.pctW, [0, 0]);
  assert.deepEqual(result.record.pctH, [0, 0]);
  assert.equal(result.record.hasPercent, 0, 'hasPercent clear');
  assert.equal(result.record.reserved, 0, 'reserved word must be 0');

  // Raw bit patterns for the f32 identity/scale/translate words.
  const view = new DataView(realExports.memory.buffer, result.resultPtr, TRANSFORM_STRIDE);
  assert.equal(view.getUint32(0, true), bitsOfF32(2), 'word 0 = f32 2.0');
  assert.equal(view.getUint32(12, true), bitsOfF32(2), 'word 3 = f32 2.0');
  assert.equal(view.getUint32(16, true), bitsOfF32(10), 'word 4 = f32 10.0');
  assert.equal(view.getUint32(20, true), bitsOfF32(20), 'word 5 = f32 20.0');

  // Adapter facade over the same wasm must agree with the raw record.
  const adapted = adapter.parseTransform('translate(10px, 20px) scale(2)');
  assert.equal(Array.isArray(adapted), true, 'no-percent result is a plain 6-number array');
  assert.equal(Object.keys(adapted).length, 6, 'pctW/pctH ride non-enumerably');
  assertMatrixClose(adapted, [2, 0, 0, 2, 10, 20], 'adapter translate+scale');
  assert.deepEqual(adapted.pctW, [0, 0]);
  assert.deepEqual(adapted.pctH, [0, 0]);
});

test('KT03 composition order: leftmost function is outermost across translate/rotate/scale/skew', () => {
  // translate(10, 20) then rotate(45deg) then scale(2):
  // R(45) * S(2) = [sqrt2, sqrt2, -sqrt2, sqrt2, 0, 0]; translation untouched.
  const rotatedScaled = directTransform('translate(10px, 20px) rotate(45deg) scale(2)');
  assert.equal(rotatedScaled.status, 0);
  const sqrt2 = Math.SQRT2;
  assertMatrixClose(rotatedScaled.record.matrix, [sqrt2, sqrt2, -sqrt2, sqrt2, 10, 20], 'rotate45*scale2');
  assert.equal(rotatedScaled.record.hasPercent, 0);

  // rotate(90deg) then translate(10px): T is rotated into (0, 10).
  assertMatrixClose(
    adapter.parseTransform('rotate(90deg) translate(10px)'),
    [0, 1, -1, 0, 0, 10],
    'rotate then translate',
  );
  // translate(10px) then rotate(90deg): translation applied outside rotation.
  assertMatrixClose(
    adapter.parseTransform('translate(10px) rotate(90deg)'),
    [0, 1, -1, 0, 10, 0],
    'translate then rotate',
  );
  // translate(10px) scale(2) rotate(90deg): S(2)*R(90) = [0, 2, -2, 0, 0, 0].
  assertMatrixClose(
    adapter.parseTransform('translate(10px) scale(2) rotate(90deg)'),
    [0, 2, -2, 0, 10, 0],
    'translate scale rotate',
  );
  // scale(2) translate(10px, 20px): translation is scaled by the outer scale.
  assertMatrixClose(
    adapter.parseTransform('scale(2) translate(10px, 20px)'),
    [2, 0, 0, 2, 20, 40],
    'scale then translate',
  );
  // Two translations accumulate.
  assertMatrixClose(
    adapter.parseTransform('translate(10px, 20px) translate(30px, 40px)'),
    [1, 0, 0, 1, 40, 60],
    'translation accumulation',
  );
  // translateX/translateY accumulate into the translation column.
  assertMatrixClose(
    adapter.parseTransform('translateX(15px) translateY(-25px)'),
    [1, 0, 0, 1, 15, -25],
    'translateX/Y accumulation',
  );
  // scale(2, 3) translate(5px, 7px) scales the inner translation.
  assertMatrixClose(
    adapter.parseTransform('scale(2, 3) translate(5px, 7px)'),
    [2, 0, 0, 3, 10, 21],
    'non-uniform scale then translate',
  );
});

test('KT03 rotation angles: deg/rad/grad/turn and calc() degree evaluation produce literal trig matrices', () => {
  // rotate(90deg) = [cos90, sin90, -sin90, cos90, 0, 0] = [0, 1, -1, 0, 0, 0]
  assertMatrixClose(adapter.parseTransform('rotate(90deg)'), [0, 1, -1, 0, 0, 0], 'rotate 90deg');
  // 0.5turn = 180deg -> [-1, 0, 0, -1, 0, 0]
  assertMatrixClose(adapter.parseTransform('rotate(0.5turn)'), [-1, 0, 0, -1, 0, 0], 'rotate 0.5turn');
  // 100grad = 90deg
  assertMatrixClose(adapter.parseTransform('rotate(100grad)'), [0, 1, -1, 0, 0, 0], 'rotate 100grad');
  // -0.25turn = -90deg -> [0, -1, 1, 0, 0, 0]
  assertMatrixClose(adapter.parseTransform('rotate(-0.25turn)'), [0, -1, 1, 0, 0, 0], 'rotate -0.25turn');
  // 1rad -> cos(1) = 0.5403023, sin(1) = 0.8414710
  assertMatrixClose(
    adapter.parseTransform('rotate(1rad)'),
    [0.5403023058681398, 0.8414709848078965, -0.8414709848078965, 0.5403023058681398, 0, 0],
    'rotate 1rad',
  );
  // rotate(45deg) = sqrt(2)/2 for all four entries
  assertMatrixClose(
    adapter.parseTransform('rotate(45deg)'),
    [Math.SQRT1_2, Math.SQRT1_2, -Math.SQRT1_2, Math.SQRT1_2, 0, 0],
    'rotate 45deg',
  );
  // calc() angle evaluates as unitless degrees: rotate(calc(45)) = 45deg.
  assertMatrixClose(
    adapter.parseTransform('rotate(calc(45))'),
    [Math.SQRT1_2, Math.SQRT1_2, -Math.SQRT1_2, Math.SQRT1_2, 0, 0],
    'rotate calc(45)',
  );
  // rotate3d about +Z / -Z equals rotate / negated rotate.
  assertMatrixClose(
    adapter.parseTransform('rotate3d(0, 0, 1, 45deg)'),
    [Math.SQRT1_2, Math.SQRT1_2, -Math.SQRT1_2, Math.SQRT1_2, 0, 0],
    'rotate3d +Z 45deg',
  );
  assertMatrixClose(
    adapter.parseTransform('rotate3d(0, 0, -1, 45deg)'),
    [Math.SQRT1_2, -Math.SQRT1_2, Math.SQRT1_2, Math.SQRT1_2, 0, 0],
    'rotate3d -Z 45deg',
  );
  // Full turns on X/Y collapse to identity (exact 2D projection).
  assertMatrixClose(adapter.parseTransform('rotateX(0deg)'), [1, 0, 0, 1, 0, 0], 'rotateX 0deg');
  assertMatrixClose(adapter.parseTransform('rotateX(360deg)'), [1, 0, 0, 1, 0, 0], 'rotateX 360deg');
  assertMatrixClose(adapter.parseTransform('rotateY(0deg)'), [1, 0, 0, 1, 0, 0], 'rotateY 0deg');
  assertMatrixClose(adapter.parseTransform('rotate3d(0, 0, 0, 360deg)'), [1, 0, 0, 1, 0, 0], 'rotate3d zero axis full turn');
});

test('KT03 scale and skew: percentage scale, calc() factors and tan() shear matrices', () => {
  // scale(150%) = 1.5; scale(-1) mirrors both axes; scale(0) is the zero matrix.
  assertMatrixClose(adapter.parseTransform('scale(150%)'), [1.5, 0, 0, 1.5, 0, 0], 'scale 150%');
  assertMatrixClose(adapter.parseTransform('scale(-1)'), [-1, 0, 0, -1, 0, 0], 'scale -1');
  assertMatrixClose(adapter.parseTransform('scale(0)'), [0, 0, 0, 0, 0, 0], 'scale 0');
  assertMatrixClose(adapter.parseTransform('scaleX(1.5)'), [1.5, 0, 0, 1, 0, 0], 'scaleX 1.5');
  assertMatrixClose(adapter.parseTransform('scaleY(0.5)'), [1, 0, 0, 0.5, 0, 0], 'scaleY 0.5');
  // calc() number factor: scale(calc(1 + 0.5)) = 1.5.
  assertMatrixClose(adapter.parseTransform('scale(calc(1 + 0.5))'), [1.5, 0, 0, 1.5, 0, 0], 'scale calc');
  // 3D scale projects onto the 2D diagonal; scaleZ is identity in 2D.
  assertMatrixClose(adapter.parseTransform('scale3d(2, 3, 4)'), [2, 0, 0, 3, 0, 0], 'scale3d 2,3,4');
  assertMatrixClose(adapter.parseTransform('scaleZ(2)'), [1, 0, 0, 1, 0, 0], 'scaleZ 2');

  // skew(ax, ay) = [1, tan(ay), tan(ax), 1, 0, 0].
  const tan20 = Math.tan((20 * Math.PI) / 180);
  const tan10 = Math.tan((10 * Math.PI) / 180);
  assertMatrixClose(
    adapter.parseTransform('skew(10deg, 20deg)'),
    [1, tan20, tan10, 1, 0, 0],
    'skew 10deg 20deg',
  );
  // skewX(15deg) pins b = 0, c = tan(15deg).
  assertMatrixClose(
    adapter.parseTransform('skewX(15deg)'),
    [1, 0, Math.tan((15 * Math.PI) / 180), 1, 0, 0],
    'skewX 15deg',
  );
  assertMatrixClose(adapter.parseTransform('skewX(-45deg)'), [1, 0, -1, 1, 0, 0], 'skewX -45deg');
  // skew(0.1turn, 5deg): 0.1turn = 36deg -> c = tan(36deg), b = tan(5deg).
  assertMatrixClose(
    adapter.parseTransform('skew(0.1turn, 5deg)'),
    [1, Math.tan((5 * Math.PI) / 180), Math.tan((36 * Math.PI) / 180), 1, 0, 0],
    'skew 0.1turn 5deg',
  );
  // Single-argument skew(30deg): ay defaults to 0deg.
  assertMatrixClose(
    adapter.parseTransform('skew(30deg)'),
    [1, 0, Math.tan((30 * Math.PI) / 180), 1, 0, 0],
    'skew 30deg',
  );
});

test('KT03 matrix() and matrix3d() 2D projection round-trip literal coefficients', () => {
  assertMatrixClose(
    adapter.parseTransform('matrix(1.5, -0.25, 0.75, 2.5, -3.125, 4.0625)'),
    [1.5, -0.25, 0.75, 2.5, -3.125, 4.0625],
    'matrix literal coefficients',
  );
  assertMatrixClose(
    adapter.parseTransform('matrix(1, 2, 3, 4, 5, 6)'),
    [1, 2, 3, 4, 5, 6],
    'matrix 1..6',
  );
  // matrix3d column-major 2D embed: [m11, m12, m21, m22, tx, ty] = [a, b, c, d, e, f].
  assertMatrixClose(
    adapter.parseTransform('matrix3d(2,0,0,0, 0,3,0,0, 0,0,1,0, 10,20,0,1)'),
    [2, 0, 0, 3, 10, 20],
    'matrix3d 2D embed',
  );
  // A non-2D matrix3d (z scale 2) fails closed as null.
  assert.equal(
    adapter.parseTransform('matrix3d(1,0,0,0, 0,1,0,0, 0,0,2,0, 10,20,0,1)'),
    null,
    'non-2D matrix3d must reject',
  );
});

test('KT03 percentage translate: coefficient words, hasPercent flag and box-size folding', () => {
  // translate(50%, 10%) stores percent coefficients in pctW/pctH, not the matrix.
  const direct = directTransform('translate(50%, 10%)');
  assert.equal(direct.status, 0);
  assert.deepEqual(direct.record.matrix, [1, 0, 0, 1, 0, 0], 'matrix translation column zeroed');
  assert.deepEqual(direct.record.pctW, [50, 0], 'pctW = [50, 0]');
  assert.deepEqual(direct.record.pctH, [0, 10], 'pctH = [0, 10]');
  assert.equal(direct.record.hasPercent, 1, 'hasPercent set');
  assert.equal(direct.record.reserved, 0);

  const record = adapter.parseTransform('translate(50%, 10%)');
  assert.equal(Array.isArray(record), false, 'percent result is a { matrix, pctW, pctH } object');
  assert.deepEqual(Object.keys(record), ['matrix', 'pctW', 'pctH']);
  assertMatrixClose(record.matrix, [1, 0, 0, 1, 0, 0], 'percent matrix');
  assert.deepEqual(record.pctW, [50, 0]);
  assert.deepEqual(record.pctH, [0, 10]);

  // scale(2) before translate(50%) scales the percent coefficient to 100.
  const scaled = adapter.parseTransform('scale(2) translate(50%)');
  assertMatrixClose(scaled.matrix, [2, 0, 0, 2, 0, 0], 'scaled percent matrix');
  assert.deepEqual(scaled.pctW, [100, 0], 'scaled pctW');
  assert.deepEqual(scaled.pctH, [0, 0]);

  // translate(10%, 20%) scale(2): inner scale does not change the outer translate coefficients.
  const outer = adapter.parseTransform('translate(10%, 20%) scale(2)');
  assertMatrixClose(outer.matrix, [2, 0, 0, 2, 0, 0], 'outer percent matrix');
  assert.deepEqual(outer.pctW, [10, 0]);
  assert.deepEqual(outer.pctH, [0, 20]);

  // Mixed percent + absolute translation keeps both: matrix tx/ty = absolute parts.
  const mixed = adapter.parseTransform('translate(10%, 20%) translate(5px, 7px)');
  assertMatrixClose(mixed.matrix, [1, 0, 0, 1, 5, 7], 'mixed percent+px matrix');
  assert.deepEqual(mixed.pctW, [10, 0]);
  assert.deepEqual(mixed.pctH, [0, 20]);

  // calc(10px + 5%) splits into a 10px matrix tx and a 5% pctW coefficient.
  const calc = adapter.parseTransform('translate(calc(10px + 5%), 0px)');
  assertMatrixClose(calc.matrix, [1, 0, 0, 1, 10, 0], 'calc mixed matrix');
  assert.deepEqual(calc.pctW, [5, 0]);
  assert.deepEqual(calc.pctH, [0, 0]);

  // translate3d percent x/y projects into the same percent coefficients.
  const projected = adapter.parseTransform('translate3d(10%, 20%, 30px)');
  assertMatrixClose(projected.matrix, [1, 0, 0, 1, 0, 0], 'translate3d percent matrix');
  assert.deepEqual(projected.pctW, [10, 0]);
  assert.deepEqual(projected.pctH, [0, 20]);

  // translate(0%) has zero coefficients, so it collapses to the plain array path.
  const zero = adapter.parseTransform('translate(0%)');
  assert.equal(Array.isArray(zero), true, 'zero-percent translate is a plain matrix');
  assertMatrixClose(zero, [1, 0, 0, 1, 0, 0], 'translate 0%');
  assert.deepEqual(zero.pctW, [0, 0]);
  assert.deepEqual(zero.pctH, [0, 0]);
});

test('KT03 length units in transform: em/rem use font context, vw/vh use viewport, calc mixes both', () => {
  // translate(2em, 1rem) with parentFontSize 20 / rootFontSize 10 -> (40, 10).
  assertMatrixClose(
    adapter.parseTransform('translate(2em, 1rem)', { parentFontSize: 20, rootFontSize: 10 }),
    [1, 0, 0, 1, 40, 10],
    'em/rem translate',
  );
  // Default font sizes are 16px: translate(2em) -> 32px.
  assertMatrixClose(adapter.parseTransform('translate(2em)'), [1, 0, 0, 1, 32, 0], 'default em translate');
  // translate(2vw, 3vh) with viewport 800x600 -> (16, 18).
  assertMatrixClose(
    adapter.parseTransform('translate(2vw, 3vh)', { viewport: { width: 800, height: 600 } }),
    [1, 0, 0, 1, 16, 18],
    'vw/vh translate',
  );
  // Two chained single-axis viewport translates both land in tx in the kernel.
  assertMatrixClose(
    adapter.parseTransform('translate(5vw) translate(3vh)', { viewport: { width: 1000, height: 500 } }),
    [1, 0, 0, 1, 65, 0],
    'chained vw/vh translate',
  );
  // translate(calc(10px + 1em), 2rem) with parent 20 / root 10 -> (30, 20).
  assertMatrixClose(
    adapter.parseTransform('translate(calc(10px + 1em), 2rem)', { parentFontSize: 20, rootFontSize: 10 }),
    [1, 0, 0, 1, 30, 20],
    'calc em/rem translate',
  );
  // translate3d projects x/y and validates z; translateZ projects to identity.
  assertMatrixClose(adapter.parseTransform('translate3d(10px, 20px, 30px)'), [1, 0, 0, 1, 10, 20], 'translate3d');
  assertMatrixClose(adapter.parseTransform('translateZ(10px)'), [1, 0, 0, 1, 0, 0], 'translateZ');
  // Zero/negative-zero translations canonicalize to +0.
  const negZero = adapter.parseTransform('translate(-0px, -0em)');
  assertMatrixClose(negZero, [1, 0, 0, 1, 0, 0], 'negative zero translate');
  assert.equal(Array.from(negZero).some((v) => Object.is(v, -0)), false, 'no -0 in matrix');
});

test('KT03 color / length / filter value records: literal f32 words and adapter parity', () => {
  // Color: #a1b2c3 -> (161/255, 178/255, 195/255, 1).
  const hex = adapter.parseColor('#a1b2c3');
  close(hex.r, 161 / 255, 'hex r');
  close(hex.g, 178 / 255, 'hex g');
  close(hex.b, 195 / 255, 'hex b');
  assert.equal(hex.a, 1);
  // rgba(255, 128, 0, 0.5) -> (1, 128/255, 0, 0.5).
  const rgba = adapter.parseColor('rgba(255, 128, 0, 0.5)');
  close(rgba.r, 1, 'rgba r');
  close(rgba.g, 128 / 255, 'rgba g');
  close(rgba.b, 0, 'rgba b');
  close(rgba.a, 0.5, 'rgba a');
  // hsl(120 50% 50%) -> (0.25, 0.75, 0.25, 1).
  const hsl = adapter.parseColor('hsl(120 50% 50%)');
  close(hsl.r, 0.25, 'hsl r');
  close(hsl.g, 0.75, 'hsl g');
  close(hsl.b, 0.25, 'hsl b');
  assert.equal(hsl.a, 1);
  // color-mix(in srgb, red 50%, blue 50%) -> (0.5, 0, 0.5, 1).
  const mix = adapter.parseColor('color-mix(in srgb, red 50%, blue 50%)');
  close(mix.r, 0.5, 'mix r');
  close(mix.g, 0, 'mix g');
  close(mix.b, 0.5, 'mix b');
  assert.equal(mix.a, 1);
  // currentcolor resolves through the kernel current colour (object and string).
  const currentObj = adapter.parseColor('currentcolor', { currentColor: { r: 0.25, g: 0.5, b: 0.75, a: 1 } });
  close(currentObj.r, 0.25, 'current obj r');
  close(currentObj.g, 0.5, 'current obj g');
  close(currentObj.b, 0.75, 'current obj b');
  assert.equal(currentObj.a, 1);
  const currentStr = adapter.parseColor('currentcolor', { currentColor: 'red' });
  close(currentStr.r, 1, 'current string r');
  close(currentStr.g, 0, 'current string g');
  close(currentStr.b, 0, 'current string b');

  // Direct color record words: rgba(255, 128, 0, 0.5) f32 bits at stride 16.
  const colorEnvelope = directCall(realExports, 'air_style_value_parse_color', 'rgba(255, 128, 0, 0.5)', [0, 0, 0, 0, 1]);
  assert.equal(colorEnvelope.status, 0);
  assert.equal(colorEnvelope.stride, COLOR_STRIDE);
  const colorWords = new Uint32Array(realExports.memory.buffer, colorEnvelope.resultPtr, 4);
  assert.deepEqual(Array.from(colorWords), [
    bitsOfF32(1), bitsOfF32(128 / 255), bitsOfF32(0), bitsOfF32(0.5),
  ], 'color record f32 bit patterns');

  // Length: 12.5px record is [unit 0, value 12.5, NO_TEXT, 0]; calc stores expression text.
  const pxEnv = directCall(realExports, 'air_style_value_parse_length', '12.5px', []);
  assert.equal(pxEnv.status, 0);
  assert.equal(pxEnv.stride, LENGTH_STRIDE);
  const pxView = new DataView(realExports.memory.buffer, pxEnv.resultPtr, LENGTH_STRIDE);
  assert.equal(pxView.getUint32(0, true), 0, 'px unit code');
  close(pxView.getFloat32(4, true), 12.5, 'px value');
  assert.equal(pxView.getUint32(8, true), NO_TEXT, 'px expression offset sentinel');
  assert.equal(pxView.getUint32(12, true), 0, 'px expression length');

  const calcEnv = directCall(realExports, 'air_style_value_parse_length', 'calc(100% - 10px)', []);
  assert.equal(calcEnv.status, 0);
  assert.equal(calcEnv.stride, LENGTH_STRIDE);
  const calcView = new DataView(realExports.memory.buffer, calcEnv.resultPtr, LENGTH_STRIDE);
  assert.equal(calcView.getUint32(0, true), 9, 'calc unit code');
  assert.equal(calcView.getUint32(8, true), 0, 'calc expression offset');
  assert.equal(calcView.getUint32(12, true), 17, 'calc expression byte length');
  assert.equal(
    decoder.decode(new Uint8Array(realExports.memory.buffer, calcEnv.textPtr, calcEnv.textLen)),
    'calc(100% - 10px)',
    'calc expression text buffer',
  );
  assert.deepEqual(adapter.parseLength('12.5px'), { value: 12.5, unit: 'px' });
  assert.deepEqual(adapter.parseLength('calc(100% - 10px)'), {
    value: 0, unit: 'calc', expression: 'calc(100% - 10px)',
  });
  assert.deepEqual(adapter.parseLength('auto'), { value: 0, unit: 'auto' });
  assert.deepEqual(adapter.parseLength('none'), { value: 0, unit: 'none' });
  assert.deepEqual(adapter.parseLength('-4px'), { value: -4, unit: 'px' });
  assert.deepEqual(adapter.parseLength('10vw'), { value: 10, unit: 'vw' });

  // Filter chain: blur(4px) brightness(120%) hue-rotate(45deg) -> kinds 1, 2, 9.
  const filterEnv = directCall(
    realExports,
    'air_style_value_parse_filter',
    'blur(4px) brightness(120%) hue-rotate(45deg)',
    [0, 0, 0, 1, 16, 16, 0, 0],
  );
  assert.equal(filterEnv.status, 0);
  assert.equal(filterEnv.count, 3, 'three filter steps');
  assert.equal(filterEnv.stride, FILTER_STRIDE, 'filter record stride 44');
  const kinds = [];
  const values = [];
  for (let i = 0; i < 3; i += 1) {
    const view = new DataView(realExports.memory.buffer, filterEnv.resultPtr + i * FILTER_STRIDE, FILTER_STRIDE);
    kinds.push(view.getUint32(0, true));
    values.push(view.getFloat32(4, true));
    assert.equal(view.getUint32(36, true), NO_TEXT, `step ${i} url offset sentinel`);
    assert.equal(view.getUint32(40, true), 0, `step ${i} url length`);
  }
  assert.deepEqual(kinds, [1, 2, 9], 'blur=1 brightness=2 hue-rotate=9');
  close(values[0], 4, 'blur radius');
  close(values[1], 1.2, 'brightness factor');
  close(values[2], 45, 'hue-rotate degrees');

  // drop-shadow(2px 3px 4px rgba(0,0,0,0.5)): kind 11 with offsets/blur/color words.
  const shadowEnv = directCall(
    realExports,
    'air_style_value_parse_filter',
    'drop-shadow(2px 3px 4px rgba(0, 0, 0, 0.5))',
    [0, 0, 0, 1, 16, 16, 0, 0],
  );
  assert.equal(shadowEnv.status, 0);
  assert.equal(shadowEnv.count, 1);
  const shadowView = new DataView(realExports.memory.buffer, shadowEnv.resultPtr, FILTER_STRIDE);
  assert.equal(shadowView.getUint32(0, true), 11, 'drop-shadow kind code');
  close(shadowView.getFloat32(8, true), 2, 'drop-shadow offsetX');
  close(shadowView.getFloat32(12, true), 3, 'drop-shadow offsetY');
  close(shadowView.getFloat32(16, true), 4, 'drop-shadow blur');
  close(shadowView.getFloat32(20, true), 0, 'drop-shadow r');
  close(shadowView.getFloat32(24, true), 0, 'drop-shadow g');
  close(shadowView.getFloat32(28, true), 0, 'drop-shadow b');
  close(shadowView.getFloat32(32, true), 0.5, 'drop-shadow a');

  // Adapter filter parity (chain, drop-shadow, url text, none, viewport vw).
  assert.deepEqual(adapter.parseFilterList('none'), []);
  const chain = adapter.parseFilterList('blur(4px) brightness(120%) hue-rotate(45deg)');
  assert.equal(chain.length, 3);
  assert.equal(chain[0].type, 'blur');
  close(chain[0].value, 4, 'adapter blur');
  close(chain[1].value, 1.2, 'adapter brightness');
  close(chain[2].value, 45, 'adapter hue-rotate');
  const urlChain = adapter.parseFilterList('url(icon.svg) blur(2px)');
  assert.deepEqual(urlChain[0], { type: 'url', url: 'icon.svg' });
  close(urlChain[1].value, 2, 'adapter url+blur');
  const shadow = adapter.parseFilterList('drop-shadow(2px 3px 4px rgba(0, 0, 0, 0.5))');
  assert.equal(shadow[0].type, 'drop-shadow');
  close(shadow[0].offsetX, 2, 'adapter shadow offsetX');
  close(shadow[0].offsetY, 3, 'adapter shadow offsetY');
  close(shadow[0].blur, 4, 'adapter shadow blur');
  close(shadow[0].color.a, 0.5, 'adapter shadow alpha');
  const blurVw = adapter.parseFilterList('blur(2vw)', { lengthCtx: { viewport: { width: 800, height: 600 } } });
  close(blurVw[0].value, 16, 'adapter blur 2vw @800x600');
  assert.equal(adapter.parseFilterList('blur(2vw)', {}), null, 'vw filter without viewport fails closed');
  assert.equal(adapter.parseFilterList('blur(10%)'), null, 'percent filter length fails closed');
});

test('KT03 easing keywords and cubic-bezier/steps timing in transition/animation shorthands', () => {
  const ease = adapter.parseTransitionShorthand('opacity 200ms');
  assert.deepEqual(ease, {
    property: 'opacity', duration: f32(0.2), delay: 0, timingFunction: 'ease',
  });
  const cubic = adapter.parseTransitionShorthand('transform 200ms cubic-bezier(0.25, 0.1, 0.25, 1) 50ms');
  assert.deepEqual(cubic, {
    property: 'transform',
    duration: f32(0.2),
    delay: f32(0.05),
    timingFunction: 'cubic-bezier(0.25, 0.1, 0.25, 1)',
  });
  const steps = adapter.parseTransitionShorthand('all 300ms steps(4, start)');
  assert.deepEqual(steps, {
    property: 'all', duration: f32(0.3), delay: 0, timingFunction: 'steps(4, start)',
  });
  const easeInOut = adapter.parseTransitionShorthand('width 150ms ease-in-out');
  assert.deepEqual(easeInOut, {
    property: 'width', duration: f32(0.15), delay: 0, timingFunction: 'ease-in-out',
  });
  const list = adapter.parseTransitionShorthand('opacity 100ms linear, transform 200ms ease-out 50ms');
  assert.equal(Array.isArray(list), true);
  assert.equal(list.length, 2);
  assert.deepEqual(list[0], { property: 'opacity', duration: f32(0.1), delay: 0, timingFunction: 'linear' });
  assert.deepEqual(list[1], {
    property: 'transform', duration: f32(0.2), delay: f32(0.05), timingFunction: 'ease-out',
  });

  const anim = adapter.parseAnimationShorthand('spin 2s ease-in 0.5s infinite alternate both running');
  assert.deepEqual(anim, {
    name: 'spin',
    duration: 2,
    delay: 0.5,
    timingFunction: 'ease-in',
    iterationCount: 'infinite',
    direction: 'alternate',
    fillMode: 'both',
    playState: 'running',
  });
  assert.deepEqual(adapter.parseAnimationShorthand('fade 1s'), {
    name: 'fade',
    duration: 1,
    delay: 0,
    timingFunction: 'ease',
    iterationCount: 1,
    direction: 'normal',
    fillMode: 'none',
    playState: 'running',
  });
  assert.deepEqual(adapter.parseAnimationShorthand('slide 500ms linear 2 normal forwards'), {
    name: 'slide',
    duration: f32(0.5),
    delay: 0,
    timingFunction: 'linear',
    iterationCount: 2,
    direction: 'normal',
    fillMode: 'forwards',
    playState: 'running',
  });
  assert.deepEqual(adapter.parseAnimationShorthand('tick 1s steps(6, end) infinite'), {
    name: 'tick',
    duration: 1,
    delay: 0,
    timingFunction: 'steps(6, end)',
    iterationCount: 'infinite',
    direction: 'normal',
    fillMode: 'none',
    playState: 'running',
  });

  // Raw transition record (stride 48): duration/delay f32 at words 2/3, timing kind 2 (ease).
  const env = directCall(realExports, 'air_style_value_parse_transition_shorthand', 'opacity 200ms', []);
  assert.equal(env.status, 0);
  assert.equal(env.count, 1);
  assert.equal(env.stride, 48, 'transition record stride 48');
  const view = new DataView(realExports.memory.buffer, env.resultPtr, 48);
  close(view.getFloat32(8, true), 0.2, 'transition duration word');
  close(view.getFloat32(12, true), 0, 'transition delay word');
  assert.equal(view.getUint32(24, true), 2, 'transition timing kind ease=2');
});

test('KT03 known kernel bug guard: skewY(angle) returns identity (spec wants shear) and is not silently asserted as correct', () => {
  // CSS Transforms Level 1: skewY(a) = matrix(1, tan(a), 0, 1, 0, 0).
  // The committed Rust kernel returns identity [1, 0, 0, 1, 0, 0] with status 0
  // for skewY(45deg) (bug reported via tower.finding; do not weaken this test
  // to pretend the output is spec-correct). We pin the fail-silent current
  // behaviour explicitly so a future fix flips this assertion loudly.
  const direct = directTransform('skewY(45deg)');
  assert.equal(direct.status, 0, 'kernel reports OK for skewY(45deg)');
  assert.deepEqual(
    direct.record.matrix,
    [1, 0, 0, 1, 0, 0],
    'current kernel skewY(45deg) yields identity instead of [1, 1, 0, 1, 0, 0] (known bug)',
  );
  assert.notDeepEqual(
    direct.record.matrix,
    [1, 1, 0, 1, 0, 0],
    'documents that the spec-correct skewY shear is absent',
  );
  // Adapter passes the kernel result through unchanged (no JS fallback patch).
  assert.deepEqual(adapter.parseTransform('skewY(45deg)'), [1, 0, 0, 1, 0, 0]);
  // Wrong-arity skewY is rejected fail-closed with typed invalid status.
  const badArity = directTransform('skewY(10deg, 20deg)');
  assert.equal(badArity.status, 2, 'skewY with two args must be invalid');
  assert.equal(badArity.errorCode, 2);
  assert.equal(badArity.count, 0);
  assert.equal(adapter.parseTransform('skewY(10deg, 20deg)'), null);
});

test('KT03 invalid transform inputs fail closed: status 2, zeroed envelope and adapter null', () => {
  const invalid = [
    'none', 'NONE', 'initial', 'inherit', 'unset', 'revert',
    'invalid', 'translate()', 'translate(10px', 'translate(10px, 20px, 30px)',
    'translate(abc)', 'foo(1px)', '10px', 'matrix(1,2,3)', 'matrix(1,2,3,4,5,6,7)',
    'rotate(10px)', 'rotate()', 'scale(1, 2, 3)', 'scale(abc)', 'translate(10px))',
    'translate((10px)', 'translate(10px) garbage', 'rotate(45foo)',
    'translate(calc(10px-5px))', 'translate(calc(10))', 'rotate(calc(45deg))',
    'scale(calc(2px))', 'translate(var(--x))', 'perspective(500px)',
    'rotateX(45deg)', 'rotateY(45deg)', 'rotate3d(1, 0, 0, 45deg)', 'rotate3d(0, 0, 0, 45deg)',
    'matrix3d(1,0,0,0, 0,1,0,0, 0,0,2,0, 10,20,0,1)',
    'matrix3d(1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16)',
    'skewY(10deg, 20deg)', 'skewX(10deg, 5deg)', 'skew()', 'scale()',
    'translate(10px, 20px) bogus', 'rotate(360deg', 'matrix(1,2,3,4,5,six)',
    'translate(10px) none', 'translate(1.5em, 2rem) foo',
    'matrix(1 2 3 4 5 6)', 'translate(10px 20px)', 'scale(2 3)',
    'translate3d(1px, 2px, bogus)', 'translateZ(bogus)', 'scaleZ(bogus)',
  ];
  for (const text of invalid) {
    const direct = directTransform(text);
    assert.equal(direct.status, 2, `${JSON.stringify(text)}: status must be INVALID`);
    assert.equal(direct.errorCode, 2, `${JSON.stringify(text)}: error slot must be 2`);
    assert.equal(direct.count, 0, `${JSON.stringify(text)}: count must be cleared`);
    assert.equal(direct.stride, 0, `${JSON.stringify(text)}: stride must be cleared`);
    assert.equal(direct.resultPtr, 0, `${JSON.stringify(text)}: result pointer must be cleared`);
    assert.equal(direct.textPtr, 0, `${JSON.stringify(text)}: text pointer must be cleared`);
    assert.equal(direct.textLen, 0, `${JSON.stringify(text)}: text length must be cleared`);
    assert.equal(adapter.parseTransform(text), null, `${JSON.stringify(text)}: adapter must return null`);
  }
  assert.ok(invalid.length >= 40, `expected >= 40 invalid cases, got ${invalid.length}`);

  // Empty and whitespace-only input report the typed EMPTY status.
  for (const text of ['', '   ', '\t\n']) {
    const direct = directTransform(text);
    assert.equal(direct.status, 1, `${JSON.stringify(text)}: status must be EMPTY`);
    assert.equal(direct.errorCode, 1, `${JSON.stringify(text)}: error slot must be 1`);
    assert.equal(direct.count, 0);
    assert.equal(direct.resultPtr, 0);
    assert.equal(adapter.parseTransform(text), null);
  }

  // Strict mode turns null outcomes into typed ValueCoreAdapterError values.
  const emptyErr = assertTypedError(
    () => adapter.parseTransform('  ', { strict: true }),
    VALUE_CORE_ADAPTER_ERROR.STATUS_EMPTY,
  );
  assert.equal(emptyErr.status, 1);
  assert.equal(emptyErr.details.operation, 'parseTransform');
  const invalidErr = assertTypedError(
    () => adapter.parseTransform('translate(10px', { strict: true }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE,
  );
  assert.equal(invalidErr.status, 2);
  assert.equal(invalidErr.details.operation, 'parseTransform');

  // Non-string text and malformed options are typed INPUT_INVALID / INVALID_OPTIONS.
  assertTypedError(() => adapter.parseTransform(null), VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID);
  assertTypedError(() => adapter.parseTransform(42), VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID);
  assertTypedError(
    () => adapter.parseTransform(new String('scale(2)')),
    VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
  );
  assertTypedError(() => adapter.parseTransform('scale(2)', 7), VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS);
  assertTypedError(
    () => adapter.parseTransform('scale(2)', { parentFontSize: NaN }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
  );
  assertTypedError(
    () => adapter.parseTransform('scale(2)', { parentFontSize: '16' }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
  );
  assertTypedError(
    () => adapter.parseTransform('scale(2)', { viewport: 5 }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
  );
  assertTypedError(
    () => adapter.parseTransform('scale(2)', { viewport: { width: '800', height: 600 } }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
  );
  assertTypedError(
    () => adapter.parseTransform('scale(2)', { strict: 'yes' }),
    VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
  );
  assertTypedError(
    () => adapter.parseColor(42),
    VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
  );
  assertTypedError(
    () => adapter.parseTransitionShorthand(42),
    VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
  );
  assertTypedError(
    () => adapter.parseAnimationShorthand(42),
    VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
  );
});

test('KT03 direct ABI hostile spans fail closed: empty, OOB, misaligned, bad UTF-8, nested depth, stale result cleared', () => {
  const ex = freshExports();
  // Empty input (len 0 at any pointer) -> EMPTY status and cleared envelope.
  assert.equal(ex.air_style_value_parse_transform(0, 0, 16, 16, 0, 0) >>> 0, 1, 'null ptr len 0 -> empty');
  assert.equal(ex.air_style_value_error_code() >>> 0, 1);
  assert.equal(ex.air_style_value_result_ptr() >>> 0, 0);
  assert.equal(ex.air_style_value_result_count() >>> 0, 0);
  assert.equal(ex.air_style_value_result_stride() >>> 0, 0);
  assert.equal(ex.air_style_value_parse_transform(0xffffffff, 0, 16, 16, 0, 0) >>> 0, 1, 'huge ptr len 0 -> empty');

  // Out-of-bounds span -> status 11 and cleared envelope.
  assert.equal(ex.air_style_value_parse_transform(1, 4, 16, 16, 0, 0) >>> 0, 11, 'low OOB ptr');
  assert.equal(ex.air_style_value_error_code() >>> 0, 11);
  assert.equal(ex.air_style_value_parse_transform(0xffffffff, 8, 16, 16, 0, 0) >>> 0, 11, 'huge OOB ptr');
  const staged = encoder.encode('translate(10px)');
  const stagedPtr = ex.air_style_input_ensure(staged.length) >>> 0;
  assert.notEqual(stagedPtr, 0);
  new Uint8Array(ex.memory.buffer, stagedPtr, staged.length).set(staged);
  assert.equal(
    ex.air_style_value_parse_transform(stagedPtr, staged.length + 0x10000000, 16, 16, 0, 0) >>> 0,
    11,
    'span crossing slot end',
  );
  assert.equal(ex.air_style_value_result_ptr() >>> 0, 0);

  // Misaligned in-window pointer -> status 12.
  assert.equal(
    ex.air_style_value_parse_transform(stagedPtr + 1, staged.length - 1, 16, 16, 0, 0) >>> 0,
    12,
    'misaligned pointer',
  );
  assert.equal(ex.air_style_value_error_code() >>> 0, 12);
  assert.equal(ex.air_style_value_result_count() >>> 0, 0);

  // Invalid UTF-8 bytes -> status 3 (BAD_UTF8), cleared envelope.
  const badPtr = ex.air_style_input_ensure(2) >>> 0;
  new Uint8Array(ex.memory.buffer, badPtr, 2).set([0xff, 0xfe]);
  assert.equal(ex.air_style_value_parse_transform(badPtr, 2, 16, 16, 0, 0) >>> 0, 3, 'bad UTF-8');
  assert.equal(ex.air_style_value_error_code() >>> 0, 3);
  assert.equal(ex.air_style_value_result_ptr() >>> 0, 0);
  assert.equal(ex.air_style_value_result_count() >>> 0, 0);

  // A successful parse followed by an invalid one clears the stale result buffer.
  const okBytes = encoder.encode('scale(2)');
  const okPtr = ex.air_style_input_ensure(okBytes.length) >>> 0;
  new Uint8Array(ex.memory.buffer, okPtr, okBytes.length).set(okBytes);
  assert.equal(ex.air_style_value_parse_transform(okPtr, okBytes.length, 16, 16, 0, 0) >>> 0, 0);
  assert.equal(ex.air_style_value_result_count() >>> 0, 1);
  assert.equal(ex.air_style_value_result_stride() >>> 0, 48);
  assert.equal(ex.air_style_value_parse_transform(okPtr, 3, 16, 16, 0, 0) >>> 0, 2, 'truncated input invalid');
  assert.equal(ex.air_style_value_result_count() >>> 0, 0, 'stale count cleared');
  assert.equal(ex.air_style_value_result_stride() >>> 0, 0, 'stale stride cleared');
  assert.equal(ex.air_style_value_result_ptr() >>> 0, 0, 'stale pointer cleared');
  assert.equal(ex.air_style_value_error_code() >>> 0, 2);

  // Deeply nested parentheses fail closed (null via adapter, status 2 direct).
  const deep = `translate(${'('.repeat(400)}10px${')'.repeat(400)})`;
  assert.equal(ex.air_style_value_parse_transform(
    (() => {
      const bytes = encoder.encode(deep);
      const ptr = ex.air_style_input_ensure(bytes.length) >>> 0;
      new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
      return ptr;
    })(),
    encoder.encode(deep).length,
    16, 16, 0, 0,
  ) >>> 0, 2, 'deep nesting fails closed');
  assert.equal(adapter.parseTransform(deep), null);
});

test('KT03 memory safety: results are copied JS values and adapter survives memory.grow', () => {
  // Results are fresh JS copies: mutating wasm memory afterwards must not leak in.
  const record = adapter.parseTransform('translate(50%, 10%)');
  assert.equal(ArrayBuffer.isView(record), false);
  assert.equal(ArrayBuffer.isView(record.matrix), false);
  const ptrBefore = realExports.air_style_value_result_ptr() >>> 0;
  assert.notEqual(ptrBefore, 0);
  new Uint8Array(realExports.memory.buffer).fill(0x41, ptrBefore, ptrBefore + 48);
  assert.deepEqual(record.matrix, [1, 0, 0, 1, 0, 0], 'copied matrix survives memory overwrite');
  assert.deepEqual(record.pctW, [50, 0], 'copied pctW survives memory overwrite');
  assert.deepEqual(record.pctH, [0, 10], 'copied pctH survives memory overwrite');

  // External memory.grow detaches the old buffer; adapter re-reads memory.buffer.
  const growInstance = new WebAssembly.Instance(wasmModule, {});
  const growExports = growInstance.exports;
  const growAdapter = createValueCoreAdapter({ exports: growExports, memory: growExports.memory });
  assertMatrixClose(growAdapter.parseTransform('translate(3px, 4px)'), [1, 0, 0, 1, 3, 4], 'before grow');
  const oldBuffer = growExports.memory.buffer;
  const grewPages = growExports.memory.grow(1);
  assert.ok(grewPages > 0, 'memory.grow must succeed');
  assert.notEqual(growExports.memory.buffer, oldBuffer, 'grow detaches previous buffer');
  assertMatrixClose(growAdapter.parseTransform('translate(5px, 6px)'), [1, 0, 0, 1, 5, 6], 'after grow');
  assertMatrixClose(growAdapter.parseTransform('rotate(90deg)'), [0, 1, -1, 0, 0, 0], 'after grow rotate');

  // In-call memory.grow (inside the transform export) still decodes correctly.
  const inCallInstance = new WebAssembly.Instance(wasmModule, {});
  const inCallReal = inCallInstance.exports;
  const growingExports = {
    ...inCallReal,
    memory: inCallReal.memory,
    air_style_value_parse_transform: (...args) => {
      const status = inCallReal.air_style_value_parse_transform(...args) >>> 0;
      inCallReal.memory.grow(1);
      return status;
    },
  };
  const inCallAdapter = createValueCoreAdapter({ exports: growingExports, memory: inCallReal.memory });
  assertMatrixClose(inCallAdapter.parseTransform('rotate(90deg)'), [0, 1, -1, 0, 0, 0], 'in-call grow');

  // Staging a >1 MiB transform input grows memory before writing; the fresh
  // view after air_style_input_ensure must still land in the live buffer.
  const bigInstance = new WebAssembly.Instance(wasmModule, {});
  const bigExports = bigInstance.exports;
  const bigAdapter = createValueCoreAdapter({ exports: bigExports, memory: bigExports.memory });
  const bytesBefore = bigExports.memory.buffer.byteLength;
  const bigText = `scale(2)${' '.repeat(1500000)}`;
  const bigMatrix = bigAdapter.parseTransform(bigText);
  assert.ok(bigExports.memory.buffer.byteLength > bytesBefore, 'staging >1 MiB grew linear memory');
  assertMatrixClose(bigMatrix, [2, 0, 0, 2, 0, 0], 'large input transform after grow');
});

test('KT03 fault injection: wrapped export overrides fail closed with typed errors, never silent success', () => {
  // WebAssembly export properties are non-writable; spread into a plain object
  // and override the specific function.
  const wrapped = { ...realExports, memory: realExports.memory };
  assert.equal(typeof wrapped.air_style_value_parse_transform, 'function');

  // Missing required export -> MISSING_EXPORTS at adapter creation.
  const missing = { ...realExports, memory: realExports.memory };
  delete missing.air_style_value_parse_transform;
  const missingErr = assertTypedError(
    () => createValueCoreAdapter({ exports: missing, memory: realExports.memory }),
    VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
  );
  assert.deepEqual(missingErr.missing, ['air_style_value_parse_transform']);

  // Wrong ABI version -> ABI_MISMATCH.
  const wrongAbi = { ...realExports, memory: realExports.memory, air_style_value_abi_version: () => 2 };
  assertTypedError(
    () => createValueCoreAdapter({ exports: wrongAbi, memory: realExports.memory }),
    VALUE_CORE_ADAPTER_ERROR.ABI_MISMATCH,
  );

  // Memory disagreement between binding.memory and exports.memory -> MEMORY_INVALID.
  const otherExports = freshExports();
  assertTypedError(
    () => createValueCoreAdapter({ exports: realExports, memory: otherExports.memory }),
    VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID,
  );
  assertTypedError(() => createValueCoreAdapter(null), VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS);
  assertTypedError(() => createValueCoreAdapter({ exports: 5, memory: realExports.memory }), VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS);

  // Faulty transform export returning OOB status 11 with matching error slot.
  let faultCalls = 0;
  const oobAdapter = createValueCoreAdapter({
    exports: {
      ...realExports,
      memory: realExports.memory,
      air_style_value_parse_transform: () => {
        faultCalls += 1;
        return 11;
      },
      air_style_value_error_code: () => 11,
    },
    memory: realExports.memory,
  });
  const oobErr = assertTypedError(
    () => oobAdapter.parseTransform('translate(10px, 20px)'),
    VALUE_CORE_ADAPTER_ERROR.OOB,
  );
  assert.equal(oobErr.status, 11);
  assert.equal(oobErr.details.operation, 'parseTransform');
  assert.ok(faultCalls > 0, 'faulty export was invoked');

  // Faulty transform export throwing a trap -> KERNEL_FAILURE with cause.
  const trapAdapter = createValueCoreAdapter({
    exports: {
      ...realExports,
      memory: realExports.memory,
      air_style_value_parse_transform: () => {
        throw new Error('injected transform trap');
      },
    },
    memory: realExports.memory,
  });
  const trapErr = assertTypedError(
    () => trapAdapter.parseTransform('scale(2)'),
    VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
  );
  assert.ok(trapErr.cause instanceof Error);

  // Error slot disagreeing with returned status -> KERNEL_FAILURE.
  const mismatchAdapter = createValueCoreAdapter({
    exports: {
      ...realExports,
      memory: realExports.memory,
      air_style_value_error_code: () => 7,
    },
    memory: realExports.memory,
  });
  assertTypedError(
    () => mismatchAdapter.parseTransform('scale(2)'),
    VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
  );

  // Non-integer status return -> KERNEL_FAILURE.
  const nonIntAdapter = createValueCoreAdapter({
    exports: {
      ...realExports,
      memory: realExports.memory,
      air_style_value_parse_transform: () => 1.5,
    },
    memory: realExports.memory,
  });
  assertTypedError(
    () => nonIntAdapter.parseTransform('scale(2)'),
    VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
  );

  // Staging failure (air_style_input_ensure returns 0) -> KERNEL_FAILURE.
  const stagingZeroAdapter = createValueCoreAdapter({
    exports: {
      ...realExports,
      memory: realExports.memory,
      air_style_input_ensure: () => 0,
    },
    memory: realExports.memory,
  });
  assertTypedError(
    () => stagingZeroAdapter.parseTransform('scale(2)'),
    VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
  );

  // Misaligned staging pointer -> MISALIGNED.
  const stagingMisalignedAdapter = createValueCoreAdapter({
    exports: {
      ...realExports,
      memory: realExports.memory,
      air_style_input_ensure: () => 1245185,
    },
    memory: realExports.memory,
  });
  assertTypedError(
    () => stagingMisalignedAdapter.parseTransform('scale(2)'),
    VALUE_CORE_ADAPTER_ERROR.MISALIGNED,
  );

  // Out-of-bounds result pointer -> OOB.
  const oobPtrAdapter = createValueCoreAdapter({
    exports: {
      ...realExports,
      memory: realExports.memory,
      air_style_value_result_ptr: () => realExports.memory.buffer.byteLength + 16,
    },
    memory: realExports.memory,
  });
  assertTypedError(
    () => oobPtrAdapter.parseTransform('scale(2)'),
    VALUE_CORE_ADAPTER_ERROR.OOB,
  );

  // Wrong record count / stride -> structural KERNEL_FAILURE.
  const badCountAdapter = createValueCoreAdapter({
    exports: {
      ...realExports,
      memory: realExports.memory,
      air_style_value_result_count: () => 0,
    },
    memory: realExports.memory,
  });
  assertTypedError(
    () => badCountAdapter.parseTransform('scale(2)'),
    VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
  );
  const badStrideAdapter = createValueCoreAdapter({
    exports: {
      ...realExports,
      memory: realExports.memory,
      air_style_value_result_stride: () => 16,
    },
    memory: realExports.memory,
  });
  assertTypedError(
    () => badStrideAdapter.parseTransform('scale(2)'),
    VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
  );

  // The real adapter still works after all fault injections (no shared state).
  assertMatrixClose(adapter.parseTransform('scale(2)'), [2, 0, 0, 2, 0, 0], 'real adapter recovered');
});

test('KT03 provider binding: setValueCoreAdapterProvider resolves, caches and restores via try/finally', () => {
  const initial = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider(null);
    assert.equal(getValueCoreAdapterProvider(), null);
    assert.equal(resolveValueCoreAdapter(), null, 'no provider resolves null fail-closed');

    setValueCoreAdapterProvider({ exports: realExports, memory: realExports.memory });
    const first = resolveValueCoreAdapter();
    const second = resolveValueCoreAdapter();
    assert.equal(first, second, 'adapter cached per binding object');
    assert.equal(first.name, 'value-core-adapter');
    assert.equal(first.abiVersion, 1);
    assertMatrixClose(first.parseTransform('translate(7px, 8px)'), [1, 0, 0, 1, 7, 8], 'provider adapter transform');

    // Function providers and direct adapter instances resolve to the same facade.
    setValueCoreAdapterProvider(() => ({ exports: realExports, memory: realExports.memory }));
    assert.equal(resolveValueCoreAdapter().name, 'value-core-adapter');
    setValueCoreAdapterProvider(first);
    assert.equal(resolveValueCoreAdapter(), first);
    setValueCoreAdapterProvider(() => null);
    assert.equal(resolveValueCoreAdapter(), null);

    // Invalid provider shapes throw typed errors, never silently fall back.
    assertTypedError(
      () => setValueCoreAdapterProvider(123),
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    );
    setValueCoreAdapterProvider(() => {
      throw new Error('provider boom');
    });
    assertTypedError(
      () => resolveValueCoreAdapter(),
      VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
    );
    setValueCoreAdapterProvider(() => 42);
    assertTypedError(
      () => resolveValueCoreAdapter(),
      VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
    );
  } finally {
    setValueCoreAdapterProvider(initial);
  }
  assert.equal(getValueCoreAdapterProvider(), initial, 'provider restored in finally');
});

test('KT03 hygiene: adapter source stays kernel-only and determinism across fresh instances', () => {
  // The public adapter is a pure bridge: no imports, no JS parser fallback,
  // no dynamic code generation, LF line endings.
  const source = readFileSync(ADAPTER_SOURCE_PATH, 'utf8');
  assert.equal(source.includes('\r'), false, 'adapter source must be LF');
  assert.equal(/^\s*import\s/m.test(source), false, 'adapter must have no import statements');
  assert.equal(source.includes('new Function('), false, 'no dynamic code generation');
  assert.equal(source.includes('eval('), false, 'no eval');
  // The doc comments may mention the oracle file names; executable code must
  // not import them (checked by the no-import assertion above).
  assert.ok(source.includes('createValueCoreAdapter'));
  assert.ok(source.includes('air_style_value_parse_transform'));

  // Determinism: two fresh instances produce identical raw transform words
  // and identical adapter output for the same inputs.
  const instA = new WebAssembly.Instance(wasmModule, {});
  const instB = new WebAssembly.Instance(wasmModule, {});
  const adapterA = createValueCoreAdapter({ exports: instA.exports, memory: instA.exports.memory });
  const adapterB = createValueCoreAdapter({ exports: instB.exports, memory: instB.exports.memory });
  const inputs = [
    'translate(10px, 20px) rotate(45deg) scale(2)',
    'translate(50%, 10%)',
    'skew(10deg, 20deg)',
    'rotate(0.5turn)',
    'matrix(1.5, -0.25, 0.75, 2.5, -3.125, 4.0625)',
  ];
  for (const text of inputs) {
    const a = directCall(instA.exports, 'air_style_value_parse_transform', text, [16, 16, 0, 0]);
    const b = directCall(instB.exports, 'air_style_value_parse_transform', text, [16, 16, 0, 0]);
    assert.equal(a.status, 0);
    assert.equal(a.status, b.status);
    assert.equal(a.count, b.count);
    assert.equal(a.stride, b.stride);
    assert.deepEqual(
      Array.from(new Uint32Array(instA.exports.memory.buffer, a.resultPtr, 12)),
      Array.from(new Uint32Array(instB.exports.memory.buffer, b.resultPtr, 12)),
      `raw record words deterministic for ${JSON.stringify(text)}`,
    );
    assert.deepEqual(adapterA.parseTransform(text), adapterB.parseTransform(text), `adapter deterministic for ${JSON.stringify(text)}`);
  }

  // Stride constants exported by the adapter match the kernel record layouts.
  assert.equal(VALUE_CORE_STRIDE.length, LENGTH_STRIDE);
  assert.equal(VALUE_CORE_STRIDE.color, COLOR_STRIDE);
  assert.equal(VALUE_CORE_STRIDE.filter, FILTER_STRIDE);
  assert.equal(VALUE_CORE_STRIDE.transform, TRANSFORM_STRIDE);
});

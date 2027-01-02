// M83 / KT30: kernel-only verification suite for the vnode-contract DIRTY
// bitmasks (`mergeDirtyMask`, DIRTY/DIRTY_CLASS_MASK/DIRTY_LEVEL) and the
// platform / ABI / capability contract validators, exercised against the
// committed unified core `crates/audit-core/dist/audit_core.wasm` in this
// worktree (ABI 5, 291 exports = 288 functions + 3 linker objects).
//
// Every expected number below is computed from CSS spec semantics (sRGB
// channel /255, HSL->RGB hue sextants, CSS transform matrices, f32 record
// layout) and asserted as literals with f32 tolerances — never by comparing a
// kernel function to itself. The value path goes through the bound
// value-core adapter (`parseColor`, `parseLength`, `parseTransform`,
// `parseFilterList`, `parseShadowList`, `parseGradient`, `parseClipPath`,
// `parseAnimationShorthand`, `parseTransitionShorthand`), the inline core
// adapter (`parseCssText`, `validateLonghand`, `expandNewProperty`,
// `serializeEntries`, `isDynamic`), the style kernel resolver facade
// (`resolveTree`, `resolveDirty`, `expandDirty`, `getStyleRecordV2`,
// `getComputedBox`, ...), and direct `air_style_value_*` wasm export calls
// with manual ptr/len memory writes.
//
// Negative / fail-closed coverage uses fault-injected export wrappers built as
// plain objects (wasm exports are non-writable/non-configurable, verified in
// test) and asserts typed error codes / non-zero kernel statuses, never
// silent success. The test body exercises only kernel/facade/adapter paths and
// imports no JS oracle parser module (asserted by the hygiene test).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  DIRTY,
  DIRTY_MASK,
  DIRTY_CLASS_MASK,
  DIRTY_LEVEL,
  HOST_INPUT_EVENT_OPTIONAL_FIELDS,
  HOST_INPUT_EVENT_REQUIRED_FIELDS,
  isMask,
  isLevel,
  levelToMask,
  levelToSchedulerMask,
  maskToLevel,
  mergeDirtyMask,
  normalizeDirtyToLevel,
  normalizeDirtyToMask,
  schedulerMaskToLevel,
} from '../../src/air-contracts/vnode-contract.mjs';
import {
  PLATFORM_METHODS,
  validatePlatform,
} from '../../src/air-contracts/platform-contract.mjs';
import {
  AIR_DIR_ENTRY_BYTES,
  AIR_FORMAT_VERSION,
  AIR_HEADER_BYTES,
  AirFormatError,
  SECTION_KIND,
  decodeAirDirectory,
  encodeAirHeader,
  encodeDirEntry,
  validateSectionDirectory,
} from '../../src/air-contracts/abi.mjs';
import { validateAllContracts } from '../../src/air-contracts/validate.mjs';
import {
  STYLE_V2_ENUM,
  STYLE_V2_KIND,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  VALUE_CORE_KERNEL_STATUS,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  resolveValueCoreAdapter,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  STYLE_KERNEL_RESOLVER_ERROR,
  StyleKernelResolverError,
} from '../../src/air-style/kernel-common.mjs';
import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import {
  INLINE_CORE_ADAPTER_ERROR,
  InlineCoreAdapterError,
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  resolveInlineCoreAdapter,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  CAPABILITY_ROUTER_ERROR,
  CORE_CAP_V5,
  CORE_KNOWN_MASK_V5,
  CapabilityRouterError,
  canUseCore,
  capabilityForNamespace,
  describeCapabilities,
  isKnownNamespace,
  isValidCapabilities,
  readCapabilitiesFromExports,
  validateCapabilities,
} from '../../src/air-kernel-core/capability-router.mjs';

const DIST_V5_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const distV5Bytes = new Uint8Array(readFileSync(fileURLToPath(DIST_V5_URL)));
const distV5Module = new WebAssembly.Module(distV5Bytes);
const realExports = new WebAssembly.Instance(distV5Module, {}).exports;
const realMemory = realExports.memory;
const VIEWPORT = Object.freeze({ width: 1000, height: 800 });

let nextNodeId = 1;
function el(tagName, className) {
  return {
    nodeId: nextNodeId++,
    tagName: String(tagName).toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: className === undefined ? '' : className,
    attributes: {},
    style: {},
    flags: 0,
  };
}

function link(parent, child) {
  parent.childNodes.push(child);
  child.parentNode = parent;
  return child;
}

function f32(bits) {
  const dv = new DataView(new ArrayBuffer(4));
  dv.setUint32(0, bits >>> 0, true);
  return dv.getFloat32(0, true);
}

function assertClose(actual, expected, eps = 1e-4, label = '') {
  assert.equal(typeof actual, 'number', `${label}: expected a number, got ${typeof actual}`);
  assert.ok(Number.isFinite(actual), `${label}: expected finite number, got ${actual}`);
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${label}: expected ${expected} +/- ${eps}, got ${actual}`,
  );
}

function assertArrayClose(actual, expected, eps = 1e-4, label = '') {
  assert.equal(actual.length, expected.length, `${label}: array length`);
  for (let i = 0; i < expected.length; i += 1) {
    assertClose(actual[i], expected[i], eps, `${label}[${i}]`);
  }
}

function assertColorClose(actual, expected, eps = 1e-4, label = '') {
  assert.ok(actual && typeof actual === 'object', `${label}: color object expected`);
  assertClose(actual.r, expected.r, eps, `${label}.r`);
  assertClose(actual.g, expected.g, eps, `${label}.g`);
  assertClose(actual.b, expected.b, eps, `${label}.b`);
  assertClose(actual.a, expected.a, eps, `${label}.a`);
}

function apr1FromRules(rules) {
  return encodePrecompiledRules({
    version: 1,
    rules: rules.map((rule, index) => {
      const ast = parseSelectorList(rule.selector);
      return {
        selector: ast,
        declarations: Object.entries(rule.declarations).map(([prop, value]) => ({
          prop,
          value: String(value),
          important: false,
        })),
        media: rule.media === undefined ? null : rule.media,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

// Plain-object export wrapper: wasm exports are non-writable, so fault
// injection must copy them and override specific functions.
function wrapExports(overrides = {}) {
  const wrapped = { memory: realMemory };
  for (const key of Object.keys(realExports)) {
    if (key === 'memory') continue;
    const value = realExports[key];
    wrapped[key] = typeof value === 'function' ? (...args) => value(...args) : value;
  }
  return Object.assign(wrapped, overrides);
}

function isTypedValueError(err, code, status) {
  if (!(err instanceof ValueCoreAdapterError)) return false;
  if (err.code !== code) return false;
  if (status !== undefined && err.status !== status) return false;
  return true;
}

// ---------------------------------------------------------------------------
// 1. vnode-contract DIRTY bitmask semantics
// ---------------------------------------------------------------------------

test('KT30 DIRTY bits, DIRTY_MASK, mergeDirtyMask OR/clip/normalize match the contract', () => {
  assert.equal(Object.isFrozen(DIRTY), true);
  assert.equal(Object.isFrozen(DIRTY_MASK), true);
  assert.deepEqual({ ...DIRTY }, {
    TEXT: 1,
    ATTR: 2,
    CLASS: 4,
    STYLE: 8,
    CHILD_LIST: 16,
    REMOVE: 32,
    SUBTREE: 64,
    PSEUDO_CLASS: 128,
  });
  assert.equal(DIRTY_MASK, 1 | 2 | 4 | 8 | 16 | 32 | 64 | 128);
  assert.equal(DIRTY_MASK, 255);

  // OR merges and clips unknown high bits to the low 8 bits.
  assert.equal(mergeDirtyMask(DIRTY.TEXT, DIRTY.STYLE), 9);
  assert.equal(mergeDirtyMask(DIRTY.CLASS, DIRTY.REMOVE), 36);
  assert.equal(mergeDirtyMask(DIRTY_MASK, DIRTY.CHILD_LIST), 255);
  assert.equal(mergeDirtyMask(0x1000, DIRTY.ATTR), 2);
  assert.equal(mergeDirtyMask(0x1ff, 0), 255);
  assert.equal(mergeDirtyMask(0xff00, 0), 0);
  assert.equal(mergeDirtyMask(2 ** 32 + DIRTY.STYLE, 0), 8);
  assert.equal(mergeDirtyMask(Number.MAX_SAFE_INTEGER, 0), 255);
  // Commutative, idempotent, canonicalizes -0.
  assert.equal(mergeDirtyMask(DIRTY.ATTR, DIRTY.CLASS), mergeDirtyMask(DIRTY.CLASS, DIRTY.ATTR));
  assert.equal(mergeDirtyMask(9, 9), 9);
  const zero = mergeDirtyMask(-0, -0);
  assert.equal(zero, 0);
  assert.equal(Object.is(zero, -0), false);

  // Non-finite / non-number operands throw TypeError; negative / fractional
  // operands throw RangeError (never silently coerced by `| 0`).
  for (const bad of [NaN, Infinity, -Infinity, undefined, null, '8', true, {}, [], 1n]) {
    assert.throws(() => mergeDirtyMask(bad, DIRTY.TEXT), TypeError, `a=${String(bad)}`);
    assert.throws(() => mergeDirtyMask(DIRTY.TEXT, bad), TypeError, `b=${String(bad)}`);
  }
  for (const bad of [-1, -8, -0.5, 0.5, 1.9]) {
    assert.throws(() => mergeDirtyMask(bad, 0), RangeError, `a=${bad}`);
    assert.throws(() => mergeDirtyMask(0, bad), RangeError, `b=${bad}`);
  }

  // Frozen exports reject mutation without desyncing DIRTY_MASK.
  assert.throws(() => { DIRTY.TEXT = 99; }, TypeError);
  assert.equal(DIRTY.TEXT, 1);
  assert.equal(DIRTY_MASK, 255);
});

test('KT30 cross-module DIRTY_CLASS_MASK/DIRTY_LEVEL conversions and declared inputKind', () => {
  assert.deepEqual({ ...DIRTY_CLASS_MASK }, { NONE: 0, LAYOUT: 1, GEOM: 2, FIELD: 4, ALL: 7 });
  assert.deepEqual({ ...DIRTY_LEVEL }, { CLEAN: 0, FIELD: 1, GEOM: 2, LAYOUT: 3 });
  assert.equal(isMask(0), true);
  assert.equal(isMask(7), true);
  assert.equal(isMask(8), false);
  assert.equal(isMask(1.5), false);
  assert.equal(isMask(-1), false);
  assert.equal(isLevel(0), true);
  assert.equal(isLevel(3), true);
  assert.equal(isLevel(4), false);
  assert.equal(isLevel(NaN), false);

  // mask -> level precedence LAYOUT > GEOM > FIELD > CLEAN.
  assert.equal(maskToLevel(0), 0);
  assert.equal(maskToLevel(4), 1);
  assert.equal(maskToLevel(2), 2);
  assert.equal(maskToLevel(1), 3);
  assert.equal(maskToLevel(3), 3);
  assert.equal(maskToLevel(5), 3);
  assert.equal(maskToLevel(6), 2);
  assert.equal(maskToLevel(7), 3);
  // level -> canonical single-channel mask (FIELD=4, GEOM=2, LAYOUT=1).
  assert.deepEqual([0, 1, 2, 3].map(levelToMask), [0, 4, 2, 1]);
  // scheduler-internal mask keeps MASK_FIELD=1, MASK_GEOM=2, MASK_LAYOUT=4.
  assert.deepEqual([0, 1, 2, 3].map(levelToSchedulerMask), [0, 1, 2, 4]);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7].map(schedulerMaskToLevel), [0, 1, 2, 2, 3, 3, 3, 3]);

  // `1` is LAYOUT as a mask but FIELD as a level: inputKind must be explicit
  // and owned by the options object (inherited inputKind is rejected).
  assert.equal(normalizeDirtyToMask(1, { inputKind: 'mask' }), 1);
  assert.equal(normalizeDirtyToMask(1, { inputKind: 'level' }), 4);
  assert.equal(normalizeDirtyToLevel(1, { inputKind: 'mask' }), 3);
  assert.equal(normalizeDirtyToLevel(1, { inputKind: 'level' }), 1);
  assert.throws(() => normalizeDirtyToMask(1, {}), TypeError);
  assert.throws(() => normalizeDirtyToMask(1, Object.create({ inputKind: 'mask' })), TypeError);
  assert.throws(() => normalizeDirtyToMask(8, { inputKind: 'mask' }), RangeError);
  assert.throws(() => normalizeDirtyToLevel(4, { inputKind: 'level' }), RangeError);
  assert.throws(() => maskToLevel(8), RangeError);
  assert.throws(() => levelToMask(-1), RangeError);
});

// ---------------------------------------------------------------------------
// 2. dist ABI surface + platform/ABI/capability validators
// ---------------------------------------------------------------------------

test('KT30 committed dist exports 325 entries (324 fn + 1 memory) with ABI 5 capabilities and namespace ABI versions', () => {
  assert.equal(distV5Bytes[0], 0x00);
  assert.equal(distV5Bytes[1], 0x61);
  assert.equal(distV5Bytes[2], 0x73);
  assert.equal(distV5Bytes[3], 0x6d);
  assert.equal(WebAssembly.Module.imports(distV5Module).length, 0);
  assert.equal(WebAssembly.Module.exports(distV5Module).length, 325);
  const exportNames = Object.keys(realExports);
  assert.equal(exportNames.length, 325);
  const functionNames = exportNames.filter((name) => typeof realExports[name] === 'function');
  assert.equal(functionNames.length, 324);
  assert.deepEqual(
    exportNames.filter((name) => typeof realExports[name] !== 'function').sort(),
    ['memory'],
  );
  assert.ok(exportNames.some((name) => name.startsWith('air_style_extras_')), 'M591 extras exports present');

  assert.equal(realExports.air_core_abi_version(), 5);
  assert.equal(realExports.air_core_capabilities(), 0x7ffffffe);
  assert.equal(realExports.air_core_capabilities(), CORE_KNOWN_MASK_V5);
  assert.equal(realExports.air_style_abi_version(), 1);
  assert.equal(realExports.air_style_value_abi_version(), 1);
  assert.equal(realExports.air_style_inline_abi_version(), 1);
  assert.equal(realExports.air_style_selector_abi_version(), 1);
  assert.equal(realExports.air_style_selector_query_abi_version(), 1);
  assert.equal(realExports.air_layout_abi_version(), 2);
  assert.equal(realExports.air_layout_text_abi_version(), 1);
  assert.equal(realExports.air_render_abi_version(), 3);
  assert.equal(realExports.air_render_group_bounds_abi_version(), 1);
  assert.equal(realExports.air_anim_abi_version(), 1);
  assert.equal(realExports.air_hit_abi_version(), 1);
  assert.equal(realExports.air_svg_abi_version(), 1);
  assert.equal(realExports.air_svg_query_abi_version(), 1);
  assert.equal(realExports.air_arena_handoff_abi_version(), 1);

  // Capability router validates the real mask and routes namespaces.
  assert.equal(validateCapabilities(realExports.air_core_capabilities()), 0x7ffffffe);
  assert.equal(isValidCapabilities(0x7ffffffe), true);
  assert.equal(isValidCapabilities(CORE_CAP_V5.STYLE), true);
  assert.equal(readCapabilitiesFromExports(realExports), 0x7ffffffe);
  assert.equal(CORE_CAP_V5.STYLE, 4);
  assert.equal(CORE_CAP_V5.LAYOUT, 2);
  assert.equal(capabilityForNamespace('style'), CORE_CAP_V5.STYLE);
  assert.equal(canUseCore(0x7ffffffe, 'style'), true);
  assert.equal(canUseCore(0x7ffffffe, 'anim'), true);
  assert.equal(canUseCore(CORE_CAP_V5.LAYOUT, 'style'), false);
  assert.equal(isKnownNamespace('style'), true);
  assert.equal(isKnownNamespace('bogus'), false);
  const described = describeCapabilities(0x7ffffffe);
  assert.equal(described.mask, 0x7ffffffe);
  assert.equal(described.abi, 5);
  assert.deepEqual(described.namespaces, {
    layout: true,
    style: true,
    render: true,
    font: true,
    hit: true,
    svg: true,
    anim: true,
    arena: true,
  });
  assert.equal(described.sharedMemory, true);
  assert.equal(described.zeroCopyArena, true);

  assert.deepEqual(validateAllContracts(), { ok: true, errors: [] });
});

// ---------------------------------------------------------------------------
// 3. Direct wasm export calls (manual ptr/len writes) + memory growth
// ---------------------------------------------------------------------------

test('KT30 direct air_style_value_* calls decode f32 records from manual ptr/len writes', () => {
  const instance = new WebAssembly.Instance(distV5Module, {});
  const ex = instance.exports;
  const memory = ex.memory;

  const colorText = '#0ff8';
  const colorBytes = new TextEncoder().encode(colorText);
  const colorPtr = ex.air_style_input_ensure(colorBytes.length) >>> 0;
  assert.notEqual(colorPtr, 0);
  assert.equal(ex.air_style_input_ptr() >>> 0, colorPtr);
  assert.equal(colorPtr % 4, 0);
  new Uint8Array(memory.buffer, colorPtr, colorBytes.length).set(colorBytes);
  const colorStatus = ex.air_style_value_parse_color(colorPtr, colorBytes.length, 0, 0, 0, 0, 0) >>> 0;
  assert.equal(colorStatus, 0);
  assert.equal(ex.air_style_value_error_code() >>> 0, 0);
  assert.equal(ex.air_style_value_result_count() >>> 0, 1);
  assert.equal(ex.air_style_value_result_stride() >>> 0, 16);
  const colorResultPtr = ex.air_style_value_result_ptr() >>> 0;
  const colorDv = new DataView(memory.buffer, colorResultPtr, 16);
  assert.equal(colorDv.getFloat32(0, true), 0);
  assert.equal(colorDv.getFloat32(4, true), 1);
  assert.equal(colorDv.getFloat32(8, true), 1);
  // 4-digit hex alpha nibble 8 -> 8/15, stored as the exact f32 kernel value.
  assert.equal(colorDv.getFloat32(12, true), Math.fround(8 / 15));
  assertClose(colorDv.getFloat32(12, true), 0.5333333333, 1e-6, 'alpha');

  const lenText = '12.5px';
  const lenBytes = new TextEncoder().encode(lenText);
  const lenPtr = ex.air_style_input_ensure(lenBytes.length) >>> 0;
  new Uint8Array(memory.buffer, lenPtr, lenBytes.length).set(lenBytes);
  assert.equal(ex.air_style_value_parse_length(lenPtr, lenBytes.length) >>> 0, 0);
  assert.equal(ex.air_style_value_result_count() >>> 0, 1);
  assert.equal(ex.air_style_value_result_stride() >>> 0, 16);
  const lenResultPtr = ex.air_style_value_result_ptr() >>> 0;
  const lenDv = new DataView(memory.buffer, lenResultPtr, 16);
  assert.equal(lenDv.getUint32(0, true), 0); // px unit tag
  assert.equal(lenDv.getFloat32(4, true), 12.5);
  assert.equal(lenDv.getUint32(8, true), 0xffffffff); // NO_TEXT expr offset
  assert.equal(lenDv.getUint32(12, true), 0);

  // Invalid input: status 2 (INVALID), error slot agrees, no records.
  const badBytes = new TextEncoder().encode('notacolor');
  const badPtr = ex.air_style_input_ensure(badBytes.length) >>> 0;
  new Uint8Array(memory.buffer, badPtr, badBytes.length).set(badBytes);
  assert.equal(ex.air_style_value_parse_color(badPtr, badBytes.length, 0, 0, 0, 0, 0) >>> 0, 2);
  assert.equal(ex.air_style_value_error_code() >>> 0, 2);
  assert.equal(ex.air_style_value_result_count() >>> 0, 0);

  // Out-of-bounds span (status 11), misaligned pointer (status 12), empty
  // input (status 1): the kernel never returns 0 on invalid spans.
  const memBytes = memory.buffer.byteLength;
  assert.equal(ex.air_style_value_parse_color(colorPtr, memBytes + 4, 0, 0, 0, 0, 0) >>> 0, 11);
  assert.equal(ex.air_style_value_error_code() >>> 0, 11);
  assert.equal(ex.air_style_value_parse_color(colorPtr + 1, colorBytes.length, 0, 0, 0, 0, 0) >>> 0, 12);
  assert.equal(ex.air_style_value_error_code() >>> 0, 12);
  assert.equal(ex.air_style_value_parse_color(colorPtr, 0, 0, 0, 0, 0, 0) >>> 0, 1);
  assert.equal(ex.air_style_value_error_code() >>> 0, 1);
});

test('KT30 memory.grow detaches stale views; refreshed views keep kernel record decoding intact', () => {
  const instance = new WebAssembly.Instance(distV5Module, {});
  const ex = instance.exports;
  const memory = ex.memory;
  const beforeBytes = memory.buffer.byteLength;
  assert.equal(beforeBytes % 65536, 0);
  const staleView = new Uint8Array(memory.buffer, 0, 16);
  assert.equal(staleView.byteLength, 16);

  const previousPages = memory.grow(1);
  assert.equal(previousPages, beforeBytes / 65536);
  assert.equal(memory.buffer.byteLength, beforeBytes + 65536);
  // The pre-growth view is detached; re-reading memory.buffer is mandatory.
  assert.equal(staleView.byteLength, 0);

  const bytes = new TextEncoder().encode('#0ff8');
  const ptr = ex.air_style_input_ensure(bytes.length) >>> 0;
  assert.notEqual(ptr, 0);
  const freshView = new Uint8Array(memory.buffer, ptr, bytes.length);
  assert.equal(freshView.byteLength, bytes.length);
  freshView.set(bytes);
  assert.equal(ex.air_style_value_parse_color(ptr, bytes.length, 0, 0, 0, 0, 0) >>> 0, 0);
  const resultPtr = ex.air_style_value_result_ptr() >>> 0;
  const dv = new DataView(memory.buffer, resultPtr, 16);
  assert.equal(dv.getFloat32(0, true), 0);
  assert.equal(dv.getFloat32(4, true), 1);
  assert.equal(dv.getFloat32(8, true), 1);
  assert.equal(dv.getFloat32(12, true), Math.fround(8 / 15));
});

// ---------------------------------------------------------------------------
// 4. value-core adapter: CSS color / length / transform literals
// ---------------------------------------------------------------------------

test('KT30 value-core adapter parses colors, lengths and transform matrices to spec literals', () => {
  const adapter = createValueCoreAdapter({ exports: realExports, memory: realMemory });

  assertColorClose(adapter.parseColor('#f00'), { r: 1, g: 0, b: 0, a: 1 }, 0, '#f00');
  assertColorClose(adapter.parseColor('#ff000080'), { r: 1, g: 0, b: 0, a: 128 / 255 }, 1e-6, '#ff000080');
  assertColorClose(
    adapter.parseColor('rgb(10 20 30 / 0.4)'),
    { r: 10 / 255, g: 20 / 255, b: 30 / 255, a: 0.4 },
    1e-6,
    'rgb(10 20 30 / 0.4)',
  );
  // HSL -> RGB: hsl(200 60% 40%) = (0.16, 0.48, 0.64); hsl(120 100% 50%) = green.
  assertColorClose(adapter.parseColor('hsl(200 60% 40%)'), { r: 0.16, g: 0.48, b: 0.64, a: 1 }, 1e-6, 'hsl(200 60% 40%)');
  assertColorClose(adapter.parseColor('hsl(120 100% 50%)'), { r: 0, g: 1, b: 0, a: 1 }, 1e-6, 'hsl(120 100% 50%)');
  assertColorClose(adapter.parseColor('hsl(0 100% 50%)'), { r: 1, g: 0, b: 0, a: 1 }, 1e-6, 'hsl(0 100% 50%)');
  assertColorClose(adapter.parseColor('hsl(60 100% 50%)'), { r: 1, g: 1, b: 0, a: 1 }, 1e-6, 'hsl(60 100% 50%)');
  assertColorClose(adapter.parseColor('hsl(180 100% 50%)'), { r: 0, g: 1, b: 1, a: 1 }, 1e-6, 'hsl(180 100% 50%)');
  // Named colors: rebeccapurple = #663399 = (102/255, 51/255, 153/255).
  assertColorClose(adapter.parseColor('rebeccapurple'), { r: 0.4, g: 0.2, b: 0.6, a: 1 }, 1e-6, 'rebeccapurple');
  assertColorClose(adapter.parseColor('goldenrod'), { r: 218 / 255, g: 165 / 255, b: 32 / 255, a: 1 }, 1e-6, 'goldenrod');
  // color-mix(in srgb, red 50%, blue 50%) = (0.5, 0, 0.5, 1).
  assertColorClose(adapter.parseColor('color-mix(in srgb, red 50%, blue 50%)'), { r: 0.5, g: 0, b: 0.5, a: 1 }, 1e-6, 'color-mix');
  assertColorClose(adapter.parseColor('transparent'), { r: 0, g: 0, b: 0, a: 0 }, 0, 'transparent');

  assert.deepEqual(adapter.parseLength('10px'), { value: 10, unit: 'px' });
  assert.deepEqual(adapter.parseLength('2.5em'), { value: 2.5, unit: 'em' });
  assert.deepEqual(adapter.parseLength('50%'), { value: 50, unit: '%' });
  assert.deepEqual(adapter.parseLength('2rem'), { value: 2, unit: 'rem' });
  assert.deepEqual(adapter.parseLength('50vw'), { value: 50, unit: 'vw' });
  assert.deepEqual(adapter.parseLength('auto'), { value: 0, unit: 'auto' });
  assert.deepEqual(adapter.parseLength('calc(10px + 2em)'), {
    value: 0,
    unit: 'calc',
    expression: 'calc(10px + 2em)',
  });

  // CSS transform matrices: matrix(a,b,c,d,e,f).
  assertArrayClose(adapter.parseTransform('translate(10px, 20px)'), [1, 0, 0, 1, 10, 20], 1e-6, 'translate');
  assertArrayClose(adapter.parseTransform('translateX(15px)'), [1, 0, 0, 1, 15, 0], 1e-6, 'translateX');
  // rotate(90deg) = [cos, sin, -sin, cos, 0, 0] = [0, 1, -1, 0, 0, 0].
  assertArrayClose(adapter.parseTransform('rotate(90deg)'), [0, 1, -1, 0, 0, 0], 1e-6, 'rotate(90deg)');
  assertArrayClose(
    adapter.parseTransform('rotate(45deg)'),
    [Math.SQRT1_2, Math.SQRT1_2, -Math.SQRT1_2, Math.SQRT1_2, 0, 0],
    1e-6,
    'rotate(45deg)',
  );
  assertArrayClose(adapter.parseTransform('scale(2, 3)'), [2, 0, 0, 3, 0, 0], 1e-6, 'scale');
  assertArrayClose(adapter.parseTransform('scaleX(3)'), [3, 0, 0, 1, 0, 0], 1e-6, 'scaleX');
  // skew(ax, ay) = [1, tan(ay), tan(ax), 1, 0, 0].
  assertArrayClose(
    adapter.parseTransform('skew(30deg, 10deg)'),
    [1, Math.tan(10 * Math.PI / 180), Math.tan(30 * Math.PI / 180), 1, 0, 0],
    1e-6,
    'skew',
  );
  assertArrayClose(adapter.parseTransform('matrix(1, 2, 3, 4, 5, 6)'), [1, 2, 3, 4, 5, 6], 1e-6, 'matrix');
  // translate(10px, 20px) rotate(90deg): T * R = [0,1,-1,0,10,20].
  assertArrayClose(
    adapter.parseTransform('translate(10px, 20px) rotate(90deg)'),
    [0, 1, -1, 0, 10, 20],
    1e-6,
    'translate+rotate',
  );
  // translate(10px, 20px) scale(2): T * S = [2,0,0,2,10,20].
  assertArrayClose(
    adapter.parseTransform('translate(10px, 20px) scale(2)'),
    [2, 0, 0, 2, 10, 20],
    1e-6,
    'translate+scale',
  );
  // em/rem resolve against parent (10px) / root (20px) font sizes.
  assertArrayClose(
    adapter.parseTransform('translate(1em, 2rem)', { parentFontSize: 10, rootFontSize: 20 }),
    [1, 0, 0, 1, 10, 40],
    1e-6,
    'translate em/rem',
  );
  // Percentage translate stays symbolic: zero matrix + pctW/pctH vectors.
  const pct = adapter.parseTransform('translate(50%, 25%)');
  assertArrayClose(pct.matrix, [1, 0, 0, 1, 0, 0], 1e-6, 'pct matrix');
  assertArrayClose(pct.pctW, [50, 0], 1e-6, 'pctW');
  assertArrayClose(pct.pctH, [0, 25], 1e-6, 'pctH');
});

// ---------------------------------------------------------------------------
// 5. value-core adapter: gradients, shadows, clip-path, easing values
// ---------------------------------------------------------------------------

test('KT30 value-core adapter decodes gradients, shadows, clip-path, easing and timing literals', () => {
  const adapter = createValueCoreAdapter({ exports: realExports, memory: realMemory });

  const grad = adapter.parseGradient('linear-gradient(45deg, #f00 0%, #00f 100%)');
  assert.equal(grad.type, 'linear');
  assertClose(grad.angle, 45, 1e-4, 'gradient angle');
  assert.equal(grad.stops.length, 2);
  assertColorClose(grad.stops[0].color, { r: 1, g: 0, b: 0, a: 1 }, 1e-6, 'stop0 color');
  assertClose(grad.stops[0].position, 0, 1e-6, 'stop0 position');
  assertColorClose(grad.stops[1].color, { r: 0, g: 0, b: 1, a: 1 }, 1e-6, 'stop1 color');
  assertClose(grad.stops[1].position, 1, 1e-6, 'stop1 position');

  const tri = adapter.parseGradient('linear-gradient(90deg, #f00 0%, #0f0 50%, #00f 100%)');
  assert.equal(tri.type, 'linear');
  assertClose(tri.angle, 90, 1e-4, 'tri gradient angle');
  assert.equal(tri.stops.length, 3);
  assertClose(tri.stops[1].position, 0.5, 1e-6, 'mid stop position');
  assertColorClose(tri.stops[1].color, { r: 0, g: 1, b: 0, a: 1 }, 1e-6, 'mid stop color');

  const shadow = adapter.parseShadowList('2px 3px 4px 5px rgba(255, 0, 0, 0.5)');
  assert.equal(shadow.length, 1);
  assertClose(shadow[0].offsetX, 2, 1e-6, 'shadow offsetX');
  assertClose(shadow[0].offsetY, 3, 1e-6, 'shadow offsetY');
  assertClose(shadow[0].blur, 4, 1e-6, 'shadow blur');
  assertClose(shadow[0].spread, 5, 1e-6, 'shadow spread');
  assert.equal(shadow[0].inset, false);
  assertColorClose(shadow[0].color, { r: 1, g: 0, b: 0, a: 0.5 }, 1e-6, 'shadow color');
  const multi = adapter.parseShadowList('1px 2px 3px red, 4px 5px 6px blue');
  assert.equal(multi.length, 2);
  assertClose(multi[1].offsetX, 4, 1e-6, 'shadow2 offsetX');
  assertClose(multi[1].offsetY, 5, 1e-6, 'shadow2 offsetY');
  assertClose(multi[1].blur, 6, 1e-6, 'shadow2 blur');
  assertColorClose(multi[1].color, { r: 0, g: 0, b: 1, a: 1 }, 1e-6, 'shadow2 color');
  const insetShadow = adapter.parseShadowList('inset 1px 2px 3px 4px #000');
  assert.equal(insetShadow[0].inset, true);
  assertClose(insetShadow[0].spread, 4, 1e-6, 'inset shadow spread');

  const insetClip = adapter.parseClipPath('inset(10px 20px 30px 40px)');
  assert.equal(insetClip.type, 'inset');
  assert.deepEqual(insetClip.top, { type: 'length', value: 10, unit: 'px' });
  assert.deepEqual(insetClip.right, { type: 'length', value: 20, unit: 'px' });
  assert.deepEqual(insetClip.bottom, { type: 'length', value: 30, unit: 'px' });
  assert.deepEqual(insetClip.left, { type: 'length', value: 40, unit: 'px' });
  assert.equal(insetClip.round, null);
  const circleClip = adapter.parseClipPath('circle(50% at center)');
  assert.equal(circleClip.type, 'circle');
  assert.deepEqual(circleClip.radius, { type: 'length', value: 50, unit: '%' });
  assert.deepEqual(circleClip.position.x, { type: 'keyword', value: 'center' });
  assert.deepEqual(circleClip.position.y, { type: 'keyword', value: 'center' });
  const polyClip = adapter.parseClipPath('polygon(0% 0%, 100% 0%, 50% 100%)');
  assert.equal(polyClip.type, 'polygon');
  assert.equal(polyClip.fillRule, 'nonzero');
  assert.equal(polyClip.points.length, 3);
  assert.deepEqual(polyClip.points[2], {
    x: { type: 'length', value: 50, unit: '%' },
    y: { type: 'length', value: 100, unit: '%' },
  });

  const anim = adapter.parseAnimationShorthand('2s ease-in fade');
  assert.equal(anim.name, 'fade');
  assertClose(anim.duration, 2, 1e-4, 'anim duration');
  assertClose(anim.delay, 0, 1e-6, 'anim delay');
  assert.equal(anim.timingFunction, 'ease-in');
  assert.equal(anim.iterationCount, 1);
  assert.equal(anim.direction, 'normal');
  assert.equal(anim.fillMode, 'none');
  assert.equal(anim.playState, 'running');
  const stepsAnim = adapter.parseAnimationShorthand('500ms steps(4, end) pulse infinite alternate');
  assert.equal(stepsAnim.name, 'pulse');
  assertClose(stepsAnim.duration, 0.5, 1e-4, 'steps anim duration');
  assert.equal(stepsAnim.timingFunction, 'steps(4, end)');
  assert.equal(stepsAnim.iterationCount, 'infinite');
  assert.equal(stepsAnim.direction, 'alternate');
  const cubicAnim = adapter.parseAnimationShorthand('1s cubic-bezier(0.25, 0.1, 0.25, 1) slide');
  assert.equal(cubicAnim.name, 'slide');
  assert.equal(cubicAnim.timingFunction, 'cubic-bezier(0.25, 0.1, 0.25, 1)');

  const trans = adapter.parseTransitionShorthand('opacity 300ms ease-out 50ms');
  assert.equal(trans.property, 'opacity');
  assertClose(trans.duration, 0.3, 1e-4, 'transition duration');
  assertClose(trans.delay, 0.05, 1e-4, 'transition delay');
  assert.equal(trans.timingFunction, 'ease-out');
  const cubicTrans = adapter.parseTransitionShorthand('transform 250ms cubic-bezier(0.4, 0, 0.2, 1) 100ms');
  assert.equal(cubicTrans.property, 'transform');
  assertClose(cubicTrans.duration, 0.25, 1e-4, 'cubic transition duration');
  assertClose(cubicTrans.delay, 0.1, 1e-4, 'cubic transition delay');
  assert.equal(cubicTrans.timingFunction, 'cubic-bezier(0.4, 0, 0.2, 1)');

  const filters = adapter.parseFilterList('blur(2px) brightness(50%) opacity(0.25)');
  assert.deepEqual(filters.map((f) => f.type), ['blur', 'brightness', 'opacity']);
  assertClose(filters[0].value, 2, 1e-6, 'blur value');
  assertClose(filters[1].value, 0.5, 1e-6, 'brightness value');
  assertClose(filters[2].value, 0.25, 1e-6, 'opacity value');
  assert.deepEqual(adapter.parseFilterList('none'), []);
  assert.deepEqual(adapter.parseFilterList('url(a.svg#f) blur(1px)'), [
    { type: 'url', url: 'a.svg#f' },
    { type: 'blur', value: 1 },
  ]);
});

// ---------------------------------------------------------------------------
// 6. style kernel resolver: computed layout/paint records from dist
// ---------------------------------------------------------------------------

test('KT30 style kernel resolver computes concrete layout, paint and side-table values', () => {
  const rules = [
    {
      selector: '.box',
      declarations: {
        display: 'flex',
        position: 'relative',
        'box-sizing': 'border-box',
        width: '120px',
        height: '60px',
        padding: '8px 12px',
        margin: '4px auto 6px 10px',
        'background-color': '#ff0000',
        color: 'rgb(10, 20, 30)',
        opacity: '0.5',
        'z-index': '7',
        'flex-grow': '2',
        'flex-shrink': '3',
        'flex-basis': '40px',
        order: '5',
        'font-size': '20px',
        'line-height': '30px',
        'font-weight': '700',
        'letter-spacing': '1.5px',
        'font-style': 'italic',
        'text-align': 'center',
        'white-space': 'pre-wrap',
        'border-top-left-radius': '8px',
        'border-top-right-radius': '12px',
        'border-bottom-right-radius': '16px',
        'border-bottom-left-radius': '4px',
        'transform-origin': '25% 75%',
        'object-fit': 'cover',
        'object-position': '25% 75%',
        'clip-path': 'inset(10px 20px 30px 40px)',
        filter: 'blur(2px) brightness(50%)',
        'box-shadow': '2px 3px 4px 5px rgba(255, 0, 0, 0.5)',
        'text-shadow': '1px 1px 2px blue',
        'background-image': 'linear-gradient(45deg, #f00 0%, #00f 100%)',
        'animation-name': 'fade',
        'animation-duration': '2s',
        'animation-delay': '100ms',
        'animation-timing-function': 'cubic-bezier(0.25, 0.1, 0.25, 1)',
        'animation-iteration-count': '3',
        'animation-direction': 'alternate',
        'animation-fill-mode': 'both',
        'animation-play-state': 'paused',
        'transition-property': 'opacity',
        'transition-duration': '300ms',
        'transition-timing-function': 'ease-in-out',
        'transition-delay': '50ms',
        'border-collapse': 'collapse',
        'border-spacing': '2px 4px',
        'table-layout': 'fixed',
        'caption-side': 'bottom',
        'empty-cells': 'hide',
      },
    },
    { selector: '.inner', declarations: { width: '50%' } },
  ];
  const resolver = createStyleKernelResolver({
    core: { exports: realExports, memory: realMemory },
    precompiledRules: apr1FromRules(rules),
  });
  try {
    const root = el('div', 'root');
    const box = link(root, el('div', 'box'));
    const inner = link(box, el('div', 'inner'));
    const snap = resolver.resolveTree(root, { viewport: VIEWPORT });
    assert.equal(snap.nodeCount, 3);
    assert.equal(snap.nodeErrors.length, 0);

    const row = resolver.getStyleRecordV2(box);
    assert.equal(row.length, 128);
    assert.equal(row[STYLE_V2_WORD.SCHEMA_REV] >>> 0, 1);
    assert.equal(row[STYLE_V2_WORD.DISPLAY] >>> 0, STYLE_V2_ENUM.display.flex);
    assert.equal(row[STYLE_V2_WORD.DISPLAY] >>> 0, 5);
    assert.equal(row[STYLE_V2_WORD.POSITION] >>> 0, STYLE_V2_ENUM.position.relative);
    assert.equal(row[STYLE_V2_WORD.BOX_SIZING] >>> 0, STYLE_V2_ENUM.boxSizing['border-box']);
    assert.equal(row[STYLE_V2_WORD.WIDTH_UNIT] >>> 0, STYLE_V2_UNIT.px);
    assert.equal(f32(row[STYLE_V2_WORD.WIDTH_VALUE]), 120);
    assert.equal(row[STYLE_V2_WORD.HEIGHT_UNIT] >>> 0, STYLE_V2_UNIT.px);
    assert.equal(f32(row[STYLE_V2_WORD.HEIGHT_VALUE]), 60);
    assert.equal(f32(row[STYLE_V2_WORD.PADDING_TOP_VALUE]), 8);
    assert.equal(f32(row[STYLE_V2_WORD.PADDING_RIGHT_VALUE]), 12);
    assert.equal(f32(row[STYLE_V2_WORD.PADDING_BOTTOM_VALUE]), 8);
    assert.equal(f32(row[STYLE_V2_WORD.PADDING_LEFT_VALUE]), 12);
    assert.equal(f32(row[STYLE_V2_WORD.MARGIN_TOP_VALUE]), 4);
    assert.equal(row[STYLE_V2_WORD.MARGIN_RIGHT_UNIT] >>> 0, STYLE_V2_UNIT.autoKeyword);
    assert.equal(f32(row[STYLE_V2_WORD.MARGIN_BOTTOM_VALUE]), 6);
    assert.equal(f32(row[STYLE_V2_WORD.MARGIN_LEFT_VALUE]), 10);
    assert.equal(row[STYLE_V2_WORD.FLEX_GROW_KIND] >>> 0, STYLE_V2_KIND.scalar.value);
    assert.equal(f32(row[STYLE_V2_WORD.FLEX_GROW_VALUE]), 2);
    assert.equal(f32(row[STYLE_V2_WORD.FLEX_SHRINK_VALUE]), 3);
    assert.equal(row[STYLE_V2_WORD.FLEX_BASIS_UNIT] >>> 0, STYLE_V2_UNIT.px);
    assert.equal(f32(row[STYLE_V2_WORD.FLEX_BASIS_VALUE]), 40);
    assert.equal(row[STYLE_V2_WORD.ORDER_KIND] >>> 0, STYLE_V2_KIND.order.integer);
    assert.equal(row[STYLE_V2_WORD.ORDER_VALUE] | 0, 5);
    assert.equal(f32(row[STYLE_V2_WORD.FONT_SIZE_VALUE]), 20);
    assert.equal(row[STYLE_V2_WORD.LINE_HEIGHT_KIND] >>> 0, STYLE_V2_KIND.lineHeight.px);
    assert.equal(f32(row[STYLE_V2_WORD.LINE_HEIGHT_VALUE]), 30);
    assert.equal(row[STYLE_V2_WORD.TEXT_ALIGN] >>> 0, STYLE_V2_ENUM.textAlign.center);
    assert.equal(row[STYLE_V2_WORD.WHITE_SPACE] >>> 0, STYLE_V2_ENUM.whiteSpace['pre-wrap']);
    assert.equal(row[STYLE_V2_WORD.Z_INDEX_KIND] >>> 0, STYLE_V2_KIND.zIndex.integer);
    assert.equal(row[STYLE_V2_WORD.Z_INDEX_VALUE] | 0, 7);
    assert.equal(row[STYLE_V2_WORD.OPACITY_KIND] >>> 0, STYLE_V2_KIND.scalar.value);
    assert.equal(f32(row[STYLE_V2_WORD.OPACITY_VALUE]), 0.5);

    // Paint words: #ff0000 background, rgb(10, 20, 30) color, four radii.
    assert.equal(f32(row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R]), 1);
    assert.equal(f32(row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G]), 0);
    assert.equal(f32(row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B]), 0);
    assert.equal(f32(row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A]), 1);
    assertClose(f32(row[STYLE_V2_PAINT_WORD.COLOR_R]), 10 / 255, 1e-6, 'paint color.r');
    assertClose(f32(row[STYLE_V2_PAINT_WORD.COLOR_G]), 20 / 255, 1e-6, 'paint color.g');
    assertClose(f32(row[STYLE_V2_PAINT_WORD.COLOR_B]), 30 / 255, 1e-6, 'paint color.b');
    assert.equal(f32(row[STYLE_V2_PAINT_WORD.COLOR_A]), 1);
    assert.equal(f32(row[STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_LEFT]), 8);
    assert.equal(f32(row[STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_RIGHT]), 12);
    assert.equal(f32(row[STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_RIGHT]), 16);
    assert.equal(f32(row[STYLE_V2_PAINT_WORD.BORDER_RADIUS_BOTTOM_LEFT]), 4);
    assert.equal(f32(row[STYLE_V2_PAINT_WORD.LETTER_SPACING]), 1.5);
    assert.equal(f32(row[STYLE_V2_PAINT_WORD.FONT_WEIGHT]), 700);

    // Inherited vs initial values on the child.
    const childRow = resolver.getStyleRecordV2(inner);
    assert.equal(childRow[STYLE_V2_WORD.WIDTH_UNIT] >>> 0, STYLE_V2_UNIT.percent);
    assert.equal(f32(childRow[STYLE_V2_WORD.WIDTH_VALUE]), 50);
    assert.equal(childRow[STYLE_V2_WORD.DISPLAY] >>> 0, STYLE_V2_ENUM.display.block);
    assert.equal(childRow[STYLE_V2_WORD.POSITION] >>> 0, STYLE_V2_ENUM.position.static);
    assert.equal(childRow[STYLE_V2_WORD.BOX_SIZING] >>> 0, STYLE_V2_ENUM.boxSizing['content-box']);
    assert.equal(f32(childRow[STYLE_V2_WORD.FONT_SIZE_VALUE]), 20);
    assert.equal(f32(childRow[STYLE_V2_PAINT_WORD.FONT_WEIGHT]), 700);
    assert.equal(f32(childRow[STYLE_V2_PAINT_WORD.LETTER_SPACING]), 1.5);
    assertClose(f32(childRow[STYLE_V2_PAINT_WORD.COLOR_R]), 10 / 255, 1e-6, 'child color.r');
    assertClose(f32(childRow[STYLE_V2_PAINT_WORD.COLOR_G]), 20 / 255, 1e-6, 'child color.g');
    assertClose(f32(childRow[STYLE_V2_PAINT_WORD.COLOR_B]), 30 / 255, 1e-6, 'child color.b');
    assert.equal(f32(childRow[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A]), 0);
    assert.equal(childRow[STYLE_V2_WORD.OPACITY_KIND] >>> 0, STYLE_V2_KIND.scalar.value);
    assert.equal(f32(childRow[STYLE_V2_WORD.OPACITY_VALUE]), 1);
    assert.equal(childRow[STYLE_V2_WORD.Z_INDEX_KIND] >>> 0, STYLE_V2_KIND.zIndex.auto);

    const computed = resolver.getComputedBox(box);
    assert.equal(computed.relevant, true);
    assert.equal(computed.objectFit, 'cover');
    assert.equal(computed.objectPosition, '25% 75%');
    assert.equal(computed.clipPath.type, 'inset');
    assert.deepEqual(computed.clipPath.top, { type: 'length', value: 10, unit: 'px' });
    assert.deepEqual(computed.clipPath.left, { type: 'length', value: 40, unit: 'px' });
    assert.deepEqual(computed.filter, [
      { type: 'blur', value: 2 },
      { type: 'brightness', value: 0.5 },
    ]);
    assert.deepEqual(computed.transformOrigin, { x: '25%', y: '75%', z: null });
    assert.equal(computed.fontStyle, 'italic');
    assert.equal(computed.whiteSpace, 'pre-wrap');
    assert.equal(computed.boxShadow.length, 1);
    assert.equal(computed.boxShadow[0].offsetX, 2);
    assert.equal(computed.boxShadow[0].offsetY, 3);
    assert.equal(computed.boxShadow[0].blur, 4);
    assert.equal(computed.boxShadow[0].spread, 5);
    assertColorClose(computed.boxShadow[0].color, { r: 1, g: 0, b: 0, a: 0.5 }, 1e-6, 'boxShadow color');
    assert.equal(computed.textShadow.length, 1);
    assert.equal(computed.textShadow[0].offsetX, 1);
    assert.equal(computed.textShadow[0].offsetY, 1);
    assert.equal(computed.textShadow[0].blur, 2);
    assertColorClose(computed.textShadow[0].color, { r: 0, g: 0, b: 1, a: 1 }, 1e-6, 'textShadow color');
    assert.equal(computed.backgroundLayers.length, 1);
    assert.equal(computed.backgroundLayers[0].type, 'gradient');
    assert.equal(computed.backgroundLayers[0].gradient.type, 'linear');
    assertClose(computed.backgroundLayers[0].gradient.angle, 45, 1e-4, 'layer gradient angle');

    assert.deepEqual(resolver.getTableStyle(box), {
      tableLayout: 'fixed',
      borderCollapse: 'collapse',
      borderSpacing: '2px 4px',
      captionSide: 'bottom',
      emptyCells: 'hide',
    });
    assert.deepEqual(resolver.getMarginAuto(box), { top: false, right: true, bottom: false, left: false });
    assert.equal(resolver.getFlexOrder(box), 5);
    const textStyle = resolver.getTextStyle(box);
    assert.equal(textStyle.fontSize, 20);
    assert.equal(textStyle.lineHeight, 30);
    assert.equal(textStyle.letterSpacing, 1.5);
    assert.equal(textStyle.fontWeight, 700);
    assert.equal(textStyle.textAlign, 'center');
    assert.equal(textStyle.whiteSpace, 'pre-wrap');
    assert.equal(textStyle.fontStyle, 'italic');

    const animStyle = resolver.getAnimationStyle(box);
    assert.equal(animStyle.animations.name, 'fade');
    assertClose(animStyle.animations.duration, 2, 1e-4, 'resolver anim duration');
    assertClose(animStyle.animations.delay, 0.1, 1e-4, 'resolver anim delay');
    assert.equal(animStyle.animations.timingFunction, 'cubic-bezier(0.25, 0.1, 0.25, 1)');
    assert.equal(animStyle.animations.iterationCount, 3);
    assert.equal(animStyle.animations.direction, 'alternate');
    assert.equal(animStyle.animations.fillMode, 'both');
    assert.equal(animStyle.animations.playState, 'paused');
    assert.equal(animStyle.transitions.property, 'opacity');
    assertClose(animStyle.transitions.duration, 0.3, 1e-4, 'resolver transition duration');
    assertClose(animStyle.transitions.delay, 0.05, 1e-4, 'resolver transition delay');
    assert.equal(animStyle.transitions.timingFunction, 'ease-in-out');
  } finally {
    resolver.dispose();
  }
});

// ---------------------------------------------------------------------------
// 7. resolver expandDirty / resolveDirty honor DIRTY masks
// ---------------------------------------------------------------------------

test('KT30 style kernel resolver expandDirty merges DIRTY masks and resolveDirty recomputes only changed nodes', () => {
  const rules = [
    { selector: '.box', declarations: { width: '120px' } },
    { selector: '.alt', declarations: { width: '80px' } },
  ];
  const resolver = createStyleKernelResolver({
    core: { exports: realExports, memory: realMemory },
    precompiledRules: apr1FromRules(rules),
  });
  try {
    const root = el('div', 'root');
    const box = link(root, el('div', 'box'));
    const inner = link(box, el('div', 'inner'));

    // expandDirty: OR same-node masks, clamp zero/non-finite/unknown bits to
    // DIRTY_MASK (255), dedupe nodes, ignore non-node entries.
    const merged = resolver.expandDirty([
      { node: inner, mask: DIRTY.TEXT },
      { node: inner, mask: DIRTY.STYLE },
      { node: box, mask: 0x1000 },
      { node: box, mask: 0 },
      { node: box, mask: NaN },
    ]);
    assert.equal(merged.length, 2);
    assert.equal(merged[0].node, inner);
    assert.equal(merged[0].mask, DIRTY.TEXT | DIRTY.STYLE);
    assert.equal(merged[0].mask, 9);
    assert.equal(merged[1].node, box);
    assert.equal(merged[1].mask, 255);
    assert.deepEqual(resolver.expandDirty([box]).map((r) => r.mask), [255]);
    assert.deepEqual(resolver.expandDirty(null), []);
    assert.equal(resolver.expandDirty([{ node: inner, mask: 3 }, { node: inner, mask: 3 }]).length, 1);

    // First resolve computes all 3 nodes; identical re-resolve is all cache hits.
    const first = resolver.resolveTree(root, { viewport: VIEWPORT });
    assert.equal(first.nodeCount, 3);
    assert.equal(first.recomputedCount, 3);
    assert.equal(first.cacheHitCount, 0);
    assert.deepEqual(first.recomputedNodes.map((n) => n.className), ['root', 'box', 'inner']);
    const second = resolver.resolveTree(root, { viewport: VIEWPORT });
    assert.equal(second.recomputedCount, 0);
    assert.equal(second.cacheHitCount, 3);
    assert.deepEqual(second.recomputedNodes, []);

    // Mutating the child class + resolveDirty recomputes only that node and
    // applies the new .alt width (80px).
    inner.className = 'alt';
    const dirty = resolver.resolveDirty([{ node: inner, mask: DIRTY.STYLE }], { viewport: VIEWPORT });
    assert.equal(dirty.recomputedCount, 1);
    assert.equal(dirty.cacheHitCount, 2);
    assert.deepEqual(dirty.recomputedNodes.map((n) => n.className), ['alt']);
    assert.deepEqual(dirty.nodeErrors, []);
    const row = resolver.getStyleRecordV2(inner);
    assert.equal(row[STYLE_V2_WORD.WIDTH_UNIT] >>> 0, STYLE_V2_UNIT.px);
    assert.equal(f32(row[STYLE_V2_WORD.WIDTH_VALUE]), 80);
  } finally {
    resolver.dispose();
  }
});

// ---------------------------------------------------------------------------
// 8. inline core adapter: CSS text / longhand / serialize concrete values
// ---------------------------------------------------------------------------

test('KT30 inline core adapter parses, validates, expands and serializes CSS declarations', () => {
  const inline = createInlineCoreAdapter({ exports: realExports, memory: realMemory });

  assert.deepEqual(
    inline.parseCssText('color: red; padding: 8px 12px; width: 50%;'),
    [
      ['color', 'red', ''],
      ['paddingTop', '8px', ''],
      ['paddingRight', '12px', ''],
      ['paddingBottom', '8px', ''],
      ['paddingLeft', '12px', ''],
      ['width', '50%', ''],
    ],
  );
  // Invalid declaration is dropped; valid siblings still apply.
  assert.deepEqual(
    inline.parseCssText('color: red; width: bogus; padding: 8px 12px;'),
    [
      ['color', 'red', ''],
      ['paddingTop', '8px', ''],
      ['paddingRight', '12px', ''],
      ['paddingBottom', '8px', ''],
      ['paddingLeft', '12px', ''],
    ],
  );
  assert.deepEqual(inline.parseCssText(''), []);

  assert.equal(inline.validateLonghand('width', '120px'), true);
  assert.equal(inline.validateLonghand('width', '50%'), true);
  assert.equal(inline.validateLonghand('width', 'bogus'), false);
  assert.equal(inline.validateLonghand('color', 'red'), true);
  assert.equal(inline.validateLonghand('color', '#ff0000'), true);
  assert.equal(inline.validateLonghand('color', 'notacolor'), false);
  assert.equal(inline.validateLonghand('opacity', '0.5'), true);
  assert.equal(inline.validateLonghand('display', 'flex'), true);
  assert.equal(inline.validateLonghand('display', 'bogus'), false);
  assert.equal(inline.validateLonghand('border-spacing', '2px 4px'), true);
  assert.equal(inline.validateLonghand('background-size', '100px 50%'), true);
  assert.equal(inline.validateLonghand('transform', 'translate(10px, 20px)'), true);

  assert.deepEqual(inline.expandNewProperty('width', '50%', ''), {
    invalid: false,
    entries: [['width', '50%', '']],
  });
  assert.deepEqual(inline.expandNewProperty('margin', '4px auto', ''), {
    invalid: false,
    entries: [
      ['marginTop', '4px', ''],
      ['marginRight', 'auto', ''],
      ['marginBottom', '4px', ''],
      ['marginLeft', 'auto', ''],
    ],
  });
  assert.deepEqual(inline.expandNewProperty('color', 'red', 'important'), {
    invalid: false,
    entries: [['color', 'red', 'important']],
  });
  assert.deepEqual(inline.expandNewProperty('width', 'bogus', ''), { invalid: true, entries: [] });

  assert.equal(
    inline.serializeEntries([['color', 'red', ''], ['padding', '8px 12px', '']]),
    'color: red; padding-top: 8px; padding-right: 12px; padding-bottom: 8px; padding-left: 12px',
  );
  assert.equal(
    inline.serializeEntries([['color', 'red', 'important'], ['width', '50%', '']]),
    'color: red !important; width: 50%',
  );
  assert.equal(inline.serializeEntries([]), '');
  assert.equal(inline.isDynamic('var(--x)'), true);
  assert.equal(inline.isDynamic('red'), false);
});

// ---------------------------------------------------------------------------
// 9. negative / fail-closed: value adapter + provider bindings
// ---------------------------------------------------------------------------

test('KT30 value-core adapter fails closed with typed errors on invalid CSS and bad bindings', () => {
  const adapter = createValueCoreAdapter({ exports: realExports, memory: realMemory });

  // Non-strict returns null; strict throws typed errors with kernel status.
  assert.equal(adapter.parseColor('not-a-color'), null);
  assert.throws(
    () => adapter.parseColor('not-a-color', { strict: true }),
    (err) => isTypedValueError(err, VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE, VALUE_CORE_KERNEL_STATUS.INVALID),
  );
  assert.equal(adapter.parseLength(''), null);
  assert.throws(
    () => adapter.parseLength('', { strict: true }),
    (err) => isTypedValueError(err, VALUE_CORE_ADAPTER_ERROR.STATUS_EMPTY, VALUE_CORE_KERNEL_STATUS.EMPTY),
  );
  assert.equal(adapter.parseTransform('bogus'), null);
  assert.throws(
    () => adapter.parseTransform('translate(bogus)', { strict: true }),
    (err) => isTypedValueError(err, VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE, 2),
  );
  assert.throws(
    () => adapter.parseFilterList('blur(bogus)', { strict: true }),
    (err) => isTypedValueError(err, VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE, 2),
  );
  assert.throws(
    () => adapter.parseColor(42),
    (err) => isTypedValueError(err, VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID),
  );
  assert.throws(
    () => adapter.parseColor('currentColor', { currentColor: 'notacolor', strict: true }),
    (err) => isTypedValueError(err, VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE, 2),
  );
  assertColorClose(adapter.parseColor('currentColor', { currentColor: 'red' }), { r: 1, g: 0, b: 0, a: 1 }, 1e-6, 'currentColor red');

  // Binding validation fails closed with typed codes.
  assert.throws(
    () => createValueCoreAdapter(null),
    (err) => isTypedValueError(err, VALUE_CORE_ADAPTER_ERROR.INVALID_OPTIONS),
  );
  assert.throws(
    () => createValueCoreAdapter({ exports: wrapExports({ memory: undefined }), memory: undefined }),
    (err) => isTypedValueError(err, VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID),
  );
  assert.throws(
    () => createValueCoreAdapter({ exports: wrapExports({ air_style_value_abi_version: () => 2 }), memory: realMemory }),
    (err) => isTypedValueError(err, VALUE_CORE_ADAPTER_ERROR.ABI_MISMATCH),
  );
  const missingOne = wrapExports();
  delete missingOne.air_style_value_parse_color;
  assert.throws(
    () => createValueCoreAdapter({ exports: missingOne, memory: realMemory }),
    (err) => isTypedValueError(err, VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS),
  );
  const otherMemory = new WebAssembly.Memory({ initial: 1 });
  assert.throws(
    () => createValueCoreAdapter({ exports: realExports, memory: otherMemory }),
    (err) => isTypedValueError(err, VALUE_CORE_ADAPTER_ERROR.MEMORY_INVALID),
  );

  // Provider bind/restore: unbound resolves to null, invalid bindings fail
  // closed on every resolve (cached error, never a silent fallback).
  const priorProvider = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider(null);
    assert.equal(resolveValueCoreAdapter(), null);
    setValueCoreAdapterProvider(adapter);
    assert.equal(resolveValueCoreAdapter(), adapter);
    setValueCoreAdapterProvider(() => null);
    assert.equal(resolveValueCoreAdapter(), null);
    setValueCoreAdapterProvider({
      exports: wrapExports({ air_style_value_abi_version: () => 2 }),
      memory: realMemory,
    });
    assert.throws(
      () => resolveValueCoreAdapter(),
      (err) => isTypedValueError(err, VALUE_CORE_ADAPTER_ERROR.ABI_MISMATCH),
    );
    assert.throws(
      () => resolveValueCoreAdapter(),
      (err) => isTypedValueError(err, VALUE_CORE_ADAPTER_ERROR.ABI_MISMATCH),
    );
  } finally {
    setValueCoreAdapterProvider(priorProvider);
  }
  assert.equal(getValueCoreAdapterProvider(), priorProvider);
});

// ---------------------------------------------------------------------------
// 10. fault-injected export wrappers across adapter / resolver / inline paths
// ---------------------------------------------------------------------------

test('KT30 fault-injected export wrappers surface typed errors (never silent success)', () => {
  // Wasm export properties are non-writable/non-configurable; fault injection
  // must copy into a plain object wrapper.
  const descriptor = Object.getOwnPropertyDescriptor(realExports, 'air_style_value_parse_color');
  assert.equal(descriptor.writable, false);
  assert.equal(descriptor.configurable, false);
  assert.throws(() => { realExports.air_style_value_parse_color = () => 0; }, TypeError);

  // status 11 (OOB) with matching error slot -> typed OOB error.
  const oobAdapter = createValueCoreAdapter({
    exports: wrapExports({
      air_style_value_parse_color: () => 11,
      air_style_value_error_code: () => 11,
    }),
    memory: realMemory,
  });
  assert.throws(
    () => oobAdapter.parseColor('#f00'),
    (err) => isTypedValueError(err, VALUE_CORE_ADAPTER_ERROR.OOB, 11),
  );

  // status 3 (bad UTF-8) -> typed BAD_UTF8 error.
  const badUtf8Adapter = createValueCoreAdapter({
    exports: wrapExports({
      air_style_value_parse_color: () => 3,
      air_style_value_error_code: () => 3,
    }),
    memory: realMemory,
  });
  assert.throws(
    () => badUtf8Adapter.parseColor('#f00'),
    (err) => isTypedValueError(err, VALUE_CORE_ADAPTER_ERROR.BAD_UTF8, 3),
  );

  // Error-slot disagreement -> structural KERNEL_FAILURE (never status 0).
  const disagreeAdapter = createValueCoreAdapter({
    exports: wrapExports({
      air_style_value_parse_color: (...args) => {
        realExports.air_style_value_parse_color(...args);
        return 0;
      },
      air_style_value_error_code: () => 2,
    }),
    memory: realMemory,
  });
  assert.throws(
    () => disagreeAdapter.parseColor('#f00'),
    (err) => isTypedValueError(err, VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE),
  );

  // Throwing export -> typed KERNEL_FAILURE preserving the cause.
  const throwingAdapter = createValueCoreAdapter({
    exports: wrapExports({
      air_style_value_parse_color: () => {
        throw new Error('injected parse_color crash');
      },
    }),
    memory: realMemory,
  });
  assert.throws(
    () => throwingAdapter.parseColor('#f00'),
    (err) => isTypedValueError(err, VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE)
      && err.cause instanceof Error
      && err.cause.message === 'injected parse_color crash',
  );

  // Resolver binding faults: ABI mismatch, missing STYLE capability, missing
  // export, throwing resolve, disposed facade, unsupported terminal methods.
  const rulesApr1 = apr1FromRules([{ selector: '.box', declarations: { width: '120px' } }]);
  const isResolverError = (code) => (err) => err instanceof StyleKernelResolverError && err.code === code;
  assert.throws(
    () => createStyleKernelResolver({
      core: { exports: wrapExports({ air_core_abi_version: () => 4 }), memory: realMemory },
      precompiledRules: rulesApr1,
    }),
    isResolverError(STYLE_KERNEL_RESOLVER_ERROR.KERNEL_REQUIRED),
  );
  assert.throws(
    () => createStyleKernelResolver({
      core: { exports: wrapExports({ air_core_capabilities: () => CORE_CAP_V5.LAYOUT }), memory: realMemory },
      precompiledRules: rulesApr1,
    }),
    isResolverError(STYLE_KERNEL_RESOLVER_ERROR.KERNEL_REQUIRED),
  );
  const missingResolve = wrapExports();
  delete missingResolve.air_style_resolve;
  assert.throws(
    () => createStyleKernelResolver({
      core: { exports: missingResolve, memory: realMemory },
      precompiledRules: rulesApr1,
    }),
    isResolverError(STYLE_KERNEL_RESOLVER_ERROR.KERNEL_REQUIRED),
  );
  assert.throws(
    () => createStyleKernelResolver({ core: 'not-a-binding', precompiledRules: rulesApr1 }),
    isResolverError(STYLE_KERNEL_RESOLVER_ERROR.KERNEL_REQUIRED),
  );
  assert.throws(
    () => createStyleKernelResolver({ core: { exports: realExports, memory: realMemory } }),
    isResolverError(STYLE_KERNEL_RESOLVER_ERROR.RULES_REQUIRED),
  );
  assert.throws(
    () => createStyleKernelResolver({ core: { exports: realExports, memory: realMemory }, precompiledRules: new Uint8Array([1, 2, 3]) }),
    isResolverError(STYLE_KERNEL_RESOLVER_ERROR.RULES_INVALID),
  );

  const throwingResolver = createStyleKernelResolver({
    core: {
      exports: wrapExports({
        air_style_resolve: () => {
          throw new Error('injected resolve crash');
        },
      }),
      memory: realMemory,
    },
    precompiledRules: rulesApr1,
  });
  try {
    const root = el('div', 'root');
    const box = link(root, el('div', 'box'));
    assert.throws(
      () => throwingResolver.resolveTree(root, { viewport: VIEWPORT }),
      isResolverError(STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED),
    );
    assert.throws(
      () => throwingResolver.resolveDirty([{ node: box, mask: 8 }], { viewport: VIEWPORT, root }),
      isResolverError(STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED),
    );
  } finally {
    throwingResolver.dispose();
  }

  const goodResolver = createStyleKernelResolver({
    core: { exports: realExports, memory: realMemory },
    precompiledRules: rulesApr1,
  });
  const root = el('div', 'root');
  const box = link(root, el('div', 'box'));
  try {
    goodResolver.resolveTree(root, { viewport: VIEWPORT });
    assert.throws(() => goodResolver.getBoxExtras(box), isResolverError(STYLE_KERNEL_RESOLVER_ERROR.UNSUPPORTED_METHOD));
    assert.throws(() => goodResolver.getSideTables(box), isResolverError(STYLE_KERNEL_RESOLVER_ERROR.UNSUPPORTED_METHOD));
    assert.throws(() => goodResolver.setRules([]), isResolverError(STYLE_KERNEL_RESOLVER_ERROR.UNSUPPORTED_METHOD));
    assert.throws(() => goodResolver.getTableSpan(box), isResolverError(STYLE_KERNEL_RESOLVER_ERROR.UNSUPPORTED_METHOD));
    assert.throws(() => goodResolver.getCalcLengths(box), isResolverError(STYLE_KERNEL_RESOLVER_ERROR.UNSUPPORTED_METHOD));
  } finally {
    goodResolver.dispose();
  }
  assert.equal(goodResolver.dispose(), false);
  assert.throws(
    () => goodResolver.resolveTree(root, { viewport: VIEWPORT }),
    isResolverError(STYLE_KERNEL_RESOLVER_ERROR.DISPOSED),
  );

  // Inline adapter faults: kernel status 11 -> OUT_OF_BOUNDS, status 2 ->
  // KERNEL_ERROR, ABI mismatch, missing exports, invalid binding.
  const inlineOob = createInlineCoreAdapter({
    exports: wrapExports({
      air_style_inline_validate_longhand: () => 11,
      air_style_inline_error_code: () => 11,
    }),
    memory: realMemory,
  });
  assert.throws(
    () => inlineOob.validateLonghand('width', '10px'),
    (err) => err instanceof InlineCoreAdapterError && err.code === INLINE_CORE_ADAPTER_ERROR.OUT_OF_BOUNDS,
  );
  const inlineStatus2 = createInlineCoreAdapter({
    exports: wrapExports({
      air_style_inline_parse_css_text: () => 2,
      air_style_inline_error_code: () => 2,
    }),
    memory: realMemory,
  });
  assert.throws(
    () => inlineStatus2.parseCssText('color: red;'),
    (err) => err instanceof InlineCoreAdapterError && err.code === INLINE_CORE_ADAPTER_ERROR.KERNEL_ERROR,
  );
  assert.throws(
    () => createInlineCoreAdapter({ exports: wrapExports({ air_style_inline_abi_version: () => 2 }), memory: realMemory }),
    (err) => err instanceof InlineCoreAdapterError && err.code === INLINE_CORE_ADAPTER_ERROR.ABI_MISMATCH,
  );
  assert.throws(
    () => createInlineCoreAdapter({ exports: { memory: realMemory }, memory: realMemory }),
    (err) => err instanceof InlineCoreAdapterError && err.code === INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
  );
  assert.throws(
    () => createInlineCoreAdapter(null),
    (err) => err instanceof InlineCoreAdapterError && err.code === INLINE_CORE_ADAPTER_ERROR.INVALID_OPTIONS,
  );

  // Inline provider bind/restore with try/finally.
  const priorInline = getInlineCoreAdapterProvider();
  const inline = createInlineCoreAdapter({ exports: realExports, memory: realMemory });
  try {
    setInlineCoreAdapterProvider(inline);
    assert.equal(resolveInlineCoreAdapter(), inline);
    setInlineCoreAdapterProvider(null);
    assert.equal(resolveInlineCoreAdapter(), null);
  } finally {
    setInlineCoreAdapterProvider(priorInline);
  }
  assert.equal(getInlineCoreAdapterProvider(), priorInline);
});

// ---------------------------------------------------------------------------
// 11. ABI container + capability router negative cases
// ---------------------------------------------------------------------------

test('KT30 ABI container and capability validators fail closed on malformed input', () => {
  assert.equal(AIR_FORMAT_VERSION, 2);
  assert.equal(AIR_HEADER_BYTES, 16);
  assert.equal(AIR_DIR_ENTRY_BYTES, 24);
  assert.deepEqual(Array.from(encodeAirHeader(1, 0)), [
    0x41, 0x49, 0x52, 0x32, 2, 0, 0, 0, 1, 0, 0, 0, 16, 0, 0, 0,
  ]);
  assert.deepEqual(Array.from(encodeDirEntry({ kind: SECTION_KIND.BLOB, offset: 40, byteLength: 8, itemCount: 0 })), [
    10, 0, 0, 0, 40, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  ]);
  const isAirFormatError = (err) => err instanceof AirFormatError;
  assert.throws(() => encodeDirEntry({ kind: 10, offset: 41, byteLength: 8, itemCount: 0 }), isAirFormatError);
  assert.throws(() => encodeDirEntry(null), isAirFormatError);
  assert.throws(() => encodeAirHeader(-1), isAirFormatError);
  assert.throws(() => encodeAirHeader(1, 0x10000), isAirFormatError);

  assert.deepEqual(validateSectionDirectory([{ kind: SECTION_KIND.BLOB, offset: 40, byteLength: 16, itemCount: 0 }], 64), {
    ok: true,
    errors: [],
  });
  const sectionErrors = (sections, fileLen = 128) => {
    const r = validateSectionDirectory(sections, fileLen);
    assert.equal(r.ok, false);
    return r.errors.join(' ');
  };
  assert.match(
    sectionErrors([{ kind: SECTION_KIND.BLOB, offset: 40, byteLength: 16, itemCount: 0 }, { kind: SECTION_KIND.NODES, offset: 48, byteLength: 8, itemCount: 0 }]),
    /overlap/,
  );
  assert.match(
    sectionErrors([{ kind: SECTION_KIND.BLOB, offset: 40, byteLength: 8, itemCount: 0 }, { kind: SECTION_KIND.BLOB, offset: 48, byteLength: 8, itemCount: 0 }]),
    /duplicates/,
  );
  assert.match(
    sectionErrors([{ kind: 99, offset: 40, byteLength: 8, itemCount: 0 }]),
    /not a known AIR1 v2 SECTION_KIND/,
  );
  assert.match(
    sectionErrors([{ kind: SECTION_KIND.BLOB, offset: 40, byteLength: 8, itemCount: 0, reserved: 1 }]),
    /reserved must be 0/,
  );
  assert.match(
    sectionErrors([{ kind: SECTION_KIND.STRINGS, offset: 40, byteLength: 4, itemCount: 0 }]),
    /too small/,
  );
  assert.match(
    sectionErrors([{ kind: SECTION_KIND.BLOB, offset: 16, byteLength: 8, itemCount: 0 }]),
    /overlaps header\/directory/,
  );
  assert.match(
    sectionErrors([{ kind: SECTION_KIND.BLOB, offset: 41, byteLength: 8, itemCount: 0 }]),
    /not aligned/,
  );
  assert.match(
    sectionErrors([{ kind: SECTION_KIND.NODES, offset: 40, byteLength: 16, itemCount: 1 }]),
    /stride 40/,
  );
  assert.match(
    sectionErrors([{ kind: SECTION_KIND.BLOB, offset: 0xfffffff8, byteLength: 0xffffffff, itemCount: 0 }]),
    /overflow/,
  );
  assert.equal(validateSectionDirectory('not-an-array', 128).ok, false);
  const throwingSection = {
    offset: 40,
    byteLength: 8,
    itemCount: 0,
    get kind() {
      throw new Error('hostile kind getter');
    },
  };
  assert.throws(
    () => validateSectionDirectory([throwingSection], 128),
    (err) => err instanceof AirFormatError
      && err.code === 'AIR_FORMAT_ERROR'
      && /fields must be readable/.test(err.message)
      && err.cause?.message === 'hostile kind getter',
  );
  assert.equal(validateSectionDirectory([{ kind: 'bad', offset: 40, byteLength: 8, itemCount: 0 }], 128).ok, false);

  const buildFile = (entries, totalBytes) => {
    const buf = new Uint8Array(totalBytes);
    buf.set([0x41, 0x49, 0x52, 0x32]);
    const dv = new DataView(buf.buffer);
    dv.setUint16(4, 2, true);
    dv.setUint32(8, entries.length, true);
    dv.setUint32(12, AIR_HEADER_BYTES, true);
    entries.forEach((entry, i) => {
      const base = AIR_HEADER_BYTES + i * AIR_DIR_ENTRY_BYTES;
      dv.setUint32(base, entry.kind, true);
      dv.setUint32(base + 4, entry.offset, true);
      dv.setUint32(base + 8, entry.byteLength, true);
      dv.setUint32(base + 12, entry.itemCount ?? 0, true);
      dv.setUint32(base + 16, entry.aux ?? 0, true);
      dv.setUint32(base + 20, entry.reserved ?? 0, true);
    });
    return buf;
  };
  const goodFile = buildFile([{ kind: SECTION_KIND.BLOB, offset: 40, byteLength: 8 }], 48);
  assert.deepEqual(decodeAirDirectory(goodFile), {
    version: 2,
    flags: 0,
    sectionCount: 1,
    sections: [{ kind: SECTION_KIND.BLOB, offset: 40, byteLength: 8, itemCount: 0, aux: 0 }],
  });
  const badMagic = buildFile([{ kind: SECTION_KIND.BLOB, offset: 40, byteLength: 8 }], 48);
  badMagic[0] = 0;
  assert.throws(() => decodeAirDirectory(badMagic), /bad AIR2 magic/);
  const badVersion = buildFile([{ kind: SECTION_KIND.BLOB, offset: 40, byteLength: 8 }], 48);
  new DataView(badVersion.buffer).setUint16(4, 3, true);
  assert.throws(() => decodeAirDirectory(badVersion), /unsupported AIR format version 3/);
  const badHeaderBytes = buildFile([{ kind: SECTION_KIND.BLOB, offset: 40, byteLength: 8 }], 48);
  new DataView(badHeaderBytes.buffer).setUint32(12, 20, true);
  assert.throws(() => decodeAirDirectory(badHeaderBytes), /headerBytes 20 !== 16/);
  const badReserved = buildFile([{ kind: SECTION_KIND.BLOB, offset: 40, byteLength: 8, reserved: 7 }], 48);
  assert.throws(() => decodeAirDirectory(badReserved), /reserved field must be 0/);
  assert.throws(() => decodeAirDirectory(new Uint8Array(8)), /truncated AIR2 header/);

  // Capability router negatives: reserved bit, unknown bits, non-u32, retired ABI.
  const isRouterError = (code) => (err) => err instanceof CapabilityRouterError && err.code === code;
  assert.throws(
    () => validateCapabilities(0x7fffffff),
    isRouterError(CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES),
  );
  assert.throws(
    () => validateCapabilities(0xffffffff),
    isRouterError(CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES),
  );
  for (const bad of [1.5, -1, NaN, Infinity, '0x7ffffffe', null, undefined, 1n]) {
    assert.throws(
      () => validateCapabilities(bad),
      isRouterError(CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES),
      `caps=${String(bad)}`,
    );
  }
  assert.throws(
    () => validateCapabilities(0x7ffffffe, { abi: 4 }),
    isRouterError(CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS),
  );
  assert.equal(isValidCapabilities(1), false);
  assert.throws(
    () => readCapabilitiesFromExports({}),
    isRouterError(CAPABILITY_ROUTER_ERROR.CAPABILITIES_UNAVAILABLE),
  );
  assert.throws(
    () => readCapabilitiesFromExports({
      air_core_capabilities: () => {
        throw new Error('caps boom');
      },
    }),
    isRouterError(CAPABILITY_ROUTER_ERROR.CAPABILITIES_UNAVAILABLE),
  );
  assert.throws(
    () => readCapabilitiesFromExports({ air_core_capabilities: () => 1 }),
    isRouterError(CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES),
  );
});

// ---------------------------------------------------------------------------
// 12. platform validators + module hygiene / determinism
// ---------------------------------------------------------------------------

test('KT30 platform contract validators and test-module hygiene stay deterministic', () => {
  assert.equal(Object.isFrozen(PLATFORM_METHODS), true);
  assert.deepEqual([...PLATFORM_METHODS], [
    'getScreenCanvas',
    'getWebGL2Context',
    'getViewport',
    'now',
    'requestFrame',
    'cancelFrame',
    'loadFont',
    'rasterizeGlyph',
    'decodeImage',
    'fetchBytes',
    'onInput',
    'onResize',
    'createDocumentShim',
  ]);
  assert.equal(new Set(PLATFORM_METHODS).size, PLATFORM_METHODS.length);

  const full = {};
  for (const name of PLATFORM_METHODS) full[name] = () => null;
  assert.deepEqual(validatePlatform(full), { ok: true, missing: [] });

  const partial = { now: () => 0, getScreenCanvas: () => null, onResize: () => () => {} };
  assert.deepEqual(validatePlatform(partial), {
    ok: false,
    missing: PLATFORM_METHODS.filter((name) => !(name in partial)),
  });

  const throwing = { ...full };
  Object.defineProperty(throwing, 'getViewport', {
    configurable: true,
    get() {
      throw new Error('viewport getter boom');
    },
  });
  let result;
  assert.doesNotThrow(() => {
    result = validatePlatform(throwing);
  });
  assert.deepEqual(result, { ok: false, missing: ['getViewport'] });

  for (const input of [null, undefined, 0, 'host', true, Symbol('p')]) {
    assert.deepEqual(validatePlatform(input), { ok: false, missing: [...PLATFORM_METHODS] });
  }
  const firstMissing = validatePlatform(null).missing;
  const secondMissing = validatePlatform(null).missing;
  assert.notEqual(firstMissing, secondMissing);
  firstMissing.push('EVIL');
  assert.deepEqual(validatePlatform(null).missing, [...PLATFORM_METHODS]);

  // Host input event field lists stay frozen and disjoint.
  assert.equal(Object.isFrozen(HOST_INPUT_EVENT_REQUIRED_FIELDS), true);
  assert.equal(Object.isFrozen(HOST_INPUT_EVENT_OPTIONAL_FIELDS), true);
  assert.deepEqual([...HOST_INPUT_EVENT_REQUIRED_FIELDS], ['type', 'x', 'y', 'button', 'buttons', 'timeStamp']);
  assert.deepEqual(
    HOST_INPUT_EVENT_REQUIRED_FIELDS.filter((f) => HOST_INPUT_EVENT_OPTIONAL_FIELDS.includes(f)),
    [],
  );

  // Module hygiene: this suite is LF-only, deterministic, and its import
  // specifiers are strictly confined to the positive kernel/adapter allowlist.
  const selfSource = readFileSync(fileURLToPath(import.meta.url));
  assert.equal(selfSource.includes(0x0d), false, 'test file must be LF-only (0 CR bytes)');
  const selfText = selfSource.toString('utf8');
  const allowedSelfSpecifiers = new Set([
    'node:test',
    'node:assert/strict',
    'node:fs',
    'node:url',
    '../../src/air-contracts/vnode-contract.mjs',
    '../../src/air-contracts/platform-contract.mjs',
    '../../src/air-contracts/abi.mjs',
    '../../src/air-contracts/validate.mjs',
    '../../src/air-contracts/style-record-v2.mjs',
    '../../src/air-contracts/style-side-tables-core.mjs',
    '../../src/air-style/value-core-adapter.mjs',
    '../../src/air-style/kernel-common.mjs',
    '../../src/air-style/kernel-resolver.mjs',
    '../../src/air-style/selector.mjs',
    '../../tools/air-compiler/precompiled-rules.mjs',
    '../../src/air-vnode/inline-core-adapter.mjs',
    '../../src/air-kernel-core/capability-router.mjs',
  ]);
  const isAllowedSelfSpecifier = (spec) => allowedSelfSpecifiers.has(spec);
  assert.equal(
    isAllowedSelfSpecifier('./evil-external-value-parser.mjs'),
    false,
    'allowlist predicate rejects an external value parser specifier',
  );
  const selfSpecifiers = [...selfText.matchAll(/^import[\s\S]*?from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  assert.deepEqual(
    [...new Set(selfSpecifiers)].sort(),
    [...allowedSelfSpecifiers].sort(),
    'test imports exactly the positive allowlist',
  );
  for (const spec of selfSpecifiers) {
    assert.ok(isAllowedSelfSpecifier(spec), `test has disallowed import "${spec}"`);
  }
  assert.equal(/from\s+['"][^'"]*air-style\/resolver\.mjs['"]/.test(selfText), false, 'no resolver.mjs import');
  const oracleClassName = ['Style', 'Resolver'].join('');
  assert.equal(new RegExp(`\\b${oracleClassName}\\b`).test(selfText), false, 'no oracle resolver class reference');
  assert.equal(selfSource.includes(0x0d), false);

  // Determinism: identical inputs produce identical f32 records on repeat.
  const adapter = createValueCoreAdapter({ exports: realExports, memory: realMemory });
  const firstColor = adapter.parseColor('#0ff8');
  const secondColor = adapter.parseColor('#0ff8');
  assert.deepEqual(secondColor, firstColor);
  assert.equal(secondColor.a, Math.fround(8 / 15));

  const resolver = createStyleKernelResolver({
    core: { exports: realExports, memory: realMemory },
    precompiledRules: apr1FromRules([{ selector: '.box', declarations: { width: '120px' } }]),
  });
  try {
    const root = el('div', 'root');
    link(root, el('div', 'box'));
    resolver.resolveTree(root, { viewport: VIEWPORT });
    const firstRow = Array.from(resolver.getStyleRecordV2(root.childNodes[0]));
    resolver.resolveTree(root, { viewport: VIEWPORT });
    const secondRow = Array.from(resolver.getStyleRecordV2(root.childNodes[0]));
    assert.deepEqual(secondRow, firstRow);
    assert.equal(f32(secondRow[STYLE_V2_WORD.WIDTH_VALUE]), 120);
  } finally {
    resolver.dispose();
  }
});

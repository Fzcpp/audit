/**
 * KT13 kernel-only verification for capability-router.mjs ABI 5.
 *
 * Exercises the committed `crates/audit-core/dist/audit_core.wasm` (322
 * exports = 321 functions + memory, air_core ABI 5,
 * capabilities 0x7ffffffe) directly through:
 *   - the ABI 5 namespace router (`capability-router.mjs`) with the live
 *     wasm `air_core_capabilities()` export and wrong-capability masks;
 *   - the style core adapter (`air-style/style-core-adapter.mjs`) + value-core
 *     adapter (`air-style/value-core-adapter.mjs`) for spec-derived CSS
 *     values (colors, lengths, transforms, filters, transitions, cascade);
 *   - the inline core adapter (`air-vnode/inline-core-adapter.mjs`) for
 *     inline CSS parsing/expansion/serialization;
 *   - the anim kernel adapter (`air-runtime/anim-kernel-adapter.mjs`) for
 *     spec-derived easing curves (linear, ease, ease-in, ease-out,
 *     ease-in-out, cubic-bezier, steps);
 *   - the layout kernel through `createRustLayout` (`air-layout/rust-layout.mjs`)
 *     with the live core binding for concrete geometry;
 *   - direct wasm export calls with manual ptr/len staging and fresh memory
 *     views for the value record ABI.
 *
 * The kernel returns f32 records, so numeric assertions use a tight absolute
 * tolerance (1e-4) against literal spec values computed independently (never
 * comparing a function to itself).
 *
 * Pure Node + WebAssembly, LF only. No retired JS value/resolver module or
 * StyleResolver imports: every assertion goes through the Rust kernel, the
 * facade/adapter, or direct wasm exports.
 */

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  CAPABILITY_ROUTER_ERROR,
  CORE_CAP_V5,
  CORE_KNOWN_MASK_V5,
  CORE_NAMESPACE_CAP_V5,
  CORE_NAMESPACES_V5,
  CapabilityRouterError,
  canUseCore,
  createCapabilityRouter,
  describeCapabilities,
  readCapabilitiesFromExports,
  validateCapabilities,
} from '../../src/air-kernel-core/capability-router.mjs';
import {
  loadCoreWasm,
  CORE_FUNCTION_EXPORT_COUNT_V5,
  CORE_LOADER_ERROR,
  CoreLoaderError,
  validateCoreCapabilities,
  validateCoreExports,
} from '../../src/air-kernel-core/core-loader.mjs';
import {
  STYLE_CORE_ADAPTER_ERROR,
  STYLE_CORE_CAPABILITY,
  StyleCoreAdapterError,
  createStyleCoreAdapter,
} from '../../src/air-style/style-core-adapter.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  resolveValueCoreAdapter,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  INLINE_CORE_ADAPTER_ERROR,
  InlineCoreAdapterError,
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  resolveInlineCoreAdapter,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  ANIM_KERNEL_ERROR,
  AnimKernelAdapterError,
  createAnimKernelAdapter,
  decodeSampleRowFields,
  encodeKey1Keyframes,
  packUst1SideTables,
} from '../../src/air-runtime/anim-kernel-adapter.mjs';
import { createRustLayout, RustLayoutError } from '../../src/air-layout/rust-layout.mjs';
import { encodeTreeV2 as encodeTree } from '../../src/air-style/kernel-tree-encode.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import {
  animationEntry,
  decodeUst1Doc,
  encodeUst1Doc,
  makeStringPool,
  makeStyleRow,
} from '../air-anim-kernel/wasm.mjs';

const DIST_V5_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const WASM_BYTES = new Uint8Array(readFileSync(DIST_V5_URL));
const WASM_MODULE = new WebAssembly.Module(WASM_BYTES);
const REAL_EXPORTS = new WebAssembly.Instance(WASM_MODULE, {}).exports;
const REAL_MEMORY = REAL_EXPORTS.memory;
const CORE = loadCoreWasm({ wasmBytes: WASM_BYTES.slice() });

const F32_EPS = 1e-4;
const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);

function f32FromWord(word) {
  u32Scratch[0] = word >>> 0;
  return f32Scratch[0];
}

function assertClose(actual, expected, label, eps = F32_EPS) {
  assert.equal(typeof actual, 'number', `${label}: expected a number, got ${typeof actual}`);
  assert.ok(Number.isFinite(actual), `${label}: expected a finite number, got ${actual}`);
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${label}: expected ${expected} (+/-${eps}), got ${actual}`,
  );
}

function assertCloseArray(actual, expected, label, eps = F32_EPS) {
  assert.equal(actual.length, expected.length, `${label}: length`);
  for (let i = 0; i < expected.length; i += 1) {
    assertClose(actual[i], expected[i], `${label}[${i}]`, eps);
  }
}

/**
 * Plain-object copy of the immutable wasm exports table with optional
 * overrides. WebAssembly export properties are non-writable and
 * non-configurable, so fault injection must build a fresh object; overrides
 * use defineProperty so deleted/missing exports stay absent.
 */
function wrapExports(overrides = {}) {
  const wrapped = { memory: REAL_MEMORY };
  for (const key of Object.keys(REAL_EXPORTS)) {
    if (key === 'memory') continue;
    Object.defineProperty(wrapped, key, {
      enumerable: true,
      configurable: true,
      writable: true,
      value: REAL_EXPORTS[key],
    });
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete wrapped[key];
      continue;
    }
    Object.defineProperty(wrapped, key, {
      enumerable: true,
      configurable: true,
      writable: true,
      value,
    });
  }
  return wrapped;
}

function bindingFor(overrides) {
  const exports = wrapExports(overrides);
  return { exports, memory: REAL_MEMORY };
}

function coreFor(overrides) {
  const exports = wrapExports(overrides);
  return { exports, memory: REAL_MEMORY };
}

function assertCapabilityError(fn, code, label) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof CapabilityRouterError, `${label}: expected CapabilityRouterError, got ${err && err.name}`);
    assert.equal(err.name, 'CapabilityRouterError', label);
    assert.equal(err.code, code, `${label}: expected ${code}, got ${err.code}`);
    assert.ok(typeof err.message === 'string' && err.message.length > 0, `${label}: message`);
    return true;
  }, label);
}

function assertStyleAdapterError(fn, code, label, check) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof StyleCoreAdapterError, `${label}: expected StyleCoreAdapterError, got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.name, 'StyleCoreAdapterError', label);
    assert.equal(err.code, code, `${label}: expected ${code}, got ${err.code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `${label}: extra check failed`);
    return true;
  }, label);
}

function assertValueAdapterError(fn, code, label, check) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof ValueCoreAdapterError, `${label}: expected ValueCoreAdapterError, got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.name, 'ValueCoreAdapterError', label);
    assert.equal(err.code, code, `${label}: expected ${code}, got ${err.code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `${label}: extra check failed`);
    return true;
  }, label);
}

function assertInlineAdapterError(fn, code, label, check) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof InlineCoreAdapterError, `${label}: expected InlineCoreAdapterError, got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.name, 'InlineCoreAdapterError', label);
    assert.equal(err.code, code, `${label}: expected ${code}, got ${err.code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `${label}: extra check failed`);
    return true;
  }, label);
}

function assertAnimAdapterError(fn, code, label, check) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof AnimKernelAdapterError, `${label}: expected AnimKernelAdapterError, got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.name, 'AnimKernelAdapterError', label);
    assert.equal(err.code, code, `${label}: expected ${code}, got ${err.code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `${label}: extra check failed`);
    return true;
  }, label);
}

function assertLoaderError(fn, code, label, check) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof CoreLoaderError, `${label}: expected CoreLoaderError, got ${err && err.name}`);
    assert.equal(err.name, 'CoreLoaderError', label);
    assert.equal(err.code, code, `${label}: expected ${code}, got ${err.code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `${label}: extra check failed`);
    return true;
  }, label);
}

// ---- DOM-ish element helpers for the style kernel tree encoder -----------

function makeElement(tagName, options = {}) {
  const node = {
    nodeId: options.nodeId === undefined ? 1 : options.nodeId,
    tagName: String(tagName).toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: options.textContent === undefined ? '' : options.textContent,
    className: options.className === undefined ? '' : options.className,
    attributes: options.attributes === undefined ? {} : options.attributes,
    style: {},
    flags: 0,
  };
  if (options.id !== undefined) node.id = options.id;
  for (const child of options.children || []) {
    child.parentNode = node;
    node.childNodes.push(child);
  }
  return node;
}

/** Compile CSS rules to APR1 using the kernel selector parser. */
function rulesToApr1(styleAdapter, rules) {
  return encodePrecompiledRules({
    version: 1,
    rules: rules.map((rule, index) => {
      const ast = styleAdapter.parseSelectorList(rule.selector);
      return {
        selector: ast,
        declarations: Object.entries(rule.declarations).map(([prop, value]) => {
          const important = value.endsWith(' !important');
          return {
            prop,
            value: important ? value.slice(0, -' !important'.length) : value,
            important,
          };
        }),
        media: null,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

// ---- direct wasm value-ABI helpers (manual ptr/len staging) ---------------

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

/**
 * Stage `text` into the shared style input region and return its ptr/len.
 * Re-reads `memory.buffer` after `air_style_input_ensure` because that call
 * may grow memory and detach earlier views.
 */
function stageText(text) {
  const bytes = UTF8_ENCODER.encode(text);
  const ptr = REAL_EXPORTS.air_style_input_ensure(bytes.length) >>> 0;
  assert.notEqual(ptr, 0, `air_style_input_ensure(${bytes.length}) must return a non-null pointer`);
  new Uint8Array(REAL_EXPORTS.memory.buffer, ptr, bytes.length).set(bytes);
  return { ptr, len: bytes.length };
}

function readResultWords(byteLength) {
  const ptr = REAL_EXPORTS.air_style_value_result_ptr() >>> 0;
  assert.notEqual(ptr, 0, 'value result pointer must be non-null after a successful parse');
  return new DataView(REAL_EXPORTS.memory.buffer, ptr, byteLength);
}

// ---- independent cubic-bezier evaluation for spec easing assertions ------

function cubicBezierEval(x1, y1, x2, y2, x) {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 80; i += 1) {
    const u = (lo + hi) / 2;
    const xu = 3 * (1 - u) * (1 - u) * u * x1 + 3 * (1 - u) * u * u * x2 + u * u * u;
    if (xu < x) lo = u;
    else hi = u;
  }
  const u = (lo + hi) / 2;
  return 3 * (1 - u) * (1 - u) * u * y1 + 3 * (1 - u) * u * u * y2 + u * u * u;
}

// ---- provider hygiene ------------------------------------------------------

const INITIAL_VALUE_PROVIDER = getValueCoreAdapterProvider();
const INITIAL_INLINE_PROVIDER = getInlineCoreAdapterProvider();

afterEach(() => {
  setValueCoreAdapterProvider(INITIAL_VALUE_PROVIDER);
  setInlineCoreAdapterProvider(INITIAL_INLINE_PROVIDER);
});

// ---------------------------------------------------------------------------
// 1. ABI 5 namespace routing against the live dist capability probe
// ---------------------------------------------------------------------------

test('KT13 ABI5: dist probe exports abi 5 + capabilities 0x7ffffffe and routes all 8 namespaces', () => {
  assert.equal(Object.keys(REAL_EXPORTS).length, 325);
  const functions = Object.keys(REAL_EXPORTS).filter((key) => typeof REAL_EXPORTS[key] === 'function');
  assert.equal(functions.length, CORE_FUNCTION_EXPORT_COUNT_V5);
  assert.equal(CORE_FUNCTION_EXPORT_COUNT_V5, 324);
  assert.equal(REAL_EXPORTS.air_core_abi_version(), 5);
  assert.equal(REAL_EXPORTS.air_core_capabilities(), 0x7ffffffe);

  // The live export is the router's capability source: no forged mask needed.
  const mask = readCapabilitiesFromExports(REAL_EXPORTS);
  assert.equal(mask, CORE_KNOWN_MASK_V5);
  assert.equal(validateCapabilities(mask), 0x7ffffffe);

  const prefixCounts = {"layout":54,"style":104,"render":101,"font":18,"hit":11,"svg":15,"anim":12,"arena":7};
  for (const ns of CORE_NAMESPACES_V5) {
    assert.equal(canUseCore(REAL_EXPORTS, ns), true, `${ns}: live probe advertises the namespace bit`);
    const prefix = { layout: 'air_layout_', style: 'air_style_', render: 'air_render_', font: 'fs_', hit: 'air_hit_', svg: 'air_svg_', anim: 'air_anim_', arena: 'air_arena_' }[ns];
    const count = functions.filter((name) => name.startsWith(prefix)).length;
    assert.equal(count, prefixCounts[ns], `${ns}: export prefix count drifted`);
  }
  assert.deepEqual(
    functions.filter((name) => name.startsWith('air_core_')).sort(),
    ['air_core_abi_version', 'air_core_capabilities'],
  );

  const router = createCapabilityRouter({
    exports: REAL_EXPORTS,
    coreTables: Object.fromEntries(CORE_NAMESPACES_V5.map((ns) => [ns, { side: 'core', ns }])),
  });
  assert.deepEqual(Object.keys(router).sort(), ['abi', 'canUseCore', 'capabilities', 'coreTables', 'decide', 'describe', 'hasCoreTable', 'mode', 'route', 'routeKind']);
  for (const removed of ['routeLegacy', 'legacyTables', 'hasLegacyTable', 'forceLegacy']) {
    assert.equal(removed in router, false, `router must not expose ${removed}`);
  }
  assert.equal(router.mode(), 'core');
  assert.equal(router.abi, 5);
  assert.equal(router.capabilities, 0x7ffffffe);
  for (const ns of CORE_NAMESPACES_V5) {
    const decision = router.decide(ns);
    assert.equal(decision.known, true, ns);
    assert.equal(decision.route, 'core', ns);
    assert.equal(decision.useCore, true, ns);
    assert.equal(decision.capabilityBit, CORE_NAMESPACE_CAP_V5[ns], ns);
    assert.equal(decision.capabilitySet, true, ns);
    assert.equal(decision.reason, 'capability-bit-set', ns);
    assert.deepEqual(router.route(ns), { side: 'core', ns }, ns);
  }
  // Final-form fail-closed: removed legacy options/route modes never silently activate.
  assertCapabilityError(
    () => createCapabilityRouter({ exports: REAL_EXPORTS, mode: 'legacy' }),
    CAPABILITY_ROUTER_ERROR.INVALID_MODE,
    'explicit legacy mode is rejected',
  );
  assertCapabilityError(
    () => createCapabilityRouter({ exports: REAL_EXPORTS, mode: 'auto' }),
    CAPABILITY_ROUTER_ERROR.INVALID_MODE,
    'removed auto dual-routing mode is rejected',
  );
  assertCapabilityError(
    () => createCapabilityRouter({ exports: REAL_EXPORTS, force: { style: 'legacy' } }),
    CAPABILITY_ROUTER_ERROR.INVALID_MODE,
    'legacy force is rejected',
  );
  const described = describeCapabilities(mask);
  assert.equal(described.abi, 5);
  assert.equal(described.anyNamespace, true);
  assert.equal(described.sharedMemory, true);
  assert.equal(described.zeroCopyArena, true);
  for (const ns of CORE_NAMESPACES_V5) assert.equal(described.namespaces[ns], true, `describe ${ns}`);
});

test('KT13 ABI5: wrong-capability masks route only the advertised namespaces and fail closed on unknown bits', () => {
  // Drop the style + anim bits from the live probe: those namespaces are
  // denied (route null / routeKind null) while the remaining six stay on core.
  const mask = 0x7ffffffe & ~CORE_CAP_V5.STYLE & ~CORE_CAP_V5.ANIM;
  const exportsWithout = wrapExports({ air_core_capabilities: () => mask });
  const router = createCapabilityRouter({
    exports: exportsWithout,
    coreTables: { style: 'core-style', anim: 'core-anim', layout: 'core-layout' },
  });
  assert.equal(router.capabilities, mask);
  assert.equal(router.mode(), 'core');
  assert.equal(router.route('style'), null, 'denied namespace resolves null, no legacy table');
  assert.equal(router.route('anim'), null, 'denied namespace resolves null, no legacy table');
  assert.equal(router.route('layout'), 'core-layout');
  assert.equal(router.canUseCore('style'), false);
  assert.equal(router.canUseCore('anim'), false);
  assert.equal(router.routeKind('style'), null);
  assert.equal(router.routeKind('anim'), null);
  assert.equal(router.routeKind('layout'), 'core');
  assert.equal(router.decide('style').reason, 'capability-bit-clear');
  assert.equal(router.decide('anim').reason, 'capability-bit-clear');
  assert.equal(router.decide('style').capabilitySet, false);
  assert.equal(router.decide('style').route, null);
  assert.equal(router.route('font'), null, 'unregistered namespace returns null');

  // Caller-supplied legacy/force options fail closed and never route or alter decisions.
  assertCapabilityError(
    () => createCapabilityRouter({ exports: exportsWithout, legacyTables: { style: 'legacy-style' } }),
    CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS,
    'legacyTables option is rejected fail-closed',
  );
  assertCapabilityError(
    () => createCapabilityRouter({ exports: exportsWithout, force: { style: 'core' } }),
    CAPABILITY_ROUTER_ERROR.INVALID_MODE,
    'force override option is rejected fail-closed',
  );
  assertCapabilityError(
    () => createCapabilityRouter({ exports: exportsWithout, forceCore: { style: 'core' } }),
    CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS,
    'forceCore option is rejected fail-closed',
  );
  assertCapabilityError(
    () => createCapabilityRouter({ exports: exportsWithout, forceLegacy: { style: 'core' } }),
    CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS,
    'forceLegacy option is rejected fail-closed',
  );
  assertCapabilityError(
    () => createCapabilityRouter({ exports: REAL_EXPORTS, force: { style: 'core' } }),
    CAPABILITY_ROUTER_ERROR.INVALID_MODE,
    'force cannot invent a namespace even with full mask',
  );
  assert.equal(router.canUseCore('style'), false, 'failed force attempt must not change router behavior');

  // Unknown namespace denies without throwing; invalid masks throw typed.
  const live = createCapabilityRouter({ exports: REAL_EXPORTS });
  assert.equal(live.canUseCore('bogus'), false);
  assert.equal(live.decide('bogus').reason, 'unknown-namespace');
  assert.equal(live.route('bogus'), null);

  assertCapabilityError(
    () => createCapabilityRouter({ exports: wrapExports({ air_core_capabilities: () => 0x80000000 }) }),
    CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
    'unknown bit 31 in probe',
  );
  assertCapabilityError(
    () => createCapabilityRouter({ exports: wrapExports({ air_core_capabilities: () => 0x7fffffff }) }),
    CAPABILITY_ROUTER_ERROR.INVALID_CAPABILITIES,
    'reserved bit 0 in probe',
  );
  assertCapabilityError(
    () => createCapabilityRouter({ exports: wrapExports({ air_core_capabilities: () => { throw new Error('cap trap'); } }) }),
    CAPABILITY_ROUTER_ERROR.CAPABILITIES_UNAVAILABLE,
    'throwing capabilities probe',
  );
  assertCapabilityError(
    () => createCapabilityRouter({ exports: wrapExports({ air_core_capabilities: undefined }) }),
    CAPABILITY_ROUTER_ERROR.CAPABILITIES_UNAVAILABLE,
    'missing capabilities export',
  );
  assertCapabilityError(
    () => createCapabilityRouter({ exports: REAL_EXPORTS, abi: 4 }),
    CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS,
    'retired ABI 4 profile',
  );
});

// ---------------------------------------------------------------------------
// 2. Style kernel: cascade + StyleRecord v2 concrete values
// ---------------------------------------------------------------------------

test('KT13 style kernel: cascade specificity/order/!important and concrete StyleRecord v2 f32 words', () => {
  const style = createStyleCoreAdapter({ core: CORE });
  assert.equal(style.mode, 'unified-core');
  assert.equal(style.coreAbiVersion, 5);
  assert.equal(style.abiVersion, 1);
  assert.equal(style.capabilities, 0x7ffffffe);
  assert.equal(style.hasCapability(STYLE_CORE_CAPABILITY.STYLE), true);
  assert.equal(style.hasCapability(STYLE_CORE_CAPABILITY.SHARED_MEMORY), true);
  assert.equal(style.hasCapability(STYLE_CORE_CAPABILITY.RESERVED), false);

  const rules = [
    { selector: 'div.a', declarations: { color: '#00ff00', width: '10px', 'background-color': '#112233' } },
    { selector: '.a', declarations: { color: '#ff0000', width: '20px', 'background-color': '#445566', 'padding-left': '7px' } },
    { selector: '.a', declarations: { 'background-color': '#778899' } },
  ];
  const root = makeElement('div', { className: 'a' });
  const out = style.resolve({
    rules: rulesToApr1(style, rules),
    tree: encodeTree(root, { viewport: { width: 800, height: 600 } }),
    allowNodeErrors: true,
  });
  assert.equal(out.status, 0);
  assert.equal(out.abiVersion, 1);
  assert.equal(out.nodeCount, 1);
  assert.equal(out.errorCount, 0);
  assert.equal(out.records.length, 1);
  const rec = out.records[0];
  assert.equal(rec.length, 128);

  // `div.a` (0,1,1) beats `.a` (0,1,0) on all three declared properties:
  // color green, width 10px, background #112233.
  assert.equal(rec[7], 1, 'width unit = px (STYLE_V2_UNIT.px)');
  assertClose(f32FromWord(rec[8]), 10, 'width value');
  assertCloseArray([93, 94, 95, 96].map((i) => f32FromWord(rec[i])), [0, 1, 0, 1], 'color rgba');
  assertCloseArray(
    [89, 90, 91, 92].map((i) => f32FromWord(rec[i])),
    [0x11 / 255, 0x22 / 255, 0x33 / 255, 1],
    'background-color rgba (#112233 from higher-specificity div.a)',
  );
  assert.equal(rec[33], 1, 'padding-left unit = px');
  assertClose(f32FromWord(rec[34]), 7, 'padding-left value (only .a declares it)');

  // Same-specificity declarations resolve by source order: the later `.b`
  // rule wins the background color.
  const orderRules = [
    { selector: '.b', declarations: { 'background-color': '#111111' } },
    { selector: '.b', declarations: { 'background-color': '#222222' } },
  ];
  const orderRoot = makeElement('span', { className: 'b' });
  const orderOut = style.resolve({
    rules: rulesToApr1(style, orderRules),
    tree: encodeTree(orderRoot, { viewport: { width: 800, height: 600 } }),
    allowNodeErrors: true,
  });
  assert.equal(orderOut.status, 0);
  assertCloseArray(
    [89, 90, 91, 92].map((i) => f32FromWord(orderOut.records[0][i])),
    [0x22 / 255, 0x22 / 255, 0x22 / 255, 1],
    'background-color source order: later same-specificity rule wins (#222222)',
  );

  // !important beats a higher-specificity non-important declaration.
  const importantRules = [
    { selector: '.a', declarations: { color: '#ff0000 !important', width: '10px' } },
    { selector: '#imp', declarations: { color: '#0000ff' } },
  ];
  const importantRoot = makeElement('div', { className: 'a', id: 'imp' });
  const importantOut = style.resolve({
    rules: rulesToApr1(style, importantRules),
    tree: encodeTree(importantRoot, { viewport: { width: 800, height: 600 } }),
    allowNodeErrors: true,
  });
  assert.equal(importantOut.status, 0);
  assertCloseArray(
    [93, 94, 95, 96].map((i) => f32FromWord(importantOut.records[0][i])),
    [1, 0, 0, 1],
    '!important red beats #imp blue',
  );
  assert.equal(importantOut.records[0][7], 1);
  assertClose(f32FromWord(importantOut.records[0][8]), 10, 'width 10px');

  // Kernel selector parser specificity: `div.a` = (0,1,1), `#imp` = (1,0,0).
  const ast = style.parseSelectorList('div.a#b:hover');
  assert.deepEqual(ast.specificity, [1, 2, 1]);
  assert.equal(ast.selectors.length, 1);
});

// ---------------------------------------------------------------------------
// 3. Value kernel: colors, lengths, transforms, filters, transitions
// ---------------------------------------------------------------------------

test('KT13 value kernel: spec-derived CSS colors (hex, rgb/hsl, named, color-mix, currentColor)', () => {
  const value = createValueCoreAdapter({ exports: REAL_EXPORTS, memory: REAL_MEMORY });

  const hex = value.parseColor('#ff8000');
  assertCloseArray([hex.r, hex.g, hex.b, hex.a], [1, 128 / 255, 0, 1], '#ff8000');
  assertClose(value.parseColor('#f00').r, 1, '#f00 r');

  const rgb = value.parseColor('rgb(51 102 153 / 50%)');
  assertCloseArray([rgb.r, rgb.g, rgb.b, rgb.a], [0.2, 0.4, 0.6, 0.5], 'rgb(51 102 153 / 50%)');

  const hsl = value.parseColor('hsl(120, 100%, 25%)');
  assertCloseArray([hsl.r, hsl.g, hsl.b, hsl.a], [0, 0.5, 0, 1], 'hsl(120, 100%, 25%)');

  const named = value.parseColor('rebeccapurple');
  assertCloseArray([named.r, named.g, named.b, named.a], [0.4, 0.2, 0.6, 1], 'rebeccapurple');

  const transparent = value.parseColor('transparent');
  assertCloseArray([transparent.r, transparent.g, transparent.b, transparent.a], [0, 0, 0, 0], 'transparent');

  // currentColor resolves through the caller-supplied colour (CSS Color 4).
  const current = value.parseColor('currentcolor', { currentColor: { r: 1, g: 0, b: 0, a: 1 } });
  assertCloseArray([current.r, current.g, current.b, current.a], [1, 0, 0, 1], 'currentcolor object');
  const currentStr = value.parseColor('currentcolor', { currentColor: '#123456' });
  assertCloseArray(
    [currentStr.r, currentStr.g, currentStr.b, currentStr.a],
    [0x12 / 255, 0x34 / 255, 0x56 / 255, 1],
    'currentcolor string',
  );

  // color-mix(in srgb, #ff0000 35%, transparent): premultiplied 35% red.
  const mix = value.parseColor('color-mix(in srgb, #ff0000 35%, transparent)');
  assertCloseArray([mix.r, mix.g, mix.b, mix.a], [1, 0, 0, 0.35], 'color-mix red 35% transparent');

  // srgb-linear 0.5 -> sRGB transfer: 1.055 * 0.5^(1/2.4) - 0.055 = 0.7353569.
  const linear = value.parseColor('color(srgb-linear 0.5 0 0)');
  assertClose(linear.r, 0.7353569, 'srgb-linear 0.5 -> sRGB', 1e-4);
  assertClose(linear.g, 0, 'srgb-linear 0.5 green');
  assertClose(linear.b, 0, 'srgb-linear 0.5 blue');
});

test('KT13 value kernel: spec-derived lengths (units, calc, auto/none)', () => {
  const value = createValueCoreAdapter({ exports: REAL_EXPORTS, memory: REAL_MEMORY });
  assert.deepEqual(value.parseLength('12.5px'), { value: 12.5, unit: 'px' });
  assert.deepEqual(value.parseLength('2.5em'), { value: 2.5, unit: 'em' });
  assert.deepEqual(value.parseLength('.5rem'), { value: 0.5, unit: 'rem' });
  assert.deepEqual(value.parseLength('-1.5ch'), { value: -1.5, unit: 'ch' });
  assert.deepEqual(value.parseLength('50%'), { value: 50, unit: '%' });
  assert.deepEqual(value.parseLength('3vw'), { value: 3, unit: 'vw' });
  assert.deepEqual(value.parseLength('2vh'), { value: 2, unit: 'vh' });
  assert.deepEqual(value.parseLength('auto'), { value: 0, unit: 'auto' });
  assert.deepEqual(value.parseLength('none'), { value: 0, unit: 'none' });
  assert.deepEqual(value.parseLength('0'), { value: 0, unit: 'px' });
  const calc = value.parseLength('calc(100% - 10px)');
  assert.equal(calc.unit, 'calc');
  assert.equal(calc.value, 0);
  assert.equal(calc.expression, 'calc(100% - 10px)');
  assert.equal(value.parseLength('1pxx'), null, 'invalid unit fails closed as null (non-strict)');
});

test('KT13 value kernel: spec-derived transform matrices (translate/rotate/scale/skewX/matrix/composition)', () => {
  const value = createValueCoreAdapter({ exports: REAL_EXPORTS, memory: REAL_MEMORY });
  const ctx = { parentFontSize: 20, rootFontSize: 16, viewport: { width: 800, height: 600 } };

  assertCloseArray(value.parseTransform('translate(10px, 20px)', ctx), [1, 0, 0, 1, 10, 20], 'translate');
  assertCloseArray(value.parseTransform('translateX(10px)', ctx), [1, 0, 0, 1, 10, 0], 'translateX');
  // em resolves against parent font-size (20px), rem against root (16px).
  assertCloseArray(value.parseTransform('translate(1em, 2rem)', ctx), [1, 0, 0, 1, 20, 32], 'translate em/rem');
  // vw/vh resolve against the viewport (800x600).
  assertCloseArray(value.parseTransform('translate(10vw, 10vh)', ctx), [1, 0, 0, 1, 80, 60], 'translate vw/vh');

  // rotate(90deg) = matrix(cos, sin, -sin, cos, 0, 0) = [0, 1, -1, 0, 0, 0].
  assertCloseArray(value.parseTransform('rotate(90deg)', ctx), [0, 1, -1, 0, 0, 0], 'rotate 90deg');
  assertCloseArray(value.parseTransform('rotate(180deg)', ctx), [-1, 0, 0, -1, 0, 0], 'rotate 180deg');
  assertCloseArray(value.parseTransform('rotate(0.5turn)', ctx), [-1, 0, 0, -1, 0, 0], 'rotate 0.5turn');
  assertCloseArray(value.parseTransform('rotate(100grad)', ctx), [0, 1, -1, 0, 0, 0], 'rotate 100grad');
  const rad = value.parseTransform('rotate(1.5rad)', ctx);
  assertCloseArray(rad, [Math.cos(1.5), Math.sin(1.5), -Math.sin(1.5), Math.cos(1.5), 0, 0], 'rotate 1.5rad');

  assertCloseArray(value.parseTransform('scale(2, 3)', ctx), [2, 0, 0, 3, 0, 0], 'scale(2, 3)');
  assertCloseArray(value.parseTransform('scale(50%)', ctx), [0.5, 0, 0, 0.5, 0, 0], 'scale(50%)');

  // skewX(45deg) = [1, 0, tan45, 1, 0, 0]; skew(10deg, 20deg) = [1, tan20, tan10, 1, 0, 0].
  assertCloseArray(value.parseTransform('skewX(45deg)', ctx), [1, 0, 1, 1, 0, 0], 'skewX 45deg');
  assertCloseArray(
    value.parseTransform('skew(10deg, 20deg)', ctx),
    [1, Math.tan((20 * Math.PI) / 180), Math.tan((10 * Math.PI) / 180), 1, 0, 0],
    'skew(10deg, 20deg)',
  );
  assertCloseArray(value.parseTransform('matrix(1, 2, 3, 4, 5, 6)', ctx), [1, 2, 3, 4, 5, 6], 'matrix()');

  // Composition order: rotate(90deg) translate(10px, 20px) applies translate
  // first in local space -> (tx, ty) = (-20, 10).
  assertCloseArray(
    value.parseTransform('translate(10px, 20px) rotate(90deg)', ctx),
    [0, 1, -1, 0, 10, 20],
    'translate then rotate',
  );
  assertCloseArray(
    value.parseTransform('rotate(90deg) translate(10px, 20px)', ctx),
    [0, 1, -1, 0, -20, 10],
    'rotate then translate',
  );
  assertCloseArray(value.parseTransform('scale(2) translate(10px, 20px)', ctx), [2, 0, 0, 2, 20, 40], 'scale then translate');

  // Percent translate returns { matrix, pctW, pctH } with the px part in matrix.
  const pct = value.parseTransform('translate(50%, 10px)', ctx);
  assertCloseArray(pct.matrix, [1, 0, 0, 1, 0, 10], 'percent translate matrix');
  assertCloseArray(pct.pctW, [50, 0], 'percent translate pctW');
  assertCloseArray(pct.pctH, [0, 0], 'percent translate pctH');

  // Malformed input fails closed.
  assert.equal(value.parseTransform('translate(10px', ctx), null, 'unclosed transform is null (non-strict)');
  assert.equal(value.parseTransform('perspective(100px)', ctx), null, 'unsupported 3D transform is null');
});

test('KT13 value kernel: skewY(theta) yields matrix(1, tan(theta), 0, 1, 0, 0)', () => {
  const value = createValueCoreAdapter({ exports: REAL_EXPORTS, memory: REAL_MEMORY });
  const ctx = { parentFontSize: 16, rootFontSize: 16, viewport: { width: 800, height: 600 } };
  assertCloseArray(
    value.parseTransform('skewY(45deg)', ctx),
    [1, 1, 0, 1, 0, 0],
    'skewY(45deg)',
  );
  assertCloseArray(
    value.parseTransform('skewY(30deg)', ctx),
    [1, Math.tan((30 * Math.PI) / 180), 0, 1, 0, 0],
    'skewY(30deg)',
  );
});

test('KT13 value kernel: spec-derived filter chains and transition shorthand', () => {
  const value = createValueCoreAdapter({ exports: REAL_EXPORTS, memory: REAL_MEMORY });
  const lengthCtx = { lengthCtx: { viewport: { width: 800, height: 600 } } };

  const blur = value.parseFilterList('blur(4px)', lengthCtx);
  assert.deepEqual(blur, [{ type: 'blur', value: 4 }]);

  const brightness = value.parseFilterList('brightness(150%)', lengthCtx);
  assert.deepEqual(brightness, [{ type: 'brightness', value: 1.5 }]);

  const hue = value.parseFilterList('hue-rotate(90deg)', lengthCtx);
  assert.deepEqual(hue, [{ type: 'hue-rotate', value: 90 }]);

  const chain = value.parseFilterList('contrast(50%) saturate(2) grayscale(25%)', lengthCtx);
  assert.deepEqual(chain, [
    { type: 'contrast', value: 0.5 },
    { type: 'saturate', value: 2 },
    { type: 'grayscale', value: 0.25 },
  ]);

  const shadow = value.parseFilterList('drop-shadow(2px 3px 4px rgba(0, 0, 0, 0.5))', lengthCtx);
  assert.equal(shadow.length, 1);
  assert.equal(shadow[0].type, 'drop-shadow');
  assert.equal(shadow[0].offsetX, 2);
  assert.equal(shadow[0].offsetY, 3);
  assert.equal(shadow[0].blur, 4);
  assertCloseArray(
    [shadow[0].color.r, shadow[0].color.g, shadow[0].color.b, shadow[0].color.a],
    [0, 0, 0, 0.5],
    'drop-shadow color',
  );

  assert.deepEqual(value.parseFilterList('none', lengthCtx), [], 'none -> empty chain');
  assert.deepEqual(value.parseFilterList('url(#f)', lengthCtx), [{ type: 'url', url: '#f' }]);

  // Transition shorthand: duration in seconds, delay converted from ms.
  const single = value.parseTransitionShorthand('opacity 0.3s ease');
  assert.equal(single.property, 'opacity');
  assertClose(single.duration, 0.3, 'transition duration');
  assertClose(single.delay, 0, 'transition delay');
  assert.equal(single.timingFunction, 'ease');

  const list = value.parseTransitionShorthand('width 1s linear 0s, height 2s ease-in-out 100ms');
  assert.equal(list.length, 2);
  assert.equal(list[0].property, 'width');
  assertClose(list[0].duration, 1, 'transition[0] duration');
  assert.equal(list[0].timingFunction, 'linear');
  assert.equal(list[1].property, 'height');
  assertClose(list[1].duration, 2, 'transition[1] duration');
  assertClose(list[1].delay, 0.1, 'transition[1] delay (100ms)');
  assert.equal(list[1].timingFunction, 'ease-in-out');
});

// ---------------------------------------------------------------------------
// 4. Inline kernel: CSS text parse/expand/validate/serialize
// ---------------------------------------------------------------------------

test('KT13 inline kernel: CSS declaration parsing, shorthand expansion, validation, serialization', () => {
  const inline = createInlineCoreAdapter({ exports: REAL_EXPORTS, memory: REAL_MEMORY });
  assert.equal(inline.abiVersion, 1);

  const entries = inline.parseCssText('color: #ff0000; margin: 1px 2px; padding: 3px !important; --x: 5');
  assert.deepEqual(entries, [
    ['color', '#ff0000', ''],
    ['marginTop', '1px', ''],
    ['marginRight', '2px', ''],
    ['marginBottom', '1px', ''],
    ['marginLeft', '2px', ''],
    ['paddingTop', '3px', 'important'],
    ['paddingRight', '3px', 'important'],
    ['paddingBottom', '3px', 'important'],
    ['paddingLeft', '3px', 'important'],
    ['--x', '5', ''],
  ]);
  assert.deepEqual(inline.parseCssText(''), [], 'empty input -> no entries');
  assert.deepEqual(inline.parseCssText('not a declaration'), [], 'invalid declaration dropped (CSSOM semantics)');

  assert.equal(inline.validateLonghand('width', '10px'), true);
  assert.equal(inline.validateLonghand('width', 'bogus'), false);
  assert.equal(inline.validateLonghand('color', '#fff'), true);
  assert.equal(inline.validateLonghand('display', 'flex'), true);
  assert.equal(inline.validateLonghand('display', 'bogus'), false);

  const expanded = inline.expandNewProperty('margin', '1px 2px');
  assert.equal(expanded.invalid, false);
  assert.deepEqual(expanded.entries, [
    ['marginTop', '1px', ''],
    ['marginRight', '2px', ''],
    ['marginBottom', '1px', ''],
    ['marginLeft', '2px', ''],
  ]);
  const invalidExpand = inline.expandNewProperty('width', 'bogus');
  assert.equal(invalidExpand.invalid, true);
  assert.deepEqual(invalidExpand.entries, []);

  assert.equal(
    inline.serializeEntries([['color', '#ff0000', ''], ['width', '10px', 'important']]),
    'color: #ff0000; width: 10px !important',
  );
});

// ---------------------------------------------------------------------------
// 5. Anim kernel: spec-derived easing curves + concrete opacity samples
// ---------------------------------------------------------------------------

function sampleOpacityAt({ timing, times }) {
  const adapter = createAnimKernelAdapter({ core: CORE });
  const pool = makeStringPool();
  const doc = {
    animations: [{ entries: [animationEntry(pool, { name: 'k', duration: 2, timing })] }],
    strings: pool.strings,
  };
  const decoded = decodeUst1Doc(encodeUst1Doc(doc));
  const keyframes = encodeKey1Keyframes({
    keyframes: [{
      name: 'k',
      frames: [
        { offset: 0, declarations: { opacity: '0' } },
        { offset: 1, declarations: { opacity: '1' } },
      ],
    }],
  });
  const ust1 = packUst1SideTables(decoded);
  const row = makeStyleRow({ opacity: 0.25, animationsRef: 1 });
  const out = {};
  for (const timeMs of times) {
    const res = adapter.sampleOnce({
      ust1,
      keyframes,
      styleRows: [row],
      nodeRows: [{ nodeId: 1, styleRow: 0 }],
      timeMs,
      flags: 1,
    });
    assert.equal(res.status, 0, `${timing} t=${timeMs} status`);
    out[timeMs] = decodeSampleRowFields(res.rows[0], res.sideTables || decoded).opacity;
  }
  return out;
}

test('KT13 anim kernel: linear/ease/ease-in/ease-out/ease-in-out/cubic-bezier/steps opacity curves', () => {
  const times = [250, 500, 750, 1000, 1500];

  // linear: progress = t / 2000.
  const linear = sampleOpacityAt({ timing: 'linear', times });
  assertClose(linear[250], 0.125, 'linear t=250');
  assertClose(linear[500], 0.25, 'linear t=500');
  assertClose(linear[750], 0.375, 'linear t=750');
  assertClose(linear[1000], 0.5, 'linear t=1000');
  assertClose(linear[1500], 0.75, 'linear t=1500');

  // ease = cubic-bezier(0.25, 0.1, 0.25, 1).
  const ease = sampleOpacityAt({ timing: 'ease', times });
  assertClose(ease[250], cubicBezierEval(0.25, 0.1, 0.25, 1, 0.125), 'ease t=250', 2e-4);
  assertClose(ease[500], cubicBezierEval(0.25, 0.1, 0.25, 1, 0.25), 'ease t=500', 2e-4);
  assertClose(ease[750], cubicBezierEval(0.25, 0.1, 0.25, 1, 0.375), 'ease t=750', 2e-4);
  assertClose(ease[1000], cubicBezierEval(0.25, 0.1, 0.25, 1, 0.5), 'ease t=1000', 2e-4);
  assertClose(ease[1500], cubicBezierEval(0.25, 0.1, 0.25, 1, 0.75), 'ease t=1500', 2e-4);

  // cubic-bezier(0.25, 0.1, 0.25, 1) is identical to the `ease` keyword.
  const cubic = sampleOpacityAt({ timing: 'cubic-bezier(0.25, 0.1, 0.25, 1)', times });
  for (const t of times) assertClose(cubic[t], ease[t], `cubic-bezier == ease at t=${t}`);

  // ease-in = cubic-bezier(0.42, 0, 1, 1).
  const easeIn = sampleOpacityAt({ timing: 'ease-in', times });
  assertClose(easeIn[250], cubicBezierEval(0.42, 0, 1, 1, 0.125), 'ease-in t=250', 2e-4);
  assertClose(easeIn[500], cubicBezierEval(0.42, 0, 1, 1, 0.25), 'ease-in t=500', 2e-4);
  assertClose(easeIn[1000], cubicBezierEval(0.42, 0, 1, 1, 0.5), 'ease-in t=1000', 2e-4);

  // ease-out = cubic-bezier(0, 0, 0.58, 1).
  const easeOut = sampleOpacityAt({ timing: 'ease-out', times });
  assertClose(easeOut[250], cubicBezierEval(0, 0, 0.58, 1, 0.125), 'ease-out t=250', 2e-4);
  assertClose(easeOut[500], cubicBezierEval(0, 0, 0.58, 1, 0.25), 'ease-out t=500', 2e-4);
  assertClose(easeOut[1000], cubicBezierEval(0, 0, 0.58, 1, 0.5), 'ease-out t=1000', 2e-4);

  // ease-in-out = cubic-bezier(0.42, 0, 0.58, 1); symmetric about 0.5.
  const easeInOut = sampleOpacityAt({ timing: 'ease-in-out', times });
  assertClose(easeInOut[250], cubicBezierEval(0.42, 0, 0.58, 1, 0.125), 'ease-in-out t=250', 2e-4);
  assertClose(easeInOut[1000], 0.5, 'ease-in-out midpoint is exactly 0.5', 1e-6);
  assertClose(easeInOut[1500], cubicBezierEval(0.42, 0, 0.58, 1, 0.75), 'ease-in-out t=1500', 2e-4);

  // steps(4, end): jumps at the end of each 1/4 interval.
  const stepEnd = sampleOpacityAt({ timing: 'steps(4, end)', times });
  assertClose(stepEnd[250], 0, 'steps(4,end) t=250');
  assertClose(stepEnd[500], 0.25, 'steps(4,end) t=500');
  assertClose(stepEnd[750], 0.25, 'steps(4,end) t=750');
  assertClose(stepEnd[1000], 0.5, 'steps(4,end) t=1000');
  assertClose(stepEnd[1500], 0.75, 'steps(4,end) t=1500');

  // steps(4, start): jumps at the start of each interval.
  const stepStart = sampleOpacityAt({ timing: 'steps(4, start)', times });
  assertClose(stepStart[250], 0.25, 'steps(4,start) t=250');
  assertClose(stepStart[500], 0.5, 'steps(4,start) t=500');
  assertClose(stepStart[750], 0.5, 'steps(4,start) t=750');
  assertClose(stepStart[1000], 0.75, 'steps(4,start) t=1000');
  assertClose(stepStart[1500], 1, 'steps(4,start) t=1500');
});

// ---------------------------------------------------------------------------
// 6. Layout kernel through the live core binding + createRustLayout: geometry
// ---------------------------------------------------------------------------

test('KT13 layout kernel: live core binding drives createRustLayout with spec box geometry', () => {
  assert.equal(CORE.exports.air_core_abi_version(), 5);
  assert.equal(CORE.capabilities, 0x7ffffffe);
  const described = describeCapabilities(CORE.capabilities);
  for (const ns of CORE_NAMESPACES_V5) {
    assert.equal(described.namespaces[ns], true, `${ns} available`);
    assert.equal(canUseCore(CORE, ns), true, `${ns} canUse`);
  }
  assert.equal(CORE.exports.air_layout_abi_version(), 2);
  assert.equal(CORE.exports.air_style_abi_version(), 1);
  assert.equal(CORE.exports.air_render_abi_version(), 3);
  assert.equal(CORE.exports.air_hit_abi_version(), 1);
  assert.equal(CORE.exports.air_svg_abi_version(), 1);
  assert.equal(CORE.exports.air_anim_abi_version(), 1);
  assert.equal(CORE.exports.air_arena_handoff_abi_version(), 1);

  const engine = createRustLayout({ core: CORE });
  try {
    const caps = engine.getCapabilities();
    assert.equal(caps.wasm.available, true);
    assert.equal(caps.wasm.injected, true);
    assert.deepEqual(caps.wasm.missingExports, []);

    const makeBox = (fields, children = []) => {
      const node = {
        tag: 'DIV',
        nodeType: 1,
        styleRecordV2: encodeStyleRecordV2(fields),
        children,
        childNodes: children,
      };
      return node;
    };
    const layout = (root, viewport) => engine.layoutTree(root, {
      viewport,
      getStyleRecordV2: (node) => node.styleRecordV2 || null,
    });

    // Block container with padding: border-box 300x200 includes the 20px
    // left padding and 10px top padding, so the content box is 280x190
    // offset by (20, 10).
    const parent = makeBox({ display: 'block', width: 300, height: 200, boxSizing: 'border-box', paddingTop: 10, paddingLeft: 20 });
    const child = makeBox({ display: 'block', width: 100, height: 40, marginLeft: 15, marginTop: 7 });
    parent.children.push(child);
    parent.childNodes = parent.children;
    const res = layout(parent, { width: 800, height: 600 });
    const parentBox = res.nodes.get(parent);
    const childBox = res.nodes.get(child);
    assert.equal(parentBox.w, 300);
    assert.equal(parentBox.h, 200);
    assert.equal(parentBox.contentX, 20, 'contentX = padding-left');
    assert.equal(parentBox.contentY, 10, 'contentY = padding-top');
    assert.equal(parentBox.contentW, 280, 'contentW = 300 - paddingLeft (20)');
    assert.equal(parentBox.contentH, 190, 'contentH = 200 - paddingTop (10)');
    // Child starts at content origin + its margins.
    assert.equal(childBox.x, 20 + 15);
    assert.equal(childBox.y, 10 + 7);
    assert.equal(childBox.w, 100);
    assert.equal(childBox.h, 40);

    // Percentage width resolves against the containing block content width.
    const pctParent = makeBox({ display: 'block', width: 400, height: 200 });
    const pctChild = makeBox({ display: 'block', width: { value: 50, unit: '%' }, height: 20 });
    pctParent.children.push(pctChild);
    pctParent.childNodes = pctParent.children;
    const pctRes = layout(pctParent, { width: 800, height: 600 });
    assert.equal(pctRes.nodes.get(pctChild).w, 200, '50% of 400px = 200px');

    // Flex row: second child sits right after the first (100px).
    const flexParent = makeBox({ display: 'flex', width: 300, height: 100 });
    const flexA = makeBox({ display: 'block', width: 100, height: 40 });
    const flexB = makeBox({ display: 'block', width: 120, height: 40 });
    flexParent.children.push(flexA, flexB);
    flexParent.childNodes = flexParent.children;
    const flexRes = layout(flexParent, { width: 800, height: 600 });
    assert.equal(flexRes.nodes.get(flexA).x, 0);
    assert.equal(flexRes.nodes.get(flexB).x, 100, 'flex row: B follows A at x=100');

    // justify-content: space-between: free space 300 - 50 - 50 = 200 goes
    // between the two items, so B lands at x = 250.
    const betweenParent = makeBox({ display: 'flex', justifyContent: 'space-between', width: 300, height: 50 });
    const betweenA = makeBox({ display: 'block', width: 50, height: 20 });
    const betweenB = makeBox({ display: 'block', width: 50, height: 20 });
    betweenParent.children.push(betweenA, betweenB);
    betweenParent.childNodes = betweenParent.children;
    const betweenRes = layout(betweenParent, { width: 800, height: 600 });
    assert.equal(betweenRes.nodes.get(betweenA).x, 0);
    assert.equal(betweenRes.nodes.get(betweenB).x, 250, 'space-between B at 300 - 50 = 250');

    // Horizontal auto margins center a 100px child in a 300px block at x=100.
    const autoParent = makeBox({ display: 'block', width: 300, height: 100 });
    const autoChild = makeBox({ display: 'block', width: 100, height: 20, marginLeft: 'auto', marginRight: 'auto' });
    autoParent.children.push(autoChild);
    autoParent.childNodes = autoParent.children;
    const autoRes = layout(autoParent, { width: 800, height: 600 });
    assert.equal(autoRes.nodes.get(autoChild).x, 100, 'auto margins center child at (300-100)/2');
  } finally {
    engine.dispose();
  }
});

// ---------------------------------------------------------------------------
// 7. Direct wasm value ABI: manual ptr/len staging + fresh memory views
// ---------------------------------------------------------------------------

test('KT13 direct wasm ABI: value parse exports write f32 records at documented ptr/stride', () => {
  // Length: stride 16, [unit u32, value f32, exprOff u32, exprLen u32].
  {
    const span = stageText('12.5px');
    const status = REAL_EXPORTS.air_style_value_parse_length(span.ptr, span.len) >>> 0;
    assert.equal(status, 0);
    assert.equal(REAL_EXPORTS.air_style_value_error_code() >>> 0, 0);
    assert.equal(REAL_EXPORTS.air_style_value_result_count() >>> 0, 1);
    assert.equal(REAL_EXPORTS.air_style_value_result_stride() >>> 0, 16);
    const dv = readResultWords(16);
    assert.equal(dv.getUint32(0, true), 0, 'length unit px = 0');
    assertClose(dv.getFloat32(4, true), 12.5, 'length value f32');
  }

  // Color: stride 16, [r, g, b, a f32].
  {
    const span = stageText('#ff8000');
    const status = REAL_EXPORTS.air_style_value_parse_color(span.ptr, span.len, 0, 0, 0, 0, 0) >>> 0;
    assert.equal(status, 0);
    assert.equal(REAL_EXPORTS.air_style_value_error_code() >>> 0, 0);
    assert.equal(REAL_EXPORTS.air_style_value_result_count() >>> 0, 1);
    assert.equal(REAL_EXPORTS.air_style_value_result_stride() >>> 0, 16);
    const dv = readResultWords(16);
    assertClose(dv.getFloat32(0, true), 1, 'color r');
    assertClose(dv.getFloat32(4, true), 128 / 255, 'color g');
    assertClose(dv.getFloat32(8, true), 0, 'color b');
    assertClose(dv.getFloat32(12, true), 1, 'color a');
  }

  // Transform: stride 48, [m0..m5, pctW0, pctW1, pctH0, pctH1, hasPercent u32, reserved u32].
  {
    const span = stageText('translate(50%, 10px)');
    const status = REAL_EXPORTS.air_style_value_parse_transform(span.ptr, span.len, 16, 16, 800, 600) >>> 0;
    assert.equal(status, 0);
    assert.equal(REAL_EXPORTS.air_style_value_error_code() >>> 0, 0);
    assert.equal(REAL_EXPORTS.air_style_value_result_count() >>> 0, 1);
    assert.equal(REAL_EXPORTS.air_style_value_result_stride() >>> 0, 48);
    const dv = readResultWords(48);
    assertCloseArray([0, 1, 2, 3, 4, 5].map((i) => dv.getFloat32(i * 4, true)), [1, 0, 0, 1, 0, 10], 'transform matrix f32');
    assertCloseArray([6, 7].map((i) => dv.getFloat32(i * 4, true)), [50, 0], 'pctW f32');
    assertCloseArray([8, 9].map((i) => dv.getFloat32(i * 4, true)), [0, 0], 'pctH f32');
    assert.equal(dv.getUint32(40, true), 1, 'hasPercent flag');
    assert.equal(dv.getUint32(44, true), 0, 'reserved word');
  }

  // Filter: stride 44, N records [kind, value, ox, oy, blur, r, g, b, a, urlOff, urlLen].
  {
    const span = stageText('blur(4px) brightness(150%)');
    const status = REAL_EXPORTS.air_style_value_parse_filter(span.ptr, span.len, 0, 0, 0, 1, 16, 16, 800, 600) >>> 0;
    assert.equal(status, 0);
    assert.equal(REAL_EXPORTS.air_style_value_result_count() >>> 0, 2);
    assert.equal(REAL_EXPORTS.air_style_value_result_stride() >>> 0, 44);
    const dv = readResultWords(88);
    assert.equal(dv.getUint32(0, true), 1, 'step0 kind = BLUR');
    assertClose(dv.getFloat32(4, true), 4, 'step0 blur value');
    assert.equal(dv.getUint32(44, true), 2, 'step1 kind = BRIGHTNESS');
    assertClose(dv.getFloat32(48, true), 1.5, 'step1 brightness 150% = 1.5');
  }

  // Invalid CSS returns kernel status 2 and error slot 2 with zero records.
  {
    const span = stageText('1pxx');
    const status = REAL_EXPORTS.air_style_value_parse_length(span.ptr, span.len) >>> 0;
    assert.equal(status, 2, 'invalid length status');
    assert.equal(REAL_EXPORTS.air_style_value_error_code() >>> 0, 2, 'error slot mirrors status');
    assert.equal(REAL_EXPORTS.air_style_value_result_count() >>> 0, 0, 'no records on invalid input');
  }

  // A large ensure call grows memory; views must be re-created afterwards.
  {
    const before = REAL_EXPORTS.memory.buffer;
    const growPtr = REAL_EXPORTS.air_style_input_ensure(8 * 1024 * 1024) >>> 0;
    assert.notEqual(growPtr, 0);
    const after = REAL_EXPORTS.memory.buffer;
    assert.notEqual(before, after, 'air_style_input_ensure(8MiB) grows memory (detaches old buffer)');
    assert.ok(after.byteLength > before.byteLength);
    // Stage again against the new buffer and verify a parse still succeeds.
    const span = stageText('50%');
    const status = REAL_EXPORTS.air_style_value_parse_length(span.ptr, span.len) >>> 0;
    assert.equal(status, 0, 'parse after memory growth succeeds');
    const dv = readResultWords(16);
    assert.equal(dv.getUint32(0, true), 4, 'percent unit = 4');
    assertClose(dv.getFloat32(4, true), 50, 'percent value');
  }
});

// ---------------------------------------------------------------------------
// 8. Provider binding + try/finally restore (value + inline)
// ---------------------------------------------------------------------------

test('KT13 provider hygiene: set*Provider binds real dist adapters and try/finally restores prior state', () => {
  const beforeValue = getValueCoreAdapterProvider();
  const beforeInline = getInlineCoreAdapterProvider();

  try {
    setValueCoreAdapterProvider({ exports: REAL_EXPORTS, memory: REAL_MEMORY });
    setInlineCoreAdapterProvider({ exports: REAL_EXPORTS, memory: REAL_MEMORY });
    const valueAdapter = resolveValueCoreAdapter();
    const inlineAdapter = resolveInlineCoreAdapter();
    assert.ok(valueAdapter !== null, 'value provider resolves to an adapter');
    assert.ok(inlineAdapter !== null, 'inline provider resolves to an adapter');
    assert.equal(resolveValueCoreAdapter(), valueAdapter, 'adapter cached per binding');
    assert.equal(resolveInlineCoreAdapter(), inlineAdapter, 'adapter cached per binding');

    const color = valueAdapter.parseColor('#00ff80');
    assertCloseArray([color.r, color.g, color.b, color.a], [0, 1, 128 / 255, 1], 'provider color');
    assert.deepEqual(inlineAdapter.parseCssText('color: #ff0000'), [['color', '#ff0000', '']]);
    assert.equal(inlineAdapter.validateLonghand('width', '10px'), true);
  } finally {
    setValueCoreAdapterProvider(beforeValue);
    setInlineCoreAdapterProvider(beforeInline);
  }

  assert.equal(getValueCoreAdapterProvider(), beforeValue, 'value provider restored');
  assert.equal(getInlineCoreAdapterProvider(), beforeInline, 'inline provider restored');
  assert.equal(resolveValueCoreAdapter(), null, 'unbound value provider resolves null');
  assert.equal(resolveInlineCoreAdapter(), null, 'unbound inline provider resolves null');
});

// ---------------------------------------------------------------------------
// 9. Negative / fail-closed: wrong capability bits across every adapter
// ---------------------------------------------------------------------------

test('KT13 wrong-cap rejection: missing namespace bits fail closed in style, anim, layout and bootstrap', () => {
  // Style adapter rejects a mask without the style bit (0x4).
  const noStyle = coreFor({ air_core_capabilities: () => 0x7ffffffe & ~CORE_CAP_V5.STYLE });
  assertStyleAdapterError(
    () => createStyleCoreAdapter({ core: noStyle }),
    STYLE_CORE_ADAPTER_ERROR.CAPABILITY_UNSUPPORTED,
    'style adapter without style bit',
    (err) => {
      assert.equal(err.namespace, 'style');
      assert.equal(err.requiredBit, STYLE_CORE_CAPABILITY.STYLE);
      assert.equal(err.details.reason, 'namespace-bit-missing');
    },
  );
  // Wrapper capabilities that disagree with the probe fail closed too.
  assertStyleAdapterError(
    () => createStyleCoreAdapter({ core: { exports: REAL_EXPORTS, memory: REAL_MEMORY, capabilities: 0x7ffffffe & ~CORE_CAP_V5.LAYOUT } }),
    STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
    'style wrapper mask disagrees with probe',
    (err) => err.details.reason === 'wrapper-vs-export',
  );

  // Anim adapter rejects a mask without the anim bit (0x400).
  const noAnim = coreFor({ air_core_capabilities: () => 0x7ffffffe & ~CORE_CAP_V5.ANIM });
  assertAnimAdapterError(
    () => createAnimKernelAdapter({ core: noAnim }),
    ANIM_KERNEL_ERROR.CAPABILITY_MISSING,
    'anim adapter without anim bit',
    (err) => err.details.capabilityBit === CORE_CAP_V5.ANIM,
  );
  // Anim wrapper mask disagreeing with the probe fails closed.
  assertAnimAdapterError(
    () => createAnimKernelAdapter({ core: { exports: REAL_EXPORTS, memory: REAL_MEMORY, capabilities: 0x7ffffffe & ~CORE_CAP_V5.ANIM } }),
    ANIM_KERNEL_ERROR.CAPABILITIES_MISMATCH,
    'anim wrapper mask disagrees with probe',
  );

  // Layout rejects a core whose probe lacks the layout bit (0x2).
  const noLayout = coreFor({ air_core_capabilities: () => 0x7ffffffe & ~CORE_CAP_V5.LAYOUT });
  assert.throws(
    () => {
      const engine = createRustLayout({ core: noLayout });
      try {
        engine.layoutTree(
          { tag: 'DIV', nodeType: 1, styleRecordV2: encodeStyleRecordV2({ display: 'block', width: 10, height: 10 }) },
          { viewport: { width: 100, height: 100 }, getStyleRecordV2: (n) => n.styleRecordV2 || null },
        );
      } finally {
        engine.dispose();
      }
    },
    (err) => {
      assert.ok(err instanceof RustLayoutError, `layout: expected RustLayoutError, got ${err && err.name}`);
      assert.equal(err.code, 'AIR_LAYOUT_CAPABILITY_MISSING');
      assert.equal(err.details.source, 'air_core_capabilities');
      return true;
    },
    'layout rejects mask without layout bit',
  );

  // The router advertises only namespaces whose capability bits are set and
  // rejects unknown namespaces fail-closed.
  const noStyleCore = { exports: wrapExports({ air_core_capabilities: () => 0x7ffffffe & ~CORE_CAP_V5.STYLE }), memory: REAL_MEMORY, capabilities: 0x7ffffffe & ~CORE_CAP_V5.STYLE };
  const router = createCapabilityRouter({ exports: noStyleCore.exports, abi: 5 });
  const described = router.describe();
  assert.equal(described.namespaces.style, false);
  assert.equal(described.namespaces.layout, true);
  assert.equal(router.canUseCore('style'), false);
  assert.equal(router.canUseCore('layout'), true);
  assert.equal(router.decide('style').reason, 'capability-bit-clear');
  assert.equal(canUseCore(noStyleCore.capabilities, 'style'), false);
  assert.equal(canUseCore(noStyleCore.capabilities, 'layout'), true);
  assert.throws(
    () => createCapabilityRouter({ exports: noStyleCore.exports, abi: 5, force: { bogus: true } }),
    (err) => err instanceof CapabilityRouterError && err.code === CAPABILITY_ROUTER_ERROR.INVALID_MODE,
    'router force switch is rejected fail-closed',
  );
  assert.throws(
    () => createCapabilityRouter({ exports: noStyleCore.exports, abi: 5, legacyTables: { style: {} } }),
    (err) => err instanceof CapabilityRouterError && err.code === CAPABILITY_ROUTER_ERROR.INVALID_OPTIONS,
    'router legacyTables option is rejected fail-closed',
  );
});

// ---------------------------------------------------------------------------
// 10. Fault-injected export wrappers: typed errors, never silent success
// ---------------------------------------------------------------------------

test('KT13 fault injection: value adapter maps kernel statuses/throws/malformed output to typed errors', () => {
  // Status 11 (OOB) with a synced error slot maps to VALUE_CORE_ADAPTER_OOB.
  const oob = createValueCoreAdapter(bindingFor({
    air_style_value_parse_length: () => 11,
    air_style_value_error_code: () => 11,
  }));
  assertValueAdapterError(() => oob.parseLength('1px'), VALUE_CORE_ADAPTER_ERROR.OOB, 'status 11 -> OOB', (err) => err.status === 11);

  // Status 12 -> MISALIGNED, 4 -> LIMIT_EXCEEDED, 3 -> BAD_UTF8.
  for (const [status, code] of [
    [12, VALUE_CORE_ADAPTER_ERROR.MISALIGNED],
    [4, VALUE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED],
    [3, VALUE_CORE_ADAPTER_ERROR.BAD_UTF8],
  ]) {
    const adapter = createValueCoreAdapter(bindingFor({
      air_style_value_parse_color: () => status,
      air_style_value_error_code: () => status,
    }));
    assertValueAdapterError(() => adapter.parseColor('#ff0000'), code, `status ${status}`, (err) => err.status === status);
  }

  // Error-slot disagreement is treated as malformed output (fail closed).
  const desync = createValueCoreAdapter(bindingFor({
    air_style_value_parse_color: () => 11,
    air_style_value_error_code: () => 0,
  }));
  assertValueAdapterError(() => desync.parseColor('#ff0000'), VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE, 'status/error-slot desync');

  // A throwing kernel export propagates as typed KERNEL_FAILURE with cause.
  const throwing = createValueCoreAdapter(bindingFor({
    air_style_value_parse_transform: () => { throw new Error('value trap'); },
  }));
  assertValueAdapterError(
    () => throwing.parseTransform('rotate(1deg)'),
    VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
    'throwing parse_transform',
    (err) => err.cause instanceof Error && err.cause.message === 'value trap',
  );

  // Non-integer status and result-count mismatch are malformed output.
  const nonInteger = createValueCoreAdapter(bindingFor({ air_style_value_parse_length: () => 'nope' }));
  assertValueAdapterError(() => nonInteger.parseLength('1px'), VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE, 'non-integer status');
  const wrongCount = createValueCoreAdapter(bindingFor({ air_style_value_result_count: () => 2 }));
  assertValueAdapterError(() => wrongCount.parseLength('1px'), VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE, 'result_count != 1');

  // Staging failure (ensure returns 0) and missing export / wrong ABI at construction.
  const noStage = createValueCoreAdapter(bindingFor({ air_style_input_ensure: () => 0 }));
  assertValueAdapterError(() => noStage.parseLength('1px'), VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE, 'input_ensure returns 0');
  assertValueAdapterError(
    () => createValueCoreAdapter(bindingFor({ air_style_value_abi_version: () => 2 })),
    VALUE_CORE_ADAPTER_ERROR.ABI_MISMATCH,
    'value ABI version 2',
  );
  assertValueAdapterError(
    () => createValueCoreAdapter(bindingFor({ air_style_value_parse_length: undefined })),
    VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'missing value parse export',
    (err) => err.missing.includes('air_style_value_parse_length'),
  );

  // Invalid inputs: strict mode throws typed, non-strict returns null, non-string throws.
  const strict = createValueCoreAdapter({ exports: REAL_EXPORTS, memory: REAL_MEMORY });
  assert.equal(strict.parseLength('1pxx'), null, 'non-strict invalid length -> null');
  assert.equal(strict.parseColor('bogus'), null, 'non-strict invalid color -> null');
  assertValueAdapterError(() => strict.parseLength('1pxx', { strict: true }), VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE, 'strict invalid length');
  assertValueAdapterError(() => strict.parseColor('bogus', { strict: true }), VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE, 'strict invalid color');
  assertValueAdapterError(() => strict.parseLength('', { strict: true }), VALUE_CORE_ADAPTER_ERROR.STATUS_EMPTY, 'strict empty length');
  assertValueAdapterError(() => strict.parseFilterList('blur(', { strict: true }), VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE, 'strict invalid filter');
  assertValueAdapterError(() => strict.parseTransform('rotate(90deg', { strict: true }), VALUE_CORE_ADAPTER_ERROR.INVALID_VALUE, 'strict invalid transform');
  assertValueAdapterError(() => strict.parseLength(42), VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID, 'non-string length input');

  // A broken provider fails closed on resolve and keeps failing on retry (cached error).
  const prior = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider({ exports: wrapExports({ air_style_value_abi_version: () => 9 }), memory: REAL_MEMORY });
    assertValueAdapterError(() => resolveValueCoreAdapter(), VALUE_CORE_ADAPTER_ERROR.ABI_MISMATCH, 'bad provider first resolve');
    assertValueAdapterError(() => resolveValueCoreAdapter(), VALUE_CORE_ADAPTER_ERROR.ABI_MISMATCH, 'bad provider cached error');
  } finally {
    setValueCoreAdapterProvider(prior);
  }
});

test('KT13 fault injection: inline, anim, style, layout and bootstrap reject faults with typed errors', () => {
  // Inline adapter: kernel status mapping and staging failure.
  for (const [status, code] of [
    [11, INLINE_CORE_ADAPTER_ERROR.OUT_OF_BOUNDS],
    [12, INLINE_CORE_ADAPTER_ERROR.MISALIGNED],
    [3, INLINE_CORE_ADAPTER_ERROR.INVALID_UTF8],
    [4, INLINE_CORE_ADAPTER_ERROR.LIMIT_EXCEEDED],
    [2, INLINE_CORE_ADAPTER_ERROR.KERNEL_ERROR],
    [7, INLINE_CORE_ADAPTER_ERROR.KERNEL_ERROR],
  ]) {
    const adapter = createInlineCoreAdapter(bindingFor({ air_style_inline_parse_css_text: () => status }));
    assertInlineAdapterError(
      () => adapter.parseCssText('color: red'),
      code,
      `inline parse status ${status}`,
      (err) => err.kernelStatus === status,
    );
  }
  const inlineNoStage = createInlineCoreAdapter(bindingFor({ air_style_input_ensure: () => 0 }));
  assertInlineAdapterError(() => inlineNoStage.parseCssText('color: red'), INLINE_CORE_ADAPTER_ERROR.STAGING_FAILED, 'inline staging returns 0');
  const inlineBadAbi = bindingFor({ air_style_inline_abi_version: () => 2 });
  assertInlineAdapterError(() => createInlineCoreAdapter(inlineBadAbi), INLINE_CORE_ADAPTER_ERROR.ABI_MISMATCH, 'inline ABI version 2');
  const inlineMissing = bindingFor({ air_style_inline_parse_css_text: undefined });
  assertInlineAdapterError(
    () => createInlineCoreAdapter(inlineMissing),
    INLINE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'inline missing export',
    (err) => err.missing.includes('air_style_inline_parse_css_text'),
  );
  // Malformed entry count vs stride is rejected instead of returning garbage.
  const inlineBadCount = createInlineCoreAdapter(bindingFor({ air_style_inline_entry_count: () => 999 }));
  assertInlineAdapterError(
    () => inlineBadCount.parseCssText('color: red'),
    INLINE_CORE_ADAPTER_ERROR.MALFORMED_OUTPUT,
    'inline entry count out of range',
  );
  // A throwing inline export propagates (no silent fallback to a JS parser).
  const inlineThrow = createInlineCoreAdapter(bindingFor({
    air_style_inline_parse_css_text: () => { throw new Error('inline trap'); },
  }));
  assert.throws(() => inlineThrow.parseCssText('color: red'), /inline trap/, 'inline throwing export propagates');

  // Anim adapter: status codes 1..8 map to typed INVALID_* errors; probe calls
  // run once at construction, so the wrapper passes the probe through and
  // faults only the sample call. Valid staged inputs are required so the
  // adapter reaches the kernel export instead of failing pre-flight.
  const animPool = makeStringPool();
  const animDoc = {
    animations: [{ entries: [animationEntry(animPool, { name: 'k', duration: 2, timing: 'linear' })] }],
    strings: animPool.strings,
  };
  const animDecoded = decodeUst1Doc(encodeUst1Doc(animDoc));
  const animUst1 = packUst1SideTables(animDecoded);
  const animKeyframes = encodeKey1Keyframes({
    keyframes: [{
      name: 'k',
      frames: [
        { offset: 0, declarations: { opacity: '0' } },
        { offset: 1, declarations: { opacity: '1' } },
      ],
    }],
  });
  const animRow = makeStyleRow({ opacity: 0.25, animationsRef: 1 });
  const sampleInput = {
    ust1: animUst1,
    keyframes: animKeyframes,
    styleRows: [animRow],
    nodeRows: [{ nodeId: 1, styleRow: 0 }],
    timeMs: 500,
    flags: 1,
  };
  const faultSample = (fault) => {
    let calls = 0;
    return bindingFor({
      air_anim_sample: (...args) => {
        calls += 1;
        if (calls === 1) return REAL_EXPORTS.air_anim_sample(...args);
        if (fault instanceof Error) throw fault;
        return fault;
      },
    });
  };
  for (const [status, code] of [
    [1, ANIM_KERNEL_ERROR.INVALID_HANDLE],
    [4, ANIM_KERNEL_ERROR.INVALID_SIDE_TABLES],
    [5, ANIM_KERNEL_ERROR.INVALID_KEYFRAMES],
    [6, ANIM_KERNEL_ERROR.INVALID_STYLE_ROWS],
    [7, ANIM_KERNEL_ERROR.INVALID_TREE],
    [8, ANIM_KERNEL_ERROR.INTERNAL_ERROR],
  ]) {
    const adapter = createAnimKernelAdapter({ core: faultSample(status) });
    assertAnimAdapterError(
      () => adapter.sampleOnce(sampleInput),
      code,
      `anim sample status ${status}`,
      (err) => err.status === status,
    );
  }
  const animThrow = createAnimKernelAdapter({ core: faultSample(new Error('anim trap')) });
  assertAnimAdapterError(
    () => animThrow.sampleOnce(sampleInput),
    ANIM_KERNEL_ERROR.EXPORT_CALL_FAILED,
    'anim throwing sample export',
    (err) => err.cause instanceof Error && err.cause.message === 'anim trap',
  );
  assertAnimAdapterError(
    () => createAnimKernelAdapter({ core: coreFor({ air_core_abi_version: () => 4 }) }),
    ANIM_KERNEL_ERROR.CORE_ABI_VERSION_MISMATCH,
    'anim ABI 4',
  );
  assertAnimAdapterError(
    () => createAnimKernelAdapter({ core: coreFor({ air_core_capabilities: () => 0x80000000 }) }),
    ANIM_KERNEL_ERROR.CAPABILITIES_INVALID,
    'anim invalid capability mask',
  );
  assertAnimAdapterError(
    () => createAnimKernelAdapter({ core: coreFor({ air_anim_sample: undefined }) }),
    ANIM_KERNEL_ERROR.MISSING_EXPORTS,
    'anim missing sample export',
  );

  // Style adapter: ABI/capability/probe/export/status failures all typed.
  assertStyleAdapterError(
    () => createStyleCoreAdapter({ core: coreFor({ air_core_abi_version: () => 4 }) }),
    STYLE_CORE_ADAPTER_ERROR.CORE_ABI_VERSION_MISMATCH,
    'style core ABI 4',
    (err) => err.abiVersion === 4,
  );
  assertStyleAdapterError(
    () => createStyleCoreAdapter({ core: coreFor({ air_core_abi_version: undefined, air_core_capabilities: undefined }) }),
    STYLE_CORE_ADAPTER_ERROR.CORE_PROBES_MISSING,
    'style missing core probes',
  );
  assertStyleAdapterError(
    () => createStyleCoreAdapter({ core: coreFor({ air_core_capabilities: () => 0x80000000 }) }),
    STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
    'style invalid capability mask',
  );
  assertStyleAdapterError(
    () => createStyleCoreAdapter({ core: coreFor({ air_core_capabilities: () => 0x7fffffff }) }),
    STYLE_CORE_ADAPTER_ERROR.CAPABILITIES_INVALID,
    'style reserved capability bit',
  );
  assertStyleAdapterError(
    () => createStyleCoreAdapter({ core: coreFor({ air_style_abi_version: () => 2 }) }),
    STYLE_CORE_ADAPTER_ERROR.ABI_VERSION_MISMATCH,
    'style namespace ABI 2',
  );
  assertStyleAdapterError(
    () => createStyleCoreAdapter({ core: coreFor({ air_style_resolve: undefined }) }),
    STYLE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
    'style missing resolve export',
    (err) => err.missing.includes('air_style_resolve'),
  );
  assertStyleAdapterError(
    () => createStyleCoreAdapter({ core: coreFor({ air_core_abi_version: () => { throw new Error('abi trap'); } }) }),
    STYLE_CORE_ADAPTER_ERROR.CORE_PROBE_FAILED,
    'style throwing abi probe',
    (err) => err.cause instanceof Error && err.cause.message === 'abi trap',
  );
  assertStyleAdapterError(
    () => createStyleCoreAdapter({ core: coreFor({ air_style_session_new: () => 0 }) }).createSession(),
    STYLE_CORE_ADAPTER_ERROR.SESSION_ALLOC_FAILED,
    'style session_new returns 0',
  );

  // Real kernel status failures: malformed tree bytes -> TREE_REJECTED with
  // kernel status 101 (TREE_ERROR_BASE + MAGIC); session resolve without
  // rules/tree -> RULES_NOT_SET / TREE_NOT_SET.
  const style = createStyleCoreAdapter({ core: CORE });
  const validRules = rulesToApr1(style, [{ selector: '.box', declarations: { width: '10px' } }]);
  assertStyleAdapterError(
    () => style.resolve({ rules: validRules, tree: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), allowNodeErrors: true }),
    STYLE_CORE_ADAPTER_ERROR.TREE_REJECTED,
    'style malformed tree bytes',
    (err) => err.status === 101 && err.treeCode === 1,
  );
  {
    const session = style.createSession();
    try {
      session.setTree(encodeTree(makeElement('div', { className: 'box' }), { viewport: { width: 800, height: 600 } }));
      assertStyleAdapterError(() => session.resolve(), STYLE_CORE_ADAPTER_ERROR.RULES_NOT_SET, 'style resolve without rules', (err) => err.status === 20);
      assertStyleAdapterError(() => session.readOutputs(), STYLE_CORE_ADAPTER_ERROR.NOT_RESOLVED, 'style readOutputs before resolve');
    } finally {
      session.dispose();
    }
    assertStyleAdapterError(() => session.registerRules(validRules), STYLE_CORE_ADAPTER_ERROR.DISPOSED, 'style disposed session');
    assert.equal(session.dispose(), false, 'double dispose is a no-op');
  }
  // Injected resolve status 11 -> typed RESOLVE_FAILED with status.
  assertStyleAdapterError(
    () => createStyleCoreAdapter({ core: coreFor({ air_style_resolve: () => 11 }) }).resolve({ rules: validRules, tree: encodeTree(makeElement('div', { className: 'box' }), { viewport: { width: 800, height: 600 } }), allowNodeErrors: true }),
    STYLE_CORE_ADAPTER_ERROR.RESOLVE_FAILED,
    'style resolve status 11',
    (err) => err.status === 11 && err.operation === 'resolve',
  );

  // Layout: ABI/capability/invalid probe/missing export all fail closed.
  const layoutRoot = { tag: 'DIV', nodeType: 1, styleRecordV2: encodeStyleRecordV2({ display: 'block', width: 10, height: 10 }) };
  const layoutOpts = { viewport: { width: 100, height: 100 }, getStyleRecordV2: (n) => n.styleRecordV2 || null };
  const expectLayoutError = (overrides, expectedCode, label) => {
    assert.throws(
      () => {
        const engine = createRustLayout({ core: coreFor(overrides) });
        try {
          engine.layoutTree(layoutRoot, layoutOpts);
        } finally {
          engine.dispose();
        }
      },
      (err) => {
        assert.ok(err instanceof RustLayoutError, `${label}: expected RustLayoutError, got ${err && err.name}: ${err && err.message}`);
        assert.equal(err.code, expectedCode, `${label}: expected ${expectedCode}, got ${err.code}`);
        return true;
      },
      label,
    );
  };
  expectLayoutError({ air_core_abi_version: () => 4 }, 'AIR_LAYOUT_CORE_ABI_VERSION', 'layout ABI 4');
  expectLayoutError({ air_core_capabilities: () => 0x80000000 }, 'AIR_LAYOUT_CAPABILITY_INVALID', 'layout unknown cap bit');
  expectLayoutError({ air_core_capabilities: () => 0x7fffffff }, 'AIR_LAYOUT_CAPABILITY_INVALID', 'layout reserved cap bit');
  expectLayoutError({ air_core_capabilities: () => { throw new Error('cap trap'); } }, 'AIR_LAYOUT_CAPABILITY_INVALID', 'layout throwing cap probe');
  expectLayoutError({ air_core_capabilities: undefined }, 'AIR_LAYOUT_CORE_EXPORTS_INCOMPLETE', 'layout missing cap export');
  expectLayoutError({ air_layout_session_new: undefined }, 'AIR_LAYOUT_WASM_INCOMPLETE', 'layout missing namespace export');

  // Loader: probe/ABI/capability mismatches fail closed with typed errors.
  assertLoaderError(
    () => validateCoreExports(wrapExports({ air_core_abi_version: () => 4 }), { abi: 5 }),
    CORE_LOADER_ERROR.ABI_VERSION_MISMATCH,
    'loader export validation rejects ABI 4 probe',
  );
  assertLoaderError(
    () => loadCoreWasm({ wasmBytes: WASM_BYTES.slice(), abi: 4 }),
    CORE_LOADER_ERROR.INVALID_OPTIONS,
    'loader retired ABI 4',
  );
  assertLoaderError(
    () => validateCoreCapabilities(0x80000000, { abi: 5 }),
    CORE_LOADER_ERROR.INVALID_CAPABILITIES,
    'loader invalid capability mask',
    (err) => err.capabilities === 0x80000000,
  );
  assertLoaderError(
    () => loadCoreWasm({ wasmBytes: new Uint8Array(4) }),
    CORE_LOADER_ERROR.INVALID_BYTES,
    'loader truncated wasm bytes',
  );
});

// ---------------------------------------------------------------------------
// 11. Module/source hygiene + deterministic repeatability
// ---------------------------------------------------------------------------

test('KT13 hygiene: router/adapter sources are pure ESM (no node: imports, LF) and results are deterministic', () => {
  const sources = [
    new URL('../../src/air-kernel-core/capability-router.mjs', import.meta.url),
    new URL('../../src/air-kernel-core/core-loader.mjs', import.meta.url),
    new URL('../../src/air-style/style-core-adapter.mjs', import.meta.url),
    new URL('../../src/air-style/value-core-adapter.mjs', import.meta.url),
    new URL('../../src/air-vnode/inline-core-adapter.mjs', import.meta.url),
    new URL('../../src/air-runtime/anim-kernel-adapter.mjs', import.meta.url),
  ];
  for (const url of sources) {
    const text = readFileSync(url, 'utf8');
    assert.equal(text.includes('\r'), false, `${url.pathname}: LF only (0 CR)`);
    assert.equal(/from\s+['"]node:/.test(text), false, `${url.pathname}: no node: imports`);
    assert.equal(/\brequire\s*\(/.test(text), false, `${url.pathname}: no CommonJS require`);
  }
  // capability-router is pure: no I/O, no wasm instantiation, no DOM globals.
  const routerSource = readFileSync(new URL('../../src/air-kernel-core/capability-router.mjs', import.meta.url), 'utf8');
  assert.equal(/WebAssembly|fetch\(|XMLHttpRequest|document\.|window\./.test(routerSource), false, 'capability-router stays pure JS');
  // Positive import allowlist: capability-router is a pure leaf with zero
  // imports, so its specifier list must exactly equal the (empty) allowlist.
  // A renamed external JS style parser would still be caught.
  const allowedRouterSpecifiers = new Set([]);
  const isAllowedRouterSpecifier = (spec) => allowedRouterSpecifiers.has(spec);
  assert.equal(
    isAllowedRouterSpecifier('./evil-external-value-parser.mjs'),
    false,
    'allowlist predicate rejects an external value parser specifier',
  );
  const routerSpecifiers = [
    ...routerSource.matchAll(/^import[\s\S]*?from\s+['"]([^'"]+)['"]/gm),
    ...routerSource.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]/g),
  ].map((m) => m[1]);
  assert.deepEqual(
    routerSpecifiers,
    [...allowedRouterSpecifiers],
    'capability-router imports exactly the allowlist (none)',
  );
  for (const spec of routerSpecifiers) {
    assert.ok(isAllowedRouterSpecifier(spec), `capability-router has disallowed import "${spec}"`);
  }
  const oracleResolverToken = ['Style', 'Resolver'].join('');
  assert.equal(routerSource.includes(oracleResolverToken), false, 'router has no JS style-resolver dependency');
  assert.equal(routerSource.includes('resolver' + '.mjs'), false, 'router has no retired resolver module dependency');

  // Determinism: repeated kernel parses agree exactly and inputs are untouched.
  const value = createValueCoreAdapter({ exports: REAL_EXPORTS, memory: REAL_MEMORY });
  const first = value.parseColor('#336699');
  for (let i = 0; i < 4; i += 1) {
    assert.deepEqual(value.parseColor('#336699'), first, `parseColor repeat ${i}`);
  }
  assertCloseArray([first.r, first.g, first.b, first.a], [0x33 / 255, 0x66 / 255, 0x99 / 255, 1], '#336699');

  const style = createStyleCoreAdapter({ core: CORE });
  const rules = rulesToApr1(style, [{ selector: '.box', declarations: { width: '120px', height: '40px', 'background-color': '#204060' } }]);
  const tree = encodeTree(makeElement('div', { className: 'box' }), { viewport: { width: 800, height: 600 } });
  const a = style.resolve({ rules, tree, allowNodeErrors: true });
  const b = style.resolve({ rules, tree, allowNodeErrors: true });
  assert.equal(a.status, 0);
  assert.equal(b.status, 0);
  assert.deepEqual(Array.from(a.records[0]), Array.from(b.records[0]), 'repeated style resolve is byte-identical');
  const f32 = (word) => f32FromWord(word);
  assertClose(f32(a.records[0][8]), 120, 'width 120px');
  assertClose(f32(a.records[0][10]), 40, 'height 40px');
  assertCloseArray(
    [89, 90, 91, 92].map((i) => f32(a.records[0][i])),
    [0x20 / 255, 0x40 / 255, 0x60 / 255, 1],
    'background #204060',
  );
});

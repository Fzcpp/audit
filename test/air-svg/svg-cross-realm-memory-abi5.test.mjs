/**
 * M165 SVGMEM: cross-realm linear memory must be accepted by the SVG query
 * kernel adapter and the SVG core adapter.
 *
 * A `WebAssembly.Memory` created in another realm (Node `vm` context, wx
 * mini-game realm) exposes a `memory.buffer` whose `instanceof ArrayBuffer`
 * is false in the host realm. `createSvgQueryKernelAdapter` and
 * `svg-core-adapter` must validate buffers with a cross-realm-safe check
 * (tag + intrinsic byteLength brand) without accepting views, bare buffers
 * as memory, empty buffers or spoofed objects.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  createSvgQueryKernelAdapter,
  detectSvgQueryKernel,
  createSvgQueryKernelAdapterFromBinding,
  configureSvgQueryKernel,
  getSvgQueryKernel,
  isStyleRecord,
  isStyleRecordV2,
  formatRecordColor,
  SVG_QUERY_KERNEL_ABI_VERSION,
} from '../../src/air-svg/svg-query.mjs';
import {
  createSvgCoreAdapter,
  configureSvgCore,
  getConfiguredSvgCore,
  clearConfiguredSvgCore,
  SvgCoreAdapterError,
  SVG_CORE_ERROR,
} from '../../src/air-svg/svg-core-adapter.mjs';
import { STYLE_RECORD_V2_STRIDE_WORDS } from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url);
const coreBytes = readFileSync(CORE_WASM_URL);

// Host-realm core instance: control for the cross-realm instance below.
const hostInstance = new WebAssembly.Instance(new WebAssembly.Module(coreBytes), {});
const hostExports = hostInstance.exports;
const hostMemory = hostExports.memory;

// Cross-realm core instance: WebAssembly.Memory is created inside a fresh
// node:vm realm, so `memory.buffer instanceof ArrayBuffer` is false here.
const vm = await import('node:vm');
const realm = vm.createContext({ wasmBytes: new Uint8Array(coreBytes) });
const crossRealm = vm.runInContext(
  '(() => {'
  + ' const mod = new WebAssembly.Module(wasmBytes);'
  + ' const inst = new WebAssembly.Instance(mod, {});'
  + ' return { exports: inst.exports, memory: inst.exports.memory };'
  + ' })()',
  realm,
);
const crossExports = crossRealm.exports;
const crossMemory = crossRealm.memory;

function vnode(tag, attrs = {}, children = []) {
  const node = {
    nodeType: 1,
    tagName: String(tag).toUpperCase(),
    _tagLower: String(tag).toLowerCase(),
    _attrs: new Map(Object.entries(attrs)),
    childNodes: children,
    parentNode: null,
    style: {},
  };
  for (const child of children) child.parentNode = node;
  return node;
}

test('M165 precondition: the vm-realm wasm memory buffer is not a host-realm ArrayBuffer', () => {
  assert.equal(crossMemory.buffer instanceof ArrayBuffer, false, 'cross-realm buffer must defeat instanceof');
  assert.equal(Object.prototype.toString.call(crossMemory.buffer), '[object ArrayBuffer]');
  assert.equal(crossMemory.buffer.byteLength > 0, true);
  assert.equal(typeof crossExports.air_svg_query_abi_version, 'function');
  assert.equal(crossExports.air_svg_query_abi_version(), SVG_QUERY_KERNEL_ABI_VERSION);
  // Host memory control: instanceof still holds inside the host realm.
  assert.equal(hostMemory.buffer instanceof ArrayBuffer, true);
});

test('M165 createSvgQueryKernelAdapter accepts a cross-realm wasm memory and runs kernel ops', () => {
  const adapter = createSvgQueryKernelAdapter(crossExports, crossMemory);
  assert.equal(adapter.abiVersion, SVG_QUERY_KERNEL_ABI_VERSION);
  assert.deepEqual(adapter.parseViewBox('0 0 24 12'), { minX: 0, minY: 0, width: 24, height: 12 });
  assert.equal(adapter.resolveVarTokens('color: var(--paper)', new Map([['--paper', '#f3ead8']])), 'color: #f3ead8');

  // Exports-table-carried memory (no override) is accepted the same way.
  const viaExports = createSvgQueryKernelAdapter(crossExports);
  assert.deepEqual(viaExports.parseViewBox('1 2 3 4'), { minX: 1, minY: 2, width: 3, height: 4 });

  // Feature-detection helpers accept the cross-realm binding too.
  const detected = detectSvgQueryKernel({ exports: crossExports, memory: crossMemory });
  assert.equal(detected.available, true);
  assert.equal(detected.adapter.abiVersion, SVG_QUERY_KERNEL_ABI_VERSION);
  const fromBinding = createSvgQueryKernelAdapterFromBinding({ exports: crossExports, memory: crossMemory });
  assert.equal(fromBinding.abiVersion, SVG_QUERY_KERNEL_ABI_VERSION);

  // Control: the same adapter over host memory behaves identically.
  assert.deepEqual(
    createSvgQueryKernelAdapter(hostExports, hostMemory).parseViewBox('0 0 24 12'),
    adapter.parseViewBox('0 0 24 12'),
  );
});

test('M165 createSvgCoreAdapter binds a cross-realm unified core and serializes through it', () => {
  const adapter = createSvgCoreAdapter({ exports: crossExports, memory: crossMemory });
  assert.equal(adapter.backend, 'unified-core');
  assert.equal(adapter.coreAbiVersion, 5);
  assert.equal(adapter.hasQueryKernel, true);
  assert.equal(adapter.queryKernel.abiVersion, SVG_QUERY_KERNEL_ABI_VERSION);
  assert.deepEqual(adapter.queryKernel.parseViewBox('0 0 10 20'), { minX: 0, minY: 0, width: 10, height: 20 });
  const markup = adapter.serializeSvgNode(vnode('svg', { viewBox: '0 0 10 10' }, [
    vnode('rect', { width: '4', height: '5' }),
  ]));
  assert.equal(
    markup,
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" width="10" height="10"><rect width="4" height="5"/></svg>',
  );

  // { exports, memory } wrapper and memory alias key forms both bind.
  const wrapper = createSvgCoreAdapter({ core: { exports: crossExports, memory: crossMemory } });
  assert.equal(wrapper.hasQueryKernel, true);
  const viaAlias = createSvgCoreAdapter({ exports: crossExports, svgMemory: crossMemory });
  assert.equal(viaAlias.hasQueryKernel, true);
});

test('M165 configureSvgCore accepts the cross-realm binding and installs its query kernel', () => {
  const prevAdapter = getConfiguredSvgCore();
  const prevKernel = getSvgQueryKernel();
  try {
    clearConfiguredSvgCore();
    const installed = configureSvgCore({ exports: crossExports, memory: crossMemory });
    assert.equal(getConfiguredSvgCore(), installed);
    assert.equal(installed.hasQueryKernel, true);
    assert.equal(getSvgQueryKernel(), installed.queryKernel);
    assert.equal(getSvgQueryKernel().resolveVarTokens('var(--a, 1px)', { '--a': '2px' }), '2px');
  } finally {
    clearConfiguredSvgCore();
    if (prevAdapter !== null) configureSvgCore(prevAdapter);
    if (prevKernel !== getSvgQueryKernel()) configureSvgQueryKernel(prevKernel);
  }
});

test('M165 SharedArrayBuffer-backed memory is accepted (host and cross-realm)', () => {
  if (typeof SharedArrayBuffer !== 'function') return;
  const sab = new SharedArrayBuffer(65536);
  const hostSabAdapter = createSvgQueryKernelAdapter(hostExports, { buffer: sab });
  assert.equal(hostSabAdapter.abiVersion, SVG_QUERY_KERNEL_ABI_VERSION);
  assert.equal(typeof hostSabAdapter.parseViewBox, 'function');

  const crossSab = vm.runInContext('new SharedArrayBuffer(65536)', realm);
  assert.equal(crossSab instanceof SharedArrayBuffer, false, 'cross-realm SAB must defeat instanceof');
  const crossSabAdapter = createSvgQueryKernelAdapter(hostExports, { buffer: crossSab });
  assert.equal(crossSabAdapter.abiVersion, SVG_QUERY_KERNEL_ABI_VERSION);

  // Memory object must still expose .buffer, not be a bare SAB or view.
  assert.throws(
    () => createSvgQueryKernelAdapter(hostExports, sab),
    (err) => err instanceof TypeError && /missing wasm memory/.test(err.message),
    'bare SharedArrayBuffer is not a memory',
  );
});

test('M165 query adapter memory guard fails closed on invalid inputs', () => {
  const expectMissing = (memory, label) => {
    assert.throws(
      () => createSvgQueryKernelAdapter(hostExports, memory),
      (err) => err instanceof TypeError && /missing wasm memory/.test(err.message),
      label,
    );
  };
  expectMissing(null, 'null memory');
  expectMissing({}, 'empty object memory');
  expectMissing(42, 'number memory');
  expectMissing('memory', 'string memory');
  expectMissing(() => {}, 'function memory');
  expectMissing(new ArrayBuffer(65536), 'bare ArrayBuffer is not a memory');
  expectMissing(new Uint8Array(65536), 'Uint8Array view is not a memory');
  expectMissing({ buffer: null }, 'null buffer');
  expectMissing({ buffer: {} }, 'plain object buffer');
  expectMissing({ buffer: new Uint8Array(65536) }, 'view where a bare ArrayBuffer is required');
  expectMissing({ buffer: new DataView(new ArrayBuffer(65536)) }, 'DataView where a bare ArrayBuffer is required');
  expectMissing({ buffer: new ArrayBuffer(0) }, 'empty ArrayBuffer buffer');
  expectMissing({ buffer: { [Symbol.toStringTag]: 'ArrayBuffer', byteLength: 65536 } }, 'spoofed toStringTag buffer');
  expectMissing(
    { buffer: new Proxy(new ArrayBuffer(65536), {}) },
    'proxied ArrayBuffer fails the byteLength brand check',
  );
  expectMissing({ get buffer() { throw new Error('boom'); } }, 'throwing buffer getter');
  assert.throws(
    () => createSvgQueryKernelAdapter({ ...hostExports, memory: undefined }),
    (err) => err instanceof TypeError && /missing wasm memory/.test(err.message),
    'exports.memory undefined without override',
  );
  assert.throws(
    () => createSvgQueryKernelAdapter({ ...hostExports, memory: null }),
    (err) => err instanceof TypeError && /missing wasm memory/.test(err.message),
    'exports.memory null without override',
  );
  assert.throws(
    () => createSvgQueryKernelAdapter({ ...hostExports, memory: { buffer: new Uint8Array(16) } }),
    (err) => err instanceof TypeError && /missing wasm memory/.test(err.message),
    'exports.memory carrying a view buffer',
  );
});

test('M165 svg-core-adapter memory guard fails closed on invalid inputs', () => {
  const expectMemoryInvalid = (memory, label) => {
    assert.throws(
      () => createSvgCoreAdapter({ exports: hostExports, memory }),
      (err) => err instanceof SvgCoreAdapterError && err.code === SVG_CORE_ERROR.MEMORY_INVALID,
      label,
    );
  };
  expectMemoryInvalid({}, 'empty object memory');
  expectMemoryInvalid(new ArrayBuffer(65536), 'bare ArrayBuffer is not a memory');
  expectMemoryInvalid(new Uint8Array(65536), 'Uint8Array view is not a memory');
  expectMemoryInvalid({ buffer: null }, 'null buffer');
  expectMemoryInvalid({ buffer: {} }, 'plain object buffer');
  expectMemoryInvalid({ buffer: new Uint8Array(65536) }, 'view buffer');
  expectMemoryInvalid({ buffer: new ArrayBuffer(0) }, 'empty ArrayBuffer buffer');
  expectMemoryInvalid({ buffer: { [Symbol.toStringTag]: 'ArrayBuffer', byteLength: 65536 } }, 'spoofed buffer');
  expectMemoryInvalid({ get buffer() { throw new Error('boom'); } }, 'throwing buffer getter');
});

test('M165 cross-realm style record rows and wrappers are recognized', () => {
  const ab = vm.runInContext(`new ArrayBuffer(${STYLE_RECORD_V2_STRIDE_WORDS * 4})`, realm);
  const u32 = vm.runInContext(`new Uint32Array(${STYLE_RECORD_V2_STRIDE_WORDS})`, realm);
  const f32 = new Float32Array(ab);
  f32[STYLE_V2_PAINT_WORD.COLOR_R] = 0.2;
  f32[STYLE_V2_PAINT_WORD.COLOR_G] = 0.4;
  f32[STYLE_V2_PAINT_WORD.COLOR_B] = 0.6;
  f32[STYLE_V2_PAINT_WORD.COLOR_A] = 1;
  assert.equal(u32 instanceof Uint32Array, false, 'cross-realm Uint32Array must defeat instanceof');
  assert.equal(isStyleRecordV2(u32), true, 'cross-realm Uint32Array v2 row');
  assert.equal(isStyleRecordV2(ab), true, 'cross-realm ArrayBuffer v2 row');
  assert.equal(formatRecordColor(ab), 'rgb(51, 102, 153)', 'cross-realm row color read');
  assert.equal(isStyleRecordV2(vm.runInContext('new Uint32Array(127)', realm)), false, 'short cross-realm row rejected');
  assert.equal(isStyleRecordV2(vm.runInContext('new ArrayBuffer(319)', realm)), false, 'short cross-realm buffer rejected');
  assert.equal(
    isStyleRecord({
      buffer: ab,
      f32: new Float32Array(80),
      u32: new Uint32Array(80),
    }),
    true,
    'wrapper with cross-realm ArrayBuffer',
  );
  assert.equal(isStyleRecord({ buffer: {}, f32: new Float32Array(80), u32: new Uint32Array(80) }), false);
});

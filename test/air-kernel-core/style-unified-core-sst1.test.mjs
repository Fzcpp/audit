/**
 * M116/M195/M606 end-to-end: the committed unified core wasm
 * (`crates/audit-core/dist/audit_core.wasm`, ABI 5) hosts the linked style
 * kernel; `createStyleCoreAdapter` accepts the unified core binding/loader
 * shapes (ABI 5, caps 0x7ffffffe) and resolves the live non-canonical UST1 v1
 * side-table payload (M182) plus all four reconstructed string pools,
 * byte-identical across every binding shape on the same rules/tree corpus.
 * `createStyleKernelResolver` with a `core` option resolves the same corpus
 * through the unified core (kernelKind `adapter`, mode `unified-core`).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  STYLE_KERNEL_ABI_VERSION,
  STYLE_CORE_REQUIRED_EXPORTS,
  STYLE_CORE_ADAPTER_ERROR,
  StyleCoreAdapterError,
  createStyleCoreAdapter,
} from '../../src/air-style/style-core-adapter.mjs';
import {
  STYLE_KERNEL_SIDE_TABLE_COUNT,
  STYLE_KERNEL_SST1_STRING_POOL_COUNT,
  STYLE_KERNEL_SST1_STRING_POOLS,
  STYLE_KERNEL_UST1_MAGIC,
  STYLE_KERNEL_UST1_VERSION,
  decodeSideTables,
  decodeUst1SideTables,
} from '../../src/air-contracts/style-side-tables-kernel-codec.mjs';
import { encodeTreeV2 } from '../../src/air-style/kernel-tree-encode.mjs';
import { createStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import {
  CORE_ABI_VERSION,
  CORE_CAPABILITY_BITS,
  CORE_FUNCTION_EXPORT_COUNT,
  CORE_NAMESPACE_CAPABILITY,
  CORE_WASM_RELATIVE_PATH,
  loadCoreWasm,
  loadCoreWasmAsync,
} from '../../src/air-kernel-core/core-loader.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { CORPUS_RULES, VIEWPORT, buildCorpus } from '../air-style-kernel/corpus.mjs';

const CORE_V5_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);

function readBytes(url) {
  const buf = readFileSync(url);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
}

function rulesToApr1(rules) {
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

const RULES_BYTES = rulesToApr1(CORPUS_RULES);
const TREE_BYTES = encodeTreeV2(buildCorpus().root, { viewport: VIEWPORT });

function assertUst1V1Pools(out, baseline, label) {
  assert.equal(STYLE_KERNEL_UST1_MAGIC, 'UST1', label);
  assert.equal(STYLE_KERNEL_UST1_VERSION, 1, label);
  assert.equal(STYLE_KERNEL_SST1_STRING_POOL_COUNT, 4, label);
  assert.equal(
    String.fromCharCode(...out.sideBytes.slice(0, 4)),
    STYLE_KERNEL_UST1_MAGIC,
    `${label}: UST1 magic`,
  );
  const header = new DataView(out.sideBytes.buffer, out.sideBytes.byteOffset, out.sideBytes.byteLength);
  assert.equal(header.getUint32(4, true), STYLE_KERNEL_UST1_VERSION, `${label}: UST1 header version`);
  assert.equal(header.getUint32(8, true), 1, `${label}: UST1 schemaRev`);
  assert.equal(header.getUint32(12, true), 1, `${label}: UST1 styleSchemaRev`);
  const flags = header.getUint32(16, true);
  assert.equal(flags & 1, 0, `${label}: non-canonical insertion-order rows`);
  assert.equal(flags & 2, 2, `${label}: string pool flag set`);
  assert.equal(header.getUint32(24, true), 0, `${label}: styleCount metadata`);
  assert.equal(header.getUint32(28, true), STYLE_KERNEL_SIDE_TABLE_COUNT, `${label}: UST1 table count`);
  assert.equal(header.getUint32(44, true), 16, `${label}: table directory offset words`);
  assert.equal(header.getUint32(48, true), 72, `${label}: table directory words`);
  const decoded = decodeUst1SideTables(out.sideBytes);
  assert.deepEqual(decoded, decodeSideTables(out.sideBytes), `${label}: magic dispatch agrees`);
  assert.deepEqual(decoded, decodeUst1SideTables(baseline.sideBytes), `${label}: pools match baseline adapter`);
  for (const pool of STYLE_KERNEL_SST1_STRING_POOLS) {
    assert.ok(Array.isArray(decoded[pool]), `${label}: pool ${pool} decoded`);
    assert.ok(decoded[pool].length > 0, `${label}: pool ${pool} non-empty`);
  }
  assert.deepEqual(decoded.resources, ['bg.png', 'a.png', 'b.png'], label);
  assert.ok(decoded.fontFamilies.includes('"Test Font", monospace'), label);
  assert.ok(decoded.keyframes.includes('spin'), label);
  assert.ok(decoded.properties.includes('opacity'), label);
}

function assertCoreParity(out, baseline, label) {
  assert.equal(out.status, 0, `${label}: resolve status`);
  assert.equal(out.abiVersion, STYLE_KERNEL_ABI_VERSION, label);
  assert.equal(out.nodeCount, baseline.nodeCount, label);
  assert.deepEqual(Array.from(out.errors), Array.from(baseline.errors), label);
  assert.deepEqual(out.sideRowCounts, baseline.sideRowCounts, label);
  assert.deepEqual(Array.from(out.sideBytes), Array.from(baseline.sideBytes), label);
  for (let i = 0; i < out.records.length; i += 1) {
    assert.deepEqual(Array.from(out.records[i]), Array.from(baseline.records[i]), `${label}: record ${i}`);
  }
  assertUst1V1Pools(out, baseline, label);
}

test('M116/M195/M606 committed dist (ABI 5) exposes the linked style namespace and resolves UST1 v1 through the adapter', () => {
  assert.equal(CORE_WASM_RELATIVE_PATH, 'crates/audit-core/dist/audit_core.wasm');
  assert.equal(CORE_ABI_VERSION, 5);
  const coreBytes = readBytes(CORE_V5_WASM_URL);
  const core = loadCoreWasm({ wasmBytes: coreBytes });
  assert.equal(core.exports.air_core_abi_version(), CORE_ABI_VERSION);
  assert.equal(core.capabilities, CORE_CAPABILITY_BITS.KNOWN_MASK);
  assert.equal(core.capabilities, 0x7ffffffe);
  assert.ok((core.capabilities & CORE_NAMESPACE_CAPABILITY.style) !== 0, 'style capability bit set');
  assert.equal(core.memory, core.exports.memory);
  assert.equal(typeof core.exports.air_layout_abi_version, 'function');
  assert.equal(typeof core.exports.air_render_abi_version, 'function');
  assert.equal(CORE_FUNCTION_EXPORT_COUNT, 324);
  for (const name of STYLE_CORE_REQUIRED_EXPORTS) {
    if (name === 'memory') continue;
    assert.equal(typeof core.exports[name], 'function', `unified core must export ${name}`);
  }
  assert.equal(core.exports.air_style_abi_version(), STYLE_KERNEL_ABI_VERSION);

  // The adapter accepts the committed ABI 5 unified core binding directly
  // (core ABI 5 is the only profile since the ABI 1-4 artifacts retired) and
  // reports the handoff-capable core contract.
  const coreAdapter = createStyleCoreAdapter({ core });
  assert.equal(coreAdapter.coreAbiVersion, 5);
  assert.equal(coreAdapter.capabilities, 0x7ffffffe);
  assert.ok((coreAdapter.capabilities & CORE_CAPABILITY_BITS.ARENA_HANDOFF) !== 0, 'handoff capability bit set');
  assert.equal(typeof core.exports.air_style_publish_segments, 'function');
  assert.equal(typeof core.exports.air_style_segment_id, 'function');

  const baseline = coreAdapter.resolve({
    rules: RULES_BYTES,
    tree: TREE_BYTES,
    allowNodeErrors: true,
  });
  assert.equal(baseline.status, 0);
  assert.equal(
    baseline.ok,
    true,
    'M236 corpus resolves cleanly: env() is implemented and unresolvable env() lives in negative/grid-env fixtures',
  );
  assert.ok(decodeSideTables(baseline.sideBytes).resources.length > 0);

  const shapes = [
    ['core binding', { core }],
    ['styleCore alias', { styleCore: core }],
    ['unifiedCore alias', { unifiedCore: { exports: core.exports, memory: core.memory } }],
    ['core WebAssembly.Instance', { core: new WebAssembly.Instance(new WebAssembly.Module(coreBytes), {}) }],
    ['coreExports + sharedMemory', { coreExports: core.exports, sharedMemory: core.memory }],
    ['exports + memory aliases', { exports: core.exports, memory: core.memory }],
    ['wasmExports + memory', { wasmExports: core.exports, memory: core.memory }],
    ['raw exports table', core.exports],
  ];
  for (const [label, options] of shapes) {
    const adapter = createStyleCoreAdapter(options);
    assert.equal(adapter.mode, 'unified-core', label);
    assert.equal(adapter.coreAbiVersion, 5, label);
    assert.equal(adapter.capabilities, 0x7ffffffe, label);
    const out = adapter.resolve({ rules: RULES_BYTES, tree: TREE_BYTES, allowNodeErrors: true });
    assertCoreParity(out, baseline, label);
  }

  // The resolver facade `core` option routes the same corpus through the
  // unified core (adapter binding, kernel content rows).
  const facade = createStyleKernelResolver({ core, precompiledRules: RULES_BYTES });
  assert.equal(facade.mode, 'unified-core');
  assert.equal(facade.report().kernelKind, 'adapter');
  assert.equal(facade.hasKernelContent, true);
  const facadeOut = facade.resolveTree(buildCorpus().root, { viewport: VIEWPORT, allowNodeErrors: true });
  assert.equal(facadeOut.contentRows.length, facadeOut.nodeCount);
  facade.dispose();

  // ABI 5 contract failures fail closed before any session is created.
  for (const legacyAbi of [1, 2, 3, 4]) {
    assert.throws(
      () => createStyleCoreAdapter({
        core: { exports: { ...core.exports, air_core_abi_version: () => legacyAbi }, memory: core.memory },
      }),
      (err) => err instanceof StyleCoreAdapterError
        && err.code === STYLE_CORE_ADAPTER_ERROR.CORE_ABI_VERSION_MISMATCH
        && err.details.abiVersion === legacyAbi,
    );
  }
  assert.throws(
    () => createStyleCoreAdapter({
      core: { exports: { ...core.exports, air_core_capabilities: () => 0x7ffffffe & ~CORE_NAMESPACE_CAPABILITY.style }, memory: core.memory },
    }),
    (err) => err instanceof StyleCoreAdapterError
      && err.code === STYLE_CORE_ADAPTER_ERROR.CAPABILITY_UNSUPPORTED,
  );
});

test('M116/M195/M606 committed dist resolves UST1 v1 through async unified-core loader shapes', async () => {
  const coreBytes = readBytes(CORE_V5_WASM_URL);
  const core = await loadCoreWasmAsync({ wasmBytes: coreBytes });
  assert.equal(core.exports.air_core_abi_version(), 5);
  const baseline = createStyleCoreAdapter({ core }).resolve({
    rules: RULES_BYTES,
    tree: TREE_BYTES,
    allowNodeErrors: true,
  });

  // Promise-wrapped core bindings normalize to the same ABI 5 core exports
  // table and memory before adapter validation.
  const shapes = [
    ['promise core binding', { core: Promise.resolve(core) }],
    ['promise styleCore binding', { styleCore: Promise.resolve(core) }],
    ['async load returning wrapper', { core: Promise.resolve({ exports: core.exports, memory: core.memory }) }],
    ['promise load returning binding', { unifiedCore: Promise.resolve(core) }],
    ['promise coreExports + sharedMemory', { coreExports: Promise.resolve(core.exports), memory: core.memory }],
    ['promise instance', { instance: Promise.resolve(new WebAssembly.Instance(new WebAssembly.Module(coreBytes), {})) }],
  ];
  for (const [label, options] of shapes) {
    const adapter = await createStyleCoreAdapterAsync(options);
    assert.equal(adapter.mode, 'unified-core', label);
    assert.equal(adapter.coreAbiVersion, 5, label);
    assert.equal(adapter.capabilities, 0x7ffffffe, label);
    const out = adapter.resolve({ rules: RULES_BYTES, tree: TREE_BYTES, allowNodeErrors: true });
    assertCoreParity(out, baseline, label);
  }
});

async function createStyleCoreAdapterAsync(options) {
  const resolved = {};
  for (const [key, value] of Object.entries(options)) {
    resolved[key] = await value;
  }
  return createStyleCoreAdapter(resolved);
}

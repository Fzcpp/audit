/**
 * M116/M195 end-to-end: the committed unified core wasm
 * (`crates/audit-core/dist/audit_core.wasm`, linking the four kernels) hosts
 * the style kernel; `createStyleKernelBridge` accepts the unified core
 * `{ exports, memory }` binding/loader shapes and resolves the live
 * non-canonical UST1 v1 side-table payload (M182) plus all four reconstructed
 * string pools, byte-identical to the standalone style kernel wasm on the
 * same rules/tree corpus.
 *
 * M195 rebuilt the committed unified core after M180 (font arena input
 * staging) and M182 (style UST1 payload + audit-ust1 feature gate); M227
 * refreshed it again (with the v2 artifact) after M209 layout zero-copy
 * inputs and M210 render-plan abi-v2 shadows/backgroundLayers; M224
 * rebuilt both profiles against the renumbered audit-ust1 gridTracks mask
 * (style kernel dist + unified core emit the new mask), keeping the same
 * ABI surface; M239 rebuilt both profiles again against the M229 layout
 * UST1 side-table consumer kernel (style payload pins here unchanged);
 * M244 rebuilt both profiles once more against the M236 style kernel
 * (gridTracks emission + env() safe-area support, standalone style dist
 * 674783 B sha256 3e7a69e1…; style payload pins here unchanged, see
 * `test/air-kernel-core/style-grid-env-core-consumer.test.mjs` for the
 * M236 core-level acceptance pins);
 * before the M195 rebuild the core still emitted legacy SST1 v2.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  StyleKernelBridge,
  STYLE_KERNEL_ABI_VERSION,
  STYLE_KERNEL_REQUIRED_EXPORTS,
  STYLE_KERNEL_SIDE_TABLE_COUNT,
  STYLE_KERNEL_SST1_STRING_POOL_COUNT,
  STYLE_KERNEL_SST1_STRING_POOLS,
  STYLE_KERNEL_UST1_MAGIC,
  STYLE_KERNEL_UST1_VERSION,
  createStyleKernelBridge,
  createStyleKernelBridgeAsync,
  decodeSideTables,
  decodeUst1SideTables,
  encodeTree,
} from '../../src/air-kernel-bridge/style-kernel-bridge.mjs';
import {
  CORE_ABI_VERSION,
  CORE_CAPABILITY_BITS,
  CORE_NAMESPACE_CAPABILITY,
  CORE_WASM_RELATIVE_PATH,
  loadCoreWasm,
  loadCoreWasmAsync,
} from '../../src/air-kernel-core/core-loader.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { CORPUS_RULES, VIEWPORT, buildCorpus } from '../air-style-kernel/corpus.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const STYLE_WASM_URL = new URL(
  '../../crates/audit-style-kernel/dist/audit_style_kernel.wasm',
  import.meta.url,
);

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
const TREE_BYTES = encodeTree(buildCorpus().root, { viewport: VIEWPORT });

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
  assert.deepEqual(decodeUst1SideTables(out.sideBytes), out.sideTables, `${label}: UST1 decoder agrees`);
  assert.deepEqual(decodeSideTables(out.sideBytes), out.sideTables, `${label}: magic dispatch agrees`);
  assert.deepEqual(out.sideTables, baseline.sideTables, `${label}: pools match standalone wasm`);
  for (const pool of STYLE_KERNEL_SST1_STRING_POOLS) {
    assert.ok(Array.isArray(out.sideTables[pool]), `${label}: pool ${pool} decoded`);
    assert.ok(out.sideTables[pool].length > 0, `${label}: pool ${pool} non-empty`);
  }
  assert.deepEqual(out.sideTables.resources, ['bg.png', 'a.png', 'b.png'], label);
  assert.ok(out.sideTables.fontFamilies.includes('"Test Font", monospace'), label);
  assert.ok(out.sideTables.keyframes.includes('spin'), label);
  assert.ok(out.sideTables.properties.includes('opacity'), label);
}

test('M116/M195 committed audit_core.wasm exposes the linked style namespace and resolves UST1 v1 through the bridge', () => {
  assert.equal(CORE_WASM_RELATIVE_PATH, 'crates/audit-core/dist/audit_core.wasm');
  const coreBytes = readBytes(CORE_WASM_URL);
  const core = loadCoreWasm({ wasmBytes: coreBytes });
  assert.equal(core.exports.air_core_abi_version(), CORE_ABI_VERSION);
  assert.equal(core.exports.air_core_abi_version(), 1);
  assert.equal(core.capabilities, CORE_CAPABILITY_BITS.KNOWN_MASK);
  assert.ok((core.capabilities & CORE_NAMESPACE_CAPABILITY.style) !== 0, 'style capability bit set');
  assert.equal(core.memory, core.exports.memory);
  assert.equal(Object.keys(core.exports).length, 112);
  for (const name of STYLE_KERNEL_REQUIRED_EXPORTS) {
    if (name === 'memory') continue;
    assert.equal(typeof core.exports[name], 'function', `unified core must export ${name}`);
  }
  assert.equal(core.exports.air_style_abi_version(), STYLE_KERNEL_ABI_VERSION);

  const baseline = createStyleKernelBridge({ wasmBytes: readBytes(STYLE_WASM_URL) }).resolve({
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
  assert.ok(baseline.sideTables.resources.length > 0);

  const shapes = [
    ['loadCoreWasm { exports, memory, capabilities }', { core }],
    ['core wrapper { exports, memory }', { core: { exports: core.exports, memory: core.memory } }],
    ['styleKernelCore alias', { styleKernelCore: core }],
    ['unifiedCore alias', { unifiedCore: { exports: core.exports, memory: core.memory } }],
    ['core WebAssembly.Instance', { core: new WebAssembly.Instance(new WebAssembly.Module(coreBytes), {}) }],
    ['coreExports + sharedMemory', { coreExports: core.exports, sharedMemory: core.memory }],
    ['exports + memory aliases', { exports: core.exports, memory: core.memory }],
    ['loadBytes returning unified binding', { loadBytes: () => ({ exports: core.exports, memory: core.memory }) }],
    ['loadWasmBytes returning loadCoreWasm result', { loadWasmBytes: () => core }],
  ];
  for (const [label, options] of shapes) {
    const bridge = createStyleKernelBridge(options);
    assert.ok(bridge instanceof StyleKernelBridge, label);
    const out = bridge.resolve({ rules: RULES_BYTES, tree: TREE_BYTES, allowNodeErrors: true });
    assert.equal(out.status, 0, label);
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
});

test('M116/M195 committed audit_core.wasm resolves UST1 v1 through async unified-core loader shapes', async () => {
  const coreBytes = readBytes(CORE_WASM_URL);
  const core = await loadCoreWasmAsync({ wasmBytes: coreBytes });
  const baseline = createStyleKernelBridge({ core }).resolve({
    rules: RULES_BYTES,
    tree: TREE_BYTES,
    allowNodeErrors: true,
  });

  const asyncShapes = [
    ['promise core binding', { core: Promise.resolve(core) }],
    ['promise styleKernelCore binding', { styleKernelCore: Promise.resolve(core) }],
    ['async loadBytes returning wrapper', { loadBytes: async () => ({ exports: core.exports, memory: core.memory }) }],
    ['promise loadBytes returning binding', { loadBytes: Promise.resolve(core) }],
    ['async loadWasmBytes returning loadCoreWasm result', { loadWasmBytes: async () => core }],
  ];
  for (const [label, options] of asyncShapes) {
    const bridge = await createStyleKernelBridgeAsync(options);
    assert.ok(bridge instanceof StyleKernelBridge, label);
    const out = bridge.resolve({ rules: RULES_BYTES, tree: TREE_BYTES, allowNodeErrors: true });
    assert.equal(out.nodeCount, baseline.nodeCount, label);
    assert.deepEqual(Array.from(out.errors), Array.from(baseline.errors), label);
    assert.deepEqual(Array.from(out.sideBytes), Array.from(baseline.sideBytes), label);
    assertUst1V1Pools(out, baseline, label);
  }
});

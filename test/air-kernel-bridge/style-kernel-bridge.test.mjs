/**
 * M67 tests: standalone JS adapter for the audit-style-kernel wasm artifact.
 *
 * Covers wasm loading/injection (bytes/embeddedBytes/loadBytes sync+async/
 * module/exports), AST1 tree encoding parity with the M15 test harness,
 * full corpus parity against `StyleResolver` + `style-record-v2-emit.mjs`,
 * UST1 side-table decoding parity (live payload; legacy SST1 v2 migration
 * path stays covered), typed fail-closed errors, session state
 * machine + atomicity + disposal, determinism, mutation teeth and wasm memory
 * growth.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  StyleKernelBridge,
  StyleKernelError,
  StyleKernelSession,
  STYLE_KERNEL_ABI_VERSION,
  STYLE_KERNEL_APR1_ERROR,
  STYLE_KERNEL_ERROR,
  STYLE_KERNEL_NODE_ERROR,
  STYLE_KERNEL_RECORD_WORDS,
  STYLE_KERNEL_REQUIRED_EXPORTS,
  STYLE_KERNEL_SIDE_TABLE_COUNT,
  STYLE_KERNEL_SST1_STRING_POOLS,
  STYLE_KERNEL_SST1_STRING_POOL_COUNT,
  STYLE_KERNEL_SST1_VERSION,
  STYLE_KERNEL_TREE_ERROR,
  STYLE_KERNEL_UST1_MAGIC,
  STYLE_KERNEL_UST1_VERSION,
  STYLE_KERNEL_WASM_RELATIVE_PATH,
  apr1StatusToJsErrorName,
  collectElementNodeIndices,
  createStyleKernelBridge,
  createStyleKernelBridgeAsync,
  decodeSideTables,
  decodeUst1SideTables,
  describeStyleKernelNodeError,
  encodeTree,
} from '../../src/air-kernel-bridge/style-kernel-bridge.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_V2_ENUM,
  STYLE_V2_REV1_RESERVED_WORDS,
  STYLE_V2_REV1_WORD,
  STYLE_V2_SIDE_REF,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';
import { SIDE_TABLE_KIND } from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  createStyleRecordV2EmitContext,
  decodeStyleRecordV2Fields,
  emitStyleRecordV2ForNode,
  getStyleRecordV2Interner,
} from '../../src/air-style/style-record-v2-emit.mjs';
import {
  encodePrecompiledRules,
  decodePrecompiledRules,
} from '../../tools/air-compiler/precompiled-rules.mjs';
import { CORPUS_FAIL_CLOSED, CORPUS_RULES, buildCorpus, VIEWPORT } from '../air-style-kernel/corpus.mjs';
import {
  encodeTree as referenceEncodeTree,
  elementNodeIndices as referenceElementNodeIndices,
} from '../air-style-kernel/tree-encode.mjs';
import {
  decodeSst1 as referenceDecodeSst1,
  decodeSideTables as referenceDecodeSideTables,
  decodeUst1SideTables as referenceDecodeUst1SideTables,
  loadWasmBytes,
} from '../air-style-kernel/wasm.mjs';
import { doc, el, textNode } from '../air-style/helpers.mjs';

const BRIDGE_SOURCE_PATH = fileURLToPath(
  new URL('../../src/air-kernel-bridge/style-kernel-bridge.mjs', import.meta.url),
);

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function tablesWithPools(tables) {
  const interner = getStyleRecordV2Interner(tables);
  const out = { ...tables };
  out.resources = [...interner.resources.keys()];
  out.fontFamilies = [...interner.fontFamilies.keys()];
  out.keyframes = [...interner.keyframes.keys()];
  out.properties = [...interner.properties.keys()];
  return out;
}

// M182: the live side-table stream is UST1, which stores f32 row values; the
// decoded rows are the JS emitter tables projected to f32.
function f32RoundDeep(value) {
  if (typeof value === 'number') {
    const rounded = Math.fround(value);
    return rounded === 0 ? 0 : rounded;
  }
  if (Array.isArray(value)) return value.map(f32RoundDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = f32RoundDeep(value[key]);
    return out;
  }
  return value;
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

function describeNode(node) {
  const cls = node.className ? `.${String(node.className).split(/\s+/).join('.')}` : '';
  return `<${String(node.tagName || '?').toLowerCase()}${cls}${node.id ? `#${node.id}` : ''}>`;
}

function isFailClosedNode(node, failClosed) {
  return failClosed.has(String(node.className || ''));
}

function expectedFromJs(rulesBytes, failClosed = new Set()) {
  const decoded = decodePrecompiledRules(rulesBytes);
  const resolver = new StyleResolver();
  resolver.setRules(decoded.rules);
  const { root } = buildCorpus();
  const pseudoStates = (node) => node.__pseudoStates || [];
  resolver.resolveTree(root, { viewport: VIEWPORT, pseudoStates });
  const context = createStyleRecordV2EmitContext({ viewport: VIEWPORT });
  const indexed = referenceElementNodeIndices(root);
  const records = new Map();
  const failClosedJs = new Map();
  for (const { node } of indexed) {
    if (failClosed.has(String(node.className || ''))) {
      const scratch = createStyleRecordV2EmitContext({ viewport: VIEWPORT });
      const words = emitStyleRecordV2ForNode(resolver, node, {
        viewport: VIEWPORT,
        pseudoStates,
        context: scratch,
      });
      assert.ok(words instanceof Uint32Array, 'JS emitter must return a 128-word record');
      failClosedJs.set(node, words);
      continue;
    }
    const words = emitStyleRecordV2ForNode(resolver, node, {
      viewport: VIEWPORT,
      pseudoStates,
      context,
    });
    assert.ok(words instanceof Uint32Array, 'JS emitter must return a 128-word record');
    records.set(node, words);
  }
  return { root, indexed, records, failClosedJs, tables: context.tables };
}

// M167 flipped the JS emitter default to schema rev 1. The default AST1
// tree (no TREE_FLAG_SCHEMA_REV1) still emits rev0 kernel records, so those
// tests compare against the JS rev1 emitter's rev0 projection.
function rev0Projection(words) {
  const projected = new Uint32Array(words);
  projected[0] = 0;
  for (let word = 120; word < 128; word += 1) projected[word] = 0;
  return projected;
}

function projectExpectedRev0(expected) {
  const records = new Map();
  for (const [node, words] of expected.records) records.set(node, rev0Projection(words));
  return { ...expected, records };
}

function assertRecordsParity(run, expected, failClosed = new Set()) {
  const { indexed, records } = expected;
  assert.ok(run.nodeCount >= indexed.length, 'node count covers all elements');
  for (const { node, index } of indexed) {
    if (isFailClosedNode(node, failClosed)) {
      assert.equal(run.errors[index], 2, `fail-closed row error ${run.errors[index]} for ${describeNode(node)}`);
      assert.ok(run.records[index].every((w) => w === 0), `zeroed record for fail-closed ${describeNode(node)}`);
      continue;
    }
    if (run.errors[index] !== 0) {
      assert.fail(`rust row error ${run.errors[index]} for ${describeNode(node)}`);
    }
    const actual = Array.from(run.records[index]);
    const want = Array.from(records.get(node));
    assert.deepEqual(actual, want, `record mismatch for ${describeNode(node)}`);
  }
}

function hasCode(code, inspect) {
  return (err) => {
    assert.ok(err instanceof StyleKernelError, `expected StyleKernelError, got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.code, code, `unexpected error code ${err && err.code} (${err && err.message})`);
    if (inspect) inspect(err);
    return true;
  };
}

function fakeExports({ abiVersion = 1 } = {}) {
  const exportsObj = { memory: { buffer: new ArrayBuffer(0) } };
  for (const name of STYLE_KERNEL_REQUIRED_EXPORTS) {
    if (name === 'memory') continue;
    exportsObj[name] = name === 'air_style_abi_version' ? () => abiVersion : () => 0;
  }
  return exportsObj;
}

const WASM_BYTES = loadWasmBytes();
const bridge = createStyleKernelBridge({ wasmBytes: WASM_BYTES });
const CORPUS_RULES_BYTES = rulesToApr1(CORPUS_RULES);
const CORPUS_TREE = buildCorpus().root;
const CORPUS_TREE_BYTES = encodeTree(CORPUS_TREE, { viewport: VIEWPORT });
const CORPUS_TREE_BYTES_REV1 = encodeTree(CORPUS_TREE, { viewport: VIEWPORT, schemaRev: 1 });
const CORPUS_FAIL_CLOSED_SET = new Set(CORPUS_FAIL_CLOSED);

// ---------------------------------------------------------------------------
// 1. Source hygiene
// ---------------------------------------------------------------------------

test('M67 bridge source is host-neutral: no host imports/globals, no dynamic code, LF endings', () => {
  const source = readFileSync(BRIDGE_SOURCE_PATH, 'utf8');
  assert.equal(source.includes('\r'), false, 'bridge source must use LF line endings');
  assert.ok(source.length > 0);
  const forbidden = [
    ['no', 'de:'].join(''),
    ['from ', "'"].join('') + 'node',
    'require(',
    'process.',
    'globalThis',
    ['Text', 'Encoder'].join(''),
    ['Text', 'Decoder'].join(''),
    ['docu', 'ment'].join(''),
    ['win', 'dow'].join(''),
    ['ev', 'al('].join(''),
    ['new ', 'Func', 'tion('].join(''),
    'D:/',
    "import(",
  ];
  for (const token of forbidden) {
    assert.equal(source.includes(token), false, `bridge source must not contain ${JSON.stringify(token)}`);
  }
  assert.equal(STYLE_KERNEL_WASM_RELATIVE_PATH, 'crates/audit-style-kernel/dist/audit_style_kernel.wasm');
  assert.equal(STYLE_KERNEL_ABI_VERSION, 1);
  assert.equal(STYLE_KERNEL_RECORD_WORDS, 128);
  assert.equal(STYLE_KERNEL_SIDE_TABLE_COUNT, 12);
  assert.equal(STYLE_KERNEL_REQUIRED_EXPORTS.length, 16);
  assert.ok(STYLE_KERNEL_REQUIRED_EXPORTS.includes('memory'));
  assert.ok(STYLE_KERNEL_REQUIRED_EXPORTS.includes('air_style_side_row_count'));
});

// ---------------------------------------------------------------------------
// 2. Wasm loading / injection / fail-closed typed errors
// ---------------------------------------------------------------------------

test('M67 wasm loading: bytes, embeddedBytes, loadBytes (sync), module, instance, injected WebAssembly', async () => {
  assert.ok(bridge instanceof StyleKernelBridge);
  assert.equal(bridge.abiVersion, 1);
  assert.equal(bridge.wasmRelativePath, STYLE_KERNEL_WASM_RELATIVE_PATH);
  assert.ok(bridge instanceof StyleKernelBridge);

  const fromEmbedded = createStyleKernelBridge({ embeddedBytes: WASM_BYTES });
  assert.ok(fromEmbedded instanceof StyleKernelBridge);

  const fromLoader = createStyleKernelBridge({ loadBytes: () => WASM_BYTES });
  assert.ok(fromLoader instanceof StyleKernelBridge);

  const fromArrayBuffer = createStyleKernelBridge({ wasmBytes: WASM_BYTES.buffer.slice(0) });
  assert.ok(fromArrayBuffer instanceof StyleKernelBridge);

  const fromView = createStyleKernelBridge({ wasmBytes: new DataView(WASM_BYTES.buffer, WASM_BYTES.byteOffset, WASM_BYTES.byteLength) });
  assert.ok(fromView instanceof StyleKernelBridge);

  const fromByteArray = createStyleKernelBridge({ wasmBytes: Array.from(WASM_BYTES) });
  assert.ok(fromByteArray instanceof StyleKernelBridge);

  const module = new WebAssembly.Module(WASM_BYTES);
  const fromModule = createStyleKernelBridge({ wasmModule: module });
  assert.ok(fromModule instanceof StyleKernelBridge);

  const instance = new WebAssembly.Instance(module, {});
  const fromExports = createStyleKernelBridge({ wasmExports: instance.exports });
  assert.ok(fromExports instanceof StyleKernelBridge);
  const fromInstance = createStyleKernelBridge({ instance });
  assert.ok(fromInstance instanceof StyleKernelBridge);
  const fromExportsMemoryWrapper = createStyleKernelBridge({
    wasmExports: { exports: instance.exports, memory: instance.exports.memory },
  });
  assert.ok(fromExportsMemoryWrapper instanceof StyleKernelBridge);
  const fromExportsWithMemoryOption = createStyleKernelBridge({
    wasmExports: instance.exports,
    memory: instance.exports.memory,
  });
  assert.ok(fromExportsWithMemoryOption instanceof StyleKernelBridge);

  const fromInjectedWA = createStyleKernelBridge({
    wasmBytes: WASM_BYTES,
    WebAssembly: {
      Module: WebAssembly.Module,
      Instance: WebAssembly.Instance,
    },
  });
  assert.ok(fromInjectedWA instanceof StyleKernelBridge);

  const fromCustomInstantiate = createStyleKernelBridge({
    wasmBytes: WASM_BYTES,
    instantiate: (bytes) => new WebAssembly.Instance(new WebAssembly.Module(bytes), {}),
  });
  assert.ok(fromCustomInstantiate instanceof StyleKernelBridge);

  const asyncLoader = await createStyleKernelBridgeAsync({ loadBytes: async () => WASM_BYTES });
  assert.ok(asyncLoader instanceof StyleKernelBridge);

  const asyncPromiseSource = await createStyleKernelBridgeAsync({ wasmBytes: Promise.resolve(WASM_BYTES) });
  assert.ok(asyncPromiseSource instanceof StyleKernelBridge);

  const asyncPromiseLoader = await createStyleKernelBridgeAsync({ loadBytes: Promise.resolve(WASM_BYTES) });
  assert.ok(asyncPromiseLoader instanceof StyleKernelBridge);

  const asyncModule = await createStyleKernelBridgeAsync({ wasmModule: module });
  assert.ok(asyncModule instanceof StyleKernelBridge);

  const asyncCustomInstantiate = await createStyleKernelBridgeAsync({
    loadBytes: async () => WASM_BYTES,
    instantiate: async (bytes) => WebAssembly.instantiate(bytes, {}),
  });
  assert.ok(asyncCustomInstantiate instanceof StyleKernelBridge);

  const viaStaticLoad = await StyleKernelBridge.load({ loadBytes: () => WASM_BYTES });
  assert.ok(viaStaticLoad instanceof StyleKernelBridge);

  // Ergonomic overloads: bytes/function/exports/module passed directly.
  const directBytes = createStyleKernelBridge(WASM_BYTES);
  assert.ok(directBytes instanceof StyleKernelBridge);
  const directLoader = createStyleKernelBridge(() => WASM_BYTES);
  assert.ok(directLoader instanceof StyleKernelBridge);
  const directExports = createStyleKernelBridge(instance.exports);
  assert.ok(directExports instanceof StyleKernelBridge);
  const directModule = createStyleKernelBridge(module);
  assert.ok(directModule instanceof StyleKernelBridge);
  const asyncDirectBytes = await createStyleKernelBridgeAsync(WASM_BYTES);
  assert.ok(asyncDirectBytes instanceof StyleKernelBridge);
  const asyncDirectPromise = await createStyleKernelBridgeAsync(Promise.resolve(WASM_BYTES));
  assert.ok(asyncDirectPromise instanceof StyleKernelBridge);

  // Every loader flavor produces working bridges.
  for (const candidate of [
    fromEmbedded, fromLoader, fromModule, fromExports, fromInstance,
    fromExportsMemoryWrapper, fromExportsWithMemoryOption, fromInjectedWA,
    asyncLoader, viaStaticLoad, directBytes, directLoader, directExports, directModule,
  ]) {
    const session = candidate.createSession();
    assert.ok(session instanceof StyleKernelSession);
    session.dispose();
  }
});

test('M67 wasm loading failures are typed and fail-closed', async () => {
  assert.throws(
    () => createStyleKernelBridge({}),
    hasCode(STYLE_KERNEL_ERROR.INVALID_WASM_SOURCE, (err) => {
      assert.equal(err.details.expectedPath, STYLE_KERNEL_WASM_RELATIVE_PATH);
    }),
  );
  assert.throws(
    () => createStyleKernelBridge(null),
    hasCode(STYLE_KERNEL_ERROR.INVALID_WASM_SOURCE),
  );
  assert.throws(
    () => createStyleKernelBridge({ wasmBytes: 42 }),
    hasCode(STYLE_KERNEL_ERROR.INVALID_WASM_SOURCE),
  );
  assert.throws(
    () => createStyleKernelBridge(42),
    hasCode(STYLE_KERNEL_ERROR.INVALID_OPTIONS),
  );
  assert.throws(
    () => createStyleKernelBridge({ loadBytes: 42 }),
    hasCode(STYLE_KERNEL_ERROR.INVALID_WASM_SOURCE),
  );
  assert.throws(
    () => createStyleKernelBridge({ loadBytes: () => 42 }),
    hasCode(STYLE_KERNEL_ERROR.INVALID_WASM_SOURCE),
  );
  assert.throws(
    () => createStyleKernelBridge({ loadBytes: async () => WASM_BYTES }),
    hasCode(STYLE_KERNEL_ERROR.ASYNC_LOAD_REQUIRED),
  );
  assert.throws(
    () => createStyleKernelBridge({ loadBytes: Promise.resolve(WASM_BYTES) }),
    hasCode(STYLE_KERNEL_ERROR.ASYNC_LOAD_REQUIRED),
  );
  assert.throws(
    () => createStyleKernelBridge({ wasmBytes: Promise.resolve(WASM_BYTES) }),
    hasCode(STYLE_KERNEL_ERROR.ASYNC_LOAD_REQUIRED),
  );
  assert.throws(
    () => createStyleKernelBridge({ wasmBytes: WASM_BYTES, instantiate: async (bytes) => WebAssembly.instantiate(bytes, {}) }),
    hasCode(STYLE_KERNEL_ERROR.ASYNC_LOAD_REQUIRED),
  );

  // Invalid wasm bytes -> compile failure (empty and garbage).
  assert.throws(
    () => createStyleKernelBridge({ wasmBytes: new Uint8Array(0) }),
    hasCode(STYLE_KERNEL_ERROR.WASM_COMPILE_FAILED),
  );
  assert.throws(
    () => createStyleKernelBridge({ wasmBytes: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) }),
    hasCode(STYLE_KERNEL_ERROR.WASM_COMPILE_FAILED),
  );

  // Missing exports are named (memory + every required function).
  const partial = { memory: { buffer: new ArrayBuffer(0) }, air_style_abi_version: () => 1 };
  assert.throws(
    () => createStyleKernelBridge({ wasmExports: partial }),
    hasCode(STYLE_KERNEL_ERROR.MISSING_EXPORT, (err) => {
      assert.ok(err.details.missing.includes('air_style_resolve'));
      assert.ok(err.details.missing.includes('air_style_session_new'));
      assert.ok(err.details.missing.includes('air_style_side_row_count'));
      assert.equal(err.details.missing.includes('memory'), false);
    }),
  );
  const withoutMemory = fakeExports();
  delete withoutMemory.memory;
  assert.throws(
    () => createStyleKernelBridge({ wasmExports: withoutMemory }),
    hasCode(STYLE_KERNEL_ERROR.MISSING_EXPORT, (err) => {
      assert.deepEqual(err.details.missing, ['memory']);
    }),
  );
  // Injected `{ exports, memory }` (unified core shape) and `memory` option
  // supply a shared memory object even when the exports table lacks `memory`.
  const fakeMemory = { buffer: new ArrayBuffer(0) };
  assert.ok(createStyleKernelBridge({ wasmExports: { exports: withoutMemory, memory: fakeMemory } }) instanceof StyleKernelBridge);
  assert.ok(createStyleKernelBridge({ wasmExports: withoutMemory, memory: fakeMemory }) instanceof StyleKernelBridge);

  // ABI version mismatch.
  assert.throws(
    () => createStyleKernelBridge({ wasmExports: fakeExports({ abiVersion: 2 }) }),
    hasCode(STYLE_KERNEL_ERROR.ABI_VERSION_MISMATCH, (err) => {
      assert.equal(err.details.expected, 1);
      assert.equal(err.details.actual, 2);
    }),
  );
  const aVersionExplodes = fakeExports({ abiVersion: 1 });
  aVersionExplodes.air_style_abi_version = () => { throw new Error('boom'); };
  assert.throws(
    () => createStyleKernelBridge({ wasmExports: aVersionExplodes }),
    hasCode(STYLE_KERNEL_ERROR.ABI_VIOLATION),
  );

  // Exports-like object without the expected surface.
  assert.throws(
    () => createStyleKernelBridge({ wasmExports: {} }),
    hasCode(STYLE_KERNEL_ERROR.INVALID_WASM_SOURCE),
  );
  await assert.rejects(
    () => createStyleKernelBridgeAsync({ wasmBytes: new Uint8Array([9, 9, 9, 9]) }),
    hasCode(STYLE_KERNEL_ERROR.WASM_COMPILE_FAILED),
  );
  await assert.rejects(
    () => createStyleKernelBridgeAsync({}),
    hasCode(STYLE_KERNEL_ERROR.INVALID_WASM_SOURCE),
  );
});

// ---------------------------------------------------------------------------
// 2b. Unified core { exports, memory } binding / loader shapes (M116)
// ---------------------------------------------------------------------------

test('M116 unified core { exports, memory } binding/loader shapes are accepted and conflicts fail closed', async () => {
  const wasmModule = new WebAssembly.Module(WASM_BYTES);
  const instance = new WebAssembly.Instance(wasmModule, {});
  const exportsObj = instance.exports;
  const memory = exportsObj.memory;
  const rules = rulesToApr1([{ selector: '.card', declarations: { color: '#112233', width: '10px' } }]);
  const tree = encodeTree(doc([el('div', { className: 'card' })]), { viewport: VIEWPORT });
  const baseline = createStyleKernelBridge(exportsObj).resolve({ rules, tree, allowNodeErrors: true });
  assert.equal(baseline.ok, true);

  const accepted = [
    ['styleKernelCore wrapper', { styleKernelCore: { exports: exportsObj, memory } }],
    ['core wrapper', { core: { exports: exportsObj, memory } }],
    ['unifiedCore wrapper', { unifiedCore: { exports: exportsObj, memory } }],
    ['core instance', { core: instance }],
    ['core exports', { core: exportsObj }],
    ['styleKernelExports + sharedMemory', { styleKernelExports: exportsObj, sharedMemory: memory }],
    ['exports + wasmMemory', { exports: exportsObj, wasmMemory: memory }],
    ['coreExports + styleKernelMemory', { coreExports: exportsObj, styleKernelMemory: memory }],
    ['wrapper + coreMemory alias', { unifiedCore: { exports: exportsObj, memory }, coreMemory: memory }],
    ['wasmExports wrapper { exports, memory }', { wasmExports: { exports: exportsObj, memory } }],
    ['loadBytes returning wrapper', { loadBytes: () => ({ exports: exportsObj, memory }) }],
    ['loadWasmBytes returning wrapper', { loadWasmBytes: () => ({ exports: exportsObj, memory }) }],
    ['loadBytes returning instance', { loadBytes: () => instance }],
    ['loadBytes returning exports', { loadBytes: () => exportsObj }],
  ];
  for (const [label, options] of accepted) {
    const candidate = createStyleKernelBridge(options);
    assert.ok(candidate instanceof StyleKernelBridge, label);
    const out = candidate.resolve({ rules, tree, allowNodeErrors: true });
    assert.equal(out.nodeCount, baseline.nodeCount, label);
    assert.deepEqual(Array.from(out.records[1]), Array.from(baseline.records[1]), label);
    assert.deepEqual(Array.from(out.sideBytes), Array.from(baseline.sideBytes), label);
  }

  // Same binding forwarded as both Instance and its .exports normalizes to one.
  const sameBinding = createStyleKernelBridge({ core: instance, styleKernelExports: exportsObj, memory });
  assert.deepEqual(
    Array.from(sameBinding.resolve({ rules, tree, allowNodeErrors: true }).sideBytes),
    Array.from(baseline.sideBytes),
  );

  // Async loader shapes (promise / async function returning { exports, memory }).
  for (const options of [
    { loadBytes: async () => ({ exports: exportsObj, memory }) },
    { loadBytes: Promise.resolve({ exports: exportsObj, memory }) },
    { styleKernelCore: { exports: exportsObj, memory } },
    { styleKernelCore: Promise.resolve({ exports: exportsObj, memory }) },
  ]) {
    const asyncBridge = await createStyleKernelBridgeAsync(options);
    const out = asyncBridge.resolve({ rules, tree, allowNodeErrors: true });
    assert.deepEqual(Array.from(out.sideBytes), Array.from(baseline.sideBytes));
  }

  // Wrapper memory fills in an exports table that lacks `memory`.
  const withoutMemory = fakeExports();
  delete withoutMemory.memory;
  const fakeMemory = { buffer: new ArrayBuffer(0) };
  const filledSync = createStyleKernelBridge({ loadBytes: () => ({ exports: withoutMemory, memory: fakeMemory }) });
  assert.ok(filledSync instanceof StyleKernelBridge);
  const filledWrapper = createStyleKernelBridge({ core: { exports: withoutMemory, memory: fakeMemory } });
  assert.ok(filledWrapper instanceof StyleKernelBridge);
  const filledAsync = await createStyleKernelBridgeAsync({
    loadBytes: async () => ({ exports: withoutMemory, memory: fakeMemory }),
  });
  assert.ok(filledAsync instanceof StyleKernelBridge);

  // Conflicting bindings, conflicting memories and invalid memories fail closed.
  const otherInstance = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {});
  assert.throws(
    () => createStyleKernelBridge({ styleKernelExports: exportsObj, coreExports: otherInstance.exports }),
    hasCode(STYLE_KERNEL_ERROR.INJECTION_CONFLICT, (err) => {
      assert.deepEqual(err.details.conflict, ['styleKernelExports', 'coreExports']);
    }),
  );
  assert.throws(
    () => createStyleKernelBridge({ core: instance, wasmExports: otherInstance.exports }),
    hasCode(STYLE_KERNEL_ERROR.INJECTION_CONFLICT),
  );
  assert.throws(
    () => createStyleKernelBridge({ styleKernelExports: exportsObj, memory: fakeMemory }),
    hasCode(STYLE_KERNEL_ERROR.MEMORY_CONFLICT),
  );
  assert.throws(
    () => createStyleKernelBridge({ styleKernelCore: { exports: exportsObj, memory: fakeMemory } }),
    hasCode(STYLE_KERNEL_ERROR.MEMORY_CONFLICT),
  );
  assert.throws(
    () => createStyleKernelBridge({ styleKernelCore: { exports: exportsObj }, sharedMemory: fakeMemory }),
    hasCode(STYLE_KERNEL_ERROR.MEMORY_CONFLICT),
  );
  assert.throws(
    () => createStyleKernelBridge({ styleKernelExports: exportsObj, memory: { nope: true } }),
    hasCode(STYLE_KERNEL_ERROR.MEMORY_INVALID),
  );
  assert.throws(
    () => createStyleKernelBridge({ styleKernelCore: { exports: exportsObj, memory: 42 } }),
    hasCode(STYLE_KERNEL_ERROR.MEMORY_INVALID),
  );
  assert.throws(
    () => createStyleKernelBridge({ styleKernelExports: exportsObj, wasmMemory: 'nope' }),
    hasCode(STYLE_KERNEL_ERROR.MEMORY_INVALID),
  );
  assert.throws(
    () => createStyleKernelBridge({ loadBytes: () => ({ exports: exportsObj, memory: fakeMemory }) }),
    hasCode(STYLE_KERNEL_ERROR.MEMORY_CONFLICT),
  );
  await assert.rejects(
    () => createStyleKernelBridgeAsync({ loadBytes: async () => ({ exports: exportsObj, memory: fakeMemory }) }),
    hasCode(STYLE_KERNEL_ERROR.MEMORY_CONFLICT),
  );
  // Malformed bindings and memory-only injection are rejected.
  assert.throws(
    () => createStyleKernelBridge({ core: 'not-a-binding' }),
    hasCode(STYLE_KERNEL_ERROR.INVALID_WASM_SOURCE),
  );
  assert.throws(
    () => createStyleKernelBridge({ core: {} }),
    hasCode(STYLE_KERNEL_ERROR.INVALID_WASM_SOURCE),
  );
  assert.throws(
    () => createStyleKernelBridge({ core: { exports: {} } }),
    hasCode(STYLE_KERNEL_ERROR.MISSING_EXPORT),
  );
  assert.throws(
    () => createStyleKernelBridge({ memory: fakeMemory }),
    hasCode(STYLE_KERNEL_ERROR.INVALID_WASM_SOURCE),
  );
});

// ---------------------------------------------------------------------------
// 3. AST1 tree encoder parity
// ---------------------------------------------------------------------------

test('M67 encodeTree is byte-identical to the M15 harness and indices map to pre-order positions', () => {
  const corpusBytes = encodeTree(CORPUS_TREE, { viewport: VIEWPORT });
  const referenceBytes = referenceEncodeTree(CORPUS_TREE, { viewport: VIEWPORT });
  assert.deepEqual(Array.from(corpusBytes), Array.from(referenceBytes));

  const customRoot = doc([
    el('div', {
      id: 'x',
      className: 'a b',
      disabled: true,
      checked: true,
      attributes: { 'data-x': '1', hidden: '', 'data-b': true },
      style: {
        color: '#fff',
        width: { value: '10px', important: true },
        height: '5px',
        opacity: 0.5,
        skipped: null,
        cssText: 'ignored',
        length: 99,
      },
      children: [
        textNode('hello'),
        {
          tagName: '#COMMENT',
          childNodes: [],
          textContent: 'note',
          className: '',
          attributes: {},
          style: {},
        },
        el('span', { className: 'inner', children: [textNode('')] }),
      ],
    }),
  ]);
  customRoot.__pseudoStates = ['hover', 'FOCUS-VISIBLE', 'bogus'];
  customRoot.childNodes[0].__pseudoStates = ['disabled', 'checked', 'enabled', 'focus-within'];

  const customOptions = { viewport: { width: 640, height: 480 }, defaultFontSize: 14, uaDefaults: false };
  assert.deepEqual(
    Array.from(encodeTree(customRoot, customOptions)),
    Array.from(referenceEncodeTree(customRoot, customOptions)),
  );
  assert.deepEqual(
    Array.from(encodeTree(customRoot)),
    Array.from(referenceEncodeTree(customRoot, {})),
  );
  // M141/M167: schemaRev 1 forwards TREE_FLAG_SCHEMA_REV1 and stays
  // byte-identical to the M15 harness; invalid revs fail closed typed.
  const rev1Options = { viewport: { width: 640, height: 480 }, defaultFontSize: 14, schemaRev: 1 };
  assert.deepEqual(
    Array.from(encodeTree(customRoot, rev1Options)),
    Array.from(referenceEncodeTree(customRoot, rev1Options)),
  );
  assert.deepEqual(
    Array.from(encodeTree(CORPUS_TREE, { viewport: VIEWPORT, schemaRev: 1 })),
    Array.from(referenceEncodeTree(CORPUS_TREE, { viewport: VIEWPORT, schemaRev: 1 })),
  );
  for (const badSchemaRev of [2, -1, '1', null]) {
    assert.throws(
      () => encodeTree(customRoot, { schemaRev: badSchemaRev }),
      hasCode(STYLE_KERNEL_ERROR.INVALID_TREE),
      `schemaRev ${JSON.stringify(badSchemaRev)} must fail closed`,
    );
  }

  assert.deepEqual(collectElementNodeIndices(CORPUS_TREE), referenceElementNodeIndices(CORPUS_TREE));
  assert.deepEqual(collectElementNodeIndices(customRoot), referenceElementNodeIndices(customRoot));

  const stringStyleRoot = doc([el('div', { style: {} })]);
  stringStyleRoot.childNodes[0].style = 'color: red';
  assert.throws(
    () => encodeTree(stringStyleRoot),
    hasCode(STYLE_KERNEL_ERROR.INVALID_TREE),
  );
  assert.throws(
    () => encodeTree(null),
    hasCode(STYLE_KERNEL_ERROR.INVALID_TREE),
  );
  assert.throws(
    () => encodeTree({ tagName: 'DIV', childNodes: [null] }),
    hasCode(STYLE_KERNEL_ERROR.INVALID_TREE),
  );
  assert.throws(() => collectElementNodeIndices(null), hasCode(STYLE_KERNEL_ERROR.INVALID_TREE));
});

// ---------------------------------------------------------------------------
// 4. Corpus parity vs StyleResolver + style-record-v2-emit
// ---------------------------------------------------------------------------

test('M67 corpus parity: 128-word records, typed row errors, UST1 side tables and decoded views match JS', () => {
  const expected = expectedFromJs(CORPUS_RULES_BYTES, CORPUS_FAIL_CLOSED_SET);
  const expectedRev0 = projectExpectedRev0(expected);
  const run = bridge.resolve({
    rules: CORPUS_RULES_BYTES,
    tree: CORPUS_TREE_BYTES,
    allowNodeErrors: true,
  });

  assert.equal(run.status, 0);
  assert.equal(run.rulesStatus, 0);
  assert.equal(run.treeStatus, 0);
  assert.equal(run.abiVersion, 1);
  assert.equal(run.nodeCount, run.records.length);
  assert.equal(run.nodeCount, run.errors.length);
  assert.equal(run.ok, false);
  assert.equal(run.errorCount, CORPUS_FAIL_CLOSED.length);
  assert.equal(run.nodeErrors.length, CORPUS_FAIL_CLOSED.length);

  const failClosedCount = expected.indexed.filter(({ node }) => isFailClosedNode(node, CORPUS_FAIL_CLOSED_SET)).length;
  assert.equal(failClosedCount, CORPUS_FAIL_CLOSED.length, 'corpus must contain every fail-closed env node');
  assert.equal(run.recomputedCount, expected.indexed.length - failClosedCount);

  for (const { node, index } of expected.indexed) {
    if (isFailClosedNode(node, CORPUS_FAIL_CLOSED_SET)) {
      assert.equal(run.errors[index], 2, `fail-closed env node ${describeNode(node)} must report error 2`);
      assert.ok(run.records[index].every((w) => w === 0), `fail-closed env node ${describeNode(node)} record must be zeroed`);
    } else {
      assert.equal(run.errors[index], 0, `unexpected row error ${run.errors[index]} for ${describeNode(node)}`);
    }
  }
  for (const entry of run.nodeErrors) {
    assert.equal(entry.code, STYLE_KERNEL_NODE_ERROR.UNSUPPORTED);
    assert.equal(entry.name, 'UNSUPPORTED');
    assert.equal(entry.errorCode, STYLE_KERNEL_ERROR.NODE_UNSUPPORTED);
    assert.ok(entry.message.length > 0);
    assert.equal(expected.indexed.some(({ index }) => index === entry.nodeIndex), true);
  }
  assert.deepEqual(
    run.nodeErrors.map((entry) => entry.nodeIndex),
    expected.indexed
      .filter(({ node }) => isFailClosedNode(node, CORPUS_FAIL_CLOSED_SET))
      .map(({ index }) => index),
  );

  assertRecordsParity(run, expectedRev0, CORPUS_FAIL_CLOSED_SET);

  // Raw side-table dump equality (row ids, row fields, row order, interned ids)
  // plus the UST1 v1 string pool reconstructed into the four category pools.
  // M182: the live payload is a non-canonical UST1 v1 stream with f32 rows.
  assert.equal(STYLE_KERNEL_UST1_MAGIC, 'UST1');
  assert.equal(STYLE_KERNEL_UST1_VERSION, 1);
  assert.equal(String.fromCharCode(...run.sideBytes.slice(0, 4)), STYLE_KERNEL_UST1_MAGIC);
  const header = new DataView(run.sideBytes.buffer, run.sideBytes.byteOffset, run.sideBytes.byteLength);
  assert.equal(header.getUint32(4, true), STYLE_KERNEL_UST1_VERSION, 'UST1 header carries version 1');
  assert.equal(header.getUint32(8, true), 1, 'UST1 schemaRev');
  assert.equal(header.getUint32(12, true), 1, 'UST1 styleSchemaRev');
  const flags = header.getUint32(16, true);
  assert.equal(flags & 1, 0, 'non-canonical insertion-order rows');
  assert.equal(flags & 2, 2, 'string pool flag set');
  assert.equal(header.getUint32(24, true), 0, 'styleCount metadata');
  assert.equal(header.getUint32(28, true), STYLE_KERNEL_SIDE_TABLE_COUNT, 'UST1 table count');
  assert.equal(header.getUint32(44, true), 16, 'table directory offset words');
  assert.equal(header.getUint32(48, true), 72, 'table directory words');
  const expectedSideTables = f32RoundDeep(tablesWithPools(expected.tables));
  assert.deepEqual(run.sideTables, expectedSideTables);
  for (const pool of STYLE_KERNEL_SST1_STRING_POOLS) {
    assert.ok(run.sideTables[pool].length > 0, `UST1 string pool ${pool} must be non-empty`);
  }
  assert.deepEqual(run.sideTables.resources, ['bg.png', 'a.png', 'b.png']);
  assert.ok(run.sideTables.fontFamilies.includes('"Test Font", monospace'));
  assert.ok(run.sideTables.keyframes.includes('spin'));
  assert.ok(run.sideTables.properties.includes('opacity'));
  // The magic-dispatching decoder, the UST1 decoder and both M182 reference
  // decoders agree on the same bytes.
  assert.deepEqual(run.sideTables, decodeUst1SideTables(run.sideBytes));
  assert.deepEqual(run.sideTables, referenceDecodeUst1SideTables(run.sideBytes));
  assert.deepEqual(run.sideTables, referenceDecodeSideTables(run.sideBytes));
  assert.equal(run.sideRowCounts.length, STYLE_KERNEL_SIDE_TABLE_COUNT);
  for (let kind = 0; kind < STYLE_KERNEL_SIDE_TABLE_COUNT; kind += 1) {
    assert.equal(run.sideRowCounts[kind], run.sideTables[SIDE_TABLE_KIND[kind]].length, `row count ${SIDE_TABLE_KIND[kind]}`);
  }

  // Decoded StyleRecord v2 field views agree per node.
  for (const { node, index } of expected.indexed) {
    if (isFailClosedNode(node, CORPUS_FAIL_CLOSED_SET)) continue;
    const jsView = decodeStyleRecordV2Fields(expectedRev0.records.get(node), expectedSideTables);
    const rustView = decodeStyleRecordV2Fields(run.records[index], run.sideTables);
    assert.deepEqual(rustView, jsView, `decoded view mismatch for ${describeNode(node)}`);
  }

  // Corpus coverage: every implemented side table is exercised (non-vacuous),
  // and the out-of-slice gridTracks table stays empty.
  for (const kind of [
    'gradients', 'shadows', 'transforms', 'clipShapes', 'filters', 'backdropFilters',
    'backgroundLayers', 'animations', 'textExtras', 'tableStyles', 'images',
  ]) {
    assert.ok(run.sideTables[kind].length > 0, `corpus must exercise side table ${kind}`);
  }
  assert.equal(run.sideTables.gridTracks.length, 0);
  const animEntries = run.sideTables.animations.flatMap((row) => row.entries);
  assert.ok(animEntries.length > 0, 'animations table carries entries');
  assert.ok(animEntries.some((entry) => entry.keyframesRef > 0), 'corpus exercises animation entries');
  assert.ok(animEntries.some((entry) => entry.propertyId > 0), 'corpus exercises transition entries');
  assert.ok(animEntries.some((entry) => entry.stepsCount > 0), 'corpus exercises steps easing entries');
  assert.ok(animEntries.every((entry) => Array.isArray(entry.easingStops)), 'entries carry easingStops lists');
  const gradientCenterX = run.sideTables.gradients.map((row) => row.center.x);
  assert.ok(
    gradientCenterX.some((len) => len.unit === 8 && len.value === 10 && len.pxTerm === 2),
    'UST1 length rows read the px_term flag and value (linear % + px)',
  );
  assert.ok(
    gradientCenterX.some((len) => !Object.prototype.hasOwnProperty.call(len, 'pxTerm')),
    'UST1 length rows without px_term omit the field',
  );
  assert.deepEqual(
    SIDE_TABLE_KIND.filter((kind) => !Object.prototype.hasOwnProperty.call(run.sideTables, kind)),
    [],
    'UST1 decode must expose all 12 side-table kinds',
  );

  // Literal spot checks (independent of the parity comparison).
  const byIndex = new Map(expected.indexed.map(({ node, index }) => [describeNode(node), index]));
  const cardIdx = byIndex.get('<div.card.active#main>');
  assert.ok(cardIdx !== undefined);
  const card = run.records[cardIdx];
  assert.equal(card[STYLE_V2_WORD.DISPLAY], 5, 'display flex');
  assert.equal(card[STYLE_V2_WORD.POSITION], 2, 'position relative');
  assert.equal(card[STYLE_V2_WORD.WIDTH_UNIT], STYLE_V2_UNIT.px);
  assert.equal(card[STYLE_V2_WORD.WIDTH_VALUE], 0x43700000);
  assert.equal(card[STYLE_V2_WORD.Z_INDEX_KIND], 1);
  assert.equal(card[STYLE_V2_WORD.Z_INDEX_VALUE], 5);
  const cardDecoded = decodeStyleRecordV2Fields(card, run.sideTables);
  assert.deepEqual(cardDecoded.paint.color, [
    Math.fround(17 / 255),
    Math.fround(34 / 255),
    Math.fround(51 / 255),
    1,
  ]);

  const anchorIdx = byIndex.get('<div.anchor>');
  assert.ok(anchorIdx !== undefined);
  assert.equal(run.errors[anchorIdx], 0);
  const anchorWords = run.records[anchorIdx];
  assert.equal(anchorWords[93], 0x3f800000);
  assert.equal(anchorWords[94], 0);
  assert.equal(anchorWords[95], 0);
  assert.equal(anchorWords[96], 0x3f800000);

  const guestIdx = byIndex.get('<div.hover-guest>');
  assert.ok(guestIdx !== undefined);
  assert.equal(run.errors[guestIdx], 0);
  const f32bits = (v) => new Uint32Array(new Float32Array([v]).buffer)[0];
  assert.equal(run.records[guestIdx][93], f32bits(10 / 255));

  const envCalc = expected.indexed.find(({ node }) => String(node.className || '') === 'env-calc');
  assert.ok(envCalc);
  const jsEnvCalc = expected.failClosedJs.get(envCalc.node);
  assert.equal(jsEnvCalc[STYLE_V2_WORD.PADDING_LEFT_UNIT], STYLE_V2_UNIT.px);
  assert.equal(jsEnvCalc[STYLE_V2_WORD.PADDING_LEFT_VALUE], 0x41200000);
  assert.equal(run.errors[envCalc.index], 2);
  assert.ok(run.records[envCalc.index].every((w) => w === 0));

  const envFilter = expected.indexed.find(({ node }) => String(node.className || '') === 'env-filter');
  assert.ok(envFilter);
  const jsEnvFilter = expected.failClosedJs.get(envFilter.node);
  assert.notEqual(jsEnvFilter[STYLE_V2_SIDE_REF.filterChainId], 0, 'JS emits a filter row for blur(env(...))');
  assert.equal(run.errors[envFilter.index], 2);
  assert.ok(run.records[envFilter.index].every((w) => w === 0));

  // Positional argument form produces the same result.
  const positional = bridge.resolve(CORPUS_RULES_BYTES, CORPUS_TREE_BYTES, { allowNodeErrors: true });
  assert.deepEqual(Array.from(positional.sideBytes), Array.from(run.sideBytes));
  assert.equal(positional.nodeCount, run.nodeCount);
  assert.deepEqual(
    positional.records.map((row) => Array.from(row)),
    run.records.map((row) => Array.from(row)),
  );
});

test('M67 resolve is fail-closed by default on typed node errors; allowNodeErrors exposes them', () => {
  const thrown = (() => {
    try {
      bridge.resolve({ rules: CORPUS_RULES_BYTES, tree: CORPUS_TREE_BYTES });
      return null;
    } catch (err) {
      return err;
    }
  })();
  assert.ok(thrown instanceof StyleKernelError);
  assert.equal(thrown.code, STYLE_KERNEL_ERROR.NODE_UNSUPPORTED);
  assert.equal(thrown.status, null);
  assert.equal(thrown.details.operation, 'resolve');
  assert.equal(thrown.details.rowErrorCode, 2);
  assert.equal(thrown.details.nodeErrors.length, CORPUS_FAIL_CLOSED.length);
  assert.equal(thrown.details.nodeIndexes.length, CORPUS_FAIL_CLOSED.length);
  assert.ok(thrown.details.nodeErrors.every((entry) => entry.code === 2 && entry.errorCode === STYLE_KERNEL_ERROR.NODE_UNSUPPORTED));

  // A fully supported tree resolves under the strict default and reports ok.
  const simpleRules = rulesToApr1([{ selector: '.ok', declarations: { color: '#ff0000' } }]);
  const simpleTree = encodeTree(doc([el('div', { className: 'ok' })]), { viewport: VIEWPORT });
  const result = bridge.resolve({ rules: simpleRules, tree: simpleTree });
  assert.equal(result.ok, true);
  assert.equal(result.errorCount, 0);
  assert.deepEqual(result.nodeErrors, []);
  assert.equal(result.nodeCount, 2);
  assert.ok(result.records[1] instanceof Uint32Array);
  assert.equal(result.records[1].length, 128);
  assert.equal(result.records[1][93], 0x3f800000);

  // Records are copied out: mutating them cannot affect a later resolve.
  result.records[1][93] = 0;
  const again = bridge.resolve({ rules: simpleRules, tree: simpleTree });
  assert.equal(again.records[1][93], 0x3f800000);
});

// ---------------------------------------------------------------------------
// 5. Typed ABI errors / session lifecycle / atomicity
// ---------------------------------------------------------------------------

test('M67 typed ABI errors: rejected APR1/AST1, invalid inputs, session state machine, atomicity, dispose', () => {
  const rulesBytes = rulesToApr1([{ selector: '.a', declarations: { color: '#112233' } }]);
  const treeBytes = encodeTree(doc([el('div', { className: 'a' })]), { viewport: { width: 100, height: 100 } });

  // Missing / malformed resolve arguments.
  assert.throws(
    () => bridge.resolve({}),
    hasCode(STYLE_KERNEL_ERROR.INVALID_OPTIONS, (err) => {
      assert.deepEqual(err.details.missing, ['rules', 'tree']);
    }),
  );
  assert.throws(
    () => bridge.resolve({ rules: rulesBytes }),
    hasCode(STYLE_KERNEL_ERROR.INVALID_OPTIONS, (err) => {
      assert.deepEqual(err.details.missing, ['tree']);
    }),
  );
  assert.throws(() => bridge.resolve(123), hasCode(STYLE_KERNEL_ERROR.INVALID_OPTIONS));
  assert.throws(
    () => bridge.resolve({ rules: 'not-bytes', tree: treeBytes }),
    hasCode(STYLE_KERNEL_ERROR.INVALID_BYTES, (err) => assert.equal(err.details.label, 'rules')),
  );
  assert.throws(
    () => bridge.resolve({ rules: rulesBytes, tree: 'not-bytes' }),
    hasCode(STYLE_KERNEL_ERROR.INVALID_BYTES, (err) => assert.equal(err.details.label, 'tree')),
  );

  // APR1 rejections carry the kernel status, name and JS error-kind mapping.
  const truncatedRules = rulesBytes.slice(0, 12);
  assert.throws(
    () => bridge.resolve({ rules: truncatedRules, tree: treeBytes }),
    hasCode(STYLE_KERNEL_ERROR.APR1_REJECTED, (err) => {
      assert.equal(err.status, STYLE_KERNEL_APR1_ERROR.TRUNCATED);
      assert.equal(err.details.apr1Name, 'TRUNCATED');
      assert.equal(err.details.jsKind, 'RangeError');
    }),
  );
  const badMagicRules = rulesBytes.slice();
  badMagicRules[0] = 0x58;
  assert.throws(
    () => bridge.resolve({ rules: badMagicRules, tree: treeBytes }),
    hasCode(STYLE_KERNEL_ERROR.APR1_REJECTED, (err) => {
      assert.equal(err.status, STYLE_KERNEL_APR1_ERROR.BAD_MAGIC);
      assert.equal(err.details.apr1Name, 'BAD_MAGIC');
      assert.equal(err.details.jsKind, 'RangeError');
    }),
  );
  const badVersionRules = rulesBytes.slice();
  badVersionRules[4] = 2;
  assert.throws(
    () => bridge.resolve({ rules: badVersionRules, tree: treeBytes }),
    hasCode(STYLE_KERNEL_ERROR.APR1_REJECTED, (err) => {
      assert.equal(err.status, STYLE_KERNEL_APR1_ERROR.BAD_VERSION);
      assert.equal(err.details.apr1Name, 'BAD_VERSION');
    }),
  );
  const trailingRules = new Uint8Array(rulesBytes.length + 1);
  trailingRules.set(rulesBytes);
  assert.throws(
    () => bridge.resolve({ rules: trailingRules, tree: treeBytes }),
    hasCode(STYLE_KERNEL_ERROR.APR1_REJECTED, (err) => {
      assert.equal(err.status, STYLE_KERNEL_APR1_ERROR.TRAILING);
      assert.equal(err.details.apr1Name, 'TRAILING');
    }),
  );
  assert.equal(apr1StatusToJsErrorName(STYLE_KERNEL_APR1_ERROR.BAD_TAG), 'TypeError');
  assert.equal(apr1StatusToJsErrorName(STYLE_KERNEL_APR1_ERROR.BAD_VALUE), 'TypeError');
  assert.equal(apr1StatusToJsErrorName(STYLE_KERNEL_APR1_ERROR.TRUNCATED), 'RangeError');
  assert.equal(apr1StatusToJsErrorName(0), null);
  assert.equal(apr1StatusToJsErrorName(10), null);
  assert.equal(apr1StatusToJsErrorName('nope'), null);

  // AST1 rejections carry 100 + tree error code.
  const badTree = treeBytes.slice();
  badTree[0] = 0x58;
  assert.throws(
    () => bridge.resolve({ rules: rulesBytes, tree: badTree }),
    hasCode(STYLE_KERNEL_ERROR.TREE_REJECTED, (err) => {
      assert.equal(err.status, 100 + STYLE_KERNEL_TREE_ERROR.MAGIC);
      assert.equal(err.details.treeCode, STYLE_KERNEL_TREE_ERROR.MAGIC);
      assert.equal(err.details.treeName, 'MAGIC');
    }),
  );
  assert.throws(
    () => bridge.resolve({ rules: rulesBytes, tree: treeBytes.slice(0, 6) }),
    hasCode(STYLE_KERNEL_ERROR.TREE_REJECTED, (err) => {
      assert.equal(err.status, 100 + STYLE_KERNEL_TREE_ERROR.TRUNCATED);
      assert.equal(err.details.treeName, 'TRUNCATED');
    }),
  );

  // Session state machine.
  const session = bridge.createSession();
  try {
    assert.equal(session.disposed, false);
    assert.equal(session.resolved, false);
    assert.ok(session.handle > 0);
    assert.throws(() => session.readOutputs(), hasCode(STYLE_KERNEL_ERROR.NOT_RESOLVED));
    assert.throws(
      () => session.resolve(),
      hasCode(STYLE_KERNEL_ERROR.RULES_NOT_SET, (err) => assert.equal(err.status, 20)),
    );
    session.registerRules(rulesBytes);
    assert.throws(
      () => session.resolve(),
      hasCode(STYLE_KERNEL_ERROR.TREE_NOT_SET, (err) => assert.equal(err.status, 21)),
    );
    session.setTree(treeBytes);
    session.resolve();
    assert.equal(session.resolved, true);
    const out = session.readOutputs();
    assert.equal(out.nodeCount, 2);
    assert.equal(out.errors[1], 0);
    assert.equal(out.records[1][93], f32Hex(0x11 / 255));
    assert.equal(out.ok, true);

    // Failed mutations are atomic: previous rules/tree/output stay usable.
    assert.throws(
      () => session.registerRules(badMagicRules),
      hasCode(STYLE_KERNEL_ERROR.APR1_REJECTED, (err) => assert.equal(err.status, STYLE_KERNEL_APR1_ERROR.BAD_MAGIC)),
    );
    assert.equal(session.resolved, true);
    const afterBadRules = session.readOutputs();
    assert.deepEqual(Array.from(afterBadRules.sideBytes), Array.from(out.sideBytes));
    assert.deepEqual(
      afterBadRules.records.map((row) => Array.from(row)),
      out.records.map((row) => Array.from(row)),
    );

    assert.throws(
      () => session.setTree(badTree),
      hasCode(STYLE_KERNEL_ERROR.TREE_REJECTED, (err) => assert.equal(err.status, 100 + STYLE_KERNEL_TREE_ERROR.MAGIC)),
    );
    assert.equal(session.resolved, true);
    session.resolve();
    const afterBadTree = session.readOutputs();
    assert.deepEqual(
      afterBadTree.records.map((row) => Array.from(row)),
      out.records.map((row) => Array.from(row)),
    );

    // A successful re-register marks the previous output stale until resolve().
    session.registerRules(rulesBytes);
    assert.equal(session.resolved, false);
    assert.throws(() => session.readOutputs(), hasCode(STYLE_KERNEL_ERROR.NOT_RESOLVED));
    session.setTree(treeBytes);
    session.resolve();
    assert.equal(session.readOutputs().records[1][93], out.records[1][93]);
  } finally {
    session.dispose();
  }
  assert.equal(session.disposed, true);
  assert.equal(session.resolved, false);
  assert.equal(session.handle, 0);
  session.dispose();
  assert.throws(() => session.resolve(), hasCode(STYLE_KERNEL_ERROR.DISPOSED));
  assert.throws(() => session.readOutputs(), hasCode(STYLE_KERNEL_ERROR.DISPOSED));
  assert.throws(() => session.registerRules(rulesBytes), hasCode(STYLE_KERNEL_ERROR.DISPOSED));
  assert.throws(() => session.setTree(treeBytes), hasCode(STYLE_KERNEL_ERROR.DISPOSED));

  // Two sessions are independent; disposing one leaves the other intact.
  const rulesB = rulesToApr1([{ selector: '.a', declarations: { color: '#445566' } }]);
  const s1 = bridge.createSession();
  const s2 = bridge.createSession();
  try {
    s1.registerRules(rulesBytes).setTree(treeBytes).resolve();
    s2.registerRules(rulesB).setTree(treeBytes).resolve();
    const r1 = s1.readOutputs();
    const r2 = s2.readOutputs();
    assert.equal(r1.records[1][93], f32Hex(0x11 / 255));
    assert.equal(r2.records[1][93], f32Hex(0x44 / 255));
    s1.dispose();
    const r2Again = s2.readOutputs();
    assert.equal(r2Again.records[1][93], f32Hex(0x44 / 255));
    s2.dispose();
  } finally {
    s1.dispose();
    s2.dispose();
  }
});

function f32Hex(value) {
  return new Uint32Array(new Float32Array([value]).buffer)[0];
}

// ---------------------------------------------------------------------------
// 6. Fail-closed node error coverage
// ---------------------------------------------------------------------------

test('M67 supported slice-2 features resolve; out-of-slice features fail closed with typed row error 2 and zeroed records', () => {
  const rules = [
    { selector: '.ok', declarations: { color: '#ff0000', width: '10px' } },
    { selector: '.rot', declarations: { transform: 'rotate(30deg)' } },
    { selector: '.anim', declarations: { animation: 'spin 1s linear' } },
    { selector: '.hsl', declarations: { color: 'hsl(120 100% 50%)' } },
    { selector: '.grad-conic', declarations: { 'background-image': 'conic-gradient(red, blue)' } },
    { selector: '.gridt', declarations: { display: 'grid', 'grid-template-columns': '1fr 1fr' } },
    { selector: '.calc-env', declarations: { width: 'env(safe-area-inset-top)' } },
    { selector: '.env-calc-pad', declarations: { 'padding-left': 'calc(10px + env(safe-area-inset-left))' } },
  ];
  const root = doc([
    el('div', { className: 'ok' }),
    el('div', { className: 'rot' }),
    el('div', { className: 'anim' }),
    el('div', { className: 'hsl' }),
    el('div', { className: 'grad-conic' }),
    el('div', { className: 'gridt' }),
    el('div', { className: 'calc-env' }),
    el('div', { className: 'env-calc-pad' }),
  ]);
  const rulesBytes = rulesToApr1(rules);
  const treeBytes = encodeTree(root, { viewport: VIEWPORT });
  const run = bridge.resolve({ rules: rulesBytes, tree: treeBytes, allowNodeErrors: true });
  assert.equal(run.status, 0);
  assert.equal(run.ok, false);
  const byClass = new Map();
  for (const { node, index } of collectElementNodeIndices(root)) byClass.set(node.className, index);
  const okIdx = byClass.get('ok');
  assert.equal(run.errors[okIdx], 0);
  assert.equal(run.records[okIdx][93], 0x3f800000);
  assert.equal(run.records[okIdx][7], 1);
  assert.equal(run.records[okIdx][8], 0x41200000);
  // Slice 2 supports rotate transforms, animations, hsl colors and conic
  // gradients: they resolve with error 0 and a non-zeroed record.
  for (const cls of ['rot', 'anim', 'hsl', 'grad-conic']) {
    const idx = byClass.get(cls);
    assert.equal(run.errors[idx], 0, `${cls} must resolve in slice 2`);
    assert.ok(run.records[idx].some((w) => w !== 0), `${cls} record must not be zeroed`);
  }
  for (const cls of ['gridt', 'calc-env', 'env-calc-pad']) {
    const idx = byClass.get(cls);
    assert.equal(run.errors[idx], 2, `${cls} must report NODE_ERR_UNSUPPORTED`);
    assert.ok(run.records[idx].every((w) => w === 0), `${cls} record must be zeroed`);
  }
  assert.equal(run.nodeErrors.length, 3);
  for (const entry of run.nodeErrors) {
    assert.equal(entry.code, STYLE_KERNEL_NODE_ERROR.UNSUPPORTED);
    assert.equal(entry.name, 'UNSUPPORTED');
    assert.equal(entry.errorCode, STYLE_KERNEL_ERROR.NODE_UNSUPPORTED);
  }
  assert.throws(
    () => bridge.resolve({ rules: rulesBytes, tree: treeBytes }),
    hasCode(STYLE_KERNEL_ERROR.NODE_UNSUPPORTED, (err) => {
      assert.equal(err.details.nodeErrors.length, 3);
      assert.equal(err.details.nodeIndex, byClass.get('gridt'));
    }),
  );

  // Parity-safe invalid values stay error 0 (JS drop/default semantics).
  const safeRules = [
    { selector: '.unused-env-var', declarations: { '--x': 'env(unknown-var, 12px)', color: '#ff0000' } },
    { selector: '.bad-unit', declarations: { width: '2rch' } },
    { selector: '.table-bad', declarations: { 'caption-side': 'top-outside' } },
    { selector: '.objfit-bad', declarations: { 'object-fit': 'bogus' } },
  ];
  const safeRoot = doc([
    el('div', { className: 'unused-env-var' }),
    el('div', { className: 'bad-unit' }),
    el('div', { className: 'table-bad' }),
    el('div', { className: 'objfit-bad' }),
  ]);
  const safeRun = bridge.resolve({
    rules: rulesToApr1(safeRules),
    tree: encodeTree(safeRoot, { viewport: VIEWPORT }),
  });
  assert.equal(safeRun.ok, true);
  assert.deepEqual(safeRun.nodeErrors, []);
  const safeByClass = new Map();
  for (const { node, index } of collectElementNodeIndices(safeRoot)) safeByClass.set(node.className, index);
  for (const cls of ['unused-env-var', 'bad-unit', 'table-bad', 'objfit-bad']) {
    assert.equal(safeRun.errors[safeByClass.get(cls)], 0, `${cls} stays parity-safe (error 0)`);
  }

  // Mid-emit typed error rolls back interned side rows (no side-table orphans).
  // JS `style-record-v2-emit.mjs` throws RangeError for an unknown
  // background-repeat keyword; the kernel reports NODE_ERR_NON_REPRESENTABLE
  // (1) after it already interned the gradient row.
  const orphanRules = [{
    selector: '.orphan',
    declarations: {
      'background-image': 'linear-gradient(90deg, #ff0000, #00ff00)',
      'background-repeat': 'bogus',
    },
  }];
  const orphanTree = encodeTree(doc([el('div', { className: 'orphan' })]), { viewport: VIEWPORT });
  const orphanRun = bridge.resolve({
    rules: rulesToApr1(orphanRules),
    tree: orphanTree,
    allowNodeErrors: true,
  });
  assert.equal(orphanRun.errors[1], 1);
  assert.ok(orphanRun.records[1].every((w) => w === 0));
  assert.equal(orphanRun.nodeErrors.length, 1);
  assert.equal(orphanRun.nodeErrors[0].code, STYLE_KERNEL_NODE_ERROR.NON_REPRESENTABLE);
  assert.equal(orphanRun.nodeErrors[0].errorCode, STYLE_KERNEL_ERROR.NODE_NON_REPRESENTABLE);
  assert.deepEqual(orphanRun.sideTables.gradients, []);
  assert.deepEqual(orphanRun.sideTables.backgroundLayers, []);
  assert.deepEqual(orphanRun.sideTables.images, []);
  assert.deepEqual(orphanRun.sideTables.textExtras, []);
  assert.deepEqual(orphanRun.sideRowCounts, new Array(STYLE_KERNEL_SIDE_TABLE_COUNT).fill(0));
  assert.ok(orphanRun.sideBytes.length > 0, 'UST1 header is still emitted');

  // Typed node error descriptors cover 0/1/2 and unknown codes.
  assert.deepEqual(describeStyleKernelNodeError(0), {
    code: 0, name: 'NONE', errorCode: null, message: null,
  });
  assert.deepEqual(describeStyleKernelNodeError(1), {
    code: 1,
    name: 'NON_REPRESENTABLE',
    errorCode: STYLE_KERNEL_ERROR.NODE_NON_REPRESENTABLE,
    message: 'non-representable in the rev-0 128-word StyleRecord v2 schema',
  });
  assert.deepEqual(describeStyleKernelNodeError(2), {
    code: 2,
    name: 'UNSUPPORTED',
    errorCode: STYLE_KERNEL_ERROR.NODE_UNSUPPORTED,
    message: 'unsupported feature in the style kernel slice',
  });
  const unknown = describeStyleKernelNodeError(99);
  assert.equal(unknown.name, 'UNKNOWN');
  assert.equal(unknown.errorCode, STYLE_KERNEL_ERROR.NODE_ERROR);
  assert.equal(describeStyleKernelNodeError('x').name, 'UNKNOWN');
});

// ---------------------------------------------------------------------------
// 7. Determinism + mutation teeth
// ---------------------------------------------------------------------------

test('M67 determinism: repeated runs, fresh sessions and fresh bridges produce identical output', () => {
  const a = bridge.resolve({ rules: CORPUS_RULES_BYTES, tree: CORPUS_TREE_BYTES, allowNodeErrors: true });
  const b = bridge.resolve({ rules: CORPUS_RULES_BYTES, tree: CORPUS_TREE_BYTES, allowNodeErrors: true });
  const freshBridge = createStyleKernelBridge({ wasmBytes: WASM_BYTES });
  const c = freshBridge.resolve({ rules: CORPUS_RULES_BYTES, tree: CORPUS_TREE_BYTES, allowNodeErrors: true });
  assert.deepEqual(Array.from(a.sideBytes), Array.from(b.sideBytes));
  assert.deepEqual(Array.from(a.sideBytes), Array.from(c.sideBytes));
  assert.equal(a.records.length, b.records.length);
  assert.equal(a.records.length, c.records.length);
  for (let i = 0; i < a.records.length; i += 1) {
    assert.deepEqual(Array.from(a.records[i]), Array.from(b.records[i]), `record ${i} (rerun)`);
    assert.deepEqual(Array.from(a.records[i]), Array.from(c.records[i]), `record ${i} (fresh bridge)`);
  }
  assert.deepEqual(a.errors, b.errors);
  assert.deepEqual(a.errors, c.errors);
});

test('M67 rev1 corpus parity: schemaRev 1 tree matches the JS rev1 records, side tables and decoded views', () => {
  const expected = expectedFromJs(CORPUS_RULES_BYTES, CORPUS_FAIL_CLOSED_SET);
  const expectedSideTables = f32RoundDeep(tablesWithPools(expected.tables));
  const run = bridge.resolve({
    rules: CORPUS_RULES_BYTES,
    tree: CORPUS_TREE_BYTES_REV1,
    allowNodeErrors: true,
  });
  const rev0Run = bridge.resolve({
    rules: CORPUS_RULES_BYTES,
    tree: CORPUS_TREE_BYTES,
    allowNodeErrors: true,
  });
  assert.equal(run.status, 0);
  assert.equal(run.rulesStatus, 0);
  assert.equal(run.treeStatus, 0);
  assert.equal(run.ok, false);
  assert.equal(run.errorCount, CORPUS_FAIL_CLOSED.length);
  assert.deepEqual(run.errors, rev0Run.errors);
  assert.equal(run.recomputedCount, rev0Run.recomputedCount);
  assert.deepEqual(Array.from(run.sideBytes), Array.from(rev0Run.sideBytes), 'rev1 only extends record words');
  assertRecordsParity(run, expected, CORPUS_FAIL_CLOSED_SET);
  for (const { node, index } of expected.indexed) {
    if (isFailClosedNode(node, CORPUS_FAIL_CLOSED_SET)) {
      assert.ok(run.records[index].every((w) => w === 0), `rev1 fail-closed record must be zeroed ${describeNode(node)}`);
      continue;
    }
    assert.equal(run.records[index][0], STYLE_RECORD_V2_SCHEMA_REV_V1, `rev1 schema rev ${describeNode(node)}`);
    for (const word of STYLE_V2_REV1_RESERVED_WORDS) {
      assert.equal(run.records[index][word], 0, `rev1 reserved word ${word} ${describeNode(node)}`);
    }
    assert.deepEqual(
      decodeStyleRecordV2Fields(run.records[index], run.sideTables),
      decodeStyleRecordV2Fields(expected.records.get(node), expectedSideTables),
      `rev1 decoded view mismatch for ${describeNode(node)}`,
    );
  }
});

test('M67 parity assertions have teeth: a single mutated word or rule change is detected', () => {
  const expected = expectedFromJs(CORPUS_RULES_BYTES, CORPUS_FAIL_CLOSED_SET);
  const expectedRev0 = projectExpectedRev0(expected);
  const run = bridge.resolve({ rules: CORPUS_RULES_BYTES, tree: CORPUS_TREE_BYTES, allowNodeErrors: true });
  assertRecordsParity(run, expectedRev0, CORPUS_FAIL_CLOSED_SET);

  // 1. mutate one expected word -> parity helper must throw
  const first = expectedRev0.indexed.find(({ node }) => !isFailClosedNode(node, CORPUS_FAIL_CLOSED_SET));
  const original = expectedRev0.records.get(first.node);
  const mutated = original.slice();
  mutated[STYLE_V2_WORD.WIDTH_VALUE] ^= 1;
  const mutatedExpected = { ...expectedRev0, records: new Map(expectedRev0.records) };
  mutatedExpected.records.set(first.node, mutated);
  assert.throws(() => assertRecordsParity(run, mutatedExpected, CORPUS_FAIL_CLOSED_SET), /record mismatch/);

  // 2. mutate one rule declaration on the JS side -> kernel output differs
  const mutatedRules = CORPUS_RULES.map((rule) =>
    rule.selector === '.unit'
      ? { ...rule, declarations: { ...rule.declarations, height: '3rem' } }
      : rule,
  );
  const mutatedRun = bridge.resolve({
    rules: rulesToApr1(mutatedRules),
    tree: CORPUS_TREE_BYTES,
    allowNodeErrors: true,
  });
  assert.equal(mutatedRun.status, 0);
  let differingNodes = 0;
  for (const { index } of expected.indexed) {
    const a = Array.from(run.records[index]);
    const b = Array.from(mutatedRun.records[index]);
    if (JSON.stringify(a) !== JSON.stringify(b)) differingNodes += 1;
  }
  assert.ok(differingNodes >= 1, 'changing height:2rem -> 3rem must change at least one record');

  // 3. rev1 mutation teeth: a single mutated rev1 word is detected too.
  const rev1Run = bridge.resolve({
    rules: CORPUS_RULES_BYTES,
    tree: CORPUS_TREE_BYTES_REV1,
    allowNodeErrors: true,
  });
  assertRecordsParity(rev1Run, expected, CORPUS_FAIL_CLOSED_SET);
  const rev1Mutated = new Map(expected.records);
  const rev1Words = expected.records.get(first.node).slice();
  rev1Words[STYLE_V2_REV1_WORD.TEXT_OVERFLOW] ^= 1;
  rev1Mutated.set(first.node, rev1Words);
  assert.throws(
    () => assertRecordsParity(rev1Run, { ...expected, records: rev1Mutated }, CORPUS_FAIL_CLOSED_SET),
    /record mismatch/,
  );
});

// ---------------------------------------------------------------------------
// 8. Side-table decoder fail-closed behavior (UST1 live payload + legacy SST1)
// ---------------------------------------------------------------------------

test('M67/M116/M182 decodeSideTables: UST1 v1 live dump matches reference decoders; corrupt input fails closed; legacy SST1 v2 stays decodable', () => {
  const run = bridge.resolve({ rules: CORPUS_RULES_BYTES, tree: CORPUS_TREE_BYTES, allowNodeErrors: true });
  const decoded = decodeSideTables(run.sideBytes);
  assert.deepEqual(decoded, run.sideTables);
  assert.deepEqual(decoded, decodeUst1SideTables(run.sideBytes));
  assert.deepEqual(decoded, referenceDecodeUst1SideTables(run.sideBytes));
  assert.deepEqual(decoded, referenceDecodeSideTables(run.sideBytes));
  assert.deepEqual(Object.keys(decoded), [...SIDE_TABLE_KIND, ...STYLE_KERNEL_SST1_STRING_POOLS]);
  assert.equal(STYLE_KERNEL_SST1_STRING_POOL_COUNT, 4);
  assert.deepEqual(STYLE_KERNEL_SST1_STRING_POOLS, ['resources', 'fontFamilies', 'keyframes', 'properties']);
  assert.equal(String.fromCharCode(...run.sideBytes.slice(0, 4)), STYLE_KERNEL_UST1_MAGIC);

  // UST1 v1 fail-closed on the live stream: bad magic (unknown magic is
  // rejected by the magic dispatcher as SST1_INVALID, by the UST1 decoder as
  // UST1_INVALID), bad version / schemaRev (header fields are checked before
  // the checksum), corrupt checksum, truncation and trailing bytes.
  const badMagic = run.sideBytes.slice();
  badMagic[0] = 0x58;
  assert.throws(() => decodeSideTables(badMagic), hasCode(STYLE_KERNEL_ERROR.SST1_INVALID));
  assert.throws(() => decodeUst1SideTables(badMagic), hasCode(STYLE_KERNEL_ERROR.UST1_INVALID));
  const badVersion = run.sideBytes.slice();
  new DataView(badVersion.buffer, badVersion.byteOffset, badVersion.byteLength).setUint32(4, 2, true);
  assert.throws(
    () => decodeSideTables(badVersion),
    hasCode(STYLE_KERNEL_ERROR.UST1_INVALID, (err) => assert.match(err.message, /UST1 version 2/)),
  );
  const badSchemaRev = run.sideBytes.slice();
  new DataView(badSchemaRev.buffer, badSchemaRev.byteOffset, badSchemaRev.byteLength).setUint32(8, 2, true);
  assert.throws(
    () => decodeUst1SideTables(badSchemaRev),
    hasCode(STYLE_KERNEL_ERROR.UST1_INVALID, (err) => assert.match(err.message, /schemaRev 2/)),
  );
  const badChecksum = run.sideBytes.slice();
  badChecksum[badChecksum.length - 1] ^= 0x01;
  assert.throws(
    () => decodeSideTables(badChecksum),
    hasCode(STYLE_KERNEL_ERROR.UST1_INVALID, (err) => assert.match(err.message, /checksum/)),
  );
  // Truncation at header and body boundaries (UST1 decoder rejects every cut).
  for (const cut of [0, 1, 3, 4, 7, 8, 11, 12, 16, 32, 64, run.sideBytes.length - 1]) {
    assert.throws(
      () => decodeUst1SideTables(run.sideBytes.slice(0, cut)),
      hasCode(STYLE_KERNEL_ERROR.UST1_INVALID),
      `truncated UST1 at ${cut}`,
    );
  }
  // Trailing bytes are rejected (extra word breaks header totalWords).
  const trailing = new Uint8Array(run.sideBytes.length + 4);
  trailing.set(run.sideBytes);
  assert.throws(
    () => decodeSideTables(trailing),
    hasCode(STYLE_KERNEL_ERROR.UST1_INVALID, (err) => assert.match(err.message, /totalWords|trailing/)),
  );
  // Non-bytes input.
  assert.throws(() => decodeSideTables('nope'), hasCode(STYLE_KERNEL_ERROR.INVALID_BYTES));

  // Legacy SST1 v2 migration path stays decodable: minimal empty SST1 v2
  // header (12 empty tables + 4 empty string pools).
  const poolCountOffset = 4 + 4 + 4 + STYLE_KERNEL_SIDE_TABLE_COUNT * 4;
  const emptyHeader = new Uint8Array(poolCountOffset + 4 + STYLE_KERNEL_SST1_STRING_POOL_COUNT * 4);
  emptyHeader.set([0x53, 0x53, 0x54, 0x31], 0); // "SST1"
  const headerView = new DataView(emptyHeader.buffer, emptyHeader.byteOffset, emptyHeader.byteLength);
  headerView.setUint32(4, STYLE_KERNEL_SST1_VERSION, true);
  headerView.setUint32(8, STYLE_KERNEL_SIDE_TABLE_COUNT, true);
  headerView.setUint32(poolCountOffset, STYLE_KERNEL_SST1_STRING_POOL_COUNT, true);
  const empty = decodeSideTables(emptyHeader);
  assert.deepEqual(empty, referenceDecodeSst1(emptyHeader));
  assert.equal(Object.keys(empty).length, STYLE_KERNEL_SIDE_TABLE_COUNT + STYLE_KERNEL_SST1_STRING_POOL_COUNT);
  for (const kind of SIDE_TABLE_KIND) assert.deepEqual(empty[kind], []);
  for (const pool of STYLE_KERNEL_SST1_STRING_POOLS) assert.deepEqual(empty[pool], []);

  // Legacy SST1 bad version / table count / pool count fail closed typed.
  const badVersionV1 = emptyHeader.slice();
  new DataView(badVersionV1.buffer, badVersionV1.byteOffset, badVersionV1.byteLength).setUint32(4, 1, true);
  assert.throws(
    () => decodeSideTables(badVersionV1),
    hasCode(STYLE_KERNEL_ERROR.SST1_INVALID, (err) => {
      assert.equal(err.details.versionMismatch, true);
      assert.equal(err.details.expectedVersion, STYLE_KERNEL_SST1_VERSION);
      assert.equal(err.details.actualVersion, 1);
    }),
  );
  const badVersionV3 = emptyHeader.slice();
  new DataView(badVersionV3.buffer, badVersionV3.byteOffset, badVersionV3.byteLength)
    .setUint32(4, STYLE_KERNEL_SST1_VERSION + 1, true);
  assert.throws(
    () => decodeSideTables(badVersionV3),
    hasCode(STYLE_KERNEL_ERROR.SST1_INVALID, (err) => {
      assert.equal(err.details.expectedVersion, STYLE_KERNEL_SST1_VERSION);
      assert.equal(err.details.actualVersion, STYLE_KERNEL_SST1_VERSION + 1);
    }),
  );
  const badCount = emptyHeader.slice();
  new DataView(badCount.buffer, badCount.byteOffset, badCount.byteLength)
    .setUint32(8, STYLE_KERNEL_SIDE_TABLE_COUNT - 1, true);
  assert.throws(() => decodeSideTables(badCount), hasCode(STYLE_KERNEL_ERROR.SST1_INVALID));
  const badPoolCount = emptyHeader.slice();
  new DataView(badPoolCount.buffer, badPoolCount.byteOffset, badPoolCount.byteLength)
    .setUint32(poolCountOffset, STYLE_KERNEL_SST1_STRING_POOL_COUNT - 1, true);
  assert.throws(() => decodeSideTables(badPoolCount), hasCode(STYLE_KERNEL_ERROR.SST1_INVALID));
  // A legacy v1 header (no pool trailer) is rejected fail-closed.
  const legacyV1 = emptyHeader.slice(0, 4 + 4 + 4 + STYLE_KERNEL_SIDE_TABLE_COUNT * 4);
  new DataView(legacyV1.buffer, legacyV1.byteOffset, legacyV1.byteLength).setUint32(4, 1, true);
  assert.throws(() => decodeSideTables(legacyV1), hasCode(STYLE_KERNEL_ERROR.SST1_INVALID));

  // Pool payload truncation (declared string count without string bytes).
  const truncatedPool = emptyHeader.slice();
  new DataView(truncatedPool.buffer, truncatedPool.byteOffset, truncatedPool.byteLength)
    .setUint32(poolCountOffset + 4, 1, true);
  assert.throws(() => decodeSideTables(truncatedPool), hasCode(STYLE_KERNEL_ERROR.SST1_INVALID));

  // Legacy SST1 truncation and trailing bytes fail closed.
  for (const cut of [0, 1, 3, 4, 7, 8, 11, 12, 16, 32, 64, emptyHeader.length - 1]) {
    assert.throws(
      () => decodeSideTables(emptyHeader.slice(0, cut)),
      hasCode(STYLE_KERNEL_ERROR.SST1_INVALID),
      `truncated legacy SST1 at ${cut}`,
    );
  }
  const legacyTrailing = new Uint8Array(emptyHeader.length + 1);
  legacyTrailing.set(emptyHeader);
  assert.throws(() => decodeSideTables(legacyTrailing), hasCode(STYLE_KERNEL_ERROR.SST1_INVALID));

  // Non-zero gridTracks counts are out of slice; a non-zero animations count
  // without row bytes is rejected as truncated.
  const unexpectedGrid = emptyHeader.slice();
  new DataView(unexpectedGrid.buffer, unexpectedGrid.byteOffset, unexpectedGrid.byteLength)
    .setUint32(4 + 4 + 4 + 7 * 4, 1, true);
  assert.throws(() => decodeSideTables(unexpectedGrid), hasCode(STYLE_KERNEL_ERROR.SST1_INVALID));
  const truncatedAnimations = emptyHeader.slice();
  new DataView(
    truncatedAnimations.buffer,
    truncatedAnimations.byteOffset,
    truncatedAnimations.byteLength,
  ).setUint32(4 + 4 + 4 + 8 * 4, 1, true);
  assert.throws(() => decodeSideTables(truncatedAnimations), hasCode(STYLE_KERNEL_ERROR.SST1_INVALID));
});

// ---------------------------------------------------------------------------
// 9. wasm memory growth: stale views must never be read
// ---------------------------------------------------------------------------

test('M67 large input/output across wasm memory growth: input copy and output readback stay exact', () => {
  const COUNT = 3000;
  const children = new Array(COUNT);
  for (let i = 0; i < COUNT; i += 1) {
    children[i] = el('div', {
      className: 'node',
      attributes: { 'data-i': String(i), 'data-pad': 'x'.repeat(40) },
    });
  }
  const root = doc(children);
  const rulesBytes = rulesToApr1([
    { selector: '.node', declarations: { color: '#112233', width: '10px' } },
  ]);
  const treeBytes = encodeTree(root, { viewport: VIEWPORT });
  const run = bridge.resolve({ rules: rulesBytes, tree: treeBytes });
  assert.equal(run.ok, true);
  assert.equal(run.nodeCount, COUNT + 1);
  assert.equal(run.records.length, COUNT + 1);
  assert.equal(run.errors.length, COUNT + 1);
  assert.equal(run.recomputedCount, COUNT);
  for (const index of [1, Math.floor(COUNT / 2), COUNT]) {
    assert.equal(run.errors[index], 0);
    assert.equal(run.records[index][STYLE_V2_WORD.DISPLAY], STYLE_V2_ENUM.display.block, 'div block display');
    assert.equal(run.records[index][STYLE_V2_WORD.WIDTH_UNIT], STYLE_V2_UNIT.px);
    assert.equal(run.records[index][STYLE_V2_WORD.WIDTH_VALUE], 0x41200000);
    assert.equal(run.records[index][93], f32Hex(0x11 / 255));
  }
  for (let index = 0; index <= COUNT; index += 1) {
    assert.equal(run.errors[index], 0, `node ${index} error`);
  }

  // Also exercise growth through the persistent session API with re-used rules.
  const session = bridge.createSession();
  try {
    session.registerRules(rulesBytes);
    session.setTree(treeBytes);
    session.resolve();
    const out = session.readOutputs();
    assert.equal(out.nodeCount, COUNT + 1);
    assert.equal(out.records[COUNT][STYLE_V2_WORD.WIDTH_VALUE], 0x41200000);
    assert.deepEqual(Array.from(out.sideBytes), Array.from(run.sideBytes));
  } finally {
    session.dispose();
  }
});

// ---------------------------------------------------------------------------
// 10. M178 writeInput fail-closed on air_style_input_ensure === 0 (over-cap)
// ---------------------------------------------------------------------------

function fakeExportsWithEnsure({
  ensureResult = 0,
  registerStatus = 0,
  treeStatus = 0,
  memoryBytes = 1024,
  sessionHandle = 7,
} = {}) {
  const memory = { buffer: new ArrayBuffer(memoryBytes) };
  const calls = { ensure: [], register: [], setTree: [], sessionNew: 0, sessionFree: [] };
  const exportsObj = { memory };
  for (const name of STYLE_KERNEL_REQUIRED_EXPORTS) {
    if (name === 'memory') continue;
    exportsObj[name] = () => 0;
  }
  exportsObj.air_style_abi_version = () => 1;
  exportsObj.air_style_session_new = () => {
    calls.sessionNew += 1;
    return sessionHandle;
  };
  exportsObj.air_style_session_free = (handle) => {
    calls.sessionFree.push(handle >>> 0);
  };
  exportsObj.air_style_input_ensure = (length) => {
    calls.ensure.push(length >>> 0);
    return ensureResult;
  };
  exportsObj.air_style_register_rules = (handle, ptr, length) => {
    calls.register.push([handle >>> 0, ptr >>> 0, length >>> 0]);
    return registerStatus;
  };
  exportsObj.air_style_set_tree = (handle, ptr, length) => {
    calls.setTree.push([handle >>> 0, ptr >>> 0, length >>> 0]);
    return treeStatus;
  };
  return { exportsObj, memory, calls };
}

test('M178 writeInput fails closed with typed ABI_VIOLATION when air_style_input_ensure returns 0 (over-cap), without writing linear memory', () => {
  const rulesBytes = rulesToApr1([{ selector: '.a', declarations: { color: '#112233' } }]);
  const treeBytes = encodeTree(doc([el('div', { className: 'a' })]), { viewport: VIEWPORT });

  assert.ok(rulesBytes.length > 0, 'rules fixture must be non-empty so the ptr===0 guard is reachable');
  assert.ok(treeBytes.length > 0, 'tree fixture must be non-empty so the ptr===0 guard is reachable');

  // Memory pre-filled with a sentinel byte so any stray write at address 0 is
  // directly observable after the failed staging attempt.
  const sentinel = 0xa5;

  // registerRules path (via bridge.resolve, which stages rules first).
  {
    const { exportsObj, memory, calls } = fakeExportsWithEnsure({ ensureResult: 0 });
    new Uint8Array(memory.buffer).fill(sentinel);
    const failingBridge = createStyleKernelBridge({ wasmExports: exportsObj });
    assert.throws(
      () => failingBridge.resolve({ rules: rulesBytes, tree: treeBytes }),
      hasCode(STYLE_KERNEL_ERROR.ABI_VIOLATION, (err) => {
        assert.equal(err.details.operation, undefined, 'writeInput abiViolation carries no operation field');
        assert.equal(err.details.ptr, 0);
        assert.equal(err.details.length, rulesBytes.length);
        assert.ok(err.message.includes('pointer 0'), `message must name the null pointer: ${err.message}`);
      }),
    );
    assert.deepEqual(calls.ensure, [rulesBytes.length], 'ensure called exactly once with the rules length');
    assert.deepEqual(calls.register, [], 'register_rules must not be reached when staging fails closed');
    assert.deepEqual(calls.setTree, [], 'set_tree must not be reached when staging fails closed');
    assert.ok(
      new Uint8Array(memory.buffer).every((b) => b === sentinel),
      'no byte may be written at linear-memory address 0 (or anywhere) on over-cap',
    );
  }

  // setTree path (via a live session): rules stage at a valid pointer, tree
  // staging returns 0 and must fail closed before set_tree is invoked.
  {
    const sentinelPtr = 16;
    const { exportsObj, memory, calls } = fakeExportsWithEnsure({ ensureResult: sentinelPtr });
    new Uint8Array(memory.buffer).fill(sentinel);
    let ensureCalls = 0;
    exportsObj.air_style_input_ensure = (length) => {
      ensureCalls += 1;
      calls.ensure.push(length >>> 0);
      // First call (rules) succeeds; every later call (tree) is over-cap.
      return ensureCalls === 1 ? sentinelPtr : 0;
    };
    const failingBridge = createStyleKernelBridge({ wasmExports: exportsObj });
    const session = failingBridge.createSession();
    try {
      session.registerRules(rulesBytes);
      assert.deepEqual(calls.register, [[7, sentinelPtr, rulesBytes.length]], 'rules staged at the valid pointer');
      assert.throws(
        () => session.setTree(treeBytes),
        hasCode(STYLE_KERNEL_ERROR.ABI_VIOLATION, (err) => {
          assert.equal(err.details.ptr, 0);
          assert.equal(err.details.length, treeBytes.length);
        }),
      );
      assert.deepEqual(calls.setTree, [], 'set_tree must not be reached when tree staging fails closed');
      // Bytes outside the legitimately staged rules region are untouched;
      // bytes at address 0..16 in particular prove no write at address 0.
      const view = new Uint8Array(memory.buffer);
      assert.ok(view.subarray(0, sentinelPtr).every((b) => b === sentinel), 'address 0 region must stay untouched');
      assert.deepEqual(Array.from(view.subarray(sentinelPtr, sentinelPtr + rulesBytes.length)), Array.from(rulesBytes));
    } finally {
      session.dispose();
    }
  }
});

test('M178 writeInput normal staging: non-zero ensure pointer receives the exact input bytes', () => {
  const rulesBytes = rulesToApr1([{ selector: '.a', declarations: { color: '#112233' } }]);
  const treeBytes = encodeTree(doc([el('div', { className: 'a' })]), { viewport: VIEWPORT });

  const ptr = 512;
  const { exportsObj, memory, calls } = fakeExportsWithEnsure({ ensureResult: ptr });
  const stagingBridge = createStyleKernelBridge({ wasmExports: exportsObj });
  const session = stagingBridge.createSession();
  try {
    session.registerRules(rulesBytes);
    session.setTree(treeBytes);
    assert.deepEqual(calls.ensure, [rulesBytes.length, treeBytes.length]);
    assert.deepEqual(calls.register, [[7, ptr, rulesBytes.length]]);
    assert.deepEqual(calls.setTree, [[7, ptr, treeBytes.length]]);
    const staged = new Uint8Array(memory.buffer, ptr, treeBytes.length);
    assert.deepEqual(Array.from(staged), Array.from(treeBytes), 'tree bytes staged verbatim at the ensure pointer');
  } finally {
    session.dispose();
  }
});

test('M178 writeInput allows a zero-length input with ensure returning 0 (no write)', () => {
  const { exportsObj, memory, calls } = fakeExportsWithEnsure({ ensureResult: 0 });
  new Uint8Array(memory.buffer).fill(0x3c);
  const zeroBridge = createStyleKernelBridge({ wasmExports: exportsObj });
  const session = zeroBridge.createSession();
  try {
    // Empty input reaches the kernel (which will reject it) rather than the
    // ptr===0 guard: the guard only fires for non-empty staged bytes.
    session.registerRules(new Uint8Array(0));
    assert.deepEqual(calls.ensure, [0]);
    assert.deepEqual(calls.register, [[7, 0, 0]]);
    assert.ok(new Uint8Array(memory.buffer).every((b) => b === 0x3c), 'zero-length staging writes nothing');
  } finally {
    session.dispose();
  }
});

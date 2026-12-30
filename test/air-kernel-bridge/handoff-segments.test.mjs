// M254: JS bridges publish/consume Core ABI v3 handoff segments.
//
// End-to-end against the committed dist-v3 core (175 exports, abi 3, caps
// 0x1ffe, CAP_ARENA_HANDOFF 0x1000):
//   - style-kernel-bridge: resolveToSegments publishes STYLE_ROWS (kind 1) +
//     STYLE_UST1 (kind 2) with byte parity to the staged JS resolve(); the
//     handoff path never slices style rows or decodes UST1 to JS (proved with
//     poisoned styles_ptr/side_bytes_* exports); fail-closed on v1/v2 cores,
//     missing CAP_ARENA_HANDOFF, missing exports, stale ids and bad kinds.
//   - layout (air-layout/rust-layout.mjs) produces LAYOUT_TREE_LINKS (11) +
//     LAYOUT_CHILDREN (12) and consumes STYLE_ROWS / STYLE_UST1 from the style
//     kernel with box parity to the staged path.
//   - render-plan-bridge: setStylesFromSegment / setSideTablesFromSegment /
//     setTreeFromSegments / buildFromSegments consume segments published by the
//     style + layout kernels with output parity to the staged JS-encoded words;
//     invalid/kind/stale ids map to typed HANDOFF_REJECTED protocol errors and
//     v2/standalone bridges fail closed with HANDOFF_UNAVAILABLE.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  STYLE_KERNEL_ERROR,
  STYLE_KERNEL_HANDOFF_EXPORTS,
  STYLE_KERNEL_HANDOFF_SEGMENT_KIND,
  STYLE_KERNEL_HANDOFF_STATUS,
  StyleKernelBridge,
  StyleKernelError,
  StyleKernelSegmentHandle,
  createStyleKernelBridge,
  encodeTree,
} from '../../src/air-kernel-bridge/style-kernel-bridge.mjs';
import {
  RENDER_PLAN_BRIDGE_CORE_ABI_VERSION,
  RENDER_PLAN_BRIDGE_CORE_ABI_VERSION_V3,
  RENDER_PLAN_BRIDGE_CORE_CAPABILITY,
  RENDER_PLAN_BRIDGE_CORE_CAPABILITY_V3,
  RENDER_PLAN_BRIDGE_CORE_CAPABILITY_V4,
  RENDER_PLAN_BRIDGE_CORE_KNOWN_CAPABILITIES,
  RENDER_PLAN_BRIDGE_CORE_KNOWN_CAPABILITIES_V3,
  RENDER_PLAN_BRIDGE_CORE_KNOWN_CAPABILITIES_V4,
  RENDER_PLAN_BRIDGE_CORE_SUPPORTED_ABI_VERSIONS,
  RENDER_PLAN_BRIDGE_ERROR,
  RENDER_PLAN_BRIDGE_HANDOFF_EXPORTS,
  RenderPlanBridgeError,
  createRenderPlanBridge,
} from '../../src/air-kernel-bridge/render-plan-bridge.mjs';
import {
  CORE_HANDOFF_ERROR,
  SEGMENT_ERROR,
  SEGMENT_KIND,
  createCoreHandoffBinding,
} from '../../src/air-kernel-core/handoff-segments.mjs';
import {
  CORE_NAMESPACE_CAPABILITY,
  loadCoreWasm,
} from '../../src/air-kernel-core/core-loader.mjs';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import { resolveRenderPlanKernel } from '../../src/air-runtime/render-plan-kernel.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { CORPUS_RULES, VIEWPORT, buildCorpus } from '../air-style-kernel/corpus.mjs';

const V3_WASM_URL = new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url);
const V2_WASM_URL = new URL('../../crates/audit-core/dist-v2/audit_core.wasm', import.meta.url);
const V1_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const STYLE_WASM_URL = new URL('../../crates/audit-style-kernel/dist/audit_style_kernel.wasm', import.meta.url);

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

const EMPTY_RULES = encodePrecompiledRules({ version: 1, rules: [] });
const CORPUS_RULES_BYTES = rulesToApr1(CORPUS_RULES);
const CORPUS_TREE_BYTES = encodeTree(buildCorpus().root, { viewport: VIEWPORT });

function loadV3Core() {
  const core = loadCoreWasm({ wasmBytes: readBytes(V3_WASM_URL), abi: 3 });
  assert.equal(core.exports.air_core_abi_version(), 3);
  assert.equal(core.capabilities, 0x1ffe);
  return core;
}

function loadV2Core() {
  return loadCoreWasm({ wasmBytes: readBytes(V2_WASM_URL), abi: 2 });
}

function handoffBinding(core) {
  return createCoreHandoffBinding(core, {
    descScratch: (words) => core.exports.air_layout_input_ensure_capacity(words),
  });
}

function scratchResolver(core) {
  return (words) => core.exports.air_render_input_ensure_capacity(words);
}

function sceneAst() {
  return {
    tagName: 'DIV',
    style: { width: '300px', 'background-color': '#123456' },
    childNodes: [
      { tagName: 'DIV', style: { height: '50px', 'background-color': '#abcdef' }, childNodes: [] },
      { tagName: 'DIV', style: { height: '40px', 'background-color': '#fedcba' }, childNodes: [] },
    ],
  };
}

function gridSceneAst() {
  return {
    tagName: 'DIV',
    style: {
      width: '300px',
      display: 'grid',
      'grid-template-columns': '1fr 1fr',
      'column-gap': '10px',
    },
    childNodes: [
      { tagName: 'DIV', style: { height: '50px' }, childNodes: [] },
      { tagName: 'DIV', style: { height: '40px' }, childNodes: [] },
    ],
  };
}

function makeLayoutDom(ast, records) {
  let index = 0;
  const build = (node) => {
    const dom = {
      tag: node.tagName,
      tagName: node.tagName,
      childNodes: [],
      children: [],
      styleRecordV2: records[index],
    };
    index += 1;
    dom.childNodes = (node.childNodes || []).map(build);
    return dom;
  };
  const root = build(ast);
  const wire = (node) => {
    node.children = node.childNodes.map((child) => {
      wire(child);
      return child;
    });
    return node;
  };
  wire(root);
  return root;
}

function boxesOf(result) {
  return [...result.nodes.values()].map((box) => [box.x, box.y, box.w, box.h]);
}

function recordsToWords(records) {
  const words = new Uint32Array(records.length * 128);
  for (let i = 0; i < records.length; i += 1) words.set(records[i], i * 128);
  return words;
}

function expectStyleError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof StyleKernelError, `expected StyleKernelError(${code}), got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

function expectRenderError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof RenderPlanBridgeError, `expected RenderPlanBridgeError(${code}), got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

// ---------------------------------------------------------------------------
// style bridge
// ---------------------------------------------------------------------------

test('M254 style bridge: abi-v3 handoff exports/constants and handoffRequired fail-closed gate', () => {
  assert.deepEqual({ ...STYLE_KERNEL_HANDOFF_SEGMENT_KIND }, { STYLE_ROWS: 1, STYLE_UST1: 2 });
  assert.equal(STYLE_KERNEL_HANDOFF_STATUS.OUTPUT_NOT_RESOLVED, 22);
  assert.equal(STYLE_KERNEL_HANDOFF_STATUS.ERROR_BASE, 31);
  assert.equal(STYLE_KERNEL_HANDOFF_EXPORTS.length, 2);

  const core = loadV3Core();
  assert.ok((core.capabilities & CORE_NAMESPACE_CAPABILITY.style) !== 0);
  for (const name of STYLE_KERNEL_HANDOFF_EXPORTS) {
    assert.equal(typeof core.exports[name], 'function', `dist-v3 exports ${name}`);
  }
  const bridge = createStyleKernelBridge({ core, handoffRequired: true });
  assert.ok(bridge instanceof StyleKernelBridge);
  assert.equal(bridge.coreAbiVersion, 3);
  assert.equal(bridge.capabilities, 0x1ffe);
  assert.equal(bridge.handoffAvailable, true);

  const v2 = loadV2Core();
  const bridgeV2 = createStyleKernelBridge({ core: v2 });
  assert.equal(bridgeV2.coreAbiVersion, 2);
  assert.equal(bridgeV2.capabilities, 0xffe);
  assert.equal(bridgeV2.handoffAvailable, false);
  expectStyleError(
    () => createStyleKernelBridge({ core: v2, handoffRequired: true }),
    STYLE_KERNEL_ERROR.HANDOFF_UNAVAILABLE,
    (err) => err.details.coreAbiVersion === 2,
  );

  const v1 = loadCoreWasm({ wasmBytes: readBytes(V1_WASM_URL), abi: 1 });
  const bridgeV1 = createStyleKernelBridge({ core: v1 });
  assert.equal(bridgeV1.handoffAvailable, false);

  const standalone = createStyleKernelBridge({ wasmBytes: readBytes(STYLE_WASM_URL) });
  assert.equal(standalone.coreAbiVersion, null);
  assert.equal(standalone.handoffAvailable, false);
  expectStyleError(
    () => standalone.resolveToSegments({ rules: CORPUS_RULES_BYTES, tree: CORPUS_TREE_BYTES, allowNodeErrors: true }),
    STYLE_KERNEL_ERROR.HANDOFF_UNAVAILABLE,
  );
});

test('M254 style bridge: resolveToSegments publishes byte-identical STYLE_ROWS/STYLE_UST1 and skips JS row slice / UST1 decode', () => {
  const core = loadV3Core();
  const hb = handoffBinding(core);
  const scratch = scratchResolver(core);
  const bridge = createStyleKernelBridge({ core });

  const baseline = bridge.resolve({
    rules: CORPUS_RULES_BYTES,
    tree: CORPUS_TREE_BYTES,
    allowNodeErrors: true,
  });
  assert.equal(baseline.ok, true);
  assert.ok(baseline.nodeCount > 0);
  assert.ok(baseline.sideBytes.length > 0);

  const handle = bridge.resolveToSegments({
    rules: CORPUS_RULES_BYTES,
    tree: CORPUS_TREE_BYTES,
    allowNodeErrors: true,
  });
  assert.ok(handle instanceof StyleKernelSegmentHandle);
  assert.equal(handle.disposed, false);
  assert.equal(handle.nodeCount, baseline.nodeCount);
  assert.ok(handle.rowsId > 0);
  assert.ok(handle.ust1Id > handle.rowsId);
  assert.equal(handle.segmentId('STYLE_ROWS'), handle.rowsId);
  assert.equal(handle.segmentId('STYLE_UST1'), handle.ust1Id);
  assert.equal(handle.segmentId(1), handle.rowsId);
  assert.equal(handle.segmentId(2), handle.ust1Id);
  // The handoff handle returns ids only: no JS row slice, no UST1 decode.
  assert.equal(handle.records, undefined);
  assert.equal(handle.sideTables, undefined);
  assert.equal(handle.sideBytes, undefined);

  const rowsDesc = hb.desc(handle.rowsId, scratch);
  assert.equal(rowsDesc.kind, SEGMENT_KIND.STYLE_ROWS);
  assert.equal(rowsDesc.slotName, 'STYLE');
  assert.equal(rowsDesc.align, 4);
  assert.equal(rowsDesc.len, baseline.nodeCount * 512);
  assert.equal(rowsDesc.ownerHandle, handle.handle);
  assert.equal(hb.validate(handle.rowsId, SEGMENT_KIND.STYLE_ROWS, rowsDesc.len, 4), SEGMENT_ERROR.OK);
  const ust1Desc = hb.desc(handle.ust1Id, scratch);
  assert.equal(ust1Desc.kind, SEGMENT_KIND.STYLE_UST1);
  assert.equal(ust1Desc.slotName, 'STYLE');
  assert.equal(ust1Desc.align, 4);
  assert.equal(ust1Desc.len, baseline.sideBytes.length);
  assert.equal(ust1Desc.len % 4, 0);
  assert.ok(ust1Desc.ownerGeneration >= 1);

  const rowsBytes = hb.bytes(handle.rowsId, scratch);
  assert.deepEqual(Array.from(rowsBytes), Array.from(new Uint8Array(recordsToWords(baseline.records).buffer)));
  const ust1Bytes = hb.bytes(handle.ust1Id, scratch);
  assert.deepEqual(Array.from(ust1Bytes), Array.from(baseline.sideBytes));
  const readBack = hb.readSegment(handle.rowsId, scratch);
  assert.equal(readBack.desc.kind, SEGMENT_KIND.STYLE_ROWS);
  assert.deepEqual(Array.from(readBack.bytes), Array.from(rowsBytes));

  // Provider proof: poison the JS row-slice / UST1 decode exports; the staged
  // resolve() path fails, while the segment path still publishes byte-identical
  // segments without touching them.
  const poisoned = { ...core.exports };
  const poison = (name) => { poisoned[name] = () => { throw new Error(`poisoned ${name}`); }; };
  for (const name of ['air_style_styles_ptr', 'air_style_side_bytes_ptr', 'air_style_side_bytes_len', 'air_style_side_row_count']) {
    poison(name);
  }
  const poisonedBridge = createStyleKernelBridge({ exports: poisoned, memory: core.memory });
  assert.throws(() => poisonedBridge.resolve({
    rules: CORPUS_RULES_BYTES,
    tree: CORPUS_TREE_BYTES,
    allowNodeErrors: true,
  }), /poisoned/);
  const poisonedHandle = poisonedBridge.resolveToSegments({
    rules: CORPUS_RULES_BYTES,
    tree: CORPUS_TREE_BYTES,
    allowNodeErrors: true,
  });
  assert.equal(poisonedHandle.nodeCount, baseline.nodeCount);
  assert.deepEqual(Array.from(hb.bytes(poisonedHandle.rowsId, scratch)), Array.from(rowsBytes));
  assert.deepEqual(Array.from(hb.bytes(poisonedHandle.ust1Id, scratch)), Array.from(ust1Bytes));
  poisonedHandle.dispose();

  // Session lifecycle: publish -> re-resolve stales -> re-publish gets new ids;
  // dispose invalidates published segments and zeroes the handle ids.
  const session = bridge.createSession();
  session.registerRules(CORPUS_RULES_BYTES);
  session.setTree(CORPUS_TREE_BYTES);
  expectStyleError(() => session.publishSegments(), STYLE_KERNEL_ERROR.NOT_RESOLVED);
  session.resolve();
  const first = session.publishSegments();
  assert.ok(first.rowsId > 0 && first.ust1Id > first.rowsId);
  assert.equal(first.rowsSegmentId, first.rowsId);
  assert.equal(session.segmentId('STYLE_ROWS'), first.rowsId);
  session.resolve();
  assert.equal(session.segmentId('STYLE_ROWS'), 0);
  assert.ok([SEGMENT_ERROR.STALE_GENERATION, SEGMENT_ERROR.STALE_EPOCH].includes(hb.tryDesc(first.rowsId, scratch).code));
  const second = session.publishSegments();
  assert.ok(second.rowsId > first.rowsId);
  session.dispose();
  assert.ok([SEGMENT_ERROR.INVALID_ID, SEGMENT_ERROR.STALE_GENERATION, SEGMENT_ERROR.STALE_EPOCH]
    .includes(hb.tryDesc(second.rowsId, scratch).code));
  expectStyleError(() => session.publishSegments(), STYLE_KERNEL_ERROR.DISPOSED);

  assert.equal(hb.segmentCount(), 2);
  assert.ok(hb.epoch() > 0);
  const epochBeforeRelease = hb.epoch();
  assert.equal(hb.release(handle.rowsId), SEGMENT_ERROR.OK);
  assert.ok(hb.epoch() > epochBeforeRelease, 'release bumps the registry epoch');
  assert.equal(hb.tryDesc(handle.rowsId, scratch).code, SEGMENT_ERROR.INVALID_ID);
  assert.equal(hb.release(handle.rowsId), SEGMENT_ERROR.INVALID_ID);

  const disposedRowsId = handle.rowsId;
  const disposedUst1Id = handle.ust1Id;
  handle.dispose();
  assert.equal(handle.disposed, true);
  assert.equal(handle.rowsId, 0);
  assert.equal(handle.ust1Id, 0);
  for (const id of [disposedRowsId, disposedUst1Id]) {
    assert.ok([SEGMENT_ERROR.INVALID_ID, SEGMENT_ERROR.STALE_GENERATION, SEGMENT_ERROR.STALE_EPOCH]
      .includes(hb.tryDesc(id, scratch).code));
  }
});

test('M254 style bridge: handoff path fails closed on v2/standalone/broken abi-v3 surfaces and invalid kinds', () => {
  const core = loadV3Core();
  const v2 = loadV2Core();

  // Staged path still resolves on v2; handoff paths fail closed without fallback.
  const bridgeV2 = createStyleKernelBridge({ core: v2 });
  const staged = bridgeV2.resolve({
    rules: CORPUS_RULES_BYTES,
    tree: CORPUS_TREE_BYTES,
    allowNodeErrors: true,
  });
  assert.ok(staged.nodeCount > 0);
  expectStyleError(
    () => bridgeV2.resolveToSegments({ rules: CORPUS_RULES_BYTES, tree: CORPUS_TREE_BYTES, allowNodeErrors: true }),
    STYLE_KERNEL_ERROR.HANDOFF_UNAVAILABLE,
    (err) => err.details.coreAbiVersion === 2,
  );
  const session = bridgeV2.createSession();
  session.registerRules(CORPUS_RULES_BYTES);
  session.setTree(CORPUS_TREE_BYTES);
  session.resolve();
  expectStyleError(() => session.publishSegments(), STYLE_KERNEL_ERROR.HANDOFF_UNAVAILABLE);
  expectStyleError(() => session.segmentId(1), STYLE_KERNEL_ERROR.HANDOFF_UNAVAILABLE);
  session.dispose();

  const standalone = createStyleKernelBridge({ wasmBytes: readBytes(STYLE_WASM_URL) });
  const standaloneSession = standalone.createSession();
  standaloneSession.registerRules(CORPUS_RULES_BYTES);
  standaloneSession.setTree(CORPUS_TREE_BYTES);
  standaloneSession.resolve();
  expectStyleError(() => standaloneSession.publishSegments(), STYLE_KERNEL_ERROR.HANDOFF_UNAVAILABLE);
  standaloneSession.dispose();

  // Broken abi-v3 surfaces fail at construction (no partial handoff surface).
  const cloneExports = (mutate) => {
    const exportsObj = { ...core.exports, memory: core.memory };
    mutate(exportsObj);
    return { exports: exportsObj, memory: core.memory };
  };
  expectStyleError(
    () => createStyleKernelBridge(cloneExports((e) => { e.air_core_capabilities = () => 0xffe; })),
    STYLE_KERNEL_ERROR.HANDOFF_UNAVAILABLE,
    (err) => err.details.capabilities === 0xffe,
  );
  expectStyleError(
    () => createStyleKernelBridge(cloneExports((e) => { delete e.air_style_publish_segments; })),
    STYLE_KERNEL_ERROR.MISSING_EXPORT,
    (err) => err.details.missing.includes('air_style_publish_segments'),
  );
  expectStyleError(
    () => createStyleKernelBridge(cloneExports((e) => { e.air_style_segment_id = undefined; })),
    STYLE_KERNEL_ERROR.MISSING_EXPORT,
    (err) => err.details.missing.includes('air_style_segment_id'),
  );
  expectStyleError(
    () => createStyleKernelBridge(cloneExports((e) => { e.air_core_abi_version = () => 5; })),
    STYLE_KERNEL_ERROR.ABI_VERSION_MISMATCH,
  );
  expectStyleError(
    () => createStyleKernelBridge(cloneExports((e) => { e.air_core_capabilities = () => 0x1fff; })),
    STYLE_KERNEL_ERROR.ABI_VIOLATION,
  );

  const bridge = createStyleKernelBridge({ core });
  expectStyleError(
    () => bridge.resolveToSegments({ rules: undefined, tree: CORPUS_TREE_BYTES }),
    STYLE_KERNEL_ERROR.INVALID_OPTIONS,
  );
  const session3 = bridge.createSession();
  expectStyleError(() => {
    session3.resolve();
  }, STYLE_KERNEL_ERROR.RULES_NOT_SET);
  session3.dispose();
  const session4 = bridge.createSession();
  session4.registerRules(CORPUS_RULES_BYTES);
  session4.setTree(CORPUS_TREE_BYTES);
  session4.resolve();
  expectStyleError(() => session4.segmentId('bogus'), STYLE_KERNEL_ERROR.INVALID_OPTIONS);
  expectStyleError(() => session4.segmentId(3), STYLE_KERNEL_ERROR.INVALID_OPTIONS);
  session4.dispose();
});

// ---------------------------------------------------------------------------
// render bridge + layout producer/consumer chain
// ---------------------------------------------------------------------------

test('M254 render bridge: abi-v3 core acceptance, segment setters and buildFromSegments parity with staged words', () => {
  assert.equal(RENDER_PLAN_BRIDGE_CORE_ABI_VERSION, 2);
  assert.equal(RENDER_PLAN_BRIDGE_CORE_ABI_VERSION_V3, 3);
  assert.deepEqual([...RENDER_PLAN_BRIDGE_CORE_SUPPORTED_ABI_VERSIONS], [1, 2, 3, 4]);
  assert.equal(RENDER_PLAN_BRIDGE_CORE_KNOWN_CAPABILITIES_V4, 0x7ffe);
  assert.equal(RENDER_PLAN_BRIDGE_CORE_CAPABILITY_V4.RENDER_FILTERS_GROUPS, 0x2000);
  assert.equal(RENDER_PLAN_BRIDGE_CORE_CAPABILITY_V4.RENDER_RESOURCES, 0x4000);
  assert.equal(RENDER_PLAN_BRIDGE_CORE_KNOWN_CAPABILITIES, 0xffe);
  assert.equal(RENDER_PLAN_BRIDGE_CORE_KNOWN_CAPABILITIES_V3, 0x1ffe);
  assert.equal(RENDER_PLAN_BRIDGE_CORE_CAPABILITY_V3.ARENA_HANDOFF, 0x1000);
  assert.equal(RENDER_PLAN_BRIDGE_HANDOFF_EXPORTS.length, 3);

  const core = loadV3Core();
  const hb = handoffBinding(core);
  const scratch = scratchResolver(core);
  const styleBridge = createStyleKernelBridge({ core });
  const renderBridge = createRenderPlanBridge({ core });
  assert.equal(renderBridge.isUnifiedCore, true);
  assert.equal(renderBridge.coreAbiVersion, 3);
  assert.equal(renderBridge.capabilities, 0x1ffe);
  assert.equal(renderBridge.handoffAvailable, true);

  // Chain: style kernel -> STYLE_ROWS/STYLE_UST1 -> layout handoff -> layout
  // publish -> render buildFromSegments, parity with staged JS-encoded words.
  const ast = sceneAst();
  const treeBytes = encodeTree(ast, { viewport: VIEWPORT });
  const styleStaged = styleBridge.resolve({ rules: EMPTY_RULES, tree: treeBytes, allowNodeErrors: true });
  assert.equal(styleStaged.ok, true);
  assert.equal(styleStaged.nodeCount, 3);
  const styleHandle = styleBridge.resolveToSegments({ rules: EMPTY_RULES, tree: treeBytes, allowNodeErrors: true });
  const domRoot = makeLayoutDom(ast, styleStaged.records);

  const layoutEngine = createRustLayout({ layoutCore: core });
  const layoutViewport = { width: VIEWPORT.width, height: VIEWPORT.height };
  const layoutStaged = layoutEngine.layoutTree(domRoot, { viewport: layoutViewport });
  const layoutHandoff = layoutEngine.layoutTree(domRoot, {
    viewport: layoutViewport,
    handoff: {
      styleRowsSegmentId: styleHandle.rowsId,
      styleUst1SegmentId: styleHandle.ust1Id,
      publishSegments: true,
    },
  });
  assert.deepEqual(boxesOf(layoutHandoff), boxesOf(layoutStaged));
  const layoutIds = layoutHandoff.segmentIds;
  assert.ok(layoutIds && layoutIds.treeLinksId > 0 && layoutIds.childrenId > 0);
  assert.equal(layoutIds.treeLinksId, layoutEngine.segmentId('TREE_LINKS'));

  const nodeWords = new Uint32Array(hb.bytes(layoutIds.treeLinksId, scratch).buffer);
  const childWords = new Uint32Array(hb.bytes(layoutIds.childrenId, scratch).buffer);
  assert.equal(nodeWords.length, 3 * 12);
  assert.equal(childWords.length, 2);
  const styleWords = recordsToWords(styleStaged.records);
  const viewport = { width: 400, height: 300 };

  const staged = renderBridge.build({
    viewport,
    tables: {
      nodes: nodeWords,
      children: childWords,
      styles: styleWords,
      runs: new Uint32Array(0),
      glyphs: new Uint32Array(0),
      gradients: new Uint32Array(0),
      gradientStops: new Uint32Array(0),
      transforms: new Uint32Array(0),
    },
  });
  const viaSegments = renderBridge.buildFromSegments(
    { viewport, tables: {} },
    {
      stylesSegmentId: styleHandle.rowsId,
      sideTablesSegmentId: styleHandle.ust1Id,
      nodesSegmentId: layoutIds.treeLinksId,
      childrenSegmentId: layoutIds.childrenId,
    },
  );
  assert.equal(viaSegments.itemCount, staged.itemCount);
  assert.equal(viaSegments.instanceCount, staged.instanceCount);
  assert.equal(viaSegments.batchCount, staged.batchCount);
  assert.ok(viaSegments.itemCount > 0);
  assert.deepEqual(viaSegments.items, staged.items);
  assert.deepEqual(viaSegments.itemMatrices, staged.itemMatrices);
  assert.deepEqual(viaSegments.batches, staged.batches);
  assert.deepEqual(Array.from(viaSegments.instances), Array.from(staged.instances));
  assert.deepEqual(Array.from(viaSegments.batchWords), Array.from(staged.batchWords));
  assert.deepEqual(Array.from(viaSegments.itemWords), Array.from(staged.itemWords));

  // Individual segment setters drive the same session.
  const explicit = renderBridge.buildFromSegments(
    { viewport, tables: {} },
    {
      stylesSegmentId: styleHandle.rowsId,
      sideTablesSegmentId: styleHandle.ust1Id,
      nodesSegmentId: layoutIds.treeLinksId,
      childrenSegmentId: layoutIds.childrenId,
    },
  );
  assert.deepEqual(explicit.items, staged.items);

  styleHandle.dispose();
});

test('M254 layout handoff parity: gridTracks STYLE_UST1 segment matches staged UST1 encoding', () => {
  const core = loadV3Core();
  const styleBridge = createStyleKernelBridge({ core });
  const ast = gridSceneAst();
  const treeBytes = encodeTree(ast, { viewport: VIEWPORT });
  const styleStaged = styleBridge.resolve({ rules: EMPTY_RULES, tree: treeBytes, allowNodeErrors: true });
  assert.equal(styleStaged.ok, true);
  assert.ok(styleStaged.sideRowCounts[7] > 0, 'gridTracks side-table rows emitted');
  const styleHandle = styleBridge.resolveToSegments({ rules: EMPTY_RULES, tree: treeBytes, allowNodeErrors: true });
  const domRoot = makeLayoutDom(ast, styleStaged.records);
  const engine = createRustLayout({ layoutCore: core });
  const viewport = { width: VIEWPORT.width, height: VIEWPORT.height };
  const staged = engine.layoutTree(domRoot, { viewport, styleRecordV2SideTables: styleStaged.sideTables });
  const stagedBoxes = boxesOf(staged);
  assert.deepEqual(stagedBoxes, [[0, 0, 300, 50], [0, 0, 145, 50], [155, 0, 145, 40]]);
  const handoff = engine.layoutTree(domRoot, {
    viewport,
    handoff: { styleRowsSegmentId: styleHandle.rowsId, styleUst1SegmentId: styleHandle.ust1Id },
  });
  assert.deepEqual(boxesOf(handoff), stagedBoxes);
  // STYLE_ROWS without STYLE_UST1 keeps the staged JS UST1 stream (no silent drop).
  const mixed = engine.layoutTree(domRoot, {
    viewport,
    styleRecordV2SideTables: styleStaged.sideTables,
    handoff: { styleRowsSegmentId: styleHandle.rowsId },
  });
  assert.deepEqual(boxesOf(mixed), stagedBoxes);
  styleHandle.dispose();
});

test('M254 render bridge: segment rejections are typed handoff protocol errors and leave state usable', () => {
  const core = loadV3Core();
  const hb = handoffBinding(core);
  const scratch = scratchResolver(core);
  const styleBridge = createStyleKernelBridge({ core });
  const renderBridge = createRenderPlanBridge({ core });
  const treeBytes = encodeTree(sceneAst(), { viewport: VIEWPORT });
  const styleHandle = styleBridge.resolveToSegments({ rules: EMPTY_RULES, tree: treeBytes, allowNodeErrors: true });

  expectRenderError(
    () => renderBridge.buildFromSegments({ viewport: { width: 10, height: 10 }, tables: {} }, {}),
    RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
  );
  expectRenderError(
    () => renderBridge.buildFromSegments(
      { viewport: { width: 10, height: 10 }, tables: {} },
      { stylesSegmentId: 0, nodesSegmentId: 1, childrenSegmentId: 2 },
    ),
    RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
  );
  expectRenderError(
    () => renderBridge.buildFromSegments(
      { viewport: { width: 10, height: 10 }, tables: { styles: new Uint32Array(128) } },
      { stylesSegmentId: styleHandle.rowsId, nodesSegmentId: 1, childrenSegmentId: 2 },
    ),
    RENDER_PLAN_BRIDGE_ERROR.INVALID_INPUT,
    (err) => err.stylesWords === 128,
  );

  // Unknown segment id -> handoff-invalid-id (2 + SegmentError 1).
  expectRenderError(
    () => renderBridge.setStylesFromSegment(9999),
    RENDER_PLAN_BRIDGE_ERROR.HANDOFF_REJECTED,
    (err) => err.protocolError === 'handoff-invalid-id'
      && err.segmentError === SEGMENT_ERROR.INVALID_ID
      && err.segmentErrorName === 'INVALID_ID'
      && err.status === 2,
  );
  expectRenderError(
    () => renderBridge.setStylesFromSegment(0),
    RENDER_PLAN_BRIDGE_ERROR.HANDOFF_REJECTED,
    (err) => err.protocolError === 'handoff-invalid-id',
  );
  expectRenderError(
    () => renderBridge.setStylesFromSegment(styleHandle.ust1Id),
    RENDER_PLAN_BRIDGE_ERROR.HANDOFF_REJECTED,
    (err) => err.protocolError === 'handoff-kind'
      && err.segmentError === SEGMENT_ERROR.KIND_MISMATCH,
  );
  expectRenderError(
    () => renderBridge.setSideTablesFromSegment(styleHandle.rowsId),
    RENDER_PLAN_BRIDGE_ERROR.HANDOFF_REJECTED,
    (err) => err.protocolError === 'handoff-kind',
  );
  expectRenderError(
    () => renderBridge.setTreeFromSegments(0, 0),
    RENDER_PLAN_BRIDGE_ERROR.HANDOFF_REJECTED,
    (err) => err.protocolError === 'handoff-invalid-id',
  );
  expectRenderError(
    () => renderBridge.setTreeFromSegments(styleHandle.rowsId, styleHandle.ust1Id),
    RENDER_PLAN_BRIDGE_ERROR.HANDOFF_REJECTED,
    (err) => err.protocolError === 'handoff-kind',
  );

  // Stale segment (style session disposed) -> handoff-stale.
  const staleHandle = styleBridge.resolveToSegments({ rules: EMPTY_RULES, tree: treeBytes, allowNodeErrors: true });
  const staleRowsId = staleHandle.rowsId;
  staleHandle.dispose();
  assert.ok([SEGMENT_ERROR.INVALID_ID, SEGMENT_ERROR.STALE_GENERATION, SEGMENT_ERROR.STALE_EPOCH]
    .includes(hb.tryDesc(staleRowsId, scratch).code));
  expectRenderError(
    () => renderBridge.setStylesFromSegment(staleRowsId),
    RENDER_PLAN_BRIDGE_ERROR.HANDOFF_REJECTED,
    (err) => err.protocolError === 'handoff-stale'
      && [SEGMENT_ERROR.INVALID_ID, SEGMENT_ERROR.STALE_GENERATION, SEGMENT_ERROR.STALE_EPOCH].includes(err.segmentError),
  );

  // Failed handoff calls left the session usable: staged build still works.
  const singleRoot = new Uint32Array(12);
  singleRoot[0] = 0xffffffff;
  singleRoot[5] = 0xffffffff;
  const staged = renderBridge.build({
    viewport: { width: 100, height: 100 },
    tables: {
      nodes: singleRoot,
      children: new Uint32Array(0),
      styles: recordsToWords(styleBridge.resolve({ rules: EMPTY_RULES, tree: treeBytes, allowNodeErrors: true }).records),
      runs: new Uint32Array(0),
      glyphs: new Uint32Array(0),
      gradients: new Uint32Array(0),
      gradientStops: new Uint32Array(0),
      transforms: new Uint32Array(0),
    },
  });
  assert.equal(staged.ok, true);
  styleHandle.dispose();
  renderBridge.dispose();
  expectRenderError(
    () => renderBridge.setStylesFromSegment(1),
    RENDER_PLAN_BRIDGE_ERROR.DISPOSED,
  );
});

test('M254 render bridge: v2/standalone/broken abi-v3 cores fail closed with HANDOFF_UNAVAILABLE (no silent fallback)', () => {
  const v2 = loadV2Core();
  const bridgeV2 = createRenderPlanBridge({ core: v2 });
  assert.equal(bridgeV2.coreAbiVersion, 2);
  assert.equal(bridgeV2.handoffAvailable, false);
  for (const call of [
    () => bridgeV2.setStylesFromSegment(1),
    () => bridgeV2.setSideTablesFromSegment(1),
    () => bridgeV2.setTreeFromSegments(1, 2),
    () => bridgeV2.buildFromSegments({ viewport: { width: 10, height: 10 }, tables: {} }, {
      stylesSegmentId: 1, nodesSegmentId: 2, childrenSegmentId: 3,
    }),
  ]) {
    expectRenderError(call, RENDER_PLAN_BRIDGE_ERROR.HANDOFF_UNAVAILABLE, (err) => err.coreAbiVersion === 2);
  }
  // The v2 staged path stays usable.
  const staged = bridgeV2.build({ viewport: { width: 10, height: 10 }, tables: {} });
  assert.equal(staged.itemCount, 0);
  bridgeV2.dispose();

  // Standalone render kernel wasm has no core probes: unified core not claimed,
  // handoff surface unavailable.
  const standalone = createRenderPlanBridge({
    wasmBytes: new Uint8Array(readFileSync(new URL('../../crates/audit-render-plan-kernel/dist/audit_render_plan_kernel.wasm', import.meta.url))),
  });
  assert.equal(standalone.isUnifiedCore, false);
  assert.equal(standalone.handoffAvailable, false);
  expectRenderError(() => standalone.setStylesFromSegment(1), RENDER_PLAN_BRIDGE_ERROR.HANDOFF_UNAVAILABLE);
  standalone.dispose();

  // Core ABI 3 with a mask lacking CAP_ARENA_HANDOFF is still a valid render
  // core, but segment consumption fails closed.
  const core = loadV3Core();
  const noHandoff = createRenderPlanBridge({
    core: { exports: { ...core.exports, air_core_capabilities: () => 0xffe }, memory: core.memory },
  });
  assert.equal(noHandoff.coreAbiVersion, 3);
  assert.equal(noHandoff.capabilities, 0xffe);
  assert.equal(noHandoff.handoffAvailable, false);
  expectRenderError(
    () => noHandoff.setStylesFromSegment(1),
    RENDER_PLAN_BRIDGE_ERROR.HANDOFF_UNAVAILABLE,
    (err) => err.requiredCapability === 0x1000,
  );
  noHandoff.dispose();

  // ABI 3 + 0x1ffe but a missing handoff export fails closed at the call.
  const missingExportBridge = createRenderPlanBridge({
    core: {
      exports: { ...core.exports, air_render_set_tree_from_segments: undefined },
      memory: core.memory,
    },
  });
  assert.equal(missingExportBridge.handoffAvailable, false);
  expectRenderError(
    () => missingExportBridge.setTreeFromSegments(1, 2),
    RENDER_PLAN_BRIDGE_ERROR.HANDOFF_UNAVAILABLE,
    (err) => err.requiredExports.includes('air_render_set_tree_from_segments'),
  );
  missingExportBridge.dispose();
});

test('M254 render bridge: v3 core capability mask rejects unknown bits while accepting 0x1ffe', () => {
  const core = loadV3Core();
  for (const mask of [0x1ffe | (1 << 20), 0x1fff]) {
    expectRenderError(
      () => createRenderPlanBridge({
        core: { exports: { ...core.exports, air_core_capabilities: () => mask }, memory: core.memory },
      }),
      RENDER_PLAN_BRIDGE_ERROR.CAPABILITIES_INVALID,
    );
  }
  const bridge = createRenderPlanBridge({
    core: { exports: core.exports, memory: core.memory, capabilities: 0x1ffe },
  });
  assert.equal(bridge.capabilities, 0x1ffe);
  assert.equal(bridge.handoffAvailable, true);
  assert.ok((RENDER_PLAN_BRIDGE_CORE_CAPABILITY.RENDER & 0x1ffe) !== 0);
  bridge.dispose();
  // The v3-only handoff bit is still unknown under an abi 2 core claim.
  expectRenderError(
    () => createRenderPlanBridge({
      core: { exports: { ...core.exports, air_core_abi_version: () => 2 }, memory: core.memory },
    }),
    RENDER_PLAN_BRIDGE_ERROR.CAPABILITIES_INVALID,
    (err) => err.reason === 'unknown-bits',
  );
});

test('M254 runtime bridge path: invokeRenderPlanKernelFromSegments parity with the kernel staged build', () => {
  const core = loadV3Core();
  const hb = handoffBinding(core);
  const styleBridge = createStyleKernelBridge({ core });
  const ast = sceneAst();
  const treeBytes = encodeTree(ast, { viewport: VIEWPORT });
  const styleStaged = styleBridge.resolve({ rules: EMPTY_RULES, tree: treeBytes, allowNodeErrors: true });
  const styleHandle = styleBridge.resolveToSegments({ rules: EMPTY_RULES, tree: treeBytes, allowNodeErrors: true });
  const domRoot = makeLayoutDom(ast, styleStaged.records);
  const layoutEngine = createRustLayout({ layoutCore: core });
  const layoutResult = layoutEngine.layoutTree(domRoot, {
    viewport: { width: VIEWPORT.width, height: VIEWPORT.height },
    handoff: {
      styleRowsSegmentId: styleHandle.rowsId,
      styleUst1SegmentId: styleHandle.ust1Id,
      publishSegments: true,
    },
  });
  const layoutIds = layoutResult.segmentIds;
  const renderKernel = resolveRenderPlanKernel({ core });
  const runtime = createAirRuntime({
    styleResolver: { styleOf: () => null },
    layoutEngine: { layoutTree: () => ({ nodes: new Map(), pseudos: new Map(), sticky: new Map() }) },
    viewport: { width: 100, height: 100, dpr: 1 },
    now: () => 0,
    renderPlanKernel: renderKernel,
  });
  try {
    const viewport = { width: 400, height: 300 };
    const staged = runtime.invokeRenderPlanKernel({
      viewport,
      tables: {
        nodes: new Uint32Array(hb.bytes(layoutIds.treeLinksId).buffer),
        children: new Uint32Array(hb.bytes(layoutIds.childrenId).buffer),
        styles: recordsToWords(styleStaged.records),
        runs: new Uint32Array(0),
        glyphs: new Uint32Array(0),
        gradients: new Uint32Array(0),
        gradientStops: new Uint32Array(0),
        transforms: new Uint32Array(0),
      },
    });
    assert.ok(staged.itemCount > 0);
    const viaSegments = runtime.invokeRenderPlanKernelFromSegments(
      { viewport, tables: {} },
      {
        stylesSegmentId: styleHandle.rowsId,
        sideTablesSegmentId: styleHandle.ust1Id,
        nodesSegmentId: layoutIds.treeLinksId,
        childrenSegmentId: layoutIds.childrenId,
      },
    );
    assert.equal(viaSegments.itemCount, staged.itemCount);
    assert.equal(viaSegments.instanceCount, staged.instanceCount);
    assert.equal(viaSegments.batchCount, staged.batchCount);
    assert.deepEqual(viaSegments.items, staged.items);
    assert.deepEqual(viaSegments.batches, staged.batches);
    assert.deepEqual(Array.from(viaSegments.instances), Array.from(staged.instances));
  } finally {
    runtime.stop();
    renderKernel.dispose();
    layoutEngine.dispose();
    styleHandle.dispose();
  }
});

test('M376 style/render bridges accept core ABI v4 with caps 0x7ffe', () => {
  const core = loadV3Core();
  const mk = (abi, caps) => {
    const exportsObj = Object.create(core.exports);
    Object.defineProperty(exportsObj, 'air_core_abi_version', { value: () => abi });
    Object.defineProperty(exportsObj, 'air_core_capabilities', { value: () => caps });
    return { exports: exportsObj, memory: core.memory, capabilities: caps };
  };
  const v4 = createStyleKernelBridge({ core: mk(4, 0x7ffe) });
  assert.equal(v4.coreAbiVersion, 4);
  assert.equal(v4.capabilities, 0x7ffe);
  assert.equal(v4.handoffAvailable, true);
  const session = v4.createSession();
  session.registerRules(CORPUS_RULES_BYTES);
  session.setTree(CORPUS_TREE_BYTES);
  session.resolve();
  const ids = session.publishSegments();
  assert.ok(ids.rowsId > 0 && ids.ust1Id > ids.rowsId);
  assert.equal(ids.rowsSegmentId, ids.rowsId);
  session.dispose();
  // v3 unchanged: 0x7ffe is unknown for v3.
  expectStyleError(
    () => createStyleKernelBridge({ core: mk(3, 0x7ffe) }),
    STYLE_KERNEL_ERROR.ABI_VIOLATION,
  );
  // v4 rejects bits above 0x7ffe.
  expectStyleError(
    () => createStyleKernelBridge({ core: mk(4, 0xfffe) }),
    STYLE_KERNEL_ERROR.ABI_VIOLATION,
  );
  // v4 without CAP_ARENA_HANDOFF (0x1000) fails closed.
  expectStyleError(
    () => createStyleKernelBridge({ core: mk(4, 0x7ffe & ~0x1000) }),
    STYLE_KERNEL_ERROR.HANDOFF_UNAVAILABLE,
  );
  const rb = createRenderPlanBridge({ core: mk(4, 0x7ffe) });
  assert.equal(rb.coreAbiVersion, 4);
  assert.equal(rb.capabilities, 0x7ffe);
  assert.equal(rb.handoffAvailable, true);
  rb.dispose();
});

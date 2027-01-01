// Core ABI v5 handoff segments end-to-end against the committed dist core
// (air_core_abi_version() === 5, caps 0x7ffffffe, CAP_ARENA_HANDOFF 0x1000).
//
//   - Core ABI5 style segments: the dist `air_style_*` session publishes
//     STYLE_ROWS (kind 1) + STYLE_UST1 (kind 2) with byte parity to staged
//     kernel outputs; `createCoreHandoffBinding` reads descriptors/bytes over
//     a single shared memory and enforces fail-closed validation, staleness
//     (re-resolve/re-publish, session free, release) and ABI5-only binding.
//   - Layout consumer (`air-layout/rust-layout.mjs`) consumes dist
//     STYLE_ROWS / STYLE_UST1 segments with box parity to the staged path,
//     publishes LAYOUT_TREE_LINKS (11) + LAYOUT_CHILDREN (12) and siblings,
//     and fails closed with typed errors on stale/invalid segment ids.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { decodeSideTables } from '../../src/air-contracts/style-side-tables-kernel-codec.mjs';
import {
  CORE_HANDOFF_ABI_VERSION,
  CORE_HANDOFF_CAPABILITY,
  CORE_HANDOFF_ERROR,
  CORE_HANDOFF_KNOWN_CAPABILITIES,
  CORE_HANDOFF_NAMESPACE_EXPORTS,
  CORE_HANDOFF_REQUIRED_EXPORTS,
  CORE_HANDOFF_SUPPORTED_ABI_VERSIONS,
  SEGMENT_ERROR,
  SEGMENT_KIND,
  STYLE_HANDOFF_ERROR_BASE,
  STYLE_HANDOFF_OUTPUT_NOT_RESOLVED,
  createCoreHandoffBinding,
} from '../../src/air-kernel-core/handoff-segments.mjs';
import { encodeTree } from '../air-style-kernel/tree-encode.mjs';
import {
  CORE_NAMESPACE_CAPABILITY,
  CORE_WASM_RELATIVE_PATH,
  loadCoreWasm,
} from '../../src/air-kernel-core/core-loader.mjs';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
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
        declarations: Object.entries(rule.declarations).map(([prop, value]) => ({ prop, value: String(value), important: false })),
        media: rule.media === undefined ? null : rule.media,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

const EMPTY_RULES = rulesToApr1([]);
const CORPUS_RULES_BYTES = rulesToApr1(CORPUS_RULES);
const CORPUS_TREE_BYTES = encodeTree(buildCorpus().root, { viewport: VIEWPORT });

let cachedCore = null;
function loadCoreV5() {
  if (cachedCore === null) {
    const core = loadCoreWasm({ wasmBytes: readBytes(CORE_V5_WASM_URL), abi: 5 });
    assert.equal(core.exports.air_core_abi_version(), 5);
    assert.equal(core.capabilities, 0x7ffffffe);
    cachedCore = core;
  }
  return cachedCore;
}

function handoffBinding(core = loadCoreV5()) {
  return createCoreHandoffBinding(core, {
    descScratch: (words) => core.exports.air_layout_input_ensure_capacity(words * 4),
  });
}

function scratchResolver(core = loadCoreV5()) {
  return (words) => core.exports.air_render_input_ensure_capacity(words * 4);
}

function assertBytesEqual(actual, expected) {
  assert.equal(actual.byteLength, expected.byteLength, 'byte length parity');
  const a = Buffer.from(actual.buffer, actual.byteOffset, actual.byteLength);
  const b = Buffer.from(expected.buffer, expected.byteOffset, expected.byteLength);
  if (Buffer.compare(a, b) !== 0) {
    let firstDiff = 0;
    while (firstDiff < a.length && a[firstDiff] === b[firstDiff]) firstDiff += 1;
    assert.fail(`bytes differ at offset ${firstDiff}: actual ${a[firstDiff]} != expected ${b[firstDiff]} (total ${a.length} bytes)`);
  }
}

function stageBytes(ex, bytes) {
  const ptr = ex.air_style_input_ensure(bytes.length) >>> 0;
  assert.ok(ptr > 0 || bytes.length === 0, 'stage pointer valid');
  new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
  return ptr;
}

/**
 * Drive the committed dist style namespace directly on its own session,
 * publish handoff segments and return the live ids plus staged reference
 * outputs (captured before any further calls).
 */
function publishDistV5StyleSegments({ rules = EMPTY_RULES, tree, publish = true } = {}) {
  const core = loadCoreV5();
  const ex = core.exports;
  const handle = ex.air_style_session_new() >>> 0;
  assert.ok(handle > 0);
  try {
    const rp = stageBytes(ex, rules);
    assert.equal(ex.air_style_register_rules(handle, rp, rules.length) >>> 0, 0, 'register_rules');
    const tp = stageBytes(ex, tree);
    assert.equal(ex.air_style_set_tree(handle, tp, tree.length) >>> 0, 0, 'set_tree');
    assert.equal(ex.air_style_resolve(handle) >>> 0, 0, 'resolve');
    const count = ex.air_style_node_count(handle) >>> 0;
    assert.ok(count <= 1_000_000, `node_count within sane bound, got ${count}`);
    const stylesPtr = ex.air_style_styles_ptr(handle) >>> 0;
    if (count > 0) {
      assert.ok(stylesPtr > 0 && stylesPtr + count * 512 <= ex.memory.buffer.byteLength, 'style rows span within wasm memory');
    }
    const rows = count > 0 ? new Uint32Array(ex.memory.buffer, stylesPtr, count * 128).slice() : new Uint32Array(0);
    const sideLen = ex.air_style_side_bytes_len(handle) >>> 0;
    const sidePtr = ex.air_style_side_bytes_ptr(handle) >>> 0;
    assert.ok(sideLen <= 64 * 1024 * 1024 && sidePtr + sideLen <= ex.memory.buffer.byteLength, 'side bytes span within wasm memory');
    const sideBytes = sideLen > 0 ? new Uint8Array(ex.memory.buffer, sidePtr, sideLen).slice() : new Uint8Array(0);
    let rowsId = 0;
    let ust1Id = 0;
    if (publish) {
      assert.equal(ex.air_style_publish_segments(handle) >>> 0, 0, 'publish_segments');
      rowsId = ex.air_style_segment_id(handle, SEGMENT_KIND.STYLE_ROWS) >>> 0;
      ust1Id = ex.air_style_segment_id(handle, SEGMENT_KIND.STYLE_UST1) >>> 0;
      assert.ok(rowsId > 0 && ust1Id > 0);
    }
    return {
      handle,
      count,
      rows,
      records: Array.from({ length: count }, (_, i) => rows.slice(i * 128, (i + 1) * 128)),
      sideBytes,
      sideTables: sideBytes.length > 0 ? decodeSideTables(sideBytes) : null,
      rowsId,
      ust1Id,
      free() { ex.air_style_session_free(handle); },
    };
  } catch (err) {
    ex.air_style_session_free(handle);
    throw err;
  }
}

function boxesOf(result) {
  return [...result.nodes.values()].map((box) => [box.x, box.y, box.w, box.h]);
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

function expectHandoffError(fn, code) {
  assert.throws(fn, (err) => err && err.name === 'CoreHandoffError' && err.code === code, `expected CoreHandoffError(${code})`);
}

// ---------------------------------------------------------------------------
// ABI5 handoff registry + dist style producer
// ---------------------------------------------------------------------------

test('handoff binding enforces ABI5-only core profile, CAP_ARENA_HANDOFF and shared memory', () => {
  const core = loadCoreV5();
  assert.deepEqual(
    { STYLE_ROWS: SEGMENT_KIND.STYLE_ROWS, STYLE_UST1: SEGMENT_KIND.STYLE_UST1 },
    { STYLE_ROWS: 1, STYLE_UST1: 2 },
  );
  assert.equal(STYLE_HANDOFF_OUTPUT_NOT_RESOLVED, 22);
  assert.equal(STYLE_HANDOFF_ERROR_BASE, 31);
  assert.equal(CORE_HANDOFF_NAMESPACE_EXPORTS.style.length, 2);
  assert.equal(CORE_HANDOFF_NAMESPACE_EXPORTS.style[0], 'air_style_publish_segments');
  assert.equal(CORE_HANDOFF_NAMESPACE_EXPORTS.style[1], 'air_style_segment_id');
  assert.equal(CORE_HANDOFF_ABI_VERSION, 1);
  assert.equal(CORE_HANDOFF_CAPABILITY, 0x1000);
  assert.equal(CORE_HANDOFF_KNOWN_CAPABILITIES, 0x7ffffffe);
  assert.deepEqual([...CORE_HANDOFF_SUPPORTED_ABI_VERSIONS], [5]);
  assert.equal(CORE_WASM_RELATIVE_PATH, 'crates/audit-core/dist/audit_core.wasm');

  const hb = handoffBinding(core);
  assert.equal(hb.abiVersion, 5);
  assert.equal(hb.handoffAbiVersion, 1);

  for (const retiredAbi of [1, 2, 3, 4]) {
    const exportsObj = { ...core.exports, air_core_abi_version: () => retiredAbi };
    expectHandoffError(
      () => createCoreHandoffBinding({ exports: exportsObj, memory: core.memory, capabilities: core.capabilities }, { descScratch: (w) => 1 }),
      CORE_HANDOFF_ERROR.ABI_VERSION_UNSUPPORTED,
    );
  }
  for (const futureAbi of [0, 6]) {
    const exportsObj = { ...core.exports, air_core_abi_version: () => futureAbi };
    expectHandoffError(
      () => createCoreHandoffBinding({ exports: exportsObj, memory: core.memory }, { descScratch: (w) => 1 }),
      CORE_HANDOFF_ERROR.ABI_VERSION_UNSUPPORTED,
    );
  }

  const noHandoffCaps = (core.capabilities & ~CORE_HANDOFF_CAPABILITY) >>> 0;
  const noHandoffExports = { ...core.exports, air_core_capabilities: () => noHandoffCaps };
  expectHandoffError(
    () => createCoreHandoffBinding({ exports: noHandoffExports, memory: core.memory, capabilities: noHandoffCaps }, { descScratch: (w) => 1 }),
    CORE_HANDOFF_ERROR.CAPABILITY_MISSING,
  );

  const reservedExports = { ...core.exports, air_core_capabilities: () => 0x7fffffff };
  expectHandoffError(
    () => createCoreHandoffBinding({ exports: reservedExports, memory: core.memory, capabilities: 0x7fffffff }, { descScratch: (w) => 1 }),
    CORE_HANDOFF_ERROR.CAPABILITIES_INVALID,
  );

  for (const missing of CORE_HANDOFF_REQUIRED_EXPORTS) {
    const broken = { ...core.exports };
    delete broken[missing];
    expectHandoffError(
      () => createCoreHandoffBinding({ exports: broken, memory: core.memory }, { descScratch: (w) => 1 }),
      CORE_HANDOFF_ERROR.MISSING_EXPORT,
    );
  }
});

test('dist style producer publishes STYLE_ROWS/STYLE_UST1 segments with byte parity and fail-closed staleness', () => {
  const core = loadCoreV5();
  assert.ok((core.capabilities & CORE_NAMESPACE_CAPABILITY.style) !== 0);
  assert.ok((core.capabilities & CORE_NAMESPACE_CAPABILITY.arena) !== 0);
  for (const name of CORE_HANDOFF_NAMESPACE_EXPORTS.style) {
    assert.equal(typeof core.exports[name], 'function', `dist exports ${name}`);
  }

  const hb = handoffBinding(core);
  const scratch = scratchResolver(core);
  const scene = publishDistV5StyleSegments({ rules: CORPUS_RULES_BYTES, tree: CORPUS_TREE_BYTES });
  try {
    assert.ok(scene.count > 0, 'dist corpus resolved nodes');
    assert.ok(scene.sideBytes.length > 0, 'dist side bytes emitted');
    const rowsDesc = hb.desc(scene.rowsId, scratch);
    assert.equal(rowsDesc.kind, SEGMENT_KIND.STYLE_ROWS);
    assert.equal(rowsDesc.slotName, 'STYLE');
    assert.equal(rowsDesc.align, 4);
    assert.equal(rowsDesc.len, scene.count * 512);
    assert.equal(rowsDesc.ownerHandle, scene.handle);

    const ust1Desc = hb.desc(scene.ust1Id, scratch);
    assert.equal(ust1Desc.kind, SEGMENT_KIND.STYLE_UST1);
    assert.equal(ust1Desc.slotName, 'STYLE');
    assert.equal(ust1Desc.len, scene.sideBytes.length);
    assert.equal(ust1Desc.len % 4, 0);
    assert.ok(ust1Desc.ownerGeneration >= 1);

    assert.equal(hb.validate(scene.rowsId, SEGMENT_KIND.STYLE_ROWS, rowsDesc.len, 4), SEGMENT_ERROR.OK);
    assert.equal(hb.validate(scene.ust1Id, SEGMENT_KIND.STYLE_UST1, ust1Desc.len, 4), SEGMENT_ERROR.OK);
    assert.notEqual(hb.validate(scene.rowsId, SEGMENT_KIND.STYLE_UST1, rowsDesc.len, 4), SEGMENT_ERROR.OK);
    assert.notEqual(hb.validate(scene.rowsId, SEGMENT_KIND.STYLE_ROWS, rowsDesc.len - 4, 4), SEGMENT_ERROR.OK);

    assertBytesEqual(hb.bytes(scene.rowsId, scratch), scene.rows);
    assertBytesEqual(hb.bytes(scene.ust1Id, scratch), scene.sideBytes);
    const readBack = hb.readSegment(scene.rowsId, scratch);
    assert.equal(readBack.desc.kind, SEGMENT_KIND.STYLE_ROWS);
    assertBytesEqual(readBack.bytes, hb.bytes(scene.rowsId, scratch));
    assert.ok(hb.segmentCount() >= 2);
    assert.ok(hb.epoch() > 0);

    // Re-resolving in the same session clears the published segment ids; a new
    // publish allocates fresh live ids and stales the previous generation.
    const ex = core.exports;
    assert.equal(ex.air_style_resolve(scene.handle) >>> 0, 0);
    assert.equal(ex.air_style_segment_id(scene.handle, SEGMENT_KIND.STYLE_ROWS) >>> 0, 0);
    assert.ok([SEGMENT_ERROR.STALE_GENERATION, SEGMENT_ERROR.STALE_EPOCH].includes(hb.tryDesc(scene.rowsId, scratch).code));
    assert.equal(ex.air_style_publish_segments(scene.handle) >>> 0, 0);
    const republishedRowsId = ex.air_style_segment_id(scene.handle, SEGMENT_KIND.STYLE_ROWS) >>> 0;
    assert.ok(republishedRowsId > scene.rowsId);
    assert.equal(hb.validate(republishedRowsId, SEGMENT_KIND.STYLE_ROWS, rowsDesc.len, 4), SEGMENT_ERROR.OK);

    // Releasing a live segment stales it immediately; double release is INVALID_ID.
    const epochBefore = hb.epoch();
    assert.equal(hb.release(republishedRowsId), SEGMENT_ERROR.OK);
    assert.ok(hb.epoch() > epochBefore);
    assert.equal(hb.tryDesc(republishedRowsId, scratch).code, SEGMENT_ERROR.INVALID_ID);
    assert.equal(hb.release(republishedRowsId), SEGMENT_ERROR.INVALID_ID);
  } finally {
    scene.free();
  }
});

// ---------------------------------------------------------------------------
// Layout consumer chain on dist handoff segments
// ---------------------------------------------------------------------------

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

test('layout consumer on dist handoff segments matches staged boxes and publishes layout segments', () => {
  const core = loadCoreV5();
  const hb = handoffBinding(core);
  const scratch = scratchResolver(core);
  const ast = gridSceneAst();
  const treeBytes = encodeTree(ast, { viewport: VIEWPORT });
  const published = publishDistV5StyleSegments({ rules: EMPTY_RULES, tree: treeBytes });
  try {
    assert.equal(published.count, 3);
    assert.ok(Array.isArray(published.sideTables.gridTracks) && published.sideTables.gridTracks.length > 0, 'gridTracks side-table rows emitted');

    const engine = createRustLayout({ layoutCore: core });
    const handoffCaps = engine.getHandoffCapabilities();
    assert.equal(handoffCaps.coreProbes, true);
    assert.equal(handoffCaps.coreAbiVersion, 5);
    assert.equal(handoffCaps.capabilities, 0x7ffffffe);
    assert.equal(handoffCaps.available, true);
    assert.equal(handoffCaps.consumer, true);
    assert.equal(handoffCaps.producer, true);

    const viewport = { width: VIEWPORT.width, height: VIEWPORT.height };
    const staged = engine.layoutTree(makeLayoutDom(ast, published.records), {
      viewport,
      styleRecordV2SideTables: published.sideTables,
    });
    const stagedBoxes = boxesOf(staged);
    assert.deepEqual(stagedBoxes, [[0, 0, 300, 50], [0, 0, 145, 50], [155, 0, 145, 40]]);

    const handoffResult = engine.layoutTree(makeLayoutDom(ast, published.records), {
      viewport,
      handoff: {
        styleRowsSegmentId: published.rowsId,
        styleUst1SegmentId: published.ust1Id,
        publishSegments: true,
      },
    });
    assert.deepEqual(boxesOf(handoffResult), stagedBoxes);

    const ids = handoffResult.segmentIds;
    assert.ok(ids && typeof ids === 'object');
    const linksId = ids.byKind[SEGMENT_KIND.LAYOUT_TREE_LINKS] || ids.treeLinksId;
    const childrenId = ids.byKind[SEGMENT_KIND.LAYOUT_CHILDREN] || ids.childrenId;
    assert.ok(linksId > 0 && childrenId > 0);
    const linksDesc = hb.desc(linksId, scratch);
    assert.equal(linksDesc.kind, SEGMENT_KIND.LAYOUT_TREE_LINKS);
    assert.equal(linksDesc.slotName, 'LAYOUT');
    assert.ok(linksDesc.len > 0 && linksDesc.len % 4 === 0);
    const childrenDesc = hb.desc(childrenId, scratch);
    assert.equal(childrenDesc.kind, SEGMENT_KIND.LAYOUT_CHILDREN);
    assert.equal(childrenDesc.slotName, 'LAYOUT');
    assert.ok(childrenDesc.len > 0);

    // STYLE_ROWS without STYLE_UST1 keeps the staged JS UST1 stream (no silent drop).
    const mixed = engine.layoutTree(makeLayoutDom(ast, published.records), {
      viewport,
      styleRecordV2SideTables: published.sideTables,
      handoff: { styleRowsSegmentId: published.rowsId },
    });
    assert.deepEqual(boxesOf(mixed), stagedBoxes);

    // Stale/freed or invalid style segment ids fail closed with typed layout errors.
    published.free();
    published.freed = true;
    assert.throws(
      () => engine.layoutTree(makeLayoutDom(ast, published.records), {
        viewport,
        handoff: { styleRowsSegmentId: published.rowsId, styleUst1SegmentId: published.ust1Id },
      }),
      (err) => err && err.code === 'AIR_LAYOUT_HANDOFF_REJECTED',
    );
    assert.throws(
      () => engine.layoutTree(makeLayoutDom(ast, published.records), {
        viewport,
        handoff: { styleRowsSegmentId: 0xfffffff0 },
      }),
      (err) => err && err.code === 'AIR_LAYOUT_HANDOFF_REJECTED',
    );
    assert.throws(
      () => engine.layoutTree(makeLayoutDom(ast, published.records), {
        viewport,
        handoff: { styleRowsSegmentId: 0 },
      }),
      (err) => err && err.code === 'AIR_LAYOUT_HANDOFF_INVALID',
    );
  } finally {
    if (!published.freed) published.free();
  }
});

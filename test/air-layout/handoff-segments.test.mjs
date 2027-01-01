// M254/M606: layout kernel (air-layout/rust-layout.mjs) ABI v5 handoff producer
// and consumer seam against the committed dist core.
//
//   - abi-v5 core acceptance in the unified-core binding contract (layoutCore);
//   - publishSegments()/segmentId(): 9 layout output segment kinds with exact
//     descriptors (kinds 3,4,5,6,8,9,10,11,12; per-kind align), stale after a
//     new layout pass / dispose, fail-closed before a layout pass and on
//     retired ABI 1-4 or capability-less cores;
//   - layoutTree(..., { handoff }) consumes STYLE_ROWS / STYLE_UST1 handoff
//     segments published by the dist style namespace with box parity to the
//     staged JS path (including gridTracks side tables), and fails closed
//     atomically on invalid / kind-mismatched / len-mismatched / stale
//     segments.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  RustLayoutError,
  createRustLayout,
} from '../../src/air-layout/rust-layout.mjs';
import { el, getStyleRecord } from './helpers.mjs';
import {
  SEGMENT_ERROR,
  SEGMENT_KIND,
  createCoreHandoffBinding,
} from '../../src/air-kernel-core/handoff-segments.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { decodeSideTables } from '../../src/air-contracts/style-side-tables-kernel-codec.mjs';
import { encodeTreeV2 as encodeTree } from '../../src/air-style/kernel-tree-encode.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';

const CORE_V5_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const LAYOUT_WASM_URL = CORE_V5_WASM_URL;

const EMPTY_RULES = encodePrecompiledRules({ version: 1, rules: [] });
const VIEWPORT = { width: 800, height: 600 };

function readBytes(url) {
  const buf = readFileSync(url);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
}

function loadV5Core() {
  const core = loadCoreWasm({ wasmBytes: readBytes(CORE_V5_WASM_URL), abi: 5 });
  assert.equal(core.exports.air_core_abi_version(), 5);
  assert.equal(core.capabilities, 0x7ffffffe);
  return core;
}

function handoffBinding(core) {
  return createCoreHandoffBinding(core, {
    descScratch: (words) => core.exports.air_layout_input_ensure_capacity(words),
  });
}

function expectLayoutError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof RustLayoutError, `expected RustLayoutError(${code}), got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

function boxesOf(result) {
  return [...result.nodes.values()].map((box) => [box.x, box.y, box.w, box.h]);
}

function sceneAst() {
  return {
    tagName: 'DIV',
    style: { width: '300px' },
    childNodes: [
      { tagName: 'DIV', style: { height: '50px' }, childNodes: [] },
      { tagName: 'DIV', style: { height: '40px' }, childNodes: [] },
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

// Publish the style kernel STYLE_ROWS / STYLE_UST1 handoff segments straight
// from the committed ABI 5 core's `air_style_*` namespace.
function publishStyleSegments(core, ast) {
  const api = core.exports;
  const treeBytes = encodeTree(ast, { viewport: VIEWPORT });
  const handle = api.air_style_session_new();
  const stage = (bytes) => {
    const ptr = api.air_style_input_ensure(bytes.length);
    assert.notEqual(ptr, 0);
    new Uint8Array(api.memory.buffer, ptr, bytes.length).set(bytes);
    return ptr;
  };
  const rulesStatus = api.air_style_register_rules(handle, stage(EMPTY_RULES), EMPTY_RULES.length);
  const treeStatus = api.air_style_set_tree(handle, stage(treeBytes), treeBytes.length);
  const resolveStatus = rulesStatus === 0 && treeStatus === 0 ? api.air_style_resolve(handle) : -1;
  const publishStatus = resolveStatus === 0 ? api.air_style_publish_segments(handle) : -1;
  assert.equal(rulesStatus, 0, 'style register_rules status');
  assert.equal(treeStatus, 0, 'style set_tree status');
  assert.equal(resolveStatus, 0, 'style resolve status');
  assert.equal(publishStatus, 0, 'style publish_segments status');
  const rowsId = api.air_style_segment_id(handle, SEGMENT_KIND.STYLE_ROWS) >>> 0;
  const ust1Id = api.air_style_segment_id(handle, SEGMENT_KIND.STYLE_UST1) >>> 0;
  assert.ok(rowsId > 0 && ust1Id > 0, 'style segment ids live');
  const nodeCount = api.air_style_node_count(handle) >>> 0;
  const stylesPtr = api.air_style_styles_ptr(handle) >>> 0;
  const flat = new Uint32Array(api.memory.buffer, stylesPtr, nodeCount * 128);
  const records = [];
  for (let i = 0; i < nodeCount; i += 1) records.push(flat.slice(i * 128, (i + 1) * 128));
  const sidePtr = api.air_style_side_bytes_ptr(handle) >>> 0;
  const sideLen = api.air_style_side_bytes_len(handle) >>> 0;
  const sideBytes = sideLen > 0 ? new Uint8Array(api.memory.buffer, sidePtr, sideLen).slice() : new Uint8Array(0);
  return {
    rowsId,
    ust1Id,
    nodeCount,
    records,
    sideTables: decodeSideTables(sideBytes),
    dispose: () => api.air_style_session_free(handle),
  };
}

test('M254/M606 layout: abi-v5 core accepted; publishSegments emits 9 kinds with descriptors and lifecycle', () => {
  const core = loadV5Core();
  const hb = handoffBinding(core);
  const engine = createRustLayout({ layoutCore: core });
  const caps = engine.getCapabilities();
  assert.equal(caps.wasm.available, true);
  assert.deepEqual({ ...engine.getHandoffCapabilities() }, {
    coreProbes: true,
    coreAbiVersion: 5,
    capabilities: 0x7ffffffe,
    feature: true,
    producer: true,
    consumer: true,
    available: true,
  });

  // Before any layout pass: no output to publish, no live ids.
  expectLayoutError(() => engine.publishSegments(), 'AIR_LAYOUT_SESSION_NOT_READY');
  assert.equal(engine.segmentId('LAYOUT_ROWS'), 0);
  assert.equal(engine.segmentId(SEGMENT_KIND.LAYOUT_TREE_LINKS), 0);
  expectLayoutError(() => engine.segmentId('NOT_A_KIND'), 'AIR_LAYOUT_HANDOFF_INVALID');
  expectLayoutError(() => engine.segmentId(99), 'AIR_LAYOUT_HANDOFF_INVALID');

  const root = el({ width: 300 }, [el({ height: 50 }), el({ height: 40 })]);
  assert.equal(root.record.length, 128, 'el() builds a 128-word StyleRecord v2 row');
  const result = engine.layoutTree(root, { getStyleRecord, viewport: VIEWPORT });
  assert.equal(result.nodes.size, 3);
  assert.deepEqual(
    [...result.nodes.values()].map((box) => [box.x, box.y, box.w, box.h]),
    [[0, 0, 300, 90], [0, 0, 300, 50], [0, 50, 300, 40]],
    'layout consumes the v2 rows for width and stacked heights',
  );
  const ids = engine.publishSegments();
  assert.ok(Object.isFrozen(ids));
  assert.ok(Object.isFrozen(ids.byKind));
  const expectedKinds = {
    rowsId: SEGMENT_KIND.LAYOUT_ROWS,
    linesId: SEGMENT_KIND.LAYOUT_LINES,
    glyphsId: SEGMENT_KIND.LAYOUT_GLYPHS,
    textOutId: SEGMENT_KIND.LAYOUT_TEXT_OUT,
    stickyId: SEGMENT_KIND.LAYOUT_STICKY,
    pseudoId: SEGMENT_KIND.LAYOUT_PSEUDO,
    clipWordsId: SEGMENT_KIND.LAYOUT_CLIP_WORDS,
    treeLinksId: SEGMENT_KIND.LAYOUT_TREE_LINKS,
    childrenId: SEGMENT_KIND.LAYOUT_CHILDREN,
  };
  for (const [key, kind] of Object.entries(expectedKinds)) {
    assert.ok(ids[key] > 0, `${key} live`);
    assert.equal(ids.byKind[kind], ids[key], `${key} byKind`);
    const desc = hb.desc(ids[key]);
    assert.equal(desc.kind, kind, `${key} kind`);
    assert.equal(desc.kindName, SEGMENT_KIND_INFO_NAME[kind], `${key} kindName`);
    assert.equal(desc.slotName, 'LAYOUT');
    assert.equal(desc.align, SEGMENT_KIND_INFO_ALIGN[kind], `${key} align`);
    assert.equal(engine.segmentId(kind), ids[key], `${key} segmentId(kind)`);
  }
  assert.equal(engine.segmentId('LAYOUT_ROWS'), ids.rowsId);
  assert.equal(engine.segmentId('TREE_LINKS'), ids.treeLinksId);
  assert.equal(engine.segmentId('CHILDREN'), ids.childrenId);
  const rowsDesc = hb.desc(ids.rowsId);
  assert.equal(rowsDesc.len, 3 * 136);
  const linksDesc = hb.desc(ids.treeLinksId);
  assert.equal(linksDesc.len, 3 * 48);
  const childrenDesc = hb.desc(ids.childrenId);
  assert.equal(childrenDesc.len, 2 * 4);
  assert.equal(hb.validate(ids.treeLinksId, SEGMENT_KIND.LAYOUT_TREE_LINKS, 3 * 48, 4), SEGMENT_ERROR.OK);

  const linkWords = new Uint32Array(hb.bytes(ids.treeLinksId).buffer);
  assert.equal(linkWords.length, 3 * 12);
  assert.equal(linkWords[0], 0xffffffff, 'root parent = -1');
  assert.equal(linkWords[1], 0, 'root child start');
  assert.equal(linkWords[2], 2, 'root child count');
  const childWords = new Uint32Array(hb.bytes(ids.childrenId).buffer);
  assert.deepEqual(Array.from(childWords), [1, 2]);
  assert.equal(new Uint32Array(hb.bytes(ids.textOutId).buffer).length, 0);

  // A new layout pass stales the published ids; re-publishing allocates fresh ids.
  engine.layoutTree(root, { getStyleRecord, viewport: VIEWPORT });
  for (const key of ['rowsId', 'treeLinksId', 'childrenId']) {
    assert.ok([SEGMENT_ERROR.INVALID_ID, SEGMENT_ERROR.STALE_GENERATION, SEGMENT_ERROR.STALE_EPOCH]
      .includes(hb.tryDesc(ids[key]).code), `${key} stale after relayout`);
  }
  assert.equal(engine.segmentId('LAYOUT_ROWS'), 0);
  const second = engine.publishSegments();
  assert.ok(second.rowsId > ids.rowsId);
  assert.ok(second.treeLinksId > ids.treeLinksId);

  // dispose frees the session: ids stale and segmentId reports 0.
  engine.dispose();
  assert.equal(engine.segmentId('LAYOUT_ROWS'), 0);
  for (const key of ['rowsId', 'treeLinksId']) {
    assert.ok([SEGMENT_ERROR.INVALID_ID, SEGMENT_ERROR.STALE_GENERATION, SEGMENT_ERROR.STALE_EPOCH]
      .includes(hb.tryDesc(second[key]).code), `${key} stale after dispose`);
  }
});

const SEGMENT_KIND_INFO_NAME = Object.freeze({
  3: 'LAYOUT_ROWS',
  4: 'LAYOUT_LINES',
  5: 'LAYOUT_GLYPHS',
  6: 'LAYOUT_TEXT_OUT',
  8: 'LAYOUT_STICKY',
  9: 'LAYOUT_PSEUDO',
  10: 'LAYOUT_CLIP_WORDS',
  11: 'LAYOUT_TREE_LINKS',
  12: 'LAYOUT_CHILDREN',
});
const SEGMENT_KIND_INFO_ALIGN = Object.freeze({
  3: 8, 4: 4, 5: 8, 6: 1, 8: 4, 9: 4, 10: 4, 11: 4, 12: 4,
});

test('M254/M606 layout: STYLE_ROWS + STYLE_UST1 handoff segments match the staged path (plain and gridTracks)', () => {
  const core = loadV5Core();
  const engine = createRustLayout({ layoutCore: core });

  // Plain inline styles.
  {
    const ast = sceneAst();
    const style = publishStyleSegments(core, ast);
    const domRoot = makeLayoutDom(ast, style.records);
    const stagedLayout = engine.layoutTree(domRoot, { viewport: VIEWPORT });
    const stagedBoxes = boxesOf(stagedLayout);
    assert.deepEqual(stagedBoxes, [[0, 0, 300, 90], [0, 0, 300, 50], [0, 50, 300, 40]]);
    const handoff = engine.layoutTree(domRoot, {
      viewport: VIEWPORT,
      handoff: {
        styleRowsSegmentId: style.rowsId,
        styleUst1SegmentId: style.ust1Id,
        publishSegments: true,
      },
    });
    assert.deepEqual(boxesOf(handoff), stagedBoxes);
    assert.ok(handoff.segmentIds && handoff.segmentIds.rowsId > 0 && handoff.segmentIds.treeLinksId > 0);
    // Second handoff pass over the same style segments (delta path disabled) is stable.
    const again = engine.layoutTree(domRoot, {
      viewport: VIEWPORT,
      handoff: { styleRowsSegmentId: style.rowsId, styleUst1SegmentId: style.ust1Id },
    });
    assert.deepEqual(boxesOf(again), stagedBoxes);
    // STYLE_ROWS segment only: the staged JS UST1 stream still feeds side tables.
    const rowsOnly = engine.layoutTree(domRoot, {
      viewport: VIEWPORT,
      styleRecordV2SideTables: style.sideTables,
      handoff: { styleRowsSegmentId: style.rowsId },
    });
    assert.deepEqual(boxesOf(rowsOnly), stagedBoxes);
    style.dispose();
  }

  // Grid tracks live in STYLE_UST1: staged path uses the decoded JS side tables,
  // the handoff path consumes the non-canonical UST1 segment.
  {
    const ast = gridSceneAst();
    const style = publishStyleSegments(core, ast);
    assert.ok(style.nodeCount === 3, 'style publish node count');
    assert.ok(style.sideTables.gridTracks.length > 0, 'gridTracks side-table rows emitted');
    const domRoot = makeLayoutDom(ast, style.records);
    const stagedLayout = engine.layoutTree(domRoot, {
      viewport: VIEWPORT,
      styleRecordV2SideTables: style.sideTables,
    });
    const stagedBoxes = boxesOf(stagedLayout);
    assert.deepEqual(stagedBoxes, [[0, 0, 300, 50], [0, 0, 145, 50], [155, 0, 145, 40]]);
    const handoff = engine.layoutTree(domRoot, {
      viewport: VIEWPORT,
      handoff: { styleRowsSegmentId: style.rowsId, styleUst1SegmentId: style.ust1Id },
    });
    assert.deepEqual(boxesOf(handoff), stagedBoxes);
    style.dispose();
  }
});

test('M254/M606 layout: handoff fails closed on retired ABI 1-4 cores, standalone cores, bad options and bad/stale/mismatched segments', () => {
  const core = loadV5Core();
  // The unified-core contract is validated lazily on first use; force it.
  const expectCoreBindingError = (options, code, check) => {
    expectLayoutError(() => {
      const engine = createRustLayout(options);
      try {
        engine.getHandoffCapabilities();
      } finally {
        engine.dispose();
      }
    }, code, check);
  };
  // Retired ABI 1-4 core mocks: non-ABI5 cores fail closed.
  for (const legacyAbi of [1, 2, 3, 4]) {
    expectCoreBindingError(
      {
        layoutCore: { exports: { ...core.exports, air_core_abi_version: () => legacyAbi } },
        memory: core.memory,
      },
      'AIR_LAYOUT_CORE_ABI_VERSION',
      (err) => err.details.actual === legacyAbi,
    );
  }
  // Unknown ABI 6 is also rejected.
  expectCoreBindingError(
    {
      layoutCore: { exports: { ...core.exports, air_core_abi_version: () => 6 } },
      memory: core.memory,
    },
    'AIR_LAYOUT_CORE_ABI_VERSION',
  );
  // Bad capability masks fail closed.
  expectCoreBindingError(
    {
      layoutCore: { exports: { ...core.exports, air_core_capabilities: () => 0x7fffffff } },
      memory: core.memory,
    },
    'AIR_LAYOUT_CAPABILITY_INVALID',
  );
  expectCoreBindingError(
    {
      layoutCore: { exports: { ...core.exports, air_core_capabilities: () => 0x7ffffffe & ~2 } },
      memory: core.memory,
    },
    'AIR_LAYOUT_CAPABILITY_MISSING',
  );
  const root = el({ width: 300 }, [el({ height: 50 })]);

  // A layout binding without the unified-core probes (standalone-style exports
  // table): handoff unavailable.
  const standaloneSource = new WebAssembly.Instance(
    new WebAssembly.Module(readBytes(LAYOUT_WASM_URL)),
    {},
  ).exports;
  const standaloneExports = {};
  for (const key of Object.keys(standaloneSource)) {
    if (key === 'air_core_abi_version' || key === 'air_core_capabilities') continue;
    standaloneExports[key] = standaloneSource[key];
  }
  const standalone = createRustLayout({ layoutExports: standaloneExports });
  assert.equal(standalone.getHandoffCapabilities().available, false);
  expectLayoutError(
    () => standalone.layoutTree(root, { getStyleRecord, viewport: VIEWPORT, handoff: { styleRowsSegmentId: 1 } }),
    'AIR_LAYOUT_HANDOFF_UNAVAILABLE',
  );
  standalone.dispose();

  // Core ABI 5 without CAP_ARENA_HANDOFF loads but exposes no handoff.
  const engine = createRustLayout({
    layoutCore: { exports: { ...core.exports, air_core_capabilities: () => 0x7fffeffe }, memory: core.memory },
  });
  assert.equal(engine.getHandoffCapabilities().coreAbiVersion, 5);
  assert.equal(engine.getHandoffCapabilities().capabilities, 0x7fffeffe);
  assert.equal(engine.getHandoffCapabilities().available, false);
  expectLayoutError(() => engine.publishSegments(), 'AIR_LAYOUT_HANDOFF_UNAVAILABLE');
  expectLayoutError(
    () => engine.layoutTree(root, { getStyleRecord, viewport: VIEWPORT, handoff: { styleRowsSegmentId: 1 } }),
    'AIR_LAYOUT_HANDOFF_UNAVAILABLE',
  );
  engine.dispose();

  // Invalid handoff option shapes.
  const engine5 = createRustLayout({ layoutCore: core });
  for (const bad of [5, 'x', [], {}, { styleRowsSegmentId: 0 }, { styleRowsSegmentId: -1 }, { styleRowsSegmentId: 1.5 }]) {
    expectLayoutError(
      () => engine5.layoutTree(root, { getStyleRecord, viewport: VIEWPORT, handoff: bad }),
      'AIR_LAYOUT_HANDOFF_INVALID',
    );
  }
  expectLayoutError(
    () => engine5.layoutTree(root, { getStyleRecord, viewport: VIEWPORT, handoff: { styleRowsSegmentId: 1, publishSegments: true, styleUst1SegmentId: 0 } }),
    'AIR_LAYOUT_HANDOFF_INVALID',
  );

  // Build a 3-node baseline scene + live style segments, then reject bad ids.
  const ast = sceneAst();
  const domRoot = makeLayoutDom(ast, publishStyleSegments(core, ast).records);
  const baseline = engine5.layoutTree(domRoot, { viewport: VIEWPORT });
  const baselineBoxes = boxesOf(baseline);
  const handle = publishStyleSegments(core, ast);

  // Unknown id -> 44 + INVALID_ID (45).
  expectLayoutError(
    () => engine5.layoutTree(domRoot, { viewport: VIEWPORT, handoff: { styleRowsSegmentId: 9999 } }),
    'AIR_LAYOUT_HANDOFF_REJECTED',
    (err) => err.status === 45 && err.details.segmentError === SEGMENT_ERROR.INVALID_ID && err.details.segmentErrorName === 'INVALID_ID',
  );
  // Kind mismatch: pass a live STYLE_UST1 (kind 2) segment as STYLE_ROWS.
  expectLayoutError(
    () => engine5.layoutTree(domRoot, { viewport: VIEWPORT, handoff: { styleRowsSegmentId: handle.ust1Id } }),
    'AIR_LAYOUT_HANDOFF_REJECTED',
    (err) => err.status === 46 && err.details.segmentError === SEGMENT_ERROR.KIND_MISMATCH && err.details.segmentErrorName === 'KIND_MISMATCH',
  );
  // Kind mismatch for STYLE_UST1: pass STYLE_ROWS as the UST1 segment.
  expectLayoutError(
    () => engine5.layoutTree(domRoot, {
      viewport: VIEWPORT,
      handoff: { styleRowsSegmentId: handle.rowsId, styleUst1SegmentId: handle.rowsId },
    }),
    'AIR_LAYOUT_HANDOFF_REJECTED',
    (err) => err.status === 46 && err.details.segmentErrorName === 'KIND_MISMATCH',
  );
  // Len mismatch: STYLE_ROWS from a 2-node tree vs a 3-node layout tree.
  const smallAst = {
    tagName: 'DIV',
    style: { width: '300px' },
    childNodes: [{ tagName: 'DIV', style: { height: '50px' }, childNodes: [] }],
  };
  const smallHandle = publishStyleSegments(core, smallAst);
  assert.equal(smallHandle.nodeCount, 2);
  expectLayoutError(
    () => engine5.layoutTree(domRoot, { viewport: VIEWPORT, handoff: { styleRowsSegmentId: smallHandle.rowsId } }),
    'AIR_LAYOUT_HANDOFF_REJECTED',
    (err) => err.status === 47 && err.details.segmentError === SEGMENT_ERROR.LEN_MISMATCH && err.details.segmentErrorName === 'LEN_MISMATCH',
  );
  smallHandle.dispose();

  // Stale segments: dispose the style session, then consume.
  const staleHandle = publishStyleSegments(core, ast);
  const staleRowsId = staleHandle.rowsId;
  staleHandle.dispose();
  expectLayoutError(
    () => engine5.layoutTree(domRoot, { viewport: VIEWPORT, handoff: { styleRowsSegmentId: staleRowsId } }),
    'AIR_LAYOUT_HANDOFF_REJECTED',
    (err) => [49, 50].includes(err.status)
      && ['STALE_GENERATION', 'STALE_EPOCH'].includes(err.details.segmentErrorName),
  );

  // Atomicity: failed handoff calls left the session usable and output identical.
  const afterFailures = engine5.layoutTree(domRoot, { viewport: VIEWPORT });
  assert.deepEqual(boxesOf(afterFailures), baselineBoxes);
  const recovered = engine5.layoutTree(domRoot, {
    viewport: VIEWPORT,
    handoff: { styleRowsSegmentId: handle.rowsId, styleUst1SegmentId: handle.ust1Id },
  });
  assert.deepEqual(boxesOf(recovered), baselineBoxes);
  assert.equal(handle.nodeCount, 3);
  handle.dispose();
  engine5.dispose();
});

test('M376/M606 layout handoff: an injected ABI 5 core mock (caps 0x7ffffffe) exposes the same handoff surface as committed dist', () => {
  const core = loadV5Core();
  const exportsObj = Object.create(core.exports);
  Object.defineProperty(exportsObj, 'air_core_abi_version', { value: () => 5 });
  Object.defineProperty(exportsObj, 'air_core_capabilities', { value: () => 0x7ffffffe });
  const mockCore = { exports: exportsObj, memory: core.memory, capabilities: 0x7ffffffe };
  const engine = createRustLayout({ layoutCore: mockCore });
  const caps = engine.getCapabilities();
  assert.equal(caps.wasm.available, true);
  assert.deepEqual({ ...engine.getHandoffCapabilities() }, {
    coreProbes: true,
    coreAbiVersion: 5,
    capabilities: 0x7ffffffe,
    feature: true,
    producer: true,
    consumer: true,
    available: true,
  });
  engine.dispose();
});

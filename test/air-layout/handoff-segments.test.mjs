// M254: layout kernel (air-layout/rust-layout.mjs) ABI v3 handoff producer and
// consumer seam against the committed dist-v3 core.
//
//   - abi-v3 core acceptance in the unified-core binding contract (layoutCore);
//   - publishSegments()/segmentId(): 9 layout output segment kinds with exact
//     descriptors (kinds 3,4,5,6,8,9,10,11,12; per-kind align), stale after a
//     new layout pass / dispose, fail-closed before a layout pass and on v1/v2
//     or capability-less cores;
//   - layoutTree(..., { handoff }) consumes STYLE_ROWS / STYLE_UST1 handoff
//     segments from the style kernel with box parity to the staged JS path
//     (including gridTracks side tables), and fails closed atomically on
//     invalid / kind-mismatched / len-mismatched / stale segments.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  RustLayoutError,
  createRustLayout,
} from '../../src/air-layout/rust-layout.mjs';
import { el, getStyleRecord } from './helpers.mjs';
import {
  STYLE_KERNEL_HANDOFF_SEGMENT_KIND,
  createStyleKernelBridge,
  encodeTree,
} from '../../src/air-kernel-bridge/style-kernel-bridge.mjs';
import {
  SEGMENT_ERROR,
  SEGMENT_KIND,
  createCoreHandoffBinding,
} from '../../src/air-kernel-core/handoff-segments.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';

const V3_WASM_URL = new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url);
const V2_WASM_URL = new URL('../../crates/audit-core/dist-v2/audit_core.wasm', import.meta.url);
const LAYOUT_WASM_URL = new URL('../../crates/audit-layout-kernel/dist/audit_layout_kernel.wasm', import.meta.url);

const EMPTY_RULES = encodePrecompiledRules({ version: 1, rules: [] });
const VIEWPORT = { width: 800, height: 600 };

function readBytes(url) {
  const buf = readFileSync(url);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice();
}

function loadV3Core() {
  const core = loadCoreWasm({ wasmBytes: readBytes(V3_WASM_URL), abi: 3 });
  assert.equal(core.exports.air_core_abi_version(), 3);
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

function prepareStyleScene(core, ast) {
  const styleBridge = createStyleKernelBridge({ core });
  const treeBytes = encodeTree(ast, { viewport: VIEWPORT });
  const staged = styleBridge.resolve({ rules: EMPTY_RULES, tree: treeBytes, allowNodeErrors: true });
  assert.equal(staged.ok, true);
  const handle = styleBridge.resolveToSegments({ rules: EMPTY_RULES, tree: treeBytes, allowNodeErrors: true });
  return { styleBridge, treeBytes, staged, handle, domRoot: makeLayoutDom(ast, staged.records) };
}

test('M254 layout: abi-v3 core accepted; publishSegments emits 9 kinds with descriptors and lifecycle', () => {
  const core = loadV3Core();
  const hb = handoffBinding(core);
  const engine = createRustLayout({ layoutCore: core });
  const caps = engine.getCapabilities();
  assert.equal(caps.wasm.available, true);
  assert.deepEqual({ ...engine.getHandoffCapabilities() }, {
    coreProbes: true,
    coreAbiVersion: 3,
    capabilities: 0x1ffe,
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
  const result = engine.layoutTree(root, { getStyleRecord, viewport: VIEWPORT });
  assert.equal(result.nodes.size, 3);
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

test('M254 layout: STYLE_ROWS + STYLE_UST1 handoff segments match the staged path (plain and gridTracks)', () => {
  const core = loadV3Core();
  const engine = createRustLayout({ layoutCore: core });

  // Plain inline styles.
  {
    const { staged, handle, domRoot } = prepareStyleScene(core, sceneAst());
    const stagedLayout = engine.layoutTree(domRoot, { viewport: VIEWPORT });
    const stagedBoxes = boxesOf(stagedLayout);
    assert.deepEqual(stagedBoxes, [[0, 0, 300, 90], [0, 0, 300, 50], [0, 50, 300, 40]]);
    const handoff = engine.layoutTree(domRoot, {
      viewport: VIEWPORT,
      handoff: {
        styleRowsSegmentId: handle.rowsId,
        styleUst1SegmentId: handle.ust1Id,
        publishSegments: true,
      },
    });
    assert.deepEqual(boxesOf(handoff), stagedBoxes);
    assert.ok(handoff.segmentIds && handoff.segmentIds.rowsId > 0 && handoff.segmentIds.treeLinksId > 0);
    // Second handoff pass over the same style segments (delta path disabled) is stable.
    const again = engine.layoutTree(domRoot, {
      viewport: VIEWPORT,
      handoff: { styleRowsSegmentId: handle.rowsId, styleUst1SegmentId: handle.ust1Id },
    });
    assert.deepEqual(boxesOf(again), stagedBoxes);
    // STYLE_ROWS segment only: the staged JS UST1 stream still feeds side tables.
    const rowsOnly = engine.layoutTree(domRoot, {
      viewport: VIEWPORT,
      styleRecordV2SideTables: staged.sideTables,
      handoff: { styleRowsSegmentId: handle.rowsId },
    });
    assert.deepEqual(boxesOf(rowsOnly), stagedBoxes);
    handle.dispose();
  }

  // Grid tracks live in STYLE_UST1: staged path uses the decoded JS side tables,
  // the handoff path consumes the non-canonical UST1 segment.
  {
    const { staged, handle, domRoot } = prepareStyleScene(core, gridSceneAst());
    assert.ok(staged.sideRowCounts[7] > 0, 'gridTracks side-table rows emitted');
    const stagedLayout = engine.layoutTree(domRoot, {
      viewport: VIEWPORT,
      styleRecordV2SideTables: staged.sideTables,
    });
    const stagedBoxes = boxesOf(stagedLayout);
    assert.deepEqual(stagedBoxes, [[0, 0, 300, 50], [0, 0, 145, 50], [155, 0, 145, 40]]);
    const handoff = engine.layoutTree(domRoot, {
      viewport: VIEWPORT,
      handoff: { styleRowsSegmentId: handle.rowsId, styleUst1SegmentId: handle.ust1Id },
    });
    assert.deepEqual(boxesOf(handoff), stagedBoxes);
    handle.dispose();
  }
});

test('M254 layout: handoff fails closed on v1/v2/standalone cores, bad options and bad/stale/mismatched segments', () => {
  // v2 core: staged layout still works, handoff surface fails closed.
  const v2Core = loadCoreWasm({ wasmBytes: readBytes(V2_WASM_URL), abi: 2 });
  const engineV2 = createRustLayout({ layoutCore: v2Core });
  assert.equal(engineV2.getCapabilities().wasm.available, true);
  assert.equal(engineV2.getHandoffCapabilities().available, false);
  assert.equal(engineV2.getHandoffCapabilities().coreAbiVersion, 2);
  expectLayoutError(() => engineV2.publishSegments(), 'AIR_LAYOUT_HANDOFF_UNAVAILABLE');
  expectLayoutError(() => engineV2.segmentId('LAYOUT_ROWS'), 'AIR_LAYOUT_HANDOFF_UNAVAILABLE');
  const root = el({ width: 300 }, [el({ height: 50 })]);
  const v2Staged = engineV2.layoutTree(root, { getStyleRecord, viewport: VIEWPORT });
  assert.equal(v2Staged.nodes.size, 2);
  expectLayoutError(
    () => engineV2.layoutTree(root, { getStyleRecord, viewport: VIEWPORT, handoff: { styleRowsSegmentId: 1 } }),
    'AIR_LAYOUT_HANDOFF_UNAVAILABLE',
  );
  engineV2.dispose();

  // Standalone layout kernel wasm (no core probes): handoff unavailable.
  const standaloneExports = new WebAssembly.Instance(
    new WebAssembly.Module(readBytes(LAYOUT_WASM_URL)),
    {},
  ).exports;
  const standalone = createRustLayout({ layoutExports: standaloneExports });
  assert.equal(standalone.getHandoffCapabilities().available, false);
  expectLayoutError(
    () => standalone.layoutTree(root, { getStyleRecord, viewport: VIEWPORT, handoff: { styleRowsSegmentId: 1 } }),
    'AIR_LAYOUT_HANDOFF_UNAVAILABLE',
  );
  standalone.dispose();

  // Core ABI 3 without CAP_ARENA_HANDOFF loads but exposes no handoff.
  const core = loadV3Core();
  const engine = createRustLayout({
    layoutCore: { exports: { ...core.exports, air_core_capabilities: () => 0xffe }, memory: core.memory },
  });
  assert.equal(engine.getHandoffCapabilities().coreAbiVersion, 3);
  assert.equal(engine.getHandoffCapabilities().available, false);
  expectLayoutError(() => engine.publishSegments(), 'AIR_LAYOUT_HANDOFF_UNAVAILABLE');
  expectLayoutError(
    () => engine.layoutTree(root, { getStyleRecord, viewport: VIEWPORT, handoff: { styleRowsSegmentId: 1 } }),
    'AIR_LAYOUT_HANDOFF_UNAVAILABLE',
  );
  engine.dispose();

  // Invalid handoff option shapes.
  const engine3 = createRustLayout({ layoutCore: core });
  for (const bad of [5, 'x', [], {}, { styleRowsSegmentId: 0 }, { styleRowsSegmentId: -1 }, { styleRowsSegmentId: 1.5 }]) {
    expectLayoutError(
      () => engine3.layoutTree(root, { getStyleRecord, viewport: VIEWPORT, handoff: bad }),
      'AIR_LAYOUT_HANDOFF_INVALID',
    );
  }
  expectLayoutError(
    () => engine3.layoutTree(root, { getStyleRecord, viewport: VIEWPORT, handoff: { styleRowsSegmentId: 1, publishSegments: true, styleUst1SegmentId: 0 } }),
    'AIR_LAYOUT_HANDOFF_INVALID',
  );

  // Build a 3-node baseline scene + live style segments, then reject bad ids.
  const ast = sceneAst();
  const { staged, handle, domRoot } = prepareStyleScene(core, ast);
  const baseline = engine3.layoutTree(domRoot, { viewport: VIEWPORT });
  const baselineBoxes = boxesOf(baseline);

  // Unknown id -> 44 + INVALID_ID (45).
  expectLayoutError(
    () => engine3.layoutTree(domRoot, { viewport: VIEWPORT, handoff: { styleRowsSegmentId: 9999 } }),
    'AIR_LAYOUT_HANDOFF_REJECTED',
    (err) => err.status === 45 && err.details.segmentError === SEGMENT_ERROR.INVALID_ID && err.details.segmentErrorName === 'INVALID_ID',
  );
  // Kind mismatch: pass a live STYLE_UST1 (kind 2) segment as STYLE_ROWS.
  expectLayoutError(
    () => engine3.layoutTree(domRoot, { viewport: VIEWPORT, handoff: { styleRowsSegmentId: handle.ust1Id } }),
    'AIR_LAYOUT_HANDOFF_REJECTED',
    (err) => err.status === 46 && err.details.segmentError === SEGMENT_ERROR.KIND_MISMATCH && err.details.segmentErrorName === 'KIND_MISMATCH',
  );
  // Kind mismatch for STYLE_UST1: pass STYLE_ROWS as the UST1 segment.
  expectLayoutError(
    () => engine3.layoutTree(domRoot, {
      viewport: VIEWPORT,
      handoff: { styleRowsSegmentId: handle.rowsId, styleUst1SegmentId: handle.rowsId },
    }),
    'AIR_LAYOUT_HANDOFF_REJECTED',
    (err) => err.status === 46 && err.details.segmentErrorName === 'KIND_MISMATCH',
  );
  // Len mismatch: STYLE_ROWS from a 2-node tree vs a 3-node layout tree.
  const smallTreeBytes = encodeTree({
    tagName: 'DIV',
    style: { width: '300px' },
    childNodes: [{ tagName: 'DIV', style: { height: '50px' }, childNodes: [] }],
  }, { viewport: VIEWPORT });
  const styleBridge = createStyleKernelBridge({ core });
  const smallHandle = styleBridge.resolveToSegments({ rules: EMPTY_RULES, tree: smallTreeBytes, allowNodeErrors: true });
  assert.equal(smallHandle.nodeCount, 2);
  expectLayoutError(
    () => engine3.layoutTree(domRoot, { viewport: VIEWPORT, handoff: { styleRowsSegmentId: smallHandle.rowsId } }),
    'AIR_LAYOUT_HANDOFF_REJECTED',
    (err) => err.status === 47 && err.details.segmentError === SEGMENT_ERROR.LEN_MISMATCH && err.details.segmentErrorName === 'LEN_MISMATCH',
  );
  smallHandle.dispose();

  // Stale segments: dispose the style session, then consume.
  const staleHandle = styleBridge.resolveToSegments({ rules: EMPTY_RULES, tree: encodeTree(ast, { viewport: VIEWPORT }), allowNodeErrors: true });
  const staleRowsId = staleHandle.rowsId;
  staleHandle.dispose();
  expectLayoutError(
    () => engine3.layoutTree(domRoot, { viewport: VIEWPORT, handoff: { styleRowsSegmentId: staleRowsId } }),
    'AIR_LAYOUT_HANDOFF_REJECTED',
    (err) => [49, 50].includes(err.status)
      && ['STALE_GENERATION', 'STALE_EPOCH'].includes(err.details.segmentErrorName),
  );

  // Atomicity: failed handoff calls left the session usable and output identical.
  const afterFailures = engine3.layoutTree(domRoot, { viewport: VIEWPORT });
  assert.deepEqual(boxesOf(afterFailures), baselineBoxes);
  const recovered = engine3.layoutTree(domRoot, {
    viewport: VIEWPORT,
    handoff: { styleRowsSegmentId: handle.rowsId, styleUst1SegmentId: handle.ust1Id },
  });
  assert.deepEqual(boxesOf(recovered), baselineBoxes);
  assert.equal(staged.nodeCount, 3);
  handle.dispose();
  engine3.dispose();
});

test('M376 layout handoff: v4 core (caps 0x7ffe) exposes the same handoff surface as v3', () => {
  const core = loadV3Core();
  const exportsObj = Object.create(core.exports);
  Object.defineProperty(exportsObj, 'air_core_abi_version', { value: () => 4 });
  Object.defineProperty(exportsObj, 'air_core_capabilities', { value: () => 0x7ffe });
  const v4Core = { exports: exportsObj, memory: core.memory, capabilities: 0x7ffe };
  const engine = createRustLayout({ layoutCore: v4Core });
  const caps = engine.getCapabilities();
  assert.equal(caps.wasm.available, true);
  assert.deepEqual({ ...engine.getHandoffCapabilities() }, {
    coreProbes: true,
    coreAbiVersion: 4,
    capabilities: 0x7ffe,
    feature: true,
    producer: true,
    consumer: true,
    available: true,
  });
  engine.dispose();
});

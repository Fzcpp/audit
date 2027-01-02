import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { el, text, getStyleRecord, makeStyle } from './helpers.mjs';

const WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);

function freshExports() {
  return new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {}).exports;
}

function cloneBox(box) {
  if (!box) return null;
  return {
    x: box.x,
    y: box.y,
    w: box.w,
    h: box.h,
    contentX: box.contentX,
    contentY: box.contentY,
    contentW: box.contentW,
    contentH: box.contentH,
    ellipsis: box.ellipsis === true,
    ellipsisText: box.ellipsisText === undefined ? null : box.ellipsisText,
    lines: (box.lines || []).map((line) => ({ x: line.x, y: line.y, w: line.w, h: line.h })),
  };
}

function collectElements(root) {
  const out = [];
  const visit = (node) => {
    if (!node || node.type === 'text') return;
    out.push(node);
    for (const kid of node.children || []) visit(kid);
  };
  visit(root);
  return out;
}

function cloneSticky(sticky) {
  if (!sticky) return null;
  return {
    box: sticky.box ? { ...sticky.box } : null,
    marginBox: sticky.marginBox ? { ...sticky.marginBox } : null,
    insets: sticky.insets ? { ...sticky.insets } : null,
    cbContentBox: sticky.cbContentBox ? { ...sticky.cbContentBox } : null,
    recordRange: sticky.recordRange ? Array.from(sticky.recordRange) : null,
    flags: sticky.flags,
  };
}

function boxSnapshot(result, elements) {
  return elements.map((node) => ({
    box: cloneBox(result.nodes.get(node)),
    sticky: result.sticky && typeof result.sticky.get === 'function'
      ? cloneSticky(result.sticky.get(node))
      : null,
  }));
}

const CHAR_MEASURE = (input) => ({
  width: Array.from(String(input.text)).length * 7,
  height: 17,
});

const VP = { width: 360, height: 240 };

function makeFixture() {
  const p1 = el({ width: 140, padding: 4, marginBottom: 6 }, [
    text('hello world from cached memory views', { fontSize: 12 }),
    el({ width: 60, height: 22 }, []),
  ]);
  const p2 = el({ display: 'flex', width: 220, gapX: 8 }, [
    el({ width: 70, height: 18 }, []),
    el({ width: 50, height: 30 }, []),
  ]);
  const stickyChild = el({ position: 'sticky', top: 5, width: 80, height: 20 }, []);
  return el({ display: 'block', width: 300, padding: 6 }, [p1, p2, stickyChild]);
}

function makeHooks() {
  return {
    getStyleRecord,
    measureTextRun: CHAR_MEASURE,
    viewport: VP,
  };
}

test('M944: real layout session produces identical boxes across no-grow reuse and memory.grow', () => {
  const originalDataView = globalThis.DataView;
  const real = freshExports();

  const baselineEngine = createRustLayout({ layoutExports: freshExports() });
  const baselineRoot = makeFixture();
  const baselineElements = collectElements(baselineRoot);
  const hooks = makeHooks();

  const baselinePass1 = baselineEngine.layoutTree(baselineRoot, { ...hooks });
  const expected1 = boxSnapshot(baselinePass1, baselineElements);
  assert.ok(expected1.some((entry) => entry.sticky), 'fixture exercises sticky output decoding');

  const baselineChild = baselineRoot.children[0];
  baselineChild.record = makeStyle({ width: 180, padding: 8, marginBottom: 10 });
  const baselinePass2 = baselineEngine.layoutTree(baselineRoot, { ...hooks });
  const expected2 = boxSnapshot(baselinePass2, baselineElements);
  baselineEngine.dispose();

  const root = makeFixture();
  const elements = collectElements(root);
  let dvConstructions = 0;
  globalThis.DataView = class CountingDataView extends originalDataView {
    constructor(...args) {
      super(...args);
      dvConstructions += 1;
    }
  };

  let engine;
  try {
    engine = createRustLayout({ layoutExports: real });

    dvConstructions = 0;
    const pass1 = engine.layoutTree(root, { ...hooks });
    assert.ok(dvConstructions > 0, 'first pass constructs memory views');
    assert.deepEqual(boxSnapshot(pass1, elements), expected1, 'first pass boxes match baseline');

    root.children[0].record = makeStyle({ width: 180, padding: 8, marginBottom: 10 });
    dvConstructions = 0;
    const pass2 = engine.layoutTree(root, { ...hooks });
    assert.equal(dvConstructions, 0, 'no-growth second pass constructs zero new DataViews');
    assert.deepEqual(boxSnapshot(pass2, elements), expected2, 'delta pass boxes match baseline');

    const prevBuffer = real.memory.buffer;
    real.memory.grow(8);
    assert.notEqual(real.memory.buffer, prevBuffer, 'memory.buffer identity changed after grow');
    assert.equal(prevBuffer.byteLength, 0, 'previous ArrayBuffer is detached after grow');

    dvConstructions = 0;
    const passAfterGrow = engine.layoutTree(root, { ...hooks });
    assert.ok(dvConstructions > 0 && dvConstructions <= 4, `views rebuilt after grow, got ${dvConstructions}`);
    assert.deepEqual(boxSnapshot(passAfterGrow, elements), expected2, 'boxes after grow match baseline');

    dvConstructions = 0;
    const passSteady = engine.layoutTree(root, { ...hooks });
    assert.equal(dvConstructions, 0, 'steady pass on grown buffer constructs zero DataViews');
    assert.deepEqual(boxSnapshot(passSteady, elements), expected2, 'steady pass boxes after grow match baseline');
  } finally {
    globalThis.DataView = originalDataView;
    if (engine) engine.dispose();
  }
});

test('M944: solveStickyDisplacements refreshes its cached DataView after real memory.grow', (t) => {
  const real = freshExports();
  const stickyRecord = makeStyle({ position: 'sticky', top: 4, width: 120, height: 24 });
  const stickyNode = el({ position: 'sticky', top: 4, width: 120, height: 24 }, [], { record: stickyRecord });
  const root = el({ display: 'block', width: 300, padding: 6 }, [
    stickyNode,
    el({ width: 100, height: 30 }, []),
  ]);

  const engine = createRustLayout({ layoutExports: real });
  try {
    const layoutOpts = {
      getStyleRecord,
      measureTextRun: CHAR_MEASURE,
      viewport: VP,
    };
    const res = engine.layoutTree(root, layoutOpts);
    assert.ok(res.nodes.get(stickyNode), 'sticky node has a layout box');
    if (!engine.getStickyCapabilities().available) {
      t.skip('core wasm does not export sticky-v1 solver surface');
      return;
    }
    const overrides = new Map([[stickyNode, { scrollY: 10 }]]);
    const disp1 = engine.solveStickyDisplacements(overrides);
    assert.ok(disp1 && Array.isArray(disp1.rows));
    const row1 = disp1.rows.find((r) => r.node === stickyNode);
    assert.ok(row1, 'sticky displacement row present before grow');

    real.memory.grow(4);
    const disp2 = engine.solveStickyDisplacements(overrides);
    const row2 = disp2 && disp2.rows.find((r) => r.node === stickyNode);
    assert.ok(row2, 'sticky displacement row present after memory.grow');
    assert.equal(row2.dx, row1.dx);
    assert.equal(row2.dy, row1.dy);
    assert.equal(row2.flags, row1.flags);
  } finally {
    engine.dispose();
  }
});

test('M944: mock memory.buffer replacement refreshes cached DataView and never touches detached old buffer', () => {
  const real = freshExports();
  const bufBytes = 16 * 1024 * 1024;
  const bufferA = new ArrayBuffer(bufBytes);
  const bufferB = new ArrayBuffer(bufBytes);
  let currentBuffer = bufferA;

  let useMockBuffer = false;
  const mockMemory = {
    get buffer() { return useMockBuffer ? currentBuffer : real.memory.buffer; },
  };

  const writeRow = (buf, dx, dy, flags) => {
    const dv = new DataView(buf);
    dv.setUint32(256, 0, true);
    dv.setFloat32(260, dx, true);
    dv.setFloat32(264, dy, true);
    dv.setUint32(268, flags, true);
  };
  writeRow(bufferA, 3.5, -7.25, 1);
  writeRow(bufferB, 42.5, -11.75, 2);

  const mockSticky = {};
  for (const key of Object.keys(real)) {
    const value = real[key];
    mockSticky[key] = typeof value === 'function' ? value.bind(real) : value;
  }
  Object.assign(mockSticky, {
    memory: mockMemory,
    air_layout_sticky_disp_stride_u32: () => 4,
    air_layout_sticky_disp_count: () => (useMockBuffer ? 1 : 0),
    air_layout_sticky_disp_ptr: () => 256,
    air_layout_sticky_set_scroll: () => 0,
  });

  const engine = createRustLayout({ layoutExports: mockSticky });
  try {
    const root = el({ width: 100, height: 20 }, []);
    const opts = { getStyleRecord, measureTextRun: CHAR_MEASURE, viewport: VP };
    engine.layoutTree(root, opts);
    useMockBuffer = true;

    const before = engine.solveStickyDisplacements([{ scrollY: 0 }]);
    assert.ok(before && before.rows.length === 1);
    assert.equal(before.rows[0].dx, 3.5);
    assert.equal(before.rows[0].dy, -7.25);
    assert.equal(before.rows[0].flags, 1);

    currentBuffer = bufferB;
    const after = engine.solveStickyDisplacements([{ scrollY: 0 }]);
    assert.ok(after && after.rows.length === 1);
    assert.equal(after.rows[0].dx, 42.5, 'read from replacement buffer B, not stale buffer A');
    assert.equal(after.rows[0].dy, -11.75);
    assert.equal(after.rows[0].flags, 2);

    structuredClone(bufferB, { transfer: [bufferB] });
    assert.equal(bufferB.byteLength, 0, 'buffer B is now detached');

    const bufferC = new ArrayBuffer(bufBytes);
    writeRow(bufferC, 99.125, 12.5, 3);
    currentBuffer = bufferC;

    const afterDetach = engine.solveStickyDisplacements([{ scrollY: 0 }]);
    assert.equal(afterDetach.rows[0].dx, 99.125, 'never accessed detached buffer B');
    assert.equal(afterDetach.rows[0].dy, 12.5);
    assert.equal(afterDetach.rows[0].flags, 3);
  } finally {
    engine.dispose();
  }
});

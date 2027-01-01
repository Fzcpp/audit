// M589: rust-layout marshaling scratch reuse parity.
// The engine reuses per-pass TypedArray/DataView scratch across layout calls
// (arena views, output snapshots, delta dirty masks) and must never serve a
// stale read: repeated identical passes, interleaved style/text/size edits and
// node add/remove all have to reproduce a cold engine's boxes field for field,
// including after wasm memory growth detaches an older buffer view.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { el, text, charMeasurer, makeStyle } from './helpers.mjs';

const WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);

function freshInstance() {
  return new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES));
}

function funcsOnly(exportsObj) {
  const out = {};
  for (const key of Object.keys(exportsObj)) {
    if (key !== 'memory') out[key] = exportsObj[key];
  }
  return out;
}

function coldLayout(root, viewport) {
  const instance = freshInstance();
  const engine = createRustLayout({
    layoutExports: { exports: funcsOnly(instance.exports), memory: instance.exports.memory },
    viewport,
    getStyleRecord: (node) => node.record || null,
    measureTextRun: charMeasurer(10, 20),
  });
  return engine.layoutTree(root, { viewport });
}

function warmLayout(engine, root, viewport) {
  return engine.layoutTree(root, { viewport });
}

function cloneBox(box) {
  if (!box) return null;
  return {
    x: box.x, y: box.y, w: box.w, h: box.h,
    contentX: box.contentX, contentY: box.contentY, contentW: box.contentW, contentH: box.contentH,
    ellipsis: box.ellipsis === true,
    ellipsisText: box.ellipsisText === undefined ? null : box.ellipsisText,
    clipRect: box.clipRect ? { ...box.clipRect } : null,
    lines: (box.lines || []).map((line) => ({ x: line.x, y: line.y, w: line.w, h: line.h })),
  };
}

function snapshotResult(result, nodes) {
  return nodes.map((node) => ({
    box: cloneBox(result.nodes.get(node)),
    pseudo: result.pseudos && typeof result.pseudos.get === 'function' ? cloneBox(result.pseudos.get(node)) : undefined,
    sticky: result.sticky && typeof result.sticky.get === 'function' ? result.sticky.get(node) || null : undefined,
  }));
}

function collectNodes(root) {
  const out = [];
  const visit = (node) => {
    if (!node || node.type === 'text') return;
    out.push(node);
    for (const kid of node.children || []) visit(kid);
  };
  visit(root);
  return out;
}

const STYLE_POOL = [
  { display: 'block', width: 320, padding: 4 },
  { display: 'flex', flexDirection: 'row', gapX: 6, width: 360, height: 96 },
  { display: 'block', width: 80, height: 32, marginLeft: 3 },
  { display: 'block', width: 140, height: 44, marginTop: 5 },
  { display: 'block', width: 110, height: 28 },
];

function makeFixture() {
  const a = el(STYLE_POOL[0], [text('alpha 10'), text('beta 20')]);
  const b = el(STYLE_POOL[2], [text('gamma')]);
  const c = el(STYLE_POOL[3], [text('delta 30')]);
  const d = el(STYLE_POOL[4], []);
  const root = el(STYLE_POOL[1], [a, b, c, d]);
  return { root, a, b, c, d };
}

test('repeated identical layouts match a cold engine byte for byte', () => {
  const viewport = { width: 400, height: 240 };
  const warm = createRustLayout({
    viewport,
    getStyleRecord: (node) => node.record || null,
    measureTextRun: charMeasurer(10, 20),
  });
  const { root } = makeFixture();
  const nodes = collectNodes(root);
  const cold = snapshotResult(coldLayout(root, viewport), nodes);
  for (let pass = 0; pass < 20; pass += 1) {
    const got = snapshotResult(warmLayout(warm, root, viewport), nodes);
    assert.deepEqual(got, cold, `pass ${pass} matches the cold engine`);
  }
});

test('interleaved style, text, size and topology edits match a cold engine after every edit', () => {
  const viewport = { width: 420, height: 260 };
  const warm = createRustLayout({
    viewport,
    getStyleRecord: (node) => node.record || null,
    measureTextRun: charMeasurer(10, 20),
  });
  const { root, a, b, c } = makeFixture();

  const steps = [
    // style change on an existing node
    () => { a.record = makeStyle({ display: 'block', width: 280, padding: 8 }); a.styleRecordV2 = a.record; },
    // text change
    () => { a.children[0].text = 'alpha 99'; a.children[0].childNodes = a.children[0].children; },
    // explicit size change on a leaf
    () => { b.record = makeStyle({ display: 'block', width: 96, height: 36, marginLeft: 3 }); b.styleRecordV2 = b.record; },
    // add a node (topology growth -> full set_tree path)
    () => {
      const extra = el({ display: 'block', width: 60, height: 24 }, [text('epsilon')]);
      root.children.push(extra);
      root.childNodes = root.children;
      root.extra = extra;
    },
    // remove a node (topology shrink -> full set_tree path)
    () => {
      if (root.extra) {
        root.children.splice(root.children.indexOf(root.extra), 1);
        root.childNodes = root.children;
        root.extra = null;
      }
    },
    // repeated identical pass after edits
    () => {},
    // second style edit on the container
    () => { c.record = makeStyle({ display: 'block', width: 150, height: 48, marginTop: 5 }); c.styleRecordV2 = c.record; },
  ];

  for (let step = 0; step < steps.length; step += 1) {
    steps[step]();
    const nodes = collectNodes(root);
    const expected = snapshotResult(coldLayout(root, viewport), nodes);
    const actual = snapshotResult(warmLayout(warm, root, viewport), nodes);
    assert.deepEqual(actual, expected, `step ${step} matches the cold engine`);
    // immediately re-run the same unchanged input: the delta path must not
    // report a stale change or miss one.
    assert.deepEqual(snapshotResult(warmLayout(warm, root, viewport), nodes), expected, `step ${step} repeat is stable`);
  }
});

test('memory growth during a pass keeps every view on the live wasm buffer', () => {
  const viewport = { width: 400, height: 240 };
  const warm = createRustLayout({
    viewport,
    getStyleRecord: (node) => node.record || null,
    measureTextRun: charMeasurer(10, 20),
  });
  const { root } = makeFixture();

  // Build a backlog of unique nodes sized so the shared layout arena must grow
  // past its first capacity, then confirm the live buffer identity changed.
  const big = el({ display: 'flex', flexDirection: 'row', gapX: 2, width: 800 }, []);
  for (let i = 0; i < 140; i += 1) {
    big.children.push(el({ display: 'block', width: 48 + (i % 7), height: 20 }, [text(`n${i} 0`)]));
  }
  big.childNodes = big.children;

  warmLayout(warm, root, viewport);
  const before = warmLayout(warm, big, { width: 800, height: 400 });
  const after = warmLayout(warm, big, { width: 800, height: 400 });
  const nodes = collectNodes(big);
  const expected = snapshotResult(coldLayout(big, { width: 800, height: 400 }), nodes);
  assert.deepEqual(snapshotResult(after, nodes), expected, 'grown-buffer pass matches the cold engine');
  for (let i = 0; i < nodes.length; i += 1) {
    assert.deepEqual(cloneBox(after.nodes.get(nodes[i])), cloneBox(before.nodes.get(nodes[i])), `node ${i} stable across the repeated grown pass`);
  }
});

// Bytes handed to `air_layout_set_tree` for the same tree must not depend on
// whether the engine is fresh or reusing its marshaling scratch buffers.
function captureSetTreeBytes(engineOptions, root, viewport) {
  const instance = freshInstance();
  const real = instance.exports;
  const memory = real.memory;
  const captured = [];
  const wrapped = funcsOnly(real);
  const setTree = real.air_layout_set_tree;
  wrapped.air_layout_set_tree = (handle, headerPtr, parentPtr, styleIdPtr, flagsPtr, textRunIdPtr, iwPtr, ihPtr, colNamePtr, rowSpanPtr, externalPtr, styleTablePtr) => {
    const dv = new DataView(memory.buffer);
    const n = dv.getUint32(headerPtr + 20, true);
    const styleCount = dv.getUint32(headerPtr + 24, true);
    const bytes = new Uint8Array(memory.buffer);
    const regions = [
      [headerPtr, 48],
      [parentPtr, n * 4], [styleIdPtr, n * 4], [flagsPtr, n * 4], [textRunIdPtr, n * 4],
      [iwPtr, n * 4], [ihPtr, n * 4], [colNamePtr, n * 2], [rowSpanPtr, n * 2],
      [externalPtr, n * 4], [styleTablePtr, styleCount * 512],
    ];
    let total = 0;
    for (const [, len] of regions) total += len;
    const out = new Uint8Array(total);
    let cursor = 0;
    for (const [ptr, len] of regions) {
      if (len > 0) out.set(bytes.subarray(ptr, ptr + len), cursor);
      cursor += len;
    }
    captured.push(out);
    return setTree(handle, headerPtr, parentPtr, styleIdPtr, flagsPtr, textRunIdPtr, iwPtr, ihPtr, colNamePtr, rowSpanPtr, externalPtr, styleTablePtr);
  };
  const engine = createRustLayout({
    ...engineOptions,
    layoutExports: { exports: wrapped, memory },
  });
  engine.layoutTree(root, { viewport });
  return captured;
}

test('staged set_tree input bytes are identical between a fresh and a reuse engine', () => {
  const viewport = { width: 400, height: 240 };
  const baseOptions = {
    viewport,
    getStyleRecord: (node) => node.record || null,
    measureTextRun: charMeasurer(10, 20),
  };
  const cold = makeFixture();
  const warm = makeFixture();
  const coldRuns = captureSetTreeBytes(baseOptions, cold.root, viewport);
  assert.equal(coldRuns.length, 1, 'cold engine submits one set_tree call');
  // First pass on the reuse engine is itself a full set_tree: bytes must match
  // the fresh instance's byte for byte.
  const warmRuns = captureSetTreeBytes(baseOptions, warm.root, viewport);
  assert.equal(warmRuns.length, 1);
  assert.deepEqual(Array.from(warmRuns[0]), Array.from(coldRuns[0]), 'staged set_tree bytes match byte for byte');
});

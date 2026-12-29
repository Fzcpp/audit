// M1 (layout-v2-consumer): StyleRecord v2 + typed side-table consumption and
// persistent-session `air_layout_apply_delta` incremental submissions.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { el, text, charMeasurer } from './helpers.mjs';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_U32, writeStyleF32 } from '../../src/air-contracts/style-contract.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { doc as styleDoc, el as styleEl } from '../air-style/helpers.mjs';
import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';

const WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-layout-kernel/dist/audit_layout_kernel.wasm', import.meta.url)),
);

function boxRect(box) {
  return box ? [box.x, box.y, box.w, box.h] : null;
}

function lookupRecord(resolver) {
  return (node) => {
    let cur = node;
    let guard = 0;
    while (cur && typeof cur === 'object' && guard < 128) {
      guard += 1;
      const entry = resolver._lookupSideEntry(cur);
      if (entry && entry.record) return entry.record;
      cur = cur.parentNode || null;
    }
    return null;
  };
}

test('M1 v2 consumer: layoutTree consumes node.styleRecordV2 and text nodes inherit parent v2 style without per-text lookups', () => {
  const textNode = { nodeType: 3, data: 'hello' };
  const child = {
    nodeType: 1,
    tagName: 'DIV',
    childNodes: [textNode],
    styleRecordV2: encodeStyleRecordV2({
      display: 'block',
      width: 120,
      fontSize: 20,
      lineHeight: { unit: 'px', value: 24 },
      whiteSpace: 'nowrap',
    }),
  };
  textNode.parentNode = child;
  const root = {
    nodeType: 1,
    tagName: 'DIV',
    childNodes: [child],
    styleRecordV2: encodeStyleRecordV2({ display: 'block', width: 300 }),
  };
  child.parentNode = root;

  const v1Lookups = [];
  const v2Lookups = [];
  const engine = createRustLayout();
  const res = engine.layoutTree(root, {
    viewport: { width: 300, height: 200 },
    measureTextRun: ({ text: value }) => ({ width: Array.from(value).length * 10, height: 24 }),
    getStyleRecord: (node) => { v1Lookups.push(node); return null; },
    getStyleRecordV2: (node) => {
      v2Lookups.push(node);
      if (node === textNode) throw new Error('text node must inherit parent v2 record');
      return node.styleRecordV2 || null;
    },
  });

  assert.deepEqual(boxRect(res.nodes.get(root)), [0, 0, 300, 24]);
  assert.deepEqual(boxRect(res.nodes.get(child)), [0, 0, 120, 24]);
  assert.deepEqual(boxRect(res.nodes.get(textNode)), [0, 0, 50, 24]);
  assert.equal(v1Lookups.includes(textNode), false, 'text node did not trigger a v1 style lookup');
  assert.equal(v2Lookups.includes(textNode), false, 'text node did not trigger a per-node v2 hook lookup');
  engine.dispose();
});

test('M1 v2 consumer: resolver-backed v2 + typed side tables match the v1 conversion baseline, with zero per-node resolveNode revalidation', () => {
  const VP = { width: 600, height: 400 };
  const html = '<div class="panel">'
    + '<div class="card"><span class="label">hello world</span></div>'
    + '<div class="rail"><div class="item"></div><div class="item"></div></div>'
    + '<table class="tbl"><tr class="row"><td class="cell">A</td><td class="cell">B</td></tr></table>'
    + '</div>';
  const rules = [
    { selector: '.panel', declarations: [
      { prop: 'display', value: 'flex' }, { prop: 'width', value: '600px' }, { prop: 'height', value: '200px' },
      { prop: 'padding', value: '10px' },
    ], media: null, order: 0 },
    { selector: '.card', declarations: [
      { prop: 'flex', value: '1 1 0' }, { prop: 'display', value: 'flex' }, { prop: 'align-items', value: 'center' },
    ], media: null, order: 1 },
    { selector: '.label', declarations: [
      { prop: 'font-size', value: '20px' }, { prop: 'line-height', value: '24px' }, { prop: 'white-space', value: 'nowrap' },
    ], media: null, order: 2 },
    { selector: '.rail', declarations: [
      { prop: 'width', value: '120px' }, { prop: 'display', value: 'flex' }, { prop: 'flex-direction', value: 'column' },
    ], media: null, order: 3 },
    { selector: '.item', declarations: [{ prop: 'flex', value: '1 1 auto' }], media: null, order: 4 },
    { selector: '.tbl', declarations: [
      { prop: 'display', value: 'table' }, { prop: 'width', value: '200px' }, { prop: 'table-layout', value: 'fixed' },
      { prop: 'border-collapse', value: 'collapse' }, { prop: 'border-spacing', value: '4px' },
      { prop: 'caption-side', value: 'bottom' }, { prop: 'empty-cells', value: 'hide' },
    ], media: null, order: 5 },
    { selector: '.row', declarations: [{ prop: 'display', value: 'table-row' }], media: null, order: 6 },
    { selector: '.cell', declarations: [
      { prop: 'display', value: 'table-cell' }, { prop: 'width', value: '90px' }, { prop: 'height', value: '20px' },
    ], media: null, order: 7 },
  ];
  const document = buildDocumentFromHtml(html);
  const resolver = new StyleResolver({});
  resolver.setRules(rules);
  resolver.resolveTree(document.documentElement, { viewport: VP });
  const measureTextRun = ({ text: value }) => ({ width: Array.from(value).length * 10, height: 24 });

  const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
  const makeContext = () => buildLayoutCallContext({
    viewport: { ...VP },
    getStyleRecord: lookupRecord(resolver),
  }, hooks, {}, VP, {});
  const v2Ctx = makeContext();
  resolver.stats.resolveNodeCalls = 0;
  resolver.stats.resolveNodeMemoHits = 0;
  const v2Engine = createLayoutEngine({ measureTextRun });
  const resV2 = v2Engine.layoutTree(document.documentElement, v2Ctx);
  assert.equal(resolver.stats.resolveNodeCalls, 0, 'v2 consumer path did not call resolver.resolveNode per node');
  assert.equal(resolver.stats.resolveNodeMemoHits, 0, 'v2 consumer path did not revalidate resolveNode memos');

  const v1Ctx = makeContext();
  delete v1Ctx.getStyleRecordV2;
  delete v1Ctx.getStyleRecordV2SideTables;
  const v1Engine = createLayoutEngine({ measureTextRun });
  const resV1 = v1Engine.layoutTree(document.documentElement, v1Ctx);

  assert.equal(resV2.nodes.size, resV1.nodes.size, 'same node count');
  for (const [node, boxV2] of resV2.nodes) {
    const boxV1 = resV1.nodes.get(node);
    assert.ok(boxV1, 'v1 baseline has box for every v2 node');
    assert.deepEqual(boxRect(boxV2), boxRect(boxV1), 'v2 consumer matches v1 baseline box');
    assert.equal(boxV2.lines.length, boxV1.lines.length, 'line count parity');
  }
  v2Engine.dispose();
  v1Engine.dispose();
});

test('M1 v2 consumer: percent transforms resolve from the typed StyleRecord v2 transforms side table without resolveNode', () => {
  const VP = { width: 1000, height: 900 };
  const child = styleEl('div', {
    style: {
      position: 'absolute',
      left: '50%',
      top: '0px',
      width: '200px',
      height: '80px',
      transform: 'translateX(-50%)',
    },
  });
  const root = styleDoc([child]);
  root.childNodes[0].parentNode = root;
  const resolver = new StyleResolver();
  resolver.resolveTree(root, { viewport: VP });
  const sideTablesV2 = resolver.getStyleRecordV2SideTables();
  assert.ok(Array.isArray(sideTablesV2.transforms) && sideTablesV2.transforms.length > 0, 'resolver emitted v2 transforms side rows');
  const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
  const ctx = buildLayoutCallContext({
    viewport: { ...VP },
    getStyleRecord: lookupRecord(resolver),
  }, hooks, {}, VP, {});
  resolver.stats.resolveNodeCalls = 0;
  resolver.stats.resolveNodeMemoHits = 0;
  const engine = createLayoutEngine({
    measureTextRun: ({ text: value }) => ({ width: Array.from(value).length * 10, height: 20 }),
  });
  const out = engine.layoutTree(root, ctx);
  const box = out.nodes.get(child);
  assert.ok(Math.abs(box.x - 400) < 1e-6, `expected x 400, got ${box.x}`);
  assert.equal(box.w, 200);
  assert.deepEqual(box.resolvedTransform, [1, 0, 0, 1, -100, 0]);
  assert.equal(resolver.stats.resolveNodeCalls, 0, 'percent transform path did not re-enter resolver.resolveNode');
  engine.dispose();
});

test('M1 incremental delta: persistent session applies node/style/text deltas incrementally and matches fresh full layouts', () => {
  const counts = { setTree: 0, applyDelta: 0, relayout: 0 };
  const wasmExports = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES)).exports;
  const spyExports = {};
  for (const key of Object.keys(wasmExports)) spyExports[key] = wasmExports[key];
  spyExports.air_layout_set_tree = (...args) => { counts.setTree += 1; return wasmExports.air_layout_set_tree(...args); };
  spyExports.air_layout_apply_delta = (...args) => { counts.applyDelta += 1; return wasmExports.air_layout_apply_delta(...args); };
  spyExports.air_layout_relayout = (...args) => { counts.relayout += 1; return wasmExports.air_layout_relayout(...args); };

  const measureTextRun = charMeasurer(10, 20);
  const engine = createRustLayout({ layoutExports: spyExports });
  const t = text('AA');
  const a = el({ width: 40, height: 20 }, [t]);
  const b = el({ width: 60, height: 20 });
  const img = el({});
  img.naturalWidth = 30;
  img.naturalHeight = 10;
  const root = el({ display: 'flex', height: 100, alignItems: 'flex-start' }, [a, b, img]);
  const VP = { width: 300, height: 100 };
  const opts = { viewport: VP, getStyleRecord: (n) => n.record || null, measureTextRun };

  const freshBoxes = (callOpts = opts) => {
    const fresh = createRustLayout();
    const res = fresh.layoutTree(root, callOpts);
    const out = new Map();
    for (const [node, box] of res.nodes) out.set(node, boxRect(box));
    fresh.dispose();
    return out;
  };

  const r1 = engine.layoutTree(root, opts);
  assert.deepEqual(boxRect(r1.nodes.get(img)), [100, 0, 30, 10]);
  assert.deepEqual(boxRect(r1.nodes.get(a)), [0, 0, 40, 20]);
  assert.deepEqual(boxRect(r1.nodes.get(t)), [0, 0, 20, 20]);
  assert.equal(counts.setTree, 1);
  assert.equal(counts.applyDelta, 0);

  // Incremental style + text content change (same topology).
  writeStyleF32(a.record, STYLE_U32.WIDTH_V, 120);
  t.text = 'HELLO';
  const r2 = engine.layoutTree(root, opts);
  assert.equal(counts.setTree, 1, 'style/text change stays on the delta path');
  assert.equal(counts.applyDelta, 1, 'air_layout_apply_delta drove the incremental update');
  assert.deepEqual(boxRect(r2.nodes.get(a)), [0, 0, 120, 20]);
  assert.deepEqual(boxRect(r2.nodes.get(t)), [0, 0, 50, 20]);
  assert.deepEqual(boxRect(r2.nodes.get(b)), [120, 0, 60, 20]);
  const expect2 = freshBoxes();
  for (const [node, rect] of r2.nodes) {
    assert.deepEqual(boxRect(rect), expect2.get(node), 'delta pass matches fresh full set_tree layout');
  }

  // Style-only change on another row: another delta, no full submission.
  writeStyleF32(b.record, STYLE_U32.HEIGHT_V, 44);
  const r3 = engine.layoutTree(root, opts);
  assert.equal(counts.setTree, 1);
  assert.equal(counts.applyDelta, 2);
  assert.deepEqual(boxRect(r3.nodes.get(b)), [120, 0, 60, 44]);
  const expect3 = freshBoxes();
  for (const [node, rect] of r3.nodes) {
    assert.deepEqual(boxRect(rect), expect3.get(node), 'second delta pass matches fresh full layout');
  }

  // Topology change falls back to the full set_tree baseline.
  const c = el({ width: 50, height: 10 });
  root.children.push(c);
  const r4 = engine.layoutTree(root, opts);
  assert.equal(counts.setTree, 2, 'topology change uses full set_tree fallback');
  assert.equal(counts.applyDelta, 2, 'no delta call on topology change');
  assert.deepEqual(boxRect(r4.nodes.get(c)), [210, 0, 50, 10]);
  const expect4 = freshBoxes();
  for (const [node, rect] of r4.nodes) {
    assert.deepEqual(boxRect(rect), expect4.get(node), 'full fallback pass matches fresh layout');
  }

  // Viewport change keeps using the persistent session delta path.
  const wide = { ...opts, viewport: { width: 500, height: 100 } };
  const r5 = engine.layoutTree(root, wide);
  assert.equal(counts.setTree, 2, 'viewport change does not re-submit the tree');
  assert.deepEqual(boxRect(r5.nodes.get(root)), [0, 0, 500, 100]);
  const expect5 = freshBoxes(wide);
  for (const [node, rect] of r5.nodes) {
    assert.deepEqual(boxRect(rect), expect5.get(node), 'viewport delta relayout matches fresh layout');
  }

  // Node-column patch (intrinsic size change) also rides apply_delta.
  img.naturalWidth = 60;
  const r6 = engine.layoutTree(root, wide);
  assert.equal(counts.setTree, 2, 'intrinsic patch does not re-submit the tree');
  assert.equal(counts.applyDelta, 3, 'intrinsic patch used air_layout_apply_delta');
  assert.deepEqual(boxRect(r6.nodes.get(img)), [180, 0, 60, 10]);
  const expect6 = freshBoxes(wide);
  for (const [node, rect] of r6.nodes) {
    assert.deepEqual(boxRect(rect), expect6.get(node), 'node patch pass matches fresh layout');
  }

  engine.dispose();
});

test('M1 incremental delta: pure v2 fixture state changes stay bit-identical to fresh full layout', () => {
  const measureTextRun = ({ text: value }) => ({ width: Array.from(value).length * 10, height: 24 });
  const makeNode = (fields) => ({ nodeType: 1, tagName: 'DIV', styleRecordV2: encodeStyleRecordV2(fields) });
  const child = makeNode({ display: 'block', width: 100, height: 30, marginLeft: 'auto', marginRight: 'auto' });
  const root = makeNode({ display: 'block', width: 400 });
  root.childNodes = [child];
  child.parentNode = root;
  const engine = createRustLayout();
  const opts = { viewport: { width: 400, height: 300 }, measureTextRun };
  const r1 = engine.layoutTree(root, opts);
  assert.deepEqual(boxRect(r1.nodes.get(child)), [150, 0, 100, 30]);
  child.styleRecordV2 = encodeStyleRecordV2({ display: 'block', width: 200, height: 30, marginLeft: 'auto', marginRight: 'auto' });
  const r2 = engine.layoutTree(root, opts);
  assert.deepEqual(boxRect(r2.nodes.get(child)), [100, 0, 200, 30]);
  const fresh = createRustLayout();
  const rFresh = fresh.layoutTree(root, opts);
  assert.deepEqual(boxRect(r2.nodes.get(root)), boxRect(rFresh.nodes.get(root)));
  assert.deepEqual(boxRect(r2.nodes.get(child)), boxRect(rFresh.nodes.get(child)));
  fresh.dispose();
  engine.dispose();
});

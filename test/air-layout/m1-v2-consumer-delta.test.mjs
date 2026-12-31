// M1 (layout-v2-consumer): StyleRecord v2 + typed side-table consumption and
// persistent-session `air_layout_apply_delta` incremental submissions.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { el, text, charMeasurer } from './helpers.mjs';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_U32, readStyleU32, writeStyleF32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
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

function findByClass(node, cls) {
  if (!node || typeof node !== 'object') return null;
  if ((node.className || '').split(/\s+/).includes(cls)) return node;
  for (const kid of node.childNodes || []) {
    const found = findByClass(kid, cls);
    if (found) return found;
  }
  return null;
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

// Strip resolver v2 stamps and install a read-counting `styleRecordV2`
// accessor returning undefined: a node laid out afterwards must take the v1
// conversion path (`v1WordsToV2`), and the read counter proves the stamp was
// consulted (so the baseline arm cannot silently reuse a v2 record).
function stripV2Stamps(root) {
  let stripped = 0;
  let reads = 0;
  const seen = new Set();
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    if (Object.prototype.hasOwnProperty.call(node, 'styleRecordV2')) {
      delete node.styleRecordV2;
      Object.defineProperty(node, 'styleRecordV2', {
        configurable: true,
        enumerable: false,
        get() { reads += 1; return undefined; },
      });
      stripped += 1;
    }
    for (const kid of node.childNodes || []) stack.push(kid);
  }
  return { stripped, getReads: () => reads };
}

function v1ContextOf(makeContext) {
  const ctx = makeContext();
  delete ctx.getStyleRecordV2;
  delete ctx.getStyleRecordV2SideTables;
  return ctx;
}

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
  assert.equal(typeof v2Ctx.getStyleRecordV2, 'function', 'v2 arm exposes the resolver v2 hook');
  resolver.stats.resolveNodeCalls = 0;
  resolver.stats.resolveNodeMemoHits = 0;
  const v2Engine = createLayoutEngine({ measureTextRun });
  const resV2 = v2Engine.layoutTree(document.documentElement, v2Ctx);
  assert.equal(resolver.stats.resolveNodeCalls, 0, 'v2 consumer path did not call resolver.resolveNode per node');
  assert.equal(resolver.stats.resolveNodeMemoHits, 0, 'v2 consumer path did not revalidate resolveNode memos');

  // True v1-conversion baseline: strip every resolver v2 stamp and drop the
  // v2 hooks so resolveStyleFor falls back to `v1WordsToV2`.
  const stampState = stripV2Stamps(document.documentElement);
  assert.ok(stampState.stripped > 0, 'resolver stamped v2 records on the fixture');
  const v1Ctx = v1ContextOf(makeContext);
  assert.equal(v1Ctx.getStyleRecordV2, undefined, 'v1 baseline has no v2 record hook');
  assert.equal(v1Ctx.getStyleRecordV2SideTables, undefined, 'v1 baseline has no v2 side-table hook');
  v1Ctx.sideTables = resolver.sideTables;
  resolver.stats.resolveNodeCalls = 0;
  resolver.stats.resolveNodeMemoHits = 0;
  const v1Engine = createLayoutEngine({ measureTextRun });
  const resV1 = v1Engine.layoutTree(document.documentElement, v1Ctx);
  assert.ok(stampState.getReads() > 0, 'v1 baseline consulted (and found absent) node.styleRecordV2');
  assert.equal(resolver.stats.resolveNodeMemoHits, 0, 'v1 conversion baseline does not revalidate resolveNode memos');

  assert.equal(resV2.nodes.size, resV1.nodes.size, 'same node count');
  for (const [node, boxV2] of resV2.nodes) {
    const boxV1 = resV1.nodes.get(node);
    assert.ok(boxV1, 'v1 baseline has box for every v2 node');
    assert.deepEqual(boxRect(boxV2), boxRect(boxV1), 'v2 consumer matches v1 baseline box');
    assert.equal(boxV2.lines.length, boxV1.lines.length, 'line count parity');
  }

  // Path proof: diverge the v1 record from the emitted v2 record. The v2
  // consumer keeps the v2 width; the stripped baseline converts the v1 record.
  const railNode = findByClass(document.documentElement, 'rail');
  const railEntry = resolver._lookupSideEntry(railNode);
  assert.equal(resV2.nodes.get(railNode).w, 120, 'v2 arm read the emitted v2 width');
  assert.equal(resV1.nodes.get(railNode).w, 120, 'v1 baseline starts from the same width');
  writeStyleF32(railEntry.record, STYLE_U32.WIDTH_V, 150);
  const v1Engine2 = createLayoutEngine({ measureTextRun });
  const resV1Diverged = v1Engine2.layoutTree(document.documentElement, v1ContextOf(makeContext));
  assert.equal(resV1Diverged.nodes.get(railNode).w, 150, 'v1 baseline converts the v1 record (width 150)');
  const v2Engine2 = createLayoutEngine({ measureTextRun });
  const resV2Diverged = v2Engine2.layoutTree(document.documentElement, makeContext());
  assert.equal(resV2Diverged.nodes.get(railNode).w, 120, 'v2 consumer keeps the authoritative v2 record (width 120)');
  v2Engine.dispose();
  v1Engine.dispose();
  v1Engine2.dispose();
  v2Engine2.dispose();
});

test('M1 v2 consumer: transform-origin alone does not create a fixed containing block, handle 0 transform does', () => {
  const VP = { width: 600, height: 400 };
  const html = '<div class="wrap">'
    + '<div class="p"><div class="fix"></div><div class="p2"><div class="fix2"></div></div></div>'
    + '</div>';
  const rules = [
    { selector: '.wrap', declarations: [{ prop: 'padding', value: '40px 0 0 40px' }], media: null, order: 0 },
    { selector: '.p', declarations: [
      { prop: 'position', value: 'relative' }, { prop: 'width', value: '200px' }, { prop: 'height', value: '100px' },
      { prop: 'transform-origin', value: '10px 20%' },
    ], media: null, order: 1 },
    { selector: '.p2', declarations: [
      { prop: 'position', value: 'relative' }, { prop: 'width', value: '100px' }, { prop: 'height', value: '50px' },
      { prop: 'transform', value: 'translateX(0px)' },
    ], media: null, order: 2 },
    { selector: '.fix', declarations: [
      { prop: 'position', value: 'fixed' }, { prop: 'left', value: '10px' }, { prop: 'top', value: '5px' },
      { prop: 'width', value: '20px' }, { prop: 'height', value: '10px' },
    ], media: null, order: 3 },
    { selector: '.fix2', declarations: [
      { prop: 'position', value: 'fixed' }, { prop: 'left', value: '10px' }, { prop: 'top', value: '5px' },
      { prop: 'width', value: '20px' }, { prop: 'height', value: '10px' },
    ], media: null, order: 4 },
  ];
  const document = buildDocumentFromHtml(html);
  const resolver = new StyleResolver({});
  resolver.setRules(rules);
  resolver.resolveTree(document.documentElement, { viewport: VP });
  const measureTextRun = () => ({ width: 10, height: 20 });

  const pEntry = resolver._lookupSideEntry(findByClass(document.documentElement, 'p'));
  const p2Entry = resolver._lookupSideEntry(findByClass(document.documentElement, 'p2'));
  assert.equal(readStyleU32(pEntry.record, STYLE_U32.TRANSFORM_REF), 0xffffffff, 'origin-only node has no v1 transform ref');
  assert.equal(readStyleU32(p2Entry.record, STYLE_U32.TRANSFORM_REF), 0, 'identity transform interns at valid 0-based handle 0');
  assert.ok((pEntry.styleRecordV2[110] >>> 0) > 0, 'origin-only node still emits a v2 transforms row');

  const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
  const makeContext = () => buildLayoutCallContext({
    viewport: { ...VP },
    getStyleRecord: lookupRecord(resolver),
  }, hooks, {}, VP, {});
  const fix = findByClass(document.documentElement, 'fix');
  const fix2 = findByClass(document.documentElement, 'fix2');

  resolver.stats.resolveNodeCalls = 0;
  resolver.stats.resolveNodeMemoHits = 0;
  const v2Engine = createLayoutEngine({ measureTextRun });
  const resV2 = v2Engine.layoutTree(document.documentElement, makeContext());
  assert.equal(resolver.stats.resolveNodeCalls, 0, 'v2 transform-origin path stayed off resolveNode');
  assert.equal(resolver.stats.resolveNodeMemoHits, 0, 'v2 transform-origin path stayed off resolveNode memos');
  assert.deepEqual(boxRect(resV2.nodes.get(fix)), [10, 5, 20, 10], 'transform-origin alone keeps fixed descendant viewport-relative');
  assert.deepEqual(boxRect(resV2.nodes.get(fix2)), [50, 45, 20, 10], 'identity transform (handle 0) establishes the containing block');

  const stampState = stripV2Stamps(document.documentElement);
  assert.ok(stampState.stripped > 0, 'resolver stamped v2 records on the fixture');
  const v1Ctx = v1ContextOf(makeContext);
  v1Ctx.sideTables = resolver.sideTables;
  const v1Engine = createLayoutEngine({ measureTextRun });
  const resV1 = v1Engine.layoutTree(document.documentElement, v1Ctx);
  assert.ok(stampState.getReads() > 0, 'v1 baseline consulted absent v2 stamps');
  assert.deepEqual(boxRect(resV1.nodes.get(fix)), [10, 5, 20, 10], 'v1 baseline agrees: transform-origin alone is not a containing block');
  assert.deepEqual(boxRect(resV1.nodes.get(fix2)), [50, 45, 20, 10], 'v1 baseline agrees: handle 0 transform is a containing block');
  assert.equal(resV2.nodes.size, resV1.nodes.size);
  for (const [node, boxV2] of resV2.nodes) {
    assert.deepEqual(boxRect(boxV2), boxRect(resV1.nodes.get(node)), 'v2/v1 transform parity for every node');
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

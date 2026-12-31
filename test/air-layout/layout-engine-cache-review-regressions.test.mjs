import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, charMeasurer, makeStyle, getStyleRecord } from './helpers.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import {
  STYLE_U32,
  UNIT,
  writeStyleF32,
  writeStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';

const VP = { width: 200, height: 100 };

function baseOpts(extra = {}) {
  return { getStyleRecord, viewport: { ...VP }, ...extra };
}

function assertMatchesFresh(root, opts, actualRes, nodesToCheck) {
  const freshEngine = createLayoutEngine();
  const freshRes = freshEngine.layoutTree(root, opts);
  for (const n of nodesToCheck) {
    const expected = freshRes.nodes.get(n);
    const got = actualRes.nodes.get(n);
    assert.ok(expected, 'fresh engine produced a box for node');
    assert.ok(got, 'cached engine produced a box for node');
    assert.equal(got.x, expected.x, 'x matches fresh engine');
    assert.equal(got.y, expected.y, 'y matches fresh engine');
    assert.equal(got.w, expected.w, 'w matches fresh engine');
    assert.equal(got.h, expected.h, 'h matches fresh engine');
  }
}

// ---------------------------------------------------------------------------
// P1-1: ArrayBuffer / { buffer } / TypedArray StyleRecord views fingerprinted
// ---------------------------------------------------------------------------

test('M1044 review P1-1: ArrayBuffer, {buffer}, TypedArray StyleRecords invalidate on width/height write', () => {
  const variants = [
    ['ArrayBuffer', (rec) => rec.buffer],
    ['{ buffer }', (rec) => ({ buffer: rec.buffer })],
    ['Uint32Array view', (rec) => rec.u32],
    ['Float32Array view', (rec) => rec.f32],
  ];
  for (const [label, wrap] of variants) {
    const rec = makeStyle({ width: 50, height: 20 });
    const child = { tag: 'DIV', nodeType: 1, styleRecord: wrap(rec) };
    const root = el({ width: 200 }, [], { childNodes: [child] });
    root.children = [child];
    root.childNodes = [child];
    const e = createLayoutEngine();
    const opts = { viewport: { ...VP } };

    const r1 = e.layoutTree(root, opts);
    assert.equal(r1.nodes.get(child).w, 50, `${label}: initial width`);
    const hit = e.layoutTree(root, opts);
    assert.equal(hit, r1, `${label}: unchanged inputs hit cache`);
    assert.equal(e.getStats().layoutPasses, 1);

    writeStyleF32(rec, STYLE_U32.WIDTH_V, 80);
    const r2 = e.layoutTree(root, opts);
    assert.notEqual(r2, r1, `${label}: width mutation misses cache`);
    assert.equal(r2.nodes.get(child).w, 80);
    assert.equal(e.getLayoutBox(child).w, 80, `${label}: getLayoutBox updated`);
    assert.equal(e.layoutBoxes().get(child).w, 80, `${label}: layoutBoxes updated`);
    assertMatchesFresh(root, opts, r2, [child]);

    writeStyleF32(rec, STYLE_U32.HEIGHT_V, 44);
    const r3 = e.layoutTree(root, opts);
    assert.equal(r3.nodes.get(child).h, 44, `${label}: height mutation invalidates`);
    assertMatchesFresh(root, opts, r3, [child]);
    assert.equal(e.getStats().layoutPasses, 3);
  }
});

// ---------------------------------------------------------------------------
// P1-2: per-result lookup consistency, no nodeId cross-talk / leaks
// ---------------------------------------------------------------------------

test('M1044 review P1-2a: sibling nodes sharing nodeId never overwrite each other', () => {
  const a = el({ width: 30, height: 10 }, [], { nodeId: 5 });
  const b = el({ width: 80, height: 10 }, [], { nodeId: 5 });
  const root = el({ width: 200 }, [a, b]);
  const e = createLayoutEngine();
  const res = e.layoutTree(root, baseOpts());
  assert.equal(res.nodes.get(a).w, 30);
  assert.equal(res.nodes.get(b).w, 80);

  assert.equal(e.getLayoutBox(a), res.nodes.get(a));
  assert.equal(e.getLayoutBox(b), res.nodes.get(b));
  assert.equal(e.layoutOf(a), res.nodes.get(a));
  assert.equal(e.layoutOf(b), res.nodes.get(b));

  const boxes = e.layoutBoxes();
  assert.equal(boxes.size, res.nodes.size, 'layoutBoxes key count equals result.nodes');
  for (const key of boxes.keys()) assert.ok(res.nodes.has(key), 'every layoutBoxes key is in result.nodes');
  assert.equal(boxes.get(a).w, 30);
  assert.equal(boxes.get(b).w, 80);
  assert.equal(e.getLayoutBox(5), null, 'ambiguous integer nodeId does not guess a node');
  assert.equal(e.getLayoutBox({ nodeId: 5 }), null, 'ambiguous alias nodeId does not guess a node');
});

test('M1044 review P1-2b: root switch forgets detached nodes even with reused nodeId', () => {
  const x1 = el({ width: 11, height: 10 }, [], { nodeId: 10 });
  const rootA = el({ width: 200 }, [x1]);
  const e = createLayoutEngine();
  const opts = baseOpts();
  const ra = e.layoutTree(rootA, opts);
  assert.equal(e.getLayoutBox(x1).w, 11);
  assert.equal(e.getLayoutBox(10).w, 11, 'integer nodeId lookup works while unique in current pass');
  assert.equal(e.getLayoutBox({ nodeId: 10 }).w, 11, 'bare alias object resolves when unique');

  const x2 = el({ width: 90, height: 12 }, [], { nodeId: 10 });
  const rootB = el({ width: 200 }, [x2]);
  const rb = e.layoutTree(rootB, opts);
  assert.equal(e.getLayoutBox(x1), null, 'detached previous-root node returns null despite nodeId collision');
  assert.equal(e.getLayoutBox(x2), rb.nodes.get(x2));
  assert.equal(e.getLayoutBox(x2).w, 90);
  assert.equal(e.layoutBoxes().size, rb.nodes.size);
  assert.ok(!e.layoutBoxes().has(x1), 'detached node is not a key in layoutBoxes()');
  assert.ok(e.layoutBoxes().has(x2));
  assert.equal(ra.nodes.get(x1).w, 11);

  const stranger = el({ width: 7, height: 7 }, [], { nodeId: 10 });
  assert.equal(e.getLayoutBox(stranger), null, 'unlaid-out node-shaped object never borrows another node box by nodeId');
  assert.equal(e.getLayoutBox({ nodeId: 10 }).w, 90, 'bare token still resolves by unique nodeId');
});

test('M1044 review P1-2c: invalidateCache clears integer/alias lookups and byId state', () => {
  const child = el({ width: 33, height: 10 }, [], { nodeId: 42 });
  const root = el({ width: 100 }, [child]);
  const e = createLayoutEngine();
  e.layoutTree(root, baseOpts());
  assert.equal(e.getLayoutBox(42).w, 33);
  e.invalidateCache();
  assert.equal(e.getLayoutBox(42), null);
  assert.equal(e.getLayoutBox({ nodeId: 42 }), null);
  assert.equal(e.getLayoutBox(child), null);
  assert.equal(e.layoutBoxes().size, 0);
});

// ---------------------------------------------------------------------------
// P1-3: transform side table values, margin style fields, Set/Map dirtyNodes
// ---------------------------------------------------------------------------

test('M1044 review P1-3a: in-place transform side-table matrix/pctW/pctH mutations invalidate', () => {
  const rec = makeStyle({ width: 100, height: 40 });
  writeStyleU32(rec, STYLE_U32.TRANSFORM_REF, 3);
  const entry = { matrix: [1, 0, 0, 1, 0, 0], pctW: [10, 0], pctH: [0, 0] };
  const sideTables = { transforms: { 3: entry } };
  const child = { tag: 'DIV', nodeType: 1, record: rec };
  const root = el({ width: 300 }, [], { children: [child] });
  const e = createLayoutEngine();
  const opts = baseOpts({ getStyleRecord: (n) => n.record, viewport: { width: 300, height: 100 }, sideTables });

  const r1 = e.layoutTree(root, opts);
  assert.equal(r1.nodes.get(child).x, 10, '10% of 100px shifts box by 10px');
  assert.equal(e.layoutTree(root, opts), r1, 'unchanged side table hits');

  entry.pctW[0] = 50;
  const r2 = e.layoutTree(root, opts);
  assert.notEqual(r2, r1, 'pctW in-place edit misses cache');
  assert.equal(r2.nodes.get(child).x, 50, 'x reflects 50% translate');
  assert.equal(e.getLayoutBox(child).x, 50);
  assertMatchesFresh(root, opts, r2, [child]);

  entry.pctW[0] = 10;
  entry.matrix[4] = 30;
  const r3 = e.layoutTree(root, opts);
  assert.equal(r3.nodes.get(child).x, 40, 'matrix tx (30px) + pctW (10% of 100px) shifts x to 40');
  assertMatchesFresh(root, opts, r3, [child]);

  entry.pctW[0] = 0;
  entry.matrix[4] = 0;
  entry.pctH[1] = 25;
  const r4 = e.layoutTree(root, opts);
  assertMatchesFresh(root, opts, r4, [child]);
  assert.equal(e.getLayoutBox(child).y, 10, 'pctH[1] shifts y by 25% of box height 40');
});

test('M1044 review P1-3b: camelCase marginLeft, margin array shorthand, pseudoMarginAuto invalidate', () => {
  const child = el({ width: 40, height: 20 }, [], { style: { marginLeft: '0' } });
  const root = el({ width: 200 }, [child]);
  const e = createLayoutEngine();
  const opts = baseOpts();

  const r1 = e.layoutTree(root, opts);
  assert.equal(r1.nodes.get(child).x, 0);
  assert.equal(e.layoutTree(root, opts), r1);

  child.style.marginLeft = 'auto';
  const r2 = e.layoutTree(root, opts);
  assert.equal(r2.nodes.get(child).x, 160, 'marginLeft auto centers 40px in 200px');
  assert.equal(e.getLayoutBox(child).x, 160);
  assertMatchesFresh(root, opts, r2, [child]);

  child.style = { margin: ['0', 'auto'] };
  const r3 = e.layoutTree(root, opts);
  assert.equal(r3.nodes.get(child).x, 80, 'margin array [0, auto] gives 80px left auto margin');
  assertMatchesFresh(root, opts, r3, [child]);

  child.style = {};
  child.pseudoMarginAuto = true;
  const r4 = e.layoutTree(root, opts);
  assert.equal(r4.nodes.get(child).x, 80, 'node.pseudoMarginAuto applies left/right auto');
  assert.equal(e.getLayoutBox(child).x, 80);
  assertMatchesFresh(root, opts, r4, [child]);
});

test('M1044 review P1-3c: Set and Map dirtyNodes force relayout of closure-dependent measurements', () => {
  const t = text('abcd');
  const root = el({ width: 200 }, [t]);
  let w = 20;
  const measurer = () => ({ width: w, height: 20 });
  const e = createLayoutEngine();
  const opts = baseOpts({ measureTextRun: measurer });

  e.layoutTree(root, opts);
  w = 99;
  const viaSet = e.layoutTree(root, { ...opts, dirtyNodes: new Set([t]) });
  assert.equal(viaSet.nodes.get(t).w, 99, 'Set dirtyNodes forces relayout');
  assert.equal(e.getLayoutBox(t).w, 99);

  w = 77;
  const viaMap = e.layoutTree(root, { ...opts, dirtyNodes: new Map([[t, 1]]) });
  assert.equal(viaMap.nodes.get(t).w, 77, 'Map dirtyNodes forces relayout');
  assert.equal(e.getLayoutBox(t).w, 77);

  const emptySet = e.layoutTree(root, { ...opts, dirtyNodes: new Set() });
  assert.equal(emptySet, viaMap, 'empty Set does not force relayout');
  assert.equal(e.getStats().dirtyForced, 2);
});

// ---------------------------------------------------------------------------
// P1-4: real assembly/runtime wiring hits on unchanged inputs, fast hits
// ---------------------------------------------------------------------------

test('M1044 review P1-4a: buildLayoutCallContext + fresh wrapper closures hit cache on unchanged inputs', () => {
  const VP4 = { width: 400, height: 300 };
  const doc = buildDocumentFromHtml('<div class="card" style="width: 60px; aspect-ratio: 3 / 4">hi</div>');
  const resolver = new StyleResolver({});
  resolver.setRules([{
    selector: '.card',
    declarations: [{ prop: 'aspect-ratio', value: '3 / 4' }],
    media: null,
    order: 0,
  }]);
  resolver.resolveTree(doc.documentElement, { viewport: VP4 });
  const hooks = createResolverLayoutHooks(resolver, { viewport: VP4 });
  const engine = createLayoutEngine({
    measureTextRun: (input) => ({ width: Array.from(input.text).length * 10, height: 20 }),
  });
  const sideTables = { transforms: [] };
  const callOnce = () => {
    const ctx = buildLayoutCallContext({
      viewport: { ...VP4 },
      getStyleRecord: (node) => resolver.resolveNode(node, { viewport: VP4 }),
    }, hooks, {}, VP4, {});
    // Mirror assembly.mjs: fresh getSideTables closure on every call.
    ctx.getSideTables = () => sideTables;
    return engine.layoutTree(doc.documentElement, ctx);
  };

  const r1 = callOnce();
  const r2 = callOnce();
  const r3 = callOnce();
  assert.equal(r2, r1, 'second assembly-wired call returns identical cached result');
  assert.equal(r3, r1, 'third assembly-wired call also hits');
  assert.equal(r2.nodes, r1.nodes, 'nodes Map identity stable across hits');
  assert.equal(r2.nodes.get(doc.documentElement), r1.nodes.get(doc.documentElement), 'box identity stable');
  assert.equal(engine.getStats().layoutPasses, 1, 'underlying JS layout ran exactly once');
  assert.equal(engine.getStats().cacheHits, 2);
  assert.equal(engine.getStats().cacheMisses, 1);

  // A real side-channel change (hook wrapper returning different values) must miss.
  const card = doc.documentElement.childNodes[1].childNodes[0];
  const ctx4 = buildLayoutCallContext({
    viewport: { ...VP4 },
    getStyleRecord: (node) => resolver.resolveNode(node, { viewport: VP4 }),
    getMarginAuto: () => ({ left: true, right: true }),
  }, hooks, {}, VP4, {});
  ctx4.getSideTables = () => sideTables;
  const r4 = engine.layoutTree(doc.documentElement, ctx4);
  assert.notEqual(r4, r1, 'changed wrapper hook output invalidates cache');
  assert.equal(r4.nodes.get(card).x, (400 - r4.nodes.get(card).w) / 2, 'hook margin-auto centered the card');
});

test('M1044 review P1-4b: unchanged-input hits are substantially cheaper than full layout passes', () => {
  const kids = [];
  for (let i = 0; i < 200; i++) {
    const cssText = `width: ${40 + (i % 7)}px; height: 20px; margin-left: 0px`;
    kids.push({
      tag: 'DIV',
      nodeType: 1,
      record: makeStyle({ width: 40 + (i % 7), height: 20 }),
      style: { cssText, marginLeft: '0px' },
    });
  }
  const root = el({ width: 800 }, kids);
  const opts = baseOpts({ viewport: { width: 800, height: 600 } });
  const e = createLayoutEngine();

  for (let i = 0; i < 20; i++) e.layoutTree(root, opts);
  assert.equal(e.getStats().layoutPasses, 1, 'warmup loop hit cache every time');
  const hitStart = performance.now();
  for (let i = 0; i < 200; i++) e.layoutTree(root, opts);
  const hitAvg = (performance.now() - hitStart) / 200;
  assert.equal(e.getStats().layoutPasses, 1, 'measured hit loop never reran layout');

  const missStart = performance.now();
  for (let i = 0; i < 50; i++) {
    e.layoutTree(root, { ...opts, dirtyNodes: [root] });
  }
  const missAvg = (performance.now() - missStart) / 50;
  assert.ok(
    hitAvg < missAvg * 0.7,
    `cache hit (${hitAvg.toFixed(3)}ms) must be cheaper than full layout (${missAvg.toFixed(3)}ms)`,
  );
});

test('M1044 review: recorded hooks are not consulted beyond js-layout call sites, closure state needs dirtyNodes', () => {
  const gridCalls = [];
  const pseudoCalls = [];
  const getGridStyle = (node) => { gridCalls.push(node); return null; };
  const getPseudoStyle = (node, pseudo) => { pseudoCalls.push([node, pseudo]); return null; };
  const root = el({ width: 200, display: 'table' }, [el({ width: 40 })]);
  const e = createLayoutEngine();
  const opts = baseOpts({ getGridStyle, getPseudoStyle });
  const r1 = e.layoutTree(root, opts);
  assert.deepEqual(gridCalls, [], 'js-layout never called getGridStyle on a table tree');
  const callsAfterPass1 = pseudoCalls.length;

  const r2 = e.layoutTree(root, opts);
  assert.equal(r2, r1, 'same hook functions hit cache');
  assert.deepEqual(gridCalls, [], 'cache hit did not consult getGridStyle');
  assert.equal(pseudoCalls.length, callsAfterPass1, 'cache hit added zero getPseudoStyle calls');

  // Fresh wrapper functions returning identical recorded results also hit without extra calls beyond recorded ones.
  const e2 = createLayoutEngine();
  e2.layoutTree(root, opts);
  const pseudoCallsBefore = pseudoCalls.length;
  const r3 = e2.layoutTree(root, {
    ...opts,
    getGridStyle: (node) => getGridStyle(node),
    getPseudoStyle: (node, pseudo) => getPseudoStyle(node, pseudo),
  });
  assert.equal(r3.nodes.get(root).w, r1.nodes.get(root).w);
  assert.ok(pseudoCalls.length - pseudoCallsBefore <= callsAfterPass1 * 2, 'replay bounded by recorded calls');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { charMeasurer } from './helpers.mjs';
import './helpers.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';

// M1044 (layengrect): engine.mjs result cache + per-result box lookup.
// The survey reported layoutBoxes() carrying non-zero rects while
// getLayoutBox(liveDocEl) returned null, and layoutCount staying 1 after
// dynamic mutations. engine.mjs caches the last successful pass per engine
// instance, keyed on node identity/topology + all 128 StyleRecord v2 words +
// text content + style side fields + transform side-table values + viewport +
// recorded hook calls, and resolves getLayoutBox()/layoutOf() against the same
// lastResult.nodes Map that layoutBoxes() snapshots (object identity first,
// unique nodeId only for pure id tokens).

const rowCache = new Map();

function makeV2Row(styleSpec = {}, fresh = false) {
  const declarations = {};
  for (const [key, value] of Object.entries(styleSpec)) {
    if (value === undefined || value === null) continue;
    const cssName = key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
    declarations[cssName] = typeof value === 'number' && key !== 'lineHeight' ? `${value}px` : String(value);
  }
  const cacheKey = JSON.stringify(declarations);
  if (!fresh && rowCache.has(cacheKey)) return rowCache.get(cacheKey);
  const harness = createKernelTestHarness([{ selector: 'div', declarations }]);
  let row;
  try {
    const dummy = { nodeType: 1, tagName: 'DIV', className: '', childNodes: [], attributes: {}, style: {} };
    harness.resolveTree(dummy, { viewport: { width: 800, height: 600 } });
    row = harness.getStyleRecordV2(dummy);
  } finally {
    harness.dispose();
  }
  if (fresh) return new Uint32Array(row);
  rowCache.set(cacheKey, row);
  return row;
}

function el(styleSpec = {}, children = [], extra = {}) {
  return Object.assign({ tag: 'DIV', nodeType: 1, children, _spec: { ...styleSpec }, record: makeV2Row(styleSpec) }, extra);
}

function text(value, styleSpec = {}) {
  return { type: 'text', nodeType: 3, tagName: '#TEXT', text: value, textContent: value, children: [], _spec: { ...styleSpec }, record: makeV2Row(styleSpec) };
}

function setWidth(node, px) {
  node._spec = { ...node._spec, width: px };
  node.record = makeV2Row(node._spec, true);
}

test('M1044 unchanged inputs reuse cached layout: same Map identity, layoutPasses frozen', () => {
  const engine = createLayoutEngine();
  const child = el({ width: 50, height: 20 });
  const root = el({ width: 100 }, [child]);
  const opts = { getStyleRecord: (n) => n.record, viewport: { width: 100, height: 100 } };
  const r1 = engine.layoutTree(root, opts);
  assert.equal(r1.nodes.get(child).w, 50);
  assert.equal(r1.stats.layoutPasses, 1);
  const r2 = engine.layoutTree(root, opts);
  assert.equal(r2, r1, 'cache hit returns the same result object');
  assert.equal(r2.nodes, r1.nodes, 'nodes Map identity is stable across hits');
  assert.equal(r2.nodes.get(child), r1.nodes.get(child), 'box identity is stable across hits');
  const stats = engine.getStats();
  assert.equal(stats.layoutPasses, 1, 'underlying JS layout did not rerun');
  assert.equal(stats.cacheHits, 1);
  assert.equal(stats.cacheMisses, 1);
});

test('M1044 value-equal fresh call options still hit (viewport by value, fresh record objects by words)', () => {
  const engine = createLayoutEngine();
  const child = el({ width: 50, height: 20 });
  const root = el({ width: 100 }, [child]);
  const getter = (n) => n.record;
  const r1 = engine.layoutTree(root, { getStyleRecord: getter, viewport: { width: 100, height: 100 } });
  const r2 = engine.layoutTree(root, { getStyleRecord: getter, viewport: { width: 100, height: 100 } });
  assert.equal(r2.nodes, r1.nodes, 'fresh viewport object with equal values hits');
  // A getter that interns a brand-new record object per call with identical words.
  const dyn = (n) => (n === child ? makeV2Row({ width: 50, height: 20 }, true) : n.record);
  const r3 = engine.layoutTree(root, { getStyleRecord: dyn, viewport: { width: 100, height: 100 } });
  assert.equal(r3.nodes, r1.nodes, 'word-equal records hit regardless of getter/record identity');
  const r4 = engine.layoutTree(root, { getStyleRecord: dyn, viewport: { width: 100, height: 100 } });
  assert.equal(r4.nodes, r3.nodes, 'word-equal fresh records keep hitting');
  assert.equal(engine.getStats().layoutPasses, 1);
});

test('M1044 width mutation dirties the cache and getLayoutBox reflects the new rect immediately', () => {
  const engine = createLayoutEngine();
  const child = el({ width: 50, height: 20 });
  const root = el({ width: 200 }, [child]);
  const opts = { getStyleRecord: (n) => n.record, viewport: { width: 200, height: 100 } };
  const r1 = engine.layoutTree(root, opts);
  assert.equal(r1.nodes.get(child).w, 50);
  assert.equal(engine.getLayoutBox(child).w, 50);
  setWidth(child, 80);
  // Before any relayout the lookup still answers from the last pass (stale by design).
  assert.equal(engine.getLayoutBox(child).w, 50, 'no relayout yet: last-pass box is served');
  const r2 = engine.layoutTree(root, opts);
  assert.notEqual(r2.nodes, r1.nodes, 'width change reruns layout');
  assert.equal(r2.nodes.get(child).w, 80);
  assert.equal(engine.getLayoutBox(child).w, 80, 'lookup reflects updated rect right after the pass');
  assert.equal(engine.layoutBoxes().get(child).w, 80);
  assert.equal(engine.getStats().layoutPasses, 2);
});

test('M1044 text mutation dirties the cache and the text box updates', () => {
  const engine = createLayoutEngine();
  const t = text('ab');
  const root = el({ width: 200 }, [t]);
  const opts = {
    getStyleRecord: (n) => n.record,
    viewport: { width: 200, height: 100 },
    measureTextRun: charMeasurer(10, 20),
  };
  const r1 = engine.layoutTree(root, opts);
  assert.equal(r1.nodes.get(t).w, 20);
  const hit = engine.layoutTree(root, opts);
  assert.equal(hit.nodes, r1.nodes, 'unchanged text hits');
  t.text = 'abcdefgh';
  const r2 = engine.layoutTree(root, opts);
  assert.notEqual(r2.nodes, r1.nodes, 'text change reruns layout');
  assert.equal(r2.nodes.get(t).w, 80);
  assert.equal(engine.getLayoutBox(t).w, 80);
  assert.equal(engine.getStats().layoutPasses, 2);
});

test('M1044 textContent-form text nodes are tracked too (getNodeText precedence)', () => {
  const engine = createLayoutEngine();
  const t = { type: 'text', nodeType: 3, tagName: '#TEXT', text: 'ab', textContent: 'ab', children: [], _spec: {}, record: makeV2Row({}) };
  const root = el({ width: 200 }, [t]);
  const opts = {
    getStyleRecord: (n) => n.record,
    viewport: { width: 200, height: 100 },
    measureTextRun: charMeasurer(10, 20),
  };
  const r1 = engine.layoutTree(root, opts);
  assert.equal(r1.nodes.get(t).w, 20);
  t.text = 'abcdef';
  t.textContent = 'abcdef';
  const r2 = engine.layoutTree(root, opts);
  assert.notEqual(r2.nodes, r1.nodes);
  assert.equal(r2.nodes.get(t).w, 60);
  assert.equal(engine.getLayoutBox(t).w, 60);
});

test('M1044 getLayoutBox/layoutBoxes/layoutOf agree for every laid-out node and never miss', () => {
  const engine = createLayoutEngine();
  const t = text('hi');
  const child = el({ width: 50, height: 20 }, [t]);
  const root = el({ width: 100 }, [child]);
  const opts = {
    getStyleRecord: (n) => n.record,
    viewport: { width: 100, height: 100 },
    measureTextRun: charMeasurer(10, 20),
  };
  assert.equal(engine.getLayoutBox(root), null, 'before any pass: null');
  assert.equal(engine.layoutBoxes().size, 0, 'before any pass: empty Map');
  const res = engine.layoutTree(root, opts);
  const boxes = engine.layoutBoxes();
  for (const node of [root, child, t]) {
    const viaGet = engine.getLayoutBox(node);
    const viaLayoutOf = engine.layoutOf(node);
    assert.ok(viaGet, `getLayoutBox hit for ${node.tag || 'text'}`);
    assert.equal(viaGet, res.nodes.get(node), 'lookup returns the laid-out box object');
    assert.equal(viaLayoutOf, viaGet, 'layoutOf alias agrees');
    assert.equal(boxes.get(node), viaGet, 'layoutBoxes Map agrees with getLayoutBox');
  }
  assert.equal(engine.getLayoutBox({ nodeId: 987654 }), null, 'unknown nodeId has no box');
  assert.equal(engine.getLayoutBox(null), null);
  assert.equal(engine.getLayoutBox(undefined), null);
  assert.equal(engine.getLayoutBox({}), null, 'detached stranger object has no box');
});

test('M1044 integer nodeId aliases resolve to the canonical laid-out node', () => {
  const engine = createLayoutEngine();
  const child = el({ width: 50, height: 20 });
  child.nodeId = 7;
  const root = el({ width: 100 }, [child]);
  const opts = { getStyleRecord: (n) => n.record, viewport: { width: 100, height: 100 } };
  engine.layoutTree(root, opts);
  const alias = { nodeId: 7 };
  assert.equal(engine.getLayoutBox(alias).w, 50, 'nodeId alias hits the canonical box');
  assert.equal(engine.getLayoutBox(alias), engine.getLayoutBox(child));
  assert.equal(engine.layoutBoxes().get(child).w, 50);
  assert.equal(engine.layoutBoxes().get(alias), undefined, 'fresh alias objects are not Map keys; getLayoutBox is the alias path');
});

test('M1044 viewport mutation (same options object) reruns; equal fresh viewport hits', () => {
  const engine = createLayoutEngine();
  const child = el({ height: 20 });
  const root = el({}, [child]);
  const opts = { getStyleRecord: (n) => n.record, viewport: { width: 100, height: 100 } };
  const r1 = engine.layoutTree(root, opts);
  assert.equal(r1.nodes.get(child).w, 100);
  opts.viewport.width = 200;
  const r2 = engine.layoutTree(root, opts);
  assert.notEqual(r2.nodes, r1.nodes, 'mutated viewport object invalidates');
  assert.equal(r2.nodes.get(child).w, 200);
  const r3 = engine.layoutTree(root, {
    getStyleRecord: opts.getStyleRecord,
    viewport: { width: 200, height: 100 },
  });
  assert.equal(r3.nodes, r2.nodes, 'fresh viewport with equal values hits');
  assert.equal(engine.getStats().layoutPasses, 2);
});

test('M1044 child-list mutation reruns and newly added nodes are lookup-visible', () => {
  const engine = createLayoutEngine();
  const c1 = el({ width: 40, height: 10 });
  const root = el({ width: 100 }, [c1]);
  const opts = { getStyleRecord: (n) => n.record, viewport: { width: 100, height: 100 } };
  const r1 = engine.layoutTree(root, opts);
  assert.equal(engine.layoutTree(root, opts).nodes, r1.nodes);
  const c2 = el({ width: 40, height: 10 });
  root.children.push(c2);
  const r2 = engine.layoutTree(root, opts);
  assert.notEqual(r2.nodes, r1.nodes);
  assert.ok(r2.nodes.has(c2), 'added child laid out');
  assert.equal(r2.nodes.get(root).h, 20);
  assert.equal(engine.getLayoutBox(c2).w, 40, 'added connected node never misses after the pass');
  assert.equal(engine.getStats().layoutPasses, 2);
});

test('M1044 alternating roots: single-slot cache misses per switch and lookups track the last pass', () => {
  const engine = createLayoutEngine();
  const a = el({ width: 50, height: 20 });
  const ra = el({ width: 100 }, [a]);
  const b = el({ width: 30, height: 10 });
  const rb = el({ width: 100 }, [b]);
  const opts = { getStyleRecord: (n) => n.record, viewport: { width: 100, height: 100 } };
  engine.layoutTree(ra, opts);
  engine.layoutTree(rb, opts);
  const ra2 = engine.layoutTree(ra, opts);
  assert.equal(ra2.nodes.get(a).w, 50);
  assert.equal(engine.getStats().layoutPasses, 3, 'A,B,A each rerun (single-slot cache)');
  assert.equal(engine.getLayoutBox(b), null, 'previous tree nodes are not served after a root switch');
  assert.equal(engine.getLayoutBox(a).w, 50);
});

test('M1044 non-empty dirtyNodes forces a rerun even when fingerprints match', () => {
  const engine = createLayoutEngine();
  const child = el({ width: 50, height: 20 });
  const root = el({ width: 100 }, [child]);
  const opts = { getStyleRecord: (n) => n.record, viewport: { width: 100, height: 100 } };
  const r1 = engine.layoutTree(root, opts);
  const r2 = engine.layoutTree(root, { ...opts, dirtyNodes: [child] });
  assert.notEqual(r2.nodes, r1.nodes, 'dirty hint bypasses the cache');
  assert.deepEqual([...r2.nodes.values()], [...r1.nodes.values()], 'geometry identical, only identity differs');
  assert.equal(engine.getStats().layoutPasses, 2);
  assert.equal(engine.getStats().dirtyForced, 1);
  const r3 = engine.layoutTree(root, { ...opts, dirtyNodes: [] });
  assert.equal(r3.nodes, r2.nodes, 'empty dirtyNodes does not force');
});

test('M1044 invalidateCache clears lookups and forces the next pass to rerun', () => {
  const engine = createLayoutEngine();
  const child = el({ width: 50, height: 20 });
  const root = el({ width: 100 }, [child]);
  const opts = { getStyleRecord: (n) => n.record, viewport: { width: 100, height: 100 } };
  const r1 = engine.layoutTree(root, opts);
  assert.equal(engine.getLayoutBox(child).w, 50);
  setWidth(child, 66);
  assert.equal(engine.getLayoutBox(child).w, 50, 'stale until relayout (documented)');
  engine.invalidateCache();
  assert.equal(engine.getLayoutBox(child), null, 'after invalidate: no box served');
  assert.equal(engine.layoutBoxes().size, 0);
  const r2 = engine.layoutTree(root, opts);
  assert.notEqual(r2.nodes, r1.nodes);
  assert.equal(r2.nodes.get(child).w, 66);
  assert.equal(engine.getLayoutBox(child).w, 66);
});

test('M1044 measurer identity change reruns; same-function closure state is served stale until forced', () => {
  const engine = createLayoutEngine();
  const t = text('ab');
  const root = el({ width: 200 }, [t]);
  let w = 20;
  const measurer = () => ({ width: w, height: 20 });
  const opts = {
    getStyleRecord: (n) => n.record,
    viewport: { width: 200, height: 100 },
    measureTextRun: measurer,
  };
  const r1 = engine.layoutTree(root, opts);
  assert.equal(r1.nodes.get(t).w, 20);
  w = 99;
  const stale = engine.layoutTree(root, opts);
  assert.equal(stale.nodes, r1.nodes, 'identical measurer function: cache serves the last pass');
  assert.equal(stale.nodes.get(t).w, 20, 'closure-state changes are invisible to the fingerprint (documented)');
  const forced = engine.layoutTree(root, { ...opts, dirtyNodes: [t] });
  assert.equal(forced.nodes.get(t).w, 99, 'dirtyNodes forces re-measure with current closure state');
  const swapped = engine.layoutTree(root, { ...opts, measureTextRun: () => ({ width: 44, height: 20 }) });
  assert.notEqual(swapped.nodes, forced.nodes, 'measurer identity change reruns');
  assert.equal(swapped.nodes.get(t).w, 44);
});

test('M1044 pseudo hooks: per-call suppression reruns, engine defaults hit, closure-value changes need dirtyNodes', () => {
  const engine = createLayoutEngine({
    getPseudoStyle: (node, pseudo) => (pseudo === '::before' ? { style: makeV2Row({ display: 'block', width: 30, height: 20 }), content: 'XY' } : null),
  });
  const root = el({ width: 100 }, []);
  const opts = {
    getStyleRecord: (n) => n.record,
    viewport: { width: 100, height: 50 },
    measureTextRun: charMeasurer(10, 20),
  };
  const r1 = engine.layoutTree(root, opts);
  assert.equal(r1.pseudos.size, 1);
  assert.equal(r1.nodes.get(root).h, 20);
  assert.equal(engine.layoutTree(root, opts).nodes, r1.nodes, 'unchanged pseudo setup hits');
  const suppressed = engine.layoutTree(root, { ...opts, getPseudoStyle: () => null });
  assert.notEqual(suppressed.nodes, r1.nodes, 'hook identity change reruns');
  assert.equal(suppressed.pseudos.size, 0);
  assert.equal(suppressed.nodes.get(root).h, 0);
  const restored = engine.layoutTree(root, opts);
  assert.equal(restored.pseudos.size, 1);
  assert.equal(engine.getStats().layoutPasses, 3);

  // Same hook function, changed closure value: invisible until forced.
  let pw = 30;
  const engine2 = createLayoutEngine({
    getPseudoStyle: (node, pseudo) => (pseudo === '::before' ? { style: makeV2Row({ display: 'block', width: pw, height: 20 }, true), content: 'XY' } : null),
  });
  const root2 = el({ width: 100 }, []);
  const opts2 = { getStyleRecord: (n) => n.record, viewport: { width: 100, height: 50 } };
  const p1 = engine2.layoutTree(root2, opts2);
  assert.equal([...p1.pseudos.get(root2).values()][0].w, 30);
  pw = 55;
  const pStale = engine2.layoutTree(root2, opts2);
  assert.equal(pStale.nodes, p1.nodes, 'closure-value change alone hits the cache (documented)');
  const pForced = engine2.layoutTree(root2, { ...opts2, dirtyNodes: [root2] });
  assert.equal([...pForced.pseudos.get(root2).values()][0].w, 55, 'dirtyNodes picks up the new value');
});

test('M1044 svg viewBox attribute change reruns (attribute maps are fingerprinted)', () => {
  const engine = createLayoutEngine();
  const svg = el({}, [], {
    tag: 'svg',
    nodeType: 1,
    _tagLower: 'svg',
    _attrs: new Map([['viewBox', '0 0 24 24']]),
    getAttribute(name) {
      const v = this._attrs.get(name);
      return v === undefined ? null : v;
    },
  });
  const root = el({ width: 800 }, [svg]);
  const opts = { getStyleRecord: (n) => n.record, viewport: { width: 800, height: 600 } };
  const r1 = engine.layoutTree(root, opts);
  assert.equal(r1.nodes.get(svg).w, 24);
  assert.equal(engine.layoutTree(root, opts).nodes, r1.nodes, 'unchanged viewBox hits');
  svg._attrs.set('viewBox', '0 0 48 24');
  const r2 = engine.layoutTree(root, opts);
  assert.notEqual(r2.nodes, r1.nodes, 'viewBox change reruns');
  assert.equal(r2.nodes.get(svg).w, 48);
  assert.equal(engine.getLayoutBox(svg).w, 48);
});

test('M1044 layoutPseudos/layoutSticky route through the same cache', () => {
  const engine = createLayoutEngine();
  const child = el({ width: 50, height: 20 });
  const root = el({ width: 100 }, [child]);
  const opts = { getStyleRecord: (n) => n.record, viewport: { width: 100, height: 100 } };
  const r1 = engine.layoutTree(root, opts);
  const pseudos = engine.layoutPseudos(root, opts);
  assert.equal(pseudos, r1.pseudos, 'layoutPseudos serves the cached pass pseudos Map');
  const sticky = engine.layoutSticky(root, opts);
  assert.equal(sticky, r1.sticky, 'layoutSticky serves the cached pass sticky Map');
  assert.equal(engine.getStats().layoutPasses, 1, 'side queries did not rerun layout');
  assert.equal(engine.getLayoutBox(child).w, 50);
});

test('M1272 fresh style parts compare: cache parity, mutation negatives and alias-key prefilter', () => {
  const m2 = { marginRight: '2px' };
  const m1 = { marginTop: '3px', margins: m2 };
  const plain = {
    aspectRatio: '16 / 9',
    'aspect-ratio': '4 / 3',
    verticalAlign: 'middle',
    order: NaN,
    marginTop: '4px',
    cssText: 'padding: 1px',
    margins: m1,
    getPropertyValue(prop) {
      if (prop === 'margin-left') return '6px';
      if (prop === 'vertical-align') return '  ';
      return '';
    },
  };
  const u32 = new Uint32Array(128);
  for (let i = 0; i < 128; i++) u32[i] = i + 1;
  u32.marginLeft = '5px';

  const child = el({ width: 60, height: 20 }, [], { style: plain });
  const root = el({ width: 200, height: 100 }, [child], { style: u32 });
  const engine = createLayoutEngine();
  try {
    const opts = {
      getStyleRecord: (n) => n.record || null,
      viewport: { width: 800, height: 600 },
      measureTextRun: charMeasurer,
    };
    const r1 = engine.layoutTree(root, opts);
    const r2 = engine.layoutTree(root, opts);
    assert.equal(r2, r1, 'clean unchanged style sources hit result cache via fresh compare');

    plain.marginTop = '9px';
    const r3 = engine.layoutTree(root, opts);
    assert.notEqual(r3, r1, 'in-place marginTop edit invalidates memoized style parts');
    assert.ok(r3.nodes.get(root), 'root box present after invalidation');

    plain.marginTop = '4px';
    const r4 = engine.layoutTree(root, opts);
    assert.notEqual(r4, r3, 'reverted value differs from cached 9px parts');
    assert.deepEqual([r4.nodes.get(root).w, r4.nodes.get(root).h], [r1.nodes.get(root).w, r1.nodes.get(root).h]);

    plain[' MarginLeft '] = '11px';
    const r5 = engine.layoutTree(root, opts);
    assert.notEqual(r5, r4, 'whitespace-padded margin alias add is detected by own-key scan');

    m2.marginRight = '12px';
    const r6 = engine.layoutTree(root, opts);
    assert.notEqual(r6, r5, 'nested margins grandchild mutation invalidates');
    m2.marginRight = '2px';
    delete plain[' MarginLeft '];

    u32.marginLeft = '15px';
    const r7 = engine.layoutTree(root, { ...opts, dirtyNodes: [root] });
    assert.ok(r7.nodes.size === r1.nodes.size, 'typed-array expando style still layouts cleanly');
    assert.equal(engine.getLayoutBox(child) !== undefined, true);

    let reads = 0;
    const prox = new Proxy({ aspectRatio: '1 / 1', marginTop: '3px', cssText: '', margins: { marginLeft: '2px' } }, {
      get(t, k, r) {
        if (typeof k === 'string' && !k.startsWith('gp:')) reads++;
        return Reflect.get(t, k, r);
      },
    });
    const e2 = createLayoutEngine();
    try {
      const c = el({ width: 40, height: 20 }, [], { style: prox });
      const rt = el({ width: 100, height: 80 }, [c]);
      const o2 = { getStyleRecord: (n) => n.record || null, viewport: { width: 200, height: 200 } };
      const a = e2.layoutTree(rt, o2);
      assert.equal(e2.layoutTree(rt, o2), a, 'Proxy style source hits on clean repeat');
      reads = 0;
      e2.layoutTree(rt, o2);
      assert.ok(reads > 0 && reads < 500, `Proxy get reads stay bounded (${reads})`);
      prox.marginTop = '8px';
      assert.notEqual(e2.layoutTree(rt, o2), a, 'Proxy trap value mutation invalidates fresh compare');
    } finally {
      e2.dispose();
    }
  } finally {
    engine.dispose();
  }
});

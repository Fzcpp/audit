// M1308: air-layout engine viewport relayout invalidation.
//
// The engine caches the last layout pass (M1044). A viewport width/height
// change on an otherwise unchanged tree must miss that cache so percentage,
// vw/vh and flex-wrap geometry re-resolves against the new size; an
// identical viewport with unchanged inputs may (and does) hit. Scroll
// aliases ({scrollLeft, scrollTop}), dpr, in-place viewport mutation and
// engine-level viewport defaults participate in the same reuse key.
//
// Pure Node, self-contained helpers (style records built directly via the
// air-contracts writers; no shared fixture edits).
import './wasm-default.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import {
  DISPLAY,
  FLEX_WRAP,
  STYLE_U32,
  UNIT,
  createStyleRecord,
  writeStyleF32,
  writeStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';

function len(spec) {
  if (typeof spec === 'number') return { u: UNIT.PX, v: spec };
  const s = String(spec).trim().toLowerCase();
  if (s === 'auto') return { u: UNIT.AUTO, v: 0 };
  if (s.endsWith('%')) return { u: UNIT.PCT, v: Number(s.slice(0, -1)) };
  if (s.endsWith('vw')) return { u: UNIT.VW, v: Number(s.slice(0, -2)) };
  if (s.endsWith('vh')) return { u: UNIT.VH, v: Number(s.slice(0, -2)) };
  if (s.endsWith('px')) return { u: UNIT.PX, v: Number(s.slice(0, -2)) };
  return { u: UNIT.PX, v: Number(s) };
}

function makeStyle(spec = {}) {
  const rec = createStyleRecord();
  for (const [prop, key] of [['width', 'WIDTH'], ['height', 'HEIGHT']]) {
    if (spec[prop] === undefined) continue;
    const { u, v } = len(spec[prop]);
    writeStyleU32(rec, STYLE_U32[`${key}_U`], u);
    writeStyleF32(rec, STYLE_U32[`${key}_V`], v);
  }
  if (spec.display === 'flex') writeStyleU32(rec, STYLE_U32.DISPLAY, DISPLAY.FLEX);
  if (spec.flexWrap === 'wrap') writeStyleU32(rec, STYLE_U32.FLEX_WRAP, FLEX_WRAP.WRAP);
  return rec;
}

function el(styleSpec, children = []) {
  return { tag: 'DIV', nodeType: 1, children, childNodes: children, record: makeStyle(styleSpec) };
}

function textNode(value) {
  return { type: 'text', text: value, record: makeStyle({}) };
}

const getStyleRecord = (node) => (node && node.record ? node.record : null);
const optsAt = (width, height, extra = {}) => ({ getStyleRecord, viewport: { width, height }, ...extra });

test('M1308 width resize: 50% child of an auto-width root follows the new viewport width', () => {
  const child = el({ width: '50%', height: 10 });
  const root = el({}, [child]);
  const engine = createLayoutEngine();

  const r1 = engine.layoutTree(root, optsAt(1000, 900));
  assert.equal(r1.nodes.get(root).w, 1000, 'root fills the 1000px viewport');
  assert.equal(r1.nodes.get(child).w, 500, '50% of 1000');

  const r2 = engine.layoutTree(root, optsAt(800, 900));
  assert.notEqual(r2, r1, 'viewport width change misses the cache');
  assert.equal(r2.nodes.get(root).w, 800, 'root fills the 800px viewport');
  assert.equal(r2.nodes.get(child).w, 400, '50% of 800, not the stale 500');
  assert.equal(engine.getLayoutBox(child).w, 400, 'box lookup follows the new pass');
  assert.equal(engine.getStats().layoutPasses, 2);
  assert.equal(engine.getStats().cacheHits, 0);

  // Resizing back recomputes again (single-entry cache): still correct.
  const r3 = engine.layoutTree(root, optsAt(1000, 900));
  assert.equal(r3.nodes.get(child).w, 500, 'back at 1000 the child is 500 again');
  assert.equal(engine.getStats().layoutPasses, 3);
});

test('M1308 identical viewport + unchanged inputs reuses the cached pass', () => {
  const child = el({ width: '50%', height: 10 });
  const root = el({}, [child]);
  const engine = createLayoutEngine();

  const r1 = engine.layoutTree(root, optsAt(1000, 900));
  const r2 = engine.layoutTree(root, optsAt(1000, 900));
  assert.equal(r2, r1, 'same viewport returns the identical cached result');
  assert.equal(r2.nodes, r1.nodes, 'nodes Map identity is stable across hits');
  assert.equal(engine.getStats().layoutPasses, 1, 'no extra layout pass ran');
  assert.equal(engine.getStats().cacheHits, 1);
});

test('M1308 height resize: percentage height chain and vh units follow the new viewport height', () => {
  const pctChild = el({ width: 10, height: '50%' });
  const pctRoot = el({ width: 200, height: '100%' }, [pctChild]);
  const engine = createLayoutEngine();

  const h1 = engine.layoutTree(pctRoot, optsAt(1000, 900));
  assert.equal(h1.nodes.get(pctRoot).h, 900, '100% of the 900px viewport height');
  assert.equal(h1.nodes.get(pctChild).h, 450, '50% of 900');

  const h2 = engine.layoutTree(pctRoot, optsAt(1000, 600));
  assert.notEqual(h2, h1, 'viewport height change misses the cache');
  assert.equal(h2.nodes.get(pctRoot).h, 600);
  assert.equal(h2.nodes.get(pctChild).h, 300, '50% of 600, not the stale 450');

  // Direct vw/vh slots: width tracks viewport width, height tracks height.
  const unitChild = el({ width: '50vw', height: '50vh' });
  const unitRoot = el({ width: 200, height: 200 }, [unitChild]);
  const e2 = createLayoutEngine();
  const u1 = e2.layoutTree(unitRoot, optsAt(1000, 900));
  assert.equal(u1.nodes.get(unitChild).w, 500, '50vw of 1000');
  assert.equal(u1.nodes.get(unitChild).h, 450, '50vh of 900');
  const u2 = e2.layoutTree(unitRoot, optsAt(800, 600));
  assert.notEqual(u2, u1);
  assert.equal(u2.nodes.get(unitChild).w, 400, '50vw of 800');
  assert.equal(u2.nodes.get(unitChild).h, 300, '50vh of 600');
});

test('M1308 flex-wrap: rows re-wrap when the viewport shrinks', () => {
  const kids = [el({ width: 300, height: 10 }), el({ width: 300, height: 10 }), el({ width: 300, height: 10 })];
  const root = el({ display: 'flex', flexWrap: 'wrap' }, kids);
  const engine = createLayoutEngine();
  const ys = (res) => kids.map((k) => res.nodes.get(k).y);

  const r1 = engine.layoutTree(root, optsAt(1000, 900));
  assert.deepEqual(ys(r1), [0, 0, 0], '900px of items fit one 1000px row');

  const r2 = engine.layoutTree(root, optsAt(800, 900));
  assert.notEqual(r2, r1, 'shrink misses the cache');
  assert.deepEqual(ys(r2), [0, 0, 10], 'third item wraps at 800px');

  const r3 = engine.layoutTree(root, optsAt(500, 900));
  assert.deepEqual(ys(r3), [0, 10, 20], 'one item per row at 500px');
  assert.equal(engine.getStats().layoutPasses, 3);
});

test('M1308 in-place viewport mutation invalidates (same object, new width)', () => {
  const child = el({ width: '50%', height: 10 });
  const root = el({}, [child]);
  const engine = createLayoutEngine();
  const viewport = { width: 1000, height: 900 };

  const r1 = engine.layoutTree(root, { getStyleRecord, viewport });
  assert.equal(r1.nodes.get(child).w, 500);

  viewport.width = 800; // host mutated its live viewport object
  const r2 = engine.layoutTree(root, { getStyleRecord, viewport });
  assert.notEqual(r2, r1, 'mutated viewport object misses the cache');
  assert.equal(r2.nodes.get(child).w, 400, '50% of the mutated 800');
});

test('M1308 scroll aliases normalize into the reuse key (scrollTop === scrollY)', () => {
  const child = el({ width: 40, height: 20 });
  const root = el({ width: 200 }, [child]);
  const engine = createLayoutEngine();
  const at = (viewport) => ({ getStyleRecord, viewport });

  const r1 = engine.layoutTree(root, at({ width: 200, height: 100, scrollY: 0 }));
  // Same canonical scroll expressed via the alias: still a hit.
  const hit = engine.layoutTree(root, at({ width: 200, height: 100, scrollY: 0, scrollTop: 50 }));
  assert.equal(hit, r1, 'canonical scrollY wins over the scrollTop alias');
  assert.equal(engine.getStats().layoutPasses, 1);

  // Alias-only scroll change must miss (previously the alias was dropped
  // from the snapshot and the stale pass was served).
  const r2 = engine.layoutTree(root, at({ width: 200, height: 100, scrollTop: 50 }));
  assert.notEqual(r2, r1, 'scrollTop-only change misses the cache');
  assert.equal(engine.getStats().layoutPasses, 2);

  // The same offset via the canonical field hits the alias-keyed entry.
  const r3 = engine.layoutTree(root, at({ width: 200, height: 100, scrollY: 50 }));
  assert.equal(r3, r2, 'scrollY:50 matches the normalized scrollTop:50 key');
  assert.equal(engine.getStats().layoutPasses, 2);
  assert.equal(engine.getStats().cacheHits, 2);
});

test('M1308 dpr change invalidates the cached pass', () => {
  const child = el({ width: 40, height: 20 });
  const root = el({ width: 200 }, [child]);
  const engine = createLayoutEngine();

  const r1 = engine.layoutTree(root, optsAt(200, 100, { viewport: { width: 200, height: 100, dpr: 1 } }));
  const r2 = engine.layoutTree(root, optsAt(200, 100, { viewport: { width: 200, height: 100, dpr: 2 } }));
  assert.notEqual(r2, r1, 'dpr is part of the reuse key (assembly sameViewport parity)');
  assert.equal(engine.getStats().layoutPasses, 2);
  assert.equal(engine.getStats().cacheHits, 0);
});

test('M1308 engine-level viewport default backfills per-call omissions and keys the cache', () => {
  const child = el({ width: '50%', height: 10 });
  const root = el({}, [child]);
  const engine = createLayoutEngine({ viewport: { width: 1000, height: 900 } });

  // No per-call viewport: the engine default lays out instead of throwing.
  const r1 = engine.layoutTree(root, { getStyleRecord });
  assert.equal(r1.nodes.get(child).w, 500, '50% of the engine-level 1000px viewport');

  // Identical omission hits against the same engine-level key.
  const r2 = engine.layoutTree(root, { getStyleRecord });
  assert.equal(r2, r1, 'unchanged engine viewport + inputs hit');
  assert.equal(engine.getStats().layoutPasses, 1);

  // Per-call viewport wins over the engine default and re-keys the cache.
  const r3 = engine.layoutTree(root, optsAt(800, 900));
  assert.notEqual(r3, r1);
  assert.equal(r3.nodes.get(child).w, 400, 'per-call 800px viewport overrides the default');

  // Dropping back to the engine default recomputes at 1000 again.
  const r4 = engine.layoutTree(root, { getStyleRecord });
  assert.equal(r4.nodes.get(child).w, 500, 'engine default 1000px drives layout again');
  assert.equal(engine.getStats().layoutPasses, 3);
});

test('M1308 dirty tree at the same viewport still recomputes (dirtyNodes forces a pass)', () => {
  const t = textNode('abcd');
  const root = el({ width: 200 }, [t]);
  let w = 20;
  const measureTextRun = () => ({ width: w, height: 20 });
  const engine = createLayoutEngine();

  const r1 = engine.layoutTree(root, optsAt(200, 100, { measureTextRun }));
  assert.equal(r1.nodes.get(t).w, 20);
  assert.equal(engine.layoutTree(root, optsAt(200, 100, { measureTextRun })), r1, 'unchanged inputs hit');

  w = 99; // measurer closure state changed; only dirtyNodes can signal it
  const r2 = engine.layoutTree(root, optsAt(200, 100, { measureTextRun, dirtyNodes: new Set([t]) }));
  assert.notEqual(r2, r1, 'dirtyNodes forces a fresh pass at the same viewport');
  assert.equal(r2.nodes.get(t).w, 99, 'new measurement is laid out');
  assert.equal(engine.getStats().layoutPasses, 2);
  assert.equal(engine.getStats().dirtyForced, 1);
});

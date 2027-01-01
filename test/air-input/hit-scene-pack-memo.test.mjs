/**
 * HITSCENEMEMO — hit-core-adapter memoizes the packed HIT1 scene so an
 * unchanged DOM/tree/layout/style avoids the full-tree `packHit1` walk on
 * repeated pointer hit tests, while every mutation (append/remove, class,
 * inline style, transform, text, layout move, side-table edit) invalidates
 * the memo and yields hit results identical to the uncached baseline.
 *
 * Call counting uses `node:module` registerHooks (test-side only) to wrap the
 * real `packHit1` body; no public export is added to the modules under test.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const PACK_URL_FRAGMENT = '/src/air-input/hit1-pack.mjs';

const counter = { realPacks: 0 };
const hookHandle = registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(PACK_URL_FRAGMENT)) {
      const res = nextLoad(url, context);
      const source = String(res.source);
      const marker = 'export function packHit1(doc, options = {}) {';
      if (!source.includes(marker)) {
        throw new Error('hit-scene-pack-memo test: packHit1 marker not found');
      }
      const patched = source.replace(
        marker,
        'export function packHit1(doc, options = {}) { globalThis.__hitsceneMemoRealPacks = (globalThis.__hitsceneMemoRealPacks || 0) + 1;',
      );
      return { format: res.format, shortCircuit: true, source: patched };
    }
    return nextLoad(url, context);
  },
});

const { packHit1 } = await import('../../src/air-input/hit1-pack.mjs');
const { createHitCoreAdapter } = await import('../../src/air-input/hit-core-adapter.mjs');
const { loadCoreWasm } = await import('../../src/air-kernel-core/core-loader.mjs');
const { createVirtualDocument } = await import('../../src/air-vnode/document.mjs');
const inlineCore = await import('../../src/air-vnode/inline-core-adapter.mjs');

const CORE = loadCoreWasm({ bytes: readFileSync(join(ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm')), abi: 5 });
inlineCore.setInlineCoreAdapterProvider(inlineCore.createInlineCoreAdapter({ exports: CORE.exports, memory: CORE.memory }));

after(() => {
  hookHandle.deregister();
});

function realPackCount() {
  return globalThis.__hitsceneMemoRealPacks || 0;
}

function makeAdapter() {
  return createHitCoreAdapter({ core: CORE });
}

function makeScene() {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="wrap"><div id="a"></div><div id="b"></div></div>';
  const wrap = d.getElementById('wrap');
  const a = d.getElementById('a');
  const b = d.getElementById('b');
  const layout = new Map([
    [d.documentElement, { x: 0, y: 0, width: 300, height: 300 }],
    [wrap, { x: 0, y: 0, width: 200, height: 200 }],
    [a, { x: 10, y: 10, width: 50, height: 50 }],
    [b, { x: 30, y: 30, width: 50, height: 50 }],
  ]);
  const layoutOf = (n) => layout.get(n) || null;
  return { d, wrap, a, b, layout, layoutOf };
}

function makeOptions(s) {
  return { getLayoutOf: s.layoutOf };
}

function baselinePack(s, opts) {
  // Uncached baseline: the plain packHit1 export (hook counts this call).
  return packHit1(s.d, opts);
}

function topId(res) {
  return res && res.target ? res.target.id : null;
}

test('HITSCENEMEMO repeated hit tests with zero DOM changes skip the full packHit1 walk', () => {
  const adapter = makeAdapter();
  try {
    const s = makeScene();
    const opts = makeOptions(s);
    const input = { doc: s.d, x: 40, y: 40, ...opts };
    const before = realPackCount();
    const first = adapter.hitTestDocument(input);
    const afterFirst = realPackCount();
    assert.equal(topId(first), 'b');
    assert.equal(afterFirst - before, 1, 'first hit on a cold doc performs one real pack');

    for (let i = 0; i < 64; i += 1) {
      const res = adapter.hitTestDocument({ doc: s.d, x: 40 + (i % 3) * 0.2, y: 40, ...opts });
      assert.equal(topId(res), 'b', `repeat ${i}: same top target`);
    }
    assert.equal(realPackCount(), afterFirst, 'unchanged DOM never re-enters packHit1');
  } finally {
    adapter.dispose();
  }
});

test('HITSCENEMEMO setScene / testAt / collect stay on the memo path and keep identical results', () => {
  const adapter = makeAdapter();
  try {
    const s = makeScene();
    const opts = makeOptions(s);
    const before = realPackCount();
    const scene = adapter.setScene(s.d, opts);
    const afterSet = realPackCount();
    assert.equal(afterSet - before, 1, 'setScene packs once');
    assert.equal(scene.nodeCount, 6);
    const base = baselinePack(s, opts);
    const afterBaseline = realPackCount();
    assert.equal(afterBaseline - afterSet, 1, 'baselinePack performs exactly one real pack');
    assert.equal(base.fingerprint, scene.token, 'memo setScene token equals uncached baseline');

    const t1 = adapter.testAt(40, 40);
    const t2 = adapter.testAt(40, 40, { doc: s.d, ...opts });
    assert.equal(t1.target, s.b);
    assert.equal(t2.target, s.b);
    const hits = adapter.collectHitElementsAtPoint(s.d, 40, 40, opts);
    assert.deepEqual(hits.map((n) => n.id || n.nodeName), ['b', 'a', 'wrap', 'HTML'], 'collect returns the top-down hit chain');
    assert.equal(realPackCount(), afterBaseline, 'setScene/testAt/collect reuse the memoized scene');
  } finally {
    adapter.dispose();
  }
});

test('HITSCENEMEMO invalidation: child append/remove, class, style, transform, text, layout move', () => {
  const adapter = makeAdapter();
  try {
    const s = makeScene();
    const hit = (x, y) => adapter.hitTestDocument({ doc: s.d, x, y, getLayoutOf: s.layoutOf });
    assert.equal(topId(hit(40, 40)), 'b');

    // child append
    const c = s.d.createElement('div');
    c.id = 'c';
    s.wrap.appendChild(c);
    s.layout.set(c, { x: 35, y: 35, width: 10, height: 10 });
    assert.equal(topId(hit(40, 40)), 'c', 'appended child becomes the top hit');

    // child remove
    s.wrap.removeChild(c);
    assert.equal(topId(hit(40, 40)), 'b', 'removed child disappears');

    // inline style: display none
    s.b.style.display = 'none';
    assert.equal(topId(hit(40, 40)), 'a', 'display:none excludes the node');
    s.b.style.display = '';

    // inline style: visibility hidden
    s.b.style.visibility = 'hidden';
    assert.equal(topId(hit(40, 40)), 'a', 'visibility:hidden excludes the node');
    s.b.style.visibility = '';

    // inline style: pointer-events none
    s.b.style.pointerEvents = 'none';
    assert.equal(topId(hit(40, 40)), 'a', 'pointer-events:none falls through');
    s.b.style.pointerEvents = '';

    // transform: rotate b 45deg moves the (40,40) point off the rotated box corner
    s.b.style.transform = 'rotate(45deg)';
    assert.equal(topId(hit(31, 31)), 'a', 'rotated box no longer contains the corner point');
    s.b.style.transform = '';
    assert.equal(topId(hit(40, 40)), 'b');

    // hidden attribute
    s.b.hidden = true;
    assert.equal(topId(hit(40, 40)), 'a', 'hidden attribute excludes the node');
    s.b.hidden = false;

    // text change (text row set changes, element ordering unchanged)
    s.b.textContent = 'tick';
    assert.equal(topId(hit(40, 40)), 'b', 'text change keeps hit geometry valid');
    s.b.textContent = '';

    // class change
    s.b.className = 'pressed';
    assert.equal(topId(hit(40, 40)), 'b', 'class change keeps hit geometry valid');

    // layout move
    s.layout.set(s.b, { x: 100, y: 100, width: 50, height: 50 });
    assert.equal(topId(hit(40, 40)), 'a', 'moved box no longer covers the old point');
    assert.equal(topId(hit(110, 110)), 'b', 'moved box covers the new point');

    // every mutated state matches the uncached baseline pack
    const base = baselinePack(s, { getLayoutOf: s.layoutOf });
    const viaMemo = adapter.setScene(s.d, { getLayoutOf: s.layoutOf });
    assert.equal(viaMemo.token, base.fingerprint, 'mutated scene token equals uncached baseline');
  } finally {
    adapter.dispose();
  }
});

test('HITSCENEMEMO deepEqual hits against uncached baseline across repeated frames', () => {
  const adapter = makeAdapter();
  try {
    const s = makeScene();
    const opts = makeOptions(s);
    const points = [[40, 40], [15, 15], [150, 150], [5, 5], [105, 105]];
    for (let frame = 0; frame < 3; frame += 1) {
      if (frame === 1) s.b.style.transform = 'rotate(30deg)';
      if (frame === 2) s.layout.set(s.b, { x: 60, y: 70, width: 40, height: 40 });
      for (const [x, y] of points) {
        const viaAdapter = adapter.hitTestDocument({ doc: s.d, x, y, ...opts });
        // Uncached baseline: fresh adapter, cold memo per point.
        const cold = makeAdapter();
        try {
          const base = cold.hitTestDocument({ doc: s.d, x, y, ...opts });
          assert.deepEqual(
            viaAdapter ? { targetId: viaAdapter.target && viaAdapter.target.id, pathIds: viaAdapter.path.map((n) => n.id) } : null,
            base ? { targetId: base.target && base.target.id, pathIds: base.path.map((n) => n.id) } : null,
            `frame ${frame} point (${x},${y}) equals uncached baseline`,
          );
        } finally {
          cold.dispose();
        }
      }
    }
  } finally {
    adapter.dispose();
  }
});

test('HITSCENEMEMO side-table transform edit invalidates the cached transform row', () => {
  const adapter = makeAdapter();
  try {
    const d = createVirtualDocument();
    d.body.innerHTML = '<div id="t"></div>';
    const t = d.getElementById('t');
    const layout = new Map([
      [d.documentElement, { x: 0, y: 0, width: 200, height: 200 }],
      [t, { x: 50, y: 50, width: 40, height: 40 }],
    ]);
    const row = { matrix: [1, 0, 0, 1, 0, 0] };
    const transforms = [null, row];
    Object.defineProperty(t, 'style', {
      value: { transformRef: 1 }, writable: true, enumerable: true, configurable: true,
    });
    const layoutOf = (n) => layout.get(n) || null;
    let current = null;
    const getSideTables = () => current;
    current = { transforms };
    const hit = (x, y) => adapter.hitTestDocument({ doc: d, x, y, getLayoutOf: layoutOf, getSideTables });
    // Identity matrix ref: the point at (60, 60) hits t.
    assert.equal(topId(hit(60, 60)), 't');
    // Mutate the side-table row to translate 100px right: (60,60) misses now.
    row.matrix[4] = 100;
    assert.equal(topId(hit(60, 60)) || 'body', 'body', 'side-table row edit invalidates cached transform (no longer hits t)');
    assert.equal(topId(hit(160, 60)), 't', 'translated box hits at the new location');
  } finally {
    adapter.dispose();
  }
});

function makeSingleCard(optsExtra = {}, styleObj = {}) {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="card"></div>';
  const card = d.getElementById('card');
  Object.defineProperty(card, 'style', {
    value: styleObj, writable: true, enumerable: true, configurable: true,
  });
  const box = { x: 0, y: 0, width: 50, height: 50 };
  const layout = new Map([
    [d.documentElement, { x: 0, y: 0, width: 200, height: 200 }],
    [d.body, { x: 0, y: 0, width: 200, height: 200 }],
    [card, box],
  ]);
  const layoutOf = (n) => layout.get(n) || null;
  return { d, card, box, layout, layoutOf, opts: { getLayoutOf: layoutOf, ...optsExtra } };
}

function assertMemoEqualsFresh(adapter, d, points, extraOpts) {
  for (const [x, y] of points) {
    const memoRes = adapter.hitTestDocument({ doc: d, x, y, ...extraOpts });
    const cold = makeAdapter();
    try {
      const baseRes = cold.hitTestDocument({ doc: d, x, y, ...extraOpts });
      assert.deepEqual(memoRes, baseRes, `hit at (${x}, ${y}) matches fresh uncached adapter`);
      assert.equal(
        memoRes && memoRes.target ? memoRes.target : null,
        baseRes && baseRes.target ? baseRes.target : null,
        `target identity at (${x}, ${y}) matches uncached baseline`,
      );
    } finally {
      cold.dispose();
    }
  }
  const coldScene = makeAdapter();
  try {
    const memoInfo = adapter.setScene(d, extraOpts);
    const baseInfo = coldScene.setScene(d, extraOpts);
    assert.equal(memoInfo.token, baseInfo.token, 'packed HIT1 fingerprint matches uncached baseline');
  } finally {
    coldScene.dispose();
  }
}

test('HITSCENEMEMO regression P1: inline borderBottomLeftRadius (camel & kebab) 40->0->20 invalidates memo', () => {
  const adapter = makeAdapter();
  try {
    const s = makeSingleCard({}, { borderBottomLeftRadius: 40 });
    const input = { getLayoutOf: s.layoutOf };
    // Warm memo (both cache-miss write and cache-hit verify).
    assertMemoEqualsFresh(adapter, s.d, [[2, 48], [25, 25], [48, 48]], input);
    assertMemoEqualsFresh(adapter, s.d, [[2, 48], [25, 25], [48, 48]], input);

    s.card.style.borderBottomLeftRadius = 0;
    assertMemoEqualsFresh(adapter, s.d, [[2, 48], [25, 25], [48, 48]], input);
    assert.equal(topId(adapter.hitTestDocument({ doc: s.d, x: 2, y: 48, ...input })), 'card');

    s.card.style.borderBottomLeftRadius = 20;
    assertMemoEqualsFresh(adapter, s.d, [[2, 48], [25, 25], [48, 48]], input);

    s.card.style['border-bottom-left-radius'] = '0px';
    s.card.style['borderBottomLeftRadius'] = undefined;
    assertMemoEqualsFresh(adapter, s.d, [[2, 48], [25, 25], [48, 48]], input);
    s.card.style['border-bottom-left-radius'] = '12px';
    assertMemoEqualsFresh(adapter, s.d, [[2, 48], [25, 25], [48, 48]], input);
  } finally {
    adapter.dispose();
  }
});

test('HITSCENEMEMO regression P1: boxExtras borderBottomLeftRadius and layout box borderBottomLeftRadius', () => {
  const adapter = makeAdapter();
  try {
    const extras = { borderBottomLeftRadius: 40 };
    const s = makeSingleCard({ boxExtrasOf: (n) => (n === s.card ? extras : null) }, {});
    const input = { getLayoutOf: s.layoutOf, boxExtrasOf: s.opts.boxExtrasOf };
    assertMemoEqualsFresh(adapter, s.d, [[2, 48], [25, 25]], input);
    assertMemoEqualsFresh(adapter, s.d, [[2, 48], [25, 25]], input);

    extras.borderBottomLeftRadius = 0;
    assertMemoEqualsFresh(adapter, s.d, [[2, 48], [25, 25]], input);
    extras.borderBottomLeftRadius = 20;
    assertMemoEqualsFresh(adapter, s.d, [[2, 48], [25, 25]], input);
    extras['border-bottom-left-radius'] = '5px';
    extras.borderBottomLeftRadius = undefined;
    assertMemoEqualsFresh(adapter, s.d, [[2, 48], [25, 25]], input);

    // Layout box object borderBottomLeftRadius (camel & kebab) with empty style + empty extras.
    const extras2 = {};
    const s2 = makeSingleCard({ boxExtrasOf: (n) => (n === s2.card ? extras2 : null) }, {});
    s2.box.borderBottomLeftRadius = 40;
    const input2 = { getLayoutOf: s2.layoutOf, boxExtrasOf: s2.opts.boxExtrasOf };
    assertMemoEqualsFresh(adapter, s2.d, [[2, 48], [25, 25]], input2);
    assertMemoEqualsFresh(adapter, s2.d, [[2, 48], [25, 25]], input2);
    s2.box.borderBottomLeftRadius = 0;
    assertMemoEqualsFresh(adapter, s2.d, [[2, 48], [25, 25]], input2);
    s2.box.borderBottomLeftRadius = 20;
    assertMemoEqualsFresh(adapter, s2.d, [[2, 48], [25, 25]], input2);
    s2.box['border-bottom-left-radius'] = '0px';
    s2.box.borderBottomLeftRadius = undefined;
    assertMemoEqualsFresh(adapter, s2.d, [[2, 48], [25, 25]], input2);
  } finally {
    adapter.dispose();
  }
});

test('HITSCENEMEMO regression P1: style.origin fallback changes transform row and hit target', () => {
  const adapter = makeAdapter();
  try {
    const styleObj = { origin: '50% 50%' };
    const s = makeSingleCard({}, styleObj);
    s.card.transform = 'rotate(45deg)';
    s.box = { x: 0, y: 0, width: 50, height: 50 };
    s.layout.set(s.card, s.box);
    const input = { getLayoutOf: s.layoutOf };
    const pts = [[2, 2], [5, 48], [25, 25], [48, 48]];
    assertMemoEqualsFresh(adapter, s.d, pts, input);
    assertMemoEqualsFresh(adapter, s.d, pts, input);

    styleObj.origin = '0px 0px';
    assertMemoEqualsFresh(adapter, s.d, pts, input);

    styleObj.origin = '10px 20px';
    assertMemoEqualsFresh(adapter, s.d, pts, input);
  } finally {
    adapter.dispose();
  }
});

test('HITSCENEMEMO field audit: boxExtras/transform-origin/origin and other style fields stay exact', () => {
  const adapter = makeAdapter();
  try {
    const styleObj = { transformOrigin: '50% 50%', 'transform-origin': '50% 50%' };
    const s = makeSingleCard({}, styleObj);
    s.card.transform = 'rotate(30deg)';
    const input = { getLayoutOf: s.layoutOf };
    const pts = [[10, 10], [30, 20], [2, 48]];
    assertMemoEqualsFresh(adapter, s.d, pts, input);
    styleObj['transform-origin'] = '0px 0px';
    assertMemoEqualsFresh(adapter, s.d, pts, input);
    styleObj.transformOrigin = '5px 8px';
    assertMemoEqualsFresh(adapter, s.d, pts, input);

    // Border-bottom-right-radius and top-left / kebab variants for completeness.
    styleObj.borderBottomRightRadius = 10;
    assertMemoEqualsFresh(adapter, s.d, pts, input);
    styleObj.borderBottomRightRadius = 0;
    styleObj['border-top-left-radius'] = '10px';
    assertMemoEqualsFresh(adapter, s.d, pts, input);
  } finally {
    adapter.dispose();
  }
});

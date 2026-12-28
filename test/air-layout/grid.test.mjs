import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, layout, charMeasurer } from './helpers.mjs';
import { createJsLayout } from '../../src/air-layout/js-layout.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';

function gridLayout(root, styleEntries, options = {}) {
  const map = styleEntries instanceof Map ? styleEntries : new Map(styleEntries);
  return layout(root, { ...options, getGridStyle: (node) => (map.get(node) ?? null) });
}

function box(res, node) {
  const b = res.nodes.get(node);
  return [b.x, b.y, b.w, b.h];
}

// ---------------------------------------------------------------------------
// Track sizing: px / fr / auto / repeat / minmax / min-content / percentage
// ---------------------------------------------------------------------------

test('grid: repeat(3, 1fr) divides content width equally with column-gap', () => {
  const a = el({ height: 20 });
  const b = el({ height: 20 });
  const c = el({ height: 20 });
  const root = el({ display: 'grid', width: 320 }, [a, b, c]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: 'repeat(3, 1fr)', columnGap: '10px' }]]);
  assert.deepEqual(box(res, a), [0, 0, 100, 20]);
  assert.deepEqual(box(res, b), [110, 0, 100, 20]);
  assert.deepEqual(box(res, c), [220, 0, 100, 20]);
  assert.equal(res.nodes.get(root).h, 20);
});

test('grid: fixed px columns leave free space at the end and wrap to implicit rows', () => {
  const a = el({ height: 10 });
  const b = el({ height: 20 });
  const c = el({ height: 30 });
  const root = el({ display: 'grid', width: 300 }, [a, b, c]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: '100px 100px' }]]);
  assert.deepEqual(box(res, a), [0, 0, 100, 10]);
  assert.deepEqual(box(res, b), [100, 0, 100, 20]);
  assert.deepEqual(box(res, c), [0, 20, 100, 30]);
  assert.equal(res.nodes.get(root).h, 50);
});

test('grid: gap shorthand uses row first and column second', () => {
  const a = el({ height: 10 });
  const b = el({ height: 10 });
  const c = el({ height: 10 });
  const root = el({ display: 'grid', width: 300 }, [a, b, c]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: '100px 100px', gap: '10px 20px' }]]);
  assert.deepEqual(box(res, a), [0, 0, 100, 10]);
  assert.deepEqual(box(res, b), [120, 0, 100, 10]);
  assert.deepEqual(box(res, c), [0, 20, 100, 10]);
  assert.equal(res.nodes.get(root).h, 30);
});

test('grid: rowGap and columnGap fields apply independently', () => {
  const a = el({ height: 10 });
  const b = el({ height: 10 });
  const c = el({ height: 10 });
  const root = el({ display: 'grid', width: 210 }, [a, b, c]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: 'repeat(2, 1fr)', columnGap: '10px', rowGap: '20px' }]]);
  assert.deepEqual(box(res, a), [0, 0, 100, 10]);
  assert.deepEqual(box(res, b), [110, 0, 100, 10]);
  assert.deepEqual(box(res, c), [0, 30, 100, 10]);
  assert.equal(res.nodes.get(root).h, 40);
});

test('grid: default grid is a single stretched column stacking items', () => {
  const a = el({ height: 20 });
  const b = el({ height: 30 });
  const root = el({ display: 'grid', width: 200 }, [a, b]);
  const res = gridLayout(root, [[root, {}]]);
  assert.deepEqual(box(res, a), [0, 0, 200, 20]);
  assert.deepEqual(box(res, b), [0, 20, 200, 30]);
  assert.equal(res.nodes.get(root).h, 50);
});

test('grid: template none also collapses to a single implicit auto column', () => {
  const a = el({ height: 10 });
  const b = el({ height: 15 });
  const root = el({ display: 'grid', width: 180 }, [a, b]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: 'none' }]]);
  assert.deepEqual(box(res, a), [0, 0, 180, 10]);
  assert.deepEqual(box(res, b), [0, 10, 180, 15]);
});

test('grid: empty container keeps explicit template tracks and zero auto rows', () => {
  const root = el({ display: 'grid', width: 300 }, []);
  const res = gridLayout(root, [[root, { gridTemplateColumns: '100px 1fr', gridTemplateRows: '40px 60px' }]]);
  assert.equal(res.nodes.get(root).w, 300);
  assert.equal(res.nodes.get(root).h, 100);

  const bare = el({ display: 'grid', width: 300 }, []);
  const res2 = gridLayout(bare, [[bare, {}]]);
  assert.equal(res2.nodes.get(bare).w, 300);
  assert.equal(res2.nodes.get(bare).h, 0);
});

test('grid: repeat expands nested track lists into interleaved tracks', () => {
  const kids = [0, 1, 2, 3, 4, 5].map(() => el({ height: 10 }));
  const root = el({ display: 'grid', width: 600 }, kids);
  const res = gridLayout(root, [[root, { gridTemplateColumns: 'repeat(3, 100px 1fr)' }]]);
  assert.deepEqual(kids.map((k) => res.nodes.get(k).x), [0, 100, 200, 300, 400, 500]);
  assert.deepEqual(kids.map((k) => res.nodes.get(k).w), [100, 100, 100, 100, 100, 100]);
});

test('grid: repeat(auto-fill, ...) expands against the container width (M844)', () => {
  const a = el({ height: 10 });
  const b = el({ height: 10 });
  const root = el({ display: 'grid', width: 300 }, [a, b]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: 'repeat(auto-fill, 100px)', justifyContent: 'start' }]]);
  // M844: 300px / 100px = 3 tracks, so b stays on row 1 at x=100 (was: single repetition, b wrapped).
  assert.deepEqual(box(res, a), [0, 0, 100, 10]);
  assert.deepEqual(box(res, b), [100, 0, 100, 10]);
});

test('grid: repeat(0, ...) is ignored and falls back to one implicit column', () => {
  const a = el({ height: 10 });
  const b = el({ height: 10 });
  const root = el({ display: 'grid', width: 300 }, [a, b]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: 'repeat(0, 1fr)' }]]);
  assert.deepEqual(box(res, a), [0, 0, 300, 10]);
  assert.deepEqual(box(res, b), [0, 10, 300, 10]);
});

test('grid: repeat(n, minmax(50px, 1fr)) shares space equally', () => {
  const a = el({ height: 10 });
  const b = el({ height: 10 });
  const root = el({ display: 'grid', width: 300 }, [a, b]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: 'repeat(2, minmax(50px, 1fr))' }]]);
  assert.deepEqual(box(res, a), [0, 0, 150, 10]);
  assert.deepEqual(box(res, b), [150, 0, 150, 10]);
});

test('grid: minmax(100px, 1fr) keeps its minimum and shares remaining space', () => {
  const a = el({ width: 10, height: 10 });
  const b = el({ width: 10, height: 10 });
  const root = el({ display: 'grid', width: 200 }, [a, b]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: 'minmax(100px, 1fr) 1fr' }]]);
  assert.equal(res.nodes.get(a).x, 0);
  assert.equal(res.nodes.get(b).x, 100);
});

test('grid: minmax(a, b) grows toward its max limit only when free space exists', () => {
  const make = (containerW) => {
    const a = el({ width: 10, height: 10 });
    const b = el({ width: 10, height: 10 });
    const root = el({ display: 'grid', width: containerW }, [a, b]);
    const res = gridLayout(root, [[root, { gridTemplateColumns: 'minmax(100px, 200px) 100px', justifyContent: 'start' }]]);
    return [res.nodes.get(a).x, res.nodes.get(b).x];
  };
  assert.deepEqual(make(150), [0, 100]);
  assert.deepEqual(make(300), [0, 200]);
  assert.deepEqual(make(400), [0, 200]);
});

test('grid: minmax(min, auto) respects min clamp, content size and fr sibling', () => {
  const a1 = el({ width: 120, height: 10 });
  const b1 = el({ height: 10 });
  const root1 = el({ display: 'grid', width: 300 }, [a1, b1]);
  const res1 = gridLayout(root1, [[root1, { gridTemplateColumns: 'minmax(80px, auto) 1fr' }]]);
  assert.equal(res1.nodes.get(a1).x, 0);
  assert.equal(res1.nodes.get(b1).x, 120);
  assert.equal(res1.nodes.get(b1).w, 180);

  const a2 = el({ width: 30, height: 10 });
  const b2 = el({ height: 10 });
  const root2 = el({ display: 'grid', width: 300 }, [a2, b2]);
  const res2 = gridLayout(root2, [[root2, { gridTemplateColumns: 'minmax(80px, auto) 1fr' }]]);
  assert.equal(res2.nodes.get(b2).x, 80);
  assert.equal(res2.nodes.get(b2).w, 220);
});

test('grid: min-content track uses min-content approximation, max-content uses preferred width', () => {
  const make = (track) => {
    const f1 = el({ width: 30, height: 10 });
    const f2 = el({ width: 40, height: 10 });
    const flex = el({ display: 'flex', flexWrap: 'wrap' }, [f1, f2]);
    const root = el({ display: 'grid', width: 300 }, [flex]);
    const res = gridLayout(root, [[root, { gridTemplateColumns: `${track} 1fr`, justifyContent: 'start' }]]);
    return [res.nodes.get(flex).x, res.nodes.get(flex).w, res.nodes.get(flex).h];
  };
  assert.deepEqual(make('min-content'), [0, 40, 20]);
  assert.deepEqual(make('max-content'), [0, 70, 10]);
  assert.deepEqual(make('auto'), [0, 70, 10]);
});

test('grid: fr tracks freeze at min-content base when provisional share is too small', () => {
  const measureTextRun = charMeasurer(10, 20);
  const t1 = text('a'.repeat(20));
  const t2 = text('b'.repeat(5));
  const root = el({ display: 'grid', width: 100 }, [t1, t2]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: '1fr 1fr' }]], { measureTextRun });
  assert.deepEqual(box(res, t1), [0, 0, 200, 20]);
  assert.deepEqual(box(res, t2), [200, 0, 50, 20]);
  assert.equal(res.nodes.get(root).h, 20);
});

test('grid: fr distribution iterates freeze across tracks with different minimums', () => {
  const a = el({ width: 10, height: 10 });
  const b = el({ width: 10, height: 10 });
  const root = el({ display: 'grid', width: 200 }, [a, b]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: 'minmax(150px, 1fr) 1fr' }]]);
  assert.equal(res.nodes.get(a).x, 0);
  assert.equal(res.nodes.get(b).x, 150);
});

test('grid: 0fr tracks stay frozen at base while remaining fr consumes free space', () => {
  const a = el({ width: 10, height: 10 });
  const b = el({ height: 10 });
  const root = el({ display: 'grid', width: 300 }, [a, b]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: '0fr 1fr' }]]);
  assert.deepEqual(box(res, a), [0, 0, 10, 10]);
  assert.deepEqual(box(res, b), [10, 0, 290, 10]);
});

test('grid: unknown template tokens degrade to auto tracks without throwing', () => {
  const a = el({ width: 30, height: 10 });
  const b = el({ width: 40, height: 10 });
  const c = el({ width: 50, height: 10 });
  const root = el({ display: 'grid', width: 300 }, [a, b, c]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: 'bogus 100px foo', justifyContent: 'start' }]]);
  assert.deepEqual(box(res, a), [0, 0, 30, 10]);
  assert.deepEqual(box(res, b), [30, 0, 40, 10]);
  assert.deepEqual(box(res, c), [130, 0, 50, 10]);
  assert.equal(res.nodes.get(root).h, 10);
});

// ---------------------------------------------------------------------------
// Auto stretch of auto tracks + rows sizing
// ---------------------------------------------------------------------------

test('grid: auto columns stretch to fill leftover space by default', () => {
  const a = el({ width: 50, height: 10 });
  const b = el({ width: 50, height: 10 });
  const root = el({ display: 'grid', width: 300 }, [a, b]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: 'auto auto' }]]);
  assert.equal(res.nodes.get(a).x, 0);
  assert.equal(res.nodes.get(b).x, 150);
});

test('grid: justifyContent start disables auto-column stretch', () => {
  const a = el({ width: 50, height: 10 });
  const b = el({ width: 50, height: 10 });
  const root = el({ display: 'grid', width: 300 }, [a, b]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: 'auto auto', justifyContent: 'start' }]]);
  assert.equal(res.nodes.get(a).x, 0);
  assert.equal(res.nodes.get(b).x, 50);
});

test('grid: auto rows stretch to definite container height by default', () => {
  const inner = el({ height: 20 });
  const a = el({}, [inner]);
  const root = el({ display: 'grid', width: 100, height: 200 }, [a]);
  const res = gridLayout(root, [[root, { gridTemplateRows: 'auto' }]]);
  assert.deepEqual(box(res, a), [0, 0, 100, 200]);
  assert.deepEqual(box(res, inner), [0, 0, 100, 20]);
});

test('grid: alignContent start keeps auto rows at content height in a definite-height grid', () => {
  const inner = el({ height: 20 });
  const a = el({}, [inner]);
  const root = el({ display: 'grid', width: 100, height: 200 }, [a]);
  const res = gridLayout(root, [[root, { gridTemplateRows: 'auto', alignContent: 'start' }]]);
  assert.deepEqual(box(res, a), [0, 0, 100, 20]);
  assert.equal(res.nodes.get(root).h, 200);
});

test('grid: 1fr rows split definite container height with row gap', () => {
  const a = el({ height: 10 });
  const b = el({ height: 10 });
  const root = el({ display: 'grid', width: 100, height: 310 }, [a, b]);
  const res = gridLayout(root, [[root, { gridTemplateRows: '1fr 2fr', rowGap: '10px' }]]);
  assert.deepEqual(box(res, a), [0, 0, 100, 10]);
  assert.deepEqual(box(res, b), [0, 110, 100, 10]);
  assert.equal(res.nodes.get(root).h, 310);
});

test('grid: fr rows on an indefinite-height grid fall back to content heights', () => {
  const a = el({ height: 30 });
  const b = el({ height: 50 });
  const root = el({ display: 'grid', width: 100 }, [a, b]);
  const res = gridLayout(root, [[root, { gridTemplateRows: '1fr 1fr' }]]);
  assert.deepEqual(box(res, a), [0, 0, 100, 30]);
  assert.deepEqual(box(res, b), [0, 30, 100, 50]);
  assert.equal(res.nodes.get(root).h, 80);
});

test('grid: fixed rows keep their size even when items overflow', () => {
  const a = el({ width: 150, height: 80 });
  const root = el({ display: 'grid', width: 100 }, [a]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: '100px', gridTemplateRows: '50px' }]]);
  assert.deepEqual(box(res, a), [0, 0, 150, 80]);
  assert.equal(res.nodes.get(root).h, 50);
});

// ---------------------------------------------------------------------------
// Percentages
// ---------------------------------------------------------------------------

test('grid: percent column tracks resolve against container content width', () => {
  const a = el({ height: 10 });
  const b = el({ height: 10 });
  const root = el({ display: 'grid', width: 400, padding: 10 }, [a, b]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: '50% 50%' }]]);
  assert.equal(res.nodes.get(root).w, 420);
  assert.equal(res.nodes.get(root).contentW, 400);
  assert.deepEqual(box(res, a), [10, 10, 200, 10]);
  assert.deepEqual(box(res, b), [210, 10, 200, 10]);
});

test('grid: percent tracks with gap overflow fixed track percentages', () => {
  const a = el({ height: 10 });
  const b = el({ height: 10 });
  const root = el({ display: 'grid', width: 300 }, [a, b]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: '50% 50%', columnGap: '20px' }]]);
  assert.deepEqual(box(res, a), [0, 0, 150, 10]);
  assert.deepEqual(box(res, b), [170, 0, 150, 10]);
  assert.equal(res.nodes.get(root).w, 300);
  assert.equal(res.nodes.get(root).h, 10);
});

test('grid: percent row tracks resolve against definite height', () => {
  const a = el({ height: 10 });
  const b = el({ height: 10 });
  const root = el({ display: 'grid', width: 100, height: 200 }, [a, b]);
  const res = gridLayout(root, [[root, { gridTemplateRows: '25% 50%' }]]);
  assert.equal(res.nodes.get(a).y, 0);
  assert.equal(res.nodes.get(b).y, 50);
  assert.equal(res.nodes.get(root).h, 200);
});

test('grid: percent row tracks behave as auto on an auto-height grid', () => {
  const a = el({ height: 10 });
  const b = el({ height: 20 });
  const root = el({ display: 'grid', width: 100 }, [a, b]);
  const res = gridLayout(root, [[root, { gridTemplateRows: '50% 50%' }]]);
  assert.equal(res.nodes.get(a).y, 0);
  assert.equal(res.nodes.get(b).y, 10);
  assert.equal(res.nodes.get(root).h, 30);
});

test('grid: percent column gap resolves against content width', () => {
  const a = el({ height: 10 });
  const b = el({ height: 10 });
  const root = el({ display: 'grid', width: 220 }, [a, b]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: '1fr 1fr', columnGap: '10%' }]]);
  assert.deepEqual(box(res, a), [0, 0, 99, 10]);
  assert.deepEqual(box(res, b), [121, 0, 99, 10]);
});

test('grid: percent row gap resolves against definite height', () => {
  const a = el({ height: 10 });
  const b = el({ height: 10 });
  const root = el({ display: 'grid', width: 100, height: 200 }, [a, b]);
  const res = gridLayout(root, [[root, { gridTemplateRows: '100px 100px', rowGap: '10%' }]]);
  assert.equal(res.nodes.get(a).y, 0);
  assert.equal(res.nodes.get(b).y, 120);
  assert.equal(res.nodes.get(root).h, 200);
});

test('grid: percent item width and height resolve against grid area', () => {
  const a = el({ width: '50%', height: '50%' });
  const root = el({ display: 'grid', width: 300, height: 200 }, [a]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: '200px', gridTemplateRows: '100px' }]]);
  assert.deepEqual(box(res, a), [0, 0, 100, 50]);
});

// ---------------------------------------------------------------------------
// Placement: auto-flow, dense, span, negative lines, implicit tracks
// ---------------------------------------------------------------------------

test('grid: span items cover summed track widths plus inner gaps', () => {
  const a = el({ height: 20 });
  const b = el({ height: 20 });
  const c = el({ height: 20 });
  const root = el({ display: 'grid', width: 320 }, [a, b, c]);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: 'repeat(3, 1fr)', columnGap: '10px' }],
    [a, { gridColumn: '1 / 3' }],
  ]);
  assert.deepEqual(box(res, a), [0, 0, 210, 20]);
  assert.deepEqual(box(res, b), [220, 0, 100, 20]);
  assert.deepEqual(box(res, c), [0, 20, 100, 20]);
});

test('grid: grid-column span N auto-places and advances the row cursor', () => {
  const a = el({ height: 10 });
  const b = el({ height: 10 });
  const c = el({ height: 10 });
  const root = el({ display: 'grid', width: 300 }, [a, b, c]);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: 'repeat(3, 100px)' }],
    [a, { gridColumn: 'span 2' }],
    [b, { gridColumn: 'span 2' }],
  ]);
  assert.deepEqual(box(res, a), [0, 0, 200, 10]);
  assert.deepEqual(box(res, b), [0, 10, 200, 10]);
  assert.deepEqual(box(res, c), [200, 10, 100, 10]);
  assert.equal(res.nodes.get(root).h, 20);
});

test('grid: grid-auto-flow row dense backfills earlier holes', () => {
  const make = (flow) => {
    const kids = [0, 1, 2, 3].map(() => el({ height: 10 }));
    const root = el({ display: 'grid', width: 300 }, kids);
    const res = gridLayout(root, [
      [root, { gridTemplateColumns: 'repeat(3, 100px)', gridAutoFlow: flow }],
      [kids[0], { gridColumn: 'span 2' }],
      [kids[1], { gridColumn: 'span 2' }],
    ]);
    return { sparse: kids.map((k) => res.nodes.get(k).x), ys: kids.map((k) => res.nodes.get(k).y), h: res.nodes.get(root).h };
  };
  const sparse = make('row');
  assert.deepEqual(sparse.sparse, [0, 0, 200, 0]);
  assert.deepEqual(sparse.ys, [0, 10, 10, 20]);
  assert.equal(sparse.h, 30);
  const dense = make('row dense');
  assert.deepEqual(dense.sparse, [0, 0, 200, 200]);
  assert.deepEqual(dense.ys, [0, 10, 0, 10]);
  assert.equal(dense.h, 20);
});

test('grid: grid-auto-flow column fills rows first then advances columns', () => {
  const kids = [0, 1, 2].map(() => el({ height: 10 }));
  const root = el({ display: 'grid', width: 300, height: 100 }, kids);
  const res = gridLayout(root, [[root, { gridAutoFlow: 'column', gridTemplateRows: 'repeat(2, 1fr)', rowGap: '10px' }]]);
  assert.deepEqual(box(res, kids[0]), [0, 0, 150, 10]);
  assert.deepEqual(box(res, kids[1]), [0, 55, 150, 10]);
  assert.deepEqual(box(res, kids[2]), [150, 0, 150, 10]);
});

test('grid: grid-auto-flow column dense backfills top holes', () => {
  const make = (flow) => {
    const kids = [0, 1, 2, 3].map(() => el({ width: 10, height: 10 }));
    const root = el({ display: 'grid', width: 300, height: 300 }, kids);
    const res = gridLayout(root, [
      [root, { gridTemplateRows: 'repeat(3, 1fr)', gridAutoFlow: flow }],
      [kids[0], { gridRow: 'span 2' }],
      [kids[1], { gridRow: 'span 2' }],
    ]);
    return kids.map((k) => box(res, k));
  };
  const sparse = make('column');
  assert.deepEqual(sparse, [[0, 0, 10, 10], [100, 0, 10, 10], [100, 200, 10, 10], [200, 0, 10, 10]]);
  const dense = make('column dense');
  assert.deepEqual(dense, [[0, 0, 10, 10], [150, 0, 10, 10], [0, 200, 10, 10], [150, 200, 10, 10]]);
});

test('grid: gridRow span 2 distributes height across spanned auto rows', () => {
  const a = el({ height: 60 });
  const b = el({ height: 20 });
  const root = el({ display: 'grid', width: 100 }, [a, b]);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: '1fr', gridRowGap: '10px' }],
    [a, { gridRow: 'span 2' }],
  ]);
  assert.deepEqual(box(res, a), [0, 0, 100, 60]);
  assert.deepEqual(box(res, b), [0, 70, 100, 20]);
  assert.equal(res.nodes.get(root).h, 90);
});

test('grid: row span across a fixed track and an auto track grows only the auto track', () => {
  const a = el({ height: 80 });
  const root = el({ display: 'grid', width: 100 }, [a]);
  const res = gridLayout(root, [
    [root, { gridTemplateRows: '50px auto' }],
    [a, { gridRow: 'span 2' }],
  ]);
  assert.deepEqual(box(res, a), [0, 0, 100, 80]);
  assert.equal(res.nodes.get(root).h, 80);
});

test('grid: negative line numbers resolve against the explicit track count', () => {
  const a = el({ height: 10 });
  const b = el({ height: 10 });
  const root = el({ display: 'grid', width: 300 }, [a, b]);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: 'repeat(3, 100px)' }],
    [a, { gridColumn: '1 / -1' }],
  ]);
  assert.deepEqual(box(res, a), [0, 0, 300, 10]);
  assert.deepEqual(box(res, b), [0, 10, 100, 10]);
  assert.equal(res.nodes.get(root).h, 20);
});

test('grid: gridColumnStart/End with span define an explicit spanned area', () => {
  const a = el({ width: 10, height: 10 });
  const b = el({ width: 10, height: 10 });
  const c = el({ width: 10, height: 10 });
  const root = el({ display: 'grid', width: 400 }, [a, b, c]);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: 'repeat(4, 100px)' }],
    [a, { gridColumnStart: 3, gridColumnEnd: 'span 2' }],
  ]);
  assert.deepEqual(box(res, a), [200, 0, 10, 10]);
  // §8.5 step 4: a definite-column item leaves the sparse cursor at column 3 on row 1, so the
  // following auto items advance past the occupied cols 3-4 and wrap to row 2.
  assert.deepEqual(box(res, b), [0, 10, 10, 10]);
  assert.deepEqual(box(res, c), [100, 10, 10, 10]);
});

test('grid: gridAutoColumns sizes implicit columns beyond the explicit template', () => {
  const a = el({ width: 10, height: 10 });
  const b = el({ width: 10, height: 10 });
  const root = el({ display: 'grid', width: 300 }, [a, b]);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: '100px', gridAutoColumns: '150px' }],
    [a, { gridColumn: 2 }],
  ]);
  assert.deepEqual(box(res, a), [100, 0, 10, 10]);
  // After the definite column-2 item the sparse cursor wraps past the implicit columns to row 2.
  assert.deepEqual(box(res, b), [0, 10, 10, 10]);
});

test('grid: gridAutoRows sizes implicit rows beyond the explicit template', () => {
  const kids = [0, 1, 2].map(() => el({ height: 5 }));
  const root = el({ display: 'grid', width: 200 }, kids);
  const res = gridLayout(root, [[root, { gridTemplateRows: '50px', gridAutoRows: '30px' }]]);
  assert.equal(res.nodes.get(kids[0]).y, 0);
  assert.equal(res.nodes.get(kids[1]).y, 50);
  assert.equal(res.nodes.get(kids[2]).y, 80);
  assert.equal(res.nodes.get(root).h, 110);
});

// ---------------------------------------------------------------------------
// Item alignment: justify/align items, self, stretch, margins
// ---------------------------------------------------------------------------

test('grid: justify-items center aligns items inside their columns', () => {
  const a = el({ width: 40, height: 20 });
  const b = el({ width: 40, height: 20 });
  const c = el({ width: 100, height: 20 });
  const root = el({ display: 'grid', width: 300 }, [a, b, c]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: 'repeat(3, 100px)', gridTemplateRows: '60px', justifyItems: 'center' }]]);
  assert.deepEqual(box(res, a), [30, 0, 40, 20]);
  assert.deepEqual(box(res, b), [130, 0, 40, 20]);
  assert.deepEqual(box(res, c), [200, 0, 100, 20]);
});

test('grid: justify-items end aligns items to the column end edge', () => {
  const a = el({ width: 40, height: 20 });
  const b = el({ width: 40, height: 20 });
  const root = el({ display: 'grid', width: 300 }, [a, b]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: 'repeat(2, 100px)', gridTemplateRows: '60px', justifyItems: 'end' }]]);
  assert.equal(res.nodes.get(a).x, 60);
  assert.equal(res.nodes.get(b).x, 160);
});

test('grid: align-items center and end position items inside the row track', () => {
  const make = (align) => {
    const a = el({ width: 40, height: 20 });
    const b = el({ width: 40, height: 20 });
    const root = el({ display: 'grid', width: 200, height: 100 }, [a, b]);
    const res = gridLayout(root, [[root, { gridTemplateColumns: '1fr 1fr', gridTemplateRows: '100px', alignItems: align }]]);
    return [res.nodes.get(a).y, res.nodes.get(b).y];
  };
  assert.deepEqual(make('center'), [40, 40]);
  assert.deepEqual(make('end'), [80, 80]);
  assert.deepEqual(make('start'), [0, 0]);
});

test('grid: stretch alignment fills the grid area minus margins', () => {
  const a = el({ marginLeft: 10, marginRight: 10, marginTop: 5, marginBottom: 15 });
  const root = el({ display: 'grid', width: 200 }, [a]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: '1fr', gridTemplateRows: '80px' }]]);
  assert.deepEqual(box(res, a), [10, 5, 180, 60]);
  assert.equal(res.nodes.get(root).h, 80);
});

test('grid: justifySelf and alignSelf override container alignment per item', () => {
  const a = el({ width: 40, height: 20 });
  const b = el({ width: 40, height: 20 });
  const root = el({ display: 'grid', width: 200, height: 100 }, [a, b]);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: '1fr 1fr', gridTemplateRows: '1fr', justifyItems: 'center', alignItems: 'center' }],
    [a, { justifySelf: 'end', alignSelf: 'end' }],
    [b, { justifySelf: 'start', alignSelf: 'start' }],
  ]);
  assert.deepEqual(box(res, a), [60, 80, 40, 20]);
  assert.deepEqual(box(res, b), [100, 0, 40, 20]);
});

test('grid: explicit width and height override stretch alignment', () => {
  const a = el({ width: 40, height: 20 });
  const root = el({ display: 'grid', width: 200 }, [a]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: '1fr', gridTemplateRows: '80px' }]]);
  assert.deepEqual(box(res, a), [0, 0, 40, 20]);
});

test('grid: inline-grid shrink-wraps to its track widths inside block flow', () => {
  const a = el({ height: 20 });
  const b = el({ height: 20 });
  const ig = el({ display: 'inline-grid' }, [a, b]);
  const root = el({ width: 400 }, [ig]);
  const res = gridLayout(root, [[ig, { gridTemplateColumns: '100px 100px', columnGap: '10px' }]]);
  assert.deepEqual(box(res, ig), [0, 0, 210, 20]);
  assert.deepEqual(box(res, a), [0, 0, 100, 20]);
  assert.deepEqual(box(res, b), [110, 0, 100, 20]);
});

test('grid: inline-grid intrinsic width uses max-content of minmax tracks', () => {
  const a = el({ height: 10 });
  const ig = el({ display: 'inline-grid' }, [a]);
  const root = el({ width: 400 }, [ig]);
  const res = gridLayout(root, [[ig, { gridTemplateColumns: 'minmax(100px, 200px)' }]]);
  assert.equal(res.nodes.get(ig).w, 200);
  assert.equal(res.nodes.get(ig).h, 10);
});

// ---------------------------------------------------------------------------
// Nested grids, text items, out-of-flow, clipping
// ---------------------------------------------------------------------------

test('grid: nested grid lays out inner tracks inside the outer grid area', () => {
  const l1 = el({ height: 10 });
  const l2 = el({ height: 10 });
  const inner = el({ display: 'grid' }, [l1, l2]);
  const c = el({ height: 30 });
  const root = el({ display: 'grid', width: 400 }, [inner, c]);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: '1fr 1fr' }],
    [inner, { gridTemplateColumns: '50px 50px' }],
  ]);
  assert.deepEqual(box(res, inner), [0, 0, 200, 30]);
  assert.deepEqual(box(res, l1), [0, 0, 50, 10]);
  assert.deepEqual(box(res, l2), [50, 0, 50, 10]);
  assert.deepEqual(box(res, c), [200, 0, 200, 30]);
  assert.equal(res.nodes.get(root).h, 30);
});

test('grid: nested grid percent template resolves against its own grid area', () => {
  const l1 = el({ height: 10 });
  const l2 = el({ height: 10 });
  const inner = el({ display: 'grid' }, [l1, l2]);
  const root = el({ display: 'grid', width: 400 }, [inner]);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: '1fr 1fr' }],
    [inner, { gridTemplateColumns: '50% 50%' }],
  ]);
  assert.deepEqual(box(res, inner), [0, 0, 200, 10]);
  assert.deepEqual(box(res, l1), [0, 0, 100, 10]);
  assert.deepEqual(box(res, l2), [100, 0, 100, 10]);
});

test('grid: text child becomes an anonymous grid item and follows item alignment', () => {
  const t = text('ab');
  const a = el({ width: 30, height: 10 });
  const root = el({ display: 'grid', width: 200, height: 50 }, [t, a]);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: '100px 100px', gridTemplateRows: '50px', justifyItems: 'center', alignItems: 'end' }],
  ], { measureTextRun: charMeasurer(10, 20) });
  const tb = res.nodes.get(t);
  assert.deepEqual([tb.x, tb.y, tb.w, tb.h], [40, 30, 20, 20]);
  assert.deepEqual(tb.lines, [{ x: 40, y: 30, w: 20, h: 20 }]);
  assert.deepEqual(box(res, a), [135, 40, 30, 10]);
});

test('grid: absolute child is excluded from placement and anchored to relative grid padding box', () => {
  const abs = el({ position: 'absolute', left: 5, top: 5, width: 10, height: 10 });
  const a = el({ height: 20 });
  const root = el({ display: 'grid', width: 100, height: 50, position: 'relative', padding: 10, overflow: 'hidden' }, [abs, a]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: '1fr' }]]);
  assert.deepEqual(box(res, abs), [5, 5, 10, 10]);
  assert.deepEqual(box(res, a), [10, 10, 100, 20]);
  assert.deepEqual(res.nodes.get(abs).clipRect, [0, 0, 120, 70]);
  assert.deepEqual(res.nodes.get(a).clipRect, [0, 0, 120, 70]);
  assert.deepEqual(res.nodes.get(root).contentW, 100);
});

test('grid: absolute child of a static grid falls back to viewport positioning', () => {
  const abs = el({ position: 'absolute', left: 10, top: 20, width: 30, height: 30 });
  const a = el({ height: 15 });
  const root = el({ display: 'grid', width: 200 }, [abs, a]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: '1fr' }]], { viewport: { width: 800, height: 600 } });
  assert.deepEqual(box(res, abs), [10, 20, 30, 30]);
  assert.equal(res.nodes.get(root).h, 15);
  assert.deepEqual(box(res, a), [0, 0, 200, 15]);
});

test('grid: display none child is skipped and overflow clip applies to grid items', () => {
  const a = el({ height: 80 });
  const hidden = el({ display: 'none', height: 40 });
  const b = el({ height: 10 });
  const root = el({ display: 'grid', width: 100, height: 50, overflow: 'hidden' }, [a, hidden, b]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: '50px 50px' }]]);
  assert.equal(res.nodes.has(hidden), false);
  assert.deepEqual(box(res, a), [0, 0, 50, 80]);
  assert.deepEqual(box(res, b), [50, 0, 50, 10]);
  assert.deepEqual(res.nodes.get(a).clipRect, [0, 0, 100, 50]);
});

test('grid: relative positioned grid item offsets its subtree', () => {
  const inner = el({ height: 5 });
  const a = el({ position: 'relative', left: 7, top: 3, height: 10 }, [inner]);
  const root = el({ display: 'grid', width: 100 }, [a]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: '1fr' }]]);
  assert.deepEqual(box(res, a), [7, 3, 100, 10]);
  assert.deepEqual(box(res, inner), [7, 3, 100, 5]);
  assert.equal(res.nodes.get(root).h, 10);
});

// ---------------------------------------------------------------------------
// Declaration shape: kebab-case keys, shorthand, record gaps
// ---------------------------------------------------------------------------

test('grid: kebab-case keys and grid-template shorthand are accepted', () => {
  const a = el({ height: 10 });
  const b = el({ height: 10 });
  const root = el({ display: 'grid', width: 300 }, [a, b]);
  const res = gridLayout(root, [
    [root, { gridTemplate: '80px / 1fr 1fr 1fr' }],
    [a, { 'grid-column-start': 2, 'grid-column-end': 4 }],
  ]);
  assert.deepEqual(box(res, a), [100, 0, 200, 10]);
  // Sparse auto-placement continues after the definite item's column, wrapping to row 2 (80px).
  assert.deepEqual(box(res, b), [0, 80, 100, 10]);
  assert.equal(res.nodes.get(root).h, 90);
});

test('grid: StyleRecord gapX/gapY are used when getGridStyle omits gaps', () => {
  const a = el({ height: 10 });
  const b = el({ height: 10 });
  const c = el({ height: 10 });
  const root = el({ display: 'grid', width: 300, gapX: 12, gapY: 8 }, [a, b, c]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: '100px 100px' }]]);
  assert.deepEqual(box(res, a), [0, 0, 100, 10]);
  assert.deepEqual(box(res, b), [112, 0, 100, 10]);
  assert.deepEqual(box(res, c), [0, 18, 100, 10]);
  assert.equal(res.nodes.get(root).h, 28);
});

// ---------------------------------------------------------------------------
// Fallback: no callback / null style / non-grid node
// ---------------------------------------------------------------------------

test('grid: without getGridStyle grid keeps legacy block-flow downgrade', () => {
  const a = el({ height: 10 });
  const b = el({ height: 20 });
  const root = el({ display: 'grid', width: 100 }, [a, b]);
  const res = layout(root);
  assert.deepEqual(box(res, root), [0, 0, 100, 30]);
  assert.deepEqual(box(res, a), [0, 0, 100, 10]);
  assert.deepEqual(box(res, b), [0, 10, 100, 20]);
});

test('grid: getGridStyle returning null for a grid keeps legacy block-flow downgrade', () => {
  const a = el({ height: 10 });
  const b = el({ height: 20 });
  const root = el({ display: 'grid', width: 100 }, [a, b]);
  const res = gridLayout(root, []);
  assert.deepEqual(box(res, root), [0, 0, 100, 30]);
  assert.deepEqual(box(res, a), [0, 0, 100, 10]);
  assert.deepEqual(box(res, b), [0, 10, 100, 20]);
});

test('grid: inline-grid without getGridStyle keeps legacy inline-block downgrade', () => {
  const a = el({ height: 10 });
  const b = el({ height: 20 });
  const ig = el({ display: 'inline-grid' }, [a, b]);
  const root = el({ width: 200 }, [ig]);
  const res = layout(root);
  assert.deepEqual(box(res, ig), [0, 0, 0, 30]);
  assert.deepEqual(box(res, a), [0, 0, 0, 10]);
  assert.deepEqual(box(res, b), [0, 10, 0, 20]);
});

test('grid: getGridStyle is ignored for non-grid display values', () => {
  const c = el({ height: 10 });
  const d = el({ height: 20 });
  const block = el({ display: 'block', width: 200 }, [c, d]);
  const res = gridLayout(block, [[block, { gridTemplateColumns: '100px 100px' }]]);
  assert.deepEqual(box(res, c), [0, 0, 200, 10]);
  assert.deepEqual(box(res, d), [0, 10, 200, 20]);
});

test('grid: non-object getGridStyle return values are ignored safely', () => {
  const a = el({ height: 10 });
  const b = el({ height: 20 });
  const root = el({ display: 'grid', width: 100 }, [a, b]);
  const res = layout(root, { getGridStyle: (n) => (n === root ? 'not-an-object' : null) });
  assert.deepEqual(box(res, a), [0, 0, 100, 10]);
  assert.deepEqual(box(res, b), [0, 10, 100, 20]);
});

// ---------------------------------------------------------------------------
// Engine wiring and determinism
// ---------------------------------------------------------------------------

test('grid: createLayoutEngine forwards getGridStyle default and per-call override', () => {
  const a = el({ height: 10 });
  const b = el({ height: 10 });
  const root = el({ display: 'grid', width: 200 }, [a, b]);
  const engine = createLayoutEngine({
    getGridStyle: (n) => (n === root ? { gridTemplateColumns: '0.25fr 0.75fr' } : null),
  });
  const res = engine.layoutTree(root, { getStyleRecord: (n) => n.record, viewport: { width: 200, height: 200 } });
  assert.equal(res.source, 'wasm');
  assert.deepEqual(box(res, a), [0, 0, 50, 10]);
  assert.deepEqual(box(res, b), [50, 0, 150, 10]);

  const override = engine.layoutTree(root, {
    getStyleRecord: (n) => n.record,
    viewport: { width: 200, height: 200 },
    getGridStyle: (n) => (n === root ? { gridTemplateColumns: '1fr 1fr' } : null),
  });
  assert.deepEqual(box(override, a), [0, 0, 100, 10]);
  assert.deepEqual(box(override, b), [100, 0, 100, 10]);
});

test('grid: repeated layout passes are deterministic and do not mutate styles', () => {
  const make = () => {
    const a = el({ height: 20 });
    const b = el({ height: 30 });
    const c = el({ width: 40, height: 10 });
    const root = el({ display: 'grid', width: 360 }, [a, b, c]);
    return { a, b, c, root };
  };
  const tree = make();
  const styles = new Map([
    [tree.root, { gridTemplateColumns: 'repeat(3, 1fr)', columnGap: '12px', rowGap: '8px', alignItems: 'center' }],
    [tree.c, { gridColumn: '2 / 4', justifySelf: 'end' }],
  ]);
  const engine = createJsLayout();
  const opts = { getStyleRecord: (n) => n.record, viewport: { width: 360, height: 400 }, getGridStyle: (n) => (styles.get(n) ?? null) };
  const r1 = engine.layoutTree(tree.root, opts);
  const r2 = engine.layoutTree(tree.root, opts);
  const snap = (r) => [...r.nodes.entries()].map(([node, b]) => [node, { ...b }]);
  assert.deepEqual(snap(r1), snap(r2));
  assert.deepEqual(box(r1, tree.a), [0, 5, 112, 20]);
  assert.deepEqual(box(r1, tree.b), [124, 0, 112, 30]);
  assert.deepEqual(box(r1, tree.c), [320, 38, 40, 10]);
  assert.equal(r1.nodes.get(tree.root).h, 48);
});

// ---------------------------------------------------------------------------
// M540 review r1 regressions: §8.5 sparse auto-placement cursor
// ---------------------------------------------------------------------------

test('grid: sparse row cursor keeps a definite-column item column for following auto items', () => {
  const kids = [0, 1, 2].map(() => el({ height: 10 }));
  const root = el({ display: 'grid', width: 400 }, kids);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: 'repeat(4, 100px)' }],
    [kids[1], { gridColumn: '3' }],
  ]);
  assert.deepEqual(box(res, kids[0]), [0, 0, 100, 10]);
  assert.deepEqual(box(res, kids[1]), [200, 0, 100, 10]);
  assert.deepEqual(box(res, kids[2]), [300, 0, 100, 10]);
  assert.equal(res.nodes.get(root).h, 10);
});

test('grid: sparse row cursor advances past auto spans before definite and auto items', () => {
  const kids = [0, 1, 2, 3].map(() => el({ height: 10 }));
  const root = el({ display: 'grid', width: 400 }, kids);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: 'repeat(4, 100px)' }],
    [kids[0], { gridColumn: '2' }],
    [kids[1], { gridColumn: 'span 2' }],
    [kids[2], { gridColumn: '3' }],
  ]);
  assert.deepEqual(kids.map((k) => box(res, k)), [
    [100, 0, 100, 10],
    [200, 0, 200, 10],
    [200, 10, 100, 10],
    [300, 10, 100, 10],
  ]);
  assert.equal(res.nodes.get(root).h, 20);
});

test('grid: WPT grid-auto-flow-sparse row sparse group with explicit fixed tracks', () => {
  const kids = [0, 1, 2, 3, 4, 5, 6, 7].map(() => el({}));
  const root = el({ display: 'grid', width: 700 }, kids);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: '50px 100px 150px 200px', gridTemplateRows: '50px 100px 150px 200px' }],
    [kids[0], { gridColumn: '2' }],
    [kids[1], { gridColumn: 'span 2' }],
    [kids[2], { gridColumn: '1' }],
    [kids[3], { gridColumn: '3' }],
    [kids[6], { gridColumn: 'span 3', gridRow: 'span 2' }],
  ]);
  assert.deepEqual(kids.map((k) => box(res, k)), [
    [50, 0, 100, 50],
    [150, 0, 350, 50],
    [0, 50, 50, 100],
    [150, 50, 150, 100],
    [300, 50, 200, 100],
    [0, 150, 50, 150],
    [50, 150, 450, 350],
    [0, 300, 50, 200],
  ]);
});

test('grid: WPT sparse row flow with locked rows and moving columns', () => {
  const kids = [0, 1, 2, 3, 4].map(() => el({}));
  const root = el({ display: 'grid', width: 600 }, kids);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: '50px 100px 150px 200px', gridTemplateRows: '50px 100px 150px 200px' }],
    [kids[0], { gridRow: '1' }],
    [kids[1], { gridRow: '2' }],
    [kids[2], { gridColumn: '2' }],
    [kids[3], { gridColumn: '1' }],
  ]);
  assert.deepEqual(kids.map((k) => box(res, k)), [
    [0, 0, 50, 50],
    [0, 50, 50, 100],
    [50, 0, 100, 50],
    [0, 150, 50, 150],
    [50, 150, 100, 150],
  ]);
});

test('grid: WPT sparse row flow wraps auto items after a definite-column item', () => {
  const kids = [0, 1, 2, 3, 4].map(() => el({}));
  const root = el({ display: 'grid', width: 600 }, kids);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: '50px 100px 150px 200px', gridTemplateRows: '50px 100px 150px 200px' }],
    [kids[0], { gridColumn: '1' }],
    [kids[1], { gridRow: '1', gridColumn: '2' }],
    [kids[2], { gridRow: '2' }],
    [kids[3], { gridRow: '1' }],
  ]);
  assert.deepEqual(kids.map((k) => box(res, k)), [
    [0, 150, 50, 150],
    [50, 0, 100, 50],
    [0, 50, 50, 100],
    [0, 0, 50, 50],
    [50, 150, 100, 150],
  ]);
});

test('grid: WPT fixed-row-column row sparse locks rows and advances locked-row cursor', () => {
  const g1 = [0, 1, 2, 3].map(() => el({}));
  const root1 = el({ display: 'grid', width: 400 }, g1);
  const res1 = gridLayout(root1, [
    [root1, { gridAutoColumns: '50px', gridAutoRows: '50px' }],
    [g1[0], { gridColumn: '2', gridRow: '1' }],
    [g1[1], { gridColumn: 'span 2', gridRow: '1' }],
    [g1[2], { gridRow: '1' }],
  ]);
  assert.deepEqual(g1.map((k) => box(res1, k)), [
    [50, 0, 50, 50],
    [100, 0, 100, 50],
    [200, 0, 50, 50],
    [0, 0, 50, 50],
  ]);

  const g2 = [0, 1, 2, 3, 4, 5].map(() => el({}));
  const root2 = el({ display: 'grid', width: 400 }, g2);
  const res2 = gridLayout(root2, [
    [root2, { gridAutoColumns: '50px', gridAutoRows: '50px' }],
    [g2[0], { gridColumn: '2', gridRow: '1' }],
    [g2[1], { gridColumn: '4', gridRow: '1' }],
    [g2[2], { gridColumn: 'span 2', gridRow: '1' }],
    [g2[3], { gridRow: '1' }],
    [g2[4], { gridRow: '1' }],
  ]);
  assert.deepEqual(g2.map((k) => box(res2, k)), [
    [50, 0, 50, 50],
    [150, 0, 50, 50],
    [200, 0, 100, 50],
    [300, 0, 50, 50],
    [350, 0, 50, 50],
    [0, 0, 50, 50],
  ]);
});

test('grid: WPT fixed-row-column row dense backfills holes from locked rows', () => {
  const kids = [0, 1, 2, 3].map(() => el({}));
  const root = el({ display: 'grid', width: 400 }, kids);
  const res = gridLayout(root, [
    [root, { gridAutoColumns: '50px', gridAutoRows: '50px', gridAutoFlow: 'row dense' }],
    [kids[0], { gridColumn: '2', gridRow: '1' }],
    [kids[1], { gridColumn: 'span 2', gridRow: '1' }],
    [kids[2], { gridRow: '1' }],
  ]);
  assert.deepEqual(kids.map((k) => box(res, k)), [
    [50, 0, 50, 50],
    [100, 0, 100, 50],
    [0, 0, 50, 50],
    [0, 50, 50, 50],
  ]);
});

test('grid: WPT fixed-row-column column sparse and dense locked columns', () => {
  const sparse = [0, 1, 2, 3].map(() => el({}));
  const rootS = el({ display: 'grid', width: 400 }, sparse);
  const resS = gridLayout(rootS, [
    [rootS, { gridAutoColumns: '50px', gridAutoRows: '50px', gridAutoFlow: 'column' }],
    [sparse[0], { gridColumn: '1', gridRow: '2' }],
    [sparse[1], { gridColumn: '1', gridRow: 'span 2' }],
    [sparse[2], { gridColumn: '1' }],
  ]);
  assert.deepEqual(sparse.map((k) => box(resS, k)), [
    [0, 50, 50, 50],
    [0, 100, 50, 100],
    [0, 200, 50, 50],
    [0, 0, 50, 50],
  ]);

  const dense = [0, 1, 2, 3].map(() => el({}));
  const rootD = el({ display: 'grid', width: 400 }, dense);
  const resD = gridLayout(rootD, [
    [rootD, { gridAutoColumns: '50px', gridAutoRows: '50px', gridAutoFlow: 'column dense' }],
    [dense[0], { gridColumn: '1', gridRow: '2' }],
    [dense[1], { gridColumn: '1', gridRow: 'span 2' }],
    [dense[2], { gridColumn: '1' }],
  ]);
  assert.deepEqual(dense.map((k) => box(resD, k)), [
    [0, 50, 50, 50],
    [0, 100, 50, 100],
    [0, 0, 50, 50],
    [50, 0, 50, 50],
  ]);
});

test('grid: column sparse spanning item and cursor across columns', () => {
  const kids = [0, 1, 2, 3, 4, 5].map(() => el({}));
  const root = el({ display: 'grid', width: 500 }, kids);
  const res = gridLayout(root, [
    [root, { gridAutoColumns: '50px', gridAutoRows: '50px', gridAutoFlow: 'column sparse' }],
    [kids[0], { gridColumn: '1', gridRow: '2' }],
    [kids[1], { gridColumn: '2', gridRow: '1' }],
    [kids[2], { gridColumn: '1 / span 2', gridRow: 'auto' }],
    [kids[3], { gridColumn: '1' }],
    [kids[4], { gridColumn: '2' }],
  ]);
  assert.deepEqual(kids.map((k) => box(res, k)), [
    [0, 50, 50, 50],
    [50, 0, 50, 50],
    [0, 100, 100, 50],
    [0, 150, 50, 50],
    [50, 50, 50, 50],
    [0, 0, 50, 50],
  ]);
});

// ---------------------------------------------------------------------------
// M540 review r1 regressions: percentage width intrinsic contributions
// ---------------------------------------------------------------------------

test('grid: percentage width item does not inflate fr intrinsic contributions', () => {
  const t = text('a'.repeat(4));
  const a = el({ width: '100%' }, [t]);
  const b = el({ height: 20 });
  const root = el({ display: 'grid', width: 300 }, [a, b]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: '1fr 3fr', justifyContent: 'start' }]], { measureTextRun: charMeasurer(10, 20) });
  assert.deepEqual(box(res, a), [0, 0, 75, 20]);
  assert.deepEqual(box(res, b), [75, 0, 225, 20]);
});

test('grid: percentage width item min-content contribution ignores percentage width', () => {
  const t = text('a'.repeat(8));
  const a = el({ width: '50%' }, [t]);
  const b = el({ height: 20 });
  const root = el({ display: 'grid', width: 300 }, [a, b]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: 'min-content 1fr', justifyContent: 'start' }]], { measureTextRun: charMeasurer(10, 20) });
  // M557: inline text wrap — 8×10px text inside the 40px item wraps to 2 lines (height 40).
  assert.deepEqual(box(res, a), [0, 0, 40, 40]);
  assert.deepEqual(box(res, b), [80, 0, 220, 20]);
});

test('grid: percentage width item auto track contribution uses content width', () => {
  const t = text('a'.repeat(4));
  const a = el({ width: '100%' }, [t]);
  const b = el({ height: 20 });
  const root = el({ display: 'grid', width: 300 }, [a, b]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: 'auto 100px', justifyContent: 'start' }]], { measureTextRun: charMeasurer(10, 20) });
  assert.deepEqual(box(res, a), [0, 0, 40, 20]);
  assert.deepEqual(box(res, b), [40, 0, 100, 20]);
});

test('grid: percentage width item still honors px min-width in intrinsic contribution', () => {
  const t = text('a'.repeat(8));
  const a = el({ width: '100%', minWidth: 120 }, [t]);
  const b = el({ height: 20 });
  const root = el({ display: 'grid', width: 300 }, [a, b]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: 'auto 100px', justifyContent: 'start' }]], { measureTextRun: charMeasurer(10, 20) });
  assert.deepEqual(box(res, a), [0, 0, 120, 20]);
  assert.deepEqual(box(res, b), [120, 0, 100, 20]);
});

test('grid: percentage width nested grid keeps content-based intrinsic contribution', () => {
  const l1 = el({ height: 10 });
  const l2 = el({ height: 10 });
  const inner = el({ display: 'grid', width: '50%' }, [l1, l2]);
  const b = el({ height: 10 });
  const root = el({ display: 'grid', width: 300 }, [inner, b]);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: 'auto 100px', justifyContent: 'start' }],
    [inner, { gridTemplateColumns: '80px 40px' }],
  ]);
  assert.deepEqual(box(res, inner), [0, 0, 60, 10]);
  assert.deepEqual(box(res, b), [120, 0, 100, 10]);
});

// ---------------------------------------------------------------------------
// M540 review r1 regressions: implicit track cycling (grid-auto-*)
// ---------------------------------------------------------------------------

test('grid: gridAutoColumns cycles trailing implicit track sizes', () => {
  const kids = [0, 1, 2].map(() => el({ height: 10 }));
  const root = el({ display: 'grid', width: 300 }, kids);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: '50px', gridAutoColumns: '30px 10px' }],
    [kids[0], { gridColumn: '1 / 2' }],
    [kids[1], { gridColumn: '2 / 3' }],
    [kids[2], { gridColumn: '3 / 4' }],
  ]);
  assert.deepEqual(box(res, kids[0]), [0, 0, 50, 10]);
  assert.deepEqual(box(res, kids[1]), [50, 0, 30, 10]);
  assert.deepEqual(box(res, kids[2]), [80, 0, 10, 10]);
});

test('grid: gridAutoRows cycles trailing implicit row sizes', () => {
  const kids = [0, 1, 2].map(() => el({ height: 10 }));
  const root = el({ display: 'grid', width: 100 }, kids);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: '1fr', gridTemplateRows: '50px', gridAutoRows: '20px 40px' }],
    [kids[0], { gridRow: '2' }],
    [kids[1], { gridRow: '3' }],
    [kids[2], { gridRow: '4' }],
  ]);
  assert.equal(res.nodes.get(kids[0]).y, 50);
  assert.equal(res.nodes.get(kids[1]).y, 70);
  assert.equal(res.nodes.get(kids[2]).y, 110);
  assert.equal(res.nodes.get(root).h, 130);
});

test('grid: gridAutoColumns cycles leading implicit tracks backwards from explicit grid', () => {
  const kids = [0, 1, 2].map(() => el({}));
  const root = el({ display: 'grid', width: 300 }, kids);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: '50px', gridTemplateRows: '40px', gridAutoColumns: '30px 10px', gridAutoRows: '20px' }],
    [kids[0], { gridColumn: '-4 / -3', gridRow: '1 / 2' }],
    [kids[1], { gridColumn: '-3 / -2', gridRow: '1 / 2' }],
    [kids[2], { gridColumn: '1 / 2', gridRow: '1 / 2' }],
  ]);
  assert.deepEqual(box(res, kids[0]), [0, 0, 30, 40]);
  assert.deepEqual(box(res, kids[1]), [30, 0, 10, 40]);
  assert.deepEqual(box(res, kids[2]), [40, 0, 50, 40]);
});

test('grid: gridAutoRows cycles leading implicit tracks backwards from explicit grid', () => {
  const kids = [0, 1, 2].map(() => el({}));
  const root = el({ display: 'grid', width: 300 }, kids);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: '50px', gridTemplateRows: '50px', gridAutoRows: '20px 40px' }],
    [kids[0], { gridRow: '-4 / -3', gridColumn: '1 / 2' }],
    [kids[1], { gridRow: '-3 / -2', gridColumn: '1 / 2' }],
    [kids[2], { gridRow: '1 / 2', gridColumn: '1 / 2' }],
  ]);
  assert.deepEqual(box(res, kids[0]), [0, 0, 50, 20]);
  assert.deepEqual(box(res, kids[1]), [0, 20, 50, 40]);
  assert.deepEqual(box(res, kids[2]), [0, 60, 50, 50]);
  assert.equal(res.nodes.get(root).h, 110);
});

// ---------------------------------------------------------------------------
// M540 review r1 regressions: leading implicit tracks and §8.3.1 conflicts
// ---------------------------------------------------------------------------

test('grid: negative line before explicit start creates leading implicit column with gap', () => {
  const kids = [0, 1, 2].map(() => el({}));
  const root = el({ display: 'grid', width: 400 }, kids);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: '50px 50px', gridTemplateRows: '40px', gridAutoColumns: '30px', columnGap: '10px' }],
    [kids[0], { gridColumn: '-4 / -3', gridRow: '1 / 2' }],
    [kids[1], { gridColumn: '1 / 2', gridRow: '1 / 2' }],
    [kids[2], { gridColumn: '2 / 3', gridRow: '1 / 2' }],
  ]);
  assert.deepEqual(box(res, kids[0]), [0, 0, 30, 40]);
  assert.deepEqual(box(res, kids[1]), [40, 0, 50, 40]);
  assert.deepEqual(box(res, kids[2]), [100, 0, 50, 40]);
});

test('grid: negative lines inside explicit grid and mixed signs resolve against explicit count', () => {
  const kids = [0, 1, 2, 3, 4].map(() => el({}));
  const root = el({ display: 'grid', width: 500 }, kids);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: '50px 50px 50px', gridTemplateRows: '40px 40px' }],
    [kids[0], { gridColumn: '-4 / -3', gridRow: '-3 / -2' }],
    [kids[1], { gridColumn: '-3 / -2', gridRow: '-3 / -2' }],
    [kids[2], { gridColumn: '-2 / -1', gridRow: '-2 / -1' }],
    [kids[3], { gridColumn: '3 / -1', gridRow: '1 / -2' }],
    [kids[4], { gridColumn: '-4 / 2', gridRow: '-3 / 2' }],
  ]);
  assert.deepEqual(kids.map((k) => box(res, k)), [
    [0, 0, 50, 40],
    [50, 0, 50, 40],
    [100, 40, 50, 40],
    [100, 0, 50, 40],
    [0, 0, 50, 40],
  ]);
});

test('grid: leading implicit row generated by a negative row line', () => {
  const kids = [0, 1].map(() => el({}));
  const root = el({ display: 'grid', width: 400 }, kids);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: '50px 50px 50px', gridTemplateRows: '40px', gridAutoRows: '20px' }],
    [kids[0], { gridRow: '-3 / -2', gridColumn: '1 / 2' }],
    [kids[1], { gridRow: '1 / 2', gridColumn: '1 / 2' }],
  ]);
  assert.deepEqual(box(res, kids[0]), [0, 0, 50, 20]);
  assert.deepEqual(box(res, kids[1]), [0, 20, 50, 40]);
  assert.equal(res.nodes.get(root).h, 60);
});

test('grid: auto start with negative definite end creates leading implicit columns', () => {
  const a = el({ height: 10 });
  const root = el({ display: 'grid', width: 1000 }, [a]);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: 'repeat(4, 50px)', gridAutoColumns: '170px', justifyContent: 'start' }],
    [a, { gridColumn: 'auto / -8' }],
  ]);
  assert.deepEqual(box(res, a), [0, 0, 170, 10]);
  assert.equal(res.nodes.get(root).w, 1000);
});

test('grid: auto / -10 and auto / -8 generate leading implicit rows and columns', () => {
  for (const flow of ['row', 'column']) {
    const a = el({ width: 50, height: 30 });
    const b = el({ width: 170, height: 100 });
    const root = el({ display: 'grid', width: 1000 }, [a, b]);
    const res = gridLayout(root, [
      [root, { gridTemplateColumns: '50px 100px 150px 200px', gridTemplateRows: '50px 100px 150px 200px', gridAutoFlow: flow, justifyContent: 'start' }],
      [a, { gridRow: 'auto / -10', gridColumn: '1' }],
      [b, { gridRow: '2', gridColumn: 'auto / -8' }],
    ]);
    assert.deepEqual(box(res, a), [170, 0, 50, 30], `flow=${flow} a`);
    assert.deepEqual(box(res, b), [0, 80, 170, 100], `flow=${flow} b`);
    assert.equal(res.nodes.get(root).h, 530, `flow=${flow} height`);
  }
});

test('grid: auto / 10 and auto / 8 place past the explicit grid in both flows', () => {
  for (const flow of ['row', 'column']) {
    const a = el({ width: 50, height: 30 });
    const b = el({ width: 170, height: 100 });
    const root = el({ display: 'grid', width: 1000 }, [a, b]);
    const res = gridLayout(root, [
      [root, { gridTemplateColumns: '50px 100px 150px 200px', gridTemplateRows: '50px 100px 150px 200px', gridAutoFlow: flow, justifyContent: 'start' }],
      [a, { gridRow: 'auto / 10', gridColumn: '1' }],
      [b, { gridRow: '2', gridColumn: 'auto / 8' }],
    ]);
    assert.deepEqual(box(res, a), [0, 500, 50, 30], `flow=${flow} a`);
    assert.deepEqual(box(res, b), [500, 50, 170, 100], `flow=${flow} b`);
  }
});

test('grid: start line after end line swaps lines per §8.3.1', () => {
  const a = el({ height: 10 });
  const root = el({ display: 'grid', width: 400 }, [a]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: 'repeat(4, 100px)' }], [a, { gridColumn: '4 / 2' }]]);
  assert.deepEqual(box(res, a), [100, 0, 200, 10]);

  const b = el({ height: 10 });
  const root2 = el({ display: 'grid', width: 300 }, [b]);
  const res2 = gridLayout(root2, [[root2, { gridTemplateColumns: 'repeat(3, 50px)' }], [b, { gridColumn: '-1 / -2' }]]);
  assert.deepEqual(box(res2, b), [100, 0, 50, 10]);
});

test('grid: equal start and end lines drop the end line per §8.3.1', () => {
  const a = el({ height: 10 });
  const root = el({ display: 'grid', width: 800 }, [a]);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: 'repeat(4, 100px)', gridAutoColumns: '50px', justifyContent: 'start' }],
    [a, { gridColumn: '8 / 8' }],
  ]);
  assert.deepEqual(box(res, a), [550, 0, 50, 10]);
});

test('grid: auto start with positive definite end resolves to end - 1', () => {
  const a = el({ height: 10 });
  const root = el({ display: 'grid', width: 400 }, [a]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: 'repeat(4, 100px)' }], [a, { gridColumn: 'auto / 5' }]]);
  assert.deepEqual(box(res, a), [300, 0, 100, 10]);
});

test('grid: both-span placement drops the end span and span/line resolves start', () => {
  const a = el({ height: 10 });
  const root = el({ display: 'grid', width: 400 }, [a]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: 'repeat(4, 100px)' }], [a, { gridColumn: 'span 2 / span 3' }]]);
  assert.deepEqual(box(res, a), [0, 0, 200, 10]);

  const b = el({ height: 10 });
  const root2 = el({ display: 'grid', width: 400 }, [b]);
  const res2 = gridLayout(root2, [[root2, { gridTemplateColumns: 'repeat(4, 100px)' }], [b, { gridColumn: 'span 2 / 4' }]]);
  assert.deepEqual(box(res2, b), [100, 0, 200, 10]);
});

// ---------------------------------------------------------------------------
// M540 review r1 regressions: bounded line indices / spans / repeats
// ---------------------------------------------------------------------------

test('grid: huge positive line index is capped to a bounded implicit grid', () => {
  const a = el({ height: 10 });
  const root = el({ display: 'grid', width: 300 }, [a]);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: '100px', gridAutoColumns: '30px', justifyContent: 'start' }],
    [a, { gridColumn: '1000000' }],
  ]);
  assert.deepEqual(box(res, a), [30040, 0, 30, 10]);
  assert.equal(res.nodes.get(root).h, 10);
});

test('grid: huge negative line index is capped to a bounded leading implicit grid', () => {
  const a = el({ height: 10 });
  const root = el({ display: 'grid', width: 300 }, [a]);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: '100px', gridAutoColumns: '30px', justifyContent: 'start' }],
    [a, { gridColumn: '-5000000000' }],
  ]);
  assert.deepEqual(box(res, a), [0, 0, 30, 10]);
  assert.equal(res.nodes.get(root).h, 10);
});

test('grid: extreme line and span values never throw or produce non-finite boxes', () => {
  const values = ['5000000000', '999999999999999999999999999999999999', '-5000000000', '-999999999999999999999999999999999999', 'span 5000', 'span 999999999999999999999999'];
  for (const gridColumn of values) {
    const a = el({ height: 10 });
    const root = el({ display: 'grid', width: 400 }, [a]);
    const res = gridLayout(root, [
      [root, { gridTemplateColumns: '100px', gridAutoColumns: '30px', justifyContent: 'start' }],
      [a, { gridColumn }],
    ]);
    const b = res.nodes.get(a);
    assert.ok([b.x, b.y, b.w, b.h].every(Number.isFinite), `gridColumn=${gridColumn}`);
    assert.ok(b.x >= 0 && b.y >= 0 && b.w >= 0 && b.h >= 0, `gridColumn=${gridColumn}`);
    assert.ok(res.nodes.get(root).h <= 1000000, `gridColumn=${gridColumn}`);
  }
});

test('grid: auto neighbors of a huge line index stay bounded and wrap', () => {
  const kids = [0, 1, 2].map(() => el({ height: 10 }));
  const root = el({ display: 'grid', width: 400 }, kids);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: '100px', gridAutoColumns: '30px', justifyContent: 'start' }],
    [kids[1], { gridColumn: '1000000' }],
  ]);
  assert.deepEqual(box(res, kids[0]), [0, 0, 100, 10]);
  assert.deepEqual(box(res, kids[1]), [30040, 0, 30, 10]);
  assert.deepEqual(box(res, kids[2]), [0, 10, 100, 10]);
  assert.equal(res.nodes.get(root).h, 20);
});

test('grid: span beyond the track cap clamps to 1000 tracks', () => {
  const a = el({ height: 10 });
  const root = el({ display: 'grid', width: 300 }, [a]);
  const res = gridLayout(root, [
    [root, { gridTemplateColumns: 'repeat(4, 10px)', gridAutoColumns: '1px', justifyContent: 'start' }],
    [a, { gridColumn: 'span 5000' }],
  ]);
  assert.deepEqual(box(res, a), [0, 0, 4 * 10 + 996, 10]);
  assert.equal(res.nodes.get(root).h, 10);
});

test('grid: nested and huge repeat counts cap total tracks at 1000', () => {
  const a = el({ height: 10 });
  const root = el({ display: 'grid', width: 300 }, [a]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: 'repeat(1000, repeat(1000, 1px))' }]]);
  assert.deepEqual(box(res, a), [0, 0, 1, 10]);

  const b = el({ height: 10 });
  const root2 = el({ display: 'grid', width: 300 }, [b]);
  const res2 = gridLayout(root2, [[root2, { gridTemplateColumns: 'repeat(1000000000, 1px)' }]]);
  assert.deepEqual(box(res2, b), [0, 0, 1, 10]);
});

// ---------------------------------------------------------------------------
// M540 review r1 regressions: nested grid memoization
// ---------------------------------------------------------------------------

test('grid: nested grid intrinsic evaluation is memoized instead of exponential', () => {
  const styles = new Map();
  const build = (d) => {
    if (d === 0) return el({ height: 20 });
    const node = el({ display: 'grid' });
    node.children = [build(d - 1), build(d - 1)];
    styles.set(node, { gridTemplateColumns: '1fr 1fr' });
    return node;
  };
  const root = build(8);
  root.record = el({ display: 'grid', width: 256 }).record;
  let leaf = root;
  while (leaf.children && leaf.children.length) leaf = leaf.children[0];
  let calls = 0;
  const res = layout(root, {
    viewport: { width: 800, height: 600 },
    getGridStyle: (n) => {
      calls += 1;
      return styles.get(n) ?? null;
    },
  });
  assert.deepEqual(box(res, root), [0, 0, 256, 20]);
  assert.deepEqual(box(res, leaf), [0, 0, 1, 20]);
  assert.ok(calls > 0 && calls < 30000, `expected memoized call count, got ${calls}`);
});

test('grid: memoization caches reset between layout passes', () => {
  const a = el({ height: 10 });
  const b = el({ height: 10 });
  const root = el({ display: 'grid', width: 300 }, [a, b]);
  const styles = new Map([[root, { gridTemplateColumns: '1fr 1fr' }]]);
  const opts = { getGridStyle: (n) => styles.get(n) ?? null };
  const r1 = layout(root, opts);
  assert.deepEqual(box(r1, a), [0, 0, 150, 10]);
  assert.deepEqual(box(r1, b), [150, 0, 150, 10]);
  styles.set(root, { gridTemplateColumns: '1fr 3fr' });
  const r2 = layout(root, opts);
  assert.deepEqual(box(r2, a), [0, 0, 75, 10]);
  assert.deepEqual(box(r2, b), [75, 0, 225, 10]);
});

// ---------------------------------------------------------------------------
// M540 review r2 regression: track parsing depth cap (P2-new-1)
// ---------------------------------------------------------------------------

function assertFiniteBox(res, node) {
  const b = res.nodes.get(node);
  assert.ok(b, 'expected a layout box for the node');
  assert.ok([b.x, b.y, b.w, b.h].every(Number.isFinite), `non-finite box ${JSON.stringify({ x: b.x, y: b.y, w: b.w, h: b.h })}`);
  assert.ok(b.x >= 0 && b.y >= 0 && b.w >= 0 && b.h >= 0, `negative box ${JSON.stringify({ x: b.x, y: b.y, w: b.w, h: b.h })}`);
}

test('grid: deeply nested repeat() template string completes without throwing', () => {
  const depth = 2000;
  const deep = 'repeat(2, '.repeat(depth) + '1px' + ')'.repeat(depth);
  const a = el({ height: 10 });
  const b = el({ height: 10 });
  const root = el({ display: 'grid', width: 200 }, [a, b]);
  let res;
  assert.doesNotThrow(() => {
    res = gridLayout(root, [[root, { gridTemplateColumns: deep }]]);
  });
  for (const node of [a, b, root]) assertFiniteBox(res, node);
});

test('grid: very deeply nested repeat() template string completes without throwing', () => {
  const depth = 5000;
  const deep = 'repeat(2, '.repeat(depth) + '1px' + ')'.repeat(depth);
  const a = el({ height: 10 });
  const root = el({ display: 'grid', width: 200 }, [a]);
  let res;
  assert.doesNotThrow(() => {
    res = gridLayout(root, [[root, { gridTemplateColumns: deep }]]);
  });
  assertFiniteBox(res, a);
  assertFiniteBox(res, root);
});

test('grid: deep nested track array completes without throwing', () => {
  let deep = '1px';
  for (let i = 0; i < 20000; i++) deep = [deep];
  const a = el({ height: 10 });
  const b = el({ height: 10 });
  const root = el({ display: 'grid', width: 200 }, [a, b]);
  let res;
  assert.doesNotThrow(() => {
    res = gridLayout(root, [[root, { gridTemplateColumns: deep }]]);
  });
  for (const node of [a, b, root]) assertFiniteBox(res, node);
});

test('grid: deep nested rows template completes without throwing', () => {
  const depth = 2000;
  const deep = 'repeat(2, '.repeat(depth) + '1px' + ')'.repeat(depth);
  const a = el({ height: 10 });
  const root = el({ display: 'grid', width: 200 }, [a]);
  let res;
  assert.doesNotThrow(() => {
    res = gridLayout(root, [[root, { gridTemplateRows: deep }]]);
  });
  assertFiniteBox(res, a);
  assertFiniteBox(res, root);
});

test('grid: shallow nested repeat template still parses exactly', () => {
  const a = el({ height: 10 });
  const b = el({ height: 10 });
  const c = el({ height: 10 });
  const root = el({ display: 'grid', width: 300 }, [a, b, c]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: 'repeat(3, 1fr)' }]]);
  assert.deepEqual(box(res, a), [0, 0, 100, 10]);
  assert.deepEqual(box(res, b), [100, 0, 100, 10]);
  assert.deepEqual(box(res, c), [200, 0, 100, 10]);
});

test('grid: moderately nested repeat template still parses exactly', () => {
  const depth = 20;
  const deep = 'repeat(2, '.repeat(depth) + '1px' + ')'.repeat(depth);
  const a = el({ height: 10 });
  const b = el({ height: 10 });
  const root = el({ display: 'grid', width: 200 }, [a, b]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: deep, justifyContent: 'start' }]]);
  assertFiniteBox(res, a);
  assertFiniteBox(res, b);
});

test('grid: shallow nested track array still parses exactly', () => {
  const a = el({ height: 10 });
  const b = el({ height: 10 });
  const root = el({ display: 'grid', width: 300 }, [a, b]);
  const res = gridLayout(root, [[root, { gridTemplateColumns: [['100px'], '200px'] }]]);
  assert.deepEqual(box(res, a), [0, 0, 100, 10]);
  assert.deepEqual(box(res, b), [100, 0, 200, 10]);
});

// ---------------------------------------------------------------------------
// M540 review r3 regression: shared child-visit budget for branching arrays (P2-r3-1)
// ---------------------------------------------------------------------------

function branchingTrackArray(fanout, depth) {
  let arr = '1px';
  for (let i = 0; i < depth; i++) arr = new Array(fanout).fill(arr);
  return arr;
}

test('grid: branching nested track array past depth cap completes quickly (fanout 2, depth 34)', () => {
  const deep = branchingTrackArray(2, 34);
  const a = el({ height: 10 });
  const b = el({ height: 10 });
  const root = el({ display: 'grid', width: 200 }, [a, b]);
  const started = performance.now();
  let res;
  assert.doesNotThrow(() => {
    res = gridLayout(root, [[root, { gridTemplateColumns: deep }]]);
  });
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1000, `expected bounded parse time, got ${elapsed.toFixed(1)}ms`);
  for (const node of [a, b, root]) assertFiniteBox(res, node);
});

test('grid: wide branching nested track array completes quickly (fanout 10, depth 40)', () => {
  const deep = branchingTrackArray(10, 40);
  const a = el({ height: 10 });
  const b = el({ height: 10 });
  const root = el({ display: 'grid', width: 200 }, [a, b]);
  const started = performance.now();
  let res;
  assert.doesNotThrow(() => {
    res = gridLayout(root, [[root, { gridTemplateColumns: deep }]]);
  });
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1000, `expected bounded parse time, got ${elapsed.toFixed(1)}ms`);
  for (const node of [a, b, root]) assertFiniteBox(res, node);
});

test('grid: deeply branching track array completes quickly (fanout 2, depth 100)', () => {
  const deep = branchingTrackArray(2, 100);
  const a = el({ height: 10 });
  const b = el({ height: 10 });
  const root = el({ display: 'grid', width: 200 }, [a, b]);
  const started = performance.now();
  let res;
  assert.doesNotThrow(() => {
    res = gridLayout(root, [[root, { gridTemplateColumns: deep }]]);
  });
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1000, `expected bounded parse time, got ${elapsed.toFixed(1)}ms`);
  for (const node of [a, b, root]) assertFiniteBox(res, node);
});

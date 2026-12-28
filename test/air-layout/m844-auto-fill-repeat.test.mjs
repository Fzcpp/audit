import test from 'node:test';
import assert from 'node:assert/strict';
import { el, layout } from './helpers.mjs';

function gridLayout(root, styleEntries, options = {}) {
  const map = styleEntries instanceof Map ? styleEntries : new Map(styleEntries);
  return layout(root, { ...options, getGridStyle: (node) => (map.get(node) ?? null) });
}

function box(res, node) {
  const b = res.nodes.get(node);
  return [b.x, b.y, b.w, b.h];
}

test('M844: repeat(auto-fill, minmax(118px, 1fr)) regression — clash card-collection grid keeps sole-column fallback gone', () => {
  const kids = [0, 1, 2, 3].map(() => el({ height: 30 }));
  const root = el({ display: 'grid', width: 380 }, kids);
  const res = gridLayout(root, [[root, {
    gridTemplateColumns: 'repeat(auto-fill, minmax(118px, 1fr))',
    gap: '10px',
  }]]);
  // 118*3 + 2*10 = 374 <= 380, 118*4 + 3*10 = 502 > 380 => 3 columns, first row holds 3 items.
  assert.equal(res.nodes.get(kids[1]).y, 0);
  assert.equal(res.nodes.get(kids[2]).y, 0);
  assert.equal(res.nodes.get(kids[3]).y, 40);
  assert.ok(res.nodes.get(kids[1]).x > 0, 'second item must not collapse to sole column');
  assert.equal(res.nodes.get(root).h, 70);
});

test('M844: repeat(auto-fill, 100px) fixed-size tracks fill the container', () => {
  const kids = [0, 1, 2, 3].map(() => el({ height: 10 }));
  const root = el({ display: 'grid', width: 300 }, kids);
  const res = gridLayout(root, [[root, {
    gridTemplateColumns: 'repeat(auto-fill, 100px)',
    justifyContent: 'start',
  }]]);
  assert.deepEqual(box(res, kids[0]), [0, 0, 100, 10]);
  assert.deepEqual(box(res, kids[1]), [100, 0, 100, 10]);
  assert.deepEqual(box(res, kids[2]), [200, 0, 100, 10]);
  assert.deepEqual(box(res, kids[3]), [0, 10, 100, 10]);
});

test('M844: repeat(auto-fit, minmax(120px, 1fr)) behaves like auto-fill for track count', () => {
  const kids = [0, 1, 2].map(() => el({ height: 10 }));
  const root = el({ display: 'grid', width: 360 }, kids);
  const res = gridLayout(root, [[root, {
    gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))',
  }]]);
  // 120*3 = 360 fits exactly => 3 columns of 120.
  assert.deepEqual(box(res, kids[0]), [0, 0, 120, 10]);
  assert.deepEqual(box(res, kids[1]), [120, 0, 120, 10]);
  assert.deepEqual(box(res, kids[2]), [240, 0, 120, 10]);
});

test('M844: auto-repeat with a fixed sibling accounts for the sibling size and gap', () => {
  const kids = [0, 1, 2, 3, 4].map(() => el({ height: 10 }));
  const root = el({ display: 'grid', width: 400 }, kids);
  const res = gridLayout(root, [[root, {
    gridTemplateColumns: '50px repeat(auto-fill, 100px)',
    columnGap: '10px',
    justifyContent: 'start',
  }]]);
  // fixed 50 + N*100 + 10*N (gaps between N+1 tracks = N) <= 400 => N=3 (50+300+30=380).
  assert.deepEqual(box(res, kids[0]), [0, 0, 50, 10]);
  assert.deepEqual(box(res, kids[1]), [60, 0, 100, 10]);
  assert.deepEqual(box(res, kids[2]), [170, 0, 100, 10]);
  assert.deepEqual(box(res, kids[3]), [280, 0, 100, 10]);
  assert.deepEqual(box(res, kids[4]), [0, 10, 50, 10]);
});

test('M844: auto-repeat never drops below one repetition when nothing fits', () => {
  const kids = [0, 1].map(() => el({ height: 10 }));
  const root = el({ display: 'grid', width: 50 }, kids);
  const res = gridLayout(root, [[root, {
    gridTemplateColumns: 'repeat(auto-fill, minmax(98px, 1fr))',
  }]]);
  // One repetition kept: the fr track freezes at its 98px minimum base and overflows the 50px container.
  assert.deepEqual(box(res, kids[0]), [0, 0, 98, 10]);
  assert.deepEqual(box(res, kids[1]), [0, 10, 98, 10]);
});

test('M844: auto-repeat with a percentage minimum resolves against the container width', () => {
  const kids = [0, 1, 2, 3].map(() => el({ height: 10 }));
  const root = el({ display: 'grid', width: 400 }, kids);
  const res = gridLayout(root, [[root, {
    gridTemplateColumns: 'repeat(auto-fill, minmax(25%, 1fr))',
    justifyContent: 'start',
  }]]);
  // 25% of 400 = 100 => 4 tracks of 100 (fr expands to fill).
  assert.deepEqual(box(res, kids[0]), [0, 0, 100, 10]);
  assert.deepEqual(box(res, kids[1]), [100, 0, 100, 10]);
  assert.deepEqual(box(res, kids[2]), [200, 0, 100, 10]);
  assert.deepEqual(box(res, kids[3]), [300, 0, 100, 10]);
});

test('M844: auto-repeat without a definite minimum falls back to one repetition', () => {
  const kids = [0, 1].map(() => el({ width: 40, height: 10 }));
  const root = el({ display: 'grid', width: 300 }, kids);
  const res = gridLayout(root, [[root, {
    gridTemplateColumns: 'repeat(auto-fill, auto)',
    justifyContent: 'start',
  }]]);
  // auto minimum is indefinite => single repetition; the lone auto track sizes to content (40px).
  assert.deepEqual(box(res, kids[0]), [0, 0, 40, 10]);
  assert.deepEqual(box(res, kids[1]), [0, 10, 40, 10]);
});

test('M844: auto-repeat count is capped at the axis track cap', () => {
  const a = el({ height: 10 });
  const root = el({ display: 'grid', width: 100000 }, [a]);
  const res = gridLayout(root, [[root, {
    gridTemplateColumns: 'repeat(auto-fill, 1px)',
    justifyContent: 'start',
  }]]);
  const b = res.nodes.get(a);
  assert.ok([b.x, b.y, b.w, b.h].every(Number.isFinite));
  assert.equal(b.w, 1);
});

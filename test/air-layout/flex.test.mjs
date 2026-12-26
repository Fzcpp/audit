import test from 'node:test';
import assert from 'node:assert/strict';
import { UNIT } from '../../src/air-contracts/style-contract.mjs';
import { el, text, layout, charMeasurer, assertClose } from './helpers.mjs';

test('flex row: items laid side by side, align-items stretch equalizes heights', () => {
  const a = el({ width: 100 }, [el({ height: 20 })]);
  const b = el({ width: 100 }, [el({ height: 40 })]);
  const root = el({ display: 'flex', width: 300 }, [a, b]);
  const res = layout(root);
  assert.deepEqual([res.nodes.get(a).x, res.nodes.get(a).w, res.nodes.get(a).h], [0, 100, 40]);
  assert.deepEqual([res.nodes.get(b).x, res.nodes.get(b).w, res.nodes.get(b).h], [100, 100, 40]);
  assert.equal(res.nodes.get(root).h, 40);
});

test('flex column stacks items with gapY and stretches width', () => {
  const a = el({ height: 30 });
  const b = el({ height: 40 });
  const root = el({ display: 'flex', flexDirection: 'column', width: 200, gapY: 10 }, [a, b]);
  const res = layout(root);
  assert.deepEqual([res.nodes.get(a).x, res.nodes.get(a).y, res.nodes.get(a).w, res.nodes.get(a).h], [0, 0, 200, 30]);
  assert.deepEqual([res.nodes.get(b).x, res.nodes.get(b).y, res.nodes.get(b).w, res.nodes.get(b).h], [0, 40, 200, 40]);
  assert.equal(res.nodes.get(root).h, 80);
});

test('flex-grow distributes free space equally', () => {
  const a = el({ width: 50, flexGrow: 1, height: 10 });
  const b = el({ width: 50, flexGrow: 1, height: 10 });
  const root = el({ display: 'flex', width: 300 }, [a, b]);
  const res = layout(root);
  assert.equal(res.nodes.get(a).w, 150);
  assert.equal(res.nodes.get(b).w, 150);
  assert.equal(res.nodes.get(b).x, 150);
});

test('flex-grow distributes proportionally to grow factors', () => {
  const a = el({ width: 0, flexGrow: 1, height: 10 });
  const b = el({ width: 0, flexGrow: 3, height: 10 });
  const root = el({ display: 'flex', width: 400 }, [a, b]);
  const res = layout(root);
  assert.equal(res.nodes.get(a).w, 100);
  assert.equal(res.nodes.get(b).w, 300);
});

test('flex-shrink shrinks proportionally and honors min-width clamping', () => {
  const a1 = el({ width: 200, height: 10 });
  const b1 = el({ width: 200, height: 10 });
  const root1 = el({ display: 'flex', width: 300 }, [a1, b1]);
  const res1 = layout(root1);
  assert.equal(res1.nodes.get(a1).w, 150);
  assert.equal(res1.nodes.get(b1).w, 150);

  const a2 = el({ width: 200, minWidth: 180, height: 10 });
  const b2 = el({ width: 200, height: 10 });
  const root2 = el({ display: 'flex', width: 300 }, [a2, b2]);
  const res2 = layout(root2);
  assert.equal(res2.nodes.get(a2).w, 180);
  assert.equal(res2.nodes.get(b2).w, 120);
});

test('flex-shrink: 0 keeps item at base size while sibling absorbs overflow', () => {
  const a = el({ width: 200, flexShrink: 0, height: 10 });
  const b = el({ width: 200, height: 10 });
  const root = el({ display: 'flex', width: 300 }, [a, b]);
  const res = layout(root);
  assert.equal(res.nodes.get(a).w, 200);
  assert.equal(res.nodes.get(b).w, 100);
});

test('flex-basis via options.getFlexBasis overrides width (px and percent)', () => {
  const a = el({ width: 50, flexGrow: 1, height: 10 });
  const b = el({ width: 80, flexGrow: 1, height: 10 });
  const root = el({ display: 'flex', width: 300 }, [a, b]);
  const bases = new Map([[a, { unit: UNIT.PX, value: 100 }], [b, '50%']]);
  const res = layout(root, { getFlexBasis: (n) => bases.get(n) });
  assert.equal(res.nodes.get(a).w, 125);
  assert.equal(res.nodes.get(b).w, 175);
});

test('flex-basis overrides width even without grow; auto basis falls back to width', () => {
  const a = el({ width: 50, height: 10 });
  const b = el({ width: 80, height: 10 });
  const root = el({ display: 'flex', width: 300 }, [a, b]);
  const res = layout(root, {
    getFlexBasis: (n) => (n === a ? 100 : 'auto'),
  });
  assert.equal(res.nodes.get(a).w, 100);
  assert.equal(res.nodes.get(b).w, 80);
  const res2 = layout(root, {
    getFlexBasis: (n) => (n === a ? { unit: 'px', value: 110 } : 90),
  });
  assert.equal(res2.nodes.get(a).w, 110);
  assert.equal(res2.nodes.get(b).w, 90);
});

test('flex gap: gapX between row items and gapY between wrapped lines', () => {
  const a = el({ width: 100, height: 20 });
  const b = el({ width: 100, height: 20 });
  const c = el({ width: 100, height: 20 });
  const root = el({ display: 'flex', flexWrap: 'wrap', width: 300, height: 100, gapX: 10, gapY: 10, alignItems: 'flex-start' }, [a, b, c]);
  const res = layout(root);
  assert.deepEqual([res.nodes.get(a).x, res.nodes.get(a).y], [0, 0]);
  assert.deepEqual([res.nodes.get(b).x, res.nodes.get(b).y], [110, 0]);
  assert.deepEqual([res.nodes.get(c).x, res.nodes.get(c).y], [0, 30]);
});

test('justify-content: center, flex-end, flex-start, normal', () => {
  const mk = (justify) => {
    const a = el({ width: 50, height: 10 });
    const b = el({ width: 50, height: 10 });
    const root = el({ display: 'flex', width: 300, justifyContent: justify, alignItems: 'flex-start' }, [a, b]);
    const res = layout(root);
    return [res.nodes.get(a).x, res.nodes.get(b).x];
  };
  assert.deepEqual(mk('center'), [100, 150]);
  assert.deepEqual(mk('flex-end'), [200, 250]);
  assert.deepEqual(mk('flex-start'), [0, 50]);
  assert.deepEqual(mk('normal'), [0, 50]);
});

test('justify-content: space-between, space-around, space-evenly', () => {
  const mk = (justify) => {
    const a = el({ width: 50, height: 10 });
    const b = el({ width: 50, height: 10 });
    const root = el({ display: 'flex', width: 300, justifyContent: justify, alignItems: 'flex-start' }, [a, b]);
    const res = layout(root);
    return [res.nodes.get(a).x, res.nodes.get(b).x];
  };
  assert.deepEqual(mk('space-between'), [0, 250]);
  assert.deepEqual(mk('space-around'), [50, 200]);
  const evenly = mk('space-evenly');
  assertClose(evenly[0], 200 / 3, 1e-9, 'space-evenly first');
  assertClose(evenly[1], 200 / 3 + 50 + 200 / 3, 1e-9, 'space-evenly second');
});

test('align-items: center / flex-end / flex-start / stretch with explicit heights', () => {
  const mk = (alignItems, height) => {
    const a = el(height === undefined ? { width: 50 } : { width: 50, height }, [el({ height: 20 })]);
    const root = el({ display: 'flex', width: 200, height: 60, alignItems }, [a]);
    const res = layout(root);
    return [res.nodes.get(a).y, res.nodes.get(a).h];
  };
  assert.deepEqual(mk('center', 20), [20, 20]);
  assert.deepEqual(mk('flex-end', 20), [40, 20]);
  assert.deepEqual(mk('flex-start', 20), [0, 20]);
  assert.deepEqual(mk('stretch', 20), [0, 20]);
  assert.deepEqual(mk('stretch', undefined), [0, 60]);
  assert.deepEqual(mk('center', undefined), [20, 20]);
});

test('flex-wrap breaks lines when row items overflow container width', () => {
  const a = el({ width: 40, height: 20 });
  const b = el({ width: 40, height: 20 });
  const c = el({ width: 40, height: 20 });
  const root = el({ display: 'flex', flexWrap: 'wrap', width: 100 }, [a, b, c]);
  const res = layout(root);
  assert.deepEqual([res.nodes.get(a).x, res.nodes.get(a).y], [0, 0]);
  assert.deepEqual([res.nodes.get(b).x, res.nodes.get(b).y], [40, 0]);
  assert.deepEqual([res.nodes.get(c).x, res.nodes.get(c).y], [0, 20]);
  assert.equal(res.nodes.get(root).h, 40);
});

test('flex row-reverse places first child at main-end (right side)', () => {
  const a = el({ width: 50, height: 10 });
  const b = el({ width: 50, height: 10 });
  const root = el({ display: 'flex', flexDirection: 'row-reverse', width: 200, gapX: 10, alignItems: 'flex-start' }, [a, b]);
  const res = layout(root);
  assert.equal(res.nodes.get(a).x, 150);
  assert.equal(res.nodes.get(b).x, 90);
});

test('flex column-reverse anchors items from bottom', () => {
  const a = el({ height: 30 });
  const b = el({ height: 30 });
  const root = el({ display: 'flex', flexDirection: 'column-reverse', width: 100, height: 200 }, [a, b]);
  const res = layout(root);
  assert.equal(res.nodes.get(a).y, 170);
  assert.equal(res.nodes.get(b).y, 140);
});

test('flex column-reverse with auto height reverses around total content height', () => {
  const a = el({ height: 30 });
  const b = el({ height: 30 });
  const root = el({ display: 'flex', flexDirection: 'column-reverse', width: 100 }, [a, b]);
  const res = layout(root);
  assert.equal(res.nodes.get(root).h, 60);
  assert.equal(res.nodes.get(a).y, 30);
  assert.equal(res.nodes.get(b).y, 0);
});

test('flex wrap-reverse stacks lines from the cross-end', () => {
  const a = el({ width: 60, height: 20 });
  const b = el({ width: 60, height: 20 });
  const root = el({ display: 'flex', flexWrap: 'wrap-reverse', width: 100 }, [a, b]);
  const res = layout(root);
  assert.equal(res.nodes.get(root).h, 40);
  assert.equal(res.nodes.get(a).y, 20);
  assert.equal(res.nodes.get(b).y, 0);
});

test('flex-grow respects max-width clamping and redistributes remainder', () => {
  const a = el({ width: 0, flexGrow: 1, maxWidth: 80, height: 10 });
  const b = el({ width: 0, flexGrow: 1, height: 10 });
  const root = el({ display: 'flex', width: 400 }, [a, b]);
  const res = layout(root);
  assert.equal(res.nodes.get(a).w, 80);
  assert.equal(res.nodes.get(b).w, 320);
});

test('flex text child becomes anonymous flex item with measured size', () => {
  const measureTextRun = charMeasurer(10, 20);
  const t = text('hello');
  const box = el({ width: 100, height: 10 }, [el({ height: 10 })]);
  const root = el({ display: 'flex', width: 300, alignItems: 'center' }, [t, box]);
  const res = layout(root, { measureTextRun });
  const tb = res.nodes.get(t);
  assert.deepEqual([tb.x, tb.y, tb.w, tb.h], [0, 0, 50, 20]);
  assert.deepEqual(tb.lines, [{ x: 0, y: 0, w: 50, h: 20 }]);
  const bb = res.nodes.get(box);
  assert.deepEqual([bb.x, bb.y, bb.w, bb.h], [50, 5, 100, 10]);
  assert.equal(res.nodes.get(root).h, 20);
});

test('inline-flex shrinks to content width inside block flow', () => {
  const a = el({ width: 30, height: 20 });
  const b = el({ width: 40, height: 20 });
  const flex = el({ display: 'inline-flex' }, [a, b]);
  const root = el({ width: 300 }, [flex]);
  const res = layout(root);
  assert.deepEqual([res.nodes.get(flex).x, res.nodes.get(flex).y, res.nodes.get(flex).w, res.nodes.get(flex).h], [0, 0, 70, 20]);
  assert.equal(res.nodes.get(a).x, 0);
  assert.equal(res.nodes.get(b).x, 30);
});

test('absolute child inside flex is excluded from flex items and uses flex container as containing block when positioned', () => {
  const a = el({ width: 50, height: 10 });
  const abs = el({ position: 'absolute', left: 5, top: 5, width: 10, height: 10 });
  const root = el({ display: 'flex', position: 'relative', width: 200 }, [a, abs]);
  const res = layout(root);
  assert.equal(res.nodes.get(a).x, 0);
  assert.equal(res.nodes.get(a).w, 50);
  assert.equal(res.nodes.get(root).h, 10);
  assert.deepEqual([res.nodes.get(abs).x, res.nodes.get(abs).y], [5, 5]);
});

test('flex column with flex-grow shares definite container height', () => {
  const a = el({ flexGrow: 1 });
  const b = el({ flexGrow: 2 });
  const root = el({ display: 'flex', flexDirection: 'column', width: 100, height: 300 }, [a, b]);
  const res = layout(root);
  assert.equal(res.nodes.get(a).h, 100);
  assert.equal(res.nodes.get(b).h, 200);
  assert.equal(res.nodes.get(b).y, 100);
});

test('flex column shrink with definite height', () => {
  const a = el({ height: 200 });
  const b = el({ height: 200 });
  const root = el({ display: 'flex', flexDirection: 'column', width: 100, height: 300 }, [a, b]);
  const res = layout(root);
  assert.equal(res.nodes.get(a).h, 150);
  assert.equal(res.nodes.get(b).h, 150);
});

test('flex container with auto height inside block flow contributes flex content height', () => {
  const row = el({ display: 'flex', gapX: 5 }, [el({ width: 30, height: 10 }), el({ width: 30, height: 10 })]);
  const below = el({ height: 15 });
  const root = el({ width: 200 }, [row, below]);
  const res = layout(root);
  assert.equal(res.nodes.get(row).h, 10);
  assert.equal(res.nodes.get(below).y, 10);
  assert.equal(res.nodes.get(root).h, 25);
});

test('flex item percentage width resolves against container content width', () => {
  const a = el({ width: '25%', height: 10 });
  const root = el({ display: 'flex', width: 400 }, [a]);
  const res = layout(root);
  assert.equal(res.nodes.get(a).w, 100);
});

test('flex item with relative offset shifts its subtree without changing flex placement', () => {
  const inner = el({ height: 10 });
  const a = el({ position: 'relative', left: 7, top: 3, width: 40 }, [inner]);
  const b = el({ width: 40, height: 10 });
  const root = el({ display: 'flex', width: 200, alignItems: 'flex-start' }, [a, b]);
  const res = layout(root);
  assert.equal(res.nodes.get(b).x, 40);
  assert.equal(res.nodes.get(b).y, 0);
  assert.deepEqual([res.nodes.get(a).x, res.nodes.get(a).y], [7, 3]);
  assert.deepEqual([res.nodes.get(inner).x, res.nodes.get(inner).y], [7, 3]);
});

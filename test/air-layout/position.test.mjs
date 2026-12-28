import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, layout } from './helpers.mjs';

test('absolute positions against nearest relative ancestor padding box', () => {
  const abs = el({ position: 'absolute', left: 5, top: 8, width: 50, height: 30 });
  const parent = el({ position: 'relative', width: 300, height: 200, padding: 10, border: 2 }, [abs]);
  const root = el({ width: 800 }, [parent]);
  const res = layout(root);
  const p = res.nodes.get(parent);
  assert.deepEqual([p.w, p.h], [324, 224]);
  const a = res.nodes.get(abs);
  assert.deepEqual([a.x, a.y, a.w, a.h], [7, 10, 50, 30]);
});

test('absolute right + bottom anchor with explicit size', () => {
  const abs = el({ position: 'absolute', right: 10, bottom: 20, width: 40, height: 30 });
  const parent = el({ position: 'relative', width: 200, height: 100 }, [abs]);
  const root = el({ width: 800 }, [parent]);
  const res = layout(root);
  const a = res.nodes.get(abs);
  assert.deepEqual([a.x, a.y, a.w, a.h], [150, 50, 40, 30]);
});

test('absolute bottom-only anchor with auto height shifts subtree to final y', () => {
  const inner = el({ height: 30 });
  const abs = el({ position: 'absolute', right: 10, bottom: 20, width: 40 }, [inner]);
  const parent = el({ position: 'relative', width: 200, height: 100 }, [abs]);
  const root = el({ width: 800 }, [parent]);
  const res = layout(root);
  const a = res.nodes.get(abs);
  assert.deepEqual([a.x, a.y, a.w, a.h], [150, 50, 40, 30]);
  assert.equal(res.nodes.get(inner).y, 50);
});

test('absolute left+right and top+bottom stretch when width/height are auto', () => {
  const abs = el({ position: 'absolute', left: 10, right: 30, top: 5, bottom: 15 });
  const parent = el({ position: 'relative', width: 200, height: 100 }, [abs]);
  const root = el({ width: 800 }, [parent]);
  const res = layout(root);
  const a = res.nodes.get(abs);
  assert.deepEqual([a.x, a.y, a.w, a.h], [10, 5, 160, 80]);
});

test('absolute with no positioned ancestor uses viewport as containing block', () => {
  const abs = el({ position: 'absolute', left: 100, top: 50, width: 20, height: 20 });
  const wrapper = el({ width: 300, padding: 20, height: 100 }, [abs]);
  const root = el({ width: 800 }, [wrapper]);
  const res = layout(root, { viewport: { width: 800, height: 600 } });
  const a = res.nodes.get(abs);
  assert.deepEqual([a.x, a.y, a.w, a.h], [100, 50, 20, 20]);
});

test('fixed is positioned against viewport and escapes ancestor overflow clipping', () => {
  const fixed = el({ position: 'fixed', right: 10, bottom: 5, width: 40, height: 20 });
  const clip = el({ position: 'relative', left: 100, top: 50, overflow: 'hidden', width: 100, height: 100 }, [fixed]);
  const root = el({ position: 'relative', width: 300, height: 200 }, [clip]);
  const res = layout(root, { viewport: { width: 800, height: 600 } });
  const f = res.nodes.get(fixed);
  assert.deepEqual([f.x, f.y, f.w, f.h], [750, 575, 40, 20]);
  assert.equal(f.clipRect, null);
});

test('absolute children are excluded from parent auto height', () => {
  const abs = el({ position: 'absolute', left: 0, top: 0, width: 30, height: 100 });
  const block = el({ height: 30 });
  const root = el({ width: 200 }, [abs, block]);
  const res = layout(root);
  assert.equal(res.nodes.get(root).h, 30);
  assert.equal(res.nodes.get(abs).h, 100);
  assert.equal(res.nodes.has(abs), true);
});

test('absolute with explicit left/top/right over-constrained keeps width and left wins', () => {
  const abs = el({ position: 'absolute', left: 10, right: 10, top: 0, width: 50, height: 20 });
  const parent = el({ position: 'relative', width: 200, height: 100 }, [abs]);
  const root = el({ width: 200 }, [parent]);
  const res = layout(root);
  assert.deepEqual([res.nodes.get(abs).x, res.nodes.get(abs).w], [10, 50]);
});

test('absolute percentage insets resolve against containing block padding box', () => {
  const abs = el({ position: 'absolute', left: '50%', top: '25%', width: '10%', height: 10 });
  const parent = el({ position: 'relative', width: 200, height: 100 }, [abs]);
  const root = el({ width: 200 }, [parent]);
  const res = layout(root);
  const a = res.nodes.get(abs);
  assert.deepEqual([a.x, a.y, a.w], [100, 25, 20]);
});

test('absolute shrink-to-fit uses max-content preferred width capped by available space', () => {
  const inner = el({ width: 120, height: 10 });
  const abs = el({ position: 'absolute', left: 0, top: 0 }, [inner]);
  const parent = el({ position: 'relative', width: 200, height: 100 }, [abs]);
  const root = el({ width: 200 }, [parent]);
  const res = layout(root);
  assert.equal(res.nodes.get(abs).w, 120);
});

test('multiple absolute siblings keep document order in nodes map', () => {
  const a1 = el({ position: 'absolute', left: 1, top: 1, width: 10, height: 10 });
  const a2 = el({ position: 'absolute', left: 2, top: 2, width: 10, height: 10 });
  const parent = el({ position: 'relative', width: 100, height: 100 }, [a1, a2]);
  const root = el({ width: 100 }, [parent]);
  const res = layout(root);
  assert.equal(res.nodes.get(a1).x, 1);
  assert.equal(res.nodes.get(a2).x, 2);
});

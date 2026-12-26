import test from 'node:test';
import assert from 'node:assert/strict';
import { el, layout } from './helpers.mjs';

test('clipRect is null everywhere when no ancestor clips overflow', () => {
  const leaf = el({ width: 10, height: 10 });
  const root = el({ width: 100 }, [leaf]);
  const res = layout(root);
  assert.equal(res.nodes.get(root).clipRect, null);
  assert.equal(res.nodes.get(leaf).clipRect, null);
  assert.equal('scrollWidth' in res.nodes.get(root), false);
  assert.equal('scrollWidth' in res.nodes.get(leaf), false);
});

test('overflow:hidden clips descendants at padding box; element itself is not clipped by own overflow', () => {
  const grand = el({ height: 300 });
  const clip = el({ overflow: 'hidden', boxSizing: 'border-box', width: 150, height: 80, padding: 10, border: 5 }, [grand]);
  const root = el({ width: 300 }, [clip]);
  const res = layout(root);
  const c = res.nodes.get(clip);
  assert.equal(c.clipRect, null);
  assert.deepEqual(c.paddingBox ? c.paddingBox : [c.x + 5, c.y + 5, c.w - 10, c.h - 10], [5, 5, 140, 70]);
  assert.deepEqual(res.nodes.get(grand).clipRect, [5, 5, 140, 70]);
});

test('nested overflow:hidden clipRects intersect ancestor clip rect', () => {
  const leaf = el({ width: 20, height: 20 });
  const inner = el({ overflow: 'hidden', boxSizing: 'border-box', width: 80, height: 100, marginTop: 60 }, [leaf]);
  const outer = el({ overflow: 'hidden', boxSizing: 'border-box', width: 100, height: 100, padding: 10, border: 2 }, [inner]);
  const root = el({ width: 300 }, [outer]);
  const res = layout(root);
  assert.equal(res.nodes.get(outer).clipRect, null);
  assert.deepEqual(res.nodes.get(inner).clipRect, [2, 2, 96, 96]);
  // inner 位于 outer content(12,12) + marginTop 60 → (12,72)，padding box 80x100，与 outer 裁剪框 [2,2,96,96] 交集
  assert.deepEqual(res.nodes.get(leaf).clipRect, [12, 72, 80, 26]);
});

test('overflow:scroll computes scrollWidth including right padding; visible omits scrollWidth', () => {
  const child = el({ width: 300, height: 20 });
  const scroller = el({ overflow: 'scroll', boxSizing: 'border-box', width: 100, height: 50, padding: 10, border: 5 }, [child]);
  const root = el({ width: 400 }, [scroller]);
  const res = layout(root);
  const s = res.nodes.get(scroller);
  assert.deepEqual(s.clipRect, null);
  // child right = contentX(15) + 300 = 315；相对 padding-box 左(5) 加右 padding(10) → 320
  assert.equal(s.scrollWidth, 320);
  assert.deepEqual(res.nodes.get(child).clipRect, [5, 5, 90, 40]);

  const visible = el({ boxSizing: 'border-box', width: 100, height: 50, padding: 10, border: 5 }, [el({ width: 300, height: 20 })]);
  const res2 = layout(el({ width: 400 }, [visible]));
  assert.equal('scrollWidth' in res2.nodes.get(visible), false);
});

test('overflow:hidden scrollWidth falls back to padding-box width when content fits', () => {
  const box = el({ overflow: 'hidden', boxSizing: 'border-box', width: 100, height: 50, padding: 10, border: 5 }, [el({ width: 30, height: 20 })]);
  const root = el({ width: 400 }, [box]);
  const res = layout(root);
  assert.equal(res.nodes.get(box).scrollWidth, 90);
});

test('inner overflow-hidden child does not expand ancestor scroll extent', () => {
  const wide = el({ width: 500, height: 10 });
  const inner = el({ overflow: 'hidden', width: 50, height: 20 }, [wide]);
  const outer = el({ overflow: 'hidden', boxSizing: 'border-box', width: 100, height: 50 }, [inner]);
  const root = el({ width: 400 }, [outer]);
  const res = layout(root);
  assert.equal(res.nodes.get(inner).scrollWidth, 500 - (res.nodes.get(inner).x + 0) + 0);
  assert.equal(res.nodes.get(outer).scrollWidth, 100);
});

test('absolute child is clipped by its clipping containing block', () => {
  const abs = el({ position: 'absolute', left: 0, top: 0, width: 150, height: 20 });
  const parent = el({ position: 'relative', overflow: 'hidden', boxSizing: 'border-box', width: 100, height: 100 }, [abs]);
  const root = el({ width: 300 }, [parent]);
  const res = layout(root);
  assert.deepEqual(res.nodes.get(abs).clipRect, [0, 0, 100, 100]);
});

test('absolute whose containing block is above a non-positioned overflow-hidden wrapper is not clipped by wrapper', () => {
  const abs = el({ position: 'absolute', left: 0, top: 0, width: 150, height: 20 });
  const wrapper = el({ overflow: 'hidden', width: 50, height: 50 }, [abs]);
  const root = el({ position: 'relative', width: 200, height: 200 }, [wrapper]);
  const res = layout(root);
  assert.equal(res.nodes.get(wrapper).clipRect, null);
  assert.equal(res.nodes.get(abs).clipRect, null);
  assert.equal(res.nodes.get(abs).w, 150);
});

test('fixed child of overflow:hidden ancestor has clipRect null', () => {
  const fixed = el({ position: 'fixed', left: 0, top: 0, width: 20, height: 20 });
  const clip = el({ position: 'relative', overflow: 'hidden', width: 50, height: 50 }, [fixed]);
  const root = el({ width: 100 }, [clip]);
  const res = layout(root);
  assert.equal(res.nodes.get(fixed).clipRect, null);
});

test('clipRect propagates to nested flow descendants through multiple clip containers', () => {
  const deep = el({ width: 10, height: 10 });
  const mid = el({ width: 200, height: 200 }, [deep]);
  const clipA = el({ overflow: 'hidden', boxSizing: 'border-box', width: 100, height: 100, padding: 5, border: 4 }, [mid]);
  const clipB = el({ overflow: 'auto', boxSizing: 'border-box', width: 60, height: 80, marginLeft: 20, marginTop: 10 }, [clipA]);
  const root = el({ width: 300 }, [clipB]);
  const res = layout(root);
  // clipB padding box（border 0）在 (20,10) 60x80；clipA padding box 为 (24,14) 92x92，交集 = [24,14,56,76]
  assert.deepEqual(res.nodes.get(clipA).clipRect, [20, 10, 60, 80]);
  assert.deepEqual(res.nodes.get(mid).clipRect, [24, 14, 56, 76]);
  assert.deepEqual(res.nodes.get(deep).clipRect, [24, 14, 56, 76]);
});

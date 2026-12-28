/**
 * M1306：air-input geometry 矩形包含/交集边界语义。
 *
 * 契约（与 geometry.mjs 头注释一致）：
 * - 半开区间包含：`left <= x < right`、`top <= y < bottom`；左/上闭、右/下开。
 * - 零宽/零高矩形永不命中任何点；交集宽或高为 0（边缘相接/单点相接）无正面积，返回 null。
 * - 负宽高一致拒绝：normalizeRect 返回 null、rectContainsPoint 返回 false、intersectRects 返回 null
 *   （含单方为 null 的透传路径，非法矩形不得借透传逃逸）。
 * - 浮点坐标不取整：分数原点/分数宽高/分数点按原始值比较（100.5 的左界、109.999999 的右内点）。
 * - 非有限分量、右/下边缘溢出（x+width / y+height 非有限）视为非法矩形，失败关闭；
 *   合法结果的 -0 分量归一化为 +0。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  intersectRects,
  normalizeLayoutBox,
  normalizeRect,
  rectContainsPoint,
} from '../../src/air-input/geometry.mjs';

const EPS = 1e-6;

test('rectContainsPoint: half-open edges, corners, and just-outside by 1e-6', () => {
  const r = { x: 100, y: 50, width: 40, height: 30 }; // right=140, bottom=80
  // 左/上闭：左上原点与左、上边中段命中
  assert.equal(rectContainsPoint(r, 100, 50), true);
  assert.equal(rectContainsPoint(r, 100, 65), true);
  assert.equal(rectContainsPoint(r, 120, 50), true);
  // 右/下开：右边、底边中段与右下角不命中
  assert.equal(rectContainsPoint(r, 140, 65), false);
  assert.equal(rectContainsPoint(r, 120, 80), false);
  assert.equal(rectContainsPoint(r, 140, 80), false);
  // 四角内侧 1e-6 处命中
  assert.equal(rectContainsPoint(r, 100, 50), true);
  assert.equal(rectContainsPoint(r, 140 - EPS, 50), true);
  assert.equal(rectContainsPoint(r, 100, 80 - EPS), true);
  assert.equal(rectContainsPoint(r, 140 - EPS, 80 - EPS), true);
  // 四边外侧 1e-6 处不命中
  assert.equal(rectContainsPoint(r, 100 - EPS, 65), false);
  assert.equal(rectContainsPoint(r, 140 + EPS, 65), false);
  assert.equal(rectContainsPoint(r, 120, 50 - EPS), false);
  assert.equal(rectContainsPoint(r, 120, 80 + EPS), false);
});

test('rectContainsPoint: zero-width / zero-height rects contain nothing', () => {
  assert.equal(rectContainsPoint({ x: 10, y: 10, width: 0, height: 20 }, 10, 15), false);
  assert.equal(rectContainsPoint({ x: 10, y: 10, width: 20, height: 0 }, 15, 10), false);
  assert.equal(rectContainsPoint({ x: 10, y: 10, width: 0, height: 0 }, 10, 10), false);
  // 经 normalizeRect 归一化后仍不命中（零尺寸合法保留、包含判定拒绝）
  const flat = normalizeRect({ x: 10, y: 10, width: 0, height: 20 });
  assert.deepEqual(flat, { x: 10, y: 10, width: 0, height: 20 });
  assert.equal(rectContainsPoint(flat, 10, 15), false);
});

test('intersectRects: touching edges / corner contact have zero area and return null', () => {
  const a = { x: 0, y: 0, width: 100, height: 100 };
  assert.equal(intersectRects(a, { x: 100, y: 0, width: 10, height: 10 }), null); // 共边（竖）
  assert.equal(intersectRects({ x: 100, y: 0, width: 10, height: 10 }, a), null);
  assert.equal(intersectRects(a, { x: 0, y: 100, width: 10, height: 10 }), null); // 共边（横）
  assert.equal(intersectRects(a, { x: 100, y: 100, width: 10, height: 10 }), null); // 单点相接
  assert.equal(intersectRects(a, { x: 100 + EPS, y: 0, width: 10, height: 10 }), null); // 相距 1e-6
  // 交叠约 1e-6：正面积须保留（不取整抹除）；减法在该量级有浮点误差，故按相对容差核宽/高
  const sliver = intersectRects(a, { x: 100 - EPS, y: 0, width: 10, height: 10 });
  assert.ok(sliver !== null);
  assert.equal(sliver.x, 100 - EPS);
  assert.equal(sliver.y, 0);
  assert.ok(Math.abs(sliver.width - EPS) < 1e-12, `sliver width ${sliver.width} ≈ ${EPS}`);
  assert.equal(sliver.height, 10);
});

test('adjacent buttons: shared edge belongs to the right/bottom button only', () => {
  const leftBtn = { x: 100, y: 20, width: 50.5, height: 40 }; // right=150.5
  const rightBtn = { x: 150.5, y: 20, width: 50, height: 40 };
  assert.equal(rectContainsPoint(leftBtn, 150.5 - EPS, 40), true);
  assert.equal(rectContainsPoint(rightBtn, 150.5 - EPS, 40), false);
  assert.equal(rectContainsPoint(leftBtn, 150.5, 40), false);
  assert.equal(rectContainsPoint(rightBtn, 150.5, 40), true);
  assert.equal(rectContainsPoint(rightBtn, 150.5 + EPS, 40), true);
  // 整数相邻排布同样无缝无叠：x=0..100 与 x=100..200 的分界点只归右侧
  const a = { x: 0, y: 0, width: 100, height: 10 };
  const b = { x: 100, y: 0, width: 100, height: 10 };
  assert.equal(rectContainsPoint(a, 100, 5), false);
  assert.equal(rectContainsPoint(b, 100, 5), true);
  assert.equal(intersectRects(a, b), null);
});

test('negative width/height are rejected consistently by all three helpers', () => {
  assert.equal(normalizeRect({ x: 0, y: 0, width: -1, height: 4 }), null);
  assert.equal(normalizeRect({ x: 0, y: 0, width: 4, height: -1 }), null);
  assert.equal(normalizeRect([0, 0, -1, 4]), null);
  assert.equal(normalizeRect({ x: 0, y: 0, w: -0.5, h: 4 }), null);
  // edge-only 形态右<左 / 下<上同口径拒绝（不翻转归一化）
  assert.equal(normalizeRect({ left: 10, top: 0, right: 5, bottom: 10 }), null);
  assert.equal(normalizeRect({ left: 0, top: 10, right: 5, bottom: 5 }), null);
  assert.equal(normalizeLayoutBox({ x: 0, y: 0, width: -1, height: 4 }), null);
  // 未归一化直传入包含判定：翻转盒的"内部"点也不命中
  assert.equal(rectContainsPoint({ x: 10, y: 10, width: -5, height: 10 }, 8, 15), false);
  assert.equal(rectContainsPoint({ x: 10, y: 10, width: -5, height: 10 }, 10, 15), false);
  assert.equal(rectContainsPoint({ x: 10, y: 10, width: 10, height: -5 }, 15, 8), false);
  // 交集任一侧负宽高返回 null——包含单方为 null 的透传路径
  const neg = { x: 0, y: 0, width: -5, height: 10 };
  const ok = { x: 0, y: 0, width: 10, height: 10 };
  assert.equal(intersectRects(neg, ok), null);
  assert.equal(intersectRects(ok, neg), null);
  assert.equal(intersectRects(neg, null), null);
  assert.equal(intersectRects(null, neg), null);
});

test('subpixel coordinates are not rounded: fractional origins and sizes hit accurately', () => {
  const r = { x: 100.5, y: 20.25, width: 33.5, height: 10.75 }; // right=134, bottom=31
  assert.equal(rectContainsPoint(r, 100.5, 25), true);
  assert.equal(rectContainsPoint(r, 100.499999, 25), false);
  assert.equal(rectContainsPoint(r, 100.499, 25), false); // 取整到 100 会误命中
  assert.equal(rectContainsPoint(r, 133.999999, 30.999999), true);
  assert.equal(rectContainsPoint(r, 134, 25), false);
  assert.equal(rectContainsPoint(r, 120, 20.25), true);
  assert.equal(rectContainsPoint(r, 120, 20.249999), false);
  assert.equal(rectContainsPoint(r, 120, 31), false);
  // 分数点不被 floor 到像素格：右界内侧的分数点命中、界上点不命中
  const unit = { x: 100, y: 0, width: 10, height: 10 };
  assert.equal(rectContainsPoint(unit, 109.999999, 5), true);
  assert.equal(rectContainsPoint(unit, 110, 5), false);
  // 归一化原样保留浮点分量（对象与四元组形态）
  assert.deepEqual(normalizeRect({ x: 100.5, y: 20.25, width: 33.5, height: 10.75 }), r);
  assert.deepEqual(normalizeRect([100.5, 20.25, 33.5, 10.75]), r);
  // 亚像素宽度的矩形仍可命中其内部点
  const hair = { x: 0, y: 0, width: EPS, height: 10 };
  assert.equal(rectContainsPoint(hair, EPS / 2, 5), true);
  assert.equal(rectContainsPoint(hair, EPS, 5), false);
  // 分数交叠保留精确交界（0.5/0.25 均为精确二进制分数）
  assert.deepEqual(
    intersectRects({ x: 0.5, y: 0, width: 10.5, height: 10 }, { x: 10.25, y: 0, width: 5, height: 10 }),
    { x: 10.25, y: 0, width: 0.75, height: 10 },
  );
});

test('non-finite components and overflowing edges fail closed everywhere', () => {
  // normalizeRect：非有限分量与边缘溢出（x+width 超出有限范围）
  assert.equal(normalizeRect({ x: NaN, y: 0, width: 10, height: 10 }), null);
  assert.equal(normalizeRect({ x: 0, y: 0, width: Infinity, height: 10 }), null);
  assert.equal(normalizeRect({ x: -Infinity, y: 0, width: 10, height: 10 }), null);
  assert.equal(normalizeRect({ x: 1e308, y: 0, width: 1e308, height: 10 }), null);
  assert.equal(normalizeRect([1e308, 0, 1e308, 10]), null);
  assert.equal(normalizeRect({ left: -1e308, top: 0, right: 1e308, bottom: 10 }), null);
  // rectContainsPoint：矩形分量非有限/非 number、边缘溢出、点非有限均不命中且不抛错
  const ok = { x: 0, y: 0, width: 10, height: 10 };
  assert.equal(rectContainsPoint({ x: NaN, y: 0, width: 10, height: 10 }, 5, 5), false);
  assert.equal(rectContainsPoint({ x: 0, y: 0, width: Infinity, height: 10 }, 5, 5), false);
  assert.equal(rectContainsPoint({ x: 0, y: 0, width: '10', height: 10 }, 5, 5), false);
  assert.equal(rectContainsPoint({ x: 0, y: 0, width: 10 }, 5, 5), false);
  assert.equal(rectContainsPoint({ x: 1e308, y: 0, width: 1e308, height: 10 }, 1e308, 5), false);
  assert.equal(rectContainsPoint(ok, '5', 5), false);
  assert.equal(rectContainsPoint(ok, 5n, 5), false);
  assert.equal(rectContainsPoint(ok, Infinity, 5), false);
  assert.equal(rectContainsPoint(null, 5, 5), false);
  // 巨大但有限的合法矩形仍可命中（right=1e308 有限）
  assert.equal(rectContainsPoint({ x: 0, y: 0, width: 1e308, height: 10 }, 5e307, 5), true);
  // intersectRects：任一侧非法（含透传路径）返回 null
  assert.equal(intersectRects({ x: NaN, y: 0, width: 10, height: 10 }, ok), null);
  assert.equal(intersectRects({ x: 0, y: 0, width: Infinity, height: 10 }, ok), null);
  assert.equal(intersectRects({ x: 1e308, y: 0, width: 1e308, height: 10 }, ok), null);
  assert.equal(intersectRects({ x: 0, y: 0, width: Infinity, height: 10 }, null), null);
  assert.equal(intersectRects(null, { x: 0, y: 0, width: '10', height: 10 }), null);
});

test('intersectRects: null passthrough keeps the identical valid rect', () => {
  const a = { x: 0, y: 0, width: 10, height: 10 };
  const b = { x: 5, y: 5, width: 10, height: 10 };
  assert.equal(intersectRects(a, null), a);
  assert.equal(intersectRects(null, b), b);
  assert.equal(intersectRects(a, undefined), a);
  assert.equal(intersectRects(undefined, b), b);
  assert.equal(intersectRects(null, null), null);
  assert.equal(intersectRects(undefined, undefined), null);
  // 零尺寸合法矩形经透传原样返回，但双侧求交为 null、包含判定不命中
  const flat = { x: 0, y: 0, width: 0, height: 10 };
  assert.equal(intersectRects(flat, null), flat);
  assert.equal(intersectRects(flat, a), null);
  // 四元组形态经同口径校验后可求交；透传时原引用
  assert.deepEqual(intersectRects([0, 0, 10, 10], b), { x: 5, y: 5, width: 5, height: 5 });
  const tuple = [0, 0, 10, 10];
  assert.equal(intersectRects(tuple, null), tuple);
  // 求交不修改入参
  const before = { ...a };
  intersectRects(a, b);
  assert.deepEqual(a, before);
});

test('-0 components are canonicalized to +0 in normalized output', () => {
  const fromObject = normalizeRect({ x: -0, y: -0, width: 10, height: 10 });
  assert.equal(Object.is(fromObject.x, -0), false);
  assert.equal(Object.is(fromObject.y, -0), false);
  assert.equal(Object.is(fromObject.x, 0), true);
  const fromTuple = normalizeRect([-0, 1, -0, 10]);
  assert.equal(Object.is(fromTuple.x, -0), false);
  assert.equal(Object.is(fromTuple.width, -0), false);
  assert.deepEqual(fromTuple, { x: 0, y: 1, width: 0, height: 10 });
  const r = intersectRects({ x: -0, y: -0, width: 10, height: 10 }, { x: -5, y: -5, width: 10, height: 10 });
  assert.deepEqual(r, { x: 0, y: 0, width: 5, height: 5 });
  assert.equal(Object.is(r.x, -0), false);
});

test('normalizeRect precedence: explicit width/left win; right-only derives x', () => {
  assert.deepEqual(normalizeRect({ right: 100, top: 5, w: 30, h: 10 }), { x: 70, y: 5, width: 30, height: 10 });
  assert.deepEqual(normalizeRect({ left: 5, x: 99, y: 1, width: 10, height: 10 }), { x: 5, y: 1, width: 10, height: 10 });
  assert.deepEqual(
    normalizeRect({ x: 0, y: 0, width: 5, right: 100, height: 10, bottom: 999 }),
    { x: 0, y: 0, width: 5, height: 10 },
  );
});

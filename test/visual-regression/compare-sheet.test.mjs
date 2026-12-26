import test from 'node:test';
import assert from 'node:assert/strict';

import { buildCompareSheet } from '../../tools/visual-regression/main-screen-gate.mjs';

// PNGStub：零依赖纯 Node 替身，本身可 new PNGStub({width,height})，且 PNGStub.sync.write(png) 原样返回 png。
class PNGStub {
  constructor({ width, height }) {
    this.width = width;
    this.height = height;
    this.data = new Uint8Array(width * height * 4);
  }
}
PNGStub.sync = { write: (png) => png };

function solidImage(width, height, rgb) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = rgb[0];
    data[i * 4 + 1] = rgb[1];
    data[i * 4 + 2] = rgb[2];
    data[i * 4 + 3] = 255;
  }
  return { width, height, data };
}

function pixelAt(png, x, y) {
  const o = (y * png.width + x) * 4;
  return [png.data[o], png.data[o + 1], png.data[o + 2], png.data[o + 3]];
}

test('M500 compare-sheet：红左蓝右并排画出两侧（右半不得是左图或底色），标签与分隔线颜色正确', () => {
  const left = solidImage(16, 16, [255, 0, 0]);
  const right = solidImage(16, 16, [0, 0, 255]);
  const out = buildCompareSheet(PNGStub, [{ left, right, game: 'demo' }]);
  assert.ok(out && out.data, '返回 PNGStub.sync.write 的产物');

  // halfW=8, halfH=8, pairW=24, pairH=32, cols=1, rows=1 → sheetW=8+1*32=40, sheetH=8+1*40=48
  assert.equal(out.width, 40);
  assert.equal(out.height, 48);

  // 左半图区域 ox=8..15, oy=32..39 → 纯红
  assert.deepEqual(pixelAt(out, 10, 35), [255, 0, 0, 255], '左半内部像素为左图纯红');
  // 右半图区域 ox+halfW+8=24..31, oy=32..39 → 纯蓝（旧代码此处画的是 pair.left 或底色，必非纯蓝）
  assert.deepEqual(pixelAt(out, 28, 35), [0, 0, 255, 255], '右半内部像素为右图纯蓝');
  // 中间 4px 亮黄分隔线（x = 8 + 8 + 2 = 18..21）
  assert.deepEqual(pixelAt(out, 19, 35), [240, 200, 60, 255], '左右之间亮黄分隔线');
  // 左标签深灰 (60,60,68)、右标签青色 (30,130,160)
  assert.deepEqual(pixelAt(out, 10, 10), [60, 60, 68, 255], '左标签条深灰');
  assert.deepEqual(pixelAt(out, 28, 10), [30, 130, 160, 255], '右标签条青色');
});

test('M500 compare-sheet：两组排布时第二组的 pair.right 也画在对应网格位置', () => {
  const red = solidImage(16, 16, [255, 0, 0]);
  const blue = solidImage(16, 16, [0, 0, 255]);
  const green = solidImage(16, 16, [0, 200, 0]);
  const yellow = solidImage(16, 16, [250, 220, 30]);
  const out = buildCompareSheet(PNGStub, [
    { left: red, right: blue },
    { left: green, right: yellow },
  ]);
  // cols=2, rows=1 → pairW=24 → sheetW = 8 + 2*(24+8) = 72, sheetH = 8 + 1*40 = 48
  assert.equal(out.width, 72);
  assert.equal(out.height, 48);
  const secondOx = 8 + (24 + 8);
  assert.deepEqual(pixelAt(out, secondOx + 2, 35), [0, 200, 0, 255], '第二组左图绿色');
  assert.deepEqual(pixelAt(out, secondOx + 16 + 2, 35), [250, 220, 30, 255], '第二组右图黄色');
});

test('M500 compare-sheet：4 组自动换 2 行（每行最多 3 组），7 组为 3x3 网格，空列表返回 null', () => {
  const red = solidImage(16, 16, [255, 0, 0]);
  const blue = solidImage(16, 16, [0, 0, 255]);
  const four = Array.from({ length: 4 }, () => ({ left: red, right: blue }));
  const out4 = buildCompareSheet(PNGStub, four);
  // cols=3, rows=2 → sheetW = 8 + 3*32 = 104, sheetH = 8 + 2*40 = 88
  assert.equal(out4.width, 104);
  assert.equal(out4.height, 88);
  // 第 4 组在第 2 行第 1 列：ox=8, oy = 8 + 40 = 48，右半图起点 x = 8+8+8 = 24, y = 48+24 = 72
  assert.deepEqual(pixelAt(out4, 28, 76), [0, 0, 255, 255], '第 4 组右图蓝仍画在换行位置');

  const seven = Array.from({ length: 7 }, () => ({ left: red, right: blue }));
  const out7 = buildCompareSheet(PNGStub, seven);
  assert.equal(out7.width, 104, '7 组仍 3 列');
  assert.equal(out7.height, 8 + 3 * 40, '7 组 3 行');

  assert.equal(buildCompareSheet(PNGStub, []), null);
  assert.equal(buildCompareSheet(PNGStub, null), null);
});

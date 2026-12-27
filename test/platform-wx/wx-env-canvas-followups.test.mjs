import test from 'node:test';
import assert from 'node:assert/strict';

import { WxShimError, createWxEnv } from '../../src/platform/wx/wx-env.mjs';

function makeCtx() {
  const { wx } = createWxEnv({ systemInfo: { windowWidth: 390, windowHeight: 844 } });
  const canvas = wx.createOffscreenCanvas({ width: 8, height: 8 });
  return { wx, canvas, ctx: canvas.getContext('2d') };
}

// M726: M708 (M694 F1) 之后 wx-env 2d 面仍缺的成组方法——canvas-backend 的
// NON_PAINTING_CONTEXT_METHODS 已把它们当宿主面枚举（arcTo/createPattern/
// createImageData/isPointIn*/getContextAttributes），宿主缺失时调用方会
// `ctx.<method> is not a function` 而非在 shim 边界诚实降级。
test('M726 2d context exposes arcTo/createPattern/createImageData/isPointIn*/getContextAttributes', () => {
  const { canvas, ctx } = makeCtx();
  assert.equal(typeof ctx.arcTo, 'function');
  assert.equal(ctx.arcTo(1, 2, 3, 4, 5), undefined);
  assert.equal(typeof ctx.createPattern, 'function');
  assert.equal(typeof ctx.createImageData, 'function');
  assert.equal(typeof ctx.isPointInPath, 'function');
  assert.equal(typeof ctx.isPointInStroke, 'function');
  assert.equal(typeof ctx.getContextAttributes, 'function');
  // 静态 shim 无路径像素可测：诚实 false（不伪造命中）。
  assert.equal(ctx.isPointInPath(0, 0), false);
  assert.equal(ctx.isPointInStroke(0, 0), false);
  const pattern = ctx.createPattern(canvas, 'repeat');
  assert.ok(pattern && typeof pattern === 'object');
  assert.equal(pattern.image, canvas);
  assert.equal(pattern.repetition, 'repeat');
  assert.equal(typeof pattern.setTransform, 'function');
  assert.equal(pattern.setTransform({}), undefined);
  const defaultPattern = ctx.createPattern(null);
  assert.equal(defaultPattern.image, null);
  assert.equal(defaultPattern.repetition, 'repeat');
});

test('M726 createImageData(w,h) allocates a blank buffer; createImageData(imagedata) copies pixels', () => {
  const { ctx } = makeCtx();
  const blank = ctx.createImageData(2, 3);
  assert.equal(blank.width, 2);
  assert.equal(blank.height, 3);
  assert.ok(blank.data instanceof Uint8ClampedArray);
  assert.equal(blank.data.length, 24);
  assert.ok(blank.data.every((v) => v === 0));

  const src = ctx.getImageData(0, 0, 2, 2);
  src.data[0] = 9;
  const copy = ctx.createImageData(src);
  assert.equal(copy.width, 2);
  assert.equal(copy.height, 2);
  assert.equal(copy.data.length, 16);
  assert.equal(copy.data[0], 9);
  assert.notEqual(copy.data, src.data, 'copy must not share the source buffer');
  copy.data[0] = 1;
  assert.equal(src.data[0], 9, 'mutating the copy must not leak into the source');

  // 非法尺寸 fail-closed，不静默造 0 尺寸缓冲。
  for (const args of [[-1, 2], [2, 0], []]) {
    assert.throws(
      () => ctx.createImageData(...args),
      (e) => e instanceof WxShimError && e.code === 'WX_SHIM_INVALID_IMAGE_DATA',
    );
  }
  // putImageData 仍拒绝非 Uint8ClampedArray 载荷（既有形态不动）。
  assert.throws(() => ctx.putImageData({ data: [1, 2, 3] }), WxShimError);
});

test('M726 font setter syncs parsed px size into fontSize/measureText; invalid font is ignored', () => {
  const { ctx } = makeCtx();
  assert.equal(ctx.font, '');
  assert.equal(ctx.fontSize, 16);
  ctx.font = '20px serif';
  assert.equal(ctx.font, '20px serif');
  assert.equal(ctx.fontSize, 20);
  // measureText 只读 fontSize：写 font 后宽度必须跟着变（旧形态恒 16px）。
  assert.equal(ctx.measureText('ab').width, 2 * 20 * 0.6);
  // 不合法 font（无 size）按浏览器语义忽略：旧 font/fontSize 保持。
  ctx.font = 'not-a-font';
  assert.equal(ctx.font, '20px serif');
  assert.equal(ctx.fontSize, 20);
  ctx.font = '0px serif';
  assert.equal(ctx.fontSize, 20, 'zero size is not a valid font assignment');
  ctx.font = 20;
  assert.equal(ctx.fontSize, 20, 'non-string font assignment is ignored');
  // 直接写 fontSize 只改度量字号，不回写 font 字符串。
  ctx.fontSize = 10;
  assert.equal(ctx.font, '20px serif');
  assert.equal(ctx.fontSize, 10);
  assert.equal(ctx.measureText('a').width, 10 * 0.6);
  // 非法 fontSize 写被忽略，不污染度量。
  ctx.fontSize = NaN;
  ctx.fontSize = -3;
  ctx.fontSize = 0;
  assert.equal(ctx.fontSize, 10);
});

test('M726 save/restore round-trips font-derived fontSize and fontVariantNumeric/fontFeatureSettings', () => {
  const { ctx } = makeCtx();
  assert.equal(ctx.fontVariantNumeric, 'normal');
  assert.equal(ctx.fontFeatureSettings, 'normal');
  ctx.font = '20px serif';
  ctx.fontSize = 33;
  ctx.fontVariantNumeric = 'tabular-nums';
  ctx.fontFeatureSettings = '"tnum" 1';
  ctx.save();
  ctx.font = '10px monospace';
  ctx.fontSize = 7;
  ctx.fontVariantNumeric = 'normal';
  ctx.fontFeatureSettings = 'normal';
  ctx.restore();
  assert.equal(ctx.font, '20px serif');
  // fontSize 显式值优先于从 font 派生的 20（STATE_KEYS 中 font 在 fontSize 前恢复）。
  assert.equal(ctx.fontSize, 33);
  assert.equal(ctx.fontVariantNumeric, 'tabular-nums');
  assert.equal(ctx.fontFeatureSettings, '"tnum" 1');
});

test('M726 getContextAttributes returns first-creation attrs (copied); canvas resize resets them', () => {
  const { wx } = makeCtx();
  const canvas = wx.createOffscreenCanvas({ width: 8, height: 8 });
  const attrs = { alpha: false, desynchronized: true };
  const ctx = canvas.getContext('2d', attrs);
  assert.deepEqual(ctx.getContextAttributes(), { alpha: false, desynchronized: true });
  // 回读是副本：改回读对象或改原 attrs 都不回写 shim 状态。
  const read = ctx.getContextAttributes();
  read.alpha = true;
  attrs.alpha = true;
  assert.equal(ctx.getContextAttributes().alpha, false);
  // 同 canvas 再调 getContext（哪怕 attrs 不同）不新建 context、attrs 不变。
  assert.equal(canvas.getContext('2d', { alpha: true }), ctx);
  assert.equal(ctx.getContextAttributes().alpha, false);
  // 无 attrs 创建时回读空对象。
  const bare = wx.createOffscreenCanvas({ width: 8, height: 8 }).getContext('2d');
  assert.deepEqual(bare.getContextAttributes(), {});
  // resize 按既有语义丢弃 context（新 context 对象），attrs 随之重置。
  canvas.width = 20;
  const fresh = canvas.getContext('2d');
  assert.notEqual(fresh, ctx);
  assert.deepEqual(fresh.getContextAttributes(), {});
});

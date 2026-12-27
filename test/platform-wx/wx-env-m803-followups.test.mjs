import test from 'node:test';
import assert from 'node:assert/strict';

import {
  WX_ENV_IMPLEMENTED_APIS,
  WX_ENV_UNSUPPORTED_APIS,
  createWxEnv,
} from '../../src/platform/wx/wx-env.mjs';

function makeEnv() {
  return createWxEnv({ systemInfo: { windowWidth: 390, windowHeight: 844 } });
}
function make2d() {
  const { wx } = makeEnv();
  const canvas = wx.createOffscreenCanvas({ width: 8, height: 8 });
  return { wx, canvas, ctx: canvas.getContext('2d') };
}

test('M803 F1 measureText honours letterSpacing/wordSpacing px (was metric-nil)', () => {
  const { ctx } = make2d();
  assert.equal(ctx.letterSpacing, '0px');
  assert.equal(ctx.wordSpacing, '0px');
  assert.equal(ctx.measureText('abcd').width, 4 * 16 * 0.6, 'baseline unchanged at 0px');
  ctx.letterSpacing = '2px';
  assert.equal(ctx.measureText('abcd').width, 4 * 16 * 0.6 + 4 * 2);
  assert.equal(ctx.measureText('').width, 0, 'no spacing charged for empty text');
  ctx.wordSpacing = '3px';
  assert.equal(ctx.measureText('a b c').width, 5 * 16 * 0.6 + 5 * 2 + 2 * 3);
  // fractional px parses through
  ctx.letterSpacing = '1.5px';
  assert.equal(ctx.letterSpacing, '1.5px');
  assert.equal(ctx.measureText('ab').width, 2 * 16 * 0.6 + 2 * 1.5 + 0);
  // fontSize still composes (0.6em base reads the synced size)
  ctx.font = '20px serif';
  ctx.letterSpacing = '0px';
  ctx.wordSpacing = '0px';
  assert.equal(ctx.measureText('ab').width, 2 * 20 * 0.6);
  // negative spacing narrows width (browser allows negative letter-spacing)
  ctx.letterSpacing = '-1px';
  assert.equal(ctx.measureText('abcd').width, 4 * 20 * 0.6 - 4);
});

test('M803 F1 spacing invalid writes are ignored (old value kept)', () => {
  const { ctx } = make2d();
  ctx.letterSpacing = '2px';
  ctx.wordSpacing = '4px';
  for (const bad of ['bogus', '2em', '', NaN, Infinity, null, undefined]) {
    ctx.letterSpacing = bad;
    assert.equal(ctx.letterSpacing, '2px', `letterSpacing ${String(bad)}`);
    ctx.wordSpacing = bad;
    assert.equal(ctx.wordSpacing, '4px', `wordSpacing ${String(bad)}`);
  }
  // numeric writes are accepted (canvas accepts number-ish strings via parse)
  ctx.letterSpacing = 5;
  assert.equal(ctx.letterSpacing, '5px');
  // zero normalizes to '0px'
  ctx.letterSpacing = '0px';
  assert.equal(ctx.letterSpacing, '0px');
});

test('M803 F1 save/restore round-trips letterSpacing/wordSpacing', () => {
  const { ctx } = make2d();
  ctx.letterSpacing = '2px';
  ctx.wordSpacing = '3px';
  ctx.save();
  ctx.letterSpacing = '9px';
  ctx.wordSpacing = '8px';
  assert.equal(ctx.measureText('a b').width, 3 * 16 * 0.6 + 3 * 9 + 1 * 8);
  ctx.restore();
  assert.equal(ctx.letterSpacing, '2px');
  assert.equal(ctx.wordSpacing, '3px');
  assert.equal(ctx.measureText('a b').width, 3 * 16 * 0.6 + 3 * 2 + 1 * 3);
});

test('M803 F3 createPattern(null/undefined) returns null; real image still patterns', () => {
  const { canvas, ctx } = make2d();
  assert.equal(ctx.createPattern(null, 'repeat'), null);
  assert.equal(ctx.createPattern(undefined, 'repeat'), null);
  assert.equal(ctx.createPattern(null), null);
  const p = ctx.createPattern(canvas, 'repeat-x');
  assert.ok(p && p.image === canvas && p.repetition === 'repeat-x');
  // M777 repetition guard unchanged
  assert.equal(ctx.createPattern(canvas, 'bogus'), null);
});

test('M803 F4 getStorageInfoSync reports real currentSize (KiB, key+value bytes)', () => {
  const { wx } = makeEnv();
  assert.equal(wx.getStorageInfoSync().currentSize, 0, 'empty store is 0');
  wx.setStorageSync('k', 'x'.repeat(2000));
  // key 'k' (1B) + JSON value '"xxx..."' (2002B) = 2003B -> ceil(2003/1024)=2 KiB
  assert.equal(wx.getStorageInfoSync().currentSize, 2);
  assert.equal(wx.getStorageInfoSync().limitSize, 10240);
  wx.setStorageSync('k2', 'y'.repeat(2000));
  assert.equal(wx.getStorageInfoSync().currentSize, 4);
  wx.removeStorageSync('k2');
  assert.equal(wx.getStorageInfoSync().currentSize, 2);
  wx.clearStorageSync();
  assert.equal(wx.getStorageInfoSync().currentSize, 0);
  // multibyte: 'à' is 2 UTF-8 bytes; JSON '"à"' = 1+2+1 = 4B + key 1B = 5B -> 1 KiB
  wx.setStorageSync('m', 'à');
  assert.equal(wx.getStorageInfoSync().currentSize, 1);
});

test('M803 getStorageInfo async shares the sync store and shape', async () => {
  const { wx } = makeEnv();
  wx.setStorageSync('a', 1);
  const got = await new Promise((resolve) => wx.getStorageInfo({ success: resolve, fail: resolve }));
  assert.equal(got.errMsg, 'getStorageInfo:ok');
  assert.deepEqual(got.keys, ['a']);
  assert.equal(got.currentSize, wx.getStorageInfoSync().currentSize);
  assert.equal(got.limitSize, 10240);
  const seen = [];
  await new Promise((resolve) => wx.getStorageInfo({
    success: (r) => { seen.push(['success', r.errMsg]); },
    complete: (r) => { seen.push(['complete', r.errMsg]); resolve(); },
  }));
  assert.deepEqual(seen, [['success', 'getStorageInfo:ok'], ['complete', 'getStorageInfo:ok']], 'success then complete, same ok payload');
});

test('M803 surface: implemented 44 / unsupported 76; getStorageInfo in implemented only', () => {
  assert.equal(WX_ENV_IMPLEMENTED_APIS.length, 44);
  assert.equal(WX_ENV_UNSUPPORTED_APIS.length, 76);
  assert.ok(WX_ENV_IMPLEMENTED_APIS.includes('getStorageInfo'));
  assert.ok(!WX_ENV_UNSUPPORTED_APIS.includes('getStorageInfo'));
  const { wx } = makeEnv();
  assert.equal(typeof wx.getStorageInfo, 'function');
  const list = wx.__audit_listApis();
  assert.equal(list.implemented.length, 44);
  assert.equal(list.unsupported.length, 76);
});

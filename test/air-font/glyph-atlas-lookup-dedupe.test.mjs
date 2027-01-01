import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createGlyphAtlas } from '../../src/air-font/glyph-atlas.mjs';

test('M503: repeated numeric codepoint fallback lookups return live records and clear() invalidates the memo', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1 });
  atlas.addGlyph({ key: 'cp:97', codePoint: 97, width: 4, height: 4, advancePx: 5 });

  const first = atlas.getGlyph(97);
  assert.equal(first.key, 'cp:97');
  assert.equal(first.width, 4);

  // 第二次走 fallbackKeyMemo 命中，仍返回实时记录
  const second = atlas.getGlyph(97);
  assert.equal(second.key, 'cp:97');
  assert.equal(second.advancePx, 5);
  assert.equal(atlas.hasGlyph(97), true);

  // 单字符字符串 key 走同一 cpIndex/keyOrder 回退路径
  const byChar = atlas.getGlyph('a');
  assert.equal(byChar.key, 'cp:97');

  // clear() 清空 memo；重新加入同 key 不同尺寸后必须返回新记录而非旧缓存
  atlas.clear();
  assert.equal(atlas.getGlyph(97), null);
  atlas.addGlyph({ key: 'cp:97', codePoint: 97, width: 9, height: 9, advancePx: 11 });
  const after = atlas.getGlyph(97);
  assert.equal(after.key, 'cp:97');
  assert.equal(after.width, 9);
  assert.equal(after.advancePx, 11);
});

test('M503: negative fallback cache is invalidated when a matching glyph is added', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1 });
  // 连续两次 miss：第二次走负缓存
  assert.equal(atlas.getGlyph(0x41), null);
  assert.equal(atlas.getGlyph(0x41), null);
  assert.equal(atlas.hasGlyph('A'), false);

  atlas.addGlyph({ key: 'latin-A', codePoint: 0x41, width: 6, height: 6, advancePx: 7 });
  const hit = atlas.getGlyph(0x41);
  assert.equal(hit.key, 'latin-A');
  assert.equal(atlas.getGlyph('A').key, 'latin-A');
  assert.equal(atlas.hasGlyph(0x41), true);
});

test('M503: alias resolution is memoized and invalidated on alias insertion and eviction', () => {
  const atlas = createGlyphAtlas({ maxWidth: 16, maxHeight: 16, padding: 1, maxPages: 1, overflowPolicy: 'evict-lru' });
  const font = { family: 'F', sizePx: 16 };
  const provisional = 'F|400|normal|16|98';
  const rasterize = (cp) => ({ width: 14, height: 14, key: `raster|${cp}`, advancePx: 5 });

  // 别名尚未登记时的负缓存
  assert.equal(atlas.getGlyph(provisional), null);

  const info = atlas.addGlyphFromPlatform(rasterize, 98, font);
  assert.equal(info.key, 'raster|98');
  assert.equal(atlas.getStats().aliasCount, 1);

  // 别名登记后立即失效负缓存，重复查询走别名回退并命中 memo
  assert.equal(atlas.getGlyph(provisional).key, 'raster|98');
  assert.equal(atlas.getGlyph(provisional).key, 'raster|98');
  assert.equal(atlas.hasGlyph(provisional), true);

  // 淘汰页后 glyphs 与 aliases 同时删除，别名查询不得返回旧记录
  const other = atlas.addGlyph({ key: 'other', codePoint: 120, width: 14, height: 14 });
  assert.ok(other);
  assert.equal(atlas.getGlyph(provisional), null);
  assert.equal(atlas.getGlyph('raster|98'), null);
  assert.equal(atlas.getGlyph(98), null);
});

test('M503: eviction invalidates fallback memo and new key wins keyOrder resolution', () => {
  const atlas = createGlyphAtlas({ maxWidth: 16, maxHeight: 16, padding: 1, maxPages: 1, overflowPolicy: 'evict-lru' });
  atlas.addGlyph({ key: 'first', codePoint: 97, width: 14, height: 14 });
  assert.equal(atlas.getGlyph(97).key, 'first');
  // 第二次查询走 memo
  assert.equal(atlas.getGlyph(97).key, 'first');

  // 新字形挤掉整页：旧 key 从 glyphs/cpIndex/keyOrder 移除，新 key 立即成为解析结果
  const second = atlas.addGlyph({ key: 'second', codePoint: 97, width: 14, height: 14 });
  assert.ok(second);
  assert.equal(atlas.getGlyph(97).key, 'second');
  assert.equal(atlas.getGlyph(97).key, 'second');

  // 被淘汰的 key 与不再存在的 cp 都必须返回 null
  assert.equal(atlas.getGlyph('first'), null);
  assert.equal(atlas.getGlyph(97).key, 'second');
  atlas.addGlyph({ key: 'third', codePoint: 98, width: 14, height: 14 });
  assert.equal(atlas.getGlyph(97), null);
  assert.equal(atlas.getGlyph(98).key, 'third');
});

test('M503: direct glyphs.get fast path is unchanged and fallback memo stays bounded past 4096 entries', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, padding: 1 });
  atlas.addGlyph({ key: 'direct', codePoint: 0x61, width: 4, height: 4 });
  assert.equal(atlas.getGlyph('direct').key, 'direct');
  assert.equal(atlas.getGlyph('direct').codePoint, 0x61);

  // 超过 4096 条负缓存后触发 clear 重建，查询结果保持正确
  for (let i = 0; i < 4200; i += 1) {
    assert.equal(atlas.getGlyph(0x10000 + i), null);
  }
  assert.equal(atlas.getGlyph(0x10000), null);
  atlas.addGlyph({ key: 'cp:65536', codePoint: 0x10000, width: 4, height: 4 });
  assert.equal(atlas.getGlyph(0x10000).key, 'cp:65536');
  assert.equal(atlas.getGlyph('direct').key, 'direct');
});

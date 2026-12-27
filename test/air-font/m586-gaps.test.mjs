import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  createFontShaper,
  FONT_SHAPER_ERROR,
} from '../../src/air-font/font-shaper.mjs';
import { createGlyphAtlas, emitGlyphQuads } from '../../src/air-font/glyph-atlas.mjs';
import { layoutText, isCjkCodePoint } from '../../src/air-font/text-layout.mjs';
import { createGlyphRasterizer } from '../../src/air-platform/browser-glyph-rasterizer.mjs';

const WASM_URL = new URL('../../crates/audit-font-shaper/dist/audit_font_shaper.wasm', import.meta.url);

function readWasmBytes() {
  return new Uint8Array(fs.readFileSync(WASM_URL));
}

// 最小合法 TTF（与 font-shaper.test.mjs 同口径）：A(65)->adv=600*scaleFactor 随 unitsPerEm 变化。
function buildTestTtf({ unitsPerEm = 1000 } = {}) {
  const pushU16 = (arr, v) => { arr.push((v >>> 8) & 0xff, v & 0xff); };
  const pushI16 = (arr, v) => pushU16(arr, v < 0 ? v + 0x10000 : v);
  const pushU32 = (arr, v) => {
    arr.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  };
  const bytesOf = (fn) => { const out = []; fn(out); return Uint8Array.from(out); };
  const cmap = bytesOf((b) => {
    pushU16(b, 0); pushU16(b, 2);
    pushU16(b, 3); pushU16(b, 1); pushU32(b, 20);
    pushU16(b, 0); pushU16(b, 3); pushU32(b, 20);
    pushU16(b, 4); pushU16(b, 48); pushU16(b, 0);
    pushU16(b, 8); pushU16(b, 2); pushU16(b, 2); pushU16(b, 0);
    const starts = [65, 86, 0x4e00];
    const deltas = [1 - 65, 2 - 86, 3 - 0x4e00];
    for (const e of [...starts, 0xffff]) pushU16(b, e);
    pushU16(b, 0);
    for (const s of [...starts, 0xffff]) pushU16(b, s);
    for (const d of [...deltas, 1]) pushI16(b, d);
    for (let i = 0; i < 4; i += 1) pushU16(b, 0);
  });
  const head = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU32(b, 0x00010000); pushU32(b, 0); pushU32(b, 0x5f0f3cf5);
    pushU16(b, 0x0003); pushU16(b, unitsPerEm);
    pushU32(b, 0); pushU32(b, 0); pushU32(b, 0); pushU32(b, 0);
    pushI16(b, 0); pushI16(b, -200); pushI16(b, 1000); pushI16(b, 800);
    pushU16(b, 0); pushU16(b, 8); pushI16(b, 2); pushI16(b, 0); pushI16(b, 0);
  });
  const hhea = bytesOf((b) => {
    pushU32(b, 0x00010000);
    pushI16(b, 800); pushI16(b, -200); pushI16(b, 0);
    pushU16(b, 1000); pushI16(b, 0); pushI16(b, 0); pushI16(b, 1000);
    pushI16(b, 1); pushI16(b, 0); pushI16(b, 0);
    for (let i = 0; i < 4; i += 1) pushI16(b, 0);
    pushI16(b, 0); pushU16(b, 4);
  });
  const maxp = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU16(b, 4);
    for (let i = 0; i < 13; i += 1) pushU16(b, 0);
  });
  const hmtx = bytesOf((b) => {
    for (const adv of [500, 600, 620, 1000]) { pushU16(b, adv); pushI16(b, 0); }
  });
  const loca = bytesOf((b) => {
    for (let i = 0; i <= 4; i += 1) pushU16(b, 0);
  });
  const kern = bytesOf((b) => {
    pushU16(b, 0); pushU16(b, 1);
    pushU16(b, 0); pushU16(b, 26); pushU16(b, 1);
    pushU16(b, 2); pushU16(b, 12); pushU16(b, 1); pushU16(b, 0);
    pushU16(b, 1); pushU16(b, 2); pushI16(b, -50);
    pushU16(b, 2); pushU16(b, 1); pushI16(b, -30);
  });
  const tables = [
    ['cmap', cmap],
    ['glyf', new Uint8Array(0)],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
    ['loca', loca],
    ['maxp', maxp],
    ['kern', kern],
  ].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const numTables = tables.length;
  const headerSize = 12 + numTables * 16;
  let total = headerSize;
  const offsets = [];
  for (const [, data] of tables) {
    const aligned = (data.byteLength + 3) & ~3;
    offsets.push(total);
    total += aligned;
  }
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000, false);
  dv.setUint16(4, numTables, false);
  dv.setUint16(6, 64, false);
  dv.setUint16(8, 0, false);
  dv.setUint16(10, 0, false);
  tables.forEach(([tag, data], i) => {
    const rec = 12 + i * 16;
    for (let k = 0; k < 4; k += 1) out[rec + k] = tag.charCodeAt(k);
    dv.setUint32(rec + 8, offsets[i], false);
    dv.setUint32(rec + 12, data.byteLength, false);
    out.set(data, offsets[i]);
  });
  return out;
}

// G1: 同 family 多 face 按字重距离/样式偏好选最近，而非注册序首命中。
test('M586 G1: shaper picks nearest weight/style face instead of first registered', () => {
  const shaper = createFontShaper({ wasmBytes: readWasmBytes() });
  // upem 1000 的 400 面在前、upem 2000 的 900 面在后；20px 下 A advance 分别为 12 与 6。
  shaper.openFace(buildTestTtf({ unitsPerEm: 1000 }), { family: 'Multi', weight: 400, style: 'normal', fontSizePx: 20 });
  shaper.openFace(buildTestTtf({ unitsPerEm: 2000 }), { family: 'Multi', weight: 900, style: 'normal', fontSizePx: 20 });
  // 请求 700：距 900 为 200、距 400 为 300 → 应选 900 面（advance 6）。旧首命中逻辑会返回 400 面（12）。
  assert.ok(Math.abs(shaper.getAdvance({ family: 'Multi', weight: 700, sizePx: 20 }, 65) - 6) < 1e-4);
  // 精确命中保持不变。
  assert.ok(Math.abs(shaper.getAdvance({ family: 'Multi', weight: 400, sizePx: 20 }, 65) - 12) < 1e-4);
  assert.ok(Math.abs(shaper.getAdvance({ family: 'Multi', weight: 'bold', sizePx: 20 }, 65) - 6) < 1e-4);
  // 样式偏好：italic 面（upem 2000）在后、normal 面（upem 1000）在前时，italic 请求应选 italic 面。
  const s2 = createFontShaper({ wasmBytes: readWasmBytes() });
  s2.openFace(buildTestTtf({ unitsPerEm: 1000 }), { family: 'Styled', weight: 400, style: 'normal', fontSizePx: 20 });
  s2.openFace(buildTestTtf({ unitsPerEm: 2000 }), { family: 'Styled', weight: 400, style: 'italic', fontSizePx: 20 });
  assert.ok(Math.abs(s2.getAdvance({ family: 'Styled', style: 'italic', sizePx: 20 }, 65) - 6) < 1e-4);
  assert.ok(Math.abs(s2.getAdvance({ family: 'Styled', style: 'normal', sizePx: 20 }, 65) - 12) < 1e-4);
});

// G2: fallbackFamilies 使未注册主 family 回退到已注册回退面；无回退链仍抛 FACE_NOT_FOUND。
test('M586 G2: fallbackFamilies resolves unregistered primary family to fallback face', () => {
  const shaper = createFontShaper({ wasmBytes: readWasmBytes() });
  shaper.openFace(buildTestTtf({ unitsPerEm: 1000 }), { family: 'Latin', fontSizePx: 20 });
  assert.throws(
    () => shaper.getAdvance({ family: 'Missing', sizePx: 20 }, 65),
    (err) => err.code === FONT_SHAPER_ERROR.FACE_NOT_FOUND,
  );
  assert.ok(Math.abs(shaper.getAdvance({ family: 'Missing', sizePx: 20, fallbackFamilies: ['Latin'] }, 65) - 12) < 1e-4);
  assert.ok(Math.abs(shaper.getAdvance({ family: 'Missing', sizePx: 20, fallbackFamily: 'Latin' }, 65) - 12) < 1e-4);
  // toMetricsProvider defaults 回退链同样生效（fallbackFamilies / fallbacks / fallbackFamily 单数）。
  const provider = shaper.toMetricsProvider({ family: 'Missing', sizePx: 20, fallbackFamilies: ['Latin'] });
  assert.ok(Math.abs(provider.getAdvance(undefined, 65) - 12) < 1e-4);
  assert.equal(provider.getMetrics(undefined).unitsPerEm, 1000);
  const providerPlural = shaper.toMetricsProvider({ family: 'Missing', sizePx: 20, fallbacks: 'Latin' });
  assert.ok(Math.abs(providerPlural.getAdvance(undefined, 65) - 12) < 1e-4);
  const providerSingular = shaper.toMetricsProvider({ family: 'Missing', sizePx: 20, fallbackFamily: 'Latin' });
  assert.ok(Math.abs(providerSingular.getAdvance(undefined, 65) - 12) < 1e-4);
  assert.equal(providerSingular.getMetrics(undefined).unitsPerEm, 1000);
  // dispose 幂等：重复 dispose 不抛，后续查询抛 DISPOSED。
  shaper.dispose();
  shaper.dispose();
  assert.throws(() => shaper.getAdvance(65), (err) => err.code === FONT_SHAPER_ERROR.DISPOSED);
});

// G4: atlas 关键字 weight/style 归一化后与数值键对齐；数值路径逐字不变。
test('M586 G4: atlas font keys normalize bold/Italic keywords to numeric keys', () => {
  const atlas = createGlyphAtlas({ maxWidth: 128, maxHeight: 128 });
  atlas.addGlyph({ key: 'Sans|700|italic|16|65', codePoint: 65, width: 10, height: 12, baselineY: 10, advancePx: 11 });
  const viaKeyword = emitGlyphQuads({
    lines: [{ baselineY: 20, glyphs: [{ codePoint: 65, x: 0 }] }],
    atlas,
    font: { family: 'Sans', weight: 'bold', style: ' Italic ', sizePx: 16 },
  });
  assert.equal(viaKeyword.length, 1);
  assert.equal(viaKeyword[0].key, 'Sans|700|italic|16|65');
  // 数值 weight 路径保持原行为（旧键逐字一致）。
  const viaNumeric = emitGlyphQuads({
    lines: [{ baselineY: 20, glyphs: [{ codePoint: 65, x: 0 }] }],
    atlas,
    font: { family: 'Sans', weight: 700, style: 'italic', sizePx: 16 },
  });
  assert.equal(viaNumeric.length, 1);
  assert.equal(viaNumeric[0].key, 'Sans|700|italic|16|65');
});

// P1-1: addGlyphFromPlatform 在预算键与栅格化调用前统一归一化 weight/style 关键字，
// 真实 M519 createGlyphRasterizer 收到数值 700 / 小写 style，不再把 bold 栅格化成 400 并污染 |700| 缓存。
function makeMockCanvasEnv() {
  return {
    offscreenCanvasFactory(width, height) {
      let fontUsed = '';
      const ctx = {
        font: '',
        textBaseline: 'alphabetic',
        textAlign: 'left',
        fillStyle: '#000000',
        clearRect() {},
        fillText() { fontUsed = ctx.font; },
        getImageData() {
          const data = new Uint8ClampedArray(width * height * 4);
          const m = /\s(\d+)\s/.exec(fontUsed);
          const alpha = m && Number(m[1]) >= 700 ? 220 : 60;
          for (let i = 0; i < width * height; i += 1) data[i * 4 + 3] = alpha;
          return { data };
        },
      };
      return {
        width,
        height,
        getContext() { return ctx; },
        get fontUsed() { return fontUsed; },
      };
    },
  };
}

test('M586 G4/P1-1: addGlyphFromPlatform canonicalizes bold/style before M519 rasterize (no 400->700 poisoning)', () => {
  const rasterizer = createGlyphRasterizer({ env: makeMockCanvasEnv() });
  const atlas = createGlyphAtlas({ maxWidth: 128, maxHeight: 128 });
  const bold = { family: 'Sans', weight: 'bold', style: 'normal', sizePx: 16 };
  const info = atlas.addGlyphFromPlatform(rasterizer, 65, bold, { advancePx: 16 });
  assert.equal(info.key, 'Sans|700|normal|16|65');
  assert.equal(rasterizer.getStats().cacheMisses, 1);
  const src = atlas.getSource('Sans|700|normal|16|65');
  assert.ok(src && src.fontUsed.startsWith('normal 700 16px'), `rasterized font ${src && src.fontUsed}`);
  // 绝不产生 400 别名或以 400 像素顶替 700 键
  assert.equal(atlas.hasGlyph('Sans|400|normal|16|65'), false);
  assert.equal(atlas.getGlyph('Sans|400|normal|16|65'), null);
  // 后续数值 700 请求命中同一 700 字形，不再触发栅格化 miss
  const numeric = atlas.addGlyphFromPlatform(rasterizer, 65, { family: 'Sans', weight: 700, style: 'normal', sizePx: 16 }, { advancePx: 16 });
  assert.equal(numeric.key, 'Sans|700|normal|16|65');
  assert.equal(numeric.x, info.x);
  assert.equal(rasterizer.getStats().cacheMisses, 1);
  // 单独以数值 700 栅格化的图集使用 700 字体串（非 400）
  const atlasNumeric = createGlyphAtlas({ maxWidth: 128, maxHeight: 128 });
  const numericOnly = atlasNumeric.addGlyphFromPlatform(rasterizer, 65, { family: 'Sans', weight: 700, style: 'normal', sizePx: 16 }, { advancePx: 16 });
  assert.equal(numericOnly.key, 'Sans|700|normal|16|65');
  assert.ok(atlasNumeric.getSource('Sans|700|normal|16|65').fontUsed.startsWith('normal 700 16px'));
  assert.equal(atlasNumeric.getGlyph('Sans|400|normal|16|65'), null);
  // style 大小写归一：'Normal' 与 'normal' 同键、栅格化字体串为小写 normal
  const atlasStyle = createGlyphAtlas({ maxWidth: 128, maxHeight: 128 });
  const styled = atlasStyle.addGlyphFromPlatform(rasterizer, 65, { family: 'Sans', weight: 700, style: 'Normal', sizePx: 16 }, { advancePx: 16 });
  assert.equal(styled.key, 'Sans|700|normal|16|65');
  assert.ok(atlasStyle.getSource('Sans|700|normal|16|65').fontUsed.startsWith('normal 700 16px'));
  assert.equal(atlasStyle.hasGlyph('Sans|700|Normal|16|65'), false);
});

// G2 atlas: fallbackFonts 仅在主 font 未命中时按序尝试，字符串项按 family 归一后仍精确匹配，不回退裸 codePoint。
test('M586 G2 atlas: emitGlyphQuads fallbackFonts tried only after exact font miss', () => {
  const atlas = createGlyphAtlas({ maxWidth: 128, maxHeight: 128 });
  const lines = [{ baselineY: 20, glyphs: [{ codePoint: 20013, x: 0 }] }];
  const primary = { family: 'Latin', sizePx: 16 };
  // 仅有无关字体字形：字符串 fallbackFonts: ['Cjk'] 不得按裸 codePoint 命中 Unrelated 字形
  atlas.addGlyph({ key: 'Unrelated|400|normal|16|20013', codePoint: 20013, width: 16, height: 16, baselineY: 14, advancePx: 16 });
  assert.equal(emitGlyphQuads({ lines, atlas, font: primary, fallbackFonts: ['Cjk'] }).length, 0);
  assert.equal(emitGlyphQuads({ lines, atlas, font: primary, fallbackFonts: ['', '  ', null, undefined, 5, {}] }).length, 0);
  atlas.addGlyph({ key: 'Cjk|400|normal|16|20013', codePoint: 20013, width: 16, height: 16, baselineY: 14, advancePx: 16 });
  assert.equal(emitGlyphQuads({ lines, atlas, font: primary }).length, 0);
  const withObject = emitGlyphQuads({ lines, atlas, font: primary, fallbackFonts: [{ family: 'Cjk', sizePx: 16 }] });
  assert.equal(withObject.length, 1);
  assert.equal(withObject[0].key, 'Cjk|400|normal|16|20013');
  const withString = emitGlyphQuads({ lines, atlas, font: primary, fallbackFonts: ['Cjk'] });
  assert.equal(withString.length, 1);
  assert.equal(withString[0].key, 'Cjk|400|normal|16|20013');
  // 显式 keyResolver（runtime 每次 emit 均传入）优先于 font/fallbackFonts：返回缺失主键即 missing，不再尝试 fallbackFonts。
  const resolved = emitGlyphQuads({
    lines,
    atlas,
    font: { family: 'Missing', sizePx: 16 },
    fallbackFonts: ['Cjk'],
    keyResolver: (g, line, f) => `${f.family}|400|normal|${f.sizePx}|${g.codePoint}`,
  });
  assert.equal(resolved.length, 0);
});

// G5: 同 key 两次 record 不增加 glyphCount；跨页替换扣减旧页计数；新页新 key 正常计数。
test('M586 G5: replacing a glyph key does not inflate page glyphCount', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64, maxPages: 4 });
  atlas.addGlyph({ key: 'a', width: 10, height: 10 });
  atlas.addGlyph({ key: 'b', width: 10, height: 10 });
  const page0 = atlas.getPages()[0];
  assert.equal(page0.glyphCount, 2);
  // 预设页含重复 key 'a'：跨页搬移 a 扣减 page0，同批重复 key 只计一次。
  atlas.loadPresetPage({
    width: 64,
    height: 64,
    glyphs: [
      { key: 'a', x: 1, y: 1, width: 8, height: 8 },
      { key: 'a', x: 12, y: 1, width: 8, height: 8 },
    ],
  });
  const presetPage = atlas.getPages()[1];
  assert.equal(page0.glyphCount, 1);
  assert.equal(presetPage.glyphCount, 1);
  assert.equal(atlas.getStats().glyphCount, 2);
  assert.equal(atlas.getPages().reduce((sum, p) => sum + p.glyphCount, 0), 2);
  // 第二次预设页把 a 从 page1 搬到 page2：page1 归零、page2 为 1，总页计数始终等于 glyphs.size。
  atlas.loadPresetPage({ width: 64, height: 64, glyphs: [{ key: 'a', x: 3, y: 3, width: 8, height: 8 }] });
  assert.deepEqual(atlas.getPages().map((p) => p.glyphCount), [1, 0, 1]);
  assert.equal(atlas.getPages().reduce((sum, p) => sum + p.glyphCount, 0), atlas.getStats().glyphCount);
});

// P2-3: pickBestFace 遵循 CSS Fonts 4 字重桶（与 air-font-stack weightPreferenceRank 同口径），选面与注册序无关。
test('M586 G1/P2-3: pickBestFace follows CSS Fonts 4 weight buckets regardless of registration order', () => {
  const advanceFor = (order, want) => {
    const shaper = createFontShaper({ wasmBytes: readWasmBytes() });
    for (const [weight, upem] of order) {
      shaper.openFace(buildTestTtf({ unitsPerEm: upem }), { family: 'Buckets', weight, style: 'normal', fontSizePx: 20 });
    }
    const adv = shaper.getAdvance({ family: 'Buckets', weight: want, sizePx: 20 }, 65);
    shaper.dispose();
    return adv;
  };
  // upem 1000 → A advance 12；upem 2000 → 6。
  // 目标 400，候选 300 / 500：CSS Fonts 4 取 [400,500] 的 500，顺序无关。
  assert.ok(Math.abs(advanceFor([[300, 2000], [500, 1000]], 400) - 12) < 1e-4);
  assert.ok(Math.abs(advanceFor([[500, 1000], [300, 2000]], 400) - 12) < 1e-4);
  // 目标 450，候选 400 / 500：500 属 [450,500] 桶，优先于 400。
  assert.ok(Math.abs(advanceFor([[400, 1000], [500, 2000]], 450) - 6) < 1e-4);
  assert.ok(Math.abs(advanceFor([[500, 2000], [400, 1000]], 450) - 6) < 1e-4);
  // 目标 700，候选 400 / 900：>=target 桶取 900。
  assert.ok(Math.abs(advanceFor([[400, 1000], [900, 2000]], 700) - 6) < 1e-4);
  // 目标 350（<400），候选 300 / 400：<=target 桶取 300。
  assert.ok(Math.abs(advanceFor([[400, 1000], [300, 2000]], 350) - 6) < 1e-4);
  // 精确匹配仍精确：400 请求在 {500,400} 中选 400。
  assert.ok(Math.abs(advanceFor([[500, 1000], [400, 2000]], 400) - 6) < 1e-4);
});

// G3: makeMetricReader 备忘使重复 codePoint 只查一次 provider，结果与无缓存逐位一致（含负 kern）。
test('M586 G3: layoutText memoizes advances/kerns per code point without changing output', () => {
  let advanceCalls = 0;
  let kernCalls = 0;
  const counting = {
    getAdvance(face, cp) {
      advanceCalls += 1;
      return cp === 32 ? 4 : (cp > 0x2e80 ? 16 : 10);
    },
    getKern(face, a, b) {
      kernCalls += 1;
      return a === 65 && b === 86 ? -2 : 0;
    },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
  };
  const text = 'AVAV中中AV';
  const r = layoutText({ text, font: { sizePx: 16 }, lineHeightPx: 20, metricsProvider: counting });
  // 唯一 codePoint 只有 A/V/中 三个；唯一 kern 对只有 (A,V)/(V,A)/(V,中)/(中,中)/(中,A)。
  assert.equal(advanceCalls, 3);
  assert.equal(kernCalls, 5);
  assert.equal(r.lines[0].width, 10 + 8 + 10 + 8 + 16 + 16 + 10 + 8);
  // 1000+ 输入：重复字符的 provider 调用数仍只随唯一 codePoint 增长（O(1) 调用、O(n) 扫描）。
  advanceCalls = 0;
  kernCalls = 0;
  const long = layoutText({
    text: '你好'.repeat(600),
    font: { sizePx: 16 },
    maxWidth: 64,
    lineHeightPx: 20,
    metricsProvider: counting,
  });
  assert.ok(advanceCalls <= 2, `advance calls ${advanceCalls} must collapse to unique code points`);
  assert.ok(kernCalls <= 2, `kern calls ${kernCalls} must collapse to unique pairs`);
  assert.equal(long.lines.map((l) => l.text).join(''), '你好'.repeat(600));
});

// G6: Ext G/H 与 Nushu code point 识别为 CJK，且可断行；拉丁字符不误判。
test('M586 G6: isCjkCodePoint covers Ext G/H and Nushu blocks', () => {
  assert.equal(isCjkCodePoint(0x30000), true);
  assert.equal(isCjkCodePoint(0x31350), true);
  assert.equal(isCjkCodePoint(0x1b170), true);
  assert.equal(isCjkCodePoint(0x1b2fb), true);
  assert.equal(isCjkCodePoint(65), false);
  assert.equal(isCjkCodePoint(0x20), false);
  const provider = {
    getAdvance(face, cp) { return cp >= 0x30000 ? 16 : 10; },
    getMetrics() { return { ascent: 12, descent: 4 }; },
  };
  const text = String.fromCodePoint(0x30000, 0x30001, 0x30002, 0x30003);
  const r = layoutText({ text, font: { sizePx: 16 }, maxWidth: 32, lineHeightPx: 20, metricsProvider: provider });
  assert.equal(r.lines.length, 2);
  assert.equal(r.lines[0].glyphs.length, 2);
});

// 边界矩阵：undefined/null/空/重复/混合类型输入不抛未捕获异常（契约形态）。
test('M586 edge matrix: null/undefined/empty inputs stay graceful', () => {
  const atlas = createGlyphAtlas({ maxWidth: 64, maxHeight: 64 });
  assert.equal(atlas.getGlyph(undefined), null);
  assert.equal(atlas.getGlyph(null), null);
  assert.equal(atlas.getGlyph(''), null);
  assert.equal(atlas.hasGlyph(undefined), false);
  assert.deepEqual(emitGlyphQuads({ lines: null, atlas }), []);
  assert.deepEqual(emitGlyphQuads({}), []);
  const provider = {
    getAdvance(face, cp) { return 10; },
    getMetrics() { return { ascent: 12, descent: 4 }; },
  };
  const empty = layoutText({ text: null, font: { sizePx: 16 }, metricsProvider: provider });
  assert.equal(empty.lines.length, 1);
  assert.equal(empty.glyphCount, 0);
  const undef = layoutText({ font: { sizePx: 16 }, metricsProvider: provider });
  assert.equal(undef.glyphCount, 0);
});

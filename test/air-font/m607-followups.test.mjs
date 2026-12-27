import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createFontShaper, FONT_SHAPER_ERROR } from '../../src/air-font/font-shaper.mjs';
import { createGlyphAtlas, emitGlyphQuads } from '../../src/air-font/glyph-atlas.mjs';
import { layoutText, isCjkCodePoint } from '../../src/air-font/text-layout.mjs';

// F1: hasGlyph / 重复 addGlyph 命中已有 key 时刷新 lastUsed，与 getGlyph 同口径。
function fullAtlas() {
  const atlas = createGlyphAtlas({ maxWidth: 32, maxHeight: 32, padding: 0, maxPages: 2, overflowPolicy: 'evict-lru' });
  for (const k of ['a', 'b', 'c', 'd']) atlas.addGlyph({ key: k, width: 16, height: 32 });
  return atlas; // page0=[a,b], page1=[c,d]
}

test('M607 F1: hasGlyph touch protects the oldest page from evict-lru (same as getGlyph)', () => {
  const viaHas = fullAtlas();
  viaHas.hasGlyph('a');
  viaHas.hasGlyph('b');
  viaHas.addGlyph({ key: 'e', width: 16, height: 32 });
  assert.equal(viaHas.hasGlyph('a'), true);
  assert.equal(viaHas.hasGlyph('b'), true);
  assert.equal(viaHas.hasGlyph('c'), false);
  assert.equal(viaHas.hasGlyph('e'), true);

  const viaGet = fullAtlas();
  viaGet.getGlyph('a');
  viaGet.getGlyph('b');
  viaGet.addGlyph({ key: 'e', width: 16, height: 32 });
  assert.equal(viaGet.hasGlyph('a'), true);
  assert.equal(viaGet.hasGlyph('c'), false);
});

test('M607 F1: re-addGlyph of existing key touches lastUsed without duplicating glyph/count', () => {
  const atlas = fullAtlas();
  atlas.addGlyph({ key: 'a', width: 16, height: 32 });
  atlas.addGlyph({ key: 'b', width: 16, height: 32 });
  assert.equal(atlas.size, 4);
  assert.deepEqual(atlas.getPages().map((p) => p.glyphCount), [2, 2]);
  atlas.addGlyph({ key: 'e', width: 16, height: 32 });
  assert.equal(atlas.hasGlyph('a'), true);
  assert.equal(atlas.hasGlyph('b'), true);
  assert.equal(atlas.hasGlyph('c'), false);
  // 未触摸的图集仍淘汰最旧页（对照组，证明触摸是淘汰改向的原因）。
  const plain = fullAtlas();
  plain.addGlyph({ key: 'e', width: 16, height: 32 });
  assert.equal(plain.hasGlyph('a'), false);
  assert.equal(plain.hasGlyph('c'), true);
  // 边界：undefined/null/空 不抛且不污染计数。
  assert.equal(atlas.hasGlyph(undefined), false);
  assert.equal(atlas.hasGlyph(null), false);
  assert.equal(atlas.hasGlyph(''), false);
});

// F3: style 'oblique <angle>' 归一到 oblique 桶（注册侧与请求侧同口径）。
const WASM_URL = new URL('../../crates/audit-font-shaper/dist/audit_font_shaper.wasm', import.meta.url);
function readWasmBytes() { return new Uint8Array(fs.readFileSync(WASM_URL)); }

function buildTestTtf({ unitsPerEm = 1000 } = {}) {
  const pushU16 = (arr, v) => { arr.push((v >>> 8) & 0xff, v & 0xff); };
  const pushI16 = (arr, v) => pushU16(arr, v < 0 ? v + 0x10000 : v);
  const pushU32 = (arr, v) => { arr.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff); };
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
  const loca = bytesOf((b) => { for (let i = 0; i <= 4; i += 1) pushU16(b, 0); });
  const kern = bytesOf((b) => {
    pushU16(b, 0); pushU16(b, 1);
    pushU16(b, 0); pushU16(b, 26); pushU16(b, 1);
    pushU16(b, 2); pushU16(b, 12); pushU16(b, 1); pushU16(b, 0);
    pushU16(b, 1); pushU16(b, 2); pushI16(b, -50);
    pushU16(b, 2); pushU16(b, 1); pushI16(b, -30);
  });
  const tables = [
    ['cmap', cmap], ['glyf', new Uint8Array(0)], ['head', head], ['hhea', hhea], ['hmtx', hmtx], ['loca', loca], ['maxp', maxp], ['kern', kern],
  ].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const numTables = tables.length;
  const headerSize = 12 + numTables * 16;
  let total = headerSize;
  const offsets = [];
  for (const [, data] of tables) { offsets.push(total); total += (data.byteLength + 3) & ~3; }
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

test('M607 F3: oblique angle styles normalize into the oblique bucket (register + request)', () => {
  const shaper = createFontShaper({ wasmBytes: readWasmBytes() });
  // normal 面（upem1000 → adv 12）在前、oblique 面（upem2000 → adv 6）在后。
  shaper.openFace(buildTestTtf({ unitsPerEm: 1000 }), { family: 'Angled', weight: 400, style: 'normal', fontSizePx: 20 });
  const h = shaper.openFace(buildTestTtf({ unitsPerEm: 2000 }), { family: 'Angled', weight: 400, style: 'oblique 20deg', fontSizePx: 20 });
  assert.equal(h.style, 'oblique');
  // 请求侧带角度同样命中 oblique 面（旧实现整字符串 rank 最差会选 normal 面 → 12）。
  assert.ok(Math.abs(shaper.getAdvance({ family: 'Angled', style: 'oblique 10deg', sizePx: 20 }, 65) - 6) < 1e-4);
  assert.ok(Math.abs(shaper.getAdvance({ family: 'Angled', style: 'OBLIQUE  -5deg', sizePx: 20 }, 65) - 6) < 1e-4);
  assert.ok(Math.abs(shaper.getAdvance({ family: 'Angled', style: 'normal', sizePx: 20 }, 65) - 12) < 1e-4);
  shaper.dispose();
  shaper.dispose();
  assert.throws(() => shaper.getAdvance(65), (err) => err.code === FONT_SHAPER_ERROR.DISPOSED);

  // atlas 侧同口径：font.style 'oblique 14deg' 与预算键 |oblique| 对齐。
  const atlas = createGlyphAtlas({ maxWidth: 128, maxHeight: 128 });
  atlas.addGlyph({ key: 'Sans|400|oblique|16|65', codePoint: 65, width: 10, height: 12, baselineY: 10, advancePx: 11 });
  const q = emitGlyphQuads({
    lines: [{ baselineY: 20, glyphs: [{ codePoint: 65, x: 0 }] }],
    atlas,
    font: { family: 'Sans', style: 'oblique 14deg', sizePx: 16 },
  });
  assert.equal(q.length, 1);
  assert.equal(q[0].key, 'Sans|400|oblique|16|65');
});

// F4: Jamo 音节内禁折、音节间可折；Tangut 并入 CJK；拉丁词内不被误切。
test('M607 F4: Jamo syllables never split internally but break between syllables; Tangut is CJK', () => {
  assert.equal(isCjkCodePoint(0x1100), true);
  assert.equal(isCjkCodePoint(0x11a8), true);
  assert.equal(isCjkCodePoint(0xa960), true);
  assert.equal(isCjkCodePoint(0xd7b0), true);
  assert.equal(isCjkCodePoint(0x17000), true);
  assert.equal(isCjkCodePoint(0x18800), true);
  assert.equal(isCjkCodePoint(65), false);

  const provider = {
    getAdvance(face, cp) { return 10; },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
  };
  // 两个 L·V·T 音节（每音节 30px），容器 30px：应恰在音节边界断为两行，绝不在 L|V 或 V|T 处折。
  const twoSyll = String.fromCodePoint(0x1100, 0x1161, 0x11a8, 0x1100, 0x1161, 0x11a8);
  const r = layoutText({ text: twoSyll, font: { sizePx: 16 }, maxWidth: 30, lineHeightPx: 20, metricsProvider: provider });
  assert.equal(r.lines.length, 2);
  assert.deepEqual(r.lines.map((l) => l.glyphs.map((g) => g.codePoint)), [[0x1100, 0x1161, 0x11a8], [0x1100, 0x1161, 0x11a8]]);
  // 容器 20px 小于单个音节（30px）：音节整体溢出成两行，仍不拆音节。
  const narrow = layoutText({ text: twoSyll, font: { sizePx: 16 }, maxWidth: 20, lineHeightPx: 20, metricsProvider: provider });
  assert.equal(narrow.lines.length, 2);
  assert.deepEqual(narrow.lines.map((l) => l.glyphs.length), [3, 3]);
  // LV 对（无收尾）与预组装音节混排：音节边界可折。
  const mixed = layoutText({
    text: String.fromCodePoint(0x1100, 0x1161, 0xac00, 0x1100, 0x1161),
    font: { sizePx: 16 }, maxWidth: 30, lineHeightPx: 20, metricsProvider: provider,
  });
  assert.equal(mixed.lines.map((l) => l.text).join(''), String.fromCodePoint(0x1100, 0x1161, 0xac00, 0x1100, 0x1161));
  assert.ok(mixed.lines.length >= 2);
  // 拉丁长词不被新规则误切：整段一行。
  const latin = layoutText({ text: 'abcdefgh', font: { sizePx: 16 }, maxWidth: 30, lineHeightPx: 20, metricsProvider: provider });
  assert.equal(latin.lines.length, 1);
});

test('M607 F4: 1000+ Jamo input stays linear (provider calls collapse to unique code points)', () => {
  let advanceCalls = 0;
  const provider = {
    getAdvance(face, cp) { advanceCalls += 1; return 10; },
    getKern() { return 0; },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
  };
  const syll = String.fromCodePoint(0x1100, 0x1161, 0x11a8);
  const text = syll.repeat(400); // 1200 code points
  const r = layoutText({ text, font: { sizePx: 16 }, maxWidth: 90, lineHeightPx: 20, metricsProvider: provider });
  assert.ok(advanceCalls <= 3, `advance calls ${advanceCalls}`);
  assert.equal(r.lines.map((l) => l.text).join(''), text);
  for (const line of r.lines) assert.equal(line.glyphs.length % 3, 0);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  layoutText,
  applyTextTransform,
  isCjkCodePoint,
} from '../../src/air-font/text-layout.mjs';
import { createGlyphAtlas } from '../../src/air-font/glyph-atlas.mjs';

// M704 remaining in-scope air-font gaps after M691:
// - UAX #14 NS/CJ table drift from M691: over-broad ranges (U+3006/3007, U+3031-3034 are ID) and
//   missing Unicode 18 NS entries (U+301C, 303B-303C, 309B-309E, 30A0, 16FE0-16FE3, 16FF2-16FF3,
//   17D6, A015, 203C-203D, 2047-2049, FE13-14, FE54-55, FF1A-1B, 1F679-67B) plus new CJ small kana
//   (U+1B132, 1B150-152, 1B155, 1B164-168) and CJK blocks (Kana Supplement/Extended, 31F0-31FF, 16FE0-16FF6).
// - text-transform: capitalize broke words on grapheme-internal marks (a\u0301b -> A\u0301B).
// - font-variant-numeric (and the other font-variant-* longhands parsed upstream) were not forwarded
//   on the provider face even though M691 forwarded the generic fontVariant/feature/synthesis fields.
// - glyph-atlas K4: bare codePoint lookup and eviction selected victims by full-table linear scans;
//   code-point lookup is now indexed while keeping first-insertion-order semantics.

function makeProvider(overrides = {}) {
  const faces = [];
  return {
    faces,
    getAdvance(face, cp) {
      faces.push(face);
      if (overrides.advance) return overrides.advance(face, cp);
      if (cp === 0x20) return 4;
      if (cp === 0x9 || cp === 0xff9e || cp === 0xff9f || cp === 0x3099 || cp === 0x309a) return 0;
      return 10;
    },
    getKern() { return 0; },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
  };
}

function layout(text, options = {}, provider = makeProvider()) {
  return layoutText({ text, font: { sizePx: 16 }, metricsProvider: provider, ...options });
}

function assertInvariants(r, label) {
  let total = 0;
  for (const line of r.lines) {
    let pen = 0;
    for (const g of line.glyphs) {
      assert.equal(g.x, line.x + pen, `${label}: glyph x follows pen`);
      assert.equal(g.char, String.fromCodePoint(g.codePoint), `${label}: char matches cp`);
      pen += g.advancePx;
      total += 1;
    }
    assert.ok(Math.abs(line.width - pen) < 1e-6, `${label}: line width = sum(advancePx)`);
    assert.equal(line.text, line.glyphs.map((g) => g.char).join(''), `${label}: line.text === glyph chars`);
  }
  assert.equal(r.glyphCount, total, `${label}: glyphCount`);
}

// Unicode 18.0 LineBreak.txt NS class + strict-mode CJ small kana + U+3035 (CM attaches left) + U+FF64 (CL).
const NS_CPS = [
  0x17d6,
  0x203c, 0x203d, 0x2047, 0x2048, 0x2049,
  0x3005, 0x301c, 0x3035, 0x303b, 0x303c,
  0x3041, 0x3043, 0x3045, 0x3047, 0x3049, 0x3063, 0x3083, 0x3085, 0x3087, 0x308e, 0x3095, 0x3096,
  0x309b, 0x309c, 0x309d, 0x309e, 0x30a0, 0x30a1, 0x30a3, 0x30a5, 0x30a7, 0x30a9, 0x30c3,
  0x30e3, 0x30e5, 0x30e7, 0x30ee, 0x30f5, 0x30f6, 0x30fb, 0x30fc, 0x30fd, 0x30fe,
  0x31f0, 0x31ff, 0xa015,
  0xfe13, 0xfe14, 0xfe54, 0xfe55, 0xff1a, 0xff1b, 0xff64, 0xff65, 0xff9e, 0xff9f,
  0x16fe0, 0x16fe1, 0x16fe2, 0x16fe3, 0x16ff2, 0x16ff3,
  0x1b132, 0x1b150, 0x1b151, 0x1b152, 0x1b155, 0x1b164, 0x1b165, 0x1b166, 0x1b167, 0x1b168,
  0x1f679, 0x1f67a, 0x1f67b,
];

test('M704: all Unicode 18 NS/CJ nonstarters refuse a wrapped line start', () => {
  for (const cp of NS_CPS) {
    const ns = String.fromCodePoint(cp);
    const r = layout(`中${ns}中`, { maxWidth: 15 });
    for (let i = 1; i < r.lines.length; i += 1) {
      assert.notEqual(r.lines[i].text.codePointAt(0), cp,
        `U+${cp.toString(16)} must not start line ${i} (got ${JSON.stringify(r.lines.map((l) => l.text))})`);
    }
    assertInvariants(r, `NS U+${cp.toString(16)}`);
    // Collapsible space pull-back must also bring the NS onto the previous line.
    const spaced = layout(`ab ${ns}cd`, { maxWidth: 25 });
    for (let i = 1; i < spaced.lines.length; i += 1) {
      assert.notEqual(spaced.lines[i].text.codePointAt(0), cp,
        `U+${cp.toString(16)} must not start line ${i} after a collapsed space`);
    }
    assertInvariants(spaced, `NS spaced U+${cp.toString(16)}`);
  }
});

test('M704: ID code points removed from over-broad M691 NS ranges may start wrapped lines', () => {
  for (const cp of [0x3006, 0x3007, 0x3031, 0x3032, 0x3033, 0x3034]) {
    const ch = String.fromCodePoint(cp);
    const r = layout(`中${ch}中`, { maxWidth: 15 });
    assert.deepEqual(r.lines.map((l) => l.text), ['中', ch, '中'],
      `U+${cp.toString(16)} is ID and may start a line`);
    assertInvariants(r, `ID U+${cp.toString(16)}`);
  }
});

test('M704: new CJ small kana break after themselves but never start a line; CJK predicate covers new blocks', () => {
  for (const cp of [0x1b132, 0x1b150, 0x1b152, 0x1b155, 0x1b164, 0x1b168]) {
    const ch = String.fromCodePoint(cp);
    assert.equal(isCjkCodePoint(cp), true, `U+${cp.toString(16)} is CJK`);
    // No break before the small kana; break is allowed after it before a Latin char.
    const r = layout(`中${ch}x`, { maxWidth: 15 });
    assert.deepEqual(r.lines.map((l) => l.text), [`中${ch}`, 'x']);
    assertInvariants(r, `CJ U+${cp.toString(16)}`);
  }
  for (const cp of [0x31f0, 0x31ff, 0x16fe0, 0x16ff2, 0x1b000, 0x1b100, 0x1b16f]) {
    assert.equal(isCjkCodePoint(cp), true, `U+${cp.toString(16)} is in an added CJK range`);
  }
  // Existing non-CJK boundary stays false (halfwidth katakana handled internally only).
  assert.equal(isCjkCodePoint(0xff80), false);
});

test('M704: capitalize treats combining/variation/joiner marks as part of the current word', () => {
  assert.equal(applyTextTransform('a\u0301b', 'capitalize'), 'A\u0301b');
  assert.equal(applyTextTransform('e\u0301clair', 'capitalize'), 'E\u0301clair');
  assert.equal(applyTextTransform('o\u0308l', 'capitalize'), 'O\u0308l');
  assert.equal(applyTextTransform('a\u0301 b\u0301c', 'capitalize'), 'A\u0301 B\u0301c');
  assert.equal(applyTextTransform('a\ufe0fb', 'capitalize'), 'A\ufe0fb');
  assert.equal(applyTextTransform('a\u200db', 'capitalize'), 'A\u200db');
  const r = layout('a\u0301b', { textTransform: 'capitalize' });
  assert.equal(r.lines[0].text, 'A\u0301b');
  assertInvariants(r, 'capitalize combining');
});

test('M704: font-variant-* longhands and fontVariantNumeric forward to provider face unchanged', () => {
  const p = makeProvider();
  const numeric = ['tabular-nums', 'slashed-zero'];
  const r = layoutText({
    text: 'A',
    font: {
      family: 'Sans',
      sizePx: 16,
      fontVariantNumeric: numeric,
      fontVariantCaps: 'small-caps',
      fontVariantLigatures: 'no-common-ligatures',
      fontVariantPosition: 'sub',
      fontVariantEastAsian: 'jis78',
      fontVariantAlternates: 'historical-forms',
    },
    metricsProvider: p,
  });
  assert.ok(p.faces.length > 0);
  for (const face of p.faces) {
    assert.equal(face.fontVariantNumeric, numeric);
    assert.equal(face.fontVariantCaps, 'small-caps');
    assert.equal(face.fontVariantLigatures, 'no-common-ligatures');
    assert.equal(face.fontVariantPosition, 'sub');
    assert.equal(face.fontVariantEastAsian, 'jis78');
    assert.equal(face.fontVariantAlternates, 'historical-forms');
  }
  assert.equal(r.lines[0].width, 10);
  // Absent longhands still add no keys (legacy face shape preserved).
  const p2 = makeProvider();
  layoutText({ text: 'A', font: { family: 'Sans', sizePx: 16 }, metricsProvider: p2 });
  for (const face of p2.faces) {
    assert.deepEqual(Object.keys(face).sort(),
      ['family', 'fontFamily', 'fontSize', 'fontSizePx', 'sizePx', 'style', 'weight']);
  }
});

test('M704: atlas bare codePoint lookup follows insertion order across re-record and clear', () => {
  const atlas = createGlyphAtlas({});
  atlas.addGlyph({ key: 'k1', width: 0, height: 0, codePoint: 65 });
  atlas.addGlyph({ key: 'k2', width: 0, height: 0, codePoint: 65 });
  assert.equal(atlas.getGlyph(65).key, 'k1');
  assert.equal(atlas.getGlyph('A').key, 'k1');
  assert.equal(atlas.hasGlyph('A'), true);

  // Re-record k1 with a new codePoint on a preset page: k1 leaves index[65], joins index[66],
  // while its Map insertion order is preserved for future cp collisions.
  const preset = atlas.loadPresetPage({
    width: 16,
    height: 16,
    glyphs: [{ key: 'k1', codePoint: 66, x: 0, y: 0, width: 4, height: 4 }],
  });
  assert.ok(preset);
  assert.equal(atlas.getGlyph(65).key, 'k2');
  assert.equal(atlas.getGlyph(66).key, 'k1');
  atlas.addGlyph({ key: 'k3', width: 0, height: 0, codePoint: 65 });
  assert.equal(atlas.getGlyph(65).key, 'k2', 'k2 was inserted before k3');

  atlas.clear();
  assert.equal(atlas.getGlyph(65), null);
  assert.equal(atlas.getGlyph(66), null);
  assert.equal(atlas.hasGlyph('k1'), false);
});

test('M704: evict-lru picks the oldest page and refreshes the codePoint index', () => {
  const atlas = createGlyphAtlas({
    maxWidth: 100,
    maxHeight: 40,
    padding: 2,
    maxPages: 2,
    overflowPolicy: 'evict-lru',
  });
  const add = (key, cp) => atlas.addGlyph({
    key, width: 20, height: 20, codePoint: cp, advancePx: 10, baselineY: 12,
  });
  // 4 glyphs fit per 100x40 page: 4 x 22px columns, single shelf row.
  for (const [key, cp] of [['p1a', 65], ['p1b', 0x61], ['p1c', 0x62], ['p1d', 0x63]]) assert.ok(add(key, cp));
  for (const [key, cp] of [['p2a', 65], ['p2b', 0x66], ['p2c', 0x67], ['p2d', 0x68]]) assert.ok(add(key, cp));
  assert.equal(atlas.pageCount, 2);
  // Touching p1a keeps page 1 the oldest page (min lastUsed is p1b=2 < page2 min=5).
  assert.equal(atlas.getGlyph(65).key, 'p1a');
  const inserted = add('new', 0x69);
  assert.equal(inserted.pageIndex, 0);
  assert.equal(atlas.pageCount, 2);
  assert.equal(atlas.hasGlyph('p1a'), false);
  assert.equal(atlas.hasGlyph('p1b'), false);
  assert.equal(atlas.getGlyph(65).key, 'p2a', 'evicted page records are removed from cp index');
  assert.equal(atlas.getGlyph(0x61), null);
  assert.equal(atlas.getGlyph(0x69).key, 'new');
  assert.equal(atlas.size, 5);
});

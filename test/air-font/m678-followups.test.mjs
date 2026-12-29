import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutText, isCjkCodePoint } from '../../src/air-font/text-layout.mjs';
import { createGlyphAtlas, emitGlyphQuads } from '../../src/air-font/glyph-atlas.mjs';
import { AirFontShaper } from '../../src/air-font/font-shaper.mjs';

// M678 followups from M659 / M644 reports, all localized inside src/air-font:
// - UAX #29 extended grapheme cluster joins for letterSpacing AND soft wrap (M659 G1 residual):
//   dakuten U+3099/U+309A (also inside isCjkCodePoint range!), SpacingMarks, non-Latin combining marks,
//   emoji tag sequences, Hangul GB6-8 (L+L, LV+T, LVT+T), Prepend, Indic GB9c conjuncts.
// - ZWJ join restricted to UAX #29 GB9/GB11: a\u200db is 2 clusters ("a\u200d", "b"), not 1.
// - CSS Text 3 §7.2: invisible zero-width Cf format characters (ZWSP etc.) ignored by letterSpacing;
//   ZWSP is UAX #14 LB7/LB8 line-break opportunity after (never before) and never painted (hidden).
// - CSS Text 3 §7.1 word-separators (settles M659 G5): U+00A0 NBSP + U+1361 + U+10100/10101/1039F/1091F
//   receive wordSpacing; U+3000 / U+2000-200A / tabs still do not.
// - UAX #14 line-break glue: LB11 (WJ U+2060/U+FEFF both sides), LB12/LB12a (NBSP GL both sides).
// - Kinsoku with cluster-internal combining marks (（\u0301, ，\u0301) + pull-back whole cluster.
// - Halfwidth katakana U+FF66–FF9F line-break opportunities (M644 G5 residual).
// - fontKerning:'none'/false; font.fontWeight/fontStyle aliases + canonical weight/style to provider;
//   AirFontShaper.getMetrics returns resolved face numeric weight/canonical style (not raw 'bold'/'ITALIC').
// - O(n) break checks: RI parity back-scan replaced by precomputed cluster state.

function makeProvider(overrides = {}) {
  return {
    getAdvance(face, cp) {
      if (overrides.advance) return overrides.advance(face, cp);
      if (cp === 0x20 || cp === 0x00a0) return 4;
      if (cp === 0x200d || cp === 0x0301 || cp === 0x3099 || cp === 0x309a || cp === 0x05b8 || cp === 0x093e || cp === 0x094d || cp === 0x0e31) return 0;
      return 10;
    },
    getKern(face, a, b) {
      if (overrides.kern) return overrides.kern(face, a, b);
      return a === 65 && b === 86 ? -2 : 0;
    },
    getMetrics() {
      return { ascent: 12, descent: 4, lineGap: 0 };
    },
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

test('M678 letterSpacing & soft wrap never split UAX #29 clusters: dakuten, SpacingMark, Hebrew, tag emoji', () => {
  // Katakana dakuten U+3099 is inside U+3040..0x30FF (isCjkCodePoint true!) — legacy split か|゙ and double-spaced.
  assert.equal(isCjkCodePoint(0x3099), true); // predicate itself unchanged
  const r = layout('か\u3099き', { letterSpacing: 2 });
  assert.deepEqual(r.lines[0].glyphs.map((g) => g.advancePx), [10, 2, 12]);
  assert.equal(r.lines[0].width, 24);
  assertInvariants(r, 'dakuten ls=2');

  const tight = layout('か\u3099き', { letterSpacing: 2, maxWidth: 15 });
  assert.deepEqual(tight.lines.map((l) => l.text), ['か\u3099', 'き']);
  assert.deepEqual(tight.lines.map((l) => l.width), [12, 12]);
  assertInvariants(tight, 'dakuten wrap');

  // Devanagari SpacingMark U+093E (Mc, Grapheme_Extend=false — invisible to pure Extend regexes).
  // CJK neighbors give real break opportunities around the काख cluster.
  const deva = layout('中\u0915\u093E文', { letterSpacing: 3, maxWidth: 15 });
  assert.deepEqual(deva.lines.map((l) => l.text), ['中', '\u0915\u093E', '文']);
  assert.deepEqual(deva.lines.map((l) => l.width), [13, 13, 13]);
  assertInvariants(deva, 'SpacingMark wrap');

  // Hebrew point (outside old 0300..036F block) and emoji tag-flag sequence (U+E0020..E007F).
  const heb = layout('\u05D0\u05B8x', { letterSpacing: 2 });
  assert.deepEqual(heb.lines[0].glyphs.map((g) => g.advancePx), [10, 2, 12]);

  const flagStr = String.fromCodePoint(0x1f3f4, 0xe0067, 0xe0062, 0xe007f);
  const tagSeq = flagStr + 'x';
  const tag = layout(flagStr + '中', { letterSpacing: 2, maxWidth: 15 });
  assert.deepEqual(tag.lines.map((l) => l.text), [flagStr, '中']);
  // Fake provider gives 10px per code point: 4-cp flag = 10+10+10+12(ls 2) = 42, '中' alone = 10+2(ls) = 12;
  // splits cleanly between the two clusters (never inside the flag sequence).
  assert.deepEqual(tag.lines.map((l) => l.width), [42, 12]);
  const tagWide = layout(tagSeq, { letterSpacing: 2 });
  assert.deepEqual(tagWide.lines[0].glyphs.map((g) => g.advancePx), [10, 10, 10, 12, 12]);
  assertInvariants(tagWide, 'tag flag ls');
});

test('M678 Hangul GB6-GB8 (L+L, LV+T, LVT+T) and Indic GB9c conjuncts stay whole for wrap and letterSpacing', () => {
  for (const seq of [
    String.fromCodePoint(0x1100, 0x1100), // L+L (GB6)
    String.fromCodePoint(0xac00, 0x11a8), // LV + T (GB7 — legacy jamoClass missed LV syllable)
    String.fromCodePoint(0xac01, 0x11a8), // LVT + T (GB8)
  ]) {
    const r = layout(seq, { letterSpacing: 2, maxWidth: 12 });
    assert.equal(r.lines.length, 1, `must not wrap inside ${[...seq].map((c) => c.codePointAt(0).toString(16)).join('+')}`);
    assert.deepEqual(r.lines[0].glyphs.map((g) => g.advancePx).slice(0, -1), Array(seq.length - 1).fill(10));
    assert.equal(r.lines[0].glyphs.at(-1).advancePx, 12);
    assertInvariants(r, 'hangul full syllable');
  }
  // Precomposed Hangul syllables still break between syllables (M607 pin).
  const syl = layout('\uAC00\uAC01', { maxWidth: 12 });
  assert.deepEqual(syl.lines.map((l) => l.text), ['\uAC00', '\uAC01']);

  // Indic conjunct क्ष = U+0915 U+094D U+0937 (GB9c — U+094D virama is Extend, U+0937 is a Consonant after virama).
  const conj = String.fromCodePoint(0x0915, 0x094d, 0x0937);
  const r = layout(conj + 'x', { letterSpacing: 2 });
  assert.deepEqual(r.lines[0].glyphs.map((g) => g.advancePx), [0 + 10, 0, 12, 12]);
  const narrow = layout(conj, { maxWidth: 5 });
  assert.deepEqual(narrow.lines.map((l) => l.text), [conj]);
});

test('M678 letterSpacing ZWJ cluster boundary matches UAX #29 (a+ZWJ is one cluster, b is next cluster)', () => {
  const r = layout('a\u200db', { letterSpacing: 2 });
  assert.deepEqual(r.lines[0].glyphs.map((g) => g.advancePx), [10, 2, 12]); // "a\u200d" then "b"
  assert.equal(r.lines[0].width, 24);
  // True GB11 emoji ZWJ sequence remains ONE cluster:
  const emoji = layout(String.fromCodePoint(0x1f468, 0x200d, 0x1f469), { letterSpacing: 2 });
  assert.deepEqual(emoji.lines[0].glyphs.map((g) => g.advancePx), [10, 0, 12]);
  // Soft wrap never breaks between a and ZWJ or emoji ZWJ sequence.
  const tight = layout('a\u200db', { maxWidth: 11 });
  assert.ok(!tight.lines.some((l) => l.text.startsWith('\u200d')), 'no line starts with ZWJ');
});

test('M678 CSS §7.2 invisible Cf format characters ignored by letterSpacing and hidden from quad emission', () => {
  const ab = layout('AB', { letterSpacing: 2 });
  const aZwspB = layout('A\u200BB', { letterSpacing: 2 });
  assert.deepEqual(aZwspB.lines[0].glyphs.map((g) => g.advancePx), [12, 0, 12]);
  assert.equal(aZwspB.lines[0].width, ab.lines[0].width);
  // ZWSP glyph is hidden non-enumerably (enumerable key set identical to legacy glyphs).
  const zwGlyph = aZwspB.lines[0].glyphs[1];
  assert.equal(zwGlyph.hidden, true);
  assert.deepEqual(Object.keys(zwGlyph), ['codePoint', 'char', 'advancePx', 'x', 'lineIndex']);

  // ZWSP between base and combining mark is also ignored (A\u200B\u0301 behaves like A\u0301).
  const aZwspAcute = layout('A\u200B\u0301', { letterSpacing: 2 });
  assert.deepEqual(aZwspAcute.lines[0].glyphs.map((g) => g.advancePx), [10, 0, 2]);

  // UAX #14 LB8: soft wrap allowed AFTER ZWSP (Latin+ZWSP+Latin/CJK no longer forced to overflow as one token);
  // LB7: never BEFORE ZWSP. Hidden ZWSP emits no glyph quad.
  const wrapped = layout('abcd\u200befgh', { maxWidth: 45 });
  assert.deepEqual(wrapped.lines.map((l) => l.text), ['abcd\u200b', 'efgh']);
  const atlas = createGlyphAtlas({});
  for (const ch of 'abcdefgh') {
    atlas.addGlyph({ key: ch, width: 10, height: 10, advancePx: 10, baselineY: 8, codePoint: ch.codePointAt(0) });
  }
  const quads = emitGlyphQuads({ lines: wrapped.lines, atlas });
  assert.equal(quads.length, 8, '8 visible letters emit 8 quads, hidden ZWSP emits none');
  assert.ok(quads.every((q) => q.codePoint !== 0x200b));
  const narrowBeforeZwsp = layout('中\u200b', { maxWidth: 5 });
  assert.equal(narrowBeforeZwsp.lines.length, 1, 'never break before ZWSP');
});

test('M678 CSS §7.1 wordSpacing applies to NBSP and Unicode word separators but not fixed-width spaces/tabs', () => {
  const r = layout('a\u00a0b', { wordSpacing: 5 });
  assert.deepEqual(r.lines[0].glyphs.map((g) => g.advancePx), [10, 9, 10]);
  assertInvariants(r, 'NBSP wordSpacing');

  // U+1361 Ethiopic wordspace + Aegean U+10100/10101 + Ugaritic U+1039F + Phoenician U+1091F:
  for (const wsCp of [0x1361, 0x10100, 0x10101, 0x1039f, 0x1091f]) {
    const sep = String.fromCodePoint(wsCp);
    const out = layout('a' + sep + 'b', { wordSpacing: 4 });
    assert.equal(out.lines[0].glyphs[1].advancePx, 14, `U+${wsCp.toString(16)} gets wordSpacing`);
  }
  // Fixed-width spaces U+3000 / U+2003 and preserved tabs still excluded from wordSpacing:
  // M779 缺省制表位下 tab 步进为 22（10->32，provider 空格 4px × 8），wordSpacing 5 不叠加到 tab；
  // tabSize: 0 时恢复旧口径 [10,10,10]。
  assert.deepEqual(layout('a\u3000b', { wordSpacing: 5 }).lines[0].glyphs.map((g) => g.advancePx), [10, 10, 10]);
  assert.deepEqual(layout('a\u2003b', { wordSpacing: 5 }).lines[0].glyphs.map((g) => g.advancePx), [10, 10, 10]);
  assert.deepEqual(layout('a\tb', { whiteSpace: 'pre-wrap', wordSpacing: 5 }).lines[0].glyphs.map((g) => g.advancePx), [10, 22, 10]);
  assert.deepEqual(layout('a\tb', { whiteSpace: 'pre-wrap', wordSpacing: 5, tabSize: 0 }).lines[0].glyphs.map((g) => g.advancePx), [10, 10, 10]);

  // NBSP is not a collapsible space: never trimmed at line edges (UAX #14 GL is non-breaking, not SP).
  const trimmed = layout('a\u00a0', { wordSpacing: 5 });
  assert.equal(trimmed.lines[0].glyphs.length, 2);
  // NBSP also gets its own letterSpacing step as its own single-code-point grapheme cluster (M659 G5 consistency):
  const lsNb = layout('a\u00a0b', { letterSpacing: 2 });
  assert.deepEqual(lsNb.lines[0].glyphs.map((g) => g.advancePx), [12, 6, 12]);
});

test('M678 UAX #14 glue: NBSP (GL) and WJ (U+2060/U+FEFF) forbid breaks on both sides', () => {
  assert.deepEqual(layout('a\u00a0中', { maxWidth: 12 }).lines.map((l) => l.text), ['a\u00a0中']);
  assert.deepEqual(layout('中\u00a0a', { maxWidth: 12 }).lines.map((l) => l.text), ['中\u00a0a']);
  assert.deepEqual(layout('ab\u2060中', { maxWidth: 12 }).lines.map((l) => l.text), ['ab\u2060中']);
  assert.deepEqual(layout('ab\ufeff中', { maxWidth: 12 }).lines.map((l) => l.text), ['ab\ufeff中']);
  // Ordinary space between words still breaks:
  assert.deepEqual(layout('ab cd', { maxWidth: 22 }).lines.map((l) => l.text), ['ab', 'cd']);
});

test('M678 halfwidth katakana breaks between syllables without splitting voiced pairs', () => {
  // ﾀﾞ (FF80 FF9E) ﾄﾞ (FF84 FF9E) ﾁﾞ (FF81 FF9E): two code points per kana, width 10 each.
  const text = '\uFF80\uFF9E\uFF84\uFF9E\uFF81\uFF9E';
  const r = layout(text, { maxWidth: 24, letterSpacing: 2 });
  assert.deepEqual(r.lines.map((l) => l.text), ['\uFF80\uFF9E', '\uFF84\uFF9E', '\uFF81\uFF9E']);
  assertInvariants(r, 'halfwidth katakana');
  assert.equal(isCjkCodePoint(0xFF80), false); // exported predicate unchanged
});

test('M678 kinsoku with cluster-internal marks: never end on （\u0301 or start continuation with \u0301', () => {
  const open = layout('（\u0301你', { maxWidth: 15, letterSpacing: 1 });
  assert.ok(!open.lines.some((l) => l.text.startsWith('\u0301')), 'continuation never starts with combining mark');
  assert.equal(open.lines[0].text, '（\u0301');
  assertInvariants(open, 'bracket mark');

  // Pull-back after collapsible space pulls the ENTIRE cluster (，+ combining acute), not just ，.
  const pulled = layout('ab ，\u0301cd', { maxWidth: 25 });
  assert.deepEqual(pulled.lines.map((l) => l.text), ['ab ，\u0301', 'cd']);
  assertInvariants(pulled, 'pullback mark');

  // Line-start kinsoku punctuation after space + mark never starts line 2 alone:
  const closeMark = layout('中 。\u0301文', { maxWidth: 20 });
  for (let i = 1; i < closeMark.lines.length; i += 1) {
    const cp0 = closeMark.lines[i].text.codePointAt(0);
    assert.ok(cp0 !== 0x3002 && cp0 !== 0x0301);
  }
  assertInvariants(closeMark, 'close mark');
});

test('M678 fontKerning:none/false and font.fontWeight/fontStyle aliases', () => {
  assert.deepEqual(layout('AV').lines[0].glyphs.map((g) => g.advancePx), [10, 8]); // kern -2 default on
  for (const opt of [{ fontKerning: 'none' }, { fontKerning: ' NONE ' }, { fontKerning: false }, { includeKerning: false }]) {
    assert.deepEqual(layout('AV', opt).lines[0].glyphs.map((g) => g.advancePx), [10, 10], JSON.stringify(opt));
  }
  assert.deepEqual(layout('AV', { fontKerning: 'auto' }).lines[0].glyphs.map((g) => g.advancePx), [10, 8]);

  const seen = [];
  const p = {
    getAdvance(face, cp) { seen.push(face); return cp === 65 ? 10 : 10; },
    getMetrics(face) { seen.push(face); return { ascent: 12, descent: 4 }; },
  };
  layoutText({ text: 'A', font: { fontFamily: 'MyFam', fontSize: 20, fontWeight: 'bold', fontStyle: 'OBLIQUE 14deg' }, metricsProvider: p });
  assert.ok(seen.length > 0);
  for (const face of seen) {
    assert.equal(face.family, 'MyFam');
    assert.equal(face.sizePx, 20);
    assert.equal(face.weight, 700);
    assert.equal(face.style, 'oblique');
  }
  const seen2 = [];
  layoutText({ text: 'A', font: { family: 'F', sizePx: 16, weight: 700, style: 'italic' }, metricsProvider: { getAdvance(f, cp) { seen2.push(f); return 10; }, getMetrics() { return { ascent: 12, descent: 4 }; } } });
  assert.equal(seen2[0].weight, 700);
  assert.equal(seen2[0].style, 'italic');
});

function mockShaperExports() {
  return {
    memory: { buffer: new ArrayBuffer(64 * 1024) },
    fs_input_capacity: () => 64 * 1024,
    fs_input_ensure_capacity: () => 256,
    fs_input_ptr: () => 256,
    fs_parse_face: () => 0,
    fs_units_per_em: () => 1000,
    fs_font_hash: () => 7,
    fs_ascender_px: () => 800,
    fs_descender_px: () => -200,
    fs_line_height_px: () => 1100,
    fs_advance_of: () => 12,
    fs_kern_of: () => 0,
    fs_output_ptr: () => 0,
    fs_fill_advances: () => 0,
    fs_check_shaping: () => 0,
  };
}

test('M678 AirFontShaper.getMetrics returns resolved face numeric weight & canonical style (synthesis-ready)', () => {
  const shaper = new AirFontShaper(mockShaperExports());
  shaper.openFace(new Uint8Array([1, 2, 3]), { family: 'Sans', weight: 400, style: 'normal' });
  // Request 'bold'/'ITALIC' when only 400 normal exists: resolved face is 400 normal, so weight must be numeric 400.
  const m = shaper.getMetrics({ family: 'sans', weight: 'bold', style: 'ITALIC', sizePx: 16 });
  assert.equal(m.weight, 400);
  assert.equal(m.style, 'normal');

  // With an italic 700 face registered, resolved weight/style are 700/'italic' (normalized, not '700' or 'ITALIC').
  shaper.openFace(new Uint8Array([4, 5, 6]), { family: 'Sans', weight: 700, style: 'italic' });
  const m2 = shaper.getMetrics({ family: '  SANS  ', weight: 700, style: ' ITALIC ', sizePx: 16 });
  assert.equal(m2.weight, 700);
  assert.equal(m2.style, 'italic');
  // Legacy metrics fields unchanged:
  assert.equal(m2.unitsPerEm, 1000);
  assert.equal(m2.ascent, 800);
  assert.equal(m2.sizePx, 16);
});

test('M678 long RI runs and long combining-mark runs stay linear (anti-quadratic O(n) guard)', () => {
  // Repeat the layout so each timed block is tens of ms: after the hot-path
  // plan cache a single 4k RI layout is ~1ms, which was below the wall-clock
  // scheduler noise (and below Windows' 15.6ms cpuUsage tick). The ratio
  // threshold (< 8x for 4x input) is unchanged.
  const measureBest = (fn, iters = 40, rounds = 3) => {
    let best = Infinity;
    for (let r = 0; r < rounds; r += 1) {
      const t0 = performance.now();
      for (let i = 0; i < iters; i += 1) fn();
      best = Math.min(best, (performance.now() - t0) / iters);
    }
    return best;
  };
  const riText4k = String.fromCodePoint(0x1f1e6).repeat(4000);
  const riText16k = String.fromCodePoint(0x1f1e6).repeat(16000);
  // Warmup JIT
  measureBest(() => layout(String.fromCodePoint(0x1f1e6).repeat(2000), { maxWidth: 1e9 }), 5, 2);

  const t4k = measureBest(() => layout(riText4k, { maxWidth: 1e9 }));
  const t16k = measureBest(() => layout(riText16k, { maxWidth: 1e9 }));
  // Legacy canBreakAtBoundary back-scanned k=i..0 over RI runs -> 4x input cost ~16x. Allow generous < 8x ratio.
  const ratio = t16k / Math.max(t4k, 0.5);
  assert.ok(ratio < 8, `RI run scaling ratio 16k/4k must be < 8, got ${ratio.toFixed(2)} (${t4k.toFixed(1)}ms -> ${t16k.toFixed(1)}ms)`);

  // Very long single grapheme cluster (base + 30k combining marks) must also finish quickly and wrap as one unit.
  const cluster = 'a' + '\u0301'.repeat(30000);
  const t0 = performance.now();
  const r = layout(cluster + '中', { letterSpacing: 1, maxWidth: 15 });
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 2000, `30k combining mark cluster took ${elapsed.toFixed(1)}ms`);
  assert.deepEqual(r.lines.map((l) => l.text), [cluster, '中']);
  assert.equal(r.lines[0].glyphs.at(-1).advancePx, 1); // 0 + cluster-tail ls applied once
  assert.equal(r.lines[0].width, 11);
});

test('M678 parity with Intl.Segmenter extended grapheme clusters on letterSpacing steps', () => {
  if (typeof Intl.Segmenter !== 'function') return;
  const seg = new Intl.Segmenter('en', { granularity: 'grapheme' });
  const samples = [
    'か\u3099\u309Aき',
    String.fromCodePoint(0xac00, 0x11a8) + 'x',
    String.fromCodePoint(0x1100, 0x1100, 0x1161, 0x11a8),
    String.fromCodePoint(0x0915, 0x094d, 0x0937, 0x0915),
    String.fromCodePoint(0x1f3f4, 0xe0067, 0xe0062, 0xe007f) + '🇺🇸🇨',
    'a\u200db\u{1F468}\u200d\u{1F469}',
    '\u0600\u0601abc\u0e31\u0e33',
    '\u093e\u093f\u05b8x',
  ];
  for (const text of samples) {
    const r = layout(text, { letterSpacing: 3 });
    const advances = r.lines[0].glyphs.map((g) => g.advancePx);
    // Non-spacing-only-cluster model: build expected steps by grouping Intl.Segmenter clusters.
    const expected = [];
    for (const { segment } of seg.segment(text)) {
      const cps = Array.from(segment);
      cps.forEach((ch, idx) => {
        const base = layout(ch).lines[0].glyphs[0].advancePx;
        expected.push(base + (idx === cps.length - 1 ? 3 : 0));
      });
    }
    assert.deepEqual(advances, expected, `steps match Intl.Segmenter for ${JSON.stringify(text)}`);
    assertInvariants(r, 'segmenter parity');
  }
});

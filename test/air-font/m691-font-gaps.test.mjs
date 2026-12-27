import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutText, isCjkCodePoint, isProhibitLineStart } from '../../src/air-font/text-layout.mjs';

// M691 remaining gaps from M678 report:
// - CJK line-break edges: UAX #14 NS (nonstarter) code points must never start a line
//   (small kana, sokuon, prolonged sound mark, iteration marks, halfwidth forms).
//   M678 left these as ordinary CJK break opportunities (probe: 中ァ中 at 15px broke 3 ways).
// - font-variant / font-feature-settings / font-variation-settings / font-synthesis:
//   true GSUB/fvar shaping and synthetic bold/italic rasterization need the Rust shaper
//   ABI + host rasterizer (M678 G8/G9, cross-module). Inside air-font the honest step is
//   forwarding the requested fields on the provider face instead of silently dropping them,
//   without fabricating advances (no fake metrics).
// - word-spacing: in-module behavior already correct per CSS Text 3 §7.1 (M678 G5);
//   these tests pin the edges so a regression goes red. Runtime/assembly wiring is out of scope.

function makeProvider(overrides = {}) {
  const faces = [];
  return {
    faces,
    getAdvance(face, cp) {
      faces.push(face);
      if (overrides.advance) return overrides.advance(face, cp);
      if (cp === 0x20 || cp === 0x00a0) return 4;
      if (cp === 0xff9e || cp === 0xff9f || cp === 0x3099 || cp === 0x200d || cp === 0x0301) return 0;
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

// Full NS set exercised: each must refuse to start a wrapped line.
const NS_CPS = [
  0x3005, 0x3035, // iteration / U+3035 CM attaches to preceding character
  0x3041, 0x3043, 0x3045, 0x3047, 0x3049, 0x3063, 0x3083, 0x3085, 0x3087, 0x308e, 0x3095, 0x3096, // hiragana small
  0x30a1, 0x30a3, 0x30a5, 0x30a7, 0x30a9, 0x30c3, 0x30e3, 0x30e5, 0x30e7, 0x30ee, 0x30f5, 0x30f6, // katakana small
  0x30fb, 0x30fc, 0x30fd, 0x30fe, // ・ ー ヽ ヾ
  0x31f0, 0x31ff, // small katakana extensions
  0xff64, 0xff65, 0xff67, 0xff70, // halfwidth ､･ｧｰ
];

test('M691 CJK nonstarters never start a wrapped line (UAX #14 NS)', () => {
  for (const cp of NS_CPS) {
    const ns = String.fromCodePoint(cp);
    const r = layout(`中${ns}中`, { maxWidth: 15 });
    // Legal outcomes: one overflowing line, or a break AFTER the NS (中ns | 中).
    // Illegal (pre-fix) outcome: 3 lines with the NS alone at a line start.
    for (let i = 1; i < r.lines.length; i += 1) {
      assert.notEqual(r.lines[i].text.codePointAt(0), cp,
        `U+${cp.toString(16)} must not start line ${i} (got ${JSON.stringify(r.lines.map((l) => l.text))})`);
    }
    assertInvariants(r, `NS U+${cp.toString(16)}`);
  }
});

test('M691 breaking AFTER a nonstarter stays legal (ゃ|き), ordinary CJK still breaks', () => {
  // ゃ + き at 12px: must split between them, proving only the before-side is forbidden.
  const r = layout('ゃき', { maxWidth: 12 });
  assert.deepEqual(r.lines.map((l) => l.text), ['ゃ', 'き']);
  const after = layout('ァ中', { maxWidth: 15 });
  assert.deepEqual(after.lines.map((l) => l.text), ['ァ', '中']);
  // Ordinary (non-NS) CJK pairs still break freely:
  const plain = layout('中中', { maxWidth: 15 });
  assert.deepEqual(plain.lines.map((l) => l.text), ['中', '中']);
  // Long NS run with following text: breaks only after the NS cluster, never before/inside it via NS guard.
  const run = layout('ツッ中', { maxWidth: 25 });
  assert.ok(!run.lines.slice(1).some((l) => l.text.startsWith('ッ')), 'no line starts with ッ');
  assertInvariants(run, 'NS run');
});

test('M691 nonstarter pull-back across collapsible space and ZWSP boundary', () => {
  // Space before NS: the wrap must not leave NS at the next line start.
  const spaced = layout('中 ァ中', { maxWidth: 22 });
  for (let i = 1; i < spaced.lines.length; i += 1) {
    assert.notEqual(spaced.lines[i].text.codePointAt(0), 0x30a1, 'line must not start with ァ');
  }
  assertInvariants(spaced, 'NS pull-back space');
  // ZWSP before NS: LB8 opportunity after ZWSP must still respect NS (no break before NS).
  const zwsp = layout('中\u200bァ中', { maxWidth: 15 });
  assert.ok(!zwsp.lines.some((l) => l.text.startsWith('ァ')), 'no line starts with ァ after ZWSP break');
  assertInvariants(zwsp, 'NS after ZWSP');
});

test('M691 exported predicates unchanged (isCjkCodePoint / isProhibitLineStart)', () => {
  assert.equal(isCjkCodePoint(0xFF80), false); // halfwidth katakana still outside exported predicate (M678 pin)
  assert.equal(isCjkCodePoint(0x30A1), true);
  assert.equal(isProhibitLineStart(0x30A1), false); // NS handling is internal, predicate semantics preserved
  assert.equal(isProhibitLineStart(0x3002), true); // 。 still line-start prohibited
});

test('M691 font-variant/feature/synthesis fields forwarded to provider face, no fake metrics', () => {
  const p = makeProvider();
  const r = layoutText({
    text: 'AV',
    font: {
      family: 'Sans', sizePx: 16, weight: 700, style: 'italic',
      fontVariant: 'tabular-nums small-caps',
      fontFeatureSettings: '"liga" 0, "tnum" 1',
      fontVariationSettings: '"wght" 650',
      fontSynthesis: 'weight style',
    },
    metricsProvider: p,
  });
  assert.ok(p.faces.length > 0);
  for (const face of p.faces) {
    assert.equal(face.fontVariant, 'tabular-nums small-caps');
    assert.equal(face.fontFeatureSettings, '"liga" 0, "tnum" 1');
    assert.equal(face.fontVariationSettings, '"wght" 650');
    assert.equal(face.fontSynthesis, 'weight style');
    assert.equal(face.weight, 700);
    assert.equal(face.style, 'italic');
  }
  // No fabricated shaping: advances come solely from the provider (10px per glyph here).
  assert.deepEqual(r.lines[0].glyphs.map((g) => g.advancePx), [10, 10]);
  assertInvariants(r, 'variant forward');
});

test('M691 absent variant fields keep legacy face shape (no new keys)', () => {
  const p = makeProvider();
  layoutText({ text: 'A', font: { family: 'Sans', sizePx: 16 }, metricsProvider: p });
  assert.ok(p.faces.length > 0);
  for (const face of p.faces) {
    assert.equal('fontVariant' in face, false);
    assert.equal('fontFeatureSettings' in face, false);
    assert.equal('fontVariationSettings' in face, false);
    assert.equal('fontSynthesis' in face, false);
    assert.deepEqual(Object.keys(face).sort(),
      ['family', 'fontFamily', 'fontSize', 'fontSizePx', 'sizePx', 'style', 'weight']);
  }
});

test('M691 wordSpacing edges pinned: separators only, NBSP unbreakable, negatives/em work', () => {
  // U+0020 gets wordSpacing in normal and pre modes:
  assert.deepEqual(layout('a b', { wordSpacing: 5 }).lines[0].glyphs.map((g) => g.advancePx), [10, 9, 10]);
  assert.deepEqual(layout('a b', { wordSpacing: 5, whiteSpace: 'pre' }).lines[0].glyphs.map((g) => g.advancePx), [10, 9, 10]);
  // NBSP keeps its wordSpacing and GL glue (never breaks around it even when over-wide):
  const nbsp = layout('a\u00a0b', { wordSpacing: 20, maxWidth: 19 });
  assert.deepEqual(nbsp.lines.map((l) => l.text), ['a\u00a0b']);
  assert.deepEqual(nbsp.lines[0].glyphs.map((g) => g.advancePx), [10, 24, 10]);
  // Trailing NBSP is not trimmed:
  assert.equal(layout('a\u00a0', { wordSpacing: 5 }).lines[0].glyphs.length, 2);
  // Fixed-width spaces and tabs excluded from wordSpacing (M779: default tab stop
  // expands the preserved tab to 22; tabSize: 0 restores the legacy [10,10,10]):
  assert.deepEqual(layout('a\u3000b', { wordSpacing: 5 }).lines[0].glyphs.map((g) => g.advancePx), [10, 10, 10]);
  assert.deepEqual(layout('a\tb', { whiteSpace: 'pre-wrap', wordSpacing: 5 }).lines[0].glyphs.map((g) => g.advancePx), [10, 22, 10]);
  assert.deepEqual(layout('a\tb', { whiteSpace: 'pre-wrap', wordSpacing: 5, tabSize: 0 }).lines[0].glyphs.map((g) => g.advancePx), [10, 10, 10]);
  // Negative and em/px string forms:
  assert.deepEqual(layout('a b', { wordSpacing: -3 }).lines[0].glyphs.map((g) => g.advancePx), [10, 1, 10]);
  assert.deepEqual(layout('a b', { wordSpacing: '0.5em' }).lines[0].glyphs.map((g) => g.advancePx), [10, 12, 10]);
  assertInvariants(nbsp, 'NBSP glue ws');
});

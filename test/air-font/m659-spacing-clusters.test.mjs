import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutText } from '../../src/air-font/text-layout.mjs';

// Fake provider: Latin 10px, combining marks / ZWJ 0px, RI 12px, space 4px,
// Hangul jamo 10px, emoji 10px. ascent=12, descent=4.
function makeProvider(overrides = {}) {
  return {
    getAdvance(face, cp) {
      if (overrides.advance && overrides.advance[cp] !== undefined) return overrides.advance[cp];
      if (cp === 32) return 4;
      if (cp === 0x0301 || cp === 0x200d) return 0;
      if (cp >= 0x1f1e6 && cp <= 0x1f1ff) return 12;
      return 10;
    },
    getKern(face, a, b) {
      return overrides.kern ? overrides.kern(a, b) : 0;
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
      pen += g.advancePx;
      total += 1;
    }
    assert.equal(line.width, pen, `${label}: line width = sum of advances`);
    assert.equal(line.text, line.glyphs.map((g) => g.char).join(''), `${label}: line text`);
  }
  assert.equal(r.glyphCount, total, `${label}: glyphCount`);
}

test('M659 letterSpacing is added once per grapheme cluster (combining mark)', () => {
  const r = layout('e\u0301x', { letterSpacing: 2 });
  assert.deepEqual(r.lines[0].glyphs.map((g) => g.advancePx), [10, 2, 12]);
  assert.deepEqual(r.lines[0].glyphs.map((g) => g.x), [0, 10, 12]);
  assert.equal(r.lines[0].width, 24);
  assertInvariants(r, 'combining ls=2');
});

test('M659 negative letterSpacing applies once per cluster', () => {
  const r = layout('e\u0301x', { letterSpacing: -2 });
  assert.deepEqual(r.lines[0].glyphs.map((g) => g.advancePx), [10, -2, 8]);
  assert.equal(r.lines[0].width, 16);
  assertInvariants(r, 'combining ls=-2');
});

test('M659 letterSpacing does not split ZWJ sequences, VS16, or emoji modifiers', () => {
  const zwj = layout('\u{1F468}\u200D\u{1F469}', { letterSpacing: 2 });
  assert.deepEqual(zwj.lines[0].glyphs.map((g) => g.advancePx), [10, 0, 12]);
  assertInvariants(zwj, 'ZWJ ls=2');

  const vs = layout('\u2764\uFE0F', { letterSpacing: 2 });
  assert.deepEqual(vs.lines[0].glyphs.map((g) => g.advancePx), [10, 12]);
  assertInvariants(vs, 'VS16 ls=2');

  const skin = layout('\u{1F44B}\u{1F3FD}', { letterSpacing: 2 });
  assert.deepEqual(skin.lines[0].glyphs.map((g) => g.advancePx), [10, 12]);
  assertInvariants(skin, 'emoji modifier ls=2');
});

test('M659 letterSpacing pairs regional indicators (RI x2 one step, x3 two steps)', () => {
  const pair = layout('\u{1F1E6}\u{1F1FA}', { letterSpacing: 2 });
  assert.deepEqual(pair.lines[0].glyphs.map((g) => g.advancePx), [12, 14]);
  assertInvariants(pair, 'RI pair');

  const triple = layout('\u{1F1E6}\u{1F1FA}\u{1F1E8}', { letterSpacing: 2 });
  assert.deepEqual(triple.lines[0].glyphs.map((g) => g.advancePx), [12, 14, 14]);
  assertInvariants(triple, 'RI triple');
});

test('M659 letterSpacing does not split Hangul jamo syllables', () => {
  const r = layout('\u1100\u1161\u11A8x', { letterSpacing: 2 });
  assert.deepEqual(r.lines[0].glyphs.map((g) => g.advancePx), [10, 10, 12, 12]);
  assertInvariants(r, 'hangul jamo');
});

test('M659 cluster spacing totals survive wrapping (no split, no double count)', () => {
  const unwrapped = layout('e\u0301e\u0301', { letterSpacing: 2 });
  assert.equal(unwrapped.lines[0].width, 24);
  // No intra-word break opportunity for Latin ligature-like sequences: the
  // over-wide run stays on one line (m644 behavior), cluster steps intact.
  const tight = layout('e\u0301e\u0301', { letterSpacing: 2, maxWidth: 15 });
  assert.deepEqual(tight.lines.map((l) => l.text), ['e\u0301e\u0301']);
  assert.equal(tight.lines[0].width, 24);
  assertInvariants(tight, 'combining tight');
  // With a break opportunity (CJK neighbor) the wrap splits between clusters
  // and each cluster keeps exactly one letter-spacing step.
  const wrapped = layout('e\u0301\u4F60', { letterSpacing: 2, maxWidth: 15 });
  assert.deepEqual(wrapped.lines.map((l) => l.text), ['e\u0301', '\u4F60']);
  assert.deepEqual(wrapped.lines.map((l) => l.width), [12, 12]);
  assertInvariants(wrapped, 'combining wrap');
});

test('M659 wordSpacing still applies to the space item only, letterSpacing once per cluster', () => {
  const r = layout('e\u0301 e\u0301', { letterSpacing: 2, wordSpacing: 5 });
  // e:10, mark:0+2, space:4+2+5=11, e:10, mark:0+2
  assert.deepEqual(r.lines[0].glyphs.map((g) => g.advancePx), [10, 2, 11, 10, 2]);
  assert.equal(r.lines[0].width, 35);
  assertInvariants(r, 'ls+ws clusters');
});

test('M659 zero / omitted letterSpacing keeps legacy advances exact', () => {
  for (const opts of [{}, { letterSpacing: 0 }, { letterSpacing: 'normal' }]) {
    const r = layout('e\u0301x', opts);
    assert.deepEqual(r.lines[0].glyphs.map((g) => g.advancePx), [10, 0, 10]);
    assert.equal(r.lines[0].width, 20);
    assertInvariants(r, `legacy ${JSON.stringify(opts)}`);
  }
});

test('M659 plain Latin/CJK letterSpacing unchanged (one step per char)', () => {
  const latin = layout('ab', { letterSpacing: 2 });
  assert.deepEqual(latin.lines[0].glyphs.map((g) => g.advancePx), [12, 12]);
  const cjk = layout('\u4F60\u597D', { letterSpacing: 2 });
  assert.deepEqual(cjk.lines[0].glyphs.map((g) => g.advancePx), [12, 12]);
  assertInvariants(latin, 'latin ls');
  assertInvariants(cjk, 'cjk ls');
});

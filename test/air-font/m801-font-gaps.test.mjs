import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutText } from '../../src/air-font/text-layout.mjs';

// M801 air-font follow-ups after M779 (LB17 B2 SP* x B2) / M748 (BA/HY/SY, justify):
// - UAX #14 BK/NL separators VT U+000B, FF U+000C, NEL U+0085: in pre/pre-wrap they
//   are hard breaks (like U+2028/U+2029); in normal/nowrap/pre-line they are
//   collapsible whitespace that folds to a single space (and takes wordSpacing),
//   never a break. Previously they were measured as ordinary 10px glyphs.
// - U+1806 MONGOLIAN TODO SOFT HYPHEN is BB (break before), not BA: the glyph may
//   open a new line but must never close one. It used to sit in the break-after
//   table and wrongly allowed a break after it.

function makeProvider(overrides = {}) {
  return {
    getAdvance(face, cp) {
      if (overrides.advance) return overrides.advance(face, cp);
      if (cp === 0x20) return 4;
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
    let extraTotal = 0;
    for (let gi = 0; gi < line.glyphs.length; gi += 1) {
      const g = line.glyphs[gi];
      if (gi === 0) assert.equal(g.x, line.x, `${label}: first glyph at line x`);
      else {
        const prev = line.glyphs[gi - 1];
        assert.equal(g.x, prev.x + prev.advancePx + (prev.justifyExtra || 0), `${label}: glyph x follows pen`);
      }
      assert.equal(g.char, String.fromCodePoint(g.codePoint), `${label}: char matches cp`);
      pen += g.advancePx;
      if (g.justifyExtra) extraTotal += g.justifyExtra;
      total += 1;
    }
    assert.ok(Math.abs(line.width - pen - extraTotal) < 1e-6, `${label}: line width = advances + justifyExtra`);
    assert.equal(line.text, line.glyphs.map((g) => g.char).join(''), `${label}: line.text === glyph chars`);
  }
  assert.equal(r.glyphCount, total, `${label}: glyphCount`);
}

const BK_NL = [
  ['VT', '\u000b'],
  ['FF', '\u000c'],
  ['NEL', '\u0085'],
];

test('M801: BK/NL separators are hard breaks in pre (row structure like U+2028)', () => {
  for (const [name, ch] of BK_NL) {
    const r = layout(`aaaa${ch}bbbb`, { whiteSpace: 'pre' });
    assert.deepEqual(r.lines.map((l) => l.text), ['aaaa', 'bbbb'], `${name} pre splits rows`);
    assert.deepEqual(r.lines.map((l) => l.width), [40, 40], `${name} pre widths`);
    assert.ok(r.lines.every((l) => l.glyphs.every((g) => g.codePoint !== ch.charCodeAt(0))), `${name} separator owns no glyph`);
    assertInvariants(r, `${name} pre hard break`);
  }
  // U+2028 parity pin (existing behaviour, unchanged)
  const ls = layout('aaaa\u2028bbbb', { whiteSpace: 'pre' });
  assert.deepEqual(ls.lines.map((l) => l.text), ['aaaa', 'bbbb']);
  assertInvariants(ls, 'LS pre parity');
});

test('M801: BK/NL trailing and leading separators produce trailing/leading empty lines in pre', () => {
  for (const [name, ch] of BK_NL) {
    const leading = layout(`${ch}ab`, { whiteSpace: 'pre' });
    assert.deepEqual(leading.lines.map((l) => l.text), ['', 'ab'], `${name} leading pre`);
    assertInvariants(leading, `${name} leading pre`);
    const trailing = layout(`ab${ch}`, { whiteSpace: 'pre' });
    assert.deepEqual(trailing.lines.map((l) => l.text), ['ab', ''], `${name} trailing pre`);
    assertInvariants(trailing, `${name} trailing pre`);
    const double = layout(`a${ch}${ch}b`, { whiteSpace: 'pre' });
    assert.deepEqual(double.lines.map((l) => l.text), ['a', '', 'b'], `${name} double pre`);
    assertInvariants(double, `${name} double pre`);
  }
  // Mixed kinds: VT followed by LS underlines two consecutive forced breaks (empty middle row).
  const mixed = layout('aa\u000b\u2028bb', { whiteSpace: 'pre' });
  assert.deepEqual(mixed.lines.map((l) => l.text), ['aa', '', 'bb']);
  assertInvariants(mixed, 'VT+LS pre');
});

test('M801: BK/NL are collapsible whitespace in normal/nowrap/pre-line (fold to one space)', () => {
  for (const [name, ch] of BK_NL) {
    for (const ws of ['normal', 'nowrap', 'pre-line']) {
      const r = layout(`aaaa${ch}bbbb`, { whiteSpace: ws });
      assert.deepEqual(r.lines.map((l) => l.text), ['aaaa bbbb'], `${name} ${ws} folds`);
      assert.equal(r.lines[0].width, 84, `${name} ${ws} width counts one folded space (4px)`);
      assert.ok(r.lines[0].glyphs.some((g) => g.codePoint === 0x20), `${name} ${ws} emits a space glyph`);
      assert.ok(r.lines[0].glyphs.every((g) => g.codePoint !== ch.charCodeAt(0)), `${name} ${ws} emits no separator glyph`);
      assertInvariants(r, `${name} ${ws} fold`);
    }
  }
  // No stale raw separator survives the fold even in a run of them / mixed with spaces.
  const mixed = layout('a\u000b b', {});
  assert.deepEqual(mixed.lines.map((l) => l.text), ['a b']);
  assert.equal(mixed.lines[0].width, 24);
  assertInvariants(mixed, 'VT+space normal fold');
  const wsOnly = layout('\u000b', {});
  assert.deepEqual(wsOnly.lines.map((l) => l.text), ['']);
  assertInvariants(wsOnly, 'VT only normal');
});

test('M801: folded BK/NL take wordSpacing like a real space; pre hard breaks never do', () => {
  for (const [name, ch] of BK_NL) {
    const folded = layout(`a${ch}b`, { wordSpacing: 5 });
    assert.deepEqual(folded.lines.map((l) => l.text), ['a b'], `${name} normal wordSpacing text`);
    assert.deepEqual(folded.lines[0].glyphs.map((g) => g.advancePx), [10, 9, 10], `${name} normal wordSpacing advances`);
    assertInvariants(folded, `${name} normal wordSpacing`);
    const preLine = layout(`a${ch}b`, { whiteSpace: 'pre-line', wordSpacing: 5 });
    assert.deepEqual(preLine.lines[0].glyphs.map((g) => g.advancePx), [10, 9, 10], `${name} pre-line wordSpacing advances`);
    assertInvariants(preLine, `${name} pre-line wordSpacing`);
    const pre = layout(`a${ch}b`, { whiteSpace: 'pre', wordSpacing: 5 });
    assert.deepEqual(pre.lines.map((l) => l.text), ['a', 'b'], `${name} pre wordSpacing rows`);
    assert.deepEqual(pre.lines.map((l) => l.width), [10, 10], `${name} pre wordSpacing widths untouched`);
    assertInvariants(pre, `${name} pre wordSpacing`);
  }
});

test('M801: BK/NL folded in pre-line still soft-wraps on maxWidth', () => {
  // Folded text is 'aaa bbb ccc' in pre-line ('aaa bbb' = 30+4+30 = 64 <= 65,
  // appending ' ccc' = 98 > 65): the folded VT space is a normal soft-break point.
  const r = layout('aaa\u000bbbb ccc', { whiteSpace: 'pre-line', maxWidth: 65 });
  assert.deepEqual(r.lines.map((l) => l.text), ['aaa bbb', 'ccc']);
  assert.deepEqual(r.lines.map((l) => l.width), [64, 30]);
  assertInvariants(r, 'VT pre-line wrap');
});

test('M801: U+1806 TODO soft hyphen is BB — break before, never after', () => {
  const TODO = '\u1806';
  // After-fit previously won the break ('aaa-\u1806'...'aaaa\u1806' / 'bbbb'); BB forbids it.
  const after = layout(`aaaa${TODO}bbbb`, { maxWidth: 55 });
  assert.deepEqual(after.lines.map((l) => l.text), ['aaaa', `${TODO}bbbb`]);
  assertInvariants(after, 'bb after forbidden');
  const before = layout(`aaaa${TODO}bbbb`, { maxWidth: 45 });
  assert.deepEqual(before.lines.map((l) => l.text), ['aaaa', `${TODO}bbbb`]);
  assertInvariants(before, 'bb before');
  const narrow = layout(`aaaa${TODO}bbbb`, { maxWidth: 25 });
  assert.deepEqual(narrow.lines.map((l) => l.text), ['aaaa', `${TODO}bbbb`]);
  assertInvariants(narrow, 'bb narrow');
  // Two TODO marks @55/@65: the fitting before-second-mark opportunity wins
  // ('aaaa\u1806' / '\u1806bbbb') — a BB mark still closes the line when another
  // BB mark immediately follows (UAX #14 LB21 × before BB does not apply to
  // BB-before-BB; each mark may open the next line, so greed takes the latest).
  // The forbidden boundary is only the after-last-mark one: no line may end
  // with the final '\u1806bbbb' run broken right after its mark.
  for (const w of [55, 65]) {
    const two = layout(`aaaa${TODO}${TODO}bbbb`, { maxWidth: w });
    assert.deepEqual(two.lines.map((l) => l.text), [`aaaa${TODO}`, `${TODO}bbbb`], `bb two marks @${w}`);
    assertInvariants(two, `bb two marks @${w}`);
  }
  // @45 on line 1 only the before-first-mark opportunity fits (40 <= 45);
  // on line 2 the before-second-mark opportunity (10) then fits, so the first
  // mark stands alone and the second opens the last (overflow-tolerant) line.
  const twoNarrow = layout(`aaaa${TODO}${TODO}bbbb`, { maxWidth: 45 });
  assert.deepEqual(twoNarrow.lines.map((l) => l.text), ['aaaa', TODO, `${TODO}bbbb`]);
  assertInvariants(twoNarrow, 'bb two marks narrow');
});

test('M801: BB U+1806 with a following space still allows the ordinary space break', () => {
  const r = layout('aaaa\u1806 bbbb', { whiteSpace: 'pre-wrap', maxWidth: 55 });
  assert.deepEqual(r.lines.map((l) => l.text), ['aaaa\u1806 ', 'bbbb']);
  assertInvariants(r, 'bb space after');
});

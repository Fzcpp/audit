import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutText } from '../../src/air-font/text-layout.mjs';

// M748 remaining air-font typography/metrics gaps after M704:
// - UAX #14 BA/HY/SY break opportunities: long Latin tokens with '-'/'/' pipes and
//   dashes never wrapped (whole token overflowed); soft hyphen U+00AD was measured
//   like a visible glyph and offered no break at all.
// - text-align: justify was accepted by the enum but rendered exactly like left.
// Round-2 (rev-m748-r1 P2-1/P2-2): justify must skip paragraph-final lines ended by
// a hard break, and NBSP (GL) must never absorb justification space.
// - Trailing letter-spacing at paragraph/line ends is already correct in this
//   module (uniform per-cluster step incl. line ends, matching the repo L1
//   advance-cache convention); pinned here so the decision cannot regress silently.

function makeProvider(overrides = {}) {
  return {
    getAdvance(face, cp) {
      if (overrides.advance) return overrides.advance(face, cp);
      if (cp === 0x20) return 4;
      if (cp === 0x9 || cp === 0x2d) return overrides.hyphenAdvance !== undefined ? overrides.hyphenAdvance : 10;
      if (cp === 0x00ad || cp === 0x200b || cp === 0x2011) return 10;
      return 10;
    },
    getKern() { return 0; },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
  };
}

function layout(text, options = {}, provider = makeProvider()) {
  return layoutText({ text, font: { sizePx: 16 }, metricsProvider: provider, ...options });
}

function assertInvariants(r, label, { allowSoftHyphenSwap = false } = {}) {
  let total = 0;
  for (const line of r.lines) {
    let pen = 0;
    for (let gi = 0; gi < line.glyphs.length; gi += 1) {
      const g = line.glyphs[gi];
      if (gi === 0) assert.equal(g.x, line.x, `${label}: first glyph at line x`);
      else {
        const prev = line.glyphs[gi - 1];
        assert.equal(g.x, prev.x + prev.advancePx + (prev.justifyExtra || 0), `${label}: glyph x follows pen`);
      }
      if (allowSoftHyphenSwap && g.codePoint === 0x2d) {
        assert.equal(g.char, '-', `${label}: swapped soft hyphen char`);
      } else {
        assert.equal(g.char, String.fromCodePoint(g.codePoint), `${label}: char matches cp`);
      }
      pen += g.advancePx;
      total += 1;
    }
    assert.ok(Math.abs(line.width - pen - (line.justifyExtra ? (line.glyphs.filter((g) => g.justifyExtra).length * line.justifyExtra) : 0)) < 1e-6,
      `${label}: line width accounts for advances/justify`);
    assert.equal(line.text, line.glyphs.map((g) => g.char).join(''), `${label}: line.text === glyph chars`);
  }
  assert.equal(r.glyphCount, total, `${label}: glyphCount`);
}

test('M748: BA/HY/SY wrap long tokens after hyphen-minus, slash, pipe and unicode dash', () => {
  const cases = [
    ['aaaa-bbbb', ['aaaa-', 'bbbb']],
    ['aaaa/bbbb', ['aaaa/', 'bbbb']],
    ['aaaa|bbbb', ['aaaa|', 'bbbb']],
    ['aaaa\u2010bbbb', ['aaaa\u2010', 'bbbb']],
    ['aaaa\u2013bbbb', ['aaaa\u2013', 'bbbb']],
    ['well-knownfact', ['well-', 'knownfact']],
  ];
  for (const [text, expected] of cases) {
    const r = layout(text, { maxWidth: 45 });
    assert.deepEqual(r.lines.map((l) => l.text), expected, `${JSON.stringify(text)} wraps after the dash`);
    assertInvariants(r, `BA ${JSON.stringify(text)}`);
  }
});

test('M748: hyphen before a digit is a minus sign, slash runs stay whole (URL/date tokens)', () => {
  // HY x NU: -12345 must not offer a break after '-'
  const neg = layout('-12345678', { maxWidth: 45 });
  assert.deepEqual(neg.lines.map((l) => l.text), ['-12345678']);
  assertInvariants(neg, 'minus digit');
  // date-like token: no break after hyphen before digits, whole token overflows as before
  const date = layout('2024-01-15x', { maxWidth: 45 });
  assert.equal(date.lines.length, 1);
  assertInvariants(date, 'date token');
  // URL protocol: https://a.com stays one line (M569 contract, still green in full suite)
  const url = layout('https://a.com', { maxWidth: 50 });
  assert.deepEqual(url.lines.map((l) => l.text), ['https://a.com']);
  assertInvariants(url, 'url');
  // non-breaking hyphen U+2011 is GL: never a break opportunity either side
  const nbh = layout('aaaa\u2011bbbb', { maxWidth: 45 });
  assert.equal(nbh.lines.length, 1);
  assertInvariants(nbh, 'non-breaking hyphen');
});

test('M748: soft hyphen is zero-width and hidden mid-line, visible hyphen only at soft-wrap end', () => {
  const mid = layout('ab\u00adcd');
  assert.deepEqual(mid.lines.map((l) => l.text), ['ab\u00adcd']);
  const shy = mid.lines[0].glyphs.find((g) => g.codePoint === 0x00ad);
  assert.ok(shy, 'soft hyphen glyph present mid-line');
  assert.equal(shy.advancePx, 0);
  assert.equal(shy.hidden, true);
  assert.equal(mid.lines[0].width, 40);
  assertInvariants(mid, 'shy mid');

  const wrapped = layout('abcd\u00adefgh', { maxWidth: 50 });
  assert.deepEqual(wrapped.lines.map((l) => l.text), ['abcd-', 'efgh']);
  const last = wrapped.lines[0].glyphs[wrapped.lines[0].glyphs.length - 1];
  assert.equal(last.codePoint, 0x2d);
  assert.equal(last.char, '-');
  assert.equal(last.advancePx, 10, 'visible hyphen takes the U+002D provider advance');
  assert.equal(wrapped.lines[0].width, 50);
  assertInvariants(wrapped, 'shy wrap', { allowSoftHyphenSwap: true });

  // Paragraph end: soft hyphen never becomes visible.
  const end = layout('abcd\u00ad', { maxWidth: 100 });
  assert.deepEqual(end.lines.map((l) => l.text), ['abcd\u00ad']);
  assertInvariants(end, 'shy paragraph end');
});

test('M748: soft-hyphen wrap width uses the hyphen advance in break decisions', () => {
  // 'ab' + shy + 'cd' at maxWidth 35: without the visible hyphen the head 'ab'+shy (20)
  // fits, but emitting '-' (10) makes the emitted head 30, still <= 35, so the break
  // is offered only because the shy break exists.
  const r = layout('ab\u00adcd', { maxWidth: 35 });
  assert.deepEqual(r.lines.map((l) => l.text), ['ab-', 'cd']);
  assertInvariants(r, 'shy fit', { allowSoftHyphenSwap: true });
  // Custom hyphen advance 30px: head would be 50 > 35, so no shy break is taken;
  // the whole word overflows instead of emitting an over-wide hyphen line.
  const wide = layout('ab\u00adcd', { maxWidth: 35 }, makeProvider({ hyphenAdvance: 30 }));
  assert.deepEqual(wide.lines.map((l) => l.text), ['ab\u00adcd']);
  assertInvariants(wide, 'shy wide hyphen');
});

test('M748: justify stretches inter-word spaces on non-final lines only', () => {
  const r = layout('aa bb cc dd ee', { maxWidth: 60, textAlign: 'justify' });
  assert.deepEqual(r.lines.map((l) => l.text), ['aa bb', 'cc dd', 'ee']);
  // non-final lines stretched to the full align width (60), final line untouched (20)
  assert.deepEqual(r.lines.map((l) => l.width), [60, 60, 20]);
  for (const line of r.lines.slice(0, 2)) {
    const space = line.glyphs.find((g) => g.codePoint === 0x20);
    assert.ok(space.justifyExtra > 0, 'space carries justifyExtra');
    assert.ok(Math.abs(line.justifyExtra - 16) < 1e-9, 'extra per space = (60-44)/1');
  }
  assert.equal(r.lines[2].justifyExtra, undefined);
  // glyph x positions reflect the stretch: second word starts after stretched space
  assert.equal(r.lines[0].glyphs[3].x, 20 + 4 + 16);
  assertInvariants(r, 'justify');
});

test('M748: justify leaves single-line/paragraph-end and space-less lines unchanged', () => {
  const single = layout('aa bb', { maxWidth: 60, textAlign: 'justify' });
  assert.equal(single.lines.length, 1);
  assert.equal(single.lines[0].width, 44);
  assert.equal(single.lines[0].justifyExtra, undefined);
  assertInvariants(single, 'justify single');

  const nospace = layout('aaaaaaaaaa bbbbbbbbbb', { maxWidth: 50, textAlign: 'justify' });
  assert.equal(nospace.lines[0].justifyExtra, undefined);
  assert.equal(nospace.lines[0].width, 100);
  assertInvariants(nospace, 'justify nospace');

  // justify through the enum value 3 must behave identically (STYLE contract mapping)
  const enumed = layout('aa bb cc dd ee', { maxWidth: 60, textAlign: 3 });
  assert.deepEqual(enumed.lines.map((l) => l.width), [60, 60, 20]);
  assertInvariants(enumed, 'justify enum');
});

test('M748 round-2: justify does not stretch the paragraph-final line before a hard break', () => {
  // CSS Text 3 §7.3: the last line of a paragraph (here: ended by a hard break) is
  // left-aligned even though more lines follow in the next paragraph.
  const r = layout('aa bb\ncc dd ee', { maxWidth: 60, whiteSpace: 'pre-line', textAlign: 'justify' });
  assert.deepEqual(r.lines.map((l) => l.text), ['aa bb', 'cc dd', 'ee']);
  assert.deepEqual(r.lines.map((l) => l.width), [44, 60, 20]);
  assert.equal(r.lines[0].justifyExtra, undefined);
  assert.ok(Math.abs(r.lines[1].justifyExtra - 16) < 1e-9, 'second paragraph first line still stretches');
  assert.ok(r.lines[0].glyphs.every((g) => g.justifyExtra === undefined));
  assertInvariants(r, 'justify hard-break paragraph end');

  // No maxWidth at all: alignWidth falls back to contentWidth (60 from 'cccccc');
  // the hard-break-terminated short first line must keep its natural width (24).
  const nowrap = layout('a b\ncccccc', { whiteSpace: 'pre', textAlign: 'justify' });
  assert.deepEqual(nowrap.lines.map((l) => l.text), ['a b', 'cccccc']);
  assert.deepEqual(nowrap.lines.map((l) => l.width), [24, 60]);
  assert.ok(nowrap.lines.every((l) => l.justifyExtra === undefined));
  assertInvariants(nowrap, 'justify hard-break no-width');
});

test('M748 round-2: justify never expands NBSP (GL) — only real spaces absorb the stretch', () => {
  // 'aa<NBSP>bb cc' at maxWidth 60: line 1 is 'aa\u00a0bb' (raw 50) whose only
  // separator is NBSP; with no expandable space the line keeps its natural width.
  const only = layout('aa\u00a0bb cc', { maxWidth: 60, textAlign: 'justify' });
  assert.deepEqual(only.lines.map((l) => l.text), ['aa\u00a0bb', 'cc']);
  assert.deepEqual(only.lines.map((l) => l.width), [50, 20]);
  assert.equal(only.lines[0].justifyExtra, undefined);
  const nbsp = only.lines[0].glyphs.find((g) => g.codePoint === 0x00a0);
  assert.equal(nbsp.justifyExtra, undefined);
  assertInvariants(only, 'justify nbsp only');

  // Mixed line: the real space absorbs the whole stretch, NBSP gets nothing.
  const mixed = layout('aa\u00a0bb cc dd', { maxWidth: 80, textAlign: 'justify' });
  assert.deepEqual(mixed.lines.map((l) => l.text), ['aa\u00a0bb cc', 'dd']);
  assert.deepEqual(mixed.lines.map((l) => l.width), [80, 20]);
  assert.ok(Math.abs(mixed.lines[0].justifyExtra - 6) < 1e-9, 'extra = (80-74)/1 real space');
  assert.equal(mixed.lines[0].glyphs.find((g) => g.codePoint === 0x00a0).justifyExtra, undefined);
  assert.ok(Math.abs(mixed.lines[0].glyphs.find((g) => g.codePoint === 0x20).justifyExtra - 6) < 1e-9);
  assertInvariants(mixed, 'justify nbsp mixed');
});

test('M748: letter-spacing trailing behaviour stays uniform (pinned repo convention)', () => {
  const plain = layout('ab', { letterSpacing: 5 });
  assert.deepEqual(plain.lines[0].glyphs.map((g) => g.advancePx), [15, 15]);
  assert.equal(plain.lines[0].width, 30);
  assertInvariants(plain, 'ls plain');

  const trimmed = layout('ab ', { letterSpacing: 5, maxWidth: 100 });
  assert.deepEqual(trimmed.lines.map((l) => l.text), ['ab']);
  assert.equal(trimmed.lines[0].width, 30, 'trailing collapsed space trimmed, last cluster keeps its step');
  assertInvariants(trimmed, 'ls trailing space');

  const hard = layout('ab\ncd', { letterSpacing: 5, whiteSpace: 'pre-line' });
  assert.deepEqual(hard.lines.map((l) => l.width), [30, 30]);
  assertInvariants(hard, 'ls hard break');

  const soft = layout('ab cd', { letterSpacing: 5, maxWidth: 25 });
  assert.deepEqual(soft.lines.map((l) => l.text), ['ab', 'cd']);
  assert.deepEqual(soft.lines.map((l) => l.width), [30, 30]);
  assertInvariants(soft, 'ls soft wrap');
});

test('M748: soft hyphen does not consume letter-spacing mid-line (Cf ignored)', () => {
  const r = layout('ab\u00adcd', { letterSpacing: 2 });
  const shy = r.lines[0].glyphs.find((g) => g.codePoint === 0x00ad);
  assert.equal(shy.advancePx, 0);
  assert.deepEqual(
    r.lines[0].glyphs.filter((g) => g.codePoint !== 0x00ad).map((g) => g.advancePx),
    [12, 12, 12, 12],
  );
  assertInvariants(r, 'shy letter-spacing');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutText } from '../../src/air-font/text-layout.mjs';

// M779 air-font follow-ups after M748 justify fixes:
// - UAX #14 LB17 B2 (EM DASH U+2014, TWO/THREE-EM DASH U+2E3A-3B): break opportunity on
//   BOTH sides of the dash; previously 'aaaa—bbbb' overflowed as one 90px token.
// - CSS Text 3 tab-size: preserved tabs in pre/pre-wrap expand to the next tab stop
//   (default 8 spaces wide) instead of taking the provider's raw tab advance;
//   explicit tabSize: 0 restores the legacy provider-advance behaviour.
// - justify: preserved trailing spaces at a pre-wrap line end are not expansion
//   points (only interior spaces absorb the stretch; trailing-only lines stay natural).

function makeProvider(overrides = {}) {
  return {
    getAdvance(face, cp) {
      if (overrides.advance) return overrides.advance(face, cp);
      if (cp === 0x20) return 4;
      if (cp === 0x09) return overrides.tabAdvance !== undefined ? overrides.tabAdvance : 999;
      if (cp === 0x2d) return 10;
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
    if (line.justifyExtra !== undefined) {
      const n = line.glyphs.filter((g) => g.justifyExtra !== undefined).length;
      assert.ok(Math.abs(extraTotal - n * line.justifyExtra) < 1e-6, `${label}: justifyExtra accounting`);
    }
    assert.equal(line.text, line.glyphs.map((g) => g.char).join(''), `${label}: line.text === glyph chars`);
  }
  assert.equal(r.glyphCount, total, `${label}: glyphCount`);
}

test('M779: B2 em-dash offers a break opportunity on both sides (LB17)', () => {
  // after the dash fits (50 <= 55): greedy last fitting opportunity wins
  const after = layout('aaaa\u2014bbbb', { maxWidth: 55 });
  assert.deepEqual(after.lines.map((l) => l.text), ['aaaa\u2014', 'bbbb']);
  assertInvariants(after, 'em after');
  // only the before-dash opportunity fits (40 <= 45 < 50)
  const before = layout('aaaa\u2014bb', { maxWidth: 45 });
  assert.deepEqual(before.lines.map((l) => l.text), ['aaaa', '\u2014bb']);
  assertInvariants(before, 'em before');
  // neither side fits on the first line in one step: dash lands alone on line 2
  const both = layout('aaaa\u2014bbbb', { maxWidth: 45 });
  assert.deepEqual(both.lines.map((l) => l.text), ['aaaa', '\u2014', 'bbbb']);
  assertInvariants(both, 'em both sides');
  // TWO-EM DASH is also B2 (it was already break-after as BA; now break-before too)
  const twoEm = layout('aaaa\u2e3abbbb', { maxWidth: 55 });
  assert.deepEqual(twoEm.lines.map((l) => l.text), ['aaaa\u2e3a', 'bbbb']);
  assertInvariants(twoEm, 'two-em after');
  const twoEmBefore = layout('aaaa\u2e3abb', { maxWidth: 45 });
  assert.deepEqual(twoEmBefore.lines.map((l) => l.text), ['aaaa', '\u2e3abb']);
  assertInvariants(twoEmBefore, 'two-em before');
});

test('M779: preserved tabs expand to the next tab stop by default (CSS tab-size)', () => {
  // provider tab advance is 999 on purpose: stops mode must ignore it.
  // space = 4px -> default stop = 8 * 4 = 32px. 'a'(10) -> next stop 32: tab step 22.
  const r = layout('a\tb', { whiteSpace: 'pre' });
  assert.deepEqual(r.lines[0].glyphs.map((g) => g.advancePx), [10, 22, 10]);
  assert.deepEqual(r.lines[0].glyphs.map((g) => g.x), [0, 10, 32]);
  assert.equal(r.lines[0].width, 42);
  assert.equal(r.tabSize, 32, 'resolved default tab stop is echoed');
  assertInvariants(r, 'tab default stop');

  // provider tab advance 0 must not leak either: same expanded result.
  const zero = layout('a\tb', { whiteSpace: 'pre' }, makeProvider({ tabAdvance: 0 }));
  assert.deepEqual(zero.lines[0].glyphs.map((g) => g.advancePx), [10, 22, 10]);
  assertInvariants(zero, 'tab stop ignores provider 0');

  // explicit px stop: 16 -> 'a'(10) -> 16: tab step 6.
  const explicit = layout('a\tb', { whiteSpace: 'pre', tabSize: 16 });
  assert.deepEqual(explicit.lines[0].glyphs.map((g) => g.advancePx), [10, 6, 10]);
  assert.equal(explicit.tabSize, 16);
  assertInvariants(explicit, 'tab explicit 16');

  // unit forms go through the same px parser: 2em of 16px = 32; 50% of 16px = 8.
  const em = layout('a\tb', { whiteSpace: 'pre', tabSize: '2em' });
  assert.equal(em.tabSize, 32);
  assert.deepEqual(em.lines[0].glyphs.map((g) => g.advancePx), [10, 22, 10]);
  const pct = layout('a\tb', { whiteSpace: 'pre', tabSize: '50%' });
  assert.equal(pct.tabSize, 8);
  assert.deepEqual(pct.lines[0].glyphs.map((g) => g.advancePx), [10, 6, 10]); // pen 10 -> next stop 16
  assertInvariants(pct, 'tab percent');

  // font.tabSize fallback when opts.tabSize is absent.
  const viaFont = layoutText({
    text: 'a\tb', font: { sizePx: 16, tabSize: 16 }, whiteSpace: 'pre', metricsProvider: makeProvider(),
  });
  assert.equal(viaFont.tabSize, 16);
  assert.deepEqual(viaFont.lines[0].glyphs.map((g) => g.advancePx), [10, 6, 10]);
  assertInvariants(viaFont, 'tab via font');
});

test('M779: tab-stop edge positions (line start, exact stop, double tab)', () => {
  // line-start tab advances a full stop.
  const head = layout('\tb', { whiteSpace: 'pre' });
  assert.deepEqual(head.lines[0].glyphs.map((g) => g.advancePx), [32, 10]);
  assertInvariants(head, 'tab at line start');

  // pen exactly on a stop advances a full stop further (40px tabSize, 'aaaa' = 40).
  const exact = layout('aaaa\tb', { whiteSpace: 'pre', tabSize: 40 });
  assert.deepEqual(exact.lines[0].glyphs.map((g) => g.advancePx), [10, 10, 10, 10, 40, 10]);
  assertInvariants(exact, 'tab exact stop');

  // double tab: 10 -> 32 (22), then 32 -> 64 (32).
  const dbl = layout('a\t\tb', { whiteSpace: 'pre' });
  assert.deepEqual(dbl.lines[0].glyphs.map((g) => g.advancePx), [10, 22, 32, 10]);
  assert.equal(dbl.lines[0].width, 74);
  assertInvariants(dbl, 'double tab');

  // letterSpacing still applies on top of the resolved tab step, like every cluster tail:
  // 'a' 10+5=15, tab pen 15 -> stop 16 step 1 (+5 spacing) = 6, 'b' 15.
  const ls = layout('a\tb', { whiteSpace: 'pre', tabSize: 16, letterSpacing: 5 });
  assert.deepEqual(ls.lines[0].glyphs.map((g) => g.advancePx), [15, 6, 15]);
  assertInvariants(ls, 'tab with letterSpacing');
});

test('M779: tabSize 0 restores legacy provider advance and echoes nothing', () => {
  const legacy = layout('a\tb', { whiteSpace: 'pre', tabSize: 0 }, makeProvider({ tabAdvance: 7 }));
  assert.deepEqual(legacy.lines[0].glyphs.map((g) => g.advancePx), [10, 7, 10]);
  assert.equal(legacy.tabSize, undefined);
  assert.ok(!Object.keys(legacy).includes('tabSize'), 'legacy path adds no result key');
  assertInvariants(legacy, 'tab legacy pre');

  const legacyWrap = layout('a\tb', { whiteSpace: 'pre-wrap', tabSize: 0 }, makeProvider({ tabAdvance: 10 }));
  assert.deepEqual(legacyWrap.lines[0].glyphs.map((g) => g.advancePx), [10, 10, 10]);
  assertInvariants(legacyWrap, 'tab legacy pre-wrap');

  // non-preserved modes fold tab to a space; tabSize must not leak into the result.
  const normal = layout('a\tb', { tabSize: 16 });
  assert.deepEqual(normal.lines.map((l) => l.text), ['a b']);
  assert.equal(normal.tabSize, undefined);
  assertInvariants(normal, 'tab folded normal');
});

test('M779: tab stops participate in pre-wrap break decisions', () => {
  // 'aaaa'(40) + tab -> stop 64 > 45: the tab is the first (only) opportunity after
  // the preserved whitespace, so it overflows as the emergency first break (existing
  // semantics) with its stop-expanded width, then 'bbbb' on line 2.
  const r = layout('aaaa\tbbbb', { whiteSpace: 'pre-wrap', maxWidth: 45 });
  assert.deepEqual(r.lines.map((l) => l.text), ['aaaa\t', 'bbbb']);
  assert.deepEqual(r.lines.map((l) => l.width), [64, 40]);
  assert.deepEqual(r.lines[0].glyphs.map((g) => g.advancePx), [10, 10, 10, 10, 24]);
  assert.equal(r.lines.map((l) => l.text).join(''), 'aaaa\tbbbb');
  assertInvariants(r, 'tab wrap expanded');

  // A tab inside the fitting prefix: 'a\tb c' at 34px: a(10) tab->32 b(10)=42 > 34,
  // so break after the space following b... opportunities: after tab (32 fits),
  // after space (46 no). Line 1 = 'a\t' (32), line 2 = 'b c' (24). The tab's
  // expansion must be measured from line-start pen, not from a wider trial prefix.
  const mid = layout('a\tb c', { whiteSpace: 'pre-wrap', maxWidth: 34 });
  assert.deepEqual(mid.lines.map((l) => l.text), ['a\t', 'b c']);
  assert.deepEqual(mid.lines.map((l) => l.width), [32, 24]);
  assertInvariants(mid, 'tab wrap mid');
});

test('M779: justify does not expand preserved trailing spaces at pre-wrap line ends', () => {
  // Each soft-wrapped line ends with its only space (preserved): nothing to stretch.
  const only = layout('aa bb cc', { whiteSpace: 'pre-wrap', maxWidth: 28, textAlign: 'justify' });
  assert.deepEqual(only.lines.map((l) => l.text), ['aa ', 'bb ', 'cc']);
  assert.deepEqual(only.lines.map((l) => l.width), [24, 24, 20]);
  assert.ok(only.lines.every((l) => l.justifyExtra === undefined), 'trailing-only spaces never stretch');
  assert.ok(only.lines.every((l) => l.glyphs.every((g) => g.justifyExtra === undefined)));
  assertInvariants(only, 'justify trailing only');

  // Interior space absorbs the whole stretch; the trailing preserved space gets none.
  // 'a b ' raw = 10+4+10+4 = 28 at maxWidth 30 -> extra 2 on the interior space only.
  const mixed = layout('a b c d e', { whiteSpace: 'pre-wrap', maxWidth: 30, textAlign: 'justify' });
  assert.deepEqual(mixed.lines.map((l) => l.text), ['a b ', 'c d ', 'e']);
  assert.deepEqual(mixed.lines.map((l) => l.width), [30, 30, 10]);
  const first = mixed.lines[0];
  assert.ok(Math.abs(first.justifyExtra - 2) < 1e-9, 'extra = (30-28)/1 interior space');
  const spaces = first.glyphs.filter((g) => g.codePoint === 0x20);
  assert.ok(Math.abs(spaces[0].justifyExtra - 2) < 1e-9, 'interior space stretches');
  assert.equal(spaces[1].justifyExtra, undefined, 'trailing preserved space does not stretch');
  // x continuity: a0, sp10, b16(with extra), trailing sp26.
  assert.deepEqual(first.glyphs.map((g) => g.x), [0, 10, 16, 26]);
  assertInvariants(mixed, 'justify trailing mixed');
});

test('M779-r2: LB17 B2 SP* x B2 — consecutive em-dashes never split between the dashes', () => {
  const EM = '\u2014';
  // Direct pair, after-pair opportunity fits (60 <= 65): greedy picks it; the
  // forbidden between-dashes opportunity (50) must never win first.
  const direct = layout(`aaaa${EM}${EM}bbbb`, { maxWidth: 65 });
  assert.deepEqual(direct.lines.map((l) => l.text), [`aaaa${EM}${EM}`, 'bbbb']);
  assertInvariants(direct, 'lb17 direct pair fits');

  // Direct pair, only before-dash fits (40 <= 45 < 60): the pair stays whole on line 2
  // (overflow-tolerant first-opportunity on line 2), never split between dashes.
  const pairWhole = layout(`aaaa${EM}${EM}bbbb`, { maxWidth: 45 });
  assert.deepEqual(pairWhole.lines.map((l) => l.text), ['aaaa', `${EM}${EM}`, 'bbbb']);
  assertInvariants(pairWhole, 'lb17 direct pair whole');

  // Mixed B2 code points pair the same way (EM DASH x TWO-EM DASH).
  const mixed = layout(`aaaa${EM}\u2e3abbbb`, { maxWidth: 45 });
  assert.deepEqual(mixed.lines.map((l) => l.text), ['aaaa', `${EM}\u2e3a`, 'bbbb']);
  assertInvariants(mixed, 'lb17 mixed pair');

  // Triple dash: still one unbreakable run — break before the run or after it.
  const triple = layout(`aaaa${EM}${EM}${EM}bbbb`, { maxWidth: 55 });
  assert.deepEqual(triple.lines.map((l) => l.text), ['aaaa', `${EM}${EM}${EM}`, 'bbbb']);
  assertInvariants(triple, 'lb17 triple');
});

test('M779-r2: LB17 B2 SP* x B2 — spaces (and tabs) between dashes also forbid the break', () => {
  const EM = '\u2014';
  // pre-wrap preserves the spaces: 'aaaa'(40) EM(50) ' '(54) EM(64) — the only
  // sub-64 opportunities are before-dash (already passed) and after-space
  // (LB17-forbidden). Greedy must therefore wrap at before-dash and keep
  // the whole '— —' run on line 2 (emergency first-opportunity overflow).
  const spaced = layout(`aaaa${EM} ${EM}bbbb`, { whiteSpace: 'pre-wrap', maxWidth: 55 });
  assert.deepEqual(spaced.lines.map((l) => l.text), ['aaaa', `${EM} ${EM}`, 'bbbb']);
  assertInvariants(spaced, 'lb17 spaced pre-wrap');

  // normal mode folds to the same text shape; the after-space break is forbidden too,
  // so the pair lands whole on line 2 (interior space preserved, line trimmed of edges).
  const folded = layout(`aaaa${EM} ${EM}bbbb`, { maxWidth: 55 });
  assert.deepEqual(folded.lines.map((l) => l.text), ['aaaa', `${EM} ${EM}`, 'bbbb']);
  assertInvariants(folded, 'lb17 spaced normal');

  // Tab gap only (pre-wrap, tabSize off so advances stay 10px): B2 SP* × B2 covers tabs.
  const tabbed = layout(`aaaa${EM}\t${EM}bbbb`, { whiteSpace: 'pre-wrap', maxWidth: 55, tabSize: 0 });
  assert.deepEqual(tabbed.lines.map((l) => l.text), ['aaaa', `${EM}\t${EM}`, 'bbbb']);
  assertInvariants(tabbed, 'lb17 tabbed pre-wrap');

  // Negative control: spaces between a dash and a NON-dash still break after the space
  // (LB17 B2 × allows '— b' to wrap right after the dash-space).
  const control = layout(`aaaa${EM} bbbb`, { whiteSpace: 'pre-wrap', maxWidth: 55 });
  assert.deepEqual(control.lines.map((l) => l.text), [`aaaa${EM} `, 'bbbb']);
  assertInvariants(control, 'lb17 negative control');

  // Negative control 2: two normal words still break between them at the same widths.
  const words = layout('aaaa bbbb cccc', { maxWidth: 55 });
  assert.deepEqual(words.lines.map((l) => l.text), ['aaaa', 'bbbb', 'cccc']);
  assertInvariants(words, 'lb17 words control');
});

test('M779-r3: LB17 B2 SP* x B2 — gaps of >=2 spaces/tabs stay whole in pre-wrap', () => {
  const EM = '\u2014';
  const TWO = '\u2e3a';
  // Two spaces: probe before fix split ['aaaa— ', ' —bbbb'] inside the gap; the run
  // now stays whole on line 2 at both widths (emergency first-opportunity overflow).
  for (const w of [55, 60]) {
    const r = layout(`aaaa${EM}  ${EM}bbbb`, { whiteSpace: 'pre-wrap', maxWidth: w });
    assert.deepEqual(r.lines.map((l) => l.text), ['aaaa', `${EM}  ${EM}`, 'bbbb'], `2sp @${w}`);
    assertInvariants(r, `lb17 r3 two-spaces @${w}`);
  }
  // Narrow width: still no split inside the gap (was ['aaaa','— ',' —','bbbb']).
  const narrow = layout(`aaaa${EM}  ${EM}bbbb`, { whiteSpace: 'pre-wrap', maxWidth: 15 });
  assert.deepEqual(narrow.lines.map((l) => l.text), ['aaaa', `${EM}  ${EM}`, 'bbbb']);
  assertInvariants(narrow, 'lb17 r3 two-spaces narrow');

  // Three spaces and mixed B2 pairs (EM x TWO-EM, TWO-EM x EM) likewise.
  const three = layout(`aaaa${EM}   ${EM}bbbb`, { whiteSpace: 'pre-wrap', maxWidth: 55 });
  assert.deepEqual(three.lines.map((l) => l.text), ['aaaa', `${EM}   ${EM}`, 'bbbb']);
  assertInvariants(three, 'lb17 r3 three-spaces');
  const mixedA = layout(`aaaa${EM}  ${TWO}bbbb`, { whiteSpace: 'pre-wrap', maxWidth: 55 });
  assert.deepEqual(mixedA.lines.map((l) => l.text), ['aaaa', `${EM}  ${TWO}`, 'bbbb']);
  assertInvariants(mixedA, 'lb17 r3 mixed EMxTWO 2sp');
  const mixedB = layout(`aaaa${TWO}  ${EM}bbbb`, { whiteSpace: 'pre-wrap', maxWidth: 55 });
  assert.deepEqual(mixedB.lines.map((l) => l.text), ['aaaa', `${TWO}  ${EM}`, 'bbbb']);
  assertInvariants(mixedB, 'lb17 r3 mixed TWOxEM 2sp');
});

test('M779-r3: LB17 B2 SP* x B2 — space+tab and tab+tab gaps stay whole in pre-wrap', () => {
  const EM = '\u2014';
  // Legacy tab advances (tabSize 0, 10px steps) pin the boundaries exactly.
  const spTab = layout(`aaaa${EM} \t${EM}bbbb`, { whiteSpace: 'pre-wrap', maxWidth: 60, tabSize: 0 });
  assert.deepEqual(spTab.lines.map((l) => l.text), ['aaaa', `${EM} \t${EM}`, 'bbbb']);
  assertInvariants(spTab, 'lb17 r3 space+tab');
  const tabSp = layout(`aaaa${EM}\t ${EM}bbbb`, { whiteSpace: 'pre-wrap', maxWidth: 60, tabSize: 0 });
  assert.deepEqual(tabSp.lines.map((l) => l.text), ['aaaa', `${EM}\t ${EM}`, 'bbbb']);
  assertInvariants(tabSp, 'lb17 r3 tab+space');
  const tabTab = layout(`aaaa${EM}\t\t${EM}bbbb`, { whiteSpace: 'pre-wrap', maxWidth: 70, tabSize: 0 });
  assert.deepEqual(tabTab.lines.map((l) => l.text), ['aaaa', `${EM}\t\t${EM}`, 'bbbb']);
  assertInvariants(tabTab, 'lb17 r3 tab+tab');

  // Default tab stops: --- 'aaaa'(40) EM(50) ' '(54) tab->64 EM(74) --- the inside-gap
  // boundaries (after EM, after space) must not win over before-dash either.
  const stops = layout(`aaaa${EM} \t${EM}bbbb`, { whiteSpace: 'pre-wrap', maxWidth: 55 });
  assert.deepEqual(stops.lines.map((l) => l.text), ['aaaa', `${EM} \t${EM}`, 'bbbb']);
  assert.deepEqual(stops.lines[1].width, 42);
  assertInvariants(stops, 'lb17 r3 space+tab stops');

  // Negative controls with >=2 gaps: dash + gap + word still breaks after the gap,
  // and word + gap + dash still breaks before the dash.
  const ctlA = layout(`aaaa${EM}  bbbb`, { whiteSpace: 'pre-wrap', maxWidth: 55 });
  assert.deepEqual(ctlA.lines.map((l) => l.text), [`aaaa${EM} `, ' bbbb']);
  assertInvariants(ctlA, 'lb17 r3 control dash+gap+word');
  const ctlB = layout(`aaaa  ${EM}bbbb`, { whiteSpace: 'pre-wrap', maxWidth: 55 });
  assert.deepEqual(ctlB.lines.map((l) => l.text), ['aaaa  ', `${EM}bbbb`]);
  assertInvariants(ctlB, 'lb17 r3 control word+gap+dash');
});

test('M779: justify in normal mode is unaffected by trailing-space handling (trimmed)', () => {
  // Regression pin: normal mode trims the break space, so M748 stretch still applies.
  const r = layout('aa bb cc dd ee', { maxWidth: 60, textAlign: 'justify' });
  assert.deepEqual(r.lines.map((l) => l.width), [60, 60, 20]);
  assert.ok(Math.abs(r.lines[0].justifyExtra - 16) < 1e-9);
  assertInvariants(r, 'justify normal regression');
});

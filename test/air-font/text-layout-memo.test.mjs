// M458: bounded memo of layoutText's pure wrapping core. A memo hit rebuilds
// fresh line/glyph/run objects from frozen cached data, so repeated identical
// calls skip provider measurement and wrap scanning while caller mutations can
// never poison later calls; every wrapping input change must recompute.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  layoutText,
  clearTextLayoutMemoCaches,
  getTextLayoutMemoCacheStats,
} from '../../src/air-font/text-layout.mjs';

function makeProvider({ advance = (face, cp) => (cp === 32 ? 4 : 10), kern = () => 0, metrics = () => ({ ascent: 12, descent: 4, lineGap: 0 }) } = {}) {
  const state = { advanceCalls: 0, kernCalls: 0 };
  const provider = {
    getAdvance(face, cp) {
      state.advanceCalls += 1;
      return advance(face, cp);
    },
    getKern(face, a, b) {
      state.kernCalls += 1;
      return kern(a, b);
    },
    getMetrics(face) {
      return metrics(face);
    },
  };
  return { provider, state };
}

function makeFallbackProvider() {
  const state = { advanceCalls: 0 };
  const resolve = (cp) => {
    const cjk = cp >= 0x4e00 && cp <= 0x9fff;
    return { codePoint: cp, face: cjk ? 'CJK' : 'LAT', fontId: cjk ? 'CJK|400|normal|0' : 'LAT|400|normal|0', covered: true };
  };
  return {
    state,
    provider: {
      getAdvance(face, cp) {
        state.advanceCalls += 1;
        if (cp === 0x20) return 4;
        return cp >= 0x4e00 && cp <= 0x9fff ? 16 : 10;
      },
      getKern() { return 0; },
      getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
      resolveForCodePoint(face, cp) { return resolve(cp); },
    },
  };
}

test('M458: repeated identical layoutText calls return deep-equal results from the bounded memo', () => {
  clearTextLayoutMemoCaches();
  const { provider, state } = makeProvider();
  const opts = {
    text: 'hello world',
    font: { family: 'F', sizePx: 16 },
    maxWidth: 55,
    lineHeightPx: 20,
    metricsProvider: provider,
  };
  const first = layoutText(opts);
  assert.deepEqual(first.lines.map((l) => l.text), ['hello', 'world']);
  const afterFirst = state.advanceCalls;
  const second = layoutText({ ...opts });
  assert.deepEqual(second, first, 'memo hit must return the exact same layout');
  assert.equal(state.advanceCalls, afterFirst, 'memo hit skips provider advance measurement');
  assert.ok(state.kernCalls > 0);
  const callsAfterFirst = state.kernCalls;
  layoutText({ ...opts });
  assert.equal(state.kernCalls, callsAfterFirst, 'memo hit skips provider kern measurement');
  const stats = getTextLayoutMemoCacheStats();
  assert.ok(stats.wrapPlanEntries >= 1);
  assert.ok(stats.wrapPlanChars >= 'hello world'.length);
});

test('M458: maxWidth changes invalidate the memo and preserve M444 wrap epsilon behavior', () => {
  clearTextLayoutMemoCaches();
  const ADVANCE = 22.982001;
  const text = '快速开始';
  const f64Sum = ADVANCE * text.length;
  const { provider, state } = makeProvider({ advance: () => ADVANCE });
  const base = { text, font: { family: 'F', sizePx: 16 }, lineHeightPx: 20, metricsProvider: provider };

  const atSum = layoutText({ ...base, maxWidth: f64Sum });
  assert.equal(atSum.lines.length, 1, 'exact fit stays on one line');
  const atSumAgain = layoutText({ ...base, maxWidth: f64Sum });
  assert.deepEqual(atSumAgain, atSum);
  const callsAfterHit = state.advanceCalls;

  // 1e-5px tighter stays inside the 1e-4 wrap epsilon (M444 behavior kept).
  const withinEps = layoutText({ ...base, maxWidth: f64Sum - 1e-5 });
  assert.equal(withinEps.lines.length, 1, '1e-5px overflow must stay within the wrap epsilon');
  assert.equal(withinEps.lines[0].text, text);
  assert.ok(state.advanceCalls > callsAfterHit, 'new maxWidth key recomputes instead of reusing the previous entry');

  // A genuine 0.01px overflow wraps, proving maxWidth is part of the memo key.
  const wrapped = layoutText({ ...base, maxWidth: f64Sum - 0.01 });
  assert.ok(wrapped.lines.length >= 2, `expected real wrapping, got ${wrapped.lines.length} lines`);
  assert.equal(wrapped.lines.map((l) => l.text).join(''), text);

  // Repeating the original width still returns the original single-line layout.
  assert.deepEqual(layoutText({ ...base, maxWidth: f64Sum }), atSum);
});

test('M458: text, letterSpacing and fontSize changes produce exact fresh layouts', () => {
  clearTextLayoutMemoCaches();
  const { provider, state } = makeProvider();
  const base = { font: { family: 'F', sizePx: 16 }, maxWidth: Infinity, lineHeightPx: 20, metricsProvider: provider };

  const plain = layoutText({ ...base, text: 'ab cd' });
  assert.equal(plain.lines[0].width, 44);
  const plainCalls = state.advanceCalls;
  assert.deepEqual(layoutText({ ...base, text: 'ab cd' }), plain);
  assert.equal(state.advanceCalls, plainCalls, 'identical call hits the memo');

  const spaced = layoutText({ ...base, text: 'ab cd', letterSpacing: 3 });
  assert.equal(spaced.lines[0].width, 44 + 5 * 3);
  assert.notDeepEqual(spaced, plain, 'letterSpacing must be in the memo key');
  assert.deepEqual(layoutText({ ...base, text: 'ab cd', letterSpacing: 3 }), spaced);

  const otherText = layoutText({ ...base, text: 'ab ce' });
  assert.equal(otherText.lines[0].text, 'ab ce');
  assert.notEqual(otherText.lines[0].width, plain.lines[0].width + 1000);
  assert.deepEqual(layoutText({ ...base, text: 'ab cd' }), plain, 'other text must not overwrite the plain entry');

  // Font size changes both face and provider advance scaling.
  const sized = makeProvider({ advance: (face, cp) => (cp === 32 ? 0.25 : 0.625) * face.sizePx });
  const small = layoutText({ text: 'ab', font: { family: 'F', sizePx: 16 }, metricsProvider: sized.provider });
  const large = layoutText({ text: 'ab', font: { family: 'F', sizePx: 24 }, metricsProvider: sized.provider });
  assert.equal(small.lines[0].width, 20);
  assert.equal(large.lines[0].width, 30);
  assert.equal(large.lines[0].glyphs[0].advancePx, 15);
  assert.deepEqual(
    layoutText({ text: 'ab', font: { family: 'F', sizePx: 16 }, metricsProvider: sized.provider }),
    small,
    'fontSize 16 entry survives the fontSize 24 call',
  );
});

test('M458: provider identity, version and metrics changes invalidate the memo', () => {
  clearTextLayoutMemoCaches();
  const text = 'ab';
  const font = { family: 'F', sizePx: 16 };
  const firstProvider = makeProvider().provider;
  const secondProvider = makeProvider({ advance: (face, cp) => (cp === 32 ? 4 : 20) }).provider;
  const first = layoutText({ text, font, metricsProvider: firstProvider });
  const second = layoutText({ text, font, metricsProvider: secondProvider });
  assert.equal(first.lines[0].width, 20);
  assert.equal(second.lines[0].width, 40, 'different provider object must not share the memo entry');

  // Same provider object with a changed version token recomputes.
  let version = 1;
  const versioned = {
    version: 1,
    getAdvance: (face, cp) => (cp === 32 ? 4 : 10 * version),
    getMetrics: () => ({ ascent: 12, descent: 4, lineGap: 0 }),
  };
  const v1 = layoutText({ text, font, metricsProvider: versioned });
  version = 2;
  versioned.version = 2;
  const v2 = layoutText({ text, font, metricsProvider: versioned });
  assert.equal(v1.lines[0].width, 20);
  assert.equal(v2.lines[0].width, 40, 'provider version change must invalidate the memo');

  // Same provider object whose metrics change invalidates via metrics fingerprint.
  let metrics = { ascent: 12, descent: 4, lineGap: 0 };
  const mutableMetrics = {
    getAdvance: (face, cp) => (cp === 32 ? 4 : 10),
    getMetrics: () => metrics,
  };
  const m1 = layoutText({ text, font, lineHeightPx: 20, metricsProvider: mutableMetrics });
  assert.equal(m1.lines[0].baselineY, 14);
  metrics = { ascent: 16, descent: 4, lineGap: 0 };
  const m2 = layoutText({ text, font, lineHeightPx: 20, metricsProvider: mutableMetrics });
  assert.equal(m2.ascentPx, 16);
  assert.equal(m2.lines[0].baselineY, 16, 'metrics change must recompute the line box');
});

test('M458: mutating a returned layout never poisons later calls', () => {
  clearTextLayoutMemoCaches();
  const { provider, state } = makeProvider();
  const opts = {
    text: 'hello world',
    font: { family: 'F', sizePx: 16 },
    maxWidth: 55,
    lineHeightPx: 20,
    metricsProvider: provider,
  };
  const pristine = layoutText({ ...opts });
  const first = layoutText({ ...opts });
  assert.deepEqual(first, pristine);

  first.lines[0].text = 'mutated';
  first.lines[0].width = 999;
  first.lines[0].glyphs[0].advancePx = 12345;
  first.lines[0].glyphs[0].x = 777;
  first.lines[0].glyphs.push({ codePoint: 0x41, char: 'A', advancePx: 1, x: 0, lineIndex: 0 });
  first.lines.push({ text: 'injected' });
  first.rect.width = -1;
  first.width = -1;
  first.glyphCount = -1;

  const callsBefore = state.advanceCalls;
  const second = layoutText({ ...opts });
  assert.deepEqual(second, pristine, 'cached wrapping core must be immune to caller mutation');
  assert.equal(state.advanceCalls, callsBefore, 'second call still hits the memo');
  assert.notEqual(second.lines[0], first.lines[0]);
  assert.notEqual(second.lines[0].glyphs, first.lines[0].glyphs);
});

test('M458: mutating returned fallback runs never poisons later calls', () => {
  clearTextLayoutMemoCaches();
  const { provider, state } = makeFallbackProvider();
  const opts = {
    text: 'Record 最高分 123',
    font: { family: 'LAT, CJK', familyList: ['LAT', 'CJK'], sizePx: 16 },
    metricsProvider: provider,
  };
  const pristine = layoutText({ ...opts });
  assert.deepEqual(pristine.runs.map((run) => run.text), ['Record ', '最高分', ' 123']);
  const first = layoutText({ ...opts });
  assert.deepEqual(first, pristine);
  const callsBefore = state.advanceCalls;

  first.runs[0].text = 'mutated';
  first.runs[0].codePoints.push(0x41);
  first.runs[0].fontId = 'BROKEN';
  first.runs.push({ text: 'injected' });

  const second = layoutText({ ...opts });
  assert.deepEqual(second, pristine, 'cached fallback runs must be cloned per call');
  assert.equal(state.advanceCalls, callsBefore, 'runs hit keeps the memo hot');
  assert.notEqual(second.runs[0], first.runs[0]);
});

test('M458: wrapping memo is bounded (512 entries), evicts oldest and skips oversize text', () => {
  clearTextLayoutMemoCaches();
  const { provider, state } = makeProvider();
  const font = { family: 'F', sizePx: 16 };
  const limit = 512;
  for (let i = 0; i <= limit; i += 1) {
    layoutText({ text: `memo-${i}`, font, metricsProvider: provider });
  }
  assert.equal(getTextLayoutMemoCacheStats().wrapPlanEntries, limit, 'entry count stays at the bound');

  const callsAfterFill = state.advanceCalls;
  layoutText({ text: `memo-${limit}`, font, metricsProvider: provider });
  assert.equal(state.advanceCalls, callsAfterFill, 'most recent entry stays hot');

  layoutText({ text: 'memo-0', font, metricsProvider: provider });
  assert.ok(state.advanceCalls > callsAfterFill, 'oldest entry was evicted and recomputes');

  // Text over the max cached length bypasses the memo entirely.
  clearTextLayoutMemoCaches();
  const oversize = 'x'.repeat(4097);
  const before = state.advanceCalls;
  const hugeFirst = layoutText({ text: oversize, font, metricsProvider: provider });
  const hugeSecond = layoutText({ text: oversize, font, metricsProvider: provider });
  assert.deepEqual(hugeSecond, hugeFirst);
  assert.equal(getTextLayoutMemoCacheStats().wrapPlanEntries, 0, 'oversize text is never cached');
  assert.ok(state.advanceCalls > before + 1, 'oversize text re-measures every call');

  clearTextLayoutMemoCaches();
  assert.equal(getTextLayoutMemoCacheStats().wrapPlanEntries, 0);
  assert.equal(getTextLayoutMemoCacheStats().wrapPlanChars, 0);
});

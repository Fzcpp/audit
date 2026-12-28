import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, layout, charMeasurer } from './helpers.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';
import { STYLE_U32, TEXT_ALIGN, writeStyleF32, writeStyleU32 } from '../../src/air-contracts/style-contract.mjs';
import { createJsLayout } from '../../src/air-layout/js-layout.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';

// ---------------------------------------------------------------------------
// M1404: an inline text run following inline siblings (or any partial line)
// must break INSIDE the run across lines in the production js-layout engine.
// Before the fix a text run whose whole (unbounded) extent did not fit the
// remaining line width was wrapped as one unit to a fresh line, so sheep-sheep
// .tagline rendered line 1 ending at <b>三张一样</b> and line 2 carrying the
// whole second clause. CSS greedy line breaking fills the remaining width of
// line 1 at the first soft-wrap opportunities and wraps later lines at the
// full container width; kinsoku keeps closing punctuation off line starts.
// All evidence here is pure Node with the real air-font layoutText measurer.
// ---------------------------------------------------------------------------

const FS = { fontSize: 15, lineHeight: 24.75 };
const TAGLINE_TAIL = '就消掉。地形会越来越陡，你能爬到第几层？';

function makeMP(sizePx) {
  return {
    getAdvance: (face, cp) => (cp > 0x2e80 ? face.sizePx : face.sizePx * 0.55),
    getMetrics: () => ({ ascentPx: 15 * 0.8, descentPx: 15 * 0.2, lineGapPx: 0 }),
    getKern: () => 0,
  };
}

// Real air-font layoutText measurer: CJK glyphs advance sizePx, Latin 0.55em
// (space included); center/right/end align mapped to layoutText strings;
// maxWidth forwarded so the host performs UAX #14 + kinsoku line breaking.
function makeMeasurer(calls = null) {
  return function measurer(input) {
    const { text: t, style, maxWidth } = input;
    if (calls) calls.push({ text: t, maxWidth });
    const sizePx = style?.fontSize || 16;
    const ta = style?.textAlign;
    const taStr = ta === TEXT_ALIGN.CENTER ? 'center'
      : (ta === TEXT_ALIGN.RIGHT || ta === TEXT_ALIGN.END) ? 'right' : 'left';
    const ws = style?.whiteSpace !== undefined ? style.whiteSpace : 'normal';
    const r = layoutText({
      text: t,
      font: { sizePx },
      letterSpacing: style?.letterSpacing || 0,
      lineHeightPx: style?.lineHeight || 24.75,
      whiteSpace: ws,
      textAlign: taStr,
      ...(Number.isFinite(maxWidth) && maxWidth >= 0 ? { maxWidth } : {}),
      metricsProvider: makeMP(sizePx),
    });
    return {
      width: r.width,
      height: r.height,
      lines: r.lines.map((l) => ({ x: l.x, y: l.y, w: l.width, h: l.height })),
    };
  };
}

const ALIGN = { left: TEXT_ALIGN.LEFT, center: TEXT_ALIGN.CENTER, right: TEXT_ALIGN.RIGHT };

function setAlign(node, align = 'left') {
  writeStyleU32(node.record, STYLE_U32.TEXT_ALIGN, ALIGN[align]);
}

function run(p, calls = null) {
  return layout(p, { measureTextRun: makeMeasurer(calls), viewport: { width: 800, height: 600 } });
}

function approx(actual, expected, eps = 1e-6) {
  return Math.abs(actual - expected) <= eps;
}

function lineTriples(box) {
  return box.lines.map((l) => [l.x, l.y, l.w]);
}

function assertLines(box, expected, label) {
  assert.equal(box.lines.length, expected.length, `${label}: line count`);
  for (let i = 0; i < expected.length; i++) {
    const [x, y, w] = expected[i];
    const l = box.lines[i];
    assert.ok(approx(l.x, x), `${label}: line ${i} x expected ${x}, got ${l.x}`);
    assert.ok(approx(l.y, y), `${label}: line ${i} y expected ${y}, got ${l.y}`);
    assert.ok(approx(l.w, w), `${label}: line ${i} w expected ${w}, got ${l.w}`);
  }
}

// The split measurement must cover the original characters in order with no
// drops or duplicates: some measured prefix plus the measured remainder
// recombines into the exact original string.
function splitPartsFromCalls(calls, original) {
  const texts = calls.map((c) => c.text);
  for (const a of texts) {
    if (!a || a.length >= original.length || !original.startsWith(a)) continue;
    const rest = original.slice(a.length);
    if (texts.includes(rest)) return { prefix: a, remainder: rest };
  }
  return null;
}

function cjkCount(str) {
  return [...str].length;
}

// ---------------------------------------------------------------------------
// (a) exact sheep-sheep .tagline repro
// ---------------------------------------------------------------------------

test('M1404 (a): sheep .tagline splits the CJK run after <b>三张一样</b> to fill line 1', () => {
  const t1 = text('把叠成小山的图案搬进卡槽，', FS);
  const bt = text('三张一样', FS);
  const b = el({ display: 'inline', ...FS }, [bt]);
  const t2 = text(TAGLINE_TAIL, FS);
  const p = el({ width: 540, ...FS }, [t1, b, t2]);
  for (const n of [p, t1, b, bt, t2]) setAlign(n, 'center');
  const calls = [];
  const res = run(p, calls);
  const pb = res.nodes.get(p);
  const t1b = res.nodes.get(t1);
  const bb = res.nodes.get(b);
  const btb = res.nodes.get(bt);
  const t2b = res.nodes.get(t2);
  assert.ok(pb && t1b && bb && btb && t2b, 'all tagline nodes laid out');

  // Two lines total: 49.5 = 2 * 24.75 (was already 2 before the fix, so the
  // bug was line fill, not line count).
  assert.equal(pb.h, 49.5);
  assert.equal(t2b.lines.length, 2);

  // Line 1 row: t1, b and the first t2 fragment, centered as one row of 525.
  const [l0, l1] = t2b.lines;
  assert.ok(approx(t1b.x, 7.5) && approx(t1b.w, 195), `t1 centered, got x=${t1b.x} w=${t1b.w}`);
  assert.ok(approx(bb.x, 202.5) && approx(bb.w, 60), `b centered, got x=${bb.x} w=${bb.w}`);
  assert.equal(t1b.y, 0);
  assert.equal(bb.y, 0);
  assert.ok(approx(l0.x, 262.5), `t2 fragment 1 starts after b, got ${l0.x}`);
  assert.equal(l0.y, 0);
  assert.ok(approx(l0.w, 270), `line-1 t2 fragment should be 18 CJK chars (270), got ${l0.w}`);
  // Kinsoku: '？' cannot start line 2, so '层' travels with it: [层？] = 30.
  assert.ok(approx(l1.x, 255), `line-2 fragment centered, got ${l1.x}`);
  assert.equal(l1.y, 24.75);
  assert.ok(approx(l1.w, 30), `line-2 fragment should be 2 CJK chars (30), got ${l1.w}`);

  // Line 1 fills its remaining width (within one CJK char of 540; never wider).
  const line1Right = Math.max(t1b.x + t1b.w, bb.x + bb.w, l0.x + l0.w);
  assert.ok(line1Right >= 540 - 15 - 1e-6, `line 1 right edge ${line1Right} should be >= 525`);
  assert.ok(line1Right <= 540 + 0.5, `line 1 right edge ${line1Right} should be <= 540.5`);
  assert.equal(line1Right, 532.5);

  // No overlap and next-line ordering.
  assert.ok(t1b.x + t1b.w <= bb.x + 1e-6, 't1 then b without overlap');
  assert.ok(bb.x + bb.w <= l0.x + 1e-6, 'b then t2 fragment without overlap');
  assert.ok(l1.y >= l0.y + l0.h - 1e-6, 'second fragment sits on the next line');

  // Exact character preservation across the split measurements.
  const split = splitPartsFromCalls(calls, TAGLINE_TAIL);
  assert.ok(split, 'measured fragments must recombine into the exact original text');
  assert.equal(split.prefix + split.remainder, TAGLINE_TAIL);
  assert.equal(cjkCount(split.prefix), 18);
  assert.equal(cjkCount(split.remainder), 2);
  assert.ok(!/^[？。，、）】』」》]/.test(split.remainder), 'line 2 does not start with prohibit-line-start punctuation');
  assert.ok(!/[（【「『《]/.test(split.prefix.slice(-1)), 'line 1 does not end with prohibit-line-end punctuation');
  assert.equal(Math.round((l0.w + l1.w) / 15), cjkCount(TAGLINE_TAIL), 'sum of fragment widths equals original char count');
});

// ---------------------------------------------------------------------------
// (b) long t2 fills line-1 remainder then full-width continuation lines
// ---------------------------------------------------------------------------

test('M1404 (b): 50-char CJK run after <b> fills remainder then wraps at full container width', () => {
  const bt = text('三张一样', FS);
  const b = el({ display: 'inline', ...FS }, [bt]);
  const longText = '一二三四五六七八九十'.repeat(5);
  assert.equal(cjkCount(longText), 50);
  const t2 = text(longText, FS);
  const p = el({ width: 300, ...FS }, [b, t2]);
  for (const n of [p, b, bt, t2]) setAlign(n, 'left');
  const calls = [];
  const res = run(p, calls);
  const bb = res.nodes.get(b);
  const t2b = res.nodes.get(t2);
  assert.ok(bb && t2b);
  // Remaining line-1 width after b (60) is 240 = 16 chars; subsequent lines use
  // the full 300 container: 20 chars (300) + 14 chars (210).
  assertLines(t2b, [[60, 0, 240], [0, 24.75, 300], [0, 49.5, 210]], 't2');
  assert.equal(res.nodes.get(p).h, 74.25);
  assert.equal(Math.round((240 + 300 + 210) / 15), 50);
  const split = splitPartsFromCalls(calls, longText);
  assert.ok(split, 'split fragments recombine');
  assert.equal(split.prefix, longText.slice(0, 16));
  assert.equal(split.remainder, longText.slice(16));
  assert.equal(split.prefix + split.remainder, longText);
});

// ---------------------------------------------------------------------------
// (c) multiple inline siblings followed by text (+ trailing sibling)
// ---------------------------------------------------------------------------

test('M1404 (c): <span><b><span> siblings then text splits; trailing sibling rides the tail line', () => {
  const s1t = text('等级', FS);
  const s1 = el({ display: 'inline', ...FS }, [s1t]);
  const bt = text('MAX', FS);
  const b = el({ display: 'inline', ...FS }, [bt]);
  const s2t = text('提升', FS);
  const s2 = el({ display: 'inline', ...FS }, [s2t]);
  const t2Text = '生命值上限提升，攻击力与防御力同时增强，并恢复少量生命值，持续十秒。';
  assert.equal(cjkCount(t2Text), 34);
  const t2 = text(t2Text, FS);
  const it = text('尾', FS);
  const i = el({ display: 'inline', ...FS }, [it]);
  const p = el({ width: 400, ...FS }, [s1, b, s2, t2, i]);
  for (const n of [p, s1, s1t, b, bt, s2, s2t, t2, i, it]) setAlign(n, 'left');
  const calls = [];
  const res = run(p, calls);
  const s1b = res.nodes.get(s1);
  const bb = res.nodes.get(b);
  const s2b = res.nodes.get(s2);
  const t2b = res.nodes.get(t2);
  const ib = res.nodes.get(i);
  assert.ok(s1b && bb && s2b && t2b && ib);
  assert.equal(s1b.x, 0);
  assert.equal(s1b.w, 30);
  assert.equal(bb.x, 30);
  assert.equal(bb.w, 3 * 8.25);
  assert.equal(s2b.x, 54.75);
  assert.equal(s2b.w, 30);
  // Remaining width 315.25: 21 CJK chars (315) fit line 1; 13 chars (195) on line 2.
  assertLines(t2b, [[84.75, 0, 315], [0, 24.75, 195]], 't2');
  assert.equal(res.nodes.get(p).h, 49.5);
  assert.ok(s2b.x + s2b.w <= t2b.lines[0].x + 1e-6, 'last sibling before t2 fragment without overlap');
  // A following inline sibling continues after the tail fragment on line 2.
  assert.equal(ib.y, 24.75);
  assert.equal(ib.x, 195);
  assert.equal(ib.w, 15);
  assert.ok(ib.x >= t2b.lines[1].x + t2b.lines[1].w - 1e-6, 'trailing sibling starts at tail fragment end');
  assert.equal(Math.round((t2b.lines[0].w + t2b.lines[1].w) / 15), 34);
  const split = splitPartsFromCalls(calls, t2Text);
  assert.ok(split, 'split fragments recombine');
  assert.equal(split.prefix + split.remainder, t2Text);
  assert.equal(cjkCount(split.prefix), 21);
  assert.equal(cjkCount(split.remainder), 13);
});

// ---------------------------------------------------------------------------
// (d) English words break at spaces, never mid-word
// ---------------------------------------------------------------------------

test('M1404 (d1): English words after <b> break at spaces (normal overflow-wrap)', () => {
  // Container 200, <b>HEALTH</b> 49.5 -> remaining 150.5. At container width
  // the first line would be 'boost your recovery rate' (198 > 150.5), so the
  // split is required; CSS breaks after 'your': line 1 'boost your' (82.5),
  // line 2 'recovery rate quickly' (173.25, fits full width 200).
  const bt = text('HEALTH', FS);
  const b = el({ display: 'inline', ...FS }, [bt]);
  const t2Text = 'boost your recovery rate quickly';
  const t2 = text(t2Text, FS);
  const p = el({ width: 200, ...FS }, [b, t2]);
  for (const n of [p, b, bt, t2]) setAlign(n, 'left');
  const calls = [];
  const res = run(p, calls);
  const bb = res.nodes.get(b);
  const t2b = res.nodes.get(t2);
  assert.ok(bb && t2b);
  assert.equal(bb.w, 49.5);
  assertLines(t2b, [[49.5, 0, 82.5], [0, 24.75, 173.25]], 't2');
  assert.equal(res.nodes.get(p).h, 49.5);
  assert.ok(t2b.lines[0].x + t2b.lines[0].w <= 200 + 1e-6, 'line 1 fits the container');
  const split = splitPartsFromCalls(calls, t2Text);
  assert.ok(split, 'split fragments recombine');
  assert.equal(split.prefix + split.remainder, t2Text);
  // No ASCII word is cut across lines: word sequences match the original.
  const wordSeq = (s) => s.trim().split(/\s+/).filter(Boolean);
  assert.deepEqual([...wordSeq(split.prefix), ...wordSeq(split.remainder)], wordSeq(t2Text));
  assert.equal(wordSeq(split.prefix).join(' '), 'boost your');
  assert.equal(wordSeq(split.remainder).join(' '), 'recovery rate quickly');
  // Fragment widths equal whole-word sums (no half-word advance).
  assert.equal(t2b.lines[0].w, ('boost your'.length) * 8.25);
  assert.equal(t2b.lines[1].w, ('recovery rate quickly'.length) * 8.25);
});

test('M1404 (d2): long English word wider than remaining space moves whole to next line', () => {
  // Container 120, <b>HEALTH</b> 49.5 -> remaining 70.5. 'dragonfly' is 74.25
  // (> 70.5, <= 120), so normal overflow-wrap moves the whole word to line 2
  // instead of splitting it mid-word.
  const bt = text('HEALTH', FS);
  const b = el({ display: 'inline', ...FS }, [bt]);
  const t2 = text('dragonfly', FS);
  const p = el({ width: 120, ...FS }, [b, t2]);
  for (const n of [p, b, bt, t2]) setAlign(n, 'left');
  const calls = [];
  const res = run(p, calls);
  const t2b = res.nodes.get(t2);
  assert.ok(t2b);
  assert.equal(t2b.lines.length, 1, 'word is not split mid-word');
  assertLines(t2b, [[0, 24.75, 74.25]], 't2');
  assert.equal(t2b.w, 74.25);
  assert.equal(res.nodes.get(p).h, 49.5);
  // Only the whole original run (and the <b> text) was ever measured.
  const t2Calls = calls.filter((c) => c.text !== 'HEALTH');
  assert.ok(t2Calls.length > 0);
  for (const c of t2Calls) assert.equal(c.text, 'dragonfly', 'no partial word measurement');
});

test('M1404 (d3): short word stays on line 1 while a following long word moves whole to line 2', () => {
  // Container 100, <b>HP</b> 16.5 -> remaining 83.5. 'go' (16.5) fits line 1;
  // 'dragonfly' (74.25) does not fit the remaining 58.75 after 'go ' and moves
  // whole to line 2 (it fits the full 100px line).
  const bt = text('HP', FS);
  const b = el({ display: 'inline', ...FS }, [bt]);
  const t2Text = 'go dragonfly';
  const t2 = text(t2Text, FS);
  const p = el({ width: 100, ...FS }, [b, t2]);
  for (const n of [p, b, bt, t2]) setAlign(n, 'left');
  const calls = [];
  const res = run(p, calls);
  const t2b = res.nodes.get(t2);
  assert.ok(t2b);
  assertLines(t2b, [[16.5, 0, 16.5], [0, 24.75, 74.25]], 't2');
  assert.equal(res.nodes.get(p).h, 49.5);
  const split = splitPartsFromCalls(calls, t2Text);
  assert.ok(split, 'split fragments recombine');
  assert.equal(split.prefix, 'go ');
  assert.equal(split.remainder, 'dragonfly');
  assert.equal(split.prefix + split.remainder, t2Text);
});

test('M1404 (d4): hosts ignoring maxWidth use the fallback tokenizer without mid-word breaks', () => {
  // charMeasurer (10px/UTF-16 unit, no maxWidth support) exercises the
  // fallback tokenizer split path.
  {
    const bt = text('abc');
    const b = el({ display: 'inline' }, [bt]);
    const t2 = text('一二三四五六七八九十十一二三四');
    const p = el({ width: 100 }, [b, t2]);
    const res = layout(p, { measureTextRun: charMeasurer(10, 20) });
    // b = 30; remaining 70 = 7 CJK chars; remainder 8 chars = 80 on line 2.
    assert.deepEqual(lineTriples(res.nodes.get(t2)), [[30, 0, 70], [0, 20, 80]]);
    assert.equal(res.nodes.get(p).h, 40);
  }
  {
    const bt = text('hi');
    const b = el({ display: 'inline' }, [bt]);
    const t2 = text('alpha beta gamma');
    const p = el({ width: 100 }, [b, t2]);
    const res = layout(p, { measureTextRun: charMeasurer(10, 20) });
    // Remaining 80: 'alpha' (5 chars) fits; 'beta gamma' (10 chars = 100)
    // wraps at the space onto line 2 instead of splitting words.
    assert.deepEqual(lineTriples(res.nodes.get(t2)), [[20, 0, 50], [0, 20, 100]]);
    assert.equal(res.nodes.get(p).h, 40);
  }
  {
    const bt = text('hi');
    const b = el({ display: 'inline' }, [bt]);
    const t2 = text('alphabet');
    const p = el({ width: 80 }, [b, t2]);
    const res = layout(p, { measureTextRun: charMeasurer(10, 20) });
    // Remaining 60 < 80 ('alphabet') <= container 80: whole word to line 2.
    assert.deepEqual(lineTriples(res.nodes.get(t2)), [[0, 20, 80]]);
    assert.equal(res.nodes.get(p).h, 40);
  }
});

// ---------------------------------------------------------------------------
// (e) mixed Latin + CJK
// ---------------------------------------------------------------------------

test('M1404 (e): mixed <b>HP</b> + CJK run splits at CJK opportunities with kinsoku', () => {
  const bt = text('HP', FS);
  const b = el({ display: 'inline', ...FS }, [bt]);
  const t2Text = '生命值上限提升，攻击力与防御力同时增强，并恢复少量生命值。';
  assert.equal(cjkCount(t2Text), 29);
  const t2 = text(t2Text, FS);
  const p = el({ width: 300, ...FS }, [b, t2]);
  for (const n of [p, b, bt, t2]) setAlign(n, 'left');
  const calls = [];
  const res = run(p, calls);
  const bb = res.nodes.get(b);
  const t2b = res.nodes.get(t2);
  assert.ok(bb && t2b);
  assert.equal(bb.w, 16.5);
  // Remaining 283.5 -> 18 CJK chars (270); the 19th would be 285 > 283.5.
  // Remainder 11 chars (165) fits the full 300px container.
  assertLines(t2b, [[16.5, 0, 270], [0, 24.75, 165]], 't2');
  assert.equal(res.nodes.get(p).h, 49.5);
  assert.ok(t2b.lines[0].x + t2b.lines[0].w <= 300 + 1e-6);
  const split = splitPartsFromCalls(calls, t2Text);
  assert.ok(split, 'split fragments recombine');
  assert.equal(split.prefix + split.remainder, t2Text);
  assert.equal(cjkCount(split.prefix), 18);
  assert.equal(cjkCount(split.remainder), 11);
});

// ---------------------------------------------------------------------------
// (f) white-space: nowrap never splits
// ---------------------------------------------------------------------------

test('M1404 (f): white-space:nowrap never splits a run after inline siblings', () => {
  const FSN = { ...FS, whiteSpace: 'nowrap' };
  const bt = text('三张一样', FSN);
  const b = el({ display: 'inline', ...FSN }, [bt]);
  const t2 = text(TAGLINE_TAIL, FSN);
  const p = el({ width: 100, ...FSN }, [b, t2]);
  for (const n of [p, b, bt, t2]) setAlign(n, 'left');
  const calls = [];
  const res = run(p, calls);
  const t2b = res.nodes.get(t2);
  assert.ok(t2b);
  assert.equal(t2b.lines.length, 1, 'nowrap keeps the run on one line');
  assertLines(t2b, [[0, 24.75, 300]], 't2');
  assert.equal(t2b.w, 300);
  assert.equal(res.nodes.get(p).h, 49.5);
  // No partial-run measurements happened: the run was never split.
  const partial = calls.filter((c) => c.text !== TAGLINE_TAIL && TAGLINE_TAIL.startsWith(c.text) && c.text.length > 0);
  assert.equal(partial.length, 0, 'nowrap run must not be measured in fragments');
});

// ---------------------------------------------------------------------------
// (g) textAlign left / center / right fragment placement without overlap
// ---------------------------------------------------------------------------

test('M1404 (g): textAlign left/center/right place split fragments correctly without overlap', () => {
  const expected = {
    left: {
      t1: [0, 0, 195],
      b: [195, 0, 60],
      t2: [[255, 0, 270], [0, 24.75, 30]],
      row1Right: 525,
      row2X: 0,
    },
    center: {
      t1: [7.5, 0, 195],
      b: [202.5, 0, 60],
      t2: [[262.5, 0, 270], [255, 24.75, 30]],
      row1Right: 532.5,
      row2X: 255,
    },
    right: {
      t1: [15, 0, 195],
      b: [210, 0, 60],
      t2: [[270, 0, 270], [510, 24.75, 30]],
      row1Right: 540,
      row2X: 510,
    },
  };
  for (const align of ['left', 'center', 'right']) {
    const t1 = text('把叠成小山的图案搬进卡槽，', FS);
    const bt = text('三张一样', FS);
    const b = el({ display: 'inline', ...FS }, [bt]);
    const t2 = text(TAGLINE_TAIL, FS);
    const p = el({ width: 540, ...FS }, [t1, b, t2]);
    for (const n of [p, t1, b, bt, t2]) setAlign(n, align);
    const res = run(p);
    const pb = res.nodes.get(p);
    const t1b = res.nodes.get(t1);
    const bb = res.nodes.get(b);
    const t2b = res.nodes.get(t2);
    assert.ok(pb && t1b && bb && t2b, `${align}: nodes placed`);
    const exp = expected[align];
    assert.ok(approx(t1b.x, exp.t1[0], 1e-6), `${align}: t1.x expected ${exp.t1[0]}, got ${t1b.x}`);
    assert.ok(approx(t1b.y, exp.t1[1], 1e-6), `${align}: t1.y`);
    assert.ok(approx(t1b.w, exp.t1[2], 1e-6), `${align}: t1.w`);
    assert.ok(approx(bb.x, exp.b[0], 1e-6), `${align}: b.x expected ${exp.b[0]}, got ${bb.x}`);
    assert.equal(bb.y, 0);
    assert.ok(approx(bb.w, exp.b[2], 1e-6), `${align}: b.w`);
    assertLines(t2b, exp.t2, `${align} t2`);
    assert.equal(pb.h, 49.5, `${align}: 2 lines total`);
    // Row 1 fills the remaining width within one CJK char and never overflows.
    const line1Right = Math.max(t1b.x + t1b.w, bb.x + bb.w, t2b.lines[0].x + t2b.lines[0].w);
    assert.ok(approx(line1Right, exp.row1Right, 1e-6), `${align}: row 1 right ${line1Right}`);
    assert.ok(line1Right >= 540 - 15 - 1e-6 && line1Right <= 540 + 0.5, `${align}: row 1 fills width`);
    assert.ok(approx(t2b.lines[1].x, exp.row2X, 1e-6), `${align}: row 2 fragment x`);
    // No overlap between consecutive line-box items on row 1.
    assert.ok(t1b.x + t1b.w <= bb.x + 1e-6, `${align}: t1/b no overlap`);
    assert.ok(bb.x + bb.w <= t2b.lines[0].x + 1e-6, `${align}: b/t2 no overlap`);
    assert.ok(t2b.lines[1].y >= t2b.lines[0].y + t2b.lines[0].h - 1e-6, `${align}: fragments on distinct rows`);
  }
});

// ---------------------------------------------------------------------------
// (h) explicit newline handling unaffected
// ---------------------------------------------------------------------------

test('M1404 (h): explicit newlines stay intact when the run fits or splits', () => {
  // h1: pre-line, first segment fits the remaining width (existing path): the
  // newline still starts line 2 with no extra blank line and no split calls.
  {
    const FSP = { ...FS, whiteSpace: 'pre-line' };
    const bt = text('标签', FSP);
    const b = el({ display: 'inline', ...FSP }, [bt]);
    const t2Text = '第一行文字\n第二行更长的文字继续写下去直到换行';
    const t2 = text(t2Text, FSP);
    const p = el({ width: 300, ...FSP }, [b, t2]);
    for (const n of [p, b, bt, t2]) setAlign(n, 'left');
    const calls = [];
    const res = run(p, calls);
    const t2b = res.nodes.get(t2);
    assert.ok(t2b);
    assertLines(t2b, [[30, 0, 75], [0, 24.75, 255]], 'h1 t2');
    assert.equal(res.nodes.get(p).h, 49.5, 'newline produces exactly 2 lines');
    const t2Calls = calls.filter((c) => c.text.length > 0 && (t2Text.startsWith(c.text) || c.text.startsWith('第一行')));
    assert.ok(t2Calls.length >= 1);
    for (const c of t2Calls) assert.equal(c.text, t2Text, 'no split measurement when the first segment fits');
  }
  // h2: pre-line, first hard segment overflows the remaining width: line 1
  // splits inside the first segment, then the hard newline breaks the
  // remainder at the right place (3 lines total, no phantom empty line).
  {
    const FSP = { ...FS, whiteSpace: 'pre-line' };
    const bt = text('标签', FSP);
    const b = el({ display: 'inline', ...FSP }, [bt]);
    const t2Text = '第一行文字比较长需要换行所以这里会折行\n第二行短句';
    const t2 = text(t2Text, FSP);
    const p = el({ width: 200, ...FSP }, [b, t2]);
    for (const n of [p, b, bt, t2]) setAlign(n, 'left');
    const calls = [];
    const res = run(p, calls);
    const t2b = res.nodes.get(t2);
    assert.ok(t2b);
    assertLines(t2b, [[30, 0, 165], [0, 24.75, 120], [0, 49.5, 75]], 'h2 t2');
    assert.equal(res.nodes.get(p).h, 74.25, '3 lines total with newline in remainder');
    const split = splitPartsFromCalls(calls, t2Text);
    assert.ok(split, 'split fragments recombine across the newline');
    assert.equal(split.prefix + split.remainder, t2Text);
    assert.ok(split.remainder.includes('\n'), 'newline stays in the remainder measurement');
    assert.equal(split.prefix, '第一行文字比较长需要换');
    assert.equal(split.remainder, '行所以这里会折行\n第二行短句');
  }
  // h3: white-space:normal collapses '\n' to a space; the split still breaks
  // at word spaces and treats the newline as ordinary collapsible whitespace.
  {
    const bt = text('HP', FS);
    const b = el({ display: 'inline', ...FS }, [bt]);
    const t2Text = 'alpha beta\ngamma delta';
    const t2 = text(t2Text, FS);
    const p = el({ width: 90, ...FS }, [b, t2]);
    for (const n of [p, b, bt, t2]) setAlign(n, 'left');
    const calls = [];
    const res = run(p, calls);
    const t2b = res.nodes.get(t2);
    assert.ok(t2b);
    assertLines(t2b, [[16.5, 0, 41.25], [0, 24.75, 82.5], [0, 49.5, 41.25]], 'h3 t2');
    assert.equal(res.nodes.get(p).h, 74.25);
    const split = splitPartsFromCalls(calls, t2Text);
    assert.ok(split, 'split fragments recombine');
    assert.equal(split.prefix + split.remainder, t2Text);
    assert.equal(split.prefix, 'alpha ');
    assert.equal(split.remainder, 'beta\ngamma delta');
  }
});

// ---------------------------------------------------------------------------
// production engine wrappers: createJsLayout / createLayoutEngine
// ---------------------------------------------------------------------------

test('M1404 engine wrapper: createJsLayout and createLayoutEngine split like layoutTree', () => {
  const build = () => {
    const t1 = text('把叠成小山的图案搬进卡槽，', FS);
    const bt = text('三张一样', FS);
    const b = el({ display: 'inline', ...FS }, [bt]);
    const t2 = text(TAGLINE_TAIL, FS);
    const p = el({ width: 540, ...FS }, [t1, b, t2]);
    for (const n of [p, t1, b, bt, t2]) setAlign(n, 'center');
    return { p, t1, b, bt, t2 };
  };
  const viewport = { width: 800, height: 600 };

  {
    const tree = build();
    const js = createJsLayout({ getStyleRecord: (n) => n.record, measureTextRun: makeMeasurer() });
    const res = js.layoutTree(tree.p, { viewport });
    assert.equal(res.source, 'js');
    assertLines(res.nodes.get(tree.t2), [[262.5, 0, 270], [255, 24.75, 30]], 'createJsLayout t2');
    assert.equal(res.nodes.get(tree.p).h, 49.5);
    assert.equal(js.getStats().layoutPasses, 1);
  }

  {
    const tree = build();
    const engine = createLayoutEngine({
      getStyleRecord: (n) => n.record,
      measureTextRun: makeMeasurer(),
    });
    const r1 = engine.layoutTree(tree.p, { viewport });
    assertLines(r1.nodes.get(tree.t2), [[262.5, 0, 270], [255, 24.75, 30]], 'engine r1 t2');
    assert.equal(r1.nodes.get(tree.p).h, 49.5);
    assert.equal(engine.getStats().layoutPasses, 1);

    // Unchanged inputs still hit the result cache (extra split measurements
    // are deterministic and do not break reuse).
    const r2 = engine.layoutTree(tree.p, { viewport });
    assert.equal(r2, r1, 'cache hit on unchanged split layout');
    assert.equal(engine.getStats().layoutPasses, 1);
    assert.equal(engine.getStats().cacheHits, 1);

    // Style mutation (container width 540 -> 320) dirties the cache and the
    // recomputed split fills the new remaining width 65 with 4 CJK chars (60).
    writeStyleF32(tree.p.record, STYLE_U32.WIDTH_U + 1, 320);
    const r3 = engine.layoutTree(tree.p, { viewport });
    assert.notEqual(r3, r1, 'width change invalidates the cache');
    assert.notEqual(r3.nodes, r1.nodes);
    assert.equal(engine.getStats().layoutPasses, 2);
    assertLines(r3.nodes.get(tree.t2), [[257.5, 0, 60], [40, 24.75, 240]], 'engine r3 t2');
    assert.equal(r3.nodes.get(tree.p).h, 49.5);
    assert.deepEqual(engine.getLayoutBox(tree.t2).lines, r3.nodes.get(tree.t2).lines);
    assert.equal(engine.layoutBoxes().get(tree.t2).w, r3.nodes.get(tree.t2).w);

    // Text content mutation dirties the cache and the split follows the new
    // characters.
    tree.t2.text = '就消掉。地形会越来越陡';
    const r4 = engine.layoutTree(tree.p, { viewport });
    assert.notEqual(r4, r3, 'text change invalidates the cache');
    assert.equal(engine.getStats().layoutPasses, 3);
    assertLines(r4.nodes.get(tree.t2), [[257.5, 0, 60], [107.5, 24.75, 105]], 'engine r4 t2');
    assert.equal(r4.nodes.get(tree.p).h, 49.5);

    // Structural change (extra inline child) dirties the cache too.
    const extra = el({ display: 'inline', ...FS }, [text('尾', FS)]);
    setAlign(extra, 'center');
    tree.p.children.push(extra);
    const r5 = engine.layoutTree(tree.p, { viewport });
    assert.notEqual(r5, r4, 'structural change invalidates the cache');
    assert.equal(engine.getStats().layoutPasses, 4);
    assert.ok(r5.nodes.has(extra), 'new inline child laid out');

    // Explicit dirtyNodes forces a fresh pass as well.
    const r6 = engine.layoutTree(tree.p, { viewport, dirtyNodes: [tree.p] });
    assert.notEqual(r6, r5, 'dirtyNodes forces a fresh pass');
    assert.equal(engine.getStats().layoutPasses, 5);
  }
});

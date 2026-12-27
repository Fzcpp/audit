import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, layout, charMeasurer } from './helpers.mjs';
import { STYLE_U32, TEXT_ALIGN, writeStyleU32 } from '../../src/air-contracts/style-contract.mjs';

function rect(res, node) {
  const b = res.nodes.get(node);
  return b ? [b.x, b.y, b.w, b.h] : null;
}

const ALIGN_MAP = { center: TEXT_ALIGN.CENTER, right: TEXT_ALIGN.RIGHT, end: TEXT_ALIGN.END, justify: TEXT_ALIGN.JUSTIFY, left: TEXT_ALIGN.LEFT };

function setAlign(node, align) {
  writeStyleU32(node.record, STYLE_U32.TEXT_ALIGN, ALIGN_MAP[align]);
}

// Min-content probe via a 'min-content 1fr' grid track (M605 G2 pattern):
// the second item's x equals the track width = widest unbreakable piece.
function minContentOf(value) {
  const m = charMeasurer(10, 20);
  const t = text(value);
  const b = el({ width: 5, height: 5 });
  const grid = el({ display: 'grid', width: 400 }, [t, b]);
  const root = el({ width: 400 }, [grid]);
  const res = layout(root, {
    measureTextRun: m,
    getGridStyle: (n) => (n === grid ? { gridTemplateColumns: 'min-content 1fr', justifyContent: 'start' } : null),
  });
  return res.nodes.get(b).x;
}

// ---------------------------------------------------------------------------
// M817-1/R2 (P1-1): text-align settles per PHYSICAL line. Wrapped lines of
// unequal width must offset by their own line frame, not by one box-uniform
// dx. Discriminating case: 'hello world foo' in 100px wraps to 50/90 lines —
// a uniform shift (widest line at dx) leaves line 1 at 5, the correct
// per-line centre puts it at 25.
// ---------------------------------------------------------------------------

test('text-align center: single text line is centered in the container', () => {
  const t = text('AB');
  const root = el({ width: 100 }, [t]);
  setAlign(t, 'center'); setAlign(root, 'center');
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  const tb = res.nodes.get(t);
  assert.ok(tb);
  // 'AB' = 20px wide in a 100px container -> centered at x=40.
  assert.equal(tb.x, 40);
  assert.equal(tb.lines[0].x, 40);
});

test('text-align right: single text line is right-aligned', () => {
  const t = text('AB');
  const root = el({ width: 100 }, [t]);
  setAlign(t, 'right'); setAlign(root, 'right');
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  const tb = res.nodes.get(t);
  assert.ok(tb);
  assert.equal(tb.x, 80);
});

test('text-align center: unequal wrapped lines center PER LINE (P1-1)', () => {
  // 'hello world foo' at 10px/char in 100px: line1 'hello' (50), line2
  // 'world foo' (90). Per-line centre: [25,50] / [5,90]. A box-uniform dx
  // (from the 90px widest extent) would give [[5,50],[5,90]].
  const t = text('hello world foo');
  const root = el({ width: 100 }, [t]);
  setAlign(root, 'center');
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  const tb = res.nodes.get(t);
  assert.ok(tb);
  assert.equal(tb.lines.length, 2);
  assert.deepEqual(tb.lines.map((l) => [l.x, l.w]), [[25, 50], [5, 90]]);
  // Box refit covers both shifted line frames.
  assert.equal(tb.x, 5);
  assert.equal(tb.w, 90);
});

test('text-align right: unequal wrapped lines right-align PER LINE (P1-1)', () => {
  const t = text('hello world foo');
  const root = el({ width: 100 }, [t]);
  setAlign(root, 'right');
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  const tb = res.nodes.get(t);
  assert.ok(tb);
  // dx per line: line1 free 50 -> x=50; line2 free 10 -> x=10. Uniform dx
  // from widest extent would give [[10,50],[10,90]].
  assert.deepEqual(tb.lines.map((l) => [l.x, l.w]), [[50, 50], [10, 90]]);
  assert.equal(tb.x, 10);
});

test('text-align justify: single-node wrapped lines stretch from line frames (P1-1)', () => {
  // 'hello world foo' in 100px justify: non-last line1 stretches to the
  // full 100px container width; last line2 stays 90. Pre-fix code did
  // nothing here (no collapsedSpace items -> [[0,50],[0,90]]).
  const t = text('hello world foo');
  const root = el({ width: 100 }, [t]);
  setAlign(root, 'justify');
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  const tb = res.nodes.get(t);
  assert.ok(tb);
  assert.deepEqual(tb.lines.map((l) => [l.x, l.w]), [[0, 100], [0, 90]]);
  assert.equal(tb.w, 100);
});

test('text-align center: inline-block + text line centers the whole line', () => {
  const ib = el({ display: 'inline-block', width: 20, height: 20 });
  const t = text('AB');
  const root = el({ width: 100 }, [ib, t]);
  setAlign(t, 'center'); setAlign(root, 'center');
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  // Line used = 20 + 20 = 40 -> dx = 30.
  assert.deepEqual(rect(res, ib), [30, 0, 20, 20]);
  const tb = res.nodes.get(t);
  assert.equal(tb.x, 50);
});

test('text-align unset (left default): line stays at the inline start', () => {
  const t = text('AB');
  const root = el({ width: 100 }, [t]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  assert.equal(res.nodes.get(t).x, 0);
});

test('text-align center: host-aligned line box passes through (no double offset)', () => {
  // Host measurer already centres inside maxWidth (line x = 40).
  const measure = (input) => {
    const contentW = input.text.length * 10;
    const maxW = Number.isFinite(input.maxWidth) ? input.maxWidth : null;
    const x = maxW !== null ? (maxW - contentW) / 2 : 0;
    return { width: maxW !== null ? maxW : contentW, height: 20, lines: [{ x, y: 0, w: contentW, h: 20 }] };
  };
  const t = text('AB');
  const root = el({ width: 100 }, [t]);
  setAlign(t, 'center'); setAlign(root, 'center');
  const res = layout(root, { measureTextRun: measure });
  const tb = res.nodes.get(t);
  assert.ok(tb);
  // Host already centred: line stays at 40 (engine must not add another 40).
  assert.equal(tb.lines[0].x, 40);
});

// ---------------------------------------------------------------------------
// M817-2/R2 (P1-2): kinsoku attachment, correct direction only.
// - A word STARTING with a prohibit-start/end char merges LEFT (space
//   included): 'AB · CD' piece 'AB ·'; 'bar (foo' piece 'bar (foo'.
// - A word ENDING with a prohibit-start char does NOT absorb the next
//   word: 'hello. world' breaks legally at the space (min-content 60 =
//   'hello.', not the merged 120).
// - U+00B7 (fruit-ninja separator) is in FALLBACK_PROHIBIT_START.
// ---------------------------------------------------------------------------

test('kinsoku P1-2: word ending in prohibit-start breaks legally at the space', () => {
  // 'hello. world' at 60px: clean break -> [60,50]. The removed pass-1
  // merge inflated this to a hard-split [60,60] and min-content 120.
  const t = text('hello. world');
  const root = el({ width: 60 }, [t]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  const tb = res.nodes.get(t);
  assert.ok(tb);
  assert.deepEqual(tb.lines.map((l) => l.w), [60, 50]);
  assert.equal(minContentOf('hello. world'), 60);
});

test('kinsoku P1-2: middot-starting word merges left (U+00B7, fruit-ninja separator)', () => {
  // '·' starts a word here, so it (with its preceding space) merges into
  // 'AB' -> unbreakable piece 'AB ·' (40px). Min-content must be 40, not
  // 20 ('AB' and '·' as separate pieces). Without the merge, min-content
  // is 20 and the wrapper can strand '·' at a line start.
  assert.equal(minContentOf('AB · CD'), 40);
});

test('kinsoku P1-2: middot-glued word keeps piece together when wrapping', () => {
  // 'AB· CD': 'AB·' is one word (30px); it must not leave a dangling
  // piece behind. At width 30 the piece fits exactly on line 1.
  const t = text('AB· CD');
  const root = el({ width: 30 }, [t]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  const tb = res.nodes.get(t);
  assert.ok(tb);
  assert.deepEqual(tb.lines.map((l) => l.w), [30, 20]);
});

test('kinsoku P1-2: prohibit-end-starting word merges left', () => {
  // '(foo' starts with '(' (FALLBACK_PROHIBIT_END): piece is 'bar (foo'
  // (80px). Min-content must be 80, not 40 ('(foo' alone). Deleting the
  // merge drops this to 40.
  assert.equal(minContentOf('bar (foo baz'), 80);
});

test('kinsoku: plain words still break at spaces (attachment is narrow)', () => {
  const t = text('hello world');
  const root = el({ width: 100 }, [t]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  const tb = res.nodes.get(t);
  assert.ok(tb);
  assert.equal(tb.lines.length, 2);
  assert.deepEqual(tb.lines.map((l) => l.w), [50, 50]);
  assert.equal(minContentOf('hello world'), 50);
});

// ---------------------------------------------------------------------------
// M817-3: CJK narrow text must not break per-character in a flex column
// (fruit-ninja mobile mode-card names). A flex item whose content is a
// single CJK word ('经典') must keep its min-content width; the flex base
// must be the full word, not 1 char.
// ---------------------------------------------------------------------------

test('flex: CJK label keeps full word width as flex base (no per-char break)', () => {
  const label = text('经典');
  const child = el({}, [label]);
  const root = el({ display: 'flex', flexDirection: 'row', width: 100, height: 40 }, [child]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  const box = res.nodes.get(label);
  assert.ok(box);
  // '经典' = 2 chars * 10 = 20px, one line.
  assert.equal(box.lines.length, 1);
  assert.deepEqual([box.x, box.y, box.w, box.h], [0, 0, 20, 20]);
});

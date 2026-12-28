import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, layout, makeStyle } from './helpers.mjs';
import { STYLE_U32, TEXT_ALIGN, writeStyleU32 } from '../../src/air-contracts/style-contract.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';

// M1437: deterministic real layoutText measurer (space 0.28em, lowercase
// 0.5em, uppercase 0.62em, digits 0.55em, CJK/full-width 1em).
const WS_NAMES = ['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line', 'pre-wrap'];
function makeRealMeasurer() {
  const calls = [];
  const fn = (input) => {
    calls.push(input);
    const style = input.style || {};
    const sizePx = Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 16;
    const lineHeightPx = Number.isFinite(style.lineHeight) && style.lineHeight > 0 ? style.lineHeight : 20;
    const ta = style.textAlign;
    const textAlign = ta === TEXT_ALIGN.CENTER ? 'center'
      : (ta === TEXT_ALIGN.RIGHT || ta === TEXT_ALIGN.END) ? 'right' : 'left';
    const wsRaw = style.whiteSpace;
    const whiteSpace = typeof wsRaw === 'string'
      ? (wsRaw === 'break-spaces' ? 'pre-wrap' : wsRaw)
      : (WS_NAMES[wsRaw] || 'normal');
    const mw = Number.isFinite(input.maxWidth) ? input.maxWidth : input.availableWidth;
    const r = layoutText({
      text: String(input.text ?? ''),
      font: { sizePx },
      letterSpacing: Number.isFinite(style.letterSpacing) ? style.letterSpacing : 0,
      lineHeightPx,
      whiteSpace,
      textAlign,
      ...(Number.isFinite(mw) && mw >= 0 ? { maxWidth: mw } : {}),
      metricsProvider: {
        getAdvance: (face, cp) => {
          if (cp >= 0x2e80) return face.sizePx;
          if (cp === 0x20) return face.sizePx * 0.28;
          if (cp >= 0x41 && cp <= 0x5a) return face.sizePx * 0.62;
          if (cp >= 0x30 && cp <= 0x39) return face.sizePx * 0.55;
          return face.sizePx * 0.5;
        },
        getMetrics: () => ({ ascentPx: 0.88 * sizePx, descentPx: 0.12 * sizePx, lineGapPx: 0 }),
        getKern: () => 0,
      },
    });
    return {
      width: r.width,
      height: r.height,
      lines: r.lines.map((l) => ({ x: l.x, y: l.y, w: l.width, h: l.height })),
    };
  };
  fn.calls = calls;
  return fn;
}
const S16 = 16;
const SP = S16 * 0.28;
const LOW = S16 * 0.5;
const CJK = S16;
const LH = Math.fround(19.2);
// CSS2.1 §10.8.1 strut metrics for the default 16px / f32 19.2 StyleRecord:
// strut ascent = (LH - 16)/2 + 0.8*16 = 14.400000381469727, descent
// 4.800000381469727. A 20px empty inline-block baseline (bottom margin edge)
// sets shared ascent 20, so its line box = 20 + strut descent =
// 24.800000381469727; a lone 10px inline-block gets descent 4.8 from the
// strut -> baseline y = 14.400000381469727 - 10 = 4.400000381469727.
const STRUT_ASC_16 = (LH - 16) / 2 + 16 * 0.8;
const STRUT_DESC_16 = LH - STRUT_ASC_16;
const IB20_LINE = 20 + STRUT_DESC_16;
const approx = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;
const FS20 = { fontSize: 16, lineHeight: 20 };
function runLen(s, sizePx = 16) {
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp >= 0x2e80) w += sizePx;
    else if (cp === 0x20) w += sizePx * 0.28;
    else if (cp >= 0x41 && cp <= 0x5a) w += sizePx * 0.62;
    else if (cp >= 0x30 && cp <= 0x39) w += sizePx * 0.55;
    else w += sizePx * 0.5;
  }
  return w;
}

function rect(res, node) {
  const b = res.nodes.get(node);
  return b ? [b.x, b.y, b.w, b.h] : null;
}

// ---------------------------------------------------------------------------
// Whitespace-only text nodes: skip collapsible whitespace in block/flex/grid
// ---------------------------------------------------------------------------

test('block: leading whitespace before #game-canvas does not push it to y=24', () => {
  const lead = text('\n  ');
  const canvas = el({ width: 1000, height: 900 });
  const root = el({ width: 1000 }, [lead, canvas]);
  const res = layout(root);
  assert.equal(res.nodes.has(lead), false);
  assert.deepEqual(rect(res, canvas), [0, 0, 1000, 900]);
  assert.equal(res.nodes.get(root).h, 900);
});

test('block: whitespace text nodes between block children add no line height', () => {
  const a = el({ height: 30 });
  const ws1 = text('\n  ');
  const ws2 = text('   ');
  const b = el({ height: 20 });
  const root = el({ width: 200 }, [ws1, a, ws2, b, text('\n')]);
  const measureTextRun = makeRealMeasurer();
  const res = layout(root, { measureTextRun });
  assert.equal(res.nodes.has(ws1), false);
  assert.equal(res.nodes.has(ws2), false);
  assert.deepEqual(rect(res, a), [0, 0, 200, 30]);
  assert.deepEqual(rect(res, b), [0, 30, 200, 20]);
  assert.equal(res.nodes.get(root).h, 50);
  assert.equal(measureTextRun.calls.length, 0);
  assert.equal(res.stats.measuredTextNodes, 0);
});

test('block: container with only whitespace text has zero height and no text box', () => {
  const ws = text(' \n\t ');
  const root = el({ width: 100 }, [ws]);
  const res = layout(root);
  assert.equal(res.nodes.has(ws), false);
  assert.equal(res.nodes.get(root).h, 0);
});

test('grid: whitespace text nodes between items do not occupy grid cells (3-column mode grid)', () => {
  const b1 = el({ height: 84 });
  const b2 = el({ height: 84 });
  const b3 = el({ height: 84 });
  const ws1 = text('\n        ');
  const ws2 = text('\n        ');
  const ws3 = text('\n        ');
  const ws4 = text('\n      ');
  const root = el({ display: 'grid', width: 720 }, [ws1, b1, ws2, b2, ws3, b3, ws4]);
  const measureTextRun = makeRealMeasurer();
  const res = layout(root, {
    measureTextRun,
    getGridStyle: (n) => (n === root ? { gridTemplateColumns: 'repeat(3, 1fr)', columnGap: 12 } : null),
  });
  assert.deepEqual(rect(res, b1), [0, 0, 232, 84]);
  assert.deepEqual(rect(res, b2), [244, 0, 232, 84]);
  assert.deepEqual(rect(res, b3), [488, 0, 232, 84]);
  assert.equal(res.nodes.get(root).h, 84);
  for (const ws of [ws1, ws2, ws3, ws4]) assert.equal(res.nodes.has(ws), false);
  assert.equal(measureTextRun.calls.length, 0);
});

test('grid: white-space pre whitespace node is preserved and occupies a cell', () => {
  const ws = text(' ', { whiteSpace: 'pre' });
  const btn = el({ height: 30 });
  const root = el({ display: 'grid', width: 100 }, [ws, btn]);
  const measureTextRun = makeRealMeasurer();
  const res = layout(root, {
    measureTextRun,
    getGridStyle: (n) => (n === root ? { gridTemplateColumns: 'repeat(2, 1fr)' } : null),
  });
  assert.deepEqual(rect(res, ws), [0, 0, SP, LH]);
  assert.deepEqual(rect(res, btn), [50, 0, 50, 30]);
  assert.equal(res.nodes.get(root).h, 30);
});

test('flex row: whitespace text nodes are not flex items and do not add gap', () => {
  const a = el({ width: 50, height: 20 });
  const b = el({ width: 50, height: 20 });
  const ws1 = text('\n  ');
  const ws2 = text('\n  ');
  const ws3 = text('\n');
  const root = el({ display: 'flex', width: 300, gapX: 10 }, [ws1, a, ws2, b, ws3]);
  const measureTextRun = makeRealMeasurer();
  const res = layout(root, { measureTextRun });
  assert.deepEqual(rect(res, a), [0, 0, 50, 20]);
  assert.deepEqual(rect(res, b), [60, 0, 50, 20]);
  assert.equal(res.nodes.get(root).h, 20);
  for (const ws of [ws1, ws2, ws3]) assert.equal(res.nodes.has(ws), false);
  assert.equal(measureTextRun.calls.length, 0);
});

test('flex column: whitespace text nodes do not add stray items or height', () => {
  const a = el({ height: 20 });
  const b = el({ height: 30 });
  const ws1 = text('\n    ');
  const ws2 = text('\n    ');
  const root = el({ display: 'flex', flexDirection: 'column', width: 200, gapY: 5 }, [ws1, a, ws2, b]);
  const res = layout(root);
  assert.deepEqual(rect(res, a), [0, 0, 200, 20]);
  assert.deepEqual(rect(res, b), [0, 25, 200, 30]);
  assert.equal(res.nodes.get(root).h, 55);
  assert.equal(res.nodes.has(ws1), false);
  assert.equal(res.nodes.has(ws2), false);
});

test('flex: white-space pre whitespace node stays as a flex item', () => {
  const ws = text('  ', { whiteSpace: 'pre' });
  const a = el({ width: 50, height: 20 });
  const root = el({ display: 'flex', width: 300 }, [ws, a]);
  const measureTextRun = makeRealMeasurer();
  const res = layout(root, { measureTextRun });
  assert.deepEqual(rect(res, ws), [0, 0, 2 * SP, LH]);
  assert.deepEqual(rect(res, a), [2 * SP, 0, 50, 20]);
  assert.equal(res.nodes.get(root).h, 20);
});

// ---------------------------------------------------------------------------
// Inline formatting: preserve meaningful spacing between inline siblings
// ---------------------------------------------------------------------------

test('inline: whitespace between inline siblings collapses to a single space item', () => {
  const a = el({ display: 'inline-block', width: 20, height: 20 });
  const ws1 = text(' \n ');
  const ws2 = text('   ');
  const b = el({ display: 'inline-block', width: 20, height: 20 });
  const root = el({ width: 300 }, [a, ws1, ws2, b]);
  const measureTextRun = makeRealMeasurer();
  const res = layout(root, { measureTextRun });
  // a/b (20x20 empty inline-blocks) baseline = bottom margin edge 20; the
  // space text line (LH at fs16) ascent = STRUT_ASC_16 14.4...; shared ascent
  // 20 -> space y = 20 - 14.400000381469727 = 5.599999618530273; line height =
  // 20 + strut descent 4.800000381469727 = 24.800000381469727; a/b stay y 0.
  assert.deepEqual(rect(res, a), [0, 0, 20, 20]);
  assert.deepEqual(rect(res, ws1), [20, 20 - STRUT_ASC_16, SP, LH]);
  assert.equal(res.nodes.has(ws2), false);
  assert.deepEqual(rect(res, b), [20 + SP, 0, 20, 20]);
  assert.equal(res.nodes.get(root).h, IB20_LINE);
  // The real host measures the collapsed space plus flanked probes
  // ('X X' / 'X'); the surviving space box is the flanked advance.
  assert.ok(measureTextRun.calls.length >= 1, `space probes ${measureTextRun.calls.length}`);
  assert.ok(measureTextRun.calls.some((c) => c.text === ' ' || c.text === 'X X'), 'collapsed space measured');
});

test('inline: leading and trailing whitespace around a single inline sibling are dropped', () => {
  const lead = text(' \n ');
  const a = el({ display: 'inline-block', width: 20, height: 20 });
  const trail = text('\n  ');
  const root = el({ width: 200 }, [lead, a, trail]);
  const measureTextRun = makeRealMeasurer();
  const res = layout(root, { measureTextRun });
  assert.equal(res.nodes.has(lead), false);
  assert.equal(res.nodes.has(trail), false);
  // Single 20px inline-block line: baseline 20 + strut descent 4.8000003815
  // = 24.800000381469727 (default 16/19.2 line box includes the strut).
  assert.deepEqual(rect(res, a), [0, 0, 20, 20]);
  assert.equal(res.nodes.get(root).h, IB20_LINE);
  assert.equal(measureTextRun.calls.length, 0);
});

test('inline: whitespace between text and inline sibling is preserved as one space', () => {
  const t = text('foo');
  const ws = text(' \n ');
  const ib = el({ display: 'inline-block', width: 20, height: 20 });
  const root = el({ width: 300 }, [t, ws, ib]);
  const measureTextRun = makeRealMeasurer();
  const res = layout(root, { measureTextRun });
  // ib (20x20 empty inline-block) baseline = bottom margin edge 20; text 'foo'
  // and space line (LH, fs16) ascent = STRUT_ASC_16 14.4... -> shared ascent
  // 20, text/space y = 20 - 14.400000381469727 = 5.599999618530273; line box
  // = 20 + strut descent 4.800000381469727 = IB20_LINE; ib y = 0.
  assert.deepEqual(rect(res, t), [0, 20 - STRUT_ASC_16, runLen('foo'), LH]);
  assert.deepEqual(rect(res, ws), [runLen('foo'), 20 - STRUT_ASC_16, SP, LH]);
  assert.deepEqual(rect(res, ib), [runLen('foo') + SP, 0, 20, 20]);
  assert.equal(res.nodes.get(root).h, IB20_LINE);
});

test('block boundaries: whitespace adjacent to a block child is dropped and the inline run flushes', () => {
  const a = el({ display: 'inline-block', width: 20, height: 20 });
  const ws1 = text(' \n ');
  const blk = el({ width: 50, height: 30 });
  const ws2 = text(' \n ');
  const tail = el({ display: 'inline-block', width: 20, height: 20 });
  const root = el({ width: 200 }, [a, ws1, blk, ws2, tail]);
  const measureTextRun = makeRealMeasurer();
  const res = layout(root, { measureTextRun });
  assert.equal(res.nodes.has(ws1), false);
  assert.equal(res.nodes.has(ws2), false);
  // Run 1 (a 20x20 inline-block) line height = 20 + strut descent 4.8... =
  // IB20_LINE 24.8...; the 50x30 block then starts at 24.800000381469727 and
  // ends at 54.800000381469727; run 2 (tail 20x20 inline-block) line height
  // IB20_LINE pushes root to 54.8... + 24.8... = 79.60000076293945.
  assert.deepEqual(rect(res, a), [0, 0, 20, 20]);
  assert.deepEqual(rect(res, blk), [0, IB20_LINE, 50, 30]);
  assert.deepEqual(rect(res, tail), [0, IB20_LINE + 30, 20, 20]);
  assert.equal(res.nodes.get(root).h, IB20_LINE + 30 + IB20_LINE);
  assert.equal(measureTextRun.calls.length, 0);
});

test('white-space pre / pre-wrap / break-spaces keep whitespace-only nodes in block flow', () => {
  const measureTextRun = makeRealMeasurer();

  const preNode = text(' \n ', { ...FS20, whiteSpace: 'pre' });
  const rootPre = el({ width: 200 }, [preNode]);
  const resPre = layout(rootPre, { measureTextRun });
  // pre keeps both hard lines: 2 lines at 20px, widest line one space.
  assert.deepEqual(rect(resPre, preNode), [0, 0, SP, 40]);
  assert.equal(resPre.nodes.get(rootPre).h, 40);

  const preWrapNode = text('\n ', { ...FS20, whiteSpace: 'pre-wrap' });
  const rootPreWrap = el({ width: 200 }, [preWrapNode]);
  const resPreWrap = layout(rootPreWrap, { measureTextRun });
  assert.deepEqual(rect(resPreWrap, preWrapNode), [0, 0, SP, 40]);

  const breakRec = makeStyle({ fontSize: 16, lineHeight: 20 });
  writeStyleU32(breakRec, STYLE_U32.WHITE_SPACE, 5);
  const breakNode = { type: 'text', text: '  ', record: breakRec };
  const rootBreak = el({ width: 200 }, [breakNode]);
  const resBreak = layout(rootBreak, { measureTextRun });
  assert.deepEqual(rect(resBreak, breakNode), [0, 0, 2 * SP, 20]);
});

test('white-space nowrap / pre-line still treat whitespace-only nodes as collapsible', () => {
  for (const wsMode of ['nowrap', 'pre-line']) {
    const ws = text('\n  ', { whiteSpace: wsMode });
    const blk = el({ height: 10 });
    const root = el({ width: 100 }, [ws, blk]);
    const res = layout(root);
    assert.equal(res.nodes.has(ws), false, `${wsMode} whitespace node must be skipped`);
    assert.deepEqual(rect(res, blk), [0, 0, 100, 10]);
    assert.equal(res.nodes.get(root).h, 10);
  }
});

// ---------------------------------------------------------------------------
// Inline wrap: container width injected into measureTextRun; host lines used
// ---------------------------------------------------------------------------

test('inline wrap: measureTextRun receives container content width and multi-line result is used', () => {
  const calls = [];
  const measureTextRun = (input) => {
    calls.push(input);
    if (input.text === 'long text here') {
      return {
        width: 100,
        height: 40,
        lines: [
          { x: 0, y: 0, w: 100, h: 20 },
          { x: 0, y: 20, w: 80, h: 20 },
        ],
      };
    }
    return { width: input.text.length * 10, height: 20 };
  };
  const t = text('long text here');
  const ib = el({ display: 'inline-block', width: 30, height: 20 });
  const root = el({ width: 100 }, [t, ib]);
  const res = layout(root, { measureTextRun });
  const tb = res.nodes.get(t);
  assert.deepEqual([tb.x, tb.y, tb.w, tb.h], [0, 0, 100, 40]);
  assert.deepEqual(tb.lines, [
    { x: 0, y: 0, w: 100, h: 20 },
    { x: 0, y: 20, w: 80, h: 20 },
  ]);
  // 80 + 30 > 100: the inline-block wraps below the two-line text block
  // (text box 40 high). Its own line gets baseline 20 + strut descent
  // 4.800000381469727 = IB20_LINE 24.800000381469727 -> root.h = 40 + IB20_LINE
  // = 64.80000038146973; ib.y stays 40.
  assert.deepEqual(rect(res, ib), [0, 40, 30, 20]);
  assert.equal(res.nodes.get(root).h, 40 + IB20_LINE);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].maxWidth, 100);
  assert.equal(calls[0].availableWidth, 100);
});

test('inline wrap: item after a multi-line text run continues on the last line when it fits', () => {
  const measureTextRun = (input) => {
    if (input.text === 'wrapped') {
      return {
        width: 100,
        height: 40,
        lines: [
          { x: 0, y: 0, w: 100, h: 20 },
          { x: 0, y: 20, w: 60, h: 20 },
        ],
      };
    }
    return { width: input.text.length * 10, height: 20 };
  };
  const t = text('wrapped');
  const ib = el({ display: 'inline-block', width: 30, height: 10 });
  const ib2 = el({ display: 'inline-block', width: 20, height: 10 });
  const root = el({ width: 100 }, [t, ib, ib2]);
  const res = layout(root, { measureTextRun });
  assert.deepEqual(rect(res, ib), [60, 20, 30, 10]);
  // ib2 wraps to a new line at y = 40 (multi-line text bottom). Line 2 holds
  // only the 10px empty inline-block: strut ascent 14.400000381469727 >
  // its ascent 10 -> dy = 4.400000381469727 -> y = 44.400000381469727; line
  // box = strut LH 19.200000762939453 -> root.h = 40 + LH = 59.2...
  assert.deepEqual(rect(res, ib2), [0, 40 + (STRUT_ASC_16 - 10), 20, 10]);
  assert.equal(res.nodes.get(root).h, 40 + LH);
});

test('inline wrap: padded container passes content width as maxWidth', () => {
  const t = text('打砖块打砖块打砖块打', FS20); // 10 CJK * 16 = 160 > 120 content
  const root = el({ width: 140, padding: 10, boxSizing: 'border-box' }, [t]);
  const measureTextRun = makeRealMeasurer();
  const res = layout(root, { measureTextRun });
  const tb = res.nodes.get(t);
  // 120px content fits 7 CJK (112px); remaining 3 (48px) wrap to line 2.
  assert.deepEqual([tb.x, tb.y, tb.w, tb.h], [10, 10, 7 * CJK, 40]);
  assert.deepEqual(tb.lines, [
    { x: 10, y: 10, w: 7 * CJK, h: 20 },
    { x: 10, y: 30, w: 3 * CJK, h: 20 },
  ]);
  assert.equal(measureTextRun.calls[0].maxWidth, 120);
  assert.equal(res.nodes.get(root).h, 60);
});

// ---------------------------------------------------------------------------
// Inline wrap: line-break fallback when host ignores maxWidth / returns 1 line
// ---------------------------------------------------------------------------

test('fallback wrap: overlong single-line result breaks at word boundaries', () => {
  // 'hello world' (84.48) fits 100 on one line with real advances; at 60px
  // it must break at the space into hello/world.
  const t = text('hello world', FS20);
  const root = el({ width: 60 }, [t]);
  const measureTextRun = makeRealMeasurer();
  const res = layout(root, { measureTextRun });
  const tb = res.nodes.get(t);
  assert.deepEqual([tb.x, tb.y, tb.w, tb.h], [0, 0, runLen('hello'), 40]);
  assert.deepEqual(tb.lines, [
    { x: 0, y: 0, w: runLen('hello'), h: 20 },
    { x: 0, y: 20, w: runLen('world'), h: 20 },
  ]);
  assert.equal(res.nodes.get(root).h, 40);
  assert.equal(measureTextRun.calls[0].text, 'hello world');
  assert.equal(measureTextRun.calls[0].maxWidth, 60);
});

test('fallback wrap: multiple words pack greedily and drop the trailing space at breaks', () => {
  // 'aa bb' = 16 + 4.48 + 16 = 36.48 fits 40; adding ' cc' (56.96) does not.
  const t = text('aa bb cc', FS20);
  const root = el({ width: 40 }, [t]);
  const res = layout(root, { measureTextRun: makeRealMeasurer() });
  const tb = res.nodes.get(t);
  assert.deepEqual([tb.w, tb.h], [runLen('aa bb'), 40]);
  assert.deepEqual(tb.lines, [
    { x: 0, y: 0, w: runLen('aa bb'), h: 20 },
    { x: 0, y: 20, w: runLen('cc'), h: 20 },
  ]);
});

test('fallback wrap: long unbroken word is hard-split at the container width', () => {
  // 10 lowercase * 8 = 80 in 50px: emergency break after 6 chars (48px).
  const t = text('abcdefghij', FS20);
  const root = el({ width: 50 }, [t]);
  const res = layout(root, { measureTextRun: makeRealMeasurer() });
  const tb = res.nodes.get(t);
  assert.deepEqual([tb.w, tb.h], [6 * LOW, 40]);
  assert.deepEqual(tb.lines, [
    { x: 0, y: 0, w: 6 * LOW, h: 20 },
    { x: 0, y: 20, w: 4 * LOW, h: 20 },
  ]);
  assert.equal(res.nodes.get(root).h, 40);
});

test('fallback wrap: CJK text breaks between characters without spaces', () => {
  // 6 CJK * 16 = 96 in 50px: 3 per line (48px), never 5+1 under uniform fake.
  const t = text('打砖块打砖块', FS20);
  const root = el({ width: 50 }, [t]);
  const res = layout(root, { measureTextRun: makeRealMeasurer() });
  const tb = res.nodes.get(t);
  assert.deepEqual([tb.w, tb.h], [3 * CJK, 40]);
  assert.deepEqual(tb.lines, [
    { x: 0, y: 0, w: 3 * CJK, h: 20 },
    { x: 0, y: 20, w: 3 * CJK, h: 20 },
  ]);
});

test('fallback wrap: pre-wrap preserves hard newlines and splits them into lines', () => {
  const t = text('ab\ncd', { ...FS20, whiteSpace: 'pre-wrap' });
  const root = el({ width: 30 }, [t]);
  const res = layout(root, { measureTextRun: makeRealMeasurer() });
  const tb = res.nodes.get(t);
  assert.deepEqual([tb.w, tb.h], [2 * LOW, 40]);
  assert.deepEqual(tb.lines, [
    { x: 0, y: 0, w: 2 * LOW, h: 20 },
    { x: 0, y: 20, w: 2 * LOW, h: 20 },
  ]);
});

test('fallback wrap: nowrap and pre never soft-wrap an overlong run', () => {
  for (const wsMode of ['nowrap', 'pre']) {
    const t = text('abcdefghij', { ...FS20, whiteSpace: wsMode });
    const root = el({ width: 50 }, [t]);
    const res = layout(root, { measureTextRun: makeRealMeasurer() });
    const tb = res.nodes.get(t);
    assert.deepEqual([tb.w, tb.h], [10 * LOW, 20], `${wsMode} must stay single-line`);
    assert.deepEqual(tb.lines, [{ x: 0, y: 0, w: 10 * LOW, h: 20 }]);
    assert.equal(res.nodes.get(root).h, 20);
  }
});

test('inline wrap after inline sibling: wrapped lines 2..N anchor at container start and fit (fallback)', () => {
  // The real host breaks 'aa <17 b>' at 100px into 'aa' on the remainder
  // line and the whole 17-b word (136px at 0.5em) overflowing on line 2
  // (a long word wider than the container is never split by layoutText's
  // greedy breaker). Line frames therefore anchor at the container start
  // from line 2 on; only line 1 sits after the icon. The old fake (10px)
  // split the word into 100+70 fitting lines — pin the difference.
  const ib = el({ display: 'inline-block', width: 30, height: 20 });
  const t = text('aa bbbbbbbbbbbbbbbbb', FS20);
  const root = el({ width: 100 }, [ib, t]);
  const res = layout(root, { measureTextRun: makeRealMeasurer() });
  assert.deepEqual(rect(res, ib), [0, 0, 30, 20]);
  const tb = res.nodes.get(t);
  assert.equal(tb.lines.length, 2);
  assert.ok(approx(tb.lines[0].x, 30) && approx(tb.lines[0].w, runLen('aa')), `line1 ${JSON.stringify(tb.lines)}`);
  assert.ok(approx(tb.lines[1].x, 0) && approx(tb.lines[1].w, 17 * LOW), `line2 ${JSON.stringify(tb.lines)}`);
  const line1 = tb.lines[0];
  assert.ok(line1.x >= 30, 'line 1 must start after the preceding inline-block');
  assert.equal(res.nodes.get(root).h, 40);
});

test('inline wrap after inline sibling: host multi-line lines 2..N anchor at container start and fit', () => {
  const measureTextRun = (input) => {
    if (input.text === 'wrapped label') {
      return {
        width: 95,
        height: 40,
        lines: [
          { x: 0, y: 0, w: 50, h: 20 },
          { x: 0, y: 20, w: 95, h: 20 },
        ],
      };
    }
    return { width: input.text.length * 10, height: 20 };
  };
  const ib = el({ display: 'inline-block', width: 30, height: 20 });
  const t = text('wrapped label');
  const tail = el({ display: 'inline-block', width: 20, height: 10 });
  const root = el({ width: 100 }, [ib, t, tail]);
  const res = layout(root, { measureTextRun });
  assert.deepEqual(rect(res, ib), [0, 0, 30, 20]);
  const tb = res.nodes.get(t);
  assert.deepEqual(tb.lines, [
    { x: 30, y: 0, w: 50, h: 20 },
    { x: 0, y: 20, w: 95, h: 20 },
  ]);
  for (const line of tb.lines) {
    assert.ok(line.x >= 0 && line.x + line.w <= 100, `line ${JSON.stringify(line)} must fit in 100px container`);
  }
  assert.deepEqual([tb.x, tb.y, tb.w, tb.h], [30, 0, 95, 40]);
  // tail wraps below the 40px multi-line text box; lone 10px inline-block on
  // line 2: strut ascent 14.400000381469727 - 10 = 4.400000381469727 ->
  // tail.y = 44.400000381469727; line 2 = strut LH -> root.h = 40 + LH.
  assert.deepEqual(rect(res, tail), [0, 40 + (STRUT_ASC_16 - 10), 20, 10]);
  assert.equal(res.nodes.get(root).h, 40 + LH);
});

function rectsOverlap(a, b) {
  return a[0] < b[0] + b[2] && b[0] < a[0] + a[2] && a[1] < b[1] + b[3] && b[1] < a[1] + a[3];
}

test('tall inline-block: wrapped lines 2..N start below the item (fallback, 30x40)', () => {
  const ib = el({ display: 'inline-block', width: 30, height: 40 });
  const t = text('aa bbbbbbbbbbbbbbbbb', FS20);
  const root = el({ width: 100 }, [ib, t]);
  const res = layout(root, { measureTextRun: makeRealMeasurer() });
  assert.deepEqual(rect(res, ib), [0, 0, 30, 40]);
  const tb = res.nodes.get(t);
  assert.equal(tb.lines.length, 2);
  assert.ok(approx(tb.lines[0].x, 30) && approx(tb.lines[0].w, runLen('aa')), `line1 ${JSON.stringify(tb.lines[0])}`);
  assert.ok(approx(tb.lines[1].x, 0) && approx(tb.lines[1].w, 17 * LOW), `line2 ${JSON.stringify(tb.lines[1])}`);
  const ibR = rect(res, ib);
  for (const line of tb.lines) {
    assert.ok(!rectsOverlap([line.x, line.y, line.w, line.h], ibR), `line ${JSON.stringify(line)} must not overlap the inline-block`);
  }
  assert.ok(tb.lines[1].y >= 40, 'wrapped line 2 must start at or below the inline-block bottom');
  assert.equal(res.nodes.get(root).h, 60);
});

test('slightly tall icon: 20x20 icon beside 18px line-height label pushes wrapped lines below the icon', () => {
  const icon = el({ display: 'inline-block', width: 20, height: 20 });
  const label = text('aa bbbbbbbbbbbbbbbbb', { fontSize: 14, lineHeight: 18 });
  const root = el({ width: 120 }, [icon, label]);
  const res = layout(root, { measureTextRun: makeRealMeasurer() });
  assert.deepEqual(rect(res, icon), [0, 0, 20, 20]);
  const tb = res.nodes.get(label);
  // At 14px: 'aa' = 14, the 17-b word = 119 (fits 120, overflows the
  // 100px remainder after the icon, so it lands whole on line 2).
  assert.equal(tb.lines.length, 2);
  assert.ok(approx(tb.lines[0].x, 20) && approx(tb.lines[0].w, 2 * 14 * 0.5), `line1 ${JSON.stringify(tb.lines)}`);
  assert.ok(approx(tb.lines[1].x, 0) && approx(tb.lines[1].w, 17 * 14 * 0.5), `line2 ${JSON.stringify(tb.lines)}`);
  const iconR = rect(res, icon);
  for (const line of tb.lines) {
    assert.ok(!rectsOverlap([line.x, line.y, line.w, line.h], iconR), `line ${JSON.stringify(line)} must not overlap the icon`);
  }
  assert.equal(res.nodes.get(root).h, 38);
});

test('tall inline-block: host multi-line wrapped lines start below the item and tail continues after', () => {
  const measureTextRun = (input) => {
    if (input.text === 'wrapped label') {
      return {
        width: 95,
        height: 40,
        lines: [
          { x: 0, y: 0, w: 50, h: 20 },
          { x: 0, y: 20, w: 95, h: 20 },
        ],
      };
    }
    return { width: input.text.length * 10, height: 20 };
  };
  const ib = el({ display: 'inline-block', width: 30, height: 40 });
  const t = text('wrapped label');
  const tail = el({ display: 'inline-block', width: 20, height: 10 });
  const root = el({ width: 100 }, [ib, t, tail]);
  const res = layout(root, { measureTextRun });
  assert.deepEqual(rect(res, ib), [0, 0, 30, 40]);
  const tb = res.nodes.get(t);
  assert.deepEqual([tb.x, tb.y, tb.w, tb.h], [30, 0, 95, 60]);
  assert.deepEqual(tb.lines, [
    { x: 30, y: 0, w: 50, h: 20 },
    { x: 0, y: 40, w: 95, h: 20 },
  ]);
  const ibR = rect(res, ib);
  for (const line of tb.lines) {
    assert.ok(!rectsOverlap([line.x, line.y, line.w, line.h], ibR), `line ${JSON.stringify(line)} must not overlap the inline-block`);
    assert.ok(line.x >= 0 && line.x + line.w <= 100, `line ${JSON.stringify(line)} must fit in 100px container`);
  }
  // Text box h = 60 (line 2 pushed below the 40px tall inline-block). tail
  // wraps to line 2 at y = 60: strut ascent 14.400000381469727 - 10 =
  // 4.400000381469727 -> y = 64.400000381469727; line 2 = strut LH ->
  // root.h = 60 + LH = 79.20000076293945.
  assert.deepEqual(rect(res, tail), [0, 60 + (STRUT_ASC_16 - 10), 20, 10]);
  assert.equal(res.nodes.get(root).h, 60 + LH);
});

test('fallback wrap: no measureTextRun uses the deterministic estimate and wraps', () => {
  const t = text('abcdefgh', { fontSize: 16, lineHeight: 20 });
  const root = el({ width: 40 }, [t]);
  const res = layout(root);
  const tb = res.nodes.get(t);
  assert.deepEqual([tb.x, tb.y, tb.w, tb.h], [0, 0, 40, 40]);
  assert.deepEqual(tb.lines, [
    { x: 0, y: 0, w: 40, h: 20 },
    { x: 0, y: 20, w: 24, h: 20 },
  ]);
  assert.equal(res.nodes.get(root).h, 40);
  assert.equal(res.stats.measuredTextNodes, 0);
});

test('M1437 real metrics: mixed CJK+Latin wraps where the uniform fake would not', () => {
  // 'ab中文cd' = 64px with real advances: fits 70px on one line. The old
  // uniform 10px fake measured 60px and would also fit — so use 62px,
  // where real metrics must wrap (64 > 62) but the fake would not (60 <= 62).
  const m = makeRealMeasurer();
  const t = text('ab中文cd', FS20);
  const root = el({ width: 62 }, [t]);
  const res = layout(root, { measureTextRun: m });
  const tb = res.nodes.get(t);
  assert.equal(tb.lines.length, 2, 'real 64px run must wrap at 62px');
  for (const line of tb.lines) {
    assert.ok(line.x >= 0 && line.x + line.w <= 62 + 1e-9, `line ${JSON.stringify(line)} fits 62`);
  }
  const totalW = tb.lines[0].w + tb.lines[1].w;
  assert.ok(approx(totalW, runLen('ab中文cd')), `sum of fragment widths ${totalW}`);
});

test('M1437 real metrics: collapsed space advance is 0.28em, not the 10px fake width', () => {
  const m = makeRealMeasurer();
  const a = el({ display: 'inline-block', width: 20, height: 20 });
  const ws = text(' \n ');
  const b = el({ display: 'inline-block', width: 20, height: 20 });
  const root = el({ width: 300 }, [a, ws, b]);
  const res = layout(root, { measureTextRun: m });
  // Same line as the 20px inline-block case: shared ascent 20 (bottom margin
  // edge), line 20 + strut descent 4.800000381469727 = IB20_LINE; space text
  // line ascent STRUT_ASC_16 -> y = 20 - 14.400000381469727 = 5.5999996.
  assert.deepEqual(rect(res, a), [0, 0, 20, 20]);
  assert.deepEqual(rect(res, ws), [20, 20 - STRUT_ASC_16, SP, LH]);
  assert.deepEqual(rect(res, b), [20 + SP, 0, 20, 20]);
  assert.ok(!approx(SP, 10), 'space advance must differ from the uniform fake');
});

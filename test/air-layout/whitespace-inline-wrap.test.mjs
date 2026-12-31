import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, layout, makeStyle } from './helpers.mjs';
import { STYLE_U32, TEXT_ALIGN, writeStyleU32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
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

// ---------------------------------------------------------------------------
// Inline formatting: preserve meaningful spacing between inline siblings
// ---------------------------------------------------------------------------

test('inline: leading and trailing whitespace around a single inline sibling are dropped', () => {
  const lead = text(' \n ');
  const a = el({ display: 'inline-block', width: 20, height: 20 });
  const trail = text('\n  ');
  const root = el({ width: 200 }, [lead, a, trail]);
  const measureTextRun = makeRealMeasurer();
  const res = layout(root, { measureTextRun });
  assert.equal(res.nodes.has(lead), false);
  assert.equal(res.nodes.has(trail), false);
  assert.deepEqual(rect(res, a), [0, 0, 20, 20]);
  assert.equal(res.nodes.get(root).h, 20);
  assert.equal(measureTextRun.calls.length, 0);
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
  assert.deepEqual(rect(res, a), [0, 0, 20, 20]);
  assert.deepEqual(rect(res, blk), [0, 20, 50, 30]);
  assert.deepEqual(rect(res, tail), [0, 50, 20, 20]);
  assert.equal(res.nodes.get(root).h, 70);
  assert.equal(measureTextRun.calls.length, 0);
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

// ---------------------------------------------------------------------------
// Inline wrap: line-break fallback when host ignores maxWidth / returns 1 line
// ---------------------------------------------------------------------------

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

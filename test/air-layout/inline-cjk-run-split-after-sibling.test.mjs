import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, layout, charMeasurer } from './helpers.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';
import { STYLE_U32, TEXT_ALIGN, writeStyleF32, writeStyleU32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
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

// ---------------------------------------------------------------------------
// (b) long t2 fills line-1 remainder then full-width continuation lines
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// (c) multiple inline siblings followed by text (+ trailing sibling)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// (d) English words break at spaces, never mid-word
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// (f) white-space: nowrap never splits
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// production engine wrapper: createLayoutEngine
// ---------------------------------------------------------------------------

test('M1404 engine wrapper: createLayoutEngine splits like layoutTree and caches like engine.mjs', () => {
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

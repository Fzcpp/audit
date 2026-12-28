// M740: fruit-ninja B1 (.title-slash zero-height collapse + viewport-sized
// ::after) and B7 (text-overflow: ellipsis on mode sub-lines).
// B1 root cause pinned here: an empty non-replaced inline element with a
// definite declared width/height collapsed to 0x0 in block inline runs
// (CSS2 width/height ignore applied even with no content to size around),
// collapsing its absolutely-positioned containing block with it. Flex/grid
// items were already correct (blockified). B7: ellipsis truncation in
// single-line nowrap clipping boxes with an explicit host declaration.
import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, layout, charMeasurer, makeStyle } from './helpers.mjs';
import { LAYOUT_SPEC } from '../../src/air-layout/js-layout.mjs';

function rect(box) {
  return box ? [box.x, box.y, box.w, box.h] : null;
}

// CSS2.1 §10.8.1 metrics at default StyleRecord line-height f32 19.2:
// strut ascent = (lh-fs)/2 + 0.8*fs (fs16 -> 14.400000381469727, fs40 ->
// 21.600000381469727); charMeasurer(10, 20) text line 20 at fs16 -> ascent
// 14.8, descent 5.2. Empty display:inline boxes with no in-flow line boxes
// use their content bottom edge as baseline (offset = declared height).
const STRUT_LH = Math.fround(19.2);
const STRUT_ASC_16 = (STRUT_LH - 16) / 2 + 16 * 0.8;
const STRUT_DESC_16 = STRUT_LH - STRUT_ASC_16;
const STRUT_ASC_40 = (STRUT_LH - 40) / 2 + 40 * 0.8;
const TXT_ASC_16 = (20 - 16) / 2 + 16 * 0.8;
const TXT_DESC_16 = 20 - TXT_ASC_16;

test('M740 B1: empty sized inline span keeps declared size in a block line', () => {
  const a = el({ display: 'inline' }, [text('AA')]);
  const slash = el({ display: 'inline', width: 50, height: 10 });
  const b = el({ display: 'inline' }, [text('BB')]);
  const root = el({ width: 800, fontSize: 40 }, [a, slash, b]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  // fs40 root strut ascent = (19.2 - 40)/2 + 0.8*40 = 21.600000381469727;
  // inline text spans have inner line 20 (fs16) -> baseline offset 14.8;
  // 10px empty slash baseline = bottom edge 10. Shared ascent 21.6, descent =
  // max(strut -2.4, text 5.2) = 5.2 -> line box 26.800000381469726;
  // a/b y = 21.6 - 14.8 = 6.800000381469726, slash y = 21.6 - 10 = 11.6...
  assert.deepEqual(rect(res.nodes.get(a)), [0, STRUT_ASC_40 - TXT_ASC_16, 20, 20]);
  assert.deepEqual(rect(res.nodes.get(slash)), [20, STRUT_ASC_40 - 10, 50, 10]);
  assert.deepEqual(rect(res.nodes.get(b)), [70, STRUT_ASC_40 - TXT_ASC_16, 20, 20]);
  assert.equal(res.nodes.get(root).h, STRUT_ASC_40 + TXT_DESC_16);
});

test('M740 B1: empty inline slash in flex-centred title row keeps size and centres cross-axis', () => {
  const a = el({ display: 'inline' }, [text('AA')]);
  const slash = el({ display: 'inline', width: 50, height: 10 });
  const b = el({ display: 'inline' }, [text('BB')]);
  const root = el(
    { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10, width: 800, fontSize: 40 },
    [a, slash, b],
  );
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  assert.deepEqual(rect(res.nodes.get(a)), [355, 0, 20, 20]);
  assert.deepEqual(rect(res.nodes.get(slash)), [375, 5, 50, 10]);
  assert.deepEqual(rect(res.nodes.get(b)), [425, 0, 20, 20]);
});

test('M740 B1: relative inline slash sizes its absolute ::after containing block', () => {
  const slash = el({ display: 'inline', position: 'relative', width: 50, height: 10 });
  const root = el({ width: 800, fontSize: 40 }, [
    el({ display: 'inline' }, [text('AA')]),
    slash,
    el({ display: 'inline' }, [text('BB')]),
  ]);
  const pseudoStyle = makeStyle({ position: 'absolute', left: 3, top: 2, right: 3, bottom: 2 });
  const res = layout(root, {
    measureTextRun: charMeasurer(10, 20),
    getPseudoStyle: (n, p) => (n === slash && p === '::after' ? pseudoStyle : null),
    getPseudoContent: () => '',
  });
  // Same fs40 line as above: 10px empty slash baseline = bottom edge 10 ->
  // slash y = strutAscent 21.6 - 10 = 11.6...; the absolute ::after resolves
  // against the slash padding box (top inset 2) -> after.y = slash.y + 2.
  const slashY = STRUT_ASC_40 - 10;
  assert.deepEqual(rect(res.nodes.get(slash)), [20, slashY, 50, 10]);
  const after = res.pseudos.get(slash)?.get('::after');
  assert.deepEqual(rect(after), [23, slashY + 2, 44, 6]);
});

test('M740 B1 control: absolute pseudo in a relative block host already resolved against the host', () => {
  const host = el({ position: 'relative', width: 200, height: 80 });
  const root = el({ width: 800 }, [host]);
  const pseudoStyle = makeStyle({ position: 'absolute', left: 3, top: 2, right: 3, bottom: 2 });
  const res = layout(root, {
    measureTextRun: charMeasurer(10, 20),
    getPseudoStyle: (n, p) => (n === host && p === '::after' ? pseudoStyle : null),
    getPseudoContent: () => '',
  });
  assert.deepEqual(rect(res.nodes.get(host)), [0, 0, 200, 80]);
  const after = res.pseudos.get(host)?.get('::after');
  assert.deepEqual(rect(after), [3, 2, 194, 76]);
});

test('M740 B1: non-empty inline still ignores declared width/height (M579 rule intact)', () => {
  const span = el({ display: 'inline', width: 999, height: 999 }, [text('AA')]);
  const root = el({ width: 800 }, [span]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  assert.deepEqual(rect(res.nodes.get(span)), [0, 0, 20, 20]);
  assert.equal(res.nodes.get(root).h, 20);
});

test('M740 B1: empty inline declared size participates in shrink-to-fit intrinsic width', () => {
  const span = el({ display: 'inline', width: 50, height: 12 });
  const ib = el({ display: 'inline-block' }, [span]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  // ib's inline run contains the 12px-high empty inline span: strut ascent
  // 14.400000381469727, span baseline = content bottom edge 12 -> span y =
  // 2.400000381469727; inner line height = strut 19.200000762939453. ib auto
  // height = 19.200000762939453 and its baseline = that line's baseline
  // 14.400000381469727 -> outer line y = 0, root.h = 19.200000762939453.
  assert.deepEqual(rect(res.nodes.get(ib)), [0, 0, 50, STRUT_LH]);
  assert.deepEqual(rect(res.nodes.get(span)), [0, STRUT_ASC_16 - 12, 50, 12]);
});

test('M740 B1: empty inline with only width advances siblings; only height grows the line', () => {
  const wide = el({ display: 'inline', width: 50 });
  const tall = el({ display: 'inline', height: 30 });
  const b = el({ display: 'inline' }, [text('BB')]);
  const root = el({ width: 800 }, [wide, tall, b]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  // Empty inline boxes: wide baseline = content bottom 0, tall baseline =
  // content bottom 30; text span b baseline ascent 14.8 (h 20, desc 5.2);
  // strut 14.4/4.8. Shared ascent = max(14.4, 0, 30, 14.8) = 30, descent =
  // max(4.8, 0, 0, 5.2) = 5.2 -> line 35.2. wide.y = 30 - 0 = 30; tall.y =
  // 30 - 30 = 0; b.y = 30 - 14.8 = 15.2; root.h = 30 + 5.2 = 35.2.
  assert.deepEqual(rect(res.nodes.get(wide)), [0, 30, 50, 0]);
  assert.deepEqual(rect(res.nodes.get(tall)), [50, 0, 0, 30]);
  assert.equal(res.nodes.get(root).h, 30 + TXT_DESC_16);
});

test('M740 B1: empty inline declared width honours box-sizing and min-width', () => {
  const bb = el({ display: 'inline', width: 50, boxSizing: 'border-box', padding: 5 });
  const cb = el({ display: 'inline', width: 50, padding: 5 });
  const clamped = el({ display: 'inline', width: 50, minWidth: 80 });
  const root = el({ width: 800 }, [bb, cb, clamped]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  assert.equal(res.nodes.get(bb).w, 50);
  assert.equal(res.nodes.get(cb).w, 60);
  assert.equal(res.nodes.get(clamped).w, 80);
});

test('M740 B1: tall empty inline joins the line box; declared baseline aligns its bottom edge', () => {
  const make = () => {
    const slash = el({ display: 'inline', width: 50, height: 10 });
    const root = el({ width: 800 }, [el({ display: 'inline' }, [text('AA')]), slash]);
    return { slash, root };
  };
  const t1 = make();
  const r1 = layout(t1.root, { measureTextRun: charMeasurer(10, 20) });
  assert.equal(r1.nodes.get(t1.slash).h, 10);
  assert.equal(r1.nodes.get(t1.root).h, 20);

  const t2 = make();
  const r2 = layout(t2.root, {
    measureTextRun: charMeasurer(10, 20),
    getVerticalAlign: (n) => (n === t2.slash ? 'baseline' : null),
  });
  // Shared line baseline = text ascent 14.8; the 10px empty inline box
  // baseline = its content bottom edge -> y = 14.8 - 10 = 4.800000000000001.
  assert.deepEqual(rect(r2.nodes.get(t2.slash)), [20, TXT_ASC_16 - 10, 50, 10]);
});

test('M740 B7: nowrap ellipsis truncates to the available width and flags the box', () => {
  const t = text('ABCDEFGHIJ', { whiteSpace: 'nowrap' });
  const root = el({ width: 60, overflow: 'hidden', whiteSpace: 'nowrap' }, [t]);
  const res = layout(root, {
    measureTextRun: charMeasurer(10, 20),
    getTextOverflow: (n) => (n === t ? 'ellipsis' : null),
  });
  const box = res.nodes.get(t);
  assert.equal(box.ellipsis, true);
  assert.deepEqual(rect(box), [0, 0, 60, 20]);
  assert.deepEqual(box.lines.map((l) => [l.x, l.y, l.w, l.h]), [[0, 0, 60, 20]]);
  assert.equal(res.nodes.get(root).h, 20);
});

test('M740 B7: no declaration (clip default) leaves the overflowing line untouched', () => {
  const t = text('ABCDEFGHIJ', { whiteSpace: 'nowrap' });
  const root = el({ width: 60, overflow: 'hidden', whiteSpace: 'nowrap' }, [t]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  const box = res.nodes.get(t);
  assert.equal(box.ellipsis, undefined);
  assert.deepEqual(rect(box), [0, 0, 100, 20]);
});

test('M740 B7: ellipsis declaration without clipping overflow does not truncate', () => {
  const t = text('ABCDEFGHIJ', { whiteSpace: 'nowrap' });
  const root = el({ width: 60, overflow: 'visible', whiteSpace: 'nowrap' }, [t]);
  const res = layout(root, {
    measureTextRun: charMeasurer(10, 20),
    getTextOverflow: (n) => (n === t ? 'ellipsis' : null),
  });
  const box = res.nodes.get(t);
  assert.equal(box.ellipsis, undefined);
  assert.equal(box.w, 100);
});

test('M740 B7: fitting text is untouched; soft-wrap text wraps instead of truncating', () => {
  const fits = text('ABC', { whiteSpace: 'nowrap' });
  const root1 = el({ width: 200, overflow: 'hidden', whiteSpace: 'nowrap' }, [fits]);
  const r1 = layout(root1, {
    measureTextRun: charMeasurer(10, 20),
    getTextOverflow: (n) => (n === fits ? 'ellipsis' : null),
  });
  assert.equal(r1.nodes.get(fits).ellipsis, undefined);
  assert.equal(r1.nodes.get(fits).w, 30);

  const soft = text('ABCDEFGHIJ', { whiteSpace: 'normal' });
  const root2 = el({ width: 60, overflow: 'hidden', whiteSpace: 'normal' }, [soft]);
  const r2 = layout(root2, {
    measureTextRun: charMeasurer(10, 20),
    getTextOverflow: (n) => (n === soft ? 'ellipsis' : null),
  });
  assert.equal(r2.nodes.get(soft).ellipsis, undefined);
  assert.ok(r2.nodes.get(soft).lines.length > 1);
});

test('M740 B7: declaration on an ancestor style field and via options.textOverflow both truncate', () => {
  const t = text('ABCDEFGHIJ', { whiteSpace: 'nowrap' });
  const parent = el(
    { width: 60, overflow: 'hidden', whiteSpace: 'nowrap' },
    [t],
    { style: { textOverflow: 'ellipsis' } },
  );
  t.parentNode = parent;
  const r1 = layout(parent, { measureTextRun: charMeasurer(10, 20) });
  assert.equal(r1.nodes.get(t).ellipsis, true);
  assert.equal(r1.nodes.get(t).w, 60);

  const t2 = text('ABCDEFGHIJ', { whiteSpace: 'nowrap' });
  const root2 = el({ width: 60, overflow: 'hidden', whiteSpace: 'nowrap' }, [t2]);
  const r2 = layout(root2, { measureTextRun: charMeasurer(10, 20), textOverflow: 'ellipsis' });
  assert.equal(r2.nodes.get(t2).ellipsis, true);
  assert.equal(r2.nodes.get(t2).w, 60);
});

test('M740 B7: clip declaration and too-narrow budget leave text intact; flex text truncates too', () => {
  const clipped = text('ABCDEFGHIJ', { whiteSpace: 'nowrap' });
  const root1 = el({ width: 60, overflow: 'hidden', whiteSpace: 'nowrap' }, [clipped]);
  const r1 = layout(root1, {
    measureTextRun: charMeasurer(10, 20),
    getTextOverflow: (n) => (n === clipped ? 'clip' : null),
  });
  assert.equal(r1.nodes.get(clipped).ellipsis, undefined);
  assert.equal(r1.nodes.get(clipped).w, 100);

  const narrow = text('ABCDEFGHIJ', { whiteSpace: 'nowrap' });
  const root2 = el({ width: 5, overflow: 'hidden', whiteSpace: 'nowrap' }, [narrow]);
  const r2 = layout(root2, {
    measureTextRun: charMeasurer(10, 20),
    getTextOverflow: (n) => (n === narrow ? 'ellipsis' : null),
  });
  assert.equal(r2.nodes.get(narrow).ellipsis, undefined);
  assert.equal(r2.nodes.get(narrow).w, 100);

  const flexText = text('ABCDEFGHIJ', { whiteSpace: 'nowrap' });
  const root3 = el({ display: 'flex', width: 60, overflow: 'hidden' }, [flexText]);
  const r3 = layout(root3, {
    measureTextRun: charMeasurer(10, 20),
    getTextOverflow: (n) => (n === flexText ? 'ellipsis' : null),
  });
  assert.equal(r3.nodes.get(flexText).ellipsis, true);
  assert.equal(r3.nodes.get(flexText).w, 60);
});

test('M740: LAYOUT_SPEC documents the empty-inline exception and text-overflow channel', () => {
  assert.match(LAYOUT_SPEC.emptyInlineDeclaredSize, /M740/);
  assert.match(LAYOUT_SPEC.textOverflowVia, /getTextOverflow/);
  assert.match(LAYOUT_SPEC.textOverflowVia, /ellipsis/);
});

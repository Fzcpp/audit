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

test('M740 B1: empty sized inline span keeps declared size in a block line', () => {
  const a = el({ display: 'inline' }, [text('AA')]);
  const slash = el({ display: 'inline', width: 50, height: 10 });
  const b = el({ display: 'inline' }, [text('BB')]);
  const root = el({ width: 800, fontSize: 40 }, [a, slash, b]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  assert.deepEqual(rect(res.nodes.get(a)), [0, 0, 20, 20]);
  assert.deepEqual(rect(res.nodes.get(slash)), [20, 0, 50, 10]);
  assert.deepEqual(rect(res.nodes.get(b)), [70, 0, 20, 20]);
  assert.equal(res.nodes.get(root).h, 20);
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
  assert.deepEqual(rect(res.nodes.get(slash)), [20, 0, 50, 10]);
  const after = res.pseudos.get(slash)?.get('::after');
  assert.deepEqual(rect(after), [23, 2, 44, 6]);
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
  assert.deepEqual(rect(res.nodes.get(ib)), [0, 0, 50, 12]);
  assert.deepEqual(rect(res.nodes.get(span)), [0, 0, 50, 12]);
});

test('M740 B1: empty inline with only width advances siblings; only height grows the line', () => {
  const wide = el({ display: 'inline', width: 50 });
  const tall = el({ display: 'inline', height: 30 });
  const b = el({ display: 'inline' }, [text('BB')]);
  const root = el({ width: 800 }, [wide, tall, b]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  assert.deepEqual(rect(res.nodes.get(wide)), [0, 0, 50, 0]);
  assert.deepEqual(rect(res.nodes.get(tall)), [50, 0, 0, 30]);
  assert.equal(res.nodes.get(root).h, 30);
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
  // Line baseline = text bottom (20); the 10px-tall empty box bottom-aligns there.
  assert.deepEqual(rect(r2.nodes.get(t2.slash)), [20, 10, 50, 10]);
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

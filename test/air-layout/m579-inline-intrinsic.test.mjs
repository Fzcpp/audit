// M579: localized intrinsic-sizing / inline box-property fixes.
// Pins CSS2 §10.3.1 (non-replaced inline ignores width/min/max), §9.4.2
// (vertical margin/padding of non-replaced inline does not affect line-box
// height), CSS Sizing §2 (max-content = widest inline run, not cross-block
// sums) and §5.2 (percentage widths behave as auto in intrinsic sizing).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layout, el, text, charMeasurer } from './helpers.mjs';

// CSS2.1 §10.8.1 strut/text metrics at fs16: default StyleRecord line-height
// f32 19.2 -> strut ascent (LH - 16)/2 + 0.8*16, descent LH - ascent;
// charMeasurer(10, 20) text line 20 at fs16 -> ascent 14.8, descent 5.2.
const STRUT_LH = Math.fround(19.2);
const STRUT_ASC = (STRUT_LH - 16) / 2 + 16 * 0.8;
const STRUT_DESC = STRUT_LH - STRUT_ASC;
const TXT_ASC = (20 - 16) / 2 + 16 * 0.8;

test('M579 F1: inline width does not inflate shrink-to-fit inline-block (px)', () => {
  const inner = el({ width: 50, height: 12 });
  const span = el({ display: 'inline', width: 999, height: 999 }, [inner]);
  const ib = el({ display: 'inline-block' }, [span]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root);
  assert.equal(res.nodes.get(ib).w, 50);
  assert.equal(res.nodes.get(span).w, 50);
  assert.equal(res.nodes.get(span).h, 12);
});

test('M579 F1: inline percentage width does not inflate shrink-to-fit inline-block', () => {
  const inner = el({ width: 50, height: 12 });
  const span = el({ display: 'inline', width: '25%' }, [inner]);
  const ib = el({ display: 'inline-block' }, [span]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root);
  assert.equal(res.nodes.get(ib).w, 50);
  assert.equal(res.nodes.get(span).w, 50);
});

test('M579 F1: inline min/max width and min-height are ignored at placement', () => {
  const inner = el({ width: 50, height: 12 });
  const span = el({ display: 'inline', minWidth: 200, minHeight: 200 }, [inner]);
  const root = el({ width: 800 }, [span]);
  const res = layout(root);
  assert.equal(res.nodes.get(span).w, 50);
  assert.equal(res.nodes.get(span).h, 12);

  const inner2 = el({ width: 50, height: 12 });
  const span2 = el({ display: 'inline', maxWidth: 40 }, [inner2]);
  const root2 = el({ width: 800 }, [span2]);
  const res2 = layout(root2);
  assert.equal(res2.nodes.get(span2).w, 50);
});

test('M579 F2: max-content of mixed block/inline children is the widest run, not the cross-block sum', () => {
  const m = charMeasurer(10, 20);
  const t1 = text('aaaaaa');
  const blk = el({ width: 10, height: 5 });
  const t2 = text('bbbbbb');
  const ib = el({ display: 'inline-block' }, [t1, blk, t2]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root, { measureTextRun: m });
  assert.equal(res.nodes.get(ib).w, 60);
  assert.equal(res.nodes.get(ib).h, 45);
});

test('M579 F2: inline-block siblings separated by a block child do not sum in shrink-to-fit', () => {
  const a = el({ display: 'inline-block', width: 60, height: 10 });
  const blk = el({ width: 10, height: 5 });
  const b = el({ display: 'inline-block', width: 70, height: 10 });
  const ib = el({ display: 'inline-block' }, [a, blk, b]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root);
  assert.equal(res.nodes.get(ib).w, 70);
});

test('M579 F2: min-content grid track uses per-run semantics', () => {
  const m = charMeasurer(10, 20);
  const t1 = text('aaaaaa');
  const blk = el({ width: 10, height: 5 });
  const t2 = text('bbbbbb');
  const item = el({}, [t1, blk, t2]);
  const grid = el({ display: 'grid' }, [item]);
  const ib = el({ display: 'inline-block' }, [grid]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root, {
    measureTextRun: m,
    getGridStyle: (n) => (n === grid ? { gridTemplateColumns: 'min-content' } : null),
  });
  assert.equal(res.nodes.get(grid).w, 60);
  assert.equal(res.nodes.get(ib).w, 60);
});

test('M579 F3: percentage width behaves as auto inside shrink-to-fit intrinsic sizing', () => {
  const m = charMeasurer(10, 20);
  const t = text('aaaaaaaaaa');
  const blk = el({ width: '50%', height: 10 }, [t]);
  const ib = el({ display: 'inline-block' }, [blk]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root, { measureTextRun: m });
  assert.equal(res.nodes.get(ib).w, 100);
  assert.equal(res.nodes.get(blk).w, 50);
});

test('M579 F3 parity: percentage width still resolves against a definite containing block at placement', () => {
  const blk = el({ width: '50%', height: 10 });
  const root = el({ width: 800 }, [blk]);
  const res = layout(root);
  assert.equal(res.nodes.get(blk).w, 400);

  const inner = el({ width: 10, height: 12 });
  const ib = el({ display: 'inline-block', width: '25%', height: 20 }, [inner]);
  const root2 = el({ width: 800 }, [ib]);
  const res2 = layout(root2);
  assert.equal(res2.nodes.get(ib).w, 200);
});

test('M579 F4: inline vertical margins do not affect line-box height or placement', () => {
  const inner = el({ width: 50, height: 12 });
  const span = el({ display: 'inline', marginTop: 30, marginBottom: 25 }, [inner]);
  const after = el({ display: 'inline-block', width: 10, height: 10 });
  const root = el({ width: 800 }, [span, after]);
  const res = layout(root);
  // CSS2.1 §10.8.1 strut: default 16px/19.2 line -> strutAscent
  // (19.2-16)/2 + 0.8*16 = 14.400000381469727, strutDescent 4.800000381469727.
  // span (display:inline, 12px content, no text lines) baseline = inner last
  // line/content bottom edge offset 12; after (10px inline-block) baseline =
  // bottom margin edge 10. Shared ascent 14.400000381469727, descent
  // max(4.800000381469727, 0) -> line box 19.200000762939453; span.y =
  // 14.400000381469727 - 12 = 2.400000381469727; after.y = 14.4... - 10 = 4.4...
  assert.equal(res.nodes.get(root).h, STRUT_LH);
  assert.equal(res.nodes.get(span).y, STRUT_ASC - 12);
  assert.equal(res.nodes.get(after).y, STRUT_ASC - 10);
});

test('M579 F4: inline vertical margins do not push only the inline box within a text run', () => {
  const m = charMeasurer(10, 20);
  const t1 = text('A');
  const inner = el({ width: 50, height: 12 });
  const span = el({ display: 'inline', marginTop: 30 }, [inner]);
  const t2 = text('B');
  const root = el({ width: 800 }, [t1, span, t2]);
  const res = layout(root, { measureTextRun: m });
  // Line has text 'A'/'B' (charMeasurer line 20 at fs16 -> ascent
  // (20-16)/2 + 0.8*16 = 14.8, descent 5.2) and span (inline, 12px content ->
  // baseline content bottom offset 12). Shared ascent 14.8, descent
  // max(strut 4.8, text 5.2) = 5.2 -> line box 20; span.y = 14.8 - 12 = 2.8.
  assert.equal(res.nodes.get(root).h, 20);
  assert.equal(res.nodes.get(span).y, TXT_ASC - 12);
});

test('M579 F4: inline vertical padding does not inflate box or line height; horizontal padding still offsets content', () => {
  const inner = el({ width: 50, height: 12 });
  const span = el({ display: 'inline', paddingTop: 30, paddingBottom: 25, paddingLeft: 6, paddingRight: 4 }, [inner]);
  const root = el({ width: 800 }, [span]);
  const res = layout(root);
  const box = res.nodes.get(span);
  assert.equal(box.w, 60);
  assert.equal(box.h, 12);
  assert.equal(box.contentY, STRUT_ASC - 12);
  assert.equal(box.contentH, 12);
  assert.equal(res.nodes.get(inner).x, 6);
  // span's baseline is its 12px content bottom edge; default 16/19.2 strut
  // ascent 14.400000381469727 -> span.y = 2.400000381469727 (inner rides with
  // the inline box content; vertical padding stays visual overflow), line box
  // height = strut 19.200000762939453 (ascent 14.4 + descent 4.8).
  assert.equal(res.nodes.get(inner).y, STRUT_ASC - 12);
  assert.equal(res.nodes.get(root).h, STRUT_LH);
});

test('M579 F4 parity: inline-block vertical margins still affect the line box', () => {
  const ib = el({ display: 'inline-block', width: 30, height: 12, marginTop: 10, marginBottom: 5 });
  const root = el({ width: 800 }, [ib]);
  const res = layout(root);
  // Margin box height = mt 10 + h 12 + mb 5 = 27; the empty inline-block's
  // baseline is its bottom margin edge (ascent 27, descent 0). Default 16/19.2
  // strut contributes descent 4.800000381469727 -> line box 27 + 4.8000003815
  // = 31.800000381469727; border y = baseline 27 - (h 12 + mb 5) = 10.
  assert.equal(res.nodes.get(root).h, 27 + STRUT_DESC);
  assert.equal(res.nodes.get(ib).y, 10);
});

test('M579 F4 parity: inline horizontal margins still apply', () => {
  const inner = el({ width: 50, height: 12 });
  const span = el({ display: 'inline', marginLeft: 7, marginRight: 3 }, [inner]);
  const ib = el({ display: 'inline-block' }, [span]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root);
  assert.equal(res.nodes.get(ib).w, 60);
  assert.equal(res.nodes.get(span).x, 7);
});

test('M579 guards: percentage heights against indefinite containers stay auto; definite chains resolve', () => {
  const inner = el({ width: 30, height: 12 });
  const ib = el({ display: 'inline-block', width: 60, height: '50%' }, [inner]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root);
  assert.equal(res.nodes.get(ib).h, 12);

  const inner2 = el({ width: 30, height: 12 });
  const ib2 = el({ display: 'inline-block', width: 60, height: '50%' }, [inner2]);
  const mid = el({ height: '50%' }, [ib2]);
  const root2 = el({ width: 800, height: 200 }, [mid]);
  const res2 = layout(root2);
  assert.equal(res2.nodes.get(mid).h, 100);
  assert.equal(res2.nodes.get(ib2).h, 50);
});

test('M579 guards: flex/grid gaps and percentage min-height-indefinite behave per spec', () => {
  const a = el({ width: 60, height: 10 });
  const b = el({ width: 60, height: 10 });
  const c = el({ width: 60, height: 10 });
  const flex = el({ display: 'flex', flexWrap: 'wrap', width: 150, gapX: 10, gapY: 5 }, [a, b, c]);
  const root = el({ width: 800 }, [flex]);
  const res = layout(root);
  assert.equal(res.nodes.get(flex).h, 25);
  assert.equal(res.nodes.get(b).x, 70);
  assert.equal(res.nodes.get(c).y, 15);

  const inner = el({ width: 30, height: 12 });
  const item = el({ width: 40, minHeight: '50%' }, [inner]);
  const col = el({ display: 'flex', flexDirection: 'column' }, [item]);
  const root2 = el({ width: 800 }, [col]);
  const res2 = layout(root2);
  assert.equal(res2.nodes.get(item).h, 12);
});

test('M579 edge: empty inline span with min-width stays zero-sized and layouts stay deterministic', () => {
  const empty = el({ display: 'inline', minWidth: 100 });
  const root = el({ width: 800 }, [empty]);
  const r1 = layout(root);
  assert.equal(r1.nodes.get(empty).w, 0);
  assert.equal(r1.nodes.get(empty).h, 0);
  const r2 = layout(root);
  assert.deepEqual([...r2.nodes.values()], [...r1.nodes.values()]);
});

test('M579 perf guard: 1200-item flex items stay linear (no quadratic intrinsic blowup)', () => {
  const items = [];
  for (let i = 0; i < 1200; i++) items.push(el({ width: 5, height: 5 }));
  const flex = el({ display: 'flex', width: 800 }, items);
  const root = el({ width: 800 }, [flex]);
  const t0 = Date.now();
  const res = layout(root);
  const elapsed = Date.now() - t0;
  assert.equal(res.nodes.get(items[0]).x, 0);
  assert.ok(elapsed < 3000, `flex layout took ${elapsed}ms`);
});

test('M579 perf guard: 400-item min-content grid intrinsic evaluation stays linear', () => {
  const items = [];
  for (let i = 0; i < 400; i++) items.push(el({ width: 5, height: 5 }));
  const grid = el({ display: 'grid' }, items);
  const ib = el({ display: 'inline-block' }, [grid]);
  const root = el({ width: 800 }, [ib]);
  const t0 = Date.now();
  const res = layout(root, {
    getGridStyle: (n) => (n === grid ? { gridTemplateColumns: 'min-content' } : null),
  });
  const elapsed = Date.now() - t0;
  assert.equal(res.nodes.get(grid).w, 5);
  assert.ok(elapsed < 3000, `grid intrinsic took ${elapsed}ms`);
});

// M579 round 2 regressions: blockified flex/grid/abs items keep width/min/max
// in intrinsic contributions (CSS2 §10.3.7 / Grid §12.4.1), and vertical
// padding/border on non-replaced inlines is visual overflow only (§9.4.2).

test('M579 R2: definite grid tracks honor display:inline item width (auto/max-content/min-content, no overlap)', () => {
  for (const tracks of ['auto auto', 'max-content max-content', 'min-content min-content']) {
    const i1 = el({ display: 'inline', width: 100 }, [el({ width: 30, height: 10 })]);
    const i2 = el({ display: 'inline', width: 80 }, [el({ width: 20, height: 10 })]);
    const grid = el({ display: 'grid' }, [i1, i2]);
    const root = el({ width: 400 }, [grid]);
    const res = layout(root, {
      getGridStyle: (n) => (n === grid ? { gridTemplateColumns: tracks, justifyContent: 'start' } : null),
    });
    const b1 = res.nodes.get(i1);
    const b2 = res.nodes.get(i2);
    assert.equal(b1.w, 100, tracks);
    assert.equal(b2.w, 80, tracks);
    assert.equal(b1.x, 0, tracks);
    assert.equal(b2.x, 100, tracks);
    assert.ok(b1.x + b1.w <= b2.x, `${tracks}: tracks must not overlap`);
  }
});

test('M579 R2: shrink-to-fit auto grid honors display:inline item width without overlap', () => {
  const i1 = el({ display: 'inline', width: 100 }, [el({ width: 30, height: 10 })]);
  const i2 = el({ display: 'inline', width: 80 }, [el({ width: 20, height: 10 })]);
  const grid = el({ display: 'grid', width: 50 }, [i1, i2]);
  const root = el({ width: 400 }, [grid]);
  const res = layout(root, {
    getGridStyle: (n) => (n === grid ? { gridTemplateColumns: 'auto auto', justifyContent: 'start' } : null),
  });
  const b1 = res.nodes.get(i1);
  const b2 = res.nodes.get(i2);
  assert.equal(b1.w, 100);
  assert.equal(b2.w, 80);
  assert.equal(b2.x, 100);
  assert.ok(b1.x + b1.w <= b2.x);
});

test('M579 R2: inline-flex width auto keeps blockified display:inline item width as flex base', () => {
  const inner = el({ width: 30, height: 12 });
  const item = el({ display: 'inline', width: 150 }, [inner]);
  const iflex = el({ display: 'inline-flex' }, [item]);
  const root = el({ width: 800 }, [iflex]);
  const res = layout(root);
  assert.equal(res.nodes.get(iflex).w, 150);
  assert.equal(res.nodes.get(item).w, 150);
  assert.equal(res.nodes.get(iflex).h, 12);
});

test('M579 R2: inline-flex column honors display:inline item width in intrinsic and cross sizing', () => {
  const inner = el({ width: 30, height: 12 });
  const item = el({ display: 'inline', width: 150 }, [inner]);
  const iflex = el({ display: 'inline-flex', flexDirection: 'column' }, [item]);
  const root = el({ width: 800 }, [iflex]);
  const res = layout(root);
  assert.equal(res.nodes.get(iflex).w, 150);
  assert.equal(res.nodes.get(item).w, 150);
});

test('M579 R2: min-content of a flex container keeps blockified display:inline item width', () => {
  const inner = el({ width: 30, height: 12 });
  const item = el({ display: 'inline', width: 150 }, [inner]);
  const flex = el({ display: 'flex' }, [item]);
  const grid = el({ display: 'grid' }, [flex]);
  const root = el({ width: 400 }, [grid]);
  const res = layout(root, {
    getGridStyle: (n) => (n === grid ? { gridTemplateColumns: 'min-content', justifyContent: 'start' } : null),
  });
  assert.equal(res.nodes.get(grid).w, 400);
  assert.equal(res.nodes.get(flex).w, 150);
  assert.equal(res.nodes.get(item).w, 150);
});

test('M579 R2: abspos display:inline is blockified for min-width', () => {
  const inner = el({ width: 30, height: 10 });
  const abs = el({ display: 'inline', position: 'absolute', left: 0, top: 20, minWidth: 90 }, [inner]);
  const root = el({ position: 'relative', width: 200, height: 100 }, [abs]);
  const res = layout(root);
  assert.equal(res.nodes.get(abs).w, 90);
  assert.equal(res.nodes.get(abs).y, 20);
});

test('M579 R2: inline borderTop does not offset children or overlap following block', () => {
  const inner = el({ display: 'inline-block', width: 50, height: 20 });
  const span = el({ display: 'inline', borderTop: 10 }, [inner]);
  const after = el({ width: 100, height: 30 });
  const root = el({ width: 200 }, [span, after]);
  const res = layout(root);
  const sb = res.nodes.get(span);
  const ib = res.nodes.get(inner);
  const ab = res.nodes.get(after);
  // Inner inline-block 50x20 (empty -> baseline bottom margin edge 20) inside
  // span's inline run: inner line shared ascent 20 (vs default strut 14.4),
  // descent max(strut 4.800000381469727, ib 0) -> line box 24.800000381469727.
  // span inline box baseline = that last line's baseline 20; outer line:
  // span ascent 20, descent 24.8 - 20 = 4.800000381469727; shared ascent 20,
  // descent 4.800000381469727 -> line box 24.800000381469727; span.y = 0;
  // following block after.y = 24.800000381469727; root.h = 24.8... + 30 =
  // 54.800000381469727.
  const ib20Line = 20 + STRUT_DESC;
  assert.equal(sb.y, 0);
  assert.equal(sb.h, ib20Line);
  assert.equal(sb.contentY, 0);
  assert.equal(sb.contentH, ib20Line);
  assert.equal(ib.y, 0);
  assert.equal(ab.y, ib20Line);
  assert.ok(ib.y + ib.h <= ab.y);
  assert.equal(res.nodes.get(root).h, 30 + ib20Line);
});

test('M579 R2: wrapped line after inline borderTop does not overlap preceding line', () => {
  const m = charMeasurer(10, 20);
  const tB = text('B');
  const tAA = text('AA');
  const span = el({ display: 'inline', borderTop: 20 }, [tAA]);
  const tC = text('C');
  const root = el({ width: 25 }, [tB, span, tC]);
  const res = layout(root, { measureTextRun: m });
  const sb = res.nodes.get(span);
  assert.equal(sb.y, 20);
  assert.equal(sb.h, 20);
  assert.equal(sb.contentY, 20);
  assert.equal(sb.contentH, 20);
  assert.equal(res.nodes.get(tAA).y, 20);
  assert.equal(res.nodes.get(tC).y, 40);
  assert.equal(res.nodes.get(root).h, 60);
});

test('M579 R2: inline borderTop/borderBottom and vertical padding stay visual overflow', () => {
  const inner = el({ width: 50, height: 12 });
  const span = el({ display: 'inline', borderTop: 10, borderBottom: 6, paddingTop: 4, paddingBottom: 3, paddingLeft: 5 }, [inner]);
  const after = el({ display: 'inline-block', width: 10, height: 10 });
  const root = el({ width: 200 }, [span, after]);
  const res = layout(root);
  const sb = res.nodes.get(span);
  const ib = res.nodes.get(inner);
  // span (inline, 12px content, no text lines) baseline = content bottom edge
  // offset 12; after (10px inline-block) baseline = bottom margin edge 10.
  // Default 16/19.2 strut ascent 14.400000381469727 -> span.y = ib.y =
  // 2.400000381469727, after.y = 4.400000381469727; line box = strut
  // 19.200000762939453 (descent 4.8 below baseline 14.4). Border/padding stay
  // visual overflow (sb.h 12).
  assert.equal(sb.w, 55);
  assert.equal(sb.h, 12);
  assert.equal(sb.contentY, STRUT_ASC - 12);
  assert.equal(sb.contentH, 12);
  assert.equal(ib.x, 5);
  assert.equal(ib.y, STRUT_ASC - 12);
  assert.equal(ib.w, 50);
  assert.equal(res.nodes.get(after).y, STRUT_ASC - 10);
  assert.equal(res.nodes.get(root).h, STRUT_LH);
});

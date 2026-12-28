// M658/M1505: inline-block baseline / vertical-align alignment, table display
// stub behavior, and float/clear basics.
// M1505 updates expectations to CSS2.1 §10.8.1: every line box carries the
// parent strut (default StyleRecord 16px / f32 19.2 line-height -> strut ascent
// (lh-fs)/2 + 0.8*fs = 14.400000381469727, descent 4.800000381469727); text
// measured by charMeasurer(10, 20) at fs16 has ascent 14.8 / descent 5.2;
// undeclared vertical-align uses the baseline path (inline-block baseline =
// inner last line baseline, else bottom margin edge); explicit baseline
// aligns that box baseline to the shared line baseline; middle aligns the
// margin-box midpoint to parent baseline + x-height/2 (x-height fallback
// 0.5em = 8px); <length>/<percentage>/sub/super use the §10.8.1 offsets.
// DISPLAY values outside the known enum normalize to BLOCK, and M709 table-*
// enum values (9..18) also degrade to BLOCK until the layoutTable mission.
// Table layout and float/clear have no contract slots and stay documented
// stubs (see audit/out/m658-air-layout/report.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layout, el, text, charMeasurer } from './helpers.mjs';

// CSS2.1 §10.8.1 metrics for helpers at default fs16:
const STRUT_LH = Math.fround(19.2); // StyleRecord default LINE_HEIGHT f32 slot
const STRUT_ASC = (STRUT_LH - 16) / 2 + 16 * 0.8;
const STRUT_DESC = STRUT_LH - STRUT_ASC;
const TXT_ASC = (20 - 16) / 2 + 16 * 0.8; // charMeasurer(10, 20): line 20 at fs16
const TXT_DESC = 20 - TXT_ASC;
const X_HEIGHT = 16 * 0.5; // §10.8.1 middle x-height fallback (0.5em)

function lineWithIb(va) {
  const m = charMeasurer(10, 20);
  const t = text('hi');
  const ib = el({ display: 'inline-block', width: 30, height: 10 });
  const root = el({ width: 800 }, [t, ib]);
  const opts = { measureTextRun: m };
  if (va !== undefined) opts.getVerticalAlign = (n) => (n === ib ? va : undefined);
  const res = layout(root, opts);
  return { t, ib, root, res };
}

test('M658: undeclared vertical-align uses the §10.8.1 baseline path', () => {
  const { t, ib, root, res } = lineWithIb(undefined);
  // Shared baseline from text ascent 14.8 (strut ascent 14.4); 10px empty
  // inline-block baseline = bottom margin edge -> y = 14.8 - 10 = 4.8.
  assert.equal(res.nodes.get(ib).y, TXT_ASC - 10);
  assert.equal(res.nodes.get(t).y, 0);
  assert.equal(res.nodes.get(root).h, TXT_ASC + TXT_DESC);
});

test('M658: explicit baseline aligns the inline-block bottom margin edge to the line baseline', () => {
  const { ib, res } = lineWithIb('baseline');
  // shared baseline = text ascent 14.8; 10px empty box baseline = bottom margin
  // edge -> y = 14.8 - 10 = 4.8 (line box max(14.8) + max(5.2, 4.8) = 20).
  assert.equal(res.nodes.get(ib).y, TXT_ASC - 10);
});

test('M658: explicit baseline with top-only text sibling keeps the text at y 0', () => {
  const { t, res } = lineWithIb('baseline');
  assert.equal(res.nodes.get(t).y, 0);
});

test('M658: explicit baseline accounts for vertical margins (margin-box bottom on baseline)', () => {
  const m = charMeasurer(10, 20);
  const t = text('hi');
  const ib = el({ display: 'inline-block', width: 30, height: 10, marginTop: 4, marginBottom: 6 });
  const root = el({ width: 800 }, [t, ib]);
  const res = layout(root, {
    measureTextRun: m,
    getVerticalAlign: (n) => (n === ib ? 'baseline' : undefined),
  });
  // margin-box ascent = mt 4 + h 10 + mb 6 = 20 above the shared baseline ->
  // baseline 20; border y = 20 - (h 10 + mb 6) = 4. Line descent = max(strut
  // 4.800000381469727, text 5.2) = 5.2 -> root.h = 20 + 5.2 = 25.2.
  assert.equal(res.nodes.get(ib).y, 20 - 16);
  assert.equal(res.nodes.get(root).h, 20 + TXT_DESC);
});

test('M658: explicit baseline before the text still aligns to the text bottom', () => {
  const m = charMeasurer(10, 20);
  const ib = el({ display: 'inline-block', width: 30, height: 10 });
  const t = text('hi');
  const root = el({ width: 800 }, [ib, t]);
  const res = layout(root, {
    measureTextRun: m,
    getVerticalAlign: (n) => (n === ib ? 'baseline' : undefined),
  });
  // Same shared baseline 14.8 (text ascent) regardless of item order; empty
  // 10px inline-block baseline = bottom margin edge -> y = 14.8 - 10 = 4.8.
  assert.equal(res.nodes.get(ib).y, TXT_ASC - 10);
  assert.equal(res.nodes.get(t).y, 0);
});

test('M658: explicit baseline without any text falls back to first-item bottom', () => {
  const tall = el({ display: 'inline-block', width: 30, height: 50 });
  const short = el({ display: 'inline-block', width: 30, height: 10 });
  const root = el({ width: 800 }, [tall, short]);
  const res = layout(root, {
    getVerticalAlign: (n) => (n === short ? 'baseline' : undefined),
  });
  // no text item: baseline = first-item bottom (50) -> short y = 50 - 10 = 40
  assert.equal(res.nodes.get(short).y, 40);
  assert.equal(res.nodes.get(tall).y, 0);
});

test('M658: explicit baseline via node and style string fields aligns like the hook', () => {
  const m = charMeasurer(10, 20);
  const t = text('hi');
  const viaNode = el({ display: 'inline-block', width: 30, height: 10 }, [], { verticalAlign: 'baseline' });
  const r1 = layout(el({ width: 800 }, [t, viaNode]), { measureTextRun: m });
  // Shared baseline 14.8; empty 10px inline-block bottom-margin-edge baseline
  // -> y = 14.8 - 10 = 4.8 for both node-field and style-field channels.
  assert.equal(r1.nodes.get(viaNode).y, TXT_ASC - 10);

  const viaStyle = el({ display: 'inline-block', width: 30, height: 10 }, [], { style: { verticalAlign: 'baseline' } });
  const r2 = layout(el({ width: 800 }, [text('hi'), viaStyle]), { measureTextRun: charMeasurer(10, 20) });
  assert.equal(r2.nodes.get(viaStyle).y, TXT_ASC - 10);
});

test('M658: explicit baseline settles per wrapped line', () => {
  const m = charMeasurer(10, 20);
  const t1 = text('hi');
  const ib1 = el({ display: 'inline-block', width: 10, height: 10 });
  const t2 = text('hi');
  const ib2 = el({ display: 'inline-block', width: 10, height: 10 });
  const root = el({ width: 40 }, [t1, ib1, t2, ib2]);
  const res = layout(root, {
    measureTextRun: m,
    getVerticalAlign: (n) => (n === ib1 || n === ib2 ? 'baseline' : undefined),
  });
  // Each line: text ascent 14.8 sets baseline (strut ascent 14.4), line height
  // 14.8 + 5.2 = 20; 10px empty box bottom margin edge -> y = 14.8 - 10 = 4.8.
  // Line 2 starts at 20 -> baseline = 20 + 14.8; ib2.y = baseline - 10.
  assert.equal(res.nodes.get(ib1).y, TXT_ASC - 10);
  assert.equal(res.nodes.get(ib2).y, (TXT_ASC + TXT_DESC) + TXT_ASC - 10);
});

test('M658: explicit baseline on a text item aligns its baseline to the tall inline-block bottom-edge baseline', () => {
  const m = charMeasurer(10, 20);
  const tall = el({ display: 'inline-block', width: 30, height: 50 });
  const t = text('hi');
  const root = el({ width: 800 }, [tall, t]);
  const res = layout(root, {
    measureTextRun: m,
    getVerticalAlign: (n) => (n === t ? 'baseline' : undefined),
  });
  // tall empty inline-block baseline = bottom margin edge 50 (ascent 50,
  // descent 0) sets shared ascent 50; text baseline ascent 14.8 -> y =
  // 50 - 14.8 = 35.2; line descent max(strut 4.8, text 5.2) = 5.2 -> h 55.2.
  assert.equal(res.nodes.get(t).y, 50 - TXT_ASC);
  assert.equal(res.nodes.get(tall).y, 0);
  assert.equal(res.nodes.get(root).h, 50 + TXT_DESC);
});

test('M658: explicit baseline shifts a nested inline-block subtree', () => {
  const m = charMeasurer(10, 20);
  const t = text('hi');
  const child = text('x');
  const ib = el({ display: 'inline-block', width: 40, height: 10 }, [child]);
  const root = el({ width: 800 }, [t, ib]);
  const res = layout(root, {
    measureTextRun: m,
    getVerticalAlign: (n) => (n === ib ? 'baseline' : undefined),
  });
  // ib declares height 10 but has an in-flow text line (h 20 at fs16 ->
  // baseline ascent 14.8): §10.8.1 inline-block baseline is the last inner
  // line baseline = 14.8, equal to the sibling text baseline 14.8 -> y = 0.
  assert.equal(res.nodes.get(ib).y, 0);
  assert.equal(res.nodes.get(child).y, 0);
  assert.equal(res.nodes.get(child).lines[0].y, 0);
});

test('M658: vertical-align top aligns to the line top', () => {
  const { ib, res } = lineWithIb('top');
  assert.equal(res.nodes.get(ib).y, 0);
});

test('M658: vertical-align middle aligns margin-box midpoint with baseline + x-height/2', () => {
  const { ib, root, res } = lineWithIb('middle');
  // §10.8.1 middle: parent baseline 14.8 + x-height/2 (0.5em*16/2 = 4) = 18.8;
  // 10px box midpoint provisional 5 -> dy = 13.8 -> y = 13.8. The shifted box
  // extends to 23.8 > text/strut bottom 20 and expands the line box to 23.8.
  assert.equal(res.nodes.get(ib).y, (TXT_ASC + X_HEIGHT / 2) - 5);
  assert.equal(res.nodes.get(root).h, 10 + ((TXT_ASC + X_HEIGHT / 2) - 5));
});

test('M658: vertical-align bottom aligns to the line bottom', () => {
  const { ib, res } = lineWithIb('bottom');
  assert.equal(res.nodes.get(ib).y, 10);
});

test('M658: vertical-align text-top aligns to the tallest text top', () => {
  const { ib, res } = lineWithIb('text-top');
  assert.equal(res.nodes.get(ib).y, 0);
});

test('M658: vertical-align text-bottom aligns to the tallest text bottom', () => {
  const { ib, res } = lineWithIb('text-bottom');
  assert.equal(res.nodes.get(ib).y, 10);
});

test('M658: length / percentage / sub / super use §10.8.1 offsets; invalid and non-string values use baseline', () => {
  // Shared baseline = text ascent 14.8; 10px empty box baseline offset 10.
  // §10.8.1 <length>/<percentage> raise (positive) or lower the box relative
  // to the parent baseline: y = baseline - raise - baselineOffset.
  // sub/super use the UA fallback relative to parent font-size (0.2em lower /
  // 0.34em higher). Invalid strings and non-string hooks fall back to baseline.
  const cases = [
    ['super', TXT_ASC - 0.34 * 16 - 10],
    ['sub', TXT_ASC + 0.2 * 16 - 10],
    ['50%', TXT_ASC - 0.5 * STRUT_LH - 10], // % of element's own line-height 19.2
    ['10px', TXT_ASC - 10 - 10],
    ['garbage', TXT_ASC - 10],
  ];
  for (const [va, expected] of cases) {
    const { ib, res } = lineWithIb(va);
    assert.equal(res.nodes.get(ib).y, expected, String(va));
  }
  for (const va of [42, null]) {
    const { ib, res } = lineWithIb(va);
    assert.equal(res.nodes.get(ib).y, TXT_ASC - 10, String(va));
  }
});

test('M658: node verticalAlign field and node.style string field are honored', () => {
  const viaNode = lineWithIb(undefined);
  const m2 = charMeasurer(10, 20);
  const t2 = text('hi');
  const ib2 = el({ display: 'inline-block', width: 30, height: 10 }, [], { verticalAlign: 'middle' });
  const r2 = layout(el({ width: 800 }, [t2, ib2]), { measureTextRun: m2 });
  // middle: margin-box midpoint 5 aligns with baseline 14.8 + x-height/2 4 =
  // 18.8 -> y = 13.8.
  assert.equal(r2.nodes.get(ib2).y, (TXT_ASC + X_HEIGHT / 2) - 5);

  const m3 = charMeasurer(10, 20);
  const t3 = text('hi');
  const ib3 = el({ display: 'inline-block', width: 30, height: 10 }, [], { style: { verticalAlign: 'bottom' } });
  const r3 = layout(el({ width: 800 }, [t3, ib3]), { measureTextRun: m3 });
  assert.equal(r3.nodes.get(ib3).y, 10);
  assert.ok(viaNode !== null);
});

test('M658: text item vertical-align shifts only the text box, tall sibling stays', () => {
  const m = charMeasurer(10, 20);
  const tall = el({ display: 'inline-block', width: 30, height: 50 });
  const t = text('hi');
  const root = el({ width: 800 }, [tall, t]);
  const res = layout(root, {
    measureTextRun: m,
    getVerticalAlign: (n) => (n === t ? 'bottom' : undefined),
  });
  // tall (undeclared) baseline = bottom margin edge 50 -> shared baseline
  // ascent 50; strut descent 4.800000381469727 -> line bottom 54.8; text with
  // vertical-align:bottom aligns its margin-box bottom to line bottom:
  // y = 54.800000381469727 - 20 = 34.800000381469727; line height 54.8.
  assert.equal(res.nodes.get(t).y, 50 + STRUT_DESC - 20);
  assert.deepEqual(res.nodes.get(t).lines, [{ x: 30, y: 50 + STRUT_DESC - 20, w: 20, h: 20 }]);
  assert.equal(res.nodes.get(tall).y, 0);
  assert.equal(res.nodes.get(root).h, 50 + STRUT_DESC);
});

test('M658: text item first in line with bottom alignment does not drag later sibling', () => {
  const m = charMeasurer(10, 20);
  const t = text('hi');
  const tall = el({ display: 'inline-block', width: 30, height: 50 });
  const root = el({ width: 800 }, [t, tall]);
  const res = layout(root, {
    measureTextRun: m,
    getVerticalAlign: (n) => (n === t ? 'bottom' : undefined),
  });
  // Bottom-aligning the text to the line bottom (tall bottom-edge baseline 50
  // + strut descent 4.800000381469727 = 54.8) does not move the tall box:
  // t.y = 54.8 - 20 = 34.8, tall.y = 0.
  assert.equal(res.nodes.get(t).y, 50 + STRUT_DESC - 20);
  assert.equal(res.nodes.get(tall).y, 0);
});

test('M658: multiple items with different vertical-align values settle independently', () => {
  const m = charMeasurer(10, 20);
  const t = text('hi');
  const i1 = el({ display: 'inline-block', width: 10, height: 10 });
  const i2 = el({ display: 'inline-block', width: 10, height: 10 });
  const root = el({ width: 800 }, [t, i1, i2]);
  const res = layout(root, {
    measureTextRun: m,
    getVerticalAlign: (n) => (n === i1 ? 'middle' : (n === i2 ? 'bottom' : undefined)),
  });
  // i1 middle: midpoint 5 -> parentMid 14.8 + 4 = 18.8 -> y 13.8; its margin
  // box bottom 23.8 expands the line bottom (vs text bottom 20). i2 bottom
  // aligns margin-box bottom to that final line bottom -> y = 23.8 - 10 = 13.8.
  assert.equal(res.nodes.get(i1).y, (TXT_ASC + X_HEIGHT / 2) - 5);
  assert.equal(res.nodes.get(i2).y, (TXT_ASC + X_HEIGHT / 2) - 5);
  assert.equal(res.nodes.get(t).y, 0);
});

test('M658: middle alignment accounts for vertical margins (margin box centered)', () => {
  const m = charMeasurer(10, 20);
  const t = text('hi');
  const ib = el({ display: 'inline-block', width: 30, height: 10, marginTop: 4, marginBottom: 6 });
  const root = el({ width: 800 }, [t, ib]);
  const res = layout(root, {
    measureTextRun: m,
    getVerticalAlign: (n) => (n === ib ? 'middle' : undefined),
  });
  // margin box: top = y - mt 4, bottom = y + h 10 + mb 6; provisional border
  // y = 4 -> margin box 0..20, midpoint 10. §10.8.1 middle target = parent
  // baseline 14.8 + x-height/2 4 = 18.8 -> dy = 8.8 -> border y = 12.8; margin
  // box bottom 28.8 expands the line box to 28.8.
  assert.equal(res.nodes.get(ib).y, 4 + ((TXT_ASC + X_HEIGHT / 2) - 10));
  assert.equal(res.nodes.get(root).h, 20 + ((TXT_ASC + X_HEIGHT / 2) - 10));
});

test('M658: wrapping puts each line on its own alignment baseline', () => {
  const a = el({ display: 'inline-block', width: 60, height: 10 });
  const b = el({ display: 'inline-block', width: 60, height: 30 });
  const root = el({ width: 100 }, [a, b]);
  const res = layout(root, {
    getVerticalAlign: (n) => (n === b ? 'middle' : undefined),
  });
  // Line 1: 10px empty inline-block baseline bottom edge -> ascent 10 <
  // strut ascent 14.400000381469727 -> shared ascent 14.4, descent 4.8 ->
  // line height 19.200000762939453 (= strut line-height); a.y = 14.4 - 10 =
  // 4.400000381469727. Line 2 baseTop = 19.200000762939453; b middle: margin
  // box midpoint = (lineTop + lineTop + 30)/2; target = baseline
  // (lineTop + 14.400000381469727) + x-height/2 4 -> dy = parentMid - boxMid
  // = 3.4000003814697237 -> b.y = lineTop + dy = 22.600001144409177; margin
  // box bottom expands line 2 to lineTop + 30 + dy = 52.60000114440918.
  const lineTop = STRUT_LH;
  const parentMid = (lineTop + STRUT_ASC) + X_HEIGHT / 2;
  const boxMid = (lineTop + (lineTop + 30)) / 2;
  const dy = parentMid - boxMid;
  assert.equal(res.nodes.get(a).y, STRUT_ASC - 10);
  assert.equal(res.nodes.get(b).y, lineTop + dy);
  assert.equal(res.nodes.get(root).h, lineTop + 30 + dy);
});

test('M658: nested inline container resolves inner alignment recursively', () => {
  const m = charMeasurer(10, 20);
  const inner = el({ display: 'inline-block', width: 20, height: 10 });
  const it = text('x');
  const outer = el({ display: 'inline' }, [it, inner]);
  const root = el({ width: 800 }, [outer]);
  const res = layout(root, {
    measureTextRun: m,
    getVerticalAlign: (n) => (n === inner ? 'bottom' : undefined),
  });
  assert.equal(res.nodes.get(inner).y, 10);
  assert.equal(res.nodes.get(outer).h, 20);
});

test('M658: aligned inline-block shifts its whole subtree', () => {
  const m = charMeasurer(10, 20);
  const t = text('hi');
  const child = text('x');
  const ib = el({ display: 'inline-block', width: 40, height: 10 }, [child]);
  const root = el({ width: 800 }, [t, ib]);
  const res = layout(root, {
    measureTextRun: m,
    getVerticalAlign: (n) => (n === ib ? 'middle' : undefined),
  });
  // middle: margin-box midpoint 5 aligns with baseline 14.8 + x-height/2 4 =
  // 18.8 -> dy = 13.8; shiftRecords carries the nested text subtree along.
  const midY = (TXT_ASC + X_HEIGHT / 2) - 5;
  assert.equal(res.nodes.get(ib).y, midY);
  assert.equal(res.nodes.get(child).y, midY);
  assert.equal(res.nodes.get(child).lines[0].y, midY);
});

test('M658: unknown display value normalizes to block-level flow', () => {
  const cell = el({ display: 99, width: 100, height: 10 });
  const after = el({ width: 50, height: 5 });
  const root = el({ width: 800 }, [cell, after]);
  const res = layout(root);
  assert.equal(res.nodes.get(cell).w, 100);
  assert.equal(res.nodes.get(cell).h, 10);
  // block-level: the following sibling starts below, not beside
  assert.equal(res.nodes.get(after).y, 10);
});

test('M658: negative and fractional unknown display values also normalize to block', () => {
  for (const d of [-1, 1.5, 12345]) {
    const cell = el({ display: d, width: 100, height: 10 });
    const after = el({ width: 50, height: 5 });
    const root = el({ width: 800 }, [cell, after]);
    const res = layout(root);
    assert.equal(res.nodes.get(after).y, 10, String(d));
  }
});

test('M658: CONTENTS display keeps its existing inline-level behavior', () => {
  const m = charMeasurer(10, 20);
  const t = text('hi');
  const cont = el({ display: 'contents', width: 100, height: 10 });
  const root = el({ width: 800 }, [t, cont]);
  const res = layout(root, { measureTextRun: m });
  // CONTENTS is laid out inline-level as a 10px-high box; with no in-flow line
  // boxes its baseline is the bottom content edge -> shared baseline 14.8
  // (text ascent) puts it at y = 14.8 - 10 = 4.8.
  assert.equal(res.nodes.get(cont).y, TXT_ASC - 10);
  assert.equal(res.nodes.get(cont).w, 100);
});

test('M658: float/clear string fields are currently ignored (documented stub)', () => {
  const floated = el({ width: 100, height: 10 }, [], { style: { float: 'left' } });
  const after = el({ width: 50, height: 5 });
  const root = el({ width: 800 }, [floated, after]);
  const res = layout(root);
  // no float slot in StyleRecord: box stays in normal block flow
  assert.equal(res.nodes.get(floated).x, 0);
  assert.equal(res.nodes.get(after).y, 10);
});

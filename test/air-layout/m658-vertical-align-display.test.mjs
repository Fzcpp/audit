// M658: inline-block baseline / vertical-align alignment, table display
// stub behavior, and float/clear basics.
// Localized fix: opt-in vertical-align channel (80-word StyleRecord has no
// slot) applied per line in block-flow inline runs; undeclared keeps the
// pre-M658 top-aligned geometry byte-identical while an explicitly declared
// baseline aligns the item bottom with the line baseline; DISPLAY values outside
// the known enum normalize to BLOCK, and M709 table-* enum values (9..18) also
// degrade to BLOCK until the layoutTable mission.
// Table layout and float/clear have no contract slots and stay documented
// stubs (see audit/out/m658-air-layout/report.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layout, el, text, charMeasurer } from './helpers.mjs';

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

test('M658: undeclared vertical-align keeps top-aligned geometry (baseline default)', () => {
  const { t, ib, root, res } = lineWithIb(undefined);
  assert.equal(res.nodes.get(ib).y, 0);
  assert.equal(res.nodes.get(t).y, 0);
  assert.equal(res.nodes.get(root).h, 20);
});

test('M658: explicit baseline aligns the item bottom with the line baseline', () => {
  const { ib, res } = lineWithIb('baseline');
  // line baseline = tallest text bottom = 20; box height 10 -> y = 20 - 10 = 10
  assert.equal(res.nodes.get(ib).y, 10);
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
  // margin-box bottom = y + height + marginBottom = y + 16 == baseline 20 -> y = 4
  assert.equal(res.nodes.get(ib).y, 4);
  assert.equal(res.nodes.get(root).h, 20);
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
  assert.equal(res.nodes.get(ib).y, 10);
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
  assert.equal(r1.nodes.get(viaNode).y, 10);

  const viaStyle = el({ display: 'inline-block', width: 30, height: 10 }, [], { style: { verticalAlign: 'baseline' } });
  const r2 = layout(el({ width: 800 }, [text('hi'), viaStyle]), { measureTextRun: charMeasurer(10, 20) });
  assert.equal(r2.nodes.get(viaStyle).y, 10);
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
  // line 1: text 20 tall + box at baseline -> y = 20 - 10 = 10; line 2 starts
  // at y = 20 with the same relative offset -> y = 20 + (20 - 10) = 30
  assert.equal(res.nodes.get(ib1).y, 10);
  assert.equal(res.nodes.get(ib2).y, 30);
});

test('M658: explicit baseline on a text item raises it to the tallest text bottom', () => {
  const m = charMeasurer(10, 20);
  const tall = el({ display: 'inline-block', width: 30, height: 50 });
  const t = text('hi');
  const root = el({ width: 800 }, [tall, t]);
  const res = layout(root, {
    measureTextRun: m,
    getVerticalAlign: (n) => (n === t ? 'baseline' : undefined),
  });
  // only text item on the line: baseline = its own bottom -> zero offset
  assert.equal(res.nodes.get(t).y, 0);
  assert.equal(res.nodes.get(tall).y, 0);
  assert.equal(res.nodes.get(root).h, 50);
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
  assert.equal(res.nodes.get(ib).y, 10);
  assert.equal(res.nodes.get(child).y, 10);
  assert.equal(res.nodes.get(child).lines[0].y, 10);
});

test('M658: vertical-align top aligns to the line top', () => {
  const { ib, res } = lineWithIb('top');
  assert.equal(res.nodes.get(ib).y, 0);
});

test('M658: vertical-align middle centers the margin box on the line', () => {
  const { ib, res } = lineWithIb('middle');
  // line height 20 (text), box height 10 -> y = (20 - 10) / 2 = 5
  assert.equal(res.nodes.get(ib).y, 5);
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

test('M658: unknown / length vertical-align values fall back to declared baseline', () => {
  // Declared strings outside the known set align like 'baseline' (y = 10);
  // non-string hook results (42, null) count as undeclared and keep y = 0.
  for (const va of ['super', 'sub', '50%', '10px', 'garbage']) {
    const { ib, res } = lineWithIb(va);
    assert.equal(res.nodes.get(ib).y, 10, String(va));
  }
  for (const va of [42, null]) {
    const { ib, res } = lineWithIb(va);
    assert.equal(res.nodes.get(ib).y, 0, String(va));
  }
});

test('M658: node verticalAlign field and node.style string field are honored', () => {
  const viaNode = lineWithIb(undefined);
  const m2 = charMeasurer(10, 20);
  const t2 = text('hi');
  const ib2 = el({ display: 'inline-block', width: 30, height: 10 }, [], { verticalAlign: 'middle' });
  const r2 = layout(el({ width: 800 }, [t2, ib2]), { measureTextRun: m2 });
  assert.equal(r2.nodes.get(ib2).y, 5);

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
  assert.equal(res.nodes.get(t).y, 30);
  assert.deepEqual(res.nodes.get(t).lines, [{ x: 30, y: 30, w: 20, h: 20 }]);
  assert.equal(res.nodes.get(tall).y, 0);
  assert.equal(res.nodes.get(root).h, 50);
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
  assert.equal(res.nodes.get(t).y, 30);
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
  assert.equal(res.nodes.get(i1).y, 5);
  assert.equal(res.nodes.get(i2).y, 10);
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
  // margin box height 20 == line height 20; margin top edge at row center
  // minus half margin box: border y = 0 + (20 - 20) / 2 + 4 - 2 = 2
  // (shiftRecords dy = center - (top + marginBottom)/2 = 10 - (4 + 20)/2 = -2)
  assert.equal(res.nodes.get(ib).y, 2);
  assert.equal(res.nodes.get(root).h, 20);
});

test('M658: wrapping puts each line on its own alignment baseline', () => {
  const a = el({ display: 'inline-block', width: 60, height: 10 });
  const b = el({ display: 'inline-block', width: 60, height: 30 });
  const root = el({ width: 100 }, [a, b]);
  const res = layout(root, {
    getVerticalAlign: (n) => (n === b ? 'middle' : undefined),
  });
  assert.equal(res.nodes.get(a).y, 0);
  // second line starts at y=10; single-item line middle offset is 0
  assert.equal(res.nodes.get(b).y, 10);
  assert.equal(res.nodes.get(root).h, 40);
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
  assert.equal(res.nodes.get(ib).y, 5);
  assert.equal(res.nodes.get(child).y, 5);
  assert.equal(res.nodes.get(child).lines[0].y, 5);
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
  assert.equal(res.nodes.get(cont).y, 0);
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

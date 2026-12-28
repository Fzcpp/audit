import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, layout, charMeasurer } from './helpers.mjs';
import { STYLE_U32, TEXT_ALIGN, writeStyleU32 } from '../../src/air-contracts/style-contract.mjs';

// ---------------------------------------------------------------------------
// M561 regression: M557 measures flex/grid text first without maxWidth (intrinsic
// preferred width) and then inline at the container width. For text that fits, or
// white-space that never soft-wraps, the second measureTextRun call is redundant
// and multiplies expensive font shaping (real Chrome brick-breaker boot hang).
// ---------------------------------------------------------------------------

test('flex row: fitting label measured once when intrinsic width already fits the inline container', () => {
  const label = text('AB');
  const child = el({}, [label]);
  const root = el({ display: 'flex', flexDirection: 'row', width: 100, height: 40 }, [child]);
  const measureTextRun = charMeasurer(10, 20);
  const res = layout(root, { measureTextRun });
  const box = res.nodes.get(label);
  assert.ok(box);
  assert.equal(measureTextRun.calls.length, 1, 'unbounded intrinsic measurement is reused for the fitting inline width');
  assert.equal(measureTextRun.calls[0].maxWidth, undefined);
  assert.deepEqual([box.x, box.y, box.w, box.h], [0, 0, 20, 20]);
});

test('flex row: white-space nowrap label reuses the intrinsic measurement at narrowed widths', () => {
  const label = text('ABCDEF', { whiteSpace: 'nowrap' });
  const child = el({}, [label]);
  const root = el({ display: 'flex', flexDirection: 'row', width: 10, height: 40 }, [child]);
  const measureTextRun = charMeasurer(10, 20);
  const res = layout(root, { measureTextRun });
  const box = res.nodes.get(label);
  assert.ok(box);
  assert.equal(measureTextRun.calls.length, 1, 'nowrap never soft-wraps so maxWidth must not trigger a second measure');
  assert.equal(measureTextRun.calls[0].maxWidth, undefined);
  assert.deepEqual([box.x, box.y, box.w, box.h], [0, 0, 60, 20]);
  assert.equal(box.lines.length, 1);
});

test('flex row: overflowing wrapping label still measures at maxWidth and splits into lines', () => {
  const label = text('ABCD');
  const child = el({ minWidth: 0 }, [label]);
  const root = el({ display: 'flex', flexDirection: 'row', width: 20, height: 40 }, [child]);
  const measureTextRun = charMeasurer(10, 20);
  const res = layout(root, { measureTextRun });
  const box = res.nodes.get(label);
  assert.ok(box);
  assert.ok(measureTextRun.calls.length > 1, 'text wider than maxWidth must still be measured with the bounded width');
  assert.equal(measureTextRun.calls.some((call) => call.text === 'ABCD' && call.maxWidth === 20), true);
  assert.equal(box.lines.length, 2);
  assert.deepEqual(box.lines.map((line) => [line.x, line.y, line.w, line.h]), [[0, 0, 20, 20], [0, 20, 20, 20]]);
  assert.deepEqual([box.w, box.h], [20, 40]);
});

test('grid: four fitting labels are each measured once across intrinsic and inline passes', () => {
  const labels = ['AB', 'CD', 'EF', 'GH'].map((value) => text(value));
  const cells = labels.map((label) => el({}, [label]));
  const root = el({ display: 'grid', width: 200, height: 40 }, cells);
  const measureTextRun = charMeasurer(10, 20);
  const res = layout(root, {
    measureTextRun,
    getGridStyle: (node) => (node === root ? { gridTemplateColumns: 'repeat(4, 1fr)' } : null),
  });
  assert.equal(measureTextRun.calls.length, 4, 'grid track sizing + inline placement share one measurement per text node');
  for (const call of measureTextRun.calls) assert.equal(call.maxWidth, undefined);
  assert.deepEqual(labels.map((label) => {
    const box = res.nodes.get(label);
    return box ? [box.w, box.h] : null;
  }), [[20, 20], [20, 20], [20, 20], [20, 20]]);
});

test('grid: centered/right-aligned text keeps maxWidth alignment box (no unbounded reuse)', () => {
  const measure = (input) => {
    measure.calls.push(input);
    const contentW = input.text.length * 10;
    const maxW = Number.isFinite(input.maxWidth) ? input.maxWidth : null;
    const align = input.style && input.style.textAlign;
    const aligned = maxW !== null && (align === 1 || align === 2 || align === 5);
    const width = aligned ? Math.max(contentW, maxW) : contentW;
    let x = 0;
    if (aligned && align === 1) x = (maxW - contentW) / 2;
    else if (aligned && (align === 2 || align === 5)) x = maxW - contentW;
    return { width, height: 20, lines: [{ x, y: 0, w: contentW, h: 20 }] };
  };
  measure.calls = [];

  const centered = text('AB');
  const right = text('AB');
  writeStyleU32(centered.record, STYLE_U32.TEXT_ALIGN, TEXT_ALIGN.CENTER);
  writeStyleU32(right.record, STYLE_U32.TEXT_ALIGN, TEXT_ALIGN.RIGHT);
  const row = el({ display: 'grid', width: 100, height: 40 }, [el({}, [centered]), el({}, [right])]);
  const res = layout(row, {
    measureTextRun: measure,
    getGridStyle: (node) => (node === row ? { gridTemplateColumns: '100px' } : null),
  });

  const centeredBox = res.nodes.get(centered);
  const rightBox = res.nodes.get(right);
  assert.ok(centeredBox);
  assert.ok(rightBox);
  assert.equal(centeredBox.w, 100, 'centered line box uses the container alignment width');
  assert.equal(centeredBox.lines[0].x, 40);
  assert.equal(rightBox.w, 100, 'right-aligned line box uses the container alignment width');
  assert.equal(rightBox.lines[0].x, 80);
  assert.ok(measure.calls.some((call) => call.maxWidth === 100 && call.text === 'AB'), 'bounded measurement runs for aligned text');
});

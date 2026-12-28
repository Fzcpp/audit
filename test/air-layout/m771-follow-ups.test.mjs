// M771: follow-ups after M740 (empty-inline slash size + ellipsis).
// Remaining concrete in-scope gaps pinned here:
// - empty-inline declared height honours min/max-height clamping (width path
//   already clamped; height did not) and clamped placement advances siblings
//   by the placed width, not the measured outer width.
// - ellipsis declaration strings strip a trailing !important (direct style
//   field values, not only cssText declarations).
// - a nowrap ellipsis text item after inline siblings stays on its line and
//   truncates against the remaining width instead of wrapping below them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, layout, charMeasurer } from './helpers.mjs';

function rect(box) {
  return box ? [box.x, box.y, box.w, box.h] : null;
}

test('M771: empty-inline declared height honours min/max-height', () => {
  const raised = el({ display: 'inline', width: 50, height: 10, minHeight: 30 });
  const lowered = el({ display: 'inline', width: 50, height: 40, maxHeight: 15 });
  const root = el({ width: 800 }, [raised, lowered]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  // CSS2.1 §10.8.1: empty display:inline boxes (no in-flow line boxes) use
  // their content bottom edge as baseline: raised offset = min-height-clamped
  // 30, lowered offset = max-height-clamped 15. Default 16/19.2 strut ascent
  // 14.400000381469727 -> shared ascent 30, descent 4.800000381469727 ->
  // raised y = 30 - 30 = 0; lowered y = 30 - 15 = 15; root.h = 30 + 4.8...
  assert.deepEqual(rect(res.nodes.get(raised)), [0, 0, 50, 30]);
  assert.deepEqual(rect(res.nodes.get(lowered)), [50, 15, 50, 15]);
  assert.equal(res.nodes.get(root).h, 30 + ((Math.fround(19.2) - (Math.fround(19.2) - 16) / 2 - 16 * 0.8)));
});

test('M771: clamped empty-inline placement advances siblings by the placed width', () => {
  const clamped = el({ display: 'inline', width: 80, maxWidth: 30 });
  const b = el({ display: 'inline' }, [text('BB')]);
  const root = el({ width: 800 }, [clamped, b]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  // clamped empty inline: width clamped to 30, height 0 -> baseline offset 0.
  // b is an inline box whose text 'BB' (charMeasurer line 20 at fs16) has
  // baseline ascent 14.8, descent 5.2; default strut ascent 14.4/descent 4.8.
  // Shared ascent 14.8 -> clamped.y = 14.8 - 0 = 14.8; b.y = 14.8 - 14.8 = 0;
  // x ordering advances by placed width 30.
  const txtAsc = (20 - 16) / 2 + 16 * 0.8;
  assert.deepEqual(rect(res.nodes.get(clamped)), [0, txtAsc, 30, 0]);
  assert.deepEqual(rect(res.nodes.get(b)), [30, 0, 20, 20]);
});

test('M771: ellipsis declaration accepts trailing !important in style fields', () => {
  for (const decl of ['ELLIPSIS !important', 'ellipsis !important']) {
    const t = text('ABCDEFGHIJ', { whiteSpace: 'nowrap' });
    const root = el(
      { width: 60, overflow: 'hidden', whiteSpace: 'nowrap' },
      [t],
      { style: { textOverflow: decl } },
    );
    t.parentNode = root;
    const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
    assert.equal(res.nodes.get(t).ellipsis, true, decl);
    assert.deepEqual(rect(res.nodes.get(t)), [0, 0, 60, 20]);
  }
});

test('M771: ellipsis text after inline siblings truncates on the same line', () => {
  const pre = el({ display: 'inline' }, [text('AB')]);
  const t = text('ABCDEFGHIJ', { whiteSpace: 'nowrap' });
  const root = el({ width: 60, overflow: 'hidden', whiteSpace: 'nowrap' }, [pre, t]);
  const res = layout(root, {
    measureTextRun: charMeasurer(10, 20),
    getTextOverflow: (n) => (n === t ? 'ellipsis' : null),
  });
  assert.deepEqual(rect(res.nodes.get(pre)), [0, 0, 20, 20]);
  assert.equal(res.nodes.get(t).ellipsis, true);
  assert.deepEqual(rect(res.nodes.get(t)), [20, 0, 40, 20]);
  assert.equal(res.nodes.get(root).h, 20);
});

test('M771 controls: nowrap clip text still wraps; ellipsis too-narrow budget stays intact', () => {
  // No ellipsis declaration: clip behaviour unchanged (wraps to a new line).
  const pre = el({ display: 'inline' }, [text('AB')]);
  const clipped = text('ABCDEFGHIJ', { whiteSpace: 'nowrap' });
  const root1 = el({ width: 60, overflow: 'hidden', whiteSpace: 'nowrap' }, [pre, clipped]);
  const r1 = layout(root1, { measureTextRun: charMeasurer(10, 20) });
  assert.equal(r1.nodes.get(clipped).ellipsis, undefined);
  assert.deepEqual(rect(r1.nodes.get(clipped)), [0, 20, 100, 20]);

  // Ellipsis declared but the remaining budget cannot fit U+2026: intact.
  const narrow = text('ABCDEFGHIJ', { whiteSpace: 'nowrap' });
  const root2 = el({ width: 5, overflow: 'hidden', whiteSpace: 'nowrap' }, [narrow]);
  const r2 = layout(root2, {
    measureTextRun: charMeasurer(10, 20),
    getTextOverflow: (n) => (n === narrow ? 'ellipsis' : null),
  });
  assert.equal(r2.nodes.get(narrow).ellipsis, undefined);
  assert.equal(r2.nodes.get(narrow).w, 100);
});

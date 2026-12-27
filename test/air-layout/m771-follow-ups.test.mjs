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
  assert.deepEqual(rect(res.nodes.get(raised)), [0, 0, 50, 30]);
  assert.deepEqual(rect(res.nodes.get(lowered)), [50, 0, 50, 15]);
  assert.equal(res.nodes.get(root).h, 30);
});

test('M771: clamped empty-inline placement advances siblings by the placed width', () => {
  const clamped = el({ display: 'inline', width: 80, maxWidth: 30 });
  const b = el({ display: 'inline' }, [text('BB')]);
  const root = el({ width: 800 }, [clamped, b]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  assert.deepEqual(rect(res.nodes.get(clamped)), [0, 0, 30, 0]);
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

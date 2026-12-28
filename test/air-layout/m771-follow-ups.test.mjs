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

// M563: flex items keep their explicit CSS width.
//
// `display:inline` children of a flex container are blockified by the layout
// kernel, but rust-layout.mjs's inline-element box repair used to rebuild any
// `display:inline` row from its descendant text widths, overwriting the flex
// item's 480px / 120px box with the intrinsic text width (42px / 12px).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createRawLayout,
  el,
  text,
  getStyleRecord,
  assertClose,
} from './helpers.mjs';

const VIEWPORT = { width: 800, height: 600 };

function layout(root, extra = {}) {
  const engine = createRawLayout();
  try {
    return engine.layoutTree(root, {
      getStyleRecord,
      viewport: VIEWPORT,
      measureTextRun: (input) => ({
        width: Array.from(String(input.text)).length * 6,
        height: 16,
      }),
      ...extra,
    });
  } finally {
    engine.dispose();
  }
}

function buildRow(badgeText) {
  const labelText = text('Item 9', { fontSize: 14, whiteSpace: 'nowrap' });
  const badgeTextNode = text(badgeText, { fontSize: 12 });
  const label = el({ display: 'inline', fontSize: 14, width: '60%', whiteSpace: 'nowrap' }, [labelText]);
  const badge = el({ display: 'inline', fontSize: 12, width: '120px' }, [badgeTextNode]);
  const row = el(
    { display: 'flex', flexDirection: 'row', gapX: 4, width: '100%' },
    [label, badge],
  );
  const root = el({ display: 'flex', flexDirection: 'column', width: '100%' }, [row]);
  return { root, row, label, badge, labelText, badgeTextNode };
}

test('M563: flex items with explicit percent/px width keep their box width', () => {
  const { root, row, label, badge } = buildRow('B9');
  const res = layout(root);

  const rowBox = res.nodes.get(row);
  const labelBox = res.nodes.get(label);
  const badgeBox = res.nodes.get(badge);
  assert.ok(rowBox && labelBox && badgeBox, 'row/label/badge boxes exist');

  assertClose(rowBox.w, 800, 0.01, 'row width');
  assertClose(labelBox.w, 480, 0.01, 'label width:60% of 800');
  assertClose(badgeBox.w, 120, 0.01, 'badge width:120px');
  assertClose(badgeBox.x, 484, 0.01, 'badge x after label basis + gap');
  assertClose(labelBox.x, 0, 0.01, 'label x');
  assertClose(labelBox.contentW, 480, 0.01, 'label content width');
  assertClose(badgeBox.contentW, 120, 0.01, 'badge content width');
});

test('M563: flex item explicit width is independent of its text content', () => {
  const short = buildRow('B9');
  const shortRes = layout(short.root);
  const long = buildRow('Badge text that is much wider');
  const longRes = layout(long.root);

  const shortBadge = shortRes.nodes.get(short.badge);
  const longBadge = longRes.nodes.get(long.badge);
  assert.ok(shortBadge && longBadge, 'badge boxes exist');
  assertClose(shortBadge.w, 120, 0.01, 'short text badge width stays 120px');
  assertClose(longBadge.w, 120, 0.01, 'long text badge width stays 120px');
  assertClose(shortBadge.w, longBadge.w, 0.01, 'text edit does not change explicit width');

  const shortLabel = shortRes.nodes.get(short.label);
  const longLabel = longRes.nodes.get(long.label);
  assertClose(shortLabel.w, 480, 0.01, 'label width stays 60%');
  assertClose(longLabel.w, 480, 0.01, 'label width stays 60% after sibling text change');
});

test('M563: flex item with width:20% resolves against the row width', () => {
  const badgeText = text('B9', { fontSize: 12 });
  const badge = el({ display: 'inline', fontSize: 12, width: '20%' }, [badgeText]);
  const row = el({ display: 'flex', flexDirection: 'row', gapX: 4, width: '100%' }, [badge]);
  const root = el({ display: 'flex', flexDirection: 'column', width: '100%' }, [row]);
  const res = layout(root);
  const badgeBox = res.nodes.get(badge);
  assert.ok(badgeBox, 'badge box exists');
  assertClose(badgeBox.w, 160, 0.01, 'width:20% of 800');
});

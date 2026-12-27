// M868: real table formatting (layoutTable) replacing the M709 BLOCK
// degradation for genuine table boxes. Orphan table-internal boxes outside a
// table keep the M709 block fallback (pinned in m709-table-display-degradation
// .test.mjs, updated selectively). Expected geometry was measured against the
// implemented simplified algorithms (M823 study): auto widths distribute
// proportionally to min/max-content contributions inside a definite table
// width, fixed widths take col/first-row hints plus equal share, and
// border-separate spacing follows h between border boxes plus h/v around.
import test from 'node:test';
import assert from 'node:assert/strict';

import { layoutTree, createJsLayout, parseBorderSpacingValue } from '../../src/air-layout/js-layout.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { getStyleRecord, el, layout, charMeasurer, text } from './helpers.mjs';

function rectOf(res, node) {
  const box = res.nodes.get(node);
  return box ? [box.x, box.y, box.w, box.h] : null;
}

function assertRect(res, node, expected, label) {
  assert.deepEqual(rectOf(res, node), expected, label);
}

test('M868 auto layout: cells sit side-by-side, row height is max cell height', () => {
  const td1 = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
  const td2 = el({ display: 'table-cell', width: 80, height: 15 }, [el({ width: 10, height: 15 })]);
  const tr = el({ display: 'table-row' }, [td1, td2]);
  const table = el({ display: 'table', width: 200 }, [tr]);
  const after = el({ width: 50, height: 5 });
  const root = el({ width: 300 }, [table, after]);
  const res = layout(root);
  // Definite 200px table: columns scale proportionally to their 100/80 hints.
  assertRect(res, td1, [0, 0, (100 * 200) / 180, 15]);
  assertRect(res, td2, [(100 * 200) / 180, 0, (80 * 200) / 180, 15]);
  assertRect(res, tr, [0, 0, 200, 15]);
  assertRect(res, table, [0, 0, 200, 15]);
  assertRect(res, after, [0, 15, 50, 5]);
});

test('M868 auto-width table shrink-to-fits its column max-content widths', () => {
  const td1 = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
  const td2 = el({ display: 'table-cell', width: 80, height: 15 }, [el({ width: 10, height: 15 })]);
  const tr = el({ display: 'table-row' }, [td1, td2]);
  const table = el({ display: 'table' }, [tr]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root);
  assertRect(res, td1, [0, 0, 100, 15]);
  assertRect(res, td2, [100, 0, 80, 15]);
  assertRect(res, table, [0, 0, 180, 15]);
});

test('M868 fixed layout: first-row widths win, remainder shares equally', () => {
  const td1 = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
  const td2 = el({ display: 'table-cell', width: 80, height: 15 }, [el({ width: 10, height: 15 })]);
  const row = el({ display: 'table-row' }, [td1, td2]);
  const table = el({ display: 'table', width: 200 }, [row]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root, { getTableStyle: () => ({ tableLayout: 'fixed' }) });
  assertRect(res, td1, [0, 0, 100, 15]);
  assertRect(res, td2, [100, 0, 80, 15]);
  assertRect(res, table, [0, 0, 200, 15]);
});

test('M868 fixed layout: col hints size columns and col elements generate no boxes', () => {
  const col1 = el({ display: 'table-column', width: 60 });
  const col2 = el({ display: 'table-column' });
  const td1 = el({ display: 'table-cell' }, [el({ width: 10, height: 10 })]);
  const td2 = el({ display: 'table-cell' }, [el({ width: 10, height: 10 })]);
  const table = el({ display: 'table', width: 200 }, [col1, col2, el({ display: 'table-row' }, [td1, td2])]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root, { getTableStyle: () => ({ tableLayout: 'fixed' }) });
  assertRect(res, td1, [0, 0, 60, 10]);
  assertRect(res, td2, [60, 0, 140, 10]);
  assert.equal(res.nodes.has(col1), false, 'col generates no box');
  assert.equal(res.nodes.has(col2), false, 'col generates no box');
});

test('M868 border-separate spacing: h between boxes and around the grid, v vertically', () => {
  const td1 = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
  const td2 = el({ display: 'table-cell', width: 80, height: 15 }, [el({ width: 10, height: 15 })]);
  const tr = el({ display: 'table-row' }, [td1, td2]);
  const table = el({ display: 'table', width: 200 }, [tr]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root, { getTableStyle: () => ({ borderSpacing: '5px 3px' }) });
  const usable = 200 - 15;
  const w1 = (100 * usable) / 180;
  const w2 = (80 * usable) / 180;
  assertRect(res, td1, [5, 3, w1, 15]);
  assertRect(res, td2, [5 + w1 + 5, 3, w2, 15]);
  assertRect(res, tr, [0, 3, 200, 15]);
  assertRect(res, table, [0, 0, 200, 18]);
});

test('M868 collapse model ignores border-spacing', () => {
  const td1 = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
  const td2 = el({ display: 'table-cell', width: 80, height: 15 }, [el({ width: 10, height: 15 })]);
  const table = el({ display: 'table', width: 200 }, [el({ display: 'table-row' }, [td1, td2])]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root, { getTableStyle: () => ({ borderCollapse: 'collapse', borderSpacing: '9px' }) });
  assertRect(res, td1, [0, 0, (100 * 200) / 180, 15]);
  assertRect(res, td2, [(100 * 200) / 180, 0, (80 * 200) / 180, 15]);
  assertRect(res, table, [0, 0, 200, 15]);
});

test('M868 colspan occupies multiple columns and pushes following cells right', () => {
  const a = el({ display: 'table-cell', width: 60 }, [el({ width: 10, height: 30 })]);
  const b = el({ display: 'table-cell', width: 40, height: 10 }, [el({ width: 10, height: 10 })]);
  const c = el({ display: 'table-cell', width: 40, height: 10 }, [el({ width: 10, height: 10 })]);
  a.colspan = 2;
  const table = el({ display: 'table', width: 200 }, [el({ display: 'table-row' }, [a]), el({ display: 'table-row' }, [b, c])]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root);
  assertRect(res, a, [0, 0, 200, 30]);
  assertRect(res, b, [0, 30, 100, 10]);
  assertRect(res, c, [100, 30, 100, 10]);
  assertRect(res, table, [0, 0, 200, 40]);
});

test('M868 colspan via options.getTableSpan hook', () => {
  const a = el({ display: 'table-cell', width: 60 }, [el({ width: 10, height: 30 })]);
  const b = el({ display: 'table-cell', width: 40, height: 10 }, [el({ width: 10, height: 10 })]);
  const c = el({ display: 'table-cell', width: 40, height: 10 }, [el({ width: 10, height: 10 })]);
  const table = el({ display: 'table', width: 200 }, [el({ display: 'table-row' }, [a]), el({ display: 'table-row' }, [b, c])]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root, { getTableSpan: (n) => (n === a ? { colspan: 2 } : null) });
  assertRect(res, a, [0, 0, 200, 30]);
  assertRect(res, b, [0, 30, 100, 10]);
  assertRect(res, c, [100, 30, 100, 10]);
});

test('M868 rowspan occupies later rows and distributes tall-cell height deficit', () => {
  const a = el({ display: 'table-cell', width: 100 }, [el({ width: 10, height: 40 })]);
  const b = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
  const c = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
  a.rowspan = 2;
  const table = el({ display: 'table', width: 200 }, [
    el({ display: 'table-row' }, [a, b]),
    el({ display: 'table-row' }, [c]),
  ]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root);
  // Single-row heights are 10/10; the 40px spanning cell adds 10px to each.
  assertRect(res, a, [0, 0, 100, 40]);
  assertRect(res, b, [100, 0, 100, 20]);
  assertRect(res, c, [100, 20, 100, 20]);
  assertRect(res, table, [0, 0, 200, 40]);
});

test('M868 rowspan=0 spans to the end of its row group', () => {
  const a = el({ display: 'table-cell', width: 100 }, [el({ width: 10, height: 10 })]);
  const b = el({ display: 'table-cell', width: 100 }, [el({ width: 10, height: 10 })]);
  const c = el({ display: 'table-cell', width: 100 }, [el({ width: 10, height: 10 })]);
  a.rowspan = 0;
  const tbody = el({ display: 'table-row-group' }, [
    el({ display: 'table-row' }, [a, b]),
    el({ display: 'table-row' }, [c]),
  ]);
  const table = el({ display: 'table', width: 200 }, [tbody]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root);
  assertRect(res, a, [0, 0, 100, 20]);
  assertRect(res, b, [100, 0, 100, 10]);
  assertRect(res, c, [100, 10, 100, 10]);
});

test('M868 caption-side top places the caption above the grid', () => {
  const cap = el({ display: 'table-caption', height: 12 }, [el({ width: 20, height: 12 })]);
  const td1 = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
  const table = el({ display: 'table', width: 200 }, [cap, el({ display: 'table-row' }, [td1])]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root);
  assertRect(res, cap, [0, 0, 200, 12]);
  assertRect(res, td1, [0, 12, 200, 10]);
  assertRect(res, table, [0, 0, 200, 22]);
});

test('M868 caption-side bottom places the caption below the grid', () => {
  const cap = el({ display: 'table-caption', height: 12 }, [el({ width: 20, height: 12 })]);
  const td1 = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
  const table = el({ display: 'table', width: 200 }, [cap, el({ display: 'table-row' }, [td1])]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root, { getTableStyle: () => ({ captionSide: 'bottom' }) });
  assertRect(res, cap, [0, 10, 200, 12]);
  assertRect(res, td1, [0, 0, 200, 10]);
  assertRect(res, table, [0, 0, 200, 22]);
});

test('M868 cell vertical-align top/middle/bottom shifts content inside the row', () => {
  for (const [va, expectedY] of [['top', 0], ['middle', 15], ['bottom', 30]]) {
    const tall = el({ display: 'table-cell', width: 100, height: 40 }, [el({ width: 10, height: 40 })]);
    const inner = el({ width: 10, height: 10 });
    const small = el({ display: 'table-cell', width: 100, height: 10 }, [inner], { verticalAlign: va });
    const table = el({ display: 'table', width: 200 }, [el({ display: 'table-row' }, [tall, small])]);
    const root = el({ width: 300 }, [table]);
    const res = layout(root);
    assert.equal(res.nodes.get(inner).y, expectedY, `vertical-align:${va} inner y`);
    // M868 r2 (P2-1): the cell box spans the row at y=0; only content shifts.
    assert.equal(res.nodes.get(small).y, 0, `vertical-align:${va} cell box stays at row top`);
    assert.equal(res.nodes.get(small).h, 40, `vertical-align:${va} cell stretches to row height`);
    // The cell content box is the unshifted row box; descendants carry the shift.
    assert.equal(res.nodes.get(small).contentY, 0, `vertical-align:${va} cell content box stays at row top`);
  }
});

test('M868 baseline alignment keeps the short cell box at the row top', () => {
  const tall = el({ display: 'table-cell', width: 100 }, [el({ width: 10, height: 40 })]);
  const inner = el({ width: 10, height: 10 });
  const small = el({ display: 'table-cell', width: 100 }, [inner]);
  const table = el({ display: 'table', width: 200 }, [el({ display: 'table-row' }, [tall, small])]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root);
  assertRect(res, small, [100, 0, 100, 40]);
  assert.equal(res.nodes.get(inner).y, 0, 'unshifted content stays at the cell top (no text baseline)');
});

test('M868 anonymous fixup cells never leak into result nodes', () => {
  const stray = el({ width: 50, height: 7 });
  const td1 = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
  const table = el({ display: 'table', width: 200 }, [stray, el({ display: 'table-row' }, [td1])]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root);
  const visited = new Set();
  const walk = (n) => {
    if (!n || typeof n !== 'object' || visited.has(n)) return;
    visited.add(n);
    for (const kid of n.childNodes || n.children || []) walk(kid);
  };
  walk(root);
  assert.equal(res.nodes.size, visited.size, 'result nodes are exactly the source tree');
  for (const key of res.nodes.keys()) {
    assert.equal(key.tag === 'table-anon-cell', false, 'no synthetic table-anon-cell node in result');
    assert.equal(visited.has(key), true, 'every result key is a source node');
  }
});

test('M868 overflow:hidden row/group gets a paddingBox-based selfClip', () => {
  const inner = el({ width: 10, height: 10 });
  const td = el({ display: 'table-cell', width: 200 }, [inner]);
  const tr = el({ display: 'table-row', overflow: 'hidden' }, [td]);
  const table = el({ display: 'table', width: 200 }, [tr]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root);
  const rowBox = res.nodes.get(tr);
  assert.equal(rowBox.scrollWidth, 200, 'row finished with a paddingBox-based scrollWidth');
  const cellBox = res.nodes.get(td);
  assert.deepEqual(cellBox.clipRect, [0, 0, 200, 10], 'cell inherits the row padding-box clip');
  // Group-overflow variant: thead clips its cells.
  const gInner = el({ width: 10, height: 10 });
  const gTd = el({ display: 'table-cell', width: 200 }, [gInner]);
  const thead = el({ display: 'table-header-group', overflow: 'hidden' }, [el({ display: 'table-row' }, [gTd])]);
  const gtable = el({ display: 'table', width: 200 }, [thead]);
  const groot = el({ width: 300 }, [gtable]);
  const gres = layout(groot);
  assert.equal(gres.nodes.get(thead).scrollWidth, 200, 'group finished with a paddingBox-based scrollWidth');
  assert.deepEqual(gres.nodes.get(gTd).clipRect, [0, 0, 200, 10], 'cell inherits the group padding-box clip');
});

test('M868 undeclared vertical-align defaults to baseline alignment of first lines', () => {
  const t1 = text('hi');
  const c1 = el({ display: 'table-cell', width: 100 }, [t1]);
  const t2 = text('i');
  const c2 = el({ display: 'table-cell', width: 100 }, [t2]);
  const table = el({ display: 'table', width: 200 }, [el({ display: 'table-row' }, [c1, c2])]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  assertRect(res, t1, [0, 0, 20, 20]);
  assertRect(res, t2, [100, 0, 10, 20]);
  assertRect(res, c1, [0, 0, 100, 20]);
  assertRect(res, c2, [100, 0, 100, 20]);
});

test('M868 anonymous fixup wraps stray blocks in anonymous cells', () => {
  const stray = el({ width: 50, height: 7 });
  const td1 = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
  const table = el({ display: 'table', width: 200 }, [stray, el({ display: 'table-row' }, [td1])]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root);
  assertRect(res, stray, [0, 0, 50, 7]);
  // Stray content forms its own anonymous row above the real row.
  assertRect(res, td1, [0, 7, 200, 10]);
  assertRect(res, table, [0, 0, 200, 17]);
});

test('M868 definite table height distributes surplus evenly to rows', () => {
  const a = el({ display: 'table-cell', width: 100 }, [el({ width: 10, height: 10 })]);
  const b = el({ display: 'table-cell', width: 100 }, [el({ width: 10, height: 10 })]);
  const table = el({ display: 'table', width: 200, height: 100 }, [
    el({ display: 'table-row' }, [a]),
    el({ display: 'table-row' }, [b]),
  ]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root);
  assertRect(res, a, [0, 0, 200, 50]);
  assertRect(res, b, [0, 50, 200, 50]);
  assertRect(res, table, [0, 0, 200, 100]);
});

test('M868 nested table inside a cell lays out recursively', () => {
  const itd = el({ display: 'table-cell', width: 40, height: 10 }, [el({ width: 10, height: 10 })]);
  const itable = el({ display: 'table', width: 80 }, [el({ display: 'table-row' }, [itd])]);
  const td1 = el({ display: 'table-cell', width: 100 }, [itable]);
  const table = el({ display: 'table', width: 200 }, [el({ display: 'table-row' }, [td1])]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root);
  assertRect(res, itd, [0, 0, 80, 10]);
  assertRect(res, itable, [0, 0, 80, 10]);
  assertRect(res, td1, [0, 0, 200, 10]);
  assertRect(res, table, [0, 0, 200, 10]);
});

test('M868 malformed table style and span hooks never throw and fall back to defaults', () => {
  const td1 = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
  const td2 = el({ display: 'table-cell', width: 80, height: 15 }, [el({ width: 10, height: 15 })]);
  const table = el({ display: 'table', width: 200 }, [el({ display: 'table-row' }, [td1, td2])]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root, {
    getTableStyle: () => ({ borderSpacing: 'junk', tableLayout: 'bogus', borderCollapse: 42 }),
    getTableSpan: () => { throw new Error('hostile hook'); },
  });
  assertRect(res, td1, [0, 0, (100 * 200) / 180, 15]);
  assertRect(res, td2, [(100 * 200) / 180, 0, (80 * 200) / 180, 15]);
});

test('M868 border-spacing parser accepts one/two non-negative lengths only', () => {
  const env = { viewport: { width: 800, height: 600 }, rootFontSize: 16 };
  assert.deepEqual(parseBorderSpacingValue(env, '5px'), { x: 5, y: 5 });
  assert.deepEqual(parseBorderSpacingValue(env, '5px 3px'), { x: 5, y: 3 });
  assert.deepEqual(parseBorderSpacingValue(env, 4), { x: 4, y: 4 });
  assert.equal(parseBorderSpacingValue(env, '-1px'), null);
  assert.equal(parseBorderSpacingValue(env, '10%'), null);
  assert.equal(parseBorderSpacingValue(env, '1px 2px 3px'), null);
  assert.equal(parseBorderSpacingValue(env, 'banana'), null);
});

test('M868 engine-level getTableStyle/getTableSpan defaults apply and per-call hooks win', () => {
  const build = () => {
    const td1 = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
    const td2 = el({ display: 'table-cell', width: 80, height: 15 }, [el({ width: 10, height: 15 })]);
    const table = el({ display: 'table', width: 200 }, [el({ display: 'table-row' }, [td1, td2])]);
    const root = el({ width: 300 }, [table]);
    return { td1, td2, root };
  };
  {
    const { td1, td2, root } = build();
    const engine = createLayoutEngine({ getTableStyle: () => ({ tableLayout: 'fixed' }) });
    const res = engine.layoutTree(root, { getStyleRecord, viewport: { width: 800, height: 600 } });
    assertRect(res, td1, [0, 0, 100, 15]);
    assertRect(res, td2, [100, 0, 80, 15]);
  }
  {
    const { td1, td2, root } = build();
    const engine = createLayoutEngine({ getTableStyle: () => ({ borderSpacing: '9px' }) });
    const res = engine.layoutTree(root, {
      getStyleRecord,
      viewport: { width: 800, height: 600 },
      getTableStyle: () => ({ tableLayout: 'fixed' }),
    });
    assertRect(res, td1, [0, 0, 100, 15]);
    assertRect(res, td2, [100, 0, 80, 15]);
  }
  {
    // Engine-level getTableSpan default (colspan=2 on the first cell of a
    // two-row table) applies when no per-call hook is given.
    const td1 = el({ display: 'table-cell', width: 60 }, [el({ width: 10, height: 30 })]);
    const td2 = el({ display: 'table-cell', width: 40, height: 10 }, [el({ width: 10, height: 10 })]);
    const td3 = el({ display: 'table-cell', width: 40, height: 10 }, [el({ width: 10, height: 10 })]);
    const table = el({ display: 'table', width: 200 }, [
      el({ display: 'table-row' }, [td1]),
      el({ display: 'table-row' }, [td2, td3]),
    ]);
    const root = el({ width: 300 }, [table]);
    const js = createJsLayout({ getTableSpan: (n) => (n === td1 ? { colspan: 2 } : null) });
    const res = js.layoutTree(root, { getStyleRecord, viewport: { width: 800, height: 600 } });
    assertRect(res, td1, [0, 0, 200, 30]);
    assertRect(res, td2, [0, 30, 100, 10]);
  }
});

test('M868 table dispatch never calls options.getGridStyle', () => {
  let gridCalls = 0;
  const td1 = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
  const table = el({ display: 'table', width: 200 }, [el({ display: 'table-row' }, [td1])]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root, {
    getGridStyle: () => {
      gridCalls += 1;
      return { gridTemplateColumns: '50px 50px' };
    },
  });
  assert.equal(gridCalls, 0);
  assertRect(res, td1, [0, 0, 200, 10]);
});

test('M868 r3 (P2-1): overflow:hidden row scrollWidth ignores later wider rows', () => {
  const wide = el({ width: 500, height: 10 });
  const td2 = el({ display: 'table-cell', width: 200 }, [wide]);
  const row2 = el({ display: 'table-row' }, [td2]);
  const inner1 = el({ width: 10, height: 10 });
  const td1 = el({ display: 'table-cell', width: 200 }, [inner1]);
  const row1 = el({ display: 'table-row', overflow: 'hidden' }, [td1]);
  const table = el({ display: 'table', width: 200 }, [row1, row2]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root);
  assertRect(res, wide, [0, 10, 500, 10], 'second-row child overflows the 200px table');
  assert.equal(res.nodes.get(row1).scrollWidth, 200, 'first row keeps its own (fitting) scrollWidth');
  assert.deepEqual(res.nodes.get(td1).clipRect, [0, 0, 200, 10], 'cell clip stays at the row padding box');
  // Positive control: a row whose own content is wide still reports its overflow.
  const ownWide = el({ width: 500, height: 10 });
  const wtd = el({ display: 'table-cell', width: 200 }, [ownWide]);
  const wrow = el({ display: 'table-row', overflow: 'hidden' }, [wtd]);
  const wtable = el({ display: 'table', width: 200 }, [wrow]);
  const wroot = el({ width: 300 }, [wtable]);
  const wres = layout(wroot);
  assert.equal(wres.nodes.get(wrow).scrollWidth, 500, 'own wide content still drives scrollWidth');
});

test('M868 r3 (P2-1): overflow:hidden thead scrollWidth ignores a wider tbody', () => {
  const head = el({ width: 10, height: 10 });
  const htd = el({ display: 'table-cell', width: 200 }, [head]);
  const thead = el({ display: 'table-header-group', overflow: 'hidden' }, [el({ display: 'table-row' }, [htd])]);
  const wideBody = el({ width: 500, height: 10 });
  const btd = el({ display: 'table-cell', width: 200 }, [wideBody]);
  const tbody = el({ display: 'table-row-group' }, [el({ display: 'table-row' }, [btd])]);
  const table = el({ display: 'table', width: 200 }, [thead, tbody]);
  const root = el({ width: 300 }, [table]);
  const res = layout(root);
  assertRect(res, wideBody, [0, 10, 500, 10], 'tbody child overflows the 200px table');
  assert.equal(res.nodes.get(thead).scrollWidth, 200, 'thead keeps its own (fitting) scrollWidth');
  assert.deepEqual(res.nodes.get(htd).clipRect, [0, 0, 200, 10], 'header cell inherits the group padding-box clip');
});

test('M868 r3 (P2-2 KEEP): engine-level M844 flex hooks forwarded by createLayoutEngine', () => {
  // getAlignSelf: engine-level flex-end moves the item to the cross end;
  // a default engine (no hooks) leaves it at flex-start.
  {
    const a = el({ width: 50, height: 20 });
    const b = el({ width: 50, height: 20 });
    const root = el({ display: 'flex', width: 200, height: 80, alignItems: 'flex-start' }, [a, b]);
    const engine = createLayoutEngine({ getAlignSelf: (n) => (n === b ? 'flex-end' : undefined) });
    const res = engine.layoutTree(root, { getStyleRecord, viewport: { width: 800, height: 600 } });
    assertRect(res, a, [0, 0, 50, 20]);
    assertRect(res, b, [50, 60, 50, 20], 'engine-level getAlignSelf flex-end moves the item');
  }
  {
    const a = el({ width: 50, height: 20 });
    const b = el({ width: 50, height: 20 });
    const root = el({ display: 'flex', width: 200, height: 80, alignItems: 'flex-start' }, [a, b]);
    const engine = createLayoutEngine();
    const res = engine.layoutTree(root, { getStyleRecord, viewport: { width: 800, height: 600 } });
    assertRect(res, b, [50, 0, 50, 20], 'default engine keeps flex-start (no hooks forwarded means no change)');
  }
  // getFlexStyle: engine-level alignSelf stretch stretches an auto-height item.
  {
    const a = el({ width: 50 }, [el({ height: 20 })]);
    const b = el({ width: 50, height: 20 });
    const root = el({ display: 'flex', width: 200, height: 80, alignItems: 'flex-start' }, [a, b]);
    const engine = createLayoutEngine({
      getFlexStyle: (n) => (n === a ? { alignSelf: 'stretch' } : null),
    });
    const res = engine.layoutTree(root, { getStyleRecord, viewport: { width: 800, height: 600 } });
    assertRect(res, a, [0, 0, 50, 80], 'engine-level getFlexStyle stretch applies');
    assertRect(res, b, [50, 0, 50, 20]);
  }
  // getAlignContent: engine-level flex-end packs wrapped lines at the cross end.
  {
    const a = el({ width: 60, height: 20 });
    const b = el({ width: 60, height: 20 });
    const root = el({
      display: 'flex', flexWrap: 'wrap', width: 100, height: 100, alignItems: 'flex-start',
    }, [a, b]);
    const engine = createLayoutEngine({
      getAlignContent: (n) => (n === root ? 'flex-end' : undefined),
    });
    const res = engine.layoutTree(root, { getStyleRecord, viewport: { width: 800, height: 600 } });
    assertRect(res, a, [0, 60, 60, 20], 'engine-level getAlignContent applies');
    assertRect(res, b, [0, 80, 60, 20]);
  }
  // getFlexOrder: engine-level order reorders the main axis.
  {
    const a = el({ width: 50, height: 10 });
    const b = el({ width: 50, height: 10 });
    const root = el({ display: 'flex', width: 300, alignItems: 'flex-start' }, [a, b]);
    const engine = createLayoutEngine({ getFlexOrder: (n) => (n === a ? 1 : 0) });
    const res = engine.layoutTree(root, { getStyleRecord, viewport: { width: 800, height: 600 } });
    assertRect(res, a, [50, 0, 50, 10], 'engine-level getFlexOrder applies');
    assertRect(res, b, [0, 0, 50, 10]);
  }
  // Per-call getAlignSelf still wins over the engine-level default.
  {
    const a = el({ width: 50, height: 20 });
    const b = el({ width: 50, height: 20 });
    const root = el({ display: 'flex', width: 200, height: 80, alignItems: 'flex-start' }, [a, b]);
    const engine = createLayoutEngine({ getAlignSelf: () => 'flex-end' });
    const res = engine.layoutTree(root, {
      getStyleRecord,
      viewport: { width: 800, height: 600 },
      getAlignSelf: () => undefined,
    });
    assertRect(res, b, [50, 0, 50, 20], 'per-call hook overrides the engine-level default');
  }
});

test('M868 layoutTree standalone export honors table hooks', () => {
  const td1 = el({ display: 'table-cell', width: 100, height: 10 }, [el({ width: 10, height: 10 })]);
  const td2 = el({ display: 'table-cell', width: 80, height: 15 }, [el({ width: 10, height: 15 })]);
  const table = el({ display: 'table', width: 200 }, [el({ display: 'table-row' }, [td1, td2])]);
  const root = el({ width: 300 }, [table]);
  const res = layoutTree(root, {
    getStyleRecord,
    viewport: { width: 800, height: 600 },
    getTableStyle: () => ({ tableLayout: 'fixed' }),
  });
  assertRect(res, td1, [0, 0, 100, 15]);
  assertRect(res, td2, [100, 0, 80, 15]);
});

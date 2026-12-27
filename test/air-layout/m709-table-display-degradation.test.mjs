// M709: table-* DISPLAY values have no table layout algorithm yet; the layout
// engine maps every table-* value to documented BLOCK-flow degradation. Tests
// pin the degradation against explicit display:block geometry and cover the
// resolver -> layout lockstep for HTML table markup.
import test from 'node:test';
import assert from 'node:assert/strict';

import { layoutTree, LAYOUT_SPEC } from '../../src/air-layout/js-layout.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  DISPLAY,
  STYLE_U32,
  readStyleU32,
} from '../../src/air-contracts/style-contract.mjs';
import { el, layout, charMeasurer, text } from './helpers.mjs';

const VP = { width: 800, height: 600 };

const TABLE_DISPLAY_NAMES = Object.freeze([
  'table',
  'inline-table',
  'table-row-group',
  'table-header-group',
  'table-footer-group',
  'table-row',
  'table-cell',
  'table-column-group',
  'table-column',
  'table-caption',
]);

function rectOf(res, node) {
  const box = res.nodes.get(node);
  return box ? [box.x, box.y, box.w, box.h] : null;
}

test('M709 every table-* display value degrades to BLOCK flow geometry', () => {
  assert.equal(LAYOUT_SPEC.tableDisplayDegradation.includes('layoutTable'), true);
  assert.ok(LAYOUT_SPEC.displays.some((entry) => entry.includes('TABLE..TABLE_CAPTION-as-BLOCK')));
  for (const name of TABLE_DISPLAY_NAMES) {
    const cell = el({ display: name, width: 100, height: 10 });
    const after = el({ width: 50, height: 5 });
    const root = el({ width: 300 }, [cell, after]);
    const res = layout(root);
    assert.deepEqual(rectOf(res, cell), [0, 0, 100, 10], `${name} cell`);
    assert.deepEqual(rectOf(res, after), [0, 10, 50, 5], `${name} after sibling starts below`);
    assert.equal(res.nodes.get(root).h, 15, `${name} root height`);

    const baseCell = el({ display: 'block', width: 100, height: 10 });
    const baseAfter = el({ width: 50, height: 5 });
    const baseRoot = el({ width: 300 }, [baseCell, baseAfter]);
    const base = layout(baseRoot);
    assert.deepEqual(rectOf(res, cell), rectOf(base, baseCell), `${name} matches BLOCK`);
    assert.deepEqual(rectOf(res, after), rectOf(base, baseAfter), `${name} after matches BLOCK`);
  }
});

test('M709 table/table-row/table-cell structures stack as nested blocks (no row or column grouping)', () => {
  const td1 = el({ display: 'table-cell', width: 100, height: 10 });
  const td2 = el({ display: 'table-cell', width: 80, height: 15 });
  const tr = el({ display: 'table-row' }, [td1, td2]);
  const table = el({ display: 'table', width: 200 }, [tr]);
  const after = el({ width: 50, height: 5 });
  const root = el({ width: 300 }, [table, after]);
  const res = layout(root);
  assert.deepEqual(rectOf(res, td1), [0, 0, 100, 10]);
  assert.deepEqual(rectOf(res, td2), [0, 10, 80, 15], 'cells stack vertically, not side-by-side');
  assert.deepEqual(rectOf(res, tr), [0, 0, 200, 25]);
  assert.deepEqual(rectOf(res, table), [0, 0, 200, 25]);
  assert.deepEqual(rectOf(res, after), [0, 25, 50, 5]);

  const bTd1 = el({ display: 'block', width: 100, height: 10 });
  const bTd2 = el({ display: 'block', width: 80, height: 15 });
  const bTr = el({ display: 'block' }, [bTd1, bTd2]);
  const bTable = el({ display: 'block', width: 200 }, [bTr]);
  const bAfter = el({ width: 50, height: 5 });
  const base = layout(el({ width: 300 }, [bTable, bAfter]));
  assert.deepEqual(rectOf(res, td1), rectOf(base, bTd1));
  assert.deepEqual(rectOf(res, td2), rectOf(base, bTd2));
  assert.deepEqual(rectOf(res, tr), rectOf(base, bTr));
  assert.deepEqual(rectOf(res, table), rectOf(base, bTable));
  assert.deepEqual(rectOf(res, after), rectOf(base, bAfter));
});

test('M709 inline-table degrades to block-level flow (not inline placement)', () => {
  const m = charMeasurer(10, 20);
  const t = text('hi');
  const box = el({ display: 'inline-table', width: 100, height: 10 });
  const root = el({ width: 300 }, [t, box]);
  const res = layout(root, { measureTextRun: m });
  assert.equal(res.nodes.get(t).y, 0);
  assert.equal(res.nodes.get(box).y, 20, 'inline-table starts on a new block line below the text');

  const bm = charMeasurer(10, 20);
  const bt = text('hi');
  const bbox = el({ display: 'block', width: 100, height: 10 });
  const broot = el({ width: 300 }, [bt, bbox]);
  const base = layout(broot, { measureTextRun: bm });
  assert.deepEqual(rectOf(res, box), rectOf(base, bbox));
  assert.equal(res.nodes.get(root).h, base.nodes.get(broot).h);
});

test('M709 table display ignores grid props and never calls options.getGridStyle', () => {
  let gridCalls = 0;
  const cell = el({ display: 'table-cell', width: 120, height: 20 });
  const after = el({ width: 40, height: 5 });
  const root = el({ width: 300 }, [cell, after]);
  const res = layout(root, {
    getGridStyle: () => {
      gridCalls += 1;
      return { gridTemplateColumns: '50px 50px' };
    },
  });
  assert.equal(gridCalls, 0, 'table-* degradation must not route through grid layout');
  assert.deepEqual(rectOf(res, cell), [0, 0, 120, 20]);
  assert.deepEqual(rectOf(res, after), [0, 20, 40, 5]);
});

function domNode(tagName, style = {}, children = []) {
  const node = {
    nodeId: domNode.nextId,
    tagName: tagName.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: '',
    attributes: {},
    style,
    flags: 0,
  };
  domNode.nextId += 1;
  for (const child of children) {
    child.parentNode = node;
    node.childNodes.push(child);
  }
  return node;
}
domNode.nextId = 1;

test('M709 resolver + layout lockstep: HTML table UA markup resolves table-* and lays out as block flow', () => {
  const td1 = domNode('td', { width: '100px', height: '10px' });
  const td2 = domNode('td', { width: '80px', height: '15px' });
  const tr = domNode('tr', {}, [td1, td2]);
  const table = domNode('table', { width: '200px' }, [tr]);
  const after = domNode('div', { width: '50px', height: '5px' });
  const root = domNode('div', { width: '300px' }, [table, after]);
  const doc = {
    nodeId: 0,
    tagName: '#DOCUMENT',
    parentNode: null,
    childNodes: [root],
    textContent: '',
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
  root.parentNode = doc;

  const resolver = new StyleResolver();
  const resolved = resolver.resolveTree(doc, { viewport: VP });
  assert.equal(readStyleU32(resolved.styles.get(table), STYLE_U32.DISPLAY), DISPLAY.TABLE);
  assert.equal(readStyleU32(resolved.styles.get(tr), STYLE_U32.DISPLAY), DISPLAY.TABLE_ROW);
  assert.equal(readStyleU32(resolved.styles.get(td1), STYLE_U32.DISPLAY), DISPLAY.TABLE_CELL);
  assert.equal(readStyleU32(resolved.styles.get(td2), STYLE_U32.DISPLAY), DISPLAY.TABLE_CELL);

  const res = layoutTree(root, {
    getStyleRecord: (node) => resolved.styles.get(node) || null,
    viewport: VP,
  });
  assert.deepEqual(rectOf(res, td1), [0, 0, 100, 10]);
  assert.deepEqual(rectOf(res, td2), [0, 10, 80, 15], 'resolved table cells still stack as block flow');
  assert.deepEqual(rectOf(res, tr), [0, 0, 200, 25]);
  assert.deepEqual(rectOf(res, table), [0, 0, 200, 25]);
  assert.deepEqual(rectOf(res, after), [0, 25, 50, 5]);
  assert.equal(res.nodes.get(td2).x, res.nodes.get(td1).x);
});

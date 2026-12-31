// M709 (contract) + M868 (engine): table-* DISPLAY values 9..18 are kept as
// rawDisplay in snapshots while `display` still normalizes to BLOCK. Genuine
// table boxes dispatch to layoutTable (see m868-table-layout.test.mjs for the
// table geometry pins). Orphan table-internal boxes outside a table keep the
// documented BLOCK-flow degradation pinned here against explicit
// display:block geometry, plus the style-kernel -> layout lockstep for HTML
// table markup (which now lays out as a real table).
import test from 'node:test';
import assert from 'node:assert/strict';

import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { DISPLAY } from '../../src/air-contracts/style-contract.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { normalizeStyle } from '../../src/air-runtime/render-plan-style.mjs';
import './helpers.mjs';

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

const rowCache = new Map();

function v2RowForStyle(styleSpec) {
  const declarations = {};
  for (const [prop, value] of Object.entries(styleSpec)) {
    const cssName = prop.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
    declarations[cssName] = typeof value === 'number' && prop !== 'lineHeight' ? `${value}px` : String(value);
  }
  const cacheKey = JSON.stringify(declarations);
  if (rowCache.has(cacheKey)) return rowCache.get(cacheKey);
  const harness = createKernelTestHarness([{ selector: 'div', declarations }]);
  try {
    const dummy = { nodeType: 1, tagName: 'DIV', className: '', childNodes: [], attributes: {}, style: {} };
    harness.resolveTree(dummy, { viewport: VP });
    const row = harness.getStyleRecordV2(dummy);
    rowCache.set(cacheKey, row);
    return row;
  } finally {
    harness.dispose();
  }
}

function layoutWithV2(root, options = {}) {
  const engine = createLayoutEngine();
  return engine.layoutTree(root, {
    viewport: VP,
    getStyleRecordV2: (node) => node._v2Row || null,
    ...options,
  });
}

function layoutNode(styleSpec, children = []) {
  const node = {
    nodeId: layoutNode.nextId++,
    nodeType: 1,
    tagName: 'DIV',
    type: undefined,
    text: '',
    textContent: '',
    children,
    childNodes: children,
    parentNode: null,
    _v2Row: v2RowForStyle(styleSpec),
  };
  for (const child of children) child.parentNode = node;
  return node;
}
layoutNode.nextId = 1;

test('M868 orphan table-cell pair under a plain div still stacks as blocks (no table context)', () => {
  const td1 = layoutNode({ display: 'table-cell', width: 100, height: 10 });
  const td2 = layoutNode({ display: 'table-cell', width: 80, height: 15 });
  const root = layoutNode({ display: 'block', width: 300 }, [td1, td2]);
  const res = layoutWithV2(root);
  assert.deepEqual(rectOf(res, td1), [0, 0, 100, 10]);
  assert.deepEqual(rectOf(res, td2), [0, 10, 80, 15]);
  assert.equal(res.nodes.get(root).h, 25);
});

test('M868 orphan table display ignores grid props and never calls options.getGridStyle', () => {
  let gridCalls = 0;
  const cell = layoutNode({ display: 'table-cell', width: 120, height: 20 });
  const after = layoutNode({ display: 'block', width: 40, height: 5 });
  const root = layoutNode({ display: 'block', width: 300 }, [cell, after]);
  const res = layoutWithV2(root, {
    getGridStyle: () => {
      gridCalls += 1;
      return { gridTemplateColumns: '50px 50px' };
    },
  });
  assert.equal(gridCalls, 0, 'orphan table-* degradation must not route through grid layout');
  assert.deepEqual(rectOf(res, cell), [0, 0, 120, 20]);
  assert.deepEqual(rectOf(res, after), [0, 20, 40, 5]);
});

test('M709 kernel keeps table-cell enum in v2 style rows while orphan layout stacks as blocks', () => {
  const harness = createKernelTestHarness([{ selector: '.t', declarations: { display: 'table-cell' } }]);
  try {
    const node = { nodeId: 1, nodeType: 1, tagName: 'DIV', parentNode: null, childNodes: [], className: 't', attributes: {}, style: {} };
    harness.resolveTree(node, { viewport: VP });
    const row = harness.getStyleRecordV2(node);
    assert.equal(
      normalizeStyle(null, null, null, { words: row, tables: harness.getStyleRecordV2SideTables() }).display,
      DISPLAY.TABLE_CELL,
    );
  } finally {
    harness.dispose();
  }
});

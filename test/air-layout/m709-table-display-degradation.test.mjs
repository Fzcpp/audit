// M709 (contract) + M868 (engine): table-* DISPLAY values 9..18 are kept as
// rawDisplay in snapshots while `display` still normalizes to BLOCK. Genuine
// table boxes dispatch to layoutTable (see m868-table-layout.test.mjs for the
// table geometry pins). Orphan table-internal boxes outside a table keep the
// documented BLOCK-flow degradation pinned here against explicit
// display:block geometry, plus the resolver -> layout lockstep for HTML
// table markup (which now lays out as a real table).
import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  DISPLAY,
  STYLE_U32,
  readStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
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

test('M868 orphan table-cell pair under a plain div still stacks as blocks (no table context)', () => {
  const td1 = el({ display: 'table-cell', width: 100, height: 10 });
  const td2 = el({ display: 'table-cell', width: 80, height: 15 });
  const root = el({ width: 300 }, [td1, td2]);
  const res = layout(root);
  assert.deepEqual(rectOf(res, td1), [0, 0, 100, 10]);
  assert.deepEqual(rectOf(res, td2), [0, 10, 80, 15]);
  assert.equal(res.nodes.get(root).h, 25);
});

test('M868 orphan table display ignores grid props and never calls options.getGridStyle', () => {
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
  assert.equal(gridCalls, 0, 'orphan table-* degradation must not route through grid layout');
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

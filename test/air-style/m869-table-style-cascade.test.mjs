import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { STYLE_STRIDE_U32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { append, doc, el, removeChild, textNode } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

function tableDefaults(overrides = {}) {
  return {
    tableLayout: 'auto',
    borderCollapse: 'separate',
    borderSpacing: '0px',
    captionSide: 'top',
    emptyCells: 'show',
    ...overrides,
  };
}

test('getTableStyle returns null before resolution, for plain nodes and text nodes', () => {
  const r = new StyleResolver();
  const plain = el('div');
  assert.equal(r.getTableStyle(plain), null);
  assert.equal(r.getTableStyle(null), null);
  r.setRules([]);
  r.resolveTree(plain, { viewport: VP });
  assert.equal(r.getTableStyle(plain), null);
  assert.equal(r.getTableStyle(textNode('hi')), null);
  // UA table display defaults alone do not create a table style record.
  const table = el('table');
  r.resolveTree(table, { viewport: VP });
  assert.equal(r.getTableStyle(table), null);
  r.invalidateAll();
  assert.equal(r.getTableStyle(plain), null);
});

test('getTableStyle parses all five longhands with documented initial defaults', () => {
  const r = new StyleResolver();
  r.setRules([
    {
      selector: '.t',
      declarations: {
        tableLayout: 'fixed',
        borderCollapse: 'collapse',
        borderSpacing: '2px 4px',
        captionSide: 'bottom',
        emptyCells: 'hide',
      },
    },
    { selector: '.partial', declarations: { tableLayout: 'fixed' } },
  ]);
  const t = el('table', { className: 't' });
  const partial = el('div', { className: 'partial' });
  r.resolveTree(doc([t, partial]), { viewport: VP });
  assert.deepEqual(r.getTableStyle(t), tableDefaults({
    tableLayout: 'fixed',
    borderCollapse: 'collapse',
    borderSpacing: '2px 4px',
    captionSide: 'bottom',
    emptyCells: 'hide',
  }));
  assert.deepEqual(r.getTableStyle(partial), tableDefaults({ tableLayout: 'fixed' }));
});

test('table keywords normalize to lowercase and spacing tokens stay verbatim', () => {
  const r = new StyleResolver();
  r.setRules([{
    selector: '.t',
    declarations: {
      tableLayout: 'FIXED',
      borderCollapse: 'Collapse',
      borderSpacing: '1PX 2Em',
      captionSide: 'BLOCK-START',
      emptyCells: 'HIDE',
    },
  }]);
  const t = el('table', { className: 't' });
  r.resolveTree(t, { viewport: VP });
  assert.deepEqual(r.getTableStyle(t), tableDefaults({
    tableLayout: 'fixed',
    borderCollapse: 'collapse',
    borderSpacing: '1PX 2Em',
    captionSide: 'block-start',
    emptyCells: 'hide',
  }));
});

test('table side table honors cascade specificity, order, inline priority and !important', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.x', declarations: { tableLayout: 'auto', captionSide: 'bottom', borderSpacing: '1px' } },
    { selector: 'div.x', declarations: { tableLayout: 'fixed' } },
    { selector: '.x', declarations: { captionSide: 'top !important' } },
    { selector: '.o', declarations: { emptyCells: 'hide' }, order: 1 },
    { selector: '.o', declarations: { emptyCells: 'show' }, order: 5 },
  ]);
  const n1 = el('div', { className: 'x' });
  const n2 = el('div', { className: 'x', style: { tableLayout: 'auto', captionSide: 'bottom' } });
  const n3 = el('div', { className: 'x', style: { captionSide: 'bottom !important' } });
  const o = el('div', { className: 'o' });
  r.resolveTree(doc([n1, n2, n3, o]), { viewport: VP });

  const s1 = r.getTableStyle(n1);
  assert.equal(s1.tableLayout, 'fixed');
  assert.equal(s1.captionSide, 'top');
  assert.equal(s1.borderSpacing, '1px');

  const s2 = r.getTableStyle(n2);
  assert.equal(s2.tableLayout, 'auto');
  assert.equal(s2.captionSide, 'top');

  const s3 = r.getTableStyle(n3);
  assert.equal(s3.captionSide, 'bottom');
  assert.equal(s3.tableLayout, 'fixed');

  assert.equal(r.getTableStyle(o).emptyCells, 'show');
});

test('invalid table declarations are ignored and a valid lower one wins', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.t', declarations: { tableLayout: 'fixed', borderSpacing: '2px 4px', captionSide: 'bottom' } },
    { selector: '.t.bad', declarations: { tableLayout: 'banana', borderSpacing: '-3px', captionSide: 'middle' } },
    { selector: '.only-bad', declarations: { tableLayout: 'banana', emptyCells: 'hidden' } },
  ]);
  const t = el('table', { className: 't bad' });
  const onlyBad = el('div', { className: 'only-bad' });
  r.resolveTree(doc([t, onlyBad]), { viewport: VP });
  assert.deepEqual(r.getTableStyle(t), tableDefaults({
    tableLayout: 'fixed',
    borderSpacing: '2px 4px',
    captionSide: 'bottom',
  }));
  assert.equal(r.getTableStyle(onlyBad), null);
});

test('border-collapse and border-spacing inherit; the other three do not', () => {
  const r = new StyleResolver();
  r.setRules([{
    selector: '.p',
    declarations: {
      tableLayout: 'fixed',
      borderCollapse: 'collapse',
      borderSpacing: '3px 5px',
      captionSide: 'bottom',
      emptyCells: 'hide',
    },
  }]);
  const cell = el('td');
  const row = el('tr', { children: [cell] });
  const p = el('table', { className: 'p', children: [row] });
  r.resolveTree(p, { viewport: VP });

  assert.deepEqual(r.getTableStyle(cell), tableDefaults({
    borderCollapse: 'collapse',
    borderSpacing: '3px 5px',
  }));
  assert.deepEqual(r.getTableStyle(row), tableDefaults({
    borderCollapse: 'collapse',
    borderSpacing: '3px 5px',
  }));
});

test('explicit inherit copies all five table values from the parent', () => {
  const r = new StyleResolver();
  r.setRules([
    {
      selector: '.p',
      declarations: {
        tableLayout: 'fixed',
        borderCollapse: 'collapse',
        borderSpacing: '3px 5px',
        captionSide: 'left',
        emptyCells: 'hide',
      },
    },
    {
      selector: '.c',
      declarations: {
        tableLayout: 'inherit',
        borderCollapse: 'inherit',
        borderSpacing: 'inherit',
        captionSide: 'inherit',
        emptyCells: 'inherit',
      },
    },
  ]);
  const c = el('span', { className: 'c' });
  const p = el('table', { className: 'p', children: [c] });
  r.resolveTree(p, { viewport: VP });
  assert.deepEqual(r.getTableStyle(c), tableDefaults({
    tableLayout: 'fixed',
    borderCollapse: 'collapse',
    borderSpacing: '3px 5px',
    captionSide: 'left',
    emptyCells: 'hide',
  }));
});

test('initial and unset reset table values; unset inherits the two inherited longhands', () => {
  const r = new StyleResolver();
  r.setRules([
    {
      selector: '.p',
      declarations: {
        tableLayout: 'fixed',
        borderCollapse: 'collapse',
        borderSpacing: '3px',
        captionSide: 'bottom',
        emptyCells: 'hide',
      },
    },
    {
      selector: '.c',
      declarations: {
        tableLayout: 'unset',
        borderCollapse: 'initial',
        borderSpacing: 'unset',
        captionSide: 'initial',
        emptyCells: 'unset',
      },
    },
  ]);
  const c = el('span', { className: 'c' });
  const p = el('table', { className: 'p', children: [c] });
  r.resolveTree(p, { viewport: VP });
  // tableLayout/emptyCells/captionSide: unset/initial -> initial (non-inherited).
  // borderCollapse: initial -> 'separate'. borderSpacing: unset -> inherit -> '3px'.
  assert.deepEqual(r.getTableStyle(c), tableDefaults({ borderSpacing: '3px' }));
});

test('var() resolves into table declarations and a missing var drops the declaration', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.p', declarations: { '--s': '4px 6px', '--cs': 'bottom' } },
    { selector: '.t', declarations: { borderSpacing: 'var(--s)', captionSide: 'var(--cs)' } },
    { selector: '.t.bad', declarations: { borderSpacing: 'var(--missing)', captionSide: 'var(--missing)' } },
  ]);
  const t = el('table', { className: 't bad' });
  const p = el('div', { className: 'p', children: [t] });
  r.resolveTree(p, { viewport: VP });
  assert.deepEqual(r.getTableStyle(t), tableDefaults({
    borderSpacing: '4px 6px',
    captionSide: 'bottom',
  }));
});

test('calc() border-spacing tokens are kept verbatim and negative calc is ignored', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.a', declarations: { borderSpacing: 'calc(2px + 3px)' } },
    { selector: '.b', declarations: { borderSpacing: '2px' } },
    { selector: '.b.neg', declarations: { borderSpacing: 'calc(2px - 5px)' } },
    { selector: '.c', declarations: { borderSpacing: 'calc(1em - 1px)' } },
  ]);
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b neg' });
  const c = el('div', { className: 'c' });
  r.resolveTree(doc([a, b, c]), { viewport: VP });
  assert.equal(r.getTableStyle(a).borderSpacing, 'calc(2px + 3px)');
  assert.equal(r.getTableStyle(b).borderSpacing, '2px');
  assert.equal(r.getTableStyle(c).borderSpacing, 'calc(1em - 1px)');
});

test('table side table follows resolveNode, invalidateAll, resolveDirty and node removal', () => {
  const r = new StyleResolver();
  r.setRules([{ selector: '.t', declarations: { tableLayout: 'fixed' } }]);
  const node = el('table', { className: 't' });
  assert.equal(r.getTableStyle(node), null);
  r.resolveNode(node, { viewport: VP });
  const first = r.getTableStyle(node);
  assert.equal(first.tableLayout, 'fixed');
  assert.equal(r.getTableStyle(node), first);

  node.style = { tableLayout: 'auto' };
  r.resolveDirty([{ node, mask: DIRTY.STYLE }], { viewport: VP });
  const second = r.getTableStyle(node);
  assert.equal(second.tableLayout, 'auto');
  assert.notEqual(second, first);

  r.invalidateAll();
  assert.equal(r.getTableStyle(node), null);
  r.resolveTree(node, { viewport: VP });
  assert.equal(r.getTableStyle(node).tableLayout, 'auto');

  const parent = el('div');
  const child = el('table', { className: 't' });
  append(parent, child);
  r.resolveTree(parent, { viewport: VP });
  assert.equal(r.getTableStyle(child).tableLayout, 'fixed');
  removeChild(parent, child);
  r.resolveTree(parent, { viewport: VP });
  assert.equal(r.getTableStyle(child), null);
});

test('parent border-spacing change re-resolves an inheriting child', () => {
  const r = new StyleResolver();
  r.setRules([{ selector: '.t', declarations: { borderCollapse: 'collapse' } }]);
  const cell = el('td');
  const p = el('table', { className: 't', style: { borderSpacing: '2px' }, children: [cell] });
  r.resolveTree(p, { viewport: VP });
  assert.equal(r.getTableStyle(cell).borderSpacing, '2px');

  p.style = { borderSpacing: '9px' };
  r.resolveDirty([{ node: p, mask: DIRTY.STYLE }], { viewport: VP });
  assert.equal(r.getTableStyle(cell).borderSpacing, '9px');
});

test('table style side table supports resolved pseudo-elements', () => {
  const r = new StyleResolver();
  r.setRules([{
    selector: '.q::before',
    declarations: { content: '""', tableLayout: 'fixed', emptyCells: 'hide' },
  }]);
  const q = el('div', { className: 'q' });
  r.resolveTree(q, { viewport: VP });
  assert.equal(r.getTableStyle(q), null);
  assert.equal(r.getTableStyle(q, '::before'), null);
  assert.ok(r.resolvePseudo(q, '::before', { viewport: VP }));
  assert.deepEqual(r.getTableStyle(q, '::before'), tableDefaults({
    tableLayout: 'fixed',
    emptyCells: 'hide',
  }));
  assert.equal(r.getTableStyle(q, '::after'), null);
  assert.equal(r.getTableStyle(q, '!!'), null);
  assert.equal(r.getTableStyle(q), null);
});

test('StyleRecord stride stays 80 with table declarations present', () => {
  const r = new StyleResolver();
  r.setRules([{
    selector: '.t',
    declarations: {
      tableLayout: 'fixed',
      borderCollapse: 'collapse',
      borderSpacing: '2px 4px',
      captionSide: 'bottom',
      emptyCells: 'hide',
    },
  }]);
  const t = el('table', { className: 't' });
  const { styles } = r.resolveTree(t, { viewport: VP });
  assert.equal(styles.get(t).u32.length, STYLE_STRIDE_U32);
  assert.equal(STYLE_STRIDE_U32, 80);
});

test('table style record passes the air-contracts side-record validator', async () => {
  const { validateTableStyleRecord } = await import('../../src/air-contracts/side-records.mjs');
  const r = new StyleResolver();
  r.setRules([{
    selector: '.t',
    declarations: {
      tableLayout: 'fixed',
      borderCollapse: 'collapse',
      borderSpacing: '2px 4px',
      captionSide: 'bottom',
      emptyCells: 'hide',
    },
  }]);
  const t = el('table', { className: 't' });
  r.resolveTree(t, { viewport: VP });
  assert.deepEqual(validateTableStyleRecord(r.getTableStyle(t), { strict: true }), { ok: true, errors: [] });
});

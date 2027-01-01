/**
 * M856 (落实 M823 table study): air-vnode 表格 IDL 面。
 *
 * - HTMLTableCellElement (td/th): colSpan/rowSpan unsigned-long 内容属性
 *   反射 (缺失/非法回退 1, colspan=0 保留 0, setter 钳制与上限),
 *   headers/scope/abbr 字符串反射, cellIndex 网格派生 (跳过 rowspan 占用).
 * - HTMLTableElement: caption/tHead/tFoot 归属查询, rows/tBodies 稳定身份
 *   实时集合, deleteRow/insertRow/deleteCaption/createCaption/createTHead/
 *   createTFoot/createTBody; 裸 <tr> 表 tBodies 为空 (隐含 tbody 不合成,
 *   已披露差异, 见 nodes.mjs 表格面头注).
 * - HTMLTableRowElement: rowIndex/sectionRowIndex/cells/insertCell/deleteCell.
 * - 样式面长手映射钉: table-layout/border-collapse/border-spacing/
 *   caption-side/empty-cells 五长手的 grammar 校验 + kebab<->camel 互转
 *   + cssText 往返 + captionSide CSS Tables 3 全集补齐 (M856 修正).
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const previousProvider = getInlineCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const coreAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(coreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousProvider);
});

test('M856: td/th colSpan/rowSpan default to 1 and reflect content attributes', () => {
  const doc = createVirtualDocument();
  const td = doc.createElement('td');
  const th = doc.createElement('th');
  assert.equal(td.colSpan, 1);
  assert.equal(td.rowSpan, 1);
  assert.equal(th.colSpan, 1);
  assert.equal(th.rowSpan, 1);
  td.setAttribute('colspan', '3');
  td.setAttribute('rowspan', '2');
  assert.equal(td.colSpan, 3);
  assert.equal(td.rowSpan, 2);
  td.colSpan = 4;
  td.rowSpan = 5;
  assert.equal(td.getAttribute('colspan'), '4');
  assert.equal(td.getAttribute('rowspan'), '5');
  td.removeAttribute('colspan');
  td.removeAttribute('rowspan');
  assert.equal(td.colSpan, 1);
  assert.equal(td.rowSpan, 1);
});

test('M856: colSpan/rowSpan invalid attributes fall back to 1, zero is preserved', () => {
  const doc = createVirtualDocument();
  const td = doc.createElement('td');
  for (const bad of ['x', '-2', '2.5', '', '  ']) {
    td.setAttribute('colspan', bad);
    assert.equal(td.colSpan, 1, `colspan=${JSON.stringify(bad)}`);
    td.setAttribute('rowspan', bad);
    assert.equal(td.rowSpan, 1, `rowspan=${JSON.stringify(bad)}`);
  }
  td.setAttribute('colspan', '0');
  td.setAttribute('rowspan', '0');
  // colspan=0/rowspan=0 是 HTML span 模型的合法展开信号, 反射层保留 0.
  assert.equal(td.colSpan, 0);
  assert.equal(td.rowSpan, 0);
  td.setAttribute('colspan', ' 2 ');
  assert.equal(td.colSpan, 2);
  td.setAttribute('colspan', '+3');
  assert.equal(td.colSpan, 3);
  td.setAttribute('rowspan', '70000');
  assert.equal(td.rowSpan, 65535, 'rowSpan reads clamp to the HTML table-model cap');
  td.setAttribute('colspan', '2000');
  assert.equal(td.colSpan, 1000, 'colSpan reads clamp to the HTML table-model cap');
});

test('M856: colSpan/rowSpan setters coerce like unsigned long (truncate, clamp, ignore non-finite)', () => {
  const doc = createVirtualDocument();
  const td = doc.createElement('td');
  td.colSpan = 2.9;
  assert.equal(td.colSpan, 2);
  td.colSpan = -1;
  assert.equal(td.colSpan, 0);
  assert.equal(td.getAttribute('colspan'), '0');
  td.colSpan = 5000;
  assert.equal(td.colSpan, 1000);
  td.rowSpan = 99999;
  assert.equal(td.rowSpan, 65535);
  td.rowSpan = '3';
  assert.equal(td.rowSpan, 3);
  td.colSpan = NaN;
  assert.equal(td.colSpan, 1000, 'non-finite setter is ignored, attribute unchanged');
  td.colSpan = Infinity;
  assert.equal(td.colSpan, 1000);
  td.colSpan = 'x';
  assert.equal(td.colSpan, 1000);
});

test('M856: headers/scope/abbr are string attribute reflections on td/th only', () => {
  const doc = createVirtualDocument();
  const td = doc.createElement('td');
  assert.equal(td.headers, '');
  assert.equal(td.scope, '');
  assert.equal(td.abbr, '');
  td.headers = 'h1 h2';
  td.scope = 'row';
  td.abbr = 'abbrv';
  assert.equal(td.getAttribute('headers'), 'h1 h2');
  assert.equal(td.getAttribute('scope'), 'row');
  assert.equal(td.getAttribute('abbr'), 'abbrv');
  td.setAttribute('headers', 'h3');
  assert.equal(td.headers, 'h3');
  const div = doc.createElement('div');
  assert.equal(div.headers, undefined);
  assert.equal(div.scope, undefined);
  assert.equal(div.abbr, undefined);
});

test('M856: table cell surface is HTML-namespace only (SVG td and other tags excluded)', () => {
  const doc = createVirtualDocument();
  const svgTd = doc.createElementNS('http://www.w3.org/2000/svg', 'td');
  assert.equal(svgTd.colSpan, undefined);
  assert.equal(svgTd.rowSpan, undefined);
  const svgTable = doc.createElementNS('http://www.w3.org/2000/svg', 'table');
  assert.equal(svgTable.rows, undefined);
  const tr = doc.createElement('tr');
  assert.equal(tr.colSpan, undefined, 'tr has rows surface, not cell surface');
  const td = doc.createElement('td');
  assert.equal(td.rows, undefined, 'td has cell surface, not table surface');
  assert.equal(td.rowIndex, undefined);
});

test('M856: cellIndex skips rowspan-occupied columns in table grid order', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<table><tbody>'
    + '<tr><td id="a" rowspan="2">A</td><td id="b">B</td></tr>'
    + '<tr><td id="c">C</td></tr>'
    + '</tbody></table>';
  assert.equal(doc.getElementById('a').cellIndex, 0);
  assert.equal(doc.getElementById('b').cellIndex, 1);
  assert.equal(doc.getElementById('c').cellIndex, 1, 'rowspan carry pushes C past column 0');
  // colspan width counts toward following cells' indices.
  const a = doc.getElementById('a');
  a.colSpan = 2;
  assert.equal(doc.getElementById('b').cellIndex, 2);
  assert.equal(doc.getElementById('c').cellIndex, 2);
  // No <tr> ancestor: -1.
  const loose = doc.createElement('td');
  assert.equal(loose.cellIndex, -1);
  const inDiv = doc.createElement('div');
  inDiv.appendChild(loose);
  assert.equal(loose.cellIndex, -1);
  // rowspan=0 carries to end of row group (HTML span semantics reflected in grid).
  const doc2 = createVirtualDocument();
  doc2.body.innerHTML = '<table><tbody>'
    + '<tr><td id="z" rowspan="0">Z</td><td id="y">Y</td></tr>'
    + '<tr><td id="x">X</td></tr>'
    + '</tbody></table>';
  assert.equal(doc2.getElementById('x').cellIndex, 1);
});

test('M856: table rows/tBodies/caption/tHead/tFoot derived views with nested-table isolation', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<table id="t">'
    + '<caption id="cap">C</caption>'
    + '<thead><tr><th>H</th></tr></thead>'
    + '<tbody><tr><td>1</td></tr><tr><td>2</td></tr></tbody>'
    + '<tfoot><tr><td>F</td></tr></tfoot>'
    + '<tbody><tr><td>3</td></tr></tbody>'
    + '</table>';
  const t = doc.getElementById('t');
  assert.equal(t.caption.id, 'cap');
  assert.equal(t.tHead.tagName, 'THEAD');
  assert.equal(t.tFoot.tagName, 'TFOOT');
  assert.equal(t.rows.length, 5);
  assert.equal(t.tBodies.length, 2);
  assert.equal(t.tBodies[0].tagName, 'TBODY');
  // Deeper: nested table rows do not leak into the outer table.
  const doc2 = createVirtualDocument();
  doc2.body.innerHTML = '<table id="o"><tbody><tr><td id="cell">'
    + '<table id="i"><tbody><tr><td>in</td></tr></tbody></table>'
    + '</td></tr></tbody></table>';
  assert.equal(doc2.getElementById('o').rows.length, 1);
  assert.equal(doc2.getElementById('i').rows.length, 1);
  assert.equal(doc2.getElementById('o').tBodies.length, 1);
});

test('M856: rows/tBodies/cells are stable-identity live collections', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<table id="t"><tbody><tr id="r0"><td id="c0">a</td></tr></tbody></table>';
  const t = doc.getElementById('t');
  const rowsRef = t.rows;
  assert.equal(t.rows, rowsRef, 'same collection object across reads');
  assert.equal(rowsRef.length, 1);
  assert.equal(rowsRef.item(0).id, 'r0');
  assert.equal(rowsRef.item(9), null);
  assert.equal(rowsRef.namedItem('r0').id, 'r0');
  assert.equal(rowsRef.namedItem('missing'), null);
  const tr = rowsRef[0];
  const cellsRef = tr.cells;
  assert.equal(tr.cells, cellsRef);
  assert.equal(cellsRef.length, 1);
  const newCell = tr.insertCell(-1);
  newCell.id = 'c1';
  assert.equal(cellsRef.length, 2, 'held cells reference sees the mutation');
  const newRow = t.insertRow(-1);
  newRow.id = 'r1';
  assert.equal(rowsRef.length, 2, 'held rows reference sees the mutation');
  assert.equal(rowsRef[1], newRow);
  // Spread / Array.from / map work through the live iterator.
  assert.deepEqual([...rowsRef].map((r) => r.id), ['r0', 'r1']);
  assert.deepEqual(Array.from(cellsRef).map((c) => c.id), ['c0', 'c1']);
});

test('M856: bare <tr> table reports rows but no synthesized tBodies (documented divergence)', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<table id="t"><tr><td>x</td></tr><tr><td>y</td></tr></table>';
  const t = doc.getElementById('t');
  assert.equal(t.rows.length, 2);
  assert.equal(t.tBodies.length, 0, 'implicit tbody is not synthesized in vnode (see installTableSurface note)');
  assert.equal(t.caption, null);
  assert.equal(t.tHead, null);
  assert.equal(t.tFoot, null);
  // sectionRowIndex falls back to full-table row order with no section ancestor.
  assert.deepEqual([...t.rows].map((r) => r.sectionRowIndex), [0, 1]);
  assert.deepEqual([...t.rows].map((r) => r.rowIndex), [0, 1]);
});

test('M856: caption setter moves/replaces/removes; non-caption assignment throws', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<table id="t"><tbody><tr><td>x</td></tr></tbody></table>';
  const t = doc.getElementById('t');
  assert.equal(t.caption, null);
  const cap = doc.createElement('caption');
  cap.id = 'cap1';
  t.caption = cap;
  assert.equal(t.caption, cap);
  assert.equal(t.childNodes[0], cap, 'assigned caption becomes the first child');
  const cap2 = doc.createElement('caption');
  cap2.id = 'cap2';
  t.caption = cap2;
  assert.equal(cap.parentNode, null, 'previous caption is detached');
  assert.equal(t.caption, cap2);
  t.caption = null;
  assert.equal(t.caption, null);
  assert.equal(cap2.parentNode, null);
  assert.throws(() => { t.caption = doc.createElement('div'); }, TypeError);
  assert.throws(() => { t.caption = 'nope'; }, TypeError);
  // Assigning the current caption is a no-op (no duplicate insertion).
  const cap3 = doc.createElement('caption');
  t.caption = cap3;
  t.caption = cap3;
  assert.equal(t.caption, cap3);
  assert.equal([...t.children].filter((c) => c === cap3).length, 1);
});

test('M856: deleteCaption/createCaption/createTHead/createTFoot/createTBody semantics', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<table id="t"><tbody><tr><td>x</td></tr></tbody></table>';
  const t = doc.getElementById('t');
  const cap = t.createCaption();
  assert.equal(cap.tagName, 'CAPTION');
  assert.equal(t.caption, cap);
  assert.equal(t.createCaption(), cap, 'createCaption returns the existing caption');
  assert.equal(t.childNodes[0], cap);
  t.deleteCaption();
  assert.equal(t.caption, null);
  assert.equal(cap.parentNode, null);
  t.deleteCaption();
  assert.equal(t.caption, null, 'deleteCaption with no caption is a no-op');
  const head = t.createTHead();
  assert.equal(t.tHead, head);
  assert.equal(t.createTHead(), head);
  assert.equal(t.childNodes[0], head, 'thead is inserted as the first element child');
  const foot = t.createTFoot();
  assert.equal(t.tFoot, foot);
  assert.equal(t.createTFoot(), foot);
  assert.equal(t.childNodes[t.childNodes.length - 1], foot, 'tfoot appends at the end');
  const bodyCount = t.tBodies.length;
  const newBody = t.createTBody();
  assert.equal(newBody.tagName, 'TBODY');
  assert.equal(t.tBodies.length, bodyCount + 1);
  assert.ok(
    t.childNodes.indexOf(newBody) < t.childNodes.indexOf(foot),
    'createTBody inserts before tfoot',
  );
});

test('M856: insertRow/deleteRow index semantics including -1 append/delete-last', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<table id="t"><tbody>'
    + '<tr id="r0"><td>0</td></tr><tr id="r1"><td>1</td></tr>'
    + '</tbody></table>';
  const t = doc.getElementById('t');
  const appended = t.insertRow();
  assert.equal(appended.tagName, 'TR');
  assert.equal(t.rows.length, 3);
  assert.equal(t.rows[2], appended);
  const first = t.insertRow(0);
  assert.equal(t.rows[0], first);
  const middle = t.insertRow(2);
  assert.equal(t.rows[2], middle);
  assert.equal(t.rows.length, 5);
  const negOne = t.insertRow(-1);
  assert.equal(t.rows[t.rows.length - 1], negOne, 'insertRow(-1) appends');
  const clamped = t.insertRow(-5);
  assert.equal(t.rows[0], clamped, 'other negative indices clamp to the front');
  // insertRow before a row inside a section inserts into that section.
  assert.equal(clamped.parentNode.tagName, 'TBODY');
  assert.throws(() => t.deleteRow(), TypeError);
  assert.throws(() => t.deleteRow(99), RangeError);
  assert.throws(() => t.deleteRow(-2), RangeError);
  t.deleteRow(-1);
  const afterNeg = [...t.rows];
  assert.equal(afterNeg[afterNeg.length - 1], appended, 'deleteRow(-1) removed the previously last row');
  t.deleteRow(0);
  assert.equal(t.rows[0], first, 'deleteRow(0) removed the clamped front row');
  assert.equal(t.rows[1].id, 'r0');
});

test('M856: rowIndex/sectionRowIndex across thead/tbody/tfoot groups', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<table id="t">'
    + '<thead><tr id="h0"><th>h</th></tr></thead>'
    + '<tbody><tr id="b0"><td>1</td></tr><tr id="b1"><td>2</td></tr></tbody>'
    + '<tfoot><tr id="f0"><td>f</td></tr></tfoot>'
    + '</table>';
  const t = doc.getElementById('t');
  const byId = (id) => doc.getElementById(id);
  assert.equal(byId('h0').rowIndex, 0);
  assert.equal(byId('b0').rowIndex, 1);
  assert.equal(byId('b1').rowIndex, 2);
  assert.equal(byId('f0').rowIndex, 3);
  assert.equal(byId('h0').sectionRowIndex, 0);
  assert.equal(byId('b0').sectionRowIndex, 0);
  assert.equal(byId('b1').sectionRowIndex, 1);
  assert.equal(byId('f0').sectionRowIndex, 0);
  // Detached row: both indices are -1.
  const loose = doc.createElement('tr');
  assert.equal(loose.rowIndex, -1);
  assert.equal(loose.sectionRowIndex, -1);
  assert.equal(t.rows.length, 4);
});

test('M856: insertCell/deleteCell/cells live view for a row', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<table><tbody><tr id="r"><td id="a">A</td><th id="b">B</th></tr></tbody></table>';
  const tr = doc.getElementById('r');
  assert.equal(tr.cells.length, 2);
  assert.deepEqual([...tr.cells].map((c) => c.id), ['a', 'b']);
  assert.equal(tr.cells.item(0).id, 'a');
  assert.equal(tr.cells.namedItem('b').id, 'b');
  const inserted = tr.insertCell(1);
  assert.equal(inserted.tagName, 'TD');
  assert.deepEqual([...tr.cells].map((c) => c.id), ['a', '', 'b']);
  const appended = tr.insertCell();
  assert.equal(tr.cells[tr.cells.length - 1], appended);
  const negOne = tr.insertCell(-1);
  assert.equal(tr.cells[tr.cells.length - 1], negOne);
  assert.throws(() => tr.deleteCell(), TypeError);
  assert.throws(() => tr.deleteCell(99), RangeError);
  assert.throws(() => tr.deleteCell(-2), RangeError);
  tr.deleteCell(-1);
  assert.equal(tr.cells[tr.cells.length - 1], appended, 'deleteCell(-1) removed the last cell');
  tr.deleteCell(0);
  assert.equal(tr.cells[0], inserted);
  assert.deepEqual([...tr.cells].map((c) => c.id), ['', 'b', ''], 'appended cell remains at the end');
});

test('M856: table HTML parsed from markup exposes the full surface (innerHTML/innerText-free path)', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<table id="t"><caption>Cap</caption>'
    + '<tr><td colspan="2" rowspan="2" id="x">X</td><td id="y">Y</td></tr>'
    + '<tr><td id="z">Z</td></tr></table>';
  const t = doc.getElementById('t');
  const x = doc.getElementById('x');
  assert.equal(x.colSpan, 2);
  assert.equal(x.rowSpan, 2);
  assert.equal(doc.getElementById('y').cellIndex, 2);
  assert.equal(doc.getElementById('z').cellIndex, 2);
  assert.equal(t.caption.textContent, 'Cap');
  assert.equal(t.rows.length, 2);
  // Clone keeps the parsed surface + span attributes.
  const clone = x.cloneNode(true);
  assert.equal(clone.colSpan, 2);
  assert.equal(clone.rowSpan, 2);
  const tClone = t.cloneNode(true);
  assert.equal(tClone.rows.length, 2);
  assert.equal(tClone.caption.textContent, 'Cap');
});

test('M856: the five table longhands validate through the Rust inline grammar', () => {
  // Registered longhand set: mirror the Rust registry (inline_grammar.rs) so
  // the table properties stay covered by the production grammar. The
  // authoritative list is the `LONGHAND_GRAMMAR_PROPERTIES` const in
  // crates/audit-style-kernel/src/inline_grammar.rs.
  const registrySource = readFileSync(fileURLToPath(
    new URL('../../crates/audit-style-kernel/src/inline_grammar.rs', import.meta.url),
  ), 'utf8');
  const block = registrySource.match(/pub const LONGHAND_GRAMMAR_PROPERTIES: \[&str; \d+\] = \[([\s\S]*?)\];/);
  assert.ok(block, 'inline_grammar.rs must declare LONGHAND_GRAMMAR_PROPERTIES');
  const registered = [...block[1].matchAll(/"([A-Za-z0-9-]+)"/g)].map((m) => m[1]);
  for (const prop of ['tableLayout', 'borderCollapse', 'borderSpacing', 'captionSide', 'emptyCells']) {
    assert.ok(registered.includes(prop), `${prop} registered in the Rust longhand grammar`);
  }
  // table-layout / border-collapse / empty-cells keyword sets.
  assert.equal(coreAdapter.validateLonghand('tableLayout', 'auto'), true);
  assert.equal(coreAdapter.validateLonghand('tableLayout', 'fixed'), true);
  assert.equal(coreAdapter.validateLonghand('tableLayout', 'FIXED'), true);
  assert.equal(coreAdapter.validateLonghand('tableLayout', 'banana'), false);
  assert.equal(coreAdapter.validateLonghand('tableLayout', 'auto fixed'), false);
  assert.equal(coreAdapter.validateLonghand('borderCollapse', 'collapse'), true);
  assert.equal(coreAdapter.validateLonghand('borderCollapse', 'separate'), true);
  assert.equal(coreAdapter.validateLonghand('borderCollapse', 'banana'), false);
  assert.equal(coreAdapter.validateLonghand('emptyCells', 'show'), true);
  assert.equal(coreAdapter.validateLonghand('emptyCells', 'hide'), true);
  assert.equal(coreAdapter.validateLonghand('emptyCells', 'banana'), false);
  // border-spacing: 1-2 non-negative lengths, no percentages, no negatives.
  assert.equal(coreAdapter.validateLonghand('borderSpacing', '0'), true);
  assert.equal(coreAdapter.validateLonghand('borderSpacing', '2px'), true);
  assert.equal(coreAdapter.validateLonghand('borderSpacing', '2px 4px'), true);
  assert.equal(coreAdapter.validateLonghand('borderSpacing', '-1px'), false);
  assert.equal(coreAdapter.validateLonghand('borderSpacing', '2%'), false);
  assert.equal(coreAdapter.validateLonghand('borderSpacing', '1px 2px 3px'), false);
  assert.equal(coreAdapter.validateLonghand('borderSpacing', 'banana'), false);
  // caption-side: CSS Tables 3 full keyword set (M856 widened from top|bottom).
  for (const kw of ['top', 'bottom', 'left', 'right', 'block-start', 'block-end', 'inline', 'inline-start', 'inline-end']) {
    assert.equal(coreAdapter.validateLonghand('captionSide', kw), true, `captionSide ${kw}`);
  }
  assert.equal(coreAdapter.validateLonghand('captionSide', 'banana'), false);
  assert.equal(coreAdapter.validateLonghand('captionSide', 'top bottom'), false);
  // CSS-wide + dynamic pass-through hold for table longhands too.
  for (const prop of ['tableLayout', 'borderCollapse', 'borderSpacing', 'captionSide', 'emptyCells']) {
    assert.equal(coreAdapter.validateLonghand(prop, 'inherit'), true, `${prop} inherit`);
    assert.equal(coreAdapter.validateLonghand(prop, 'var(--x)'), true, `${prop} var()`);
    assert.equal(coreAdapter.validateLonghand(prop, ''), true, `${prop} empty (remove)`);
  }
});

test('M856: table longhands round-trip kebab<->camel through the style object and cssText', () => {
  const doc = createVirtualDocument();
  const table = doc.createElement('table');
  const caption = doc.createElement('caption');
  // kebab writes read back through camel properties and getPropertyValue.
  table.style.setProperty('table-layout', 'fixed');
  assert.equal(table.style.tableLayout, 'fixed');
  assert.equal(table.style.getPropertyValue('table-layout'), 'fixed');
  assert.ok(table.style.cssText.includes('table-layout: fixed'));
  table.style.setProperty('border-collapse', 'collapse');
  assert.equal(table.style.borderCollapse, 'collapse');
  assert.ok(table.style.cssText.includes('border-collapse: collapse'));
  table.style.setProperty('border-spacing', '2px 4px');
  assert.equal(table.style.borderSpacing, '2px 4px');
  assert.equal(table.style.getPropertyValue('border-spacing'), '2px 4px');
  table.style.setProperty('empty-cells', 'hide');
  assert.equal(table.style.emptyCells, 'hide');
  caption.style.setProperty('caption-side', 'left');
  assert.equal(caption.style.captionSide, 'left');
  assert.equal(caption.style.getPropertyValue('caption-side'), 'left');
  assert.ok(caption.style.cssText.includes('caption-side: left'));
  // camel writes read back through kebab getPropertyValue.
  table.style.tableLayout = 'auto';
  assert.equal(table.style.getPropertyValue('table-layout'), 'auto');
  caption.style.captionSide = 'block-end';
  assert.equal(caption.style.getPropertyValue('caption-side'), 'block-end');
  // Invalid values are dropped wholesale (CSSOM setProperty semantics) and
  // preserve the previously stored declaration.
  table.style.tableLayout = 'banana';
  assert.equal(table.style.tableLayout, 'auto', 'invalid tableLayout ignored');
  table.style.borderCollapse = 'banana';
  assert.equal(table.style.borderCollapse, 'collapse');
  table.style.setProperty('border-spacing', '-1px');
  assert.equal(table.style.borderSpacing, '2px 4px');
  caption.style.captionSide = 'banana';
  assert.equal(caption.style.captionSide, 'block-end');
  // cssText path shares the same validation.
  const el = doc.createElement('div');
  el.style.cssText = 'table-layout: fixed; caption-side: banana; border-collapse: collapse';
  assert.equal(el.style.tableLayout, 'fixed');
  assert.equal(el.style.captionSide, '', 'invalid caption-side dropped from cssText');
  assert.equal(el.style.borderCollapse, 'collapse');
  // style attribute serialization reflects the declarations.
  assert.equal(table.getAttribute('style').includes('table-layout: auto'), true);
  assert.equal(table.getAttribute('style').includes('border-spacing: 2px 4px'), true);
  // removeProperty clears single longhands.
  assert.equal(table.style.removeProperty('table-layout'), 'auto');
  assert.equal(table.style.tableLayout, '');
});

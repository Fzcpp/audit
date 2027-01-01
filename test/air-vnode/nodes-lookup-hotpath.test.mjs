/**
 * M704: pure-Node equivalence tests for the nodes.mjs hot traversal helpers.
 * Each helper was rewritten from recursive closures / Array.prototype
 * callbacks to explicit index loops and module-level constant tables; these
 * tests pin the observable results on representative DOM shapes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { formElementsOf } from '../../src/air-vnode/nodes.mjs';

function parseTree(markup) {
  const doc = createVirtualDocument();
  doc.body.innerHTML = markup;
  return doc;
}

test('table row/cell traversal helpers keep tree order and skip nested tables', () => {
  const doc = parseTree(
    '<table id="t">'
    + '<thead><tr id="h"><th>A</th><th>B</th></tr></thead>'
    + '<tbody>'
    + '<tr id="r1"><td>1</td><td rowspan="2">2</td><td>3</td></tr>'
    + '<tr id="r2"><td>4</td><td>5</td></tr>'
    + '</tbody>'
    + '<tfoot><tr id="f"><td>F</td></tr></tfoot>'
    + '</table>',
  );
  const table = doc.getElementById('t');
  assert.equal(table.rows.length, 4);
  assert.deepEqual([...table.rows].map((r) => r.id), ['h', 'r1', 'r2', 'f']);
  assert.equal(table.tBodies.length, 1);
  assert.equal(table.tHead.tagName, 'THEAD');
  assert.equal(table.tFoot.tagName, 'TFOOT');
  assert.equal(table.rows[0].cells.length, 2);
  assert.equal(table.rows[1].cells.length, 3);
  assert.equal(table.rows[0].cells[0].cellIndex, 0);
  assert.equal(table.rows[0].cells[1].cellIndex, 1);
  // rowspan=2 from r1 col 1 occupies r2 col 1 -> r2 cell 1 lands at col 2.
  assert.equal(table.rows[2].cells[0].cellIndex, 0);
  assert.equal(table.rows[2].cells[1].cellIndex, 2);
});

test('nested table rows are excluded from the outer table row list', () => {
  const doc = parseTree(
    '<table id="outer"><tr id="o1"><td><table id="inner"><tr id="i1"><td>x</td></tr></table></td></tr>'
    + '<tr id="o2"><td>y</td></tr></table>',
  );
  const outer = doc.getElementById('outer');
  assert.deepEqual([...outer.rows].map((r) => r.id), ['o1', 'o2']);
  const inner = doc.getElementById('inner');
  assert.deepEqual([...inner.rows].map((r) => r.id), ['i1']);
  assert.equal(outer.tBodies.length, 0);
});

test('fieldset.elements walks listed descendants in tree order across nested fieldset/fragment nodes', () => {
  const doc = parseTree(
    '<fieldset id="fs"><legend><input id="i0"></legend>'
    + '<input id="i1"><select id="s1"><option>a</option></select>'
    + '<fieldset id="inner"><button id="b1">go</button></fieldset>'
    + '<textarea id="ta1"></textarea><div id="d1"><input id="i2"></div></fieldset>',
  );
  const fs = doc.getElementById('fs');
  assert.deepEqual(
    [...fs.elements].map((el) => el.id),
    ['i0', 'i1', 's1', 'inner', 'b1', 'ta1', 'i2'],
  );
  assert.equal(fs.elements.length, 7);
  assert.equal(fs.elements.item(1).id, 'i1');
  assert.equal(fs.elements.item(99), null);
});

test('formElementsOf keeps external form= association and excludes other-form controls', () => {
  const doc = parseTree(
    '<form id="f1"><input id="a"><fieldset id="fset"><input id="b"></fieldset></form>'
    + '<form id="f2"><input id="c"></form>'
    + '<input id="ext" form="f1"><input id="other" form="f2"><input id="none" form="">',
  );
  const f1 = doc.getElementById('f1');
  assert.deepEqual([...formElementsOf(f1)].map((el) => el.id), ['a', 'fset', 'b', 'ext']);
  assert.deepEqual([...f1.elements].map((el) => el.id), ['a', 'fset', 'b', 'ext']);
  const f2 = doc.getElementById('f2');
  assert.deepEqual([...f2.elements].map((el) => el.id), ['c', 'other']);
});

test('label.control resolves for= id lookup and first labelable descendant', () => {
  const doc = parseTree(
    '<label id="l1" for="target">t</label><input id="target">'
    + '<label id="l2"><span><input id="inner"></span></label>'
    + '<label id="l3" for="hidden"><input id="hidden" type="hidden"></label>'
    + '<label id="l4"><textarea id="ta"></textarea></label>',
  );
  assert.equal(doc.getElementById('l1').control.id, 'target');
  assert.equal(doc.getElementById('l2').control.id, 'inner');
  assert.equal(doc.getElementById('l3').control, null);
  assert.equal(doc.getElementById('l4').control.id, 'ta');
  assert.deepEqual([...doc.getElementById('target').labels].map((l) => l.id), ['l1']);
});

test('input date-family value parsing accepts leap days and rejects invalid dates', () => {
  const doc = parseTree(
    '<input id="d1" type="date" value="2024-02-29">'
    + '<input id="d2" type="date" value="2023-02-29">'
    + '<input id="m1" type="month" value="2024-12">'
    + '<input id="t1" type="time" value="12:30:60">',
  );
  assert.equal(doc.getElementById('d1').value, '2024-02-29');
  assert.equal(doc.getElementById('d1').valueAsNumber, Date.UTC(2024, 1, 29));
  assert.equal(doc.getElementById('d2').value, '');
  assert.equal(doc.getElementById('m1').valueAsNumber, Date.UTC(2024, 11, 1));
  assert.equal(doc.getElementById('t1').valueAsNumber, ((12 * 60 + 30) * 60 + 59) * 1000);
});

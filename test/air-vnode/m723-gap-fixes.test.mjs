/**
 * M723 gap fixes (follow-ups from the M697 report):
 * - form.elements is a stable-identity live collection (form.elements ===
 *   form.elements), mirroring the M697 options shape; held references reflect
 *   DOM/form=/id/name changes. namedItem follows HTMLFormControlsCollection:
 *   a unique match returns the element, multiple same-name matches return a
 *   stable RadioNodeList view (live length/index/item; value semantics in
 *   the dedicated test below).
 * - HTMLOptionsCollection mutators: options.add/remove delegate to the
 *   select surface; options.length forwards to select.length (selectedOptions
 *   stays read-only); select/options.length writes above 100000 are ignored
 *   (spec cap, prevents unbounded pad loop).
 * - RadioNodeList value follows WHATWG HTML 2.6.4.2: getter returns the
 *   first checked radio's value or '' (a checked radio with no value
 *   attribute reads 'on'); setter checks only the first matching radio
 *   and leaves every other member unchanged.
 * - duplicate-id form resolution: form= binds to the first <form> with that
 *   id in tree order, consistently for .form, form.elements and validation.
 * - week sanitization accepts W53 only for ISO years with 53 weeks.
 * - validity is a stable-identity live ValidityState per control.
 * Note: the M697 assertion that options.length writes are no-ops was updated
 * in m697-gap-fixes.test.mjs to the M723 contract.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';

test('form.elements is a stable-identity live collection', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<form id="f"><input id="a" name="a"></form>';
  const f = doc.getElementById('f');
  const coll = f.elements;
  assert.equal(coll, f.elements);
  assert.equal(Array.isArray(coll), true);
  assert.equal(coll.length, 1);
  assert.equal(coll[0].id, 'a');
  assert.equal(coll.item(0).id, 'a');
  assert.equal(coll.item(1.9), null);
  assert.equal(coll.item(-1), null);
  assert.equal(coll.namedItem('a').id, 'a');
  assert.deepEqual([...coll].map((e) => e.id), ['a']);
  assert.deepEqual(coll.map((e) => e.id), ['a']);
  assert.deepEqual(Object.keys(coll), ['0']);
  // DOM append reflects on the already-acquired reference.
  const extra = doc.createElement('input');
  extra.id = 'b';
  extra.setAttribute('name', 'b');
  f.appendChild(extra);
  assert.equal(coll.length, 2);
  assert.deepEqual(coll.map((e) => e.id), ['a', 'b']);
  assert.equal(coll.namedItem('b'), extra);
  assert.equal('1' in coll, true);
  assert.equal('2' in coll, false);
  // External form= control joins the held collection in tree order.
  const ext = doc.createElement('input');
  ext.id = 'ext';
  ext.setAttribute('form', 'f');
  doc.body.appendChild(ext);
  assert.deepEqual(coll.map((e) => e.id), ['a', 'b', 'ext']);
  assert.equal(f.length, 3);
  // Removal and form= reassignment are visible on the held reference.
  f.removeChild(extra);
  assert.deepEqual(coll.map((e) => e.id), ['a', 'ext']);
  ext.setAttribute('form', 'missing');
  assert.deepEqual(coll.map((e) => e.id), ['a']);
  assert.equal(f.length, 1);
  // namedItem tracks id/name attribute changes live (id match still resolves
  // after a name rename; dropping the id removes that path).
  const a = coll[0];
  assert.equal(coll.namedItem('a'), a);
  a.setAttribute('name', 'renamed');
  assert.equal(coll.namedItem('a'), a);
  assert.equal(coll.namedItem('renamed'), a);
  a.removeAttribute('id');
  assert.equal(coll.namedItem('a'), null);
  assert.equal(coll.namedItem('renamed'), a);
  // indexed/length writes are read-only no-ops.
  coll.length = 0;
  coll[0] = null;
  assert.equal(coll.length, 1);
  assert.equal(coll[0], a);
  // array helpers operate on live snapshots (a lost its id above).
  assert.equal(coll.includes(a), true);
  assert.equal(coll.indexOf(a), 0);
  assert.equal(coll.some((e) => e.getAttribute('name') === 'renamed'), true);
  // non-form elements keep the undefined surface.
  assert.equal(doc.createElement('div').elements, undefined);
});

test('form.elements namedItem returns RadioNodeList for same-name groups', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<form id="g"><input id="r1" type="radio" name="grp" value="1">'
    + '<input id="r2" type="radio" name="grp" value="2" checked>'
    + '<input id="r3" type="radio" name="grp" value="3">'
    + '<input id="solo" name="solo"></form>';
  const g = doc.getElementById('g');
  const r1 = doc.getElementById('r1');
  const r2 = doc.getElementById('r2');
  const r3 = doc.getElementById('r3');
  // Unique match returns the element itself.
  assert.equal(g.elements.namedItem('solo'), doc.getElementById('solo'));
  assert.equal(g.elements.namedItem('r1'), r1);
  assert.equal(g.elements.namedItem('none'), null);
  // Same-name group returns a stable-identity RadioNodeList view (array-
  // backed like the live collections; discriminated by length/value/item).
  const grp = g.elements.namedItem('grp');
  assert.equal(Array.isArray(grp), true);
  assert.equal(grp, g.elements.namedItem('grp'));
  assert.equal(grp.length, 3);
  assert.equal(grp[0], r1);
  assert.equal(grp[1], r2);
  assert.equal(grp.item(2), r3);
  assert.equal(grp.item(99), null);
  assert.equal(grp.value, '2');
  // Checking another member reflects on the held view (M798: radio group
  // exclusivity now unchecks the previous member — supersedes the M723
  // "does not enforce" note).
  r1.checked = true;
  assert.equal(grp.value, '1');
  assert.equal(r2.checked, false);
  // value setter checks the first value-matching radio; exclusivity then
  // unchecks the others (WHATWG 2.6.4.2 + radio button group steps).
  grp.value = '3';
  assert.equal(r1.checked, false);
  assert.equal(r2.checked, false);
  assert.equal(r3.checked, true);
  assert.equal(grp.value, '3');
  // No member checked: getter returns the empty string (spec).
  r1.checked = false;
  r2.checked = false;
  r3.checked = false;
  assert.equal(grp.value, '');
  // DOM membership changes are live on the held view.
  const r4 = doc.createElement('input');
  r4.setAttribute('type', 'radio');
  r4.setAttribute('name', 'grp');
  r4.setAttribute('value', '4');
  g.appendChild(r4);
  assert.equal(grp.length, 4);
  assert.equal(grp[3], r4);
  g.removeChild(r4);
  assert.equal(grp.length, 3);
  // indexed writes are read-only no-ops.
  grp[0] = null;
  assert.equal(grp[0], r1);
});

test('RadioNodeList value: on-default, radio-only, setter leaves others unchanged', () => {
  const doc = createVirtualDocument();
  // grp: two valueless radios; txt: two checked text inputs same name.
  doc.body.innerHTML = '<form id="f">'
    + '<input id="n1" type="radio" name="grp">'
    + '<input id="n2" type="radio" name="grp">'
    + '<input id="t1" name="txt" value="a" checked>'
    + '<input id="t2" name="txt" value="b" checked>'
    + '</form>';
  const f = doc.getElementById('f');
  const grp = f.elements.namedItem('grp');
  const txt = f.elements.namedItem('txt');
  const n1 = doc.getElementById('n1');
  const n2 = doc.getElementById('n2');
  const t1 = doc.getElementById('t1');
  const t2 = doc.getElementById('t2');
  // Nothing checked: spec empty string, not first member value.
  assert.equal(grp.value, '');
  // Checked valueless radio reads 'on' (content attribute missing).
  n2.checked = true;
  assert.equal(n2.value, '');
  assert.equal(grp.value, 'on');
  // Setter matching 'on' checks the FIRST matching radio only; group
  // exclusivity (M798) then unchecks the others.
  n1.checked = false;
  n2.checked = true;
  grp.value = 'on';
  assert.equal(n1.checked, true);
  assert.equal(n2.checked, false);
  // Setter with no match leaves every member unchanged.
  grp.value = 'nope';
  assert.equal(n1.checked, true);
  assert.equal(n2.checked, false);
  // Non-radio group: getter never reads text inputs; setter is a no-op.
  assert.equal(txt.value, '');
  txt.value = 'a';
  assert.equal(t1.checked, true);
  assert.equal(t2.checked, true);
  assert.equal(txt.value, '');
});

test('HTMLOptionsCollection add/remove/length mutators delegate to the select', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<select id="s"><option value="a">A</option><option value="b">B</option></select>';
  const s = doc.getElementById('s');
  const opts = s.options;
  assert.equal(typeof opts.add, 'function');
  assert.equal(typeof opts.remove, 'function');
  // options.add appends an option.
  const c = doc.createElement('option');
  c.value = 'c';
  c.textContent = 'C';
  opts.add(c);
  assert.deepEqual([...s.options].map((o) => o.value), ['a', 'b', 'c']);
  assert.equal(opts.length, 3);
  // options.add with a before reference inserts before it.
  const d = doc.createElement('option');
  d.value = 'd';
  opts.add(d, opts[1]);
  assert.deepEqual(opts.map((o) => o.value), ['a', 'd', 'b', 'c']);
  // options.add accepts an optgroup (its options join the list).
  const grp = doc.createElement('optgroup');
  const go = doc.createElement('option');
  go.value = 'g1';
  grp.appendChild(go);
  opts.add(grp);
  assert.deepEqual(opts.map((o) => o.value), ['a', 'd', 'b', 'c', 'g1']);
  // options.add rejects non-option elements like select.add.
  assert.throws(() => opts.add(doc.createElement('div')), TypeError);
  assert.throws(() => opts.add(null), TypeError);
  // options.remove(index) detaches the indexed option.
  opts.remove(1);
  assert.deepEqual(opts.map((o) => o.value), ['a', 'b', 'c', 'g1']);
  opts.remove(99);
  assert.equal(opts.length, 4);
  // options.remove() with no argument is a TypeError (WebIDL required arg).
  assert.throws(() => opts.remove(), TypeError);
  assert.equal(opts.length, 4);
  // options.length forwards to select.length: truncate and pad.
  opts.length = 2;
  assert.deepEqual(opts.map((o) => o.value), ['a', 'b']);
  assert.equal(s.length, 2);
  opts.length = 4;
  assert.equal(opts.length, 4);
  assert.equal(s.length, 4);
  assert.deepEqual(opts.map((o) => o.value), ['a', 'b', '', '']);
  // Spec cap: values > 100000 are ignored on both options.length and
  // select.length (no unbounded pad loop). Padding to exactly 100000 is
  // legal but O(n^2) in this vnode (appendChild rescans), so cap boundary
  // is asserted via rejection only.
  opts.length = 100001;
  assert.equal(opts.length, 4);
  assert.equal(s.length, 4);
  s.length = 200000;
  assert.equal(s.length, 4);
  assert.equal(opts.length, 4);
  opts.length = Infinity;
  assert.equal(opts.length, 4);
  // selectedOptions stays read-only: add/remove/length are no-ops.
  const doc2 = createVirtualDocument();
  doc2.body.innerHTML = '<select id="m" multiple><option value="a" selected>A</option><option value="b">B</option></select>';
  const m = doc2.getElementById('m');
  const selOpts = m.selectedOptions;
  assert.equal(typeof selOpts.add, 'function');
  assert.equal(selOpts.add(doc2.createElement('option')), undefined);
  assert.equal(selOpts.length, 1);
  selOpts.remove(0);
  assert.equal(selOpts.length, 1);
  selOpts.length = 0;
  assert.equal(selOpts.length, 1);
  assert.equal(m.options.length, 2);
});

test('duplicate-id form= resolution picks the first form in tree order', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<form id="dup"><input id="inA" name="a"></form>'
    + '<form id="dup"><input id="inB" name="b" form="dup"></form>'
    + '<input id="ext" name="e" form="dup">';
  const forms = doc.querySelectorAll('form');
  const coll0 = forms[0].elements;
  const ext = doc.getElementById('ext');
  assert.equal(ext.form, forms[0]);
  assert.deepEqual(coll0.map((e) => e.id), ['inA', 'inB', 'ext']);
  assert.equal(forms[1].elements.length, 0);
  // Removing the first form rebinds form=dup to the next form with that id
  // (tree-order first among remaining). Held views follow the same rule.
  forms[0].remove();
  assert.equal(ext.form, forms[1]);
  assert.deepEqual(forms[1].elements.map((e) => e.id), ['inB', 'ext']);
  // The detached form's own subtree is its root now: inA stays its member.
  assert.deepEqual(coll0.map((e) => e.id), ['inA']);
  forms[1].id = 'taken';
  assert.equal(ext.form, null);
  ext.setAttribute('form', 'taken');
  assert.equal(ext.form, forms[1]);
  // coll0's detached root is forms[0] itself; inA remains a member there.
  assert.deepEqual(coll0.map((e) => e.id), ['inA']);
  // inB still points at form="dup" (now unbound), so only ext joins forms[1].
  assert.deepEqual(forms[1].elements.map((e) => e.id), ['ext']);
  // Validation sees the same owner: required bound to the first dup blocks it.
  const doc2 = createVirtualDocument();
  doc2.body.innerHTML = '<form id="dup"></form><form id="dup"></form>';
  const fs = doc2.querySelectorAll('form');
  const req = doc2.createElement('input');
  req.setAttribute('form', 'dup');
  req.setAttribute('required', '');
  doc2.body.appendChild(req);
  assert.equal(fs[0].checkValidity(), false);
  assert.equal(fs[1].checkValidity(), true);
  req.value = 'ok';
  assert.equal(fs[0].checkValidity(), true);
});

test('week sanitization accepts W53 only in 53-week ISO years', () => {
  const doc = createVirtualDocument();
  const wk = (v) => {
    const i = doc.createElement('input');
    i.setAttribute('type', 'week');
    i.setAttribute('value', v);
    return i.value;
  };
  // 2020 (Jan 1 Wed, leap) and 2015 (Jan 1 Thu) have 53 ISO weeks.
  assert.equal(wk('2020-W53'), '2020-W53');
  assert.equal(wk('2015-W53'), '2015-W53');
  // 2021 (Jan 1 Fri) and 2019 (Jan 1 Tue) have 52.
  assert.equal(wk('2021-W53'), '');
  assert.equal(wk('2019-W53'), '');
  assert.equal(wk('2021-W52'), '2021-W52');
  assert.equal(wk('2020-W52'), '2020-W52');
  // 2004 (Jan 1 Thu) has 53; 2005 (Jan 1 Sat) has 52.
  assert.equal(wk('2004-W53'), '2004-W53');
  assert.equal(wk('2005-W53'), '');
  // Out-of-range weeks still rejected.
  assert.equal(wk('2020-W54'), '');
  assert.equal(wk('2020-W00'), '');
  assert.equal(wk('2020-W1'), '');
  // Setter path sanitizes the same way.
  const i = doc.createElement('input');
  i.setAttribute('type', 'week');
  i.value = '2021-W53';
  assert.equal(i.value, '');
  i.value = '2020-W53';
  assert.equal(i.value, '2020-W53');
});

test('validity is a stable live ValidityState per control', () => {
  const doc = createVirtualDocument();
  const i = doc.createElement('input');
  i.setAttribute('required', '');
  const v = i.validity;
  assert.equal(v, i.validity);
  assert.equal(v.valueMissing, true);
  assert.equal(v.valid, false);
  // Held reference reflects later mutations.
  i.value = 'x';
  assert.equal(v.valueMissing, false);
  assert.equal(v.valid, true);
  i.value = '';
  assert.equal(v.valid, false);
  assert.equal(v.valueMissing, true);
  // Custom validity participates live.
  i.value = 'ok';
  i.setCustomValidity('nope');
  assert.equal(v.customError, true);
  assert.equal(v.valid, false);
  i.setCustomValidity('');
  assert.equal(v.customError, false);
  assert.equal(v.valid, true);
  // Range/step flags derive live too.
  const n = doc.createElement('input');
  n.setAttribute('type', 'number');
  n.setAttribute('min', '5');
  n.value = '3';
  const nv = n.validity;
  assert.equal(nv.rangeUnderflow, true);
  n.value = '7';
  assert.equal(nv.rangeUnderflow, false);
  assert.equal(nv.valid, true);
  // Distinct controls have distinct state objects.
  assert.notEqual(i.validity, n.validity);
  // Writes to flags are ignored.
  v.valid = true;
  v.valueMissing = false;
  assert.equal(v.valid, true);
  i.value = '';
  v.valid = true;
  assert.equal(i.validity.valid, false);
  assert.equal(i.validity.valueMissing, true);
  // Non-validation elements keep the undefined surface.
  assert.equal(doc.createElement('div').validity, undefined);
});

test('perf guard: live form.elements stays linear per read', () => {
  const doc = createVirtualDocument();
  const form = doc.createElement('form');
  form.id = 'perf';
  doc.body.appendChild(form);
  for (let k = 0; k < 300; k++) {
    const input = doc.createElement('input');
    input.setAttribute('name', `c${k}`);
    if (k % 2 === 0) input.setAttribute('form', 'perf');
    form.appendChild(input);
  }
  const t0 = Date.now();
  const coll = form.elements;
  for (let k = 0; k < 100; k++) assert.equal(coll.length, 300);
  let sum = 0;
  for (const c of coll) sum += c._tagLower.length;
  assert.ok(sum > 0);
  assert.ok(Date.now() - t0 < 5000, 'M723 live form.elements must stay linear');
});

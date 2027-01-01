/**
 * M689 gap fixes (follow-ups from the M673 report): input-type value
 * sanitization + valueAsNumber/valueAsDate/min/max/step, constraint
 * validation stubs (willValidate/validity/validationMessage/
 * checkValidity/reportValidity/setCustomValidity), form reset/submit/
 * requestSubmit/noValidate/checkValidity, select add()/remove() remnant,
 * NodeList.item() WebIDL truncation. CSSOM longhand value grammar was left
 * permissive by M689 decision (see audit/out/m689-air-vnode/report.md C1);
 * M697 now implements the registry (see m697-gap-fixes.test.mjs).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';

function inputWith(doc, type, value) {
  const i = doc.createElement('input');
  if (type) i.setAttribute('type', type);
  if (value !== undefined) i.setAttribute('value', value);
  return i;
}

test('input value sanitization: number/range keep only valid floats', () => {
  const doc = createVirtualDocument();
  assert.equal(inputWith(doc, 'number', 'abc').value, '');
  assert.equal(inputWith(doc, 'number', '0012').value, '0012');
  assert.equal(inputWith(doc, 'number', '1e3').value, '1e3');
  assert.equal(inputWith(doc, 'number', '-2.5').value, '-2.5');
  assert.equal(inputWith(doc, 'range', 'abc').value, '');
  // defaultValue (content attribute) is NOT sanitized.
  assert.equal(inputWith(doc, 'number', 'abc').defaultValue, 'abc');
  const n = inputWith(doc, 'number');
  n.value = 'abc';
  assert.equal(n.value, '');
  n.value = '42';
  assert.equal(n.value, '42');
  // Type switch re-sanitizes on read (no stale stored sanitized value).
  const sw = inputWith(doc, 'text', 'abc');
  assert.equal(sw.value, 'abc');
  sw.setAttribute('type', 'number');
  assert.equal(sw.value, '');
  sw.setAttribute('type', 'color');
  assert.equal(sw.value, '#000000');
});

test('input value sanitization: color normalizes to lowercase #rrggbb', () => {
  const doc = createVirtualDocument();
  assert.equal(inputWith(doc, 'color', '#AABBCC').value, '#aabbcc');
  assert.equal(inputWith(doc, 'color', '#FF0000').value, '#ff0000');
  assert.equal(inputWith(doc, 'color', 'red').value, '#000000');
  assert.equal(inputWith(doc, 'color', '#abc').value, '#000000');
  assert.equal(inputWith(doc, 'color').value, '#000000');
  const c = inputWith(doc, 'color');
  c.value = 'red';
  assert.equal(c.value, '#000000');
  c.value = '#00FF00';
  assert.equal(c.value, '#00ff00');
  // Non-color types keep the raw string.
  assert.equal(inputWith(doc, 'text', '  pad  ').value, '  pad  ');
  assert.equal(inputWith(doc, 'checkbox', 'anything').value, 'anything');
});

test('input value sanitization: date/time families validate calendar values', () => {
  const doc = createVirtualDocument();
  assert.equal(inputWith(doc, 'date', '2024-01-15').value, '2024-01-15');
  assert.equal(inputWith(doc, 'date', '2024-02-29').value, '2024-02-29'); // leap year
  assert.equal(inputWith(doc, 'date', '2023-02-29').value, '');
  assert.equal(inputWith(doc, 'date', '2024-13-45').value, '');
  assert.equal(inputWith(doc, 'date', '2024-04-31').value, '');
  assert.equal(inputWith(doc, 'month', '2024-12').value, '2024-12');
  assert.equal(inputWith(doc, 'month', '2024-13').value, '');
  assert.equal(inputWith(doc, 'time', '23:59:58').value, '23:59:58');
  assert.equal(inputWith(doc, 'time', '24:00:00').value, '');
  assert.equal(inputWith(doc, 'datetime-local', '2024-01-15T10:30').value, '2024-01-15T10:30');
  assert.equal(inputWith(doc, 'datetime-local', '2024-01-15 10:30').value, '');
  assert.equal(inputWith(doc, 'week', '2024-W01').value, '2024-W01');
  assert.equal(inputWith(doc, 'week', '2024-W99').value, '');
});

test('input valueAsNumber/valueAsDate and min/max/step reflection', () => {
  const doc = createVirtualDocument();
  const n = inputWith(doc, 'number', '0012');
  assert.equal(n.valueAsNumber, 12);
  n.valueAsNumber = 7;
  assert.equal(n.value, '7');
  n.valueAsNumber = NaN;
  assert.equal(n.value, '');
  const empty = inputWith(doc, 'number');
  assert.ok(Number.isNaN(empty.valueAsNumber));
  const t = inputWith(doc, 'text', 'hi');
  assert.ok(Number.isNaN(t.valueAsNumber));
  assert.equal(t.valueAsDate, null);
  const d = inputWith(doc, 'date', '2024-01-15');
  assert.ok(d.valueAsDate instanceof Date);
  assert.equal(d.valueAsDate.toISOString(), '2024-01-15T00:00:00.000Z');
  assert.equal(d.valueAsNumber, Date.UTC(2024, 0, 15));
  d.valueAsDate = new Date(Date.UTC(2025, 5, 6));
  assert.equal(d.value, '2025-06-06');
  assert.equal(inputWith(doc, 'date', 'bogus').valueAsDate, null);
  // min/max/step: string attribute reflection; step default '1' for number/range.
  const r = inputWith(doc, 'range', '50');
  r.setAttribute('min', '0'); r.setAttribute('max', '100');
  assert.equal(r.min, '0');
  assert.equal(r.max, '100');
  assert.equal(r.step, '1');
  r.step = '5';
  assert.equal(r.getAttribute('step'), '5');
  assert.equal(inputWith(doc, 'text').step, '');
  assert.equal(inputWith(doc, 'number').min, '');
  // min/max/step/valueAsNumber are input-only surfaces.
  assert.equal(doc.createElement('div').valueAsNumber, undefined);
  assert.equal(doc.createElement('textarea').valueAsNumber, undefined);
});

test('constraint validation: valueMissing/typeMismatch/customError on input', () => {
  const doc = createVirtualDocument();
  const i = inputWith(doc, null, '');
  i.setAttribute('required', '');
  assert.equal(i.willValidate, true);
  assert.equal(i.validity.valueMissing, true);
  assert.equal(i.validity.valid, false);
  assert.equal(i.validationMessage, 'value missing');
  assert.equal(i.checkValidity(), false);
  i.value = 'x';
  assert.equal(i.validity.valid, true);
  assert.equal(i.checkValidity(), true);
  // email typeMismatch
  const e = inputWith(doc, 'email', 'not-an-email');
  assert.equal(e.validity.typeMismatch, true);
  assert.equal(e.validationMessage, 'type mismatch');
  e.value = 'a@b.co';
  assert.equal(e.validity.valid, true);
  // disabled / readonly / hidden are barred from validation.
  const dis = inputWith(doc, null, '');
  dis.setAttribute('required', ''); dis.setAttribute('disabled', '');
  assert.equal(dis.willValidate, false);
  assert.equal(dis.validity.valid, true);
  const ro = inputWith(doc, null, '');
  ro.setAttribute('required', ''); ro.setAttribute('readonly', '');
  assert.equal(ro.willValidate, false);
  assert.equal(inputWith(doc, 'hidden', '').willValidate, false);
  // custom validity.
  const c = inputWith(doc, null, 'ok');
  c.setCustomValidity('nope');
  assert.equal(c.validity.customError, true);
  assert.equal(c.validity.valid, false);
  assert.equal(c.validationMessage, 'nope');
  c.setCustomValidity('');
  assert.equal(c.validity.valid, true);
  // div has no validation surface.
  assert.equal(doc.createElement('div').checkValidity, undefined);
  assert.equal(doc.createElement('div').validity, undefined);
});

test('constraint validation: pattern/length/range/step and invalid event', () => {
  const doc = createVirtualDocument();
  const p = inputWith(doc, null, 'abc');
  p.setAttribute('pattern', '[0-9]+');
  assert.equal(p.validity.patternMismatch, true);
  p.value = '123';
  assert.equal(p.validity.valid, true);
  const len = inputWith(doc, null, 'ab');
  len.setAttribute('minlength', '3'); len.setAttribute('maxlength', '5');
  assert.equal(len.validity.tooShort, true);
  len.value = 'abcd';
  assert.equal(len.validity.valid, true);
  len.value = 'abcdef';
  assert.equal(len.validity.tooLong, true);
  const num = inputWith(doc, 'number', '3');
  num.setAttribute('min', '5'); num.setAttribute('max', '10'); num.setAttribute('step', '2');
  assert.equal(num.validity.rangeUnderflow, true);
  num.value = '8';
  assert.equal(num.validity.stepMismatch, true);
  num.value = '9';
  assert.equal(num.validity.valid, true);
  num.value = '20';
  assert.equal(num.validity.rangeOverflow, true);
  // invalid event fires (non-bubbling, non-cancelable) only when invalid.
  const seen = [];
  const req = inputWith(doc, null, '');
  req.setAttribute('required', '');
  req.addEventListener('invalid', (ev) => seen.push([ev.type, ev.bubbles, ev.cancelable]));
  assert.equal(req.checkValidity(), false);
  assert.deepEqual(seen, [['invalid', false, false]]);
  req.value = 'ok';
  assert.equal(req.reportValidity(), true);
  assert.equal(seen.length, 1);
});

test('constraint validation: select required and textarea length', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<select id="s" required><option value="">pick one</option><option value="a">A</option></select><textarea id="t" required></textarea>';
  const s = doc.getElementById('s');
  assert.equal(s.validity.valueMissing, true); // auto-selected empty-value option
  s.value = 'a';
  assert.equal(s.validity.valid, true);
  const t = doc.getElementById('t');
  assert.equal(t.validity.valueMissing, true);
  t.value = 'hello';
  assert.equal(t.validity.valid, true);
  assert.equal(typeof t.checkValidity, 'function');
});

test('form owner association: .form follows form= attribute, else nearest ancestor', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<form id="f1"><input id="a"><input id="b" form="f2"></form><form id="f2"><input id="c"></form><input id="d" form="f1"><input id="e" form="">';
  const f1 = doc.getElementById('f1'); const f2 = doc.getElementById('f2');
  assert.equal(doc.getElementById('a').form, f1);
  assert.equal(doc.getElementById('b').form, f2); // form= wins over ancestor
  assert.equal(doc.getElementById('c').form, f2);
  assert.equal(doc.getElementById('d').form, f1);
  assert.equal(doc.getElementById('e').form, null);
  const lone = doc.createElement('input');
  assert.equal(lone.form, null);
  // air-input focus.mjs reads el.form: it must now be the owner element or null.
  assert.equal(doc.createElement('div').form, undefined);
});

test('form reset restores defaults and fires reset; submit/requestSubmit gate on validity', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<form id="f"><input id="i" value="def"><input id="c" type="checkbox" checked>'
    + '<select id="s"><option value="a" selected>A</option><option value="b">B</option></select>'
    + '<textarea id="ta">init</textarea></form>';
  const f = doc.getElementById('f');
  const i = doc.getElementById('i'); const c = doc.getElementById('c');
  const s = doc.getElementById('s'); const ta = doc.getElementById('ta');
  i.value = 'typed'; c.checked = false; s.value = 'b'; ta.value = 'edited';
  i.setCustomValidity('stale');
  const events = [];
  f.addEventListener('reset', () => events.push('reset'));
  f.reset();
  assert.equal(i.value, 'def');
  assert.equal(c.checked, true);
  assert.equal(s.value, 'a');
  assert.equal(ta.value, 'init');
  assert.equal(i.validity.customError, false);
  assert.deepEqual(events, ['reset']);
  // submit() fires NO submit event and skips validation (spec); requestSubmit()
  // enforces validity and only then fires submit, unless novalidate.
  i.setAttribute('required', ''); i.value = '';
  const submitted = [];
  f.addEventListener('submit', () => submitted.push('submit'));
  assert.equal(f.checkValidity(), false);
  assert.equal(f.submit(), undefined);
  assert.deepEqual(submitted, []);
  assert.equal(f.requestSubmit(), false);
  assert.equal(submitted.length, 0);
  f.setAttribute('novalidate', '');
  assert.equal(f.noValidate, true);
  assert.equal(f.requestSubmit(), true);
  assert.equal(submitted.length, 1);
  f.removeAttribute('novalidate');
  assert.equal(f.noValidate, false);
  // form surface is form-only.
  assert.equal(doc.createElement('div').reset, undefined);
  assert.equal(doc.createElement('div').noValidate, undefined);
});

test('form reset is vetoable: preventDefault on the reset event aborts restoration', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<form id="f"><input id="i" value="def"></form>';
  const f = doc.getElementById('f');
  const i = doc.getElementById('i');
  i.value = 'typed';
  i.setCustomValidity('stale');
  let veto = true;
  f.addEventListener('reset', (ev) => {
    assert.equal(ev.bubbles, true);
    assert.equal(ev.cancelable, true);
    if (veto) ev.preventDefault();
  });
  // Canceled: typed value and custom validity survive; reset returns false.
  assert.equal(f.reset(), false);
  assert.equal(i.value, 'typed');
  assert.equal(i.validity.customError, true);
  // Uncanceled: restoration proceeds and reset returns true.
  veto = false;
  assert.equal(f.reset(), true);
  assert.equal(i.value, 'def');
  assert.equal(i.validity.customError, false);
});

test('select add()/remove() and NodeList.item() truncation', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<select id="s"><option value="a">A</option><option value="c">C</option></select>';
  const s = doc.getElementById('s');
  const b = doc.createElement('option');
  b.setAttribute('value', 'b'); b.textContent = 'B';
  s.add(b, s.childNodes[1]);
  assert.deepEqual([...s.options].map((o) => o.value), ['a', 'b', 'c']);
  const d = doc.createElement('option');
  d.setAttribute('value', 'd');
  s.add(d);
  assert.equal(s.options.length, 4);
  s.remove(1);
  assert.deepEqual([...s.options].map((o) => o.value), ['a', 'c', 'd']);
  s.remove(99);
  assert.equal(s.options.length, 3);
  assert.throws(() => s.add(doc.createElement('div')), TypeError);
  // NodeList.item truncates floats (WebIDL unsigned long), null out of range.
  assert.equal(s.options.item(1.9).value, 'c');
  assert.equal(s.options.item(-1), null);
  assert.equal(s.options.item(99), null);
  // Query-result NodeLists share makeNodeList.item semantics.
  const list = doc.querySelectorAll('option');
  assert.equal(list.item(0.5).value, 'a');
  // No-arg remove() keeps the inherited ChildNode contract: detaches the select
  // itself from its parent (options untouched), like every other element.
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  host.appendChild(s);
  assert.equal(s.parentNode, host);
  s.remove();
  assert.equal(s.parentNode, null);
  assert.equal(host.childNodes.length, 0);
  assert.deepEqual([...s.options].map((o) => o.value), ['a', 'c', 'd']);
});

test('perf guard: sanitization and validation stay linear per control', () => {
  const doc = createVirtualDocument();
  const t0 = Date.now();
  const n = inputWith(doc, 'number', '0012');
  for (let k = 0; k < 2000; k++) { n.value = `00${k}`; assert.equal(n.valueAsNumber, k); }
  const req = inputWith(doc, null, '');
  req.setAttribute('required', '');
  for (let k = 0; k < 500; k++) assert.equal(req.checkValidity(), false);
  assert.ok(Date.now() - t0 < 2000, 'M689 surfaces must not be quadratic');
});

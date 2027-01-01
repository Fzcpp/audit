/**
 * M673 gap fixes (follow-ups from the M664 report): data/meter/progress/
 * output value reflection, border-radius slash shorthand, style `has`
 * trap consistency, select/option basics.
 * Deferred (see audit/out/m673-air-vnode/report.md): form.reset()
 * selectedness restoration, input-type sanitization/valueAsNumber,
 * tabIndex, elliptical air-style resolver slots (out of scope).
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { VElement } from '../../src/air-vnode/nodes.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const v5Instance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const v5Adapter = createInlineCoreAdapter({ exports: v5Instance.exports, memory: v5Instance.exports.memory });
const initialProvider = getInlineCoreAdapterProvider();

before(() => {
  setInlineCoreAdapterProvider(() => v5Adapter);
});

after(() => {
  setInlineCoreAdapterProvider(initialProvider);
});

function styleEl(doc) {
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  doc.flushDirtyBatch();
  return el;
}

test('data value reflects the value attribute as a string', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('data');
  assert.equal(el.value, '');
  el.setAttribute('value', '0.6');
  assert.equal(el.value, '0.6');
  el.value = '0.8';
  assert.equal(el.getAttribute('value'), '0.8');
  el.value = null;
  assert.equal(el.value, '');
  assert.equal(el.getAttribute('value'), '');
  const div = doc.createElement('div');
  assert.equal(div.value, undefined);
});

test('meter gauges clamp on read and reflect on write', () => {
  const doc = createVirtualDocument();
  const m = doc.createElement('meter');
  assert.equal(m.value, 0);
  assert.equal(m.min, 0);
  assert.equal(m.max, 1);
  assert.equal(m.low, 0);
  assert.equal(m.high, 1);
  assert.equal(m.optimum, 0.5);
  m.setAttribute('max', '10');
  m.setAttribute('value', '12');
  m.setAttribute('low', '8');
  assert.equal(m.value, 10);
  assert.equal(m.low, 8);
  assert.equal(m.high, 10);
  // min > max collapses the range to min.
  m.setAttribute('min', '5');
  m.setAttribute('max', '3');
  assert.equal(m.min, 5);
  assert.equal(m.max, 3);
  assert.equal(m.value, 5);
  assert.equal(m.low, 5);
  assert.equal(m.high, 5);
  assert.equal(m.optimum, 5);
  // IDL writes reflect to the attribute; non-finite throws.
  const m2 = doc.createElement('meter');
  m2.value = 0.25;
  assert.equal(m2.getAttribute('value'), '0.25');
  assert.throws(() => { m2.value = NaN; }, TypeError);
  assert.equal(m2.value, 0.25);
  assert.throws(() => { m2.max = Infinity; }, TypeError);
  m2.max = '2.5';
  assert.equal(m2.max, 2.5);
  // Invalid attribute text falls back to defaults.
  m2.setAttribute('value', 'not-a-number');
  assert.equal(m2.value, 0);
  // low/high keep low <= high on read.
  const m3 = doc.createElement('meter');
  m3.setAttribute('max', '10');
  m3.setAttribute('low', '8');
  m3.setAttribute('high', '3');
  assert.equal(m3.low, 8);
  assert.equal(m3.high, 8);
  // No max attribute: max falls back to max(1, min).
  const m4 = doc.createElement('meter');
  m4.setAttribute('min', '5');
  assert.equal(m4.min, 5);
  assert.equal(m4.max, 5);
  assert.equal(m4.value, 5);
  assert.equal(m4.high, 5);
  // Invalid max attribute text falls back the same way.
  const m5 = doc.createElement('meter');
  m5.setAttribute('min', '5');
  m5.setAttribute('max', 'bogus');
  assert.equal(m5.max, 5);
  assert.ok(m5.max >= m5.min);
});

test('progress value/max/position incl. indeterminate and ReflectPositive max', () => {
  const doc = createVirtualDocument();
  const p = doc.createElement('progress');
  assert.equal(p.value, 0);
  assert.equal(p.max, 1);
  assert.equal(p.position, -1);
  p.max = 100;
  assert.equal(p.getAttribute('max'), '100');
  p.max = 0;
  assert.equal(p.max, 100);
  assert.equal(p.getAttribute('max'), '100');
  p.max = -5;
  assert.equal(p.max, 100);
  p.value = 25;
  assert.equal(p.value, 25);
  assert.equal(p.position, 0.25);
  p.value = 250;
  assert.equal(p.value, 100);
  assert.equal(p.position, 1);
  assert.throws(() => { p.value = NaN; }, TypeError);
  p.setAttribute('value', 'abc');
  assert.equal(p.value, 0);
  assert.equal(p.position, 0);
  p.removeAttribute('value');
  assert.equal(p.value, 0);
  assert.equal(p.position, -1);
  // progress has no meter gauges.
  assert.equal(p.min, undefined);
  assert.equal(p.low, undefined);
  const m = doc.createElement('meter');
  assert.equal(m.position, undefined);
});

test('output value/defaultValue/type text model', () => {
  const doc = createVirtualDocument();
  const out = doc.createElement('output');
  assert.equal(out.type, 'output');
  assert.equal(out.value, '');
  assert.equal(out.defaultValue, '');
  out.textContent = 'init';
  assert.equal(out.value, 'init');
  assert.equal(out.defaultValue, 'init');
  out.defaultValue = 'dv1';
  assert.equal(out.textContent, 'dv1');
  assert.equal(out.value, 'dv1');
  out.value = 'typed';
  assert.equal(out.textContent, 'typed');
  assert.equal(out.defaultValue, 'dv1');
  assert.equal(out.value, 'dv1');
  out.defaultValue = 'dv2';
  assert.equal(out.defaultValue, 'dv2');
  assert.equal(out.value, 'dv2');
  assert.equal(out.textContent, 'typed');
  // Child text edits do not rewrite a captured override.
  out.textContent = 'edited';
  assert.equal(out.defaultValue, 'dv2');
  assert.equal(out.value, 'dv2');
  // The value attribute is not used.
  out.setAttribute('value', 'attr');
  assert.equal(out.value, 'dv2');
  // Clone carries the override.
  const clone = out.cloneNode(true);
  assert.equal(clone.value, 'dv2');
  assert.equal(clone.defaultValue, 'dv2');
  assert.equal(clone.textContent, 'edited');
  // type is tag-gated: plain elements keep the M664 undefined contract.
  assert.equal(doc.createElement('div').type, undefined);
});

test('border-radius slash shorthand expands and synthesizes elliptically', () => {
  const doc = createVirtualDocument();
  const el = styleEl(doc);
  el.style.borderRadius = '10px 20px / 5px';
  assert.equal(el.style.borderTopLeftRadius, '10px 5px');
  assert.equal(el.style.borderTopRightRadius, '20px 5px');
  assert.equal(el.style.borderBottomRightRadius, '10px 5px');
  assert.equal(el.style.borderBottomLeftRadius, '20px 5px');
  assert.equal(el.style.borderRadius, '10px 20px / 5px');
  assert.equal(el.style.cssText,
    'border-top-left-radius: 10px 5px; border-top-right-radius: 20px 5px; '
    + 'border-bottom-right-radius: 10px 5px; border-bottom-left-radius: 20px 5px');
  // Attached slash without whitespace.
  el.style.borderRadius = '1px/2px';
  assert.equal(el.style.borderTopLeftRadius, '1px 2px');
  assert.equal(el.style.borderRadius, '1px / 2px');
  // Equal axes collapse away entirely.
  el.style.borderRadius = '10px / 10px';
  assert.equal(el.style.borderTopLeftRadius, '10px');
  assert.equal(el.style.borderRadius, '10px');
  // Per-axis shortest collapse: H '1px 2% 2%' / V '1px 2% 3px'.
  el.style.borderRadius = '1px 2% 2% / 1px 2% 3px';
  assert.equal(el.style.borderRadius, '1px 2% 2% / 1px 2% 3px');
  // var() survives the top-level slash split (paren depth guard).
  el.style.borderRadius = 'var(--r) / 2px';
  assert.equal(el.style.borderTopLeftRadius, 'var(--r) 2px');
  assert.equal(el.style.borderRadius, 'var(--r) / 2px');
  // cssText + setAttribute paths.
  el.style.cssText = 'border-radius: 3px 4px / 5px 6px';
  assert.equal(el.style.borderTopLeftRadius, '3px 5px');
  assert.equal(el.style.borderTopRightRadius, '4px 6px');
  el.setAttribute('style', 'border-radius: 7px / 8px');
  assert.equal(el.style.borderTopLeftRadius, '7px 8px');
  assert.equal(el.style.borderRadius, '7px / 8px');
  // Longhand two-token round-trip; equal tokens collapse.
  const el2 = styleEl(doc);
  el2.style.borderTopLeftRadius = '10px 15px';
  assert.equal(el2.style.borderTopLeftRadius, '10px 15px');
  el2.style.borderTopLeftRadius = '10px 10px';
  assert.equal(el2.style.borderTopLeftRadius, '10px');
});

test('border-radius invalid slash forms are ignored wholesale', () => {
  const doc = createVirtualDocument();
  const el = styleEl(doc);
  el.style.borderRadius = '5px';
  const before = el.style.cssText;
  el.style.borderRadius = '1px 2px 3px 4px 5px / 1px';
  assert.equal(el.style.cssText, before);
  el.style.borderRadius = '1px / ';
  assert.equal(el.style.cssText, before);
  el.style.borderRadius = '/ 1px';
  assert.equal(el.style.cssText, before);
  el.style.borderRadius = '1px / 2px / 3px';
  assert.equal(el.style.cssText, before);
  el.style.borderRadius = '1px / 2px 3px 4px 5px 6px';
  assert.equal(el.style.cssText, before);
  // Longhand with three tokens is rejected.
  el.style.borderTopLeftRadius = 'a b c';
  assert.equal(el.style.borderTopLeftRadius, '5px');
  // Non-radius shorthands reject a top-level slash token: '/' is not a valid
  // box longhand value, so the M697 grammar drops the whole declaration.
  const el2 = styleEl(doc);
  el2.style.margin = '1px / 2px';
  assert.equal(el2.style.marginTop, '');
  assert.equal(el2.style.margin, '');
});

test('style has trap agrees with get and descriptors', () => {
  const doc = createVirtualDocument();
  const el = styleEl(doc);
  assert.equal('marginTop' in el.style, false);
  el.style.margin = '10px 20px';
  assert.equal('marginTop' in el.style, true);
  assert.equal('margin-top' in el.style, true);
  assert.equal('margin' in el.style, true);
  assert.equal(el.style.margin, '10px 20px');
  assert.equal('0' in el.style, true);
  assert.equal('3' in el.style, true);
  assert.equal('4' in el.style, false);
  assert.equal('cssText' in el.style, true);
  assert.equal('length' in el.style, true);
  assert.equal('setProperty' in el.style, true);
  assert.equal('getPropertyValue' in el.style, true);
  assert.equal('_entries' in el.style, true);
  assert.equal('missingProp' in el.style, false);
  assert.equal('borderRadius' in el.style, false);
  assert.equal(el.style.borderRadius, '');
  // Unset CSS props still read '' from get while `in` is false.
  assert.equal(el.style.paddingTop, '');
  assert.equal('paddingTop' in el.style, false);
  // Partial shorthand: `in` false for the shorthand, true for present longhand.
  el.style.paddingTop = '5px';
  assert.equal('padding' in el.style, false);
  assert.equal('paddingTop' in el.style, true);
  // Object.prototype member names must not crash the shorthand lookup.
  assert.equal('toString' in el.style, true);
  assert.equal(typeof el.style.toString, 'function');
  el.style.setProperty('toString', 'x');
  assert.equal(el.style.getPropertyValue('toString'), 'x');
  assert.equal('toString' in el.style, true);
  assert.equal('constructor' in el.style, true);
});

test('select/option basics: value derives from selected option', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<select id="s"><option value="a">A</option>'
    + '<option value="b" selected>B</option><option value="c">C</option></select>';
  const sel = doc.getElementById('s');
  const [o0, o1, o2] = sel.childNodes;
  assert.equal(sel.value, 'b');
  assert.equal(sel.selectedIndex, 1);
  assert.equal(sel.type, 'select-one');
  assert.equal(sel.multiple, false);
  assert.equal(sel.size, 0);
  assert.equal(sel.length, 3);
  assert.equal(sel.options.length, 3);
  assert.equal(sel.options.item(1), o1);
  assert.equal(sel.selectedOptions.length, 1);
  assert.equal(sel.selectedOptions.item(0), o1);
  assert.equal(sel.item(2), o2);
  assert.equal(sel.item(9), null);
  // option surface
  assert.equal(o0.value, 'a');
  assert.equal(o0.text, 'A');
  assert.equal(o0.label, 'A');
  assert.equal(o0.selected, false);
  assert.equal(o0.defaultSelected, false);
  assert.equal(o1.selected, true);
  assert.equal(o1.defaultSelected, true);
  assert.equal(o0.index, 0);
  assert.equal(o1.index, 1);
  assert.equal(o2.index, 2);
  assert.equal(o0.type, 'option');
  assert.equal(o1.type, 'option');
  // Option collections are live with stable identity per select (M697).
  assert.equal(sel.options, sel.options);
  assert.equal(sel.selectedOptions, sel.selectedOptions);
  // select value setter selects the first match and marks dirtiness.
  sel.value = 'a';
  assert.equal(sel.value, 'a');
  assert.equal(sel.selectedIndex, 0);
  assert.equal(o0.selected, true);
  assert.equal(o1.selected, false);
  assert.equal(o1.defaultSelected, true);
  // Unknown value clears selection (selectedIndex -1) even at display size 1.
  sel.value = 'nope';
  assert.equal(sel.value, '');
  assert.equal(sel.selectedIndex, -1);
  // selectedIndex setter.
  sel.selectedIndex = 2;
  assert.equal(sel.value, 'c');
  sel.selectedIndex = -1;
  assert.equal(sel.selectedIndex, -1);
  sel.selectedIndex = 99;
  assert.equal(sel.selectedIndex, -1);
  // option.selected = true deselects others in a single select.
  o0.selected = true;
  o2.selected = true;
  assert.equal(o0.selected, false);
  assert.equal(o2.selected, true);
  assert.equal(sel.selectedIndex, 2);
  // Deselecting the last selected option reselects the first enabled.
  o2.selected = false;
  assert.equal(sel.selectedIndex, 0);
  assert.equal(sel.value, 'a');
});

test('select defaults: first enabled option auto-selected at size 1; multiple opts in', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<select id="a"><option value="x">X</option><option value="y">Y</option></select>';
  const a = doc.getElementById('a');
  assert.equal(a.value, 'x');
  assert.equal(a.selectedIndex, 0);
  // size > 1: nothing auto-selected.
  doc.body.innerHTML = '<select id="b" size="3"><option value="x">X</option><option value="y">Y</option></select>';
  const b = doc.getElementById('b');
  assert.equal(b.value, '');
  assert.equal(b.selectedIndex, -1);
  assert.equal(b.size, 3);
  // Disabled first option (own attr) is skipped.
  doc.body.innerHTML = '<select id="c"><option value="x" disabled>X</option><option value="y">Y</option></select>';
  const c = doc.getElementById('c');
  assert.equal(c.value, 'y');
  // Disabled optgroup children are skipped.
  doc.body.innerHTML = '<select id="d"><optgroup disabled><option value="x">X</option></optgroup>'
    + '<option value="y">Y</option></select>';
  const d = doc.getElementById('d');
  assert.equal(d.value, 'y');
  assert.equal(d.options.length, 2);
  // multiple: several defaults stay selected; type reflects it.
  doc.body.innerHTML = '<select id="e" multiple><option value="x" selected>X</option>'
    + '<option value="y" selected>Y</option></select>';
  const e = doc.getElementById('e');
  assert.equal(e.type, 'select-multiple');
  assert.equal(e.multiple, true);
  assert.equal(e.selectedOptions.length, 2);
  assert.equal(e.value, 'x');
  assert.equal(e.selectedIndex, 0);
  // multiple -> single via IDL keeps first selected only.
  e.multiple = false;
  assert.equal(e.selectedOptions.length, 1);
  assert.equal(e.value, 'x');
  assert.equal(e.type, 'select-one');
});

test('select/option mutations: removal reselects; attr selected obeys dirtiness', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<select id="s"><option value="a" selected>A</option><option value="b">B</option></select>';
  const sel = doc.getElementById('s');
  const [oa, ob] = sel.childNodes;
  assert.equal(sel.value, 'a');
  oa.remove();
  assert.equal(sel.value, 'b');
  assert.equal(sel.selectedIndex, 0);
  // Attribute selected on a clean option drives selectedness...
  ob.removeAttribute('selected');
  assert.equal(ob.selected, true);
  ob.setAttribute('selected', '');
  assert.equal(ob.defaultSelected, true);
  // ...until the option is dirtied by an explicit selection write.
  ob.selected = false;
  assert.equal(sel.selectedIndex, 0);
  assert.equal(sel.value, 'b');
  const doc2 = createVirtualDocument();
  doc2.body.innerHTML = '<select id="s"><option value="a">A</option><option value="b">B</option></select>';
  const sel2 = doc2.getElementById('s');
  const [p0, p1] = sel2.childNodes;
  assert.equal(p0.selected, true);
  p1.selected = true;
  assert.equal(sel2.value, 'b');
  p1.removeAttribute('selected');
  assert.equal(sel2.value, 'b');
  p1.setAttribute('selected', '');
  assert.equal(sel2.value, 'b');
  assert.equal(p1.defaultSelected, true);
  // select value attribute is ignored entirely.
  sel2.setAttribute('value', 'zzz');
  assert.equal(sel2.value, 'b');
});

test('option text/label/value fallbacks and whitespace normalization', () => {
  const doc = createVirtualDocument();
  const opt = doc.createElement('option');
  opt.textContent = '  hello   brave\n new\tworld  ';
  assert.equal(opt.text, 'hello brave new world');
  assert.equal(opt.value, 'hello brave new world');
  assert.equal(opt.label, 'hello brave new world');
  opt.setAttribute('label', 'Lab');
  assert.equal(opt.label, 'Lab');
  assert.equal(opt.text, 'hello brave new world');
  opt.value = 'v1';
  assert.equal(opt.getAttribute('value'), 'v1');
  assert.equal(opt.value, 'v1');
  opt.removeAttribute('value');
  assert.equal(opt.value, 'hello brave new world');
  // script content does not contribute to option text.
  const opt2 = doc.createElement('option');
  opt2.innerHTML = 'a<script>evil</script>b';
  assert.equal(opt2.text, 'ab');
  // Standalone option index is 0; type reads 'option'; generic elements keep no .text.
  assert.equal(opt.index, 0);
  assert.equal(opt.type, 'option');
  const div = doc.createElement('div');
  assert.equal(div.text, undefined);
  assert.equal(Object.getOwnPropertyDescriptor(VElement.prototype, 'text'), undefined);
});

test('select length setter appends and trims options', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<select id="s"><option value="a">A</option></select>';
  const sel = doc.getElementById('s');
  assert.equal(sel.length, 1);
  sel.length = 3;
  assert.equal(sel.length, 3);
  assert.equal(sel.options.length, 3);
  assert.equal(sel.value, 'a');
  sel.length = 1;
  assert.equal(sel.length, 1);
  assert.equal(sel.value, 'a');
  sel.length = 0;
  assert.equal(sel.length, 0);
  assert.equal(sel.value, '');
  assert.equal(sel.selectedIndex, -1);
  sel.length = 'bogus';
  assert.equal(sel.length, 0);
});

test('perf guard: select option walks and radius writes stay linear', () => {
  const doc = createVirtualDocument();
  const el = styleEl(doc);
  const t0 = Date.now();
  for (let i = 0; i < 2000; i++) el.style.borderRadius = `${i}px / ${i + 1}px`;
  assert.equal(el.style.borderTopLeftRadius, '1999px 2000px');
  assert.equal(el.style.borderRadius, '1999px / 2000px');
  assert.equal('borderTopLeftRadius' in el.style, true);
  const sel = doc.createElement('select');
  doc.body.appendChild(sel);
  for (let i = 0; i < 300; i++) {
    const o = doc.createElement('option');
    o.setAttribute('value', `v${i}`);
    o.textContent = `T${i}`;
    sel.appendChild(o);
  }
  assert.equal(sel.options.length, 300);
  assert.equal(sel.value, 'v0');
  sel.value = 'v299';
  assert.equal(sel.selectedIndex, 299);
  assert.ok(Date.now() - t0 < 2000, 'M673 surfaces must not be quadratic');
});

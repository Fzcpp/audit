/**
 * M751 gap fixes (follow-ups from the M723 report, whose "Not fixed" list
 * named fieldset/legend disabled inheritance, badInput modelling and
 * options.selectedIndex/indexed assignment):
 * - fieldset disabled inheritance: `:disabled`/`:enabled` and willValidate
 *   follow the effective-disabled rule (ancestor <fieldset disabled>, first
 *   <legend> child exempt); the `.disabled` IDL itself stays own-attribute
 *   only, matching browsers.
 * - badInput: number/range and the date family report badInput when a
 *   non-empty raw entry sanitizes away to '' (setter and attribute paths,
 *   live through the stable ValidityState). Other types never do.
 * - form reflections (readOnly/required/maxLength/minLength/size/rows/cols/
 *   wrap/formMethod/...), the <form> named getter, fieldset.elements,
 *   label.labels/label.control, optgroup.label — and :required/:optional/
 *   :read-only/:read-write scoped to their candidate families.
 * - HTMLOptionsCollection indexed assignment (replace / null-delete /
 *   TypeError for non-options) and options.selectedIndex forwarding;
 *   selectedOptions stays read-only.
 * - style: `border`/`border-top|right|bottom|left` and `gap` shorthands
 *   expand to longhands on write and synthesize on read.
 * Note: the M697 assertion that options index writes are no-ops was updated
 * in m697-gap-fixes.test.mjs to the M751 contract.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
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

test('fieldset disabled inheritance drives :disabled/:enabled and willValidate', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<form id="f">'
    + '<fieldset id="fs1" disabled><legend><input id="inLegend" required></legend>'
    + '<input id="inFs" required><legend><input id="inLegend2" required></legend></fieldset>'
    + '<fieldset id="fs2"><fieldset id="fs3" disabled><legend><input id="d" required></legend>'
    + '<input id="e" required></fieldset></fieldset>'
    + '<input id="free" required></form>';
  const $ = (id) => doc.getElementById(id);
  // `.disabled` IDL reflects only the own content attribute (browser parity);
  // inheritance is visible through matching + validation barring.
  assert.equal($('inFs').disabled, false);
  assert.equal($('fs1').disabled, true);
  assert.equal($('inFs').matches(':disabled'), true);
  assert.equal($('inFs').matches(':enabled'), false);
  assert.equal($('inFs').willValidate, false);
  assert.equal($('inFs').validity.valid, true); // barred: required does not bite
  // First <legend> child subtree is exempt; the second legend is not.
  assert.equal($('inLegend').matches(':disabled'), false);
  assert.equal($('inLegend').matches(':enabled'), true);
  assert.equal($('inLegend').willValidate, true);
  assert.equal($('inLegend2').matches(':disabled'), true);
  assert.equal($('inLegend2').willValidate, false);
  // Nested fieldsets: inner legend exempts from the inner fieldset only.
  assert.equal($('d').matches(':enabled'), true);
  assert.equal($('e').matches(':disabled'), true);
  assert.deepEqual(
    doc.querySelectorAll(':disabled').map((el) => el.id),
    ['fs1', 'inFs', 'inLegend2', 'fs3', 'e'],
  );
  // Form validation: legend-exempt required still blocks; barred ones do not.
  $('free').value = 'x';
  assert.equal($('f').checkValidity(), false); // inLegend (and d's sibling-free chain) empty
  $('inLegend').value = 'ok';
  $('d').value = 'ok';
  assert.equal($('f').checkValidity(), true);
  // Toggling the fieldset attribute is live for held references.
  $('fs1').disabled = false;
  assert.equal($('inFs').matches(':enabled'), true);
  assert.equal($('inFs').willValidate, true);
  assert.equal($('inFs').validity.valueMissing, true);
  assert.equal($('f').checkValidity(), false);
  // An outer disabled fieldset still disables a control exempted by an inner legend.
  const doc2 = createVirtualDocument();
  doc2.body.innerHTML = '<fieldset disabled><fieldset disabled><legend><input id="x"></legend></fieldset></fieldset>';
  assert.equal(doc2.getElementById('x').matches(':disabled'), true);
  assert.equal(doc2.getElementById('x').willValidate, false);
  assert.equal(doc2.getElementById('x').validity.valid, true); // barred by the outer fieldset
});

test('badInput flags sanitized-away non-empty entries on number/date family', () => {
  const doc = createVirtualDocument();
  const mk = (type, v, viaAttr) => {
    const i = doc.createElement('input');
    i.setAttribute('type', type);
    if (viaAttr) i.setAttribute('value', v);
    else i.value = v;
    return i;
  };
  for (const type of ['number', 'range', 'date', 'month', 'week', 'time', 'datetime-local']) {
    for (const viaAttr of [false, true]) {
      const i = mk(type, 'abc', viaAttr);
      assert.equal(i.value, '', `${type} value`);
      assert.equal(i.validity.badInput, true, `${type} badInput viaAttr=${viaAttr}`);
      assert.equal(i.validity.valid, false, `${type} valid`);
    }
    const empty = mk(type, '');
    assert.equal(empty.validity.badInput, false, `${type} empty`);
    assert.equal(empty.validity.valid, true, `${type} empty valid`);
  }
  // Calendar-invalid and float-invalid entries count; valid ones do not.
  assert.equal(mk('number', '1e').validity.badInput, true);
  assert.equal(mk('number', '12').validity.badInput, false);
  assert.equal(mk('date', '2021-02-29').validity.badInput, true);
  assert.equal(mk('date', '2020-02-29').validity.badInput, false);
  assert.equal(mk('week', '2021-W53').validity.badInput, true); // 52-week year
  assert.equal(mk('week', '2020-W53').validity.badInput, false);
  // Types without value sanitization (or with a total fallback) never badInput.
  for (const type of ['text', 'checkbox', 'radio', 'email', 'url', 'color', 'password']) {
    assert.equal(mk(type, 'abc').validity.badInput, false, type);
  }
  // Required + unparseable: both flags bite; clearing the entry clears badInput.
  const req = mk('number', 'abc');
  req.setAttribute('required', '');
  assert.equal(req.validity.valueMissing, true);
  assert.equal(req.validity.badInput, true);
  assert.equal(req.validity.valid, false);
  const held = req.validity;
  req.value = '5';
  assert.equal(held.badInput, false);
  assert.equal(held.valid, true);
  req.value = '';
  assert.equal(held.badInput, false);
  assert.equal(held.valueMissing, true);
});

test('control reflections: readOnly/required/maxLength and friends', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<input id="i" readonly required maxlength="5" minlength="2" size="30" placeholder="ph" pattern="[0-9]+">'
    + '<textarea id="t" rows="4" cols="33"></textarea><button id="b" type="button"></button>'
    + '<select id="s" required></select>';
  const i = doc.getElementById('i');
  assert.equal(i.readOnly, true);
  assert.equal(i.required, true);
  assert.equal(i.maxLength, 5);
  assert.equal(i.minLength, 2);
  assert.equal(i.size, 30);
  assert.equal(i.placeholder, 'ph');
  assert.equal(i.pattern, '[0-9]+');
  i.readOnly = false;
  assert.equal(i.readOnly, false);
  assert.equal(i.hasAttribute('readonly'), false);
  i.required = true;
  assert.equal(i.getAttribute('required'), '');
  i.maxLength = -1;
  assert.equal(i.maxLength, -1);
  i.maxLength = 7.9;
  assert.equal(i.maxLength, 7);
  // Defaults on a fresh input.
  const fresh = doc.createElement('input');
  assert.equal(fresh.readOnly, false);
  assert.equal(fresh.required, false);
  assert.equal(fresh.maxLength, -1);
  assert.equal(fresh.minLength, -1);
  assert.equal(fresh.size, 20);
  assert.equal(fresh.placeholder, '');
  // Textarea geometry/reflection defaults.
  const t = doc.getElementById('t');
  assert.equal(t.rows, 4);
  assert.equal(t.cols, 33);
  assert.equal(t.wrap, 'soft');
  assert.equal(t.readOnly, false);
  assert.equal(t.maxLength, -1);
  const ft = doc.createElement('textarea');
  assert.equal(ft.rows, 2);
  assert.equal(ft.cols, 20);
  // Button type + form* reflections.
  const b = doc.getElementById('b');
  assert.equal(b.type, 'button');
  assert.equal(b.autofocus, false);
  assert.equal(b.formMethod, 'get');
  assert.equal(b.formEnctype, 'application/x-www-form-urlencoded');
  assert.equal(b.formTarget, '_self');
  assert.equal(b.formNoValidate, false);
  assert.equal(b.formAction, '');
  assert.equal(doc.createElement('button').type, 'submit');
  b.formMethod = 'post';
  assert.equal(b.getAttribute('formmethod'), 'post');
  b.formMethod = 'bogus';
  assert.equal(b.formMethod, 'post'); // invalid enum writes are ignored
  b.type = 'reset';
  assert.equal(b.type, 'reset');
  // Form element reflections + optgroup/select surfaces.
  doc.body.innerHTML = '<form id="f" method="post" action="/go"></form>'
    + '<select id="s2"><optgroup id="og" label="G"><option id="o1" value="1">1</option></optgroup></select>';
  const f = doc.getElementById('f');
  assert.equal(f.method, 'post');
  assert.equal(f.action, '/go');
  assert.equal(f.enctype, 'application/x-www-form-urlencoded');
  assert.equal(f.target, '_self');
  assert.equal(f.name, '');
  assert.equal(doc.getElementById('s2').required, false);
  assert.equal(doc.getElementById('og').label, 'G');
  doc.getElementById('og').label = 'G2';
  assert.equal(doc.getElementById('og').getAttribute('label'), 'G2');
  // option.disabled reflects only its own attribute (optgroup inheritance is
  // effective-disabled for selectedness, not the IDL).
  assert.equal(doc.getElementById('o1').disabled, false);
  doc.getElementById('og').setAttribute('disabled', '');
  assert.equal(doc.getElementById('o1').disabled, false);
  assert.equal(doc.getElementById('o1').matches(':disabled'), true);
  // Non-applicable elements keep the undefined surface.
  assert.equal(doc.createElement('div').readOnly, undefined);
  assert.equal(doc.createElement('select').maxLength, undefined);
  assert.equal(doc.createElement('div').placeholder, undefined);
});

test('form named getter resolves id/name, built-ins win', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<form id="f"><input id="i1" name="username">'
    + '<input id="r1" type="radio" name="grp" value="1">'
    + '<input id="r2" type="radio" name="grp" value="2" checked>'
    + '<input id="x1" name="elements"><input id="x2" name="submit"><input id="x3" name="length"></form>';
  const f = doc.getElementById('f');
  assert.equal(f.username, doc.getElementById('i1'));
  assert.equal(f.i1, doc.getElementById('i1'));
  const grp = f.grp;
  assert.equal(Array.isArray(grp), true);
  assert.equal(grp.length, 2);
  assert.equal(grp.value, '2');
  assert.equal(grp, f.grp);
  assert.equal(grp, f.elements.namedItem('grp'));
  // Built-in surfaces are never shadowed by same-name controls.
  assert.equal(f.elements.length, 6);
  assert.equal(f.length, 6);
  assert.equal(typeof f.submit, 'function');
  assert.equal(typeof f.checkValidity, 'function');
  assert.equal(f.id, 'f');
  // Misses read undefined (namedItem reads null) and stay out of `in`.
  assert.equal(f.missing, undefined);
  assert.equal('missing' in f, false);
  assert.equal('username' in f, true);
  assert.equal(f.elements.namedItem('missing'), null);
  // Live: renames and appends reflect immediately.
  doc.getElementById('i1').setAttribute('name', 'user2');
  assert.equal(f.user2, doc.getElementById('i1'));
  assert.equal(f.username, undefined); // renamed away: neither id (i1) nor name (user2) matches
  assert.equal(f.elements.namedItem('user2'), doc.getElementById('i1'));
  assert.equal(f.elements.namedItem('username'), null);
  const extra = doc.createElement('input');
  extra.id = 'new1';
  extra.setAttribute('name', 'fresh');
  f.appendChild(extra);
  assert.equal(f.fresh, extra);
  assert.equal(f.elements.length, 7);
  // Clones keep the named surface.
  const copy = f.cloneNode(true);
  assert.equal(copy.tagName, 'FORM');
  assert.equal(copy.elements.length, 7);
  assert.equal(copy.user2.id, 'i1'); // renamed control still resolves on the clone
});

test('fieldset.elements is a stable live descendant collection', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<fieldset id="fs"><input id="a"><select id="s"><option>1</option></select>'
    + '<fieldset id="inner"><input id="b"></fieldset></fieldset>';
  const fs = doc.getElementById('fs');
  const coll = fs.elements;
  assert.equal(coll, fs.elements);
  assert.deepEqual([...coll].map((e) => e.id), ['a', 's', 'inner', 'b']);
  assert.equal(fs.length, 4);
  assert.equal(coll.item(0).id, 'a');
  assert.equal(coll.item(99), null);
  assert.equal(coll.namedItem, undefined); // fieldset collection has no namedItem
  const c = doc.createElement('input');
  c.id = 'c';
  fs.appendChild(c);
  assert.deepEqual([...coll].map((e) => e.id), ['a', 's', 'inner', 'b', 'c']);
  assert.equal(fs.length, 5);
  fs.removeChild(c);
  assert.equal(fs.length, 4);
  // Non-fieldset elements keep the undefined surface.
  assert.equal(doc.createElement('div').elements, undefined);
  assert.equal(doc.createElement('input').elements, undefined);
});

test('label labels/control and htmlFor reflection', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<label id="l1">One <input id="wrap"></label>'
    + '<label id="l2" for="wrap">Two</label><input id="multi">'
    + '<label id="l3" for="multi">A</label><label id="l4" for="multi">B</label>'
    + '<label id="l5" for="missing">X</label><label id="l6" for="hid">H</label>'
    + '<input id="hid" type="hidden"><button id="btn">B</button><label id="l7" for="btn">Btn</label>';
  const $ = (id) => doc.getElementById(id);
  assert.deepEqual([...$('wrap').labels].map((e) => e.id), ['l1', 'l2']);
  assert.deepEqual([...$('multi').labels].map((e) => e.id), ['l3', 'l4']);
  assert.deepEqual([...$('btn').labels].map((e) => e.id), ['l7']);
  assert.equal($('l1').control, $('wrap'));
  assert.equal($('l2').control, $('wrap'));
  assert.equal($('l5').control, null);
  assert.equal($('l6').control, null); // hidden inputs are not labelable
  assert.equal($('hid').labels, undefined);
  assert.equal($('l1').htmlFor, '');
  assert.equal($('l2').htmlFor, 'wrap');
  $('l1').htmlFor = 'multi';
  assert.equal($('l1').control, $('multi'));
  // Live: appended labels join the held control's list on re-read.
  const lab = doc.createElement('label');
  lab.id = 'l8';
  lab.setAttribute('for', 'multi');
  doc.body.appendChild(lab);
  assert.deepEqual([...$('multi').labels].map((e) => e.id), ['l1', 'l3', 'l4', 'l8']);
  // Non-labelable elements keep the undefined surface.
  assert.equal(doc.createElement('div').labels, undefined);
  assert.equal(doc.createElement('div').control, undefined);
});

test('HTMLOptionsCollection indexed assignment and selectedIndex', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<select id="s"><option value="a">A</option><option value="b">B</option></select>';
  const s = doc.getElementById('s');
  const opts = s.options;
  assert.equal(opts.selectedIndex, 0);
  opts.selectedIndex = 1;
  assert.equal(s.selectedIndex, 1);
  assert.equal(s.value, 'b');
  // Indexed assignment replaces the option at that position.
  const c = doc.createElement('option');
  c.value = 'c';
  c.textContent = 'C';
  opts[0] = c;
  assert.deepEqual([...s.options].map((o) => o.value), ['c', 'b']);
  assert.equal(opts.selectedIndex, 1);
  // Moving an existing option to another position works through the setter.
  opts[0] = opts[1];
  assert.deepEqual([...s.options].map((o) => o.value), ['b']);
  // null deletes the option at that position.
  opts[0] = null;
  assert.equal(opts.length, 0);
  assert.equal(opts.selectedIndex, -1);
  // Rebuild, then probe rejection + out-of-range behaviour.
  const a = doc.createElement('option');
  a.value = 'a';
  s.appendChild(a);
  assert.throws(() => { opts[0] = doc.createElement('div'); }, TypeError);
  assert.deepEqual([...s.options].map((o) => o.value), ['a']);
  const z = doc.createElement('option');
  z.value = 'z';
  opts[99] = z;
  assert.deepEqual([...s.options].map((o) => o.value), ['a']);
  opts[opts.length] = z;
  assert.deepEqual([...s.options].map((o) => o.value), ['a']); // append-at-length ignored (documented vnode choice)
  // selectedOptions stays fully read-only.
  const selOpts = s.selectedOptions;
  assert.equal(selOpts.selectedIndex, undefined);
  selOpts[0] = null;
  assert.deepEqual([...s.options].map((o) => o.value), ['a']);
});

test('style border and gap shorthands expand and synthesize', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.style.setProperty('border', '1px solid red');
  assert.equal(el.style.borderTopWidth, '1px');
  assert.equal(el.style.borderTopStyle, 'solid');
  assert.equal(el.style.borderTopColor, 'red');
  assert.equal(el.style.borderLeftColor, 'red');
  assert.equal(el.style.getPropertyValue('border'), '1px solid red');
  assert.equal(el.style.border, '1px solid red');
  // Single-side writes overwrite only that side; full shorthand stops synthesizing.
  el.style.setProperty('border-top', '2px dashed blue');
  assert.equal(el.style.borderTopWidth, '2px');
  assert.equal(el.style.borderRightWidth, '1px');
  assert.equal(el.style.getPropertyValue('border'), '');
  assert.equal(el.style.getPropertyValue('border-top'), '2px dashed blue');
  // Defaults fill omitted components (medium/none/currentcolor).
  const d2 = doc.createElement('div');
  d2.style.setProperty('border', 'solid');
  assert.equal(d2.style.borderTopWidth, 'medium');
  assert.equal(d2.style.borderTopColor, 'currentcolor');
  assert.equal(d2.style.getPropertyValue('border'), 'medium solid');
  const d3 = doc.createElement('div');
  d3.style.setProperty('border', '0');
  assert.equal(d3.style.borderTopWidth, '0');
  assert.equal(d3.style.getPropertyValue('border'), '0');
  // Functional color tokens stay intact.
  const d4 = doc.createElement('div');
  d4.style.setProperty('border', '1px solid rgb(255, 0, 0)');
  assert.equal(d4.style.borderTopColor, 'rgb(255, 0, 0)');
  // Invalid declarations are ignored wholesale, preserving prior entries.
  const d5 = doc.createElement('div');
  d5.style.setProperty('border', '1px solid red');
  d5.style.setProperty('border', '1px 2px solid red');
  assert.equal(d5.style.getPropertyValue('border'), '1px solid red');
  d5.style.setProperty('border', 'banana');
  assert.equal(d5.style.getPropertyValue('border'), '1px solid red');
  // cssText + attribute paths expand identically; removeProperty clears sides.
  const d6 = doc.createElement('div');
  d6.setAttribute('style', 'border: 3px dotted green');
  assert.equal(d6.style.borderTopWidth, '3px');
  assert.equal(d6.style.removeProperty('border'), '3px dotted green');
  assert.equal(d6.style.borderTopWidth, '');
  assert.equal(d6.style.cssText, '');
  // gap: one/two tokens, normal, invalid arity, clearing.
  const g = doc.createElement('div');
  g.style.setProperty('gap', '10px');
  assert.equal(g.style.rowGap, '10px');
  assert.equal(g.style.columnGap, '10px');
  assert.equal(g.style.getPropertyValue('gap'), '10px');
  g.style.gap = '10px 20px';
  assert.equal(g.style.rowGap, '10px');
  assert.equal(g.style.columnGap, '20px');
  assert.equal(g.style.gap, '10px 20px');
  g.style.setProperty('gap', 'normal');
  assert.equal(g.style.rowGap, 'normal');
  assert.equal(g.style.getPropertyValue('gap'), 'normal');
  g.style.setProperty('gap', '1px 2px 3px');
  assert.equal(g.style.getPropertyValue('gap'), 'normal');
  g.style.setProperty('gap', '');
  assert.equal(g.style.rowGap, '');
  assert.equal(g.style.cssText, '');
});

test(':required/:optional/:read-only/:read-write scope to candidate families', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<input id="a"><input id="b" required><input id="c" disabled required>'
    + '<div id="d" required></div><input id="e" readonly><input id="f" type="hidden">'
    + '<input id="g" type="submit" required><select id="s" required></select>'
    + '<textarea id="t"></textarea><button id="btn" required></button>'
    + '<input id="chk" type="checkbox"><input id="rad" type="radio">'
    + '<input id="fil" type="file"><input id="img" type="image">'
    + '<input id="rst" type="reset"><input id="but" type="button">'
    + '<input id="dis" disabled><textarea id="tdis" disabled></textarea>'
    + '<p id="ce" contenteditable>edit</p><p id="cefalse" contenteditable="false">no</p>'
    + '<p id="plain">plain</p>';
  const ids = (sel) => doc.querySelectorAll(sel).map((el) => el.id);
  assert.deepEqual(ids(':required'), ['b', 'c', 's']);
  // :optional 与 :required 同候选族（input≠hidden/submit/reset/button/image、
  // textarea、select；checkbox/radio/file 亦在候选内——HTML 规范下 checkable 控件
  // 是 constraint-validation 候选，required 仅对 text-like 与 select/textarea 有意义，
  // 但 :optional 无 required 时命中）。disabled 不改变 :optional 归属（dis/tdis 在内，
  // c 因 required 不在内）。img(image) 因属 submit 族被排除。
  assert.deepEqual(ids(':optional'), ['a', 'e', 't', 'chk', 'rad', 'fil', 'dis', 'tdis']);
  // Selectors L4 §12.1.2（M751 r2 P2-1）：:read-write 只命中可编辑候选——
  // 非 disabled/readonly 的 input（排除 hidden/checkbox/radio/file/submit/image/
  // reset/button）、textarea 与 contenteditable=true；其余（含 disabled 的 c/dis/
  // tdis、submit g、checkbox chk、普通 div/button/p）恒 :read-only。
  assert.deepEqual(ids(':read-write'), ['a', 'b', 't', 'ce']);
  for (const id of ['c', 'dis', 'tdis', 'g', 'chk', 'rad', 'fil', 'img', 'rst', 'but', 'f', 'e', 'd', 'btn', 's', 'cefalse', 'plain']) {
    assert.equal(doc.getElementById(id).matches(':read-write'), false, `${id} :read-write`);
    assert.equal(doc.getElementById(id).matches(':read-only'), true, `${id} :read-only`);
  }
  for (const id of ['a', 'b', 't', 'ce']) {
    assert.equal(doc.getElementById(id).matches(':read-write'), true, `${id} :read-write`);
    assert.equal(doc.getElementById(id).matches(':read-only'), false, `${id} :read-only`);
  }
  assert.equal(doc.getElementById('e').matches(':read-only'), true);
  assert.equal(doc.getElementById('a').matches(':read-write'), true);
  assert.equal(doc.getElementById('d').matches(':required'), false);
  assert.equal(doc.getElementById('d').matches(':optional'), false);
  assert.equal(doc.getElementById('btn').matches(':required'), false);
  // contenteditable 继承：true 祖先内的子孙默认可编辑，false 关闭；子孙显式 true 可在 false 内复开。
  const doc2 = createVirtualDocument();
  doc2.body.innerHTML = '<div id="host" contenteditable><span id="kid">x</span>'
    + '<span id="off" contenteditable="false"><span id="nested">y</span>'
    + '<span id="back" contenteditable="true">z</span></span></div>'
    + '<fieldset disabled><div id="infset" contenteditable>w</div></fieldset>';
  assert.equal(doc2.getElementById('host').matches(':read-write'), true);
  assert.equal(doc2.getElementById('kid').matches(':read-write'), true); // 继承 true
  assert.equal(doc2.getElementById('off').matches(':read-write'), false);
  assert.equal(doc2.getElementById('off').matches(':read-only'), true);
  assert.equal(doc2.getElementById('nested').matches(':read-only'), true); // 继承 false
  assert.equal(doc2.getElementById('back').matches(':read-write'), true); // false 内显式 true 复开
  assert.equal(doc2.getElementById('infset').matches(':read-write'), true); // disabled fieldset 不影响 contenteditable
  // _pseudo 注入仍强制命中且互斥（与 :checked/:disabled 既有口径）。
  const forced = doc.createElement('input');
  forced._pseudo.add('read-write');
  assert.equal(forced.matches(':read-write'), true);
  assert.equal(forced.matches(':read-only'), false);
  const forcedRo = doc.getElementById('a');
  forcedRo._pseudo.add('read-only');
  assert.equal(forcedRo.matches(':read-only'), true);
  assert.equal(forcedRo.matches(':read-write'), false);
});

test('perf guard: form named lookups stay linear', () => {
  const doc = createVirtualDocument();
  const form = doc.createElement('form');
  form.id = 'perf';
  doc.body.appendChild(form);
  for (let k = 0; k < 300; k++) {
    const input = doc.createElement('input');
    input.id = `c${k}`;
    input.setAttribute('name', `n${k}`);
    form.appendChild(input);
  }
  const t0 = Date.now();
  for (let k = 0; k < 100; k++) assert.equal(form.n299.id, 'c299');
  assert.ok(Date.now() - t0 < 5000, 'M751 named lookups must stay linear');
});

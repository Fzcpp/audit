/**
 * M827 air-vnode follow-ups wave20 (from M798/M751 reports): concrete
 * remaining in-scope gaps probed on the pre-fix tree and fixed here.
 * - nodes: ownerless radio-group exclusivity (same tree root + same name +
 *   null owner group together per WHATWG); week valueAsNumber/valueAsDate
 *   (ISO Monday UTC ms) and month/week valueAsDate setters; leap-second
 *   :60 in time strings (kept, numeric folds to 59); object disableable.
 * - query: :lang()/:dir()/:link/:any-link/:local-link.
 * - style: background shorthand expands to the 9 longhands on write and
 *   synthesizes on read (single layer + multi-layer, final color last layer);
 *   background longhand grammars registered.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { SelectorSyntaxError } from '../../src/air-vnode/query.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const previousProvider = getInlineCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
);
const coreAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(coreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousProvider);
});

test('ownerless radios group by tree root + name (null owner), detached pairs too', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<input id="a" type="radio" name="g" checked><input id="b" type="radio" name="g">'
    + '<input id="c" type="radio" name="h" checked>';
  const $ = (id) => doc.getElementById(id);
  $('b').checked = true;
  assert.equal($('a').checked, false);
  assert.equal($('b').checked, true);
  assert.equal($('c').checked, true); // different name: untouched
  // Detached (not in any document) pair shares its own tree root: group together.
  const x = doc.createElement('input');
  x.setAttribute('type', 'radio'); x.setAttribute('name', 'd'); x.checked = true;
  const y = doc.createElement('input');
  y.setAttribute('type', 'radio'); y.setAttribute('name', 'd');
  const holder = doc.createElement('div');
  holder.append(x, y);
  y.checked = true;
  assert.equal(x.checked, false);
  // Ownerless group does not disturb form-owned members of the same name.
  doc.body.innerHTML = '<form><input id="in1" type="radio" name="g" checked></form>'
    + '<input id="out1" type="radio" name="g" checked><input id="out2" type="radio" name="g">';
  $('out2').checked = true;
  assert.equal($('out1').checked, false);
  assert.equal($('in1').checked, true);
  // Attribute path enforces ownerless exclusivity on undirtied members too.
  const doc2 = createVirtualDocument();
  doc2.body.innerHTML = '<input id="p" type="radio" name="g" checked><input id="q" type="radio" name="g">';
  doc2.getElementById('q').setAttribute('checked', '');
  assert.equal(doc2.getElementById('q').checked, true);
  assert.equal(doc2.getElementById('p').checked, false);
});

test('week valueAsNumber/valueAsDate use ISO Monday; month/week setters format', () => {
  const doc = createVirtualDocument();
  const mk = (type, v) => {
    const i = doc.createElement('input');
    i.setAttribute('type', type);
    i.value = v;
    doc.body.appendChild(i);
    return i;
  };
  const wk = mk('week', '2020-W53');
  assert.equal(wk.valueAsNumber, 1609113600000); // Mon 2020-12-28 UTC
  assert.equal(wk.valueAsDate.toISOString(), '2020-12-28T00:00:00.000Z');
  const wk1 = mk('week', '2022-W01');
  assert.equal(wk1.valueAsNumber, 1641168000000); // Mon 2022-01-03 UTC
  const mo = mk('month', '2021-06');
  assert.equal(mo.valueAsNumber, 1622505600000); // 2021-06-01 UTC
  assert.equal(mo.valueAsDate.toISOString(), '2021-06-01T00:00:00.000Z');
  // Setters (previously silent no-ops for month/week).
  mo.valueAsDate = new Date(Date.UTC(2022, 0, 15));
  assert.equal(mo.value, '2022-01');
  wk.valueAsDate = new Date(Date.UTC(2022, 0, 3)); // Monday of 2022-W01
  assert.equal(wk.value, '2022-W01');
  wk.valueAsDate = new Date(Date.UTC(2021, 0, 1)); // Fri 2021-01-01 belongs to 2020-W53
  assert.equal(wk.value, '2020-W53');
  // Invalid Date / non-Date writes are ignored.
  wk.valueAsDate = new Date(NaN);
  assert.equal(wk.value, '2020-W53');
  wk.valueAsDate = '2022-W01';
  assert.equal(wk.value, '2020-W53');
  // Other types unchanged: valueAsNumber setter stays number/range only.
  const di = mk('date', '2020-02-29');
  di.valueAsNumber = 12345;
  assert.equal(di.value, '2020-02-29');
});

test('leap second :60 is a valid time (kept verbatim, folds to 59 numerically)', () => {
  const doc = createVirtualDocument();
  const mk = (type, v) => {
    const i = doc.createElement('input');
    i.setAttribute('type', type);
    i.value = v;
    doc.body.appendChild(i);
    return i;
  };
  assert.equal(mk('time', '12:00:60').value, '12:00:60');
  assert.equal(mk('time', '12:00:61').value, ''); // 61 still invalid
  assert.equal(mk('datetime-local', '2020-06-30T23:59:60').value, '2020-06-30T23:59:60');
  const t = mk('time', '12:00:60');
  assert.equal(t.valueAsNumber, ((12 * 60 + 0) * 60 + 59) * 1000);
  assert.equal(t.validity.badInput, false);
  assert.equal(mk('time', '23:59:60.5').validity.badInput, false);
});

test(':lang() matches nearest lang ancestor (prefix, case-insensitive); :dir() follows chain', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<div lang="en-US" id="d"><p id="p">x</p><span lang="fr" id="s">y</span></div>'
    + '<b id="b" dir="rtl">B</b><i id="i" dir="ltr">I</i><u id="u">U</u>';
  const $ = (id) => doc.getElementById(id);
  assert.equal($('p').matches(':lang(en)'), true);
  assert.equal($('p').matches(':lang(en-us)'), true);
  assert.equal($('p').matches(':lang(EN)'), true);
  assert.equal($('d').matches(':lang(en)'), true);
  assert.equal($('s').matches(':lang(en)'), false); // nearest lang (fr) wins
  assert.equal($('s').matches(':lang(fr)'), true);
  assert.equal($('p').matches(':lang(de)'), false);
  assert.deepEqual(doc.querySelectorAll(':lang(en)').map((e) => e.id), ['d', 'p']);
  assert.equal($('p').matches(':lang("en")'), true); // string form
  assert.throws(() => doc.querySelector(':lang()'), SelectorSyntaxError);
  assert.equal($('b').matches(':dir(rtl)'), true);
  assert.equal($('b').matches(':dir(ltr)'), false);
  assert.equal($('i').matches(':dir(ltr)'), true);
  assert.equal($('u').matches(':dir(ltr)'), false); // no dir chain
  assert.throws(() => doc.querySelector(':dir(auto)'), SelectorSyntaxError);
  assert.throws(() => doc.querySelector(':dir()'), SelectorSyntaxError);
});

test(':link/:any-link/:local-link match href-bearing a/area/link by href kind', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<a id="lnk" href="/x">L</a><a id="abs" href="https://example.com/y">A</a>'
    + '<a id="frag" href="#top">F</a><a id="no">N</a><area id="ar" href="rel">'
    + '<link id="lk" href="style.css"><div id="dv" href="/z"></div>';
  const $ = (id) => doc.getElementById(id);
  assert.equal($('lnk').matches(':link'), true);
  assert.equal($('lnk').matches(':any-link'), true);
  assert.equal($('abs').matches(':any-link'), true);
  assert.equal($('frag').matches(':any-link'), true);
  assert.equal($('no').matches(':any-link'), false);
  assert.equal($('ar').matches(':any-link'), true);
  assert.equal($('lk').matches(':link'), true);
  assert.equal($('dv').matches(':link'), false); // div is not a link element
  assert.equal($('lnk').matches(':local-link'), true); // relative path
  assert.equal($('frag').matches(':local-link'), true); // fragment
  assert.equal($('abs').matches(':local-link'), false); // absolute URL
  assert.equal($('ar').matches(':local-link'), true);
  assert.deepEqual(doc.querySelectorAll(':any-link').map((e) => e.id), ['lnk', 'abs', 'frag', 'ar', 'lk']);
  assert.throws(() => doc.querySelector(':link(x)'), SelectorSyntaxError);
});

test('object is disableable for :disabled/:enabled', () => {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<object id="ob" disabled></object><object id="ob2"></object>';
  assert.equal(doc.getElementById('ob').matches(':disabled'), true);
  assert.equal(doc.getElementById('ob2').matches(':enabled'), true);
});

test('background shorthand expands to 9 longhands and synthesizes on read', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.style.setProperty('background', 'url(a.png) no-repeat center / cover #00f');
  assert.equal(el.style.backgroundImage, 'url(a.png)');
  assert.equal(el.style.backgroundPositionX, 'center');
  assert.equal(el.style.backgroundPositionY, 'center');
  assert.equal(el.style.backgroundSize, 'cover');
  assert.equal(el.style.backgroundRepeat, 'no-repeat');
  assert.equal(el.style.backgroundAttachment, 'scroll');
  assert.equal(el.style.backgroundOrigin, 'border-box');
  assert.equal(el.style.backgroundClip, 'border-box');
  assert.equal(el.style.backgroundColor, '#00f');
  assert.equal(el.style.getPropertyValue('background'), 'url(a.png) center / cover no-repeat #00f');
  assert.equal(el.style.cssText, 'background: url(a.png) center / cover no-repeat #00f');
  // Color-only shorthand: initials everywhere else.
  const c = doc.createElement('div');
  c.style.setProperty('background', 'red');
  assert.equal(c.style.backgroundColor, 'red');
  assert.equal(c.style.backgroundImage, 'none');
  assert.equal(c.style.getPropertyValue('background'), 'red');
  // Position forms: single, swapped, 4-token offsets, glued slash.
  const p1 = doc.createElement('div');
  p1.style.setProperty('background', 'top right / 40% 50%');
  assert.equal(p1.style.backgroundPositionX, 'right');
  assert.equal(p1.style.backgroundPositionY, 'top');
  assert.equal(p1.style.backgroundSize, '40% 50%');
  const p2 = doc.createElement('div');
  p2.style.setProperty('background', 'right 10px bottom 20px / 40% auto');
  assert.equal(p2.style.backgroundPositionX, 'right 10px');
  assert.equal(p2.style.backgroundPositionY, 'bottom 20px');
  assert.equal(p2.style.backgroundSize, '40% auto');
  const p3 = doc.createElement('div');
  p3.style.setProperty('background', 'center/cover');
  assert.equal(p3.style.backgroundSize, 'cover');
  // Size followed by repeat/color tokens (slash segment must terminate correctly).
  const p4 = doc.createElement('div');
  p4.style.setProperty('background', 'center / 40% red');
  assert.equal(p4.style.backgroundSize, '40%');
  assert.equal(p4.style.backgroundColor, 'red');
  // Boxes and attachment.
  const bx = doc.createElement('div');
  bx.style.setProperty('background', 'url(a.png) fixed padding-box content-box');
  assert.equal(bx.style.backgroundAttachment, 'fixed');
  assert.equal(bx.style.backgroundOrigin, 'padding-box');
  assert.equal(bx.style.backgroundClip, 'content-box');
  // Invalid declarations are ignored wholesale, prior entries survive.
  const inv = doc.createElement('div');
  inv.style.setProperty('background', 'url(a.png)');
  inv.style.setProperty('background', 'banana');
  assert.equal(inv.style.getPropertyValue('background'), 'url(a.png)');
  inv.style.setProperty('background', 'url(a.png) url(b.png)');
  assert.equal(inv.style.getPropertyValue('background'), 'url(a.png)');
  // Clearing removes all 9 longhands; removeProperty returns the synthesized value.
  assert.equal(inv.style.removeProperty('background'), 'url(a.png)');
  assert.equal(inv.style.length, 0);
});

test('background multi-layer: only the final layer may carry the color', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  el.style.setProperty('background', 'url(a.png), linear-gradient(red, blue) center / contain no-repeat #123');
  assert.equal(el.style.backgroundImage, 'url(a.png), linear-gradient(red, blue)');
  assert.equal(el.style.backgroundSize, 'auto, contain');
  assert.equal(el.style.backgroundRepeat, 'repeat, no-repeat');
  assert.equal(el.style.backgroundColor, '#123');
  assert.equal(el.style.getPropertyValue('background'), 'url(a.png), linear-gradient(red, blue) center / contain no-repeat #123');
  // Color in a non-final layer invalidates the whole declaration.
  const bad = doc.createElement('div');
  bad.style.setProperty('background', 'red, url(a.png)');
  assert.equal(bad.style.length, 0);
  // cssText and attribute paths expand identically.
  const viaAttr = doc.createElement('div');
  viaAttr.setAttribute('style', 'background: blue');
  assert.equal(viaAttr.style.backgroundColor, 'blue');
  assert.equal(viaAttr.style.cssText, 'background: blue');
  const viaCss = doc.createElement('div');
  viaCss.style.cssText = 'background: top right';
  assert.equal(viaCss.style.backgroundPositionX, 'right');
  assert.equal(viaCss.style.backgroundPositionY, 'top');
  // Partial longhand edits stop synthesis (initials no longer all present is fine;
  // a missing longhand makes the shorthand read '').
  const part = doc.createElement('div');
  part.style.setProperty('background', 'red');
  part.style.removeProperty('background-size');
  assert.equal(part.style.getPropertyValue('background'), '');
  assert.equal(part.style.backgroundColor, 'red');
  // Longhand grammars: initial values and obvious garbage.
  const lh = doc.createElement('div');
  lh.style.backgroundImage = 'none';
  assert.equal(lh.style.backgroundImage, 'none');
  lh.style.backgroundRepeat = 'banana';
  assert.equal(lh.style.backgroundRepeat, '');
  lh.style.backgroundAttachment = 'local';
  assert.equal(lh.style.backgroundAttachment, 'local');
});

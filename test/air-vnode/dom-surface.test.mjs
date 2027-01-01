import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createVirtualDocument, createDocument } from '../../src/air-vnode/document.mjs';
import { VEvent } from '../../src/air-vnode/events.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const previousInlineProvider = getInlineCoreAdapterProvider();
const v5CoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
);
const v5InlineAdapter = createInlineCoreAdapter({ exports: v5CoreInstance.exports, memory: v5CoreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(v5InlineAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

// ---------------- getClientRects / layout provider feedback ----------------

test('getClientRects without layout provider returns single zero rect with array-like item/length', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const list = el.getClientRects();
  assert.equal(Array.isArray(list), true);
  assert.equal(list.length, 1);
  assert.deepEqual(list[0], { x: 0, y: 0, width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 });
  assert.equal(list.item(0), list[0]);
  assert.equal(list.item(1), null);
  assert.equal(list.item(-1), null);
  assert.equal(Object.keys(list).includes('item'), false);
  assert.deepEqual([...list], [list[0]]);
});

test('getClientRects derives one rect from getRect provider and normalizes edge-only input', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  d._layoutProvider = {
    getRect(node) {
      return node === el ? { left: 10, top: 20, right: 110, bottom: 70 } : null;
    },
  };
  const list = el.getClientRects();
  assert.equal(list.length, 1);
  assert.deepEqual(list[0], { x: 10, y: 20, width: 100, height: 50, left: 10, top: 20, right: 110, bottom: 70 });
  assert.deepEqual(list.item(0), list[0]);
  assert.deepEqual(el.getBoundingClientRect(), list[0]);
});

test('getClientRects normalizes provider multi-rect arrays and ignores null entries', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  d._layoutProvider = {
    getClientRects(node) {
      return node === el
        ? [{ x: 0, y: 0, width: 10, height: 5 }, null, { left: 2, top: 3, right: 12, bottom: 9 }]
        : [];
    },
  };
  const list = el.getClientRects();
  assert.equal(list.length, 2);
  assert.deepEqual(list[0], { x: 0, y: 0, width: 10, height: 5, left: 0, top: 0, right: 10, bottom: 5 });
  assert.deepEqual(list[1], { x: 2, y: 3, width: 10, height: 6, left: 2, top: 3, right: 12, bottom: 9 });
  assert.equal(list.item(2), null);
});

test('getClientRects supports DOMRectList-like item objects, empty lists and function providers', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  const rects = [{ x: 1, y: 2, width: 3, height: 4 }, { left: 5, top: 6, right: 15, bottom: 26 }];
  d._layoutProvider = {
    getClientRects(node) {
      if (node !== el) return [];
      return { length: 2, item(i) { return rects[Number(i)] ?? null; } };
    },
  };
  const list = el.getClientRects();
  assert.equal(list.length, 2);
  assert.deepEqual(list.item(0), { x: 1, y: 2, width: 3, height: 4, left: 1, top: 2, right: 4, bottom: 6 });
  assert.deepEqual(list.item(1), { x: 5, y: 6, width: 10, height: 20, left: 5, top: 6, right: 15, bottom: 26 });

  d._layoutProvider = { getClientRects: () => [] };
  const empty = el.getClientRects();
  assert.equal(empty.length, 0);
  assert.equal(empty.item(0), null);
  assert.equal(el.getBoundingClientRect().width, 0);

  d._layoutProvider = (node) => (node === el ? { x: 7, y: 8, width: 9, height: 10 } : null);
  const single = el.getClientRects();
  assert.equal(single.length, 1);
  assert.equal(single[0].x, 7);
  assert.equal(single[0].width, 9);

  d._layoutProvider = (node) => (node === el
    ? [{ x: 1, y: 1, width: 20, height: 10 }, { x: 3, y: 3, width: 5, height: 5 }]
    : null);
  const multiFn = el.getClientRects();
  assert.equal(multiFn.length, 2);
  assert.equal(multiFn[1].x, 3);
  assert.equal(multiFn[1].width, 5);
  assert.equal(el.getBoundingClientRect().width, 20);
});

test('provider rect-list-only layout feeds getBoundingClientRect and client/offset sizes', () => {
  const d = createVirtualDocument();
  const el = d.createElement('canvas');
  d.body.appendChild(el);
  d._layoutProvider = {
    getClientRects: (node) => (node === el ? [{ left: 4, top: 6, right: 104, bottom: 56 }] : []),
  };
  const list = el.getClientRects();
  assert.equal(list.length, 1);
  assert.equal(list[0].width, 100);
  const rect = el.getBoundingClientRect();
  assert.equal(rect.x, 4);
  assert.equal(rect.y, 6);
  assert.equal(rect.width, 100);
  assert.equal(rect.height, 50);
  assert.equal(el.clientWidth, 100);
  assert.equal(el.clientHeight, 50);
  assert.equal(el.offsetWidth, 100);
  assert.equal(el.offsetHeight, 50);
  assert.equal(el.offsetLeft, 4);
  assert.equal(el.offsetTop, 6);
});

test('client/offset/scroll geometry stays safe zeros without provider', () => {
  const d = createVirtualDocument();
  const el = d.createElement('canvas');
  d.body.appendChild(el);
  assert.equal(el.clientWidth, 0);
  assert.equal(el.clientHeight, 0);
  assert.equal(el.offsetWidth, 0);
  assert.equal(el.offsetHeight, 0);
  assert.equal(el.offsetLeft, 0);
  assert.equal(el.offsetTop, 0);
  assert.equal(el.scrollWidth, 0);
  assert.equal(el.scrollHeight, 0);
  assert.equal(el.getBoundingClientRect().width, 0);
  assert.equal(el.getClientRects().length, 1);
  assert.equal(el.getClientRects()[0].width, 0);
});

// ---------------- img reflection ----------------

test('img src reflection get/set/setAttribute/remove and parsed markup', () => {
  const d = createVirtualDocument();
  const img = d.createElement('img');
  assert.equal(img.src, '');
  img.src = 'sprites/hero.png';
  assert.equal(img.src, 'sprites/hero.png');
  assert.equal(img.getAttribute('src'), 'sprites/hero.png');
  img.setAttribute('src', 'other.png');
  assert.equal(img.src, 'other.png');
  img.src = null;
  assert.equal(img.src, '');
  assert.equal(img.getAttribute('src'), '');
  img.src = 'restored.png';
  img.removeAttribute('src');
  assert.equal(img.src, '');
  d.body.innerHTML = '<img id="parsed" src="parsed.png" width="48" height="24">';
  const parsed = d.getElementById('parsed');
  assert.equal(parsed.src, 'parsed.png');
  assert.equal(parsed.width, 48);
  assert.equal(parsed.height, 24);
});

test('img width/height reflection numeric defaults, attribute roundtrip and invalid values', () => {
  const d = createVirtualDocument();
  const img = d.createElement('img');
  assert.equal(img.width, 0);
  assert.equal(img.height, 0);
  img.width = 120;
  img.height = '64';
  assert.equal(img.getAttribute('width'), '120');
  assert.equal(img.getAttribute('height'), '64');
  assert.equal(img.width, 120);
  assert.equal(img.height, 64);
  img.setAttribute('width', '90');
  assert.equal(img.width, 90);
  img.setAttribute('width', 'abc');
  assert.equal(img.width, 0);
  img.width = -5;
  assert.equal(img.getAttribute('width'), '0');
  assert.equal(img.width, 0);
  img.width = 12.9;
  assert.equal(img.width, 12);
  img.removeAttribute('width');
  assert.equal(img.width, 0);
  assert.equal(img.alt, '');
  img.alt = 'portrait';
  assert.equal(img.getAttribute('alt'), 'portrait');
  assert.equal(img.alt, 'portrait');
});

test('img naturalWidth/naturalHeight/complete defaults and host overrides reset on src change', () => {
  const d = createVirtualDocument();
  const img = d.createElement('img');
  assert.equal(img.naturalWidth, 0);
  assert.equal(img.naturalHeight, 0);
  assert.equal(img.complete, true);
  img.naturalWidth = 256;
  img.naturalHeight = 128;
  assert.equal(img.naturalWidth, 256);
  assert.equal(img.naturalHeight, 128);
  img.src = 'hero.png';
  assert.equal(img.complete, false);
  img.complete = true;
  assert.equal(img.complete, true);
  img.setAttribute('src', 'next.png');
  assert.equal(img.complete, false);
  img.src = '';
  assert.equal(img.complete, true);
  img.removeAttribute('src');
  assert.equal(img.complete, true);
});

test('img onload/onerror property handlers fire through dispatchEvent with this=element and replace/remove', () => {
  const d = createVirtualDocument();
  const img = d.createElement('img');
  d.body.appendChild(img);
  const calls = [];
  const first = function firstLoad(e) { calls.push(['first', this === img, e.type, e.target === img]); };
  img.onload = first;
  assert.equal(img.onload, first);
  img.dispatchEvent(new VEvent('load'));
  assert.deepEqual(calls, [['first', true, 'load', true]]);
  const second = function secondLoad(e) { calls.push(['second', this === img, e.type]); };
  img.onload = second;
  assert.equal(img.onload, second);
  img.dispatchEvent(new VEvent('load'));
  assert.equal(calls.length, 2);
  assert.equal(calls[1][0], 'second');
  img.onerror = function onErr(e) { calls.push(['error', this === img, e.type]); };
  img.dispatchEvent(new VEvent('error'));
  assert.equal(calls[2][0], 'error');
  img.onload = null;
  assert.equal(img.onload, null);
  img.dispatchEvent(new VEvent('load'));
  assert.equal(calls.length, 3);
  img.onload = function ignored() { calls.push('ignored'); };
  img.onload = 'not-a-function';
  assert.equal(img.onload, null);
  img.dispatchEvent(new VEvent('load'));
  assert.equal(calls.length, 3);
});

// ---------------- generic on* handler properties ----------------

test('generic on* handler properties cover click/input/change/focus/keydown/pointer/touch events', () => {
  const d = createVirtualDocument();
  const btn = d.createElement('button');
  const input = d.createElement('input');
  d.body.appendChild(btn);
  d.body.appendChild(input);
  for (const prop of [
    'onclick', 'onload', 'onerror', 'oninput', 'onchange', 'onfocus', 'onblur',
    'onkeydown', 'onkeyup', 'onmousedown', 'onmouseup', 'onmousemove',
    'onpointerdown', 'onpointerup', 'ontouchstart', 'ontouchend',
  ]) {
    assert.equal(prop in btn, true, `missing ${prop}`);
  }
  const seen = [];
  btn.onclick = function (e) { seen.push(['click', this === btn, e.type]); };
  btn.onmousedown = function (e) { seen.push(['mousedown', this === btn]); };
  btn.onmouseup = function (e) { seen.push(['mouseup', this === btn]); };
  btn.onmousemove = function (e) { seen.push(['mousemove', this === btn]); };
  btn.onpointerdown = function (e) { seen.push(['pointerdown', this === btn]); };
  btn.ontouchstart = function (e) { seen.push(['touchstart', this === btn]); };
  input.oninput = function (e) { seen.push(['input', this === input]); };
  input.onchange = function (e) { seen.push(['change', this === input]); };
  input.onfocus = function (e) { seen.push(['focus', this === input]); };
  input.onblur = function (e) { seen.push(['blur', this === input]); };
  input.onkeydown = function (e) { seen.push(['keydown', this === input]); };
  btn.dispatchEvent(new VEvent('click', { bubbles: true, cancelable: true }));
  btn.dispatchEvent(new VEvent('mousedown'));
  btn.dispatchEvent(new VEvent('mouseup'));
  btn.dispatchEvent(new VEvent('mousemove'));
  btn.dispatchEvent(new VEvent('pointerdown'));
  btn.dispatchEvent(new VEvent('touchstart'));
  input.dispatchEvent(new VEvent('input'));
  input.dispatchEvent(new VEvent('change'));
  input.dispatchEvent(new VEvent('focus'));
  input.dispatchEvent(new VEvent('blur'));
  input.dispatchEvent(new VEvent('keydown'));
  assert.deepEqual(seen.map((row) => row[0]), [
    'click', 'mousedown', 'mouseup', 'mousemove', 'pointerdown', 'touchstart',
    'input', 'change', 'focus', 'blur', 'keydown',
  ]);
  assert.ok(seen.every((row) => row[1] === true));
  assert.equal(btn.onpointerdown !== null, true);
  btn.onpointerdown = null;
  assert.equal(btn.onpointerdown, null);
  assert.equal('onpointerdown' in btn, true);
});

test('property handler order interleaves with addEventListener capture/bubble and reset moves to end', () => {
  const d = createVirtualDocument();
  const root = d.createElement('div');
  const leaf = d.createElement('span');
  root.appendChild(leaf);
  d.body.appendChild(root);
  const order = [];
  root.addEventListener('click', () => order.push('add1'));
  root.onclick = function prop1() { order.push('prop1'); };
  root.addEventListener('click', () => order.push('add2'));
  root.onclick = function prop2() { order.push('prop2'); };
  root.addEventListener('click', () => order.push('cap'), true);
  leaf.addEventListener('click', () => order.push('leaf'));
  leaf.dispatchEvent(new VEvent('click', { bubbles: true }));
  assert.deepEqual(order, ['cap', 'leaf', 'add1', 'prop2', 'add2']);

  order.length = 0;
  root.onclick = null;
  leaf.dispatchEvent(new VEvent('click', { bubbles: true }));
  assert.deepEqual(order, ['cap', 'leaf', 'add1', 'add2']);

  order.length = 0;
  root.onclick = function prop3() { order.push('prop3'); };
  leaf.dispatchEvent(new VEvent('click', { bubbles: true }));
  assert.deepEqual(order, ['cap', 'leaf', 'add1', 'add2', 'prop3']);
});

test('property handlers on ancestors run in bubble phase only and return false cancels', () => {
  const d = createVirtualDocument();
  const parent = d.createElement('div');
  const child = d.createElement('button');
  parent.appendChild(child);
  d.body.appendChild(parent);
  const phases = [];
  parent.onclick = function (e) { phases.push(['parent', e.eventPhase, this === parent]); };
  child.onclick = function (e) {
    phases.push(['child', e.eventPhase, this === child]);
    return false;
  };
  const ev = new VEvent('click', { bubbles: true, cancelable: true });
  assert.equal(child.dispatchEvent(ev), false);
  assert.equal(ev.defaultPrevented, true);
  assert.deepEqual(phases, [['child', 2, true], ['parent', 3, true]]);

  const ev2 = new VEvent('click', { bubbles: true, cancelable: false });
  assert.equal(child.dispatchEvent(ev2), true);
  assert.equal(ev2.defaultPrevented, false);
  child.onclick = 'invalid';
  assert.equal(child.onclick, null);
  child.dispatchEvent(new VEvent('click', { bubbles: true, cancelable: true }));
  assert.equal(phases.length, 5);
  assert.deepEqual(phases[4], ['parent', 3, true]);
});

// ---------------- document flags / fonts / fullscreen ----------------

test('document visibility/fullscreen/focus safe defaults and synced setters', () => {
  const d = createVirtualDocument();
  assert.equal(d.hidden, false);
  assert.equal(d.visibilityState, 'visible');
  assert.equal(d.fullscreenElement, null);
  assert.equal(d.fullscreenEnabled, true);
  assert.equal(d.hasFocus(), true);
  d.hidden = true;
  assert.equal(d.hidden, true);
  assert.equal(d.visibilityState, 'hidden');
  d.visibilityState = 'visible';
  assert.equal(d.hidden, false);
  assert.equal(d.visibilityState, 'visible');
  d.fullscreenElement = d.documentElement;
  assert.equal(d.fullscreenElement, d.documentElement);
  const other = createVirtualDocument();
  assert.equal(other.hidden, false);
  assert.equal(other.visibilityState, 'visible');
  assert.equal(other.fullscreenElement, null);
});

test('document exitFullscreen/requestFullscreen resolve promises and exit clears fullscreenElement', async () => {
  const d = createVirtualDocument();
  d.fullscreenElement = d.documentElement;
  const exitPromise = d.exitFullscreen();
  assert.equal(typeof exitPromise.then, 'function');
  assert.equal(d.fullscreenElement, null);
  await exitPromise;
  const reqPromise = d.requestFullscreen();
  assert.equal(typeof reqPromise.then, 'function');
  await reqPromise;
  assert.equal(d.fullscreenElement, null);
});

test('document on* handler properties dispatch events with this=document', () => {
  const d = createVirtualDocument();
  const seen = [];
  d.onvisibilitychange = function (e) { seen.push(['vis', this === d, e.type]); };
  d.onfullscreenchange = function (e) { seen.push(['fs', this === d, e.type]); };
  d.dispatchEvent(new VEvent('visibilitychange'));
  d.dispatchEvent(new VEvent('fullscreenchange'));
  assert.deepEqual(seen, [['vis', true, 'visibilitychange'], ['fs', true, 'fullscreenchange']]);
  d.onvisibilitychange = null;
  d.dispatchEvent(new VEvent('visibilitychange'));
  assert.equal(seen.length, 2);
});

test('document.fonts is a per-document Set-like stub with add/has/delete/clear/forEach/size', () => {
  const d = createVirtualDocument();
  const d2 = createVirtualDocument();
  const fonts = d.fonts;
  assert.equal(fonts.size, 0);
  const faceA = { family: 'A' };
  const faceB = { family: 'B' };
  assert.equal(fonts.add(faceA), fonts);
  fonts.add(faceB);
  assert.equal(fonts.size, 2);
  assert.equal(fonts.has(faceA), true);
  const seen = [];
  fonts.forEach((value, key, set) => seen.push([value, key, set === fonts]));
  assert.deepEqual(seen, [[faceA, faceA, true], [faceB, faceB, true]]);
  assert.deepEqual([...fonts], [faceA, faceB]);
  assert.equal(fonts.delete(faceA), true);
  assert.equal(fonts.delete(faceA), false);
  assert.equal(fonts.has(faceA), false);
  assert.equal(fonts.size, 1);
  assert.throws(() => fonts.forEach(null), TypeError);
  fonts.clear();
  assert.equal(fonts.size, 0);
  assert.equal(d2.fonts.has(faceB), false);
  assert.equal(d2.fonts.size, 0);
  assert.equal(typeof fonts.ready.then, 'function');
  assert.equal(fonts.check(), true);
  assert.equal(fonts.status, 'loaded');
});

// ---------------- canvas reflection and backend hook ----------------

test('canvas width/height reflection defaults 300/150 with attribute roundtrip and parsing', () => {
  const d = createVirtualDocument();
  const canvas = d.createElement('canvas');
  assert.equal(canvas.width, 300);
  assert.equal(canvas.height, 150);
  assert.equal(canvas.hasAttribute('width'), false);
  canvas.width = 640;
  canvas.height = '360';
  assert.equal(canvas.getAttribute('width'), '640');
  assert.equal(canvas.getAttribute('height'), '360');
  assert.equal(canvas.width, 640);
  assert.equal(canvas.height, 360);
  canvas.setAttribute('width', '800');
  assert.equal(canvas.width, 800);
  canvas.setAttribute('width', 'junk');
  assert.equal(canvas.width, 300);
  canvas.setAttribute('height', 'NaN');
  assert.equal(canvas.height, 150);
  canvas.removeAttribute('width');
  assert.equal(canvas.width, 300);
  canvas.width = 0;
  assert.equal(canvas.width, 0);
  assert.equal(canvas.getAttribute('width'), '0');
  d.body.innerHTML = '<canvas id="parsed" width="100" height="60"></canvas>';
  const parsed = d.getElementById('parsed');
  assert.equal(parsed.width, 100);
  assert.equal(parsed.height, 60);
});

test('canvas getContext and toDataURL delegate to document._canvasBackend with reflected dimensions', () => {
  const d = createVirtualDocument();
  const calls = [];
  const gl = { kind: 'webgl2' };
  const ctx2d = { kind: '2d' };
  const backend = {
    getContext(canvasEl, kind, attrs) {
      calls.push({
        op: 'getContext',
        el: canvasEl,
        kind,
        attrs,
        width: canvasEl.width,
        height: canvasEl.height,
        attrWidth: canvasEl.getAttribute('width'),
        attrHeight: canvasEl.getAttribute('height'),
      });
      if (kind === 'webgl2') return gl;
      if (kind === '2d') return ctx2d;
      return null;
    },
    toDataURL(canvasEl, type, quality) {
      calls.push({ op: 'toDataURL', el: canvasEl, type, quality, width: canvasEl.width, height: canvasEl.height });
      return 'data:image/png;base64,QUJD';
    },
  };
  assert.equal(d.setCanvasBackend(backend), backend);
  assert.equal(d._canvasBackend, backend);
  const canvas = d.createElement('canvas');
  canvas.width = 320;
  canvas.height = 200;
  const attrs = { alpha: false };
  assert.equal(canvas.getContext('2d', attrs), ctx2d);
  assert.equal(canvas.getContext('webgl2'), gl);
  assert.equal(canvas.getContext('webgpu'), null);
  assert.equal(canvas.toDataURL('image/png', 0.85), 'data:image/png;base64,QUJD');
  assert.equal(calls.length, 4);
  assert.equal(calls[0].op, 'getContext');
  assert.equal(calls[0].el, canvas);
  assert.equal(calls[0].kind, '2d');
  assert.equal(calls[0].attrs, attrs);
  assert.equal(calls[0].width, 320);
  assert.equal(calls[0].height, 200);
  assert.equal(calls[0].attrWidth, '320');
  assert.equal(calls[0].attrHeight, '200');
  assert.equal(calls[1].kind, 'webgl2');
  assert.equal(calls[1].attrs, undefined);
  assert.equal(calls[2].kind, 'webgpu');
  assert.equal(calls[3].op, 'toDataURL');
  assert.equal(calls[3].el, canvas);
  assert.equal(calls[3].type, 'image/png');
  assert.equal(calls[3].quality, 0.85);
  assert.equal(calls[3].width, 320);
});

test('canvas falls back safely without backend or with partial backend; non-canvas has no such methods', () => {
  const d = createVirtualDocument();
  const canvas = d.createElement('canvas');
  assert.equal(d._canvasBackend, null);
  assert.equal(canvas.getContext('2d'), null);
  assert.equal(canvas.toDataURL(), 'data:,');
  assert.equal(canvas.toDataURL('image/jpeg', 0.5), 'data:,');
  d.setCanvasBackend({ getContext() { return undefined; }, toDataURL() { return undefined; } });
  assert.equal(canvas.getContext('2d'), null);
  assert.equal(canvas.toDataURL('image/png'), 'data:,');
  d.setCanvasBackend({ getContext() { return { partial: true }; } });
  assert.deepEqual(canvas.getContext('2d'), { partial: true });
  assert.equal(canvas.toDataURL('image/png'), 'data:,');
  const div = d.createElement('div');
  assert.equal(typeof div.getContext, 'undefined');
  assert.equal(typeof div.toDataURL, 'undefined');
});

test('document options.canvasBackend wires hook and setCanvasBackend clears invalid values', () => {
  const backend = {
    getContext() { return { ok: true }; },
    toDataURL() { return 'data:image/png;base64,WFla'; },
  };
  const d = createVirtualDocument(null, { canvasBackend: backend });
  const d2 = createDocument(null, { canvasBackend: backend });
  const d3 = createVirtualDocument();
  assert.equal(d._canvasBackend, backend);
  assert.equal(d2._canvasBackend, backend);
  assert.equal(d3._canvasBackend, null);
  const canvas = d.createElement('canvas');
  assert.deepEqual(canvas.getContext('2d'), { ok: true });
  assert.equal(canvas.toDataURL(), 'data:image/png;base64,WFla');
  assert.equal(d.setCanvasBackend(null), null);
  assert.equal(d._canvasBackend, null);
  assert.equal(canvas.getContext('2d'), null);
  assert.equal(d.setCanvasBackend('bogus'), null);
  assert.equal(d.setCanvasBackend(42), null);
  assert.equal(d.setCanvasBackend(backend), backend);
  assert.deepEqual(canvas.getContext('2d'), { ok: true });
});

test('P1 getClientRects is empty when function provider returns null for a hidden node', () => {
  const d = createVirtualDocument();
  const vis = d.createElement('div');
  const hid = d.createElement('div');
  d.body.appendChild(vis);
  d.body.appendChild(hid);
  d._layoutProvider = (node) => (node === vis ? { x: 0, y: 0, width: 120, height: 40 } : null);
  assert.equal(vis.getClientRects().length, 1);
  assert.equal(vis.getClientRects()[0].width, 120);
  const hiddenRects = hid.getClientRects();
  assert.equal(hiddenRects.length, 0);
  assert.equal(hiddenRects.item(0), null);
  assert.deepEqual(hid.getBoundingClientRect(), { x: 0, y: 0, width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 });
  const focusables = [vis, hid].filter((el) => el.getClientRects().length > 0);
  assert.deepEqual(focusables, [vis]);
});

test('P1 getClientRects is empty when rect-list provider returns null or undefined', () => {
  const d = createVirtualDocument();
  const el = d.createElement('div');
  d.body.appendChild(el);
  for (const ret of [null, undefined]) {
    d._layoutProvider = { getClientRects: () => ret };
    assert.equal(el.getClientRects().length, 0);
    assert.equal(el.getClientRects().item(0), null);
    assert.equal(el.getBoundingClientRect().width, 0);
    assert.equal(el.clientWidth, 0);
  }
  d._layoutProvider = { getRect: () => null };
  assert.equal(el.getClientRects().length, 0);
  d._layoutProvider = { getClientRects: () => [] };
  assert.equal(el.getClientRects().length, 0);
});

test('P2-1 normalizeLayoutRect accepts air-layout native w/h boxes via rect-list provider', () => {
  const d = createVirtualDocument();
  const el = d.createElement('canvas');
  d.body.appendChild(el);
  d._layoutProvider = {
    getClientRects: (node) => (node === el ? [{ x: 10, y: 20, w: 120, h: 40, contentW: 100, contentH: 30 }] : []),
  };
  const list = el.getClientRects();
  assert.equal(list.length, 1);
  assert.deepEqual(list[0], { x: 10, y: 20, width: 120, height: 40, left: 10, top: 20, right: 130, bottom: 60 });
  assert.equal(el.getBoundingClientRect().width, 120);
  assert.equal(el.clientWidth, 120);
  assert.equal(el.clientHeight, 40);
  assert.equal(el.offsetWidth, 120);
  assert.equal(el.offsetHeight, 40);
});

test('P2-1 normalizeLayoutRect accepts native w/h via array-returning function provider and width wins', () => {
  const d = createVirtualDocument();
  const el = d.createElement('canvas');
  d.body.appendChild(el);
  d._layoutProvider = (node) => (node === el ? [{ x: 1, y: 2, w: 120, h: 40 }] : null);
  assert.equal(el.getClientRects().length, 1);
  assert.equal(el.getClientRects()[0].width, 120);
  assert.equal(el.getBoundingClientRect().height, 40);
  assert.equal(el.clientWidth, 120);
  d._layoutProvider = (node) => (node === el ? [{ x: 0, y: 0, width: 55, w: 120, height: 22, h: 40 }] : null);
  assert.equal(el.getClientRects()[0].width, 55);
  assert.equal(el.getClientRects()[0].height, 22);
  d._layoutProvider = (node) => (node === el ? { x: 3, y: 4, w: 90, h: 30 } : null);
  assert.equal(el.getBoundingClientRect().width, 90);
  assert.equal(el.getClientRects()[0].height, 30);
});

test('P2-2 clearing and re-setting onclick inside a listener is not lost', () => {
  const d = createVirtualDocument();
  const el = d.createElement('button');
  d.body.appendChild(el);
  const calls = [];
  const fn1 = function fn1() { calls.push('fn1'); };
  const fn2 = function fn2() { calls.push('fn2'); };
  el.onclick = fn1;
  let swapped = false;
  el.addEventListener('click', () => {
    if (swapped) return;
    swapped = true;
    el.onclick = null;
    el.onclick = fn2;
  });
  el.click();
  assert.deepEqual(calls, ['fn1']);
  assert.equal(el.onclick, fn2);
  calls.length = 0;
  el.click();
  assert.deepEqual(calls, ['fn2']);
  assert.equal(el.onclick, fn2);
});

test('P2-2 addEventListener and removeEventListener during dispatch are preserved', () => {
  const d = createVirtualDocument();
  const el = d.createElement('button');
  d.body.appendChild(el);
  const calls = [];
  const added = () => calls.push('added');
  const victim = () => calls.push('victim');
  el.addEventListener('click', () => {
    el.removeEventListener('click', victim);
    el.addEventListener('click', added);
  });
  el.addEventListener('click', victim);
  el.click();
  assert.deepEqual(calls, []);
  el.click();
  assert.deepEqual(calls, ['added']);
  el.click();
  assert.deepEqual(calls, ['added', 'added']);
});

test('cloned img and canvas keep reflection surfaces and canvas backend hookup', () => {
  const d = createVirtualDocument();
  d.setCanvasBackend({ getContext(el, kind) { return { el, kind }; } });
  d.body.innerHTML = '<img id="pic" src="p.png" width="32" height="16"><canvas id="cv" width="120" height="80"></canvas>';
  const img = d.getElementById('pic');
  const imgClone = img.cloneNode(true);
  assert.equal(imgClone.tagName, 'IMG');
  assert.equal(imgClone.src, 'p.png');
  assert.equal(imgClone.width, 32);
  assert.equal(imgClone.height, 16);
  const cv = d.getElementById('cv');
  const cvClone = cv.cloneNode(true);
  assert.equal(cvClone.tagName, 'CANVAS');
  assert.equal(cvClone.width, 120);
  assert.equal(cvClone.height, 80);
  assert.deepEqual(cvClone.getContext('2d'), { el: cvClone, kind: '2d' });
});

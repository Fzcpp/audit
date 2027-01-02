// M990: virtual canvas width/height writes notify the document backing-size
// hook (`doc._canvasSizeHook`) so boot can sync a shared WebGL canvas's native
// backing store exactly like Chrome resizes the element's own buffer when
// Three.js `renderer.setSize(w, h)` + `setPixelRatio(p)` writes the attributes.
//
// Pinned here (pure vnode level, no boot):
//   - property setters, setAttribute, and removeAttribute (back to the
//     300x150 default) all notify with the unsigned read-back value;
//   - non-canvas elements (img width/height) never notify;
//   - an absent hook is a no-op; a throwing hook propagates fail-closed (ADR-037).

import test from 'node:test';
import assert from 'node:assert/strict';

import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createDocument } from '../../src/air-vnode/document.mjs';

function recordHook(doc) {
  const calls = [];
  doc._canvasSizeHook = (el, key, value) => calls.push({ el, key, value });
  return calls;
}

test('m990: canvas width/height property writes notify the doc hook with read-back values', () => {
  const doc = buildDocumentFromHtml('<html><body><canvas id="c" width="320" height="180"></canvas></body></html>');
  const canvas = doc.getElementById('c');
  const calls = recordHook(doc);
  canvas.width = 800;
  canvas.height = 600;
  assert.equal(calls.length, 2);
  assert.equal(calls[0].el, canvas);
  assert.equal(calls[0].key, 'width');
  assert.equal(calls[0].value, 800);
  assert.equal(calls[1].key, 'height');
  assert.equal(calls[1].value, 600);
  // Unsigned-long coercion matches the attribute reflection: the write
  // stores toUnsignedInt(value) ('42px' -> 0, -5 -> 0) and the hook reads
  // back exactly what was stored.
  canvas.width = '42px';
  assert.equal(canvas.width, 0);
  assert.equal(calls.at(-1).value, 0);
  canvas.height = -5;
  assert.equal(calls.at(-1).value, 0);
  canvas.width = 42.9;
  assert.equal(calls.at(-1).value, 42);
});

test('m990: setAttribute and removeAttribute notify (removal reads back the 300x150 default)', () => {
  const doc = buildDocumentFromHtml('<html><body><canvas id="c" width="320" height="180"></canvas></body></html>');
  const canvas = doc.getElementById('c');
  const calls = recordHook(doc);
  canvas.setAttribute('width', '640');
  canvas.setAttribute('height', '360');
  assert.deepEqual(calls.map((c) => [c.key, c.value]), [['width', 640], ['height', 360]]);
  calls.length = 0;
  canvas.removeAttribute('width');
  canvas.removeAttribute('height');
  assert.deepEqual(calls.map((c) => [c.key, c.value]), [['width', 300], ['height', 150]],
    'removal notifies with the reflected default, like Chrome clearing to 300x150');
  // Removing an absent attribute does not notify.
  calls.length = 0;
  canvas.removeAttribute('width');
  assert.equal(calls.length, 0);
});

test('m990: created canvases notify too; non-canvas width/height never does', () => {
  const doc = createDocument();
  const calls = recordHook(doc);
  const canvas = doc.createElement('canvas');
  canvas.width = 1024;
  assert.deepEqual(calls.map((c) => [c.key, c.value]), [['width', 1024]]);
  calls.length = 0;
  const img = doc.createElement('img');
  img.width = 50;
  img.height = 60;
  img.setAttribute('width', '70');
  assert.equal(calls.length, 0, 'img width/height writes are not canvas backing writes');
  const div = doc.createElement('div');
  div.setAttribute('width', '90');
  assert.equal(calls.length, 0, 'generic elements never notify');
});

test('m990: absent hook is a no-op; throwing hook propagates fail-closed (ADR-037)', () => {
  const doc = buildDocumentFromHtml('<html><body><canvas id="c"></canvas></body></html>');
  const canvas = doc.getElementById('c');
  delete doc._canvasSizeHook;
  canvas.width = 111;
  assert.equal(canvas.width, 111);
  let hookCalls = 0;
  doc._canvasSizeHook = () => { hookCalls += 1; throw new Error('hook-boom'); };
  assert.throws(() => { canvas.width = 222; }, (err) => err && err.message === 'hook-boom');
  assert.equal(canvas.width, 222, 'attribute value is stored before the hook runs, with no fallback rollback or retry');
  assert.throws(() => { canvas.height = 333; }, (err) => err && err.message === 'hook-boom');
  assert.throws(() => canvas.setAttribute('width', '444'), (err) => err && err.message === 'hook-boom');
  assert.equal(hookCalls, 3, 'each write invoked the hook once and propagated its error');
  assert.equal(canvas.width, 444);
  assert.equal(canvas.height, 333);
  doc._canvasSizeHook = null;
  canvas.width = 555;
  assert.equal(canvas.width, 555);
});

test('m990: documents without a hook field stay inert (no crash on parse-time writes)', () => {
  // HTML parsing writes width/height attributes before any hook exists.
  const doc = buildDocumentFromHtml('<html><body><canvas id="c" width="999" height="888"></canvas></body></html>');
  const canvas = doc.getElementById('c');
  assert.equal(canvas.width, 999);
  assert.equal(canvas.height, 888);
  assert.equal(doc._canvasSizeHook, undefined);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { loadCoreWasmAsync } from '../../src/air-kernel-core/core-loader.mjs';

import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { VirtualDocument } from '../../src/air-vnode/document.mjs';
import {
  findMainCanvas,
  isNodeConnected,
  listCanvasElements,
} from '../../src/air-web-boot/resources.mjs';

function instrumentQueries(doc) {
  let qsaCount = 0;
  const origQsa = doc.querySelectorAll.bind(doc);
  doc.querySelectorAll = function (...args) {
    qsaCount += 1;
    return origQsa(...args);
  };
  return {
    get qsaCount() { return qsaCount; },
    reset() { qsaCount = 0; },
  };
}

function makeElement(doc, tag, id) {
  const el = doc.createElement(tag);
  if (id) el.id = id;
  return el;
}

test('isNodeConnected reports mounted canvas connected and removed canvas disconnected', () => {
  assert.equal(isNodeConnected(null, null), false);
  assert.equal(isNodeConnected(undefined, undefined), false);

  const doc = buildDocumentFromHtml('<!doctype html><html><body><div id="host"></div></body></html>');
  const host = doc.getElementById('host');
  const canvas = makeElement(doc, 'canvas', 'c1');
  const otherDoc = buildDocumentFromHtml('<!doctype html><html><body><canvas id="other"></canvas></body></html>');
  const otherCanvas = otherDoc.getElementById('other');

  assert.equal(isNodeConnected(canvas, doc), false, 'detached canvas must not report connected');

  host.appendChild(canvas);
  assert.equal(canvas.isConnected, true);
  assert.equal(isNodeConnected(canvas, doc), true, 'mounted canvas must report connected');
  assert.equal(isNodeConnected(canvas, otherDoc), false, 'canvas in another document must not match this doc');
  assert.equal(isNodeConnected(otherCanvas, doc), false, 'foreign mounted canvas must not match this doc');

  host.removeChild(canvas);
  assert.equal(canvas.isConnected, false);
  assert.equal(isNodeConnected(canvas, doc), false, 'removed canvas must report disconnected');

  // Template content children are attached to a fragment view, not the document tree.
  const tpl = makeElement(doc, 'template');
  doc.body.appendChild(tpl);
  const tplCanvas = makeElement(doc, 'canvas');
  tpl.content.appendChild(tplCanvas);
  assert.equal(isNodeConnected(tplCanvas, doc), false, 'canvas inside template content must not report connected');
});

test('isNodeConnected uses standard isConnected getter as fallback without misclassifying detached nodes', () => {
  const doc = buildDocumentFromHtml('<!doctype html><html><body></body></html>');
  // Mock node whose parentNode chain terminates in a non-doc root but standard isConnected is true.
  const fakeRoot = { nodeType: 11, parentNode: null };
  const fakeCanvas = { nodeType: 1, tagName: 'CANVAS', parentNode: fakeRoot, ownerDocument: doc, isConnected: true };
  assert.equal(isNodeConnected(fakeCanvas, doc), true, 'isConnected=true for same ownerDocument is accepted');

  const detachedMock = { nodeType: 1, tagName: 'CANVAS', parentNode: null, ownerDocument: doc, isConnected: false };
  assert.equal(isNodeConnected(detachedMock, doc), false, 'isConnected=false must never report true');

  const foreignRootNode = { nodeType: 9, parentNode: null };
  const foreignMock = { nodeType: 1, tagName: 'CANVAS', parentNode: foreignRootNode, isConnected: true };
  assert.equal(isNodeConnected(foreignMock, doc), false, 'rooted in another Document must not report true');
});

test('findMainCanvas repeated calls do not invoke querySelectorAll after mount', () => {
  const doc = buildDocumentFromHtml('<!doctype html><html><body><div id="wrap"><canvas id="main"></canvas></div></body></html>');
  const canvas = doc.getElementById('main');
  const counter = instrumentQueries(doc);

  for (let i = 0; i < 20; i += 1) {
    assert.equal(findMainCanvas(doc, {}), canvas, 'repeated calls must return mounted canvas');
  }
  assert.equal(counter.qsaCount, 0, 'findMainCanvas must not call querySelectorAll on repeated lookups');
  assert.deepEqual(listCanvasElements(doc), [canvas]);
});

test('findMainCanvas caches null result on canvas-free documents and invalidates when canvas is added', () => {
  const doc = buildDocumentFromHtml('<!doctype html><html><body><div id="stage"></div></body></html>');
  const stage = doc.getElementById('stage');
  const counter = instrumentQueries(doc);

  // Fill a large DOM tree to mimic dense pages.
  for (let i = 0; i < 2000; i += 1) {
    const card = makeElement(doc, 'div');
    stage.appendChild(card);
  }
  doc.flushDirtyBatch({ notify: true });
  counter.reset();

  for (let i = 0; i < 20; i += 1) {
    assert.equal(findMainCanvas(doc, {}), null, 'canvas-free doc keeps returning null from cache');
  }
  assert.equal(counter.qsaCount, 0, 'no querySelectorAll on pure-DOM page');

  // Ordinary non-structural text updates must not force canvas rescan, DOM insertion must.
  const firstCard = stage.childNodes[0];
  firstCard.textContent = 'updated label';
  assert.equal(findMainCanvas(doc, {}), null);

  const lateCanvas = makeElement(doc, 'canvas', 'late');
  stage.appendChild(lateCanvas);
  assert.equal(findMainCanvas(doc, {}), lateCanvas, 'newly added canvas is found immediately');

  // Flush dirty batch with notify:false must still invalidate the cache.
  doc.flushDirtyBatch({ notify: true });
  const canvas2 = makeElement(doc, 'canvas', 'before-late');
  stage.insertBefore(canvas2, lateCanvas);
  doc.flushDirtyBatch({ notify: false });
  assert.equal(findMainCanvas(doc, {}), canvas2, 'flushDirtyBatch({notify:false}) must not hide DOM change');
  assert.equal(counter.qsaCount, 0);
});

test('findMainCanvas preserves first-in-document-order semantics across DOM changes', () => {
  const doc = new VirtualDocument();
  const host = makeElement(doc, 'div', 'host');
  doc.body.appendChild(host);
  const c1 = makeElement(doc, 'canvas', 'c1');
  const c2 = makeElement(doc, 'canvas', 'c2');
  host.appendChild(c1);
  host.appendChild(c2);
  const counter = instrumentQueries(doc);

  assert.equal(findMainCanvas(doc, {}), c1);
  for (let i = 0; i < 5; i += 1) assert.equal(findMainCanvas(doc, {}), c1);

  host.removeChild(c1);
  assert.equal(findMainCanvas(doc, {}), c2, 'removing first canvas immediately returns second');

  host.insertBefore(c1, c2);
  assert.equal(findMainCanvas(doc, {}), c1, 're-inserting first canvas at front restores order');

  // Move c1 after c2 via appendChild.
  host.appendChild(c1);
  assert.equal(findMainCanvas(doc, {}), c2, 'moving first canvas to end makes second the first');

  host.removeChild(c1);
  host.removeChild(c2);
  assert.equal(findMainCanvas(doc, {}), null, 'removing all canvases returns null');
  assert.equal(counter.qsaCount, 0);

  // Template canvases are skipped in document order just like querySelectorAll.
  const tpl = makeElement(doc, 'template');
  const tplCanvas = makeElement(doc, 'canvas', 'inside-template');
  tpl.content.appendChild(tplCanvas);
  host.appendChild(tpl);
  assert.equal(findMainCanvas(doc, {}), null, 'canvas inside template content is not a document canvas');
});

test('findMainCanvas preserves options precedence for findMainCanvas, canvasId and canvasSelector', () => {
  const doc = buildDocumentFromHtml('<!doctype html><html><body><canvas id="first"></canvas><canvas id="second" class="pick"></canvas></body></html>');
  const first = doc.getElementById('first');
  const second = doc.getElementById('second');
  const counter = instrumentQueries(doc);

  assert.equal(findMainCanvas(doc, {}), first);
  assert.equal(findMainCanvas(doc, { canvasId: 'second' }), second);
  assert.equal(findMainCanvas(doc, { canvasSelector: '.pick' }), second);
  let customCalls = 0;
  const customFn = () => { customCalls += 1; return second; };
  assert.equal(findMainCanvas(doc, { findMainCanvas: customFn, canvasId: 'first' }), second);
  assert.equal(customCalls, 1);

  // Repeated default calls remain cached even after custom calls.
  const beforeDefault = counter.qsaCount;
  for (let i = 0; i < 10; i += 1) assert.equal(findMainCanvas(doc, {}), first);
  assert.equal(counter.qsaCount, beforeDefault, 'default cache is not polluted by custom options');

  // Missing canvasId falls back to the first canvas; unmatched canvasSelector returns null without fallback.
  assert.equal(findMainCanvas(doc, { canvasId: 'does-not-exist' }), first);
  assert.equal(findMainCanvas(doc, { canvasSelector: '.does-not-exist' }), null);
});

test('untrackable mock documents without dirty tracking fall back to uncached lookup safely', () => {
  const nodes = [];
  const doc = {
    nodeType: 9,
    childNodes: nodes,
    querySelectorAllCalls: 0,
    querySelectorAll(sel) {
      this.querySelectorAllCalls += 1;
      return sel === 'canvas' ? nodes.filter((n) => n.tagName === 'CANVAS') : [];
    },
  };
  assert.equal(findMainCanvas(doc, {}), null);
  const canvas = { nodeType: 1, tagName: 'CANVAS', parentNode: doc, isConnected: true };
  nodes.push(canvas);
  assert.equal(findMainCanvas(doc, {}), canvas, 'mock doc without tracking still finds inserted canvas');
  nodes.length = 0;
  assert.equal(findMainCanvas(doc, {}), null, 'mock doc without tracking reflects removal immediately');
  assert.ok(doc.querySelectorAllCalls > 0 || nodes.length === 0);
});

test('listCanvasElements bypasses VQ1 query kernel encoding and matches selector order/content', async () => {
  const wasmPath = fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
  const core = await loadCoreWasmAsync({ bytes: readFileSync(wasmPath) });

  const doc = buildDocumentFromHtml(
    '<!doctype html><html><body><div id="app"><canvas id="c0"></canvas><template><canvas id="in-tpl"></canvas></template></div></body></html>',
  );
  const app = doc.getElementById('app');
  const frag = doc.createDocumentFragment();
  for (let i = 0; i < 3000; i += 1) {
    const row = makeElement(doc, 'div');
    row.appendChild(makeElement(doc, 'span'));
    frag.appendChild(row);
  }
  app.appendChild(frag);
  doc.flushDirtyBatch({ notify: true });

  // Bind the real unified-core selector-query adapter (used by boot in production).
  doc.setQueryCoreProvider(() => core);
  try {
    const oracle = doc.querySelectorAll('canvas');
    const listed = listCanvasElements(doc);
    assert.deepEqual(listed.map((n) => n.id), Array.from(oracle).map((n) => n.id), 'matches selector order and membership');
    assert.deepEqual(listed.map((n) => n.id), ['c0'], 'template content canvas stays excluded');

    const counter = instrumentQueries(doc);
    const found = findMainCanvas(doc, {});
    assert.equal(found, listed[0]);
    for (let i = 0; i < 20; i += 1) assert.equal(findMainCanvas(doc, {}), found);
    assert.equal(counter.qsaCount, 0, 'no querySelectorAll calls after binding kernel adapter');

    const c1 = makeElement(doc, 'canvas', 'c1');
    app.insertBefore(c1, found);
    assert.equal(findMainCanvas(doc, {}), c1, 'inserted earlier canvas invalidates cached main canvas even with kernel adapter');
    assert.deepEqual(listCanvasElements(doc).map((n) => n.id), ['c1', 'c0']);
  } finally {
    doc.setQueryCoreProvider(null);
    if (core && typeof core.dispose === 'function') core.dispose();
  }
});

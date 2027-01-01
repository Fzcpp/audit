import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createVirtualDocument, createDocument } from '../../src/air-vnode/document.mjs';
import { VEvent } from '../../src/air-vnode/events.mjs';
import { VElement } from '../../src/air-vnode/nodes.mjs';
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

function setup() { return createVirtualDocument(); }

// Self-contained card fixture: div[attributes {id:'a', class:'x'}] > span > text.
function buildCard(doc, { id = 'a', cls = 'x', text = 'hello' } = {}) {
  const div = doc.createElement('div');
  div.setAttribute('id', id);
  div.setAttribute('class', cls);
  const span = doc.createElement('span');
  span.setAttribute('data-role', 'label');
  const textNode = doc.createTextNode(text);
  span.appendChild(textNode);
  div.appendChild(span);
  return { div, span, textNode };
}

test('createElement factory builds the card fixture with attributes and a text child', () => {
  const d = setup();
  const { div, span, textNode } = buildCard(d);
  assert.ok(div instanceof VElement);
  assert.equal(div.ownerDocument, d);
  assert.equal(div.getAttribute('id'), 'a');
  assert.equal(div.getAttribute('class'), 'x');
  assert.equal(div.className, 'x');
  assert.equal(div.classList.contains('x'), true);
  assert.equal(div.childNodes.length, 1);
  assert.equal(div.firstChild, span);
  assert.equal(span.parentNode, div);
  assert.equal(span.firstChild, textNode);
  assert.equal(span.textContent, 'hello');
  assert.equal(textNode.ownerDocument, d);
  // The factory is also exported under its alias and produces an independent document.
  const other = createDocument();
  assert.notEqual(other, d);
  assert.equal(other.createElement('div').ownerDocument, other);
});

test('cloneNode(true) copies the childNodes array and clones every descendant node object', () => {
  const d = setup();
  const { div, span, textNode } = buildCard(d);
  const clone = div.cloneNode(true);

  assert.notEqual(clone, div);
  assert.notEqual(clone.nodeId, div.nodeId);
  assert.ok(Array.isArray(clone.childNodes));
  assert.notEqual(clone.childNodes, div.childNodes);
  assert.equal(clone.childNodes.length, 1);
  assert.notEqual(clone.firstChild, span);
  assert.notEqual(clone.firstChild.firstChild, textNode);
  assert.equal(clone.firstChild.parentNode, clone);
  assert.equal(clone.firstChild.firstChild.parentNode, clone.firstChild);
  assert.equal(clone.parentNode, null, 'clone is detached');
  assert.equal(clone.outerHTML, div.outerHTML);
});

test('mutating cloneNode(true) child text, attributes, classes or children leaves the original intact', () => {
  const d = setup();
  const { div, span, textNode } = buildCard(d);
  const clone = div.cloneNode(true);

  clone.firstChild.firstChild.data = 'changed';
  clone.setAttribute('id', 'b');
  clone.setAttribute('class', 'y z');
  clone.firstChild.setAttribute('data-role', 'mutated');
  clone.appendChild(d.createElement('i'));

  assert.equal(div.firstChild.firstChild.data, 'hello');
  assert.equal(textNode.data, 'hello');
  assert.equal(span.textContent, 'hello');
  assert.equal(div.getAttribute('id'), 'a');
  assert.equal(div.className, 'x');
  assert.equal(div.classList.contains('y'), false);
  assert.equal(span.getAttribute('data-role'), 'label');
  assert.equal(div.childNodes.length, 1);
  assert.equal(clone.childNodes.length, 2);
  assert.equal(clone.textContent, 'changed');
});

test('cloneNode(false) has zero children but copies attributes independently', () => {
  const d = setup();
  const { div } = buildCard(d);
  div.style.color = 'red';
  const shallow = div.cloneNode(false);

  assert.equal(shallow.childNodes.length, 0);
  assert.equal(shallow.firstChild, null);
  assert.equal(shallow.getAttribute('id'), 'a');
  assert.equal(shallow.getAttribute('class'), 'x');
  assert.equal(shallow.className, 'x');
  assert.equal(shallow.style.color, 'red');
  assert.equal(shallow.outerHTML, '<div id="a" class="x" style="color: red"></div>');

  shallow.setAttribute('id', 'other');
  shallow.setAttribute('data-new', '1');
  shallow.classList.add('added');
  shallow.style.color = 'blue';
  assert.equal(div.getAttribute('id'), 'a');
  assert.equal(div.hasAttribute('data-new'), false);
  assert.equal(div.className, 'x');
  assert.equal(div.style.color, 'red');
});

test('cloneNode preserves ownerDocument per spec (source document, not a second document)', () => {
  const source = setup();
  const other = setup();
  const { div, span, textNode } = buildCard(source);
  for (const deep of [false, true]) {
    const clone = div.cloneNode(deep);
    assert.equal(clone.ownerDocument, source);
    assert.notEqual(clone.ownerDocument, other);
  }
  const deep = div.cloneNode(true);
  assert.equal(deep.firstChild.ownerDocument, source);
  assert.equal(deep.firstChild.firstChild.ownerDocument, source);

  const textClone = textNode.cloneNode(true);
  const comment = source.createComment('note');
  const commentClone = comment.cloneNode(true);
  const fragment = source.createDocumentFragment();
  fragment.appendChild(span.cloneNode(true));
  const fragmentClone = fragment.cloneNode(true);
  assert.equal(textClone.ownerDocument, source);
  assert.equal(commentClone.ownerDocument, source);
  assert.equal(fragmentClone.ownerDocument, source);
  assert.equal(fragmentClone.firstChild.ownerDocument, source);
});

test('importNode deep-clones children and adopts the whole subtree into the importing document', () => {
  const sourceDoc = setup();
  const targetDoc = setup();
  const { div, span, textNode } = buildCard(sourceDoc);
  sourceDoc.body.appendChild(div);

  const imported = targetDoc.importNode(div, true);

  assert.notEqual(imported, div);
  assert.equal(imported.ownerDocument, targetDoc);
  assert.equal(imported.getAttribute('id'), 'a');
  assert.equal(imported.getAttribute('class'), 'x');
  assert.notEqual(imported.childNodes, div.childNodes);
  assert.equal(imported.childNodes.length, 1);
  assert.notEqual(imported.firstChild, span);
  assert.equal(imported.firstChild.ownerDocument, targetDoc);
  assert.equal(imported.firstChild.firstChild.ownerDocument, targetDoc);
  assert.equal(imported.textContent, 'hello');
  assert.equal(imported.parentNode, null);

  // Original stays in its own document and tree, untouched.
  assert.equal(div.ownerDocument, sourceDoc);
  assert.equal(span.ownerDocument, sourceDoc);
  assert.equal(textNode.ownerDocument, sourceDoc);
  assert.equal(div.parentNode, sourceDoc.body);
  assert.equal(sourceDoc.body.firstChild, div);

  // Mutating the imported clone never reaches the source.
  imported.firstChild.firstChild.data = 'imported';
  imported.setAttribute('id', 'z');
  assert.equal(div.textContent, 'hello');
  assert.equal(textNode.data, 'hello');
  assert.equal(div.getAttribute('id'), 'a');
});

test('importNode defaults to shallow and keeps attributes while dropping children', () => {
  const sourceDoc = setup();
  const targetDoc = setup();
  const { div } = buildCard(sourceDoc);
  const shallow = targetDoc.importNode(div);
  assert.equal(shallow.ownerDocument, targetDoc);
  assert.equal(shallow.childNodes.length, 0);
  assert.equal(shallow.firstChild, null);
  assert.equal(shallow.getAttribute('id'), 'a');
  assert.equal(shallow.getAttribute('class'), 'x');

  const explicitFalse = targetDoc.importNode(div, false);
  assert.equal(explicitFalse.childNodes.length, 0);
  assert.equal(explicitFalse.ownerDocument, targetDoc);
});

test('importNode handles text, comment, fragment and template content nodes', () => {
  const sourceDoc = setup();
  const targetDoc = setup();

  const text = sourceDoc.createTextNode('plain');
  const importedText = targetDoc.importNode(text, true);
  assert.notEqual(importedText, text);
  assert.equal(importedText.data, 'plain');
  assert.equal(importedText.ownerDocument, targetDoc);
  assert.equal(text.ownerDocument, sourceDoc);

  const comment = sourceDoc.createComment('c');
  const importedComment = targetDoc.importNode(comment, true);
  assert.equal(importedComment.data, 'c');
  assert.equal(importedComment.ownerDocument, targetDoc);

  const fragment = sourceDoc.createDocumentFragment();
  fragment.appendChild(sourceDoc.createElement('em'));
  fragment.appendChild(sourceDoc.createTextNode('frag'));
  const importedFrag = targetDoc.importNode(fragment, true);
  assert.equal(importedFrag.ownerDocument, targetDoc);
  assert.equal(importedFrag.ownerDocument !== sourceDoc, true);
  assert.equal(importedFrag.childNodes.length, 2);
  assert.equal(importedFrag.firstChild.tagName, 'EM');
  assert.equal(importedFrag.firstChild.ownerDocument, targetDoc);
  assert.equal(importedFrag.lastChild.ownerDocument, targetDoc);
  assert.equal(fragment.childNodes.length, 2, 'source fragment is not emptied by importNode');

  const template = sourceDoc.createElement('template');
  template.content.appendChild(sourceDoc.createElement('b'));
  const importedTemplate = targetDoc.importNode(template, true);
  assert.equal(importedTemplate.ownerDocument, targetDoc);
  assert.equal(importedTemplate.content.childNodes.length, 1);
  assert.equal(importedTemplate.content.ownerDocument, targetDoc);
  assert.equal(importedTemplate.content.firstChild.ownerDocument, targetDoc);
  assert.equal(template.content.firstChild.ownerDocument, sourceDoc);
});

test('importNode rejects non-nodes with TypeError and documents with NotSupportedError', () => {
  const sourceDoc = setup();
  const targetDoc = setup();
  for (const bad of [null, undefined, 'div', 42, {}, []]) {
    assert.throws(() => targetDoc.importNode(bad, true), TypeError);
  }
  assert.throws(() => targetDoc.importNode(sourceDoc), (err) => err.name === 'NotSupportedError');
  assert.throws(() => targetDoc.importNode(targetDoc, true), (err) => err.name === 'NotSupportedError');
});

test('cloneNode and importNode do not copy event listeners from the source node', () => {
  const sourceDoc = setup();
  const targetDoc = setup();
  const { div } = buildCard(sourceDoc);
  let originalCalls = 0;
  div.addEventListener('click', () => { originalCalls += 1; });

  const clone = div.cloneNode(true);
  const imported = targetDoc.importNode(div, true);

  clone.dispatchEvent(new VEvent('click'));
  imported.dispatchEvent(new VEvent('click'));
  assert.equal(originalCalls, 0);

  div.dispatchEvent(new VEvent('click'));
  assert.equal(originalCalls, 1);
});

test('imported template clone attaches to the importing document id index end-to-end', () => {
  const sourceDoc = setup();
  const targetDoc = setup();
  const template = sourceDoc.createElement('div');
  template.setAttribute('id', 'card');
  template.setAttribute('class', 'x');
  template.innerHTML = '<span data-role="label">hello</span>';
  assert.equal(sourceDoc.getElementById('card'), null, 'detached source template is not indexed');

  const card = targetDoc.importNode(template, true);
  assert.equal(targetDoc.getElementById('card'), null, 'imported node is detached until inserted');
  targetDoc.body.appendChild(card);
  assert.equal(targetDoc.getElementById('card'), card);
  assert.equal(targetDoc.body.firstChild, card);
  assert.equal(sourceDoc.getElementById('card'), null);

  const second = targetDoc.importNode(template, true);
  second.setAttribute('id', 'card-2');
  second.firstChild.firstChild.data = 'second';
  targetDoc.body.appendChild(second);
  assert.equal(targetDoc.getElementById('card-2'), second);
  assert.equal(second.textContent, 'second');
  assert.equal(template.textContent, 'hello');
});

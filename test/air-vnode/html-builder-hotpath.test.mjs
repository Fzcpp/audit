import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const sourcePath = join(here, '..', '..', 'src', 'air-vnode', 'html-builder.mjs');

function bodySignatures(doc) {
  return doc.body.childNodes.map((n) => `${n.nodeType}:${n._tagLower || n.nodeName || ''}:${n._attrs ? n._attrs.get('id') || '' : ''}`);
}

function snapshot(doc) {
  return {
    html: doc.documentElement._attrs ? [...doc.documentElement._attrs.entries()] : [],
    head: doc.head.childNodes.length,
    body: bodySignatures(doc),
  };
}

test('builds html/head/body structure faithful to the source', () => {
  const doc = buildDocumentFromHtml('<html lang="en"><head><title>t</title></head><body><div id="a">hi</div></body></html>');
  assert.equal(doc.documentElement._tagLower, 'html');
  assert.equal(doc.documentElement._attrs.get('lang'), 'en');
  assert.equal(doc.head.childNodes.length, 1);
  assert.equal(doc.head.childNodes[0]._tagLower, 'title');
  assert.deepEqual(bodySignatures(doc), ['1:div:a']);
});

test('wrapper attributes merge first-wins and wrappers never nest', () => {
  const doc = buildDocumentFromHtml(
    '<html lang="en" data-a="1"><html lang="fr" data-b="2"><head><meta></head><body class="x"><body class="y"><p id="p1"></p></body></body></html>',
  );
  assert.equal(doc.documentElement._attrs.get('lang'), 'en');
  assert.equal(doc.documentElement._attrs.get('data-a'), '1');
  assert.equal(doc.documentElement._attrs.get('data-b'), '2');
  assert.equal(doc.body._attrs.get('class'), 'x');
  assert.deepEqual(bodySignatures(doc), ['1:p:p1']);
  const nested = doc.body.querySelectorAll('html,head,body');
  assert.equal(nested.length, 0);
});

test('stray nodes and wrapper content keep source order in body', () => {
  const doc = buildDocumentFromHtml('<div id="d1"></div><html><head><meta></head><body><p id="p1"></p></body></html><span id="s1"></span>');
  assert.deepEqual(bodySignatures(doc), ['1:div:d1', '1:p:p1', '1:span:s1']);
});

test('empty and whitespace-only input returns an empty clean document', () => {
  for (const input of ['', '   \n\t ', null, undefined]) {
    const doc = buildDocumentFromHtml(input);
    assert.equal(doc.body.childNodes.length, 0);
    assert.equal(doc.head.childNodes.length, 0);
  }
});

test('repeated calls are deterministic and independent (mutation does not leak)', () => {
  const html = '<html lang="en"><head><title>a</title></head><body><div id="d"></div><p id="p"></p></body></html>';
  const a = buildDocumentFromHtml(html);
  const first = snapshot(a);
  // tamper with returned structures
  a.body.childNodes.length = 0;
  a.head.childNodes.push({ nodeType: 1, _tagLower: 'bogus' });
  a.documentElement._attrs.set('lang', 'zz');

  const b = buildDocumentFromHtml(html);
  const c = buildDocumentFromHtml(html);
  assert.deepEqual(snapshot(b), first);
  assert.deepEqual(snapshot(c), first);
  assert.notEqual(a.body, b.body);
  assert.notEqual(b.body, c.body);
  assert.notEqual(a.documentElement, b.documentElement);
});

test('deep wrapper nesting expands iteratively without stack overflow', () => {
  const depth = 4000;
  const html = '<body>'.repeat(depth) + '<i id="bottom"></i>' + '</body>'.repeat(depth);
  const doc = buildDocumentFromHtml(html);
  assert.deepEqual(bodySignatures(doc), ['1:i:bottom']);
});

test('source stays browser-safe pure JS (no node: imports, no TextEncoder/TextDecoder)', () => {
  const src = readFileSync(sourcePath, 'utf8').replace(/\r\n?/g, '\n');
  assert.equal(/\bnode:/.test(src), false);
  assert.equal(/\bTextEncoder\b|\bTextDecoder\b/.test(src), false);
  assert.equal(/\r/.test(readFileSync(sourcePath, 'utf8')), false);
});

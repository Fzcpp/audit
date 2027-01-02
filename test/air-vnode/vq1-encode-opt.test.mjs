import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import * as currentMod from '../../src/air-vnode/vq1-encode.mjs';

const BASELINE_SHA = '62dcdfd9e0973ea2089b9906ef1346b8d28354b3';
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(HERE, '..', '..');

function loadBaselineModule() {
  const src = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-vnode/vq1-encode.mjs`], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
  });
  const helpersUrl = pathToFileURL(resolve(ROOT_DIR, 'src/air-vnode/helpers.mjs')).href;
  const queryStateUrl = pathToFileURL(resolve(ROOT_DIR, 'src/air-vnode/query-state.mjs')).href;
  const rewritten = src
    .replace("'./helpers.mjs'", `'${helpersUrl}'`)
    .replace("'./query-state.mjs'", `'${queryStateUrl}'`);
  return import(`data:text/javascript;base64,${Buffer.from(rewritten, 'utf8').toString('base64')}`);
}

const baselineMod = await loadBaselineModule();

function makePrng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const TAGS = ['div', 'span', 'p', 'input', 'button', 'select', 'option', 'fieldset', 'form', 'a', 'template', 'label', 'textarea'];
const TEXT_POOL = ['', ' ', 'abc', '标题', '😀🎉', '\u05d0\u05d1\u05d2', 'a & b < c > "d" \'e\'', '\u0000null', 'line1\nline2\tend', 'x'.repeat(70)];
const CLASS_POOL = ['a', 'b', 'c', 'card', 'active', 'x-y_z', '中文类', 'emoji-😀', ''];

function fillRandomTree(doc, el, rng, depth) {
  if (typeof el.setAttribute !== 'function') {
    const kids = Math.floor(rng() * 4) + 1;
    for (let i = 0; i < kids; i++) {
      const child = doc.createElement(TAGS[Math.floor(rng() * TAGS.length)]);
      fillRandomTree(doc, child, rng, depth - 1);
      el.appendChild(child);
    }
    return;
  }
  if (rng() < 0.6) {
    const id = rng() < 0.7 ? 'id-' + Math.floor(rng() * 20) : `sp"${Math.floor(rng() * 50)}&<>中文`;
    el.setAttribute('id', id);
  }
  if (rng() < 0.8) {
    const count = Math.floor(rng() * 5);
    const parts = [];
    for (let i = 0; i < count; i++) parts.push(CLASS_POOL[Math.floor(rng() * CLASS_POOL.length)]);
    el.className = parts.join(rng() < 0.3 ? '  \t ' : ' ');
  }
  const attrCount = Math.floor(rng() * 5);
  for (let i = 0; i < attrCount; i++) {
    const keys = ['data-k', 'title', 'disabled', 'type', 'checked', 'contenteditable', 'href', 'aria-label'];
    const vals = ['', 'submit', 'button', 'text', 'checkbox', 'true', 'false', 'color:red;width:10px', TEXT_POOL[Math.floor(rng() * TEXT_POOL.length)]];
    const k = keys[Math.floor(rng() * keys.length)];
    if (rng() < 0.15) el.removeAttribute(k);
    else el.setAttribute(k, vals[Math.floor(rng() * vals.length)]);
  }
  if (rng() < 0.3) {
    el._attrs.set('style', `width:${Math.floor(rng() * 500)}px;height:${Math.floor(rng() * 100)}px;top:${Math.floor(rng() * 50)}px`);
  }
  if (rng() < 0.35) {
    const pseudo = rng() < 0.5 ? ':hover' : (rng() < 0.5 ? ':focus' : ':active');
    if (typeof el._pseudo?.add === 'function') el._pseudo.add(pseudo);
  }
  if (rng() < 0.6) {
    el.appendChild(doc.createTextNode(TEXT_POOL[Math.floor(rng() * TEXT_POOL.length)] + Math.floor(rng() * 100)));
  }
  if (depth > 0) {
    const kids = Math.floor(rng() * 4);
    for (let i = 0; i < kids; i++) {
      const child = doc.createElement(TAGS[Math.floor(rng() * TAGS.length)]);
      fillRandomTree(doc, child, rng, depth - 1);
      el.appendChild(child);
    }
  }
}

function compareEncodes(root, options) {
  const expected = baselineMod.encodeVq1Snapshot(root, options);
  const actual = currentMod.encodeVq1Snapshot(root, options);
  if (!expected.supported) {
    assert.deepStrictEqual(actual, expected);
    return null;
  }
  assert.equal(actual.supported, true);
  assert.ok(actual.bytes instanceof Uint8Array);
  assert.equal(actual.bytes.byteOffset, 0);
  assert.equal(actual.bytes.byteLength, actual.bytes.length);
  assert.deepStrictEqual(actual.bytes, expected.bytes);
  assert.equal(actual.rootIndex, expected.rootIndex);
  assert.equal(actual.documentElementIndex, expected.documentElementIndex);
  assert.equal(actual.activeElementIndex, expected.activeElementIndex);
  assert.deepStrictEqual(actual.walkRoots, expected.walkRoots);
  assert.deepStrictEqual(actual.nodes, expected.nodes);
  assert.deepStrictEqual([...actual.indexByNode.keys()], [...expected.indexByNode.keys()]);
  assert.deepStrictEqual([...actual.indexByNode.values()], [...expected.indexByNode.values()]);
  return actual;
}

test('M1017 exports and non-object/foreign inputs match baseline', () => {
  assert.deepStrictEqual(Object.keys(currentMod).sort(), Object.keys(baselineMod).sort());
  assert.equal(typeof currentMod.encodeVq1Snapshot, 'function');
  for (const bad of [null, undefined, 0, 1, 'x', true, Symbol('s'), { nodeType: 3 }, { nodeType: 1 }, {}]) {
    compareEncodes(bad, undefined);
    compareEncodes(bad, { includeRoot: false });
  }
});

test('M1017 randomized snapshots match baseline bytes and limits', () => {
  const rng = makePrng(0x5eed1017);
  for (let iter = 0; iter < 160; iter++) {
    const doc = createVirtualDocument();
    const body = doc.createElement('div');
    body.id = 'host';
    fillRandomTree(doc, body, rng, 3);
    doc.appendChild(body);
    const container = doc.createElement('section');
    doc.appendChild(container);
    fillRandomTree(doc, container, rng, 2);

    if (doc.documentElement) {
      try { container.focus(); } catch {}
    }

    const targets = [doc, body, container, body.childNodes.find((n) => n && n.nodeType === 1) || body];
    const frag = doc.createDocumentFragment();
    fillRandomTree(doc, frag, rng, 1);
    const fragHost = doc.createElement('div');
    fragHost.appendChild(frag);
    targets.push(frag, fragHost);

    for (const target of targets) {
      for (const includeRoot of [true, false]) {
        compareEncodes(target, { includeRoot });
      }
      compareEncodes(target, undefined);

      if (iter % 16 === 0) {
        for (const lim of [{ maxNodes: 2 }, { maxBytes: 80 }]) {
          let baseErr = null;
          let curErr = null;
          try { baselineMod.encodeVq1Snapshot(target, lim); } catch (e) { baseErr = e; }
          try { currentMod.encodeVq1Snapshot(target, lim); } catch (e) { curErr = e; }
          if (baseErr) {
            assert.ok(curErr);
            assert.equal(curErr.name, baseErr.name);
            assert.equal(curErr.code, baseErr.code);
            assert.equal(curErr.message, baseErr.message);
          } else {
            assert.equal(curErr, null);
          }
        }
      }
    }
  }
});

test('M1017 scratch growth, fresh-buffer independence and repeated encodes', () => {
  const doc = createVirtualDocument();
  const root = doc.createElement('div');
  root.className = Array.from({ length: 700 }, (_, i) => 'cls' + i).join(' ');
  for (let i = 0; i < 320; i++) root.setAttribute('data-a' + i, 'v' + i + '😀');
  root.setAttribute('data-huge', '长😀\u05d0'.repeat(45000));
  doc.appendChild(root);

  const first = compareEncodes(root, { includeRoot: true });
  assert.ok(first.bytes.length > 200000);
  const snapshot = Uint8Array.from(first.bytes);
  first.bytes.fill(0);

  const second = compareEncodes(root, { includeRoot: true });
  assert.notEqual(second.bytes, first.bytes);
  assert.deepStrictEqual(second.bytes, snapshot);

  const tiny = doc.createElement('span');
  tiny.id = 't';
  compareEncodes(tiny, { includeRoot: true });
  compareEncodes(root, { includeRoot: true });
});

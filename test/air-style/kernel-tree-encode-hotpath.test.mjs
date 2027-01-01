/**
 * M575: kernel-tree-encode string writer byte cache.
 *
 * The encoder caches the UTF-16LE byte payload of repeated tree strings
 * (tags, ids, classes, attribute names/values, inline declarations, pseudo
 * names) in a bounded module-level Map. Cached bytes must be copied into the
 * AST1 writer buffer on every write, so output stays byte-for-byte identical
 * to the uncached `ByteWriter.string` encoding and returned buffers never
 * alias cache state.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { doc, el, textNode } from './helpers.mjs';
import { ByteWriter } from '../../src/air-style/kernel-common.mjs';
import {
  TREE_FLAG_UA_DEFAULTS,
  TREE_MAGIC,
  TREE_VERSION,
  encodeTreeV2,
} from '../../src/air-style/kernel-tree-encode.mjs';

const VIEWPORT = Object.freeze({ width: 1280, height: 720 });

// Repeated strings padded to >= 12 UTF-16 units so they exercise the cache,
// plus short boundary strings that take the uncached path.
const HAN = '\u4E2D\u6587\u6837\u5F0F\u8282\u70B9\u6D4B\u8BD5';
const EMOJI = '\uD83D\uDE00\uD83C\uDF89';
const BOUNDARY = '\u0000\u007F\u07FF\u0800\uFFFF';
const CACHED_MIXED = `${HAN}${EMOJI}`;
const CACHED_BOUNDARY = `${BOUNDARY}\u4E2D\u6587\u6837\u5F0F\u8282\u70B9`;
const CACHED_CLASS = 'card active wide row';
const CACHED_ID = 'hero-title-primary';

let freshCounter = 0;

async function loadFreshEncoder() {
  freshCounter += 1;
  const url = new URL(
    `../../src/air-style/kernel-tree-encode.mjs?fresh=${freshCounter}`,
    import.meta.url,
  );
  const mod = await import(url.href);
  return mod.encodeTreeV2;
}

function cloneBytes(bytes) {
  return Uint8Array.from(bytes);
}

function assertBytesEqual(actual, expected, label) {
  assert.ok(actual instanceof Uint8Array, `${label}: actual must be a Uint8Array`);
  assert.ok(expected instanceof Uint8Array, `${label}: expected must be a Uint8Array`);
  assert.equal(actual.length, expected.length, `${label}: byte length`);
  for (let i = 0; i < actual.length; i += 1) {
    if (actual[i] !== expected[i]) {
      assert.fail(`${label}: byte mismatch at offset ${i}: ${actual[i]} vs ${expected[i]}`);
    }
  }
}

/**
 * Reference AST1 encoder for simple trees (elements + text + attributes, no
 * inline style, pseudo elements, media or safe-area blocks). It writes every
 * string through the original uncached `ByteWriter.string`, giving a direct
 * oracle for the cached writer path.
 */
function referenceEncode(root, viewport) {
  const writer = new ByteWriter(1024);
  const entries = [];
  const visit = (node, parentIndex) => {
    const index = entries.length;
    const tagName = node.tagName;
    let kind = 0;
    if (tagName === '#DOCUMENT' || node.nodeType === 9) kind = 2;
    else if (tagName === '#TEXT' || node.nodeType === 3) kind = 1;
    else if (tagName === '#COMMENT' || node.nodeType === 8) kind = 3;
    const isElement = kind === 0 && typeof tagName === 'string' && tagName.length > 0 && tagName[0] !== '#';
    entries.push({ node, parentIndex, kind, isElement });
    for (const child of node.childNodes || []) visit(child, index);
  };
  visit(root, -1);

  writer.ascii(TREE_MAGIC);
  writer.u32(TREE_VERSION);
  writer.u32(entries.length);
  writer.f64(viewport.width || 0);
  writer.f64(viewport.height || 0);
  writer.f64(16);
  writer.u32(TREE_FLAG_UA_DEFAULTS);
  for (const entry of entries) {
    const { node, parentIndex, kind, isElement } = entry;
    writer.i32(parentIndex);
    writer.u8(kind);
    let nodeFlags = 0;
    if (isElement) {
      if (node.disabled === true) nodeFlags |= 1;
      if (node.checked === true) nodeFlags |= 2;
    }
    const text = typeof node.textContent === 'string' ? node.textContent : '';
    const hasChildren = Array.isArray(node.childNodes) && node.childNodes.length > 0;
    if (kind === 1) {
      if (text.length > 0) nodeFlags |= 4;
    } else if (!hasChildren && text.length > 0) {
      nodeFlags |= 4;
    }
    writer.u32(nodeFlags);
    writer.u32(0);
    writer.string(typeof node.tagName === 'string' ? node.tagName : '');
    writer.string(typeof node.id === 'string' ? node.id : '');
    writer.string(typeof node.className === 'string' ? node.className : '');
    const attrs = node.attributes && typeof node.attributes === 'object' ? Object.entries(node.attributes) : [];
    const attrEntries = [];
    for (const [key, value] of attrs) {
      if (value === false || value === null || value === undefined) continue;
      if (typeof value === 'function' || typeof value === 'object') continue;
      attrEntries.push([String(key), value === true ? '' : String(value)]);
    }
    writer.u32(attrEntries.length);
    for (const [key, value] of attrEntries) {
      writer.string(key);
      writer.string(value);
    }
    writer.u32(0);
  }
  return writer.toUint8Array();
}

function unicodeFixture() {
  const children = [];
  for (let i = 0; i < 6; i += 1) {
    children.push(el(i % 2 === 0 ? 'div' : 'section', {
      id: CACHED_ID,
      className: CACHED_CLASS,
      attributes: {
        'data-label': CACHED_MIXED,
        'data-boundary': CACHED_BOUNDARY,
        'aria-label': EMOJI,
        'data-short': BOUNDARY,
        'data-index': String(i),
      },
      children: [textNode(`${EMOJI}${HAN}${BOUNDARY}`)],
    }));
  }
  return doc(children);
}

function styledFixture() {
  const box = el('div', {
    id: CACHED_ID,
    className: CACHED_CLASS,
    attributes: {
      'data-label': CACHED_MIXED,
      'data-boundary': CACHED_BOUNDARY,
      'data-flag': true,
    },
    style: {
      'font-size': '12px',
      color: { value: CACHED_MIXED, important: true },
      '--accent': '#abcdef',
      '--unicode': CACHED_BOUNDARY,
    },
    children: [
      textNode(`${EMOJI}${HAN}`),
      el('button', {
        className: CACHED_CLASS,
        attributes: { type: 'button', 'data-label': CACHED_MIXED },
        disabled: true,
      }),
      { tagName: '#COMMENT', textContent: BOUNDARY, childNodes: [] },
    ],
  });
  box.__pseudoStates = ['hover', 'focus-visible'];
  box.__pseudoElements = ['::before', '::after'];
  return doc([box, el('input', { attributes: { checked: '' }, checked: true })]);
}

test('unicode + repeated strings match uncached ByteWriter.string reference bytes', () => {
  const root = unicodeFixture();
  const options = { viewport: VIEWPORT };
  const first = encodeTreeV2(root, options);
  const second = encodeTreeV2(root, options);
  const expected = referenceEncode(root, VIEWPORT);

  assertBytesEqual(first, expected, 'first encode vs uncached reference');
  assertBytesEqual(second, expected, 'cached encode vs uncached reference');
  assert.ok(first.length > 0, 'encoded bytes must not be empty');
});

test('warm cache output equals cold-cache fresh module output byte-for-byte', async () => {
  const freshEncode = await loadFreshEncoder();
  const root = styledFixture();
  const options = {
    viewport: VIEWPORT,
    schemaRev: 3,
    safeAreaInsets: { top: 10, right: 2, bottom: 3, left: 4 },
    media: { pointer: 'coarse', hover: 'none', prefersReducedMotion: 'reduce' },
  };

  const cold = cloneBytes(freshEncode(root, options));
  const warmA = encodeTreeV2(root, options);
  const warmB = encodeTreeV2(root, options);

  assertBytesEqual(warmA, cold, 'warm encode A vs cold module');
  assertBytesEqual(warmB, cold, 'warm encode B vs cold module');
});

test('mutating a returned buffer does not pollute later encodings', () => {
  const root = styledFixture();
  const options = { viewport: VIEWPORT, schemaRev: 2 };
  const baseline = cloneBytes(encodeTreeV2(root, options));

  const mutated = encodeTreeV2(root, options);
  mutated.fill(0xff);
  const afterMutation = encodeTreeV2(root, options);
  assertBytesEqual(afterMutation, baseline, 'encode after caller mutated previous result');

  // Mutating a cached-string-heavy tree result must also leave the cache intact.
  const unicodeBaseline = cloneBytes(encodeTreeV2(unicodeFixture(), { viewport: VIEWPORT }));
  encodeTreeV2(unicodeFixture(), { viewport: VIEWPORT }).fill(0);
  assertBytesEqual(
    encodeTreeV2(unicodeFixture(), { viewport: VIEWPORT }),
    unicodeBaseline,
    'unicode encode after mutation',
  );
});

test('strings longer than 128 units bypass the cache and match cold output', async () => {
  const freshEncode = await loadFreshEncoder();
  const longText = `${CACHED_MIXED}${'0123456789abcdef'.repeat(12)}${EMOJI}`;
  assert.ok(longText.length > 128, 'fixture text must exceed the cache unit limit');

  const children = [];
  for (let i = 0; i < 40; i += 1) {
    children.push(el('p', {
      className: CACHED_CLASS,
      attributes: { 'data-long': `${longText}${i}` },
      children: [textNode(`${longText}${i}`)],
    }));
  }
  const root = doc(children);
  const options = { viewport: VIEWPORT };

  const cold = cloneBytes(freshEncode(root, options));
  assertBytesEqual(encodeTreeV2(root, options), cold, 'first encode vs cold module');
  assertBytesEqual(encodeTreeV2(root, options), cold, 'second encode vs cold module');
});

test('cache clears at 4096 entries and stays byte-identical to cold output', async () => {
  const freshEncode = await loadFreshEncoder();
  const children = [];
  for (let i = 0; i < 4200; i += 1) {
    children.push(el('li', {
      className: CACHED_CLASS,
      attributes: { 'data-unique': `unique-${String(i).padStart(8, '0')}` },
    }));
  }
  const root = doc(children);
  const options = { viewport: VIEWPORT };

  const cold = cloneBytes(freshEncode(root, options));
  const warmFirst = encodeTreeV2(root, options);
  const warmSecond = encodeTreeV2(root, options);
  assertBytesEqual(warmFirst, cold, 'warm first pass vs cold module');
  assertBytesEqual(warmSecond, cold, 'warm second pass after cache clear vs cold module');
});

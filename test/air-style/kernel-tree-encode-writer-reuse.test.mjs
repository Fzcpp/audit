/**
 * M487: encodeTreeV2 reuses a module-level ByteWriter staging buffer across
 * calls. Each call must return an independent Uint8Array slice, and the bytes
 * must stay identical to the first (fresh-writer) encoding for every shape.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { doc, el, textNode } from './helpers.mjs';
import {
  TREE_FLAG_MEDIA_CONTEXT,
  TREE_FLAG_SAFE_AREA_INSETS,
  TREE_FLAG_SCHEMA_REV1,
  TREE_FLAG_SCHEMA_REV2,
  TREE_FLAG_SCHEMA_REV3,
  TREE_FLAG_UA_DEFAULTS,
  encodeTreeV2,
} from '../../src/air-style/kernel-tree-encode.mjs';

const VIEWPORT = Object.freeze({ width: 1000, height: 800 });
const INSETS = Object.freeze({ top: 47, right: 5, bottom: 34, left: 2 });
const MEDIA = Object.freeze({
  pointer: 'coarse',
  hover: 'none',
  anyPointer: 'fine',
  anyHover: 'hover',
  prefersReducedMotion: 'reduce',
  aspectRatio: '16/9',
});

function bigTree(leafCount) {
  const children = [];
  for (let i = 0; i < leafCount; i += 1) {
    const button = el('button', {
      id: `btn-${i}`,
      className: i % 2 === 0 ? 'btn primary' : 'btn',
      attributes: { type: 'button', 'data-index': String(i), disabled: i % 5 === 0 },
      disabled: i % 5 === 0,
      style: { color: i % 3 === 0 ? { value: 'red', important: true } : 'blue' },
      children: [textNode(`label-${i}`)],
    });
    children.push(button);
  }
  const box = el('div', {
    id: 'root-box',
    className: 'card active',
    attributes: { 'data-kind': 'row' },
    style: { 'font-size': '12px', '--accent': '#abcdef' },
    children,
  });
  box.__pseudoStates = ['hover', 'focus-visible'];
  box.__pseudoElements = ['::before', '::after'];
  return doc([box, el('input', { attributes: { checked: '' }, checked: true })]);
}

function smallTree() {
  return doc([el('div', { id: 'tiny', className: 'x' }, [textNode('hi')])]);
}

function sharedFixture() {
  const comment = { tagName: '#COMMENT', textContent: 'c', childNodes: [] };
  const button = el('button', { className: 'btn', attributes: { type: 'button', disabled: true }, disabled: true });
  const box = el('div', {
    id: 'box',
    className: 'card active',
    attributes: { 'data-kind': 'row', 'data-flag': true },
    style: {
      'font-size': '12px',
      color: { value: 'red', important: true },
      '--accent': '#abcdef',
    },
    children: [textNode('hello'), button, comment],
  });
  box.__pseudoStates = ['hover', 'focus-visible'];
  box.__pseudoElements = ['::before', '::after'];
  const input = el('input', { attributes: { checked: '' }, checked: true });
  return doc([box, input]);
}

function cloneBytes(bytes) {
  return Uint8Array.from(bytes);
}

function assertBytesEqual(actual, expected, label) {
  assert.equal(actual.length, expected.length, `${label}: byte length`);
  for (let i = 0; i < actual.length; i += 1) {
    if (actual[i] !== expected[i]) {
      assert.fail(`${label}: byte mismatch at offset ${i}: ${actual[i]} vs ${expected[i]}`);
    }
  }
}

test('encodeTreeV2 byte identity across alternating tree sizes (large -> small -> larger)', () => {
  const options = { viewport: VIEWPORT, defaultFontSize: 16, schemaRev: 3, safeAreaInsets: INSETS, media: MEDIA };

  // First call establishes the fresh-writer baseline; every later call reuses
  // the shared staging buffer and must reproduce the same bytes exactly.
  const big1 = cloneBytes(encodeTreeV2(bigTree(60), options));
  const small1 = cloneBytes(encodeTreeV2(smallTree(), options));
  const big2 = cloneBytes(encodeTreeV2(bigTree(200), options));

  assertBytesEqual(encodeTreeV2(bigTree(60), options), big1, 'large repeat');
  assertBytesEqual(encodeTreeV2(smallTree(), options), small1, 'small repeat');
  assertBytesEqual(encodeTreeV2(bigTree(200), options), big2, 'larger repeat');
  assert.ok(big2.length > big1.length, 'larger tree should encode to more bytes');
  assert.ok(big1.length > small1.length, 'large tree should encode to more bytes than small');
});

test('previously returned Uint8Array is never mutated by later encodeTreeV2 calls', () => {
  const options = { viewport: VIEWPORT, defaultFontSize: 16, schemaRev: 3, safeAreaInsets: INSETS, media: MEDIA };
  const first = encodeTreeV2(sharedFixture(), options);
  const firstSnapshot = cloneBytes(first);

  // Drive the shared staging buffer with several differently sized writes.
  encodeTreeV2(bigTree(120), options);
  encodeTreeV2(smallTree(), options);
  encodeTreeV2(bigTree(30), options);
  encodeTreeV2(sharedFixture(), options);

  assert.notEqual(first.buffer === undefined, true, 'result must be a Uint8Array');
  assertBytesEqual(first, firstSnapshot, 'first result after later calls');
});

test('distinct calls return distinct backing buffers (no aliasing between results)', () => {
  const options = { viewport: VIEWPORT, defaultFontSize: 16 };
  const a = encodeTreeV2(sharedFixture(), options);
  const b = encodeTreeV2(sharedFixture(), options);
  assert.notEqual(a, b, 'calls must return different Uint8Array instances');
  assert.notEqual(a.buffer, b.buffer, 'calls must not share an ArrayBuffer');
  assertBytesEqual(a, b, 'same input must produce identical bytes');
  assert.equal(a.byteOffset, 0, 'result byteOffset must be 0');
  assert.equal(a.byteLength, a.buffer.byteLength, 'result must be exact-length');
});

test('schemaRev 0/1/2/3, safeAreaInsets and media/pseudoStates bytes stay stable across reuse', () => {
  const cases = [
    { label: 'rev0', options: { viewport: VIEWPORT, schemaRev: 0 } },
    { label: 'rev1', options: { viewport: VIEWPORT, schemaRev: 1 } },
    { label: 'rev2', options: { viewport: VIEWPORT, schemaRev: 2 } },
    { label: 'rev3', options: { viewport: VIEWPORT, schemaRev: 3 } },
    { label: 'safe-area', options: { viewport: VIEWPORT, schemaRev: 0, safeAreaInsets: INSETS } },
    { label: 'media+pseudo', options: { viewport: VIEWPORT, schemaRev: 1, media: MEDIA } },
    { label: 'all-options', options: { viewport: VIEWPORT, schemaRev: 3, safeAreaInsets: INSETS, media: MEDIA } },
  ];

  // Interleave a large tree between every case so the shared buffer is
  // overwritten (and grown) between the baseline and the verification pass.
  const baselines = new Map();
  for (const { label, options } of cases) {
    baselines.set(label, cloneBytes(encodeTreeV2(sharedFixture(), options)));
    encodeTreeV2(bigTree(150), options);
  }
  for (const { label, options } of cases) {
    assertBytesEqual(encodeTreeV2(sharedFixture(), options), baselines.get(label), label);
  }

  // Flag bytes reflect the option mix that produced each baseline.
  // Layout: magic(4) + version u32(4) + count u32(4) + 3 f64(24) = 36.
  const readFlags = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(36, true);
  assert.equal(readFlags(baselines.get('rev0')), TREE_FLAG_UA_DEFAULTS);
  assert.equal(readFlags(baselines.get('rev1')), TREE_FLAG_UA_DEFAULTS | TREE_FLAG_SCHEMA_REV1);
  assert.equal(readFlags(baselines.get('rev2')), TREE_FLAG_UA_DEFAULTS | TREE_FLAG_SCHEMA_REV1 | TREE_FLAG_SCHEMA_REV2);
  assert.equal(
    readFlags(baselines.get('rev3')),
    TREE_FLAG_UA_DEFAULTS | TREE_FLAG_SCHEMA_REV1 | TREE_FLAG_SCHEMA_REV2 | TREE_FLAG_SCHEMA_REV3,
  );
  assert.equal(
    readFlags(baselines.get('safe-area')),
    TREE_FLAG_UA_DEFAULTS | TREE_FLAG_SAFE_AREA_INSETS,
  );
  assert.equal(
    readFlags(baselines.get('media+pseudo')),
    TREE_FLAG_UA_DEFAULTS | TREE_FLAG_SCHEMA_REV1 | TREE_FLAG_MEDIA_CONTEXT,
  );
  assert.equal(
    readFlags(baselines.get('all-options')),
    TREE_FLAG_UA_DEFAULTS
      | TREE_FLAG_SCHEMA_REV1
      | TREE_FLAG_SCHEMA_REV2
      | TREE_FLAG_SCHEMA_REV3
      | TREE_FLAG_SAFE_AREA_INSETS
      | TREE_FLAG_MEDIA_CONTEXT,
  );
});

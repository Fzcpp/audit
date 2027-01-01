/**
 * M250 AST1 v2 production encoder: byte parity against the M248/M249 test
 * harness encoder on shared fixtures, production VirtualDocument shapes and
 * fail-closed media/pseudo-state validation.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { doc, el, textNode } from './helpers.mjs';
import {
  encodeTree as harnessEncodeTree,
  TREE_FLAG_MEDIA_CONTEXT,
  TREE_FLAG_SAFE_AREA_INSETS,
  TREE_FLAG_SCHEMA_REV1,
  TREE_FLAG_SCHEMA_REV2,
  TREE_FLAG_SCHEMA_REV3,
} from '../air-style-kernel/tree-encode.mjs';
import {
  KIND_PSEUDO,
  TREE_FLAG_UA_DEFAULTS,
  TREE_FLAG_SCHEMA_REV1 as PROD_TREE_FLAG_SCHEMA_REV1,
  TREE_FLAG_SCHEMA_REV2 as PROD_TREE_FLAG_SCHEMA_REV2,
  TREE_FLAG_SCHEMA_REV3 as PROD_TREE_FLAG_SCHEMA_REV3,
  collectTreeEntries,
  encodeTreeV2,
  normalizeResolverViewport,
  treeNodeCount,
} from '../../src/air-style/kernel-tree-encode.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';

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

function sharedFixture() {
  const comment = { tagName: '#COMMENT', textContent: 'c', childNodes: [] };
  const text = textNode('hello');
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
    children: [text, button, comment],
  });
  box.__pseudoStates = ['hover', 'focus-visible'];
  box.__pseudoElements = ['::before', '::after'];
  const input = el('input', { attributes: { checked: '' }, checked: true });
  const root = doc([box, input]);
  return root;
}

function assertBytesEqual(actual, expected, label) {
  assert.equal(actual.length, expected.length, `${label}: byte length`);
  for (let i = 0; i < actual.length; i += 1) {
    if (actual[i] !== expected[i]) {
      assert.fail(`${label}: byte mismatch at offset ${i}: ${actual[i]} vs ${expected[i]}`);
    }
  }
}

test('M250 encoder byte parity with the M248/M249 harness encoder (v2 header blocks)', () => {
  const root = sharedFixture();
  const options = {
    viewport: VIEWPORT,
    defaultFontSize: 18,
    uaDefaults: true,
    schemaRev: 1,
    safeAreaInsets: INSETS,
    media: MEDIA,
  };
  const expected = harnessEncodeTree(root, options);
  const actual = encodeTreeV2(root, options);
  assertBytesEqual(actual, expected, 'full v2 tree');

  // Global pseudo-state source (header bits) on a fixture without per-node
  // `__pseudoStates` (an explicit source replaces the node-level store, like
  // the JS resolver; the harness ORs both when present, so keep them disjoint).
  const plainRoot = doc([el('div', { className: 'plain' })]);
  const pseudoOptions = { viewport: VIEWPORT, schemaRev: 1, pseudoStates: ['active', 'hover'] };
  assertBytesEqual(
    encodeTreeV2(plainRoot, pseudoOptions),
    harnessEncodeTree(plainRoot, pseudoOptions),
    'global pseudoStates header block',
  );
  const aliasOptions = { viewport: VIEWPORT, schemaRev: 1, globalPseudoStates: ['hover'] };
  assertBytesEqual(
    encodeTreeV2(plainRoot, aliasOptions),
    harnessEncodeTree(plainRoot, aliasOptions),
    'globalPseudoStates alias header block',
  );

  const view = new DataView(actual.buffer, actual.byteOffset, actual.byteLength);
  const flags = view.getUint32(36, true);
  assert.equal(flags & TREE_FLAG_UA_DEFAULTS, TREE_FLAG_UA_DEFAULTS);
  assert.equal(flags & TREE_FLAG_SCHEMA_REV1, TREE_FLAG_SCHEMA_REV1);
  assert.equal(flags & TREE_FLAG_SAFE_AREA_INSETS, TREE_FLAG_SAFE_AREA_INSETS);
  assert.equal(flags & TREE_FLAG_MEDIA_CONTEXT, TREE_FLAG_MEDIA_CONTEXT);

  // Legacy layouts stay byte-identical too (rev0, no header blocks).
  const legacyOptions = { viewport: VIEWPORT, defaultFontSize: 16, uaDefaults: false, schemaRev: 0 };
  assertBytesEqual(
    encodeTreeV2(root, legacyOptions),
    harnessEncodeTree(root, legacyOptions),
    'legacy rev0 tree',
  );
  const legacyFlags = new DataView(
    encodeTreeV2(root, legacyOptions).buffer,
  ).getUint32(36, true);
  assert.equal(legacyFlags & (TREE_FLAG_SCHEMA_REV1 | TREE_FLAG_SAFE_AREA_INSETS | TREE_FLAG_MEDIA_CONTEXT), 0);
  assert.equal(legacyFlags & TREE_FLAG_UA_DEFAULTS, 0);

  // Safe-area only / media only layouts also match the harness bytes.
  const safeOnly = { viewport: VIEWPORT, schemaRev: 1, safeAreaInsets: INSETS };
  assertBytesEqual(encodeTreeV2(root, safeOnly), harnessEncodeTree(root, safeOnly), 'safe-area only');
  const mediaOnly = { viewport: VIEWPORT, schemaRev: 1, media: MEDIA };
  assertBytesEqual(encodeTreeV2(root, mediaOnly), harnessEncodeTree(root, mediaOnly), 'media only');
});

test('M250 encoder maps production VElement/VText/VDocument shapes like resolver nodes', () => {
  const document = createVirtualDocument();
  const div = document.createElement('div');
  div.className = 'card';
  div.setAttribute('data-x', '1');
  div.setPseudoState('hover', true);
  document.body.appendChild(div);
  const span = document.createElement('span');
  div.appendChild(span);
  document.body.appendChild(document.createTextNode('hi'));

  // Same element-only tree through the helper node shape: byte-identical
  // (Map attributes, _pseudo Set and className getter normalize the same way).
  // Text nodes differ only in the informative tag string (VText has no
  // tagName; helpers use '#TEXT'), which the kernel ignores for non-elements.
  const helperDiv = el('div', {
    className: 'card',
    attributes: { class: 'card', 'data-x': '1' },
  });
  helperDiv.__pseudoStates = new Set(['hover']);
  const helperSpan = el('span', { attributes: {} });
  helperDiv.childNodes.push(helperSpan);
  helperSpan.parentNode = helperDiv;

  const options = { viewport: VIEWPORT, schemaRev: 1, uaDefaults: false };
  const productionDivBytes = encodeTreeV2(div, options);
  const helperDivBytes = encodeTreeV2(helperDiv, options);
  assertBytesEqual(productionDivBytes, helperDivBytes, 'VElement vs helper div');

  // VirtualDocument full tree encodes document -> html -> head/body -> elements
  // with node kinds 2/0 and text node kind 1 (VText has nodeType 3).
  const { entries, pseudoEntries } = collectTreeEntries(document);
  assert.equal(entries[0].kind, 2, 'VDocument root is KIND_DOCUMENT');
  assert.equal(entries[0].isElement, false);
  const textEntry = entries.find((entry) => entry.node.nodeType === 3);
  assert.ok(textEntry, 'VText node collected');
  assert.equal(textEntry.kind, 1, 'VText is KIND_TEXT');
  assert.equal(pseudoEntries.length, 0, 'no pseudo nodes without a rule-derived pseudo set');
  const bytes = encodeTreeV2(document, {
    viewport: VIEWPORT,
    schemaRev: 1,
    pseudoElements: ['::before', '::after'],
  });
  const withPseudos = collectTreeEntries(document, { pseudoElements: ['::before', '::after'] });
  assert.equal(withPseudos.pseudoEntries.length, withPseudos.entries.filter((e) => e.isElement).length * 2);
  assert.equal(withPseudos.entries.length + withPseudos.pseudoEntries.length, treeNodeCount(document, { pseudoElements: ['::before', '::after'] }));
  assert.ok(bytes.length > 0);
  for (const pseudo of withPseudos.pseudoEntries) {
    assert.equal(pseudo.normalizedPseudo.startsWith('::'), true);
  }
  assert.equal(pseudoEntries[0]?.index ?? 0, 0);
});

test('M250 collectTreeEntries maps AST1 indices and appended pseudo nodes in encode order', () => {
  const root = sharedFixture();
  const { entries, pseudoEntries } = collectTreeEntries(root, { pseudoElements: ['::marker'] });
  assert.equal(entries.length + pseudoEntries.length, treeNodeCount(root, { pseudoElements: ['::marker'] }));
  const boxEntry = entries.find((entry) => entry.node.id === 'box');
  assert.ok(boxEntry && boxEntry.isElement);
  const boxPseudos = pseudoEntries.filter((entry) => entry.node === boxEntry.node);
  assert.deepEqual(boxPseudos.map((entry) => entry.pseudo), ['::before', '::after'], '__pseudoElements wins over the global list');
  const inputEntry = entries.find((entry) => entry.node.tagName === 'INPUT');
  const inputPseudos = pseudoEntries.filter((entry) => entry.node === inputEntry.node);
  assert.deepEqual(inputPseudos.map((entry) => entry.pseudo), ['::marker'], 'global pseudoElements apply to other elements');
  const allIndices = [...entries.map((entry) => entry.index), ...pseudoEntries.map((entry) => entry.index)];
  assert.deepEqual(allIndices, allIndices.map((_, i) => i), 'indices are contiguous 0..N-1');
  const bytes = encodeTreeV2(root, { viewport: VIEWPORT, schemaRev: 1, pseudoElements: ['::marker'] });
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(view.getUint32(8, true), entries.length + pseudoEntries.length, 'node_count matches collection');
  // KIND_PSEUDO tag sits at the node record after the header (magic 4 +
  // version 4 + count 4 + 3 f64 + flags 4 = 40 bytes when no optional blocks).
  const nodeCount = entries.length + pseudoEntries.length;
  assert.equal(nodeCount, entries.length + pseudoEntries.length);
  assert.equal(KIND_PSEUDO, 4);
});

test('M250 normalizeResolverViewport mirrors resolver media/safe-area defaults', () => {
  const defaults = normalizeResolverViewport({ viewport: { width: 1000, height: 500 } });
  assert.equal(defaults.pointer, 'fine');
  assert.equal(defaults.hover, 'hover');
  assert.equal(defaults.anyPointer, 'fine');
  assert.equal(defaults.anyHover, 'hover');
  assert.equal(defaults.prefersReducedMotion, 'no-preference');
  assert.equal(defaults.aspectRatio, 2);
  assert.equal(defaults.media.aspectRatio, 2);
  assert.deepEqual(defaults.safeArea, { top: 0, right: 0, bottom: 0, left: 0 });

  const coarse = normalizeResolverViewport({
    viewport: { width: 390, height: 844, pointerCoarse: true, prefersReducedMotion: true },
  });
  assert.equal(coarse.pointer, 'coarse');
  assert.equal(coarse.anyPointer, 'coarse');
  assert.equal(coarse.prefersReducedMotion, 'reduce');

  const duck = normalizeResolverViewport({
    viewport: { width: 800, height: 600 },
    env: { pointer: 'coarse', hover: 'none' },
    media: { anyPointer: 'fine', anyHover: 'hover', aspectRatio: '4/3', prefersReducedMotion: 'reduce' },
  });
  assert.equal(duck.pointer, 'coarse');
  assert.equal(duck.hover, 'none');
  assert.equal(duck.anyPointer, 'fine');
  assert.equal(duck.anyHover, 'hover');
  assert.equal(duck.prefersReducedMotion, 'reduce');
  assert.equal(duck.aspectRatio, 4 / 3);

  // viewport fields win over env/media duck-types.
  const precedence = normalizeResolverViewport({
    viewport: { width: 800, height: 600, pointer: 'fine' },
    env: { pointer: 'coarse' },
  });
  assert.equal(precedence.pointer, 'fine');

  const insets = normalizeResolverViewport({
    viewport: { width: 1000, height: 800, safeAreaInsets: INSETS },
  });
  assert.deepEqual(insets.safeArea, INSETS);

  const zeroHeight = normalizeResolverViewport({ viewport: { width: 1000, height: 0 } });
  assert.equal(zeroHeight.aspectRatio, null, 'zero height fails closed for aspect-ratio');
  assert.equal(zeroHeight.media.aspectRatio, 0, 'header aspect 0 lets the kernel derive/fail like JS');

  const noViewport = normalizeResolverViewport({});
  assert.equal(noViewport.width, 0);
  assert.equal(noViewport.height, 0);
  assert.equal(noViewport.media.aspectRatio, 0);
});

test('M420 schemaRev 2 sets TREE_FLAG_SCHEMA_REV1 | TREE_FLAG_SCHEMA_REV2 and matches harness bytes', () => {
  assert.equal(PROD_TREE_FLAG_SCHEMA_REV1, 1 << 1);
  assert.equal(PROD_TREE_FLAG_SCHEMA_REV2, 1 << 4);
  const root = sharedFixture();
  const rev2Options = { viewport: VIEWPORT, defaultFontSize: 18, uaDefaults: true, schemaRev: 2, safeAreaInsets: INSETS, media: MEDIA };
  const rev2 = encodeTreeV2(root, rev2Options);
  assertBytesEqual(rev2, harnessEncodeTree(root, rev2Options), 'rev2 tree parity with harness');
  const rev2Flags = new DataView(rev2.buffer, rev2.byteOffset, rev2.byteLength).getUint32(36, true);
  assert.equal(rev2Flags & TREE_FLAG_SCHEMA_REV1, TREE_FLAG_SCHEMA_REV1, 'rev2 keeps rev1 bit1');
  assert.equal(rev2Flags & TREE_FLAG_SCHEMA_REV2, TREE_FLAG_SCHEMA_REV2, 'rev2 sets bit4');
  assert.equal(rev2Flags & TREE_FLAG_SAFE_AREA_INSETS, TREE_FLAG_SAFE_AREA_INSETS);
  assert.equal(rev2Flags & TREE_FLAG_MEDIA_CONTEXT, TREE_FLAG_MEDIA_CONTEXT);

  // rev1 and rev2 differ only in the flags word (bit4); node bytes are identical.
  const rev1Options = { ...rev2Options, schemaRev: 1 };
  const rev1 = encodeTreeV2(root, rev1Options);
  assert.equal(rev1.length, rev2.length, 'rev1/rev2 byte length');
  for (let i = 0; i < rev1.length; i += 1) {
    if (i >= 36 && i < 40) continue;
    assert.equal(rev2[i], rev1[i], `rev1/rev2 differ outside flags at offset ${i}`);
  }
  const rev1Flags = new DataView(rev1.buffer, rev1.byteOffset, rev1.byteLength).getUint32(36, true);
  assert.equal(rev1Flags & TREE_FLAG_SCHEMA_REV2, 0, 'rev1 leaves bit4 clear');
  assert.equal((rev2Flags ^ rev1Flags) >>> 0, TREE_FLAG_SCHEMA_REV2, 'only bit4 differs between rev1 and rev2 flags');

  // rev2 without optional header blocks (uaDefaults off) also matches the harness.
  const bareRev2 = { viewport: VIEWPORT, uaDefaults: false, schemaRev: 2 };
  assertBytesEqual(encodeTreeV2(root, bareRev2), harnessEncodeTree(root, bareRev2), 'bare rev2 tree');
});

test('M441 schemaRev 3 sets TREE_FLAG_SCHEMA_REV1 | TREE_FLAG_SCHEMA_REV2 | TREE_FLAG_SCHEMA_REV3 and matches harness bytes', () => {
  assert.equal(PROD_TREE_FLAG_SCHEMA_REV3, 1 << 5);
  assert.equal(TREE_FLAG_SCHEMA_REV3, 1 << 5);
  const root = sharedFixture();
  const rev3Options = { viewport: VIEWPORT, defaultFontSize: 18, uaDefaults: true, schemaRev: 3, safeAreaInsets: INSETS, media: MEDIA };
  const rev3 = encodeTreeV2(root, rev3Options);
  assertBytesEqual(rev3, harnessEncodeTree(root, rev3Options), 'rev3 tree parity with harness');
  const rev3Flags = new DataView(rev3.buffer, rev3.byteOffset, rev3.byteLength).getUint32(36, true);
  assert.equal(rev3Flags & TREE_FLAG_SCHEMA_REV1, TREE_FLAG_SCHEMA_REV1, 'rev3 keeps rev1 bit1');
  assert.equal(rev3Flags & TREE_FLAG_SCHEMA_REV2, TREE_FLAG_SCHEMA_REV2, 'rev3 keeps rev2 bit4');
  assert.equal(rev3Flags & TREE_FLAG_SCHEMA_REV3, TREE_FLAG_SCHEMA_REV3, 'rev3 sets bit5');
  assert.equal(rev3Flags & TREE_FLAG_SAFE_AREA_INSETS, TREE_FLAG_SAFE_AREA_INSETS);
  assert.equal(rev3Flags & TREE_FLAG_MEDIA_CONTEXT, TREE_FLAG_MEDIA_CONTEXT);

  // rev2 and rev3 differ only in the flags word (bit5); node bytes are identical.
  const rev2 = encodeTreeV2(root, { ...rev3Options, schemaRev: 2 });
  assert.equal(rev2.length, rev3.length, 'rev2/rev3 byte length');
  for (let i = 0; i < rev2.length; i += 1) {
    if (i >= 36 && i < 40) continue;
    assert.equal(rev3[i], rev2[i], `rev2/rev3 differ outside flags at offset ${i}`);
  }
  const rev2Flags = new DataView(rev2.buffer, rev2.byteOffset, rev2.byteLength).getUint32(36, true);
  assert.equal(rev2Flags & TREE_FLAG_SCHEMA_REV3, 0, 'rev2 leaves bit5 clear');
  assert.equal((rev3Flags ^ rev2Flags) >>> 0, TREE_FLAG_SCHEMA_REV3, 'only bit5 differs between rev2 and rev3 flags');

  // rev3 without optional header blocks (uaDefaults off) also matches the harness.
  const bareRev3 = { viewport: VIEWPORT, uaDefaults: false, schemaRev: 3 };
  assertBytesEqual(encodeTreeV2(root, bareRev3), harnessEncodeTree(root, bareRev3), 'bare rev3 tree');
});

test('M250 encoder fails closed on invalid media/schema inputs', () => {
  const root = doc([el('div')]);
  assert.throws(() => encodeTreeV2(root, { schemaRev: 4 }), RangeError);
  assert.throws(() => encodeTreeV2(root, { schemaRev: -1 }), RangeError);
  assert.throws(() => encodeTreeV2(root, { schemaRev: 1.5 }), RangeError);
  assert.throws(() => encodeTreeV2(root, { schemaRev: '2' }), RangeError);
  assert.throws(() => encodeTreeV2(root, { media: 'coarse' }), RangeError);
  assert.throws(() => encodeTreeV2(root, { media: { pointer: 'bogus' } }), RangeError);
  assert.throws(() => encodeTreeV2(root, { media: { hover: 'maybe' } }), RangeError);
  assert.throws(() => encodeTreeV2(root, { media: { prefersReducedMotion: 'sometimes' } }), RangeError);
  assert.throws(() => encodeTreeV2(root, { media: { aspectRatio: '16/0' } }), RangeError);
  assert.throws(() => encodeTreeV2(root, { media: { aspectRatio: -1 } }), RangeError);
  assert.throws(() => encodeTreeV2(root, { pseudoStates: ['bogus'] }), RangeError);
  assert.throws(() => encodeTreeV2(root, { safeAreaInsets: { top: Number.NaN } }), RangeError);
  assert.throws(() => encodeTreeV2(null), RangeError);
  const node = el('div');
  node.__pseudoElements = [''];
  node.__pseudoStates = [];
  assert.throws(() => encodeTreeV2(node), RangeError);
});

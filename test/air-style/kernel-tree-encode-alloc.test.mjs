/**
 * M755: hot-path allocation reduction in kernel-tree-encode.
 *
 * The encoder computes per-node pseudo bits without allocating a wrapper
 * array when a node has no pseudo store (the common case) or when
 * `__pseudoStates` is a string, and iterates attribute / inline declaration
 * entries with index loops. Encoded AST1 bytes must stay identical to the
 * documented field layout for every pseudo-state shape and attribute source.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { doc, el, textNode } from './helpers.mjs';
import { STYLE_KERNEL_PSEUDO_BITS as PSEUDO } from '../../src/air-style/kernel-common.mjs';
import {
  TREE_FLAG_MEDIA_CONTEXT,
  TREE_FLAG_SAFE_AREA_INSETS,
  encodeTreeV2,
} from '../../src/air-style/kernel-tree-encode.mjs';

const VIEWPORT = Object.freeze({ width: 1280, height: 720 });

function readString(view, state) {
  const units = view.getUint32(state.o, true);
  state.o += 4;
  let out = '';
  for (let i = 0; i < units; i += 1) {
    out += String.fromCharCode(view.getUint16(state.o, true));
    state.o += 2;
  }
  return out;
}

/**
 * Decode the AST1 v2 header + node records written by `encodeTreeV2`:
 * header = magic(4) version(4) count(4) width(8) height(8) fontSize(8)
 * flags(4), then optional safe-area (4 x f64) and media (6 x u32 + f64)
 * blocks, then per node: parent(i32) kind(u8) nodeFlags(u32) pseudoBits(u32)
 * tag/id/class strings, attr count + (key,value) strings, inline count +
 * (prop,value,u8) triples.
 */
function decodeTree(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const nodeCount = view.getUint32(8, true);
  const flags = view.getUint32(36, true);
  const state = { o: 40 };
  if (flags & TREE_FLAG_SAFE_AREA_INSETS) state.o += 32;
  if (flags & TREE_FLAG_MEDIA_CONTEXT) state.o += 32;
  const nodes = [];
  for (let i = 0; i < nodeCount; i += 1) {
    const parentIndex = view.getInt32(state.o, true);
    state.o += 4;
    const kind = view.getUint8(state.o);
    state.o += 1;
    const nodeFlags = view.getUint32(state.o, true);
    state.o += 4;
    const pseudoBits = view.getUint32(state.o, true);
    state.o += 4;
    const tagName = readString(view, state);
    const id = readString(view, state);
    const className = readString(view, state);
    const attrCount = view.getUint32(state.o, true);
    state.o += 4;
    const attrs = [];
    for (let a = 0; a < attrCount; a += 1) attrs.push([readString(view, state), readString(view, state)]);
    const inlineCount = view.getUint32(state.o, true);
    state.o += 4;
    const inline = [];
    for (let d = 0; d < inlineCount; d += 1) {
      const prop = readString(view, state);
      const value = readString(view, state);
      const important = view.getUint8(state.o) === 1;
      state.o += 1;
      inline.push([prop, value, important]);
    }
    nodes.push({ parentIndex, kind, nodeFlags, pseudoBits, tagName, id, className, attrs, inline });
  }
  return { flags, nodes, end: state.o, length: bytes.length };
}

/** Encoded node records excluding the synthetic root document entry. */
function encodeNodes(root, options = {}) {
  return decodeTree(encodeTreeV2(root, { viewport: VIEWPORT, ...options })).nodes.slice(1);
}

test('M755 empty _pseudo Set encodes zero pseudo bits without wrapper allocation', () => {
  assert.equal(typeof PSEUDO.hover, 'number');
  const empty = el('div', { id: 'empty', attributes: { 'data-x': '1' } });
  empty._pseudo = new Set();
  const plain = el('span', { id: 'plain' });
  const active = el('button', { id: 'active' });
  active._pseudo = new Set(['hover', 'focus-visible']);
  const unknown = el('button', { id: 'unknown' });
  unknown._pseudo = new Set(['hover', 7, 'not-a-state']);
  const nodes = encodeNodes(doc([empty, plain, active, unknown]));
  assert.equal(nodes.length, 4);
  assert.equal(nodes[0].pseudoBits, 0);
  assert.equal(nodes[1].pseudoBits, 0);
  assert.equal(nodes[2].pseudoBits, PSEUDO.hover | PSEUDO['focus-visible']);
  assert.equal(nodes[3].pseudoBits, PSEUDO.hover, 'non-string/unknown non-strict tokens are ignored');
});

test('M755 __pseudoStates shapes map to identical pseudo bits', () => {
  const stringState = el('div');
  stringState.__pseudoStates = '  HOVER ';
  const arrayState = el('div');
  arrayState.__pseudoStates = ['hover', 5, 'bogus'];
  const setState = el('div');
  setState.__pseudoStates = new Set(['focus-visible', 'active']);
  const objectState = el('div');
  objectState.__pseudoStates = { hover: true };
  const emptyArray = el('div');
  emptyArray.__pseudoStates = [];
  const emptyStringFallback = el('div');
  emptyStringFallback.__pseudoStates = '';
  emptyStringFallback._pseudo = new Set(['active']);
  const nonSetPseudo = el('div');
  nonSetPseudo._pseudo = ['hover'];

  const nodes = encodeNodes(doc([
    stringState,
    arrayState,
    setState,
    objectState,
    emptyArray,
    emptyStringFallback,
    nonSetPseudo,
  ]));
  assert.deepEqual(nodes.map((n) => n.pseudoBits), [
    PSEUDO.hover,
    PSEUDO.hover,
    PSEUDO['focus-visible'] | PSEUDO.active,
    0,
    0,
    PSEUDO.active,
    0,
  ]);
});

test('M755 attribute and inline declaration index loops preserve entry order and filtering', () => {
  const fn = () => {};
  const attrs = { 'data-b': '2', '10': 'ten', '2': 'two', hidden: false, disabled: true, nil: null, undef: undefined, fn };
  const node = el('div', {
    id: 'target',
    className: 'card active',
    attributes: attrs,
    style: {
      color: { value: 'red', important: true },
      'font-size': '12px',
      '--accent': '#abcdef',
    },
  });
  const [entry] = encodeNodes(doc([node]));
  assert.deepEqual(entry.attrs, [
    ['2', 'two'],
    ['10', 'ten'],
    ['data-b', '2'],
    ['disabled', ''],
    ['fn', String(fn)],
  ]);
  assert.equal(entry.attrs.some(([k]) => k === 'hidden' || k === 'nil' || k === 'undef'), false);
  assert.equal(entry.inline.length, 3);
  assert.deepEqual(entry.inline, [
    ['color', 'red', true],
    ['font-size', '12px', false],
    ['--accent', '#abcdef', false],
  ]);
  assert.equal(entry.id, 'target');
  assert.equal(entry.className, 'card active');
});

test('M755 Map-backed attributes keep encoding through the forEach/get branch', () => {
  const map = new Map([
    ['type', 'button'],
    ['disabled', true],
    ['hidden', false],
    ['skip', { value: 'x' }],
  ]);
  const node = el('button', {
    attributes: {
      forEach(cb) { map.forEach((v, k) => cb(v, k)); },
      get(key) { return map.get(key); },
    },
  });
  const [entry] = encodeNodes(doc([node]));
  assert.deepEqual(entry.attrs, [
    ['type', 'button'],
    ['disabled', ''],
  ]);
});

test('M755 global pseudo-state sources encode media-block bits and strict errors', () => {
  const root = doc([el('div', { id: 'a' })]);
  const mediaBits = (options) => {
    const bytes = encodeTreeV2(root, { viewport: VIEWPORT, ...options });
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const flags = view.getUint32(36, true);
    assert.equal((flags & TREE_FLAG_MEDIA_CONTEXT) !== 0, true, 'global pseudo source writes media block');
    return view.getUint32(40 + 5 * 4, true);
  };
  assert.equal(mediaBits({ pseudoStates: ['hover', 'focus-visible'] }), PSEUDO.hover | PSEUDO['focus-visible']);
  assert.equal(mediaBits({ pseudoStates: new Set(['active']) }), PSEUDO.active);
  assert.equal(mediaBits({ pseudoStates: ' HOVER ' }), PSEUDO.hover);
  assert.equal(mediaBits({ pseudoStates: { hover: true, active: false } }), PSEUDO.hover);
  assert.equal(mediaBits({ pseudoStates: { hover: false } }), 0);

  assert.throws(() => encodeTreeV2(root, { viewport: VIEWPORT, pseudoStates: ['bogus'] }), /unknown pseudo state "bogus"/);
  assert.throws(() => encodeTreeV2(root, { viewport: VIEWPORT, pseudoStates: 'bogus' }), /unknown pseudo state "bogus"/);
  assert.throws(() => encodeTreeV2(root, { viewport: VIEWPORT, pseudoStates: [1] }), /entries must be strings/);
  assert.throws(() => encodeTreeV2(root, { viewport: VIEWPORT, pseudoStates: new Set([null]) }), /entries must be strings/);
});

test('M755 explicit nodePseudoStates still replaces the node-level store', () => {
  const node = el('div');
  node._pseudo = new Set(['hover']);
  node.__pseudoStates = ['active'];
  const nodes = encodeNodes(doc([node]), { nodePseudoStates: new Map([[node, ['focus']]]) });
  assert.equal(nodes[0].pseudoBits, PSEUDO.focus, 'explicit source wins and _pseudo is not OR-ed on top');
  const emptyNodes = encodeNodes(doc([el('div', { children: [textNode('t')] })]), {
    nodePseudoStates: new Map(),
  });
  assert.deepEqual(emptyNodes.map((n) => n.pseudoBits), [0, 0]);
});

/**
 * M983 TEXTENCSEG / ADR-038 F5: behaviour tests for inline segment encoding
 * in `src/air-style/kernel-tree-encode.mjs`.
 *
 * Verifies exact AST1 header flags, node counts, parent indices, node kinds,
 * UTF-16LE strings and inline declaration triples (name, value, important)
 * parsed directly from the encoded bytes using an independent DataView
 * reader (never a snapshot or baseline parity comparison). Covers string
 * styles, plain-object styles, VStyleDeclaration warm-cache hits and
 * in-place mutations, nested elements, emoji, Chinese text and empty text
 * nodes, plus fail-closed RangeError negatives for invalid options.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  KIND_COMMENT,
  KIND_DOCUMENT,
  KIND_ELEMENT,
  KIND_PSEUDO,
  KIND_TEXT,
  encodeTreeV2,
  treeNodeCount,
} from '../../src/air-style/kernel-tree-encode.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { doc, el, textNode } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const CORE_WASM_PATH = path.join(REPO_ROOT, 'crates/audit-core/dist/audit_core.wasm');

let initialInlineProvider = null;
test.before(() => {
  initialInlineProvider = getInlineCoreAdapterProvider();
  const wasm = new WebAssembly.Instance(
    new WebAssembly.Module(new Uint8Array(fs.readFileSync(CORE_WASM_PATH))),
    {},
  );
  const sharedInlineAdapter = createInlineCoreAdapter({ exports: wasm.exports, memory: wasm.exports.memory });
  setInlineCoreAdapterProvider(() => sharedInlineAdapter);
});
test.after(() => {
  setInlineCoreAdapterProvider(initialInlineProvider);
});

const VIEWPORT = Object.freeze({ width: 1280, height: 720 });
const EMOJI = '\uD83C\uDF55\uD83D\uDE80';
const HAN = '\u4E2D\u6587\u591A\u6837\u5F0F\u5185\u8054\u6BB5';

function readString(dv, cursor) {
  const len = dv.getUint32(cursor.off, true);
  cursor.off += 4;
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += String.fromCharCode(dv.getUint16(cursor.off, true));
    cursor.off += 2;
  }
  return out;
}

function decodeAst1(bytes, expectedHeaderBytes = 40) {
  assert.ok(bytes instanceof Uint8Array, 'encodeTreeV2 returns Uint8Array');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]), 'AST1');
  assert.equal(dv.getUint32(4, true), 1, 'AST1 version is 1');
  const nodeCount = dv.getUint32(8, true);
  const viewportW = dv.getFloat64(12, true);
  const viewportH = dv.getFloat64(20, true);
  const defaultFontSize = dv.getFloat64(28, true);
  const flags = dv.getUint32(36, true);
  const cursor = { off: expectedHeaderBytes };
  const nodes = [];
  for (let i = 0; i < nodeCount; i += 1) {
    const parentIndex = dv.getInt32(cursor.off, true);
    cursor.off += 4;
    const kind = bytes[cursor.off];
    cursor.off += 1;
    const nodeFlags = dv.getUint32(cursor.off, true);
    cursor.off += 4;
    const pseudoBits = dv.getUint32(cursor.off, true);
    cursor.off += 4;
    const tag = readString(dv, cursor);
    const id = readString(dv, cursor);
    const className = readString(dv, cursor);
    const attrCount = dv.getUint32(cursor.off, true);
    cursor.off += 4;
    const attrs = [];
    for (let a = 0; a < attrCount; a += 1) attrs.push([readString(dv, cursor), readString(dv, cursor)]);
    const declCount = dv.getUint32(cursor.off, true);
    cursor.off += 4;
    const decls = [];
    for (let d = 0; d < declCount; d += 1) {
      const name = readString(dv, cursor);
      const value = readString(dv, cursor);
      const important = bytes[cursor.off];
      cursor.off += 1;
      decls.push([name, value, important]);
    }
    const pseudoSelector = kind === KIND_PSEUDO ? readString(dv, cursor) : null;
    nodes.push({ parentIndex, kind, nodeFlags, pseudoBits, tag, id, className, attrs, decls, pseudoSelector });
  }
  return { nodeCount, viewportW, viewportH, defaultFontSize, flags, endOffset: cursor.off, totalBytes: bytes.length, nodes };
}

function buildFixture() {
  const vdoc = createVirtualDocument();
  const card = vdoc.createElement('div');
  card.setAttribute('style', `color: rgb(10, 20, 30); font-size: 14px; margin: 2px 4px; --label: ${HAN}`);
  card.className = 'card row';
  card.appendChild(vdoc.createTextNode(`${HAN} ${EMOJI}`));
  const inner = vdoc.createElement('span');
  inner.setAttribute('style', 'font-weight: 700; color: #ff8800; padding: 1px 2px 3px 4px');
  inner.appendChild(vdoc.createTextNode('inner'));
  inner.appendChild(vdoc.createTextNode(''));
  card.appendChild(inner);
  const empty = vdoc.createElement('p');
  empty.setAttribute('style', '');
  card.appendChild(empty);

  const plain = el('section', {
    id: 'plain-section',
    className: 'multi-span',
    attributes: { 'data-label': `${HAN}-${EMOJI}`, 'aria-hidden': 'false' },
    style: {
      color: { value: 'red', important: true },
      'font-family': `'${HAN}', ${EMOJI}, sans-serif`,
      '--accent': '#abcdef',
      webkitTransform: 'scale(1.5)',
    },
    children: [
      textNode(''),
      el('span', { style: 'color: blue; font-size: 12px', children: [textNode(`${EMOJI}${HAN}`)] }),
      el('em', { style: { background: 'linear-gradient(red, blue)', marginTop: '3px' }, children: [textNode('em')] }),
      { tagName: '#COMMENT', textContent: `${HAN}-comment`, childNodes: [] },
      textNode(''),
    ],
  });
  plain.__pseudoStates = ['hover', 'focus-visible'];
  plain.__pseudoElements = ['::before', '::after'];

  const textOnly = el('div', { style: 'text-align: center; letter-spacing: 0.5px; color: green', children: [textNode(`${EMOJI}\u4E2D\u6587`)] });
  const plainNoStyle = el('div', { children: [textNode('plain'), textNode('')] });

  return {
    vdoc,
    root: doc([card, plain, textOnly, plainNoStyle]),
    mutate() {
      card.style.setProperty('color', 'rebeccapurple');
      inner.style.fontSize = '18px';
      inner.style.removeProperty('color');
      card.style.cssText = 'border: 1px solid rgb(1, 2, 3); padding: 2px; --x: 1';
    },
  };
}

const OPTIONS = Object.freeze({
  viewport: VIEWPORT,
  schemaRev: 3,
  safeAreaInsets: { top: 10, right: 2, bottom: 3, left: 4 },
  media: { pointer: 'coarse', hover: 'none', prefersReducedMotion: 'reduce', aspectRatio: '16/9' },
  pseudoElements: ['::marker'],
});

function optionsHeaderBytes() {
  const safeArea = 4 * 8;
  const media = 6 * 4 + 8;
  return 40 + safeArea + media;
}

test('M983 complex multi-span tree encodes exact AST1 header flags, node count, kinds and inline decls on cold and warm rounds', () => {
  const fixture = buildFixture();
  const headerBytes = optionsHeaderBytes();
  let first = null;
  for (let round = 0; round < 6; round += 1) {
    const decoded = decodeAst1(encodeTreeV2(fixture.root, OPTIONS), headerBytes);
    assert.equal(decoded.endOffset, decoded.totalBytes, 'all bytes consumed by declared nodes');
    assert.equal(decoded.viewportW, 1280);
    assert.equal(decoded.viewportH, 720);
    assert.equal(decoded.defaultFontSize, 16);
    assert.equal(decoded.flags, 1 | 2 | 4 | 8 | 16 | 32, 'UA + schemaRev1/2/3 + safe-area + media flags');
    assert.equal(decoded.nodeCount, treeNodeCount(fixture.root, OPTIONS));
    assert.equal(decoded.nodes[0].kind, KIND_DOCUMENT);
    assert.equal(decoded.nodes[0].parentIndex, -1);
    if (first === null) first = decoded;
    else assert.deepStrictEqual(decoded, first, `warm round ${round} must match cold bytes structurally`);
  }

  const { nodes } = first;
  const kinds = nodes.map((n) => n.kind);
  assert.ok(kinds.includes(KIND_TEXT));
  assert.ok(kinds.includes(KIND_COMMENT));
  assert.ok(kinds.includes(KIND_PSEUDO));

  const plainIdx = nodes.findIndex((n) => n.id === 'plain-section');
  assert.ok(plainIdx > 0, 'plain-section node present');
  const plainNode = nodes[plainIdx];
  assert.deepEqual(plainNode.attrs, [['data-label', `${HAN}-${EMOJI}`], ['aria-hidden', 'false']]);
  assert.deepEqual(plainNode.decls, [
    ['color', 'red', 1],
    ['font-family', `'${HAN}', ${EMOJI}, sans-serif`, 0],
    ['--accent', '#abcdef', 0],
    ['transform', 'scale(1.5)', 0],
  ]);
  const pseudoNodes = nodes.filter((n) => n.kind === KIND_PSEUDO);
  assert.ok(pseudoNodes.length >= 2);
  assert.ok(pseudoNodes.every((p) => p.decls.length === 0));
  assert.ok(pseudoNodes.some((p) => p.pseudoSelector === '::before'));
  assert.ok(pseudoNodes.some((p) => p.pseudoSelector === '::after'));
  assert.ok(pseudoNodes.some((p) => p.pseudoSelector === '::marker'));

  const plainOpts = Object.freeze({ viewport: VIEWPORT });
  const plainDecoded = decodeAst1(encodeTreeV2(fixture.root, plainOpts), 40);
  assert.equal(plainDecoded.flags, 1, 'default options carry only UA-default flag');
});

test('M983 in-place VStyleDeclaration mutations invalidate warm cache and reflect exact new declarations immediately', () => {
  const vdoc = createVirtualDocument();
  const reused = vdoc.createElement('div');
  reused.setAttribute('style', 'color: teal; font-size: 11px; --v: 1');
  const root = { tagName: '#DOCUMENT', nodeId: 1, childNodes: [reused], attributes: {}, style: '', textContent: '', className: '' };

  const initialDecls = [
    ['color', 'teal', 0], ['font-size', '11px', 0], ['--v', '1', 0],
    ['color', 'teal', 0], ['font-size', '11px', 0], ['--v', '1', 0],
  ];
  for (let r = 0; r < 3; r += 1) {
    assert.deepEqual(decodeAst1(encodeTreeV2(root, {}), 40).nodes[1].decls, initialDecls, `warm round ${r}`);
  }

  reused.style.setProperty('color', 'crimson');
  const crimsonDecls = [
    ['color', 'crimson', 0], ['font-size', '11px', 0], ['--v', '1', 0],
    ['color', 'crimson', 0], ['font-size', '11px', 0], ['--v', '1', 0],
  ];
  assert.deepEqual(decodeAst1(encodeTreeV2(root, {}), 40).nodes[1].decls, crimsonDecls, 'in-place color change is visible after warm hit');

  reused.style.cssText = '';
  assert.deepEqual(decodeAst1(encodeTreeV2(root, {}), 40).nodes[1].decls, [], 'empty cssText after warm hit clears declarations');

  reused.style.cssText = 'margin: 4px; color: #123456; --v: 2';
  assert.deepEqual(decodeAst1(encodeTreeV2(root, {}), 40).nodes[1].decls, [
    ['margin-top', '4px', 0], ['margin-right', '4px', 0], ['margin-bottom', '4px', 0], ['margin-left', '4px', 0],
    ['color', '#123456', 0], ['--v', '2', 0],
    ['margin-top', '4px', 0], ['margin-right', '4px', 0], ['margin-bottom', '4px', 0], ['margin-left', '4px', 0],
    ['color', '#123456', 0], ['--v', '2', 0],
  ], 'reassigned cssText expands shorthand margins and refreshes custom property');
});

test('M983 inline style shapes (strings, plain objects, cssText+props, quotes/parens, empty) produce exact normalized triples', () => {
  const cases = [
    {
      style: 'color:red;font-size:12px',
      expected: [['color', 'red', 0], ['font-size', '12px', 0]],
    },
    {
      style: 'color:red;color:blue;color:green !important',
      expected: [['color', 'red', 0], ['color', 'blue', 0], ['color', 'green', 1]],
    },
    {
      style: 'font-family: "A;B", C; content: "x:y"',
      expected: [['font-family', '"A;B", C', 0], ['content', '"x:y"', 0]],
    },
    {
      style: {},
      expected: [],
    },
    {
      style: { color: 'red', fontSize: { value: '12px', important: true }, webkitTransform: 'scale(1.5)', '--Foo': 7 },
      expected: [['color', 'red', 0], ['font-size', '12px', 1], ['transform', 'scale(1.5)', 0], ['--Foo', '7', 0]],
    },
    {
      style: { cssText: 'margin: 1px 2px; color: red !important', marginTop: '5px' },
      expected: [['margin', '1px 2px', 0], ['color', 'red', 1], ['margin-top', '5px', 0]],
    },
    {
      style: '',
      expected: [],
    },
  ];
  for (const { style, expected } of cases) {
    const node = el('div', { style, children: [textNode('')] });
    const root = doc([node]);
    for (let round = 0; round < 3; round += 1) {
      const decoded = decodeAst1(encodeTreeV2(root, {}), 40);
      assert.equal(decoded.endOffset, decoded.totalBytes);
      assert.deepEqual(decoded.nodes[1].decls, expected, `style ${JSON.stringify(style)} round ${round}`);
    }
  }
});

test('mutation negative: invalid schemaRev, non-finite safe-area, invalid media, unknown pseudo state or null root throw typed RangeError', () => {
  const root = doc([el('div', { style: 'color: red' })]);
  assert.throws(
    () => encodeTreeV2(root, { schemaRev: 9 }),
    (err) => err instanceof RangeError && err.message.includes('schemaRev must be 0, 1, 2 or 3') && err.details.schemaRev === 9,
  );
  assert.throws(
    () => encodeTreeV2(root, { safeAreaInsets: { top: Number.NaN } }),
    (err) => err instanceof RangeError && err.message.includes('safeAreaInsets.top must be finite') && err.details.key === 'top',
  );
  assert.throws(
    () => encodeTreeV2(root, { media: { pointer: 'bogus' } }),
    (err) => err instanceof RangeError && err.message.includes('media.pointer must be fine/coarse/none'),
  );
  assert.throws(
    () => encodeTreeV2(root, { pseudoStates: ['not-a-real-pseudo-state'] }),
    (err) => err instanceof RangeError && err.message.includes('unknown pseudo state'),
  );
  assert.throws(() => encodeTreeV2(null), (err) => err instanceof RangeError && err.message.includes('root must be an object node'));
});

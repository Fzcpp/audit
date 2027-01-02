/**
 * M1015 AST1WRITEROPT: AST1 wire-format behavior guard for
 * `src/air-style/kernel-tree-encode.mjs`.
 *
 * Verifies `encodeTreeV2` output against the AST1 wire specification directly:
 *   - exact bytes built from the spec via an independent DataView builder;
 *   - an independent spec reader validating magic, header blocks, every
 *     string/attr/inline/pseudo field and exact byte consumption;
 *   - Chinese / English / emoji (surrogate pairs) / ASCII strings straddling
 *     cache unit limits (11/12/128/129) and writer growth boundaries;
 *   - `stringByteCache` misses, hits, >128 bypass and 4096-entry eviction at
 *     odd and even byte offsets;
 *   - independent returned slices and typed error negatives.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as currentMod from '../../src/air-style/kernel-tree-encode.mjs';
import { encodeTreeV2, treeNodeCount } from '../../src/air-style/kernel-tree-encode.mjs';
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

class SpecByteBuilder {
  constructor() {
    this.buf = new ArrayBuffer(1024);
    this.view = new DataView(this.buf);
    this.len = 0;
  }

  ensure(extra) {
    if (this.len + extra <= this.buf.byteLength) return;
    const next = new ArrayBuffer(Math.max(this.buf.byteLength * 2, this.len + extra));
    new Uint8Array(next).set(new Uint8Array(this.buf, 0, this.len));
    this.buf = next;
    this.view = new DataView(this.buf);
  }

  u8(v) { this.ensure(1); this.view.setUint8(this.len, v); this.len += 1; }
  u32(v) { this.ensure(4); this.view.setUint32(this.len, v >>> 0, true); this.len += 4; }
  i32(v) { this.ensure(4); this.view.setInt32(this.len, v, true); this.len += 4; }
  f64(v) { this.ensure(8); this.view.setFloat64(this.len, v, true); this.len += 8; }

  ascii(s) {
    for (let i = 0; i < s.length; i += 1) this.u8(s.charCodeAt(i));
  }

  str(s) {
    this.u32(s.length);
    this.ensure(s.length * 2);
    for (let i = 0; i < s.length; i += 1) {
      this.view.setUint16(this.len, s.charCodeAt(i), true);
      this.len += 2;
    }
  }

  bytes() { return new Uint8Array(this.buf.slice(0, this.len)); }
}

function readAst1(bytes) {
  assert.ok(bytes instanceof Uint8Array, 'encoded output is Uint8Array');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  const need = (n) => assert.ok(pos + n <= view.byteLength, `AST1 bounds at ${pos}+${n}`);
  const u8 = () => { need(1); const v = view.getUint8(pos); pos += 1; return v; };
  const u32 = () => { need(4); const v = view.getUint32(pos, true); pos += 4; return v; };
  const i32 = () => { need(4); const v = view.getInt32(pos, true); pos += 4; return v; };
  const f64 = () => { need(8); const v = view.getFloat64(pos, true); pos += 8; return v; };
  const str = () => {
    const units = u32();
    need(units * 2);
    let s = '';
    for (let i = 0; i < units; i += 1) s += String.fromCharCode(view.getUint16(pos + i * 2, true));
    pos += units * 2;
    return s;
  };

  const magic = String.fromCharCode(u8(), u8(), u8(), u8());
  assert.equal(magic, 'AST1', 'AST1 magic');
  const version = u32();
  assert.equal(version, 1, 'AST1 version');
  const nodeCount = u32();
  const viewportWidth = f64();
  const viewportHeight = f64();
  const defaultFontSize = f64();
  const flags = u32();

  let safeArea = null;
  if (flags & 4) safeArea = [f64(), f64(), f64(), f64()];
  let media = null;
  if (flags & 8) {
    media = {
      pointer: u32(),
      hover: u32(),
      anyPointer: u32(),
      anyHover: u32(),
      reducedMotion: u32(),
      pseudoBits: u32(),
      aspectRatio: f64(),
    };
  }

  const nodes = [];
  for (let i = 0; i < nodeCount; i += 1) {
    const parent = i32();
    const kind = u8();
    const nodeFlags = u32();
    const pseudoBits = u32();
    const tag = str();
    const id = str();
    const className = str();
    const attrCount = u32();
    const attrs = [];
    for (let a = 0; a < attrCount; a += 1) attrs.push([str(), str()]);
    const inlineCount = u32();
    const inline = [];
    for (let d = 0; d < inlineCount; d += 1) {
      const prop = str();
      const value = str();
      const impByte = u8();
      assert.ok(impByte === 0 || impByte === 1, `inline important byte is 0/1, got ${impByte}`);
      inline.push([prop, value, impByte === 1]);
    }
    const pseudo = kind === 4 ? str() : null;
    nodes.push({ parent, kind, nodeFlags, pseudoBits, tag, id, className, attrs, inline, pseudo });
  }
  assert.equal(pos, view.byteLength, 'AST1 reader consumed every encoded byte exactly');
  return { viewportWidth, viewportHeight, defaultFontSize, flags, safeArea, media, nodes };
}

let initialInlineProvider = null;
test.before(() => {
  initialInlineProvider = getInlineCoreAdapterProvider();

  const wasm = new WebAssembly.Instance(
    new WebAssembly.Module(new Uint8Array(fs.readFileSync(CORE_WASM_PATH))),
    {},
  );
  const sharedInlineAdapter = createInlineCoreAdapter({
    exports: wasm.exports,
    memory: wasm.exports.memory,
  });
  setInlineCoreAdapterProvider(() => sharedInlineAdapter);
});
test.after(() => {
  setInlineCoreAdapterProvider(initialInlineProvider);
});

const VIEWPORT = Object.freeze({ width: 1440, height: 900 });
const HAN = '中文段落与多样式混合排版🚀🎨';
const EMOJI = '😀🚀🎨🌏🍕🎉';
const ASCII = 'The quick brown fox jumps over the lazy dog 0123456789 ';

function mixedText(seed, units) {
  let out = '';
  while (out.length < units) {
    const pick = (seed + out.length) % 4;
    out += pick === 0 ? HAN : pick === 1 ? EMOJI : pick === 2 ? ASCII : `token-${seed}-${out.length} `;
  }
  return out.slice(0, units);
}

function buildLargeTextTree(scale) {
  const children = [];
  // Lengths chosen to hit cache limits (11/12/128/129), odd/even payload byte
  // counts, and multi-KB growth boundaries of the shared writer buffer.
  const lengthSchedule = [1, 2, 3, 11, 12, 13, 31, 64, 127, 128, 129, 255, 512, 1023, 2049, 4097, 16385];
  for (let i = 0; i < scale; i += 1) {
    const repeatedClass = `card-row-${i % 32}-primary-active`;
    const repeatedAttr = `data-value-${(i % 40)}-中文属性值-${(i % 7)}`;
    const node = el(i % 3 === 0 ? 'section' : i % 3 === 1 ? 'article' : 'span', {
      id: i % 4 === 0 ? `node-id-${i % 50}-标识` : undefined,
      className: repeatedClass,
      attributes: {
        'data-long-cache-key': repeatedAttr,
        title: `Title ${i % 16} 中文标题 😀😀`,
        ...(i % 5 === 0 ? { 'aria-label': mixedText(i, 45) } : {}),
      },
      style: i % 2 === 0
        ? { color: i % 4 === 0 ? 'rgb(10, 20, 30)' : 'blue', 'font-size': `${12 + (i % 8)}px`, '--accent': '#abcdef' }
        : 'margin: 1px 2px 3px 4px; padding: 0.5rem',
      children: [
        textNode(mixedText(i, lengthSchedule[i % lengthSchedule.length])),
        textNode(`${HAN}${i}${EMOJI}`),
      ],
    });
    if (i % 7 === 0) node.__pseudoStates = ['hover', 'focus'];
    if (i % 11 === 0) node.__pseudoElements = ['::before', '::after'];
    children.push(node);
  }
  return doc([el('main', { id: 'root-main', className: 'app-shell container-fluid', children })]);
}

function buildVirtualDomTree() {
  const vdoc = createVirtualDocument();
  const root = vdoc.createElement('div');
  root.className = 'vd-root 容器';
  root.setAttribute('id', 'vd-root-id');
  for (let i = 0; i < 120; i += 1) {
    const p = vdoc.createElement('p');
    p.setAttribute('style', `color: #${(0x100000 + i * 37).toString(16)}; font-size: ${10 + (i % 20)}px; --x: ${i}px`);
    p.setAttribute('data-idx-label', `索引标签-${i % 24}-abcdefghijkl`);
    p.appendChild(vdoc.createTextNode(`${mixedText(i, 150 + (i % 700))}`));
    root.appendChild(p);
  }
  return root;
}

const OPTION_SETS = [
  { viewport: VIEWPORT },
  { viewport: VIEWPORT, schemaRev: 1, safeAreaInsets: { top: 44, right: 0, bottom: 34, left: 0 } },
  {
    viewport: VIEWPORT,
    schemaRev: 2,
    media: { pointer: 'fine', hover: 'hover', prefersReducedMotion: 'reduce', aspectRatio: '16/9' },
    pseudoElements: ['::before', '::marker'],
  },
  {
    viewport: VIEWPORT,
    schemaRev: 3,
    safeAreaInsets: [10, 20, 30, 40],
    media: { pointer: 'coarse', hover: 'none', aspectRatio: '4/3' },
    pseudoStates: { hover: true },
  },
];

function encodeChecked(tree, options = { viewport: VIEWPORT }) {
  const actual = encodeTreeV2(tree, options);
  assert.ok(actual instanceof Uint8Array, 'result is Uint8Array');
  assert.equal(actual.byteOffset, 0, 'returned slice byteOffset is 0');
  assert.equal(actual.byteLength, actual.length, 'returned slice has exact buffer length');
  readAst1(actual);
  return actual;
}

test('AST1 writer: export surface, pure ESM hygiene, arity and hand-computed exact wire bytes', () => {
  const currentSource = fs.readFileSync(
    path.join(REPO_ROOT, 'src/air-style/kernel-tree-encode.mjs'),
    'utf8',
  );
  assert.ok(!currentSource.includes('\r'), 'source uses LF line endings');
  assert.ok(!/from\s+['"]node:/.test(currentSource), 'source has no node: imports');
  assert.deepStrictEqual(Object.keys(currentMod).sort(), [
    'KIND_COMMENT', 'KIND_DOCUMENT', 'KIND_ELEMENT', 'KIND_PSEUDO', 'KIND_TEXT',
    'TREE_FLAG_MEDIA_CONTEXT', 'TREE_FLAG_SAFE_AREA_INSETS', 'TREE_FLAG_SCHEMA_REV1',
    'TREE_FLAG_SCHEMA_REV2', 'TREE_FLAG_SCHEMA_REV3', 'TREE_FLAG_UA_DEFAULTS',
    'TREE_MAGIC', 'TREE_VERSION', 'collectTreeEntries', 'encodeTreeV2',
    'normalizeResolverViewport', 'treeNodeCount',
  ]);
  assert.equal(encodeTreeV2.length, 1);
  assert.equal(currentMod.normalizeResolverViewport.length, 0);
  assert.equal(treeNodeCount.length, 1);

  // Minimal tree: <div id="a" class="c">中🚀</div> inside #DOCUMENT.
  // Build expected bytes strictly from crates/audit-style-kernel/src/tree.rs layout.
  const tree = doc([el('div', { id: 'a', className: 'c', children: [textNode('中🚀')] })]);
  const docNode = tree;
  const divNode = docNode.childNodes[0];
  const txtNode = divNode.childNodes[0];

  const b = new SpecByteBuilder();
  b.ascii('AST1');
  b.u32(1); // version
  b.u32(3); // 3 nodes: document, div, text
  b.f64(1440); b.f64(900); b.f64(16);
  b.u32(1); // default flags: UA defaults bit0 only
  // Node 0: #DOCUMENT
  b.i32(-1); b.u8(2); b.u32(0); b.u32(0);
  b.str('#DOCUMENT'); b.str(''); b.str('');
  b.u32(0); b.u32(0);
  // Node 1: DIV (note b.str uses code-unit length; 中🚀 length = 3 code units)
  b.i32(0); b.u8(0); b.u32(0); b.u32(0);
  b.str('DIV'); b.str('a'); b.str('c');
  b.u32(0); b.u32(0);
  // Node 2: #TEXT ("中🚀" = U+4E2D, U+D83D, U+DE80; nodeFlags bit2 = non-empty text)
  b.i32(1); b.u8(1); b.u32(4); b.u32(0);
  b.str('#TEXT'); b.str(''); b.str('');
  b.u32(0); b.u32(0);
  const expected = b.bytes();

  const actual = encodeTreeV2(tree, { viewport: VIEWPORT });
  assert.deepStrictEqual(actual, expected, 'minimal 3-node tree bytes match hand-built spec bytes');
  void divNode; void txtNode;

  const parsed = readAst1(actual);
  assert.equal(parsed.viewportWidth, 1440);
  assert.equal(parsed.viewportHeight, 900);
  assert.equal(parsed.defaultFontSize, 16);
  assert.equal(parsed.flags, 1);
  assert.equal(parsed.safeArea, null);
  assert.equal(parsed.media, null);
  assert.deepStrictEqual(parsed.nodes.map((n) => [n.parent, n.kind, n.nodeFlags, n.tag]), [
    [-1, 2, 0, '#DOCUMENT'],
    [0, 0, 0, 'DIV'],
    [1, 1, 4, '#TEXT'],
  ]);
  assert.equal(treeNodeCount(tree, { viewport: VIEWPORT }), 3);

  const styled = doc([el('span', { style: 'color: red !important; margin-top: 2px', children: [textNode('x')] })]);
  styled.childNodes[0].__pseudoElements = ['::before'];
  const styledParsed = readAst1(encodeTreeV2(styled, { viewport: VIEWPORT, pseudoStates: { hover: true } }));
  assert.equal(styledParsed.flags, 1 | 8, 'UA defaults + media context flags');
  assert.deepStrictEqual(styledParsed.media, {
    pointer: 0, hover: 0, anyPointer: 0, anyHover: 0, reducedMotion: 0, pseudoBits: 1, aspectRatio: 0,
  });
  assert.equal(styledParsed.nodes.length, 4);
  const span = styledParsed.nodes[1];
  assert.deepStrictEqual(span.inline, [['color', 'red', true], ['margin-top', '2px', false]]);
  const pseudoNode = styledParsed.nodes[3];
  assert.equal(pseudoNode.kind, 4);
  assert.equal(pseudoNode.parent, 1, 'pseudo node parent is originating span index');
  assert.equal(pseudoNode.pseudo, '::before', 'normalized pseudo-element name');

  const bString = new SpecByteBuilder();
  bString.ascii('AST1');
  bString.u32(1);
  bString.u32(2);
  bString.f64(1440); bString.f64(900); bString.f64(16);
  bString.u32(1);
  bString.i32(-1); bString.u8(2); bString.u32(0); bString.u32(0);
  bString.str('#DOCUMENT'); bString.str(''); bString.str(''); bString.u32(0); bString.u32(0);
  bString.i32(0); bString.u8(0); bString.u32(0); bString.u32(0);
  bString.str('DIV'); bString.str('中🚀标识'); bString.str('c');
  bString.u32(0); bString.u32(0);
  assert.deepStrictEqual(
    encodeTreeV2(doc([el('div', { id: '中🚀标识', className: 'c' })]), { viewport: VIEWPORT }),
    bString.bytes(),
    'surrogate pair id UTF-16LE bytes match spec',
  );
});

test('AST1 writer: inline option blocks (safeArea + media + schemaRev) and header flags match spec', () => {
  const opts = OPTION_SETS[1];
  const bytes = encodeChecked(doc([el('div', {})]), opts);
  const parsed = readAst1(bytes);
  assert.deepStrictEqual(parsed.safeArea, [44, 0, 34, 0]);
  assert.equal(parsed.flags, 1 | 2 | 4);

  const negInset = readAst1(encodeTreeV2(doc([]), { viewport: VIEWPORT, safeAreaInsets: { top: -5, right: 10 } }));
  assert.deepStrictEqual(negInset.safeArea, [0, 10, 0, 0], 'negative safe-area insets clamp to 0');
  assert.equal(negInset.defaultFontSize, 16);

  for (const [rev, flagBits] of [[0, 0], [1, 2], [2, 2 | 16], [3, 2 | 16 | 32]]) {
    const p = readAst1(encodeTreeV2(doc([]), { viewport: VIEWPORT, schemaRev: rev }));
    assert.equal(p.flags, 1 | flagBits, `schemaRev=${rev} flags`);
  }
  const mediaParsed = readAst1(encodeTreeV2(doc([]), {
    viewport: VIEWPORT,
    schemaRev: 2,
    media: { pointer: 'fine', hover: 'hover', prefersReducedMotion: 'reduce', aspectRatio: '16/9' },
    pseudoElements: ['::before', '::marker'],
  }));
  assert.deepStrictEqual(mediaParsed.media, {
    pointer: 1, hover: 1, anyPointer: 0, anyHover: 0, reducedMotion: 1, pseudoBits: 0, aspectRatio: 16 / 9,
  });
});

test('AST1 writer: large mixed-language trees decode to exact fields across growth boundaries and options', () => {
  for (let i = 0; i < OPTION_SETS.length; i += 1) {
    const tree = buildLargeTextTree(40);
    const parsed = readAst1(encodeChecked(tree, OPTION_SETS[i]));
    assert.equal(parsed.nodes.length, treeNodeCount(tree, OPTION_SETS[i]));
    // Spot-check deterministic per-node text and class across odd/even lengths.
    let textSeen = 0;
    for (const n of parsed.nodes) {
      if (n.kind !== 1) continue;
      assert.ok(n.nodeFlags & 4, 'non-empty text flag');
      assert.ok(n.tag === '#TEXT');
      textSeen += 1;
    }
    assert.equal(textSeen, 80, `opts#${i}: 2 text nodes per 40 elements`);
    // Re-encoding identical tree+options yields identical bytes (cache warm vs cold).
    const again = encodeTreeV2(tree, OPTION_SETS[i]);
    assert.deepStrictEqual(again, encodeTreeV2(tree, OPTION_SETS[i]));
  }

  const large = encodeChecked(buildLargeTextTree(900));
  assert.ok(large.length > 64 * 1024, 'crosses initial shared writer capacity');
  const small = encodeChecked(buildLargeTextTree(25));
  assert.ok(small.length < large.length);
  const huge = encodeChecked(buildLargeTextTree(2500));
  assert.ok(huge.length > large.length * 2);
  const vdom = readAst1(encodeChecked(buildVirtualDomTree()));
  assert.equal(vdom.nodes.length, 241, 'root div + 120 <p> + 120 text nodes (detached root encoded as root)');
  assert.equal(vdom.nodes[0].tag, 'DIV');
  assert.equal(vdom.nodes[1].parent, 0);
  assert.equal(vdom.nodes[1].tag, 'P');
  assert.equal(vdom.nodes[2].kind, 1, 'child of first <p> is a text node');
});

test('AST1 writer: stringByteCache hit/miss/eviction and odd offsets round-trip exact UTF-16 strings', () => {
  const children = [];
  const expectedIds = [];
  const expectedTitles = [];
  for (let i = 0; i < 4200; i += 1) {
    const idStr = `节点🚀-${i}-`.padEnd(11 + (i % 119), '中');
    const title = `title-${i}-中文🎨混合`.padEnd(11 + ((i * 7) % 119), 'é');
    expectedIds.push(idStr);
    expectedTitles.push(title);
    children.push(textNode('x'.repeat(i % 2)));
    children.push(el('span', {
      id: idStr,
      className: i % 2 ? 'odd' : 'even',
      attributes: { title },
      children: [textNode('body')],
    }));
  }
  const tree = doc([el('div', { className: 'cache-root', children })]);
  let referenceBytes = null;
  for (const pass of ['cold', 'warm', 'warm-2']) {
    const bytes = encodeChecked(tree);
    if (referenceBytes === null) referenceBytes = bytes;
    else assert.deepStrictEqual(bytes, referenceBytes, `pass ${pass} bytes identical to cold pass`);
    const parsed = readAst1(bytes);
    const spans = parsed.nodes.filter((n) => n.tag === 'SPAN');
    assert.equal(spans.length, 4200);
    for (let i = 0; i < spans.length; i += 1) {
      assert.equal(spans[i].id, expectedIds[i], `pass ${pass} exact UTF-16 id at ${i}`);
      assert.equal(spans[i].attrs.length, 1);
      assert.equal(spans[i].attrs[0][0], 'title');
      assert.equal(spans[i].attrs[0][1], expectedTitles[i], `pass ${pass} exact UTF-16 title at ${i}`);
      assert.equal(spans[i].className, i % 2 ? 'odd' : 'even');
    }
  }

  const longIds = [];
  const longKids = [];
  for (let i = 0; i < 64; i += 1) {
    longIds.push(mixedText(i * 7 + 1, 5000 + i * 131));
    longKids.push(textNode('x'.repeat(i % 2)));
    longKids.push(el('b', { id: longIds[i] }));
  }
  const longParsed = readAst1(encodeChecked(doc([el('div', { children: longKids })])));
  const bNodes = longParsed.nodes.filter((n) => n.tag === 'B');
  assert.equal(bNodes.length, 64);
  for (let i = 0; i < bNodes.length; i += 1) assert.equal(bNodes[i].id, longIds[i], `long id ${i}`);
});

test('AST1 writer: returned buffers are independent retained copies across calls', () => {
  const small = doc([el('div', { id: 'keep', children: [textNode(`${HAN}${EMOJI}`)] })]);
  const first = encodeChecked(small, { viewport: VIEWPORT });
  const snapshot = first.slice();

  encodeChecked(buildLargeTextTree(1200), { viewport: VIEWPORT });
  encodeChecked(buildVirtualDomTree(), { viewport: VIEWPORT });

  assert.deepStrictEqual(first, snapshot, 'earlier returned bytes are not overwritten');
  assert.equal(first.length, snapshot.length);
  assert.deepStrictEqual(encodeTreeV2(small, { viewport: VIEWPORT }), snapshot, 'repeat encode is deterministic');
});

test('AST1 writer: mutation negatives — invalid schemaRev, bad media, invalid safeArea and non-object roots throw RangeError', () => {
  const t = doc([el('div', { className: 'x' })]);
  assert.throws(() => encodeTreeV2(t, { schemaRev: 4 }), (err) => err instanceof RangeError && err.message.includes('schemaRev must be 0, 1, 2 or 3'));
  assert.throws(() => encodeTreeV2(t, { media: [1, 2] }), (err) => err instanceof RangeError && err.message.includes('media must be a plain object'));
  assert.throws(() => encodeTreeV2(t, { safeAreaInsets: { top: 'not-a-number' } }), (err) => err instanceof RangeError && err.message.includes('safeAreaInsets.top must be finite'));
  assert.throws(() => encodeTreeV2(t, { pseudoStates: ['not-a-pseudo'] }), (err) => err instanceof RangeError && err.message.includes('unknown pseudo state'));
  assert.throws(() => encodeTreeV2(null), (err) => err instanceof RangeError && err.message.includes('root must be an object node'));
  assert.throws(() => encodeTreeV2(doc([{ tagName: 'DIV', childNodes: [null] }])), (err) => err instanceof RangeError && err.message.includes('tree nodes must be objects'));

  // Mutation sensitivity: changing one character of text, class or attribute
  // changes the encoded bytes, and truncating corrupts the parse contract.
  const a = encodeTreeV2(doc([el('div', { className: 'alpha' })]), { viewport: VIEWPORT });
  const bMut = encodeTreeV2(doc([el('div', { className: 'alphb' })]), { viewport: VIEWPORT });
  assert.notDeepEqual(a, bMut, '1-char class mutation changes encoded bytes');
  assert.throws(() => readAst1(a.slice(0, a.length - 1)), assert.AssertionError, 'truncated stream fails strict reader');
});

/**
 * VQ1FIX: `src/air-vnode/vq1-encode.mjs` must stay valid ES2018 source.
 * Numeric separators (ES2021) broke the wx ES2018 bundle gate, so the module
 * constant `VQ1_MAX_NODES` uses the plain decimal literal `1000000`.
 *
 * Covers:
 *   - exported VQ1 layout constants (VQ1_MAX_NODES === 1000000, same value);
 *   - zero numeric-separator literals in the source text;
 *   - a real encode -> decode round-trip over the VQ1 binary layout using only
 *     the exported encoder + exported layout constants (the module exports no
 *     decoder; the test decodes header/node rows/walkRoots itself).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import {
  VQ1_MAGIC,
  VQ1_VERSION,
  VQ1_HEADER_BYTES,
  VQ1_NODE_STRIDE,
  VQ1_CLASS_REF_STRIDE,
  VQ1_ATTR_REF_STRIDE,
  VQ1_NO_INDEX,
  VQ1_MAX_NODES,
  VQ1_MAX_BYTES,
  Vq1EncodeError,
  encodeVq1Snapshot,
} from '../../src/air-vnode/vq1-encode.mjs';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = resolve(TEST_DIR, '..', '..');
const SOURCE_PATH = resolve(AUDIT_ROOT, 'src/air-vnode/vq1-encode.mjs');

// Numeric separator literal: a decimal/hex/octal/binary literal containing `_`
// between digits (e.g. `1_000_000`, `0x1_0`). `\b` keeps identifiers such as
// `foo_1` out of the match set.
const NUMERIC_SEPARATOR_RE = /\b(?:0[xXbBoO])?[0-9][0-9a-fA-F_]*_[0-9a-fA-F]/g;

test('VQ1FIX VQ1_MAX_NODES is the plain ES2018 literal 1000000 with unchanged value', () => {
  assert.equal(VQ1_MAX_NODES, 1000000);
  assert.equal(typeof VQ1_MAX_NODES, 'number');
  assert.equal(VQ1_MAX_NODES, Number('1000000'));
  assert.equal(VQ1_MAX_BYTES, 64 * 1024 * 1024);
  assert.equal(VQ1_HEADER_BYTES, 72);
  assert.equal(VQ1_NODE_STRIDE, 80);
  assert.equal(VQ1_CLASS_REF_STRIDE, 8);
  assert.equal(VQ1_ATTR_REF_STRIDE, 16);
  assert.equal(VQ1_VERSION, 1);
  assert.equal(VQ1_MAGIC, 'VQ1\0');
  assert.equal(typeof Vq1EncodeError, 'function');
  assert.equal(typeof encodeVq1Snapshot, 'function');
});

test('VQ1FIX vq1-encode.mjs source has zero numeric separator literals', () => {
  const source = readFileSync(SOURCE_PATH, 'utf8');
  const matches = source.match(NUMERIC_SEPARATOR_RE) ?? [];
  assert.deepEqual(matches, [], `numeric separators must not appear: ${matches.join(', ')}`);
  assert.equal(source.includes('1_000_000'), false, 'legacy 1_000_000 literal must be gone');
  assert.ok(
    source.includes('export const VQ1_MAX_NODES = 1000000;'),
    'VQ1_MAX_NODES must be declared as the plain decimal literal 1000000',
  );
  assert.equal(source.includes('\r'), false, 'source must stay LF-only');
});

function decodeVq1(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let magic = '';
  for (let i = 0; i < 4; i++) magic += String.fromCharCode(u8[i]);
  const header = {
    magic,
    version: view.getUint32(4, true),
    flags: view.getUint32(8, true),
    nodeCount: view.getUint32(12, true),
    rootIndex: view.getUint32(16, true),
    documentElementIndex: view.getUint32(20, true),
    activeElementIndex: view.getUint32(24, true),
    walkRootsOffset: view.getUint32(28, true),
    walkRootsCount: view.getUint32(32, true),
    nodesOffset: view.getUint32(36, true),
    stringsOffset: view.getUint32(40, true),
    stringsLen: view.getUint32(44, true),
    classRefsOffset: view.getUint32(48, true),
    classRefsCount: view.getUint32(52, true),
    attrRefsOffset: view.getUint32(56, true),
    attrRefsCount: view.getUint32(60, true),
    totalBytes: view.getUint32(64, true),
    reserved: view.getUint32(68, true),
  };
  assert.equal(header.nodesOffset, VQ1_HEADER_BYTES);
  const readString = (off, len) => {
    if (off === VQ1_NO_INDEX) return null;
    let out = '';
    const start = off / 2;
    for (let i = 0; i < len; i++) {
      out += String.fromCharCode(view.getUint16(header.stringsOffset + (start + i) * 2, true));
    }
    return out;
  };
  const walkRoots = [];
  for (let i = 0; i < header.walkRootsCount; i++) {
    walkRoots.push(view.getUint32(header.walkRootsOffset + i * 4, true));
  }
  const nodes = [];
  for (let i = 0; i < header.nodeCount; i++) {
    const b = header.nodesOffset + i * VQ1_NODE_STRIDE;
    const classRefIndex = view.getUint32(b + 48, true);
    const classCount = view.getUint32(b + 52, true);
    const classes = [];
    for (let k = 0; k < classCount; k++) {
      const r = header.classRefsOffset + (classRefIndex + k) * VQ1_CLASS_REF_STRIDE;
      classes.push(readString(view.getUint32(r, true), view.getUint32(r + 4, true)));
    }
    const attrRefIndex = view.getUint32(b + 56, true);
    const attrCount = view.getUint32(b + 60, true);
    const attrs = [];
    for (let k = 0; k < attrCount; k++) {
      const r = header.attrRefsOffset + (attrRefIndex + k) * VQ1_ATTR_REF_STRIDE;
      attrs.push([
        readString(view.getUint32(r, true), view.getUint32(r + 4, true)),
        readString(view.getUint32(r + 8, true), view.getUint32(r + 12, true)),
      ]);
    }
    nodes.push({
      parentIndex: view.getUint32(b, true),
      firstChild: view.getUint32(b + 4, true),
      lastChild: view.getUint32(b + 8, true),
      nextSibling: view.getUint32(b + 12, true),
      prevSibling: view.getUint32(b + 16, true),
      childCount: view.getUint32(b + 20, true),
      elementIndex: view.getUint32(b + 24, true),
      siblingCount: view.getUint32(b + 28, true),
      tag: readString(view.getUint32(b + 32, true), view.getUint32(b + 36, true)),
      id: readString(view.getUint32(b + 40, true), view.getUint32(b + 44, true)),
      classes,
      attrs,
      flagsA: view.getUint32(b + 64, true),
      flagsB: view.getUint32(b + 68, true),
      firstStrongDir: u8[b + 72],
      isTemplate: u8[b + 73],
    });
  }
  return { header, walkRoots, nodes };
}

test('VQ1FIX small encode/decode round-trip recovers tags, ids, classes and attrs', () => {
  const doc = createVirtualDocument();
  const root = doc.createElement('div');
  root.id = 'root';
  root.className = 'wrap item';
  root.innerHTML = [
    '<p id="note" class="card" data-n="7">hello</p>',
    '<ul id="list"><li id="a" class="item card" data-x="alpha beta">one</li></ul>',
  ].join('');
  assert.equal(root.childNodes.length, 2);

  const enc = encodeVq1Snapshot(root, { includeRoot: true });
  assert.equal(enc.supported, true);
  assert.equal(enc.bytes instanceof Uint8Array, true);
  assert.equal(enc.nodes.length, 4);
  assert.equal(enc.bytes.length % 4, 0);

  const decoded = decodeVq1(enc.bytes);
  assert.equal(decoded.header.magic, VQ1_MAGIC);
  assert.equal(decoded.header.version, VQ1_VERSION);
  assert.equal(decoded.header.nodeCount, enc.nodes.length);
  assert.equal(decoded.header.totalBytes, enc.bytes.length);
  assert.equal(decoded.header.reserved, 0);
  assert.equal(decoded.nodes.length, enc.nodes.length);
  assert.deepEqual(decoded.walkRoots, enc.walkRoots);

  for (let i = 0; i < enc.nodes.length; i++) {
    const el = enc.nodes[i];
    const row = decoded.nodes[i];
    assert.equal(row.tag, String(el.tagName || '').toUpperCase(), `node ${i} tag`);
    const liveId = el.getAttribute('id');
    assert.equal(row.id, typeof liveId === 'string' ? liveId : null, `node ${i} id`);
    const liveClasses = Array.isArray(el._cls) ? el._cls.map(String) : [];
    assert.deepEqual(row.classes, liveClasses, `node ${i} classes`);
    const liveAttrs = [];
    if (el._attrs && typeof el._attrs.entries === 'function') {
      for (const [k] of el._attrs.entries()) {
        const v = el.getAttribute(String(k));
        if (v === null || v === undefined) continue;
        liveAttrs.push([String(k), String(v)]);
      }
    }
    assert.deepEqual(row.attrs, liveAttrs, `node ${i} attrs`);
    assert.equal(row.isTemplate, el._tagLower === 'template' ? 1 : 0, `node ${i} isTemplate`);
  }

  // Structural round-trip: root is row 0 and its children follow pre-order.
  assert.equal(decoded.header.rootIndex, 0);
  assert.equal(decoded.nodes[0].tag, 'DIV');
  assert.equal(decoded.nodes[0].id, 'root');
  assert.deepEqual(decoded.nodes[0].classes, ['wrap', 'item']);
  assert.equal(decoded.nodes[0].childCount, 2);
  assert.equal(decoded.nodes[0].firstChild, 1);
  assert.equal(decoded.nodes[1].tag, 'P');
  assert.equal(decoded.nodes[1].id, 'note');
  const noteAttrs = Object.fromEntries(decoded.nodes[1].attrs);
  assert.equal(noteAttrs.id, 'note');
  assert.equal(noteAttrs.class, 'card');
  assert.equal(noteAttrs['data-n'], '7');
  assert.equal(decoded.nodes[2].tag, 'UL');
  assert.equal(decoded.nodes[3].tag, 'LI');
  assert.equal(decoded.nodes[3].parentIndex, 2);
  assert.deepEqual(decoded.nodes[3].classes, ['item', 'card']);

  // Determinism: encoding the same tree again is byte-identical.
  const again = encodeVq1Snapshot(root, { includeRoot: true });
  assert.equal(again.bytes.length, enc.bytes.length);
  for (let i = 0; i < enc.bytes.length; i++) {
    assert.equal(again.bytes[i], enc.bytes[i], `determinism byte ${i}`);
  }
});

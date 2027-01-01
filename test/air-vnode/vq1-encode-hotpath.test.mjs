/**
 * HOTC05 hotpath regression for `src/air-vnode/vq1-encode.mjs`.
 *
 * The encoder now writes the single pre-sized `Uint8Array` directly with
 * little-endian byte stores (no per-field `DataView` calls). Every expected
 * SHA-256 below was captured from the pre-optimization encoder on the same
 * fixtures, so any byte-level drift (header, node rows, walkRoots, class/attr
 * refs, UTF-16LE strings, tail padding) turns this suite red.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import {
  VQ1_MAGIC,
  VQ1_VERSION,
  VQ1_HEADER_BYTES,
  VQ1_NODE_STRIDE,
  VQ1_NO_INDEX,
  Vq1EncodeError,
  encodeVq1Snapshot,
} from '../../src/air-vnode/vq1-encode.mjs';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const SOURCE_PATH = resolve(TEST_DIR, '..', '..', 'src/air-vnode/vq1-encode.mjs');

function fixtureRich() {
  const doc = createVirtualDocument();
  const root = doc.createElement('div');
  root.id = 'app';
  root.className = 'root main';
  root.setAttribute('data-k', 'v1');
  root.innerHTML = [
    '<section id="s1" class="card"><h2 class="title">标题 😀</h2><p data-x="alpha beta">text</p></section>',
    '<ul id="list"><li class="item">one</li><li class="item sel">two</li></ul>',
  ].join('');
  const tpl = doc.createElement('template');
  tpl.id = 'tpl';
  tpl.className = 'wrap';
  const span = doc.createElement('span');
  span.className = 't';
  tpl.appendChild(span);
  root.appendChild(tpl);
  const input = doc.createElement('input');
  input.id = 'cb';
  input.setAttribute('type', 'checkbox');
  input.setAttribute('checked', '');
  input.setAttribute('disabled', '');
  root.appendChild(input);
  return root;
}

function fixtureLong() {
  const doc = createVirtualDocument();
  const root = doc.createElement('div');
  root.id = 'long';
  root.className = 'a'.repeat(40) + ' ' + 'b'.repeat(40);
  root.setAttribute('data-long', 'x'.repeat(300));
  const child = doc.createElement('p');
  child.id = 'child';
  child.setAttribute('title', '中文字符'.repeat(30));
  root.appendChild(child);
  return root;
}

function fixtureDoc() {
  const doc = createVirtualDocument();
  doc.appendChild(fixtureRich());
  return doc;
}

function fixtureMinimal() {
  const doc = createVirtualDocument();
  return doc.createElement('div');
}

function fixtureStress(seed, count) {
  const doc = createVirtualDocument();
  const root = doc.createElement('div');
  root.id = 'stress';
  let state = seed >>> 0;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
  const tags = ['div', 'span', 'p', 'li', 'a'];
  const stack = [root];
  for (let i = 0; i < count; i++) {
    const r = next();
    const el = doc.createElement(tags[r % 5]);
    if (r % 3 === 0) el.id = 'n' + (r % 97);
    if (r % 2 === 0) el.className = 'c' + (r % 13) + ' c' + ((r >>> 4) % 7);
    if (r % 5 === 0) el.setAttribute('data-k' + (r % 11), 'v'.repeat(r % 9) + String(i));
    if (r % 17 === 0) el.setAttribute('title', '中' + i);
    stack[stack.length - 1].appendChild(el);
    if (r % 4 !== 0) stack.push(el);
    if (stack.length > 6) stack.length = 1;
  }
  return root;
}

function sha256Hex(bytes) {
  return createHash('sha256').update(Buffer.from(bytes)).digest('hex');
}

// Golden digests captured from the unmodified encoder (pre-HOTC05).
const GOLDEN = [
  {
    name: 'RICH',
    build: () => fixtureRich(),
    options: { includeRoot: true },
    bytes: 1676,
    nodes: 10,
    walkRoots: 1,
    rootIndex: 0,
    documentElementIndex: VQ1_NO_INDEX,
    activeElementIndex: VQ1_NO_INDEX,
    sha256: 'bc8d933dcbcf849d2d71e9a61400de1ede7129fc5948e662fecd8165a45f8f76',
  },
  {
    name: 'LONG',
    build: () => fixtureLong(),
    options: { includeRoot: true },
    bytes: 1584,
    nodes: 2,
    walkRoots: 1,
    rootIndex: 0,
    documentElementIndex: VQ1_NO_INDEX,
    activeElementIndex: VQ1_NO_INDEX,
    sha256: 'ca538fe51ad93c2b577d50706ec046d63f014b52ca13809cd20971f7c1511ce7',
  },
  {
    name: 'DOC',
    build: () => fixtureDoc(),
    options: { includeRoot: true },
    bytes: 1944,
    nodes: 13,
    walkRoots: 2,
    rootIndex: VQ1_NO_INDEX,
    documentElementIndex: 0,
    activeElementIndex: 2,
    sha256: 'b20b419d1aba55f4074aed21a76b93dee1d0029296a7177c5ddd88a9cd0bbd32',
  },
  {
    name: 'SECTION_NO_ROOT',
    build: () => fixtureRich().childNodes[0],
    options: { includeRoot: false },
    bytes: 1680,
    nodes: 10,
    walkRoots: 2,
    rootIndex: 1,
    documentElementIndex: VQ1_NO_INDEX,
    activeElementIndex: VQ1_NO_INDEX,
    sha256: 'e192a704ba520d3d534671293eb27a103ab9cfc7a563d54ff009353f2242c2b4',
  },
  {
    name: 'MINIMAL',
    build: () => fixtureMinimal(),
    options: { includeRoot: true },
    bytes: 164,
    nodes: 1,
    walkRoots: 1,
    rootIndex: 0,
    documentElementIndex: VQ1_NO_INDEX,
    activeElementIndex: VQ1_NO_INDEX,
    sha256: '740e5084b0e84b8ac6455b56079a661c31fc998538dd62060aac17824db804de',
  },
  {
    name: 'STRESS',
    build: () => fixtureStress(1592594996, 180),
    options: { includeRoot: true },
    bytes: 24728,
    nodes: 181,
    walkRoots: 1,
    rootIndex: 0,
    documentElementIndex: VQ1_NO_INDEX,
    activeElementIndex: VQ1_NO_INDEX,
    sha256: '29b9896f8fca5239782e8e22283e04c9527eb5806d7bd13c5739a4d621d85819',
  },
];

for (const c of GOLDEN) {
  test(`HOTC05 ${c.name} output is byte-identical to the pre-optimization encoder`, () => {
    const enc = encodeVq1Snapshot(c.build(), c.options);
    assert.equal(enc.supported, true);
    assert.equal(enc.bytes instanceof Uint8Array, true);
    assert.equal(enc.bytes.byteOffset, 0);
    assert.equal(enc.bytes.byteLength, enc.bytes.length);
    assert.equal(enc.bytes.length, c.bytes, 'total bytes');
    assert.equal(enc.bytes.length % 4, 0, '4-byte aligned total');
    assert.equal(enc.nodes.length, c.nodes, 'node count');
    assert.equal(enc.walkRoots.length, c.walkRoots, 'walk root count');
    assert.equal(enc.rootIndex, c.rootIndex, 'root index');
    assert.equal(enc.documentElementIndex, c.documentElementIndex, 'documentElement index');
    assert.equal(enc.activeElementIndex, c.activeElementIndex, 'activeElement index');
    assert.equal(sha256Hex(enc.bytes), c.sha256, 'golden sha256');
  });
}

test('HOTC05 header and node row fields land at the layout offsets', () => {
  const enc = encodeVq1Snapshot(fixtureRich(), { includeRoot: true });
  assert.equal(enc.supported, true);
  const b = enc.bytes;
  assert.equal(String.fromCharCode(b[0], b[1], b[2], b[3]), VQ1_MAGIC);
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  assert.equal(dv.getUint32(4, true), VQ1_VERSION);
  assert.equal(dv.getUint32(12, true), enc.nodes.length);
  assert.equal(dv.getUint32(16, true), enc.rootIndex);
  assert.equal(dv.getUint32(36, true), VQ1_HEADER_BYTES);
  assert.equal(dv.getUint32(64, true), b.length);
  assert.equal(dv.getUint32(68, true), 0);
  // Row 0 is the root <div id="app" class="root main" data-k="v1">.
  const row0 = VQ1_HEADER_BYTES;
  assert.equal(dv.getUint32(row0, true), VQ1_NO_INDEX, 'root parent');
  assert.equal(dv.getUint32(row0 + 20, true), 4, 'root childCount');
  assert.equal(dv.getUint32(row0 + 52, true), 2, 'root classCount');
  assert.equal(dv.getUint32(row0 + 60, true), 3, 'root attrCount');
  assert.equal(b[row0 + 72], 1, 'root firstStrongDir (LTR from child text)');
  assert.equal(b[row0 + 73], 0, 'root isTemplate');
  // Template row (index 7) carries isTemplate=1.
  const tplRow = VQ1_HEADER_BYTES + 7 * VQ1_NODE_STRIDE;
  assert.equal(b[tplRow + 73], 1, 'template isTemplate flag');
  // Strings area starts at the header-reported offset and is UTF-16LE.
  const stringsOff = dv.getUint32(40, true);
  const stringsLen = dv.getUint32(44, true);
  assert.equal(stringsOff + stringsLen <= b.length, true);
  assert.equal(stringsLen % 2, 0);
});

test('HOTC05 repeated encodes are deterministic and return fresh buffers', () => {
  const root = fixtureStress(1592594996, 180);
  const a = encodeVq1Snapshot(root, { includeRoot: true });
  const b = encodeVq1Snapshot(root, { includeRoot: true });
  assert.notEqual(a.bytes, b.bytes, 'each call allocates its own output buffer');
  assert.equal(a.bytes.length, b.bytes.length);
  assert.equal(sha256Hex(a.bytes), sha256Hex(b.bytes));
});

test('HOTC05 unsupported input and capacity limits keep their contract', () => {
  assert.deepEqual(encodeVq1Snapshot(null), { supported: false });
  assert.deepEqual(encodeVq1Snapshot({ nodeType: 3 }), { supported: false });
  const doc = createVirtualDocument();
  const root = doc.createElement('div');
  root.innerHTML = '<p></p><p></p><p></p>';
  assert.throws(
    () => encodeVq1Snapshot(root, { includeRoot: true, maxNodes: 2 }),
    (err) => err instanceof Vq1EncodeError && err.code === 'ERR_VQ1_LIMIT',
  );
  assert.throws(
    () => encodeVq1Snapshot(root, { includeRoot: true, maxBytes: 8 }),
    (err) => err instanceof Vq1EncodeError && err.code === 'ERR_VQ1_LIMIT',
  );
});

test('HOTC05 hotpath source stays LF-only pure JS without DataView or node: imports', () => {
  const source = readFileSync(SOURCE_PATH, 'utf8');
  assert.equal(source.includes('\r'), false, 'source must stay LF-only');
  assert.equal(source.includes('node:'), false, 'no node: imports in src');
  assert.equal(source.includes('TextEncoder'), false);
  assert.equal(source.includes('TextDecoder'), false);
  assert.equal(source.includes('new DataView'), false, 'per-field DataView writes are replaced by direct byte stores');
  assert.equal(source.includes('setUint32'), false);
  assert.equal(source.includes('setUint16'), false);
  assert.equal(source.includes('export function encodeVq1Snapshot(root, options = {})'), true);
});

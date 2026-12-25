import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_STATUS_OK,
  createAuditKernelSessionSync,
} from '../../kernel/session.mjs';
import {
  encodeStyleRecord,
  encodeTextBundle,
} from '../../src/lk2/frame.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.resolve(TEST_DIR, '..', '..', 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');

async function makeSession() {
  const instance = await WebAssembly.instantiate(readFileSync(WASM_PATH));
  return createAuditKernelSessionSync(instance.instance.exports);
}

function parseStyleBuffer(session, styleIds) {
  const len = session._writeStyleBuffer(styleIds);
  const buf = session._styleScratch.subarray(0, len);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const count = dv.getUint32(0, true);
  const entries = [];
  let pos = 4;
  for (let i = 0; i < count; i += 1) {
    const id = dv.getUint32(pos, true);
    const byteLength = dv.getUint32(pos + 4, true);
    entries.push({ id, bytes: Uint8Array.from(buf.subarray(pos + 8, pos + 8 + byteLength)) });
    pos += 8 + byteLength;
  }
  assert.equal(pos, len, 'style buffer length must match parsed entries');
  return { count, entries, bytes: Uint8Array.from(buf) };
}

const STYLE_COMBOS = [
  {},
  { display: 'block' },
  { display: 'flex', width: '120px', height: '40px', fontSize: '14px' },
  { opacity: 0.5, zIndex: 10, visibility: 'hidden' },
  { flexGrow: 2, flexShrink: 0.25, order: -1 },
  { width: 200, height: 0, top: -0 },
  { unknownExtra: 'x', another: 42, flag: true },
  { 'extra-key': null, display: null },
  { fontFamily: '"Noto Sans SC", serif', fontWeight: '700', fontSize: '16px' },
  { fontFamily: '日本語フォント', lineHeight: '1.5' },
  { content: 'emoji 😀 text' },
  { width: '10px', 'Ωmega': 'Ω' },
  { lone: '\ud800x', tail: 'y\udc00' },
  { big: 1e21, small: 1e-7, neg: -123.456 },
  { boolFalse: false, boolTrue: true },
  { zIndex: 2147483647 },
  { custom1: 'a', custom2: 'b', custom3: 'c', custom4: 'd', custom5: 'e' },
];

test('M261 fast style encoder is byte-identical to canonical encodeStyleRecord across style combos', async () => {
  const session = await makeSession();
  try {
    for (const style of STYLE_COMBOS) {
      const { id } = session._registerStyle(style);
      const fast = session._styleRecordBytes(id);
      const canonical = encodeStyleRecord(session._stylesById.get(id));
      assert.deepEqual(
        Array.from(fast),
        Array.from(canonical),
        `fast encoder drift for style ${JSON.stringify(style)}`,
      );
      // Cache: second call returns the same bytes object without a new encode.
      assert.equal(session._styleRecordBytes(id), fast);
    }
    // Non-finite numbers reject on both paths (fast encoder must not silently coerce).
    const bad = session._registerStyle({ placeholder: 'x' }).id;
    session._stylesById.set(bad, { width: Infinity });
    assert.throws(() => session._styleRecordBytes(bad), /non-finite/);
    assert.throws(() => encodeStyleRecord({ width: Infinity }));
  } finally {
    session.disposeAll();
  }
});

test('M261 _writeStyleBuffer layout matches canonical concatenation and empty bundle stays canonical', async () => {
  const session = await makeSession();
  try {
    const ids = [];
    for (const style of STYLE_COMBOS) ids.push(session._registerStyle(style).id);
    const parsed = parseStyleBuffer(session, ids);
    assert.equal(parsed.count, ids.length);
    for (let i = 0; i < ids.length; i += 1) {
      assert.equal(parsed.entries[i].id, ids[i]);
      assert.deepEqual(
        Array.from(parsed.entries[i].bytes),
        Array.from(encodeStyleRecord(session._stylesById.get(ids[i]))),
        `buffer entry drift for style id ${ids[i]}`,
      );
    }
    // Empty upload: count word only.
    const emptyLen = session._writeStyleBuffer([]);
    assert.equal(emptyLen, 4);
    assert.deepEqual(Array.from(session._styleScratch.subarray(0, 4)), [0, 0, 0, 0]);

    // Empty text bundle bytes via the cached path equal the canonical encoding.
    const mount = session.mountTree('empty-bundle', {
      viewport: { width: 200, height: 200, dpr: 1 },
      nodes: [
        { key: 'root', tag: 'div', style: { width: '50px', height: '50px' } },
        { key: 'child', parentKey: 'root', tag: 'span', style: { width: '10px' } },
      ],
    });
    assert.equal(mount.status, AUDIT_STATUS_OK);
    const record = session._trees.get('empty-bundle');
    const root = record.nodes.get('root');
    const emptyBytes = session._encodedTextBundleBytes(root.textRef, root.bundle);
    assert.deepEqual(
      Array.from(emptyBytes),
      Array.from(encodeTextBundle({ text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 })),
    );
  } finally {
    session.disposeAll();
  }
});

test('M261 fast encoder is deterministic across fresh sessions (byte-identical buffers)', async () => {
  const a = await makeSession();
  const b = await makeSession();
  try {
    const descriptor = {
      viewport: { width: 320, height: 240, dpr: 1 },
      nodes: [
        { key: 'r', tag: 'div', style: { display: 'flex', width: '100px', fontSize: '12px' } },
        { key: 'c1', parentKey: 'r', tag: 'span', style: { width: '30px', opacity: 0.75 }, text: 'hi', advances: [5, 5] },
        { key: 'c2', parentKey: 'r', tag: 'span', style: { custom: 'extra', height: '9px' }, text: 'hi', advances: [5, 5] },
      ],
    };
    const ra = a.mountTree('t', structuredClone(descriptor));
    const rb = b.mountTree('t', structuredClone(descriptor));
    assert.equal(ra.status, AUDIT_STATUS_OK);
    assert.equal(rb.status, AUDIT_STATUS_OK);
    const idsA = Array.from(a._stylesById.keys());
    const idsB = Array.from(b._stylesById.keys());
    assert.deepEqual(idsA, idsB);
    assert.deepEqual(
      Array.from(parseStyleBuffer(a, idsA).bytes),
      Array.from(parseStyleBuffer(b, idsB).bytes),
      'cross-session style buffers must be byte-identical',
    );
    assert.deepEqual(Array.from(ra.boxesSoA.raw), Array.from(rb.boxesSoA.raw));
  } finally {
    a.disposeAll();
    b.disposeAll();
  }
});

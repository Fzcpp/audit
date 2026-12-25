// M331 regressions: kernel session style registration, style record encoding,
// style buffer assembly and node record serialization fast paths must stay
// byte/behaviour identical to the canonical encoders, and the mount memo must
// keep copy, getter-read and rollback contracts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_NODE_FLAGS,
  AUDIT_NODE_STRIDE,
  AUDIT_STATUS_OK,
  AuditKernelSessionError,
  createAuditKernelSessionSync,
} from '../../kernel/session.mjs';
import {
  Lk2EncodeError,
  STYLE_FIELD_KEYS,
  encodeStyleRecord,
  encodeTextBundle,
  normalizeStyle,
} from '../../src/lk2/frame.mjs';
import { computeFontMetricsId } from '../../src/lk2/style-font-id.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.resolve(TEST_DIR, '..', '..', 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');

async function freshSession() {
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
  assert.equal(pos, len, 'style buffer length must cover exactly the declared entries');
  return { count, entries, bytes: Uint8Array.from(buf) };
}

function referenceNodeRecordBytes(rec) {
  const buf = new Uint8Array(64);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, rec.kernelNodeId >>> 0, true);
  dv.setInt32(4, rec.parentLocal | 0, true);
  dv.setUint32(8, rec.styleId >>> 0, true);
  dv.setUint32(12, rec.flags >>> 0, true);
  dv.setUint32(16, (rec.textBundleOff || 0) >>> 0, true);
  dv.setUint32(20, rec.order >>> 0, true);
  dv.setUint32(24, (rec.firstFontOff || 0) >>> 0, true);
  dv.setUint32(28, (rec.firstStyleId || 0) >>> 0, true);
  dv.setFloat32(32, rec.intrinsicW || 0, true);
  dv.setFloat32(36, rec.intrinsicH || 0, true);
  dv.setUint32(40, (rec.colSpan || 1) >>> 0, true);
  dv.setUint32(44, (rec.rowSpan || 1) >>> 0, true);
  dv.setUint32(48, (rec.tagOff || 0) >>> 0, true);
  dv.setUint32(52, (rec.tagLen || 0) >>> 0, true);
  dv.setUint32(56, (rec.parentKernelNodeId || 0) >>> 0, true);
  dv.setUint32(60, 0, true);
  return buf;
}

function auxFontMetricsBytes(fm) {
  const out = [];
  const f32 = (value) => {
    const buf = new Uint8Array(4);
    new DataView(buf.buffer).setFloat32(0, value || 0, true);
    out.push(buf[0], buf[1], buf[2], buf[3]);
  };
  f32(fm.ascent);
  f32(fm.descent);
  f32(fm.strutAscent);
  if (fm.normalLineHeight == null) out.push(0);
  else { out.push(1); f32(fm.normalLineHeight); }
  f32(fm.lineAscent);
  f32(fm.lineBoxHeight);
  if (fm.primaryNormalLineHeight == null) out.push(0);
  else { out.push(1); f32(fm.primaryNormalLineHeight); }
  if (fm.primaryLineAscent == null) out.push(0);
  else { out.push(1); f32(fm.primaryLineAscent); }
  return out;
}

test('M331: simple-style fast encoder is byte-identical to canonical encodeStyleRecord', async () => {
  const session = await freshSession();
  try {
    const allKnown = {};
    for (let i = 0; i < STYLE_FIELD_KEYS.length; i += 1) {
      allKnown[STYLE_FIELD_KEYS[i]] = `${i}px`;
    }
    const styles = [
      {},
      { display: 'block' },
      { display: 'flex', width: '120px', height: '40px', fontSize: '14px' },
      { zIndex: '10', display: 'block', width: '10px', fontSize: '14px' },
      { boxSizing: 'border-box', height: '844px', left: '0px', position: 'absolute', top: '0px', width: '390px' },
      { display: 'block', width: '10px' }, // repeated values hit the string-bytes cache
      { display: 'block', width: '10px', height: '20px', position: 'relative', overflow: 'hidden' },
      { display: '', width: '', height: '0px' },
      { 'extra': 'x', display: 'block' },
      { display: 'block', opacity: '0.5', zIndex: '3', custom: 'null' }, // extras still string -> general path
      allKnown,
    ];
    const ids = [];
    for (const style of styles) {
      const { id } = session._registerStyle(style);
      ids.push(id);
      const fast = session._styleRecordBytes(id);
      const canonical = encodeStyleRecord(session._stylesById.get(id));
      assert.deepEqual(Array.from(fast), Array.from(canonical), `fast style record drift: ${JSON.stringify(style)}`);
      const fmId = new DataView(fast.buffer, fast.byteOffset, fast.byteLength).getUint32(2, true);
      assert.equal(fmId, computeFontMetricsId(session._stylesById.get(id)), 'fontMetricsId must be the canonical FNV id');
      assert.equal(session._styleRecordBytes(id), fast, 'cached style record must keep object identity');
    }
    assert.equal(session._cacheStats.styleRecordEncodes, styles.length);
    assert.ok(session._styleStringBytesCache.size > 0, 'simple style fast path must populate the shared ASCII value-byte cache');
    // Repeated values across styles reuse the same cached ASCII bytes without corrupting output.
    const again = session._styleRecordBytes(ids[0]);
    assert.equal(session._styleRecordBytes(ids[0]), again);
    assert.equal(session._cacheStats.styleRecordEncodes, styles.length);
  } finally {
    session.disposeAll();
  }
});

test('M331: general style record path keeps byte identity for non-simple shapes and error contract', async () => {
  const session = await freshSession();
  try {
    const many = {};
    for (let i = 0; i < 60; i += 1) many[`k${String(i).padStart(2, '0')}`] = `v${i}`;
    const overExtras = {};
    for (let i = 0; i < 140; i += 1) overExtras[`x${String(i).padStart(3, '0')}`] = i;
    const longAscii = 'a'.repeat(150);
    const styles = [
      { zIndex: 10, opacity: 0.5, flexGrow: 2, order: -1, top: -0, left: 1e21, margin: 1e-7 },
      { show: false, hide: true, width: null, x: 0 },
      { unknownExtra: 'x', another: 42, flag: true, nil: null },
      { 'extra-key': null, display: null },
      { content: 'emoji 😀 text', lone: '\ud800x', tail: 'y\udc00' },
      { 'Ωmega': 'Ω', 'a|b': 'p%q', 'pct%': '|' },
      { width: longAscii, height: '10px' },
      many,
      overExtras,
      { display: 'block', width: '10px', unknown: 'v' },
      { width: 0, opacity: -0, height: '1px' },
      { fontSize: '14px', display: 'flex', zIndex: 2147483647, opacity: 0.123456789 },
    ];
    for (const style of styles) {
      const { id } = session._registerStyle(style);
      const fast = session._styleRecordBytes(id);
      const canonical = encodeStyleRecord(session._stylesById.get(id));
      assert.deepEqual(Array.from(fast), Array.from(canonical), `general record drift: ${JSON.stringify(style).slice(0, 120)}`);
    }
    // Negative prop/number values canonicalize identically to normalizeStyle before encoding.
    const neg = session._registerStyle({ opacity: -0, zIndex: -0 });
    assert.deepEqual(neg.style, normalizeStyle({ opacity: -0, zIndex: -0 }));
    assert.deepEqual(Array.from(session._styleRecordBytes(neg.id)), Array.from(encodeStyleRecord(session._stylesById.get(neg.id))));

    // Injected malformed styles keep the fast encoder's exact TypeError contract.
    const badSession = await freshSession();
    try {
      const markerId = badSession._registerStyle({ marker: 'x' }).id;
      const cases = [
        [{ width: Infinity }, /style\.width: non-finite number Infinity/],
        [{ width: NaN }, /style\.width: non-finite number NaN/],
        [{ width: () => 1 }, /style\.width: unsupported TaggedValue type function/],
        [{ extra: { nested: 1 } }, /style\.extra: unsupported TaggedValue type object/],
      ];
      for (const [bad, pattern] of cases) {
        const before = { ...badSession._cacheStats };
        badSession._stylesById.set(markerId, bad);
        badSession._styleRecordsById.delete(markerId);
        assert.throws(() => badSession._styleRecordBytes(markerId), pattern);
        assert.equal(badSession._cacheStats.styleRecordEncodes, before.styleRecordEncodes, 'failed encode must not count as an encode');
        assert.equal(badSession._styleRecordsById.has(markerId), false, 'failed encode must not cache bytes');
      }
    } finally {
      badSession.disposeAll();
    }
  } finally {
    session.disposeAll();
  }
});

test('M331: _writeStyleBuffer matches canonical concatenation and survives scratch growth', async () => {
  const session = await freshSession();
  try {
    const styles = [
      {},
      { display: 'block' },
      { width: '10px', height: '20px', fontSize: '14px' },
      { content: 'emoji 😀 text', extra: 42, flag: true },
    ];
    const ids = styles.map((style) => session._registerStyle(style).id);
    for (const list of [[], [ids[0]], ids, [ids[2], ids[0], ids[1], ids[1]]]) {
      const parsed = parseStyleBuffer(session, list);
      assert.equal(parsed.count, list.length);
      for (let i = 0; i < list.length; i += 1) {
        assert.equal(parsed.entries[i].id, list[i]);
        assert.deepEqual(
          Array.from(parsed.entries[i].bytes),
          Array.from(encodeStyleRecord(session._stylesById.get(list[i]))),
          `style buffer entry drift for id ${list[i]}`,
        );
      }
    }
    const emptyLen = session._writeStyleBuffer([]);
    assert.equal(emptyLen, 4);
    assert.deepEqual(Array.from(session._styleScratch.subarray(0, 4)), [0, 0, 0, 0]);

    // Growth: >16KB of style records forces _styleScratch reallocation.
    assert.ok(session._styleScratch.length <= 16384);
    const bigIds = [];
    for (let i = 0; i < 220; i += 1) {
      const value = `${i}`.padStart(4, '0') + 'x'.repeat(100);
      bigIds.push(session._registerStyle({ width: `${i}px`, paddingLeft: value, zIndex: i }).id);
    }
    const grownParsed = parseStyleBuffer(session, bigIds);
    assert.equal(grownParsed.count, bigIds.length);
    assert.ok(session._styleScratch.length > 16384, 'large style upload must grow the style scratch buffer');
    for (let i = 0; i < bigIds.length; i += 1) {
      assert.deepEqual(
        Array.from(grownParsed.entries[i].bytes),
        Array.from(encodeStyleRecord(session._stylesById.get(bigIds[i]))),
        `grown buffer entry drift at ${i}`,
      );
    }
    const repeat = parseStyleBuffer(session, bigIds);
    assert.deepEqual(Array.from(repeat.bytes), Array.from(grownParsed.bytes), 'repeated upload after growth must be stable');
  } finally {
    session.disposeAll();
  }
});

test('M331: _writeNodeRecord typed view matches a little-endian DataView reference and rebinds after growth', async () => {
  const session = await freshSession();
  try {
    const records = [
      {
        kernelNodeId: 1, parentLocal: -1, parentKernelNodeId: 0, styleId: 1, flags: 1 << 2,
        order: 0, firstStyleId: 0, intrinsicW: 0, intrinsicH: 0, colSpan: 1, rowSpan: 1,
        textBundleOff: 0, firstFontOff: 0, tagOff: 0, tagLen: 0,
      },
      {
        kernelNodeId: 0x00ffffff, parentLocal: -2, parentKernelNodeId: 0x00ffffff, styleId: 0x00ffffff,
        flags: 0xffffffff, order: 0xffffffff, firstStyleId: 0x00ffffff, intrinsicW: 0.1, intrinsicH: -123.456,
        colSpan: 0, rowSpan: undefined, textBundleOff: 0xffffffff, firstFontOff: 16, tagOff: 32, tagLen: 0xffffffff,
      },
      {
        kernelNodeId: 7, parentLocal: 3, parentKernelNodeId: 7, styleId: 5, flags: 0xdeadbeef,
        order: 123456, firstStyleId: 2, intrinsicW: 1e-45, intrinsicH: 3.4028234663852886e38,
        colSpan: 7, rowSpan: 9, textBundleOff: 1234, firstFontOff: 5678, tagOff: 9012, tagLen: 13,
      },
      {
        kernelNodeId: 9, parentLocal: 0, parentKernelNodeId: 0, styleId: 0, flags: 0,
        order: 0, firstStyleId: 0, intrinsicW: -0, intrinsicH: 1 / 3, colSpan: 1, rowSpan: 1,
        textBundleOff: 0, firstFontOff: 0, tagOff: 0, tagLen: 0,
      },
    ];
    const expected = records.map(referenceNodeRecordBytes);
    for (let i = 0; i < records.length; i += 1) {
      const base = i * AUDIT_NODE_STRIDE;
      session._writeNodeRecord(base, records[i]);
      const got = session._inputScratch.subarray(base, base + AUDIT_NODE_STRIDE);
      assert.deepEqual(Array.from(got), Array.from(expected[i]), `node record mismatch at ${i}`);
    }
    // Growth rebinds the cached typed views to the new backing buffer.
    const grownBase = 40000;
    session._ensureInputScratch(grownBase + AUDIT_NODE_STRIDE);
    assert.ok(session._inputScratch.length >= grownBase + AUDIT_NODE_STRIDE);
    assert.ok(session._inputU32.byteLength >= grownBase + AUDIT_NODE_STRIDE);
    for (let i = 0; i < records.length; i += 1) {
      const base = grownBase + i * AUDIT_NODE_STRIDE;
      session._writeNodeRecord(base, records[i]);
      const got = session._inputScratch.subarray(base, base + AUDIT_NODE_STRIDE);
      assert.deepEqual(Array.from(got), Array.from(expected[i]), `post-growth node record mismatch at ${i}`);
    }
    // Unaligned base takes the DataView fallback and still matches the same bytes.
    const unaligned = 6;
    session._writeNodeRecord(unaligned, records[2]);
    assert.deepEqual(
      Array.from(session._inputScratch.subarray(unaligned, unaligned + AUDIT_NODE_STRIDE)),
      Array.from(expected[2]),
      'unaligned fallback node record mismatch',
    );
  } finally {
    session.disposeAll();
  }
});

function makeEdgeDescriptor() {
  const shared = { display: 'flex', width: '300px', height: '200px', fontSize: '14px', fontFamily: 'Arial' };
  return {
    viewport: { width: 400, height: 300, dpr: 1.5 },
    nodes: [
      { key: 'root', tag: 'div', style: shared },
      {
        id: 'aliasChild',
        parent_key: 'root',
        order_index: 1,
        tag: 'span',
        style: { display: 'block', width: '100px', height: '20px', fontSize: '16px' },
        first_line: {
          style: { fontSize: '12px', display: 'block' },
          font_metrics: {
            ascent: 9, descent: 3, strut_ascent: 9, normal_line_height: 12,
            line_ascent: 9, line_box_height: 12, primary_normal_line_height: 12, primary_line_ascent: 9,
          },
        },
        intrinsic: [12.5, 7.25],
        col_span: 2,
        row_span: 3,
        transform_containing_block: true,
        text: 'hi 😀',
        advances: [5.5, 6.5],
      },
      { key: 'emptyStyle', parentKey: 'root', order: 0, tag: 'i', style: null },
      {
        key: 'protoStyle',
        parentKey: 'root',
        order: 2,
        tag: 'b',
        style: Object.assign(Object.create(null), { width: '40px', height: '10px' }),
        firstLine: { style: { fontSize: '10px' } },
      },
      {
        key: 'bundleNode',
        parentKey: 'root',
        order: 3,
        tag: 'u',
        style: { display: 'block' },
        text_bundle: {
          text: 'B',
          inline: [{ kind: 'element', nodeId: 2 }],
          text_metrics: { width: 9, ascent: 7, descent: 2, normal_line_height: 10, x_height: 3, strut_ascent: 7, line_ascent: 7, line_box_height: 10 },
          font_metrics: { ascent: 7, descent: 2, strut_ascent: 7, normal_line_height: 10, line_ascent: 7, line_box_height: 10, primary_normal_line_height: 10, primary_line_ascent: 7 },
          metrics_rev: 2,
        },
      },
      {
        key: 'snakeBundleNode',
        parentKey: 'root',
        order: 4,
        tag: 's',
        style: { display: 'block' },
        bundle: { text: 'snake', inline: null, text_metrics: null, font_metrics: null, metrics_rev: 3 },
      },
      {
        key: 'emptyBundleNode',
        parentKey: 'root',
        order: 5,
        tag: 'em',
        style: { display: 'block' },
        textBundle: { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 },
      },
    ],
  };
}

function expectedFullSnapshot(session, treeKey) {
  const rec = session._trees.get(treeKey);
  const nodes = rec.orderedNodes;
  const localIndex = new Map(nodes.map((node, index) => [node.key, index]));
  const expectedAux = [];
  const expectedRecords = [];
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    const tagBytes = Buffer.from(node.tag || '', 'utf8');
    const tagOff = expectedAux.length;
    expectedAux.push(...tagBytes);
    const bundleBytes = encodeTextBundle(node.bundle);
    const textBundleOff = expectedAux.length;
    expectedAux.push(...bundleBytes);
    let flags = AUDIT_NODE_FLAGS.HAS_TEXT;
    let firstStyleId = 0;
    let firstFontOff = 0;
    if (node.firstLine) {
      flags |= AUDIT_NODE_FLAGS.FIRST_LINE;
      firstStyleId = node.firstLine.styleId;
      if (node.firstLine.fontMetrics) {
        flags |= AUDIT_NODE_FLAGS.HAS_FIRST_FONT_METRICS;
        firstFontOff = expectedAux.length;
        expectedAux.push(...auxFontMetricsBytes(node.firstLine.fontMetrics));
      }
    }
    if (node.intrinsic) flags |= AUDIT_NODE_FLAGS.HAS_INTRINSIC;
    if (node.transformContainingBlock) flags |= AUDIT_NODE_FLAGS.TRANSFORM_CB;
    expectedRecords.push({
      kernelNodeId: node.kernelNodeId,
      parentLocal: node.parentKey === null ? -1 : localIndex.get(node.parentKey),
      parentKernelNodeId: node.parentKernelNodeId || 0,
      styleId: node.styleId,
      flags,
      order: node.order >>> 0,
      firstStyleId,
      intrinsicW: node.intrinsic ? node.intrinsic[0] : 0,
      intrinsicH: node.intrinsic ? node.intrinsic[1] : 0,
      colSpan: node.colSpan || 1,
      rowSpan: node.rowSpan || 1,
      textBundleOff,
      firstFontOff,
      tagOff,
      tagLen: tagBytes.length,
    });
  }
  return {
    nodes,
    expectedAux,
    expectedRecords,
    expectedInput: session._inputScratch.subarray(0, nodes.length * AUDIT_NODE_STRIDE),
  };
}

test('M331: mountTree records, aux and wasm buffers stay canonical for alias/prototype/firstLine/textBundle edges', async () => {
  const s1 = await freshSession();
  const s2 = await freshSession();
  try {
    const r1 = s1.mountTree('t', makeEdgeDescriptor());
    const r2 = s2.mountTree('t', makeEdgeDescriptor());
    assert.equal(r1.status, AUDIT_STATUS_OK);
    assert.equal(r2.status, AUDIT_STATUS_OK);
    assert.equal(r1.boxCount, 7);
    assert.equal(r2.boxCount, 7);
    assert.deepEqual(Array.from(r1.boxesSoA.raw), Array.from(r2.boxesSoA.raw), 'cross-session boxes must be bit-identical');
    assert.deepEqual(Array.from(r1.boxesSoA.nodeKeys), Array.from(r2.boxesSoA.nodeKeys));

    const { nodes, expectedAux, expectedRecords, expectedInput } = expectedFullSnapshot(s1, 't');
    assert.equal(nodes.length, 7);
    assert.deepEqual(
      Array.from(s1._auxScratch.subarray(0, s1._auxLength)),
      expectedAux,
      'aux (tag + textBundle + firstLine fontMetrics) bytes must match canonical encoders',
    );
    const records = s1._buildFullRecords(s1._trees.get('t'));
    assert.deepEqual(records, expectedRecords, '_buildFullRecords record shapes/offsets must match canonical layout');
    assert.deepEqual(Array.from(expectedInput), Array.from(s2._inputScratch.subarray(0, 7 * AUDIT_NODE_STRIDE)));

    const styleIds = Array.from(s1._stylesById.keys());
    const parsed = parseStyleBuffer(s1, styleIds);
    assert.equal(parsed.count, s1._stylesById.size);
    for (let i = 0; i < styleIds.length; i += 1) {
      assert.deepEqual(
        Array.from(parsed.entries[i].bytes),
        Array.from(encodeStyleRecord(s1._stylesById.get(styleIds[i]))),
        `mounted style record drift for style ${styleIds[i]}`,
      );
    }
    // Snake_case alias values reached the model.
    const alias = s1._trees.get('t').nodes.get('aliasChild');
    assert.equal(alias.parentKey, 'root');
    assert.equal(alias.colSpan, 2);
    assert.equal(alias.rowSpan, 3);
    assert.equal(alias.transformContainingBlock, true);
    assert.deepEqual(alias.intrinsic, [12.5, 7.25]);
    assert.ok(alias.firstLine && alias.firstLine.fontMetrics && alias.firstLine.fontMetrics.primaryLineAscent === 9);
    const tNodes = s1._trees.get('t').nodes;
    assert.deepEqual(s1._stylesById.get(tNodes.get('protoStyle').styleId), normalizeStyle({ width: '40px', height: '10px' }));
    assert.equal(tNodes.get('protoStyle').styleId, s1._registerStyle({ width: '40px', height: '10px' }).id);
    assert.equal(tNodes.get('emptyStyle').styleId, s1._registerStyle({}).id, 'null style resolves to the default style');
  } finally {
    s1.disposeAll();
    s2.disposeAll();
  }
});

test('M331: _buildFullRecords rejects a missing parent with UNKNOWN_PARENT', async () => {
  const session = await freshSession();
  try {
    assert.throws(
      () => session._buildFullRecords({
        orderedNodes: [{
          key: 'a', tag: 'div', parentKey: 'ghost', kernelNodeId: 1, styleId: 1, order: 0,
          intrinsic: null, firstLine: null, colSpan: 1, rowSpan: 1, transformContainingBlock: false,
          parentKernelNodeId: 0, textRef: 1, bundle: { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 },
        }],
      }),
      (err) => err instanceof AuditKernelSessionError && err.code === 'UNKNOWN_PARENT',
    );
  } finally {
    session.disposeAll();
  }
});

test('M331: _registerStyle content/identity memo keeps pairing, copies, getter reads and error contracts', async () => {
  const session = await freshSession();
  try {
    const a = { display: 'block', width: '10px', fontSize: '14px' };
    const r1 = session._registerStyle({ ...a });
    assert.equal(r1.isNew, true);
    assert.deepEqual(r1.style, normalizeStyle(a));
    assert.notEqual(r1.style, session._stylesById.get(r1.id), 'returned style must not alias the registry object');
    const memoSizeAfterNew = session._styleMemoByRawKey.size;
    assert.ok(memoSizeAfterNew >= 2, 'default + new style memo entries');

    const r2 = session._registerStyle({ ...a });
    assert.equal(r2.id, r1.id);
    assert.equal(r2.isNew, false);
    assert.notEqual(r2.style, r1.style, 'each call must return a fresh style copy');
    assert.notEqual(r2.style, session._stylesById.get(r1.id));
    r2.style.width = '777px';
    assert.deepEqual(session._stylesById.get(r1.id), normalizeStyle(a), 'mutating returned style must not corrupt registry');

    const reordered = {};
    for (const k of Object.keys(a).reverse()) reordered[k] = a[k];
    assert.equal(session._registerStyle(reordered).id, r1.id, 'key order must not matter');
    assert.equal(session._registerStyle({ ...a, fontStyle: undefined }).id, r1.id, 'undefined fields must be dropped');

    const registryStyle = session._stylesById.get(r1.id);
    const identity = session._registerStyle(registryStyle);
    assert.equal(identity.id, r1.id);
    assert.equal(identity.isNew, false);
    assert.notEqual(identity.style, registryStyle, 'identity path must still return a copy');

    // Pairing: swapped values must never collide.
    const swappedA = session._registerStyle({ left: '10px', top: '20px' });
    const swappedB = session._registerStyle({ left: '20px', top: '10px' });
    assert.notEqual(swappedA.id, swappedB.id);
    assert.deepEqual(swappedA.style, { left: '10px', top: '20px' });

    // Prototype inheritance is ignored; null-prototype plain objects are accepted.
    const inherited = Object.create({ width: '99px', fontSize: '20px' });
    inherited.display = 'block';
    const inheritedRes = session._registerStyle(inherited);
    assert.deepEqual(inheritedRes.style, { display: 'block' });
    const nullProto = Object.assign(Object.create(null), { width: '10px', display: 'flex' });
    const nullProtoRes = session._registerStyle(nullProto);
    assert.deepEqual(nullProtoRes.style, normalizeStyle(nullProto));
    assert.notEqual(nullProtoRes.id, r1.id);

    // Accessor read semantics match normalizeStyle: filter read + sorted read = 2 reads.
    let reads = 0;
    const getterStyle = { display: 'block' };
    Object.defineProperty(getterStyle, 'width', {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        return reads === 1 ? '10px' : '99px';
      },
    });
    const getterRes = session._registerStyle(getterStyle);
    assert.equal(reads, 2, 'canonical normalizeStyle reads an accessor twice');
    assert.deepEqual(getterRes.style, { display: 'block', width: '99px' });
    const plain99 = session._registerStyle({ display: 'block', width: '99px' });
    assert.equal(plain99.id, getterRes.id);
    assert.equal(plain99.isNew, false);

    let throwingReads = 0;
    const throwingStyle = {};
    Object.defineProperty(throwingStyle, 'width', {
      enumerable: true,
      get() {
        throwingReads += 1;
        throw new Error('getter-boom');
      },
    });
    assert.throws(() => session._registerStyle(throwingStyle), /getter-boom/);
    assert.equal(throwingReads, 1, 'first filter read throws before the sorted read');

    // __proto__ own key: normalizeStyle sets a null prototype and drops the key; the
    // registry keeps that normalized style, while the returned copy is always a plain
    // object ({ ...style }, same as M320/base).
    const protoKey = JSON.parse('{"__proto__":null,"display":"block"}');
    const protoKeyRes = session._registerStyle(protoKey);
    assert.equal(protoKeyRes.id, inheritedRes.id, '__proto__-key style must resolve to the existing {display:block} id');
    assert.deepEqual(protoKeyRes.style, { display: 'block' });
    assert.equal(Object.getPrototypeOf(protoKeyRes.style), Object.prototype);
    assert.equal(Object.getPrototypeOf(session._stylesById.get(protoKeyRes.id)), Object.prototype, 'existing registry style stays the original plain style');
    assert.deepEqual(Object.keys(protoKeyRes.style), ['display']);

    // A null-prototype style created through a __proto__ key is not memoized for plain input:
    // plain equal content must still return a normally-prototyped normalized style like base.
    const protoNullNew = JSON.parse('{"__proto__":null,"width":"123px"}');
    const rProtoNew = session._registerStyle(protoNullNew);
    assert.equal(rProtoNew.isNew, true);
    assert.deepEqual(rProtoNew.style, { width: '123px' });
    assert.equal(Object.getPrototypeOf(rProtoNew.style), Object.prototype);
    assert.equal(Object.getPrototypeOf(session._stylesById.get(rProtoNew.id)), null, 'registry keeps the normalized null-prototype style');
    assert.deepEqual(Object.keys(rProtoNew.style), ['width']);
    const plainSame = session._registerStyle({ width: '123px' });
    assert.equal(plainSame.id, rProtoNew.id);
    assert.equal(plainSame.isNew, false);
    assert.equal(Object.getPrototypeOf(plainSame.style), Object.prototype);
    assert.deepEqual(plainSame.style, { width: '123px' });

    // tower-base M320 raw-content memo parity: normalizeStyle()'s strict plain
    // check came after the loose-isPlainObject raw memo lookup, so loose-plain
    // exotic objects with primitive own data fields could hit an earlier entry.
    for (const exotic of [new Date(0), new Map(), new ArrayBuffer(8)]) {
      const r = session._registerStyle(exotic);
      assert.equal(r.id, 1, 'empty raw key hits the default style id like base');
      assert.equal(r.isNew, false);
      assert.equal(Object.getPrototypeOf(r.style), Object.prototype);
      assert.deepEqual(r.style, {});
    }
    const mapHit = new Map();
    mapHit.display = 'block';
    mapHit.width = '10px';
    mapHit.fontSize = '14px';
    const mapHitRes = session._registerStyle(mapHit);
    assert.equal(mapHitRes.id, r1.id, 'Map own fields matching a raw-memo-eligible style hit it');
    assert.equal(mapHitRes.isNew, false);
    assert.deepEqual(mapHitRes.style, normalizeStyle(a));
    const mapMiss = new Map();
    mapMiss.width = 'never-registered';
    assert.throws(
      () => session._registerStyle(mapMiss),
      (err) => err instanceof Lk2EncodeError && err.code === 'INVALID_TYPE' && err.message === 'style: expected plain object',
    );
    const mapGetterMiss = new Map();
    mapGetterMiss.display = 'block';
    mapGetterMiss.width = '99px';
    assert.throws(
      () => session._registerStyle(mapGetterMiss),
      (err) => err instanceof Lk2EncodeError && err.code === 'INVALID_TYPE',
      'no raw memo entry exists for a style first registered through an accessor',
    );
    const mapProtoKeyMiss = new Map();
    mapProtoKeyMiss.width = '123px';
    assert.throws(
      () => session._registerStyle(mapProtoKeyMiss),
      (err) => err instanceof Lk2EncodeError && err.code === 'INVALID_TYPE',
      'no plain-field raw memo entry exists for a style first registered via __proto__ key',
    );
    const negZeroRaw = session._registerStyle({ zIndex: -0 });
    assert.equal(negZeroRaw.isNew, true);
    const mapNegZeroMiss = new Map();
    mapNegZeroMiss.zIndex = 0;
    assert.throws(
      () => session._registerStyle(mapNegZeroMiss),
      (err) => err instanceof Lk2EncodeError && err.code === 'INVALID_TYPE',
      '-0 inputs never created a raw memo entry',
    );
    const symbolRaw = session._registerStyle({ order: 5, [Symbol('hidden')]: 1 });
    assert.equal(symbolRaw.isNew, true);
    const mapSymbolMiss = new Map();
    mapSymbolMiss.order = 5;
    assert.throws(
      () => session._registerStyle(mapSymbolMiss),
      (err) => err instanceof Lk2EncodeError && err.code === 'INVALID_TYPE',
      'symbol-keyed inputs never created a raw memo entry',
    );

    // Error contract parity.
    const badValues = [
      [NaN, /style\.width: non-finite number NaN/, 'INVALID_STYLE_VALUE'],
      [Infinity, /style\.width: non-finite number Infinity/, 'INVALID_STYLE_VALUE'],
      [{ nested: 1 }, /style\.width: unsupported TaggedValue type object/, 'INVALID_STYLE_VALUE'],
      [[1, 2], /style\.width: unsupported TaggedValue type object/, 'INVALID_STYLE_VALUE'],
      [() => 1, /style\.width: unsupported TaggedValue type function/, 'INVALID_STYLE_VALUE'],
      [Symbol('s'), /style\.width: unsupported TaggedValue type symbol/, 'INVALID_STYLE_VALUE'],
      [10n, /style\.width: unsupported TaggedValue type bigint/, 'INVALID_STYLE_VALUE'],
    ];
    for (const [value, pattern, code] of badValues) {
      assert.throws(
        () => session._registerStyle({ width: value }),
        (err) => err instanceof Lk2EncodeError && err.code === code && pattern.test(err.message),
      );
    }
    assert.throws(
      () => session._registerStyle({ '': 'x' }),
      (err) => err instanceof Lk2EncodeError && err.code === 'INVALID_STYLE_KEY' && err.message === "style: invalid key ''",
    );
    for (const nonObject of [42, 'x', [1]]) {
      assert.throws(
        () => session._registerStyle(nonObject),
        (err) => err instanceof Lk2EncodeError && err.code === 'INVALID_TYPE' && err.message === 'style: expected plain object',
      );
    }
    const negZero = session._registerStyle({ fontSize: -0 });
    assert.deepEqual(negZero.style, { fontSize: 0 });
    assert.equal(negZero.id, session._registerStyle({ fontSize: 0 }).id, '-0 must canonicalize to 0 before keying');
  } finally {
    session.disposeAll();
  }
});

test('M331: failed mount rollback purges style memo entries and keeps later mounts canonical', async () => {
  const session = await freshSession();
  try {
    const desc = {
      viewport: { width: 200, height: 200, dpr: 1 },
      nodes: [
        { key: 'a', tag: 'div', style: { width: '50px', height: '20px', fontFamily: 'RollbackFont', fontSize: '13px' } },
        { key: 'b', parentKey: 'a', tag: 'div', style: { width: '50px', height: '20px', fontFamily: 'RollbackFont', fontSize: '13px' } },
      ],
    };
    const api = session.exports;
    session.exports = { ...api, audit_step: () => 2 };
    let failed;
    try {
      failed = session.mountTree('fail', structuredClone(desc));
    } finally {
      session.exports = api;
    }
    assert.equal(failed.status, 2);
    assert.equal(failed.needsFull, true);
    assert.equal(session._stylesById.has(2), false, 'rolled-back style id must be purged');
    const liveIds = new Set(session._stylesById.keys());
    for (const [, hit] of session._styleMemoByRawKey) {
      assert.ok(liveIds.has(hit.id), `memo leaked rolled-back style id ${hit.id}`);
    }
    for (const [id, key] of session._styleKeysById) {
      assert.equal(session._styleIds.get(key), id, 'style key/id maps must remain bijective after rollback');
    }
    const ok = session.mountTree('ok', structuredClone(desc));
    assert.equal(ok.status, AUDIT_STATUS_OK);
    assert.equal(ok.boxCount, 2);
    const rec = session._trees.get('ok');
    assert.equal(rec.nodes.get('a').styleId, rec.nodes.get('b').styleId);
    assert.ok(session._stylesById.has(rec.nodes.get('a').styleId));
    const parsed = parseStyleBuffer(session, Array.from(session._stylesById.keys()));
    for (let i = 0; i < parsed.entries.length; i += 1) {
      const entry = parsed.entries[i];
      assert.deepEqual(
        Array.from(entry.bytes),
        Array.from(encodeStyleRecord(session._stylesById.get(entry.id))),
        'remount after rollback must encode canonical style records',
      );
    }
  } finally {
    session.disposeAll();
  }
});

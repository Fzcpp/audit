// M383 contract tests: RecordView/aux decode simplification (ASCII UTF-8 fast path,
// merged inline text option decode, cold first-line decoder, outlined f32/opt_f32),
// tag classification for layout (tag_flags u8 on NodeSlot instead of per-node String)
// and cold-audit allocation reductions (single-entry variant vec, exact cache_store
// node capacity, sequential alloc_text_ref). Expectations below were captured from
// the M375 base artifact (sha256 54d657b1...b6b2, 524,588 B) before this change;
// this file passes on both the base and the M383 wasm.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { encodeStyleRecord } from '../../src/lk2/frame.mjs';
import {
  AUDIT_STATUS_OK,
  AUDIT_STATUS_RESYNC,
  AUDIT_STATUS_PROTOCOL_ERROR,
  AUDIT_NODE_STRIDE,
  AUDIT_NODE_OFFSETS,
  AUDIT_NODE_FLAGS,
  AUDIT_OUTPUT_STRIDE,
  AUDIT_OUT_COLUMNS,
} from '../../kernel/session.mjs';
import { createAuditKernelSession } from '../../kernel/session.mjs';
import { readOwnWasm } from './helpers.mjs';
import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { createSyntheticAdvanceTable } from '../../prototypes/mountir/font-metrics-provider.mjs';
import {
  createFullSceneBundle,
  buildDeckShellInstances,
  buildDeckCardInstances,
  buildHudInstances,
} from '../../prototypes/mountir/presets.mjs';

const VIEWPORT = { width: 400, height: 400, dpr: 1 };
const f32 = (v) => Math.fround(v);
const hashJson = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function rowsOf(res) {
  const s = res.boxesSoA;
  const out = {};
  for (let i = 0; i < s.boxCount; i += 1) {
    out[String(s.nodeKeys[i])] = {
      rect: [s.x[i], s.y[i], s.w[i], s.h[i]].map(f32),
      content: [s.contentX[i], s.contentY[i], s.contentW[i], s.contentH[i]].map(f32),
      baseline: f32(s.baselineY[i]),
      lineCount: s.lineCount[i],
      flags: s.flags[i],
    };
  }
  return out;
}

const TM = { width: 40, ascent: 15, descent: 5, normalLineHeight: 20, xHeight: 8, strutAscent: 15, lineAscent: 15, lineBoxHeight: 20 };
const FM = { ascent: 15, descent: 5, strutAscent: 15, normalLineHeight: 20, lineAscent: 15, lineBoxHeight: 20, primaryNormalLineHeight: 20, primaryLineAscent: 15 };
function inlineText(over = {}) {
  return {
    kind: 'text', width: 40, ascent: 15, descent: 5, normalLineHeight: 20, trimWidth: 40,
    strutAscent: 15, text: 'AB', textOffset: 0, advances: [10, 10], lineAscent: 15,
    lineBoxHeight: 20, advanceOnly: false, naturalLineHeight: 20, firstLine: null, ...over,
  };
}

function tagTree() {
  const nodes = [{
    key: 'root', tag: 'div',
    style: { display: 'block', width: '300px', fontSize: '16px', lineHeight: '20px' },
  }];
  const add = (key, tag, style, extra = {}, parentKey = 'root') => nodes.push({ key, tag, parentKey, style, ...extra });
  add('btnInline', 'button', { display: 'inline-block', height: '20px', fontSize: '16px', lineHeight: '20px' }, { text: 'Go' });
  add('inputInline', 'input', { display: 'inline-block', height: '20px', fontSize: '16px', lineHeight: '20px' }, { text: 'Go' });
  add('selectInline', 'select', { display: 'inline-block', height: '20px', fontSize: '16px', lineHeight: '20px' }, { text: 'Go' });
  add('textareaInline', 'textarea', { display: 'inline-block', height: '20px', fontSize: '16px', lineHeight: '20px' }, { text: 'Go' });
  add('divInline', 'div', { display: 'inline-block', height: '20px', fontSize: '16px', lineHeight: '20px' }, { text: 'Go' });
  add('unknownInline', 'custom', { display: 'inline-block', height: '20px', fontSize: '16px', lineHeight: '20px' }, { text: 'Go' });
  add('btnBlock', 'button', { display: 'block', width: '120px', height: '40px', fontSize: '16px', lineHeight: '20px' }, { text: 'Go' });
  add('divBlock', 'div', { display: 'block', width: '120px', height: '40px', fontSize: '16px', lineHeight: '20px' }, { text: 'Go' });
  add('inlineFlow', 'div', { display: 'block', width: '200px', fontSize: '16px', lineHeight: '20px' });
  add('t1', 'span', { display: 'inline' }, { text: 'AA' }, 'inlineFlow');
  add('br1', 'br', { display: 'inline' }, {}, 'inlineFlow');
  add('t2', 'span', { display: 'inline' }, { text: 'BB' }, 'inlineFlow');
  add('inlineFlowNoBr', 'div', { display: 'block', width: '200px', fontSize: '16px', lineHeight: '20px' });
  add('n1', 'span', { display: 'inline' }, { text: 'AA' }, 'inlineFlowNoBr');
  add('n2', 'span', { display: 'inline' }, { text: 'BB' }, 'inlineFlowNoBr');
  const autoStyle = { display: 'block', height: '20px', fontSize: '16px', lineHeight: '20px' };
  add('btnAuto', 'button', autoStyle, { text: 'Go' });
  add('inputAuto', 'input', autoStyle, { text: 'Go' });
  add('selectAuto', 'select', autoStyle, { text: 'Go' });
  add('textareaAuto', 'textarea', autoStyle, { text: 'Go' });
  add('divAuto', 'div', autoStyle, { text: 'Go' });
  add('unicodeTagAuto', '按钮', autoStyle, { text: 'Go' });
  add('btnCenter', 'button', { display: 'block', width: '120px', height: '40px', fontSize: '16px', lineHeight: '20px' });
  add('cBtnChild', 'div', { display: 'block', width: '20px', height: '20px' }, {}, 'btnCenter');
  add('divCenter', 'div', { display: 'block', width: '120px', height: '40px', fontSize: '16px', lineHeight: '20px' });
  add('cDivChild', 'div', { display: 'block', width: '20px', height: '20px' }, {}, 'divCenter');
  return { nodes };
}

const BUNDLE_CASES = {
  bFull: { text: 'AB', inline: [inlineText()], textMetrics: TM, fontMetrics: FM, metricsRev: 1 },
  bNoOptionals: { text: 'AB', inline: [inlineText({ text: null, textOffset: null, advances: null })], textMetrics: null, fontMetrics: null, metricsRev: 0 },
  bFirstLine: {
    text: 'AB',
    inline: [inlineText({ firstLine: { width: 25, ascent: 14, descent: 4, normalLineHeight: null, trimWidth: 12, strutAscent: 14, naturalLineHeight: null, lineAscent: 14, lineBoxHeight: 20, advances: [5, 5] } })],
    textMetrics: TM, fontMetrics: FM, metricsRev: 7,
  },
  bFontOnly: { text: '', inline: null, textMetrics: null, fontMetrics: FM, metricsRev: 3 },
  bEmpty: { text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 },
  bUnicode: { text: '按钮', inline: [inlineText({ text: '按钮', textOffset: 1, advances: [12, 8] })], textMetrics: TM, fontMetrics: FM, metricsRev: 5 },
};

const TAG_TREE_HASH = 'c64289f57650073435acec6bf02a56b448be548ebe5389e77ec96321c8121dbe';
const BUNDLES_HASH = '634541691426afb6f85f535a9f0fe0704acd5bd7f20ae048ea7b0e2edac98e9f';
const BOX241_ROWS_HASH = '96691f212c808489fd598b34978ff8b288ae213939c140d241fa9bcf674fcbbd';

test('M383 tag classification (button/input/select/textarea/br) keeps base layout boxes; unknown and unicode tags stay neutral', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  try {
    const res = session.mountTree('m383:tags', { viewport: VIEWPORT, ...tagTree() });
    assert.equal(res.status, AUDIT_STATUS_OK);
    const rows = rowsOf(res);
    assert.equal(Object.keys(rows).length, 26);
    assert.equal(hashJson(rows), TAG_TREE_HASH, 'full tag-tree rows hash matches base artifact');
    // Form-control shrink-to-fit applies to all four tags, not to div/custom/unicode.
    for (const key of ['btnAuto', 'inputAuto', 'selectAuto', 'textareaAuto']) {
      assert.deepEqual(rows[key].rect, [0, rows[key].rect[1], 28, 20], `${key} shrinks to content width`);
    }
    assert.equal(rows.divAuto.rect[2], 300, 'div width:auto fills the 300px root');
    assert.equal(rows.unicodeTagAuto.rect[2], 300, 'non-ASCII unknown tag stays neutral');
    // Button-only vertical centering: inner child drops by (40 - 20) / 2 = 10.
    assert.equal(rows.cBtnChild.rect[1], rows.btnCenter.rect[1] + 10);
    assert.equal(rows.cDivChild.rect[1], rows.divCenter.rect[1]);
    assert.notEqual(rows.btnCenter.rect[1], rows.divCenter.rect[1]);
    // <br> forces a new line: flow with br is 2 lines (h=44) vs 1 line (h=22).
    assert.equal(rows.inlineFlow.rect[3], 44);
    assert.equal(rows.inlineFlowNoBr.rect[3], 22);
    assert.ok(rows.t2.rect[1] > rows.t1.rect[1], '<br> pushed the second span onto a second line');
    assert.equal(rows.br1.rect[2], 0);
  } finally {
    session.disposeAll();
  }
});

test('M383 inline text bundle decode (options present/absent, firstLine, element entry, unicode) matches base boxes', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  try {
    const actual = {};
    const expected = {
      bFull: { root: { rect: [0, 0, 200, 60], baseline: 15, lineCount: 1 } },
      bNoOptionals: { root: { rect: [0, 0, 200, 60], baseline: 0, lineCount: 0 } },
      bFirstLine: { root: { rect: [0, 0, 200, 60], baseline: 15, lineCount: 1 } },
      bFontOnly: { root: { rect: [0, 0, 200, 60], baseline: 0, lineCount: 0 } },
      bEmpty: { root: { rect: [0, 0, 200, 60], baseline: 0, lineCount: 0 } },
      bUnicode: { root: { rect: [0, 0, 200, 60], baseline: 15, lineCount: 1 } },
    };
    for (const [name, bundle] of Object.entries(BUNDLE_CASES)) {
      const r = session.mountTree(`m383:${name}`, {
        viewport: VIEWPORT,
        nodes: [{ key: 'root', tag: 'div', style: { display: 'block', width: '200px', height: '60px', fontSize: '16px', lineHeight: '20px' }, textBundle: bundle }],
      });
      assert.equal(r.status, AUDIT_STATUS_OK, `${name} status`);
      actual[name] = { status: r.status, rows: rowsOf(r) };
      assert.deepEqual(actual[name].rows.root.rect, expected[name].root.rect, `${name} rect`);
      assert.equal(actual[name].rows.root.baseline, expected[name].root.baseline, `${name} baseline`);
      assert.equal(actual[name].rows.root.lineCount, expected[name].root.lineCount, `${name} lineCount`);
    }
    const multi = session.mountTree('m383:multi', {
      viewport: VIEWPORT,
      nodes: [
        {
          key: 'root', tag: 'div', style: { display: 'block', width: '200px', fontSize: '16px', lineHeight: '20px' },
          text: 'AB', inline: [inlineText(), { kind: 'element', nodeKey: 'kid' }], textMetrics: TM, fontMetrics: FM, metricsRev: 2,
        },
        { key: 'kid', tag: 'span', parentKey: 'root', style: { display: 'inline', fontSize: '16px', lineHeight: '20px' }, textBundle: BUNDLE_CASES.bFull },
      ],
    });
    assert.equal(multi.status, AUDIT_STATUS_OK);
    actual.multi = { status: multi.status, rows: rowsOf(multi) };
    assert.deepEqual(actual.multi.rows.root.rect, [0, 0, 200, 20]);
    assert.deepEqual(actual.multi.rows.kid.rect, [20, 0, 40, 20]);
    assert.equal(hashJson(actual), BUNDLES_HASH, 'all bundle cases hash matches base artifact');
  } finally {
    session.disposeAll();
  }
});

test('M383 tag/text delta updates (classification change, unknown->unknown, firstLine->null options) match base', async () => {
  const session = await createAuditKernelSession(readOwnWasm());
  try {
    const style = { display: 'block', height: '20px', fontSize: '16px', lineHeight: '20px' };
    const r0 = session.mountTree('m383:dTag', { viewport: VIEWPORT, nodes: [{ key: 'root', tag: 'div', style, text: 'Go' }] });
    assert.equal(r0.status, AUDIT_STATUS_OK);
    const widths = [rowsOf(r0).root.rect[2]];
    for (const tag of ['button', 'custom', 'div', 'button']) {
      const r = session.updateDelta('m383:dTag', { nodes: [{ key: 'root', tag }] });
      assert.equal(r.status, AUDIT_STATUS_OK, `delta tag ${tag} status`);
      widths.push(rowsOf(r).root.rect[2]);
    }
    assert.deepEqual(widths, [400, 28, 400, 400, 28], 'button shrinks, unknown tags stay block-filled');

    const textStyle = { display: 'block', width: '200px', height: '60px', fontSize: '16px', lineHeight: '20px' };
    const t1 = session.mountTree('m383:dText', { viewport: VIEWPORT, nodes: [{ key: 'root', tag: 'div', style: textStyle, textBundle: BUNDLE_CASES.bFull }] });
    const rows1 = rowsOf(t1);
    const t2 = session.updateDelta('m383:dText', { nodes: [{ key: 'root', textBundle: BUNDLE_CASES.bFirstLine }] });
    const rows2 = rowsOf(t2);
    const t3 = session.updateDelta('m383:dText', { nodes: [{ key: 'root', textBundle: BUNDLE_CASES.bNoOptionals }] });
    const rows3 = rowsOf(t3);
    assert.equal(t1.status, AUDIT_STATUS_OK);
    assert.equal(t2.status, AUDIT_STATUS_OK);
    assert.equal(t3.status, AUDIT_STATUS_OK);
    assert.deepEqual([rows1.root.baseline, rows1.root.lineCount], [15, 1]);
    assert.deepEqual([rows2.root.baseline, rows2.root.lineCount], [15, 1]);
    assert.deepEqual([rows3.root.baseline, rows3.root.lineCount], [0, 0]);
  } finally {
    session.disposeAll();
  }
});

// Raw wire helpers (same byte layout as kernel/session.mjs audit buffers).
const u32b = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0, 0); return [...b]; };
const f32b = (v) => { const b = Buffer.alloc(4); b.writeFloatLE(v, 0); return [...b]; };
const varint = (v) => {
  const out = [];
  let x = v >>> 0;
  while (x >= 0x80) { out.push((x & 0x7f) | 0x80); x >>>= 7; }
  out.push(x);
  return out;
};
const utf8 = (s) => [...Buffer.from(s, 'utf8')];
const strWire = (s) => [...varint(Buffer.byteLength(s, 'utf8')), ...utf8(s)];
const optF32 = (v) => (v == null ? [0] : [1, ...f32b(v)]);
const optStr = (s) => (s == null ? [0] : [1, ...strWire(s)]);
const optU32 = (v) => (v == null ? [0] : [1, ...varint(v)]);
const optF32Arr = (a) => (a == null ? [0] : [1, ...varint(a.length), ...a.flatMap(f32b)]);
function textMetricsWire(tm) {
  return [...f32b(tm.width), ...f32b(tm.ascent), ...f32b(tm.descent), ...optF32(tm.normalLineHeight),
    ...f32b(tm.xHeight), ...f32b(tm.strutAscent), ...f32b(tm.lineAscent), ...f32b(tm.lineBoxHeight)];
}
function fontMetricsWire(fm) {
  return [...f32b(fm.ascent), ...f32b(fm.descent), ...f32b(fm.strutAscent), ...optF32(fm.normalLineHeight),
    ...f32b(fm.lineAscent), ...f32b(fm.lineBoxHeight), ...optF32(fm.primaryNormalLineHeight), ...optF32(fm.primaryLineAscent)];
}
function firstLineWire(fl) {
  return [...f32b(fl.width), ...f32b(fl.ascent), ...f32b(fl.descent), ...optF32(fl.normalLineHeight),
    ...optF32(fl.trimWidth), ...f32b(fl.strutAscent), ...optF32(fl.naturalLineHeight),
    ...f32b(fl.lineAscent), ...f32b(fl.lineBoxHeight), ...optF32Arr(fl.advances)];
}
function inlineTextWire(e) {
  return [0, ...f32b(e.width), ...f32b(e.ascent), ...f32b(e.descent), ...optF32(e.normalLineHeight),
    ...optF32(e.trimWidth), ...f32b(e.strutAscent), ...optStr(e.text), ...optU32(e.textOffset),
    ...optF32Arr(e.advances), ...f32b(e.lineAscent), ...f32b(e.lineBoxHeight), e.advanceOnly ? 1 : 0,
    ...optF32(e.naturalLineHeight), e.firstLine ? [1, ...firstLineWire(e.firstLine)] : [0]];
}
function bundleWire({ text = '', inline = null, textMetrics = null, fontMetrics = null, metricsRev = 0 }) {
  const out = [...strWire(text)];
  if (inline == null) out.push(0);
  else {
    out.push(1, ...varint(inline.length));
    for (const entry of inline) {
      if (entry.kind === 'element') out.push(1, ...varint(entry.nodeId));
      else out.push(...inlineTextWire(entry));
    }
  }
  if (textMetrics == null) out.push(0); else out.push(1, ...textMetricsWire(textMetrics));
  if (fontMetrics == null) out.push(0); else out.push(1, ...fontMetricsWire(fontMetrics));
  out.push(...u32b(metricsRev));
  return out;
}
function rawTextEntry(over = {}) {
  return {
    kind: 'text', width: 40, ascent: 15, descent: 5, normalLineHeight: 20, trimWidth: 40, strutAscent: 15,
    text: 'AB', textOffset: 0, advances: [10, 10], lineAscent: 15, lineBoxHeight: 20, advanceOnly: false,
    naturalLineHeight: 20, firstLine: null, ...over,
  };
}
const RAW_STYLES = [
  { id: 1, style: { display: 'block', height: '20px', fontSize: '16px', lineHeight: '20px' } },
  { id: 2, style: { display: 'inline-block', height: '20px', fontSize: '16px', lineHeight: '20px' } },
];
function writeStyleRecords(api, records) {
  const recs = records.map((r) => ({ id: r.id, bytes: r.bytes ?? encodeStyleRecord(r.style ?? {}) }));
  let total = 4;
  for (const rec of recs) total += 8 + rec.bytes.byteLength;
  assert.ok(api.audit_style_ensure_capacity(total) > 0);
  const ptr = api.audit_style_ptr();
  const buf = new Uint8Array(api.memory.buffer, ptr, total);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  dv.setUint32(0, recs.length, true);
  let pos = 4;
  for (const rec of recs) {
    dv.setUint32(pos, rec.id, true);
    dv.setUint32(pos + 4, rec.bytes.byteLength, true);
    buf.set(rec.bytes, pos + 8);
    pos += 8 + rec.bytes.byteLength;
  }
}
function writeAux(api, bytes) {
  assert.ok(api.audit_aux_ensure_capacity(Math.max(64, bytes.length)) > 0);
  const ptr = api.audit_aux_ptr();
  const buf = new Uint8Array(api.memory.buffer, ptr, Math.max(64, bytes.length));
  buf.fill(0);
  buf.set(bytes);
}
function writeNodes(api, nodes) {
  const total = Math.max(64, nodes.length * AUDIT_NODE_STRIDE);
  assert.ok(api.audit_input_ensure_capacity(total) > 0);
  const ptr = api.audit_input_ptr();
  const buf = new Uint8Array(api.memory.buffer, ptr, total);
  buf.fill(0);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  nodes.forEach((node, i) => {
    const base = i * AUDIT_NODE_STRIDE;
    dv.setUint32(base + AUDIT_NODE_OFFSETS.nodeId, node.id >>> 0, true);
    dv.setInt32(base + AUDIT_NODE_OFFSETS.parentLocal, node.parentLocal ?? -1, true);
    dv.setUint32(base + AUDIT_NODE_OFFSETS.styleId, (node.styleId ?? 1) >>> 0, true);
    dv.setUint32(base + AUDIT_NODE_OFFSETS.flags, (node.flags ?? 0) >>> 0, true);
    dv.setUint32(base + AUDIT_NODE_OFFSETS.order, (node.order ?? 0) >>> 0, true);
    dv.setUint32(base + AUDIT_NODE_OFFSETS.textIndex, (node.textIndex ?? 0) >>> 0, true);
    dv.setUint32(base + AUDIT_NODE_OFFSETS.auxOffset, (node.auxOffset ?? 0) >>> 0, true);
    dv.setUint32(base + AUDIT_NODE_OFFSETS.firstStyleId, (node.firstStyleId ?? 0) >>> 0, true);
    dv.setUint32(base + AUDIT_NODE_OFFSETS.colSpan, 1, true);
    dv.setUint32(base + AUDIT_NODE_OFFSETS.rowSpan, 1, true);
    dv.setUint32(base + AUDIT_NODE_OFFSETS.tagOff, (node.tagOff ?? 0) >>> 0, true);
    dv.setUint32(base + AUDIT_NODE_OFFSETS.tagLen, (node.tagLen ?? 0) >>> 0, true);
  });
}
function rowsOrdered(api) {
  const count = api.audit_box_count();
  const stride = api.audit_output_stride();
  assert.equal(stride, AUDIT_OUTPUT_STRIDE);
  const out = new Float32Array(api.memory.buffer, api.audit_output_ptr(), count * stride);
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    const b = i * stride;
    rows.push({
      nodeId: out[b + AUDIT_OUT_COLUMNS.nodeId], x: out[b + AUDIT_OUT_COLUMNS.x], y: out[b + AUDIT_OUT_COLUMNS.y],
      w: out[b + AUDIT_OUT_COLUMNS.w], h: out[b + AUDIT_OUT_COLUMNS.h], baseline: out[b + AUDIT_OUT_COLUMNS.baselineY],
      lineCount: out[b + AUDIT_OUT_COLUMNS.lineCount],
    });
  }
  return rows;
}
function tagAuxBundle(tag, bundleBytes) {
  const tagBytes = utf8(tag);
  return { aux: [...tagBytes, ...bundleBytes], tagOff: 0, tagLen: tagBytes.length, textIndex: tagBytes.length };
}

test('M383 raw wire decode: malformed tags/text/bundles/firstLine reject PROTOCOL_ERROR; valid unicode and rich bundles match base', async () => {
  const { instance } = await WebAssembly.instantiate(readOwnWasm(), {});
  const api = instance.exports;
  writeStyleRecords(api, RAW_STYLES);
  const H = AUDIT_NODE_FLAGS.HAS_TEXT;
  const emptyBundle = bundleWire({});
  const fullBundle = bundleWire({ text: 'AB', inline: [rawTextEntry()], textMetrics: TM, fontMetrics: FM, metricsRev: 1 });
  let sid = 93000;
  const runCase = ({ aux, node }) => {
    const id = sid++;
    assert.equal(api.audit_session_new(id, 300, 200, 1), 0);
    writeAux(api, aux);
    writeNodes(api, [{ id: 1, parentLocal: -1, styleId: 1, order: 0, flags: H, ...node }]);
    const status = api.audit_step(id, 0, 1, 300, 200);
    const rows = status === AUDIT_STATUS_OK ? rowsOrdered(api) : [];
    api.audit_session_free(id);
    return { status, rows };
  };
  // valid non-ASCII tag (UTF-8 validated through the non-ASCII branch)
  {
    const t = tagAuxBundle('按钮', emptyBundle);
    const r = runCase({ aux: t.aux, node: { tagOff: t.tagOff, tagLen: t.tagLen, textIndex: t.textIndex } });
    assert.equal(r.status, AUDIT_STATUS_OK);
    assert.deepEqual([r.rows[0].w, r.rows[0].h], [300, 20]);
  }
  // malformed tag / text / bundle / first-line wire cases
  const malformed = {
    invalidUtf8Tag: { aux: [0xff, ...emptyBundle], node: { tagOff: 0, tagLen: 1, textIndex: 1 } },
    tagOutOfRange: { aux: utf8('div'), node: { tagOff: 2, tagLen: 2 } },
    tagOverflow: { aux: utf8('div'), node: { tagOff: 0xfffffff0, tagLen: 32 } },
    invalidUtf8Text: { aux: [...utf8('div'), 1, 0xff, 0, 0, 0, 0, 0, 0, 0], node: { tagOff: 0, tagLen: 3, textIndex: 3 } },
    varintOverlong: { aux: [...utf8('div'), 0x80, 0x80, 0x80, 0x80, 0x10, 0, 0, 0, 0], node: { tagOff: 0, tagLen: 3, textIndex: 3 } },
    invalidInlineKind: { aux: [...utf8('div'), ...strWire('AB'), 1, ...varint(1), 2], node: { tagOff: 0, tagLen: 3, textIndex: 3 } },
    invalidInlineBool: { aux: [...utf8('div'), ...strWire(''), 2], node: { tagOff: 0, tagLen: 3, textIndex: 3 } },
    advancesOverrun: {
      aux: [...utf8('div'), ...strWire(''), 1, ...varint(1), 0, ...f32b(40), ...f32b(15), ...f32b(5), 0, 0, ...f32b(15), 0, 0, 1, ...varint(1000)],
      node: { tagOff: 0, tagLen: 3, textIndex: 3 },
    },
    firstLineOverlongAdvances: {
      aux: [...utf8('div'), ...strWire('AB'), 1, ...varint(1), 0, ...f32b(40), ...f32b(15), ...f32b(5), 0, 0, ...f32b(15), 1,
        ...strWire('AB'), 0, 0, ...f32b(14), ...f32b(20), 0, 0, 1,
        ...f32b(25), ...f32b(14), ...f32b(4), 0, 0, ...f32b(14), 0, ...f32b(14), ...f32b(20), 1, 0x80, 0x80, 0x80, 0x80, 0x10],
      node: { tagOff: 0, tagLen: 3, textIndex: 3 },
    },
    elementNodeIdZero: { aux: [...utf8('div'), ...bundleWire({ text: '', inline: [{ kind: 'element', nodeId: 0 }] })], node: { tagOff: 0, tagLen: 3, textIndex: 3 } },
    elementRootSentinel: { aux: [...utf8('div'), ...bundleWire({ text: '', inline: [{ kind: 'element', nodeId: 0xffffffff }] })], node: { tagOff: 0, tagLen: 3, textIndex: 3 } },
  };
  for (const [name, wire] of Object.entries(malformed)) {
    const r = runCase(wire);
    assert.equal(r.status, AUDIT_STATUS_PROTOCOL_ERROR, `${name} must be PROTOCOL_ERROR(2)`);
    assert.equal(r.rows.length, 0, `${name} emits no boxes`);
  }
  // valid rich bundle: textOffset + advances + firstLine (with firstLine advances)
  {
    const b = bundleWire({
      text: 'ABCD',
      inline: [rawTextEntry({
        text: 'CD', textOffset: 2, width: 20, trimWidth: 20, advances: [10, 10],
        firstLine: { width: 25, ascent: 14, descent: 4, normalLineHeight: null, trimWidth: 12, strutAscent: 14, naturalLineHeight: null, lineAscent: 14, lineBoxHeight: 20, advances: [5, 5] },
      })],
      textMetrics: TM, fontMetrics: FM, metricsRev: 9,
    });
    const r = runCase({ aux: [...utf8('div'), ...b], node: { tagOff: 0, tagLen: 3, textIndex: 3 } });
    assert.equal(r.status, AUDIT_STATUS_OK);
    assert.deepEqual([r.rows[0].w, r.rows[0].h, r.rows[0].baseline, r.rows[0].lineCount], [300, 20, 15, 1]);
  }
  // valid null-option bundle (font metrics only)
  {
    const b = bundleWire({
      text: 'AB',
      inline: [rawTextEntry({ normalLineHeight: null, trimWidth: null, text: null, textOffset: null, advances: null, naturalLineHeight: null })],
      textMetrics: null, fontMetrics: FM, metricsRev: 2,
    });
    const r = runCase({ aux: [...utf8('div'), ...b], node: { tagOff: 0, tagLen: 3, textIndex: 3 } });
    assert.equal(r.status, AUDIT_STATUS_OK);
    assert.deepEqual([r.rows[0].w, r.rows[0].h, r.rows[0].baseline, r.rows[0].lineCount], [300, 20, 0, 0]);
  }
  assert.equal(api.audit_session_count(), 0, 'all raw test sessions freed');
  void fullBundle;
});

test('M383 raw wire deltas: SET_TAG classification change / invalid tag isolation / remove+insert text-ref reuse match base', async () => {
  const { instance } = await WebAssembly.instantiate(readOwnWasm(), {});
  const api = instance.exports;
  writeStyleRecords(api, RAW_STYLES);
  const H = AUDIT_NODE_FLAGS.HAS_TEXT;
  const fullBundle = bundleWire({ text: 'AB', inline: [rawTextEntry()], textMetrics: TM, fontMetrics: FM, metricsRev: 1 });
  const emptyBundle = bundleWire({});
  // SET_TAG div -> button (width 300 -> 40 shrink) -> div -> invalid -> RESYNC -> FULL recovery
  {
    const sid = 93100;
    assert.equal(api.audit_session_new(sid, 300, 200, 1), 0);
    const tDiv = tagAuxBundle('div', fullBundle);
    writeAux(api, tDiv.aux);
    writeNodes(api, [{ id: 1, parentLocal: -1, styleId: 1, order: 0, flags: H, tagOff: 0, tagLen: 3, textIndex: 3 }]);
    assert.equal(api.audit_step(sid, 0, 1, 300, 200), AUDIT_STATUS_OK);
    assert.equal(rowsOrdered(api)[0].w, 300);
    const tBtn = tagAuxBundle('button', emptyBundle);
    writeAux(api, tBtn.aux);
    writeNodes(api, [{ id: 1, parentLocal: -1, styleId: 1, order: 0, flags: AUDIT_NODE_FLAGS.SET_TAG | AUDIT_NODE_FLAGS.KEEP_PARENT, tagOff: 0, tagLen: 6 }]);
    assert.equal(api.audit_step(sid, 1, 1, 300, 200), AUDIT_STATUS_OK);
    assert.equal(rowsOrdered(api)[0].w, 40, 'SET_TAG button shrinks width:auto block form control');
    writeAux(api, tDiv.aux);
    writeNodes(api, [{ id: 1, parentLocal: -1, styleId: 1, order: 0, flags: AUDIT_NODE_FLAGS.SET_TAG | AUDIT_NODE_FLAGS.KEEP_PARENT, tagOff: 0, tagLen: 3 }]);
    assert.equal(api.audit_step(sid, 1, 1, 300, 200), AUDIT_STATUS_OK);
    assert.equal(rowsOrdered(api)[0].w, 300, 'SET_TAG div restores fill width');
    writeAux(api, [0xff, 0, 0, 0, 0, 0, 0, 0, 0]);
    writeNodes(api, [{ id: 1, parentLocal: -1, styleId: 1, order: 0, flags: AUDIT_NODE_FLAGS.SET_TAG | AUDIT_NODE_FLAGS.KEEP_PARENT, tagOff: 0, tagLen: 1 }]);
    assert.equal(api.audit_step(sid, 1, 1, 300, 200), AUDIT_STATUS_PROTOCOL_ERROR, 'invalid UTF-8 tag on delta rejects');
    writeNodes(api, [{ id: 1, parentLocal: -1, styleId: 1, order: 0, flags: AUDIT_NODE_FLAGS.KEEP_PARENT, tagOff: 0, tagLen: 3 }]);
    assert.equal(api.audit_step(sid, 1, 1, 300, 200), AUDIT_STATUS_RESYNC, 'failed delta isolates session until FULL');
    writeAux(api, tDiv.aux);
    writeNodes(api, [{ id: 1, parentLocal: -1, styleId: 1, order: 0, flags: H, tagOff: 0, tagLen: 3, textIndex: 3 }]);
    assert.equal(api.audit_step(sid, 0, 1, 300, 200), AUDIT_STATUS_OK, 'FULL recovers after failed delta');
    assert.equal(rowsOrdered(api)[0].w, 300);
    api.audit_session_free(sid);
  }
  // Delta remove + insert reuses freed text ref/slot
  {
    const sid = 93200;
    assert.equal(api.audit_session_new(sid, 300, 200, 1), 0);
    const tRoot = tagAuxBundle('div', fullBundle);
    const bundle2Off = tRoot.aux.length;
    writeAux(api, [...tRoot.aux, ...fullBundle]);
    writeNodes(api, [
      { id: 1, parentLocal: -1, styleId: 1, order: 0, flags: H, tagOff: 0, tagLen: 3, textIndex: 3 },
      { id: 2, parentLocal: 0, styleId: 2, order: 0, flags: H, tagOff: 0, tagLen: 3, textIndex: bundle2Off },
    ]);
    assert.equal(api.audit_step(sid, 0, 2, 300, 200), AUDIT_STATUS_OK);
    assert.equal(api.audit_box_count(), 2);
    writeNodes(api, [{ id: 2, flags: AUDIT_NODE_FLAGS.REMOVE }]);
    assert.equal(api.audit_step(sid, 1, 1, 300, 200), AUDIT_STATUS_OK);
    assert.deepEqual(rowsOrdered(api).map((r) => r.nodeId), [1]);
    writeAux(api, [...tRoot.aux, ...fullBundle]);
    writeNodes(api, [
      { id: 1, parentLocal: -1, styleId: 1, order: 0, flags: AUDIT_NODE_FLAGS.KEEP_PARENT, tagOff: 0, tagLen: 3 },
      { id: 99, parentLocal: 0, styleId: 1, order: 1, flags: AUDIT_NODE_FLAGS.IS_NEW | H, tagOff: 0, tagLen: 3, textIndex: bundle2Off },
    ]);
    assert.equal(api.audit_step(sid, 1, 2, 300, 200), AUDIT_STATUS_OK, 'delta insert after remove reuses free slot/text ref');
    const rows = rowsOrdered(api);
    assert.deepEqual(rows.map((r) => r.nodeId), [1, 99]);
    assert.deepEqual([rows[0].w, rows[0].h, rows[1].w, rows[1].h], [300, 20, 300, 20]);
    assert.deepEqual([rows[0].baseline, rows[1].baseline, rows[0].lineCount, rows[1].lineCount], [35, 15, 1, 1]);
    api.audit_session_free(sid);
  }
  assert.equal(api.audit_session_count(), 0, 'all raw test sessions freed');
});

test('M383 241-node FULL computeKernelBoxReport hash and box rows stay on base baseline', async () => {
  const tp = createSyntheticAdvanceTable({ fontSizePx: 24, digitAdvance: 12, colonAdvance: 6, defaultAdvance: 11, lineHeightPx: 28 });
  const h = createMountIRPageApi({ kernelMode: 'own-rust', kernelWasmBytes: readOwnWasm(), textProvider: tp });
  await h.ready;
  try {
    const shellInst = buildDeckShellInstances();
    const cardInst = buildDeckCardInstances({ count: 22, selectedIndex: 2 });
    cardInst.forEach((c, i) => {
      const col = i % 3;
      const row = Math.floor(i / 3);
      c.x = 22 + col * 122;
      c.y = 92 + 8 + row * 136;
      c.slots = {
        level: String(10 + (i % 5)),
        progress: Math.round((0.4 + ((i * 7) % 55) / 100) * 100) / 100,
        selected: i === 2,
      };
    });
    const hudInst = buildHudInstances({ handCount: 5 });
    const res = h.mountIR(createFullSceneBundle(), [...shellInst, ...cardInst, ...hudInst], { dpr: 1 });
    assert.equal(res.ok, true);
    const report = h.computeKernelBoxReport();
    const text = JSON.stringify(report);
    const hash = createHash('sha256').update(text).digest('hex');
    assert.equal(res.handleCount, 29);
    assert.equal(text.length, 194);
    assert.equal(hash, '8f3ea1b6225696fc07823fbf93629c9888a1302d8ab2fd58323739776be5fb83');
    const soa = h.ownKernelController?.lastKernelResult?.boxesSoA;
    assert.ok(soa && soa.boxCount === 241, '241 box rows captured from last kernel result');
    const rows = {};
    for (let i = 0; i < soa.boxCount; i += 1) {
      rows[i] = [soa.x[i], soa.y[i], soa.w[i], soa.h[i], soa.contentX[i], soa.contentY[i], soa.contentW[i], soa.contentH[i], soa.baselineY[i], soa.flags[i], soa.lineCount[i]].map(f32);
    }
    assert.equal(hashJson(rows), BOX241_ROWS_HASH, 'all 241 rows bit-identical to base');
  } finally {
    try { h.dispose?.(); } catch {}
  }
});

// M117: AIRS side-table fields 18/19/20 producers in rust-layout.mjs.
//
// Covers the JS encoder for `air_layout_set_side_tables` fields:
//   18 text-overflow `[1=clip, 2=ellipsis, (optional) ellipsis_advance f32bits]`
//   19 transform pct flags `[flags subset of TRANSFORM_PCT_MASK]`
//   20 numeric vertical-align `[unit, f32bits]`
// The encoded word stream is captured from the real `air_layout_set_side_tables`
// call and decoded with the side_tables.rs grammar to prove encode/decode
// equivalence; the real wasm consumer is then checked for the decoded effect
// (ellipsis truncation + FLAG_ELLIPSIS, FLAG_PCT_TRANSFORM/transform_pct_flags,
// numeric vertical-align raise) and for fail-closed behavior when no
// representable source data exists.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import {
  AUX_NONE,
  STYLE_U32,
  writeStyleU32,
} from '../../src/air-contracts/style-contract.mjs';
import { el, text, layout, charMeasurer, makeStyle } from './helpers.mjs';

const WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-layout-kernel/dist/audit_layout_kernel.wasm', import.meta.url)),
);
const SIDE_FIELD = Object.freeze({
  TEXT_OVERFLOW: 18,
  TRANSFORM_PCT_FLAGS: 19,
  VERTICAL_ALIGN: 20,
});
const OUT_FLAG_ELLIPSIS = 1 << 4;
const OUT_FLAG_PCT_TRANSFORM = 1 << 7;
const LINE_FLAG_ELLIPSIS = 1 << 2;

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function f32Bits(v) { f32Scratch[0] = v; return u32Scratch[0] >>> 0; }
function bitsF32(bits) { u32Scratch[0] = bits >>> 0; return f32Scratch[0]; }

function createSpyEngine() {
  const real = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES)).exports;
  const spy = {};
  for (const key of Object.keys(real)) spy[key] = real[key];
  const capture = { streams: [], outputs: null };
  spy.air_layout_set_side_tables = (handle, ptr, count) => {
    const words = [];
    if (ptr && count) {
      const view = new Uint32Array(real.memory.buffer, ptr, count);
      for (let i = 0; i < count; i += 1) words.push(view[i] >>> 0);
    }
    capture.streams.push(words);
    return real.air_layout_set_side_tables(handle, ptr, count);
  };
  spy.air_layout_relayout = (handle, headerPtr, dirtyPtr, dirtyCount) => {
    const status = real.air_layout_relayout(handle, headerPtr, dirtyPtr, dirtyCount);
    if (status === 0) {
      const stride = typeof real.air_layout_output_stride === 'function'
        ? real.air_layout_output_stride() >>> 0
        : 136;
      const count = real.air_layout_output_count(handle) >>> 0;
      const ptr = real.air_layout_output_ptr(handle) >>> 0;
      const dv = new DataView(real.memory.buffer);
      const rows = new Map();
      for (let i = 0; i < count; i += 1) {
        const off = ptr + i * stride;
        const ext = dv.getUint32(off + 132, true);
        if (ext !== 0xffffffff) {
          rows.set(ext, {
            flags: dv.getUint32(off + 116, true) >>> 0,
            transformPctFlags: dv.getUint32(off + 124, true) >>> 0,
          });
        }
      }
      capture.outputs = rows;
    }
    return status;
  };
  return { engine: createRustLayout({ layoutExports: spy }), capture };
}

// Strict mirror of crates/audit-layout-kernel/src/layout/side_tables.rs
// header/record/field framing. Returns Map<styleId, Array<[fieldId, payload]>>.
function decodeSideStream(words) {
  const records = new Map();
  if (words.length === 0) return records;
  assert.equal(words[0], 0x41495253, 'AIRS magic');
  assert.equal(words[1], 1, 'AIRS version');
  const count = words[2];
  let pos = 3;
  for (let r = 0; r < count; r += 1) {
    assert.ok(pos + 2 <= words.length, 'record header fits');
    const styleId = words[pos];
    const fieldCount = words[pos + 1];
    pos += 2;
    assert.equal(records.has(styleId), false, `duplicate style id ${styleId}`);
    assert.ok(fieldCount <= 32, 'field_count <= SIDE_MAX_FIELDS');
    const fields = [];
    const seen = new Set();
    for (let f = 0; f < fieldCount; f += 1) {
      assert.ok(pos + 2 <= words.length, 'field header fits');
      const id = words[pos];
      const len = words[pos + 1];
      pos += 2;
      assert.ok(len <= 65536, 'payload_len <= SIDE_MAX_FIELD_WORDS');
      assert.ok(pos + len <= words.length, 'payload fits');
      const payload = words.slice(pos, pos + len);
      pos += len;
      assert.equal(seen.has(id), false, `duplicate field ${id} on style ${styleId}`);
      seen.add(id);
      assert.ok(id >= 1 && id <= 20, `unknown field id ${id}`);
      fields.push([id, payload]);
    }
    records.set(styleId, fields);
  }
  assert.equal(pos, words.length, 'no trailing words');
  return records;
}

function fieldPayload(records, styleId, fieldId) {
  const fields = records.get(styleId);
  if (!fields) return null;
  const hit = fields.find(([id]) => id === fieldId);
  return hit ? hit[1] : null;
}

function captureLayout(root, options = {}) {
  const { engine, capture } = createSpyEngine();
  try {
    const res = engine.layoutTree(root, {
      viewport: { width: 200, height: 100 },
      getStyleRecord: (n) => n.record || null,
      measureTextRun: charMeasurer(10, 20),
      ...options,
    });
    const words = capture.streams.length > 0 ? capture.streams[capture.streams.length - 1] : [];
    return {
      res,
      words,
      records: decodeSideStream(words),
      outputs: capture.outputs,
      streams: capture.streams,
    };
  } finally {
    engine.dispose();
  }
}

function ellipsisFixture(extra = {}) {
  const t = text('ABCDEFGHIJ', { whiteSpace: 'nowrap' });
  const root = el({ width: 60, height: 20, overflow: 'hidden', whiteSpace: 'nowrap' }, [t]);
  return { root, t, ...extra };
}

// ---------------------------------------------------------------------------
// Field 18: text-overflow + optional measured ellipsis advance
// ---------------------------------------------------------------------------

test('M117 field 18: encoded payload is [ellipsis, 10px bits] and the kernel truncates the line', () => {
  const { root, t } = ellipsisFixture();
  const { res, records, outputs } = captureLayout(root, {
    getTextOverflow: (n) => (n === t ? 'ellipsis' : null),
  });
  const payload = fieldPayload(records, 1, SIDE_FIELD.TEXT_OVERFLOW);
  assert.deepEqual(payload, [2, f32Bits(10)], 'row 1 (text) encodes ellipsis + measured U+2026 advance');
  const box = res.nodes.get(t);
  assert.equal(box.ellipsis, true);
  assert.equal(box.ellipsisText, 'ABCDE\u2026');
  assert.equal(box.lines.length, 1);
  assert.equal(box.lines[0].text, 'ABCDE\u2026');
  assert.equal(box.w, 60);
  assert.equal(box.contentW, 60);
  assert.equal(box.lines[0].w, 60);
  const outRow = outputs && outputs.get(1);
  assert.ok(outRow, 'output row 1 captured');
  assert.ok((outRow.flags & OUT_FLAG_ELLIPSIS) !== 0, 'kernel FLAG_ELLIPSIS set on the text row');
});

test('M117 field 18: reading the kernel LINE_FLAG_ELLIPSIS virtual slot emits the U+2026 ellipsis', () => {
  const t = text('ABCDEFGHIJ', { whiteSpace: 'nowrap' });
  // Budget 35: two 10px prefix glyphs + 10px ellipsis = 30 <= 35.
  const root = el({ width: 35, height: 20, overflow: 'hidden', whiteSpace: 'nowrap' }, [t]);
  assert.equal(LINE_FLAG_ELLIPSIS, 4);
  const { res, records } = captureLayout(root, {
    getTextOverflow: (n) => (n === t ? 'ellipsis' : null),
  });
  assert.deepEqual(fieldPayload(records, 1, SIDE_FIELD.TEXT_OVERFLOW), [2, f32Bits(10)]);
  const box = res.nodes.get(t);
  assert.equal(box.ellipsis, true);
  assert.equal(box.ellipsisText, 'AB\u2026');
  assert.equal(box.lines[0].text, 'AB\u2026', 'virtual slot renders U+2026, never a leaked source character');
  assert.equal(box.w, 35);
});

test('M117 field 18: numeric enum 1/0, ancestor inheritance and closer clip override', () => {
  {
    const { root, t } = ellipsisFixture();
    const { res, records } = captureLayout(root, {
      getTextOverflow: (n) => (n === t ? 1 : null),
    });
    assert.deepEqual(fieldPayload(records, 1, SIDE_FIELD.TEXT_OVERFLOW), [2, f32Bits(10)]);
    assert.equal(res.nodes.get(t).ellipsisText, 'ABCDE\u2026');
  }
  {
    const { root, t } = ellipsisFixture();
    const { res, records } = captureLayout(root, {
      getTextOverflow: (n) => (n === t ? 0 : null),
    });
    assert.deepEqual(fieldPayload(records, 1, SIDE_FIELD.TEXT_OVERFLOW), [1]);
    assert.equal(res.nodes.get(t).ellipsis, undefined);
    assert.equal(res.nodes.get(t).w, 100);
  }
  {
    const { root, t } = ellipsisFixture();
    const { res, records } = captureLayout(root, {
      getTextOverflow: (n) => (n === root ? 'ellipsis' : undefined),
    });
    assert.deepEqual(fieldPayload(records, 0, SIDE_FIELD.TEXT_OVERFLOW), [2],
      'ancestor element row carries its own ellipsis declaration');
    assert.deepEqual(fieldPayload(records, 1, SIDE_FIELD.TEXT_OVERFLOW), [2, f32Bits(10)],
      'text row inherits the ancestor ellipsis declaration');
    assert.equal(res.nodes.get(t).ellipsisText, 'ABCDE\u2026');
  }
  {
    const { root, t } = ellipsisFixture();
    const { res, records } = captureLayout(root, {
      getTextOverflow: (n) => (n === root ? 'ellipsis' : (n === t ? 0 : undefined)),
    });
    assert.deepEqual(fieldPayload(records, 1, SIDE_FIELD.TEXT_OVERFLOW), [1],
      'closer numeric clip overrides the ancestor ellipsis');
    assert.equal(res.nodes.get(t).ellipsis, undefined);
    assert.equal(res.nodes.get(t).w, 100);
  }
});

test('M117 field 18: default option and style-field channels encode, absent data emits nothing', () => {
  {
    const { root, t } = ellipsisFixture();
    const { res, records } = captureLayout(root, { textOverflow: 1 });
    assert.deepEqual(fieldPayload(records, 1, SIDE_FIELD.TEXT_OVERFLOW), [2, f32Bits(10)]);
    assert.equal(res.nodes.get(t).ellipsisText, 'ABCDE\u2026');
  }
  {
    const { root, t } = ellipsisFixture();
    const { res, records } = captureLayout(root, { textOverflow: 'clip' });
    assert.deepEqual(fieldPayload(records, 1, SIDE_FIELD.TEXT_OVERFLOW), [1]);
    assert.equal(res.nodes.get(t).ellipsis, undefined);
  }
  {
    const t = text('ABCDEFGHIJ', { whiteSpace: 'nowrap' });
    const root = el({ width: 60, height: 20, overflow: 'hidden', whiteSpace: 'nowrap' }, [t],
      { style: { textOverflow: 'ellipsis' } });
    const { res, records } = captureLayout(root);
    assert.deepEqual(fieldPayload(records, 1, SIDE_FIELD.TEXT_OVERFLOW), [2, f32Bits(10)],
      'parent style field hierarchy reaches the text row producer');
    assert.equal(res.nodes.get(t).ellipsisText, 'ABCDE\u2026');
  }
});

test('M117 field 18: fail-closed when no declaration or advance is representable', () => {
  {
    const { root, t } = ellipsisFixture();
    const { res, records, words } = captureLayout(root);
    assert.equal(words.length, 0, 'no side records/payloads when no representable data exists');
    assert.equal(records.size, 0);
    assert.equal(res.nodes.get(t).ellipsis, undefined);
    assert.equal(res.nodes.get(t).w, 100);
  }
  {
    const { root, t } = ellipsisFixture();
    const { res, records } = captureLayout(root, {
      getTextOverflow: () => 'banana',
    });
    assert.equal(fieldPayload(records, 1, SIDE_FIELD.TEXT_OVERFLOW), null);
    assert.equal(res.nodes.get(t).ellipsis, undefined);
    assert.equal(res.nodes.get(t).w, 100);
  }
  for (const mode of ['nan', 'throw']) {
    const { root, t } = ellipsisFixture();
    const hook = (n) => (n === t ? 'ellipsis' : null);
    const selectiveMeasure = (input) => {
      if (String(input.text).includes('\u2026')) {
        if (mode === 'throw') throw new Error('no ellipsis glyph');
        return { width: NaN, height: 20 };
      }
      return { width: String(input.text).length * 10, height: 20 };
    };
    const { res, records } = captureLayout(root, {
      getTextOverflow: hook,
      measureTextRun: selectiveMeasure,
    });
    assert.deepEqual(fieldPayload(records, 1, SIDE_FIELD.TEXT_OVERFLOW), [2],
      `${mode}: ellipsis keyword encoded without an advance hint`);
    assert.equal(res.nodes.get(t).ellipsis, undefined, `${mode}: kernel skips truncation without advance`);
    assert.equal(res.nodes.get(t).w, 100);
  }
});

// ---------------------------------------------------------------------------
// Field 19: transform percentage flags
// ---------------------------------------------------------------------------

function v2Node(fields, transformRef, kids = []) {
  const words = encodeStyleRecordV2(fields);
  if (transformRef !== undefined) words[110] = transformRef >>> 0;
  return { tag: 'DIV', nodeType: 1, childNodes: kids, children: kids, styleRecordV2: words };
}

function transformRow(extra = {}) {
  return {
    matrix: [1, 0, 0, 1, 0, 0],
    translatePercentX: 0,
    translatePercentY: 0,
    translatePercentCrossX: 0,
    translatePercentCrossY: 0,
    ...extra,
  };
}

test('M117 field 19: v2 transforms rows encode translate X/Y percentage bits and the kernel emits FLAG_PCT_TRANSFORM', () => {
  const rows = [
    transformRow({ translatePercentX: -50 }), // bit0
    transformRow({ translatePercentY: 25 }), // bit1
    transformRow({ translatePercentCrossX: 10 }), // bit0 (pctH[0] feeds tx)
    transformRow({ translatePercentCrossY: 15 }), // bit1 (pctW[1] feeds ty)
    transformRow({}), // no percentage -> no field
    transformRow({ translatePercentX: -50, translatePercentY: 25 }), // 1 | 2
    { matrix: [0.5, 0, 0, 0.5, 0, 0] }, // scale-only percent folded matrix: fail-closed, no fabricated SCALE bits
  ];
  const kids = rows.map((_, i) => v2Node({
    display: 'block', width: 20, height: 10,
  }, i + 1));
  const root = v2Node({ display: 'block', width: 200, height: 80 }, undefined, kids);
  const { records, outputs } = captureLayout(root, {
    getStyleRecord: undefined,
    getStyleRecordV2: (n) => n.styleRecordV2 || null,
    styleRecordV2SideTables: { transforms: rows },
  });
  const expectFlags = new Map([[1, 1], [2, 2], [3, 1], [4, 2], [5, 0], [6, 3], [7, 0]]);
  for (let row = 1; row <= 7; row += 1) {
    const expected = expectFlags.get(row);
    const payload = fieldPayload(records, row, SIDE_FIELD.TRANSFORM_PCT_FLAGS);
    if (expected === 0) {
      assert.equal(payload, null, `row ${row}: absent when no representable percent component`);
    } else {
      assert.deepEqual(payload, [expected], `row ${row}: flags payload`);
    }
    const out = outputs && outputs.get(row);
    assert.ok(out, `output row ${row}`);
    assert.equal(out.transformPctFlags, expected, `row ${row}: kernel transform_pct_flags`);
    assert.equal((out.flags & OUT_FLAG_PCT_TRANSFORM) !== 0, expected !== 0,
      `row ${row}: FLAG_PCT_TRANSFORM matches flags`);
  }
  assert.equal(fieldPayload(records, 0, SIDE_FIELD.TRANSFORM_PCT_FLAGS), null, 'root has no transform row');
});

test('M117 field 19: malformed v2 rows fail closed and emit no flags field', () => {
  const rows = [
    { matrix: [1, 0, 0, 1, 0, 0], translatePercentX: NaN },
    { matrix: [1, 0, 0, 1, 0, 0], translatePercentY: Infinity },
    { matrix: [1, 0, 0], translatePercentX: 50 },
    { translatePercentX: 50 },
  ];
  const kids = rows.map((_, i) => v2Node({ display: 'block', width: 10, height: 10 }, i + 1));
  const root = v2Node({ display: 'block', width: 200, height: 80 }, undefined, kids);
  const { records, outputs } = captureLayout(root, {
    getStyleRecord: undefined,
    getStyleRecordV2: (n) => n.styleRecordV2 || null,
    styleRecordV2SideTables: { transforms: rows },
  });
  for (let row = 1; row <= 4; row += 1) {
    assert.equal(fieldPayload(records, row, SIDE_FIELD.TRANSFORM_PCT_FLAGS), null, `malformed row ${row}`);
    const out = outputs && outputs.get(row);
    assert.ok(out);
    assert.equal(out.transformPctFlags, 0);
    assert.equal(out.flags & OUT_FLAG_PCT_TRANSFORM, 0);
  }
});

test('M117 field 19: legacy v1 transforms side table emits matching percentage bits and keeps the M922 shift', () => {
  const childA = el({ display: 'block', width: 100, height: 20 });
  writeStyleU32(childA.record, STYLE_U32.TRANSFORM_REF, 0);
  const childB = el({ display: 'block', width: 100, height: 20 });
  writeStyleU32(childB.record, STYLE_U32.TRANSFORM_REF, 1);
  const childC = el({ display: 'block', width: 100, height: 20 });
  writeStyleU32(childC.record, STYLE_U32.TRANSFORM_REF, 2);
  const plain = el({ display: 'block', width: 100, height: 20 });
  writeStyleU32(plain.record, STYLE_U32.TRANSFORM_REF, 3);
  const root = el({ width: 300 }, [childA, childB, childC, plain]);
  const transforms = [
    { matrix: [1, 0, 0, 1, 0, 0], pctW: [10, 0], pctH: [0, 0] },
    { matrix: [1, 0, 0, 1, 0, 0], pctW: [0, 0], pctH: [0, 25] },
    { matrix: [1, 0, 0, 1, 0, 0], pctW: [NaN, 0], pctH: [0, 0] },
    [1, 0, 0, 1, 0, 0],
  ];
  const { res, records, outputs } = captureLayout(root, {
    sideTables: { transforms },
  });
  assert.equal(AUX_NONE, 0xffffffff);
  assert.deepEqual(fieldPayload(records, 1, SIDE_FIELD.TRANSFORM_PCT_FLAGS), [1], 'pctW[0] -> translate X bit');
  assert.deepEqual(fieldPayload(records, 2, SIDE_FIELD.TRANSFORM_PCT_FLAGS), [2], 'pctH[1] -> translate Y bit');
  assert.equal(fieldPayload(records, 3, SIDE_FIELD.TRANSFORM_PCT_FLAGS), null, 'non-finite pct fails closed');
  assert.equal(fieldPayload(records, 4, SIDE_FIELD.TRANSFORM_PCT_FLAGS), null, 'plain matrix has no percentage bits');
  assert.equal(res.nodes.get(childA).x, 10, '10% of 100px shifts x (existing M922 behavior preserved)');
  assert.equal((outputs.get(1).flags & OUT_FLAG_PCT_TRANSFORM) !== 0, true);
  assert.equal(outputs.get(1).transformPctFlags, 1);
  assert.equal(outputs.get(3).transformPctFlags, 0);
});

// ---------------------------------------------------------------------------
// Field 20: numeric vertical-align
// ---------------------------------------------------------------------------

test('M117 field 20: numeric vertical-align payloads encode exact unit codes and reject unrepresentable values', () => {
  const entries = [
    ['10px', [1, f32Bits(10)]],
    ['250%', [2, f32Bits(250)]],
    ['-2px', [1, f32Bits(-2)]],
    ['1.5em', [3, f32Bits(1.5)]],
    ['2rem', [4, f32Bits(2)]],
    ['10vw', [5, f32Bits(10)]],
    ['5vh', [6, f32Bits(5)]],
    ['0', [1, f32Bits(0)]],
    ['2ex', null],
    ['calc(5px)', null],
    ['middle', null],
    ['garbage', null],
    ['', null],
  ];
  const kids = entries.map(() => el({ display: 'inline-block', width: 10, height: 10 }));
  const byNode = new Map(kids.map((node, i) => [node, entries[i][0]]));
  const root = el({ width: 800, height: 100 }, kids);
  const { records } = captureLayout(root, {
    getVerticalAlign: (n) => (byNode.has(n) ? byNode.get(n) : undefined),
  });
  for (let i = 0; i < entries.length; i += 1) {
    const [raw, expected] = entries[i];
    const payload = fieldPayload(records, i + 1, SIDE_FIELD.VERTICAL_ALIGN);
    if (expected === null) {
      assert.equal(payload, null, `${JSON.stringify(raw)} must not emit a field 20 payload`);
    } else {
      assert.deepEqual(payload, expected, `${JSON.stringify(raw)} payload`);
    }
  }
  // Non-string hook values are not numeric declarations.
  const ib = el({ display: 'inline-block', width: 10, height: 10 });
  const root2 = el({ width: 800, height: 100 }, [ib]);
  const nonString = captureLayout(root2, {
    getVerticalAlign: (n) => (n === ib ? 42 : undefined),
  });
  assert.equal(fieldPayload(nonString.records, 1, SIDE_FIELD.VERTICAL_ALIGN), null);
});

test('M117 field 20: style-field channel encodes numeric vertical-align without a hook', () => {
  const ib = el({ display: 'inline-block', width: 20, height: 10 }, [], { style: { verticalAlign: '5px' } });
  const root = el({ width: 300, height: 60 }, [ib]);
  const { records } = captureLayout(root);
  assert.deepEqual(fieldPayload(records, 1, SIDE_FIELD.VERTICAL_ALIGN), [1, f32Bits(5)]);
});

test('M117 field 20: keywords stay on the legacy word path and do not emit a side payload', () => {
  const ib = el({ display: 'inline-block', width: 20, height: 10 }, [], { style: { verticalAlign: 'top' } });
  const root = el({ width: 300, height: 60 }, [ib]);
  const { records, res } = captureLayout(root);
  assert.equal(fieldPayload(records, 1, SIDE_FIELD.VERTICAL_ALIGN), null);
  assert.equal(res.nodes.get(ib).y, 0);
});

test('M117 field 20: kernel applies numeric raise relative to baseline for px/%/em and legacy fallback for unrepresentable input', () => {
  function layoutVa(raw) {
    const t = text('hi', { fontSize: 10, lineHeight: 20 });
    const ib = el({ display: 'inline-block', width: 30, height: 10, fontSize: 10, lineHeight: 20 });
    const root = el({ width: 800 }, [t, ib]);
    const res = layout(root, {
      measureTextRun: charMeasurer(10, 20),
      getVerticalAlign: (n) => (n === ib ? raw : undefined),
    });
    return res.nodes.get(ib).y;
  }
  const base = layoutVa('0');
  assert.ok(Number.isFinite(base));
  assert.ok(Math.abs(layoutVa('10px') - (base - 10)) < 1e-3, '10px raises 10px');
  assert.ok(Math.abs(layoutVa('-2px') - (base + 2)) < 1e-3, '-2px lowers 2px');
  assert.ok(Math.abs(layoutVa('50%') - (base - 10)) < 1e-3, '50% of 20px line-height raises 10px');
  assert.ok(Math.abs(layoutVa('2em') - (base - 20)) < 1e-3, '2em of 10px font-size raises 20px');
  const legacyFallback = layoutVa('garbage');
  assert.equal(layoutVa('baseline'), legacyFallback, 'keyword baseline keeps the legacy fallback');
  assert.equal(layoutVa('2ex'), legacyFallback, 'unsupported unit falls back to the legacy baseline mapping');
  assert.equal(layoutVa('garbage'), legacyFallback, 'unrepresentable value falls back to the legacy baseline mapping');
});

test('M117 side-table delta: changing field 20 payload reflows incrementally and matches a fresh full layout', () => {
  const t = text('hi', { fontSize: 10, lineHeight: 20 });
  const ib = el({ display: 'inline-block', width: 30, height: 10, fontSize: 10, lineHeight: 20 });
  const root = el({ width: 800 }, [t, ib]);
  const engine = createRustLayout();
  const optsFor = (raw) => ({
    viewport: { width: 200, height: 100 },
    getStyleRecord: (n) => n.record || null,
    measureTextRun: charMeasurer(10, 20),
    getVerticalAlign: (n) => (n === ib ? raw : undefined),
  });
  try {
    const r1 = engine.layoutTree(root, optsFor('0px'));
    const r2 = engine.layoutTree(root, optsFor('10px'));
    assert.ok(Math.abs(r2.nodes.get(ib).y - (r1.nodes.get(ib).y - 10)) < 1e-3,
      'side-table delta applies the new numeric raise');
    const fresh = createRustLayout();
    try {
      const rf = fresh.layoutTree(root, optsFor('10px'));
      assert.ok(Math.abs(rf.nodes.get(ib).y - r2.nodes.get(ib).y) < 1e-3,
        'delta relayout matches a fresh full layout');
    } finally {
      fresh.dispose();
    }
  } finally {
    engine.dispose();
  }
});

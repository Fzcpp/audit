// M117 (UST1 migration): side-channel fields formerly carried by the legacy
// AIRS word stream now ride the canonical UST1 side tables + StyleRecord rev1
// words:
//   - text-overflow mode: StyleRecord rev1 word 121 (no UST1 text-overflow slot;
//     no host-measured ellipsis advance in UST1, kernel falls back to FontAsset)
//   - transform pct flags: rev1 word 125 or UST1 transforms row (ref word 110)
//   - numeric vertical-align: rev1 words 122/123
//   - grid/table side fields: UST1 gridTracks / tableStyles rows (refs 115/118)
// Captured `air_layout_set_side_tables` streams are decoded with the strict UST1
// codec and the captured style table words are asserted directly. Negative
// cases cover fail-closed malformed resolver rows, unrepresentable values and
// the missing-host-advance contract.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { decodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import {
  AUX_NONE,
  STYLE_U32,
  writeStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { el, text, layout, charMeasurer } from './helpers.mjs';

const WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-layout-kernel/dist/audit_layout_kernel.wasm', import.meta.url)),
);
const UST1_MAGIC = 0x31545355;
const OUT_FLAG_ELLIPSIS = 1 << 4;
const OUT_FLAG_PCT_TRANSFORM = 1 << 7;

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function f32Bits(v) { f32Scratch[0] = v; return u32Scratch[0] >>> 0; }

function wordsToBytes(words) {
  const bytes = new Uint8Array(words.length * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < words.length; i += 1) view.setUint32(i * 4, words[i] >>> 0, true);
  return bytes;
}

function createSpyEngine() {
  const real = new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES)).exports;
  const spy = {};
  for (const key of Object.keys(real)) spy[key] = real[key];
  const capture = { streams: [], styleRows: null, outputs: null };
  spy.air_layout_set_tree = (handle, headerPtr, parent, styleId, flags, textRunId,
    intrinsicW, intrinsicH, colSpan, rowSpan, external, styleTablePtr) => {
    const status = real.air_layout_set_tree(handle, headerPtr, parent, styleId, flags, textRunId,
      intrinsicW, intrinsicH, colSpan, rowSpan, external, styleTablePtr);
    if (status === 0 && headerPtr && styleTablePtr) {
      const dv = new DataView(real.memory.buffer);
      const styleCount = dv.getUint32(headerPtr + 24, true);
      const rows = [];
      for (let s = 0; s < styleCount; s += 1) {
        const row = new Uint32Array(128);
        for (let w = 0; w < 128; w += 1) {
          row[w] = dv.getUint32(styleTablePtr + s * 512 + w * 4, true) >>> 0;
        }
        rows.push(row);
      }
      capture.styleRows = rows;
    }
    return status;
  };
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

function decodeUst1Stream(words) {
  if (!words || words.length === 0) return null;
  assert.equal(words[0], UST1_MAGIC, 'side stream must be UST1');
  return decodeUst1(wordsToBytes(words));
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
      ust1: decodeUst1Stream(words),
      styleRows: capture.styleRows,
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
// text-overflow (rev1 word 121) + UST1 has no ellipsis advance slot (D-5)
// ---------------------------------------------------------------------------

test('M117 rev1 word 121: hook ellipsis encodes mode 2 and the bridge truncates nowrap text', () => {
  const { root, t } = ellipsisFixture();
  const { res, words, styleRows, outputs } = captureLayout(root, {
    getTextOverflow: (n) => (n === t ? 'ellipsis' : null),
  });
  assert.equal(words.length, 0, 'no UST1 side rows needed: text-overflow rides rev1 words');
  assert.equal(styleRows[1][121], 2, 'text row rev1 word 121 = ellipsis');
  const box = res.nodes.get(t);
  assert.equal(box.ellipsis, true);
  assert.equal(box.ellipsisText, 'ABCDE\u2026');
  assert.equal(box.lines.length, 1);
  assert.equal(box.lines[0].text, 'ABCDE\u2026');
  assert.equal(box.w, 60);
  assert.equal(box.contentW, 60);
  // The kernel has no host-measured ellipsis advance under UST1: without a
  // FontAsset covering U+2026 the kernel does not set FLAG_ELLIPSIS and the
  // JS post-pass performs the truncation instead.
  const outRow = outputs && outputs.get(1);
  assert.ok(outRow, 'output row 1 captured');
  assert.equal((outRow.flags & OUT_FLAG_ELLIPSIS) !== 0, false, 'kernel FLAG_ELLIPSIS needs a FontAsset ellipsis advance');
});

test('M117 rev1 word 121: reading the kernel LINE_FLAG_ELLIPSIS virtual slot emits the U+2026 ellipsis', () => {
  const t = text('ABCDEFGHIJ', { whiteSpace: 'nowrap' });
  const root = el({ width: 35, height: 20, overflow: 'hidden', whiteSpace: 'nowrap' }, [t]);
  const { res, styleRows } = captureLayout(root, {
    getTextOverflow: (n) => (n === t ? 'ellipsis' : null),
  });
  assert.equal(styleRows[1][121], 2);
  const box = res.nodes.get(t);
  assert.equal(box.ellipsis, true);
  assert.equal(box.ellipsisText, 'AB\u2026');
  assert.equal(box.lines[0].text, 'AB\u2026', 'virtual slot renders U+2026, never a leaked source character');
  assert.equal(box.w, 35);
});

test('M117 rev1 word 121: numeric enum 1/0, ancestor inheritance and closer clip override', () => {
  {
    const { root, t } = ellipsisFixture();
    const { res, styleRows } = captureLayout(root, {
      getTextOverflow: (n) => (n === t ? 1 : null),
    });
    assert.equal(styleRows[1][121], 2, 'text row word 121 = ellipsis');
    assert.equal(res.nodes.get(t).ellipsisText, 'ABCDE\u2026');
  }
  {
    const { root, t } = ellipsisFixture();
    const { res, styleRows } = captureLayout(root, {
      getTextOverflow: (n) => (n === t ? 0 : null),
    });
    assert.equal(styleRows[1][121], 1, 'text row word 121 = clip');
    assert.equal(res.nodes.get(t).ellipsis, undefined);
    assert.equal(res.nodes.get(t).w, 100);
  }
  {
    const { root, t } = ellipsisFixture();
    const { res, styleRows } = captureLayout(root, {
      getTextOverflow: (n) => (n === root ? 'ellipsis' : undefined),
    });
    assert.equal(styleRows[0][121], 2, 'ancestor element row carries its own ellipsis declaration');
    assert.equal(styleRows[1][121], 2, 'text row inherits the ancestor ellipsis declaration');
    assert.equal(res.nodes.get(t).ellipsisText, 'ABCDE\u2026');
  }
  {
    const { root, t } = ellipsisFixture();
    const { res, styleRows } = captureLayout(root, {
      getTextOverflow: (n) => (n === root ? 'ellipsis' : (n === t ? 0 : undefined)),
    });
    assert.equal(styleRows[1][121], 1, 'closer numeric clip overrides the ancestor ellipsis');
    assert.equal(res.nodes.get(t).ellipsis, undefined);
    assert.equal(res.nodes.get(t).w, 100);
  }
});

test('M117 rev1 word 121: default option and style-field channels encode, absent data stays zero', () => {
  {
    const { root, t } = ellipsisFixture();
    const { res, styleRows } = captureLayout(root, { textOverflow: 1 });
    assert.equal(styleRows[1][121], 2);
    assert.equal(res.nodes.get(t).ellipsisText, 'ABCDE\u2026');
  }
  {
    const { root, t } = ellipsisFixture();
    const { res, styleRows } = captureLayout(root, { textOverflow: 'clip' });
    assert.equal(styleRows[1][121], 1);
    assert.equal(res.nodes.get(t).ellipsis, undefined);
  }
  {
    const t = text('ABCDEFGHIJ', { whiteSpace: 'nowrap' });
    const root = el({ width: 60, height: 20, overflow: 'hidden', whiteSpace: 'nowrap' }, [t],
      { style: { textOverflow: 'ellipsis' } });
    const { res, styleRows } = captureLayout(root);
    assert.equal(styleRows[1][121], 2, 'parent style field hierarchy reaches the text row producer');
    assert.equal(res.nodes.get(t).ellipsisText, 'ABCDE\u2026');
  }
});

test('M117 rev1 word 121: fail-closed when no declaration or host measurement is representable', () => {
  {
    const { root, t } = ellipsisFixture();
    const { res, words, styleRows } = captureLayout(root);
    assert.equal(words.length, 0, 'no side records/payloads when no representable data exists');
    assert.equal(styleRows[1][121], 0, 'absent declaration leaves rev1 word 121 zero');
    assert.equal(res.nodes.get(t).ellipsis, undefined);
    assert.equal(res.nodes.get(t).w, 100);
  }
  {
    const { root, t } = ellipsisFixture();
    const { res, styleRows } = captureLayout(root, {
      getTextOverflow: () => 'banana',
    });
    assert.equal(styleRows[1][121], 0, 'invalid textOverflow keyword emits no mode');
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
    const { res, styleRows } = captureLayout(root, {
      getTextOverflow: hook,
      measureTextRun: selectiveMeasure,
    });
    assert.equal(styleRows[1][121], 2, `${mode}: ellipsis mode still encoded in rev1 word 121`);
    assert.equal(res.nodes.get(t).ellipsis, undefined, `${mode}: no truncation without a measurable ellipsis advance`);
    assert.equal(res.nodes.get(t).w, 100);
  }
});

// ---------------------------------------------------------------------------
// Transform percentage flags: rev1 word 125 / UST1 transforms row (ref 110)
// ---------------------------------------------------------------------------

function fullTransformRow(extra = {}) {
  return {
    matrix: [1, 0, 0, 1, 0, 0],
    originX: { unit: 0, value: 0 },
    originY: { unit: 0, value: 0 },
    originZ: { unit: 0, value: 0 },
    translatePercentX: 0,
    translatePercentY: 0,
    translatePercentCrossX: 0,
    translatePercentCrossY: 0,
    perspective: { unit: 0, value: 0 },
    ...extra,
  };
}

function v2Node(fields, transformRef, kids = []) {
  const words = encodeStyleRecordV2(fields);
  if (transformRef !== undefined) words[110] = transformRef >>> 0;
  return { tag: 'DIV', nodeType: 1, childNodes: kids, children: kids, styleRecordV2: words };
}

test('M117 transforms: UST1 transforms rows carry translate X/Y percentage bits through ref word 110', () => {
  const rows = [
    fullTransformRow({ translatePercentX: -50 }), // bit0
    fullTransformRow({ translatePercentY: 25 }), // bit1
    fullTransformRow({ translatePercentCrossX: 10 }), // bit0 (pctH[0] feeds tx)
    fullTransformRow({ translatePercentCrossY: 15 }), // bit1 (pctW[1] feeds ty)
    fullTransformRow({}), // no percentage -> no flags
    fullTransformRow({ translatePercentX: -50, translatePercentY: 25 }), // 1 | 2
    fullTransformRow({ matrix: [0.5, 0, 0, 0.5, 0, 0] }), // scale-only matrix: no fabricated SCALE bits
  ];
  const kids = rows.map((_, i) => v2Node({
    display: 'block', width: 20, height: 10,
  }, i + 1));
  const root = v2Node({ display: 'block', width: 200, height: 80 }, undefined, kids);
  const { ust1, styleRows, outputs } = captureLayout(root, {
    getStyleRecord: undefined,
    getStyleRecordV2: (n) => n.styleRecordV2 || null,
    styleRecordV2SideTables: { transforms: rows },
  });
  assert.ok(ust1, 'UST1 side stream emitted for resolver rows');
  assert.equal(ust1.tables.transforms.length, 7, 'resolver transforms rows forwarded 1:1');
  assert.equal(styleRows[1][110], 1, 'style row ref word 110 addresses transforms row 1');
  assert.equal(styleRows[1][125], 1, 'rev1 word 125 carries the transforms-row translate X fallback');
  assert.equal(styleRows[5][125], 0, 'no percentage components leave rev1 word 125 zero');
  assert.equal(styleRows[7][125], 0, 'scale-only matrix leaves rev1 word 125 zero');
  const expectFlags = new Map([[1, 1], [2, 2], [3, 1], [4, 2], [5, 0], [6, 3], [7, 0]]);
  for (let row = 1; row <= 7; row += 1) {
    const expected = expectFlags.get(row);
    const out = outputs && outputs.get(row);
    assert.ok(out, `output row ${row}`);
    assert.equal(out.transformPctFlags, expected, `row ${row}: kernel transform_pct_flags`);
    assert.equal((out.flags & OUT_FLAG_PCT_TRANSFORM) !== 0, expected !== 0,
      `row ${row}: FLAG_PCT_TRANSFORM matches flags`);
  }
  assert.equal(outputs.get(0).transformPctFlags, 0, 'root has no transform row');
});

test('M117 transforms: malformed resolver rows fail closed before encoding UST1', () => {
  const rows = [
    { matrix: [1, 0, 0, 1, 0, 0], translatePercentX: NaN },
    { matrix: [1, 0, 0, 1, 0, 0], translatePercentY: Infinity },
    { matrix: [1, 0, 0], translatePercentX: 50 },
    { translatePercentX: 50 },
  ];
  const kids = rows.map((_, i) => v2Node({ display: 'block', width: 10, height: 10 }, i + 1));
  const root = v2Node({ display: 'block', width: 200, height: 80 }, undefined, kids);
  assert.throws(() => captureLayout(root, {
    getStyleRecord: undefined,
    getStyleRecordV2: (n) => n.styleRecordV2 || null,
    styleRecordV2SideTables: { transforms: rows },
  }), /encodeUst1/, 'malformed transforms rows must fail closed, never fabricate flags');
});

test('M117 transforms: legacy v1 transforms side table sets rev1 word 125 and keeps the M922 shift', () => {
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
  const { res, styleRows, outputs } = captureLayout(root, {
    sideTables: { transforms },
  });
  assert.equal(AUX_NONE, 0xffffffff);
  assert.equal(styleRows[1][125], 1, 'pctW[0] -> translate X bit in rev1 word 125');
  assert.equal(styleRows[2][125], 2, 'pctH[1] -> translate Y bit in rev1 word 125');
  assert.equal(styleRows[3][125], 0, 'non-finite pct fails closed');
  assert.equal(styleRows[4][125], 0, 'plain matrix has no percentage bits');
  assert.equal(res.nodes.get(childA).x, 10, '10% of 100px shifts x (existing M922 behavior preserved)');
  assert.equal((outputs.get(1).flags & OUT_FLAG_PCT_TRANSFORM) !== 0, true);
  assert.equal(outputs.get(1).transformPctFlags, 1);
  assert.equal(outputs.get(3).transformPctFlags, 0);
});

test('M117 transforms: a nonzero rev1 word 125 wins over the UST1 transforms row fallback', () => {
  const rows = [fullTransformRow({ translatePercentX: 10 })];
  const make = (rev1Flags) => {
    const words = encodeStyleRecordV2({ display: 'block', width: 20, height: 10 });
    words[0] = 1; // rev1
    words[125] = rev1Flags;
    words[110] = 1; // transforms row ref
    return { tag: 'DIV', nodeType: 1, childNodes: [], children: [], styleRecordV2: words };
  };
  const kid = make(9);
  const root = v2Node({ display: 'block', width: 200, height: 80 }, undefined, [kid]);
  const { outputs } = captureLayout(root, {
    getStyleRecord: undefined,
    getStyleRecordV2: (n) => n.styleRecordV2 || null,
    styleRecordV2SideTables: { transforms: rows },
  });
  assert.equal(outputs.get(1).transformPctFlags, 9, 'rev1 word 125 wins over UST1 transforms row');
});

// ---------------------------------------------------------------------------
// Numeric vertical-align: rev1 words 122/123
// ---------------------------------------------------------------------------

test('M117 vertical-align: numeric payloads encode rev1 unit/value words and reject unrepresentable values', () => {
  const entries = [
    ['10px', 1, f32Bits(10)],
    ['250%', 2, f32Bits(250)],
    ['-2px', 1, f32Bits(-2)],
    ['1.5em', 3, f32Bits(1.5)],
    ['2rem', 4, f32Bits(2)],
    ['10vw', 5, f32Bits(10)],
    ['5vh', 6, f32Bits(5)],
    ['0', 1, f32Bits(0)],
    ['2ex', 0, 0],
    ['calc(5px)', 0, 0],
    ['middle', 0, 0],
    ['garbage', 0, 0],
    ['', 0, 0],
  ];
  const kids = entries.map(() => el({ display: 'inline-block', width: 10, height: 10 }));
  const byNode = new Map(kids.map((node, i) => [node, entries[i][0]]));
  const root = el({ width: 800, height: 100 }, kids);
  const { styleRows } = captureLayout(root, {
    getVerticalAlign: (n) => (byNode.has(n) ? byNode.get(n) : undefined),
  });
  for (let i = 0; i < entries.length; i += 1) {
    const [raw, unit, bits] = entries[i];
    const row = styleRows[i + 1];
    assert.equal(row[122], unit, `${JSON.stringify(raw)} rev1 unit word`);
    assert.equal(row[123], bits, `${JSON.stringify(raw)} rev1 value bits`);
  }
  // Non-string hook values are not numeric declarations.
  const ib = el({ display: 'inline-block', width: 10, height: 10 });
  const root2 = el({ width: 800, height: 100 }, [ib]);
  const nonString = captureLayout(root2, {
    getVerticalAlign: (n) => (n === ib ? 42 : undefined),
  });
  assert.equal(nonString.styleRows[1][122], 0);
  assert.equal(nonString.styleRows[1][123], 0);
});

test('M117 vertical-align: style-field channel encodes numeric vertical-align without a hook', () => {
  const ib = el({ display: 'inline-block', width: 20, height: 10 }, [], { style: { verticalAlign: '5px' } });
  const root = el({ width: 300, height: 60 }, [ib]);
  const { styleRows } = captureLayout(root);
  assert.equal(styleRows[1][122], 1);
  assert.equal(styleRows[1][123], f32Bits(5));
});

test('M117 vertical-align: keywords stay on the legacy word path and leave rev1 122/123 zero', () => {
  const ib = el({ display: 'inline-block', width: 20, height: 10 }, [], { style: { verticalAlign: 'top' } });
  const root = el({ width: 300, height: 60 }, [ib]);
  const { styleRows, res } = captureLayout(root);
  assert.equal(styleRows[1][122], 0);
  assert.equal(styleRows[1][123], 0);
  assert.equal(res.nodes.get(ib).y, 0);
});

test('M117 vertical-align: kernel applies numeric raise relative to baseline for px/%/em and legacy fallback for unrepresentable input', () => {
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

test('M117 rev1 delta: changing numeric vertical-align words reflows incrementally and matches a fresh full layout', () => {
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
      'rev1 delta applies the new numeric raise');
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

// ---------------------------------------------------------------------------
// Grid / table side fields: synthesized UST1 rows + ref words 115 / 118
// ---------------------------------------------------------------------------

test('M117 grid: hook gridTemplateColumns synthesizes a UST1 gridTracks row addressed by ref word 115', () => {
  const a = el({ width: 100, height: 20 });
  const b = el({ width: 80, height: 20 });
  const root = el({ display: 'grid', width: 300, height: 100, columnGap: 10 }, [a, b]);
  const { res, ust1, styleRows } = captureLayout(root, {
    getGridStyle: (n) => (n === root
      ? { gridTemplateColumns: '100px 1fr', gridAutoFlow: 'column dense', gridColumnGap: 10 }
      : null),
  });
  assert.ok(ust1, 'UST1 stream emitted for synthesized grid row');
  assert.equal(ust1.tables.gridTracks.length, 1);
  const row = ust1.tables.gridTracks[0];
  assert.equal(row.axis, 1, 'columns axis');
  assert.equal(row.tracks.length, 2);
  assert.equal(row.tracks[0].kind, 2);
  assert.equal(row.tracks[0].unit, 1);
  assert.equal(row.tracks[0].value, 100);
  assert.equal(row.tracks[1].kind, 3);
  assert.equal(row.tracks[1].value, 1);
  assert.equal(row.autoFlow, 2 | 4, 'column + dense bits');
  assert.equal(row.flags, 1, 'explicit extension flag');
  assert.equal(styleRows[0][115], 1, 'style row ref word 115 addresses gridTracks row 1');
  assert.ok(Math.abs(res.nodes.get(a).w - 100) < 1e-3);
  assert.ok(Math.abs(res.nodes.get(b).x - 110) < 1e-3);
});

test('M117 table: hook table styles synthesize a UST1 tableStyles row addressed by ref word 118', () => {
  const cell = el({ display: 'table-cell', width: 80, height: 10 });
  const rowEl = el({ display: 'table-row' }, [cell]);
  const table = el({ display: 'table', width: 300 }, [rowEl]);
  const { res, ust1, styleRows } = captureLayout(table, {
    getTableStyle: (n) => (n === table
      ? { tableLayout: 'fixed', borderCollapse: 'collapse', borderSpacing: '5px 3px', captionSide: 'bottom', emptyCells: 'hide' }
      : null),
  });
  assert.ok(ust1, 'UST1 stream emitted for synthesized tableStyles row');
  assert.equal(ust1.tables.tableStyles.length, 1);
  const row = ust1.tables.tableStyles[0];
  assert.equal(row.tableLayout, 2, 'fixed');
  assert.equal(row.borderCollapse, 2, 'collapse');
  assert.equal(row.borderSpacingCount, 2);
  assert.equal(row.borderSpacingX.value, 5);
  assert.equal(row.borderSpacingY.value, 3);
  assert.equal(row.captionSide, 2, 'bottom');
  assert.equal(row.emptyCells, 2, 'hide');
  assert.equal(styleRows[0][118], 1, 'style row ref word 118 addresses tableStyles row 1');
  assert.ok(Math.abs(res.nodes.get(cell).w - 80) < 1e-3);
});

// ---------------------------------------------------------------------------
// Hook precedence / dangling stamped refs (P1-3 regressions)
// ---------------------------------------------------------------------------

test('M117 grid: explicit getGridStyle hook wins over a resolver gridTracks row', () => {
  const words = encodeStyleRecordV2({ display: 'grid', width: 300, height: 100 });
  words[115] = 1; // stamped resolver gridTracks ref
  const kidA = { tag: 'DIV', nodeType: 1, childNodes: [], children: [], styleRecordV2: encodeStyleRecordV2({ display: 'block', width: 20, height: 10 }) };
  const kidB = { tag: 'DIV', nodeType: 1, childNodes: [], children: [], styleRecordV2: encodeStyleRecordV2({ display: 'block', width: 20, height: 10 }) };
  const root = { tag: 'DIV', nodeType: 1, childNodes: [kidA, kidB], children: [kidA, kidB], styleRecordV2: words };
  const resolverRow = {
    axis: 1,
    tracks: [{ kind: 1, unit: 0, value: 0, countKind: 0, count: 0, min: null, max: null, fitValue: null, tracks: [], nameIds: [] }],
    columnTracks: [],
    rowTracks: [],
  };
  const { res, ust1, styleRows } = captureLayout(root, {
    getStyleRecord: undefined,
    getStyleRecordV2: (n) => n.styleRecordV2 || null,
    styleRecordV2SideTables: { gridTracks: [resolverRow] },
    getGridStyle: (n) => (n === root ? { gridTemplateColumns: '40px 40px', gridTemplateRows: '20px' } : null),
  });
  assert.equal(ust1.tables.gridTracks.length, 2, 'resolver row forwarded + hook row appended');
  assert.equal(styleRows[0][115], 2, 'consumer ref word 115 points at the hook-synthesized row');
  assert.ok(Math.abs(res.nodes.get(kidA).x) < 1e-3);
  assert.ok(Math.abs(res.nodes.get(kidB).x - 40) < 1e-3, 'hook 40px column wins over resolver 100px defaults');
});

test('M117 grid: resolver gridTracks row is used when the hook yields no grid data', () => {
  const words = encodeStyleRecordV2({ display: 'grid', width: 300, height: 100 });
  words[115] = 1;
  const kidA = { tag: 'DIV', nodeType: 1, childNodes: [], children: [], styleRecordV2: encodeStyleRecordV2({ display: 'block', width: 20, height: 10 }) };
  const kidB = { tag: 'DIV', nodeType: 1, childNodes: [], children: [], styleRecordV2: encodeStyleRecordV2({ display: 'block', width: 20, height: 10 }) };
  const root = { tag: 'DIV', nodeType: 1, childNodes: [kidA, kidB], children: [kidA, kidB], styleRecordV2: words };
  const resolverRow = {
    axis: 1,
    tracks: [
      { kind: 2, unit: 1, value: 100, countKind: 0, count: 0, min: null, max: null, fitValue: null, tracks: [], nameIds: [] },
      { kind: 3, value: 1, unit: 0, countKind: 0, count: 0, min: null, max: null, fitValue: null, tracks: [], nameIds: [] },
    ],
    columnTracks: [],
    rowTracks: [],
  };
  const { res, ust1, styleRows } = captureLayout(root, {
    getStyleRecord: undefined,
    getStyleRecordV2: (n) => n.styleRecordV2 || null,
    styleRecordV2SideTables: { gridTracks: [resolverRow] },
    getGridStyle: () => null,
  });
  assert.equal(ust1.tables.gridTracks.length, 1, 'no hook row synthesized; resolver row reused');
  assert.equal(styleRows[0][115], 1);
  assert.ok(Math.abs(res.nodes.get(kidA).x) < 1e-3);
  assert.ok(Math.abs(res.nodes.get(kidB).x - 100) < 1e-3, 'resolver 100px column applied');
});

test('M117 mixed page: dangling stamped refs are neutralized instead of failing the UST1 stream', () => {
  const rootWords = encodeStyleRecordV2({ display: 'grid', width: 300, height: 100 });
  rootWords[115] = 1; // dangling resolver gridTracks ref (no resolver tables supplied)
  const kidAWords = encodeStyleRecordV2({ display: 'block', width: 20, height: 10 });
  kidAWords[110] = 1; // dangling transforms ref
  kidAWords[114] = 1; // dangling backgroundLayers ref
  const kidBWords = encodeStyleRecordV2({ display: 'block', width: 20, height: 10 });
  kidBWords[118] = 1; // dangling tableStyles ref
  kidBWords[117] = 1; // dangling textExtras ref
  const kidA = { tag: 'DIV', nodeType: 1, childNodes: [], children: [], styleRecordV2: kidAWords };
  const kidB = { tag: 'DIV', nodeType: 1, childNodes: [], children: [], styleRecordV2: kidBWords };
  const root = { tag: 'DIV', nodeType: 1, childNodes: [kidA, kidB], children: [kidA, kidB], styleRecordV2: rootWords };
  const { res, ust1, styleRows } = captureLayout(root, {
    getStyleRecord: undefined,
    getStyleRecordV2: (n) => n.styleRecordV2 || null,
    getGridStyle: (n) => (n === root ? { gridTemplateColumns: '100px 1fr' } : null),
  });
  assert.ok(ust1, 'UST1 stream emitted for the hook-synthesized grid row');
  assert.equal(ust1.tables.gridTracks.length, 1, 'dangling refs do not synthesize phantom rows');
  assert.equal(styleRows[0][115], 1, 'hook grid row takes ref word 115');
  assert.equal(styleRows[1][110], 0, 'dangling transforms ref cleared');
  assert.equal(styleRows[1][114], 0, 'dangling backgroundLayers ref cleared');
  assert.equal(styleRows[2][118], 0, 'dangling tableStyles ref cleared');
  assert.equal(styleRows[2][117], 0, 'dangling textExtras ref cleared');
  assert.ok(Math.abs(res.nodes.get(kidA).x) < 1e-3);
  assert.ok(Math.abs(res.nodes.get(kidB).x - 100) < 1e-3, 'hook-synthesized 100px column applied');
});

test('M117 table: dangling stamped tableStyles ref falls back to hook synthesis; available resolver row wins', () => {
  // Table row with dangling ref 118=1 and no resolver tables: hook row synthesized.
  const tableWords = encodeStyleRecordV2({ display: 'table', width: 200 });
  tableWords[118] = 1;
  const cellWords = encodeStyleRecordV2({ display: 'table-cell', width: 80, height: 10 });
  const cell = { tag: 'TD', nodeType: 1, childNodes: [], children: [], styleRecordV2: cellWords };
  const rowWords = encodeStyleRecordV2({ display: 'block' });
  rowWords[0] = 1; // rev1 table-row override
  rowWords[120] = 14;
  const rowEl = { tag: 'TR', nodeType: 1, childNodes: [cell], children: [cell], styleRecordV2: rowWords };
  const table = { tag: 'TABLE', nodeType: 1, childNodes: [rowEl], children: [rowEl], styleRecordV2: tableWords };
  const { res, ust1, styleRows } = captureLayout(table, {
    getStyleRecord: undefined,
    getStyleRecordV2: (n) => n.styleRecordV2 || null,
    getTableStyle: (n) => (n === table ? { tableLayout: 'fixed', borderSpacing: '11px 0px' } : null),
  });
  assert.equal(ust1.tables.tableStyles.length, 1, 'hook tableStyles row synthesized for dangling ref');
  assert.equal(styleRows[0][118], 1);
  assert.ok(Math.abs(res.nodes.get(cell).x - 11) < 1e-3, 'hook border-spacing 11px applies');

  // With a provided resolver tableStyles row the stamped ref is kept (base precedence).
  const resolverTableRow = {
    tableLayout: 2,
    borderCollapse: 1,
    borderSpacingX: { unit: 1, value: 5 },
    borderSpacingY: { unit: 0, value: 0 },
    borderSpacingCount: 1,
    captionSide: 1,
    emptyCells: 1,
  };
  const second = captureLayout(table, {
    getStyleRecord: undefined,
    getStyleRecordV2: (n) => n.styleRecordV2 || null,
    styleRecordV2SideTables: { tableStyles: [resolverTableRow] },
    getTableStyle: (n) => (n === table ? { tableLayout: 'auto', borderSpacing: '11px 0px' } : null),
  });
  assert.equal(second.ust1.tables.tableStyles.length, 1, 'resolver tableStyles row forwarded, no hook row');
  assert.equal(second.styleRows[0][118], 1, 'stamped ref kept');
  assert.ok(Math.abs(second.res.nodes.get(cell).x - 5) < 1e-3, 'resolver 5px spacing wins over hook (base precedence)');
});

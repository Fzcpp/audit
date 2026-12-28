// M522: per-line LineBox output tests (audit_line_output_ptr/count/stride).
// Row layout: 8 f32 = [node_id, line_index, start_char, end_char, x, width,
// baseline_y, flags]; flags bit0 = first line of node, bit1 = last line.
// Covers: stride 8, count matches rendered lines, start/end char indices,
// x/width within box, baseline_y monotonic per node, flags semantics, delta
// updates, failure clearing, empty text, and legacy-export graceful degrade.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  AUDIT_LINE_COLUMNS,
  AUDIT_LINE_FLAGS,
  AUDIT_LINE_STRIDE,
  AUDIT_NODE_FLAGS,
  AUDIT_NODE_STRIDE,
  AUDIT_OUTPUT_STRIDE,
  AUDIT_STATUS_OK,
  AUDIT_STATUS_PROTOCOL_ERROR,
  AUDIT_STATUS_RESYNC,
  createAuditKernelSession,
  createAuditKernelSessionSync,
} from '../../kernel/session.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WASM_PATH = path.resolve(TEST_DIR, '..', '..', 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');

function wasmBytes() {
  return readFileSync(WASM_PATH);
}

const LATIN_TEXT = 'aa bb cc';
const LATIN_ADVANCES = [10, 10, 8, 10, 10, 8, 10, 10];
const CJK_TEXT = '中文测试换行';
const CJK_ADVANCES = [10, 10, 10, 10, 10, 10];

function mountFixture(session, treeKey, spec) {
  return session.mountTree(treeKey, {
    viewport: { width: 400, height: 300, dpr: 1 },
    nodes: [
      {
        key: spec.key,
        tag: 'div',
        style: {
          display: 'block',
          width: `${spec.width}px`,
          fontSize: '14px',
          lineHeight: '20px',
        },
        text: spec.text,
        advances: spec.advances,
      },
    ],
  });
}

function rowsOf(linesSoA) {
  const out = [];
  for (let i = 0; i < linesSoA.lineCount; i += 1) {
    out.push({
      nodeId: linesSoA.nodeIds[i],
      nodeKey: linesSoA.nodeKeys[i],
      lineIndex: linesSoA.lineIndex[i],
      startChar: linesSoA.startChar[i],
      endChar: linesSoA.endChar[i],
      x: linesSoA.x[i],
      width: linesSoA.width[i],
      baselineY: linesSoA.baselineY[i],
      flags: linesSoA.flags[i],
    });
  }
  return out;
}

test('M522 line output exports, stride 8 and empty-at-start invariants', async () => {
  assert.equal(AUDIT_LINE_STRIDE, 8);
  assert.deepEqual({ ...AUDIT_LINE_COLUMNS }, {
    nodeId: 0,
    lineIndex: 1,
    startChar: 2,
    endChar: 3,
    x: 4,
    width: 5,
    baselineY: 6,
    flags: 7,
  });
  assert.deepEqual({ ...AUDIT_LINE_FLAGS }, { FIRST: 1, LAST: 2 });

  const { instance } = await WebAssembly.instantiate(wasmBytes());
  const api = instance.exports;
  assert.equal(typeof api.audit_line_output_ptr, 'function');
  assert.equal(typeof api.audit_line_output_count, 'function');
  assert.equal(typeof api.audit_line_output_stride, 'function');
  assert.equal(api.audit_line_output_stride(), 8);
  assert.equal(api.audit_line_output_count(), 0);
  assert.ok(api.audit_line_output_ptr() > 0);
  assert.equal(api.audit_output_stride(), 12, 'box output stride stays 12');
  const exportNames = WebAssembly.Module.exports(new WebAssembly.Module(wasmBytes())).map((e) => e.name);
  assert.equal(exportNames.length, 55, '26 legacy exports + 29 ABI v2 air_layout_* exports');
  for (const name of ['audit_line_output_count', 'audit_line_output_ptr', 'audit_line_output_stride']) {
    assert.ok(exportNames.includes(name), `${name} must be exported`);
  }
  assert.equal(WebAssembly.Module.imports(new WebAssembly.Module(wasmBytes())).length, 0);
});

test('M522 multi-line Latin and CJK rows: start/end chars, x/width within box, monotonic baseline, flags', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  try {
    const res = session.mountTree('m522-multi', {
      viewport: { width: 400, height: 300, dpr: 1 },
      nodes: [
        { key: 'latin', tag: 'div', style: { display: 'block', width: '50px', fontSize: '14px', lineHeight: '20px' }, text: LATIN_TEXT, advances: LATIN_ADVANCES },
        { key: 'cjk', tag: 'div', style: { display: 'block', width: '25px', fontSize: '14px', lineHeight: '20px' }, text: CJK_TEXT, advances: CJK_ADVANCES },
      ],
    });
    assert.equal(res.status, AUDIT_STATUS_OK);
    const { linesSoA } = res;
    assert.equal(linesSoA.available, true);
    assert.equal(linesSoA.stride, 8);
    assert.equal(linesSoA.raw.length, linesSoA.lineCount * 8);

    const rows = rowsOf(linesSoA);
    assert.equal(linesSoA.lineCount, 5, '2 latin lines + 3 CJK lines');
    assert.equal(res.boxesSoA.lineCount.reduce((a, b) => a + b, 0), linesSoA.lineCount, 'line rows match box lineCount column');

    // Latin "aa bb cc" at 50px -> "aa bb" (chars 0..5, 48px) + "cc" (6..8, 20px).
    const latin = rows.filter((r) => r.nodeKey === 'latin');
    assert.equal(latin.length, 2);
    assert.deepEqual(latin.map((r) => [r.lineIndex, r.startChar, r.endChar, r.width]), [
      [0, 0, 5, 48],
      [1, 6, 8, 20],
    ]);
    assert.deepEqual(latin.map((r) => r.flags), [AUDIT_LINE_FLAGS.FIRST, AUDIT_LINE_FLAGS.LAST]);
    assert.ok(latin[1].baselineY > latin[0].baselineY, 'baseline advances on wrapped line');
    assert.equal(latin[1].baselineY - latin[0].baselineY, 20);

    // CJK 6 chars at 10px advance in 25px box -> 2 chars per line, 3 lines.
    const cjk = rows.filter((r) => r.nodeKey === 'cjk');
    assert.equal(cjk.length, 3);
    assert.deepEqual(cjk.map((r) => [r.lineIndex, r.startChar, r.endChar, r.width]), [
      [0, 0, 2, 20],
      [1, 2, 4, 20],
      [2, 4, 6, 20],
    ]);
    assert.deepEqual(cjk.map((r) => r.flags), [
      AUDIT_LINE_FLAGS.FIRST,
      0,
      AUDIT_LINE_FLAGS.LAST,
    ], 'middle line has no first/last flags');
    for (let i = 1; i < cjk.length; i += 1) {
      assert.ok(cjk[i].baselineY > cjk[i - 1].baselineY, 'per-node baseline monotonic');
    }

    // Row order deterministic: box slot order, then line_index ascending.
    assert.deepEqual(rows.map((r) => r.nodeKey), ['latin', 'latin', 'cjk', 'cjk', 'cjk']);
    for (const key of ['latin', 'cjk']) {
      const boxIdx = res.boxesSoA.nodeKeys.indexOf(key);
      const box = {
        x: res.boxesSoA.x[boxIdx],
        y: res.boxesSoA.y[boxIdx],
        w: res.boxesSoA.w[boxIdx],
        h: res.boxesSoA.h[boxIdx],
        baselineY: res.boxesSoA.baselineY[boxIdx],
      };
      const nodeRows = rows.filter((r) => r.nodeKey === key);
      for (const row of nodeRows) {
        assert.ok(row.x >= box.x - 0.01, `${key} line x ${row.x} before box x ${box.x}`);
        assert.ok(row.x + row.width <= box.x + box.w + 0.01, `${key} line overflows box right`);
        assert.ok(row.baselineY >= box.y && row.baselineY <= box.y + box.h + 0.01, `${key} baseline inside box vertical range`);
      }
      assert.equal(nodeRows[0].baselineY, box.baselineY, 'first line baseline matches box baselineY');
    }

    // Kernels ids and nodeKeys line up; raw buffer matches the column view.
    for (let i = 0; i < rows.length; i += 1) {
      const base = i * 8;
      assert.equal(linesSoA.raw[base + 0], rows[i].nodeId);
      assert.equal(linesSoA.raw[base + 1], rows[i].lineIndex);
      assert.equal(linesSoA.raw[base + 2], rows[i].startChar);
      assert.equal(linesSoA.raw[base + 3], rows[i].endChar);
      assert.equal(linesSoA.raw[base + 4], rows[i].x);
      assert.equal(linesSoA.raw[base + 5], rows[i].width);
      assert.equal(linesSoA.raw[base + 6], rows[i].baselineY);
      assert.equal(linesSoA.raw[base + 7], rows[i].flags);
    }
    assert.equal(session.rawLineOutputView().length, linesSoA.lineCount * 8);
  } finally {
    session.disposeAll();
  }
});

test('M522 single-line and empty text rows', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  try {
    const single = mountFixture(session, 'm522-single', {
      key: 'hello',
      width: 100,
      text: 'hello',
      advances: [10, 10, 10, 10, 10],
    });
    assert.equal(single.status, AUDIT_STATUS_OK);
    assert.equal(single.linesSoA.lineCount, 1);
    const [row] = rowsOf(single.linesSoA);
    assert.equal(row.lineIndex, 0);
    assert.equal(row.startChar, 0);
    assert.equal(row.endChar, 5);
    assert.equal(row.width, 50);
    assert.equal(row.flags, AUDIT_LINE_FLAGS.FIRST | AUDIT_LINE_FLAGS.LAST, 'single line is both first and last');

    const empty = mountFixture(session, 'm522-empty', {
      key: 'empty',
      width: 100,
      text: '',
      advances: [],
    });
    assert.equal(empty.status, AUDIT_STATUS_OK);
    assert.equal(empty.boxCount, 1);
    assert.equal(empty.boxesSoA.lineCount[0], 0);
    assert.equal(empty.linesSoA.available, true);
    assert.equal(empty.linesSoA.lineCount, 0);
    assert.equal(empty.linesSoA.nodeKeys.length, 0);
    assert.equal(empty.linesSoA.raw.length, 0);
    assert.equal(session.rawLineOutputView().length, 0);
  } finally {
    session.disposeAll();
  }
});

test('M522 delta steps update line rows (narrower style re-wrap and text replacement)', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  try {
    const mounted = mountFixture(session, 'm522-delta', {
      key: 'para',
      width: 100,
      text: LATIN_TEXT,
      advances: LATIN_ADVANCES,
    });
    assert.equal(mounted.status, AUDIT_STATUS_OK);
    assert.equal(mounted.linesSoA.lineCount, 1);
    assert.deepEqual([rowsOf(mounted.linesSoA)[0].startChar, rowsOf(mounted.linesSoA)[0].endChar], [0, 8]);

    // Delta 1: narrow box to 48px -> wraps into two lines.
    const narrowed = session.updateDelta('m522-delta', {
      nodes: [{
        key: 'para',
        style: { display: 'block', width: '48px', fontSize: '14px', lineHeight: '20px' },
        text: LATIN_TEXT,
        advances: LATIN_ADVANCES,
      }],
    });
    assert.equal(narrowed.status, AUDIT_STATUS_OK);
    assert.equal(narrowed.kind, 'delta');
    let rows = rowsOf(narrowed.linesSoA);
    assert.equal(narrowed.linesSoA.lineCount, 2, 'narrow delta replaces line rows');
    assert.deepEqual(rows.map((r) => [r.lineIndex, r.startChar, r.endChar, r.width]), [
      [0, 0, 5, 48],
      [1, 6, 8, 20],
    ]);
    assert.deepEqual(rows.map((r) => r.flags), [AUDIT_LINE_FLAGS.FIRST, AUDIT_LINE_FLAGS.LAST]);
    assert.ok(rows[1].baselineY > rows[0].baselineY);

    // Delta 2: replace text at the same 48px width -> "abcd efgh" wraps to "abcd"/"efgh".
    const replaced = session.updateDelta('m522-delta', {
      nodes: [{
        key: 'para',
        style: { display: 'block', width: '48px', fontSize: '14px', lineHeight: '20px' },
        text: 'abcd efgh',
        advances: [10, 10, 10, 10, 8, 10, 10, 10, 10],
      }],
    });
    assert.equal(replaced.status, AUDIT_STATUS_OK);
    rows = rowsOf(replaced.linesSoA);
    assert.equal(replaced.linesSoA.lineCount, 2);
    assert.deepEqual(rows.map((r) => [r.lineIndex, r.startChar, r.endChar, r.width]), [
      [0, 0, 4, 40],
      [1, 5, 9, 40],
    ]);
    assert.ok(rows[1].baselineY > rows[0].baselineY);
    assert.equal(replaced.boxesSoA.lineCount[0], 2);

    // Delta 3: widen to 120px -> back to a single line.
    const widened = session.updateDelta('m522-delta', {
      nodes: [{
        key: 'para',
        style: { display: 'block', width: '120px', fontSize: '14px', lineHeight: '20px' },
        text: 'abcd efgh',
        advances: [10, 10, 10, 10, 8, 10, 10, 10, 10],
      }],
    });
    assert.equal(widened.status, AUDIT_STATUS_OK);
    rows = rowsOf(widened.linesSoA);
    assert.equal(widened.linesSoA.lineCount, 1);
    assert.deepEqual([rows[0].startChar, rows[0].endChar, rows[0].flags], [0, 9, AUDIT_LINE_FLAGS.FIRST | AUDIT_LINE_FLAGS.LAST]);
  } finally {
    session.disposeAll();
  }
});

test('M522 line rows clear to zero on protocol error / resync and recover on Full', async () => {
  const session = await createAuditKernelSession(wasmBytes());
  try {
    const mounted = mountFixture(session, 'm522-fail', {
      key: 'para',
      width: 50,
      text: LATIN_TEXT,
      advances: LATIN_ADVANCES,
    });
    assert.equal(mounted.status, AUDIT_STATUS_OK);
    assert.equal(mounted.linesSoA.lineCount, 2);
    const api = session.exports;
    const sid = session.sessionInfo('m522-fail').sessionId;

    // Raw delta with an unknown style id -> PROTOCOL_ERROR, line count cleared.
    api.audit_style_ensure_capacity(64);
    new DataView(api.memory.buffer).setUint32(api.audit_style_ptr(), 0, true);
    api.audit_input_ensure_capacity(AUDIT_NODE_STRIDE);
    const buf = new Uint8Array(api.memory.buffer, api.audit_input_ptr(), AUDIT_NODE_STRIDE);
    buf.fill(0);
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    dv.setUint32(0, 1, true);
    dv.setInt32(4, -2, true);
    dv.setUint32(8, 999999, true);
    dv.setUint32(12, AUDIT_NODE_FLAGS.SET_STYLE | AUDIT_NODE_FLAGS.KEEP_PARENT, true);
    dv.setUint32(40, 1, true);
    dv.setUint32(44, 1, true);
    assert.equal(api.audit_step(sid, 1, 1, 400, 300), AUDIT_STATUS_PROTOCOL_ERROR);
    assert.equal(api.audit_box_count(), 0);
    assert.equal(api.audit_line_output_count(), 0, 'protocol error clears line count');
    assert.equal(session.rawLineOutputView().length, 0);

    // Full heals and repopulates line rows.
    const healed = mountFixture(session, 'm522-fail', {
      key: 'para',
      width: 50,
      text: LATIN_TEXT,
      advances: LATIN_ADVANCES,
    });
    assert.equal(healed.status, AUDIT_STATUS_OK);
    assert.equal(healed.linesSoA.lineCount, 2);

    // Raw RESYNC delta (IS_NEW node with an unknown PARENT_BY_ID parent) clears line rows.
    const sid2 = session.sessionInfo('m522-fail').sessionId;
    api.audit_input_ensure_capacity(AUDIT_NODE_STRIDE);
    const buf2 = new Uint8Array(api.memory.buffer, api.audit_input_ptr(), AUDIT_NODE_STRIDE);
    buf2.fill(0);
    const dv2 = new DataView(buf2.buffer, buf2.byteOffset, buf2.byteLength);
    dv2.setUint32(0, 424242, true);
    dv2.setInt32(4, -2, true);
    dv2.setUint32(8, 1, true);
    dv2.setUint32(12, AUDIT_NODE_FLAGS.IS_NEW | AUDIT_NODE_FLAGS.PARENT_BY_ID, true);
    dv2.setUint32(40, 1, true);
    dv2.setUint32(44, 1, true);
    dv2.setUint32(56, 999999, true);
    assert.equal(api.audit_step(sid2, 1, 1, 400, 300), AUDIT_STATUS_RESYNC);
    assert.equal(api.audit_line_output_count(), 0, 'resync clears line count');

    // Invalid viewport early-return path also clears line rows.
    const recovered = mountFixture(session, 'm522-fail', {
      key: 'para',
      width: 50,
      text: LATIN_TEXT,
      advances: LATIN_ADVANCES,
    });
    assert.equal(recovered.status, AUDIT_STATUS_OK);
    assert.ok(api.audit_line_output_count() > 0);
    const sid3 = session.sessionInfo('m522-fail').sessionId;
    assert.equal(api.audit_step(sid3, 0, 1, 0, 300), AUDIT_STATUS_PROTOCOL_ERROR);
    assert.equal(api.audit_line_output_count(), 0);
    assert.equal(session.rawOutputView().length, 0);
  } finally {
    session.disposeAll();
  }
});

test('M522 session result degrade gracefully when wasm lacks audit_line_output_* exports', async () => {
  const instance = await WebAssembly.instantiate(wasmBytes());
  const real = instance.instance.exports;
  // Simulate a legacy wasm export set without the 3 M522 line-output exports.
  const legacy = { ...real };
  delete legacy.audit_line_output_ptr;
  delete legacy.audit_line_output_count;
  delete legacy.audit_line_output_stride;
  const session = createAuditKernelSessionSync({ exports: legacy });
  try {
    const res = mountFixture(session, 'm522-legacy', {
      key: 'para',
      width: 50,
      text: LATIN_TEXT,
      advances: LATIN_ADVANCES,
    });
    assert.equal(res.status, AUDIT_STATUS_OK);
    assert.equal(res.boxCount, 1);
    assert.equal(res.linesSoA.available, false);
    assert.equal(res.linesSoA.lineCount, 0);
    assert.equal(res.linesSoA.stride, 8);
    assert.equal(res.linesSoA.nodeKeys.length, 0);
    assert.equal(session.rawLineOutputView().length, 0);
    // Existing box output API stays intact.
    assert.equal(res.boxesSoA.lineCount[0], 2);
  } finally {
    session.disposeAll();
  }
});

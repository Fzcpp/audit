// M462 HOOKS-1 phase A: typed layout-extras row collection + stream encoding
// (`hooks-v1` kernel table). Pure JS: no wasm needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectLayoutExtrasRow,
  encodeLayoutExtrasStream,
  LAYOUT_EXTRAS_F32_UNSET,
  LAYOUT_EXTRAS_FLAG,
  LAYOUT_EXTRAS_HEADER_WORDS,
  LAYOUT_EXTRAS_MAGIC,
  LAYOUT_EXTRAS_MATH_STRIDE_U32,
  LAYOUT_EXTRAS_STRIDE_U32,
  LAYOUT_EXTRAS_VERSION,
} from '../../src/air-assembly/layout-options.mjs';

test('M462 layout extras: collectLayoutExtrasRow maps hook outputs into one typed row', () => {
  const node = { nodeType: 1 };
  const hooks = {
    getMarginAuto: () => ({ top: false, right: true, bottom: false, left: true }),
    getTableSpan: () => ({ colSpan: 2, rowSpan: 3 }),
    getTextStyle: () => ({ fontStyle: 'italic', wordBreak: 'break-all', overflowWrap: 'anywhere', lineHeightPx: 24 }),
    getMathLengthDecomps: () => ({
      width: { type: 'min', branches: [{ pct: 50, px: 10 }, { pct: 0, px: 300 }] },
    }),
    getPseudoContent: (_node, pseudo) => (pseudo === '::before' ? 'before-text' : { content: 'after-text' }),
  };
  const row = collectLayoutExtrasRow(node, hooks, { width: 400, height: 300 }, null);
  assert.equal(row.marginAuto, 0b1010, 'right+left auto bits');
  assert.equal(row.tableSpanCol, 2);
  assert.equal(row.tableSpanRow, 3);
  assert.equal(row.textStyle & 0xff, 2, 'italic code');
  assert.equal((row.textStyle >> 8) & 0xff, 2, 'break-all code');
  assert.equal((row.textStyle >> 16) & 0xff, 3, 'anywhere code');
  assert.notEqual(row.lineHeightBits, 0);
  assert.equal(row.math.length, 1);
  assert.equal(row.math[0].prop, 1, 'width prop code');
  assert.equal(row.math[0].kind, 1, 'min type code');
  assert.equal(row.math[0].branches.length, 2);
  assert.equal(row.pseudoBefore, 'before-text');
  assert.equal(row.pseudoAfter, 'after-text');
});

test('M462 layout extras: missing hooks leave unset defaults while throwing hooks fail closed (ADR-037)', () => {
  const row = collectLayoutExtrasRow({ nodeType: 1 }, {
    getTableSpan: 'not-a-function',
    getTextStyle() { return { fontStyle: 'bogus', lineHeightPx: Number.NaN }; },
  }, { width: 100, height: 100 });
  assert.equal(row.marginAuto, 0);
  assert.equal(row.tableSpanCol, 0);
  assert.equal(row.tableSpanRow, 0);
  assert.equal(row.textStyle, 0);
  assert.equal(row.lineHeightBits, 0);
  assert.deepEqual(row.math, []);
  assert.equal(row.pseudoBefore, null);
  assert.equal(row.pseudoAfter, null);
  const empty = collectLayoutExtrasRow(null, null);
  assert.equal(empty.marginAuto, 0);
  assert.deepEqual(empty.math, []);

  const boom = new Error('boom');
  const failingHooks = [
    { getMarginAuto() { throw boom; } },
    { getTableSpan() { throw boom; } },
    { getTextStyle() { throw boom; } },
    { getMathLengthDecomps() { throw boom; } },
    { getPseudoContent() { throw boom; } },
  ];
  for (const hooks of failingHooks) {
    assert.throws(
      () => collectLayoutExtrasRow({ nodeType: 1 }, hooks, { width: 100, height: 100 }),
      (err) => {
        assert.equal(err.code, 'AIR_ASSEMBLY_LAYOUT_WASM_FAILED');
        assert.equal(err.cause, boom);
        return true;
      },
    );
  }
});

test('M462 layout extras: encodeLayoutExtrasStream emits the kernel word stream', () => {
  const rows = [
    { marginAuto: 0, tableSpanCol: 0, tableSpanRow: 0, textStyle: 0, lineHeightBits: 0, math: [], pseudoBefore: null, pseudoAfter: null },
    {
      marginAuto: 0b1010,
      tableSpanCol: 2,
      tableSpanRow: 3,
      textStyle: 2 | (2 << 8) | (3 << 16),
      lineHeightBits: 0x41c00000,
      math: [{ prop: 1, kind: 1, pxWord: LAYOUT_EXTRAS_F32_UNSET, pctWord: LAYOUT_EXTRAS_F32_UNSET, branches: [[0x41200000, 0x42480000], [0x43960000, 0]] }],
      pseudoBefore: 'b\u00e9',
      pseudoAfter: null,
    },
  ];
  const words = encodeLayoutExtrasStream(rows);
  assert.ok(words instanceof Uint32Array);
  assert.equal(words[0], LAYOUT_EXTRAS_MAGIC);
  assert.equal(words[1], LAYOUT_EXTRAS_VERSION);
  assert.equal(words[2], 2, 'row_count');
  assert.equal(words[3], 1, 'math_row_count');
  assert.equal(words[4], 1, 'string_count');
  assert.equal(words[5], 0);
  assert.equal(LAYOUT_EXTRAS_HEADER_WORDS, 6);
  const rowBase = LAYOUT_EXTRAS_HEADER_WORDS + LAYOUT_EXTRAS_STRIDE_U32;
  assert.equal(words[rowBase + 0], LAYOUT_EXTRAS_FLAG.MARGIN_AUTO | LAYOUT_EXTRAS_FLAG.TABLE_SPAN | LAYOUT_EXTRAS_FLAG.TEXT_STYLE | LAYOUT_EXTRAS_FLAG.MATH | LAYOUT_EXTRAS_FLAG.PSEUDO_CONTENT);
  assert.equal(words[rowBase + 1], 0b1010);
  assert.equal(words[rowBase + 2], 2);
  assert.equal(words[rowBase + 3], 3);
  assert.equal(words[rowBase + 4], 2 | (2 << 8) | (3 << 16));
  assert.equal(words[rowBase + 5], 0x41c00000);
  assert.equal(words[rowBase + 6], 0, 'math start');
  assert.equal(words[rowBase + 7], 1, 'math count');
  assert.equal(words[rowBase + 8], 1, 'before string ref');
  assert.equal(words[rowBase + 9], 0, 'after string ref');
  const mathBase = LAYOUT_EXTRAS_HEADER_WORDS + LAYOUT_EXTRAS_STRIDE_U32 * 2;
  assert.equal(words[mathBase + 0], 1);
  assert.equal(words[mathBase + 1], 1);
  assert.equal(words[mathBase + 2], LAYOUT_EXTRAS_F32_UNSET);
  assert.equal(words[mathBase + 3], LAYOUT_EXTRAS_F32_UNSET);
  assert.equal(words[mathBase + 4], 2, 'branch count');
  assert.equal(words[mathBase + 5], 0x41200000);
  assert.equal(words[mathBase + 6], 0x42480000);
  assert.equal(words[mathBase + 7], 0x43960000);
  assert.equal(words[mathBase + 8], 0);
  const stringBase = mathBase + LAYOUT_EXTRAS_MATH_STRIDE_U32;
  assert.equal(words[stringBase], 3, 'utf-8 byte length of "bé"');
  assert.deepEqual(Array.from(words.slice(stringBase + 1, stringBase + 4)), [0x62, 0xc3, 0xa9]);
  assert.equal(words.length, stringBase + 4);
});

test('M462 layout extras: empty row list encodes an empty valid stream', () => {
  const words = encodeLayoutExtrasStream([]);
  assert.equal(words.length, LAYOUT_EXTRAS_HEADER_WORDS);
  assert.equal(words[2], 0);
  assert.equal(words[3], 0);
  assert.equal(words[4], 0);
});


test('M462 r1 P2-1: encodeLayoutExtrasStream preserves a legitimate 0.0f32 word (no NaN sentinel)', () => {
  // calc(0px) decomposes to pxWord = 0 (0.0f32 bits) / pctWord = 0 — both are valid values.
  const rows = [
    {
      marginAuto: 0, tableSpanCol: 0, tableSpanRow: 0, textStyle: 0, lineHeightBits: 0, math: [],
      pseudoBefore: null, pseudoAfter: null,
    },
    {
      marginAuto: 0, tableSpanCol: 0, tableSpanRow: 0, textStyle: 0, lineHeightBits: 0,
      math: [{ prop: 1, kind: 4, pxWord: 0, pctWord: 0, branches: [] }],
      pseudoBefore: null, pseudoAfter: null,
    },
  ];
  const words = encodeLayoutExtrasStream(rows);
  const mathBase = LAYOUT_EXTRAS_HEADER_WORDS + LAYOUT_EXTRAS_STRIDE_U32 * 2;
  assert.equal(words[mathBase + 2], 0, 'pxWord 0 stays 0, not the NaN sentinel');
  assert.equal(words[mathBase + 3], 0, 'pctWord 0 stays 0, not the NaN sentinel');
  // Undefined / non-finite still encode as the NaN sentinel.
  const rows2 = [
    {
      marginAuto: 0, tableSpanCol: 0, tableSpanRow: 0, textStyle: 0, lineHeightBits: 0,
      math: [{ prop: 1, kind: 4, pxWord: undefined, pctWord: Number.NaN, branches: [] }],
      pseudoBefore: null, pseudoAfter: null,
    },
  ];
  const words2 = encodeLayoutExtrasStream(rows2);
  const mathBase2 = LAYOUT_EXTRAS_HEADER_WORDS + LAYOUT_EXTRAS_STRIDE_U32;
  assert.equal(words2[mathBase2 + 2], LAYOUT_EXTRAS_F32_UNSET);
  assert.equal(words2[mathBase2 + 3], LAYOUT_EXTRAS_F32_UNSET);
});

test('M462 r1 P2-2: pseudo content option, none/empty mapping, and pseudo row collection', () => {
  const node = { nodeType: 1 };
  const hooks = {
    getPseudoContent: (_node, pseudo) => (pseudo === '::before' ? 'none' : ''),
  };
  const originRow = collectLayoutExtrasRow(node, hooks, { width: 100, height: 100 }, null, { pseudoContent: false });
  assert.equal(originRow.pseudoBefore, null);
  assert.equal(originRow.pseudoAfter, null);
  const defaultRow = collectLayoutExtrasRow(node, hooks, { width: 100, height: 100 });
  assert.equal(defaultRow.pseudoBefore, null, 'literal "none" maps to null');
  assert.equal(defaultRow.pseudoAfter, null, 'empty string maps to null');
  const pseudoNode = { nodeType: 1, pseudoOf: node, pseudo: '::before' };
  const pseudoRow = collectLayoutExtrasRow(
    pseudoNode,
    { getPseudoContent: () => ({ content: 'x' }), getMarginAuto: () => ({ left: true }) },
    { width: 100, height: 100 },
    null,
    { pseudoContent: true },
  );
  assert.equal(pseudoRow.pseudoBefore, 'x');
  assert.equal(pseudoRow.marginAuto, 0b1000);
});

// M465 S6-2: v2 128-word StyleRecord reader parity for svg1-packer.
// packSvg1 resolves a node style record through normalizeResolvedPlain: the
// v1 80-word record (COLOR_R..A + OPACITY slots) and the equivalent 128-word
// v2 row (paint words 93..96 + opacity kind/value 83/84) must produce
// byte-identical SVG1 word streams. Also covers the ES2018-safe Map resolver
// copy that replaced Object.fromEntries.
import test from 'node:test';
import assert from 'node:assert/strict';

import { packSvg1 } from '../../src/air-svg/svg1-packer.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import {
  STYLE_U32, createStyleRecord, writeStyleF32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import {
  STYLE_RECORD_V2_STRIDE_WORDS, STYLE_V2_KIND, STYLE_V2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';

const F32 = new Float32Array(1);
const U32 = new Uint32Array(F32.buffer);
function f32Bits(value) {
  F32[0] = value;
  return U32[0] >>> 0;
}

const V2_PAINT_COLOR_R = 93;

function makeSvg() {
  const doc = createVirtualDocument();
  doc.body.innerHTML = '<svg id="root"><rect id="r" width="10" height="10"></rect></svg>';
  return doc.getElementById('root');
}

function v1Record(r, g, b, a, opacity) {
  const rec = createStyleRecord();
  writeStyleF32(rec, STYLE_U32.COLOR_R, r);
  writeStyleF32(rec, STYLE_U32.COLOR_G, g);
  writeStyleF32(rec, STYLE_U32.COLOR_B, b);
  writeStyleF32(rec, STYLE_U32.COLOR_A, a);
  writeStyleF32(rec, STYLE_U32.OPACITY, opacity);
  return rec;
}

function v2Row(r, g, b, a, opacity) {
  const row = new Uint32Array(STYLE_RECORD_V2_STRIDE_WORDS);
  row[V2_PAINT_COLOR_R] = f32Bits(r);
  row[V2_PAINT_COLOR_R + 1] = f32Bits(g);
  row[V2_PAINT_COLOR_R + 2] = f32Bits(b);
  row[V2_PAINT_COLOR_R + 3] = f32Bits(a);
  if (opacity !== 1) {
    row[STYLE_V2_WORD.OPACITY_KIND] = STYLE_V2_KIND.scalar.value;
    row[STYLE_V2_WORD.OPACITY_VALUE] = f32Bits(opacity);
  }
  return row;
}

test('M465 svg1-packer: v1 record vs v2 row resolveStyle produce identical SVG1 words', () => {
  const root = makeSvg();
  const cases = [
    [1, 0.5, 0.25, 0.5, 0.5],
    [0.2, 0.4, 0.6, 1, 0.75],
    [0, 0, 0, 0, 1],
    [1, 1, 1, 1, 0],
  ];
  for (const [r, g, b, a, op] of cases) {
    const v1 = packSvg1(root, { resolveStyle: () => v1Record(r, g, b, a, op) });
    const v2 = packSvg1(root, { resolveStyle: () => v2Row(r, g, b, a, op) });
    assert.deepEqual(v2, v1, `color ${r},${g},${b},${a} opacity ${op}`);
  }
});

test('M465 svg1-packer: v2 row opacity defaults to 1 when kind word is unset', () => {
  const root = makeSvg();
  const v2 = packSvg1(root, { resolveStyle: () => v2Row(1, 0, 0, 1, 1) });
  const v1 = packSvg1(root, { resolveStyle: () => v1Record(1, 0, 0, 1, 1) });
  assert.deepEqual(v2, v1);
  const row = v2Row(1, 0, 0, 1, 1);
  assert.equal(row[STYLE_V2_WORD.OPACITY_KIND], 0);
});

test('M465 svg1-packer: Map resolver path (ES2018-safe map copy) matches plain-object resolver', () => {
  const root = makeSvg();
  const plain = packSvg1(root, { resolveStyle: () => ({ color: '#ff8800', opacity: '0.5' }) });
  const viaMap = packSvg1(root, {
    resolveStyle: () => new Map([['color', '#ff8800'], ['opacity', '0.5']]),
  });
  assert.deepEqual(viaMap, plain, 'Map values copy to the same presentation props');
});

test('M465 svg1-packer: v2 row view shapes (Uint32Array / ArrayBuffer) resolve identically', () => {
  const root = makeSvg();
  const row = v2Row(0.5, 0.25, 0.75, 1, 0.5);
  const fromTyped = packSvg1(root, { resolveStyle: () => row });
  const fromBuffer = packSvg1(root, { resolveStyle: () => row.buffer });
  assert.deepEqual(fromBuffer, fromTyped);
  const v1 = packSvg1(root, { resolveStyle: () => v1Record(0.5, 0.25, 0.75, 1, 0.5) });
  assert.deepEqual(fromTyped, v1);
});

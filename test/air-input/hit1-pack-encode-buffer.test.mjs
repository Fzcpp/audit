import test from 'node:test';
import assert from 'node:assert/strict';

import {
  HIT1_HEADER_WORDS,
  HIT1_NODE_STRIDE_U32,
  HIT1_STYLE_STRIDE_U32,
  HIT1_BOX_STRIDE_U32,
  HIT1_TRANSFORM_STRIDE_U32,
  HIT1_AUX_NONE,
  packHit1,
} from '../../src/air-input/hit1-pack.mjs';

function f32Bits(value) {
  const f = new Float32Array(1);
  f[0] = Math.fround(value);
  return new Uint32Array(f.buffer)[0];
}

function makeElement(rect, rev = 0) {
  const row = new Uint32Array(128);
  row[0] = rev;
  row[1] = 2;
  row[4] = 1;
  row[81] = 1;
  row[82] = 3;
  row[83] = 1;
  row[84] = f32Bits(0.75);
  row[87] = 0;
  row[88] = 0;
  row[101] = f32Bits(5);
  return { nodeType: 1, tagName: 'DIV', childNodes: [], styleRecordV2: row, _rect: rect };
}

const layoutOf = (node) => node._rect || null;

test('packHit1 sections line up with header counts and the buffer is byte-deterministic', () => {
  const child = makeElement({ x: 0, y: 0, width: 10, height: 10 });
  const first = makeElement({ x: 10, y: 0, width: 10, height: 10 });
  first.childNodes.push(child);
  const second = makeElement({ x: 20, y: 0, width: 10, height: 10 });
  const docNode = { nodeType: 9, childNodes: [first, second] };

  const packed = packHit1(docNode, { getLayoutOf: layoutOf });
  const w = packed.words;
  const nodeCount = w[4];
  const childCount = w[6];
  const styleCount = w[8];
  const boxCount = w[10];
  const transformCount = w[12];

  assert.equal(w.length, packed.words.length);
  assert.equal(w[3], w.length);
  assert.equal(w[5], HIT1_HEADER_WORDS);
  assert.equal(w[7], w[5] + nodeCount * HIT1_NODE_STRIDE_U32);
  assert.equal(w[9], w[7] + childCount);
  assert.equal(w[11], w[9] + styleCount * HIT1_STYLE_STRIDE_U32);
  assert.equal(w[13], transformCount === 0 ? 0 : w[11] + boxCount * HIT1_BOX_STRIDE_U32);
  assert.equal(w.length, w[11] + boxCount * HIT1_BOX_STRIDE_U32 + transformCount * HIT1_TRANSFORM_STRIDE_U32);

  assert.equal(nodeCount, packed.nodeCount);
  assert.equal(styleCount, packed.styleCount);
  assert.equal(boxCount, packed.boxCount);
  assert.equal(transformCount, packed.transformCount);
  assert.equal(packed.nodes.length, nodeCount);

  for (let i = 0; i < nodeCount; i += 1) {
    const base = w[5] + i * HIT1_NODE_STRIDE_U32;
    assert.equal(w[base + 3], i, 'nodeId equals row index');
  }
  for (let i = 0; i < childCount; i += 1) {
    assert.ok(w[w[7] + i] < nodeCount, 'child index stays inside the node section');
  }
  for (let i = 0; i < nodeCount; i += 1) {
    const styleRow = w[w[5] + i * HIT1_NODE_STRIDE_U32 + 4];
    assert.ok(styleRow === HIT1_AUX_NONE || styleRow < nodeCount, 'style row reference stays inside the node section');
  }

  const again = packHit1(docNode, { getLayoutOf: layoutOf });
  assert.deepEqual(Array.from(again.words), Array.from(w));
  assert.equal(again.fingerprint, packed.fingerprint);
});

test('packHit1 packs style rows and box rows at their stride cursors', () => {
  const a = makeElement({ x: 10, y: 20, width: 30, height: 40 }, 1);
  const b = makeElement({ x: 50, y: 60, width: 70, height: 80 }, 0);
  const packed = packHit1({ nodeType: 9, childNodes: [a, b] }, { getLayoutOf: layoutOf });
  const w = packed.words;
  const styleOffset = w[9];
  const boxOffset = w[11];

  const styleRows = [];
  for (let i = 0; i < w[8]; i += 1) {
    styleRows.push(Array.from(w.subarray(styleOffset + i * HIT1_STYLE_STRIDE_U32, styleOffset + (i + 1) * HIT1_STYLE_STRIDE_U32)));
  }
  assert.equal(styleRows.length, w[8]);
  assert.ok(styleRows.some((row) => row[0] === 1 && row[101] === f32Bits(5)), 'rev1 style row copied intact');
  assert.ok(styleRows.some((row) => row[0] === 0 && row[101] === f32Bits(5)), 'rev0 style row copied intact');

  const boxes = new Float32Array(w.buffer, w.byteOffset + boxOffset * 4, w[10] * HIT1_BOX_STRIDE_U32);
  const rects = [];
  for (let i = 0; i < w[10]; i += 1) {
    rects.push([boxes[i * HIT1_BOX_STRIDE_U32 + 4], boxes[i * HIT1_BOX_STRIDE_U32 + 5], boxes[i * HIT1_BOX_STRIDE_U32 + 6], boxes[i * HIT1_BOX_STRIDE_U32 + 7]]);
  }
  assert.ok(rects.some(([x, y, width, height]) => x === 10 && y === 20 && width === 30 && height === 40));
  assert.ok(rects.some(([x, y, width, height]) => x === 50 && y === 60 && width === 70 && height === 80));
});

test('packHit1 fingerprint for the doc-child-element fixture is stable', () => {
  const child = makeElement({ x: 0, y: 0, width: 10, height: 10 });
  const first = makeElement({ x: 10, y: 0, width: 10, height: 10 });
  first.childNodes.push(child);
  const second = makeElement({ x: 20, y: 0, width: 10, height: 10 });
  const packed = packHit1({ nodeType: 9, childNodes: [first, second] }, { getLayoutOf: layoutOf });
  assert.equal(packed.fingerprint, '497:12f8f17b:b431275c');
  assert.deepEqual(Array.from(packed.words.subarray(0, 16)), [
    0x31544948, 1, 0, 497, 3, 16, 1, 64, 3, 65, 3, 449, 0, 0, 0, 0,
  ]);
});

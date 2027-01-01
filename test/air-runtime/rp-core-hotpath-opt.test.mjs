// M552 RPALLOC: hot-path allocation regression pins for render-plan-core
// staging (`preparePlanInput`).
//
// Guards the byte-identical output contract of the per-glyph staging rewrite:
//   1. `stageTextRuns` writes directly into growable per-build Uint32Array
//      staging buffers (no per-glyph / per-run typed-array allocation) and
//      `selectionFlagsForRunAdapter` uses plain loops (no per-glyph .map /
//      `{ flag, range }` object churn).
//   2. Staged words for a representative scene (600 boxes + 300 text runs x 8
//      glyphs, colors, clip refs, per-glyph text stroke) match the frozen
//      FNV-1a hashes captured from the pre-optimization implementation, so
//      the optimization is byte-for-byte identical on the packed stream.
//   3. Staged shape and key run/glyph fields are correct.
//   4. Repeated runs are deterministic (byte-identical) and each call owns
//      independent buffers (a later call never mutates an earlier result).

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RUN_STRIDE_U32,
  GLYPH_STRIDE_U32,
  NODE_STRIDE_U32,
  STYLE_STRIDE_U32,
  preparePlanInput,
} from '../../src/air-runtime/render-plan-core.mjs';

function f32Bits(value) {
  const buf = new ArrayBuffer(4);
  new Float32Array(buf)[0] = value;
  return new Uint32Array(buf)[0];
}

function baseStyleRow() {
  const row = new Uint32Array(128);
  row[1] = 2;
  row[2] = 1;
  row[3] = 1;
  row[4] = 1;
  row[5] = 1;
  row[6] = 1;
  for (const u of [7, 9, 11, 13, 15, 17, 43, 45, 47, 49]) row[u] = 7;
  for (const u of [19, 21, 23, 25, 27, 29, 31, 33, 35, 37, 39, 41, 51, 53]) row[u] = 1;
  row[57] = 1;
  row[58] = 1;
  row[59] = 1;
  row[61] = 1;
  row[62] = f32Bits(1);
  row[67] = 2;
  row[68] = 1;
  row[75] = 1;
  row[76] = f32Bits(16);
  row[77] = 2;
  row[78] = f32Bits(19.2);
  row[79] = 1;
  row[80] = 1;
  row[81] = 2;
  row[83] = 1;
  row[84] = f32Bits(1);
  row[96] = f32Bits(1);
  row[100] = f32Bits(1);
  row[106] = 1137180672;
  return row;
}

function emptySideTables() {
  return {
    gradients: [],
    shadows: [],
    transforms: [],
    clipShapes: [],
    filters: [],
    backdropFilters: [],
    backgroundLayers: [],
    gridTracks: [],
    animations: [],
    textExtras: [],
    tableStyles: [],
    images: [],
  };
}

let nextId = 1;
function el(tag, parent) {
  return {
    nodeType: 1,
    nodeId: nextId++,
    tagName: tag.toUpperCase(),
    parentNode: parent || null,
    childNodes: [],
    textContent: '',
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

function buildScene() {
  nextId = 1;
  const root = el('div', null);
  const rows = new Map();
  const boxes = new Map();
  rows.set(root, baseStyleRow());
  boxes.set(root, { x: 0, y: 0, width: 1200, height: 800 });
  const textNodes = [];
  for (let i = 0; i < 600; i += 1) {
    const box = el('div', root);
    root.childNodes.push(box);
    const row = baseStyleRow();
    row[96] = f32Bits(i % 5 === 0 ? 0.5 : 1);
    rows.set(box, row);
    boxes.set(box, { x: (i % 30) * 40, y: Math.floor(i / 30) * 40, width: 36, height: 32 });
  }
  for (let i = 0; i < 300; i += 1) {
    const parent = root.childNodes[i % 600];
    const text = {
      nodeType: 3,
      nodeId: nextId++,
      tagName: '#TEXT',
      parentNode: parent,
      childNodes: [],
      textContent: 'ABCDEFGH',
      className: '',
      attributes: {},
      style: {},
      flags: 0,
    };
    parent.childNodes.push(text);
    textNodes.push(text);
    boxes.set(text, { x: (i % 30) * 40, y: Math.floor(i / 30) * 40, width: 36, height: 16 });
  }
  const sideTables = emptySideTables();
  const textRunsProvider = (node) => {
    if (!node || node.nodeType !== 3) return null;
    const b = boxes.get(node);
    const glyphs = [];
    for (let g = 0; g < 8; g += 1) {
      glyphs.push({
        rect: { x: b.x + g * 4, y: b.y, w: 4, h: 12 },
        uvs: [g / 8, 0, (g + 1) / 8, 1],
        color: [1, 1, 1, 1],
        textureRef: 2,
        ...(g === 3 ? { textStroke: { width: 1, color: [0.2, 0.3, 0.4, 1] } } : {}),
      });
    }
    return {
      runs: [{
        text: 'ABCDEFGH',
        rect: [b.x, b.y, 32, 12],
        color: [1, 1, 1, 1],
        textureRef: 2,
        glyphs,
      }],
    };
  };
  const input = {
    root,
    viewport: { width: 1200, height: 800, dpr: 1 },
    styleOf: () => null,
    layoutOf: (n) => boxes.get(n) || null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: sideTables,
    textRunsProvider,
  };
  return { input, root, textNodes };
}

function fnv1a(u32) {
  let h = 0x811c9dc5 >>> 0;
  const bytes = new Uint8Array(u32.buffer, u32.byteOffset, u32.byteLength);
  for (let i = 0; i < bytes.length; i += 1) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function wordsHash(u32) {
  return `${u32.length}:${fnv1a(u32)}`;
}

// Frozen FNV-1a hashes captured from the pre-optimization implementation for
// this exact fixture (byte-identical output contract for the hot-path rewrite).
const EXPECTED = Object.freeze({
  runs: 300,
  glyphs: 2400,
  nodes: 901,
  styleRows: 601,
  runWords: '4800:f64e5f4d',
  glyphWords: '48000:8a73d599',
  nodeWords: '10812:65ca6da3',
  styleWords: '76928:f66fe0e0',
  childrenWords: '900:448f63dc',
});

test('M552 RPALLOC: staged words are byte-identical to the frozen reference hashes', () => {
  const scene = buildScene();
  const prepared = preparePlanInput(scene.input, { coreAbiVersion: 5 });

  assert.equal(prepared.stats.runs, EXPECTED.runs, 'run count');
  assert.equal(prepared.stats.glyphs, EXPECTED.glyphs, 'glyph count');
  assert.equal(prepared.stats.nodes, EXPECTED.nodes, 'node count');
  assert.equal(prepared.stats.styleRows, EXPECTED.styleRows, 'style row count');

  assert.equal(wordsHash(prepared.runWords), EXPECTED.runWords, 'runWords byte hash');
  assert.equal(wordsHash(prepared.glyphWords), EXPECTED.glyphWords, 'glyphWords byte hash');
  assert.equal(wordsHash(prepared.nodeWords), EXPECTED.nodeWords, 'nodeWords byte hash');
  assert.equal(wordsHash(prepared.styleWords), EXPECTED.styleWords, 'styleWords byte hash');
  assert.equal(wordsHash(prepared.childrenWords), EXPECTED.childrenWords, 'childrenWords byte hash');
});

test('M552 RPALLOC: staged run/glyph shape and key fields are correct', () => {
  const scene = buildScene();
  const prepared = preparePlanInput(scene.input, { coreAbiVersion: 5 });

  assert.equal(prepared.runWords.length, 300 * RUN_STRIDE_U32, 'run words length');
  assert.equal(prepared.glyphWords.length, 2400 * GLYPH_STRIDE_U32, 'glyph words length');
  assert.equal(prepared.nodeWords.length, 901 * NODE_STRIDE_U32, 'node words length');
  assert.equal(prepared.styleWords.length, 601 * STYLE_STRIDE_U32, 'style words length');
  assert.equal(prepared.runsInfo.length, 300, 'runsInfo mirrors staged runs');

  // First run: rect (0,0,32,12), 8 glyphs starting at glyph row 0, color flag
  // + run texture flag + always-set bit 2 (4) => flags 7. Each text node
  // stages a single run, so the next-row link is the 0xffffffff sentinel.
  const r0 = 0;
  assert.equal(prepared.runWords[r0 + 4], 0, 'first run glyphStart');
  assert.equal(prepared.runWords[r0 + 5], 8, 'first run glyphCount');
  assert.equal(prepared.runWords[r0 + 6], 7, 'first run flags');
  assert.equal(prepared.runWords[r0 + 12], 0xffffffff, 'first run next-row link');
  assert.equal(prepared.runWords[r0 + 13], 0, 'first run decorationRef');

  // Last run links to 0xffffffff.
  const lastRun = 299 * RUN_STRIDE_U32;
  assert.equal(prepared.runWords[lastRun + 12], 0xffffffff, 'last run sentinel');

  // First glyph: rect bits, uv bits, color bits, flags (color+tex => 3),
  // textureRef f32(2), no stroke.
  const g0 = 0;
  assert.equal(prepared.glyphWords[g0 + 0], f32Bits(0), 'glyph0 rect.x bits');
  assert.equal(prepared.glyphWords[g0 + 2], f32Bits(4), 'glyph0 rect.w bits');
  assert.equal(prepared.glyphWords[g0 + 4], f32Bits(0), 'glyph0 uvs[0]');
  assert.equal(prepared.glyphWords[g0 + 6], f32Bits(0.125), 'glyph0 uvs[2]');
  assert.equal(prepared.glyphWords[g0 + 8], f32Bits(1), 'glyph0 color r');
  assert.equal(prepared.glyphWords[g0 + 12], 3, 'glyph0 flags (color + texture)');
  assert.equal(prepared.glyphWords[g0 + 13], f32Bits(2), 'glyph0 textureRef');
  assert.equal(prepared.glyphWords[g0 + 14], 0, 'glyph0 stroke width (none)');
  assert.equal(prepared.glyphWords[g0 + 19], 0, 'glyph0 reserved word');

  // Glyph index 3 carries a text stroke: width f32(1) + 4 color words.
  const g3 = 3 * GLYPH_STRIDE_U32;
  assert.equal(prepared.glyphWords[g3 + 14], f32Bits(1), 'glyph3 stroke width');
  assert.equal(prepared.glyphWords[g3 + 15], f32Bits(0.2), 'glyph3 stroke r');
  assert.equal(prepared.glyphWords[g3 + 18], f32Bits(1), 'glyph3 stroke a');

  // runsInfo mirrors the run metadata.
  assert.equal(prepared.runsInfo[0].glyphCount, 8, 'runsInfo glyphCount');
  assert.equal(prepared.runsInfo[0].text, 'ABCDEFGH', 'runsInfo text');
  assert.deepEqual(prepared.runsInfo[0].rect, { x: 0, y: 0, w: 32, h: 12 }, 'runsInfo rect');
});

test('M552 RPALLOC: repeated staging is deterministic and buffers are independent', () => {
  const scene = buildScene();
  const first = preparePlanInput(scene.input, { coreAbiVersion: 5 });
  const firstRunWords = first.runWords.slice();
  const firstGlyphWords = first.glyphWords.slice();

  const second = preparePlanInput(scene.input, { coreAbiVersion: 5 });

  assert.notEqual(first.runWords, second.runWords, 'runWords are fresh buffers per call');
  assert.notEqual(first.glyphWords, second.glyphWords, 'glyphWords are fresh buffers per call');
  assert.deepEqual(Array.from(first.runWords), Array.from(firstRunWords), 'earlier runWords not mutated');
  assert.deepEqual(Array.from(first.glyphWords), Array.from(firstGlyphWords), 'earlier glyphWords not mutated');

  assert.equal(wordsHash(second.runWords), EXPECTED.runWords, 'second runWords byte hash');
  assert.equal(wordsHash(second.glyphWords), EXPECTED.glyphWords, 'second glyphWords byte hash');
  assert.deepEqual(Array.from(first.runWords), Array.from(second.runWords), 'runWords deterministic');
  assert.deepEqual(Array.from(first.glyphWords), Array.from(second.glyphWords), 'glyphWords deterministic');
});

test('M552 RPALLOC: empty text staging produces zero-length run/glyph words', () => {
  nextId = 1;
  const root = el('div', null);
  const rows = new Map([[root, baseStyleRow()]]);
  const boxes = new Map([[root, { x: 0, y: 0, width: 100, height: 100 }]]);
  const input = {
    root,
    viewport: { width: 100, height: 100, dpr: 1 },
    styleOf: () => null,
    layoutOf: (n) => boxes.get(n) || null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: emptySideTables(),
  };
  const prepared = preparePlanInput(input, { coreAbiVersion: 5 });
  assert.equal(prepared.runWords.length, 0, 'no runs => empty runWords');
  assert.equal(prepared.glyphWords.length, 0, 'no glyphs => empty glyphWords');
  assert.equal(prepared.stats.runs, 0, 'stats.runs');
  assert.equal(prepared.stats.glyphs, 0, 'stats.glyphs');
  assert.equal(prepared.runsInfo.length, 0, 'runsInfo empty');
});

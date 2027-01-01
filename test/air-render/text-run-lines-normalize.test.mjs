// M538: normalizeTextRuns flattens per-run lines (inside runs[] or a bare runs
// array) so downstream stageTextRuns emits GLYPH rows for every line, and
// textRunsFromLayoutLines keeps visible glyphs on lines with a 0/missing height.

import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeTextRuns } from '../../src/air-runtime/render-plan-style.mjs';

const UVS = [0, 0, 1, 1];
const NL = String.fromCharCode(10);

function flatGlyph(x, w, char) {
  return { rect: [x, 0, w, 12], uvs: UVS, textureRef: 0, char };
}

test('per-run lines inside runs[] and a bare runs array flatten into run glyphs', () => {
  const fallbackRect = { x: 5, y: 7, w: 100, h: 60 };
  const raw = {
    runs: [
      {
        text: 'A',
        rect: { x: 10, y: 20, w: 40, h: 16 },
        color: [1, 0, 0, 1],
        glyphs: [flatGlyph(10, 8, 'A')],
      },
      {
        text: 'BC',
        rect: { x: 10, y: 30, w: 40, h: 14 },
        color: [0, 1, 0, 1],
        lines: [
          {
            y: 30,
            height: 14,
            glyphs: [
              { x: 0, advancePx: 7, char: 'B', uvs: UVS, pageIndex: 0 },
              { x: 7, advancePx: 8, char: 'C', uvs: UVS, pageIndex: 0 },
            ],
          },
        ],
      },
    ],
  };
  const runs = normalizeTextRuns({ textContent: 'ABC' }, raw, fallbackRect);
  assert.equal(runs.length, 2);
  assert.equal(runs[0].glyphs.length, 1);
  assert.equal(runs[1].glyphs.length, 2);
  assert.equal(runs[0].glyphs.length + runs[1].glyphs.length, 3);
  assert.equal(runs[1].text, 'BC');
  assert.deepEqual(runs[1].rect, { x: 10, y: 30, w: 40, h: 14 });
  assert.deepEqual(runs[1].color, [0, 1, 0, 1]);
  assert.equal(runs[1].glyphCount, 2);
  assert.deepEqual(runs[1].glyphs[0].rect, { x: 5, y: 37, w: 7, h: 14 });
  assert.deepEqual(runs[1].glyphs[1].rect, { x: 12, y: 37, w: 8, h: 14 });
  assert.equal(runs[1].glyphs[0].codePoint, 66);
  assert.equal(runs[1].glyphs[1].codePoint, 67);

  const arrayRuns = normalizeTextRuns({ textContent: 'BC' }, [
    {
      text: 'BC',
      rect: { x: 0, y: 0, w: 20, h: 14 },
      lines: [{ y: 0, height: 14, glyphs: [{ x: 0, advancePx: 7, char: 'B', uvs: UVS, pageIndex: 0 }] }],
    },
  ], { x: 0, y: 0, w: 20, h: 14 });
  assert.equal(arrayRuns.length, 1);
  assert.equal(arrayRuns[0].glyphs.length, 1);
  assert.deepEqual(arrayRuns[0].glyphs[0].rect, { x: 0, y: 0, w: 7, h: 14 });
});

test('lines with zero or missing height keep positive-size visible glyphs', () => {
  const rawZero = {
    text: 'AB',
    rect: { x: 0, y: 0, w: 40, h: 14 },
    lines: [
      {
        y: 5,
        height: 0,
        glyphs: [
          { x: 0, advancePx: 6, h: 12, char: 'A', uvs: UVS, pageIndex: 0 },
          { x: 6, advancePx: 6, w: 6, h: 12, char: 'B', uvs: UVS, pageIndex: 0 },
        ],
      },
    ],
  };
  const runsZero = normalizeTextRuns({ textContent: 'AB' }, rawZero, null);
  assert.equal(runsZero.length, 1);
  assert.equal(runsZero[0].glyphs.length, 2);
  assert.deepEqual(runsZero[0].glyphs[0].rect, { x: 0, y: 5, w: 6, h: 12 });
  assert.deepEqual(runsZero[0].glyphs[1].rect, { x: 6, y: 5, w: 6, h: 12 });

  const rawMissing = {
    text: 'A',
    rect: { x: 0, y: 0, w: 10, h: 0 },
    lines: [
      { y: 3, glyphs: [{ x: 0, advancePx: 5, height: 10, char: 'A', uvs: UVS, pageIndex: 0 }] },
    ],
  };
  const runsMissing = normalizeTextRuns({ textContent: 'A' }, rawMissing, null);
  assert.equal(runsMissing.length, 1);
  assert.equal(runsMissing[0].glyphs.length, 1);
  assert.deepEqual(runsMissing[0].glyphs[0].rect, { x: 0, y: 3, w: 5, h: 10 });

  const rawSibling = {
    text: 'AB',
    rect: { x: 0, y: 0, w: 40, h: 0 },
    lines: [
      { y: 0, height: 0, glyphs: [{ x: 0, advancePx: 6, char: 'A', uvs: UVS, pageIndex: 0 }] },
      { y: 14, height: 11, glyphs: [{ x: 0, advancePx: 6, char: 'B', uvs: UVS, pageIndex: 0 }] },
    ],
  };
  const runsSibling = normalizeTextRuns({ textContent: 'AB' }, rawSibling, null);
  assert.equal(runsSibling.length, 1);
  assert.equal(runsSibling[0].glyphs.length, 2);
  assert.deepEqual(runsSibling[0].glyphs[0].rect, { x: 0, y: 0, w: 6, h: 11 });
  assert.deepEqual(runsSibling[0].glyphs[1].rect, { x: 0, y: 14, w: 6, h: 11 });
});

test('hidden, collapsed, newline and unpaintable whitespace glyphs stay skipped', () => {
  const raw = {
    text: 'A' + NL + ' B',
    rect: { x: 0, y: 0, w: 30, h: 12 },
    lines: [
      {
        y: 0,
        height: 12,
        glyphs: [
          { x: 0, advancePx: 6, char: 'A', uvs: UVS, pageIndex: 0 },
          { x: 6, advancePx: 6, char: NL, uvs: UVS, pageIndex: 0 },
          { x: 12, advancePx: 6, char: 'B', uvs: UVS, pageIndex: 0, hidden: true },
          { x: 18, advancePx: 6, char: 'C', uvs: UVS, pageIndex: 0, collapsed: true },
          { x: 24, advancePx: 4, char: ' ' },
        ],
      },
    ],
  };
  const runs = normalizeTextRuns({ textContent: 'A' + NL + ' B' }, raw, null);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].glyphs.length, 1);
  assert.equal(runs[0].glyphs[0].codePoint, 65);
});

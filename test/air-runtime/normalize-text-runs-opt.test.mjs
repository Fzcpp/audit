import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';

import * as optimized from '../../src/air-runtime/render-plan-style.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const STYLE_DIR_URL = pathToFileURL(path.join(REPO_ROOT, 'src', 'air-runtime') + path.sep).href;
const SRC_URL = pathToFileURL(path.join(REPO_ROOT, 'src') + path.sep).href;

const baselineSource = execFileSync(
  'git',
  ['show', '5b448430b4a9537866cf7b9593303ba36217d587:src/air-runtime/render-plan-style.mjs'],
  { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
).replace(/\r\n?/g, '\n');

const rewrittenBaseline = baselineSource
  .replaceAll("from '../", `from '${SRC_URL}`)
  .replaceAll("from './", `from '${STYLE_DIR_URL}`);

const baseline = await import(
  `data:text/javascript;base64,${Buffer.from(rewrittenBaseline, 'utf8').toString('base64')}`
);

function assertExactShape(actual, expected, label = 'root') {
  assert.deepStrictEqual(actual, expected, `${label}: deepStrictEqual failed`);
  if (actual && typeof actual === 'object') {
    assert.deepStrictEqual(
      Object.keys(actual),
      Object.keys(expected),
      `${label}: Object.keys order mismatch`,
    );
    assert.equal(Object.getPrototypeOf(actual), Object.getPrototypeOf(expected), `${label}: prototype mismatch`);
    for (const key of Object.keys(actual)) {
      assertExactShape(actual[key], expected[key], `${label}.${key}`);
    }
  }
  if (Array.isArray(actual)) {
    assert.equal(actual.length, expected.length, `${label}: array length mismatch`);
    for (let i = 0; i < actual.length; i += 1) {
      assertExactShape(actual[i], expected[i], `${label}[${i}]`);
    }
  }
  assert.equal(JSON.stringify(actual), JSON.stringify(expected), `${label}: serialized JSON mismatch`);
}

function compareCase(label, node, raw, fallbackRect) {
  let expected;
  let expectedError = null;
  try {
    expected = baseline.normalizeTextRuns(node, raw, fallbackRect);
  } catch (error) {
    expectedError = error;
  }
  let actual;
  let actualError = null;
  try {
    actual = optimized.normalizeTextRuns(node, raw, fallbackRect);
  } catch (error) {
    actualError = error;
  }
  assert.equal(Boolean(actualError), Boolean(expectedError), `${label}: throw parity`);
  if (expectedError) {
    assert.equal(actualError.code, expectedError.code, `${label}: error code parity`);
    assert.equal(actualError.message, expectedError.message, `${label}: error message parity`);
    return;
  }
  assertExactShape(actual, expected, label);
}

const BASE_GLYPH = {
  x: 4,
  y: 8,
  width: 12,
  height: 16,
  u0: 0.1,
  v0: 0.2,
  u1: 0.3,
  v1: 0.4,
  pageIndex: 2,
  color: [0.2, 0.4, 0.6, 1],
};

const FALLBACK_RECTS = [
  undefined,
  { x: 0, y: 0, w: 120, h: 24 },
  { x: 10, y: -5, w: 0, h: 20 },
  { x: 3, y: 4, w: -10, h: 8 },
];

const CASES = [
  ['null raw', { textContent: 'hi' }, null, undefined],
  ['undefined raw', {}, undefined, { x: 1, y: 2, w: 30, h: 10 }],
  ['number raw', {}, 42, { x: 0, y: 0, w: 10, h: 10 }],
  ['string raw with node textContent', { textContent: 'fallback' }, 'hello', { x: 0, y: 0, w: 50, h: 12 }],
  ['string raw without node textContent', {}, 'abc', { x: 0, y: 0, w: 50, h: 12 }],
  ['empty array', {}, [], { x: 0, y: 0, w: 50, h: 12 }],
  ['array of glyph entries', {}, [BASE_GLYPH, { ...BASE_GLYPH, x: 20, char: 'A' }], undefined],
  ['array with one non-glyph entry becomes runs', {}, [BASE_GLYPH, 'plain run text'], { x: 0, y: 0, w: 80, h: 20 }],
  ['array of strings', { textContent: 'node text' }, ['first', 'second', 42, null], { x: 1, y: 2, w: 90, h: 20 }],
  ['sparse array', {}, [, BASE_GLYPH, , { ...BASE_GLYPH, x: 30 }], undefined],
  ['object runs array', {}, { runs: [{ text: 'a', rect: [0, 0, 10, 12] }, 'b', null, 7, { glyphs: [BASE_GLYPH] }] }, undefined],
  ['object glyphs array', {}, { glyphs: [BASE_GLYPH], text: 'glyphs run', color: { r: 1, g: 0.5, b: 0, a: 0.8 } }, undefined],
  ['object single run', {}, { text: 'single', rect: { x: 1, y: 2, width: 30, height: 14 } }, undefined],
  ['object no fields with fallback rect', { textContent: 'node content' }, {}, { x: 5, y: 6, w: 70, h: 15 }],
  ['object no fields without fallback rect', {}, {}, undefined],

  ['glyph rect array numeric', {}, [{ ...BASE_GLYPH, rect: [1, 2, 10, 20] }], undefined],
  ['glyph rect array string numbers', {}, [{ ...BASE_GLYPH, rect: ['1.5', '2.5', '10', '20'] }], undefined],
  ['glyph rect array null coerces to zero', {}, [{ ...BASE_GLYPH, rect: [null, 2, 10, 20] }], undefined],
  ['glyph rect array nonfinite falls back to x/y/w/h', {}, [{ ...BASE_GLYPH, rect: [1, NaN, 10, 20] }], undefined],
  ['glyph rect array Infinity falls back to left/top/w/h', {}, [{ ...BASE_GLYPH, left: 3, top: 4, w: 15, h: 18, rect: [1, Infinity, 10, 20] }], undefined],
  ['glyph rect short array falls back', {}, [{ ...BASE_GLYPH, rect: [100, 100] }], undefined],
  ['glyph rect typed array', {}, [{ ...BASE_GLYPH, rect: new Float32Array([2, 3, 14, 22]) }], undefined],
  ['glyph rect object width/height', {}, [{ ...BASE_GLYPH, rect: { x: 7, y: 9, width: 11, height: 13 } }], undefined],
  ['glyph rect object left/top/w/h', {}, [{ ...BASE_GLYPH, rect: { left: 7, top: 9, w: 11, h: 13 } }], undefined],
  ['glyph rect object numeric strings rejected then fallback raw.x', {}, [{ ...BASE_GLYPH, rect: { x: '7', y: '9', width: '11', height: '13' } }], undefined],
  ['glyph rect object numeric strings rejected no fallback', {}, [{ ...BASE_GLYPH, rect: { x: '7', y: '9', width: '11', height: '13' } }], undefined],
  ['glyph rect w zero discards glyph without fallback', {}, [{ ...BASE_GLYPH, rect: [1, 2, 0, 20] }], undefined],
  ['glyph rect negative h discards glyph without fallback', {}, [{ ...BASE_GLYPH, rect: [1, 2, 10, -1] }], undefined],
  ['glyph fallback rect string numbers coerced', {}, [{ x: '1', y: '2', width: '10', height: '20', u0: 0, v0: 0, u1: 1, v1: 1 }], undefined],
  ['glyph fallback rect null coerces to zero', {}, [{ x: null, y: 2, w: 10, h: 20, u0: 0, v0: 0, u1: 1, v1: 1 }], undefined],
  ['glyph fallback rect missing x/y yields NaN rejected', {}, [{ w: 10, h: 20, u0: 0, v0: 0, u1: 1, v1: 1 }], undefined],
  ['glyph fallback rect boolean coerced by Number', {}, [{ x: true, y: false, width: '12', height: true, u0: 0, v0: 0, u1: 1, v1: 1 }], undefined],

  ['u0 string numbers coerced', {}, [{ ...BASE_GLYPH, u0: '0.11', v0: '0.22', u1: '0.33', v1: '0.44' }], undefined],
  ['u0 null coerces to 0', {}, [{ ...BASE_GLYPH, u0: null, v0: '0.2', u1: '0.3', v1: '0.4' }], undefined],
  ['u0 NaN yields null uvs', {}, [{ ...BASE_GLYPH, u0: NaN }], undefined],
  ['u0 undefined yields null uvs', {}, [{ x: 1, y: 2, w: 10, h: 10, v0: 0.2, u1: 0.3, v1: 0.4, page: 0 }], undefined],
  ['missing v0 yields null uvs', {}, [{ x: 1, y: 2, w: 10, h: 10, u0: 0.1, u1: 0.3, v1: 0.4, page: 0 }], undefined],
  ['uvs array takes precedence over u0', {}, [{ ...BASE_GLYPH, uvs: ['0.9', '0.8', '0.7', '0.6'] }], undefined],
  ['uvs invalid falls back to u0 fields', {}, [{ ...BASE_GLYPH, uvs: [0.1, 'bad', 0.3, 0.4] }], undefined],
  ['glyphUvs typed array accepted', {}, [{ ...BASE_GLYPH, glyphUvs: new Float32Array([0.1, 0.2, 0.3, 0.4]) }], undefined],
  ['uvRect object u0..v1 accepted', {}, [{ ...BASE_GLYPH, uvRect: { u0: '0.5', v0: 0.6, u1: 0.7, v1: 0.8 } }], undefined],
  ['uv non-array object without fields returns null then u0', {}, [{ ...BASE_GLYPH, uv: { foo: 1 } }], undefined],

  ['color array clamped', {}, [{ ...BASE_GLYPH, color: [2, -1, 0.5, 3] }], undefined],
  ['color 3-element array alpha defaults 1', {}, [{ ...BASE_GLYPH, color: [0.1, 0.2, 0.3] }], undefined],
  ['color object uppercase keys', {}, [{ ...BASE_GLYPH, color: { R: 0.1, G: 0.2, B: 0.3, A: 0.4 } }], undefined],
  ['color object string channels rejected', {}, [{ ...BASE_GLYPH, color: { r: '0.1', g: 0.2, b: 0.3 } }], undefined],
  ['textFillColor and textStroke valid', {}, [{ ...BASE_GLYPH, textFillColor: [0.9, 0.1, 0.2, 1], textStroke: { width: '2', color: [0, 0, 0, 1] } }], undefined],
  ['textStroke invalid color returns null', {}, [{ ...BASE_GLYPH, textStroke: { width: 2, color: { r: '1', g: 0, b: 0 } } }], undefined],
  ['textStroke zero alpha returns null', {}, [{ ...BASE_GLYPH, textStroke: { width: 2, color: [0, 0, 0, 0] } }], undefined],
  ['textDecoration string and longhands', {}, [{ ...BASE_GLYPH, textDecoration: 'underline' }, { ...BASE_GLYPH, 'text-decoration': 'line-through' }, { ...BASE_GLYPH, textDecorationLine: 'underline', textDecorationColor: '#f00' }], undefined],
  ['codePoint cp char charCode variants', {}, [
    { ...BASE_GLYPH, codePoint: '65', char: 'A', charCode: 65 },
    { ...BASE_GLYPH, cp: 0x2026 },
    { ...BASE_GLYPH, codePoint: NaN, cp: 'bad' },
    { ...BASE_GLYPH, codePoint: '', char: '' },
  ], undefined],
  ['selection flags on glyphs', {}, [
    { ...BASE_GLYPH, selected: true },
    { ...BASE_GLYPH, isSelected: 'false' },
    { ...BASE_GLYPH, selection: [1, 3] },
    { ...BASE_GLYPH, state: 'selected' },
  ], undefined],

  ['run selectionRange array', {}, { text: 'abcdef', rect: [0, 0, 60, 14], selectionRange: [4, 1] }, undefined],
  ['run selectedRange object startOffset/endOffset', {}, { text: 'abcdef', rect: [0, 0, 60, 14], selectedRange: { startOffset: '2', endOffset: '5' } }, undefined],
  ['run selection range object from/to', {}, { text: 'abcdef', rect: [0, 0, 60, 14], selection: { from: 5, to: 2 } }, undefined],
  ['run selectionRange negative rejected', {}, { text: 'abcdef', rect: [0, 0, 60, 14], selectionRange: [-1, 3] }, undefined],
  ['run selectionRange empty rejected', {}, { text: 'abcdef', rect: [0, 0, 60, 14], selectionRange: [3, 3] }, undefined],
  ['run selection boolean flag', {}, { text: 'abcdef', rect: [0, 0, 60, 14], selection: true }, undefined],
  ['run selectionRanges provider list re-normalized', {}, { text: 'abcdef', rect: [0, 0, 60, 14], selectionRanges: [[0, 2], [5, 3], [-1, 2], 'bad', { start: 1, end: 4 }] }, undefined],
  ['run selectionRanges empty array wins over line ranges', {}, {
    text: 'abcdef',
    rect: [0, 0, 60, 14],
    selectionRanges: [],
    lines: [{ y: 0, height: 14, selectionRange: [0, 2], glyphs: [{ x: 0, advancePx: 10, codePoint: 97, u0: 0, v0: 0, u1: 1, v1: 1, textureRef: 0 }] }],
  }, undefined],
  ['run glyphCount integer and non-integer fallback', {}, [
    { text: 'ab😀cd', rect: [0, 0, 50, 14], glyphCount: 2 },
    { text: 'ab😀cd', rect: [0, 0, 50, 14], glyphCount: -1 },
    { text: 'ab😀cd', rect: [0, 0, 50, 14], glyphCount: 1.5 },
    { text: '', rect: [0, 0, 50, 14], glyphs: [] },
    { text: '', rect: [0, 0, 0, 14], glyphs: [] },
  ], undefined],
  ['run rect w/h <= 0 discarded even with glyphs', {}, [
    { text: 'a', rect: [0, 0, 0, 14], glyphs: [BASE_GLYPH] },
    { text: 'b', rect: [0, 0, 10, 14], glyphs: [BASE_GLYPH], textureRef: '3' },
  ], { x: 0, y: 0, w: 50, h: 14 }],

  ['run.lines flattened via textRunsFromLayoutLines', {}, {
    text: 'ab',
    rect: [0, 0, 40, 30],
    textFillColor: [1, 0, 0, 1],
    lines: [
      {
        y: 0,
        height: 14,
        textureRef: 1,
        selectionRange: [0, 2],
        glyphs: [
          { x: 0, advancePx: 10, codePoint: 97, u0: 0, v0: 0, u1: 0.1, v1: 0.1 },
          { x: 10, advancePx: 10, codePoint: 98, u0: 0.1, v0: 0, u1: 0.2, v1: 0.1, hidden: true },
          { x: 20, advancePx: 10, codePoint: 10 },
        ],
      },
      {
        lineTop: 15,
        height: 14,
        selectedRange: { start: 0, end: 1 },
        glyphs: [
          { penX: 'not-number', advance: '12', h: 14, char: 'c', uvs: [0, 0, 0.2, 0.2], page: 0 },
          { x: 10, advancePx: 10, w: 8, char: ' ', uvs: null },
        ],
      },
    ],
  }, { x: 5, y: 7, w: 100, h: 40 }],

  ['top-level raw.lines with multi-line selectionRanges', { textContent: 'fallback text' }, {
    lines: [
      { y: '3', height: 12, selectionRange: [1, 0], glyphs: [{ x: 1, advancePx: 8, codePoint: 65, uvs: [0, 0, 1, 1], textureRef: 0 }] },
      { y: 20, height: 12, selection: [0, 1], glyphs: [{ x: 0, advancePx: 8, char: 'B', u0: '0', v0: '0', u1: '1', v1: '1', pageIndex: 1, selected: 'true' }] },
    ],
    width: 80,
    height: 40,
    selectionRange: [0, 1],
    visualText: 'AB',
    textStroke: { widthPx: 1.5, strokeColor: { r: 0.2, g: 0.3, b: 0.4 } },
    textDecorationLine: 'underline',
  }, undefined],

  ['raw.lines line selection vs selectedRange vs selection precedence', {}, {
    text: 'xyz',
    lines: [
      { y: 0, height: 10, selectionRange: null, selectedRange: [0, 1], selection: [1, 2], glyphs: [{ x: 0, advancePx: 10, codePoint: 120, u0: 0, v0: 0, u1: 1, v1: 1, page: 0 }] },
      { y: 10, height: 0, selectionRange: undefined, selectedRange: null, selection: 'bad', glyphs: [{ x: 0, advancePx: 10, h: 11, codePoint: 121, u0: 0, v0: 0, u1: 1, v1: 1, page: 0 }] },
    ],
  }, { x: 0, y: 0, w: 0, h: 0 }],

  ['raw.lines non-array entries and non-glyph entries skipped', {}, {
    text: 'skip',
    lines: [null, 5, 'line', { glyphs: 'not-array' }, { glyphs: [null, 'g', { x: 0, advancePx: 0, codePoint: 65, u0: 0, v0: 0, u1: 1, v1: 1, textureRef: 0 }, { x: 0, advancePx: 10, collapsed: true, codePoint: 65, u0: 0, v0: 0, u1: 1, v1: 1, textureRef: 0 }] }],
  }, undefined],

  ['raw.lines unpaintable visible glyph throws GlyphsUnavailable', {}, {
    lines: [{ y: 0, height: 12, glyphs: [{ x: 0, advancePx: 10, codePoint: 65 }] }],
  }, undefined],

  ['raw.lines only whitespace without uvs does not throw', {}, {
    text: '   ',
    lines: [{ y: 0, height: 12, glyphs: [{ x: 0, advancePx: 10, codePoint: 32 }, { x: 10, advancePx: 10, codePoint: 160 }] }],
  }, { x: 1, y: 2, w: 40, h: 14 }],
];

test('normalizeTextRuns matches audit-tower-base across 60+ edge combinations and fallback rects', () => {
  let count = 0;
  for (let i = 0; i < CASES.length; i += 1) {
    const [label, node, raw, fallbackRect] = CASES[i];
    compareCase(`case[${i}] ${label}`, node, raw, fallbackRect);
    count += 1;
    if (i < 8) {
      for (let f = 0; f < FALLBACK_RECTS.length; f += 1) {
        compareCase(`case[${i}] ${label} fallback[${f}]`, node, raw, FALLBACK_RECTS[f]);
        count += 1;
      }
    }
  }
  assert.ok(count >= 60, `expected at least 60 differential combinations, ran ${count}`);
});

test('normalizeTextRuns differential sweep over cartesian glyph rect/uv/color/stroke/selection cross-product', () => {
  const rects = [
    undefined,
    [1, 2, 10, 12],
    ['1', '2', '10', '12'],
    { x: 1, y: 2, w: 10, h: 12 },
    { x: '1', y: 2, w: 10, h: 12 },
    [1, 2, 0, 12],
    [1, NaN, 10, 12],
  ];
  const uvs = [
    { u0: 0.1, v0: 0.2, u1: 0.3, v1: 0.4 },
    { u0: '0.1', v0: null, u1: 0.3, v1: 0.4 },
    { u0: NaN, v0: 0.2, u1: 0.3, v1: 0.4 },
    { uvs: [0, 0, 1, 1] },
    { uvs: [0, 'x', 1, 1], u0: '0.2', v0: '0.3', u1: '0.4', v1: '0.5' },
  ];
  const colors = [undefined, [1, 0, 0, 1], { r: 0.5, g: 0.5, b: 0.5 }, { r: '0.5', g: 0, b: 0 }, [NaN, 0, 0]];
  const strokes = [undefined, { width: 1, color: [0, 0, 0, 1] }, { width: 0, color: [0, 0, 0, 1] }, { width: '2', color: 'bad' }];
  const selections = [undefined, true, false, [2, 0], { start: 0, end: 3 }, [-1, 2]];
  let idx = 0;
  for (const r of rects) {
    for (const u of uvs) {
      for (const color of colors) {
        for (const stroke of strokes) {
          for (const sel of selections) {
            const g = { x: 5, y: 6, width: 14, height: 16, pageIndex: 1, ...u, color, textStroke: stroke };
            if (r !== undefined) g.rect = r;
            const run = { glyphs: [g, { ...g, x: 25 }], selection: sel, text: 'xy', selectionRange: idx % 2 === 0 ? [0, 1] : undefined };
            compareCase(`sweep[${idx}]`, { textContent: 'xy' }, [run], { x: 0, y: 0, w: 100, h: 30 });
            idx += 1;
          }
        }
      }
    }
  }
  assert.ok(idx >= 4000, `expected large sweep, ran ${idx}`);
});

test('module export surface matches audit-tower-base exactly', () => {
  assert.deepStrictEqual(Object.keys(optimized).sort(), Object.keys(baseline).sort());
});

test('render-plan-style.mjs source hygiene: pure LF, zero node: imports, no eval/new Function', () => {
  const source = readFileSync(path.join(REPO_ROOT, 'src', 'air-runtime', 'render-plan-style.mjs'), 'utf8');
  assert.equal(source.includes('\r'), false, 'CR characters found');
  assert.equal(/from\s+['"]node:/.test(source), false, 'node: import found');
  assert.equal(source.includes('eval('), false, 'eval( found');
  assert.equal(source.includes('new Function'), false, 'new Function found');
});

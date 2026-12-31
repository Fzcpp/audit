/**
 * M466 S6-3: StyleRecord v2 (128-word rows) parity for src/air-svg/svg-query.mjs.
 *
 * A 128-word v2 row is never a v1 80-word record: `isStyleRecord` rejects it,
 * color/opacity/width reads use the v2 words (paint 93..96, opacity 83/84,
 * width unit/value 7/8) and produce results identical to the v1 slots for the
 * same style values. Also pins the ES2018-safe Map->object replacement for the
 * removed Object.fromEntries uses.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  createStyleRecord,
  writeStyleF32,
  writeStyleU32,
  STYLE_U32,
  UNIT,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import {
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_V2_KIND,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_V2_PAINT_WORD } from '../../src/air-style/style-record-v2-emit.mjs';
import * as query from '../../src/air-svg/svg-query.mjs';

const WASM_URL = new URL(
  '../../crates/audit-svg-kernel/dist-query/audit_svg_kernel.wasm',
  import.meta.url,
);
const wasmExports = new WebAssembly.Instance(
  new WebAssembly.Module(readFileSync(WASM_URL)),
  {},
).exports;

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function writeV2F32(words, index, value) {
  f32Scratch[0] = value;
  words[index] = u32Scratch[0];
}

function makeV1Record(options = {}) {
  const rec = createStyleRecord();
  const color = options.color || [0, 0, 0, 1];
  writeStyleF32(rec, STYLE_U32.COLOR_R, color[0]);
  writeStyleF32(rec, STYLE_U32.COLOR_G, color[1]);
  writeStyleF32(rec, STYLE_U32.COLOR_B, color[2]);
  writeStyleF32(rec, STYLE_U32.COLOR_A, color[3]);
  writeStyleF32(rec, STYLE_U32.OPACITY, options.opacity === undefined ? 1 : options.opacity);
  if (options.widthUnit !== undefined) writeStyleU32(rec, STYLE_U32.WIDTH_U, options.widthUnit);
  if (options.widthValue !== undefined) writeStyleF32(rec, STYLE_U32.WIDTH_U + 1, options.widthValue);
  return rec;
}

function makeV2Row(options = {}) {
  const words = new Uint32Array(STYLE_RECORD_V2_STRIDE_WORDS);
  const color = options.color || [0, 0, 0, 1];
  writeV2F32(words, STYLE_V2_PAINT_WORD.COLOR_R, color[0]);
  writeV2F32(words, STYLE_V2_PAINT_WORD.COLOR_G, color[1]);
  writeV2F32(words, STYLE_V2_PAINT_WORD.COLOR_B, color[2]);
  writeV2F32(words, STYLE_V2_PAINT_WORD.COLOR_A, color[3]);
  const opacityKind = options.opacityKind === undefined
    ? STYLE_V2_KIND.scalar.value
    : options.opacityKind;
  words[STYLE_V2_WORD.OPACITY_KIND] = opacityKind;
  if (opacityKind === STYLE_V2_KIND.scalar.value) {
    writeV2F32(words, STYLE_V2_WORD.OPACITY_VALUE, options.opacity === undefined ? 1 : options.opacity);
  }
  if (options.widthUnit !== undefined) words[STYLE_V2_WORD.WIDTH_UNIT] = options.widthUnit;
  if (options.widthValue !== undefined) writeV2F32(words, STYLE_V2_WORD.WIDTH_VALUE, options.widthValue);
  return words;
}

function duckSvg(extra = {}) {
  return {
    nodeType: 1,
    _attrs: new Map(),
    childNodes: [],
    style: {},
    ...extra,
  };
}

test('M466 isStyleRecord rejects 128-word v2 rows and still accepts 80-word v1 records', () => {
  const v1 = makeV1Record();
  assert.equal(query.isStyleRecord(v1), true);
  assert.equal(query.isStyleRecordV2(v1), false);

  const v2 = makeV2Row();
  assert.equal(query.isStyleRecord(v2), false);
  assert.equal(query.isStyleRecordV2(v2), true);

  const v2Wrapper = {
    buffer: v2.buffer,
    f32: new Float32Array(v2.buffer),
    u32: v2,
    i32: new Int32Array(v2.buffer),
  };
  assert.equal(query.isStyleRecord(v2Wrapper), false);
  assert.equal(query.isStyleRecordV2(v2Wrapper), true);

  const v2Buffer = new ArrayBuffer(STYLE_RECORD_V2_STRIDE_WORDS * 4);
  assert.equal(query.isStyleRecord(v2Buffer), false);
  assert.equal(query.isStyleRecordV2(v2Buffer), true);

  const v2View = new Uint16Array(STYLE_RECORD_V2_STRIDE_WORDS * 2);
  assert.equal(query.isStyleRecord(v2View), false);
  assert.equal(query.isStyleRecordV2(v2View), true);

  assert.equal(query.isStyleRecord(new Uint32Array(80)), false);
  assert.equal(query.isStyleRecordV2(new Uint32Array(80)), false);
  assert.equal(query.isStyleRecord(new ArrayBuffer(320)), false);
  assert.equal(query.isStyleRecordV2(new ArrayBuffer(320)), false);
  assert.equal(query.isStyleRecord(null), false);
  assert.equal(query.isStyleRecordV2(undefined), false);
});

test('M466 formatRecordColor parity: v2 paint words (93..96) equal v1 color slots', () => {
  const cases = [
    [0.2, 0.4, 0.6, 1],
    [1, 0, 0, 0.5],
    [0.5, 0.25, 0.75, 0],
    [2, -1, 0.5, 1.5],
  ];
  for (const color of cases) {
    const v1 = makeV1Record({ color });
    const v2 = makeV2Row({ color });
    assert.equal(query.formatRecordColor(v2), query.formatRecordColor(v1), `color ${color.join(',')}`);
  }
});

test('M466 normalizeResolved parity: color, opacity and RECORD_NORMALIZED for v1/v2 rows', () => {
  for (const opacity of [1, 0.5, 0.25, 0]) {
    const v1 = query.normalizeResolved(makeV1Record({ color: [0.1, 0.2, 0.3, 1], opacity }));
    const v2 = query.normalizeResolved(makeV2Row({ color: [0.1, 0.2, 0.3, 1], opacity }));
    assert.deepEqual(v2, v1, `opacity ${opacity}`);
    assert.equal(v2.color, v1.color);
    assert.equal(v2.opacity, v1.opacity);
    assert.equal(v2[query.RECORD_NORMALIZED], true);
  }
  // v2 opacity kind unset (0) defaults to 1 like the v1 default slot.
  const unset = query.normalizeResolved(makeV2Row({
    color: [0, 0, 0, 1],
    opacityKind: STYLE_V2_KIND.scalar.unset,
  }));
  assert.equal(unset.opacity, '1');
  assert.equal(unset[query.RECORD_NORMALIZED], true);
});

test('M466 cssWidthFromRaw parity across v2 unit tags and v1 unit codes', () => {
  const root = 16;
  const cases = [
    // [v1Unit, v2Unit, value, rootFontSize, expected]
    [UNIT.PX, STYLE_V2_UNIT.px, 12, undefined, { kind: 'px', value: 12 }],
    [UNIT.PX, STYLE_V2_UNIT.px, 12, root, { kind: 'px', value: 12 }],
    [UNIT.PX, STYLE_V2_UNIT.px, 0, root, { kind: 'unconvertible', value: null }],
    [UNIT.PX, STYLE_V2_UNIT.px, -4, root, { kind: 'unconvertible', value: null }],
    [UNIT.REM, STYLE_V2_UNIT.rem, 2, root, { kind: 'px', value: 32 }],
    [UNIT.REM, STYLE_V2_UNIT.rem, 2, undefined, { kind: 'unconvertible', value: null }],
    [UNIT.EM, STYLE_V2_UNIT.em, 1.5, 10, { kind: 'px', value: 15 }],
    [UNIT.PCT, STYLE_V2_UNIT.percent, 50, root, { kind: 'unconvertible', value: null }],
    [UNIT.VW, STYLE_V2_UNIT.vw, 10, root, { kind: 'unconvertible', value: null }],
    [UNIT.VH, STYLE_V2_UNIT.vh, 10, root, { kind: 'unconvertible', value: null }],
    [UNIT.AUTO, STYLE_V2_UNIT.autoKeyword, 0, root, null],
    [UNIT.AUTO, STYLE_V2_UNIT.autoNone, 0, root, null],
    [UNIT.NONE, STYLE_V2_UNIT.autoNone, 0, root, null],
    [9, 9, 10, root, { kind: 'unconvertible', value: null }],
  ];
  for (const [v1Unit, v2Unit, value, rootFontSize, expected] of cases) {
    const v1 = makeV1Record({ widthUnit: v1Unit, widthValue: value });
    const v2 = makeV2Row({ widthUnit: v2Unit, widthValue: value });
    const gotV1 = query.cssWidthFromRaw(v1, rootFontSize);
    const gotV2 = query.cssWidthFromRaw(v2, rootFontSize);
    assert.deepEqual(gotV2, gotV1, `v1Unit ${v1Unit} / v2Unit ${v2Unit} / value ${value}`);
    assert.deepEqual(gotV2, expected, `expected for v2Unit ${v2Unit} / value ${value}`);
  }
});

test('M466 recordLengthPx fails soft on v2 rows and keeps v1 slot reads', () => {
  const v1 = makeV1Record({ widthUnit: UNIT.PX, widthValue: 18 });
  assert.equal(query.recordLengthPx(v1, STYLE_U32.WIDTH_U, 16), 18);
  const v2 = makeV2Row({ widthUnit: STYLE_V2_UNIT.px, widthValue: 18 });
  assert.equal(query.recordLengthPx(v2, STYLE_U32.WIDTH_U, 16), null);
});

test('M466 svgCssWidthPxOf parity across function / resolveNode / get resolver shapes', () => {
  const v1 = makeV1Record({ widthUnit: UNIT.REM, widthValue: 2 });
  const v2 = makeV2Row({ widthUnit: STYLE_V2_UNIT.rem, widthValue: 2 });
  const node = duckSvg();
  const resolvers = [
    (row) => (n) => (n === node ? row : null),
    (row) => ({ resolveNode: (n) => (n === node ? row : null) }),
    (row) => ({ get: (n) => (n === node ? row : null) }),
  ];
  for (let i = 0; i < resolvers.length; i += 1) {
    const v1Result = query.svgCssWidthPxOf(node, { resolveStyle: resolvers[i](v1), rootFontSize: 16 });
    const v2Result = query.svgCssWidthPxOf(node, { resolveStyle: resolvers[i](v2), rootFontSize: 16 });
    assert.deepEqual(v2Result, v1Result, `resolver shape ${i}`);
    assert.deepEqual(v2Result, { kind: 'px', value: 32 }, `resolver shape ${i} px value`);
  }
  const v2Auto = makeV2Row({ widthUnit: STYLE_V2_UNIT.autoKeyword, widthValue: 0 });
  assert.deepEqual(
    query.svgCssWidthPxOf(node, { resolveStyle: () => v2Auto, rootFontSize: 16 }),
    { kind: 'none', value: null },
  );
  const v2Percent = makeV2Row({ widthUnit: STYLE_V2_UNIT.percent, widthValue: 50 });
  assert.deepEqual(
    query.svgCssWidthPxOf(node, { resolveStyle: () => v2Percent, rootFontSize: 16 }),
    { kind: 'unconvertible', value: null },
  );
});

test('M466 svgCssWidthPxOf v2 row parity through the opt-in Rust query kernel', () => {
  const adapter = query.createSvgQueryKernelAdapter(wasmExports);
  const node = duckSvg();
  const v1 = makeV1Record({ widthUnit: UNIT.PX, widthValue: 24 });
  const v2 = makeV2Row({ widthUnit: STYLE_V2_UNIT.px, widthValue: 24 });
  const jsV2 = query.svgCssWidthPxOf(node, { resolveStyle: () => v2, rootFontSize: 16 });
  query.configureSvgQueryKernel(adapter);
  try {
    const kernelV2 = query.svgCssWidthPxOf(node, { resolveStyle: () => v2, rootFontSize: 16 });
    const kernelV1 = query.svgCssWidthPxOf(node, { resolveStyle: () => v1, rootFontSize: 16 });
    assert.deepEqual(kernelV2, jsV2);
    assert.deepEqual(kernelV2, kernelV1);
    assert.deepEqual(kernelV2, { kind: 'px', value: 24 });
  } finally {
    query.clearSvgQueryKernel();
  }
});

test('M466 rootEffectiveColor and resolvedStyleSignature parity for v1/v2 resolver records', () => {
  const node = duckSvg();
  const v1 = makeV1Record({ color: [1, 0, 0, 1], opacity: 1 });
  const v2 = makeV2Row({ color: [1, 0, 0, 1], opacity: 1 });
  const v1Color = query.rootEffectiveColor(node, { resolveStyle: () => v1 });
  const v2Color = query.rootEffectiveColor(node, { resolveStyle: () => v2 });
  assert.equal(v2Color, v1Color);
  assert.equal(v2Color, 'rgb(255, 0, 0)');
  assert.equal(
    query.resolvedStyleSignature(node, () => v2),
    query.resolvedStyleSignature(node, () => v1),
  );
});

test('M466 Map->object replacement keeps normalizeResolved and resolver rawCustom behavior', () => {
  const fromMap = query.normalizeResolved(new Map([
    ['fill', 'red'],
    ['stroke', ' blue '],
    ['opacity', 0.5],
  ]));
  assert.deepEqual(fromMap, { fill: 'red', stroke: 'blue', opacity: '0.5' });

  const node = duckSvg();
  const entry = {
    effective: new Map(),
    rawCustom: new Map([['--paper', '#f3ead8'], ['--ink', '#111']]),
  };
  const resolver = {
    resolveNode: () => null,
    _cache: new Map([[node, entry]]),
  };
  const resolved = query.resolveStyleFor(node, resolver);
  assert.ok(resolved, 'resolver entry with rawCustom resolves');
  const custom = resolved[query.CUSTOM_PROPS];
  assert.ok(custom && typeof custom === 'object');
  assert.equal(custom instanceof Map, false);
  assert.equal(Object.getPrototypeOf(custom), Object.prototype);
  assert.deepEqual(custom, { '--paper': '#f3ead8', '--ink': '#111' });
});

test('M466 svg-query.mjs contains no ES2019 Object.fromEntries', () => {
  const source = readFileSync(new URL('../../src/air-svg/svg-query.mjs', import.meta.url), 'utf8');
  assert.equal(source.includes('Object.fromEntries'), false);
});

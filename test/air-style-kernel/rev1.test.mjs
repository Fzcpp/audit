/**
 * M141: StyleRecord v2 schema rev 1 (words 120-125) emission, opt-in AST1
 * flag, strict rev0/rev1 validation and negative matrix for the standalone
 * audit-style-kernel wasm.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { doc, el } from '../air-style/helpers.mjs';
import { encodeTree, elementNodeIndices } from './tree-encode.mjs';
import { runKernel } from './wasm.mjs';
import {
  REV1_WORD,
  STYLE_SCHEMA_REV_V0,
  STYLE_SCHEMA_REV_V1,
  Rev1ValidationError,
  expectedTransformPctFlags,
  validateStyleRecord,
} from './rev1.mjs';

const VIEWPORT = { width: 1000, height: 800 };

function rulesToApr1(rules) {
  return encodePrecompiledRules({
    version: 1,
    rules: rules.map((rule, index) => {
      const ast = parseSelectorList(rule.selector);
      return {
        selector: ast,
        declarations: Object.entries(rule.declarations).map(([prop, value]) => ({
          prop,
          value: String(value),
          important: false,
        })),
        media: null,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

function byClass(root, indexed) {
  const map = new Map();
  for (const { node, index } of indexed) map.set(String(node.className || ''), index);
  return map;
}

function f32bits(value) {
  return new Uint32Array(new Float32Array([value]).buffer)[0] >>> 0;
}

const DISPLAY_CASES = [
  ['none', 1, 1],
  ['block', 2, 2],
  ['inline', 3, 3],
  ['inline-block', 4, 4],
  ['flex', 5, 5],
  ['inline-flex', 6, 6],
  ['grid', 7, 7],
  ['inline-grid', 8, 8],
  ['contents', 12, 11],
  ['table', 9, 9],
  ['inline-table', 10, 12],
  ['table-row-group', 15, 2],
  ['table-header-group', 16, 2],
  ['table-footer-group', 17, 2],
  ['table-row', 14, 2],
  ['table-cell', 21, 13],
  ['table-column-group', 20, 2],
  ['table-column', 19, 2],
  ['table-caption', 18, 2],
];

test('M141 rev1 display mapping: all 19 raw displays map to SIDE_DISPLAY codes and keep rev0 layout words', async () => {
  const rules = DISPLAY_CASES.map(([keyword]) => ({
    selector: `.d-${keyword}`,
    declarations: { display: keyword },
  }));
  const root = doc(DISPLAY_CASES.map(([keyword]) => el('div', { className: `d-${keyword}` })));
  const rulesBytes = rulesToApr1(rules);
  const treeRev0 = encodeTree(root, { viewport: VIEWPORT });
  const treeRev1 = encodeTree(root, { viewport: VIEWPORT, schemaRev: 1 });
  const rev0 = await runKernel(rulesBytes, treeRev0);
  const rev1 = await runKernel(rulesBytes, treeRev1);
  assert.equal(rev0.status, 0);
  assert.equal(rev1.status, 0);
  assert.deepEqual(rev0.errors, rev1.errors);
  assert.deepEqual(Array.from(rev1.sideBytes), Array.from(rev0.sideBytes));

  const indexed = elementNodeIndices(root);
  assert.equal(indexed.length, DISPLAY_CASES.length);
  for (let i = 0; i < DISPLAY_CASES.length; i += 1) {
    const [keyword, overrideCode, layoutCode] = DISPLAY_CASES[i];
    const index = indexed[i].index;
    const a = rev0.records[index];
    const b = rev1.records[index];
    assert.equal(rev0.errors[index], 0, `rev0 error for ${keyword}`);
    assert.equal(rev1.errors[index], 0, `rev1 error for ${keyword}`);
    assert.equal(a[0], STYLE_SCHEMA_REV_V0, `rev0 schema word for ${keyword}`);
    assert.equal(b[0], STYLE_SCHEMA_REV_V1, `rev1 schema word for ${keyword}`);
    for (let word = 120; word <= 127; word += 1) {
      assert.equal(a[word], 0, `rev0 reserved word ${word} for ${keyword}`);
    }
    for (let word = 1; word < 120; word += 1) {
      assert.equal(b[word], a[word], `rev1 layout word ${word} must equal rev0 for ${keyword}`);
    }
    assert.equal(b[REV1_WORD.DISPLAY_OVERRIDE], overrideCode, `displayOverride for ${keyword}`);
    assert.equal(b[1], layoutCode, `layout display word for ${keyword}`);
    assert.equal(b[REV1_WORD.TEXT_OVERFLOW], 0, `textOverflow unset for ${keyword}`);
    assert.equal(b[REV1_WORD.VERTICAL_ALIGN_UNIT], 0, `verticalAlign unit unset for ${keyword}`);
    assert.equal(b[REV1_WORD.VERTICAL_ALIGN_VALUE], 0, `verticalAlign value unset for ${keyword}`);
    assert.equal(b[REV1_WORD.FONT_CHAIN_ID], 0, `fontChainId placeholder for ${keyword}`);
    assert.equal(b[REV1_WORD.TRANSFORM_PCT_FLAGS], 0, `transformPctFlags zero for ${keyword}`);
    assert.equal(b[REV1_WORD.RESERVED_126], 0);
    assert.equal(b[REV1_WORD.RESERVED_127], 0);
    const decoded = validateStyleRecord(b, { fontChainRegistrySize: 0 });
    assert.equal(decoded.schemaRev, STYLE_SCHEMA_REV_V1);
    assert.equal(decoded.displayOverride, overrideCode);
    assert.equal(decoded.displayOverrideKeyword, keyword);
    assert.equal(validateStyleRecord(a).schemaRev, STYLE_SCHEMA_REV_V0);
  }
});

test('M141 rev1 validation: strict rev0/rev1 negative matrix (mirrors M136 decoder)', async () => {
  const rules = rulesToApr1([
    {
      selector: '.base',
      declarations: {
        display: 'table-row',
        'text-overflow': 'ellipsis',
        'vertical-align': '10%',
        transform: 'translate(50%, 25%)',
      },
    },
  ]);
  const root = doc([el('div', { className: 'base' })]);
  const run = await runKernel(rules, encodeTree(root, { viewport: VIEWPORT, schemaRev: 1 }));
  assert.equal(run.status, 0);
  const ok = run.records[1];
  const okFlags = expectedTransformPctFlags(ok, run.sideTables.transforms);
  assert.equal(okFlags, 3, 'translate(50%,25%) derives flags 3');
  const decoded = validateStyleRecord(ok, { fontChainRegistrySize: 0, expectedTransformPctFlags: okFlags });
  assert.equal(decoded.displayOverrideKeyword, 'table-row');
  assert.equal(decoded.textOverflowKeyword, 'ellipsis');
  assert.equal(decoded.verticalAlign.unitName, 'percent');
  assert.equal(decoded.verticalAlign.value, 10);
  assert.equal(decoded.transformPctFlags, 3);

  const expectCode = (mutate, code, options = {}, field = null) => {
    const words = ok.slice();
    mutate(words);
    assert.throws(
      () => validateStyleRecord(words, options),
      (err) => {
        assert.ok(err instanceof Rev1ValidationError, `expected Rev1ValidationError, got ${err && err.name}`);
        assert.equal(err.code, code);
        if (field !== null) assert.equal(err.field, field);
        return true;
      },
      `mutation should fail with ${code}`,
    );
  };

  // rev0 reserved 120..127 must be zero; mutate the rev0 view of the record.
  const asRev0 = ok.slice();
  asRev0[0] = STYLE_SCHEMA_REV_V0;
  for (let word = 120; word <= 127; word += 1) {
    expectCode((words) => {
      words[0] = STYLE_SCHEMA_REV_V0;
      words[word] = 1;
    }, 'ReservedWordNonZero', {}, null);
  }
  // rev1-only rules
  expectCode((words) => { words[0] = 4; }, 'UnsupportedSchemaRev');
  expectCode((words) => { words[REV1_WORD.RESERVED_126] = 1; }, 'ReservedWordNonZero');
  expectCode((words) => { words[REV1_WORD.RESERVED_127] = 1; }, 'ReservedWordNonZero');
  expectCode((words) => { words[REV1_WORD.DISPLAY_OVERRIDE] = 22; }, 'InvalidEnum', {}, 'displayOverride');
  expectCode((words) => { words[REV1_WORD.TEXT_OVERFLOW] = 3; }, 'InvalidEnum', {}, 'textOverflow');
  expectCode((words) => { words[REV1_WORD.VERTICAL_ALIGN_UNIT] = 7; }, 'InvalidUnit', {}, 'verticalAlign');
  expectCode((words) => {
    words[REV1_WORD.VERTICAL_ALIGN_UNIT] = 0;
    words[REV1_WORD.VERTICAL_ALIGN_VALUE] = 1;
  }, 'UnitValueMismatch', {}, 'verticalAlign');
  expectCode((words) => { words[REV1_WORD.VERTICAL_ALIGN_VALUE] = 0x7fc00000; }, 'NonFiniteF32', {}, 'verticalAlign');
  expectCode((words) => { words[REV1_WORD.VERTICAL_ALIGN_VALUE] = 0x7f800000; }, 'NonFiniteF32', {}, 'verticalAlign');
  expectCode((words) => { words[REV1_WORD.FONT_CHAIN_ID] = 1; }, 'FontChainOutOfRange', { fontChainRegistrySize: 0 }, 'fontChainId');
  expectCode((words) => { words[REV1_WORD.TRANSFORM_PCT_FLAGS] = 16; }, 'InvalidTransformPctFlags', {}, 'transformPctFlags');
  expectCode((words) => { words[REV1_WORD.TRANSFORM_PCT_FLAGS] = 1; }, 'TransformPctFlagsMismatch', {
    expectedTransformPctFlags: 3,
  }, 'transformPctFlags');
  // rev0 record with a nonzero expected transformPctFlags mismatches (no flags word exists).
  expectCode((words) => { words[0] = STYLE_SCHEMA_REV_V0; for (let w = 120; w <= 127; w += 1) words[w] = 0; },
    'TransformPctFlagsMismatch', { expectedTransformPctFlags: 3 }, 'transformPctFlags');

  // Valid boundary records: display 0/21, textOverflow 0/2, unit 0/value 0,
  // unit 1/+0, fontChainId == registry size, flags == mask 15.
  {
    const words = ok.slice();
    words[REV1_WORD.DISPLAY_OVERRIDE] = 0;
    words[REV1_WORD.TEXT_OVERFLOW] = 0;
    words[REV1_WORD.VERTICAL_ALIGN_UNIT] = 0;
    words[REV1_WORD.VERTICAL_ALIGN_VALUE] = 0;
    words[REV1_WORD.FONT_CHAIN_ID] = 2;
    words[REV1_WORD.TRANSFORM_PCT_FLAGS] = 15;
    const out = validateStyleRecord(words, { fontChainRegistrySize: 2, expectedTransformPctFlags: 15 });
    assert.equal(out.displayOverride, 0);
    assert.equal(out.displayOverrideKeyword, null);
    assert.equal(out.textOverflow, 0);
    assert.equal(out.verticalAlign.unitName, 'none');
    assert.equal(out.fontChainId, 2);
    assert.equal(out.transformPctFlags, 15);
  }
});

test('M141 rev1 edge normalization: vertical-align/text-overflow/transform flags + determinism', async () => {
  const rules = rulesToApr1([
    { selector: '.va-pluszero', declarations: { 'vertical-align': '+0.0' } },
    { selector: '.va-negzero', declarations: { 'vertical-align': '-0' } },
    { selector: '.va-exp', declarations: { 'vertical-align': '1e2px' } },
    { selector: '.va-rem', declarations: { 'vertical-align': '2.5rem' } },
    { selector: '.va-unitless', declarations: { 'vertical-align': '0.5' } },
    { selector: '.va-pct', declarations: { 'vertical-align': '50%' } },
    { selector: '.va-calc', declarations: { 'vertical-align': 'calc(1px + 2px)' } },
    { selector: '.va-bogus', declarations: { 'vertical-align': 'bogus' } },
    { selector: '.to-upper', declarations: { 'text-overflow': 'ELLIPSIS' } },
    { selector: '.to-clip-upper', declarations: { 'text-overflow': 'CLIP' } },
    { selector: '.to-two-value', declarations: { 'text-overflow': 'clip ellipsis' } },
    { selector: '.tr-zero-x', declarations: { transform: 'translate(0%, 10%)' } },
    { selector: '.tr-scale-only', declarations: { transform: 'scale(50%)' } },
    { selector: '.tr-rot-translate', declarations: { transform: 'rotate(45deg) translate(50%, 25%)' } },
    { selector: '.tr-translate-rot', declarations: { transform: 'translate(50%, 25%) rotate(45deg)' } },
    { selector: '.tr-translate-px-pct', declarations: { transform: 'translate(10px, 25%)' } },
    { selector: '.tr-translate-pct-px', declarations: { transform: 'translate(50%, 20px)' } },
    { selector: '.tr-nested', declarations: { transform: 'translate(50%, 25%) translate(10%, 20%)' } },
  ]);
  const classes = [
    'va-pluszero', 'va-negzero', 'va-exp', 'va-rem', 'va-unitless', 'va-pct', 'va-calc', 'va-bogus',
    'to-upper', 'to-clip-upper', 'to-two-value',
    'tr-zero-x', 'tr-scale-only', 'tr-rot-translate', 'tr-translate-rot',
    'tr-translate-px-pct', 'tr-translate-pct-px', 'tr-nested',
  ];
  const root = doc(classes.map((c) => el('div', { className: c })));
  const treeBytes = encodeTree(root, { viewport: VIEWPORT, schemaRev: 1 });
  const run = await runKernel(rules, treeBytes);
  const rerun = await runKernel(rules, treeBytes);
  assert.equal(run.status, 0);
  for (const { index } of elementNodeIndices(root)) {
    assert.equal(run.errors[index], 0);
    assert.deepEqual(Array.from(run.records[index]), Array.from(rerun.records[index]), `deterministic record ${index}`);
  }
  assert.deepEqual(Array.from(run.sideBytes), Array.from(rerun.sideBytes));
  const idx = byClass(root, elementNodeIndices(root));
  const rec = (cls) => run.records[idx.get(cls)];
  const checkVa = (cls, unit, valueBits) => {
    assert.equal(rec(cls)[REV1_WORD.VERTICAL_ALIGN_UNIT], unit, `${cls} unit`);
    assert.equal(rec(cls)[REV1_WORD.VERTICAL_ALIGN_VALUE], valueBits, `${cls} value bits`);
  };
  checkVa('va-pluszero', 1, 0);
  checkVa('va-negzero', 1, 0);
  checkVa('va-exp', 1, f32bits(100));
  checkVa('va-rem', 4, f32bits(2.5));
  checkVa('va-unitless', 0, 0);
  checkVa('va-pct', 2, f32bits(50));
  checkVa('va-calc', 0, 0);
  checkVa('va-bogus', 0, 0);
  assert.equal(rec('to-upper')[REV1_WORD.TEXT_OVERFLOW], 2, 'ELLIPSIS case-insensitive');
  assert.equal(rec('to-clip-upper')[REV1_WORD.TEXT_OVERFLOW], 1, 'CLIP case-insensitive');
  assert.equal(rec('to-two-value')[REV1_WORD.TEXT_OVERFLOW], 0, 'two-value text-overflow stays unset');
  assert.equal(rec('tr-zero-x')[REV1_WORD.TRANSFORM_PCT_FLAGS], 2, 'translate(0%,10%) -> y only');
  assert.equal(rec('tr-scale-only')[REV1_WORD.TRANSFORM_PCT_FLAGS], 0, 'scale(%) not representable -> 0');
  assert.equal(rec('tr-rot-translate')[REV1_WORD.TRANSFORM_PCT_FLAGS], 3, 'rotate then translate pct -> 3');
  assert.equal(rec('tr-translate-rot')[REV1_WORD.TRANSFORM_PCT_FLAGS], 3, 'translate pct then rotate -> 3');
  assert.equal(rec('tr-translate-px-pct')[REV1_WORD.TRANSFORM_PCT_FLAGS], 2, 'px + pct -> y bit');
  assert.equal(rec('tr-translate-pct-px')[REV1_WORD.TRANSFORM_PCT_FLAGS], 1, 'pct + px -> x bit');
  assert.equal(rec('tr-nested')[REV1_WORD.TRANSFORM_PCT_FLAGS], 3, 'nested pct translates accumulate');
  for (const cls of classes) {
    const words = rec(cls);
    const expectedFlags = expectedTransformPctFlags(words, run.sideTables.transforms);
    assert.equal(words[REV1_WORD.TRANSFORM_PCT_FLAGS], expectedFlags, `${cls} flags match transforms row`);
    assert.equal(validateStyleRecord(words, { expectedTransformPctFlags: expectedFlags }).schemaRev, 1);
  }
});

test('M141 tree encoder rejects invalid schemaRev values', () => {
  const root = doc([el('div', { className: 'x' })]);
  assert.throws(() => encodeTree(root, { viewport: VIEWPORT, schemaRev: 4 }), /schemaRev must be 0, 1, 2 or 3/);
  assert.throws(() => encodeTree(root, { viewport: VIEWPORT, schemaRev: -1 }), /schemaRev must be 0, 1, 2 or 3/);
});

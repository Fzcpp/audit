/**
 * M167: StyleRecord v2 rev1 emission (M112/M136 contract, M141 Rust style
 * kernel emit derivation).
 *
 * Pins:
 *   - word 0 = STYLE_RECORD_V2_SCHEMA_REV_V1 and words 120..125 derived from
 *     resolved values: displayOverride from the legacy display keyword,
 *     textOverflow from the raw effective `text-overflow`, verticalAlign
 *     numeric unit/value bits from raw effective `vertical-align`, fontChainId
 *     placeholder 0, transformPctFlags from the transforms side row; words
 *     126..127 stay reserved-zero for rev1 rows;
 *   - parity with the M141 test-side mirror (`test/air-style-kernel/rev1.mjs`)
 *     and strict M136 `decodeStyleRecordV2Strict` validation for every
 *     emitted record;
 *   - words 1..119 and the typed side rows stay unchanged relative to the
 *     rev0 view (rev1 only extends word 0 and words 120..125);
 *   - v1 record snapshots are rejected fail-closed by buildStyleRecordV2FromResolved;
 *   - fail-closed fallback semantics: unrepresentable styles fail closed with a
 *     typed kernel row error / `getStyleRecordV2Error(node)`, and strict
 *     rev0/rev1 decoders reject malformed records.
 *
 * Expected values are CSS-spec literals checked against the style-kernel
 * resolver facade (`createKernelTestHarness`) plus the pure v2 emitter builder
 * (`createComputedFieldBag` + `buildStyleRecordV2FromResolved`).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { DISPLAY } from '../../src/air-contracts/style-contract.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV,
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_V2_REV1_DISPLAY_OVERRIDE,
  STYLE_V2_REV1_RESERVED_WORDS,
  STYLE_V2_REV1_TEXT_OVERFLOW,
  STYLE_V2_REV1_TRANSFORM_PCT,
  STYLE_V2_REV1_VERTICAL_ALIGN_UNIT,
  STYLE_V2_REV1_WORD,
  STYLE_V2_WORD,
  decodeStyleRecordV2Strict,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_REF_WORD,
  decodeSideTablesV2,
  encodeSideTablesV2,
} from '../../src/air-contracts/style-side-tables.mjs';
import {
  buildStyleRecordV2FromResolved,
  createComputedFieldBag,
  createStyleRecordV2EmitContext,
  decodeStyleRecordV2Fields,
} from '../../src/air-style/style-record-v2-emit.mjs';
import {
  displayOverrideCodeFromLegacyCode,
  expectedTransformPctFlags,
  textOverflowCode,
  transformPctFlagsFromRow,
  validateStyleRecord,
  verticalAlignFromRaw,
} from '../air-style-kernel/rev1.mjs';
import { doc, el } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

function f32bits(value) {
  return new Uint32Array(new Float32Array([value]).buffer)[0] >>> 0;
}

function baseBag(overrides = {}) {
  return { ...createComputedFieldBag(), ...overrides };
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

test('M167 rev1 default: all 19 display overrides emitted with rev0 layout words intact', () => {
  const rules = DISPLAY_CASES.map(([keyword]) => ({
    selector: `.d-${keyword}`,
    declarations: { display: keyword },
  }));
  const nodes = DISPLAY_CASES.map(([keyword]) => el('div', { className: `d-${keyword}` }));
  const root = doc(nodes);
  const harness = createKernelTestHarness(rules);
  try {
    const result = harness.resolveTree(root, { viewport: VP });
    assert.equal(result.nodeErrors.length, 0, 'all 19 display keywords resolve without row errors');

    for (let i = 0; i < DISPLAY_CASES.length; i += 1) {
      const [keyword, overrideCode, layoutCode] = DISPLAY_CASES[i];
      const node = nodes[i];
      assert.equal(harness.getStyleRecordV2Error(node), null, `${keyword}: no emitter error`);
      const words = harness.getStyleRecordV2(node);
      assert.ok(words instanceof Uint32Array && words.length === 128, `${keyword}: 128 words`);
      assert.equal(words[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V1, `${keyword}: schema rev 1`);
      assert.equal(words[STYLE_V2_WORD.DISPLAY], layoutCode, `${keyword}: layout display word stays rev0`);
      assert.equal(
        words[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE],
        overrideCode,
        `${keyword}: displayOverride code`,
      );
      assert.equal(
        words[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE],
        displayOverrideCodeFromLegacyCode(DISPLAY[{
          'table-row-group': 'TABLE_ROW_GROUP',
          'table-header-group': 'TABLE_HEADER_GROUP',
          'table-footer-group': 'TABLE_FOOTER_GROUP',
          'table-row': 'TABLE_ROW',
          'table-cell': 'TABLE_CELL',
          'table-column-group': 'TABLE_COLUMN_GROUP',
          'table-column': 'TABLE_COLUMN',
          'table-caption': 'TABLE_CAPTION',
          'inline-table': 'INLINE_TABLE',
          'inline-flex': 'INLINE_FLEX',
          'inline-grid': 'INLINE_GRID',
          'inline-block': 'INLINE_BLOCK',
        }[keyword] || keyword.toUpperCase()]),
        `${keyword}: matches the M141 legacy-code mirror`,
      );
      assert.equal(words[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE], STYLE_V2_REV1_DISPLAY_OVERRIDE[keyword]);
      assert.equal(words[STYLE_V2_REV1_WORD.TEXT_OVERFLOW], 0, `${keyword}: textOverflow unset`);
      assert.equal(words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT], 0, `${keyword}: va unit unset`);
      assert.equal(words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE], 0, `${keyword}: va value unset`);
      assert.equal(words[STYLE_V2_REV1_WORD.FONT_CHAIN_ID], 0, `${keyword}: fontChainId placeholder`);
      assert.equal(words[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS], 0, `${keyword}: flags zero`);
      for (const word of STYLE_V2_REV1_RESERVED_WORDS) {
        assert.equal(words[word], 0, `${keyword}: reserved word ${word}`);
      }
      const decoded = decodeStyleRecordV2Strict(words, { fontChainRegistrySize: 0, expectedTransformPctFlags: 0 });
      assert.equal(decoded.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V1);
      assert.equal(decoded.displayOverride, overrideCode);
      assert.equal(decoded.displayOverrideKeyword, keyword);
      const mirror = validateStyleRecord(words, { fontChainRegistrySize: 0, expectedTransformPctFlags: 0 });
      assert.equal(mirror.displayOverrideKeyword, keyword);
    }
  } finally {
    harness.dispose();
  }
});

test('M167 rev1 edge normalization: textOverflow / verticalAlign / transformPctFlags match M141', () => {
  const rules = [
    { selector: '.va-pluszero', declarations: { 'vertical-align': '+0.0' } },
    { selector: '.va-negzero', declarations: { 'vertical-align': '-0' } },
    { selector: '.va-exp', declarations: { 'vertical-align': '1e2px' } },
    { selector: '.va-rem', declarations: { 'vertical-align': '2.5rem' } },
    { selector: '.va-unitless', declarations: { 'vertical-align': '0.5' } },
    { selector: '.va-pct', declarations: { 'vertical-align': '50%' } },
    { selector: '.va-calc', declarations: { 'vertical-align': 'calc(1px + 2px)' } },
    { selector: '.va-bogus', declarations: { 'vertical-align': 'bogus' } },
    { selector: '.va-vw', declarations: { 'vertical-align': '3vw' } },
    { selector: '.va-vh', declarations: { 'vertical-align': '-4vh' } },
    { selector: '.va-em', declarations: { 'vertical-align': '1.5em' } },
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
    { selector: '.tr-matrix', declarations: { transform: 'matrix(1, 0.2, -0.3, 1.4, 12, 24)' } },
  ];
  const classes = rules.map((rule) => rule.selector.slice(1));
  const nodes = classes.map((cls) => el('div', { className: cls }));
  const root = doc(nodes);
  const harness = createKernelTestHarness(rules);
  try {
    const res = harness.resolveTree(root, { viewport: VP });
    assert.equal(res.nodeErrors.length, 0, 'edge-normalization fixtures resolve without row errors');
    const byClass = new Map(classes.map((cls, i) => [cls, nodes[i]]));
    const wordsOf = (cls) => {
      const node = byClass.get(cls);
      assert.equal(harness.getStyleRecordV2Error(node), null, `${cls}: no emitter error`);
      return harness.getStyleRecordV2(node);
    };
    const checkVa = (cls, unit, valueBits) => {
      const words = wordsOf(cls);
      assert.equal(words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT], unit, `${cls}: va unit`);
      assert.equal(words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE], valueBits, `${cls}: va value bits`);
      assert.equal(decodeStyleRecordV2Strict(words).verticalAlign.unit, unit, `${cls}: strict decode unit`);
      assert.equal(decodeStyleRecordV2Strict(words).verticalAlign.valueBits, valueBits, `${cls}: strict decode bits`);
    };

    checkVa('va-pluszero', STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.px, 0);
    checkVa('va-negzero', STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.px, 0);
    checkVa('va-exp', STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.px, f32bits(100));
    checkVa('va-rem', STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.rem, f32bits(2.5));
    checkVa('va-unitless', 0, 0);
    checkVa('va-pct', STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.percent, f32bits(50));
    checkVa('va-calc', 0, 0);
    checkVa('va-bogus', 0, 0);
    checkVa('va-vw', STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.vw, f32bits(3));
    checkVa('va-vh', STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.vh, f32bits(-4));
    checkVa('va-em', STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.em, f32bits(1.5));

    assert.equal(wordsOf('to-upper')[121], STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis);
    assert.equal(wordsOf('to-clip-upper')[121], STYLE_V2_REV1_TEXT_OVERFLOW.clip);
    assert.equal(wordsOf('to-two-value')[121], 0, 'two-value text-overflow stays unset');

    const flagCases = [
      ['tr-zero-x', 2],
      ['tr-scale-only', 0],
      ['tr-rot-translate', 3],
      ['tr-translate-rot', 3],
      ['tr-translate-px-pct', 2],
      ['tr-translate-pct-px', 1],
      ['tr-nested', 3],
      ['tr-matrix', 0],
    ];
    for (const [cls, flags] of flagCases) {
      const words = wordsOf(cls);
      assert.equal(words[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS], flags, `${cls}: transformPctFlags`);
    }

    // Every emitted record agrees with the M141 test-side mirror and the M136
    // strict decoder; the record-level expectation is derived from the record
    // and side table, independent of the emitter.
    for (const cls of classes) {
      const node = byClass.get(cls);
      const words = wordsOf(cls);
      const ref = words[SIDE_TABLE_REF_WORD.transforms] >>> 0;
      const row = ref > 0 ? res.sideTablesV2.transforms[ref - 1] : null;
      const rowFlags = row ? transformPctFlagsFromRow(row) : 0;
      assert.equal(words[125], rowFlags, `${cls}: flags mirror the transforms row`);
      assert.equal(
        words[125],
        expectedTransformPctFlags(words, res.sideTablesV2.transforms),
        `${cls}: flags match the M141 record-level expectation`,
      );
      assert.equal(words[124], 0, `${cls}: fontChainId placeholder`);
      for (const word of STYLE_V2_REV1_RESERVED_WORDS) assert.equal(words[word], 0, `${cls}: reserved ${word}`);
      const mirror = validateStyleRecord(words, {
        fontChainRegistrySize: 0,
        expectedTransformPctFlags: rowFlags,
      });
      assert.equal(mirror.schemaRev, 1, `${cls}: M141 validator accepts the record`);
      assert.equal(mirror.transformPctFlags, rowFlags, `${cls}: validated flags`);
      decodeStyleRecordV2Strict(words, { expectedTransformPctFlags: rowFlags });
    }

    // textOverflow / verticalAlign words are consistent with the raw effective
    // declarations the kernel resolved (mirror check on the two derived fields).
    assert.equal(wordsOf('to-upper')[121], textOverflowCode('ELLIPSIS'));
    assert.equal(wordsOf('va-pct')[122], verticalAlignFromRaw('50%').unit);
    assert.equal(wordsOf('va-pct')[123], verticalAlignFromRaw('50%').valueBits);
  } finally {
    harness.dispose();
  }
});

test('M167 rev1 only extends word 0 and 120..125: words 1..119 and side rows match the rev0 view', () => {
  const rules = [
    {
      selector: '.box',
      declarations: {
        display: 'flex',
        width: '10px',
        color: '#112233',
        transform: 'translate(50%, 25%) rotate(30deg) scale(1.5)',
        'transform-origin': '25% 75%',
        'text-overflow': 'ellipsis',
        'vertical-align': '10%',
        'background-image': 'url("https://example.com/a.png")',
        'background-size': 'cover',
      },
    },
    { selector: '.tbl', declarations: { display: 'table-row', 'text-overflow': 'clip', 'vertical-align': '2.5rem' } },
    { selector: '.rev1only', declarations: { display: 'block', 'text-overflow': 'ellipsis', 'vertical-align': '10%' } },
    { selector: '.plain', declarations: { 'min-height': '1px' } },
  ];
  const classes = ['box', 'tbl', 'rev1only', 'plain'];
  const nodes = classes.map((cls) => el('div', { className: cls }));
  const root = doc(nodes);
  const harness = createKernelTestHarness(rules);
  try {
    const res = harness.resolveTree(root, { viewport: VP });
    assert.equal(res.nodeErrors.length, 0, 'rev1 fixture resolves without row errors');
    const TYPED_TABLES = ['gradients', 'shadows', 'transforms', 'clipShapes', 'filters', 'backdropFilters', 'backgroundLayers', 'gridTracks', 'animations', 'textExtras', 'tableStyles', 'images'];
    const typedOnly = (tables) => Object.fromEntries(TYPED_TABLES.map((kind) => [kind, tables[kind]]));
    const runtimeTables = decodeSideTablesV2(encodeSideTablesV2(typedOnly(res.sideTablesV2)));

    for (let i = 0; i < classes.length; i += 1) {
      const cls = classes[i];
      const runtimeWords = harness.getStyleRecordV2(nodes[i]);
      assert.equal(runtimeWords[0], STYLE_RECORD_V2_SCHEMA_REV_V1, `${cls}: rev1`);

      // The rev0 view: zero word 0 and words 120..127, leave words 1..119 as-is.
      const rev0Words = new Uint32Array(runtimeWords);
      rev0Words[0] = STYLE_RECORD_V2_SCHEMA_REV;
      for (let word = 120; word < 128; word += 1) rev0Words[word] = 0;
      for (let word = 1; word < 120; word += 1) {
        assert.equal(rev0Words[word], runtimeWords[word], `${cls}: word ${word} identical to the rev0 view`);
      }
      const rev0Decoded = decodeStyleRecordV2Strict(rev0Words);
      assert.equal(rev0Decoded.schemaRev, STYLE_RECORD_V2_SCHEMA_REV, `${cls}: strict rev0 decode accepts words 1..119`);

      const rev1View = decodeStyleRecordV2Fields(runtimeWords, runtimeTables);
      const rev0View = decodeStyleRecordV2Fields(rev0Words, runtimeTables);
      for (const key of ['lengths', 'enums', 'scalars', 'order', 'aspectRatio', 'lineHeight', 'zIndex', 'paint', 'sideRefs', 'side']) {
        assert.deepEqual(rev1View[key], rev0View[key], `${cls}: decoded ${key} unchanged by rev1`);
      }
    }

    const byClass = new Map(classes.map((cls, i) => [cls, nodes[i]]));
    const wordsOf = (cls) => harness.getStyleRecordV2(byClass.get(cls));

    const box = wordsOf('box');
    assert.equal(box[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE], STYLE_V2_REV1_DISPLAY_OVERRIDE.flex);
    assert.equal(box[STYLE_V2_REV1_WORD.TEXT_OVERFLOW], STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis);
    assert.equal(box[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT], STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.percent);
    assert.equal(box[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE], f32bits(10));
    assert.equal(box[STYLE_V2_REV1_WORD.FONT_CHAIN_ID], 0);
    assert.equal(box[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS], 3, 'translate(50%,25%) pct flags');
    const boxRef = box[SIDE_TABLE_REF_WORD.transforms] >>> 0;
    assert.ok(boxRef > 0, 'box has a transforms row');
    const boxRow = res.sideTablesV2.transforms[boxRef - 1];
    assert.equal(boxRow.translatePercentX, 50);
    assert.equal(boxRow.translatePercentY, 25);
    assert.equal(
      box[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS],
      (STYLE_V2_REV1_TRANSFORM_PCT.translateX | STYLE_V2_REV1_TRANSFORM_PCT.translateY),
    );

    const tbl = wordsOf('tbl');
    assert.equal(tbl[STYLE_V2_WORD.DISPLAY], 2, 'table-row layout word degrades to block (rev0)');
    assert.equal(tbl[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE], STYLE_V2_REV1_DISPLAY_OVERRIDE['table-row']);
    assert.equal(tbl[STYLE_V2_REV1_WORD.TEXT_OVERFLOW], STYLE_V2_REV1_TEXT_OVERFLOW.clip);
    assert.equal(tbl[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT], STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.rem);
    assert.equal(tbl[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE], f32bits(2.5));
    assert.equal(tbl[SIDE_TABLE_REF_WORD.transforms], 0);
    assert.equal(tbl[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS], 0);

    // rev1 textOverflow / verticalAlign words ride the record only: a node with
    // no side-table-triggering declarations keeps every side ref at zero.
    const rev1only = wordsOf('rev1only');
    for (const kind of Object.keys(SIDE_TABLE_REF_WORD)) {
      assert.equal(rev1only[SIDE_TABLE_REF_WORD[kind]], 0, `rev1only: ${kind} ref stays 0`);
    }
    assert.equal(rev1only[STYLE_V2_REV1_WORD.TEXT_OVERFLOW], STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis);
    assert.equal(rev1only[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT], STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.percent);

    const plain = wordsOf('plain');
    assert.equal(plain[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE], STYLE_V2_REV1_DISPLAY_OVERRIDE.block);
    for (const word of [121, 122, 123, 124, 125]) {
      assert.equal(plain[word], 0, `plain: rev1 word ${word} unset`);
    }
    assert.equal(plain[126], 0);
    assert.equal(plain[127], 0);

    // Side rows stay byte-identical when re-encoded (rev1 words add no rows).
    assert.deepEqual(
      Array.from(encodeSideTablesV2(decodeSideTablesV2(encodeSideTablesV2(typedOnly(res.sideTablesV2))))),
      Array.from(encodeSideTablesV2(typedOnly(res.sideTablesV2))),
      'side tables round-trip byte-identically',
    );
  } finally {
    harness.dispose();
  }
});

test('M167 direct builder: resolved textOverflow / verticalAlign produce rev1 words and reject malformed input', () => {
  const ctx = createStyleRecordV2EmitContext({ viewport: VP });
  const words = buildStyleRecordV2FromResolved({ computedBag: baseBag({
    textOverflow: 'ellipsis',
    verticalAlign: '25%',
  }) }, ctx);
  assert.equal(words[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V1);
  assert.equal(words[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE], STYLE_V2_REV1_DISPLAY_OVERRIDE.block, 'fresh legacy record defaults to block display');
  assert.equal(words[STYLE_V2_REV1_WORD.TEXT_OVERFLOW], STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis);
  assert.equal(words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT], STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.percent);
  assert.equal(words[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE], f32bits(25));
  assert.equal(words[STYLE_V2_REV1_WORD.FONT_CHAIN_ID], 0);
  assert.equal(words[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS], 0);
  decodeStyleRecordV2Strict(words, { expectedTransformPctFlags: 0 });

  // Unknown raw effective strings stay unset (fail-closed to 0), never throw.
  const unset = buildStyleRecordV2FromResolved({ computedBag: baseBag({
    textOverflow: 'clip ellipsis',
    verticalAlign: 'calc(1px + 2px)',
  }) }, createStyleRecordV2EmitContext({ viewport: VP }));
  assert.equal(unset[121], 0);
  assert.equal(unset[122], 0);
  assert.equal(unset[123], 0);
  decodeStyleRecordV2Strict(unset, { expectedTransformPctFlags: 0 });

  // Out-of-range legacy display code still throws RangeError (fail-closed).
  assert.throws(
    () => buildStyleRecordV2FromResolved({ computedBag: baseBag({ display: 99 }) }, createStyleRecordV2EmitContext({ viewport: VP })),
    /out of range|displayOverride/,
  );
  assert.throws(
    () => buildStyleRecordV2FromResolved({ record: new Uint32Array(80) }, ctx),
    /legacy v1 record snapshots are unsupported/,
  );
});

test('M167 fail-closed fallback: unrepresentable styles keep getStyleRecordV2Error and strict decoders reject bad rev0/rev1 records', () => {
  const rules = [
    { selector: '.ok', declarations: { display: 'flex', 'text-overflow': 'ellipsis', 'vertical-align': '10%', width: '10px' } },
    { selector: '.nonlinearclip', declarations: { 'clip-path': 'inset(min(10%, 20px))', width: '10px' } },
  ];
  const ok = el('div', { className: 'ok' });
  const bad = el('div', { className: 'nonlinearclip' });
  const root = doc([ok, bad]);
  const harness = createKernelTestHarness(rules);
  try {
    // A non-representable node fails the resolve closed unless allowNodeErrors
    // is requested; with it the node carries a null row plus a recorded error.
    assert.throws(
      () => harness.resolveTree(root, { viewport: VP }),
      (err) => err && err.code === 'STYLE_KERNEL_RESOLVER_NODE_NON_REPRESENTABLE',
      'unrepresentable clip-path fails the resolve closed',
    );
    const res = harness.resolveTree(root, { viewport: VP, allowNodeErrors: true });
    assert.equal(res.nodeErrors.length, 1, 'one typed node error recorded');

    assert.equal(harness.getStyleRecordV2Error(ok), null, 'ok node emits rev1');
    assert.equal(harness.getStyleRecordV2(ok)[0], STYLE_RECORD_V2_SCHEMA_REV_V1);
    assert.equal(harness.getStyleRecordV2(ok)[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE], STYLE_V2_REV1_DISPLAY_OVERRIDE.flex);

    assert.equal(harness.getStyleRecordV2(bad), null, 'unrepresentable node yields null words');
    assert.equal(res.stylesV2.get(bad), null, 'stylesV2 entry null');
    assert.equal(res.styles, null, 'v1 records are never emitted');
    const error = harness.getStyleRecordV2Error(bad);
    assert.ok(error && error.errorCode === 'STYLE_KERNEL_RESOLVER_NODE_NON_REPRESENTABLE', 'typed kernel row error recorded');
    assert.equal(error.code, 1, 'NON_REPRESENTABLE row error code');

    // M136 strict decoder negative controls on the emitted rev1 record: a rev0
    // header with nonzero rev1 words, out-of-range units, non-mask flags and a
    // mismatched expected derivation all reject fail-closed.
    const words = harness.getStyleRecordV2(ok);
    const asRev0 = new Uint32Array(words);
    asRev0[0] = STYLE_RECORD_V2_SCHEMA_REV;
    assert.throws(
      () => decodeStyleRecordV2Strict(asRev0),
      (err) => err.code === 'ReservedWordNonZero',
      'rev0 header with nonzero words 120..127 rejects',
    );
    const badUnit = new Uint32Array(words);
    badUnit[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT] = 7;
    assert.throws(() => decodeStyleRecordV2Strict(badUnit), (err) => err.code === 'InvalidUnit');
    const badFlags = new Uint32Array(words);
    badFlags[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS] = 16;
    assert.throws(() => decodeStyleRecordV2Strict(badFlags), (err) => err.code === 'InvalidTransformPctFlags');
    assert.throws(
      () => decodeStyleRecordV2Strict(words, { expectedTransformPctFlags: 1 }),
      (err) => err.code === 'TransformPctFlagsMismatch',
    );
    const badReserved = new Uint32Array(words);
    badReserved[126] = 1;
    assert.throws(() => decodeStyleRecordV2Strict(badReserved), (err) => err.code === 'ReservedWordNonZero');
  } finally {
    harness.dispose();
  }
});

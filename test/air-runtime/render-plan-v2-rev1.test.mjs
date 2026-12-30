// M151: the render-plan StyleRecord v2 consumer must accept schema rev 1
// records (strictly validated, fail-closed) instead of silently falling back
// to the legacy v1 record. These tests fail if the rev1 acceptance path or the
// v2 side-row consumption behind it regresses. M369 adds schema rev 2: rev2
// rows are accepted on the v2-only path (strict extras validation on words
// 126/127), while the mixed v1-record+v2-words consistency path still accepts
// only rev0/rev1 and falls back to the legacy record for rev2 words.
import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { buildRenderPlan, normalizeStyle } from '../../src/air-runtime/render-plan.mjs';
import {
  DISPLAY,
  STYLE_U32,
  readStyleU32,
} from '../../src/air-contracts/style-contract.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV,
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_V2_ENUM,
  STYLE_V2_REV1_DISPLAY_OVERRIDE,
  STYLE_V2_REV1_TEXT_OVERFLOW,
  STYLE_V2_REV1_TRANSFORM_PCT,
  STYLE_V2_REV1_VERTICAL_ALIGN_UNIT,
  STYLE_V2_REV1_WORD,
  STYLE_V2_REV2_BLEND,
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV2_ISOLATION,
  STYLE_V2_REV2_OUTLINE_STYLE,
  STYLE_V2_REV2_WORD,
  STYLE_V2_WORD,
  decodeStyleRecordV2Strict,
} from '../../src/air-contracts/style-record-v2.mjs';
import { SIDE_TABLE_REF_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { StyleRecordV2NormalizeError } from '../../src/air-runtime/style-record-v2-normalize.mjs';

const VP = { width: 400, height: 300, dpr: 1 };
const LEGACY_DISPLAY_KEYWORDS = [
  'none', 'block', 'inline', 'inline-block', 'flex', 'inline-flex', 'grid', 'inline-grid',
  'contents', 'table', 'inline-table', 'table-row-group', 'table-header-group',
  'table-footer-group', 'table-row', 'table-cell', 'table-column-group', 'table-column',
  'table-caption',
];
const BLOCK_OVERRIDE = STYLE_V2_REV1_DISPLAY_OVERRIDE.block;
const F32_2PX_BITS = new Uint32Array(new Float32Array([2]).buffer)[0];

let nextNodeId = 1;

function el(tagName, className) {
  return {
    nodeType: 1,
    nodeId: nextNodeId++,
    tagName: tagName.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className,
    attributes: {},
    style: {},
    flags: 0,
  };
}

function buildFixture() {
  const card = el('div', 'card');
  const pct = el('div', 'pct');
  const root = el('div', 'root');
  root.childNodes.push(card, pct);
  card.parentNode = root;
  pct.parentNode = root;
  return { root, card, pct };
}

const RULES = [
  {
    selector: '.card',
    declarations: {
      'box-shadow': '2px 3px 4px 1px rgba(0, 0, 0, 0.5)',
      'text-overflow': 'ellipsis',
      'vertical-align': '2px',
    },
  },
  {
    selector: '.pct',
    declarations: {
      transform: 'translate(50%, 25%) rotate(30deg)',
    },
  },
];

function setup() {
  const resolver = new StyleResolver();
  resolver.setRules(RULES);
  const scene = buildFixture();
  const res = resolver.resolveTree(scene.root, { viewport: VP });
  return { resolver, scene, res };
}

function hasV2Meta(style) {
  return Object.getOwnPropertySymbols(style).length > 0;
}

function transformPctFlagsFromRow(row) {
  if (!row || typeof row !== 'object') return 0;
  const tx = Number.isFinite(Number(row.translatePercentX)) ? Number(row.translatePercentX) : 0;
  const ty = Number.isFinite(Number(row.translatePercentY)) ? Number(row.translatePercentY) : 0;
  const cx = Number.isFinite(Number(row.translatePercentCrossX)) ? Number(row.translatePercentCrossX) : 0;
  const cy = Number.isFinite(Number(row.translatePercentCrossY)) ? Number(row.translatePercentCrossY) : 0;
  let flags = 0;
  if (tx !== 0 || cx !== 0) flags |= STYLE_V2_REV1_TRANSFORM_PCT.translateX;
  if (ty !== 0 || cy !== 0) flags |= STYLE_V2_REV1_TRANSFORM_PCT.translateY;
  return flags & STYLE_V2_REV1_TRANSFORM_PCT.mask;
}

function rev1WordsFor(node, res, overrides = {}) {
  const words = new Uint32Array(node.styleRecordV2);
  words[0] = STYLE_RECORD_V2_SCHEMA_REV_V1;
  const legacyDisplayName = LEGACY_DISPLAY_KEYWORDS[readStyleU32(res.styles.get(node), STYLE_U32.DISPLAY)];
  words[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] = legacyDisplayName === undefined
    ? 0
    : (STYLE_V2_REV1_DISPLAY_OVERRIDE[legacyDisplayName] || 0);
  const transformRef = words[SIDE_TABLE_REF_WORD.transforms] >>> 0;
  const row = transformRef > 0 ? res.sideTablesV2.transforms[transformRef - 1] : null;
  words[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS] = row ? transformPctFlagsFromRow(row) : 0;
  for (const [index, value] of Object.entries(overrides)) {
    words[Number(index)] = value >>> 0;
  }
  return words;
}

function rev2WordsFor(node, res, overrides = {}) {
  const words = rev1WordsFor(node, res);
  words[0] = STYLE_RECORD_V2_SCHEMA_REV_V2;
  for (const [index, value] of Object.entries(overrides)) {
    words[Number(index)] = value >>> 0;
  }
  return words;
}

function planWithV2(scene, res, styleOf, extra = {}) {
  return buildRenderPlan({
    root: scene.root,
    styleOf,
    layoutOf: (node) => {
      if (node === scene.root) return { x: 0, y: 0, width: 400, height: 300 };
      return { x: 10, y: 20, width: 100, height: 40 };
    },
    viewport: VP,
    ...extra,
  });
}

function shadowItems(plan) {
  return plan.items.filter((item) => item.role === 'shadow');
}

test('rev1 record is accepted: normalizeStyle keeps v2 meta and consumes v2 side rows (fails on v1 fallback)', () => {
  const { scene, res } = setup();
  const card = scene.card;
  const record = res.styles.get(card);
  const rev1 = rev1WordsFor(card, res, {
    [STYLE_V2_REV1_WORD.TEXT_OVERFLOW]: STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis,
    [STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT]: STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.px,
    [STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE]: F32_2PX_BITS,
  });
  assert.equal(rev1[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE], BLOCK_OVERRIDE);
  assert.equal(decodeStyleRecordV2Strict(rev1, { expectedTransformPctFlags: 0 }).schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V1);

  // Pair the rev1 words with a v1 record but NO legacy side tables / extras:
  // the only way the shadow layers and v2 meta can appear is a consumed rev1
  // v2 context. A rev1 fallback to the legacy path yields no shadow at all.
  const v2Style = normalizeStyle(record, null, null, {
    styleRecordV2: rev1,
    sideTablesV2: res.sideTablesV2,
  });
  const legacyStyle = normalizeStyle(record, null, null, null);
  assert.equal(hasV2Meta(v2Style), true, 'rev1 record keeps the v2 style meta');
  assert.equal(hasV2Meta(legacyStyle), false, 'legacy-only normalization carries no v2 meta');

  const styleOf = (node) => res.styles.get(node) || null;
  const v2Plan = planWithV2(scene, res, styleOf, {
    sideTables: null,
    styleRecordV2Of: (node, pseudo) => (node === card && !pseudo ? rev1 : null),
    styleRecordV2SideTables: res.sideTablesV2,
  });
  const legacyPlan = planWithV2(scene, res, styleOf, { sideTables: null });
  assert.equal(shadowItems(legacyPlan).length, 0, 'legacy path without side tables paints no shadow');
  const shadows = shadowItems(v2Plan);
  assert.equal(shadows.length, 1, 'rev1 record drives the v2 shadows row');
  assert.equal(shadows[0].nodeId, card.nodeId);
  assert.equal(shadows[0].extra[0], 4, 'shadow blur comes from the v2 shadows row');
});

test('rev1 record agrees with the legacy record: parity normalization and plan', () => {
  const { resolver, scene, res } = setup();
  for (const node of [scene.card, scene.pct]) {
    const record = res.styles.get(node);
    const extras = resolver.getBoxExtras(node);
    const rev1 = rev1WordsFor(node, res);
    const legacy = normalizeStyle(record, res.sideTables, extras);
    const withRev1 = normalizeStyle(record, res.sideTables, extras, {
      styleRecordV2: rev1,
      sideTablesV2: res.sideTablesV2,
    });
    assert.deepEqual(withRev1, legacy, `${node.className}: rev1 normalization equals legacy`);
    assert.equal(hasV2Meta(withRev1), true, `${node.className}: rev1 v2 context accepted`);
  }
});

test('rev1 zero-overlay record (migrated rev0 payload) is accepted when the transforms row needs no flags', () => {
  const { scene, res } = setup();
  const card = scene.card;
  // M167 emits schema rev 1 by default, so recover the legacy rev0 payload
  // by zeroing the rev1 overlay words before migrating it to rev1.
  const rev1 = new Uint32Array(card.styleRecordV2);
  for (let word = STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE; word < 128; word += 1) rev1[word] = 0;
  rev1[0] = STYLE_RECORD_V2_SCHEMA_REV_V1;
  for (let word = STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE; word < 128; word += 1) assert.equal(rev1[word], 0);
  const style = normalizeStyle(res.styles.get(card), null, null, {
    styleRecordV2: rev1,
    sideTablesV2: res.sideTablesV2,
  });
  assert.equal(hasV2Meta(style), true, 'zero-overlay rev1 record is accepted');
  const plan = planWithV2(scene, res, (node) => res.styles.get(node) || null, {
    sideTables: null,
    styleRecordV2Of: (node, pseudo) => (node === card && !pseudo ? rev1 : null),
    styleRecordV2SideTables: res.sideTablesV2,
  });
  const shadows = shadowItems(plan);
  assert.equal(shadows.length, 1, 'zero-overlay rev1 still consumes the v2 shadows row');
  assert.equal(shadows[0].extra[0], 4);
});

test('invalid rev1 / rev0 records fail closed to the legacy record', () => {
  const { scene, res } = setup();
  const card = scene.card;
  const pct = scene.pct;
  const record = res.styles.get(card);
  const recordPct = res.styles.get(pct);
  const validCard = rev1WordsFor(card, res);
  assert.equal(hasV2Meta(normalizeStyle(record, null, null, { styleRecordV2: validCard, sideTablesV2: res.sideTablesV2 })), true);

  const badCases = [];
  const addCase = (label, sourceNode, sourceRecord, mutate, extras = null) => {
    const base = sourceNode === card ? validCard : rev1WordsFor(sourceNode, res);
    const words = new Uint32Array(base);
    mutate(words);
    badCases.push({ label, node: sourceNode, record: sourceRecord, words, extras });
  };
  addCase('unsupported schema rev 3', card, record, (w) => { w[0] = 3; });
  addCase('rev1 reserved word 126 nonzero', card, record, (w) => { w[126] = 1; });
  addCase('rev1 reserved word 127 nonzero', card, record, (w) => { w[127] = 1; });
  addCase('rev1 displayOverride out of range', card, record, (w) => { w[120] = 22; });
  addCase('rev1 textOverflow out of range', card, record, (w) => { w[121] = 3; });
  addCase('rev1 verticalAlign unit out of range', card, record, (w) => { w[122] = 7; });
  addCase('rev1 verticalAlign unit 0 with nonzero value', card, record, (w) => {
    w[122] = 0;
    w[123] = F32_2PX_BITS;
  });
  addCase('rev1 verticalAlign non-finite f32 value', card, record, (w) => {
    w[122] = STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.px;
    w[123] = 0x7fc00000;
  });
  addCase('rev1 transformPctFlags outside mask', card, record, (w) => { w[125] = 16; });
  addCase('rev1 transformPctFlags disagrees with transforms row', pct, recordPct, (w) => {
    w[125] = STYLE_V2_REV1_TRANSFORM_PCT.translateX;
  });
  addCase('rev1 displayOverride disagrees with legacy display', card, record, (w) => {
    w[120] = STYLE_V2_REV1_DISPLAY_OVERRIDE.flex;
  });
  addCase('rev1 textOverflow disagrees with extras', card, record, (w) => {
    w[121] = STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis;
  }, { textOverflow: 'clip' });
  // Rev0 records must keep words 120..127 zero (strict rev0 validation).
  addCase('rev0 reserved word 120 nonzero', card, record, (w) => {
    w[0] = STYLE_RECORD_V2_SCHEMA_REV;
    w[120] = 1;
  });

  for (const entry of badCases) {
    const legacy = normalizeStyle(entry.record, null, entry.extras, null);
    let style;
    assert.doesNotThrow(() => {
      style = normalizeStyle(entry.record, null, entry.extras, {
        styleRecordV2: entry.words,
        sideTablesV2: res.sideTablesV2,
      });
    }, `${entry.label}: invalid record must not throw`);
    assert.equal(hasV2Meta(style), false, `${entry.label}: rejected record falls back to legacy`);
    assert.deepEqual(style, legacy, `${entry.label}: legacy normalization wins`);
  }

  // Positive control for the transforms row cross-check: the pct node's
  // derived flags match its row, so it stays accepted.
  const pctRev1 = rev1WordsFor(pct, res);
  assert.equal(pctRev1[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS], 3);
  const pctStyle = normalizeStyle(recordPct, null, null, {
    styleRecordV2: pctRev1,
    sideTablesV2: res.sideTablesV2,
  });
  assert.equal(hasV2Meta(pctStyle), true, 'matching transforms-row flags keep rev1 accepted');
});

test('rev1 textOverflow cross-check normalizes extras shapes like the consumer (P2-4)', () => {
  const { scene, res } = setup();
  const card = scene.card;
  const record = res.styles.get(card);
  const rev1 = rev1WordsFor(card, res, {
    [STYLE_V2_REV1_WORD.TEXT_OVERFLOW]: STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis,
  });
  const acceptedExtras = [
    ['bare keyword', { textOverflow: 'ellipsis' }],
    ['!important keyword', { textOverflow: 'ELLIPSIS !important' }],
    ['cssText string', { textOverflow: 'text-overflow: ellipsis;' }],
    ['object shape', { textOverflow: { textOverflow: 'ellipsis' } }],
    ['nested cssText object', { textOverflow: { cssText: 'text-overflow: ELLIPSIS !important;' } }],
    ['extras cssText field', { cssText: 'text-overflow: ellipsis;' }],
  ];
  for (const [label, extras] of acceptedExtras) {
    const style = normalizeStyle(record, null, extras, {
      styleRecordV2: rev1,
      sideTablesV2: res.sideTablesV2,
    });
    assert.equal(hasV2Meta(style), true, `${label}: valid rev1 record keeps v2 meta`);
    assert.equal(style.textOverflow, 'ellipsis', `${label}: consumer parses textOverflow`);
    assert.deepEqual(style, normalizeStyle(record, null, extras, null), `${label}: rev1 normalization equals legacy`);
  }

  // Plan-level: with validated extras the rev1 record still consumes the v2 shadows row.
  const plan = planWithV2(scene, res, (node) => res.styles.get(node) || null, {
    sideTables: null,
    boxExtrasOf: (node) => (node === card ? { textOverflow: 'ELLIPSIS !important' } : null),
    styleRecordV2Of: (node, pseudo) => (node === card && !pseudo ? rev1 : null),
    styleRecordV2SideTables: res.sideTablesV2,
  });
  const shadows = shadowItems(plan);
  assert.equal(shadows.length, 1, '!important extras keep the rev1 record on the v2 path');
  assert.equal(shadows[0].extra[0], 4);

  const rejectedExtras = [
    ['bare clip', { textOverflow: 'clip' }],
    ['!important clip', { textOverflow: 'CLIP !important' }],
    ['cssText clip', { textOverflow: 'text-overflow: clip;' }],
    ['object clip', { textOverflow: { textOverflow: 'clip' } }],
    ['extras cssText clip', { cssText: 'text-overflow: clip;' }],
  ];
  for (const [label, extras] of rejectedExtras) {
    const style = normalizeStyle(record, null, extras, {
      styleRecordV2: rev1,
      sideTablesV2: res.sideTablesV2,
    });
    assert.equal(hasV2Meta(style), false, `${label}: contradictory textOverflow rejects the rev1 record`);
    assert.deepEqual(style, normalizeStyle(record, null, extras, null), `${label}: legacy normalization wins`);
  }
});

test('M369 rev2 rows: v2-only path accepts schema rev 2 with strict extras validation; mixed v1+v2 path stays rev0/rev1', () => {
  const { scene, res } = setup();
  const card = scene.card;
  const record = res.styles.get(card);
  const rev2 = rev2WordsFor(card, res);
  assert.equal(rev2[STYLE_V2_WORD.SCHEMA_REV], STYLE_RECORD_V2_SCHEMA_REV_V2);
  assert.equal(
    decodeStyleRecordV2Strict(rev2, { expectedTransformPctFlags: 0 }).schemaRev,
    STYLE_RECORD_V2_SCHEMA_REV_V2,
  );

  // v2-only: rev2 accepted and keeps v2 meta; a zero-extras rev2 row equals rev1.
  const rev1 = rev1WordsFor(card, res);
  const v2OnlyRev2 = normalizeStyle(null, null, null, { styleRecordV2: rev2, sideTablesV2: res.sideTablesV2 });
  const v2OnlyRev1 = normalizeStyle(null, null, null, { styleRecordV2: rev1, sideTablesV2: res.sideTablesV2 });
  assert.equal(hasV2Meta(v2OnlyRev2), true, 'v2-only rev2 keeps v2 meta');
  assert.deepEqual(v2OnlyRev2, v2OnlyRev1, 'zero-extras rev2 normalizes like rev1');

  // Mixed v1 record + v2 words: the consistency validator only knows rev0/rev1,
  // so rev2 words fall back to the legacy record (staged wiring).
  const mixed = normalizeStyle(record, null, null, { styleRecordV2: rev2, sideTablesV2: res.sideTablesV2 });
  assert.equal(hasV2Meta(mixed), false, 'mixed path falls back to legacy for rev2 words');
  assert.deepEqual(mixed, normalizeStyle(record, null, null, null));

  // Valid rev2 extras payload is accepted on the v2-only path and strict-decodes.
  const flags = (
    STYLE_V2_REV2_BLEND.multiply
    | (STYLE_V2_REV2_ISOLATION.isolate << STYLE_V2_REV2_FLAG.ISOLATION_SHIFT)
    | STYLE_V2_REV2_FLAG.SELECTION_STYLE_BIT
    | (STYLE_V2_REV2_OUTLINE_STYLE.solid << STYLE_V2_REV2_FLAG.OUTLINE_STYLE_SHIFT)
    | STYLE_V2_REV2_FLAG.OUTLINE_WIDTH_PRESENT_BIT
  ) >>> 0;
  const extrasRow = rev2WordsFor(card, res, {
    [STYLE_V2_REV2_WORD.EXTRAS_FLAGS]: flags,
    [STYLE_V2_REV2_WORD.EXTRAS_REF]: 0,
  });
  const decoded = decodeStyleRecordV2Strict(extrasRow);
  assert.equal(decoded.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V2);
  assert.equal(decoded.mixBlendModeKeyword, 'multiply');
  assert.equal(decoded.isolationKeyword, 'isolate');
  assert.equal(decoded.selectionStyle, true);
  assert.equal(decoded.outlineStyleKeyword, 'solid');
  assert.equal(decoded.outlineWidthPresent, true);
  const extrasStyle = normalizeStyle(null, null, null, {
    styleRecordV2: extrasRow,
    sideTablesV2: res.sideTablesV2,
  });
  assert.equal(hasV2Meta(extrasStyle), true, 'rev2 extras row accepted on the v2-only path');

  // Strict negatives: invalid rev2 flags/refs fail closed typed on the v2-only path.
  const expectRev2Neg = (mutate, causeCode, field, label) => {
    const words = rev2WordsFor(card, res);
    mutate(words);
    const err = expectV2Typed(
      () => normalizeStyle(null, null, null, { styleRecordV2: words, sideTablesV2: res.sideTablesV2 }),
      'INVALID_STYLE_RECORD_V2',
      label,
    );
    assert.equal(err.causeCode, causeCode, `${label}: causeCode`);
    assert.equal(err.field, field, `${label}: field`);
  };
  expectRev2Neg(
    (w) => { w[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = 1 << 20; },
    'InvalidExtrasFlags',
    'extrasFlags',
    'rev2 reserved extras flag bit',
  );
  expectRev2Neg(
    (w) => { w[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = 17; },
    'InvalidEnum',
    'mixBlendMode',
    'rev2 mixBlendMode 17',
  );
  expectRev2Neg(
    (w) => { w[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = 2 << STYLE_V2_REV2_FLAG.ISOLATION_SHIFT; },
    'InvalidEnum',
    'isolation',
    'rev2 isolation 2',
  );
  expectRev2Neg(
    (w) => { w[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = 10 << STYLE_V2_REV2_FLAG.OUTLINE_STYLE_SHIFT; },
    'InvalidEnum',
    'outlineStyle',
    'rev2 outlineStyle 10',
  );
  expectRev2Neg(
    (w) => { w[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = STYLE_V2_REV2_FLAG.TEXT_GRADIENT_BIT; },
    'ExtrasRefMismatch',
    'textGradient',
    'rev2 textGradient presence without ref',
  );
  expectRev2Neg(
    (w) => { w[STYLE_V2_REV2_WORD.EXTRAS_REF] = 1; },
    'ExtrasRefMismatch',
    'textGradient',
    'rev2 textGradient ref without presence bit',
  );
});

function expectV2Typed(fn, code, label) {
  let error = null;
  try {
    fn();
  } catch (err) {
    error = err;
  }
  assert.ok(error, `${label}: expected typed throw, got none`);
  assert.ok(error instanceof StyleRecordV2NormalizeError, `${label}: expected StyleRecordV2NormalizeError, got ${error && error.name}`);
  assert.equal(error.code, code, `${label}: error code (${error.message})`);
  return error;
}

test('M308 v2-only rev1 (record=null): displayOverride/textOverflow/side rows decode, rev0 accepted', () => {
  const { resolver, scene, res } = setup();
  const card = scene.card;
  const record = res.styles.get(card);
  const rev1 = rev1WordsFor(card, res, {
    [STYLE_V2_REV1_WORD.TEXT_OVERFLOW]: STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis,
    [STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT]: STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.px,
    [STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE]: F32_2PX_BITS,
  });
  const v2Only = normalizeStyle(null, null, null, {
    styleRecordV2: rev1,
    sideTablesV2: res.sideTablesV2,
  });
  assert.equal(hasV2Meta(v2Only), true, 'v2-only rev1 keeps v2 meta');
  assert.equal(v2Only.display, DISPLAY.BLOCK, 'display from rev1 displayOverride/word');
  assert.equal(v2Only.textOverflow, 'ellipsis', 'textOverflow decoded from rev1 word 121');
  assert.equal(v2Only.textShadowRef.length, 0, 'text-shadow half empty for box-only shadow');
  const meta = v2Only[Object.getOwnPropertySymbols(v2Only)[0]];
  assert.equal(meta.shadow.boxLayers.length, 1, 'v2 shadows row drives box shadows');
  assert.equal(meta.shadow.boxLayers[0].blur, 4);

  // Raw-row form equals the explicit-context form.
  const rawRow = normalizeStyle(rev1, null, null, { words: rev1, sideTablesV2: res.sideTablesV2 });
  assert.deepEqual(rawRow, v2Only, 'raw v2 row rev1 equals null-raw form');

  // The legacy oracle agrees on every field except textOverflow: the v1
  // record oracle only carries text-overflow through extras, while the v2-only
  // path decodes it from rev1 word 121.
  const legacy = normalizeStyle(record, res.sideTables, resolver.getBoxExtras(card));
  const { textOverflow: _v2TextOverflow, ...v2Rest } = v2Only;
  const { textOverflow: _legacyTextOverflow, ...legacyRest } = legacy;
  assert.deepEqual(v2Rest, legacyRest, 'v2-only rev1 equals the legacy oracle outside textOverflow');

  // Table-internal display: layout word is `block`, rev1 displayOverride wins.
  const tableCell = new Uint32Array(rev1);
  tableCell[STYLE_V2_WORD.DISPLAY] = STYLE_V2_ENUM.display.block;
  tableCell[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] = 21; // STYLE_V2_REV1_DISPLAY_OVERRIDE['table-cell']
  const tableCellStyle = normalizeStyle(null, null, null, {
    styleRecordV2: tableCell,
    sideTablesV2: res.sideTablesV2,
  });
  assert.equal(tableCellStyle.display, DISPLAY.TABLE_CELL, 'rev1 displayOverride carries table-cell');
  assert.equal(tableCellStyle.textOverflow, 'ellipsis');

  // Rev0 (zeroed 120..127) is accepted by the v2-only path: no textOverflow,
  // display from word 1, same side-row output.
  const rev0 = new Uint32Array(rev1);
  rev0[STYLE_RECORD_V2_SCHEMA_REV] = STYLE_RECORD_V2_SCHEMA_REV;
  for (let word = STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE; word < 128; word += 1) rev0[word] = 0;
  const rev0Style = normalizeStyle(null, null, null, {
    styleRecordV2: rev0,
    sideTablesV2: res.sideTablesV2,
  });
  assert.equal(hasV2Meta(rev0Style), true, 'rev0 v2-only keeps v2 meta');
  assert.equal(rev0Style.textOverflow, null, 'rev0 carries no textOverflow overlay');
  assert.equal(rev0Style.display, DISPLAY.BLOCK);
  const { textOverflow: _rev0TextOverflow, ...rev0Rest } = rev0Style;
  assert.deepEqual(rev0Rest, v2Rest, 'rev0 and rev1-only-overlay fields agree outside textOverflow');

  // Plan: styleOf returning the rev1 v2 row drives the v2 shadows row without
  // any provider or v1 side tables.
  const v2Plan = planWithV2(scene, res, (node) => {
    if (node === card) return rev1;
    return node && node.styleRecordV2 ? node.styleRecordV2 : null;
  }, {
    sideTables: null,
    styleRecordV2SideTables: res.sideTablesV2,
  });
  const v2Shadows = shadowItems(v2Plan);
  assert.equal(v2Shadows.length, 1, 'rev1 raw-row plan emits the v2 shadow');
  assert.equal(v2Shadows[0].nodeId, card.nodeId);
  assert.equal(v2Shadows[0].extra[0], 4, 'shadow blur from the v2 shadows row');
});

test('M308 v2-only rev0/rev1/rev2 invalid rows fail closed typed (no legacy/default fallback)', () => {
  const { scene, res } = setup();
  const card = scene.card;
  const pct = scene.pct;
  const validCard = rev1WordsFor(card, res);
  const tables = res.sideTablesV2;
  const run = (words) => normalizeStyle(null, null, null, { styleRecordV2: words, sideTablesV2: tables });

  // Valid rev2 control: a schema rev 2 row is accepted on the v2-only path.
  assert.equal(hasV2Meta(run(rev2WordsFor(card, res))), true, 'valid rev2 row accepted');

  let err = expectV2Typed(
    () => run((() => { const w = new Uint32Array(validCard); w[0] = 3; return w; })()),
    'INVALID_STYLE_RECORD_V2',
    'unsupported rev 3',
  );
  assert.equal(err.causeCode, 'UnsupportedSchemaRev');
  err = expectV2Typed(
    () => run((() => { const w = new Uint32Array(validCard); w[126] = 1; return w; })()),
    'INVALID_STYLE_RECORD_V2',
    'rev1 reserved word 126',
  );
  assert.equal(err.causeCode, 'ReservedWordNonZero');
  err = expectV2Typed(
    () => run((() => {
      const w = new Uint32Array(validCard);
      w[STYLE_V2_REV1_WORD.TEXT_OVERFLOW] = 3;
      return w;
    })()),
    'INVALID_STYLE_RECORD_V2',
    'rev1 textOverflow out of range',
  );
  assert.equal(err.causeCode, 'InvalidEnum');
  err = expectV2Typed(
    () => run((() => {
      const w = new Uint32Array(validCard);
      w[STYLE_V2_REV1_WORD.DISPLAY_OVERRIDE] = 22;
      return w;
    })()),
    'INVALID_STYLE_RECORD_V2',
    'rev1 displayOverride out of range',
  );
  assert.equal(err.causeCode, 'InvalidEnum');
  err = expectV2Typed(
    () => run((() => {
      const w = new Uint32Array(rev1WordsFor(pct, res));
      w[STYLE_V2_REV1_WORD.TRANSFORM_PCT_FLAGS] = 0;
      return w;
    })()),
    'INVALID_STYLE_RECORD_V2',
    'rev1 transformPctFlags disagrees with transforms row',
  );
  assert.equal(err.causeCode, 'TransformPctFlagsMismatch');
  // Raw-row form takes the same path.
  expectV2Typed(
    () => {
      const w = new Uint32Array(validCard);
      w[0] = 3;
      return normalizeStyle(w, null, null, { words: w, tables });
    },
    'INVALID_STYLE_RECORD_V2',
    'raw-row unsupported rev 3',
  );
});

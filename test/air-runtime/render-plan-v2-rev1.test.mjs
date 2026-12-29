// M151: the render-plan StyleRecord v2 consumer must accept schema rev 1
// records (strictly validated, fail-closed) instead of silently falling back
// to the legacy v1 record. These tests fail if the rev1 acceptance path or the
// v2 side-row consumption behind it regresses.
import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { buildRenderPlan, normalizeStyle } from '../../src/air-runtime/render-plan.mjs';
import {
  STYLE_U32,
  readStyleU32,
} from '../../src/air-contracts/style-contract.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV,
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_V2_REV1_DISPLAY_OVERRIDE,
  STYLE_V2_REV1_TEXT_OVERFLOW,
  STYLE_V2_REV1_TRANSFORM_PCT,
  STYLE_V2_REV1_VERTICAL_ALIGN_UNIT,
  STYLE_V2_REV1_WORD,
  decodeStyleRecordV2Strict,
} from '../../src/air-contracts/style-record-v2.mjs';
import { SIDE_TABLE_REF_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';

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
  addCase('unsupported schema rev 2', card, record, (w) => { w[0] = 2; });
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

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  HIT1_AUX_NONE,
  HIT1_NODE_STRIDE_U32,
  HIT1_STYLE_STRIDE_U32,
  packHit1,
  readHitStyleExclusion,
} from '../../src/air-input/hit1-pack.mjs';
import { DISPLAY, POSITION } from '../../src/air-contracts/style-contract.mjs';
import {
  STYLE_RECORD_V2_SCHEMA_REV,
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_RECORD_V2_SCHEMA_REV_V3,
  STYLE_V2_ENUM,
  STYLE_V2_REV1_DISPLAY_OVERRIDE,
  decodeStyleRecordV2Strict,
} from '../../src/air-contracts/style-record-v2.mjs';
import { createStyleCoreAdapter } from '../../src/air-style/style-core-adapter.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { doc, el } from '../air-style/helpers.mjs';
import { encodeTree, elementNodeIndices } from '../air-style-kernel/tree-encode.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const STATUS_OK = 0;

function loadCore() {
  const bytes = readFileSync(CORE_WASM_URL);
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes));
  return instance.exports;
}

function layoutOf(node) {
  return node._rect || null;
}

function packDoc(docNode) {
  return packHit1(docNode, { getLayoutOf: layoutOf });
}

function styleRowOfNode(packed, nodeIndex) {
  const nodeOffset = packed.words[5];
  const styleRowIndex = packed.words[nodeOffset + nodeIndex * HIT1_NODE_STRIDE_U32 + 4] >>> 0;
  assert.notEqual(styleRowIndex, HIT1_AUX_NONE, 'node row must reference a packed style row');
  const base = packed.words[9] + styleRowIndex * HIT1_STYLE_STRIDE_U32;
  return packed.words.subarray(base, base + HIT1_STYLE_STRIDE_U32);
}

function buildApr1(rules) {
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
        media: rule.media === undefined ? null : rule.media,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

function stageHitScene(ex, words) {
  const ptr = ex.air_hit_input_ensure(words.length * 4);
  assert.notEqual(ptr, 0, 'air_hit_input_ensure must allocate staging');
  new Uint32Array(ex.memory.buffer, ptr, words.length).set(words);
  return ptr;
}

function hitAt(ex, handle, x, y, flags = 0) {
  const status = ex.air_hit_test(handle, x, y, flags);
  assert.equal(status, STATUS_OK, 'air_hit_test must succeed');
  const count = ex.air_hit_hit_count(handle);
  const ptr = ex.air_hit_hits_ptr(handle);
  return count > 0 ? Array.from(new Uint32Array(ex.memory.buffer, ptr, count)) : [];
}

// Producer side: real dist style kernel emits StyleRecord v2 rows (rev1/rev2/
// rev3) for elements with varied display/position declarations. Packed HIT1
// rows must carry the same display word (1) / position word (2) / rev1
// override word (120) as the producer, downcast to rev1, and roundtrip decode.
const PRODUCER_CASES = [
  {
    label: 'rev1 block relative',
    schemaRev: 1,
    cls: 'rev1-block',
    declarations: { display: 'block', position: 'relative' },
    emittedRev: STYLE_RECORD_V2_SCHEMA_REV_V1,
    displayKeyword: 'block',
    displayWord: STYLE_V2_ENUM.display.block,
    positionWord: STYLE_V2_ENUM.position.relative,
  },
  {
    label: 'rev2 flex with mix-blend/isolation extras',
    schemaRev: 2,
    cls: 'rev2-flex-blend',
    declarations: { display: 'flex', 'mix-blend-mode': 'multiply', isolation: 'isolate' },
    emittedRev: STYLE_RECORD_V2_SCHEMA_REV_V2,
    displayKeyword: 'flex',
    displayWord: STYLE_V2_ENUM.display.flex,
    positionWord: STYLE_V2_ENUM.position.static,
  },
  {
    label: 'rev3 grid with background-clip:text',
    schemaRev: 3,
    cls: 'rev3-grid-clip',
    declarations: { display: 'grid', 'background-clip': 'text', position: 'fixed' },
    emittedRev: STYLE_RECORD_V2_SCHEMA_REV_V3,
    displayKeyword: 'grid',
    displayWord: STYLE_V2_ENUM.display.grid,
    positionWord: STYLE_V2_ENUM.position.fixed,
  },
  {
    label: 'rev2 table-row degrades base word to block and keeps word 120 table-row',
    schemaRev: 2,
    cls: 'rev2-table-row',
    declarations: { display: 'table-row', isolation: 'isolate' },
    emittedRev: STYLE_RECORD_V2_SCHEMA_REV_V2,
    displayKeyword: 'table-row',
    displayWord: STYLE_V2_ENUM.display.block,
    positionWord: STYLE_V2_ENUM.position.static,
  },
  {
    label: 'rev2 table-cell base word 13 vs override code 21',
    schemaRev: 2,
    cls: 'rev2-table-cell',
    declarations: { display: 'table-cell', isolation: 'isolate' },
    emittedRev: STYLE_RECORD_V2_SCHEMA_REV_V2,
    displayKeyword: 'table-cell',
    displayWord: STYLE_V2_ENUM.display['table-cell'],
    positionWord: STYLE_V2_ENUM.position.static,
  },
  {
    label: 'rev1 inline-block absolute',
    schemaRev: 1,
    cls: 'rev1-inline-block',
    declarations: { display: 'inline-block', position: 'absolute' },
    emittedRev: STYLE_RECORD_V2_SCHEMA_REV_V1,
    displayKeyword: 'inline-block',
    displayWord: STYLE_V2_ENUM.display['inline-block'],
    positionWord: STYLE_V2_ENUM.position.absolute,
  },
  {
    // The style kernel's cascade DISPLAY_MAP has no flow-root entry, so the
    // producer degrades it to block in both word 1 and word 120; the hit pack
    // row must mirror the producer verbatim.
    label: 'rev2 flow-root with isolation (producer degrades to block)',
    schemaRev: 2,
    cls: 'rev2-flow-root',
    declarations: { display: 'flow-root', isolation: 'isolate' },
    emittedRev: STYLE_RECORD_V2_SCHEMA_REV_V2,
    displayKeyword: 'block',
    displayWord: STYLE_V2_ENUM.display.block,
    positionWord: STYLE_V2_ENUM.position.static,
  },
];

function kernelRowFor(styleAdapter, item) {
  const target = el('div', { className: item.cls });
  const other = el('div', { className: 'plain-other' });
  const root = doc([target, other]);
  const treeBytes = encodeTree(root, {
    viewport: { width: 800, height: 600 },
    schemaRev: item.schemaRev,
  });
  const out = styleAdapter.resolve({
    rules: buildApr1([{ selector: `.${item.cls}`, declarations: item.declarations }]),
    tree: treeBytes,
    options: { allowNodeErrors: true },
  });
  assert.equal(out.status, 0, `${item.label}: style kernel resolve status`);
  assert.deepEqual(out.nodeErrors, [], `${item.label}: no node errors`);
  const entries = elementNodeIndices(root);
  const targetEntry = entries.find((e) => e.node === target);
  assert.ok(targetEntry, `${item.label}: target present in AST1 node order`);
  return { root, target, other, producerRow: new Uint32Array(out.records[targetEntry.index]) };
}

test('rev1/rev2/rev3 producer rows pack to rev1 with matching display/position codes and roundtrip decode', () => {
  const ex = loadCore();
  assert.equal(ex.air_core_abi_version(), 5);
  const styleAdapter = createStyleCoreAdapter({
    exports: ex,
    memory: ex.memory,
    capabilities: ex.air_core_capabilities(),
  });

  for (const item of PRODUCER_CASES) {
    const { target, other, producerRow } = kernelRowFor(styleAdapter, item);
    assert.equal(producerRow[0], item.emittedRev, `${item.label}: producer emits rev${item.emittedRev}`);
    assert.equal(producerRow[1], item.displayWord, `${item.label}: producer word 1 display code`);
    assert.equal(producerRow[2], item.positionWord, `${item.label}: producer word 2 position code`);
    assert.equal(
      producerRow[120],
      STYLE_V2_REV1_DISPLAY_OVERRIDE[item.displayKeyword],
      `${item.label}: producer word 120 displayOverride`,
    );

    target.nodeType = 1;
    other.nodeType = 1;
    target.styleRecordV2 = producerRow;
    target._rect = { x: 10, y: 10, width: 50, height: 50 };
    other._rect = { x: 200, y: 10, width: 50, height: 50 };
    const docNode = { nodeType: 9, childNodes: [target, other] };
    const snapshot = Array.from(producerRow);

    const packed = packDoc(docNode);
    assert.deepEqual(Array.from(producerRow), snapshot, `${item.label}: producer row not mutated`);

    const packedRow = styleRowOfNode(packed, packed.nodes.indexOf(target));
    assert.notEqual(packedRow.buffer, producerRow.buffer, `${item.label}: packed row is a private copy`);
    assert.equal(packedRow[0], STYLE_RECORD_V2_SCHEMA_REV_V1, `${item.label}: packed row downcast to rev1`);
    assert.equal(packedRow[1], item.displayWord, `${item.label}: packed word 1 keeps V2 display code`);
    assert.equal(packedRow[2], item.positionWord, `${item.label}: packed word 2 keeps V2 position code`);
    assert.equal(packedRow[120], producerRow[120], `${item.label}: packed word 120 keeps displayOverride`);
    for (let i = 1; i < 120; i += 1) {
      assert.equal(packedRow[i], producerRow[i], `${item.label}: word ${i} matches producer verbatim`);
    }
    for (let i = 120; i <= 125; i += 1) {
      assert.equal(packedRow[i], producerRow[i], `${item.label}: rev1 word ${i} matches producer verbatim`);
    }
    assert.equal(packedRow[126], 0, `${item.label}: rev2/rev3 extras word 126 zeroed`);
    assert.equal(packedRow[127], 0, `${item.label}: rev2/rev3 extras word 127 zeroed`);

    const decodeOpts = { expectedTransformPctFlags: producerRow[125] };
    const producerDecoded = decodeStyleRecordV2Strict(producerRow, decodeOpts);
    const packedDecoded = decodeStyleRecordV2Strict(packedRow, decodeOpts);
    assert.equal(packedDecoded.schemaRev, STYLE_RECORD_V2_SCHEMA_REV_V1);
    assert.equal(packedDecoded.displayOverride, producerDecoded.displayOverride);
    assert.equal(packedDecoded.displayOverride, STYLE_V2_REV1_DISPLAY_OVERRIDE[item.displayKeyword]);
    assert.equal(packedDecoded.displayOverrideKeyword, item.displayKeyword);
    assert.equal(packedDecoded.textOverflow, producerDecoded.textOverflow);
    assert.equal(packedDecoded.verticalAlign.unit, producerDecoded.verticalAlign.unit);
    assert.equal(packedDecoded.verticalAlign.valueBits, producerDecoded.verticalAlign.valueBits);
    assert.equal(packedDecoded.fontChainId, producerDecoded.fontChainId);
    assert.equal(packedDecoded.transformPctFlags, producerDecoded.transformPctFlags);
    assert.equal(packedDecoded.extrasFlags, 0);
    assert.equal(packedDecoded.mixBlendMode, 0);
    assert.equal(packedDecoded.isolation, 0);
    assert.equal(packedDecoded.backgroundClipText, false);

    const producerExclusion = readHitStyleExclusion(producerRow);
    const packedExclusion = readHitStyleExclusion(packedRow);
    assert.deepEqual(packedExclusion, producerExclusion, `${item.label}: exclusion facts match producer`);
    assert.equal(producerExclusion.displayNone, item.displayKeyword === 'none');
  }

  const noneCase = PRODUCER_CASES.find((item) => item.displayKeyword === 'none');
  assert.equal(noneCase, undefined, 'display:none is covered by the rev1 none case below');
});

test('display:none rev1 producer row packs and stays excluded with rev1 schema', () => {
  const ex = loadCore();
  const styleAdapter = createStyleCoreAdapter({
    exports: ex,
    memory: ex.memory,
    capabilities: ex.air_core_capabilities(),
  });
  const item = {
    label: 'rev1 none',
    schemaRev: 1,
    cls: 'rev1-none',
    declarations: { display: 'none' },
    emittedRev: STYLE_RECORD_V2_SCHEMA_REV_V1,
    displayKeyword: 'none',
    displayWord: STYLE_V2_ENUM.display.none,
    positionWord: STYLE_V2_ENUM.position.static,
  };
  const { target, other, producerRow } = kernelRowFor(styleAdapter, item);
  assert.equal(producerRow[0], STYLE_RECORD_V2_SCHEMA_REV_V1);
  assert.equal(producerRow[1], STYLE_V2_ENUM.display.none);
  assert.equal(producerRow[120], STYLE_V2_REV1_DISPLAY_OVERRIDE.none);

  target.nodeType = 1;
  other.nodeType = 1;
  target.styleRecordV2 = producerRow;
  target._rect = { x: 10, y: 10, width: 50, height: 50 };
  other._rect = { x: 200, y: 10, width: 50, height: 50 };
  const packed = packDoc({ nodeType: 9, childNodes: [target, other] });
  const packedRow = styleRowOfNode(packed, packed.nodes.indexOf(target));
  assert.equal(packedRow[0], STYLE_RECORD_V2_SCHEMA_REV_V1);
  assert.equal(packedRow[1], STYLE_V2_ENUM.display.none);
  assert.equal(packedRow[120], STYLE_V2_REV1_DISPLAY_OVERRIDE.none);
  assert.deepEqual(readHitStyleExclusion(packedRow), { displayNone: true, visibilityHidden: false });
  const decoded = decodeStyleRecordV2Strict(packedRow, { expectedTransformPctFlags: packedRow[125] });
  assert.equal(decoded.displayOverrideKeyword, 'none');
});

test('packed rev1/rev2/rev3 rows pass the real hit kernel with display override semantics', () => {
  const ex = loadCore();
  const styleAdapter = createStyleCoreAdapter({
    exports: ex,
    memory: ex.memory,
    capabilities: ex.air_core_capabilities(),
  });

  // rev2 flex (word 120 override 5): hit kernel display_flex_grid exception.
  const flexCase = PRODUCER_CASES.find((item) => item.cls === 'rev2-flex-blend');
  // rev2 table-row: base word 1 is block (2); override 14 is table-row, which
  // must NOT be treated as a flex/grid override.
  const rowCase = PRODUCER_CASES.find((item) => item.cls === 'rev2-table-row');
  // rev3 grid (override 7): flex/grid exception.
  const gridCase = PRODUCER_CASES.find((item) => item.cls === 'rev3-grid-clip');
  assert.ok(flexCase && rowCase && gridCase);

  const nodes = [];
  const rects = [
    { x: 10, y: 10, width: 50, height: 50 },
    { x: 100, y: 10, width: 50, height: 50 },
    { x: 200, y: 10, width: 50, height: 50 },
  ];
  const items = [flexCase, rowCase, gridCase];
  for (let i = 0; i < items.length; i += 1) {
    const { target, producerRow } = kernelRowFor(styleAdapter, items[i]);
    target.nodeType = 1;
    target.styleRecordV2 = producerRow;
    target._rect = rects[i];
    nodes.push(target);
  }
  const docNode = { nodeType: 9, childNodes: nodes };
  const packed = packDoc(docNode);
  for (let i = 0; i < nodes.length; i += 1) {
    const packedRow = styleRowOfNode(packed, packed.nodes.indexOf(nodes[i]));
    assert.equal(packedRow[0], STYLE_RECORD_V2_SCHEMA_REV_V1, `node ${i} packed as rev1`);
    assert.equal(packedRow[126], 0);
    assert.equal(packedRow[127], 0);
  }

  const handle = ex.air_hit_session_new();
  assert.notEqual(handle, 0);
  try {
    const ptr = stageHitScene(ex, packed.words);
    const status = ex.air_hit_set_scene(handle, ptr, packed.words.length);
    assert.equal(status, STATUS_OK, `air_hit_set_scene must accept downcast rows, got ${status}`);
    assert.deepEqual(hitAt(ex, handle, 20, 20), [packed.nodes.indexOf(nodes[0])]);
    assert.deepEqual(hitAt(ex, handle, 110, 20), [packed.nodes.indexOf(nodes[1])]);
    assert.deepEqual(hitAt(ex, handle, 210, 20), [packed.nodes.indexOf(nodes[2])]);
    assert.deepEqual(hitAt(ex, handle, 75, 20), [], 'gap between boxes misses');
    assert.deepEqual(hitAt(ex, handle, 5, 5), [], 'outside misses');
  } finally {
    ex.air_hit_session_free(handle);
  }
});

test('plain style display/position values pack onto STYLE_V2_ENUM base codes and roundtrip decode as rev0', () => {
  const nodes = [];
  const expectations = [];

  const addPlain = (style, expected) => {
    const index = nodes.length;
    const node = {
      nodeType: 1,
      tagName: 'DIV',
      childNodes: [],
      style,
      _rect: { x: index * 20, y: 0, width: 10, height: 10 },
    };
    nodes.push(node);
    expectations.push({ node, style, expected });
  };

  const displayEnumRows = [
    [DISPLAY.NONE, STYLE_V2_ENUM.display.none],
    [DISPLAY.BLOCK, STYLE_V2_ENUM.display.block],
    [DISPLAY.INLINE, STYLE_V2_ENUM.display.inline],
    [DISPLAY.INLINE_BLOCK, STYLE_V2_ENUM.display['inline-block']],
    [DISPLAY.FLEX, STYLE_V2_ENUM.display.flex],
    [DISPLAY.INLINE_FLEX, STYLE_V2_ENUM.display['inline-flex']],
    [DISPLAY.GRID, STYLE_V2_ENUM.display.grid],
    [DISPLAY.INLINE_GRID, STYLE_V2_ENUM.display['inline-grid']],
    [DISPLAY.CONTENTS, STYLE_V2_ENUM.display.contents],
    [DISPLAY.TABLE, STYLE_V2_ENUM.display.table],
    [DISPLAY.INLINE_TABLE, STYLE_V2_ENUM.display['inline-table']],
    [DISPLAY.TABLE_ROW_GROUP, STYLE_V2_ENUM.display.table],
    [DISPLAY.TABLE_HEADER_GROUP, STYLE_V2_ENUM.display.table],
    [DISPLAY.TABLE_FOOTER_GROUP, STYLE_V2_ENUM.display.table],
    [DISPLAY.TABLE_ROW, STYLE_V2_ENUM.display.table],
    [DISPLAY.TABLE_CELL, STYLE_V2_ENUM.display['table-cell']],
    [DISPLAY.TABLE_COLUMN_GROUP, STYLE_V2_ENUM.display.table],
    [DISPLAY.TABLE_COLUMN, STYLE_V2_ENUM.display.table],
    [DISPLAY.TABLE_CAPTION, STYLE_V2_ENUM.display.table],
  ];
  for (const [enumValue, expectedCode] of displayEnumRows) {
    addPlain({ display: enumValue }, { display: expectedCode, position: 0 });
  }
  for (const [keyword, code] of Object.entries(STYLE_V2_ENUM.display)) {
    addPlain({ display: keyword }, { display: code, position: 0 });
  }
  for (const [keyword, code] of Object.entries(STYLE_V2_ENUM.position)) {
    addPlain({ position: keyword }, { display: 0, position: code });
  }
  const positionEnumRows = [
    [POSITION.STATIC, STYLE_V2_ENUM.position.static],
    [POSITION.RELATIVE, STYLE_V2_ENUM.position.relative],
    [POSITION.ABSOLUTE, STYLE_V2_ENUM.position.absolute],
    [POSITION.FIXED, STYLE_V2_ENUM.position.fixed],
    [POSITION.STICKY, STYLE_V2_ENUM.position.sticky],
  ];
  for (const [enumValue, expectedCode] of positionEnumRows) {
    addPlain({ position: enumValue }, { display: 0, position: expectedCode });
  }
  addPlain({ display: '', position: '' }, { display: 0, position: 0 });
  addPlain({ display: 99, position: 99 }, { display: STYLE_V2_ENUM.display.block, position: 0 });
  addPlain({ display: 1.5, position: 1.5 }, { display: STYLE_V2_ENUM.display.block, position: 0 });
  addPlain({ display: -1, position: -1 }, { display: STYLE_V2_ENUM.display.block, position: 0 });
  addPlain({ display: 19, position: 9 }, { display: STYLE_V2_ENUM.display.block, position: 0 });
  addPlain({ display: 'bogus', position: 'bogus' }, { display: STYLE_V2_ENUM.display.block, position: 0 });

  const packed = packDoc({ nodeType: 9, childNodes: nodes });
  for (const { node, style, expected } of expectations) {
    const label = JSON.stringify(style);
    const row = styleRowOfNode(packed, packed.nodes.indexOf(node));
    assert.equal(row[0], STYLE_RECORD_V2_SCHEMA_REV, `${label}: plain style packs as rev0`);
    assert.equal(row[1], expected.display, `${label}: display word`);
    assert.equal(row[2], expected.position, `${label}: position word`);
    for (let i = 120; i < HIT1_STYLE_STRIDE_U32; i += 1) {
      assert.equal(row[i], 0, `${label}: rev0 reserved word ${i} stays zero`);
    }
    const decoded = decodeStyleRecordV2Strict(row, { expectedTransformPctFlags: 0 });
    assert.equal(decoded.schemaRev, STYLE_RECORD_V2_SCHEMA_REV);
    assert.equal(decoded.displayOverride, 0);
    assert.equal(decoded.displayOverrideKeyword, null);
    const exclusion = readHitStyleExclusion(row);
    assert.equal(exclusion.displayNone, expected.display === STYLE_V2_ENUM.display.none);
    assert.equal(exclusion.visibilityHidden, false);
  }

  assert.deepEqual(readHitStyleExclusion({ display: DISPLAY.NONE }), {
    displayNone: true,
    visibilityHidden: false,
  });
  assert.deepEqual(readHitStyleExclusion({ display: 'none' }), {
    displayNone: true,
    visibilityHidden: false,
  });
  assert.deepEqual(readHitStyleExclusion({ display: DISPLAY.TABLE_CELL }), {
    displayNone: false,
    visibilityHidden: false,
  });
});

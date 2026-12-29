/**
 * M236: audit-style-kernel gridTracks side-table emission and env() support.
 *
 * Covers:
 *   - grid track lists (`grid-template-columns/rows`, `grid-auto-rows/columns`,
 *     `grid-auto-flow`, `grid-column/row/area/template` shorthands, grid-line
 *     placements, line names, repeat/minmax/fit-content/fr/calc tracks) with
 *     full 128-word record + side-table parity against the JS resolver/emitter;
 *   - UST1 gridTracks extension wire format (axis 1/2/3, autoFlow bits,
 *     placement GridLine records, autoColumns/autoRows track lists, explicit
 *     flags, field mask 0x07 / 0x0f / 0x1f) and byte equality against the JS
 *     `encodeUst1` encoder with the 5-category merged string pool
 *     (`gridLineNames` appended after properties);
 *   - env(safe-area-inset-*) resolution from the AST1 safe-area header block
 *     (`TREE_FLAG_SAFE_AREA_INSETS` + four f64 insets), env() fallbacks,
 *     nested fallbacks, calc()/var() expansions, camelCase/underscore names;
 *   - unknown env names without a fallback fail closed (error 2, zeroed row)
 *     while unreferenced custom properties stay error 0;
 *   - emit-time side-table evaluations mirror the JS emitter's viewport
 *     (safe-area insets dropped -> 0px) for clip-path / object-position /
 *     gradient center / background-position / grid calc tracks.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules, decodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { STYLE_V2_SIDE_REF, STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { SIDE_TABLE_KIND, SIDE_TABLE_REF_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { encodeUst1, decodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import {
  STYLE_V2_PAINT_WORD,
  createStyleRecordV2EmitContext,
  emitStyleRecordV2ForNode,
  getStyleRecordV2Interner,
} from '../../src/air-style/style-record-v2-emit.mjs';
import { doc, el } from '../air-style/helpers.mjs';
import { encodeTree, elementNodeIndices, TREE_FLAG_SAFE_AREA_INSETS } from './tree-encode.mjs';
import { runKernel } from './wasm.mjs';

const VIEWPORT = { width: 1000, height: 800 };
const INSETS = Object.freeze({ top: 47, right: 5, bottom: 34, left: 2 });

function rulesToApr1(rules) {
  const tableRules = rules.map((rule, index) => {
    const ast = parseSelectorList(rule.selector);
    const declarations = Object.entries(rule.declarations).map(([prop, value]) => ({
      prop,
      value: String(value),
      important: false,
    }));
    return {
      selector: ast,
      declarations,
      media: rule.media === undefined ? null : rule.media,
      specificity: ast.specificity,
      order: index,
    };
  });
  return encodePrecompiledRules({ version: 1, rules: tableRules });
}

function tablesWithPools(tables) {
  const interner = getStyleRecordV2Interner(tables);
  return {
    ...tables,
    resources: [...interner.resources.keys()],
    fontFamilies: [...interner.fontFamilies.keys()],
    keyframes: [...interner.keyframes.keys()],
    properties: [...interner.properties.keys()],
    gridLineNames: [...interner.gridLineNames.keys()],
  };
}

function f32RoundDeep(value) {
  if (typeof value === 'number') {
    const rounded = Math.fround(value);
    return rounded === 0 ? 0 : rounded;
  }
  if (Array.isArray(value)) return value.map(f32RoundDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = f32RoundDeep(value[key]);
    return out;
  }
  return value;
}

function rev0Projection(words) {
  const projected = new Uint32Array(words);
  projected[0] = 0;
  for (let word = 120; word < 128; word += 1) projected[word] = 0;
  return projected;
}

// Mirrors the Rust UST1 conversion with the M236 fifth `gridLineNames`
// category appended after `properties`: one deduplicated string pool and
// every gridTracks track nameId / GridLine name remapped to a StringId.
function toUst1EncodeInput(tablesWithPools) {
  const tables = {};
  for (const kind of SIDE_TABLE_KIND) tables[kind] = JSON.parse(JSON.stringify(tablesWithPools[kind]));
  const strings = [];
  const globalId = new Map();
  const categoryMaps = {};
  const categories = [
    ['resources', tablesWithPools.resources],
    ['fontFamilies', tablesWithPools.fontFamilies],
    ['keyframes', tablesWithPools.keyframes],
    ['properties', tablesWithPools.properties],
    ['gridLineNames', tablesWithPools.gridLineNames],
  ];
  for (const [name, pool] of categories) {
    const map = [0];
    for (const value of pool) {
      let id = globalId.get(value);
      if (id === undefined) {
        strings.push(value);
        id = strings.length;
        globalId.set(value, id);
      }
      map.push(id);
    }
    categoryMaps[name] = map;
  }
  for (const row of tables.images) row.resourceId = categoryMaps.resources[row.resourceId];
  for (const kind of ['filters', 'backdropFilters']) {
    for (const row of tables[kind]) {
      for (const step of row.steps) step.resourceId = categoryMaps.resources[step.resourceId];
    }
  }
  for (const row of tables.textExtras) row.fontFamilyId = categoryMaps.fontFamilies[row.fontFamilyId];
  for (const row of tables.animations) {
    for (const entry of row.entries) {
      entry.keyframesRef = categoryMaps.keyframes[entry.keyframesRef];
      entry.propertyId = categoryMaps.properties[entry.propertyId];
    }
  }
  const remapTrack = (node) => {
    node.nameIds = node.nameIds.map((id) => categoryMaps.gridLineNames[id]);
    if (node.min) remapTrack(node.min);
    if (node.max) remapTrack(node.max);
    if (node.fitValue) remapTrack(node.fitValue);
    for (const child of node.tracks) remapTrack(child);
  };
  for (const row of tables.gridTracks) {
    for (const node of row.tracks) remapTrack(node);
    for (const node of row.columnTracks || []) remapTrack(node);
    for (const node of row.rowTracks || []) remapTrack(node);
    for (const node of row.autoColumns || []) remapTrack(node);
    for (const node of row.autoRows || []) remapTrack(node);
    for (const key of ['columnStart', 'columnEnd', 'rowStart', 'rowEnd']) {
      if (row[key]) row[key].name = categoryMaps.gridLineNames[row[key].name];
    }
  }
  return { tables, strings };
}

async function runParity(rules, options = {}) {
  const viewport = options.viewport || VIEWPORT;
  const treeOptions = { viewport };
  if (options.safeAreaInsets) treeOptions.safeAreaInsets = options.safeAreaInsets;
  const rulesBytes = rulesToApr1(rules);
  const nodes = rules.map((rule) => el('div', { className: rule.selector.slice(1) }));
  const root = doc(nodes);
  const resolver = new StyleResolver();
  resolver.setRules(decodePrecompiledRules(rulesBytes).rules);
  const jsViewport = options.safeAreaInsets
    ? { ...viewport, safeAreaInsets: options.safeAreaInsets }
    : viewport;
  resolver.resolveTree(root, { viewport: jsViewport });
  const context = createStyleRecordV2EmitContext({ viewport: jsViewport });
  const jsRecords = new Map();
  for (const { node } of elementNodeIndices(root)) {
    const words = emitStyleRecordV2ForNode(resolver, node, {
      viewport: jsViewport,
      context,
    });
    assert.ok(words instanceof Uint32Array, `JS emitter must return a record for .${node.className}`);
    jsRecords.set(node.className, rev0Projection(words));
  }
  const treeBytes = encodeTree(root, treeOptions);
  const run = await runKernel(rulesBytes, treeBytes);
  assert.equal(run.status, 0);
  assert.equal(run.treeStatus, 0);
  const byClass = new Map();
  for (const { node, index } of elementNodeIndices(root)) byClass.set(node.className, index);
  return { run, root, jsRecords, byClass, tables: tablesWithPools(context.tables) };
}

function assertRecordParity(run, jsRecords, byClass) {
  for (const [cls, index] of byClass) {
    assert.equal(run.errors[index], 0, `.${cls} resolves with error 0`);
    assert.deepEqual(
      Array.from(run.records[index]),
      Array.from(jsRecords.get(cls)),
      `.${cls} record parity`,
    );
  }
}

const GRID_RULES = [
  { selector: '.g-cols', declarations: { display: 'grid', 'grid-template-columns': '1fr 1fr' } },
  { selector: '.g-rows', declarations: { display: 'grid', 'grid-template-rows': '1fr 2fr' } },
  {
    selector: '.g-both',
    declarations: {
      display: 'grid',
      'grid-template-columns': '100px 1fr',
      'grid-template-rows': '50px auto',
    },
  },
  {
    selector: '.g-auto',
    declarations: { 'grid-auto-rows': 'minmax(10px, 1fr)', 'grid-auto-columns': '50px 2fr' },
  },
  {
    selector: '.g-af',
    declarations: { display: 'grid', 'grid-template-columns': '1fr', 'grid-auto-flow': 'column dense' },
  },
  {
    selector: '.g-lines',
    declarations: {
      display: 'grid',
      'grid-template-columns': '1fr',
      'grid-column-start': 'header',
      'grid-column-end': 'span 2 header',
      'grid-row-start': '2',
      'grid-row-end': 'span 3',
    },
  },
  {
    selector: '.g-names',
    declarations: {
      display: 'grid',
      'grid-template-columns': '[col-a] 1fr [col-b] 2fr [col-c]',
      'grid-template-rows': '[row-a] 10px [row-b]',
      'grid-column-start': 'main',
      'grid-row-end': 'span row-a',
    },
  },
  {
    selector: '.g-repeat',
    declarations: {
      display: 'grid',
      'grid-template-columns': 'repeat(2, 10px 20px) repeat(auto-fill, minmax(40px, 1fr))',
    },
  },
  {
    selector: '.g-fit',
    declarations: {
      display: 'grid',
      'grid-template-columns': 'fit-content(10px) minmax(min-content, max-content) min-content max-content auto',
    },
  },
  {
    selector: '.g-calc',
    declarations: {
      display: 'grid',
      'grid-template-columns': 'calc(10% + 2px) calc(10px + 5px) 2em',
    },
  },
  {
    selector: '.g-env',
    declarations: {
      display: 'grid',
      'grid-template-columns': 'calc(10px + env(safe-area-inset-left)) 1fr',
    },
  },
  {
    selector: '.g-env-bare',
    declarations: { display: 'grid', 'grid-template-columns': 'env(safe-area-inset-left) 1fr' },
  },
  {
    selector: '.g-bad',
    declarations: {
      display: 'grid',
      'grid-template-columns': 'subgrid 1fr',
      'grid-auto-flow': 'bogus',
      'grid-column-start': '0',
    },
  },
  {
    selector: '.g-line-sh',
    declarations: {
      display: 'grid',
      'grid-template-rows': '1fr',
      'grid-template-columns': '2fr',
      'grid-column': 'header',
      'grid-row': '1 / 3',
      'grid-area': 'a / b / c / d',
    },
  },
  { selector: '.g-inline', declarations: { display: 'inline-grid', 'grid-template-columns': '1fr' } },
  { selector: '.g-template-sh', declarations: { 'grid-template': '10px 20px / 1fr 2fr' } },
  {
    selector: '.g-defaults',
    declarations: {
      display: 'grid',
      'grid-template-columns': '1fr',
      'grid-auto-flow': 'row',
      'grid-auto-columns': 'auto',
      'grid-auto-rows': 'auto',
      'grid-column-start': 'auto',
      'grid-row-end': 'auto',
    },
  },
];

test('M236 gridTracks parity: track lists, placements, auto tracks, flags and line names match JS records + side tables', async () => {
  const { run, jsRecords, byClass, tables } = await runParity(GRID_RULES);
  assertRecordParity(run, jsRecords, byClass);
  const expectedTables = f32RoundDeep(tables);
  assert.deepEqual(run.sideTables, expectedTables);
  assert.deepEqual(
    run.sideTables.gridLineNames,
    ['header', 'col-a', 'col-b', 'col-c', 'row-a', 'row-b', 'main', 'b', 'd', 'a', 'c'],
    'gridLineNames pool preserves insertion order across base tracks, placements and auto tracks',
  );

  // Spot checks on semantic gridTracks rows (independent of JS-derived diff).
  const rows = run.sideTables.gridTracks;
  const refOf = (cls) => run.records[byClass.get(cls)][SIDE_TABLE_REF_WORD.gridTracks];
  assert.equal(refOf('g-cols'), 1, 'columns-only row id');
  assert.equal(rows[0].axis, 1);
  assert.deepEqual(rows[0].tracks.map((t) => [t.kind, t.unit, t.value]), [[3, 0, 1], [3, 0, 1]]);
  assert.deepEqual(rows[0].columnTracks, []);
  assert.deepEqual(rows[0].rowTracks, []);
  assert.equal('flags' in rows[0], false, 'CSS-initial grid row carries no extension payload');
  assert.equal(rows[1].axis, 2, 'rows-only row');
  assert.equal(rows[2].axis, 3, 'both-axes row');
  assert.equal(rows[2].columnTracks.length, 2);
  assert.equal(rows[2].rowTracks.length, 2);

  // Extension payload: autoFlow bits, placement lines, auto tracks, flags.
  const afRow = rows[refOf('g-af') - 1];
  assert.equal(afRow.autoFlow, 6, 'column dense = COLUMN|DENSE');
  assert.equal(afRow.flags, 1, 'explicit flag');
  const linesRow = rows[refOf('g-lines') - 1];
  assert.deepEqual(linesRow.columnStart, { kind: 3, value: 1, name: 1 });
  assert.deepEqual(linesRow.columnEnd, { kind: 4, value: 2, name: 1 });
  assert.deepEqual(linesRow.rowStart, { kind: 1, value: 2, name: 0 });
  assert.deepEqual(linesRow.rowEnd, { kind: 2, value: 3, name: 0 });
  assert.equal(linesRow.flags, 1);
  assert.equal('autoFlow' in linesRow, false, 'CSS-initial autoFlow omitted');
  const namesRow = rows[refOf('g-names') - 1];
  assert.equal(namesRow.axis, 3);
  assert.deepEqual(namesRow.tracks.map((t) => t.kind), [9, 3, 9, 3, 9]);
  assert.deepEqual(namesRow.tracks[0].nameIds, [2]);
  assert.equal(namesRow.columnStart.name, 7);
  assert.equal(namesRow.rowEnd.kind, 4);
  assert.equal(namesRow.rowEnd.name, 5);
  // Repeat / fit-content / minmax / fr / calc track nodes.
  assert.ok(refOf('g-repeat') > 0, 'fixed repeat + auto-fill repeat track list parses');
  const repeatRow = rows[refOf('g-repeat') - 1];
  assert.equal(repeatRow.tracks[0].kind, 8);
  assert.equal(repeatRow.tracks[0].countKind, 1);
  assert.equal(repeatRow.tracks[0].count, 2);
  assert.deepEqual(repeatRow.tracks[0].tracks.map((t) => [t.kind, t.value]), [[2, 10], [2, 20]]);
  assert.equal(repeatRow.tracks[1].kind, 8);
  assert.equal(repeatRow.tracks[1].countKind, 2, 'auto-fill repeat kind');
  assert.equal(repeatRow.tracks[1].tracks[0].kind, 6, 'minmax inside auto-fill repeat');
  const fitRow = rows[refOf('g-fit') - 1];
  assert.deepEqual(
    fitRow.tracks.map((t) => t.kind),
    [7, 6, 4, 5, 1],
  );
  assert.equal(fitRow.tracks[0].fitValue.kind, 2);
  assert.equal(fitRow.tracks[0].fitValue.value, 10);
  const calcRow = rows[refOf('g-calc') - 1];
  assert.deepEqual(calcRow.tracks[0], {
    kind: 2,
    unit: 8,
    value: 10,
    pxTerm: 2,
    countKind: 0,
    count: 0,
    min: null,
    max: null,
    fitValue: null,
    tracks: [],
    nameIds: [],
  });
  assert.equal(calcRow.tracks[1].unit, 1);
  assert.equal(calcRow.tracks[1].value, 15);
  assert.equal(calcRow.tracks[2].unit, 3, 'em length unit');
  assert.equal(calcRow.tracks[2].value,2);
  // Defaults: CSS-initial autoFlow/lines/auto tracks emit no extension payload.
  const defaultsRow = rows[refOf('g-defaults') - 1];
  assert.equal('flags' in defaultsRow, false);
  assert.equal('autoFlow' in defaultsRow, false);
  assert.equal('autoColumns' in defaultsRow, false);
  assert.equal('autoRows' in defaultsRow, false);
  // env() bare in a track list is not a grid math function in JS -> fallback
  // to an empty template (no row, ref 0); calc() with env() resolves with the
  // JS emitter's zero-inset viewport (10px).
  assert.equal(refOf('g-env-bare'), 0, 'bare env track list falls back like JS');
  const envRow = rows[refOf('g-env') - 1];
  assert.equal(envRow.tracks[0].unit, 1);
  assert.equal(envRow.tracks[0].value, 10, 'emit-time env insets are 0 like the JS emitter');
  // Invalid values are dropped like JS (no row, ref 0).
  assert.equal(refOf('g-bad'), 0);
  // Shorthands expand into longhands (grid-column/row/area/template).
  assert.equal(refOf('g-line-sh') > 0, true);
  assert.equal(refOf('g-template-sh') > 0, true);
  assert.equal(rows[refOf('g-template-sh') - 1].axis, 3);

  // UST1 wire bytes equal the JS encoder for the same f32 rows + 5-category
  // merged string pool (validates field masks 0x07/0x0f/0x1f and wire order).
  const jsInput = toUst1EncodeInput(expectedTables);
  const jsEncoded = encodeUst1(
    { tables: jsInput.tables, strings: jsInput.strings, styleCount: 0 },
    { canonical: false },
  );
  assert.deepEqual(Array.from(run.sideBytes), Array.from(jsEncoded));
});

test('M236 gridTracks UST1 field mask derives autoColumns/autoRows payload bits', async () => {
  const rules = [
    {
      selector: '.g-base',
      declarations: { display: 'grid', 'grid-template-columns': '1fr' },
    },
    {
      selector: '.g-autocols',
      declarations: {
        display: 'grid',
        'grid-template-columns': '1fr',
        'grid-auto-columns': '40px',
      },
    },
    {
      selector: '.g-autorows',
      declarations: {
        display: 'grid',
        'grid-template-columns': '1fr',
        'grid-auto-rows': '20px',
      },
    },
    {
      selector: '.g-both',
      declarations: {
        display: 'grid',
        'grid-template-columns': '1fr',
        'grid-auto-columns': '40px',
        'grid-auto-rows': '20px',
      },
    },
  ];
  const { run } = await runParity(rules);
  const decoded = decodeUst1(run.sideBytes);
  const masks = decoded.directory[7];
  assert.equal(masks.fieldMaskLo, 0x1f, 'autoColumns + autoRows payload bits set');
  assert.equal(run.sideTables.gridTracks.length, 4);
  assert.equal(run.sideTables.gridTracks[0].flags, undefined, 'base row has no explicit flag');
  assert.deepEqual(run.sideTables.gridTracks[1].autoColumns[0], {
    kind: 2,
    unit: 1,
    value: 40,
    countKind: 0,
    count: 0,
    min: null,
    max: null,
    fitValue: null,
    tracks: [],
    nameIds: [],
  });
  assert.equal('autoRows' in run.sideTables.gridTracks[1], false);
  assert.equal(run.sideTables.gridTracks[2].autoRows[0].value, 20);
  assert.equal('autoColumns' in run.sideTables.gridTracks[2], false);
  assert.equal(run.sideTables.gridTracks[3].autoColumns[0].value, 40);
  assert.equal(run.sideTables.gridTracks[3].autoRows[0].value, 20);

  // Base-only table keeps the canonical base mask 0x07.
  const baseOnly = await runParity([rules[0]]);
  const baseDecoded = decodeUst1(baseOnly.run.sideBytes);
  assert.equal(baseDecoded.directory[7].fieldMaskLo, 0x07, 'no auto payload -> base mask 0x07');
});

const ENV_RULES = [
  { selector: '.e-pad', declarations: { 'padding-left': 'calc(10px + env(safe-area-inset-left))' } },
  { selector: '.e-fb', declarations: { 'padding-left': 'env(unknown-var, 12px)' } },
  { selector: '.e-width', declarations: { width: 'env(safe-area-inset-top)' } },
  { selector: '.e-width-pct', declarations: { width: 'calc(50% + env(safe-area-inset-left))' } },
  { selector: '.e-left', declarations: { left: 'env(safe-area-inset-left)' } },
  { selector: '.e-filter', declarations: { filter: 'blur(env(safe-area-inset-left))' } },
  { selector: '.e-filter-calc', declarations: { filter: 'blur(calc(5px + env(safe-area-inset-left)))' } },
  { selector: '.e-shadow', declarations: { 'box-shadow': '1px 1px calc(5px + env(safe-area-inset-left))' } },
  { selector: '.e-transform', declarations: { transform: 'translateX(calc(5px + env(safe-area-inset-left)))' } },
  { selector: '.e-clip', declarations: { 'clip-path': 'inset(calc(5px + env(safe-area-inset-left)))' } },
  { selector: '.e-objpos', declarations: { 'object-position': 'calc(10px + env(safe-area-inset-left)) 25%' } },
  { selector: '.e-radius', declarations: { 'border-radius': 'calc(4px + env(safe-area-inset-left))' } },
  { selector: '.e-letter', declarations: { 'letter-spacing': 'env(unknown-var, 2px)' } },
  { selector: '.e-font', declarations: { 'font-size': 'calc(5px + env(safe-area-inset-left))' } },
  { selector: '.e-lh', declarations: { 'line-height': 'calc(5px + env(safe-area-inset-left))' } },
  { selector: '.e-gap', declarations: { display: 'grid', gap: 'calc(5px + env(safe-area-inset-left))' } },
  { selector: '.e-flex', declarations: { 'flex-basis': 'calc(5px + env(safe-area-inset-left))' } },
  { selector: '.e-border', declarations: { 'border-width': 'env(unknown-var, 2px)' } },
  { selector: '.e-nested', declarations: { 'padding-left': 'env(unknown-a, env(safe-area-inset-top, 7px))' } },
  { selector: '.e-var', declarations: { '--x': 'env(safe-area-inset-left)', 'padding-left': 'var(--x)' } },
  {
    selector: '.e-var-fb',
    declarations: { '--env-pad': 'env(unknown-var, 12px)', 'padding-left': 'var(--env-pad)' },
  },
  { selector: '.e-camel', declarations: { 'padding-left': 'env(safeAreaInsetLeft)' } },
  {
    selector: '.e-bgpos',
    declarations: {
      'background-image': 'linear-gradient(red, blue)',
      'background-position': 'left calc(1px + env(safe-area-inset-left)) top',
    },
  },
  {
    selector: '.e-bggrad',
    declarations: {
      'background-image': 'radial-gradient(circle at calc(10px + env(safe-area-inset-left)) 20%, red, blue)',
    },
  },
  {
    selector: '.e-bgsize',
    declarations: {
      'background-image': 'linear-gradient(red, blue)',
      'background-size': 'calc(10% + env(safe-area-inset-left)) 20%',
    },
  },
  { selector: '.e-backdrop', declarations: { 'backdrop-filter': 'blur(env(safe-area-inset-left))' } },
  { selector: '.e-color-fb', declarations: { color: 'env(unknown-var, red)' } },
  { selector: '.e-gap-bare', declarations: { display: 'grid', gap: 'env(unknown-var, 8px)' } },
  { selector: '.e-shadow-bare', declarations: { 'box-shadow': '1px 1px env(safe-area-inset-left)' } },
  { selector: '.e-unused', declarations: { '--x': 'env(unknown-var, 12px)', color: '#ff0000' } },
];

test('M236 env() parity with AST1 safe-area insets: resolve-time vs emit-time semantics match JS', async () => {
  // e-bgsize throws in the JS emitter (error 1: percentage calc with env has
  // no rev-0 numeric slot); split it out so the remaining nodes compare.
  const rules = ENV_RULES.filter((r) => r.selector !== '.e-bgsize');
  const { run, jsRecords, byClass, tables } = await runParity(rules, {
    safeAreaInsets: INSETS,
  });
  assertRecordParity(run, jsRecords, byClass);
  const expectedTables = f32RoundDeep(tables);
  if (expectedTables.gridLineNames.length === 0) delete expectedTables.gridLineNames;
  assert.deepEqual(run.sideTables, expectedTables);

  const bits = (v) => new Uint32Array(new Float32Array([v]).buffer)[0];
  const at = (cls) => run.records[byClass.get(cls)];
  // Resolve-time insets: left = 2, top = 47.
  assert.equal(at('e-pad')[STYLE_V2_WORD.PADDING_LEFT_VALUE], bits(12));
  assert.equal(at('e-fb')[STYLE_V2_WORD.PADDING_LEFT_VALUE], bits(12));
  assert.equal(at('e-width')[STYLE_V2_WORD.WIDTH_UNIT], 1);
  assert.equal(at('e-width')[STYLE_V2_WORD.WIDTH_VALUE], bits(47));
  assert.equal(at('e-width-pct')[STYLE_V2_WORD.WIDTH_VALUE], bits(502), '50% of 1000 + 2');
  assert.equal(at('e-left')[STYLE_V2_WORD.LEFT_VALUE], bits(2));
  assert.equal(at('e-camel')[STYLE_V2_WORD.PADDING_LEFT_VALUE], bits(2), 'camelCase env name');
  assert.equal(at('e-var')[STYLE_V2_WORD.PADDING_LEFT_VALUE], bits(2));
  assert.equal(at('e-var-fb')[STYLE_V2_WORD.PADDING_LEFT_VALUE], bits(12));
  assert.equal(at('e-nested')[STYLE_V2_WORD.PADDING_LEFT_VALUE], bits(47));
  assert.equal(at('e-font')[STYLE_V2_WORD.FONT_SIZE_VALUE], bits(7));
  assert.equal(at('e-lh')[STYLE_V2_WORD.LINE_HEIGHT_VALUE], bits(7));
  assert.equal(at('e-flex')[STYLE_V2_WORD.FLEX_BASIS_VALUE], bits(7));
  assert.equal(at('e-radius')[STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_LEFT], bits(6));
  assert.equal(at('e-letter')[STYLE_V2_PAINT_WORD.LETTER_SPACING], bits(2));
  assert.equal(at('e-border')[STYLE_V2_WORD.BORDER_TOP_WIDTH_VALUE], bits(2));
  assert.equal(at('e-gap')[STYLE_V2_WORD.ROW_GAP_VALUE], bits(7));
  // Resolve-time filter / shadow / transform use the tree insets.
  const filterRow = run.sideTables.filters[at('e-filter')[STYLE_V2_SIDE_REF.filterChainId] - 1];
  assert.equal(filterRow.steps[0].value, 2, 'blur(env(safe-area-inset-left)) = 2px');
  const shadowRow = run.sideTables.shadows[at('e-shadow')[STYLE_V2_SIDE_REF.shadowTableId] - 1];
  assert.equal(shadowRow.layers[0].blur, 7, 'shadow blur 5px + 2px');
  const transformRow = run.sideTables.transforms[at('e-transform')[STYLE_V2_SIDE_REF.transformTableId] - 1];
  assert.equal(transformRow.matrix[4], 7, 'translateX 5px + 2px');
  // Emit-time side rows drop the insets like the JS emitter viewport: 0px.
  const clipRow = run.sideTables.clipShapes[at('e-clip')[STYLE_V2_SIDE_REF.clipShapeId] - 1];
  assert.equal(clipRow.insetTop.value, 5, 'clip inset calc(5px + 0px)');
  assert.ok(
    run.sideTables.images.some((row) => row.objectPositionX.value === 10 && row.objectPositionY.value === 25),
    'object-position calc(10px + 0px) 25%',
  );
  assert.ok(
    run.sideTables.gradients.some((g) => g.center.x.value === 10 && g.center.y.value === 20),
    'gradient center calc(10px + 0px) 20%',
  );
  assert.ok(
    run.sideTables.backgroundLayers.some((row) =>
      row.layers.some((layer) => layer.positionX.kind === 3 && layer.positionX.value === 1)),
    'background-position edge offset calc(1px + 0px)',
  );
  // JS-dropped declarations stay dropped (no kernel-only values).
  assert.equal(at('e-color-fb')[STYLE_V2_PAINT_WORD.COLOR_R], 0, 'color env() dropped like JS');
  assert.equal(at('e-gap-bare')[STYLE_V2_WORD.ROW_GAP_VALUE], 0, 'bare env gap dropped like JS');
  assert.equal(at('e-shadow-bare')[STYLE_V2_SIDE_REF.shadowTableId], 0, 'bare env shadow dropped like JS');
  assert.equal(at('e-unused')[STYLE_V2_PAINT_WORD.COLOR_R], 0x3f800000, 'unreferenced custom env stays error 0');

  // Background-size percentage calc with env() fails closed (error 1) like
  // the JS emitter's RangeError (which throws before recording).
  const bgRule = ENV_RULES.find((r) => r.selector === '.e-bgsize');
  const bgRulesBytes = rulesToApr1([bgRule]);
  const bgRoot = doc([el('div', { className: 'e-bgsize' })]);
  const bgRun = await runKernel(
    bgRulesBytes,
    encodeTree(bgRoot, { viewport: VIEWPORT, safeAreaInsets: INSETS }),
  );
  assert.equal(bgRun.errors[1], 1, 'bg-size env percentage calc -> error 1');
  assert.ok(bgRun.records[1].every((w) => w === 0));
});

test('M236 env() without safe-area header block defaults to 0px (desktop) and AST1 layout stays backward-compatible', async () => {
  const rules = [{ selector: '.e-width', declarations: { width: 'env(safe-area-inset-top)' } }];
  const root = doc([el('div', { className: 'e-width' })]);
  const legacyBytes = encodeTree(root, { viewport: VIEWPORT });
  const insetBytes = encodeTree(root, { viewport: VIEWPORT, safeAreaInsets: INSETS });
  assert.equal(insetBytes.length, legacyBytes.length + 32, 'four f64 insets append 32 bytes');
  const legacyView = new DataView(legacyBytes.buffer, legacyBytes.byteOffset, legacyBytes.byteLength);
  const insetView = new DataView(insetBytes.buffer, insetBytes.byteOffset, insetBytes.byteLength);
  assert.equal(legacyView.getUint32(36, true) & TREE_FLAG_SAFE_AREA_INSETS, 0, 'legacy header flag bit2 clear');
  assert.equal(insetView.getUint32(36, true) & TREE_FLAG_SAFE_AREA_INSETS, TREE_FLAG_SAFE_AREA_INSETS);
  assert.equal(TREE_FLAG_SAFE_AREA_INSETS, 1 << 2);
  assert.equal(insetView.getFloat64(40, true), 47);
  assert.equal(insetView.getFloat64(48, true), 5);
  assert.equal(insetView.getFloat64(56, true), 34);
  assert.equal(insetView.getFloat64(64, true), 2);
  const rulesBytes = rulesToApr1(rules);
  const legacyRun = await runKernel(rulesBytes, legacyBytes);
  const insetRun = await runKernel(rulesBytes, insetBytes);
  assert.equal(legacyRun.treeStatus, 0);
  assert.equal(insetRun.treeStatus, 0);
  const bits47 = new Uint32Array(new Float32Array([47]).buffer)[0];
  assert.equal(legacyRun.records[1][STYLE_V2_WORD.WIDTH_VALUE], 0, 'no header insets -> 0px');
  assert.equal(insetRun.records[1][STYLE_V2_WORD.WIDTH_VALUE], bits47);
});

test('M236 unknown env without fallback fails closed with error 2; unreferenced custom property stays error 0', async () => {
  const rules = [
    { selector: '.nofb-pad', declarations: { 'padding-left': 'env(no-such-var)' } },
    { selector: '.nofb-width', declarations: { width: 'env(no-such-var)' } },
    { selector: '.nofb-filter', declarations: { filter: 'blur(env(no-such-var))' } },
    { selector: '.nofb-shadow', declarations: { 'box-shadow': '1px 1px env(no-such-var)' } },
    { selector: '.nofb-var', declarations: { '--x': 'env(no-such-var)', 'padding-left': 'var(--x)' } },
    { selector: '.nofb-nested', declarations: { 'padding-left': 'env(a, env(no-such-var))' } },
    { selector: '.nofb-mixed', declarations: { 'padding-left': 'calc(10px + env(no-such-var))' } },
    { selector: '.nofb-unused', declarations: { '--x': 'env(no-such-var)', color: '#ff0000' } },
    { selector: '.ok', declarations: { color: '#00ff00' } },
  ];
  const rulesBytes = rulesToApr1(rules);
  const root = doc(rules.map((rule) => el('div', { className: rule.selector.slice(1) })));
  const run = await runKernel(rulesBytes, encodeTree(root, { viewport: VIEWPORT }));
  const byClass = new Map();
  for (const { node, index } of elementNodeIndices(root)) byClass.set(node.className, index);
  for (const cls of [
    'nofb-pad', 'nofb-width', 'nofb-filter', 'nofb-shadow', 'nofb-var', 'nofb-nested', 'nofb-mixed',
  ]) {
    const idx = byClass.get(cls);
    assert.equal(run.errors[idx], 2, `${cls} must fail closed`);
    assert.ok(run.records[idx].every((w) => w === 0), `${cls} record must be zeroed`);
  }
  assert.equal(run.errors[byClass.get('nofb-unused')], 0, 'unreferenced custom prop env stays error 0');
  assert.equal(run.errors[byClass.get('ok')], 0);
});

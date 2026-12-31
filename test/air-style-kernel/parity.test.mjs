/**
 * M15 parity gate: Rust audit-style-kernel (APR1 decode + bucket-indexed
 * selector matching + cascade + StyleRecord v2 128-word rows + typed side
 * tables) vs the current JS `StyleResolver` + `style-record-v2-emit.mjs` +
 * `air-contracts` contracts on the documented corpus (`corpus.mjs`).
 *
 * The wasm artifact under test is the committed
 * `crates/audit-style-kernel/dist/audit_style_kernel.wasm` (0 imports).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import {
  encodePrecompiledRules,
  decodePrecompiledRules,
} from '../../tools/air-compiler/precompiled-rules.mjs';
import {
  STYLE_V2_SIDE_REF,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_KIND,
} from '../../src/air-contracts/style-side-tables.mjs';
import {
  STYLE_U32,
  readStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import {
  createStyleRecordV2EmitContext,
  decodeStyleRecordV2Fields,
  emitStyleRecordV2ForNode,
  getStyleRecordV2Interner,
} from '../../src/air-style/style-record-v2-emit.mjs';
import { CORPUS_FAIL_CLOSED, CORPUS_RULES, buildCorpus, VIEWPORT } from './corpus.mjs';
import {
  REV1_WORD,
  STYLE_SCHEMA_REV_V0,
  STYLE_SCHEMA_REV_V1,
  displayOverrideCodeFromLegacyCode,
  expectedTransformPctFlags,
  textOverflowCode,
  validateStyleRecord,
  verticalAlignFromRaw,
} from './rev1.mjs';
import { encodeTree, elementNodeIndices } from './tree-encode.mjs';
import { applyGapWords } from './gap-oracle.mjs';
import { encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import {
  STYLE_KERNEL_ERROR,
  STYLE_KERNEL_SST1_STRING_POOLS,
  STYLE_KERNEL_UST1_MAGIC,
  STYLE_KERNEL_UST1_VERSION,
  StyleKernelError,
  decodeSideTables as bridgeDecodeSideTables,
  decodeUst1SideTables as bridgeDecodeUst1SideTables,
} from '../../src/air-kernel-bridge/style-kernel-bridge.mjs';
import {
  decodeSideTables as referenceDecodeSideTables,
  decodeUst1SideTables as referenceDecodeUst1SideTables,
  runKernel,
} from './wasm.mjs';

function tablesWithPools(tables) {
  const interner = getStyleRecordV2Interner(tables);
  const out = { ...tables };
  out.resources = [...interner.resources.keys()];
  out.fontFamilies = [...interner.fontFamilies.keys()];
  out.keyframes = [...interner.keyframes.keys()];
  out.properties = [...interner.properties.keys()];
  return out;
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

// Mirrors the style kernel UST1 conversion: one deduplicated string pool in
// category order (resources, fontFamilies, keyframes, properties) with every
// row string reference remapped to the merged pool.
function toUst1EncodeInput(tablesWithPools) {
  const tables = {};
  for (const kind of SIDE_TABLE_KIND) tables[kind] = JSON.parse(JSON.stringify(tablesWithPools[kind]));
  const strings = [];
  const globalId = new Map();
  const categoryMaps = {};
  for (const pool of STYLE_KERNEL_SST1_STRING_POOLS) {
    const map = [0];
    for (const value of tablesWithPools[pool]) {
      let id = globalId.get(value);
      if (id === undefined) {
        strings.push(value);
        id = strings.length;
        globalId.set(value, id);
      }
      map.push(id);
    }
    categoryMaps[pool] = map;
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
  return { tables, strings };
}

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

function expectedFromJs(rulesBytes, failClosed = new Set()) {
  const decoded = decodePrecompiledRules(rulesBytes);
  const resolver = new StyleResolver();
  resolver.setRules(decoded.rules);
  const { root } = buildCorpus();
  const pseudoStates = (node) => node.__pseudoStates || [];
  const tree = resolver.resolveTree(root, { viewport: VIEWPORT, pseudoStates });
  const context = createStyleRecordV2EmitContext({ viewport: VIEWPORT });
  const indexed = elementNodeIndices(root);
  const records = new Map();
  const failClosedJs = new Map();
  const rev1Expect = new Map();
  for (const { node } of indexed) {
    if (failClosed.has(String(node.className || ''))) {
      // JS resolves env() values; emit into a throwaway context so the main
      // side-table dump stays free of rows the kernel never interns.
      const scratch = createStyleRecordV2EmitContext({ viewport: VIEWPORT });
      const words = emitStyleRecordV2ForNode(resolver, node, {
        viewport: VIEWPORT,
        pseudoStates,
        context: scratch,
      });
      assert.ok(words instanceof Uint32Array, 'JS emitter must return a 128-word record');
      failClosedJs.set(node, words);
      continue;
    }
    const words = emitStyleRecordV2ForNode(resolver, node, {
      viewport: VIEWPORT,
      pseudoStates,
      context,
    });
    assert.ok(words instanceof Uint32Array, 'JS emitter must return a 128-word record');
    const sideEntry = typeof resolver._lookupSideEntry === 'function'
      ? resolver._lookupSideEntry(node)
      : null;
    const effective = sideEntry && sideEntry.effective && typeof sideEntry.effective.get === 'function'
      ? sideEntry.effective
      : null;
    // M272: the JS emitter leaves the kernel-side gap words unset; the
    // oracle overlays them from the JS resolver effective map.
    applyGapWords(words, effective);
    records.set(node, words);
    const legacyRecord = tree.styles.get(node);
    rev1Expect.set(node, {
      displayOverride: displayOverrideCodeFromLegacyCode(readStyleU32(legacyRecord, STYLE_U32.DISPLAY)),
      textOverflow: textOverflowCode(effective ? effective.get('text-overflow') : undefined),
      verticalAlign: verticalAlignFromRaw(effective ? effective.get('vertical-align') : undefined),
    });
  }
  return { root, indexed, records, failClosedJs, rev1Expect, tables: context.tables };
}

function isFailClosedNode(node, failClosed) {
  return failClosed.has(String(node.className || ''));
}

// M167 flipped the JS emitter default to schema rev 1. The M15 kernel tests
// still exercise the default rev0 tree path, so compare against the rev0
// projection (word 0 + words 120..127 zeroed; words 1..119 unchanged).
function rev0Projection(words) {
  const projected = new Uint32Array(words);
  projected[0] = 0;
  for (let word = 120; word < 128; word += 1) projected[word] = 0;
  return projected;
}

function projectExpectedRev0(expected) {
  const records = new Map();
  for (const [node, words] of expected.records) records.set(node, rev0Projection(words));
  return { ...expected, records };
}

function assertRecordsParity(run, expected, failClosed = new Set()) {
  const { indexed, records } = expected;
  assert.ok(run.nodeCount >= indexed.length, 'node count covers all elements');
  for (const { node, index } of indexed) {
    if (isFailClosedNode(node, failClosed)) {
      assert.equal(run.errors[index], 2, `fail-closed row error ${run.errors[index]} for ${describeNode(node)}`);
      assert.ok(run.records[index].every((w) => w === 0), `zeroed record for fail-closed ${describeNode(node)}`);
      continue;
    }
    if (run.errors[index] !== 0) {
      const label = describeNode(node);
      assert.fail(`rust row error ${run.errors[index]} for ${label}`);
    }
    const actual = Array.from(run.records[index]);
    const want = Array.from(records.get(node));
    assert.deepEqual(actual, want, `record mismatch for ${describeNode(node)}`);
  }
}

function describeNode(node) {
  const cls = node.className ? `.${String(node.className).split(/\s+/).join('.')}` : '';
  return `<${String(node.tagName || '?').toLowerCase()}${cls}${node.id ? `#${node.id}` : ''}>`;
}

test('M15 APR1 decode parity: valid table + corrupt/truncated battery (accept/reject + error kind)', async () => {
  // Small varied table (class / complex / attr / pseudo list / nth) so the
  // mutation battery stays fast while still covering every AST tag.
  const probeRules = [
    { selector: 'div.card > span.item + [data-kind^="r"]', declarations: { color: '#112233', width: '10px' } },
    { selector: '.item:not(.muted):nth-child(2n+1)', declarations: { opacity: '0.5' } },
    { selector: '.row:has(> .badge)', declarations: { display: 'flex' } },
    { selector: '.row:is(.active, .open)', media: { minWidth: 800 }, declarations: { padding: '1px 2px' } },
  ];
  const bytes = rulesToApr1(probeRules);
  const jsDecodeOk = () => {
    try {
      decodePrecompiledRules(bytes);
      return '';
    } catch (err) {
      return err.name;
    }
  };
  assert.equal(jsDecodeOk(), '');
  const { root } = buildCorpus();
  const treeBytes = encodeTree(root, { viewport: VIEWPORT });
  const clean = await runKernel(bytes, treeBytes);
  assert.equal(clean.rulesStatus, 0);
  assert.equal(clean.treeStatus, 0);
  assert.equal(clean.status, 0);

  const expectMatch = async (mutated, label, checkKind = false) => {
    let jsKind = '';
    try {
      decodePrecompiledRules(mutated);
    } catch (err) {
      jsKind = err.name;
    }
    const run = await runKernel(mutated, treeBytes);
    const rustOk = run.rulesStatus === 0;
    assert.equal(rustOk, jsKind === '', `accept/reject mismatch: ${label}`);
    if (checkKind && jsKind !== '') {
      // 6 = bad tag, 7 = bad value map to JS TypeError; the rest are RangeError.
      const rustKind = run.rulesStatus === 6 || run.rulesStatus === 7 ? 'TypeError' : 'RangeError';
      assert.equal(rustKind, jsKind, `error kind mismatch: ${label}`);
    }
  };

  // header/truncation/trailing corruptions
  for (const cut of [0, 1, 2, 3, 4, 7, 8, 12, 15, 16, 17, 32, bytes.length - 1]) {
    await expectMatch(bytes.slice(0, cut), `truncate@${cut}`, true);
  }
  {
    const bad = bytes.slice();
    bad[0] ^= 0xff;
    await expectMatch(bad, 'bad magic', true);
  }
  {
    const bad = bytes.slice();
    bad[4] = 2;
    await expectMatch(bad, 'bad version', true);
  }
  {
    const bad = bytes.slice();
    bad[8] = 0x04;
    await expectMatch(bad, 'unknown flag bit', true);
  }
  {
    const bad = Uint8Array.from([...bytes, 0]);
    await expectMatch(bad, 'trailing byte', true);
  }
  // deterministic single-byte mutations across the table body
  for (let i = 16; i < bytes.length; i += 1) {
    const bad = bytes.slice();
    bad[i] = bad[i] ^ 0x01;
    await expectMatch(bad, `flip@${i}`);
  }
});

test('M15 corpus parity: 128-word StyleRecord v2 rows + typed side tables (JS resolver vs Rust wasm)', async () => {
  const rulesBytes = rulesToApr1(CORPUS_RULES);
  const { root } = buildCorpus();
  const treeBytes = encodeTree(root, { viewport: VIEWPORT });
  const failClosed = new Set(CORPUS_FAIL_CLOSED);
  const expected = expectedFromJs(rulesBytes, failClosed);
  const expectedRev0 = projectExpectedRev0(expected);
  const run = await runKernel(rulesBytes, treeBytes);
  assert.equal(run.status, 0);
  assert.equal(run.treeStatus, 0);
  const failClosedCount = expected.indexed.filter(({ node }) => isFailClosedNode(node, failClosed)).length;
  assert.equal(failClosedCount, CORPUS_FAIL_CLOSED.length, 'corpus must contain every fail-closed env node');
  assert.equal(run.recomputedCount, expected.indexed.length - failClosedCount);
  assert.equal(run.nodeCount, run.records.length);
  assert.equal(run.nodeCount, run.errors.length);
  for (const { node, index } of expected.indexed) {
    if (isFailClosedNode(node, failClosed)) {
      assert.equal(run.errors[index], 2, `fail-closed env node ${describeNode(node)} must report error 2`);
      assert.ok(run.records[index].every((w) => w === 0), `fail-closed env node ${describeNode(node)} record must be zeroed`);
    } else {
      assert.equal(run.errors[index], 0, `unexpected row error ${run.errors[index]} for ${describeNode(node)}`);
    }
  }
  assertRecordsParity(run, expectedRev0, failClosed);

  // UST1 v1 header: magic, version 1, schemaRev 1, styleSchemaRev 1,
  // non-canonical insertion-order flags (bit0 clear, bit1 has string pool),
  // 12 tables, directory at word 16 / 72 words.
  assert.equal(String.fromCharCode(...run.sideBytes.slice(0, 4)), STYLE_KERNEL_UST1_MAGIC);
  assert.equal(STYLE_KERNEL_UST1_MAGIC, 'UST1');
  assert.equal(STYLE_KERNEL_UST1_VERSION, 1);
  const header = new DataView(run.sideBytes.buffer, run.sideBytes.byteOffset, run.sideBytes.byteLength);
  assert.equal(header.getUint32(4, true), STYLE_KERNEL_UST1_VERSION);
  assert.equal(header.getUint32(8, true), 1, 'UST1 schemaRev');
  assert.equal(header.getUint32(12, true), 1, 'UST1 styleSchemaRev');
  const flags = header.getUint32(16, true);
  assert.equal(flags & 1, 0, 'non-canonical stream keeps insertion-order rows');
  assert.equal(flags & 2, 2, 'string pool flag set');
  assert.equal(header.getUint32(24, true), 0, 'styleCount metadata');
  assert.equal(header.getUint32(28, true), 12, '12 side tables');
  assert.equal(header.getUint32(44, true), 16, 'table directory offset');
  assert.equal(header.getUint32(48, true), 72, 'table directory words');

  // UST1 stores f32 row values; the decoded rows match the M141 corpus golden
  // after f32 projection and reconstruct all four string intern pools.
  const expectedSideTables = f32RoundDeep(tablesWithPools(expected.tables));
  assert.deepEqual(run.sideTables, expectedSideTables);
  assert.deepEqual(run.sideTables, referenceDecodeUst1SideTables(run.sideBytes));
  assert.deepEqual(run.sideTables, referenceDecodeSideTables(run.sideBytes));
  assert.deepEqual(run.sideTables, bridgeDecodeUst1SideTables(run.sideBytes));
  assert.deepEqual(run.sideTables, bridgeDecodeSideTables(run.sideBytes));
  for (const pool of STYLE_KERNEL_SST1_STRING_POOLS) {
    assert.ok(run.sideTables[pool].length > 0, `UST1 string pool ${pool} must be non-empty`);
  }
  assert.deepEqual(run.sideTables.resources, ['bg.png', 'a.png', 'b.png']);
  assert.deepEqual(run.sideTables.fontFamilies, ['"Test Font", monospace', 'monospace']);
  assert.deepEqual(run.sideTables.keyframes, ['spin', 'fade', 'blink', 'pulse', 'a', 'b', 'slidein', 'slide']);
  assert.deepEqual(run.sideTables.properties, ['opacity', 'transform', 'color', 'all']);

  // Byte equality against the JS UST1 encoder for the same f32 rows and
  // merged string pool (non-canonical).
  const jsInput = toUst1EncodeInput(expectedSideTables);
  const jsEncoded = encodeUst1({ tables: jsInput.tables, strings: jsInput.strings, styleCount: 0 }, { canonical: false });
  assert.deepEqual(Array.from(jsEncoded), Array.from(run.sideBytes));

  // Decoded StyleRecord v2 field views agree per node.
  for (const { node, index } of expected.indexed) {
    if (isFailClosedNode(node, failClosed)) continue;
    const jsView = decodeStyleRecordV2Fields(expectedRev0.records.get(node), expectedSideTables);
    const rustView = decodeStyleRecordV2Fields(run.records[index], run.sideTables);
    assert.deepEqual(rustView, jsView, `decoded view mismatch for ${describeNode(node)}`);
  }

  // Corpus coverage: every implemented side table is exercised (non-vacuous),
  // and the out-of-slice tables stay empty.
  for (const kind of [
    'gradients', 'shadows', 'transforms', 'clipShapes', 'filters', 'backdropFilters',
    'backgroundLayers', 'animations', 'textExtras', 'tableStyles', 'images',
  ]) {
    assert.ok(run.sideTables[kind].length > 0, `corpus must exercise side table ${kind}`);
  }
  assert.equal(run.sideTables.gridTracks.length, 0);
  assert.deepEqual(
    SIDE_TABLE_KIND.filter((k) => !Object.prototype.hasOwnProperty.call(run.sideTables, k)),
    [],
    'UST1 decode must expose all 12 side-table kinds',
  );

  // Slice 2 spot checks: radial/conic gradient kinds, edge-offset background
  // position axes, and animation/transition rows are interned with the
  // documented enum codes.
  const gradientKinds = new Set(run.sideTables.gradients.map((g) => g.kind));
  for (const kind of [1, 2, 3, 4, 5, 6]) {
    assert.ok(gradientKinds.has(kind), `corpus must exercise gradient kind ${kind}`);
  }
  const bgLayers = run.sideTables.backgroundLayers.flatMap((row) => row.layers);
  assert.ok(
    bgLayers.some((layer) => layer.positionX.kind === 3 || layer.positionY.kind === 3),
    'corpus must exercise 3/4-value edge+offset background positions',
  );
  assert.ok(
    bgLayers.some((layer) => layer.positionX.pxTerm !== undefined || layer.positionY.pxTerm !== undefined),
    'corpus must exercise percentage calc background-position offsets (linear + pxTerm)',
  );
  const animEntries = run.sideTables.animations.flatMap((row) => row.entries);
  assert.ok(
    animEntries.some((e) => e.entryKind === 1 && e.keyframesRef !== 0 && e.duration === 1 && e.easingKeyword === 1),
    'animation entry for spin 1s linear is interned',
  );
  assert.ok(
    animEntries.some((e) => e.entryKind === 1 && e.iterationKind === 2),
    'infinite animation iteration kind is interned',
  );
  assert.ok(
    animEntries.some((e) => e.entryKind === 2 && e.duration === Math.fround(0.3) && e.easingKeyword === 2),
    'transition entry opacity 0.3s ease is interned',
  );
  const transformRows = run.sideTables.transforms;
  assert.ok(
    transformRows.some((row) => row.matrix[1] !== 0 || row.matrix[2] !== 0),
    'corpus must exercise rotate/skew transform matrices',
  );
  // Slice 2 r2 spot checks: grad angles normalize to degrees everywhere
  // (review P1-1) and background shorthand declarations intern the same
  // gradient/backgroundLayers rows as their longhand equivalents (review P1-2).
  assert.ok(
    transformRows.some((row) => row.matrix[0] === 0 && row.matrix[1] === 1 && row.matrix[2] === -1 && row.matrix[3] === 0),
    'corpus must exercise rotate(100grad) as the exact 90deg matrix',
  );
  assert.ok(
    run.sideTables.gradients.some((g) => g.angle.value === 90 && g.angle.unit === 1),
    'corpus must exercise 100grad linear/conic gradient angle normalization (90deg)',
  );
  const filterSteps = run.sideTables.filters.flatMap((row) => row.steps);
  assert.ok(
    filterSteps.some((s) => s.kind === 9 && s.value === 90),
    'corpus must exercise hue-rotate(100grad) as a 90deg hue-rotate filter step',
  );
  // Percentage-affine calc() lengths carry unit `linear` + a pxTerm on the
  // length row (mirrors JS `calcLengthOrLinear`) across gradient, background,
  // transform-origin and clip rows.
  assert.ok(
    run.sideTables.gradients.some((g) => g.center.x.pxTerm !== undefined || g.stops.some((s) => s.offset.pxTerm !== undefined)),
    'corpus must exercise gradient center/stop pxTerm lengths',
  );
  assert.ok(
    bgLayers.some((layer) => layer.sizeX.pxTerm !== undefined),
    'corpus must exercise background-size pxTerm lengths',
  );
  assert.ok(
    transformRows.some((row) => row.originX.pxTerm !== undefined),
    'corpus must exercise transform-origin pxTerm lengths',
  );
  assert.ok(
    run.sideTables.clipShapes.some((shape) => shape.insetTop.pxTerm !== undefined),
    'corpus must exercise clip-path pxTerm lengths',
  );
  // Same-kind percentage min()/max()/clamp() calc() stays affine (JS
  // decomposeAffinePercentCalc returns one segment) and keeps the pxTerm row.
  assert.ok(
    bgLayers.some((layer) => layer.sizeX.value === 10 && layer.sizeX.pxTerm === 2),
    'corpus must exercise calc(min(10%, 100%) + 2px) as linear 10 + pxTerm 2',
  );
  assert.ok(
    bgLayers.some((layer) => layer.sizeX.value === 50 && layer.sizeX.pxTerm === 2),
    'corpus must exercise calc(max(10%, 50%) + 2px) as linear 50 + pxTerm 2',
  );
  assert.ok(
    bgLayers.some((layer) => layer.sizeX.value === 20 && layer.sizeX.pxTerm === 1),
    'corpus must exercise calc(clamp(10%, 20%, 30%) + 1px) as linear 20 + pxTerm 1',
  );
  assert.ok(
    run.sideTables.gradients.some((g) => g.center.x.value === 10 && g.center.x.pxTerm === 2),
    'corpus must exercise min() percentage calc in a gradient center row',
  );

  // Literal spot checks (independent of the parity comparison).
  const byIndex = new Map(expected.indexed.map(({ node, index }) => [describeNode(node), index]));
  const cardIdx = byIndex.get('<div.card.active#main>');
  assert.ok(cardIdx !== undefined);
  const card = run.records[cardIdx];
  assert.equal(card[STYLE_V2_WORD.DISPLAY], 5, 'display flex');
  assert.equal(card[STYLE_V2_WORD.POSITION], 2, 'position relative');
  assert.equal(card[STYLE_V2_WORD.WIDTH_UNIT], STYLE_V2_UNIT.px);
  assert.equal(card[STYLE_V2_WORD.WIDTH_VALUE], 0x43700000 /* 240.0f32 from #main .card */);
  assert.equal(card[STYLE_V2_WORD.Z_INDEX_KIND], 1);
  assert.equal(card[STYLE_V2_WORD.Z_INDEX_VALUE], 5, 'later [data-tags~="hot"] rule wins z-index');
  const cardDecoded = decodeStyleRecordV2Fields(card, run.sideTables);
  assert.deepEqual(cardDecoded.paint.color, [
    Math.fround(17 / 255),
    Math.fround(34 / 255),
    Math.fround(51 / 255),
    1,
  ]);

  // :has() and complex-selector state pseudos use the candidate/ancestor
  // node's own pseudo bits (P2-1 regression).
  const anchorIdx = byIndex.get('<div.anchor>');
  assert.ok(anchorIdx !== undefined, 'corpus must contain <div.anchor>');
  assert.equal(run.errors[anchorIdx], 0);
  const anchorWords = run.records[anchorIdx];
  assert.equal(anchorWords[93], 0x3f800000, '.anchor:has(.child:hover) color R = 1.0f32');
  assert.equal(anchorWords[94], 0, 'color G = 0');
  assert.equal(anchorWords[95], 0, 'color B = 0');
  assert.equal(anchorWords[96], 0x3f800000, 'color A = 1.0f32');
  const hostIdx = byIndex.get('<div.hover-host>');
  assert.ok(hostIdx !== undefined, 'corpus must contain <div.hover-host>');
  const guestIdx = byIndex.get('<div.hover-guest>');
  assert.ok(guestIdx !== undefined, 'corpus must contain <div.hover-guest>');
  assert.equal(run.errors[guestIdx], 0);
  // #0a0b0c -> r = 10/255
  const f32bits = (v) => new Uint32Array(new Float32Array([v]).buffer)[0];
  assert.equal(run.records[guestIdx][93], f32bits(10 / 255), '.hover-host:hover .hover-guest color R = 10/255');

  // M236 env() parity: the former fail-closed env corpus nodes now resolve
  // with the desktop default (no safe-area insets -> 0px), matching JS.
  const envCalc = expected.indexed.find(({ node }) => String(node.className || '') === 'env-calc');
  assert.ok(envCalc, 'corpus must contain <div.env-calc>');
  assert.equal(run.errors[envCalc.index], 0, 'known safe-area env resolves');
  assert.equal(run.records[envCalc.index][STYLE_V2_WORD.PADDING_LEFT_UNIT], STYLE_V2_UNIT.px);
  assert.equal(run.records[envCalc.index][STYLE_V2_WORD.PADDING_LEFT_VALUE], 0x41200000, 'calc(10px + env(...)) = 10px');
  const envFallback = expected.indexed.find(({ node }) => String(node.className || '') === 'env-fallback');
  assert.ok(envFallback, 'corpus must contain <div.env-fallback>');
  assert.equal(run.errors[envFallback.index], 0, 'unknown env with fallback resolves');
  assert.equal(run.records[envFallback.index][STYLE_V2_WORD.PADDING_LEFT_UNIT], STYLE_V2_UNIT.px);
  assert.equal(run.records[envFallback.index][STYLE_V2_WORD.PADDING_LEFT_VALUE], 0x41400000, 'fallback 12px');
  const envVar = expected.indexed.find(({ node }) => String(node.className || '') === 'env-var');
  assert.ok(envVar, 'corpus must contain <div.env-var>');
  assert.equal(run.errors[envVar.index], 0, 'var() -> env fallback resolves');
  assert.equal(run.records[envVar.index][STYLE_V2_WORD.PADDING_LEFT_VALUE], 0x41400000, 'var(--env-pad) = 12px');
  const envFilter = expected.indexed.find(({ node }) => String(node.className || '') === 'env-filter');
  assert.ok(envFilter, 'corpus must contain <div.env-filter>');
  assert.equal(run.errors[envFilter.index], 0, 'filter env() resolves');
  assert.notEqual(run.records[envFilter.index][STYLE_V2_SIDE_REF.filterChainId], 0, 'filter row emitted');
  const envFilterRow = run.sideTables.filters[
    run.records[envFilter.index][STYLE_V2_SIDE_REF.filterChainId] - 1
  ];
  assert.equal(envFilterRow.steps[0].kind, 1, 'blur filter step');
  assert.equal(envFilterRow.steps[0].value, 0, 'blur(env(safe-area-inset-left)) = 0px without insets');
});

test('M15 parity assertion has teeth: a single mutated word or rule change is detected', async () => {
  const rulesBytes = rulesToApr1(CORPUS_RULES);
  const { root } = buildCorpus();
  const treeBytes = encodeTree(root, { viewport: VIEWPORT });
  const failClosed = new Set(CORPUS_FAIL_CLOSED);
  const expected = expectedFromJs(rulesBytes, failClosed);
  const expectedRev0 = projectExpectedRev0(expected);
  const run = await runKernel(rulesBytes, treeBytes);
  assertRecordsParity(run, expectedRev0, failClosed);

  // 1. mutate one expected word -> parity helper must throw
  const first = expectedRev0.indexed.find(({ node }) => !isFailClosedNode(node, failClosed));
  const original = expectedRev0.records.get(first.node);
  const mutated = original.slice();
  mutated[STYLE_V2_WORD.WIDTH_VALUE] ^= 1;
  const mutatedExpected = { ...expectedRev0, records: new Map(expectedRev0.records) };
  mutatedExpected.records.set(first.node, mutated);
  assert.throws(() => assertRecordsParity(run, mutatedExpected, failClosed), /record mismatch/);

  // 2. mutate one rule declaration on the JS side -> kernel output differs
  const mutatedRules = CORPUS_RULES.map((rule) =>
    rule.selector === '.unit'
      ? { ...rule, declarations: { ...rule.declarations, height: '3rem' } }
      : rule,
  );
  const mutatedBytes = rulesToApr1(mutatedRules);
  const mutatedRun = await runKernel(mutatedBytes, treeBytes);
  assert.equal(mutatedRun.status, 0);
  let differingNodes = 0;
  for (const { index } of expected.indexed) {
    const a = Array.from(run.records[index]);
    const b = Array.from(mutatedRun.records[index]);
    if (JSON.stringify(a) !== JSON.stringify(b)) differingNodes += 1;
  }
  assert.ok(differingNodes >= 1, 'changing height:2rem -> 3rem must change at least one record');
});

test('M15 determinism: repeated runs and fresh sessions produce identical bytes', async () => {
  const rulesBytes = rulesToApr1(CORPUS_RULES);
  const { root } = buildCorpus();
  const treeBytes = encodeTree(root, { viewport: VIEWPORT });
  const a = await runKernel(rulesBytes, treeBytes);
  const b = await runKernel(rulesBytes, treeBytes);
  assert.deepEqual(Array.from(a.sideBytes), Array.from(b.sideBytes));
  assert.equal(a.records.length, b.records.length);
  for (let i = 0; i < a.records.length; i += 1) {
    assert.deepEqual(Array.from(a.records[i]), Array.from(b.records[i]), `record ${i}`);
  }
});

test('M141 rev1 corpus parity: opt-in schema rev1 words 120-125, strict validation and rev0 layout identity', async () => {
  const rulesBytes = rulesToApr1(CORPUS_RULES);
  const { root } = buildCorpus();
  const treeBytesRev0 = encodeTree(root, { viewport: VIEWPORT });
  const treeBytesRev1 = encodeTree(root, { viewport: VIEWPORT, schemaRev: 1 });
  const failClosed = new Set(CORPUS_FAIL_CLOSED);
  const expected = expectedFromJs(rulesBytes, failClosed);
  const expectedRev0 = projectExpectedRev0(expected);
  const rev0 = await runKernel(rulesBytes, treeBytesRev0);
  const rev1 = await runKernel(rulesBytes, treeBytesRev1);
  assert.equal(rev0.status, 0);
  assert.equal(rev1.status, 0);
  assert.deepEqual(rev0.errors, rev1.errors);
  assert.equal(rev1.recomputedCount, rev0.recomputedCount);
  // rev1 only extends record words; the side-table dump is byte-identical.
  assert.deepEqual(Array.from(rev1.sideBytes), Array.from(rev0.sideBytes));
  // Default (rev0) tree keeps the old rev0 compatibility contract: it must
  // equal the JS rev1 emitter's rev0 projection (schema word + overlay zeroed).
  assertRecordsParity(rev0, expectedRev0, failClosed);
  // Opt-in rev1 tree matches the JS rev1 emitter word-for-word.
  assertRecordsParity(rev1, expected, failClosed);

  for (const { node, index } of expected.indexed) {
    const label = describeNode(node);
    if (isFailClosedNode(node, failClosed)) {
      assert.equal(rev1.errors[index], 2, `rev1 fail-closed ${label}`);
      assert.ok(rev1.records[index].every((w) => w === 0), `rev1 zeroed fail-closed ${label}`);
      continue;
    }
    assert.equal(rev1.errors[index], 0, `rev1 row error ${rev1.errors[index]} for ${label}`);
    const actual = Array.from(rev1.records[index]);
    const base = Array.from(rev0.records[index]);
    const js = Array.from(expected.records.get(node));
    assert.equal(actual[0], STYLE_SCHEMA_REV_V1, `rev1 schema word ${label}`);
    assert.equal(actual[REV1_WORD.RESERVED_126], 0, `rev1 reserved 126 ${label}`);
    assert.equal(actual[REV1_WORD.RESERVED_127], 0, `rev1 reserved 127 ${label}`);
    for (let word = 1; word < 120; word += 1) {
      assert.equal(actual[word], js[word], `rev1 layout word ${word} must match the JS rev1 emitter for ${label}`);
      assert.equal(actual[word], base[word], `rev1 layout word ${word} must equal rev0 record for ${label}`);
    }
    const expect = expected.rev1Expect.get(node);
    assert.ok(expect, `rev1 expectation for ${label}`);
    assert.equal(actual[REV1_WORD.DISPLAY_OVERRIDE], expect.displayOverride, `displayOverride ${label}`);
    assert.equal(actual[REV1_WORD.TEXT_OVERFLOW], expect.textOverflow, `textOverflow ${label}`);
    assert.equal(actual[REV1_WORD.VERTICAL_ALIGN_UNIT], expect.verticalAlign.unit, `verticalAlign unit ${label}`);
    assert.equal(actual[REV1_WORD.VERTICAL_ALIGN_VALUE], expect.verticalAlign.valueBits, `verticalAlign value ${label}`);
    assert.equal(actual[REV1_WORD.FONT_CHAIN_ID], 0, `fontChainId placeholder ${label}`);
    const expectedFlags = expectedTransformPctFlags(js, expected.tables.transforms);
    assert.ok(expectedFlags !== null, `JS transform ref in range for ${label}`);
    assert.equal(actual[REV1_WORD.TRANSFORM_PCT_FLAGS], expectedFlags, `transformPctFlags ${label}`);
    const decoded = validateStyleRecord(actual, {
      fontChainRegistrySize: 0,
      expectedTransformPctFlags: expectedFlags,
    });
    assert.equal(decoded.schemaRev, STYLE_SCHEMA_REV_V1);
    const rev0Decoded = validateStyleRecord(base);
    assert.equal(rev0Decoded.schemaRev, STYLE_SCHEMA_REV_V0);
  }

  // Explicit rev1 spot checks on corpus cases (independent of JS-derived expectations).
  const byClass = new Map();
  for (const { node, index } of expected.indexed) {
    byClass.set(String(node.className || ''), index);
  }
  const f32bits = (v) => new Uint32Array(new Float32Array([v]).buffer)[0];
  const expectWord = (cls, word, value, message) => {
    const idx = byClass.get(cls);
    assert.ok(idx !== undefined, `corpus must contain .${cls}`);
    assert.equal(rev1.records[idx][word], value, message);
  };
  expectWord('rv1-display-inline-table', REV1_WORD.DISPLAY_OVERRIDE, 10, 'inline-table override');
  expectWord('rv1-display-table-row-group', REV1_WORD.DISPLAY_OVERRIDE, 15, 'table-row-group override');
  expectWord('rv1-display-table-header-group', REV1_WORD.DISPLAY_OVERRIDE, 16, 'table-header-group override');
  expectWord('rv1-display-table-footer-group', REV1_WORD.DISPLAY_OVERRIDE, 17, 'table-footer-group override');
  expectWord('rv1-display-table-column-group', REV1_WORD.DISPLAY_OVERRIDE, 20, 'table-column-group override');
  expectWord('rv1-display-table-column', REV1_WORD.DISPLAY_OVERRIDE, 19, 'table-column override');
  expectWord('rv1-display-table-caption', REV1_WORD.DISPLAY_OVERRIDE, 18, 'table-caption override');
  expectWord('rv1-display-contents', REV1_WORD.DISPLAY_OVERRIDE, 12, 'contents override');
  expectWord('rv1-display-inline-flex', REV1_WORD.DISPLAY_OVERRIDE, 6, 'inline-flex override');
  expectWord('rv1-display-grid', REV1_WORD.DISPLAY_OVERRIDE, 7, 'grid override');
  expectWord('rv1-overflow-ellipsis', REV1_WORD.TEXT_OVERFLOW, 2, 'text-overflow ellipsis');
  expectWord('rv1-overflow-clip', REV1_WORD.TEXT_OVERFLOW, 1, 'text-overflow clip');
  expectWord('rv1-overflow-bad', REV1_WORD.TEXT_OVERFLOW, 0, 'invalid text-overflow stays unset');
  expectWord('rv1-valign-px', REV1_WORD.VERTICAL_ALIGN_UNIT, 1, 'vertical-align px unit');
  expectWord('rv1-valign-px', REV1_WORD.VERTICAL_ALIGN_VALUE, f32bits(2), 'vertical-align 2px value');
  expectWord('rv1-valign-pct', REV1_WORD.VERTICAL_ALIGN_UNIT, 2, 'vertical-align % unit');
  expectWord('rv1-valign-pct', REV1_WORD.VERTICAL_ALIGN_VALUE, f32bits(-10), 'vertical-align -10% value');
  expectWord('rv1-valign-em', REV1_WORD.VERTICAL_ALIGN_UNIT, 3, 'vertical-align em unit');
  expectWord('rv1-valign-em', REV1_WORD.VERTICAL_ALIGN_VALUE, f32bits(0.5), 'vertical-align 0.5em value');
  expectWord('rv1-valign-rem', REV1_WORD.VERTICAL_ALIGN_UNIT, 4, 'vertical-align rem unit');
  expectWord('rv1-valign-vw', REV1_WORD.VERTICAL_ALIGN_UNIT, 5, 'vertical-align vw unit');
  expectWord('rv1-valign-vh', REV1_WORD.VERTICAL_ALIGN_UNIT, 6, 'vertical-align vh unit');
  expectWord('rv1-valign-zero', REV1_WORD.VERTICAL_ALIGN_UNIT, 1, 'vertical-align 0 -> px unit');
  expectWord('rv1-valign-zero', REV1_WORD.VERTICAL_ALIGN_VALUE, 0, 'vertical-align 0 -> zero value');
  expectWord('rv1-valign-keyword', REV1_WORD.VERTICAL_ALIGN_UNIT, 0, 'keyword vertical-align stays unset');
  expectWord('rv1-valign-keyword', REV1_WORD.VERTICAL_ALIGN_VALUE, 0, 'keyword vertical-align value 0');
  expectWord('rv1-valign-keyword', STYLE_V2_WORD.VERTICAL_ALIGN, 2, 'keyword vertical-align word 85 = middle');
  expectWord('rv1-valign-ch', REV1_WORD.VERTICAL_ALIGN_UNIT, 0, 'ch unit stays unset');
  expectWord('rv1-valign-ch', REV1_WORD.VERTICAL_ALIGN_VALUE, 0, 'ch unit value 0');
  expectWord('rv1-valign-calc', REV1_WORD.VERTICAL_ALIGN_UNIT, 0, 'calc() stays unset');
  expectWord('rv1-valign-calc', REV1_WORD.VERTICAL_ALIGN_VALUE, 0, 'calc() value 0');
  expectWord('rv1-transform-pct', REV1_WORD.TRANSFORM_PCT_FLAGS, 3, 'translate(50%,25%) flags 3');
  expectWord('rv1-transform-x-pct', REV1_WORD.TRANSFORM_PCT_FLAGS, 1, 'translateX(50%) flags 1');
  expectWord('rv1-transform-y-pct', REV1_WORD.TRANSFORM_PCT_FLAGS, 2, 'translateY(25%) flags 2');
  expectWord('rv1-transform-px', REV1_WORD.TRANSFORM_PCT_FLAGS, 0, 'px translate flags 0');
  expectWord('t-rotate', REV1_WORD.TRANSFORM_PCT_FLAGS, 0, 'rotation-only flags 0');
  const tableCellIdx = expected.indexed.find(({ node }) => String(node.tagName).toLowerCase() === 'td').index;
  assert.equal(rev1.records[tableCellIdx][REV1_WORD.DISPLAY_OVERRIDE], 21, 'td -> table-cell override');
  assert.equal(rev1.records[tableCellIdx][STYLE_V2_WORD.DISPLAY], 13, 'td layout display stays table-cell');
  const trIdx = expected.indexed.find(({ node }) => String(node.tagName).toLowerCase() === 'tr').index;
  assert.equal(rev1.records[trIdx][REV1_WORD.DISPLAY_OVERRIDE], 14, 'tr -> table-row override');
  assert.equal(rev1.records[trIdx][STYLE_V2_WORD.DISPLAY], 2, 'tr layout display degrades to block');
});

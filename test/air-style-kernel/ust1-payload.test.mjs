/**
 * M182: non-canonical UST1 v1 side-table payload (style kernel).
 *
 * Covers the magic-dispatching `decodeSideTables` (UST1 live payload, legacy
 * SST1 v2 migration path), the four-pool reconstruction from the merged UST1
 * string pool, f32 row projection, and the fail-closed negative matrix
 * (canonical streams, unreferenced string ids, shared cross-category
 * StringIds, gridTracks, malformed streams, out-of-range refs,
 * fontChainId/flexBasis edge cases) plus the ABI row-count cross-check and a
 * live colliding-name CSS Rust<->JS parity case.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  STYLE_KERNEL_ERROR,
  STYLE_KERNEL_STATUS,
  STYLE_KERNEL_UST1_MAGIC,
  STYLE_KERNEL_UST1_VERSION,
  StyleKernelError,
  createStyleKernelBridge,
  decodeSideTables,
  decodeUst1SideTables,
  encodeTree,
} from '../../src/air-kernel-bridge/style-kernel-bridge.mjs';
import { decodeUst1, encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import {
  SIDE_TABLE_KIND,
  createSideTables,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import {
  createStyleRecordV2EmitContext,
  emitStyleRecordV2ForNode,
  getStyleRecordV2Interner,
} from '../../src/air-style/style-record-v2-emit.mjs';
import {
  decodePrecompiledRules,
  encodePrecompiledRules,
} from '../../tools/air-compiler/precompiled-rules.mjs';
import { doc, el } from '../air-style/helpers.mjs';
import { elementNodeIndices } from './tree-encode.mjs';
import {
  decodeSideTables as referenceDecodeSideTables,
  decodeUst1SideTables as referenceDecodeUst1SideTables,
  loadWasmBytes,
  runKernel,
} from './wasm.mjs';

const VIEWPORT = { width: 1000, height: 800 };

function emptyTables() {
  return createSideTables();
}

function emptySideTables() {
  const out = {};
  for (const kind of SIDE_TABLE_KIND) out[kind] = [];
  out.resources = [];
  out.fontFamilies = [];
  out.keyframes = [];
  out.properties = [];
  return out;
}

function unsetLength() {
  return { value: 0, unit: 0 };
}

function unsetAxis() {
  return { kind: 0, keyword: 0, unit: 0, value: 0 };
}

function imageRow(resourceId) {
  return {
    resourceId,
    intrinsicWidth: 0,
    intrinsicHeight: 0,
    objectFit: 0,
    objectPositionX: unsetAxis(),
    objectPositionY: unsetAxis(),
  };
}

function textExtrasRow(overrides = {}) {
  return {
    hasTextStroke: false,
    textStrokeWidth: 0,
    textStrokeColor: [0, 0, 0, 0],
    hasTextFillColor: false,
    textFillColor: [0, 0, 0, 0],
    fontVariantNumericMask: 1,
    fontFamilyId: 0,
    fontStyle: 1,
    whiteSpace: 1,
    wordBreak: 1,
    overflowWrap: 1,
    ...overrides,
  };
}

function animationEntry(kind, keyframesRef, propertyId) {
  return {
    entryKind: kind,
    keyframesRef,
    propertyId,
    duration: 0,
    delay: 0,
    easingKind: 0,
    easingKeyword: 0,
    bezierX1: 0,
    bezierY1: 0,
    bezierX2: 0,
    bezierY2: 0,
    stepsCount: 0,
    stepsPosition: 0,
    iterationKind: 0,
    iterationCount: 0,
    direction: 0,
    fillMode: 0,
    playState: 0,
    easingStops: [],
  };
}

function shadowRow() {
  return {
    target: 1,
    layers: [{
      offsetX: 1,
      offsetY: 2,
      blur: 3,
      spread: 4,
      color: [0, 0, 0, 1],
      inset: false,
    }],
  };
}

function transformRow() {
  return {
    matrix: [1, 0, 0, 1, 0, 0],
    originX: unsetLength(),
    originY: unsetLength(),
    originZ: unsetLength(),
    translatePercentX: 0,
    translatePercentY: 0,
    perspective: unsetLength(),
  };
}

function smallTables() {
  const tables = emptyTables();
  tables.images.push(imageRow(1), imageRow(2));
  tables.filters.push({
    steps: [{
      kind: 10,
      value: 0,
      resourceId: 1,
      shadowRef: 0,
      offsetX: 0,
      offsetY: 0,
      blur: 0,
      color: [0, 0, 0, 0],
    }],
  });
  tables.textExtras.push(textExtrasRow({ fontFamilyId: 3 }));
  tables.animations.push({
    entries: [animationEntry(1, 4, 0), animationEntry(2, 0, 5)],
  });
  tables.shadows.push(shadowRow());
  tables.transforms.push(transformRow());
  return tables;
}

function smallStrings() {
  return ['a.png', 'b.png', 'Arial', 'spin', 'opacity'];
}

function f32(value) {
  const rounded = Math.fround(value);
  return rounded === 0 ? 0 : rounded;
}

function fnv1a32(bytes) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = (i >= 56 && i < 60) ? 0 : bytes[i];
    hash = Math.imul(hash ^ b, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function patchWordsAndChecksum(bytes, patches) {
  const out = bytes.slice();
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  for (const [word, value] of patches) view.setUint32(word * 4, value >>> 0, true);
  view.setUint32(14 * 4, 0, true);
  view.setUint32(14 * 4, fnv1a32(out), true);
  return out;
}

function expectUst1Invalid(fn, pattern) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof StyleKernelError, `expected StyleKernelError, got ${err && err.name}`);
    assert.equal(err.code, STYLE_KERNEL_ERROR.UST1_INVALID);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

function expectSst1Invalid(fn, pattern) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof StyleKernelError, `expected StyleKernelError, got ${err && err.name}`);
    assert.equal(err.code, STYLE_KERNEL_ERROR.SST1_INVALID);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

function legacyEmptySst1() {
  const bytes = new Uint8Array(12 + 12 * 4 + 4 + 4 * 4);
  bytes.set([0x53, 0x53, 0x54, 0x31], 0);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setUint32(4, 2, true);
  view.setUint32(8, 12, true);
  view.setUint32(12 + 12 * 4, 4, true);
  return bytes;
}

function emptyKernelInputs() {
  const rules = encodePrecompiledRules({ version: 1, rules: [] });
  const root = doc([el('div', { className: 'x' })]);
  return { rules, tree: encodeTree(root, { viewport: VIEWPORT }) };
}

test('M182 empty kernel emits non-canonical UST1 v1 with no pool and JS encodeUst1 byte parity', async () => {
  const { rules, tree } = emptyKernelInputs();
  const run = await runKernel(rules, tree);
  assert.equal(run.status, 0);
  assert.equal(String.fromCharCode(...run.sideBytes.slice(0, 4)), STYLE_KERNEL_UST1_MAGIC);
  const view = new DataView(run.sideBytes.buffer, run.sideBytes.byteOffset, run.sideBytes.byteLength);
  assert.equal(view.getUint32(4, true), STYLE_KERNEL_UST1_VERSION);
  assert.equal(view.getUint32(8, true), 1, 'schemaRev');
  assert.equal(view.getUint32(12, true), 1, 'styleSchemaRev');
  assert.equal(view.getUint32(16, true), 0, 'no pool, non-canonical flags');
  assert.equal(view.getUint32(20, true), 88, 'totalWords for 12 empty tables');
  assert.equal(view.getUint32(24, true), 0, 'styleCount');
  assert.equal(view.getUint32(28, true), 12, 'tableCount');
  assert.equal(view.getUint32(32, true), 0, 'stringCount');
  assert.equal(view.getUint32(44, true), 16, 'tableDirOffsetWords');
  assert.equal(view.getUint32(48, true), 72, 'tableDirWordCount');
  assert.equal(run.sideBytes.length, 88 * 4);

  const expected = emptySideTables();
  assert.deepEqual(run.sideTables, expected);
  assert.deepEqual(decodeSideTables(run.sideBytes), expected);
  assert.deepEqual(decodeUst1SideTables(run.sideBytes), expected);
  assert.deepEqual(referenceDecodeSideTables(run.sideBytes), expected);
  assert.deepEqual(referenceDecodeUst1SideTables(run.sideBytes), expected);

  const jsBytes = encodeUst1(emptyTables(), { strings: [], styleCount: 0, canonical: false });
  assert.deepEqual(Array.from(jsBytes), Array.from(run.sideBytes));
});

test('M182 decodeSideTables keeps the legacy SST1 v2 migration path', () => {
  const empty = legacyEmptySst1();
  const expected = emptySideTables();
  assert.deepEqual(decodeSideTables(empty), expected);

  const badVersion = empty.slice();
  new DataView(badVersion.buffer, badVersion.byteOffset, badVersion.byteLength).setUint32(4, 1, true);
  expectSst1Invalid(() => decodeSideTables(badVersion), /unsupported SST1 version 1/);

  expectSst1Invalid(() => decodeSideTables(new Uint8Array([0x58, 0x58, 0x58, 0x58])), /bad magic/);
  expectSst1Invalid(() => decodeSideTables(empty.slice(0, 3)), /truncated/);
  const trailing = new Uint8Array(empty.length + 1);
  trailing.set(empty);
  expectSst1Invalid(() => decodeSideTables(trailing), /trailing bytes/);
  expectUst1Invalid(() => decodeUst1SideTables(empty), /bad UST1 magic|magic/);
});

test('M182 UST1 decoder maps rows and reconstructs the four pools with local ids', () => {
  const tables = smallTables();
  const strings = smallStrings();
  const bytes = encodeUst1({ tables, strings, styleCount: 0 }, { canonical: false });
  const decoded = decodeUst1SideTables(bytes);
  assert.deepEqual(decoded.resources, ['a.png', 'b.png']);
  assert.deepEqual(decoded.fontFamilies, ['Arial']);
  assert.deepEqual(decoded.keyframes, ['spin']);
  assert.deepEqual(decoded.properties, ['opacity']);
  assert.deepEqual(decoded.images.map((row) => row.resourceId), [1, 2]);
  assert.deepEqual(decoded.filters[0].steps.map((step) => step.resourceId), [1]);
  assert.equal(decoded.textExtras[0].fontFamilyId, 1);
  assert.equal(decoded.animations[0].entries[0].keyframesRef, 1);
  assert.equal(decoded.animations[0].entries[0].propertyId, 0);
  assert.equal(decoded.animations[0].entries[1].keyframesRef, 0);
  assert.equal(decoded.animations[0].entries[1].propertyId, 1);
  assert.equal(decoded.shadows[0].boxLayers, 0);
  assert.equal(decoded.shadows[0].textLayers, 0);
  assert.equal(decoded.transforms[0].translatePercentCrossX, 0);
  assert.equal(decoded.transforms[0].translatePercentCrossY, 0);
  assert.equal(decoded.transforms[0].matrix[0], 1);

  assert.deepEqual(decoded, referenceDecodeUst1SideTables(bytes));
  assert.deepEqual(decoded, decodeSideTables(bytes));
  assert.deepEqual(decoded, referenceDecodeSideTables(bytes));

  // f32 projection: 0.1 row values come back as Math.fround(0.1).
  const tablesF32 = emptyTables();
  tablesF32.shadows.push({
    target: 1,
    layers: [{
      offsetX: 0.1,
      offsetY: 0.2,
      blur: 0.3,
      spread: 0,
      color: [0, 0, 0, 1],
      inset: false,
    }],
  });
  const f32Bytes = encodeUst1({ tables: tablesF32, strings: [], styleCount: 0 }, { canonical: false });
  const f32Decoded = decodeUst1SideTables(f32Bytes);
  assert.equal(f32Decoded.shadows[0].layers[0].offsetX, f32(0.1));
  assert.equal(f32Decoded.shadows[0].layers[0].offsetY, f32(0.2));
  assert.equal(f32Decoded.shadows[0].layers[0].blur, f32(0.3));
});

test('M182 UST1 decoder fails closed on canonical streams and unreferenced strings; shared StringIds roundtrip', () => {
  const tables = smallTables();
  const strings = smallStrings();
  const canonical = encodeUst1({ tables, strings, styleCount: 0 }, { canonical: true });
  expectUst1Invalid(() => decodeUst1SideTables(canonical), /canonical/);
  expectUst1Invalid(() => decodeSideTables(canonical), /canonical/);

  // One StringId referenced by resources, fontFamilies, keyframes and
  // properties is valid: the Rust encoder emits a single deduplicated pool, so
  // each category pool maps the shared id to its local 1-based id 1.
  const sharedTables = emptyTables();
  sharedTables.images.push(imageRow(1));
  sharedTables.textExtras.push(textExtrasRow({ fontFamilyId: 1 }));
  sharedTables.animations.push({ entries: [animationEntry(1, 1, 0), animationEntry(2, 0, 1)] });
  const sharedBytes = encodeUst1({ tables: sharedTables, strings: ['shared'], styleCount: 0 }, { canonical: false });
  const sharedDecoded = decodeUst1SideTables(sharedBytes);
  assert.deepEqual(sharedDecoded.resources, ['shared']);
  assert.deepEqual(sharedDecoded.fontFamilies, ['shared']);
  assert.deepEqual(sharedDecoded.keyframes, ['shared']);
  assert.deepEqual(sharedDecoded.properties, ['shared']);
  assert.equal(sharedDecoded.images[0].resourceId, 1);
  assert.equal(sharedDecoded.textExtras[0].fontFamilyId, 1);
  assert.equal(sharedDecoded.animations[0].entries[0].keyframesRef, 1);
  assert.equal(sharedDecoded.animations[0].entries[1].propertyId, 1);
  assert.deepEqual(sharedDecoded, referenceDecodeUst1SideTables(sharedBytes));
  assert.deepEqual(sharedDecoded, decodeSideTables(sharedBytes));
  assert.deepEqual(decodeUst1(sharedBytes).strings, ['shared'], 'shared string stays one StringId');
  // Two-category pair (the former conflicting-category rejection): images
  // resourceId and textExtras fontFamilyId both point at StringId 1.
  const pairTables = emptyTables();
  pairTables.images.push(imageRow(1));
  pairTables.textExtras.push(textExtrasRow({ fontFamilyId: 1 }));
  const pairBytes = encodeUst1({ tables: pairTables, strings: ['shared'], styleCount: 0 }, { canonical: false });
  const pairDecoded = decodeUst1SideTables(pairBytes);
  assert.deepEqual(pairDecoded.resources, ['shared']);
  assert.deepEqual(pairDecoded.fontFamilies, ['shared']);
  assert.equal(pairDecoded.images[0].resourceId, 1);
  assert.equal(pairDecoded.textExtras[0].fontFamilyId, 1);
  assert.deepEqual(pairDecoded, referenceDecodeUst1SideTables(pairBytes));
  assert.deepEqual(pairDecoded, decodeSideTables(pairBytes));

  const unreferencedTables = emptyTables();
  unreferencedTables.images.push(imageRow(1));
  const unreferenced = encodeUst1(
    { tables: unreferencedTables, strings: ['used', 'unused'], styleCount: 0 },
    { canonical: false },
  );
  expectUst1Invalid(() => decodeUst1SideTables(unreferenced), /not referenced/);

  const golden = JSON.parse(readFileSync(
    new URL('../air-ust1/golden/rich-all-tables.json', import.meta.url),
    'utf8',
  ));
  const goldenBytes = Buffer.from(golden.ust1.nonCanonical.base64, 'base64');
  // M249 made the bridge accept M236 gridTracks/5-pool streams, so the
  // former `/gridTracks/` rejection is stale: the golden stream now decodes
  // with its gridTracks table preserved (M272 reconciled stale expectation).
  const goldenDecoded = decodeUst1SideTables(new Uint8Array(goldenBytes));
  assert.ok(goldenDecoded.gridTracks.length > 0, 'M249 bridge accepts the golden gridTracks stream');
  assert.equal(
    goldenDecoded.gridTracks.length,
    decodeUst1(new Uint8Array(goldenBytes)).tables.gridTracks.length,
    'decoded gridTracks row count matches the raw UST1 codec',
  );
});

test('M182 UST1 decoder rejects fontChainId, flexBasis edge cases and malformed streams', () => {
  const fontChainTables = emptyTables();
  fontChainTables.textExtras.push(textExtrasRow({ fontChainId: 1 }));
  const fontChain = encodeUst1({ tables: fontChainTables, strings: [], styleCount: 0 }, { canonical: false });
  expectUst1Invalid(() => decodeUst1SideTables(fontChain), /fontChainId/);

  const flexTables = emptyTables();
  flexTables.textExtras.push(textExtrasRow({ flexBasisKind: 0, flexBasisValue: 5, flexBasisPxTerm: 0 }));
  const flex = encodeUst1({ tables: flexTables, strings: [], styleCount: 0 }, { canonical: false });
  expectUst1Invalid(() => decodeUst1SideTables(flex), /flexBasisKind 0/);

  const baseTables = emptyTables();
  baseTables.images.push(imageRow(1));
  const base = encodeUst1({ tables: baseTables, strings: ['x'], styleCount: 0 }, { canonical: false });
  assert.deepEqual(decodeUst1SideTables(base).images[0].resourceId, 1);

  expectUst1Invalid(() => decodeSideTables(base.slice(0, base.length - 4)), /truncated|mismatch|totalWords/);
  const trailing = new Uint8Array(base.length + 4);
  trailing.set(base);
  expectUst1Invalid(() => decodeSideTables(trailing), /trailing|mismatch|totalWords/);
  const badChecksum = base.slice();
  badChecksum[base.length - 8] ^= 0x01;
  expectUst1Invalid(() => decodeSideTables(badChecksum), /checksum/);
  const badVersion = patchWordsAndChecksum(base, [[1, 2]]);
  expectUst1Invalid(() => decodeSideTables(badVersion), /UST1 version 2/);

  // Patch the images row StringId to an out-of-range value with a repaired
  // checksum: the UST1 codec must reject the reference before category mapping.
  const view = new DataView(base.buffer, base.byteOffset, base.byteLength);
  const imagesIndex = SIDE_TABLE_KIND.indexOf('images');
  const rowsOffset = view.getUint32((16 + imagesIndex * 6 + 5) * 4, true);
  const outOfRange = patchWordsAndChecksum(base, [[rowsOffset, 2]]);
  expectUst1Invalid(() => decodeUst1SideTables(outOfRange), /out of range|reference/);

  const badMagic = base.slice();
  badMagic[0] = 0x58;
  expectSst1Invalid(() => decodeSideTables(badMagic), /bad magic/);
});

test('M182 bridge row-count cross-check fails closed when wasm counts disagree with the UST1 decode', async () => {
  const { rules, tree } = emptyKernelInputs();
  const { instance } = await WebAssembly.instantiate(loadWasmBytes(), {});
  const real = instance.exports;
  let called = false;
  const wrapped = {};
  for (const name of [
    'memory',
    'air_style_abi_version',
    'air_style_session_new',
    'air_style_session_free',
    'air_style_input_ensure',
    'air_style_input_ptr',
    'air_style_register_rules',
    'air_style_set_tree',
    'air_style_resolve',
    'air_style_node_count',
    'air_style_styles_ptr',
    'air_style_errors_ptr',
    'air_style_recomputed_count',
    'air_style_side_bytes_ptr',
    'air_style_side_bytes_len',
  ]) {
    wrapped[name] = real[name];
  }
  wrapped.air_style_side_row_count = (handle, kind) => {
    called = true;
    return kind === 0 ? 3 : real.air_style_side_row_count(handle, kind);
  };
  const bridge = createStyleKernelBridge({ wasmExports: wrapped });
  assert.throws(
    () => bridge.resolve({ rules, tree, allowNodeErrors: true }),
    (err) => {
      assert.ok(err instanceof StyleKernelError);
      assert.equal(err.code, STYLE_KERNEL_ERROR.ABI_VIOLATION);
      assert.match(err.message, /side-table row count mismatch/);
      assert.deepEqual(err.details, { kind: 0, table: 'gradients', wasmCount: 3, decodedCount: 0 });
      return true;
    },
  );
  assert.ok(called, 'bridge consulted air_style_side_row_count');
  assert.equal(STYLE_KERNEL_STATUS.SIDE_ENCODE_FAILED, 30);
});

// --- P1-1 live parity: colliding cross-category string names ---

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

function jsEmitterSideTables(rulesBytes, root) {
  const decoded = decodePrecompiledRules(rulesBytes);
  const resolver = new StyleResolver();
  resolver.setRules(decoded.rules);
  const pseudoStates = (node) => node.__pseudoStates || [];
  resolver.resolveTree(root, { viewport: VIEWPORT, pseudoStates });
  const context = createStyleRecordV2EmitContext({ viewport: VIEWPORT });
  for (const { node } of elementNodeIndices(root)) {
    const words = emitStyleRecordV2ForNode(resolver, node, {
      viewport: VIEWPORT,
      pseudoStates,
      context,
    });
    assert.ok(words instanceof Uint32Array, 'JS emitter must return a 128-word record');
  }
  const interner = getStyleRecordV2Interner(context.tables);
  return {
    ...context.tables,
    resources: [...interner.resources.keys()],
    fontFamilies: [...interner.fontFamilies.keys()],
    keyframes: [...interner.keyframes.keys()],
    properties: [...interner.properties.keys()],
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

// Replace 1-based local string refs with their resolved pool strings so the
// Rust UST1 reconstruction (pool ids sorted by merged StringId) and the JS
// emitter interner (insertion order) can be compared semantically.
function stringResolveSideTables(tables) {
  const ref = (pool, id, context) => {
    if (!Number.isInteger(id) || id < 0 || id > tables[pool].length) {
      throw new Error(`${context}: string ref ${id} out of range for pool ${pool} (${tables[pool].length})`);
    }
    return id === 0 ? 0 : tables[pool][id - 1];
  };
  const stringRefs = (rows, kind) => rows.map((row) => ({
    steps: row.steps.map((step) => ({
      ...step,
      resourceId: ref('resources', step.resourceId, `${kind}.steps.resourceId`),
    })),
  }));
  return {
    ...tables,
    // Category pool order is not semantic (the UST1 stream only keeps merged
    // StringId order); refs are already replaced by their resolved strings.
    resources: [...tables.resources].sort(),
    fontFamilies: [...tables.fontFamilies].sort(),
    keyframes: [...tables.keyframes].sort(),
    properties: [...tables.properties].sort(),
    filters: stringRefs(tables.filters, 'filters'),
    backdropFilters: stringRefs(tables.backdropFilters, 'backdropFilters'),
    animations: tables.animations.map((row) => ({
      entries: row.entries.map((entry) => ({
        ...entry,
        keyframesRef: ref('keyframes', entry.keyframesRef, 'animations.keyframesRef'),
        propertyId: ref('properties', entry.propertyId, 'animations.propertyId'),
      })),
    })),
    textExtras: tables.textExtras.map((row) => ({
      ...row,
      fontFamilyId: ref('fontFamilies', row.fontFamilyId, 'textExtras.fontFamilyId'),
    })),
    images: tables.images.map((row) => ({
      ...row,
      resourceId: ref('resources', row.resourceId, 'images.resourceId'),
    })),
  };
}

test('M182 live kernel/bridge roundtrip for colliding cross-category string names', async () => {
  const rules = [
    { selector: '.collide-kp', declarations: { animation: 'transform 1s linear', transition: 'transform 0.3s ease' } },
    { selector: '.collide-fk', declarations: { animation: 'spin 1s linear', 'font-family': 'spin' } },
    { selector: '.collide-fp', declarations: { 'font-family': 'opacity', transition: 'opacity 0.3s ease' } },
    { selector: '.collide-ctl', declarations: { animation: 'other 1s linear', transition: 'color 0.3s ease', 'font-family': 'SomeFont' } },
  ];
  const rulesBytes = rulesToApr1(rules);
  const root = doc([
    el('div', { className: 'collide-kp' }),
    el('div', { className: 'collide-fk' }),
    el('div', { className: 'collide-fp' }),
    el('div', { className: 'collide-ctl' }),
  ]);
  const tree = encodeTree(root, { viewport: VIEWPORT });

  // The live bridge previously threw STYLE_KERNEL_UST1_INVALID for any
  // StringId shared by two categories; valid colliding CSS must resolve.
  const bridge = createStyleKernelBridge({ wasmBytes: loadWasmBytes() });
  const resolved = bridge.resolve({ rules: rulesBytes, tree });
  assert.equal(resolved.ok, true);
  assert.ok(resolved.nodeCount >= 5);
  assert.ok(resolved.errors.every((code) => code === 0));

  const run = await runKernel(rulesBytes, tree);
  assert.equal(run.status, 0);
  assert.deepEqual(resolved.sideTables, run.sideTables);
  assert.deepEqual(resolved.sideTables, decodeUst1SideTables(run.sideBytes));
  assert.deepEqual(resolved.sideTables, referenceDecodeUst1SideTables(run.sideBytes));
  assert.deepEqual(resolved.sideTables, referenceDecodeSideTables(run.sideBytes));

  // The single deduplicated UST1 pool keeps one StringId per shared name.
  const raw = decodeUst1(run.sideBytes);
  for (const shared of ['transform', 'spin', 'opacity']) {
    assert.equal(
      raw.strings.filter((value) => value === shared).length,
      1,
      `${shared} must be deduped to a single StringId`,
    );
  }

  // Semantic Rust<->JS parity: every row string ref resolves to the same
  // string the JS emitter interner assigns, and the f32-projected rows match.
  const jsSide = f32RoundDeep(jsEmitterSideTables(rulesBytes, root));
  assert.deepEqual(stringResolveSideTables(resolved.sideTables), stringResolveSideTables(jsSide));

  // Spot checks on the colliding rows: keyframe name == transition property
  // name, keyframe name == font family name, font family == transition
  // property name.
  const resolvedAnimations = resolved.sideTables.animations.map((row) => row.entries.map((entry) => ({
    entryKind: entry.entryKind,
    keyframe: entry.keyframesRef === 0 ? 0 : resolved.sideTables.keyframes[entry.keyframesRef - 1],
    property: entry.propertyId === 0 ? 0 : resolved.sideTables.properties[entry.propertyId - 1],
  })));
  assert.ok(
    resolvedAnimations.some((entries) => entries.length === 2
      && entries[0].entryKind === 1 && entries[0].keyframe === 'transform'
      && entries[1].entryKind === 2 && entries[1].property === 'transform'),
    'animation transform + transition transform must resolve to the shared name',
  );
  assert.ok(
    resolvedAnimations.some((entries) => entries.length === 1
      && entries[0].entryKind === 1 && entries[0].keyframe === 'spin'),
    'animation spin must resolve to the shared keyframe/family name',
  );
  assert.ok(
    resolvedAnimations.some((entries) => entries.length === 1
      && entries[0].entryKind === 2 && entries[0].property === 'opacity'),
    'transition opacity must resolve to the shared font-family/property name',
  );
  const familyStrings = resolved.sideTables.textExtras
    .map((row) => (row.fontFamilyId === 0 ? 0 : resolved.sideTables.fontFamilies[row.fontFamilyId - 1]));
  assert.ok(familyStrings.includes('spin'), 'font-family spin resolves through the reconstructed pool');
  assert.ok(familyStrings.includes('opacity'), 'font-family opacity resolves through the reconstructed pool');
  assert.ok(familyStrings.includes('SomeFont'), 'distinct font-family SomeFont resolves');
});

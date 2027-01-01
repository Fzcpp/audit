// STAGENORMOPT (M889): differential parity tests for memoized staging
// style-row normalization (`normalizeStyleRowForKernel` and `stageStyleRow`
// inside `preparePlanInput` / `buildPlan`). Verifies deepEqual parity with an
// independent uncached baseline, byte-identical staged words across in-place
// word and input-container mutations, shared row objects across nodes,
// malformed style fallback, and pseudo overrides.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  RENDER_PLAN_CORE_ERROR,
  RenderPlanCoreError,
  STYLE_STRIDE_U32,
  createRenderPlanCoreAdapter,
  normalizeStyleRowForKernel,
  preparePlanInput,
} from '../../src/air-runtime/render-plan-core.mjs';
import {
  setClipShapeRefBoxMeta,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import { encodeStyleRecordV2, decodeStyleRecordV2Strict as decodeStrictReference } from '../../src/air-contracts/style-record-v2.mjs';

const V5_WASM = new Uint8Array(
  readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
const V5_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(V5_WASM), {});
const V5_BINDING = {
  exports: Object.fromEntries(Object.entries(V5_INSTANCE.exports)),
  memory: V5_INSTANCE.exports.memory,
};

function f32Bits(value) {
  return new Uint32Array(new Float32Array([value]).buffer)[0] >>> 0;
}

function baseRow(rev = 0) {
  const row = encodeStyleRecordV2({});
  row[0] = rev;
  row[1] = 2;
  row[2] = 1;
  row[3] = 1;
  row[4] = 1;
  row[5] = 1;
  row[6] = 1;
  for (const u of [7, 9, 11, 13, 15, 17, 43, 45, 47, 49]) row[u] = 7;
  for (const u of [19, 21, 23, 25, 27, 29, 31, 33, 35, 37, 39, 41, 51, 53]) row[u] = 1;
  row[57] = 1;
  row[58] = 1;
  row[59] = 1;
  row[61] = 1;
  row[62] = f32Bits(1);
  row[67] = 2;
  row[68] = 1;
  row[75] = 1;
  row[76] = f32Bits(16);
  row[77] = 2;
  row[78] = f32Bits(19.2);
  row[79] = 1;
  row[80] = 1;
  row[81] = 2;
  row[83] = 1;
  row[84] = f32Bits(1);
  row[87] = 0;
  row[89] = f32Bits(0.2);
  row[90] = f32Bits(0.3);
  row[91] = f32Bits(0.4);
  row[92] = f32Bits(1);
  row[93] = f32Bits(0.9);
  row[94] = f32Bits(0.8);
  row[95] = f32Bits(0.7);
  row[96] = f32Bits(1);
  row[100] = f32Bits(1);
  row[106] = f32Bits(400);
  row[107] = 0;
  if (rev === 0) {
    for (let i = 120; i < 128; i += 1) row[i] = 0;
  } else if (rev === 1) {
    row[126] = 0;
    row[127] = 0;
  } else if (rev === 2) {
    row[126] = 0;
    row[127] = 0;
  } else if (rev === 3) {
    row[126] = 0;
    row[127] = 0;
  }
  return row;
}

// Uncached reference oracle replicating the pre-memo normalizeStyleRowForKernel contract.
function uncachedReference(rawRow, nodeId = -1) {
  let original = null;
  if (rawRow instanceof Uint32Array) {
    if (rawRow.length === STYLE_STRIDE_U32) original = rawRow.subarray(0);
  } else if (Array.isArray(rawRow) || ArrayBuffer.isView(rawRow)) {
    if (rawRow.length === STYLE_STRIDE_U32) {
      const out = new Uint32Array(STYLE_STRIDE_U32);
      let ok = true;
      for (let i = 0; i < STYLE_STRIDE_U32; i += 1) {
        const n = Number(rawRow[i]);
        if (!Number.isFinite(n)) { ok = false; break; }
        out[i] = n >>> 0;
      }
      if (ok) original = out;
    }
  }
  if (original === null) return { ok: false, reason: 'style-row-shape' };
  const row = original.slice();
  const rev = row[0] >>> 0;
  if (rev > 3) return { ok: false, reason: 'schema-rev-unsupported' };
  if (rev === 1 || rev === 2 || rev === 3) {
    try {
      decodeStrictReference(row);
    } catch (_e) {
      return {
        ok: false,
        reason: rev === 1 ? 'rev1-payload-invalid' : (rev === 3 ? 'rev3-payload-invalid' : 'rev2-payload-invalid'),
      };
    }
  }
  let stripped = 0;
  for (const word of [115, 116, 118]) {
    if (row[word] !== 0) {
      row[word] = 0;
      stripped += 1;
    }
  }
  return { ok: true, row: Array.from(row), original: Array.from(original), stripped, revDowngraded: false };
}

function expectRowParity(input, nodeId = -1) {
  const ref = uncachedReference(input, nodeId);
  let got = null;
  let threw = null;
  try {
    got = normalizeStyleRowForKernel(input, 5, nodeId);
  } catch (err) {
    threw = err;
  }
  if (!ref.ok) {
    assert.ok(threw instanceof RenderPlanCoreError, `expected RenderPlanCoreError, got ${threw}`);
    assert.equal(threw.code, RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE);
    assert.equal(threw.reason, ref.reason);
    return;
  }
  assert.equal(threw, null, `unexpected throw: ${threw && threw.stack}`);
  assert.deepEqual(Array.from(got.row), ref.row);
  assert.deepEqual(Array.from(got.original), ref.original);
  assert.equal(got.stripped, ref.stripped);
  assert.equal(got.revDowngraded, ref.revDowngraded);
}

test('M889 normalizeStyleRowForKernel: second call deepEquals first and stays isolated from caller mutations', () => {
  for (const rev of [0, 1, 2, 3]) {
    const row = baseRow(rev);
    row[115] = 7;
    row[116] = 3;
    row[118] = 2;
    const first = normalizeStyleRowForKernel(row, 5, 10);
    const second = normalizeStyleRowForKernel(row, 5, 11);
    assert.notEqual(first, second);
    assert.notEqual(first.row, second.row, 'staged rows are independent arrays');
    assert.notEqual(first.original, second.original, 'original views/copies are independent');
    assert.deepEqual(Array.from(second.row), Array.from(first.row));
    assert.deepEqual(Array.from(second.original), Array.from(first.original));
    first.row[1] = 99;
    first.row[115] = 42;
    first.original[2] = 88;
    expectRowParity(row, 12);
    assert.equal(row[115], 7);
  }
});

test('M889 normalizeStyleRowForKernel: in-place edits to every word group never serve stale hits', () => {
  const row = baseRow(2);
  const probeIndices = [0, 1, 35, 36, 86, 89, 92, 100, 108, 109, 110, 111, 115, 116, 117, 118, 120, 126, 127];
  const originalSnapshot = row.slice();
  for (const idx of probeIndices) {
    row.set(originalSnapshot);
    const prior = normalizeStyleRowForKernel(row, 5, 3);
    const prevValue = row[idx];
    // For host-owned words, changing a non-zero word to another non-zero changes `original` only.
    row[idx] = idx === 0 ? 4 : (prevValue ^ 0x5a5a5a5a) >>> 0;
    expectRowParity(row, 3);
    expectRowParity(row, 4);
    row[idx] = prevValue;
    const restored = normalizeStyleRowForKernel(row, 5, 5);
    assert.deepEqual(Array.from(restored.row), Array.from(prior.row));
    assert.deepEqual(Array.from(restored.original), Array.from(prior.original));
  }

  // Different input containers holding identical words: array vs Uint32Array vs subarray view.
  const plainArr = Array.from(row);
  const freshTyped = new Uint32Array(256);
  freshTyped.set(row, 128);
  const view = freshTyped.subarray(128, 256);
  expectRowParity(plainArr, 1);
  expectRowParity(view, 1);
  assert.deepEqual(
    Array.from(normalizeStyleRowForKernel(plainArr, 5, 1).row),
    Array.from(normalizeStyleRowForKernel(row, 5, 1).row),
  );

  // Per-node clip refBox meta WeakMap tag on input identity must never leak across rows.
  const tagged = row.slice();
  setClipShapeRefBoxMeta(tagged, 'padding-box');
  expectRowParity(tagged, 8);
  expectRowParity(row.slice(), 9);
});

test('M889 normalizeStyleRowForKernel: malformed styles fail with exact baseline error tags', () => {
  const cases = [];
  cases.push(new Uint32Array(127));
  cases.push(new Array(129).fill(0));
  cases.push({ length: 128 });
  cases.push(null);
  cases.push(undefined);
  cases.push(123);
  const nanArr = Array.from(baseRow());
  nanArr[10] = NaN;
  cases.push(nanArr);

  const badRev = baseRow(0);
  badRev[0] = 9;
  cases.push(badRev);

  const badRev0Reserved = baseRow(0);
  badRev0Reserved[120] = 1;
  cases.push(badRev0Reserved);

  const badRev1Reserved = baseRow(1);
  badRev1Reserved[126] = 1;
  cases.push(badRev1Reserved);

  const badRev2Flags = baseRow(2);
  badRev2Flags[126] = 0x80000000 >>> 0;
  cases.push(badRev2Flags);

  const badRev3Flags = baseRow(3);
  badRev3Flags[126] = 0x80000000 >>> 0;
  cases.push(badRev3Flags);

  const badDispOverride = baseRow(2);
  badDispOverride[120] = 0xffffffff;
  cases.push(badDispOverride);

  for (const input of cases) {
    expectRowParity(input, 77);
    expectRowParity(input, 78); // repeat so malformed cache identity paths are exercised
  }

  // Malformed -> fixed in place recovers without stale negative caching.
  const rec = baseRow(1);
  rec[126] = 1;
  expectRowParity(rec, 80);
  rec[126] = 0;
  expectRowParity(rec, 80);
  assert.equal(normalizeStyleRowForKernel(rec, 5, 80).row.length, STYLE_STRIDE_U32);
});

function emptySideTables() {
  return {
    gradients: [], shadows: [], transforms: [], clipShapes: [], filters: [],
    backdropFilters: [], backgroundLayers: [], gridTracks: [], animations: [],
    textExtras: [], tableStyles: [], images: [],
  };
}

function buildStagingScene(nodeCount = 200) {
  const sharedA = baseRow(2);
  sharedA[90] = f32Bits(0.45);
  const sharedB = baseRow(2);
  sharedB[89] = f32Bits(0.75);
  const sideTables = emptySideTables();
  const plainRowA = Array.from(sharedA);
  const nodes = [];
  const rows = new Map();
  const boxes = new Map();
  const extras = new Map();
  let id = 1;
  const root = { nodeType: 1, nodeId: id++, tagName: 'DIV', childNodes: [] };
  rows.set(root, baseRow(2));
  boxes.set(root, { x: 0, y: 0, width: 1200, height: 800 });
  nodes.push(root);
  for (let i = 0; i < nodeCount; i += 1) {
    const n = { nodeType: 1, nodeId: id++, tagName: 'DIV', childNodes: [], parentNode: root };
    root.childNodes.push(n);
    const pick = i % 4;
    const r = pick === 0 ? sharedA : (pick === 1 ? sharedB : (pick === 2 ? sharedA.slice() : plainRowA));
    rows.set(n, r);
    boxes.set(n, { x: (i % 20) * 50, y: Math.floor(i / 20) * 40, width: 40, height: 30 });
    if (i % 10 === 0) {
      extras.set(n, { fontSize: 16 });
    }
    nodes.push(n);
  }
  const input = {
    root,
    viewport: { width: 1200, height: 800, dpr: 1 },
    styleOf: () => null,
    layoutOf: (node) => boxes.get(node) || null,
    boxExtrasOf: (node) => extras.get(node) || null,
    styleRecordV2Of: (node) => {
      const v = rows.get(node);
      return v || null;
    },
    styleRecordV2SideTables: sideTables,
  };
  return { input, root, nodes, rows, boxes, extras, sharedA, sharedB, plainRowA };
}

function snapshotPrepared(prepared) {
  return {
    nodeWords: Array.from(prepared.nodeWords),
    childrenWords: Array.from(prepared.childrenWords),
    styleWords: Array.from(prepared.styleWords),
    runWords: Array.from(prepared.runWords),
    glyphWords: Array.from(prepared.glyphWords),
    stats: { ...prepared.stats },
  };
}

test('M889 staging: 200 nodes sharing style rows and in-place mutations match fresh-input baseline words', () => {
  const scene = buildStagingScene(200);
  const first = snapshotPrepared(preparePlanInput(scene.input, { coreAbiVersion: 5 }));
  const second = snapshotPrepared(preparePlanInput(scene.input, { coreAbiVersion: 5 }));
  assert.deepEqual(second, first, 'sequential builds over shared row objects are byte-identical');

  // Build an independent fresh-input reference (all row containers newly cloned).
  const freshScene = buildStagingScene(200);
  for (const n of freshScene.nodes) {
    const r = freshScene.rows.get(n);
    freshScene.rows.set(n, ArrayBuffer.isView(r) ? r.slice() : r.slice());
  }
  assert.deepEqual(snapshotPrepared(preparePlanInput(freshScene.input, { coreAbiVersion: 5 })), first);

  // In-place edits on shared row objects must reflect immediately in staged words.
  const mutations = [
    [sharedTarget(scene), 89, f32Bits(0.11)],
    [scene.sharedA, 90, f32Bits(0.62)],
    [scene.sharedA, 91, f32Bits(0.33)],
    [scene.sharedA, 28, f32Bits(7)],
    [scene.sharedA, 100, f32Bits(0.6)],
    [scene.sharedB, 86, 3],
    [scene.sharedB, 105, f32Bits(2.5)],
    [scene.sharedB, 106, f32Bits(700)],
  ];
  for (const [target, word, value] of mutations) {
    target[word] = value;
    const got = preparePlanInput(scene.input, { coreAbiVersion: 5 });
    const freshRows = new Map();
    for (const [node, r] of scene.rows.entries()) {
      freshRows.set(node, Array.from(r));
    }
    const baselineInput = {
      ...scene.input,
      styleRecordV2Of: (node) => freshRows.get(node) || null,
    };
    const baseline = preparePlanInput(baselineInput, { coreAbiVersion: 5 });
    assert.deepEqual(snapshotPrepared(got).styleWords, snapshotPrepared(baseline).styleWords, `styleWords after mutating word ${word}`);
    assert.deepEqual(Array.from(got.nodeWords), Array.from(baseline.nodeWords));
  }

  // Pseudo overrides: pseudo rows share element rows with overrides on pseudoRef words.
  const pseudoScene = buildStagingScene(40);
  const withPseudo = {
    ...pseudoScene.input,
    pseudoElements: (node) => {
      if (node.nodeId % 2 !== 0) return null;
      const row = baseRow(2);
      row[111] = 0;
      row[87] = node.nodeId % 4 === 0 ? 0 : 0;
      row[89] = f32Bits(0.55);
      return [{ pseudo: '::before', style: row, styleRecordV2: row, content: 'hi', layoutBox: { x: 5, y: 5, w: 30, h: 12 } }];
    },
  };
  const p1 = snapshotPrepared(preparePlanInput(withPseudo, { coreAbiVersion: 5 }));
  const p2 = snapshotPrepared(preparePlanInput(withPseudo, { coreAbiVersion: 5 }));
  assert.deepEqual(p2, p1, 'pseudo staging repeat is byte-identical');
});

function sharedTarget(scene) {
  return scene.sharedB;
}

test('M889 buildPlan smoke: adapter buildPlan with shared rows and malformed fallback matches baseline behavior', () => {
  const scene = buildStagingScene(64);
  const adapter = createRenderPlanCoreAdapter(V5_BINDING);
  try {
    const first = adapter.buildPlan(scene.input);
    assert.equal(first.ok, true);
    assert.ok(first.itemCount > 0);
    const snap1 = {
      items: Array.from(first.itemWords),
      instances: Array.from(first.instances),
      styleStats: { ...first.stats },
    };
    const second = adapter.buildPlan(scene.input);
    assert.deepEqual({
      items: Array.from(second.itemWords),
      instances: Array.from(second.instances),
      styleStats: { ...second.stats },
    }, snap1);

    // Mutate shared row display word to display:none (enum none = 1? check DISPLAY from row[1]=2 block; set 0 none? use override word 120).
    scene.sharedA[120] = 0;
    scene.sharedA[1] = 0;
    const third = adapter.buildPlan(scene.input);
    const freshRows = new Map();
    for (const [node, r] of scene.rows.entries()) freshRows.set(node, r.slice());
    const baseline = adapter.buildPlan({ ...scene.input, styleRecordV2Of: (n) => freshRows.get(n) || null });
    assert.deepEqual(Array.from(third.itemWords), Array.from(baseline.itemWords));
    assert.deepEqual(Array.from(third.instances), Array.from(baseline.instances));

    // Malformed non-v2 plain object passed to styleRecordV2Of fails closed identically on both paths.
    const badRows = new Map(scene.rows);
    badRows.set(scene.nodes[1], new Uint32Array(64));
    const badInput = { ...scene.input, styleRecordV2Of: (n) => badRows.get(n) || null };
    assert.throws(() => adapter.buildPlan(badInput), (err) => err instanceof RenderPlanCoreError);
    assert.throws(() => adapter.buildPlan(badInput), (err) => err instanceof RenderPlanCoreError);
  } finally {
    adapter.dispose();
  }
});

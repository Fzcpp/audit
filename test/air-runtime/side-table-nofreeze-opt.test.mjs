// M1064: host-animation-sampler decodes local lazyDecodedTables through decodeUst1
// instead of decodeOutputSideTables (deep-frozen shared cache) when sampled
// tRef/sRef fall outside effectiveTables.
//
// Verifies with the committed wasm core:
//   - the !tOk || !sOk branch inside sample() is genuinely entered for both
//     transform refs (!tOk) and shadow refs (!sOk), and still decodes once per
//     sample() call across multiple visits (in-memory counter injection into a
//     temporary module mirror under the worktree out/ directory);
//   - sample() contracts, rows, rowOf and decoded overrides match the pinned
//     40-char BASELINE_SHA sampler module field-for-field (deepStrictEqual);
//   - decodeUst1(bytes) produces the exact same document field values as
//     decodeOutputSideTables(words) and decodeUst1FrozenShared(bytes) on real
//     UST1 side-table bytes (including kernel-emitted sideTablesWords), and
//     decodeRowOverrides returns identical overrides from either document.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createSideTables, SIDE_TABLE_KIND } from '../../src/air-contracts/style-side-tables-core.mjs';
import { STYLE_V2_ENUM, STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import * as ust1CodecNamespace from '../../src/air-contracts/ust1-codec.mjs';
import { decodeUst1, decodeUst1FrozenShared, encodeUst1 } from '../../src/air-contracts/ust1-codec.mjs';
import {
  decodeOutputSideTables,
  decodeRowOverrides,
} from '../../src/air-runtime/anim-kernel-adapter.mjs';
import * as branchNamespace from '../../src/air-runtime/host-animation-sampler.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE_ROOT = path.resolve(HERE, '..', '..');
const MODULE_REL = 'src/air-runtime/host-animation-sampler.mjs';
const MODULE_ABS = path.join(WORKTREE_ROOT, MODULE_REL);
const MODULE_DIR = path.dirname(MODULE_ABS);
const BASELINE_SHA = '8ffa498804ea167e197df3abcaf6d23cbbd9c55b';
const MIRROR_DIR = path.join(WORKTREE_ROOT, 'out', `m1064-side-table-test-${process.pid}`);

const CORE_WASM = new Uint8Array(readFileSync(path.join(WORKTREE_ROOT, 'crates/audit-core/dist/audit_core.wasm')));

function instantiate() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});
  const exportsObj = { memory: instance.exports.memory };
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  return { exports: exportsObj, memory: instance.exports.memory };
}

const VALUE_CORE_ADAPTER = createValueCoreAdapter(instantiate());
let priorValueCoreProvider = null;

test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => VALUE_CORE_ADAPTER);
  mkdirSync(MIRROR_DIR, { recursive: true });
});

test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
  rmSync(MIRROR_DIR, { recursive: true, force: true });
});

function rewriteRelativeImports(source) {
  return source.replace(
    /(from\s+['"])(\.{1,2}\/[^'"]+)(['"])/g,
    (_m, pre, spec, post) => `${pre}${pathToFileURL(path.resolve(MODULE_DIR, spec)).href}${post}`,
  );
}

async function loadBaselineModule() {
  assert.match(BASELINE_SHA, /^[0-9a-f]{40}$/);
  const source = execFileSync('git', ['show', `${BASELINE_SHA}:${MODULE_REL}`], {
    cwd: WORKTREE_ROOT,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  assert.ok(source.includes('lazyDecodedTables = decodeOutputSideTables(result.sideTablesWords);'));
  const rewritten = rewriteRelativeImports(source);
  assert.notEqual(rewritten, source);
  const file = path.join(MIRROR_DIR, 'host-animation-sampler-baseline.mjs');
  writeFileSync(file, rewritten, 'utf8');
  return import(pathToFileURL(file).href);
}

async function loadInstrumentedModule() {
  const source = readFileSync(MODULE_ABS, 'utf8');
  assert.ok(!source.includes('\r'), 'module uses LF line endings');
  assert.ok(source.includes('uncached: true'), 'sampler lazy path passes { uncached: true } to decodeUst1');
  assert.ok(
    !source.includes('lazyDecodedTables = decodeOutputSideTables('),
    'sampler lazy path no longer calls decodeOutputSideTables',
  );
  assert.ok(
    source.includes('decodeOutputSideTables(ust1Words)'),
    'ensureSynthesisDoc still decodes synthesis doc via decodeOutputSideTables',
  );

  let instrumented = rewriteRelativeImports(source);
  const branchAnchor = '} else if (result.sideTablesWords && result.sideTablesWords.length > 0) {';
  assert.ok(instrumented.includes(branchAnchor), 'else-if side-tables branch anchor present');
  instrumented = instrumented.replace(
    branchAnchor,
    `${branchAnchor}
            globalThis.__m1064BranchHits = (globalThis.__m1064BranchHits || 0) + 1;
            globalThis.__m1064MissKinds = globalThis.__m1064MissKinds || [];
            globalThis.__m1064MissKinds.push((tOk ? 0 : 1) | (sOk ? 0 : 2));`,
  );

  const lazyPattern = /if \(lazyDecodedTables === null\)\s*\{/;
  assert.match(instrumented, lazyPattern, 'lazy single-decode guard present');
  instrumented = instrumented.replace(
    lazyPattern,
    'if (lazyDecodedTables === null) {\n              globalThis.__m1064LazyDecodes = (globalThis.__m1064LazyDecodes || 0) + 1;',
  );

  const appliedAnchor = 'if (overrides !== null) overridesApplied += 1;';
  assert.ok(instrumented.includes(appliedAnchor), 'overridesApplied anchor present');
  instrumented = instrumented.replace(
    appliedAnchor,
    `${appliedAnchor}
        globalThis.__m1064Overrides = globalThis.__m1064Overrides || [];
        globalThis.__m1064Overrides.push(overrides);`,
  );

  const file = path.join(MIRROR_DIR, 'host-animation-sampler-instrumented.mjs');
  writeFileSync(file, instrumented, 'utf8');
  return import(pathToFileURL(file).href);
}

const baselineModule = await loadBaselineModule();
const instrumentedModule = await loadInstrumentedModule();

function emptyTables() {
  const tables = {};
  for (const kind of SIDE_TABLE_KIND) tables[kind] = [];
  return tables;
}

function makeTransformRow(offsetX) {
  return {
    matrix: [1, 0, 0, 1, offsetX, -offsetX],
    originX: { unit: 0, value: 0, pxTerm: 0 },
    originY: { unit: 0, value: 0, pxTerm: 0 },
    originZ: { unit: 0, value: 0, pxTerm: 0 },
    translatePercentX: 0,
    translatePercentY: 0,
    perspective: { unit: 0, value: 0, pxTerm: 0 },
  };
}

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function f32Bits(value) {
  f32Scratch[0] = Math.fround(value);
  return u32Scratch[0] >>> 0;
}

function baseRow(opacity = 1) {
  const row = new Uint32Array(128);
  row[STYLE_V2_WORD.SCHEMA_REV] = 3;
  row[1] = STYLE_V2_ENUM.display.block;
  row[83] = 1;
  row[84] = f32Bits(opacity);
  return row;
}

const KEYFRAMES = Object.freeze({
  spin: Object.freeze([
    Object.freeze({ offset: 0, declarations: Object.freeze({ transform: 'rotate(0deg)' }) }),
    Object.freeze({ offset: 1, declarations: Object.freeze({ transform: 'rotate(270deg)' }) }),
  ]),
  move: Object.freeze([
    Object.freeze({ offset: 0, declarations: Object.freeze({ transform: 'translate(0px, 0px) scale(1)' }) }),
    Object.freeze({ offset: 1, declarations: Object.freeze({ transform: 'translate(120px, 64px) scale(1.6)' }) }),
  ]),
  shadow: Object.freeze([
    Object.freeze({
      offset: 0,
      declarations: Object.freeze({
        'box-shadow': '0px 0px 0px 0px rgb(0, 0, 0)',
        'text-shadow': '1px 2px 3px blue',
      }),
    }),
    Object.freeze({
      offset: 1,
      declarations: Object.freeze({
        'box-shadow': '6px 8px 10px 2px rgba(20, 40, 60, 0.75)',
        'text-shadow': '3px 5px 7px rgba(200, 100, 50, 0.9)',
      }),
    }),
  ]),
  combo: Object.freeze([
    Object.freeze({
      offset: 0,
      declarations: Object.freeze({
        opacity: '0.2',
        transform: 'translate(0px, 0px) rotate(0deg)',
        'box-shadow': '0px 0px 0px 0px rgba(0, 0, 0, 0.1)',
      }),
    }),
    Object.freeze({
      offset: 1,
      declarations: Object.freeze({
        opacity: '0.9',
        transform: 'translate(40px, 25px) rotate(90deg)',
        'box-shadow': '8px 9px 11px 3px rgba(12, 34, 56, 0.85)',
      }),
    }),
  ]),
});

const keyframesOf = (name) => KEYFRAMES[name] || null;

function buildScenarioInputs(kind, tables) {
  const nodes = Array.from({ length: 6 }, (_, i) => ({ nodeId: 9100 + i, nodeType: 1 }));
  const visits = [];
  const animationNames = kind === 'combo'
    ? ['spin', 'move', 'shadow', 'combo', 'spin', 'shadow']
    : new Array(nodes.length).fill(kind);
  for (let i = 0; i < nodes.length; i += 1) {
    visits.push({
      node: nodes[i],
      styleRecordV2: baseRow(0.6 + i * 0.05),
      style: { animation: `${animationNames[i]} 1200ms linear infinite both` },
    });
  }
  visits.push({
    node: nodes[0],
    pseudo: '::before',
    styleRecordV2: baseRow(0.8),
    style: { animation: `${kind === 'combo' ? 'shadow' : kind} 900ms ease-in-out infinite alternate` },
  });
  return { visits, tables, nodes };
}

function snapshotContract(contract, nodes) {
  const rowOfResults = [];
  for (const node of nodes) {
    for (const pseudo of [undefined, null, '', '::before', '::after']) {
      const hit = contract.rowOf(node, pseudo);
      rowOfResults.push(hit === null ? null : Array.from(hit.row));
    }
  }
  const hitById = contract.rowOf({ nodeId: nodes[0].nodeId }, null);
  return {
    active: contract.active,
    stats: { ...contract.stats },
    animationMeta: contract.animationMeta === null ? null : { ...contract.animationMeta },
    transitionMeta: contract.transitionMeta === null ? null : { ...contract.transitionMeta },
    sideTables: contract.sideTables === null ? null : Array.from(contract.sideTables),
    rowOfResults,
    rowOfByNodeIdRow: hitById === null ? null : Array.from(hitById.row),
  };
}

function runScenario(mod, kind, prefilled, frameCount) {
  const tables = emptyTables();
  if (prefilled) {
    tables.transforms.push(makeTransformRow(3), makeTransformRow(7));
  }
  const { visits, nodes } = buildScenarioInputs(kind, tables);
  const sampler = mod.createHostAnimationSampler({ core: instantiate() });
  const snapshots = [];
  try {
    for (let f = 0; f < frameCount; f += 1) {
      const contract = sampler.sample({
        visits,
        tables,
        timeMs: 80 + f * 137 + (prefilled ? 19 : 0),
        keyframesOf,
        transitions: false,
      });
      snapshots.push(snapshotContract(contract, nodes));
      if (contract.sideTables && contract.sideTables.length > 0) {
        const bytes = new Uint8Array(
          contract.sideTables.buffer,
          contract.sideTables.byteOffset,
          contract.sideTables.byteLength,
        );
        snapshots[snapshots.length - 1].realKernelDoc = decodeUst1FrozenShared(bytes);
      }
    }
  } finally {
    sampler.dispose();
  }
  return snapshots;
}

test('M1064 export surface is unchanged from baseline', () => {
  assert.deepStrictEqual(Object.keys(branchNamespace).sort(), Object.keys(baselineModule).sort());
  assert.equal(decodeUst1.length, 1, 'decodeUst1.length stays 1 with default options parameter');
  assert.equal(Object.keys(ust1CodecNamespace).length, 57, 'ust1-codec named export count stays 57');
});

test('M1064 target !tOk || !sOk lazy branch is hit, lazily decoded once per sample(), and matches baseline', () => {
  globalThis.__m1064BranchHits = 0;
  globalThis.__m1064LazyDecodes = 0;
  globalThis.__m1064MissKinds = [];
  globalThis.__m1064Overrides = [];

  try {
    const cases = [
      { kind: 'spin', prefilled: false },
      { kind: 'move', prefilled: true },
      { kind: 'shadow', prefilled: false },
      { kind: 'shadow', prefilled: true },
      { kind: 'combo', prefilled: false },
      { kind: 'combo', prefilled: true },
    ];
    for (const spec of cases) {
      const beforeHits = globalThis.__m1064BranchHits;
      const beforeDecodes = globalThis.__m1064LazyDecodes;
      const frameCount = 6;
      const actual = runScenario(instrumentedModule, spec.kind, spec.prefilled, frameCount);
      const expected = runScenario(baselineModule, spec.kind, spec.prefilled, frameCount);
      assert.deepStrictEqual(actual, expected, `${spec.kind} (prefilled=${spec.prefilled}) contract/rowOf/sideTables parity with baseline`);

      const caseHits = globalThis.__m1064BranchHits - beforeHits;
      const caseDecodes = globalThis.__m1064LazyDecodes - beforeDecodes;
      assert.ok(caseHits > frameCount, `${spec.kind} must hit the lazy branch multiple times (got ${caseHits})`);
      assert.ok(caseDecodes > 0, `${spec.kind} must trigger lazy decode (got ${caseDecodes})`);
      assert.ok(
        caseDecodes <= caseHits / 2,
        `${spec.kind} lazy decode stays amortized across visits within one sample() (decodes=${caseDecodes}, branchHits=${caseHits})`,
      );
      for (const snap of actual) {
        assert.ok(snap.stats.overridesApplied > 0, `${spec.kind} produced non-null overrides`);
      }
    }

    const kinds = new Set(globalThis.__m1064MissKinds);
    assert.ok(kinds.has(1) || kinds.has(3), '!tOk (transform ref beyond effectiveTables.transforms) branch was hit');
    assert.ok(kinds.has(2) || kinds.has(3), '!sOk (shadow ref beyond effectiveTables.shadows) branch was hit');
    assert.ok(globalThis.__m1064BranchHits >= 150, `expected broad branch coverage, got ${globalThis.__m1064BranchHits}`);

    const overrides = globalThis.__m1064Overrides.filter((o) => o !== null);
    assert.ok(overrides.length >= 100, 'overrides were produced through the lazy-decoded tables');
    assert.ok(overrides.some((o) => Array.isArray(o.transform)), 'transform overrides decoded from appended UST1 rows');
    assert.ok(overrides.some((o) => Array.isArray(o.shadowRef) && o.shadowRef.length > 0), 'shadow overrides decoded from appended UST1 rows');
    assert.ok(overrides.some((o) => Array.isArray(o.textShadowRef) && o.textShadowRef.length > 0), 'text-shadow overrides decoded');
    for (const o of overrides) {
      if (o.transform) {
        assert.equal(Object.isFrozen(o.transform), false, 'override transform matrix is a fresh unfrozen array');
        assert.ok(o.transform.every((v) => Number.isFinite(v)));
      }
    }
  } finally {
    delete globalThis.__m1064BranchHits;
    delete globalThis.__m1064LazyDecodes;
    delete globalThis.__m1064MissKinds;
    delete globalThis.__m1064Overrides;
  }
});

function wordsFromBytes(bytes) {
  assert.equal(bytes.byteLength % 4, 0);
  return new Uint32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

function bytesFromWords(words) {
  const out = new Uint8Array(words.length * 4);
  const view = new DataView(out.buffer);
  for (let i = 0; i < words.length; i += 1) view.setUint32(i * 4, words[i] >>> 0, true);
  return out;
}

test('M1064 decodeUst1(bytes) doc values and decodeRowOverrides outputs match decodeOutputSideTables(words)', () => {
  const tables = createSideTables();
  for (let i = 0; i < 24; i += 1) tables.transforms.push(makeTransformRow(i * 3.5 + 0.25));
  const strings = ['m1064-anim-a', 'm1064-anim-b'];
  const fixtureBytes = encodeUst1({ tables, strings, styleCount: 24 }, { canonical: false });
  assert.ok(fixtureBytes.byteLength > 1024, 'real UST1 fixture exceeds 1 KiB');

  // Unaligned byte view exercises byte-view decoding, plus exact words view.
  const padded = new Uint8Array(fixtureBytes.byteLength + 8);
  padded.set(fixtureBytes, 4);
  const unalignedBytes = new Uint8Array(padded.buffer, 4, fixtureBytes.byteLength);

  const sampler = branchNamespace.createHostAnimationSampler({ core: instantiate() });
  const kernelWordsList = [];
  try {
    const kt = emptyTables();
    const nodes = [{ nodeId: 4242, nodeType: 1 }, { nodeId: 4243, nodeType: 1 }];
    const visits = nodes.map((node, i) => ({
      node,
      styleRecordV2: baseRow(),
      style: { animation: `${i === 0 ? 'combo' : 'shadow'} 1000ms linear infinite both` },
    }));
    for (let f = 0; f < 4; f += 1) {
      const c = sampler.sample({ visits, tables: kt, timeMs: 50 + f * 210, keyframesOf, transitions: false });
      if (c.sideTables && c.sideTables.length > 0) kernelWordsList.push(c.sideTables.slice());
      for (const node of nodes) {
        const hit = c.rowOf(node);
        if (hit) {
          const outRow = hit.row;
          const inRow = baseRow(0.5);
          const mask = 0x7ff & 0x35b;
          const docUst1 = decodeUst1(new Uint8Array(
            c.sideTables.buffer,
            c.sideTables.byteOffset,
            c.sideTables.byteLength,
          ), { uncached: true });
          const docFrozen = decodeOutputSideTables(c.sideTables);
          assert.deepStrictEqual(
            decodeRowOverrides(inRow, outRow, docUst1, mask),
            decodeRowOverrides(inRow, outRow, docFrozen, mask),
            `frame ${f} node ${node.nodeId} decodeRowOverrides identical from decodeUst1 vs decodeOutputSideTables`,
          );
        }
      }
    }
  } finally {
    sampler.dispose();
  }
  assert.ok(kernelWordsList.length > 0, 'real kernel emitted non-empty sideTablesWords during animations');

  const pairs = [
    { label: 'encoded fixture', words: wordsFromBytes(fixtureBytes), bytes: unalignedBytes },
    ...kernelWordsList.map((words, i) => ({ label: `kernel sideTablesWords[${i}]`, words, bytes: bytesFromWords(words) })),
  ];

  for (const pair of pairs) {
    const viaUst1 = decodeUst1(pair.bytes, { uncached: true });
    const viaUst1Default = decodeUst1(pair.bytes);
    const viaAdapter = decodeOutputSideTables(pair.words);
    const viaFrozenShared = decodeUst1FrozenShared(pair.bytes);
    assert.ok(viaAdapter !== null && viaFrozenShared !== null);
    for (const field of ['header', 'directory', 'tables', 'strings', 'styleCount']) {
      assert.deepStrictEqual(viaUst1[field], viaAdapter[field], `${pair.label}: ${field} deepStrictEqual decodeOutputSideTables`);
      assert.deepStrictEqual(viaUst1[field], viaFrozenShared[field], `${pair.label}: ${field} deepStrictEqual decodeUst1FrozenShared`);
      assert.deepStrictEqual(viaUst1[field], viaUst1Default[field], `${pair.label}: ${field} deepStrictEqual default decodeUst1`);
    }
    assert.deepStrictEqual(viaUst1, viaFrozenShared, `${pair.label}: whole doc deepStrictEqual decodeUst1FrozenShared`);
    assert.deepStrictEqual(viaUst1, viaAdapter, `${pair.label}: whole doc deepStrictEqual decodeOutputSideTables`);
    assert.equal(Object.isFrozen(viaUst1), false, 'decodeUst1(..., { uncached: true }) root is not frozen');
    assert.equal(Object.isFrozen(viaUst1.tables), false, 'uncached tables object is not frozen');
    assert.equal(Object.isFrozen(viaUst1.tables.transforms), false, 'uncached transforms array is not frozen');
    if (viaUst1.tables.transforms.length > 0) {
      assert.equal(Object.isFrozen(viaUst1.tables.transforms[0]), false, 'uncached transform row is not frozen');
      assert.equal(Object.isFrozen(viaUst1.tables.transforms[0].matrix), false, 'uncached transform matrix is not frozen');
    }
    assert.equal(Object.isFrozen(viaFrozenShared), true, 'shared frozen memo document is frozen');
  }

  assert.throws(() => decodeUst1(new Uint8Array(4), { uncached: true }), RangeError);
  assert.throws(() => decodeUst1(fixtureBytes, null), TypeError);
  assert.throws(() => decodeUst1(fixtureBytes, []), TypeError);
  assert.throws(() => decodeUst1(fixtureBytes, { uncached: 'yes' }), TypeError);
  assert.deepStrictEqual(
    decodeUst1(fixtureBytes, { uncached: false }),
    decodeUst1(fixtureBytes),
    '{ uncached: false } keeps default cached behavior',
  );
});

function makeLargeUst1Bytes(transformCount, salt = 0) {
  const tables = createSideTables();
  for (let i = 0; i < transformCount; i += 1) {
    tables.transforms.push(makeTransformRow(i * 1.75 + salt));
  }
  return encodeUst1({ tables, strings: [], styleCount: transformCount }, { canonical: false });
}

function withFreezeSpy(fn) {
  const orig = Object.freeze;
  let count = 0;
  Object.freeze = function spyFreeze(value) {
    count += 1;
    return orig(value);
  };
  try {
    return fn(() => count);
  } finally {
    Object.freeze = orig;
  }
}

test('M1064 Object.freeze spy: decodeUst1(..., { uncached: true }) performs 0 freezes on cold 1000-row UST1 and skips shared memo', () => {
  const bytesColdUncached = makeLargeUst1Bytes(1000, 13.37);
  const bytesColdDefault = makeLargeUst1Bytes(1000, 77.13);
  assert.ok(bytesColdUncached.byteLength > 4096, '1000-row UST1 payload is large enough to represent real side tables');

  const uncachedResult = withFreezeSpy((getCount) => {
    const out = decodeUst1(bytesColdUncached, { uncached: true });
    assert.equal(getCount(), 0, 'uncached decodeUst1 performs zero Object.freeze calls');
    return out;
  });
  assert.equal(Object.isFrozen(uncachedResult), false);
  assert.equal(uncachedResult.tables.transforms.length, 1000);

  const again = withFreezeSpy((getCount) => {
    const out = decodeUst1(bytesColdUncached, { uncached: true });
    assert.equal(getCount(), 0, 'second uncached decode also performs zero Object.freeze calls');
    return out;
  });
  assert.notEqual(again, uncachedResult, 'uncached decode returns a fresh document rather than shared memo entry');
  assert.deepStrictEqual(again, uncachedResult);

  const defaultResult = withFreezeSpy((getCount) => {
    const out = decodeUst1(bytesColdDefault);
    assert.ok(getCount() > 1000, `default cold decodeUst1 deep-freezes the graph (freeze calls=${getCount()})`);
    return out;
  });
  assert.deepStrictEqual(defaultResult, decodeUst1FrozenShared(bytesColdDefault), 'default decodeUst1 data matches shared frozen decode');

  const frozenSharedForUncached = decodeUst1FrozenShared(bytesColdUncached);
  for (const field of ['header', 'directory', 'tables', 'strings', 'styleCount']) {
    assert.deepStrictEqual(uncachedResult[field], frozenSharedForUncached[field], `uncached ${field} deepStrictEqual decodeUst1FrozenShared`);
  }
  assert.deepStrictEqual(uncachedResult, frozenSharedForUncached);
});

test('M1064 sampler.sample() eliminates per-frame deepFreezeUst1 Object.freeze storm on the lazy side-table branch', () => {
  const nodes = Array.from({ length: 4 }, (_, i) => ({ nodeId: 8800 + i, nodeType: 1 }));
  const visits = nodes.map((node, i) => ({
    node,
    styleRecordV2: baseRow(),
    style: { animation: `${i % 2 === 0 ? 'combo' : 'move'} 1100ms linear infinite both` },
  }));

  function runFreezes(mod) {
    const sampler = mod.createHostAnimationSampler({ core: instantiate() });
    const out = [];
    try {
      for (let f = 0; f < 5; f += 1) {
        const tables = emptyTables();
        for (let i = 0; i < 120; i += 1) tables.transforms.push(makeTransformRow(i * 2 + f * 0.137));
        let contract = null;
        const count = withFreezeSpy((getCount) => {
          contract = sampler.sample({ visits, tables, timeMs: 130 + f * 97, keyframesOf, transitions: false });
          return getCount();
        });
        out.push({ count, stats: { ...contract.stats } });
      }
    } finally {
      sampler.dispose();
    }
    return out;
  }

  const baselineRuns = runFreezes(baselineModule);
  const branchRuns = runFreezes(branchNamespace);
  for (let f = 0; f < baselineRuns.length; f += 1) {
    assert.deepStrictEqual(branchRuns[f].stats, baselineRuns[f].stats, `frame ${f} stats match baseline`);
    assert.ok(branchRuns[f].stats.overridesApplied > 0, `frame ${f} hit overrides path`);
    assert.ok(
      branchRuns[f].count < baselineRuns[f].count,
      `frame ${f} Object.freeze calls drop (branch=${branchRuns[f].count} vs baseline=${baselineRuns[f].count})`,
    );
    assert.ok(
      baselineRuns[f].count - branchRuns[f].count > 500,
      `frame ${f} skips >500 deepFreezeUst1 Object.freeze calls (saved=${baselineRuns[f].count - branchRuns[f].count})`,
    );
  }
});

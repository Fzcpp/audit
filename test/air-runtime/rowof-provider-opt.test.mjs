import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { SIDE_TABLE_KIND } from '../../src/air-contracts/style-side-tables-core.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import * as branchNamespace from '../../src/air-runtime/host-animation-sampler.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE_ROOT = path.resolve(HERE, '..', '..');
const MODULE_REL = 'src/air-runtime/host-animation-sampler.mjs';
const BASELINE_SHA = '5067c5acdb46c8b5693452a4e5cf20076e9f13b9';

const CORE_WASM = new Uint8Array(
  readFileSync(path.join(WORKTREE_ROOT, 'crates/audit-core/dist/audit_core.wasm')),
);

function instantiate() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  return { exports: exportsObj, memory: instance.exports.memory };
}

const VALUE_CORE_ADAPTER = createValueCoreAdapter(instantiate());
let priorValueCoreProvider = null;
test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => VALUE_CORE_ADAPTER);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

function loadBaselineModule() {
  const source = execFileSync('git', ['show', `${BASELINE_SHA}:${MODULE_REL}`], {
    cwd: WORKTREE_ROOT,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  assert.match(BASELINE_SHA, /^[0-9a-f]{40}$/);
  const moduleDir = path.dirname(path.join(WORKTREE_ROOT, MODULE_REL));
  const rewritten = source.replace(
    /(from\s+['"])(\.{1,2}\/[^'"]+)(['"])/g,
    (_m, pre, spec, post) => `${pre}${pathToFileURL(path.resolve(moduleDir, spec)).href}${post}`,
  );
  assert.notEqual(rewritten, source, 'baseline relative imports resolved to worktree src tree');
  const dir = mkdtempSync(path.join(tmpdir(), 'm1048-rowof-baseline-'));
  const file = path.join(dir, 'host-animation-sampler-baseline.mjs');
  writeFileSync(file, rewritten, 'utf8');
  return { dir, url: pathToFileURL(file).href };
}

const baselineLocation = loadBaselineModule();
let baselineModule = null;
try {
  baselineModule = await import(baselineLocation.url);
} finally {
  rmSync(baselineLocation.dir, { recursive: true, force: true });
}

function emptyTables() {
  const tables = {};
  for (const kind of SIDE_TABLE_KIND) tables[kind] = [];
  return tables;
}

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function f32Bits(value) {
  f32Scratch[0] = Math.fround(value);
  return u32Scratch[0] >>> 0;
}

function baseRow(seed) {
  const row = new Uint32Array(128);
  row[STYLE_V2_WORD.SCHEMA_REV] = 3;
  row[83] = 1;
  row[84] = f32Bits(0.05 + (seed % 17) * 0.05);
  return row;
}

const KEYFRAMES = Object.freeze({
  fade: Object.freeze([
    Object.freeze({ offset: 0, declarations: Object.freeze({ opacity: '0' }) }),
    Object.freeze({ offset: 1, declarations: Object.freeze({ opacity: '1' }) }),
  ]),
});

function keyframesOf(name) {
  return KEYFRAMES[name] || null;
}

function buildScenarios() {
  const scenarios = [];

  {
    const nodes = Array.from({ length: 6 }, (_, i) => ({
      nodeId: 7001 + i,
      nodeType: 1,
      tagName: 'DIV',
    }));
    const visits = [];
    nodes.forEach((node, i) => {
      visits.push({
        node,
        pseudo: null,
        styleRecordV2: baseRow(i * 3),
        style: { animation: 'fade 1000ms linear running' },
      });
      if (i !== 2 && i !== 5) {
        visits.push({
          node,
          pseudo: '::before',
          styleRecordV2: baseRow(i * 3 + 1),
          style: { animation: 'fade 800ms linear running' },
        });
      }
      if (i % 3 !== 1) {
        visits.push({
          node,
          pseudo: '::after',
          styleRecordV2: baseRow(i * 3 + 2),
          style: { animation: 'fade 600ms ease-out running' },
        });
      }
    });
    scenarios.push({ name: 'element-and-pseudo-rows', visits, nodes });
  }

  {
    const byNodeOnly = { nodeId: 8101, nodeType: 1 };
    const nodeIdFallbackTarget = { nodeId: 8200, nodeType: 1 };
    const nodeIdOwnerB = { nodeId: 8200, nodeType: 1 };
    const sharedIdObj = { nodeId: 8300, nodeType: 1 };
    const nullNodeIdHolder = { nodeType: 1 };
    const visits = [
      {
        node: byNodeOnly,
        pseudo: null,
        styleRecordV2: baseRow(31),
        style: { animation: 'fade 700ms linear' },
      },
      {
        node: byNodeOnly,
        pseudo: '::before',
        styleRecordV2: baseRow(32),
        style: { animation: 'fade 700ms linear' },
      },
      {
        node: null,
        nodeId: 8401,
        pseudo: null,
        styleRecordV2: baseRow(33),
        style: { animation: 'fade 500ms linear' },
      },
      {
        node: null,
        nodeId: 8401,
        pseudo: '::after',
        styleRecordV2: baseRow(34),
        style: { animation: 'fade 500ms linear' },
      },
      {
        node: nodeIdFallbackTarget,
        nodeId: 8200,
        pseudo: null,
        styleRecordV2: baseRow(35),
        style: { animation: 'fade 400ms linear' },
      },
      {
        node: nodeIdOwnerB,
        nodeId: 8200,
        pseudo: null,
        styleRecordV2: baseRow(36),
        style: { animation: 'fade 400ms linear' },
      },
      {
        node: nodeIdOwnerB,
        nodeId: 8200,
        pseudo: '::before',
        styleRecordV2: baseRow(37),
        style: { animation: 'fade 400ms linear' },
      },
      {
        node: sharedIdObj,
        nodeId: 8300,
        pseudo: '::after',
        styleRecordV2: baseRow(38),
        style: { animation: 'fade 400ms linear' },
      },
      {
        node: nullNodeIdHolder,
        nodeId: 99999,
        pseudo: null,
        styleRecordV2: baseRow(39),
        style: { animation: 'fade 400ms linear' },
      },
    ];
    scenarios.push({
      name: 'node-vs-nodeId-key-mixed',
      visits,
      nodes: [
        byNodeOnly,
        nodeIdFallbackTarget,
        nodeIdOwnerB,
        sharedIdObj,
        nullNodeIdHolder,
        { nodeId: 8401 },
        { nodeId: 99999 },
      ],
    });
  }

  {
    const withStringId = { nodeId: '7100', nodeType: 1 };
    const withFloatId = { nodeId: 7100.5, nodeType: 1 };
    const noId = { nodeType: 1 };
    const onlyBefore = { nodeId: 7103, nodeType: 1 };
    const visits = [
      {
        node: withStringId,
        nodeId: 7100,
        pseudo: null,
        styleRecordV2: baseRow(41),
        style: { transition: 'opacity 300ms ease-in' },
      },
      {
        node: withFloatId,
        nodeId: 7102,
        pseudo: null,
        styleRecordV2: baseRow(42),
        style: { transition: 'opacity 300ms ease-in' },
      },
      {
        node: noId,
        nodeId: 7105,
        pseudo: '::before',
        styleRecordV2: baseRow(43),
        style: { transition: 'opacity 300ms ease-in' },
      },
      {
        node: onlyBefore,
        pseudo: '::before',
        styleRecordV2: baseRow(44),
        style: { transition: 'opacity 300ms ease-in' },
      },
    ];
    scenarios.push({
      name: 'non-integer-node-id-and-missing-pseudo',
      visits,
      transitionsOnly: true,
      nodes: [withStringId, withFloatId, noId, onlyBefore],
    });
  }

  return scenarios;
}

function sampleScenario(sampler, scenario, frameOffset) {
  const input = {
    visits: scenario.visits,
    tables: emptyTables(),
    keyframesOf: scenario.transitionsOnly ? undefined : keyframesOf,
    timeMs: scenario.transitionsOnly ? undefined : 200 + frameOffset * 13,
    transitionTimeMs: 200 + frameOffset * 13,
    transitions: scenario.transitionsOnly ? true : false,
  };
  if (scenario.transitionsOnly) {
    delete input.keyframesOf;
    delete input.timeMs;
  }
  return sampler.sample(input);
}

const NON_STRING_PSEUDOS = [
  undefined,
  null,
  '',
  '::before',
  '::after',
  '::first-line',
  '::marker',
  0,
  1,
  false,
  true,
  NaN,
  {},
  { toString: () => '::before' },
  ['::before'],
  [''],
  Symbol.for('m1048-pseudo'),
];

const ODD_NODES = [
  null,
  undefined,
  0,
  1,
  '',
  'div',
  false,
  true,
  NaN,
  {},
  { nodeId: null },
  { nodeId: undefined },
  { nodeId: '8401' },
  { nodeId: 8401.5 },
  { nodeId: NaN },
  { nodeId: Infinity },
  { nodeId: -Infinity },
  { nodeId: -0 },
  { nodeId: new Number(8401) },
];

function assertWrapperShape(res, label) {
  assert.equal(typeof res, 'object', `${label}: wrapper is an object`);
  assert.equal(Object.getPrototypeOf(res), Object.prototype, `${label}: prototype is Object.prototype`);
  assert.deepEqual(Object.keys(res), ['row'], `${label}: Object.keys(res)`);
  assert.deepEqual(Object.getOwnPropertyNames(res), ['row'], `${label}: own property names`);
  const desc = Object.getOwnPropertyDescriptor(res, 'row');
  assert.ok(desc && 'value' in desc, `${label}: data descriptor`);
  assert.equal(desc.writable, true, `${label}: writable`);
  assert.equal(desc.enumerable, true, `${label}: enumerable`);
  assert.equal(desc.configurable, true, `${label}: configurable`);
  assert.ok(res.row instanceof Uint32Array, `${label}: row is Uint32Array`);
  assert.equal(Object.getPrototypeOf(res.row), Uint32Array.prototype, `${label}: row prototype`);
  assert.equal(res.row.length, 128, `${label}: row stride`);
}

function buildQueryPool(scenario) {
  const pool = [];
  const pushPair = (node, pseudo) => pool.push([node, pseudo]);

  for (const visit of scenario.visits) {
    const n = visit.node;
    const id = visit.nodeId !== undefined ? visit.nodeId : (n && n.nodeId);
    for (const pseudo of NON_STRING_PSEUDOS) {
      pushPair(n, pseudo);
      if (typeof id === 'number' && Number.isInteger(id)) {
        pushPair({ nodeId: id }, pseudo);
      }
    }
    if (n !== null && n !== undefined) {
      pushPair({ ...n }, null);
      pushPair({ ...n }, '::before');
      pushPair({ ...n }, '::after');
    }
  }

  for (let id = 6990; id <= 8410; id += 7) {
    for (const pseudo of [undefined, null, '', '::before', '::after', '::first-line', 0, false]) {
      pushPair({ nodeId: id }, pseudo);
    }
  }
  for (const node of ODD_NODES) {
    for (const pseudo of NON_STRING_PSEUDOS) {
      pushPair(node, pseudo);
    }
  }
  return pool;
}

test('M1048 export surface matches pinned baseline', () => {
  assert.deepEqual(Object.keys(branchNamespace).sort(), Object.keys(baselineModule).sort());
  assert.equal(branchNamespace.default, branchNamespace.createHostAnimationSampler);
});

test('M1048 rowOf matches pinned baseline across 5,000 mixed queries per scenario', () => {
  const scenarios = buildScenarios();
  const baselineSampler = baselineModule.createHostAnimationSampler({ core: instantiate() });
  const branchSampler = branchNamespace.createHostAnimationSampler({ core: instantiate() });
  const QUERY_COUNT = 5000;
  try {
    for (let s = 0; s < scenarios.length; s += 1) {
      const scenario = scenarios[s];
      const pool = buildQueryPool(scenario);
      for (let frame = 0; frame < 3; frame += 1) {
        const baseContract = sampleScenario(baselineSampler, scenario, frame + s * 10);
        const branchContract = sampleScenario(branchSampler, scenario, frame + s * 10);
        assert.equal(branchContract.active, baseContract.active);
        assert.equal(typeof branchContract.rowOf, 'function');

        let seed = (0x9e3779b9 ^ ((s + 1) * 0x85ebca6b) ^ (frame * 0x27d4eb2d)) >>> 0;
        const next = (mod) => {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          return seed % mod;
        };

        const branchRowToBaseRow = new Map();
        const baseRowToBranchRow = new Map();
        let nonNullCount = 0;
        let nullCount = 0;

        for (let q = 0; q < QUERY_COUNT; q += 1) {
          const pair = pool[next(pool.length)];
          const node = pair[0];
          const pseudo = pair[1];
          const baseRes = baseContract.rowOf(node, pseudo);
          const branchRes = branchContract.rowOf(node, pseudo);
          const label = `scenario=${scenario.name} frame=${frame} q=${q}`;

          assert.equal(branchRes === null, baseRes === null, `${label}: null parity`);
          if (baseRes === null) {
            nullCount += 1;
            continue;
          }
          nonNullCount += 1;
          assertWrapperShape(branchRes, label);
          assert.deepEqual(
            Object.keys(baseRes),
            Object.keys(branchRes),
            `${label}: keys parity`,
          );
          assert.equal(branchRes.row.length, baseRes.row.length, `${label}: row length`);
          for (let w = 0; w < baseRes.row.length; w += 1) {
            if (branchRes.row[w] !== baseRes.row[w]) {
              assert.fail(`${label}: row word ${w} mismatch ${branchRes.row[w]} !== ${baseRes.row[w]}`);
            }
          }

          if (branchRowToBaseRow.has(branchRes.row)) {
            assert.equal(
              branchRowToBaseRow.get(branchRes.row),
              baseRes.row,
              `${label}: branch .row alias maps to one baseline .row`,
            );
          } else {
            branchRowToBaseRow.set(branchRes.row, baseRes.row);
          }
          if (baseRowToBranchRow.has(baseRes.row)) {
            assert.equal(
              baseRowToBranchRow.get(baseRes.row),
              branchRes.row,
              `${label}: baseline .row alias maps to one branch .row`,
            );
          } else {
            baseRowToBranchRow.set(baseRes.row, branchRes.row);
          }
        }

        assert.ok(nonNullCount > 0, `${scenario.name} frame ${frame}: hits non-null rows`);
        assert.ok(nullCount > 0, `${scenario.name} frame ${frame}: hits null rows`);

        const retainedWrappers = [];
        for (let n = 0; n < scenario.nodes.length; n += 1) {
          const node = scenario.nodes[n];
          for (const pseudo of [undefined, null, '', '::before', '::after']) {
            const baseHit = baseContract.rowOf(node, pseudo);
            const branchHit = branchContract.rowOf(node, pseudo);
            if (baseHit === null) {
              assert.equal(branchHit, null);
              continue;
            }
            const snapshot = Array.from(branchHit.row);
            retainedWrappers.push({ node, pseudo, wrapper: branchHit, rowRef: branchHit.row, snapshot });
            const repeatHit = branchContract.rowOf(node, pseudo);
            assert.notEqual(
              repeatHit,
              branchHit,
              'branch (b): same-frame repeated rowOf returns a fresh wrapper (!==)',
            );
            assert.equal(
              repeatHit.row,
              branchHit.row,
              'repeated rowOf wrappers point to the exact same row Uint32Array reference',
            );
          }
        }

        const nextBase = sampleScenario(baselineSampler, scenario, frame + s * 10 + 100);
        const nextBranch = sampleScenario(branchSampler, scenario, frame + s * 10 + 100);
        for (const kept of retainedWrappers) {
          const later = nextBranch.rowOf(kept.node, kept.pseudo);
          const laterBase = nextBase.rowOf(kept.node, kept.pseudo);
          if (laterBase === null) {
            assert.equal(later, null);
            continue;
          }
          assert.notEqual(
            later,
            kept.wrapper,
            'branch (b): wrappers from two separate sample() builds are strictly !== (cross-frame isolation)',
          );
          assert.equal(kept.wrapper.row, kept.rowRef, 'earlier wrapper still points to its own Uint32Array');
          assert.deepEqual(Array.from(kept.wrapper.row), kept.snapshot, 'earlier wrapper row content unpolluted');
          assert.deepEqual(Array.from(later.row), Array.from(laterBase.row), 'later frame content parity');
        }
      }
    }

    const inactiveBase = baselineSampler.sample({ visits: [], transitions: false });
    const inactiveBranch = branchSampler.sample({ visits: [], transitions: false });
    assert.equal(inactiveBranch.active, false);
    assert.equal(inactiveBase.active, false);
    for (const node of [null, undefined, { nodeId: 7001 }]) {
      for (const pseudo of [undefined, null, '', '::before', '::after']) {
        assert.equal(inactiveBranch.rowOf(node, pseudo), inactiveBase.rowOf(node, pseudo));
        assert.equal(inactiveBranch.rowOf(node, pseudo), null);
      }
    }
  } finally {
    baselineSampler.dispose();
    branchSampler.dispose();
  }
});

test('M1048 branch (b) fresh wrappers, alias-write isolation, node-vs-nodeId precedence, and raw pseudoKey semantics', () => {
  const [full, mixed] = buildScenarios();
  const branchSampler = branchNamespace.createHostAnimationSampler({ core: instantiate() });
  const baselineSampler = baselineModule.createHostAnimationSampler({ core: instantiate() });
  try {
    const c1 = sampleScenario(branchSampler, full, 0);
    const c2 = sampleScenario(branchSampler, full, 0);
    const b1 = sampleScenario(baselineSampler, full, 0);
    const n0 = full.visits[0].node;

    assert.notEqual(b1.rowOf(n0, null), b1.rowOf(n0, null), 'baseline allocates fresh wrapper per call');
    const r1 = c1.rowOf(n0, null);
    const r2 = c1.rowOf(n0, null);
    assert.notEqual(r1, r2, 'branch (b): same-frame two rowOf calls return strictly !== wrappers');
    assert.equal(r1.row, r2.row, 'same-frame two rowOf wrappers point to the same row Uint32Array');
    assert.equal(c1.rowOf(n0, undefined).row, c1.rowOf(n0, null).row, 'undefined pseudo resolves same element row');
    assert.equal(c1.rowOf(n0, '').row, c1.rowOf(n0, null).row, "'' pseudo resolves same element row");
    assert.equal(
      c1.rowOf(n0, null).row,
      c1.rowOf({ nodeId: n0.nodeId }, null).row,
      'node-key hit and nodeId-key hit resolve to same row Uint32Array',
    );
    assert.notEqual(c1.rowOf(n0, null), c2.rowOf(n0, null), 'wrappers from two builds are strictly !== (cross-frame isolation)');
    assert.notEqual(
      c1.rowOf(n0, null),
      c1.rowOf(n0, '::before'),
      'distinct element and ::before rows keep distinct wrappers and rows',
    );
    assert.notEqual(c1.rowOf(n0).row, c1.rowOf(n0, '::before').row);

    const bFresh = sampleScenario(baselineSampler, full, 0);
    const cFresh = sampleScenario(branchSampler, full, 0);
    for (const pseudo of [null, '::before', '::after']) {
      const node = full.visits.find((v) => v.pseudo === pseudo).node;
      const w1Base = bFresh.rowOf(node, pseudo);
      const origRowBase = w1Base.row;
      w1Base.row = new Uint32Array(128).fill(0xdeadbeef);
      const w2Base = bFresh.rowOf(node, pseudo);
      assert.equal(w2Base.row, origRowBase, `baseline pseudo=${pseudo}: w1.row overwrite does not affect w2.row`);
      assert.notEqual(w1Base, w2Base);

      const w1 = cFresh.rowOf(node, pseudo);
      const origRow = w1.row;
      w1.row = new Uint32Array(128).fill(1);
      const w2 = cFresh.rowOf(node, pseudo);
      assert.equal(w2.row, origRow, `branch pseudo=${pseudo}: w2.row === origRow after mutating w1.row`);
      assert.equal(w2.row === origRow, w2Base.row === origRowBase, 'w2.row === origRow matches baseline');
      assert.notEqual(w1, w2, 'mutated wrapper w1 is never handed out again');
      assert.deepEqual(Array.from(w2.row), Array.from(w2Base.row), 'w2.row contents match baseline after w1.row mutation');
    }

    const cm = sampleScenario(branchSampler, mixed, 0);
    const bm = sampleScenario(baselineSampler, mixed, 0);
    const targetA = mixed.nodes[1];
    const targetB = mixed.nodes[2];
    const cmA = cm.rowOf(targetA, null);
    const cmB = cm.rowOf(targetB, null);
    const byId = cm.rowOf({ nodeId: 8200 }, null);
    assert.ok(cmA && cmB && byId);
    assert.equal(cmB.row, byId.row, 'node Map hit precedes nodeId Map fallback to same row');
    assert.notEqual(cmB, byId, 'separate rowOf calls return distinct wrappers even for same row');
    assert.notEqual(cmA.row, byId.row, 'colliding nodeId Map entry does not override node Map hit');
    assert.deepEqual(Array.from(cmA.row), Array.from(bm.rowOf(targetA, null).row));
    assert.deepEqual(Array.from(cmB.row), Array.from(bm.rowOf(targetB, null).row));

    assert.equal(
      cm.rowOf(targetA, '::before').row,
      cm.rowOf(targetB, '::before').row,
      'targetA has no ::before of its own so both queries fall back to shared nodeId ::before row',
    );
    assert.notEqual(
      cm.rowOf(targetA, '::before'),
      cm.rowOf(targetB, '::before'),
      'fallback wrappers remain fresh per call',
    );
    assert.equal(cm.rowOf({ nodeId: 8200 }, '::after'), null, 'missing ::after stays null even when element rows exist');

    const sharedOnlyNodeIdRow = cm.rowOf({ nodeId: 8401 }, null);
    assert.ok(sharedOnlyNodeIdRow, 'pure nodeId entry (null visit.node) found via nodeId Map');
    assert.equal(sharedOnlyNodeIdRow.row, cm.rowOf({ nodeId: 8401 }, '').row);
    assert.notEqual(sharedOnlyNodeIdRow, cm.rowOf({ nodeId: 8401 }, ''));
    assert.equal(cm.rowOf({ nodeId: '8401' }, null), null, 'string nodeId never coerced to number');
    assert.equal(cm.rowOf({ nodeId: 8401.5 }, null), null, 'non-integer nodeId ignored');
    assert.ok(cm.rowOf(targetB, '::before'), 'targetB ::before row present');
    assert.equal(cm.rowOf(targetB, { toString: () => '::before' }), null, 'non-string pseudo never string-coerced');
    assert.equal(cm.rowOf(targetB, ['::before']), null, 'array pseudo never string-coerced');
  } finally {
    branchSampler.dispose();
    baselineSampler.dispose();
  }
});

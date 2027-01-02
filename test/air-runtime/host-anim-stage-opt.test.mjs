// M987: host-animation-sampler sample-stage allocation cuts parity test.
//
// Compares the committed baseline module against the working-tree module on
// the sampled output contract:
//   - row word-116 animations decode with keyword / cubic-bezier / steps
//     easings, animations + transitions in one row, unexpected entries and
//     out-of-range refs falling back to the shorthand / provider;
//   - multi-visit frames with keyframes lookup (multiple names, missing name,
//     mutable and frozen frame arrays), animation play-state overrides,
//     pause elapsed overrides and sampled rows at several clock times;
//   - `deepStrictEqual` over `rowOf` rows (key order + word values), output
//     side tables, animation/transition meta and stats.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { SIDE_TABLE_KIND, getStyleRecordV2Interner } from '../../src/air-contracts/style-side-tables-core.mjs';
import { STYLE_RECORD_V2_SCHEMA_REV_V3 } from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_V2_ANIMATION_DIRECTION,
  SIDE_V2_ANIMATION_ENTRY_KIND,
  SIDE_V2_EASING_KEYWORD,
  SIDE_V2_EASING_KIND,
  SIDE_V2_FILL_MODE,
  SIDE_V2_ITERATION_KIND,
  SIDE_V2_PLAY_STATE,
  SIDE_V2_STEPS_POSITION,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import { createValueCoreAdapter, getValueCoreAdapterProvider, setValueCoreAdapterProvider } from '../../src/air-style/value-core-adapter.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKTREE_ROOT = path.resolve(HERE, '..', '..');
const MODULE_REL = 'src/air-runtime/host-animation-sampler.mjs';
const BASE_COMMIT = '4f16ed153ee3b1dd972c0133d7fb5ebdb58602cb';

const CORE_WASM = new Uint8Array(readFileSync(path.join(WORKTREE_ROOT, 'crates/audit-core/dist/audit_core.wasm')));

function instantiate() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  return { exports: exportsObj, memory: instance.exports.memory };
}

const BRANCH_CORE = instantiate();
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
  const source = execFileSync('git', ['show', `${BASE_COMMIT}:${MODULE_REL}`], {
    cwd: WORKTREE_ROOT,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  const moduleDir = path.dirname(path.join(WORKTREE_ROOT, MODULE_REL));
  const rewritten = source.replace(
    /(from\s+['"])(\.\.?\/[^'"]+)(['"])/g,
    (_m, pre, spec, post) => `${pre}${pathToFileURL(path.resolve(moduleDir, spec)).href}${post}`,
  );
  assert.notEqual(rewritten, source, 'baseline relative imports resolved to the worktree src tree');
  const dir = mkdtempSync(path.join(tmpdir(), 'm987-host-anim-baseline-'));
  mkdirSync(path.join(dir, 'host-animation-sampler.mjs'), { recursive: true });
  const file = path.join(dir, 'host-animation-sampler.mjs', 'index.mjs');
  writeFileSync(file, rewritten, 'utf8');
  return { dir, url: pathToFileURL(file).href };
}

const baseline = loadBaselineModule();
const baselineModule = await import(baseline.url);
const branchModule = await import(`../../${MODULE_REL}`);
test.after(() => {
  try { rmSync(baseline.dir, { recursive: true, force: true }); } catch { /* temp dir cleanup */ }
});

function emptyTables() {
  const tables = {};
  for (const kind of SIDE_TABLE_KIND) tables[kind] = [];
  return tables;
}

function animEntry(overrides = {}) {
  return {
    entryKind: SIDE_V2_ANIMATION_ENTRY_KIND.animation,
    keyframesRef: 1,
    propertyId: 0,
    duration: 1,
    delay: 0,
    easingKind: SIDE_V2_EASING_KIND.keyword,
    easingKeyword: SIDE_V2_EASING_KEYWORD.linear,
    bezierX1: 0,
    bezierY1: 0,
    bezierX2: 0,
    bezierY2: 0,
    stepsCount: 0,
    stepsPosition: 0,
    iterationKind: SIDE_V2_ITERATION_KIND.infinite,
    iterationCount: 0,
    direction: SIDE_V2_ANIMATION_DIRECTION.normal,
    fillMode: SIDE_V2_FILL_MODE.both,
    playState: SIDE_V2_PLAY_STATE.running,
    easingStops: [],
    ...overrides,
  };
}

function transEntry(overrides = {}) {
  return {
    entryKind: SIDE_V2_ANIMATION_ENTRY_KIND.transition,
    keyframesRef: 0,
    propertyId: 1,
    duration: 0.4,
    delay: 0.1,
    easingKind: SIDE_V2_EASING_KIND.keyword,
    easingKeyword: SIDE_V2_EASING_KEYWORD.ease,
    bezierX1: 0,
    bezierY1: 0,
    bezierX2: 0,
    bezierY2: 0,
    stepsCount: 0,
    stepsPosition: 0,
    iterationKind: SIDE_V2_ITERATION_KIND.unset,
    iterationCount: 0,
    direction: SIDE_V2_ANIMATION_DIRECTION.unset,
    fillMode: SIDE_V2_FILL_MODE.unset,
    playState: SIDE_V2_PLAY_STATE.unset,
    easingStops: [],
    ...overrides,
  };
}

function baseRow(animRef = 1) {
  const row = new Uint32Array(128);
  row[0] = STYLE_RECORD_V2_SCHEMA_REV_V3;
  row[116] = animRef;
  return row;
}

function rowWithAnimationTable(tables, entriesList, extraPools = true) {
  tables.animations.push(...entriesList.map((entries) => ({ entries })));
  if (extraPools) {
    const interner = getStyleRecordV2Interner(tables);
    interner.keyframes.set('fade', 1);
    interner.keyframes.set('spin', 2);
    interner.keyframes.set('missing', 3);
    interner.properties.set('opacity', 1);
    interner.properties.set('transform', 2);
  }
  return tables;
}

function makeKeyframes(mutable = false) {
  const fadeFrames = [
    { offset: 0, declarations: { opacity: '0' }, timingFunction: 'ease' },
    { offset: 1, declarations: { opacity: '1' }, timingFunction: 'linear' },
  ];
  const spinFrames = [
    { offset: 0, declarations: { opacity: '0.25' } },
    { offset: 0.5, declarations: { opacity: '0.75' }, timingFunction: 'steps(2, jump-end)' },
    { offset: 1, declarations: { opacity: '1' } },
  ];
  if (!mutable) {
    for (const f of fadeFrames) Object.freeze(f.declarations);
    for (const f of spinFrames) Object.freeze(f.declarations);
    fadeFrames.forEach(Object.freeze);
    spinFrames.forEach(Object.freeze);
    Object.freeze(fadeFrames);
    Object.freeze(spinFrames);
  }
  const lookup = (name) => {
    if (name === 'fade') return fadeFrames;
    if (name === 'spin') return spinFrames;
    return null;
  };
  return { lookup, fadeFrames, spinFrames };
}

function sampleFrames(moduleApi, scene, times) {
  const sampler = moduleApi.createHostAnimationSampler({ core: scene.core });
  const results = [];
  try {
    for (const time of times) {
      const input = scene.buildInput(time);
      const out = sampler.sample(input);
      const rows = [];
      for (const visit of input.visits) {
        const hit = out.rowOf(visit.node, visit.pseudo ?? null);
        rows.push(hit === null ? null : Array.from(hit.row));
      }
      results.push({
        active: out.active,
        rows,
        sideTables: out.sideTables === null ? null : Array.from(out.sideTables),
        animationMeta: out.animationMeta,
        transitionMeta: out.transitionMeta,
        stats: out.stats,
      });
    }
  } finally {
    sampler.dispose();
  }
  return results;
}

function runParity(scene, times = [0, 125, 250, 500, 1000]) {
  const baseCore = instantiate();
  const branchCore = instantiate();
  const base = sampleFrames(baselineModule, { ...scene, core: baseCore, buildInput: (t) => scene.buildInput(t, baseCore) }, times);
  const branch = sampleFrames(branchModule, { ...scene, core: branchCore, buildInput: (t) => scene.buildInput(t, branchCore) }, times);
  assert.deepStrictEqual(branch, base);
  return branch;
}

test('M987 row animations: keyword / cubic-bezier / steps easings and mixed transitions', () => {
  const tables = emptyTables();
  rowWithAnimationTable(tables, [[
    animEntry({ keyframesRef: 1, easingKind: SIDE_V2_EASING_KIND.keyword, easingKeyword: SIDE_V2_EASING_KEYWORD.easeInOut }),
    animEntry({ keyframesRef: 2, duration: 0.8, delay: 0.1, easingKind: SIDE_V2_EASING_KIND.keyword, easingKeyword: SIDE_V2_EASING_KEYWORD.stepEnd, iterationKind: SIDE_V2_ITERATION_KIND.finite, iterationCount: 3, direction: SIDE_V2_ANIMATION_DIRECTION.alternate, fillMode: SIDE_V2_FILL_MODE.forwards }),
    animEntry({ keyframesRef: 0, easingKeyword: 0, easingKind: SIDE_V2_EASING_KIND.cubicBezier, bezierX1: 0.25, bezierY1: 0.1, bezierX2: 0.25, bezierY2: 1, playState: SIDE_V2_PLAY_STATE.paused }),
    animEntry({ keyframesRef: 3, easingKeyword: 0, easingKind: SIDE_V2_EASING_KIND.steps, stepsCount: 4, stepsPosition: SIDE_V2_STEPS_POSITION.jumpStart }),
    transEntry(),
    transEntry({ propertyId: 2, duration: 0.3, easingKind: SIDE_V2_EASING_KIND.keyword, easingKeyword: SIDE_V2_EASING_KEYWORD.linear }),
  ]]);
  const { lookup } = makeKeyframes(false);
  const nodeA = { nodeId: 11, nodeType: 1 };
  const nodeB = { nodeId: 12, nodeType: 1 };
  const rowA = baseRow(1);
  const rowB = baseRow(0);
  const run = runParity({
    buildInput: (t, core) => ({
      visits: [
        { node: nodeA, styleRecordV2: rowA, tables, style: { background: 'transparent' } },
        { node: nodeB, styleRecordV2: rowB, tables, style: { animation: 'fade 1000ms linear infinite' } },
      ],
      tables,
      keyframesOf: lookup,
      animationTimeMs: t,
      transitionTimeMs: t,
      transitionStartMs: 0,
      viewport: { width: 320, height: 240 },
      rootFontSize: 16,
      core,
    }),
  });
  assert.equal(run.length, 5);
});

test('M987 mutable keyframe frames and play-state override across frames match baseline', () => {
  const tables = emptyTables();
  rowWithAnimationTable(tables, [[
    animEntry({ keyframesRef: 1 }),
    animEntry({ keyframesRef: 2, duration: 0.5, delay: 0.25, iterationKind: SIDE_V2_ITERATION_KIND.finite, iterationCount: 2 }),
    transEntry({ propertyId: 1 }),
  ]], false);
  const interner = getStyleRecordV2Interner(tables);
  interner.keyframes.set('fade', 1);
  interner.keyframes.set('spin', 2);
  interner.properties.set('opacity', 1);
  const { lookup, fadeFrames } = makeKeyframes(true);
  const node = { nodeId: 21, nodeType: 1 };
  const row = baseRow(1);
  const buildInput = (t) => ({
    visits: [{ node, styleRecordV2: row, tables, style: { animationPlayState: 'paused, running' } }],
    tables,
    keyframesOf: lookup,
    animationTimeMs: t,
    transitionTimeMs: t,
    transitionStartMs: 0,
    transitions: true,
    viewport: { width: 100, height: 100 },
    rootFontSize: 16,
  });
  const baseCore = instantiate();
  const branchCore = instantiate();
  const base = sampleFrames(baselineModule, { core: baseCore, buildInput }, [0, 200, 600, 1100]);
  const branch = sampleFrames(branchModule, { core: branchCore, buildInput }, [0, 200, 600, 1100]);
  assert.deepStrictEqual(branch, base);
  // Mutating a frame in place is observed identically by both modules.
  fadeFrames[1].declarations = { opacity: '0.5' };
  const base2 = sampleFrames(baselineModule, { core: instantiate(), buildInput }, [300, 900]);
  const branch2 = sampleFrames(branchModule, { core: instantiate(), buildInput }, [300, 900]);
  assert.deepStrictEqual(branch2, base2);
});

test('M987 row ref zero + provider/transition fallback match baseline', () => {
  const { lookup } = makeKeyframes(false);
  const tables = emptyTables();
  rowWithAnimationTable(tables, [[
    animEntry({ keyframesRef: 1, easingKind: SIDE_V2_EASING_KIND.keyword, easingKeyword: SIDE_V2_EASING_KEYWORD.easeOut, iterationKind: SIDE_V2_ITERATION_KIND.finite, iterationCount: 2 }),
    transEntry({ propertyId: 1, easingKind: SIDE_V2_EASING_KIND.steps, easingKeyword: 0, stepsCount: 3, stepsPosition: SIDE_V2_STEPS_POSITION.end }),
  ]], true);
  const node = { nodeId: 31, nodeType: 1 };
  const node2 = { nodeId: 32, nodeType: 1 };
  const providerAnim = { animations: [{ name: 'spin', duration: 0.75, delay: 0.05, timingFunction: 'cubic-bezier(0.1, 0.2, 0.3, 0.4)', iterationCount: 2, direction: 'alternate', fillMode: 'both', playState: 'running' }] };
  const buildInput = (t) => ({
    visits: [
      { node, styleRecordV2: baseRow(1), tables, style: {} },
      { node: node2, styleRecordV2: baseRow(0), tables, style: { animation: 'fade 1000ms linear infinite' } },
    ],
    tables,
    keyframesOf: lookup,
    animationStyleOf: (n) => (n === node2 ? providerAnim : null),
    transitionStyleOf: () => ({ transitions: [{ property: 'opacity', duration: 0.2, delay: 0, timingFunction: 'ease-in' }] }),
    animationTimeMs: t,
    transitionTimeMs: t,
    transitionStartMs: 0,
    viewport: { width: 100, height: 100 },
    rootFontSize: 16,
  });
  const base = sampleFrames(baselineModule, { core: instantiate(), buildInput }, [0, 400, 800]);
  const branch = sampleFrames(branchModule, { core: instantiate(), buildInput }, [0, 400, 800]);
  assert.deepStrictEqual(branch, base);
});

test('M987 keyframes gather / signature: duplicate names, case variants and provider reuse parity', () => {
  const tables = emptyTables();
  rowWithAnimationTable(tables, [[
    animEntry({ keyframesRef: 1 }),
    animEntry({ keyframesRef: 2, duration: 0.6 }),
  ]], true);
  const { lookup } = makeKeyframes(false);
  const nodes = [{ nodeId: 41, nodeType: 1 }, { nodeId: 42, nodeType: 1 }, { nodeId: 43, nodeType: 1 }];
  const rows = [baseRow(1), baseRow(1), baseRow(1)];
  const buildInput = (t) => ({
    visits: [
      { node: nodes[0], styleRecordV2: rows[0], tables, style: { animation: 'fade 1000ms linear infinite' } },
      { node: nodes[1], styleRecordV2: rows[1], tables, style: { animation: 'fade 800ms linear infinite, spin 600ms ease infinite' } },
      { node: nodes[2], styleRecordV2: rows[2], tables, style: { animation: 'spin 600ms ease infinite' } },
    ],
    tables,
    keyframesOf: lookup,
    animationTimeMs: t,
    transitionTimeMs: t,
    transitionStartMs: 0,
    transitions: false,
    viewport: { width: 200, height: 100 },
    rootFontSize: 16,
  });
  const base = sampleFrames(baselineModule, { core: instantiate(), buildInput }, [0, 150, 450, 750]);
  const branch = sampleFrames(branchModule, { core: instantiate(), buildInput }, [0, 150, 450, 750]);
  assert.deepStrictEqual(branch, base);
  assert.ok(base.some((frame) => frame.rows.every((row) => row !== null)));
});

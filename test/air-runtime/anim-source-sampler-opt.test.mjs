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
const BASELINE_SHA = 'e0a84a7ba1c9dd5f9a7cb9f50975d9430aa33857';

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
  const moduleDir = path.dirname(path.join(WORKTREE_ROOT, MODULE_REL));
  const rewritten = source.replace(
    /(from\s+['"])(\.{1,2}\/[^'"]+)(['"])/g,
    (_m, pre, spec, post) => `${pre}${pathToFileURL(path.resolve(moduleDir, spec)).href}${post}`,
  );
  assert.notEqual(rewritten, source, 'baseline relative imports resolved to worktree src tree');
  const dir = mkdtempSync(path.join(tmpdir(), 'm1030-anim-sampler-baseline-'));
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

function baseRow() {
  const row = new Uint32Array(128);
  row[STYLE_V2_WORD.SCHEMA_REV] = 3;
  return row;
}

const KEYFRAMES = Object.freeze({
  fade: Object.freeze([
    Object.freeze({ offset: 0, declarations: Object.freeze({ opacity: '0' }) }),
    Object.freeze({ offset: 1, declarations: Object.freeze({ opacity: '1' }) }),
  ]),
  slide: Object.freeze([
    Object.freeze({ offset: 0, declarations: Object.freeze({ transform: 'none' }) }),
    Object.freeze({ offset: 1, declarations: Object.freeze({ transform: 'none' }) }),
  ]),
});

function keyframesOf(name) {
  return KEYFRAMES[name] || null;
}

function snapshotEffectiveStyle(effectiveStyle, baseStyle) {
  if (effectiveStyle === null || typeof effectiveStyle !== 'object') {
    return { kind: effectiveStyle === null ? 'null' : typeof effectiveStyle };
  }
  return {
    animations: effectiveStyle.animations,
    animation: effectiveStyle.animation,
    animationPlayState: effectiveStyle.animationPlayState,
    'animation-play-state': effectiveStyle['animation-play-state'],
    animationCreatedAtMs: effectiveStyle.animationCreatedAtMs,
    createdAtMs: effectiveStyle.createdAtMs,
    animationStartAtMs: effectiveStyle.animationStartAtMs,
    sameIdentityAsInput: effectiveStyle === baseStyle,
  };
}

function snapshotContract(contract, nodes) {
  return {
    active: contract.active,
    rows: nodes.map((node) => {
      const hit = contract.rowOf(node);
      return hit ? Array.from(hit.row) : null;
    }),
    sideTables: contract.sideTables ? Array.from(contract.sideTables) : null,
    animationMeta: contract.animationMeta,
    transitionMeta: contract.transitionMeta,
    stats: contract.stats,
  };
}

const ANIM_SHORTHANDS = [
  undefined,
  '',
  '   ',
  '\t\n\r  ',
  '\u00a0\u3000\ufeff',
  '\u2028\u2029\u2000\u200a',
  '\u200b',
  ' \u200b ',
  'fade 1000ms linear both',
  '  fade 1000ms ease-in 50ms 2 alternate both  ',
  'fade 800ms cubic-bezier(0.4, 0, 0.2, 1) infinite paused',
  'fade 600ms steps(4, end) running, slide 1200ms ease-out paused',
  'invalid-not-a-shorthand',
  'a ',
  ' a',
  '\ta',
  'a\n',
  '  a  ',
  '  fade 1000ms linear  ',
];

const PLAY_STATES = [
  undefined,
  null,
  'running',
  'paused',
  'paused, running',
  '',
  '  Paused  ',
  'invalid-state',
  ['paused'],
  ['running', 'paused'],
  [],
  ['paused', undefined, 3],
  [, 'paused'],
  0,
  true,
  { toString: () => 'paused' },
];

const STRUCTURED_ANIMS = [
  undefined,
  null,
  [{ name: 'fade', duration: 0.7, delay: 0.1, timingFunction: 'linear', iterationCount: 2, direction: 'normal', fillMode: 'both', playState: 'running' }],
  [{ name: 'slide', duration: 1.2, timingFunction: 'ease', playState: 'paused' }, { name: 'fade', duration: 0.3, timingFunction: 'linear' }],
  { name: 'fade', duration: 0.45, timingFunction: 'ease-in', playState: 'running' },
  [],
  [null],
  ['not-record'],
];

function buildCaseCombinations(count) {
  const cases = [];
  let seed = 0x9e3779b9;
  const next = (mod) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % mod;
  };
  for (let i = 0; i < count; i += 1) {
    cases.push({
      animation: ANIM_SHORTHANDS[i % ANIM_SHORTHANDS.length],
      playState: PLAY_STATES[next(PLAY_STATES.length)],
      useHyphenPlayState: next(4) === 0,
      styleAnimations: next(5) === 0 ? STRUCTURED_ANIMS[next(STRUCTURED_ANIMS.length)] : undefined,
      styleAnimationStyle: next(6) === 0
        ? { animations: STRUCTURED_ANIMS[next(STRUCTURED_ANIMS.length)] }
        : undefined,
      providerKind: next(9),
      transition: next(4) === 0 ? undefined : [
        '', '   ', '\u3000', '\u200b', 'opacity 300ms ease-in', '  transform 500ms linear  ',
      ][next(6)],
      transitions: next(6) === 0
        ? [{ property: 'opacity', duration: 0.3, timingFunction: 'linear' }]
        : undefined,
    });
  }
  return cases;
}

function styleFromCase(spec) {
  const style = {};
  if (spec.animation !== undefined) style.animation = spec.animation;
  if (spec.playState !== undefined) {
    if (spec.useHyphenPlayState) style['animation-play-state'] = spec.playState;
    else style.animationPlayState = spec.playState;
  }
  if (spec.styleAnimations !== undefined) style.animations = spec.styleAnimations;
  if (spec.styleAnimationStyle !== undefined) style.animationStyle = spec.styleAnimationStyle;
  if (spec.transition !== undefined) style.transition = spec.transition;
  if (spec.transitions !== undefined) style.transitions = spec.transitions;
  return style;
}

function providerValueFor(kind) {
  switch (kind) {
    case 0:
      return null;
    case 1:
      return { animations: STRUCTURED_ANIMS[2] };
    case 2:
      return { animations: STRUCTURED_ANIMS[4] };
    case 3:
      return { animations: [] };
    case 4:
      return { animations: [null] };
    case 5:
      return { animations: true };
    case 6:
      return { name: 'fade', duration: 0.5, timingFunction: 'linear' };
    case 7:
      return { animations: STRUCTURED_ANIMS[3], transitions: [{ property: 'opacity', duration: 0.2 }] };
    default:
      return { animations: null };
  }
}

test('M1030 export surface matches pinned baseline exactly', () => {
  assert.deepEqual(Object.keys(branchNamespace).sort(), Object.keys(baselineModule).sort());
  assert.equal(branchNamespace.default, branchNamespace.createHostAnimationSampler);
});

test('M1030 360 style combinations match baseline records, effectiveStyle, sampling and non-pollution', () => {
  const combinations = buildCaseCombinations(360);
  const baselineCore = instantiate();
  const branchCore = instantiate();
  const baselineSampler = baselineModule.createHostAnimationSampler({ core: baselineCore });
  const branchSampler = branchNamespace.createHostAnimationSampler({ core: branchCore });
  try {
    for (let index = 0; index < combinations.length; index += 1) {
      const spec = combinations[index];
      const runOne = (sampler, phase) => {
        const nodeA = { nodeId: 1001, nodeType: 1 };
        const nodeB = { nodeId: 1002, nodeType: 1 };
        const nodeC = { nodeId: 1003, nodeType: 1 };
        const styleA = styleFromCase(spec);
        const styleB = styleFromCase({
          ...spec,
          animation: 'fade 400ms linear running',
          playState: index % 2 === 0 ? 'paused' : 'running',
          styleAnimations: undefined,
        });
        const styleC = {
          animation: 'slide 900ms ease-in',
          animationPlayState: ['running'],
          animationCreatedAtMs: 120,
          createdAtMs: 80,
          animationStartAtMs: 40,
        };
        const styles = [styleA, styleB, styleC];
        const nodes = [nodeA, nodeB, nodeC];
        const pauseObservations = [];
        const retainedEffectiveStyles = [];
        const structuredProvider = (node) => {
          if (node === nodeA) return providerValueFor(spec.providerKind);
          if (node === nodeB) return { animations: STRUCTURED_ANIMS[4] };
          if (node === nodeC) return STRUCTURED_ANIMS[3];
          return undefined;
        };
        const contract = sampler.sample({
          visits: styles.map((style, i) => ({
            node: nodes[i],
            styleRecordV2: baseRow(),
            style,
          })),
          tables: emptyTables(),
          timeMs: 250 + phase * 37,
          transitionTimeMs: 250 + phase * 37,
          keyframesOf,
          animationStyleOf: structuredProvider,
          animationPauseEntryOf(originNode, pseudo, effectiveStyle) {
            const idx = nodes.indexOf(originNode);
            retainedEffectiveStyles.push({ effectiveStyle, baseStyle: styles[idx] });
            pauseObservations.push({
              index: idx,
              snapshot: snapshotEffectiveStyle(effectiveStyle, styles[idx]),
              sameIdentityAsInput: effectiveStyle === styles[idx],
            });
            return { recordElapsedMs: [40 + phase * 3, 80] };
          },
        });
        const postSampleSnapshots = retainedEffectiveStyles.map(({ effectiveStyle, baseStyle }) =>
          snapshotEffectiveStyle(effectiveStyle, baseStyle));
        return {
          contract: snapshotContract(contract, nodes),
          pauseObservations,
          postSampleSnapshots,
          retainedEffectiveStyles,
        };
      };

      const baselineRun = runOne(baselineSampler, index);
      const branchRun = runOne(branchSampler, index);
      assert.deepEqual(branchRun.contract, baselineRun.contract, `case ${index} contract (providerKind=${spec.providerKind})`);
      assert.deepEqual(branchRun.pauseObservations, baselineRun.pauseObservations, `case ${index} pause observations`);
      assert.deepEqual(branchRun.postSampleSnapshots, baselineRun.postSampleSnapshots, `case ${index} post-sample effectiveStyle snapshots`);

      const followUpBaseline = runOne(baselineSampler, index + 1000);
      const followUpBranch = runOne(branchSampler, index + 1000);
      assert.deepEqual(followUpBranch.contract, followUpBaseline.contract, `case ${index} follow-up contract`);
      assert.deepEqual(branchRun.postSampleSnapshots, branchRun.retainedEffectiveStyles.map(({ effectiveStyle, baseStyle }) =>
        snapshotEffectiveStyle(effectiveStyle, baseStyle)), `case ${index} earlier effectiveStyle references unpolluted by later visits/frames`);
    }
  } finally {
    baselineSampler.dispose();
    branchSampler.dispose();
  }
});

test('M1030 multi-visit mixed shorthand and structured visits do not contaminate each other without pause callback', () => {
  const baselineSampler = baselineModule.createHostAnimationSampler({ core: instantiate() });
  const branchSampler = branchNamespace.createHostAnimationSampler({ core: instantiate() });
  try {
    for (const withPause of [false, true]) {
      const run = (sampler, frameOffset) => {
        const visits = [
          { animation: 'fade 1000ms linear running', animationPlayState: 'paused' },
          { animation: 'slide 500ms ease-in', animations: STRUCTURED_ANIMS[2] },
          { animation: 'fade 700ms ease-out', animations: [] },
          { animation: '\u3000\u00a0' },
          { animation: '\u200b', animationPlayState: ['paused', 'running'] },
          { animations: [{ name: 'fade', duration: 0.6, timingFunction: 'ease' }] },
        ].map((style, i) => ({
          node: { nodeId: 2000 + i, nodeType: 1 },
          styleRecordV2: baseRow(),
          style,
        }));
        const contract = sampler.sample({
          visits,
          tables: emptyTables(),
          timeMs: 100 + frameOffset,
          keyframesOf,
          transitions: false,
          animationStyleOf(node) {
            const idx = visits.findIndex((v) => v.node === node);
            return idx === 5 ? undefined : null;
          },
          animationPauseEntryOf: withPause ? () => ({ recordElapsedMs: [10, 20] }) : undefined,
        });
        return {
          rows: visits.map((v) => Array.from(contract.rowOf(v.node).row)),
          animationMeta: contract.animationMeta,
          stats: contract.stats,
        };
      };
      for (let f = 0; f < 6; f += 1) {
        assert.deepEqual(run(branchSampler, f * 50), run(baselineSampler, f * 50));
      }
    }
  } finally {
    baselineSampler.dispose();
    branchSampler.dispose();
  }
});

test('M1030 2-char and whitespace-padded animation/transition shorthands match baseline end-to-end', () => {
  const baselineSampler = baselineModule.createHostAnimationSampler({ core: instantiate() });
  const branchSampler = branchNamespace.createHostAnimationSampler({ core: instantiate() });
  try {
    const edgeStrings = [
      'a ', ' a', '\ta', 'a\n', '  a  ', '   ', '\u00a0', '', '\u3000', '\u2028', '\ufeff', 'a\u200b',
      'fade 1s linear', ' fade 1s linear ', 'fade 1s linear', '\u200ba\u200b',
      'b ', ' b', 'opacity 1s ease', ' opacity 1s ease ', '\u00a0opacity 1s linear\u00a0',
    ];
    for (let round = 0; round < 4; round += 1) {
      const runOne = (sampler, salt) => {
        const visits = edgeStrings.map((text, i) => {
          const node = { nodeId: 4000 + i, nodeType: 1 };
          const style = i % 2 === 0
            ? { animation: text, animationPlayState: i % 4 === 0 ? 'running' : undefined }
            : { transition: text, animation: text, animationPlayState: 'paused' };
          return { node, styleRecordV2: baseRow(), style };
        });
        const contract = sampler.sample({
          visits,
          tables: emptyTables(),
          timeMs: 250 + round * 40 + salt,
          keyframesOf: (name) => (name === 'a' || name === 'b' || name === 'fade' ? KEYFRAMES.fade : null),
          animationStyleOf: (node) => (node.nodeId % 5 === 0 ? { animations: null } : null),
        });
        return {
          rows: visits.map((v) => Array.from(contract.rowOf(v.node).row)),
          sideTables: contract.sideTables ? Array.from(contract.sideTables) : null,
          animationMeta: contract.animationMeta,
          transitionMeta: contract.transitionMeta,
          stats: contract.stats,
        };
      };
      assert.deepEqual(runOne(branchSampler, 0), runOne(baselineSampler, 0), `edge shorthand round ${round}`);
    }
  } finally {
    baselineSampler.dispose();
    branchSampler.dispose();
  }
});

test('M1030 shorthand cache FIFO bound and reference-stable sampling survive >128 distinct keys', () => {
  const baselineSampler = baselineModule.createHostAnimationSampler({ core: instantiate() });
  const branchSampler = branchNamespace.createHostAnimationSampler({ core: instantiate() });
  try {
    const makeVisits = (offset, count) => {
      const out = [];
      for (let i = 0; i < count; i += 1) {
        const k = (offset + i) % 160;
        out.push({
          node: { nodeId: 3000 + i, nodeType: 1 },
          styleRecordV2: baseRow(),
          style: {
            animation: `fade ${200 + k * 7}ms ${k % 2 === 0 ? 'linear' : 'ease-in'} ${k % 3}`,
            animationPlayState: k % 5 === 0 ? ['paused', 'running'] : (k % 5 === 1 ? 'running' : undefined),
            transition: `opacity ${100 + k * 3}ms linear`,
          },
        });
      }
      return out;
    };
    for (let frame = 0; frame < 8; frame += 1) {
      const visits = makeVisits(frame * 29, 40);
      const input = {
        visits,
        tables: emptyTables(),
        timeMs: 500,
        keyframesOf,
      };
      const b = baselineSampler.sample(input);
      const c = branchSampler.sample(input);
      assert.deepEqual(snapshotContract(c, visits.map((v) => v.node)), snapshotContract(b, visits.map((v) => v.node)));
    }
    assert.equal(branchSampler.report().disposed, false);
  } finally {
    baselineSampler.dispose();
    branchSampler.dispose();
  }
});

/**
 * M1016: differential parity for `expandDirty` dirty-record expansion and
 * per-node mask merge against the pinned baseline `kernel-resolver.mjs`.
 *
 * Baseline source is read via `git show` at fixed 40-hex `BASELINE_SHA` (never
 * a branch name or HEAD). Coverage:
 *  - ESM export name set / count parity;
 *  - 500 deterministic randomized dirty-record sequences (duplicate nodes,
 *    parent+child simultaneously dirty, bare VNodes vs `{ node, mask }`
 *    wrappers, node-like shape variants, prototype `parentNode`, null-proto
 *    objects, sparse arrays, non-array / falsy / primitive inputs, extra
 *    options argument) compared with `deepStrictEqual` plus per-element
 *    `node` reference identity and key order;
 *  - targeted mask normalization / merge edges (zero, negative, fractional,
 *    huge, NaN/Infinity, unknown bits, non-number masks), first-seen order
 *    preservation, and disposed fail-closed behavior;
 *  - end-to-end `expandDirty` -> `resolveDirty` parity on instrumented WASM
 *    cores (identical WASM call sequence, stats, recomputed nodes, row bytes).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as publicCurrent from '../../src/air-style/kernel-resolver.mjs';
import { DIRTY, DIRTY_MASK } from '../../src/air-contracts/vnode-contract.mjs';
import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { append, doc, el, textNode } from './helpers.mjs';

const BASELINE_SHA = '62dcdfd9e0973ea2089b9906ef1346b8d28354b3';
const MODULE_REL = 'src/air-style/kernel-resolver.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const MODULE_FILE_URL = pathToFileURL(path.join(REPO_ROOT, MODULE_REL)).href;
const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const VP = Object.freeze({ width: 1024, height: 768 });

function rewriteRelativeImports(source) {
  return source
    .replace(/(from\s+['"])(\.[^'"]+)(['"])/g, (_m, before, spec, after) => {
      return `${before}${new URL(spec, MODULE_FILE_URL).href}${after}`;
    })
    .replace(/(import\s*\(\s*['"])(\.[^'"]+)(['"]\s*\))/g, (_m, before, spec, after) => {
      return `${before}${new URL(spec, MODULE_FILE_URL).href}${after}`;
    });
}

async function loadBaselineModule() {
  const source = execFileSync('git', ['show', `${BASELINE_SHA}:${MODULE_REL}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  assert.ok(source.includes('expandDirty(records) {'), 'baseline source has expandDirty');
  return import(`data:text/javascript;base64,${Buffer.from(rewriteRelativeImports(source), 'utf8').toString('base64')}`);
}

const baselineModulePromise = loadBaselineModule();

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function makeCoreInstance() {
  const bytes = new Uint8Array(readFileSync(CORE_WASM_URL));
  return new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
}

function instrumentedCore() {
  const instance = makeCoreInstance();
  const real = instance.exports;
  const calls = [];
  const wrapped = {};
  for (const key of Object.keys(real)) {
    if (typeof real[key] !== 'function') {
      wrapped[key] = real[key];
      continue;
    }
    wrapped[key] = (...args) => {
      const result = real[key](...args);
      calls.push([
        key,
        args.map((value) => (typeof value === 'bigint' ? value.toString() : value)),
        typeof result === 'bigint' ? result.toString() : result,
      ]);
      return result;
    };
  }
  return { core: { exports: wrapped, memory: real.memory }, calls };
}

function buildPool() {
  const parentA = el('div', { className: 'pa' });
  const childA1 = el('span', { className: 'ca1' });
  const childA2 = el('span', { className: 'ca2' });
  const parentB = el('section', { className: 'pb' });
  const childB1 = el('div', { className: 'cb1' });
  const text1 = textNode('hello');
  append(parentA, childA1);
  append(parentA, childA2);
  append(parentA, text1);
  append(childA1, childB1);
  append(parentB, el('p', { className: 'cb2' }));
  const root = doc([parentA, parentB]);
  const detached = el('aside', { className: 'detached' });
  const detachedChild = el('em');
  append(detached, detachedChild);
  const bareLikeTag = { tagName: 'article', childNodes: [], attributes: {} };
  const bareLikeType = { nodeType: 3, textContent: 'x' };
  const bareLikeChildren = { childNodes: [] };
  const bareLikeAttrs = { attributes: {} };
  const bareLikeParent = { parentNode: null };
  const bareLikeAll = { tagName: 'p', nodeType: 1, childNodes: [], attributes: {}, parentNode: parentA };
  const protoParent = Object.create({ parentNode: parentA });
  const nullProtoPlain = Object.create(null);
  nullProtoPlain.reason = 'null-proto';
  const nullProtoParent = Object.create(null);
  nullProtoParent.parentNode = parentA;

  const bareNodes = [
    root, parentA, childA1, childA2, parentB, childB1, text1, detached, detachedChild,
    bareLikeTag, bareLikeType, bareLikeChildren, bareLikeAttrs, bareLikeParent, bareLikeAll,
    nullProtoParent,
  ];
  const nonNodes = [
    null, undefined, 0, 1, -1, '', 'div', true, false, NaN, Infinity, Symbol('skip'),
    {}, protoParent, nullProtoPlain, [], { node: null }, { node: 42 }, { node: 'x' },
    { node: {} }, { mask: DIRTY.CLASS }, () => {},
  ];
  const masks = [
    undefined, null, 0, -0, 1, 2, 3, 4, 8, 9, 16, 32, 64, 128, 255, 256, 0x105, 0x1000,
    -1, -3, -256, 3.7, -3.7, 0.5, 1e30, 4294967297, NaN, Infinity, -Infinity,
    '4', true, false, {}, [], Symbol('mask'),
  ];
  const optionsList = [
    undefined, null, { viewport: VP, timestamp: 12 }, { viewport: { width: 320, height: 480 }, timestamp: 99 },
    { root: root, reason: 'batch' }, 'string-options', 0,
  ];
  return { root, bareNodes, nonNodes, masks, optionsList };
}

function randomRecords(rng, pool) {
  const mode = rng();
  if (mode < 0.04) return null;
  if (mode < 0.08) return undefined;
  if (mode < 0.11) return 0;
  if (mode < 0.13) return '';
  if (mode < 0.16) return 'dirty';
  if (mode < 0.19) return 123;
  if (mode < 0.21) return true;
  if (mode < 0.23) return Symbol('records');
  if (mode < 0.25) return [];
  if (mode < 0.27) {
    const n = pool.bareNodes[Math.floor(rng() * pool.bareNodes.length)];
    return n;
  }
  if (mode < 0.29) {
    const n = pool.bareNodes[Math.floor(rng() * pool.bareNodes.length)];
    return { node: n, mask: pool.masks[Math.floor(rng() * pool.masks.length)], reason: 'single' };
  }
  const len = Math.floor(rng() * 70);
  const arr = new Array(len);
  const kindBias = Math.floor(rng() * 4);
  for (let i = 0; i < len; i += 1) {
    if (rng() < 0.06) continue;
    const r = rng();
    const node = pool.bareNodes[Math.floor(rng() * pool.bareNodes.length)];
    if (r < (kindBias === 0 ? 0.2 : 0.42)) {
      arr[i] = node;
    } else if (r < 0.82) {
      const wrapNode = rng() < 0.03 ? pool.nonNodes[Math.floor(rng() * pool.nonNodes.length)] : node;
      const record = {
        node: wrapNode,
        mask: pool.masks[Math.floor(rng() * pool.masks.length)],
      };
      if (rng() < 0.3) record.reason = `r${Math.floor(rng() * 5)}`;
      if (rng() < 0.2) record.timestamp = i;
      if (rng() < 0.15) record.tagName = 'IGNORED';
      arr[i] = record;
    } else if (r < 0.93) {
      const base = pool.bareNodes[Math.floor(rng() * pool.bareNodes.length)];
      const shaped = { ...base };
      if (rng() < 0.4) shaped.mask = pool.masks[Math.floor(rng() * pool.masks.length)];
      if (rng() < 0.3) shaped.node = node;
      arr[i] = shaped;
    } else {
      arr[i] = pool.nonNodes[Math.floor(rng() * pool.nonNodes.length)];
    }
  }
  return arr;
}

function assertSameExpansion(actual, expected, label) {
  assert.ok(Array.isArray(actual), `${label}: result is an Array`);
  assert.deepStrictEqual(actual, expected, `${label}: deepStrictEqual parity`);
  assert.equal(actual.length, expected.length, `${label}: length parity`);
  assert.equal(Object.getPrototypeOf(actual), Array.prototype);
  for (let i = 0; i < expected.length; i += 1) {
    const a = actual[i];
    const b = expected[i];
    assert.equal(Object.getPrototypeOf(a), Object.getPrototypeOf(b), `${label}[${i}]: prototype`);
    assert.deepStrictEqual(Object.keys(a), Object.keys(b), `${label}[${i}]: key order`);
    assert.deepStrictEqual(Object.keys(a), ['node', 'mask'], `${label}[${i}]: exact keys`);
    assert.equal(a.node, b.node, `${label}[${i}]: node reference identity`);
    assert.equal(a.mask, b.mask, `${label}[${i}]: mask value`);
    assert.ok(!Object.isFrozen(a), `${label}[${i}]: plain mutable record like baseline`);
  }
  const seen = new Set();
  for (const entry of actual) {
    assert.ok(!seen.has(entry.node), `${label}: duplicate node emitted`);
    seen.add(entry.node);
  }
}

test('M1016 exports and expandDirty match the pinned baseline across 500 random sequences', async (t) => {
  const base = await baselineModulePromise;
  const curr = publicCurrent;

  assert.deepStrictEqual(Object.keys(curr).slice().sort(), Object.keys(base).slice().sort());
  assert.equal(Object.keys(curr).length, Object.keys(base).length);

  const seedHarness = createKernelTestHarness(E2E_RULES, {});
  const emptyRulesApr1 = seedHarness.rulesBytes.slice();
  seedHarness.dispose();

  await t.test('500 randomized dirty-record sequences match baseline exactly', () => {
    const baseInst = makeCoreInstance();
    const currInst = makeCoreInstance();
    const fB = base.createStyleKernelResolver({ precompiledRules: emptyRulesApr1, core: { exports: baseInst.exports, memory: baseInst.memory }, includeBaseHideRules: false });
    const fC = curr.createStyleKernelResolver({ precompiledRules: emptyRulesApr1, core: { exports: currInst.exports, memory: currInst.memory }, includeBaseHideRules: false });
    try {
      const pool = buildPool();
      const rng = makeRng(0x5eed1016);
      let nonEmptyBatches = 0;
      let mergedBatches = 0;
      for (let seq = 0; seq < 500; seq += 1) {
        const records = randomRecords(rng, pool);
        const opts = pool.optionsList[Math.floor(rng() * pool.optionsList.length)];
        const label = `seq=${seq}`;
        const outB = fB.expandDirty(records, opts);
        const outC = fC.expandDirty(records, opts);
        assertSameExpansion(outC, outB, label);
        if (outB.length > 0) nonEmptyBatches += 1;
        if (Array.isArray(records) && outB.length < records.length) mergedBatches += 1;
        if (Array.isArray(records)) {
          for (let i = 0; i < records.length; i += 1) {
            for (let j = 0; j < outC.length; j += 1) {
              assert.notEqual(outC[j], records[i], `${label}: output reuses input record object`);
            }
          }
        }
      }
      assert.ok(nonEmptyBatches > 300, `random corpus exercised non-empty outputs (${nonEmptyBatches})`);
      assert.ok(mergedBatches > 300, `random corpus exercised dedup/mask merges (${mergedBatches})`);
    } finally {
      fB.dispose();
      fC.dispose();
    }
  });

  await t.test('explicit mask normalization, merge and shape edge cases match baseline', () => {
    const baseInst = makeCoreInstance();
    const currInst = makeCoreInstance();
    const fB = base.createStyleKernelResolver({ precompiledRules: emptyRulesApr1, core: { exports: baseInst.exports, memory: baseInst.memory }, includeBaseHideRules: false });
    const fC = curr.createStyleKernelResolver({ precompiledRules: emptyRulesApr1, core: { exports: currInst.exports, memory: currInst.memory }, includeBaseHideRules: false });
    try {
      const pool = buildPool();
      const [root, parentA, childA1, childA2, parentB] = pool.bareNodes;
      const cases = [
        undefined, null, 0, false, '', 'x', 42, Symbol('s'), [], {},
        childA2,
        { node: childA2, mask: DIRTY.TEXT },
        [{ node: childA2, mask: 0 }, { node: childA2, mask: DIRTY.ATTR }],
        [{ node: childA1, mask: 1 }, { node: parentA, mask: 2 }, childA2, { node: childA1, mask: 8 }, { node: root, mask: 16 }, { node: parentA, mask: 32 }],
        [
          { node: childA1, mask: 1 },
          { node: childA1, mask: 2 },
          { node: childA1, mask: 4 },
          { node: childA1, mask: 8 },
        ],
        [
          { node: childA1, mask: 1 },
          { node: childA1 },
          { node: childA1, mask: 2 },
        ],
        [
          childA1,
          { node: childA1, mask: 0 },
        ],
        [
          { node: childA1, mask: 0x105 },
          { node: childA1, mask: 0x100 },
          { node: childA1, mask: 256 },
        ],
        ...pool.masks.map((mask) => [{ node: childA1, mask }]),
        ...pool.masks.map((mask) => [{ node: childA1, mask }, { node: childA1, mask: DIRTY.ATTR }]),
        pool.nonNodes,
        [
          { tagName: 'div' },
          Object.create({ parentNode: root }),
          Object.assign(Object.create(null), { parentNode: root }),
          { node: null, tagName: 'span', mask: 3 },
          { node: 0, nodeType: 1, mask: 5 },
          { node: childA2, mask: 7, tagName: 'other' },
        ],
      ];
      const sparse = new Array(8);
      sparse[1] = { node: childA1, mask: 3 };
      sparse[5] = parentB;
      sparse[7] = { node: childA1, mask: 12 };
      cases.push(sparse);

      cases.forEach((input, idx) => {
        assertSameExpansion(fC.expandDirty(input), fB.expandDirty(input), `edge case #${idx}`);
      });

      const ordered = fC.expandDirty([
        { node: parentB, mask: 1 },
        { node: childA1, mask: 2 },
        { node: parentA, mask: 4 },
        { node: childA1, mask: 8 },
        { node: parentB, mask: 16 },
      ]);
      assert.deepEqual(ordered.map((r) => r.node), [parentB, childA1, parentA], 'first-seen node order');
      assert.deepEqual(ordered.map((r) => r.mask), [17, 10, 4]);
      assert.deepEqual(fC.expandDirty(childA2).map((r) => r.mask), [DIRTY_MASK]);
    } finally {
      fB.dispose();
      fC.dispose();
    }
  });

  await t.test('disposed facade throws identical fail-closed error before inspecting input', () => {
    const baseInst = makeCoreInstance();
    const currInst = makeCoreInstance();
    const fB = base.createStyleKernelResolver({ precompiledRules: emptyRulesApr1, core: { exports: baseInst.exports, memory: baseInst.memory }, includeBaseHideRules: false });
    const fC = curr.createStyleKernelResolver({ precompiledRules: emptyRulesApr1, core: { exports: currInst.exports, memory: currInst.memory }, includeBaseHideRules: false });
    fB.dispose();
    fC.dispose();
    for (const input of [null, [], undefined, 0, { node: {}, mask: 1 }]) {
      let errB = null;
      let errC = null;
      try { fB.expandDirty(input); } catch (e) { errB = e; }
      try { fC.expandDirty(input); } catch (e) { errC = e; }
      assert.ok(errB instanceof Error && errC instanceof Error, 'both facades throw when disposed');
      assert.equal(errC.name, errB.name);
      assert.equal(errC.message, errB.message);
      assert.equal(errC.code, errB.code);
      assert.equal(errC.constructor, errB.constructor);
      assert.deepStrictEqual(Object.keys(errC), Object.keys(errB));
      if ('details' in errB) assert.deepStrictEqual(errC.details, errB.details);
    }
  });
});

const E2E_RULES = [
  { selector: 'div', declarations: { color: '#223344', 'text-overflow': 'ellipsis', 'vertical-align': 'middle' } },
  { selector: '.pa', declarations: { display: 'flex', gap: '4px' } },
  { selector: '.ca1', declarations: { color: '#884422', flex: '1 1 auto' } },
  { selector: '.pb > p', declarations: { margin: '4px' } },
  { selector: '.pa::before', declarations: { content: '"a"', color: '#ff0000' } },
];

function buildE2eTree() {
  const parentA = el('div', { className: 'pa' });
  const childA1 = el('span', { className: 'ca1' });
  const childA2 = el('div', { className: 'ca2' });
  const parentB = el('section', { className: 'pb' });
  const childB1 = el('div', { className: 'cb1' });
  append(parentA, childA1);
  append(parentA, childA2);
  append(childA1, childB1);
  append(parentB, el('p', { className: 'cb2' }));
  const root = doc([parentA, parentB]);
  const all = [root, parentA, childA1, childA2, childB1, parentB, ...parentB.childNodes];
  all.forEach((n, i) => { n.nodeId = 2000 + i; });
  parentA.__pseudoElements = ['::before'];
  return { root, nodes: all, parentA, childA1, childA2, parentB, childB1 };
}

test('M1016 expandDirty -> resolveDirty end-to-end parity with instrumented WASM core', async () => {
  const base = await baselineModulePromise;
  const curr = publicCurrent;
  const seedHarness = createKernelTestHarness(E2E_RULES, {});
  const apr1Bytes = seedHarness.rulesBytes.slice();
  seedHarness.dispose();

  const baseCore = instrumentedCore();
  const currCore = instrumentedCore();
  const fB = base.createStyleKernelResolver({ precompiledRules: apr1Bytes, core: baseCore.core, pseudoElements: ['::before'] });
  const fC = curr.createStyleKernelResolver({ precompiledRules: apr1Bytes, core: currCore.core, pseudoElements: ['::before'] });
  const fxB = buildE2eTree();
  const fxC = buildE2eTree();

  function outcome(fn) {
    try {
      return { threw: false, value: fn() };
    } catch (err) {
      return { threw: true, name: err?.name, code: err?.code, message: err?.message };
    }
  }

  function nodeIndices(list, pool) {
    return list.map((item) => pool.indexOf(item));
  }

  try {
    const initB = fB.resolveTree(fxB.root, { viewport: VP, allowNodeErrors: true });
    const initC = fC.resolveTree(fxC.root, { viewport: VP, allowNodeErrors: true });
    assert.equal(initC.recomputedCount, initB.recomputedCount);
    assert.deepStrictEqual(currCore.calls, baseCore.calls, 'initial resolveTree WASM calls match');

    const rng = makeRng(0xabc1016);
    for (let round = 0; round < 20; round += 1) {
      const recordsB = [];
      const recordsC = [];
      const batchLen = 1 + Math.floor(rng() * 18);
      for (let i = 0; i < batchLen; i += 1) {
        const idx = Math.floor(rng() * fxB.nodes.length);
        const nB = fxB.nodes[idx];
        const nC = fxC.nodes[idx];
        if (rng() < 0.25) {
          nB.style.color = `rgb(${20 + round * 7}, ${40 + idx}, ${60 + round})`;
          nC.style.color = `rgb(${20 + round * 7}, ${40 + idx}, ${60 + round})`;
          nB.className = rng() < 0.5 ? 'pa' : 'ca1';
          nC.className = nB.className;
        }
        if (rng() < 0.55) {
          const mask = [DIRTY.TEXT, DIRTY.ATTR, DIRTY.CLASS, DIRTY.STYLE, 0, 256, undefined][Math.floor(rng() * 7)];
          recordsB.push({ node: nB, mask });
          recordsC.push({ node: nC, mask });
        } else {
          recordsB.push(nB);
          recordsC.push(nC);
        }
      }
      const label = `round ${round}`;
      const rB = outcome(() => {
        const expanded = fB.expandDirty(recordsB, { viewport: VP, timestamp: round });
        const mapped = expanded.map((e) => ({ nodeIndex: fxB.nodes.indexOf(e.node), mask: e.mask }));
        const res = fB.resolveDirty(expanded, { root: fxB.root, viewport: VP, allowNodeErrors: true });
        return {
          mapped,
          recomputedCount: res.recomputedCount,
          cacheHitCount: res.cacheHitCount,
          recomputedIndices: nodeIndices(res.recomputedNodes, fxB.nodes),
          rowBytes: fxB.nodes.map((n) => Array.from(fB.getStyleRecordV2(n) || [])),
        };
      });
      const rC = outcome(() => {
        const expanded = fC.expandDirty(recordsC, { viewport: VP, timestamp: round });
        const mapped = expanded.map((e) => ({ nodeIndex: fxC.nodes.indexOf(e.node), mask: e.mask }));
        const res = fC.resolveDirty(expanded, { root: fxC.root, viewport: VP, allowNodeErrors: true });
        return {
          mapped,
          recomputedCount: res.recomputedCount,
          cacheHitCount: res.cacheHitCount,
          recomputedIndices: nodeIndices(res.recomputedNodes, fxC.nodes),
          rowBytes: fxC.nodes.map((n) => Array.from(fC.getStyleRecordV2(n) || [])),
        };
      });
      assert.equal(rC.threw, rB.threw, `${label}: threw parity ${rC.message || ''}`);
      assert.deepStrictEqual(rC.value, rB.value, `${label}: expandDirty -> resolveDirty result parity`);
      assert.deepStrictEqual(fC.stats, fB.stats, `${label}: facade stats parity`);
      assert.deepStrictEqual(currCore.calls, baseCore.calls, `${label}: exact WASM call sequence parity`);
    }
  } finally {
    fB.dispose();
    fC.dispose();
  }
});

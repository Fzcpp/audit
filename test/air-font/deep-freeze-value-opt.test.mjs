/**
 * M1005 DEEPFREEZE1PASS: differential checks for deepFreezeInner / deepFreezeValue against the
 * pinned baseline commit (fixed 40-char sha, never HEAD or a branch name).
 *
 * Extracts the real deepFreezeInner / deepFreezeValue block (with its module-scoped
 * deepFrozenValues WeakSet and deepFreezeVisited Set) from both the baseline `git show` source
 * and the current src/air-assembly/font-engine.mjs, evaluates each as an isolated ESM data:
 * module (independent WeakSets), and compares return values plus per-node Object.isFrozen states.
 * Also verifies end-to-end layoutText caching / freezing parity with the baseline engine module.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as current from '../../src/air-assembly/font-engine.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';

const BASELINE_SHA = 'c084270cf2e5e713f090741da1efbcc2ad1f00c3';
const here = dirname(fileURLToPath(import.meta.url));
const engineDir = join(here, '..', '..', 'src', 'air-assembly');
const enginePath = join(engineDir, 'font-engine.mjs');

function gitShowBaseline() {
  return execFileSync('git', ['show', `${BASELINE_SHA}:src/air-assembly/font-engine.mjs`], {
    cwd: engineDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

async function loadDeepFreezeHarness(source, tag) {
  const startMarker = 'const deepFrozenValues = new WeakSet();';
  const endMarker = 'const quoteFamilyMemo = new Map();';
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(start, -1, `${tag}: deepFrozenValues declaration present`);
  assert.ok(end > start, `${tag}: deepFreeze block end marker present`);
  const block = source.slice(start, end);
  assert.match(block, /function deepFreezeInner\(value, visited\)/);
  assert.match(block, /function deepFreezeValue\(value, seen\)/);
  const code = `${block}\nexport { deepFreezeInner, deepFreezeValue };\n// ${tag}\n`;
  return import(`data:text/javascript;charset=utf-8,${encodeURIComponent(code)}`);
}

function isFrozenSafe(value) {
  if (!value || typeof value !== 'object') return 'primitive';
  try {
    return Object.isFrozen(value);
  } catch (error) {
    return `threw:${error.name}`;
  }
}

function snapshotRefs(refs) {
  const out = {};
  for (const key of Object.keys(refs).sort()) out[key] = isFrozenSafe(refs[key]);
  return out;
}

function allReachableFrozen(root) {
  const seen = new Set();
  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    try {
      if (!Object.isFrozen(node)) return false;
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) stack.push(node[i]);
      } else if (!(node instanceof Uint8Array)) {
        for (const key of Object.keys(node)) stack.push(node[key]);
      }
    } catch (_error) {
      return false;
    }
  }
  return true;
}

function compareScenario(hBase, hCur, makeGraph) {
  const runInner = (h) => {
    const g = makeGraph();
    const first = h.deepFreezeInner(g.root, new Set());
    const afterFirst = snapshotRefs(g.refs);
    const second = h.deepFreezeInner(g.root, new Set());
    const afterSecond = snapshotRefs(g.refs);
    return { first, second, afterFirst, afterSecond };
  };
  const runValue = (h) => {
    const g = makeGraph();
    const r1 = h.deepFreezeValue(g.root);
    const statesAfterValue = snapshotRefs(g.refs);
    const innerAfterValue = h.deepFreezeInner(g.root, new Set());
    const r2 = h.deepFreezeValue(g.root);
    return {
      returnsSameRef1: r1 === g.root,
      returnsSameRef2: r2 === g.root,
      statesAfterValue,
      innerAfterValue,
      reachableFrozenAfterValue: allReachableFrozen(g.root),
    };
  };

  const baseInner = runInner(hBase);
  const curInner = runInner(hCur);
  assert.deepEqual(curInner, baseInner, 'deepFreezeInner return values and node freeze states match baseline');

  const baseValue = runValue(hBase);
  const curValue = runValue(hCur);
  assert.deepEqual(curValue, baseValue, 'deepFreezeValue reference/freeze/WeakSet probe states match baseline');
  return { curInner, curValue };
}

function assetFor({ fontHash = 0x0badf00d, advance = 620 } = {}) {
  return {
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 40,
    xHeightUnits: 500,
    faceIndex: 0,
    fontHash,
    codePoints: [0x20, 0x41, 0x42, 0x56, 0x4e2d],
    advancesUnits: [250, advance, advance, advance, advance],
    kernPairsUnits: [[0x41, 0x56, -80], [0x41, 0x42, -40]],
    coverageIntervals: [{ start: 0x20, end: 0x7e }, { start: 0x4e00, end: 0x4e2d }],
  };
}

function makeEngine(mod) {
  return mod.createAssemblyFontEngine({
    fontAsset: { family: 'TestSans', asset: encodeFontAsset(assetFor()) },
    fontAssets: {
      AltSans: encodeFontAsset(assetFor({ fontHash: 0x11112222, advance: 500 })),
    },
    fontFamily: 'TestSans',
    defaultFontSizePx: 20,
  });
}

async function loadBaselineModule() {
  const source = gitShowBaseline();
  const rewritten = source.replace(
    /(from\s+)(['"])(\.\.?\/[^'"]+)\2/g,
    (_m, prefix, _quote, spec) => `${prefix}'${pathToFileURL(join(engineDir, spec)).href}'`,
  );
  const dir = mkdtempSync(join(tmpdir(), 'font-engine-m1005-baseline-'));
  const file = join(dir, 'font-engine-baseline.mjs');
  writeFileSync(file, rewritten, 'utf8');
  try {
    const mod = await import(pathToFileURL(file).href);
    return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

test('M1005 source invariants: pure LF, no node: imports, single Object.isFrozen in deepFreezeInner', () => {
  const source = readFileSync(enginePath, 'utf8');
  assert.ok(!source.includes('\r'), 'font-engine.mjs keeps pure LF line endings');
  assert.ok(!/\bfrom\s+['"]node:/.test(source) && !/\bimport\s*\(\s*['"]node:/.test(source), 'no node: imports');

  const start = source.indexOf('function deepFreezeInner(value, visited) {');
  const end = source.indexOf('const quoteFamilyMemo = new Map();', start);
  const body = source.slice(start, end);
  const innerBody = body.slice(0, body.indexOf('function deepFreezeValue'));
  assert.equal((innerBody.match(/Object\.isFrozen\(/g) || []).length, 1, 'only the single post-freeze isFrozen check remains');
  assert.ok(!innerBody.includes('if (!Object.isFrozen(value)) Object.freeze(value);'), 'redundant pre-freeze isFrozen check removed');
  assert.ok(innerBody.includes('return false;'), 'catch keeps immediate return false control flow');
  assert.ok(innerBody.includes('if (allFrozen) deepFrozenValues.add(value);'), 'WeakSet only caches allFrozen roots');
});

test('M1005 differential: plain deep freeze idempotency and recursive Object.isFrozen', async () => {
  const hBase = await loadDeepFreezeHarness(gitShowBaseline(), 'base-idem');
  const hCur = await loadDeepFreezeHarness(readFileSync(enginePath, 'utf8'), 'cur-idem');

  const makeGraph = () => {
    const leaf = { x: 1, label: 'ok' };
    const arr = [1, 'two', null, leaf, [true, false]];
    const branch = { arr, nested: { deep: { v: 42 } } };
    const root = { a: branch, b: [branch, leaf], prim: 7 };
    return { root, refs: { root, branch, leaf, arr, deep: branch.nested.deep } };
  };

  const { curInner, curValue } = compareScenario(hBase, hCur, makeGraph);
  assert.equal(curInner.first, true);
  assert.equal(curInner.second, true);
  assert.ok(Object.values(curInner.afterSecond).every((v) => v === true), 'inner froze every object node');
  assert.equal(curValue.innerAfterValue, true, 'allFrozen root enters WeakSet');
  assert.equal(curValue.reachableFrozenAfterValue, true, 'every reachable node frozen after deepFreezeValue');

  for (const primitive of [null, undefined, 0, 42, '', 'str', true, Symbol('s'), 1n]) {
    assert.equal(hCur.deepFreezeValue(primitive), primitive);
    assert.equal(hCur.deepFreezeInner(primitive, new Set()), true);
    assert.equal(hBase.deepFreezeValue(primitive), primitive);
    assert.equal(hBase.deepFreezeInner(primitive, new Set()), true);
  }
});

test('M1005 differential: partially frozen mixed graph freezes every child and matches baseline', async () => {
  const hBase = await loadDeepFreezeHarness(gitShowBaseline(), 'base-partial');
  const hCur = await loadDeepFreezeHarness(readFileSync(enginePath, 'utf8'), 'cur-partial');

  const makeGraph = () => {
    const frozenLeaf = Object.freeze({ f: 1 });
    const frozenArr = Object.freeze([1, 2, 3]);
    const unfrozenLeaf = { u: 2, sub: [3, { z: 9 }] };
    const shared = { shared: true, kids: [unfrozenLeaf, frozenLeaf] };
    const root = {
      p1: frozenLeaf,
      p2: frozenArr,
      u1: unfrozenLeaf,
      mixed: [frozenArr, shared, Object.freeze({ nestedUnfrozen: [unfrozenLeaf] })],
    };
    return {
      root,
      refs: {
        root, frozenLeaf, frozenArr, unfrozenLeaf, shared,
        frozenArrHolder: root.mixed[0],
        frozenObjWithLiveChild: root.mixed[2],
        frozenObjChild: unfrozenLeaf.sub[1],
        liveArr: unfrozenLeaf.sub,
      },
    };
  };

  const { curInner, curValue } = compareScenario(hBase, hCur, makeGraph);
  assert.equal(curInner.first, true);
  assert.ok(Object.values(curInner.afterFirst).every((v) => v === true), 'all nodes frozen');
  assert.equal(curValue.innerAfterValue, true, 'fully frozen graph root cached in WeakSet');
});

test('M1005 differential: non-empty Uint8Array and throwing ownKeys Proxy trigger catch without WeakSet pollution', async () => {
  const hBase = await loadDeepFreezeHarness(gitShowBaseline(), 'base-exotic');
  const hCur = await loadDeepFreezeHarness(readFileSync(enginePath, 'utf8'), 'cur-exotic');

  const makeU8Root = () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const goodChild = { ok: [1, { k: 2 }] };
    const root = { bytes, goodChild };
    return { root, refs: { root, bytes, goodChild, goodChildArr: goodChild.ok } };
  };

  const u8Res = compareScenario(hBase, hCur, makeU8Root);
  assert.equal(u8Res.curInner.first, false, 'non-empty Uint8Array makes deepFreezeInner return false');
  assert.equal(u8Res.curInner.second, false, 'failed root is NOT cached in WeakSet (second call still returns false)');
  assert.equal(u8Res.curInner.afterFirst.root, true, 'root itself freezes even when a child fails');
  assert.equal(u8Res.curInner.afterFirst.bytes, false, 'non-empty Uint8Array stays unfrozen');
  assert.equal(u8Res.curInner.afterFirst.goodChild, true, 'sibling good subtree is still frozen');
  assert.equal(u8Res.curValue.innerAfterValue, false, 'after deepFreezeValue failed root still not in WeakSet');

  const makeDirectU8 = () => {
    const bytes = new Uint8Array([7, 8]);
    return { root: bytes, refs: { bytes } };
  };
  const directU8 = compareScenario(hBase, hCur, makeDirectU8);
  assert.equal(directU8.curInner.first, false, 'direct non-empty Uint8Array inner returns false from catch');
  assert.equal(directU8.curInner.second, false, 'direct Uint8Array never cached in WeakSet');
  assert.equal(directU8.curValue.statesAfterValue.bytes, false, 'deepFreezeValue leaves throwing-freeze view unfrozen');
  assert.equal(directU8.curValue.returnsSameRef1, true, 'deepFreezeValue returns original reference even on failure');

  const makeThrowingProxyRoot = () => {
    const target = { secret: 1 };
    const proxy = new Proxy(target, {
      ownKeys() { throw new Error('ownKeys trap boom'); },
    });
    const sibling = { fine: [1, 2, { a: 3 }] };
    const root = { proxy, sibling };
    return { root, refs: { root, proxy, proxyTarget: target, sibling } };
  };
  const proxyRes = compareScenario(hBase, hCur, makeThrowingProxyRoot);
  assert.equal(proxyRes.curInner.first, false, 'ownKeys trap throw propagates to catch -> false');
  assert.equal(proxyRes.curInner.second, false, 'root with proxy child is not WeakSet-cached');
  assert.equal(proxyRes.curInner.afterFirst.root, true, 'root itself frozen after child catch');
  assert.equal(proxyRes.curInner.afterFirst.sibling, true, 'sibling frozen despite proxy sibling failing');

  const makeDirectProxy = () => {
    const proxy = new Proxy({}, {
      ownKeys() { throw new Error('ownKeys trap boom'); },
    });
    return { root: proxy, refs: { proxy } };
  };
  const directProxy = compareScenario(hBase, hCur, makeDirectProxy);
  assert.equal(directProxy.curInner.first, false, 'direct throwing proxy inner returns false');
  assert.equal(directProxy.curInner.afterFirst.proxy, false, 'unfrozen proxy target stays unfrozen and isFrozen returns false');

  const hCurSeq = await loadDeepFreezeHarness(readFileSync(enginePath, 'utf8'), 'cur-seq');
  const hBaseSeq = await loadDeepFreezeHarness(gitShowBaseline(), 'base-seq');
  const runSequence = (h) => {
    const bad1 = makeU8Root().root;
    const bad2 = makeThrowingProxyRoot().root;
    const log = [];
    log.push(h.deepFreezeValue(bad1) === bad1);
    log.push(h.deepFreezeInner(bad1, new Set()));
    log.push(h.deepFreezeInner(bad2, new Set()));
    const pure1 = { clean: [{ v: 1 }, ['a', { b: 2 }]] };
    log.push(h.deepFreezeValue(pure1) === pure1);
    log.push(h.deepFreezeInner(pure1, new Set()));
    log.push(allReachableFrozen(pure1));
    const pure2 = Object.freeze({ already: Object.freeze({ ok: 1 }) });
    log.push(h.deepFreezeInner(pure2, new Set()));
    log.push(h.deepFreezeValue(pure2) === pure2);
    log.push(h.deepFreezeInner(bad1, new Set()));
    return log;
  };
  const baseLog = runSequence(hBaseSeq);
  const curLog = runSequence(hCurSeq);
  assert.deepEqual(curLog, baseLog, 'sequence of failures followed by pure graphs matches baseline');
  assert.deepEqual(curLog, [true, false, false, true, true, true, true, true, false]);
});

test('M1005 differential: cyclic graphs terminate without stack overflow and match baseline', async () => {
  const hBase = await loadDeepFreezeHarness(gitShowBaseline(), 'base-cycle');
  const hCur = await loadDeepFreezeHarness(readFileSync(enginePath, 'utf8'), 'cur-cycle');

  const makeSelfCycle = () => {
    const node = { name: 'self', child: { v: 1 } };
    node.self = node;
    node.child.parent = node;
    return { root: node, refs: { node, child: node.child } };
  };
  const makeMutualCycle = () => {
    const a = { tag: 'a' };
    const b = { tag: 'b', next: a };
    a.next = b;
    const arr = [a, b];
    arr.push(arr);
    b.arr = arr;
    const root = { a, b, arr };
    return { root, refs: { root, a, b, arr } };
  };
  const makeCycleWithExotic = () => {
    const bytes = new Uint8Array([1, 2]);
    const obj = { bytes };
    bytes.extra = obj;
    return { root: obj, refs: { obj, bytes } };
  };

  for (const factory of [makeSelfCycle, makeMutualCycle, makeCycleWithExotic]) {
    compareScenario(hBase, hCur, factory);
  }
  const { curInner, curValue } = compareScenario(hBase, hCur, makeSelfCycle);
  assert.equal(curInner.first, true);
  assert.equal(curValue.innerAfterValue, true);
  assert.equal(curValue.reachableFrozenAfterValue, true);
});

test('M1005 end-to-end differential: layoutText cached results stay deeply frozen and identical to baseline', async () => {
  const baselineSource = gitShowBaseline();
  const blockStart = baselineSource.indexOf('function deepFreezeInner(value, visited) {');
  const blockEnd = baselineSource.indexOf('const quoteFamilyMemo = new Map();', blockStart);
  const curSource = readFileSync(enginePath, 'utf8');
  const curBlock = curSource.slice(
    curSource.indexOf('function deepFreezeInner(value, visited) {'),
    curSource.indexOf('const quoteFamilyMemo = new Map();'),
  );
  assert.notEqual(baselineSource.slice(blockStart, blockEnd), curBlock, 'baseline oracle differs at target site');

  const { mod: base, cleanup } = await loadBaselineModule();
  try {
    assert.deepEqual(Object.keys(current).sort(), Object.keys(base).sort(), 'export surface identical');
    const cur = makeEngine(current);
    const ref = makeEngine(base);
    try {
      const face = { family: 'TestSans', sizePx: 20, weight: 400, style: 'normal' };
      const inputs = [
        { text: 'AB AV', font: { ...face }, whiteSpace: 'nowrap', lineHeightPx: 24 },
        { text: 'A B A B', font: { ...face }, whiteSpace: 'normal', maxWidth: 30, lineHeightPx: 24 },
        { text: '中 AV', font: { family: 'AltSans', sizePx: 32, weight: 700, style: 'italic' }, whiteSpace: 'nowrap' },
      ];
      for (const input of inputs) {
        const got = cur.layoutText(input);
        const want = ref.layoutText(input);
        assert.deepEqual(got, want, `layoutText(${input.text}) deepEqual baseline`);
        assert.ok(Object.isFrozen(got), 'layout result root frozen');
        assert.ok(allReachableFrozen(got), 'every reachable layout node frozen');
        assert.equal(cur.layoutText(input), got, 'cache hit returns identical frozen reference');
        assert.equal(ref.layoutText(input), want, 'baseline cache hit returns identical reference');
        assert.throws(() => { got.width = 999; }, TypeError);
      }
    } finally {
      cur.dispose();
      ref.dispose();
    }
  } finally {
    cleanup();
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  beginSafeAreaPass,
  endSafeAreaPass,
  getSafeAreaInset,
  getSafeAreaInsets,
  invalidateSafeAreaCache,
  readSafeAreaInset,
} from '../../src/viewport-env/safe-area.mjs';
import { createEnvState } from '../../src/viewport-env/env-state.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { readV2F32 } from '../../src/air-runtime/style-record-v2-normalize.mjs';

const readPaddingTop = (row) => readV2F32(row, STYLE_V2_WORD.PADDING_TOP_VALUE);
import { el } from '../air-style/helpers.mjs';

const EDGES = ['top', 'right', 'bottom', 'left'];
const ALL_SHAPES = [
  { safeAreaInsetTop: 10, safeAreaInsetRight: 11, safeAreaInsetBottom: 12, safeAreaInsetLeft: 13 },
  { 'safe-area-inset-top': 20, 'safe-area-inset-right': 21, 'safe-area-inset-bottom': 22, 'safe-area-inset-left': 23 },
  { safeAreaInsets: { top: 30, right: 31, bottom: 32, left: 33 } },
  { safeArea: { top: 40, right: 41, bottom: 42, left: 43 } },
  { safeArea: { 'safe-area-inset-top': 50, 'safe-area-inset-right': 51, 'safe-area-inset-bottom': 52, 'safe-area-inset-left': 53 } },
  { safeAreaInsetTop: 10, 'safe-area-inset-top': 999, safeAreaInsets: { top: 888, right: 31 } },
  { safeAreaInsetTop: undefined, 'safe-area-inset-top': '25', safeAreaInsets: { top: 777 } },
  { safeAreaInsetTop: -5, safeAreaInsetRight: 0, safeAreaInsetBottom: Number.NaN, safeAreaInsetLeft: '12.5' },
  { safeAreaInsetTop: '18px', safeAreaInsetRight: '16', safeAreaInsetBottom: Infinity, safeAreaInsetLeft: null },
  Object.assign(Object.create({ safeAreaInsetTop: 777, top: 666, safeArea: { top: 555 } }), { safeAreaInsets: { top: 4 } }),
  Object.create(null),
  {},
];

function referenceInsets(env) {
  const out = {};
  for (const edge of EDGES) {
    const camel = `safeAreaInset${edge[0].toUpperCase()}${edge.slice(1)}`;
    const kebab = `safe-area-inset-${edge}`;
    let raw;
    if (env != null && typeof env === 'object' && Object.prototype.hasOwnProperty.call(env, camel) && env[camel] !== undefined) raw = env[camel];
    else if (env != null && typeof env === 'object' && Object.prototype.hasOwnProperty.call(env, kebab) && env[kebab] !== undefined) raw = env[kebab];
    else if (env?.safeAreaInsets && typeof env.safeAreaInsets === 'object'
      && Object.prototype.hasOwnProperty.call(env.safeAreaInsets, edge) && env.safeAreaInsets[edge] !== undefined) raw = env.safeAreaInsets[edge];
    else if (env?.safeArea && typeof env.safeArea === 'object'
      && Object.prototype.hasOwnProperty.call(env.safeArea, edge) && env.safeArea[edge] !== undefined) raw = env.safeArea[edge];
    else if (env?.safeArea && typeof env.safeArea === 'object'
      && Object.prototype.hasOwnProperty.call(env.safeArea, kebab) && env.safeArea[kebab] !== undefined) raw = env.safeArea[kebab];
    else { out[edge] = 0; continue; }
    const n = Number(raw);
    out[edge] = Number.isFinite(n) && n > 0 ? n : 0;
  }
  return out;
}

test('safe-area memo: getSafeAreaInsets / readSafeAreaInset stay exact across all source shapes', () => {
  for (const shape of ALL_SHAPES) {
    const expected = referenceInsets(shape);
    assert.deepEqual(getSafeAreaInsets(shape), expected);
    assert.deepEqual({ ...getSafeAreaInsets(shape) }, expected);
    assert.equal(Object.isFrozen(getSafeAreaInsets(shape)), true);
    for (const edge of EDGES) {
      assert.equal(readSafeAreaInset(shape, edge), expected[edge]);
      assert.equal(getSafeAreaInset(shape, edge), expected[edge]);
      assert.equal(getSafeAreaInset(shape, `safe-area-inset-${edge}`), expected[edge]);
    }
  }
  for (const empty of [null, undefined, 0, 42, 'safe', true]) {
    assert.deepEqual(getSafeAreaInsets(empty), { top: 0, right: 0, bottom: 0, left: 0 });
    assert.equal(readSafeAreaInset(empty, 'top'), 0);
  }
});

test('safe-area memo: cache hit reuses frozen snapshot outside pass and never goes stale on mutation', () => {
  const env = { safeAreaInsets: { top: 10, right: 2, bottom: 3, left: 4 } };
  const first = getSafeAreaInsets(env);
  for (let i = 0; i < 200; i++) assert.equal(getSafeAreaInsets(env), first, 'unchanged primitive raws reuse memoized frozen object');

  env.safeAreaInsets.top = 44;
  assert.equal(getSafeAreaInsets(env).top, 44, 'nested safeAreaInsets mutation visible immediately');
  assert.equal(readSafeAreaInset(env, 'top'), 44);

  env.safeAreaInsetTop = 55;
  assert.equal(getSafeAreaInsets(env).top, 55, 'higher-priority camel key overrides nested map immediately');
  assert.equal(readSafeAreaInset(env, 'top'), 55);

  env.safeAreaInsetTop = undefined;
  assert.equal(getSafeAreaInsets(env).top, 44, 'clearing camel key falls back to nested map immediately');

  const plain = { safeAreaInsetTop: 1 };
  assert.equal(readSafeAreaInset(plain, 'top'), 1);
  plain.safeAreaInsetTop = 77;
  assert.equal(readSafeAreaInset(plain, 'top'), 77);
  delete plain.safeAreaInsetTop;
  assert.equal(readSafeAreaInset(plain, 'top'), 0);
});

test('safe-area pass scope: provider read once per pass, env changes between passes always fresh', () => {
  let reads = 0;
  const env = {};
  Object.defineProperty(env, 'safeAreaInsetTop', {
    get() { reads += 1; return 12; },
    enumerable: true,
    configurable: true,
  });

  reads = 0;
  beginSafeAreaPass();
  beginSafeAreaPass();
  try {
    for (let i = 0; i < 5000; i++) {
      assert.equal(readSafeAreaInset(env, 'top'), 12);
      assert.equal(getSafeAreaInsets(env).top, 12);
    }
    assert.ok(reads <= 2, `5000x2 reads inside nested pass scope touch provider at most twice, got ${reads}`);
    const beforeInvalid = reads;
    invalidateSafeAreaCache(env);
    assert.equal(getSafeAreaInsets(env).top, 12);
    assert.equal(reads, beforeInvalid + 1, 'explicit invalidateSafeAreaCache(env) forces re-read mid-pass');
  } finally {
    endSafeAreaPass();
    endSafeAreaPass();
  }

  reads = 0;
  let current = 90;
  Object.defineProperty(env, 'safeAreaInsetTop', {
    get() { reads += 1; return current; },
    enumerable: true,
    configurable: true,
  });
  assert.equal(getSafeAreaInsets(env).top, 90);
  current = 33;
  assert.equal(getSafeAreaInsets(env).top, 33, 'outside pass every read validates raw provider values');
  invalidateSafeAreaCache(env);
});

test('EnvState setSafeAreaInsets / setSafeAreaInset invalidate memoized reads immediately', () => {
  const env = createEnvState({ width: 390, height: 844, safeAreaInsets: { top: 20, bottom: 30 } });
  assert.deepEqual(getSafeAreaInsets(env), { top: 20, right: 0, bottom: 30, left: 0 });
  env.setSafeAreaInset('left', 19);
  assert.equal(getSafeAreaInsets(env).left, 19);
  env.setSafeAreaInsets({ top: 5, right: 6, bottom: 7, left: 8 });
  assert.deepEqual(getSafeAreaInsets(env), { top: 5, right: 6, bottom: 7, left: 8 });
  env.setViewport({ width: 500, height: 700, safeAreaInsets: { top: 9, right: 0, bottom: 1, left: 0 } });
  assert.deepEqual(getSafeAreaInsets(env), { top: 9, right: 0, bottom: 1, left: 0 });
});

test('resolver safe-area integration: mutations between outer calls never stale; pass scope cuts provider calls >=10x', () => {
  const rules = [
    { selector: '.box', declarations: { paddingTop: 'env(safe-area-inset-top)', paddingLeft: 'calc(env(safe-area-inset-left) + 2px)', marginTop: 'auto' } },
    { selector: '.box', media: '(min-width: 800px)', declarations: { flexBasis: '40%' } },
  ];
  const r = createKernelTestHarness(rules);
  const root = el('div', { className: 'root' });
  const nodes = [];
  for (let i = 0; i < 500; i++) {
    const n = el('div', { className: 'box' });
    root.childNodes.push(n);
    n.parentNode = root;
    nodes.push(n);
  }

  const env = createEnvState({ width: 1000, height: 800, safeAreaInsets: { top: 10, left: 5 } });
  const first = r.resolveNode(nodes[0], { viewport: env });
  assert.equal(readPaddingTop(first), 10, 'initial paddingTop resolved to safe-area inset');
  assert.equal(r.getMarginAuto(nodes[0], { viewport: env }).top, true);

  env.setSafeAreaInset('top', 60);
  const afterEnv = r.resolveNode(nodes[0], { viewport: env });
  assert.notEqual(afterEnv, first, 'env safe-area change produces fresh StyleRecord');
  assert.equal(readPaddingTop(afterEnv), 60);
  const freshEnv = createKernelTestHarness(rules);
  const freshCheck = freshEnv.resolveNode(nodes[0], { viewport: env });
  assert.deepEqual(Array.from(afterEnv), Array.from(freshCheck));

  const plainVp = { width: 1000, height: 800, safeAreaInsetTop: 12 };
  const p1 = r.resolveNode(nodes[1], { viewport: plainVp });
  plainVp.safeAreaInsetTop = 77;
  const p2 = r.resolveNode(nodes[1], { viewport: plainVp });
  const freshPlain = createKernelTestHarness(rules);
  const p2Fresh = freshPlain.resolveNode(nodes[1], { viewport: plainVp });
  assert.deepEqual(Array.from(p2), Array.from(p2Fresh));
  assert.notDeepEqual(Array.from(p1), Array.from(p2));

  let reads = 0;
  const spyVp = { width: 1000, height: 800 };
  Object.defineProperty(spyVp, 'safeAreaInsetTop', {
    get() { reads += 1; return 24; },
    enumerable: true,
    configurable: true,
  });

  const ctrl = createKernelTestHarness(rules);
  // Control tree with one node: invalidateAll() + getMarginAuto() per read
  // clears the kernel snapshot and re-resolves, re-reading the safe-area
  // provider on every call.
  const ctrlRoot = el('div', { className: 'root' });
  const ctrlNode = el('div', { className: 'box' });
  ctrlRoot.childNodes.push(ctrlNode);
  ctrlNode.parentNode = ctrlRoot;
  ctrl.resolveTree(ctrlRoot, { viewport: spyVp });
  reads = 0;
  for (let i = 0; i < 1500; i++) {
    ctrl.invalidateAll();
    ctrl.getMarginAuto(ctrlNode, { viewport: spyVp });
  }
  const uncachedReadsStart = reads;
  assert.ok(uncachedReadsStart >= 1500, `control uncached reads ${uncachedReadsStart}`);

  reads = 0;
  r.resolveTree(root, { viewport: spyVp });
  reads = 0;
  // One resolved snapshot serves every in-pass read: the pass-scoped
  // safe-area cache reads the provider once instead of per call.
  beginSafeAreaPass();
  try {
    for (let round = 0; round < 3; round++) {
      for (const n of nodes) {
        r.getMarginAuto(n, { viewport: spyVp });
        r.getFlexBasis(n, { viewport: spyVp });
        r.getStyleRecordV2(n);
      }
    }
  } finally {
    endSafeAreaPass();
  }
  assert.ok(reads <= uncachedReadsStart / 10, `pass-scoped provider reads ${reads} must be >=10x fewer than uncached ${uncachedReadsStart}`);

  spyVp.width = 500;
  const afterResize = r.resolveNode(nodes[0], { viewport: spyVp });
  const freshResize = createKernelTestHarness(rules);
  const resizeFresh = freshResize.resolveNode(nodes[0], { viewport: spyVp });
  assert.deepEqual(Array.from(afterResize), Array.from(resizeFresh));
  r.dispose();
  freshEnv.dispose();
  freshPlain.dispose();
  ctrl.dispose();
  freshResize.dispose();
});

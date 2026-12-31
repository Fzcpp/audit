import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { readStyleF32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { STYLE_U32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { compileCssTextsToRules } from '../air-compiler/css-text-test-helper.mjs';
import { resolveGamesRoot } from '../../tools/m0/paths.mjs';
import { el } from './helpers.mjs';

const FALLBACK_GAME_CSS = `
:root { --bg: #05080f; --accent: #ffb03a; --text: #edf5fa; --line: rgba(190, 220, 240, .13); }
body { margin: 0; background: var(--bg); color: var(--text); font-size: 15px; }
.panel { display: flex; flex-direction: column; margin: 0 auto; flex-basis: 40%; padding: 8px; border-radius: 12px; background: rgba(10, 18, 30, .92); }
.hud { position: absolute; top: 0; left: 0; right: 0; display: flex; gap: 12px; padding-top: max(12px, env(safe-area-inset-top)); }
.card { flex-basis: 25%; margin-left: auto; padding-top: env(safe-area-inset-top, 4px); }
.card.active { flex-basis: 50%; margin-right: auto; color: var(--accent); }
.btn { display: inline-block; margin: auto; flex-basis: auto; padding: 4px 10px; }
.panel::before { content: ""; display: block; height: 2px; flex-basis: 5%; }
.card::after { content: "+"; display: inline-block; margin-left: auto; }
@media (min-width: 900px) { .card { width: 20vw; } }
@media (max-width: 899px) { .card { width: 90vw; } }
@media (pointer: coarse) { .btn { padding: 8px 14px; } }
`;

function loadGameRules() {
  let css = FALLBACK_GAME_CSS;
  try {
    const root = resolveGamesRoot(null, { requiredGames: ['brick-breaker'] });
    for (const rel of ['styles.css', 'site/styles.css']) {
      const file = path.join(root, 'brick-breaker', rel);
      if (existsSync(file)) {
        css = readFileSync(file, 'utf8').replace(/\r\n?/g, '\n');
        break;
      }
    }
  } catch { /* fallback fixture used */ }
  return compileCssTextsToRules([css]).rules;
}

function attachSelectorSpy(resolver, counter) {
  for (const rule of resolver._rules) {
    if (rule.ast && typeof rule.ast === 'object') {
      rule.ast = new Proxy(rule.ast, {
        get(target, prop, receiver) {
          if (prop === 'kind') counter.count += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
    }
  }
}

function buildGameLike500(rules) {
  const classPool = new Set(['panel', 'card', 'btn', 'hud']);
  for (const r of rules) {
    const sel = typeof r.selector === 'string' ? r.selector : '';
    for (const m of sel.matchAll(/\.(-?[_a-zA-Z][\w-]*)/g)) classPool.add(m[1]);
  }
  const pool = Array.from(classPool);
  const root = el('div', { className: 'panel app root' });
  const nodes = [];
  const leafParents = [];
  for (let i = 0; i < 25; i++) {
    const p = el('div', { className: `panel group-${i % 3}`, style: { display: 'flex' } });
    root.childNodes.push(p);
    p.parentNode = root;
    leafParents.push(p);
  }
  for (let i = 0; i < 500; i++) {
    const parent = leafParents[i % leafParents.length];
    const cls = pool[(i * 3) % pool.length] || 'card';
    const extra = pool[(i * 7 + 1) % pool.length] || 'panel';
    const n = el(i % 3 === 0 ? 'div' : (i % 3 === 1 ? 'span' : 'button'), {
      className: `${cls} ${extra}${i % 5 === 0 ? ' active' : ''}`,
      attributes: { 'data-row': String(i % 13) },
      style: i % 4 === 0 ? { margin: 'auto', flexBasis: '50%' } : { paddingTop: 'env(safe-area-inset-top, 2px)' },
    });
    parent.childNodes.push(n);
    n.parentNode = parent;
    nodes.push(n);
  }
  return { root, nodes };
}

function sampleLayoutRecord(resolver, node, viewport) {
  const ma = resolver.getMarginAuto(node, { viewport });
  const fb = resolver.getFlexBasis(node, { viewport });
  const rec = resolver.resolveNode(node, { viewport });
  return [rec ? readStyleF32(rec, STYLE_U32.FONT_SIZE) : -1, JSON.stringify(ma), JSON.stringify(fb)];
}

test('M948 spy (c): selector matching + underlying compute <=1x per node and safe-area provider >=10x fewer calls', () => {
  const rules = loadGameRules();
  const { root, nodes } = buildGameLike500(rules);

  const controlCounter = { count: 0 };
  const control = new StyleResolver().setRules(rules);
  attachSelectorSpy(control, controlCounter);
  let saReadsControl = 0;
  const vpControl = { width: 1000, height: 800, safeAreaInsets: { top: 20, bottom: 34, left: 0, right: 0 } };
  Object.defineProperty(vpControl, 'safeAreaInsetTop', {
    get() { saReadsControl += 1; return 20; },
    enumerable: true,
    configurable: true,
  });
  control.resolveTree(root, { viewport: vpControl });
  controlCounter.count = 0;
  saReadsControl = 0;
  for (let round = 0; round < 2; round++) {
    for (const n of nodes) {
      control.invalidateAll();
      control.getMarginAuto(n, { viewport: vpControl });
      control.getFlexBasis(n, { viewport: vpControl });
    }
  }
  const controlSelectorCalls = controlCounter.count;
  const controlSaReads = saReadsControl;
  assert.ok(controlSelectorCalls > 10000, `uncached control performs heavy selector matching (${controlSelectorCalls})`);

  const memoCounter = { count: 0 };
  const memo = new StyleResolver().setRules(rules);
  attachSelectorSpy(memo, memoCounter);
  let computeCalls = 0;
  const computedNodes = new Set();
  memo._computeSpy = (node) => { computeCalls += 1; computedNodes.add(node); };
  let saReadsMemo = 0;
  const vpMemo = { width: 1000, height: 800, safeAreaInsets: { top: 20, bottom: 34, left: 0, right: 0 } };
  Object.defineProperty(vpMemo, 'safeAreaInsetTop', {
    get() { saReadsMemo += 1; return 20; },
    enumerable: true,
    configurable: true,
  });

  memo.beginResolvePass();
  try {
    for (let round = 0; round < 6; round++) {
      for (const n of nodes) {
        memo.getMarginAuto(n, { viewport: vpMemo });
        memo.getFlexBasis(n, { viewport: vpMemo });
        memo.resolveNode(n, { viewport: vpMemo });
        memo.getMarginAuto(n, { viewport: vpMemo });
      }
    }
  } finally {
    memo.endResolvePass();
  }

  assert.equal(computeCalls, computedNodes.size, `each distinct node computed at most once (calls=${computeCalls}, distinctNodes=${computedNodes.size})`);
  assert.ok(computeCalls <= 550, `500 queried nodes + 26 on-demand ancestors computed <=1x each: got ${computeCalls}`);
  const coldMemoSelectorCalls = memoCounter.count;
  assert.ok(coldMemoSelectorCalls < controlSelectorCalls, `cold pass selector calls (${coldMemoSelectorCalls}) below uncached control (${controlSelectorCalls})`);

  memo.resolveTree(root, { viewport: vpMemo });
  computeCalls = 0;
  memoCounter.count = 0;
  saReadsMemo = 0;
  memo.beginResolvePass();
  try {
    for (let round = 0; round < 6; round++) {
      for (const n of nodes) {
        memo.getMarginAuto(n, { viewport: vpMemo });
        memo.getFlexBasis(n, { viewport: vpMemo });
        memo.resolveNode(n, { viewport: vpMemo });
      }
    }
  } finally {
    memo.endResolvePass();
  }
  assert.equal(computeCalls, 0, 'warm repeated pass performs zero computeElementEntry calls');
  assert.equal(memoCounter.count, 0, 'warm repeated pass performs zero selector matching calls');
  assert.ok(controlSelectorCalls >= 10, `uncached selector calls ${controlSelectorCalls} exceed memo 0 by >=10x`);

  computeCalls = 0;
  memoCounter.count = 0;
  saReadsMemo = 0;
  memo.beginResolvePass();
  try {
    for (let round = 0; round < 6; round++) {
      for (const n of nodes) {
        memo.getMarginAuto(n, { viewport: vpMemo });
        memo.getFlexBasis(n, { viewport: vpMemo });
        memo.resolveNode(n, { viewport: vpMemo });
      }
    }
  } finally {
    memo.endResolvePass();
  }
  assert.equal(computeCalls, 0, 'warm repeated pass performs zero computeElementEntry calls');
  assert.equal(memoCounter.count, 0, 'warm repeated pass performs zero matchSelector AST evaluations');
  assert.ok(saReadsMemo * 10 <= controlSaReads, `safe-area provider reads drop >=10x: pass memo ${saReadsMemo} vs control ${controlSaReads}`);

  const warmRec = memo.resolveNode(nodes[10], { viewport: vpMemo });
  const freshRec = new StyleResolver().setRules(rules).resolveNode(nodes[10], { viewport: vpMemo });
  assert.deepEqual(Array.from(warmRec.u32), Array.from(freshRec.u32));
});

test('M948 benchmark (d): pure-Node 500-node game-like tree beforeMs / afterMs with exact output parity', () => {
  const rules = loadGameRules();
  const { root, nodes } = buildGameLike500(rules);
  const viewport = { width: 1000, height: 800, safeAreaInsets: { top: 20, bottom: 34, left: 0, right: 0 } };

  const coldRounds = 3;
  const coldFresh = new StyleResolver().setRules(rules);
  let coldFreshTotal = 0;
  for (let i = 0; i < coldRounds; i++) {
    coldFresh.invalidateAll();
    const t0 = performance.now();
    coldFresh.resolveTree(root, { viewport });
    coldFreshTotal += performance.now() - t0;
  }

  const beforeR = new StyleResolver().setRules(rules);
  beforeR.resolveTree(root, { viewport });
  const warmRounds = 2;
  const beforeOut = [];
  const tBefore0 = performance.now();
  for (let round = 0; round < warmRounds; round++) {
    for (let i = 0; i < nodes.length; i++) {
      beforeR.invalidateAll();
      beforeOut.push(sampleLayoutRecord(beforeR, nodes[i], viewport));
    }
  }
  const beforeMs = performance.now() - tBefore0;

  const afterR = new StyleResolver().setRules(rules);
  afterR.resolveTree(root, { viewport });
  const afterOut = [];
  const tAfter0 = performance.now();
  afterR.beginResolvePass();
  try {
    for (let round = 0; round < warmRounds; round++) {
      for (let i = 0; i < nodes.length; i++) {
        afterOut.push(sampleLayoutRecord(afterR, nodes[i], viewport));
      }
    }
  } finally {
    afterR.endResolvePass();
  }
  const afterMs = performance.now() - tAfter0;

  assert.deepEqual(afterOut, beforeOut, 'uncached baseline and memoized outputs match exactly');
  assert.ok(Number.isFinite(beforeMs) && beforeMs > 0);
  assert.ok(Number.isFinite(afterMs) && afterMs > 0);

  console.log(`[M948 benchmark] 500-node game-like tree (rules=${rules.length}): beforeMs=${beforeMs.toFixed(2)} afterMs=${afterMs.toFixed(2)} speedup=${(beforeMs / afterMs).toFixed(1)}x | uncachedColdTreeAvgMs=${(coldFreshTotal / coldRounds).toFixed(2)}`);
});

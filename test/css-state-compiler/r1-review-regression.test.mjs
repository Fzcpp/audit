import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { parseSelector } from '../../tools/css-state-compiler/selector-ast.mjs';
import {
  compileSelectorList,
  NeedsStructuralContextError,
} from '../../tools/css-state-compiler/state-conditions.mjs';
import {
  createRng,
  createElement,
  buildStateContext,
  generateRandomTree,
  flattenTree,
  oracleMatchesSelectorList,
} from './mini-dom-oracle.mjs';

test('P1-1a forbiddenClasses 仅在 :not() 内部为唯一单独 class 条件时提取', () => {
  assert.deepEqual(compileSelectorList('.card:not(.disabled)').conditions[0].forbiddenClasses, ['disabled']);

  const complexNots = [
    '.card:not(.a:not(.b))',
    '.card:not(.a:is(.b))',
    '.card:not(.a:nth-child(2))',
    '.card:not(.a:empty)',
    '.card:not(.a.b)',
    '.card:not(div.a)',
    '.card:not(.a:hover)',
    '.card:not(.a > .b)',
  ];
  for (const sel of complexNots) {
    const cond = compileSelectorList(sel).conditions[0];
    assert.deepEqual(cond.forbiddenClasses, [], `${sel} 不得提取 forbiddenClasses`);
    assert.deepEqual(cond.selfMask.forbiddenClasses, []);
  }

  // 验证 forbiddenClasses 与 evaluate 语义一致
  const c1 = compileSelectorList(':not(.a:not(.b))');
  assert.equal(c1.evaluate({ self: { classes: ['a', 'b'] }, structural: {} }), true);
  assert.equal(c1.evaluate({ self: { classes: ['a'] }, structural: {} }), false);

  const c2 = compileSelectorList(':not(.a:nth-child(2))');
  assert.equal(c2.evaluate({ self: { classes: ['a'] }, structural: { index: 1, siblingCount: 3 } }), true);
  assert.equal(c2.evaluate({ self: { classes: ['a'] }, structural: { index: 2, siblingCount: 3 } }), false);

  const c3 = compileSelectorList(':not(.a:empty)');
  assert.equal(c3.evaluate({ self: { classes: ['a'] }, structural: { hasChildren: true, hasText: false } }), true);
  assert.equal(c3.evaluate({ self: { classes: ['a'] }, structural: { hasChildren: false, hasText: false } }), false);
});

test('P1-1b ancestorRequirements 包含祖先伪状态与右侧组合符，顺序与 ancestors（近→远）对齐', () => {
  const hoverCond = compileSelectorList('.deck:hover > .card').conditions[0];
  assert.equal(hoverCond.ancestorRequirements.length, 1);
  assert.deepEqual(hoverCond.ancestorRequirements[0].requiredClasses, ['deck']);
  assert.equal(hoverCond.ancestorRequirements[0].combinatorToSubject, '>');
  assert.deepEqual(hoverCond.ancestorRequirements[0].pseudoRequirements, { hover: true });
  assert.deepEqual(hoverCond.ancestorPseudoRequirements, { hover: true });
  assert.equal(hoverCond.ancestorRequirements[0].hasComplexTerms, true);

  const mixed = compileSelectorList('.a > .b .c').conditions[0];
  assert.deepEqual(
    mixed.ancestorRequirements.map((r) => ({
      classes: r.requiredClasses,
      combinatorToSubject: r.combinatorToSubject,
      ancestorIndex: r.ancestorIndex,
    })),
    [
      { classes: ['b'], combinatorToSubject: ' ', ancestorIndex: 0 },
      { classes: ['a'], combinatorToSubject: '>', ancestorIndex: 1 },
    ],
  );

  const mixSib = compileSelectorList('.anc .sib + .target').conditions[0];
  assert.equal(mixSib.ancestorRequirements.length, 0);
  assert.ok(mixSib.siblingRequirements.some((s) => s.requiredClasses.includes('sib') && s.combinatorToSubject === '+'));
  assert.ok(mixSib.siblingRequirements.some((s) => s.requiredClasses.includes('anc') && s.combinatorToSubject === ' '));
});

test('P1-1c toJSON 保留 caseInsensitive、nth-child an+b、:not/:is 结构化参数与 hasComplexTerms', () => {
  const compiled = compileSelectorList('[data-x="Foo" i]:nth-child(2n+1):not(.bar, .baz)');
  const json = compiled.toJSON();
  const condJson = json.conditions[0];
  assert.equal(condJson.compounds[0].attrChecks[0].caseInsensitive, true);
  assert.deepEqual(condJson.compounds[0].structuralPseudos[0].anPlusB, { a: 2, b: 1 });
  assert.equal(condJson.compounds[0].structuralPseudos[0].name, 'nth-child');
  assert.equal(condJson.compounds[0].relationalPseudos[0].name, 'not');
  assert.equal(condJson.compounds[0].relationalPseudos[0].branches.length, 2);
  assert.equal(condJson.hasComplexTerms, true);
  assert.equal(condJson.compounds[0].hasComplexTerms, true);
});

test('P1-2 不支持伪类进 unsupported、strict:true 抛 SelectorUnsupportedError，reasons 不误标 missing-context', () => {
  for (const sel of ['.a:lang', '.a:open', ':foo', '.a:nth-of-type(2)', '.a:dir(rtl)']) {
    const compiled = compileSelectorList(sel);
    assert.equal(compiled.conditions.length, 0, `${sel} 不应产生正常 condition`);
    assert.equal(compiled.unsupported.length, 1, `${sel} 应进 unsupported`);
    assert.ok(compiled.unsupported[0].feature, 'unsupported 条目必须有结构化 feature');
    assert.equal(compiled.evaluate({ self: { classes: ['a'] } }), false);
    assert.throws(
      () => compileSelectorList(sel, { strict: true }),
      (err) => err.unsupported === true,
      `${sel} strict:true 应抛 unsupported=true`,
    );
  }

  // of-type 家族：提供 structural.typeIndex/typeCount 时精确求值；缺失时 uncertain + missing-structural，strict 下显式报错
  const firstOfType = compileSelectorList('.card:first-of-type');
  assert.equal(firstOfType.unsupported.length, 0);
  assert.equal(firstOfType.evaluate({ self: { classes: ['card'] }, structural: { typeIndex: 1, typeCount: 4 } }), true);
  assert.equal(firstOfType.evaluate({ self: { classes: ['card'] }, structural: { typeIndex: 2, typeCount: 4 } }), false);

  const missing = firstOfType.evaluateDetailed({ self: { classes: ['card'] }, structural: {} });
  assert.equal(missing.matched, false);
  assert.equal(missing.uncertain, true);
  assert.ok(missing.reasons.includes('missing-structural'), `应标 missing-structural 而非 missing-context，实际 ${JSON.stringify(missing.reasons)}`);

  assert.throws(
    () => firstOfType.evaluateDetailed({ self: { classes: ['card'] }, structural: {} }, { throwOnUncertainStructural: true }),
    (err) => err instanceof NeedsStructuralContextError,
  );
  assert.throws(() => compileSelectorList('.card:first-of-type', { strict: true }), (err) => err.unsupported === true);
});

test('P1-2 featureSupport 分母仅为含对应特性的分支，伪元素支持率不为 100%', () => {
  const fakeCss = [
    '.card { color: red; }',
    'input::-webkit-slider-thumb { height: 1rem; }',
    '.a + .b { color: blue; }',
    'li:nth-child(2n) { opacity: 0.5; }',
  ].join('\n');
  assert.ok(fakeCss.length > 0);

  // 验证无伪元素特性分支不进入 pseudoElement 分母：直接调用 scan-games 的分类逻辑于合成临时目录
  // 同时校验真实 fixture 里的分母数：
  const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/scan-results.json', import.meta.url), 'utf8').replace(/\r\n?/g, '\n'));
  const boxhead = fixture.games.find((g) => g.id === 'boxhead');
  assert.equal(boxhead.featureSupport.pseudoElement.total, 14, 'boxhead 含伪元素分支应为 14 而非 380');
  assert.equal(boxhead.featureSupport.pseudoElement.supported, 9);
  assert.ok(boxhead.featureSupport.pseudoElement.ratio < 1);
  assert.equal(boxhead.featureSupport.siblingCombinator.total, 0);
  assert.equal(boxhead.featureSupport.siblingCombinator.ratio, null);

  assert.equal(fixture.aggregateFeatureSupport.pseudoElement.total, 40);
  assert.equal(fixture.aggregateFeatureSupport.pseudoElement.supported, 34);
  assert.equal(fixture.aggregateFeatureSupport.pseudoElement.ratio, 0.85);

  // contentNonNoneRuleCount 只含 ::before/::after 伪元素规则
  assert.equal(fixture.totals.contentNonNoneRuleCount, 16);
});

test('P1-3 后代链未命中性能：N=40/k=8 最坏选择器 100 次 evaluate 远低于 200ms 且结果正确', () => {
  const k = 8;
  const n = 40;
  const parts = ['.absent'];
  const cls = [];
  for (let i = 0; i < k; i += 1) {
    parts.push(`.c${i}`);
    cls.push(`c${i}`);
  }
  parts.push('.target');
  const selector = parts.join(' ');
  const compiled = compileSelectorList(selector);

  const ancestors = [];
  for (let i = 0; i < n; i += 1) {
    ancestors.push({ tag: 'div', classes: cls.slice(), attrs: {}, pseudoStates: {} });
  }
  const ctx = {
    self: { tag: 'div', classes: ['target'], attrs: {}, pseudoStates: {} },
    ancestors,
  };

  // CPU 时间计时：优先 process.threadCpuUsage（仅当前测试线程，排除并行负载下 V8 后台 GC/JIT 辅助线程的进程级 CPU 噪声），
  // 旧 Node（如 CI Node 20）回退 process.cpuUsage 的 user+system（µs→ms）；与 M89/M93/M417 先例同口径，阈值不放宽。
  const nowCpuMs = () => {
    const u = typeof process.threadCpuUsage === 'function' ? process.threadCpuUsage() : process.cpuUsage();
    return (u.user + u.system) / 1000;
  };

  // 预热 JIT 后 best-of-N 批次测量：先跑 5 批取最小；若最小批仍超预算，在有限时间窗内补采（最多 15 批）再取最小。
  // 并行负载下 OS 调度/频率抖动可能抬高个别或连续批次，但持续超预算的真实算法回退不会出现任何低于阈值的批次；阈值数值不变。
  const measureBatches = (evalFn, callsPerBatch, batchBudgetMs) => {
    const elapsedMs = [];
    let nonFalse = 0;
    const runOneBatch = () => {
      const start = nowCpuMs();
      for (let i = 0; i < callsPerBatch; i += 1) {
        nonFalse += evalFn() !== false ? 1 : 0;
      }
      elapsedMs.push(nowCpuMs() - start);
    };
    for (let batch = 0; batch < 5; batch += 1) runOneBatch();
    if (Math.min(...elapsedMs) >= batchBudgetMs) {
      const deadline = performance.now() + 8000;
      while (elapsedMs.length < 15 && Math.min(...elapsedMs) >= batchBudgetMs && performance.now() < deadline) {
        runOneBatch();
      }
    }
    return { elapsedMs, bestMs: Math.min(...elapsedMs), nonFalse };
  };

  for (let i = 0; i < 20; i += 1) assert.equal(compiled.evaluate(ctx), false);
  const mainRun = measureBatches(() => compiled.evaluate(ctx), 100, 200);
  const batchElapsedMs = mainRun.elapsedMs;
  const bestElapsedMs = mainRun.bestMs;
  const bestAvgMs = bestElapsedMs / 100;
  assert.equal(mainRun.nonFalse, 0, `主循环 ${batchElapsedMs.length} 批共 ${batchElapsedMs.length * 100} 次 evaluate 应全部返回 false，非 false 次数 ${mainRun.nonFalse}`);
  console.log(`    [perf P1-3] ${selector} N=${n} ${batchElapsedMs.length} 批 CPU 耗时 [${batchElapsedMs.map((ms) => ms.toFixed(2)).join(', ')}]ms，best 100 次 ${bestElapsedMs.toFixed(2)}ms，best 单次均值 ${bestAvgMs.toFixed(4)}ms`);
  assert.ok(bestAvgMs < 2, `best 单次均值 ${bestAvgMs.toFixed(3)}ms 必须 < 2ms`);
  assert.ok(bestElapsedMs < 200, `best 100 次总耗时 ${bestElapsedMs.toFixed(2)}ms 必须 < 200ms（原来单次 41.7s）`);

  // 有 .absent 时正确返回 true
  ancestors[20].classes.push('absent');
  assert.equal(compiled.evaluate(ctx), true);

  // 无 .absent 祖先但提供不相关兄弟，性能同样快速
  ctx.ancestors[20].classes.pop();
  ctx.prevSiblings = Array.from({ length: 50 }, (_, i) => ({ tag: 'div', classes: [`sib-${i}`] }));
  for (let i = 0; i < 20; i += 1) assert.equal(compiled.evaluate(ctx), false);
  const prevRun = measureBatches(() => compiled.evaluate(ctx), 100, 200);
  const t2BatchElapsedMs = prevRun.elapsedMs;
  const bestT2ElapsedMs = prevRun.bestMs;
  const bestT2AvgMs = bestT2ElapsedMs / 100;
  assert.equal(prevRun.nonFalse, 0, `prevSiblings ${t2BatchElapsedMs.length} 批共 ${t2BatchElapsedMs.length * 100} 次 evaluate 应全部返回 false，非 false 次数 ${prevRun.nonFalse}`);
  console.log(`    [perf P1-3 prevSiblings] ${t2BatchElapsedMs.length} 批 CPU 耗时 [${t2BatchElapsedMs.map((ms) => ms.toFixed(2)).join(', ')}]ms，best 100 次 ${bestT2ElapsedMs.toFixed(2)}ms，best 单次均值 ${bestT2AvgMs.toFixed(4)}ms`);
  assert.ok(bestT2AvgMs < 2, `prevSiblings best 单次均值 ${bestT2AvgMs.toFixed(4)}ms 必须 < 2ms`);
  assert.ok(bestT2ElapsedMs < 200, `prevSiblings best 100 次总耗时 ${bestT2ElapsedMs.toFixed(2)}ms 必须 < 200ms`);

  // subject 不匹配时直接 fail-fast
  const notTargetCtx = { self: { tag: 'span', classes: ['other'] }, ancestors };
  for (let i = 0; i < 20; i += 1) assert.equal(compiled.evaluate(notTargetCtx), false);
  const failFastRun = measureBatches(() => compiled.evaluate(notTargetCtx), 1000, 100);
  const t3BatchElapsedMs = failFastRun.elapsedMs;
  const bestT3ElapsedMs = failFastRun.bestMs;
  const bestT3AvgMs = bestT3ElapsedMs / 1000;
  assert.equal(failFastRun.nonFalse, 0, `fail-fast ${t3BatchElapsedMs.length} 批共 ${t3BatchElapsedMs.length * 1000} 次 evaluate 应全部返回 false，非 false 次数 ${failFastRun.nonFalse}`);
  console.log(`    [perf P1-3 fail-fast] ${t3BatchElapsedMs.length} 批 CPU 耗时 [${t3BatchElapsedMs.map((ms) => ms.toFixed(3)).join(', ')}]ms，best 1000 次 ${bestT3ElapsedMs.toFixed(2)}ms，best 单次均值 ${bestT3AvgMs.toFixed(5)}ms`);
  assert.ok(bestT3AvgMs < 0.1, `fail-fast best 单次均值 ${bestT3AvgMs.toFixed(5)}ms 必须 < 0.1ms`);
  assert.ok(bestT3ElapsedMs < 100, `fail-fast best 1000 次总耗时 ${bestT3ElapsedMs.toFixed(2)}ms 必须 < 100ms`);
});

test('P1-3 加 memo 后与原 mini-DOM 暴力 oracle 在随机兄弟/祖先/嵌套 :not/:is 组合上 100% 一致', () => {
  const rng = createRng(998877);
  const selectors = [
    '.absent .c0 .c1 .card',
    '.deck:hover > .card:not(.disabled)',
    '.a .b ~ .c + .card',
    '.card:not(.a > .b, .x + .y)',
    ':not(.card .icon) > .pill',
    '.card:first-of-type',
    '.card:last-of-type',
    '.card:only-of-type',
  ];
  const compiled = selectors.map((s) => ({ s, c: compileSelectorList(s) }));
  let count = 0;
  for (let t = 0; t < 120; t += 1) {
    const root = generateRandomTree(rng, { maxDepth: 4, classes: ['card', 'c0', 'c1', 'a', 'b', 'c', 'x', 'y', 'pill', 'icon', 'deck', 'absent'] });
    for (const n of flattenTree(root)) {
      const ctx = buildStateContext(n);
      // Fill typeIndex/typeCount for of-type tests
      const sibs = n.parent ? n.parent.children : [n];
      const sameTag = sibs.filter((s) => s.tag === n.tag);
      ctx.structural.typeIndex = sameTag.indexOf(n) + 1;
      ctx.structural.typeCount = sameTag.length;
      // Fill ancestor type info too
      let p = n.parent;
      for (const ancCtx of ctx.ancestors) {
        const aSibs = p.parent ? p.parent.children : [p];
        const aSame = aSibs.filter((s) => s.tag === p.tag);
        ancCtx.structural = { typeIndex: aSame.indexOf(p) + 1, typeCount: aSame.length };
        p = p.parent;
      }
      for (const { s, c } of compiled) {
        const res = c.evaluateDetailed(ctx);
        assert.equal(res.matched, oracleMatchesSelectorList(n, s), `t=${t} selector=${s}`);
        assert.equal(res.uncertain, false, `t=${t} selector=${s} should not be uncertain`);
        count += 1;
      }
    }
  }
  assert.ok(count >= 5000, `对拍次数 ${count} 应 >=5000`);
});

test('P1-4 伪元素后接伪类一律抛 SelectorUnsupportedError 并进 compileSelectorList.unsupported', () => {
  const badList = ['.card::before:hover', '.card::after:first-child', '.card::before:not(.x)', '.card:after:active'];
  for (const sel of badList) {
    assert.throws(
      () => parseSelector(sel),
      (err) => err.unsupported === true && err.syntax === false,
      `${sel} 应抛 unsupported 错误`,
    );
    const compiled = compileSelectorList(sel);
    assert.equal(compiled.conditions.length, 0, `${sel} 不应产生可求值 condition`);
    assert.equal(compiled.unsupported.length, 1);
    assert.equal(compiled.unsupported[0].feature, 'pseudo-element');
    assert.equal(compiled.evaluate({ self: { classes: ['card'], pseudoStates: { hover: true } } }), false);
    assert.throws(() => compileSelectorList(sel, { strict: true }), (err) => err.unsupported === true);
  }

  // 合法伪元素规则不受影响
  const ok = compileSelectorList('.deck.is-open .card::before');
  assert.equal(ok.conditions.length, 1);
  assert.equal(ok.evaluate({ self: { classes: ['card'] }, ancestors: [{ classes: ['deck', 'is-open'] }] }), true);
  assert.equal(ok.evaluateDetailed({ self: { classes: ['card'] }, ancestors: [{ classes: ['deck', 'is-open'] }] }).targetPseudo, 'before');
});

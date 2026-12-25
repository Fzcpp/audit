import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  stripCssComments,
  parseCssRules,
  parseSelectorComplex,
  computeCssDepsForSkeleton,
  computeGameCssDependencies,
} from '../../tools/m0/css-deps.mjs';
import { analyzeSkeleton } from '../../tools/m0/skeleton.mjs';
import { scanProject } from '../../tools/m0/template-scanner.mjs';

test('CSS 注释剥离保留行号，@media 记录 mediaQuery，@keyframes 百分比帧跳过不当选择器', () => {
  const css = [
    '/* 多行注释',
    '   .fake { color: red } */',
    '.real::before { content: "}"; color: var(--ink); }',
    '@media (max-width: 600px) {',
    '  .m-item:nth-child(2n+1) { margin: calc(100% + 10px); }',
    '}',
    '@keyframes pop-in {',
    '  from { transform: scale(0.5); }',
    '  50% { opacity: 0.8; }',
    '  to { transform: scale(1); }',
    '}',
    '.anim { animation: pop-in 200ms ease-out 1s both, fade 1s linear; }',
  ].join('\n');

  const stripped = stripCssComments(css);
  assert.equal(stripped.split('\n').length, css.split('\n').length, '剥离注释后行数不变');

  const parsed = parseCssRules(css, 'ui/game.css');
  assert.ok(!parsed.rules.some((r) => r.selectorText.includes('fake')), '注释中的选择器不生成规则');
  const real = parsed.rules.find((r) => r.selectorText === '.real::before');
  assert.ok(real);
  assert.equal(real.line, 3, '规则行号对应原文件第 3 行');
  assert.deepEqual(real.pseudoElements, ['::before']);
  assert.deepEqual(real.cssVarsUsed, ['--ink']);

  const mRule = parsed.rules.find((r) => r.selectorText.startsWith('.m-item'));
  assert.equal(mRule.mediaQuery, '(max-width: 600px)');
  assert.equal(mRule.line, 5);
  assert.equal(mRule.adjacentPlusCount, 0, 'nth-child(2n+1) 与 calc(+ ) 不算兄弟 + 选择器');
  assert.deepEqual(mRule.nthChildSelectors, ['.m-item:nth-child(2n+1)']);

  assert.equal(parsed.keyframes.length, 1);
  assert.equal(parsed.keyframes[0].name, 'pop-in');
  assert.equal(parsed.keyframeFrameBlocksSkipped, 3, 'from/50%/to 三个帧块被跳过');
  assert.ok(!parsed.rules.some((r) => /^(?:from|to|\d+%)$/.test(r.selectorText)), '百分比/from/to 不当普通选择器');

  const anim = parsed.rules.find((r) => r.selectorText === '.anim');
  assert.ok(anim.animationNames.includes('pop-in') && anim.animationNames.includes('fade'));
  assert.ok(!anim.animationNames.includes('ease-out') && !anim.animationNames.includes('both') && !anim.animationNames.includes('linear'));
});

test('选择器解析与 + / ~ / :has( 出现次数统计（排除括号内与属性内符号）', () => {
  const css = [
    '.a + .b { color: red; }',
    '.c ~ .d, .e { color: blue; }',
    '[data-plus="+"] .x { --gold: #fc0; color: var(--gold); }',
    ':root { --gold: #fc0; }',
    '.host:has(.child + .x) { padding: 0; }',
    '.y:hover:not(.off)::after { content: "a|b"; }',
    '.z:before { content: ""; }',
  ].join('\n');
  const p = parseSelectorComplex('.a + .b > .c ~ .d');
  assert.deepEqual(p.combinators, ['+', '>', '~']);

  const parsed = parseCssRules(css, 'test.css');
  const summaryRes = computeGameCssDependenciesFromRulesForTest(parsed.rules);
  assert.equal(summaryRes.siblingPlus, 1, '顶层 + 相邻兄弟组合器仅 1 次（:has 内不计入顶层）');
  assert.equal(summaryRes.siblingTilde, 1);
  assert.equal(summaryRes.hasOccurrences, 1);
  assert.equal(summaryRes.hasRuleCount, 1);

  const pseudoRule = parsed.rules.find((r) => r.selectors[0] === '.y:hover:not(.off)::after');
  assert.deepEqual(pseudoRule.pseudoElements, ['::after']);
  assert.ok(pseudoRule.parsedSelectors[0].pseudoClasses.some((x) => x.name === 'hover'));
  assert.ok(pseudoRule.parsedSelectors[0].pseudoClasses.some((x) => x.name === 'not' && x.arg === '.off'));

  const legacy = parsed.rules.find((r) => r.selectorText === '.z:before');
  assert.deepEqual(legacy.pseudoElements, ['::before'], '单冒号 :before 归一为 ::before');

  const goldRule = parsed.rules.find((r) => r.selectorText.startsWith(':root'));
  assert.deepEqual(goldRule.cssVarsDefined, ['--gold']);
});

function computeGameCssDependenciesFromRulesForTest(rules) {
  let siblingPlus = 0;
  let siblingTilde = 0;
  let hasOccurrences = 0;
  let hasRuleCount = 0;
  for (const r of rules) {
    siblingPlus += r.adjacentPlusCount;
    siblingTilde += r.generalTildeCount;
    hasOccurrences += r.hasCount;
    if (r.hasCount > 0) hasRuleCount += 1;
  }
  return { siblingPlus, siblingTilde, hasOccurrences, hasRuleCount };
}

test('保守骨架匹配：tag/静态 class/宿主上下文、外部祖先类、根状态类、伪元素、var 名', () => {
  const sk = analyzeSkeleton('<div class="card"><span class="name">__M0_EXPR_0__</span></div>');
  const css = [
    '.card .name { color: var(--ink); }',
    '.outer-wrap .card { border: 1px solid red; }',
    'body.dark .card::before { content: ""; }',
    'html.in-game .name { opacity: 1; }',
    '.card:nth-child(2) { background: var(--bg); }',
    '.unrelated-xyz { display: none; }',
    '*::after { box-sizing: border-box; }',
  ].join('\n');
  const rules = parseCssRules(css, 'test.css').rules;
  const deps = computeCssDepsForSkeleton(sk, rules);

  assert.ok(!deps.externalAncestorClasses.includes('card'), 'card 在骨架内，不是外部祖先类');
  assert.ok(deps.externalAncestorClasses.includes('outer-wrap'), 'outer-wrap 在骨架外祖先链');
  assert.ok(deps.rootStateClasses.includes('body.dark') && deps.rootStateClasses.includes('html.in-game'));
  assert.ok(deps.pseudoElements.includes('::before'));
  assert.ok(deps.cssVarsUsed.includes('--ink') && deps.cssVarsUsed.includes('--bg'));
  assert.ok(deps.nthChildSelectors.some((s) => s.includes('nth-child(2)')));
  assert.equal(deps.matchedRules.some((m) => m.selector === '.unrelated-xyz'), false, '无关类规则不匹配');
  assert.equal(deps.nonBaseline.pseudoElements.includes('::after'), false, '非基线口径排除 *::after 全局重置');

  const hostSk = analyzeSkeleton({
    rawSkeletonText: '<span class="k">__M0_EXPR_0__</span>',
    exprs: [{ index: 0, expr: 'v', context: 'text' }],
  });
  hostSk.hostContexts = [{ tag: 'div', staticClasses: ['slot'], possibleClasses: ['slot'] }];
  const hostRules = parseCssRules('.slot .k { color: red; }', 'h.css').rules;
  const hostDeps = computeCssDepsForSkeleton(hostSk, hostRules);
  assert.equal(hostDeps.matchedRuleCount, 1);
  assert.ok(!hostDeps.externalAncestorClasses.includes('slot'), '宿主 div.slot 满足 .slot 祖先，不再误报外部类');
});

test('对抗：同 componentShapeKey 不同宿主上下文不串扰 CSS 结果，CSS ../ 路径不逃逸', () => {
  const src = [
    'el.innerHTML = `<span class="k">${a}</span>`;',
    'el2.innerHTML = `<span class="k">${b}</span>`;',
  ].join('\n');
  const scan = scanProject([{ file: 'src/m.ts', source: src }]);
  const skA = analyzeSkeleton(scan.fragments[0]);
  skA.hostContexts = [{ tag: 'div', staticClasses: ['slot-a'], possibleClasses: ['slot-a'] }];
  const skB = analyzeSkeleton(scan.fragments[1]);
  skB.hostContexts = [{ tag: 'div', staticClasses: ['slot-b'], possibleClasses: ['slot-b'] }];
  assert.equal(skA.componentShapeKey, skB.componentShapeKey, '两片段同形态');
  const skMap = new Map([
    [scan.fragments[0].templateSourceId, skA],
    [scan.fragments[1].templateSourceId, skB],
  ]);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm0a-csscache-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'secret.css'), '.secret{color:red}', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 't.css'), '.slot-a .k{color:red}.slot-b .k{color:blue}', 'utf8');
    const res = computeGameCssDependencies({
      gameDir: tmpDir,
      manifest: { cssFiles: ['t.css', '../secret.css'], inlineStyles: [] },
      fragments: scan.fragments,
      skeletonForFragment: (f) => skMap.get(f.templateSourceId),
    });
    assert.equal(res.summary.totalRules, 2, '逃逸的 ../secret.css 不计入');
    const dA = res.byTemplateSourceId[scan.fragments[0].templateSourceId];
    const dB = res.byTemplateSourceId[scan.fragments[1].templateSourceId];
    assert.notEqual(dA, dB, '不同宿主得到不同依赖对象');
    assert.deepEqual(dA.externalAncestorClasses, ['slot-b']);
    assert.deepEqual(dB.externalAncestorClasses, ['slot-a']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('对抗：同 componentShapeKey 不同 staticId 的 records 不串扰，uniqueComponentShapeCount 按形态计数', () => {
  const src = [
    'el.innerHTML = `<span class="k" id="alpha">${a}</span>`;',
    'el2.innerHTML = `<span class="k" id="beta">${b}</span>`;',
  ].join('\n');
  const scan = scanProject([{ file: 'src/m.ts', source: src }]);
  const skA = analyzeSkeleton(scan.fragments[0]);
  const skB = analyzeSkeleton(scan.fragments[1]);
  assert.equal(skA.componentShapeKey, skB.componentShapeKey, '两片段同形态');
  assert.equal(skA.elementRecords[0].staticId, 'alpha');
  assert.equal(skB.elementRecords[0].staticId, 'beta');
  const skMap = new Map([
    [scan.fragments[0].templateSourceId, skA],
    [scan.fragments[1].templateSourceId, skB],
  ]);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm0a-cssid-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 't.css'), '#alpha.k{color:red}.k{color:blue}', 'utf8');
    const res = computeGameCssDependencies({
      gameDir: tmpDir,
      manifest: { cssFiles: ['t.css'], inlineStyles: [] },
      fragments: scan.fragments,
      skeletonForFragment: (f) => skMap.get(f.templateSourceId),
    });
    const dA = res.byTemplateSourceId[scan.fragments[0].templateSourceId];
    const dB = res.byTemplateSourceId[scan.fragments[1].templateSourceId];
    assert.equal(dA.matchedRuleCount, 2, 'A 匹配 #alpha.k 与 .k');
    assert.equal(dB.matchedRuleCount, 1, 'B 不匹配 #alpha.k，只匹配 .k');
    assert.notEqual(dA, dB, 'records 不同得到不同依赖对象');
    assert.equal(res.summary.uniqueComponentShapeCount, 1, '同形态只计 1');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('computeGameCssDependencies 端到端汇总平均外部依赖与回退计数', () => {
  const src = 'box.innerHTML = `<div class="card"><span>${name}</span></div>`;';
  const scan = scanProject([{ file: 'src/main.ts', source: src }]);
  const skCache = new Map(scan.fragments.map((f) => [f.templateSourceId, analyzeSkeleton(f)]));
  const gameDir = process.cwd();
  const manifest = { cssFiles: [], inlineStyles: [{ file: 'game.html', index: 0, line: 10, css: '.card + .tag { color: red; } .x:has(.y) { color: blue; } .card span { color: var(--c); }' }] };
  const res = computeGameCssDependencies({ gameDir, manifest, fragments: scan.fragments, skeletonForFragment: (f) => skCache.get(f.templateSourceId) });
  assert.equal(res.summary.inlineStyleBlockCount, 1);
  assert.equal(res.summary.totalRules, 3);
  assert.equal(res.summary.siblingSelectors.adjacentPlusCount, 1);
  assert.equal(res.summary.hasSelector.occurrences, 1);
  assert.equal(typeof res.summary.avgExternalDepsPerTemplate, 'number');
  assert.equal(res.summary.withPseudoElementRatio >= 0 && res.summary.withPseudoElementRatio <= 1, true);
  const firstDeps = res.byTemplateSourceId[scan.fragments[0].templateSourceId];
  assert.ok(firstDeps.externalDepCount >= 0);
});

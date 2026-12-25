import test from 'node:test';
import assert from 'node:assert/strict';

import { scanProject, extractHtmlFragments, placeholderFor } from '../../tools/m0/template-scanner.mjs';

test('嵌套模板字面量与三元分支内嵌模板：外层 expr 保留原文，子模板记录 parentTemplateSourceId', () => {
  const src = [
    'const cond = true, x = 1, y = 2;',
    'el.innerHTML = `<section class="wrap">${cond ? `<b>${x}</b>` : `<i>${y}</i>`}<span>ok</span></section>`;',
  ].join('\n');
  const frags = extractHtmlFragments(src, { file: 'src/main.ts' });
  const outer = frags.find((f) => f.rawSkeletonText.includes('<section'));
  assert.ok(outer, '找到外层 section 模板');
  assert.equal(outer.file, 'src/main.ts');
  assert.equal(outer.templateSourceId, `${outer.file}:${outer.startLine}:${outer.startColumn}`);
  assert.equal(outer.exprs.length, 1);
  assert.equal(outer.exprs[0].context, 'fragment');
  assert.ok(outer.exprs[0].expr.includes('cond ? `<b>${x}</b>`'), 'expr 保留原文三元与嵌套反引号');
  assert.equal(outer.rawSkeletonText.includes('__M0_EXPR_0__'), true);
  assert.equal(outer.rawSkeletonText.includes('<b>'), false, '顶层插值整体替换为占位符');

  const nestedB = frags.find((f) => f.rawSkeletonText === `<b>${placeholderFor(0)}</b>`);
  const nestedI = frags.find((f) => f.rawSkeletonText === `<i>${placeholderFor(0)}</i>`);
  assert.ok(nestedB && nestedI, '两个嵌套模板各自成片');
  assert.equal(nestedB.parentTemplateSourceId, outer.templateSourceId);
  assert.equal(nestedI.parentTemplateSourceId, outer.templateSourceId);
  assert.deepEqual(nestedB.exprs, [{ index: 0, expr: 'x', context: 'text' }]);
});

test('转义反引号 \\` 与 \\${ 转义不会被当成模板结束或插值', () => {
  const src = 'el.innerHTML = `<div class="s">a\\`b \\${notExpr} ${realExpr}</div>`;';
  const frags = extractHtmlFragments(src, { file: 'esc.ts' });
  assert.equal(frags.length, 1);
  const f = frags[0];
  assert.equal(f.exprs.length, 1, '转义的 ${ 不计入插值');
  assert.equal(f.exprs[0].expr, 'realExpr');
  assert.ok(f.rawSkeletonText.includes('a`b ${notExpr}'), '转义字符被正确解码为普通文本');
  assert.ok(f.rawSkeletonText.startsWith('<div'));
});

test('表达式内对象大括号 ${ {a:1} }、字符串内 } 与注释中的 } 均不提前截断', () => {
  const src = [
    'const s = `${ { a: 1, b: "}" }.a /* } 注释 */ }`;',
    'el.innerHTML = `<div class="box" data-v="${ { x: 2, y: "}" }.x // } 行注释\n}"><span>${s.length}</span></div>`;',
  ].join('\n');
  const frags = extractHtmlFragments(src, { file: 'obj.ts' });
  const box = frags.find((f) => f.rawSkeletonText.includes('class="box"'));
  assert.ok(box);
  assert.equal(box.exprs.length, 2);
  assert.ok(box.exprs[0].expr.includes('{ x: 2'));
  assert.equal(box.exprs[1].expr, 's.length');
  const attrFrag = extractHtmlFragments('el.innerHTML = `<div style="--x:${ {a:1}.a }">${ "}" }</div>`;');
  assert.equal(attrFrag.length, 1);
  assert.equal(attrFrag[0].exprs.length, 2);
  assert.equal(attrFrag[0].exprs[0].context, 'attr-style');
  assert.equal(attrFrag[0].exprs[1].context, 'text');
  assert.equal(attrFrag[0].rawSkeletonText, `<div style="--x:${placeholderFor(0)}">${placeholderFor(1)}</div>`);
});

test('插值 context 覆盖 class/style/src/href/其他属性/属性名/文本/fragment', () => {
  const src = [
    'const htmlFrag = \'<span>ok</span>\';',
    'const label = "hi";',
    'el.innerHTML = `<div class="c ${cls}" style="width:${w}px" src="${s1}" href="${s2}" data-k="${k}" title="${t}" ${attrs}>${label}${htmlFrag}${cond ? `<b>x</b>` : ""}</div>`;',
  ].join('\n');
  const frags = extractHtmlFragments(src, { file: 'ctx.ts' });
  const rootDiv = frags.find((f) => f.rawSkeletonText.startsWith('<div'));
  assert.ok(rootDiv);
  assert.deepEqual(rootDiv.exprs.map((e) => e.context), [
    'attr-class',
    'attr-style',
    'attr-src',
    'attr-src',
    'attr-other',
    'attr-other',
    'attr-other',
    'text',
    'fragment',
    'fragment',
  ]);
  assert.deepEqual(rootDiv.exprs.map((e) => e.index), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  for (const e of rootDiv.exprs) assert.deepEqual(Object.keys(e).sort(), ['context', 'expr', 'index']);
});

test('单引号/双引号字符串与 + 拼接、中间变量 html += 和 .map().join(\'\') 提取与 innerHTML 归属', () => {
  const src = [
    'function render(items, name, unknown) {',
    '  let html = \'<div class="wrap">\';',
    '  html += \'<span class="n">\' + name + \'</span>\';',
    '  html += items.map(x => `<i class="ic">${x}</i>`).join(\'\');',
    '  el.innerHTML = html;',
    '  box.innerHTML = \'\';',
    '  other.innerHTML = unknown;',
    '}',
  ].join('\n');
  const res = scanProject([{ file: 'app.ts', source: src }]);
  const t = res.totals;
  assert.equal(t.innerHtmlAssignmentCount, 3);
  assert.equal(t.innerHtmlEmptyClearCount, 1);
  assert.equal(t.innerHtmlNonEmptyCount, 2);
  assert.equal(t.innerHtmlExtractedCount, 1);
  assert.equal(t.innerHtmlNonLiteralCount, 1);
  assert.equal(t.innerHtmlAssignmentCount, t.innerHtmlEmptyClearCount + t.innerHtmlExtractedCount + t.innerHtmlNonLiteralCount);

  const nl = res.innerHtmlSites.find((s) => s.status === 'non-literal');
  assert.equal(nl.targetExpr, 'other.innerHTML');
  assert.equal(nl.line, 7);

  const concatFrag = res.fragments.find((f) => f.fragmentKind === 'concat' && f.rawSkeletonText.startsWith('<span class="n">'));
  assert.ok(concatFrag, '找到 html += 的字符串拼接片段');
  assert.ok(concatFrag.assignedVariables.includes('html'));
  assert.equal(concatFrag.isAccumulatorAssignment, true);

  const mapChild = res.fragments.find((f) => f.rawSkeletonText.includes('<i class="ic">'));
  assert.ok(mapChild);
  assert.equal(mapChild.isChildTemplate, true);
  assert.equal(mapChild.loopKind, 'map');
  assert.equal(mapChild.loopBoundEstimate, null, 'items 是形参，长度不可静态确定');
  assert.equal(mapChild.loopBoundRange.lower, 1);
});

test('GLSL / 非 HTML 比较字符串不会被误判为 HTML 模板', () => {
  const src = [
    'const shader = "#include <common>\\nuniform vec3 rimColor;";',
    'const flag = a < b && c > d;',
    'el.textContent = `${x} / ${y}`;',
  ].join('\n');
  assert.equal(extractHtmlFragments(src).length, 0);
});

test('loop childTemplate 识别：跨文件 const 数组 length 与证据行号、字面量数组、动态源 null', () => {
  const dataSrc = [
    '// data module',
    '',
    'export const CARDS: Array<{ id: string }> = [',
    '  { id: "knight" },',
    '  { id: "mage" },',
    '  { id: "archer" },',
    '] as const;',
    'export const MUTATED = [];',
    'MUTATED.push(1);',
  ].join('\n');
  const viewSrc = [
    'import { CARDS, MUTATED } from "./data";',
    'let s = "";',
    's += CARDS.map(card => `<div class="card"><b>${card.id}</b></div>`).join("");',
    'for (const card of CARDS) { s += `<p>${card.id}</p>`; }',
    'for (let i = 0; i < 8; i += 1) { s += `<i>${i}</i>`; }',
    'for (const x of runtimeList) { s += `<u>${x}</u>`; }',
    's += MUTATED.map(m => `<em>${m}</em>`).join("");',
  ].join('\n');

  const res = scanProject([
    { file: 'src/data.ts', source: dataSrc },
    { file: 'src/view.ts', source: viewSrc },
  ]);
  const frags = res.fragments;
  const byTag = (tag) => frags.find((f) => f.rawSkeletonText.startsWith(tag));

  const cardMap = byTag('<div class="card">');
  assert.ok(cardMap);
  assert.equal(cardMap.isChildTemplate, true);
  assert.equal(cardMap.loopKind, 'map');
  assert.equal(cardMap.loopBoundEstimate, 3);
  assert.equal(cardMap.loopBoundEvidence[0].file, 'src/data.ts');
  assert.equal(cardMap.loopBoundEvidence[0].line, 3);

  const cardFor = byTag('<p>');
  assert.equal(cardFor.isChildTemplate, true);
  assert.equal(cardFor.loopKind, 'for-of');
  assert.equal(cardFor.loopBoundEstimate, 3);

  const numFor = byTag('<i>');
  assert.equal(numFor.isChildTemplate, true);
  assert.equal(numFor.loopKind, 'for');
  assert.equal(numFor.loopBoundEstimate, 8);
  assert.equal(numFor.loopBoundEvidence[0].line, 5);

  const dynFor = byTag('<u>');
  assert.equal(dynFor.isChildTemplate, true);
  assert.equal(dynFor.loopBoundEstimate, null);
  assert.equal(dynFor.loopBoundRange.lower, 1);

  const mutFrag = byTag('<em>');
  assert.equal(mutFrag.isChildTemplate, true);
  assert.equal(mutFrag.loopBoundEstimate, null, '被 push 修改的数组不取初始空数组 length=0');
  assert.ok(mutFrag.loopBoundEvidence[0].detail.includes('动态修改'));

  assert.equal(res.totals.childTemplateCount, 5);
});

test('本地函数返回模板与 BH.el 辅助函数间接 innerHTML 都能被链接', () => {
  const coreSrc = [
    'var BH = window.BH || {};',
    'BH.el = function (tag, cls, html) {',
    '  var e = document.createElement(tag);',
    '  e.className = cls;',
    '  e.innerHTML = html;',
    '  return e;',
    '};',
  ].join('\n');
  const appSrc = [
    'function cardMarkup(card: { name: string }): string {',
    '  return `<div class="name">${card.name}</div>`;',
    '}',
    'd1.innerHTML = cardMarkup(c1);',
    'd2.innerHTML = cardMarkup(c2);',
    'BH.CHARS.forEach(function (c) {',
    '  BH.el("button", "char-card", `<span>${c.name}</span>`);',
    '});',
  ].join('\n');
  const res = scanProject([
    { file: 'ui/core.js', source: coreSrc },
    { file: 'ui/menu.ts', source: appSrc },
  ]);
  assert.equal(res.totals.innerHtmlAssignmentCount, 3);
  assert.equal(res.totals.innerHtmlExtractedCount, 2);
  assert.equal(res.totals.innerHtmlNonLiteralCount, 1);

  const retFrag = res.fragments.find((f) => f.rawSkeletonText.includes('<div class="name">'));
  assert.ok(retFrag);
  assert.equal(retFrag.innerHtmlSiteCount, 2, '同一返回模板被两处 innerHTML 赋值引用');
  assert.equal(retFrag.staticOccurrenceCount, 2);

  assert.equal(res.htmlHelpers.length, 1);
  assert.equal(res.htmlHelpers[0].key, 'BH.el');
  assert.equal(res.totals.helperHtmlCallSiteCount, 1);
  const helperFrag = res.fragments.find((f) => f.rawSkeletonText.includes('<span>'));
  assert.ok(helperFrag.helperCalls.length >= 1);
  assert.equal(helperFrag.isChildTemplate, true);
});

test('对抗：scanProject 重复文件条目与非字符串源码诚实拒绝', () => {
  assert.throws(
    () => scanProject([
      { file: 'a.ts', source: 'el.innerHTML = `<b>${x}</b>`;' },
      { file: 'a.ts', source: 'el.innerHTML = `<i>${y}</i>`;' },
    ]),
    /Duplicate file entry/,
  );
  assert.throws(() => scanProject([{ file: 'a.ts', source: 123 }]), TypeError);
  assert.throws(() => scanProject([{ file: '', source: '' }]), TypeError);
  assert.throws(() => scanProject([{ source: '' }]), TypeError);
});

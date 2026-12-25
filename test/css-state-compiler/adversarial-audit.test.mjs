import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseSelector,
  SelectorSyntaxError,
} from '../../tools/css-state-compiler/selector-ast.mjs';
import {
  compileSelectorList,
} from '../../tools/css-state-compiler/state-conditions.mjs';

test('ADV-1 compileSelectorList collectErrors 对 list 级语法错误诚实收集而非抛错绕过', () => {
  for (const sel of ['', '   ', ',', '.a,', '.a /* unterminated']) {
    const compiled = compileSelectorList(sel, { collectErrors: true });
    assert.equal(compiled.conditions.length, 0, `${JSON.stringify(sel)} 不应产生 condition`);
    assert.ok(compiled.unsupported.length >= 1, `${JSON.stringify(sel)} 应收集 unsupported 条目`);
    assert.equal(compiled.unsupported[0].kind, 'syntax-error');
    assert.equal(compiled.evaluate({ self: { classes: ['a'] } }), false);
  }
  assert.throws(() => compileSelectorList('', { collectErrors: true, strict: true }), SelectorSyntaxError);
  assert.throws(() => compileSelectorList(''), SelectorSyntaxError);
});

test('ADV-2 属性名大小写：实体侧大小写变体键与 selector 侧对称回退', () => {
  const byName = compileSelectorList('[data-x="v"]');
  assert.equal(byName.evaluate({ self: { attrs: { 'data-x': 'v' } } }), true);
  assert.equal(byName.evaluate({ self: { attrs: { 'DATA-X': 'v' } } }), true);
  assert.equal(byName.evaluate({ self: { attrs: { 'Data-X': 'v' } } }), true);
  assert.equal(byName.evaluate({ self: { attrs: new Map([['DATA-X', 'v']]) } }), true);
  assert.equal(byName.evaluate({ self: { attrs: new Map([['data-x', 'v']]) } }), true);
  assert.equal(byName.evaluate({ self: { attrs: { 'data-x': 'other' } } }), false);

  const byId = compileSelectorList('#main');
  assert.equal(byId.evaluate({ self: { attrs: { ID: 'main' } } }), true);
  assert.equal(byId.evaluate({ self: { attrs: { id: 'main' } } }), true);
  assert.equal(byId.evaluate({ self: { attrs: new Map([['ID', 'main']]) } }), true);
});

test('ADV-3 非法 CSS 标识符起始被诚实拒绝，合法转义与 --custom 仍可解析', () => {
  const bad = ['.123', '#123', '[123="v"]', '.-5x', '.-', '#-5', 'div.-5x'];
  for (const sel of bad) {
    assert.throws(
      () => parseSelector(sel),
      (err) => err instanceof SelectorSyntaxError && err.syntax === true,
      `${sel} 应抛 SelectorSyntaxError`,
    );
  }
  assert.deepEqual(parseSelector('.\\31 23').selectors[0][0].classes, ['123']);
  assert.deepEqual(parseSelector('.--x').selectors[0][0].classes, ['--x']);
  assert.deepEqual(parseSelector('.-foo').selectors[0][0].classes, ['-foo']);
});

test('ADV-4 :enabled 与 :disabled 在缺 pseudoStates 时互补，不同时为假', () => {
  const en = compileSelectorList(':enabled');
  const dis = compileSelectorList(':disabled');
  assert.equal(en.evaluate({ self: {} }), true);
  assert.equal(dis.evaluate({ self: {} }), false);
  assert.equal(en.evaluate({}), true);
  assert.equal(en.evaluate({ self: { pseudoStates: {} } }), true);
  assert.equal(en.evaluate({ self: { pseudoStates: { disabled: true } } }), false);
  assert.equal(dis.evaluate({ self: { pseudoStates: { disabled: true } } }), true);
  assert.equal((en.evaluate({ self: {} }) ? 1 : 0) + (dis.evaluate({ self: {} }) ? 1 : 0), 1);
});

test('ADV-5 编译结果公开字段防别名篡改：外部修改不回污染求值与 toJSON', () => {
  const c1 = compileSelectorList('[data-x="v"]');
  try { c1.conditions[0].attrChecks[0].value = 'other'; } catch { /* frozen copy rejects writes in strict mode */ }
  assert.equal(c1.evaluate({ self: { attrs: { 'data-x': 'v' } } }), true);

  const c2 = compileSelectorList('.card');
  const cond2 = c2.conditions[0];
  try { cond2.requiredClasses.push('bogus'); } catch { /* defensive copy */ }
  try { cond2.selfMask.requiredClasses.push('bogus'); } catch { /* frozen */ }
  assert.equal(c2.evaluate({ self: { classes: ['card'] } }), true);

  const c3 = compileSelectorList('.card::before');
  c3.pseudoElements.push('bogus');
  assert.deepEqual(c3.toJSON().pseudoElements, ['before']);

  const c4 = compileSelectorList('.card:hover');
  try { c4.conditions[0].pseudoRequirements.hover = false; } catch { /* frozen copy */ }
  assert.equal(c4.evaluate({ self: { classes: ['card'], pseudoStates: { hover: true } } }), true);
});

test('ADV-5R1 compounds[] 直通路径不得篡改求值：attrChecks 与 requiredClasses 冻结', () => {
  const c1 = compileSelectorList('[data-x="v"]');
  try { c1.conditions[0].compounds[0].attrChecks[0].value = 'other'; } catch { /* frozen check object */ }
  try { c1.conditions[0].compounds[0].attrChecks.push({ name: 'data-x', op: '=', value: 'other' }); } catch { /* frozen array */ }
  try { c1.conditions[0].compounds[0].requiredClasses.push('bogus'); } catch { /* frozen array */ }
  try { c1.conditions[0].compounds[0].forbiddenClasses.push('bogus'); } catch { /* frozen array */ }
  assert.equal(c1.evaluate({ self: { attrs: { 'data-x': 'v' } } }), true);
  assert.equal(c1.evaluate({ self: { attrs: { 'data-x': 'other' } } }), false);
  // 冻结不得破环 terms 直通求值（同一 check 引用）
  assert.equal(c1.evaluateDetailed({ self: { attrs: { 'data-x': 'v' } } }).matched, true);

  const c2 = compileSelectorList('.card');
  try { c2.conditions[0].compounds[0].requiredClasses.push('bogus'); } catch { /* frozen array */ }
  assert.equal(c2.evaluate({ self: { classes: ['card'] } }), true);
});

test('ADV-5R2 conditions 公开数组防别名：push 畸形条目后 evaluate 不崩溃', () => {
  const c = compileSelectorList('.card');
  c.conditions.push({ selector: 'bogus' });
  assert.equal(c.conditions.length, 1);
  assert.equal(c.evaluate({ self: { classes: ['card'] } }), true);
  assert.equal(c.evaluate({ self: { classes: ['other'] } }), false);
  assert.equal(c.evaluateDetailed({ self: { classes: ['card'] } }).matched, true);
  assert.equal(c.toJSON().conditions.length, 1);
});

test('ADV-5R3 compounds 直通残余：tag/id/terms/compounds/combinators 写入不得翻转或崩溃求值', () => {
  // tag/id：fastRejectCompound 直读公开 compound.tag/id，且 toJSON 同步公开面
  const cTag = compileSelectorList('div.card');
  try { cTag.conditions[0].compounds[0].tag = 'span'; } catch { /* frozen */ }
  assert.equal(cTag.evaluate({ self: { tag: 'div', classes: ['card'] } }), true);
  assert.equal(JSON.stringify(cTag.toJSON()).includes('"span"'), false);

  const cId = compileSelectorList('#main.card');
  try { cId.conditions[0].compounds[0].id = 'other'; } catch { /* frozen */ }
  assert.equal(cId.evaluate({ self: { id: 'main', classes: ['card'] } }), true);

  // terms：matchCompoundTerms 直读 compiled.terms，push 与改值均不得翻转
  const cTermsPush = compileSelectorList('.card');
  try { cTermsPush.conditions[0].compounds[0].terms.push({ type: 3, value: 'bogus' }); } catch { /* frozen */ }
  assert.equal(cTermsPush.evaluate({ self: { classes: ['card'] } }), true);

  const cTermsVal = compileSelectorList('.card');
  try { cTermsVal.conditions[0].compounds[0].terms[0].value = 'bogus'; } catch { /* frozen */ }
  assert.equal(cTermsVal.evaluate({ self: { classes: ['card'] } }), true);

  // compounds：替换元素或清空数组不得让 evaluate 抛 TypeError
  const cCompEl = compileSelectorList('.card');
  try { cCompEl.conditions[0].compounds[0] = {}; } catch { /* frozen */ }
  assert.equal(cCompEl.evaluate({ self: { classes: ['card'] } }), true);

  const cCompArr = compileSelectorList('.card');
  try { cCompArr.conditions[0].compounds = []; } catch { /* frozen */ }
  assert.equal(cCompArr.evaluate({ self: { classes: ['card'] } }), true);

  // combinators：matchChainAt 直读 branch.combinators[compIdx-1]，深层祖先命中不得翻转
  const cComb = compileSelectorList('.deck .card');
  const combEnt = { self: { classes: ['card'] }, ancestors: [{ classes: ['x'] }, { classes: ['deck'] }] };
  try { cComb.conditions[0].combinators[0] = '>'; } catch { /* frozen */ }
  assert.equal(cComb.evaluate(combEnt), true);
});

test('ADV-5R4 ancestorRequirements/siblingRequirements 元素冻结：attrChecks 改写不得让 toJSON 崩溃或翻转求值', () => {
  const cAnc = compileSelectorList('.deck .card');
  const ancEnt = { self: { classes: ['card'] }, ancestors: [{ classes: ['deck'] }] };
  const beforeAnc = JSON.stringify(cAnc.toJSON());
  try { cAnc.conditions[0].ancestorRequirements[0].attrChecks = 'x'; } catch { /* frozen element */ }
  try { cAnc.conditions[0].ancestorRequirements[0].requiredClasses.push('bogus'); } catch { /* frozen */ }
  try { cAnc.conditions[0].ancestorRequirements[0].pseudoRequirements.hover = true; } catch { /* frozen */ }
  try { cAnc.conditions[0].ancestorRequirements[0].tag = 'span'; } catch { /* frozen */ }
  assert.equal(JSON.stringify(cAnc.toJSON()), beforeAnc);
  assert.equal(cAnc.evaluate(ancEnt), true);

  const cAttr = compileSelectorList('[data-x="v"] .card');
  const attrEnt = { self: { classes: ['card'] }, ancestors: [{ attrs: { 'data-x': 'v' } }] };
  try { cAttr.conditions[0].ancestorRequirements[0].attrChecks[0].value = 'other'; } catch { /* frozen check */ }
  try { cAttr.conditions[0].ancestorRequirements[0].attrChecks.push({ name: 'data-x', op: '=', value: 'other' }); } catch { /* frozen */ }
  assert.equal(JSON.stringify(cAttr.toJSON()).includes('"other"'), false);
  assert.equal(cAttr.evaluate(attrEnt), true);

  const cSib = compileSelectorList('.a + .b');
  const sibEnt = { self: { classes: ['b'] }, prevSiblings: [{ classes: ['a'] }] };
  const beforeSib = JSON.stringify(cSib.toJSON());
  try { cSib.conditions[0].siblingRequirements[0].requiredClasses = null; } catch { /* frozen */ }
  try { cSib.conditions[0].siblingRequirements[0].attrChecks = 'x'; } catch { /* frozen */ }
  assert.equal(JSON.stringify(cSib.toJSON()), beforeSib);
  assert.equal(cSib.evaluate(sibEnt), true);
});

test('ADV-5R5 compiled.unsupported/pseudoElementTargets 防别名：外部 push 不得翻转 evaluateDetailed', () => {
  const c = compileSelectorList('.card::before');
  const miss = { self: { classes: ['other'] } };
  const before = c.evaluateDetailed(miss);
  try { c.unsupported.push({ selector: 'bogus', reason: 'bogus', feature: 'bogus-feature' }); } catch { /* defensive copy */ }
  try { c.pseudoElementTargets.push({ selector: 'bogus', targetPseudo: 'bogus' }); } catch { /* defensive copy */ }
  assert.equal(c.unsupported.length, 0);
  assert.equal(c.pseudoElementTargets.length, 1);
  assert.deepEqual(c.evaluateDetailed(miss), before);
  assert.equal(c.toJSON().unsupported.length, 0);
});

test('ADV-5R6 unsupported[]/pseudoElementTargets[] 元素冻结：字段改写不得翻转 evaluateDetailed 或污染 toJSON', () => {
  const miss = { self: { classes: ['other'] } };

  const c = compileSelectorList('.card:made-up-pseudo');
  const beforeDetailed = c.evaluateDetailed(miss);
  const beforeJSON = JSON.stringify(c.toJSON());
  assert.equal(Object.isFrozen(c.unsupported[0]), true);
  try { c.unsupported[0].feature = 'bogus-feature'; } catch { /* frozen element */ }
  try { c.unsupported[0].kind = 'bogus'; } catch { /* frozen element */ }
  assert.equal(c.unsupported[0].feature, 'pseudo-class');
  assert.deepEqual(c.evaluateDetailed(miss), beforeDetailed);
  assert.equal(JSON.stringify(c.toJSON()), beforeJSON);

  const cFail = compileSelectorList('', { collectErrors: true });
  const beforeFailJSON = JSON.stringify(cFail.toJSON());
  assert.equal(Object.isFrozen(cFail.unsupported[0]), true);
  try { cFail.unsupported[0].feature = 'bogus-feature'; } catch { /* frozen element */ }
  assert.equal(cFail.unsupported[0].feature, 'syntax');
  assert.equal(JSON.stringify(cFail.toJSON()), beforeFailJSON);
  assert.deepEqual(cFail.evaluateDetailed(miss).reasons, ['unsupported:syntax']);

  const cTarget = compileSelectorList('.card::before');
  assert.equal(Object.isFrozen(cTarget.pseudoElementTargets[0]), true);
  try { cTarget.pseudoElementTargets[0].targetPseudo = '::bogus'; } catch { /* frozen element */ }
  try { cTarget.pseudoElementTargets[0].selector = 'bogus'; } catch { /* frozen element */ }
  assert.equal(cTarget.pseudoElementTargets[0].targetPseudo, 'before');
  assert.equal(cTarget.pseudoElementTargets[0].selector, '.card::before');
});

test('ADV-6 options === null 不应崩溃：公开 API 容忍 null options', () => {
  assert.doesNotThrow(() => parseSelector('.a', null));
  assert.doesNotThrow(() => compileSelectorList('.a', null));
  assert.equal(compileSelectorList('.a', null).evaluate({ self: { classes: ['a'] } }), true);
});

import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { readStyleU32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { parseShadowList } from '../../src/air-style/values.mjs';
import { AUX_NONE, STYLE_U32, WHITE_SPACE } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { doc, el, textNode } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

test('M819: getBoxExtras exposes boxShadow/textShadow layers parsed by parseShadowList', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.bs', declarations: { boxShadow: '2px 3px 4px rgba(0,0,0,.5), inset -1px -2px 0 5px red' } },
    { selector: '.ts', declarations: { color: 'rgb(10,20,30)', textShadow: '0 1px currentColor, 1px 2px 3px blue' } },
    { selector: '.both', declarations: { boxShadow: '1px 1px black', textShadow: '2px 2px 4px rgba(255,0,0,.25)' } },
    { selector: '.none', declarations: { boxShadow: 'none', textShadow: 'none' } },
    { selector: '.bad', declarations: { boxShadow: 'totally bogus', textShadow: '1px' } },
  ]);
  const bs = el('div', { className: 'bs' });
  const ts = el('div', { className: 'ts' });
  const both = el('div', { className: 'both' });
  const none = el('div', { className: 'none' });
  const bad = el('div', { className: 'bad' });
  const { styles, sideTables } = r.resolveTree(doc([bs, ts, both, none, bad]), { viewport: VP });

  assert.deepEqual(r.getBoxExtras(bs).boxShadow, parseShadowList('2px 3px 4px rgba(0,0,0,.5), inset -1px -2px 0 5px red', { currentColor: { r: 0, g: 0, b: 0, a: 1 } }));
  assert.equal(r.getBoxExtras(bs).boxShadow[0].inset, false);
  assert.equal(r.getBoxExtras(bs).boxShadow[1].inset, true);
  assert.equal(r.getBoxExtras(bs).boxShadow[1].spread, 5);
  assert.equal(Object.prototype.hasOwnProperty.call(r.getBoxExtras(bs), 'textShadow'), false);

  assert.deepEqual(r.getBoxExtras(ts).textShadow, parseShadowList('0 1px currentColor, 1px 2px 3px blue', { currentColor: { r: 10 / 255, g: 20 / 255, b: 30 / 255, a: 1 } }));
  assert.equal(Object.prototype.hasOwnProperty.call(r.getBoxExtras(ts), 'boxShadow'), false);

  assert.equal(r.getBoxExtras(both).boxShadow.length, 1);
  assert.equal(r.getBoxExtras(both).textShadow.length, 1);

  // `none` keeps the record (declaration counts as relevant) but emits no layer fields.
  assert.ok(r.getBoxExtras(none));
  assert.equal(Object.prototype.hasOwnProperty.call(r.getBoxExtras(none), 'boxShadow'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(r.getBoxExtras(none), 'textShadow'), false);
  assert.equal(readStyleU32(styles.get(none), STYLE_U32.AUX_SHADOW_REF), AUX_NONE);

  // Invalid declarations are ignored by the cascade: record exists (declared)
  // yet no shadow fields and no AUX handle.
  assert.ok(r.getBoxExtras(bad));
  assert.equal(Object.prototype.hasOwnProperty.call(r.getBoxExtras(bad), 'boxShadow'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(r.getBoxExtras(bad), 'textShadow'), false);
  assert.equal(readStyleU32(styles.get(bad), STYLE_U32.AUX_SHADOW_REF), AUX_NONE);

  // The StyleRecord AUX handle + side-table grouping are unchanged.
  const bsRef = readStyleU32(styles.get(bs), STYLE_U32.AUX_SHADOW_REF);
  assert.notEqual(bsRef, AUX_NONE);
  assert.deepEqual(sideTables.shadows[bsRef].boxShadow, r.getBoxExtras(bs).boxShadow);
  assert.deepEqual(sideTables.shadows[bsRef].textShadow, []);
});

test('M819: text-shadow inherits, box-shadow does not; initial/unset resets clear shadows', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.p', declarations: { boxShadow: '1px 2px black', textShadow: '3px 4px red' } },
    { selector: '.plain', declarations: {} },
    { selector: '.init', declarations: { textShadow: 'initial', boxShadow: 'initial' } },
    { selector: '.uns', declarations: { textShadow: 'unset', boxShadow: 'unset' } },
    { selector: '.inh', declarations: { boxShadow: 'inherit' } },
  ]);
  const plain = el('span', { className: 'plain' });
  const init = el('span', { className: 'init' });
  const uns = el('span', { className: 'uns' });
  const inh = el('span', { className: 'inh' });
  const p = el('div', { className: 'p', children: [plain, init, uns, inh] });
  r.resolveTree(p, { viewport: VP });

  assert.equal(r.getBoxExtras(p).boxShadow.length, 1);
  assert.equal(r.getBoxExtras(p).textShadow.length, 1);

  // Child without shadow declarations: text-shadow inherits (extras non-null
  // because the inherited text-shadow is effective), box-shadow does not.
  const plainExtras = r.getBoxExtras(plain);
  assert.ok(plainExtras);
  assert.deepEqual(plainExtras.textShadow, r.getBoxExtras(p).textShadow);
  assert.equal(Object.prototype.hasOwnProperty.call(plainExtras, 'boxShadow'), false);

  // initial resets both sides.
  const initExtras = r.getBoxExtras(init);
  assert.equal(Object.prototype.hasOwnProperty.call(initExtras, 'boxShadow'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(initExtras, 'textShadow'), false);

  // unset on inherited text-shadow inherits; on non-inherited box-shadow resets.
  const unsExtras = r.getBoxExtras(uns);
  assert.deepEqual(unsExtras.textShadow, r.getBoxExtras(p).textShadow);
  assert.equal(Object.prototype.hasOwnProperty.call(unsExtras, 'boxShadow'), false);

  // Explicit `box-shadow: inherit` copies the parent value.
  assert.deepEqual(r.getBoxExtras(inh).boxShadow, r.getBoxExtras(p).boxShadow);
});

test('M819: getStyleShadows returns layers + AUX handle without a box-extras record', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.bs', declarations: { boxShadow: '2px 2px 6px black', textShadow: '0 1px gray' } },
    { selector: '.q::before', declarations: { content: '""', boxShadow: 'inset 0 0 3px red' } },
  ]);
  const bs = el('div', { className: 'bs' });
  const plain = el('div');
  const q = el('div', { className: 'q' });
  const { styles } = r.resolveTree(doc([bs, plain, q]), { viewport: VP });

  const bsShadows = r.getStyleShadows(bs);
  assert.deepEqual(bsShadows.boxShadow, r.getBoxExtras(bs).boxShadow);
  assert.deepEqual(bsShadows.textShadow, r.getBoxExtras(bs).textShadow);
  assert.equal(bsShadows.shadowRef, readStyleU32(styles.get(bs), STYLE_U32.AUX_SHADOW_REF));
  assert.notEqual(bsShadows.shadowRef, AUX_NONE);

  // Resolved node without shadows: empty layers + AUX_NONE, still non-null.
  assert.deepEqual(r.getStyleShadows(plain), { boxShadow: [], textShadow: [], shadowRef: AUX_NONE });

  // Null contract mirrors _lookupSideEntry (unresolved / not element / bad pseudo).
  assert.equal(r.getStyleShadows(textNode('hi')), null);
  assert.equal(r.getStyleShadows(null), null);
  assert.equal(r.getStyleShadows(bs, '!!'), null);
  assert.equal(r.getStyleShadows(q, '::before'), null);

  // Pseudo-element shadows + on-demand resolve via the options form.
  assert.ok(r.resolvePseudo(q, '::before', { viewport: VP }));
  const pseudoShadows = r.getStyleShadows(q, '::before');
  assert.deepEqual(pseudoShadows.boxShadow, r.getBoxExtras(q, '::before').boxShadow);
  assert.equal(pseudoShadows.boxShadow[0].inset, true);
  assert.deepEqual(r.getStyleShadows(bs, { viewport: VP }), bsShadows);

  // resolveDirty tracks inline shadow changes.
  bs.style = { boxShadow: '5px 5px blue' };
  r.resolveDirty([{ node: bs, mask: DIRTY.STYLE }], { viewport: VP });
  const after = r.getStyleShadows(bs);
  assert.equal(after.boxShadow[0].offsetX, 5);
  assert.equal(r.getBoxExtras(bs).boxShadow[0].offsetX, 5);
  // The inline style replaced the rule set wholesale, but the rule's
  // text-shadow layer stays effective (rules still match), so it must still
  // surface on both accessors.
  assert.equal(Object.prototype.hasOwnProperty.call(r.getBoxExtras(bs), 'textShadow'), true);
  assert.deepEqual(after.textShadow, r.getBoxExtras(bs).textShadow);
});

test('M819: whiteSpace/wordBreak/overflowWrap computed fields cascade, inherit and validate', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.a', declarations: { whiteSpace: 'pre-wrap', wordBreak: 'break-all', overflowWrap: 'anywhere' } },
    { selector: '.b', declarations: { whiteSpace: 'break-spaces', wordBreak: 'keep-all', wordWrap: 'break-word' } },
    { selector: '.c', declarations: { overflowWrap: 'normal', wordWrap: 'break-word' } },
    { selector: '.d', declarations: { whiteSpace: 'nowrap', wordBreak: 'break-word', overflowWrap: 'break-word' } },
    { selector: '.bad', declarations: { whiteSpace: 'potato', wordBreak: 'bogus', overflowWrap: 'nope' } },
    { selector: '.init', declarations: { whiteSpace: 'initial', wordBreak: 'initial', overflowWrap: 'initial' } },
    { selector: '.uns', declarations: { whiteSpace: 'unset', wordBreak: 'unset', overflowWrap: 'unset' } },
    { selector: '.inh', declarations: { whiteSpace: 'inherit', wordBreak: 'inherit', overflowWrap: 'inherit' } },
    { selector: '.wr', declarations: { wordWrap: 'break-word' } },
    { selector: '.wr2', declarations: { wordWrap: 'anywhere' } },
  ]);
  const bChild = el('span');
  const a = el('div', { className: 'a', children: [bChild] });
  const b = el('div', { className: 'b' });
  const c = el('div', { className: 'c' });
  const d = el('div', { className: 'd' });
  const bad = el('div', { className: 'bad' });
  const init = el('span', { className: 'init' });
  const uns = el('span', { className: 'uns' });
  const inh = el('span', { className: 'inh' });
  const p = el('div', { className: 'a', children: [init, uns, inh] });
  const wrChild = el('span');
  const wr = el('div', { className: 'wr', children: [wrChild] });
  const wr2 = el('div', { className: 'wr2' });
  const { styles } = r.resolveTree(doc([a, b, c, d, bad, p, wr, wr2]), { viewport: VP });

  const ae = r.getBoxExtras(a);
  assert.deepEqual([ae.whiteSpace, ae.wordBreak, ae.overflowWrap], ['pre-wrap', 'break-all', 'anywhere']);
  // The frozen u32 slot still carries the mapped enum.
  assert.equal(readStyleU32(styles.get(a), STYLE_U32.WHITE_SPACE), WHITE_SPACE.PRE_WRAP);

  // Inherited computed keywords reach children without their own declarations.
  const ce = r.getBoxExtras(bChild);
  assert.deepEqual([ce.whiteSpace, ce.wordBreak, ce.overflowWrap], ['pre-wrap', 'break-all', 'anywhere']);

  const be = r.getBoxExtras(b);
  assert.deepEqual([be.whiteSpace, be.wordBreak, be.overflowWrap], ['break-spaces', 'keep-all', 'break-word']);
  // break-spaces has no u32 enum value: the record bit stays at NORMAL while
  // the string field preserves the keyword for layout consumers.
  assert.equal(readStyleU32(styles.get(b), STYLE_U32.WHITE_SPACE), WHITE_SPACE.NORMAL);

  // Same rule: the later declaration wins across the alias (.c declares
  // overflowWrap normal first, then wordWrap break-word — one cascade).
  assert.equal(r.getBoxExtras(c).overflowWrap, 'break-word');
  // word-wrap alone still feeds overflowWrap (legacy alias).
  assert.equal(r.getBoxExtras(wr).overflowWrap, 'break-word');
  assert.equal(r.getBoxExtras(wr2).overflowWrap, 'anywhere');
  // The alias inherits like overflow-wrap itself.
  assert.equal(r.getBoxExtras(wrChild).overflowWrap, 'break-word');

  const de = r.getBoxExtras(d);
  assert.deepEqual([de.whiteSpace, de.wordBreak, de.overflowWrap], ['nowrap', 'break-word', 'break-word']);

  // Invalid keywords are ignored by the cascade: defaults remain.
  const badE = r.getBoxExtras(bad);
  assert.ok(badE);
  assert.deepEqual([badE.whiteSpace, badE.wordBreak, badE.overflowWrap], ['normal', 'normal', 'normal']);

  // initial resets to normal; unset/inherit inherit the parent (.a) values.
  assert.deepEqual(
    [r.getBoxExtras(init).whiteSpace, r.getBoxExtras(init).wordBreak, r.getBoxExtras(init).overflowWrap],
    ['normal', 'normal', 'normal'],
  );
  assert.deepEqual(
    [r.getBoxExtras(uns).whiteSpace, r.getBoxExtras(uns).wordBreak, r.getBoxExtras(uns).overflowWrap],
    ['pre-wrap', 'break-all', 'anywhere'],
  );
  assert.deepEqual(
    [r.getBoxExtras(inh).whiteSpace, r.getBoxExtras(inh).wordBreak, r.getBoxExtras(inh).overflowWrap],
    ['pre-wrap', 'break-all', 'anywhere'],
  );
});

test('M819: UA pre white-space and inline styles surface in the computed fields', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.i', declarations: { wordBreak: 'keep-all' } },
  ]);
  const pre = el('pre');
  const inline = el('div', { className: 'i', style: { whiteSpace: 'pre-line', overflowWrap: 'break-word' } });
  const { styles } = r.resolveTree(doc([pre, inline]), { viewport: VP });

  assert.equal(readStyleU32(styles.get(pre), STYLE_U32.WHITE_SPACE), WHITE_SPACE.PRE);
  // The UA `pre` rule makes white-space effective, so (like UA em/i font-style)
  // the element now carries a box-extras record exposing the computed keyword.
  assert.equal(r.getBoxExtras(pre).whiteSpace, 'pre');

  const ie = r.getBoxExtras(inline);
  assert.deepEqual([ie.whiteSpace, ie.wordBreak, ie.overflowWrap], ['pre-line', 'keep-all', 'break-word']);
});

test('M819 r2 (P1-2): emitted shadow layers are copies — consumer mutation cannot corrupt the interned table', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.s', declarations: { boxShadow: '2px 3px 4px red', textShadow: '1px 1px 2px blue' } },
    { selector: '.t', declarations: { boxShadow: '2px 3px 4px red', textShadow: '1px 1px 2px blue' } },
  ]);
  const a = el('div', { className: 's' });
  const b = el('div', { className: 't' });
  const { styles, sideTables } = r.resolveTree(doc([a, b]), { viewport: VP });

  const ref = readStyleU32(styles.get(a), STYLE_U32.AUX_SHADOW_REF);
  assert.notEqual(ref, AUX_NONE);
  // Both nodes share one interned shadow group.
  assert.equal(readStyleU32(styles.get(b), STYLE_U32.AUX_SHADOW_REF), ref);
  assert.equal(sideTables.shadows[ref].boxShadow[0].offsetX, 2);

  // Mutate every object a consumer can reach through the public accessors.
  const extras = r.getBoxExtras(a);
  extras.boxShadow[0].offsetX = 999;
  extras.boxShadow[0].color.r = 0.123;
  extras.textShadow[0].blur = 888;
  const shadows = r.getStyleShadows(a);
  shadows.boxShadow[0].offsetY = 777;
  shadows.textShadow[0].color.b = 0.456;
  shadows.boxShadow.push({ offsetX: 1 });

  // The interned side table and every other node's reads are untouched.
  assert.equal(sideTables.shadows[ref].boxShadow[0].offsetX, 2);
  assert.equal(sideTables.shadows[ref].boxShadow[0].color.r, 1);
  assert.equal(sideTables.shadows[ref].boxShadow.length, 1);
  assert.equal(sideTables.shadows[ref].textShadow[0].blur, 2);
  assert.equal(r.getBoxExtras(a).boxShadow[0].offsetX, 2);
  assert.equal(r.getBoxExtras(a).boxShadow[0].color.r, 1);
  assert.equal(r.getStyleShadows(a).boxShadow[0].offsetY, 3);
  assert.equal(r.getStyleShadows(a).textShadow[0].color.b, 1);
  assert.equal(r.getBoxExtras(b).boxShadow[0].offsetX, 2);
  assert.equal(r.getBoxExtras(b).textShadow[0].blur, 2);
  assert.notEqual(r.getBoxExtras(a).boxShadow, sideTables.shadows[ref].boxShadow);
  assert.notEqual(r.getBoxExtras(a).boxShadow[0], sideTables.shadows[ref].boxShadow[0]);
});

test('M819 r2 (P2): word-wrap is a true alias of overflow-wrap — cascade priority decides across both names', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.ow', declarations: { overflowWrap: 'anywhere' } },
    { selector: '.ww-imp', declarations: { wordWrap: 'break-word !important' } },
    { selector: '#byid', declarations: { wordWrap: 'break-word' } },
    { selector: '.same-rule', declarations: { overflowWrap: 'anywhere', wordWrap: 'break-word' } },
    { selector: '.same-rule-rev', declarations: { wordWrap: 'break-word', overflowWrap: 'anywhere' } },
    { selector: '.ww-only', declarations: { wordWrap: 'break-word' } },
    { selector: '.ow-imp', declarations: { overflowWrap: 'break-word !important' } },
    { selector: '.ww-inh', declarations: { wordWrap: 'inherit' } },
    { selector: '.ww-init', declarations: { wordWrap: 'initial' } },
  ]);
  const imp = el('div', { className: 'ow ww-imp' });
  const byId = el('div', { id: 'byid', className: 'ow' });
  const sameRule = el('div', { className: 'same-rule' });
  const sameRuleRev = el('div', { className: 'same-rule-rev' });
  const wwChild = el('span', { className: 'ww-inh' });
  const wwInit = el('span', { className: 'ww-init' });
  const wwOnly = el('div', { className: 'ww-only', children: [wwChild, wwInit] });
  const owImp = el('div', { className: 'ow-imp', style: { wordWrap: 'anywhere' } });
  const { } = r.resolveTree(doc([imp, byId, sameRule, sameRuleRev, wwOnly, owImp]), { viewport: VP });

  // !important on the alias beats a normal overflow-wrap declaration.
  assert.equal(r.getBoxExtras(imp).overflowWrap, 'break-word');
  // Higher specificity on the alias beats lower-specificity overflow-wrap.
  assert.equal(r.getBoxExtras(byId).overflowWrap, 'break-word');
  // Same rule: the later declaration wins, whichever name it uses.
  assert.equal(r.getBoxExtras(sameRule).overflowWrap, 'break-word');
  assert.equal(r.getBoxExtras(sameRuleRev).overflowWrap, 'anywhere');
  // Alias-only declarations still feed overflowWrap and inherit through it.
  assert.equal(r.getBoxExtras(wwOnly).overflowWrap, 'break-word');
  assert.equal(r.getBoxExtras(wwChild).overflowWrap, 'break-word');
  assert.equal(r.getBoxExtras(wwInit).overflowWrap, 'normal');
  // !important overflow-wrap beats a normal inline word-wrap.
  assert.equal(r.getBoxExtras(owImp).overflowWrap, 'break-word');
});

test('M819: backward-compatible defaults — every record carries the typography trio, shadows stay opt-in', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.o', declarations: { objectFit: 'cover' } },
  ]);
  const o = el('div', { className: 'o' });
  const plain = el('div');
  r.resolveTree(doc([o, plain]), { viewport: VP });

  const extras = r.getBoxExtras(o);
  assert.equal(extras.objectFit, 'cover');
  assert.deepEqual([extras.whiteSpace, extras.wordBreak, extras.overflowWrap], ['normal', 'normal', 'normal']);
  assert.equal(Object.prototype.hasOwnProperty.call(extras, 'boxShadow'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(extras, 'textShadow'), false);

  // Nodes without relevant declarations still return null (unchanged).
  assert.equal(r.getBoxExtras(plain), null);
  assert.deepEqual(r.getStyleShadows(plain), { boxShadow: [], textShadow: [], shadowRef: AUX_NONE });

  // A pure typography declaration is enough to create the record now.
  const r2 = new StyleResolver();
  r2.setRules([{ selector: '.w', declarations: { wordBreak: 'break-all' } }]);
  const w = el('div', { className: 'w' });
  r2.resolveTree(doc([w]), { viewport: VP });
  assert.ok(r2.getBoxExtras(w));
  assert.equal(r2.getBoxExtras(w).wordBreak, 'break-all');
});

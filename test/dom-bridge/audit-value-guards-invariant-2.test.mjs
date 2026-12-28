import test from 'node:test';
import assert from 'node:assert/strict';
import {
  setAttributeGuarded,
  removeAttributeGuarded,
  classifyAttributeChange,
  createDataset,
  hasOwnAttr,
} from '../../src/dom-bridge/value-guards.mjs';

// M1130 round-2 invariant hardening (review rev-m1130-1jo P2-1..P2-4).
// Every test pins a contract the round-1 hardened source still violated
// (verified red against the round-1 tip and the pre-hardening base).

function plainNode(tag = 'div') {
  return { tagName: tag.toUpperCase(), attrs: {}, _id: '', _classes: new Set() };
}

function evilGetter(obj, key, msg) {
  Object.defineProperty(obj, key, { get() { throw new Error(msg); }, enumerable: true, configurable: true });
  return obj;
}

test('M1130-15 (P2-1): throwing cssReferencedAttrs getter cannot abort classification or a landed write', () => {
  const node = plainNode();
  const ctx = evilGetter({}, 'cssReferencedAttrs', 'evil-cssref');

  // classifyAttributeChange: degrades to the same answer as a plain ctx
  // (data-x is not CSS-referenced → no layout/style impact).
  assert.equal(classifyAttributeChange(node, 'data-x', ctx).dirty, 'none');

  // setAttributeGuarded: the write lands and returns normally (M148 landed-write discipline).
  const res = setAttributeGuarded(node, 'data-x', '1', ctx);
  assert.equal(res.changed, true, 'write returns normally despite the throwing getter');
  assert.equal(node.attrs['data-x'], '1', 'write stays landed');

  // removeAttributeGuarded on a real entry: same discipline.
  const rm = removeAttributeGuarded(node, 'data-x', ctx);
  assert.equal(rm.changed, true);
  assert.equal(hasOwnAttr(node, 'data-x'), false);
});

test('M1130-16 (P2-2): throwing matches getters (ctx and node) degrade to the conservative match', () => {
  const node = plainNode();
  const rule = { selector: '.active', style: { width: '1px' } };
  const byClass = new Map([['class', [rule]]]);

  // ctx.matches getter throws → conservative match (layout impact), no raw escape.
  const ctxEvil = evilGetter({ candidateRules: byClass }, 'matches', 'evil-ctxmatches');
  assert.doesNotThrow(() => classifyAttributeChange(node, 'class', ctxEvil));
  assert.equal(classifyAttributeChange(node, 'class', ctxEvil).dirty, 'layout');

  // node.matches getter throws → conservative match as well. (The class-write
  // path indexes candidateRules by class name, so key the map by 'active'.)
  const evilNode = plainNode();
  evilGetter(evilNode, 'matches', 'evil-nodematches');
  const byClassName = new Map([['active', [rule]]]);
  assert.equal(setAttributeGuarded(plainNode(), 'class', 'active', { candidateRules: byClassName }).dirty, 'layout', 'sanity: plain node + class-keyed index → layout');
  const changed = setAttributeGuarded(evilNode, 'class', 'active', { candidateRules: byClassName });
  assert.equal(changed.changed, true);
  assert.equal(changed.dirty, 'layout', 'throwing node.matches getter degrades to conservative match');
  assert.equal(evilNode._classes.has('active'), true, 'class write landed');

  // Throwing ctx.matches hook (already contained pre-fix) stays contained.
  const hookCtx = { candidateRules: byClass, matches() { throw new Error('evil-hook'); } };
  assert.equal(classifyAttributeChange(node, 'class', hookCtx).dirty, 'layout');
});

test('M1130-17 (P2-2): hostile rule.selector / node._id getters cannot escape rule matching', () => {
  const node = plainNode();

  // selector whose toString getter throws → conservative match (treat as match).
  const evilSelector = {};
  Object.defineProperty(evilSelector, 'toString', { get() { throw new Error('evil-selts'); } });
  const evilRule = { selector: evilSelector, style: { width: '1px' } };
  const byClass = new Map([['class', [evilRule]]]);
  assert.doesNotThrow(() => classifyAttributeChange(node, 'class', { candidateRules: byClass }));
  assert.equal(classifyAttributeChange(node, 'class', { candidateRules: byClass }).dirty, 'layout');

  // selector whose @@toPrimitive throws → conservative match too.
  const evilPrimRule = {
    selector: { [Symbol.toPrimitive]() { throw new Error('evil-selprim'); } },
    style: { width: '1px' },
  };
  const byClass2 = new Map([['class', [evilPrimRule]]]);
  assert.equal(classifyAttributeChange(node, 'class', { candidateRules: byClass2 }).dirty, 'layout');

  // rule.selector getter itself throws → conservative match, no escape.
  const getterRule = { style: { width: '1px' } };
  Object.defineProperty(getterRule, 'selector', { get() { throw new Error('evil-selget'); } });
  const byClass3 = new Map([['class', [getterRule]]]);
  assert.doesNotThrow(() => classifyAttributeChange(node, 'class', { candidateRules: byClass3 }));
  assert.equal(classifyAttributeChange(node, 'class', { candidateRules: byClass3 }).dirty, 'layout');

  // Throwing node._id getter while matching an #id subject.
  const idNode = plainNode();
  idNode._classes.add('active');
  evilGetter(idNode, '_id', 'evil-id');
  const idRule = { selector: '#main.active', style: { width: '1px' } };
  const byClass4 = new Map([['class', [idRule]]]);
  assert.doesNotThrow(() => classifyAttributeChange(idNode, 'class', { candidateRules: byClass4 }));
});

test('M1130-18 (P2-3): dataset traps fail soft on hostile (unconvertible) property keys', () => {
  const node = plainNode();
  const ds = createDataset(node);
  ds.good = '1';
  assert.equal(node.attrs['data-good'], '1');

  // A key object whose toString getter throws: the engine coerces the key
  // (ToPropertyKey) BEFORE any Proxy trap runs, so an unconvertible key
  // throws the conversion error at the Reflect/bracket call site itself —
  // no trap code can intercept it. That pre-trap contract is pinned
  // explicitly here (review P2-3 alternative): conversion fails, nothing
  // is written, and the error is the key's own, never a DOMStringMap
  // SyntaxError and never a half-landed write. Convertible hostile keys
  // (@@toPrimitive returning a string) DO reach the traps and are pinned
  // in M1130-19; the traps themselves also convert/format keys defensively.
  const evilKey = {};
  Object.defineProperty(evilKey, 'toString', { get() { throw new Error('evil-key-ts'); } });
  const evilPrimKey = { [Symbol.toPrimitive]() { throw new Error('evil-key-prim'); } };

  assert.throws(() => Reflect.get(ds, evilKey), /evil-key-ts/, 'unconvertible key throws at engine coercion, pre-trap');
  assert.throws(() => Reflect.get(ds, evilPrimKey), /evil-key-prim/);
  assert.throws(() => Reflect.has(ds, evilKey), /evil-key-ts/);
  assert.throws(() => Reflect.deleteProperty(ds, evilKey), /evil-key-ts/);
  assert.throws(() => Reflect.getOwnPropertyDescriptor(ds, evilKey), /evil-key-ts/);
  assert.throws(() => Reflect.set(ds, evilKey, 'v'), /evil-key-ts/);
  assert.throws(() => Reflect.defineProperty(ds, evilKey, { value: 'v', enumerable: true, configurable: true, writable: true }), /evil-key-ts/);
  assert.equal(hasOwnAttr(node, 'data-'), false, 'no empty-suffix attribute written for a hostile key');
  assert.equal(node.attrs['data-good'], '1', 'existing entry untouched by rejected hostile keys');

  // Symbol keys remain fail-soft through the traps.
  assert.equal(Reflect.get(ds, Symbol.toPrimitive), undefined);
  assert.equal(Reflect.has(ds, Symbol('s')), false);
});

test('M1130-19 (P2-3): dataset hyphenized-but-convertible keys still throw the SyntaxError contract', () => {
  const node = plainNode();
  const ds = createDataset(node);

  // Guard the Object.prototype.toString read: conversion goes through
  // @@toPrimitive (returning 'a-b') while a direct toString read throws.
  const hyphenKey = { [Symbol.toPrimitive]() { return 'a-b'; } };
  Object.defineProperty(hyphenKey, 'toString', { get() { throw new Error('evil-hyph-ts'); } });

  // The invalid-name failure surfaces as the documented SyntaxError
  // DOMException formatted from the converted string — never the raw getter Error.
  const isHyphenSyntax = (e) => e && e.name === 'SyntaxError' && /'a-b'/.test(e.message) && !/evil-hyph-ts/.test(e.message);
  assert.throws(() => Reflect.set(ds, hyphenKey, 'v'), isHyphenSyntax);
  assert.throws(() => Object.defineProperty(ds, hyphenKey, { value: 'v', enumerable: true, configurable: true, writable: true }), isHyphenSyntax);
  assert.equal(hasOwnAttr(node, 'data-a-b'), false, 'rejected key writes nothing');
});

test('M1130-20 (P2-4): frozen-node removals report changed:false honestly (no phantom mutation)', () => {
  // Frozen attrs bag: the entry survives the best-effort delete.
  const frozenRm = plainNode();
  frozenRm.attrs.title = 'v';
  Object.freeze(frozenRm.attrs);
  Object.freeze(frozenRm);
  const r1 = removeAttributeGuarded(frozenRm, 'title');
  assert.equal(r1.changed, false, 'surviving entry must not report a phantom change');
  assert.equal(r1.dirty, 'none');
  assert.equal(r1.applied, false);
  assert.equal(r1.reason, 'not-applied');
  assert.equal(r1.value, undefined);
  assert.equal(r1.oldValue, 'v');
  assert.equal(frozenRm.attrs.title, 'v', 'entry genuinely survived — honest result');

  // Same through the dataset deleteProperty path (safeHook-wrapped removal).
  const frozenDs = plainNode();
  frozenDs.attrs['data-x'] = '1';
  const ds = createDataset(frozenDs);
  Object.freeze(frozenDs.attrs);
  Object.freeze(frozenDs);
  assert.equal(delete ds.x, true, 'deleteProperty never throws');
  assert.equal(frozenDs.attrs['data-x'], '1', 'frozen data entry survives (reported honestly by removeAttributeGuarded)');
});

test('M1130-21 (P2-4): frozen id removal (stuck _id) reports applied:false; live removals report applied:true', () => {
  // Frozen node shell: _id assignment silently fails, so the id lingers.
  const frozenId = plainNode();
  frozenId._id = 'panel-1';
  Object.freeze(frozenId);
  const r2 = removeAttributeGuarded(frozenId, 'id');
  assert.equal(r2.changed, false, 'stuck _id must not report a phantom change');
  assert.equal(r2.applied, false);
  assert.equal(r2.reason, 'not-applied');
  assert.equal(r2.value, undefined);
  assert.equal(frozenId._id, 'panel-1');

  // Live node: removal lands and reports applied:true with value undefined.
  const live = plainNode();
  setAttributeGuarded(live, 'title', 'hello');
  setAttributeGuarded(live, 'id', 'main');
  const rm = removeAttributeGuarded(live, 'title');
  assert.equal(rm.changed, true);
  assert.equal(rm.applied, true);
  assert.equal(rm.value, undefined);
  assert.equal(rm.oldValue, 'hello');
  assert.equal(hasOwnAttr(live, 'title'), false);

  const rmId = removeAttributeGuarded(live, 'id');
  assert.equal(rmId.changed, true);
  assert.equal(rmId.applied, true);
  assert.equal(rmId.oldValue, 'main');
  assert.equal(live._id, '');
});

test('M1130-22 (P2-4 class arm): frozen raw class storage survives honestly, with no observer hooks', () => {
  const hooks = [];
  const ctx = {
    recordMutation: () => hooks.push('recordMutation'),
    markDirty: () => hooks.push('markDirty'),
    styleDirty: [],
    layoutDirty: [],
  };
  const frozenClass = {
    tagName: 'DIV',
    attrs: { class: 'a b' },
    _id: '',
    _classes: new Set(['a', 'b']),
    _classAttr: 'a b',
  };
  Object.freeze(frozenClass.attrs);
  Object.freeze(frozenClass);
  const r = removeAttributeGuarded(frozenClass, 'class', ctx);
  assert.equal(r.changed, false, 'surviving raw class storage must not report a phantom change');
  assert.equal(r.dirty, 'none');
  assert.equal(r.applied, false);
  assert.equal(r.reason, 'not-applied');
  assert.equal(r.value, undefined);
  assert.equal(r.oldValue, 'a b');
  assert.equal(frozenClass._classAttr, 'a b', 'frozen _classAttr genuinely survives');
  assert.equal(frozenClass.attrs.class, 'a b', 'frozen attrs.class genuinely survives');
  assert.equal(hooks.length, 0, 'no recordMutation/markDirty may fire for a removal that never landed');
  assert.equal(ctx.styleDirty.length, 0);
});

test('M1130-23 (P2-4 class arm): surviving attrs.class behind an emptied token set is honest; live class removal aligns extras', () => {
  const hooks = [];
  // Token Set empties (best-effort clear lands) but the raw attrs.class
  // entry survives behind a frozen attrs bag: getAttribute('class') would
  // still read 'active', so the removal did not land as an attribute removal.
  const stuckRaw = {
    tagName: 'DIV',
    attrs: { class: 'active' },
    _id: '',
    _classes: new Set(['active']),
    _classAttr: undefined,
  };
  Object.freeze(stuckRaw.attrs);
  const rStuck = removeAttributeGuarded(stuckRaw, 'class', {
    recordMutation: () => hooks.push('recordMutation'),
    markDirty: () => hooks.push('markDirty'),
  });
  assert.equal(rStuck.changed, false, 'surviving attrs.class must not report a phantom change');
  assert.equal(rStuck.dirty, 'none');
  assert.equal(rStuck.applied, false);
  assert.equal(rStuck.reason, 'not-applied');
  assert.equal(rStuck.value, undefined);
  assert.equal(rStuck.oldValue, 'active');
  assert.equal(stuckRaw.attrs.class, 'active', 'raw attrs.class genuinely survives');
  assert.equal(hooks.length, 0, 'no observer hooks fire for the surviving-entry class removal');

  // Live removal: same applied/reason/value extras as the generic branch.
  const live = {
    tagName: 'DIV',
    attrs: {},
    _id: '',
    _classes: new Set(['a', 'b']),
    _classAttr: 'a b',
  };
  const rLive = removeAttributeGuarded(live, 'class', {});
  assert.equal(rLive.changed, true);
  assert.equal(rLive.applied, true, 'live class removal reports applied:true like generic removals (was undefined)');
  assert.equal(rLive.reason, 'changed');
  assert.equal(rLive.value, undefined);
  assert.equal(rLive.oldValue, 'a b');
  assert.deepEqual(rLive.removed, ['a', 'b']);
  assert.equal(live._classes.size, 0);
  assert.equal(live._classAttr, undefined, 'live _classAttr clears on removal');

  // Absent class: reason-only shape on every branch (no applied key).
  const rAbsent = removeAttributeGuarded(live, 'class', {});
  assert.equal(rAbsent.changed, false);
  assert.equal(rAbsent.reason, 'absent');
  assert.equal(rAbsent.applied, undefined, 'absent early return carries no applied key (documented header contract)');
});

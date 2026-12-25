import test from 'node:test';
import assert from 'node:assert/strict';
import {
  setAttributeGuarded,
  removeAttributeGuarded,
  setSrcGuarded,
  createDataset,
  dataset,
  DEFAULT_LAYOUT_PROPS,
  createGuardedClassList,
  applyAttributeDiff,
} from '../../src/dom-bridge/value-guards.mjs';
import { createFakeDomEnv } from './helpers.mjs';

function trackingCtx(extra = {}) {
  const dirty = [];
  return Object.assign({
    dirty,
    markDirty(node, kind, detail) { dirty.push({ node, kind, detail }); },
  }, extra);
}

test('value-guards: exact return shapes for setAttributeGuarded / removeAttributeGuarded / setSrcGuarded', () => {
  const env = createFakeDomEnv();
  const n = env.makeNode('div');
  assert.deepEqual(setAttributeGuarded(n, 'x', '1'), { changed: true, dirty: 'paint', reloaded: false });
  assert.deepEqual(setAttributeGuarded(n, 'x', '1'), { changed: false, dirty: 'none', reloaded: false });
  assert.deepEqual(removeAttributeGuarded(n, 'x'), { changed: true, dirty: 'paint', reloaded: false });
  assert.deepEqual(removeAttributeGuarded(n, 'x'), { changed: false, dirty: 'none', reloaded: false });
  const img = env.makeNode('img', { attrs: { src: 'a.png' } });
  assert.deepEqual(setSrcGuarded(img, 'a.png'), { changed: false, dirty: 'none', reloaded: false });
});

test('value-guards: setAttributeGuarded same value short-circuits with exact result shape and zero dirty calls', () => {
  const env = createFakeDomEnv();
  const node = env.makeNode('div');
  node.attrs.title = 'hello';
  const ctx = trackingCtx();

  const res = setAttributeGuarded(node, 'title', 'hello', ctx);
  assert.deepEqual(res, { changed: false, dirty: 'none', reloaded: false });
  assert.equal(res.reason, 'same-value', 'non-enumerable metadata reason still readable');
  assert.equal(res.changed, false);
  assert.equal(res.dirty, 'none');
  assert.equal(res.reloaded, false);
  assert.equal(ctx.dirty.length, 0);
  assert.equal(env.calls.markDirty, 0);
});

test('value-guards: strings normalization — setAttribute stores String(value) and numeric/string equality is respected', () => {
  const env = createFakeDomEnv();
  const node = env.makeNode('div');
  const ctx = trackingCtx();

  const r1 = setAttributeGuarded(node, 'data-count', 5, ctx);
  assert.equal(r1.changed, true);
  assert.equal(node.attrs['data-count'], '5');
  assert.equal(typeof node.attrs['data-count'], 'string');
  assert.equal(r1.dirty, 'none');
  assert.equal(ctx.dirty.length, 0);

  const r2 = setAttributeGuarded(node, 'data-count', '5', ctx);
  assert.equal(r2.changed, false);
  assert.equal(ctx.dirty.length, 0);

  const r3 = setAttributeGuarded(node, 'data-count', 6, ctx);
  assert.equal(r3.changed, true);
  assert.equal(node.attrs['data-count'], '6');
});

test('value-guards: attribute dirty classification uses exact dependency/props table — aria-* and non-style data-* never layout', () => {
  const env = createFakeDomEnv();
  const node = env.makeNode('div');
  const ctx = trackingCtx();

  assert.equal(DEFAULT_LAYOUT_PROPS.has('width'), true);
  assert.equal(DEFAULT_LAYOUT_PROPS.has('fontSize'), true);
  assert.equal(DEFAULT_LAYOUT_PROPS.has('padding'), true);

  const aria = setAttributeGuarded(node, 'aria-label', '卡牌详情', ctx);
  assert.equal(aria.changed, true);
  assert.notEqual(aria.dirty, 'layout');

  const dataAttr = setAttributeGuarded(node, 'data-action', 'select-card', ctx);
  assert.equal(dataAttr.changed, true);
  assert.notEqual(dataAttr.dirty, 'layout');

  const titleAttr = setAttributeGuarded(node, 'title', '提示', ctx);
  assert.equal(titleAttr.changed, true);
  assert.notEqual(titleAttr.dirty, 'layout');

  assert.equal(ctx.dirty.some((d) => d.kind === 'layout'), false);

  // When CSS references [data-w], width-changing data-w can mark layout via candidate rule.
  const cssCtx = trackingCtx({
    cssReferencedAttrs: new Set(['data-w']),
    candidateRules: new Map([['data-w', [{ selector: '[data-w]', style: { width: '50px' } }]]]),
    matches: (n, sel) => n.hasAttribute(sel.slice(1, -1)),
  });
  const layoutRes = setAttributeGuarded(node, 'data-w', '100', cssCtx);
  assert.equal(layoutRes.dirty, 'layout');
  assert.equal(ctx.dirty.some((d) => d.kind === 'layout'), false, 'original non-CSS data attr still not layout');
});

test('value-guards: hidden boolean attribute uses presence semantics and marks layout only when changed', () => {
  const env = createFakeDomEnv();
  const node = env.makeNode('div');
  const ctx = trackingCtx();

  const r1 = setAttributeGuarded(node, 'hidden', 'false', ctx);
  assert.equal(r1.changed, true);
  assert.equal(r1.dirty, 'layout');
  assert.equal(node._hidden, true);
  assert.equal(node.attrs.hidden, 'false');

  // Chromium 140: boolean attribute stores the literal string value, so writing a different
  // string updates attrs (presence/_hidden stay true); only identical string is same-value.
  const r2 = setAttributeGuarded(node, 'hidden', '', ctx);
  assert.equal(r2.changed, true);
  assert.equal(node.attrs.hidden, '');
  assert.equal(node._hidden, true);

  const r2Same = setAttributeGuarded(node, 'hidden', '', ctx);
  assert.equal(r2Same.changed, false);
  assert.equal(r2Same.dirty, 'none');
  assert.equal(r2Same.reloaded, false);
  assert.equal(node._hidden, true);

  const rm1 = removeAttributeGuarded(node, 'hidden', ctx);
  assert.equal(rm1.changed, true);
  assert.equal(rm1.dirty, 'layout');
  assert.equal(node._hidden, false);
  assert.equal('hidden' in node.attrs, false);

  const rm2 = removeAttributeGuarded(node, 'hidden', ctx);
  assert.equal(rm2.changed, false);
  assert.equal(rm2.dirty, 'none');
  assert.equal(rm2.reloaded, false);
});

test('value-guards: removeAttributeGuarded on absent attribute is a no-op without dirty', () => {
  const env = createFakeDomEnv();
  const node = env.makeNode('div');
  const ctx = trackingCtx();
  const res = removeAttributeGuarded(node, 'aria-expanded', ctx);
  assert.deepEqual({ changed: res.changed, dirty: res.dirty, reloaded: res.reloaded }, { changed: false, dirty: 'none', reloaded: false });
  assert.equal(ctx.dirty.length, 0);
});

test('value-guards: custom layoutProps Set (precise mapping, not global class names) drives dirty level', () => {
  const env = createFakeDomEnv();
  const node = env.makeNode('div');
  node._classes.add('layout-looking-class');
  const ctx = trackingCtx({ layoutProps: new Set(['opacity']) });

  // opacity is in injected layoutProps set (caller chooses exact set); color is not.
  const colorRes = setAttributeGuarded(node, 'data-color', 'red', ctx);
  assert.notEqual(colorRes.dirty, 'layout');
});

test('value-guards: img src same value never reloads or marks layout; changed src preserves relative string and reloads via ctx', () => {
  const env = createFakeDomEnv();
  const node = env.makeNode('img', { attrs: { src: 'assets/icons/a.png' }, complete: true });
  let loadCount = 0;
  const loadedUrls = [];
  const ctx = trackingCtx({
    startImgLoad(n, url, force) {
      loadCount += 1;
      loadedUrls.push({ url, force });
    },
  });

  const same = setSrcGuarded(node, 'assets/icons/a.png', ctx);
  assert.deepEqual({ changed: same.changed, dirty: same.dirty, reloaded: same.reloaded }, { changed: false, dirty: 'none', reloaded: false });
  assert.equal(loadCount, 0);
  assert.equal(ctx.dirty.length, 0);
  assert.equal(env.calls.markDirty, 0);
  assert.equal(env.calls.startImgLoad, 0);

  const changed = setSrcGuarded(node, 'assets/icons/b.png', ctx);
  assert.equal(changed.changed, true);
  assert.equal(changed.dirty, 'layout');
  assert.equal(changed.reloaded, true);
  assert.equal(loadCount, 1);
  assert.equal(loadedUrls[0].url, 'assets/icons/b.png');
  assert.equal(node.attrs.src, 'assets/icons/b.png', 'relative path stored verbatim, not converted to absolute URL');
  assert.equal(ctx.dirty.length, 1);

  const viaAttrSame = setAttributeGuarded(node, 'src', 'assets/icons/b.png', ctx);
  assert.equal(viaAttrSame.reloaded, false);
  assert.equal(viaAttrSame.dirty, 'none');
  assert.equal(loadCount, 1);

  // Non-img element src does not trigger img reload.
  const div = env.makeNode('div');
  const divSrc = setSrcGuarded(div, 'foo.png', ctx);
  assert.equal(divSrc.reloaded, false);
  assert.equal(loadCount, 1);
});

test('value-guards: dataset deleteProperty removes data-* attribute from attrs and returns true (clash-royale dragged repro)', () => {
  const env = createFakeDomEnv();
  const node = env.makeNode('button');
  const ctx = trackingCtx();
  const ds = createDataset(node, ctx);

  // Simulate clash-royale: el.dataset.dragged = '1'; setTimeout(() => delete el.dataset.dragged, 70)
  ds.dragged = '1';
  assert.equal(node.attrs['data-dragged'], '1');
  assert.equal(ds.dragged, '1');
  assert.equal('dragged' in ds, true);

  const delResult = delete ds.dragged;
  assert.equal(delResult, true);
  assert.equal('data-dragged' in node.attrs, false);
  assert.equal(ds.dragged, undefined);
  assert.equal('dragged' in ds, false);

  // Identity stable and other traps behave per spec
  assert.equal(createDataset(node), ds);
  assert.equal(node._datasetProxy, ds);
  ds.fooBar = 42;
  assert.equal(node.attrs['data-foo-bar'], '42', 'dataset values stringified in attrs');
  assert.equal(typeof node.attrs['data-foo-bar'], 'string');
  assert.equal(ds.fooBar, '42');
  assert.deepEqual(Object.keys(ds).sort(), ['fooBar']);
  const desc = Object.getOwnPropertyDescriptor(ds, 'fooBar');
  assert.equal(desc.value, '42');
  assert.equal(desc.configurable, true);
  assert.equal(desc.enumerable, true);

  // Symbol properties do not throw
  assert.equal(delete ds[Symbol.toStringTag], true);

  // Also exported helper alias works
  const ds2 = dataset(node, ctx);
  assert.equal(ds2, ds);
});

test('value-guards: class diff classification avoids LAYOUT_CLASSES global class-name false positives', () => {
  const env = createFakeDomEnv();
  const node = env.makeNode('div');
  node._classes = new Set(['badge']);
  const layoutRule = { selector: '.panel .active', style: { width: '50px' } };
  const ctx = trackingCtx({
    candidateRulesByClass: new Map([
      // Real rule index indexes a rule under every class in its selector (ancestor + subject).
      ['active', [layoutRule]],
      ['panel', [layoutRule]],
      // .hot only changes color
      ['hot', [{ selector: '.hot', style: { color: 'red' } }]],
    ]),
    matches: (n, selector) => {
      if (selector === '.panel .active') return n._classes.has('panel') && n._classes.has('active');
      if (selector === '.hot') return n._classes.has('hot');
      return false;
    },
  });

  const r1 = setAttributeGuarded(node, 'class', 'badge active', ctx);
  assert.equal(r1.changed, true);
  assert.notEqual(r1.dirty, 'layout', 'node outside .panel must not get layout dirty from .panel .active rule');

  // Same className re-write is a no-op.
  const r2 = setAttributeGuarded(node, 'class', 'badge active', ctx);
  assert.equal(r2.changed, false);
  assert.equal(r2.dirty, 'none');

  // Adding .hot only affects paint/style, never layout.
  const r3 = setAttributeGuarded(node, 'class', 'badge active hot', ctx);
  assert.equal(r3.changed, true);
  assert.notEqual(r3.dirty, 'layout');

  // Adding .panel to THIS node makes .panel .active match -> layout dirty.
  const r4 = setAttributeGuarded(node, 'class', 'badge active hot panel', ctx);
  assert.equal(r4.changed, true);
  assert.equal(r4.dirty, 'layout');

  // Removing .panel while .panel.active was matching must ALSO mark layout via before-match
  // (05 §6.4: checking only after-matches would miss layout restoration).
  const r5 = setAttributeGuarded(node, 'class', 'badge active hot', ctx);
  assert.equal(r5.changed, true);
  assert.equal(r5.dirty, 'layout', 'removing matching layout class context marks layout via before-match');

  const r6 = removeAttributeGuarded(node, 'class', ctx);
  assert.equal(r6.changed, true);
  assert.notEqual(r6.dirty, 'layout', 'removing all classes outside .panel is not layout');
});

test('value-guards: createGuardedClassList and applyAttributeDiff only write changed entries', () => {
  const env = createFakeDomEnv();
  const node = env.makeNode('div', { _classes: new Set(['a']) });
  const ctx = trackingCtx();
  const cl = createGuardedClassList(node, ctx);
  assert.equal(cl.add('a').changed, false);
  assert.equal(cl.add('b').changed, true);
  assert.deepEqual(node.className.split(' ').sort(), ['a', 'b']);
  assert.equal(cl.toggle('b', true), true);
  assert.equal(cl.toggle('b'), false);

  const diffRes = applyAttributeDiff(node, { 'aria-x': '1', id: 'main' }, ctx);
  assert.equal(node.attrs['aria-x'], '1');
  assert.equal(node._id, 'main');
  assert.equal('id' in node.attrs, false, 'id lives in _id like tree.js:4092, not duplicated in attrs');
  assert.ok(diffRes.length >= 3);
});

test('value-guards: setSrcGuarded without injected startImgLoad still reports reloaded:true on changed img src and false on same src', () => {
  const n = { tagName: 'IMG', attrs: { src: 'a.png' }, _classes: new Set() };
  assert.deepEqual(setSrcGuarded(n, 'a.png'), { changed: false, dirty: 'none', reloaded: false });
  assert.deepEqual(setSrcGuarded(n, 'b.png'), { changed: true, dirty: 'layout', reloaded: true });
  assert.equal(n.attrs.src, 'b.png');
});

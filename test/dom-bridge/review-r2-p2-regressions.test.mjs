import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  setAttributeGuarded,
  removeAttributeGuarded,
  createDataset,
  createGuardedClassList,
  parseClassTokens,
  attrKeyFor,
  normalizeAttrName,
  hasOwnAttr,
} from '../../src/dom-bridge/value-guards.mjs';
import { createFakeDomEnv } from './helpers.mjs';
import { serializeNodeOuter } from '../../tools/dom-p0-verify/serializer.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));

function resolveMainRoot() {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: TEST_DIR,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return path.dirname(commonDir);
  } catch {
    return null;
  }
}

function resolveTyporaRoot() {
  if (process.env.AUDIT_TYPORA_ROOT && fs.existsSync(path.join(process.env.AUDIT_TYPORA_ROOT, 'compat/src/ui/tree.js'))) {
    return process.env.AUDIT_TYPORA_ROOT;
  }
  const mainRoot = resolveMainRoot();
  if (mainRoot) {
    const candidate = path.join(mainRoot, 'typora-wt-audit');
    if (fs.existsSync(path.join(candidate, 'compat/src/ui/tree.js')) && fs.existsSync(path.join(candidate, 'package.json'))) {
      return candidate;
    }
  }
  return null;
}

const typoraRoot = resolveTyporaRoot();
const loadTreeModule = typoraRoot
  ? import(pathToFileURL(path.join(typoraRoot, 'compat/src/ui/tree.js')).href)
  : Promise.resolve(null);

function makeNode(tag = 'div') {
  return {
    tagName: tag.toUpperCase(),
    nodeType: 1,
    attrs: {},
    _id: '',
    _classes: new Set(),
    _children: [],
    style: { _values: Object.create(null) },
    parentElement: null,
    parentNode: null,
  };
}

// ===========================================================================
// R2 P2-1: classList non-HTML-space Unicode tokens preserved on every path
// ===========================================================================

test('R2 P2-1: parseClassTokens splits only on HTML spaces (TAB/LF/FF/CR/SPACE), never Unicode spaces or VT', () => {
  assert.deepEqual(parseClassTokens('a\u00A0b'), ['a\u00A0b']);
  assert.deepEqual(parseClassTokens('a\vb'), ['a\vb']);
  assert.deepEqual(parseClassTokens('\v'), ['\v']);
  assert.deepEqual(parseClassTokens('\uFEFF'), ['\uFEFF']);
  assert.deepEqual(parseClassTokens(' \u00A0 a\tb \n\u2003 '), ['\u00A0', 'a', 'b', '\u2003']);
  assert.deepEqual(parseClassTokens('a\tb\nc\fd\re f'), ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.deepEqual(parseClassTokens('  a  b  a\t'), ['a', 'b']);
  assert.deepEqual(parseClassTokens(''), []);
  assert.deepEqual(parseClassTokens(null), []);
  assert.deepEqual(parseClassTokens(undefined), []);
  assert.deepEqual(parseClassTokens(' \t\r\n\f '), []);
});

test('R2 P2-1: pure node createGuardedClassList + setAttributeGuarded keep Unicode non-space tokens intact', () => {
  const n1 = makeNode('div');
  const cl1 = createGuardedClassList(n1);
  cl1.add('a', 'b', 'c');
  assert.equal(cl1.replace('a', '\u00A0'), true);
  assert.deepEqual(Array.from(n1._classes), ['\u00A0', 'b', 'c']);
  assert.equal(cl1.contains('\u00A0'), true);
  assert.deepEqual(Array.from(cl1), ['\u00A0', 'b', 'c']);
  assert.equal(cl1.value, '\u00A0 b c');

  const n2 = makeNode('div');
  const cl2 = createGuardedClassList(n2);
  cl2.add('a', 'b', 'c');
  assert.equal(cl2.replace('a', 'z\u00A0q'), true);
  assert.deepEqual(Array.from(n2._classes), ['z\u00A0q', 'b', 'c'], 'z\\u00A0q stays one token');
  assert.equal(cl2.contains('z\u00A0q'), true);
  assert.equal(cl2.contains('z'), false);
  assert.equal(cl2.contains('q'), false);

  const n3 = makeNode('div');
  const cl3 = createGuardedClassList(n3);
  assert.doesNotThrow(() => cl3.add('\u00A0'));
  assert.equal(cl3.contains('\u00A0'), true);
  assert.deepEqual(Array.from(n3._classes), ['\u00A0']);
  assert.equal(cl3.toggle('\u00A0', true), true);
  assert.equal(cl3.contains('\u00A0'), true);
  assert.equal(cl3.toggle('\u00A0'), false);
  assert.equal(cl3.contains('\u00A0'), false);
  assert.equal(cl3.toggle('\u00A0', true), true);

  for (const tok of ['\u2003', '\u2028', '\v', '\uFEFF', 'z\vq', 'z\u00A0q']) {
    assert.doesNotThrow(() => cl3.add(tok), `add(${JSON.stringify(tok)}) must not throw`);
    assert.equal(cl3.contains(tok), true, `contains(${JSON.stringify(tok)})`);
  }
  assert.equal(cl3.length, 1 + 6);

  const n4 = makeNode('div');
  const cl4 = createGuardedClassList(n4);
  setAttributeGuarded(n4, 'class', 'a\u00A0b');
  assert.deepEqual(Array.from(n4._classes), ['a\u00A0b']);
  assert.equal(cl4.contains('a\u00A0b'), true);
  setAttributeGuarded(n4, 'class', 'a\vb');
  assert.deepEqual(Array.from(n4._classes), ['a\vb']);
  setAttributeGuarded(n4, 'class', ' \u00A0 a\tb \n\u2003 ');
  assert.deepEqual(Array.from(n4._classes), ['\u00A0', 'a', 'b', '\u2003']);
  setAttributeGuarded(n4, 'class', 'a b c');
  assert.deepEqual(Array.from(n4._classes), ['a', 'b', 'c'], 'ASCII space still splits into 3 tokens');
  cl4.value = 'x\u00A0y z';
  assert.deepEqual(Array.from(n4._classes), ['x\u00A0y', 'z']);
});

test('R2 P2-1: FakeUINode default native path (shouldUseNativeMethods=true) keeps Unicode tokens intact', () => {
  const env = createFakeDomEnv();
  const node = env.makeNode('div');
  const cl = createGuardedClassList(node);
  setAttributeGuarded(node, 'class', 'a b c');
  assert.equal(cl.replace('a', '\u00A0'), true);
  assert.deepEqual(Array.from(node._classes), ['\u00A0', 'b', 'c']);
  assert.equal(cl.contains('\u00A0'), true);
  assert.equal(node.classList.contains('\u00A0'), true);
  assert.equal(cl.value, '\u00A0 b c');
  assert.equal(node.className, '\u00A0 b c');

  setAttributeGuarded(node, 'class', 'a b c');
  assert.equal(cl.replace('a', 'z\u00A0q'), true);
  assert.deepEqual(Array.from(node._classes), ['z\u00A0q', 'b', 'c']);

  const n5 = env.makeNode('div');
  const cl5 = createGuardedClassList(n5);
  cl5.add('\u00A0');
  assert.equal(cl5.contains('\u00A0'), true);
  assert.equal(cl5.toggle('\u2003', true), true);
  assert.equal(cl5.contains('\u2003'), true);
  assert.deepEqual(Array.from(n5._classes), ['\u00A0', '\u2003']);

  // order-only rewrite must not round-trip through classList.value either.
  setAttributeGuarded(n5, 'class', '\u2003 \u00A0');
  assert.deepEqual(Array.from(n5._classes), ['\u2003', '\u00A0']);
});

test('R2 P2-1 (real UINode): default createGuardedClassList(node) and setAttributeGuarded match Chromium 140 token truth table', async (t) => {
  const tree = await loadTreeModule;
  if (!tree) return t.skip('typora-wt-audit baseline not available');
  const { UINode } = tree;

  const el = new UINode('div');
  const cl = createGuardedClassList(el);
  setAttributeGuarded(el, 'class', 'a b c');
  assert.equal(cl.replace('a', '\u00A0'), true);
  assert.deepEqual(Array.from(cl), ['\u00A0', 'b', 'c']);
  assert.deepEqual(Array.from(el._classes), ['\u00A0', 'b', 'c']);
  assert.deepEqual(Array.from(el.classList), ['\u00A0', 'b', 'c']);
  assert.equal(cl.contains('\u00A0'), true);
  assert.equal(el.classList.contains('\u00A0'), true);
  assert.equal(el.classList.contains('a'), false);
  assert.equal(cl.value, '\u00A0 b c');
  assert.equal(el.className, '\u00A0 b c');

  const el2 = new UINode('div');
  const cl2 = createGuardedClassList(el2);
  setAttributeGuarded(el2, 'class', 'a b c');
  assert.equal(cl2.replace('a', 'z\u00A0q'), true);
  assert.deepEqual(Array.from(cl2), ['z\u00A0q', 'b', 'c']);
  assert.deepEqual(Array.from(el2._classes), ['z\u00A0q', 'b', 'c']);
  assert.equal(el2.classList.contains('z\u00A0q'), true);

  const el3 = new UINode('div');
  const cl3 = createGuardedClassList(el3);
  assert.doesNotThrow(() => cl3.add('\u00A0'));
  assert.equal(cl3.contains('\u00A0'), true);
  assert.equal(el3.classList.contains('\u00A0'), true);
  assert.deepEqual(Array.from(el3._classes), ['\u00A0']);
  assert.equal(cl3.toggle('\u00A0', true), true);
  assert.equal(cl3.contains('\u00A0'), true);
  assert.equal(cl3.toggle('\u00A0'), false);
  assert.equal(cl3.contains('\u00A0'), false);

  for (const tok of ['\u2003', '\u2028', '\v', '\uFEFF']) {
    assert.doesNotThrow(() => cl3.add(tok));
    assert.equal(cl3.contains(tok), true, `real UINode contains ${JSON.stringify(tok)}`);
    assert.equal(el3.classList.contains(tok), true, `host classList.contains ${JSON.stringify(tok)}`);
    assert.equal(el3._classes.has(tok), true, `_classes has ${JSON.stringify(tok)}`);
  }
  assert.doesNotThrow(() => cl3.add('z\u00A0q'));
  assert.equal(cl3.contains('z\u00A0q'), true);
  assert.equal(cl3.contains('z'), false);

  const el4 = new UINode('div');
  const cl4 = createGuardedClassList(el4);
  setAttributeGuarded(el4, 'class', 'a\u00A0b');
  assert.deepEqual(Array.from(el4._classes), ['a\u00A0b']);
  assert.equal(cl4.contains('a\u00A0b'), true);
  assert.equal(el4.classList.contains('a\u00A0b'), true);
  setAttributeGuarded(el4, 'class', 'a\vb');
  assert.deepEqual(Array.from(el4._classes), ['a\vb']);
  setAttributeGuarded(el4, 'class', 'a b c');
  assert.deepEqual(Array.from(el4._classes), ['a', 'b', 'c']);
  assert.equal('class' in el4.attrs, false, 'D-CL-01 _classes storage convention unchanged');
});

test('R2 P2-1 (real UINode): native path keeps _computed, RULE_CANDIDATE_CACHE, dirty flags and TreeMutationObserver consistent', async (t) => {
  const tree = await loadTreeModule;
  if (!tree) return t.skip('typora-wt-audit baseline not available');
  const { UINode, setActiveRules, layoutStyleOf, TreeMutationObserver, takeInvalidations } = tree;

  setActiveRules([
    { selector: '.narrow', style: { width: '40px' } },
    { selector: '.wide', style: { width: '300px' } },
    { selector: '.on', style: { width: '123px' } },
  ]);
  t.after(() => setActiveRules([]));

  // Same-count class swap with native default ctx still updates cascade & computed cache.
  const el = new UINode('div');
  el._classes = new Set(['narrow']);
  assert.equal(String(layoutStyleOf(el).width), '40px');
  tree.candidateRulesForNode(el);
  setAttributeGuarded(el, 'class', 'wide');
  assert.deepEqual(Array.from(el._classes), ['wide']);
  assert.equal(String(layoutStyleOf(el).width), '300px');

  // NBSP token coexists with layout-affecting class changes and survives add/remove/replace.
  const el2 = new UINode('div');
  const cl2 = createGuardedClassList(el2);
  setAttributeGuarded(el2, 'class', 'narrow \u00A0');
  assert.equal(String(layoutStyleOf(el2).width), '40px');
  assert.equal(tree.candidateRulesForNode(el2).some((r) => r.selector === '.narrow'), true);

  // Reference record count of ONE native host ClassList.value assignment on identical token sets.
  // Note: host ClassList.value setter (tree.js:923-925) emits 1 {property:'class'} record plus
  // 1 {property:'layout'} record when previous/next contains LAYOUT_CLASSES tokens (e.g. width).
  function nativeValueRecords(initTokens, nextVal) {
    const n = new UINode('div');
    setAttributeGuarded(n, 'class', initTokens);
    TreeMutationObserver.reset();
    n.classList.value = nextVal;
    return takeInvalidations();
  }

  const refReplace = nativeValueRecords('narrow \u00A0', 'wide \u00A0');
  TreeMutationObserver.reset();
  if (typeof el2.clearDirty === 'function') el2.clearDirty();
  cl2.replace('narrow', 'wide');
  assert.deepEqual(Array.from(el2._classes), ['wide', '\u00A0']);
  assert.equal(el2.classList.contains('\u00A0'), true);
  assert.equal(String(layoutStyleOf(el2).width), '300px');
  assert.ok(el2.dirty.style === true || el2.dirty.paint === true, 'host dirty flags set after native class replace');
  assert.equal(TreeMutationObserver.pending, refReplace.length, 'native replace emits same record count as ONE host classList.value write');
  const batch1 = takeInvalidations();
  assert.equal(batch1.length, refReplace.length, 'takeInvalidations matches single native value write');
  assert.equal(batch1.filter((r) => r.property === 'class').length, 1, 'exactly one class style record (no remove+add duplicate class records)');

  const refAdd = nativeValueRecords('wide \u00A0', 'wide \u00A0 on');
  TreeMutationObserver.reset();
  cl2.add('on');
  assert.equal(String(layoutStyleOf(el2).width), '123px');
  assert.equal(cl2.contains('\u00A0'), true);
  assert.equal(TreeMutationObserver.pending, refAdd.length, 'native add emits same record count as ONE host classList.value write');
  assert.equal(takeInvalidations().filter((r) => r.property === 'class').length, 1);

  const refRemove = nativeValueRecords('wide \u00A0 on', 'wide \u00A0');
  TreeMutationObserver.reset();
  cl2.remove('on');
  assert.equal(String(layoutStyleOf(el2).width), '300px');
  assert.equal(cl2.contains('\u00A0'), true);
  assert.equal(TreeMutationObserver.pending, refRemove.length, 'native remove emits same record count as ONE host classList.value write');
  assert.equal(takeInvalidations().filter((r) => r.property === 'class').length, 1);

  const refClear = nativeValueRecords('wide \u00A0', '');
  TreeMutationObserver.reset();
  removeAttributeGuarded(el2, 'class');
  assert.deepEqual(Array.from(el2._classes), []);
  assert.equal(el2.classList.length, 0);
  assert.equal(TreeMutationObserver.pending, refClear.length, 'native removeAttribute class emits same record count as ONE host classList.value write');
  assert.equal(takeInvalidations().filter((r) => r.property === 'class').length, 1);
});

test('R3 P2-1 + P2-2 (real UINode): order-only and token changes emit exactly 1 TreeMutationObserver record with no stale _computed', async (t) => {
  const tree = await loadTreeModule;
  if (!tree) return t.skip('typora-wt-audit baseline not available');
  const { UINode, setActiveRules, layoutStyleOf, TreeMutationObserver, takeInvalidations } = tree;

  // Host ClassList.value setter verified from live instance: setter source uses split(/\s+/)
  // once, assigns _classes once, calls recordStyleMutation + markDirty (with _pendingAutoStyleSkip).
  assert.equal(typeof UINode.prototype, 'object');
  const el = new UINode('div');
  assert.equal(el.classList.constructor && el.classList.constructor.name, 'ClassList');

  // 1) [class="b a"] order-only 'a b' -> 'b a' must invalidate _computed and emit 1 record.
  setActiveRules([
    { selector: '[class="b a"]', style: { width: '123px' } },
    { selector: '.c', style: { width: '77px' } },
  ]);
  t.after(() => setActiveRules([]));

  setAttributeGuarded(el, 'class', 'a b');
  assert.equal(layoutStyleOf(el).width, undefined, 'before order-only, [class="b a"] does not match and _computed caches undefined width');
  tree.candidateRulesForNode(el);
  TreeMutationObserver.reset();
  const ro = setAttributeGuarded(el, 'class', 'b a');
  assert.equal(ro.changed, true);
  assert.equal(layoutStyleOf(el).width, '123px', 'order-only setAttribute updates [class="b a"] match immediately');
  assert.equal(el.getAttribute('class'), 'b a');
  assert.equal(TreeMutationObserver.pending, 1, 'order-only emits exactly 1 TreeMutationObserver record');
  assert.equal(takeInvalidations().length, 1, 'takeInvalidations() returns 1 record after order-only');

  // 2) Four exact single-record cases with non-layout CSS rules active (so LAYOUT_CLASSES is
  // empty, matching host ClassList.value baseline of 1 record): replace('a','z'),
  // setAttribute('c') from 'b', order-only 'a b' -> 'b a', replace('a', '\u00A0').
  setActiveRules([
    { selector: '.c', style: { color: 'red' } },
    { selector: '.z', style: { color: 'blue' } },
  ]);
  const cases = [
    {
      name: "replace('a','z') on 'a b'",
      init: 'a b',
      run: (node, cl) => cl.replace('a', 'z'),
      expectedTokens: ['z', 'b'],
    },
    {
      name: "setAttribute('class','c') from 'b'",
      init: 'b',
      run: (node) => setAttributeGuarded(node, 'class', 'c'),
      expectedTokens: ['c'],
    },
    {
      name: "order-only 'a b' -> 'b a'",
      init: 'a b',
      run: (node) => setAttributeGuarded(node, 'class', 'b a'),
      expectedTokens: ['b', 'a'],
    },
    {
      name: "replace('a','\\u00A0') on 'a b c'",
      init: 'a b c',
      run: (node, cl) => cl.replace('a', '\u00A0'),
      expectedTokens: ['\u00A0', 'b', 'c'],
    },
  ];

  for (const c of cases) {
    const node = new UINode('div');
    setAttributeGuarded(node, 'class', c.init);
    const cl = createGuardedClassList(node);
    TreeMutationObserver.reset();
    c.run(node, cl);
    assert.deepEqual(Array.from(node._classes), c.expectedTokens, `${c.name}: exact tokens`);
    assert.deepEqual(Array.from(node.classList), c.expectedTokens, `${c.name}: host classList tokens unfragmented`);
    assert.equal(TreeMutationObserver.pending, 1, `${c.name}: TreeMutationObserver.pending === 1`);
    const records = takeInvalidations();
    assert.equal(records.length, 1, `${c.name}: takeInvalidations().length === 1`);
    assert.equal(records[0].kind, 'style');
  }

  // Bridge ctx.recordMutation on non-native path also fires exactly once with oldValue = pre-op class string.
  const nPure = { tagName: 'DIV', nodeType: 1, attrs: {}, _classes: new Set(['a', 'b']), _children: [], style: { _values: {} } };
  const moRecs = [];
  let markDirtyCount = 0;
  const ctx = {
    useNativeDomMethods: false,
    deferDomEffectsToBridge: true,
    recordMutation(n, m) { moRecs.push(m); },
    markDirty() { markDirtyCount += 1; },
  };
  const rOrder = setAttributeGuarded(nPure, 'class', 'b a', ctx);
  assert.equal(rOrder.changed, true);
  assert.equal(moRecs.length, 1, 'non-native order-only calls ctx.recordMutation exactly once');
  assert.equal(moRecs[0].oldValue, 'a b', 'ctx.recordMutation oldValue is pre-op class string');
  assert.equal(markDirtyCount, 1, 'non-native order-only triggers dirty hook once');
});

// ===========================================================================
// R2 P2-2 + P2-3: dataset DOMStringMap mapping & ASCII-only attribute lowercase
// ===========================================================================

test('R2 P2-2: dataset dedicated DOMStringMap mapping handles -- keys and hyphen round-trips (Chromium 140 verified)', () => {
  // [dataset key, expected attribute name] — attrNames measured on Chromium 140.0.7339.16.
  const setCases = [
    ['--A', 'data----a'],
    ['---A', 'data-----a'],
    ['--1', 'data---1'],
    ['--É', 'data---É'],
    ['-A', 'data---a'],
    ['--', 'data---'],
    ['-', 'data--'],
    ['', 'data-'],
    ['foo-1', 'data-foo-1'],
    ['foo-Bar', 'data-foo--bar'],
    ['data-1', 'data-data-1'],
    ['É', 'data-É'],
    ['Ü', 'data-Ü'],
    ['AÜb', 'data--aÜb'],
    ['fooÉ', 'data-fooÉ'],
    ['fooÜBar', 'data-fooÜ-bar'],
    ['foo_-', 'data-foo_-'],
  ];

  for (const [prop, attrName] of setCases) {
    const node = makeNode('div');
    const ds = createDataset(node);
    ds[prop] = 'v1';
    assert.deepEqual(Object.keys(node.attrs), [attrName], `ds[${JSON.stringify(prop)}] writes ${attrName}`);
    assert.equal(node.attrs[attrName], 'v1');
    assert.equal(ds[prop], 'v1', `get back ds[${JSON.stringify(prop)}]`);
    assert.equal(prop in ds, true, `${JSON.stringify(prop)} in ds`);
    assert.deepEqual(Object.keys(ds), [prop], `Object.keys(ds) for ${JSON.stringify(prop)}`);
    assert.deepEqual(Object.getOwnPropertyNames(ds), [prop], `getOwnPropertyNames(ds) for ${JSON.stringify(prop)}`);
    assert.deepEqual(JSON.parse(JSON.stringify(ds)), { [prop]: 'v1' }, `JSON round-trip for ${JSON.stringify(prop)}`);
    const desc = Object.getOwnPropertyDescriptor(ds, prop);
    assert.ok(desc, `descriptor exists for ${JSON.stringify(prop)}`);
    assert.equal(desc.value, 'v1');
    assert.equal(desc.enumerable, true);
    assert.equal(desc.configurable, true);
    assert.equal(desc.writable, true);

    assert.equal(delete ds[prop], true);
    assert.equal(ds[prop], undefined);
    assert.equal(prop in ds, false);
    assert.deepEqual(Object.keys(ds), []);
    assert.equal(hasOwnAttr(node, attrName), false, `${attrName} removed on delete`);
  }

  // defineProperty also writes via the same mapping.
  const nDef = makeNode('div');
  const dsDef = createDataset(nDef);
  Object.defineProperty(dsDef, '--A', { value: 'd1', configurable: true, enumerable: true, writable: true });
  assert.equal(nDef.attrs['data----a'], 'd1');
  assert.equal(dsDef['--A'], 'd1');
  assert.deepEqual(Object.keys(dsDef), ['--A']);

  // Invalid /-[a-z]/ keys still throw SyntaxError with zero writes.
  for (const bad of ['-a', 'data-foo', 'foo-bar', '--aB']) {
    const node = makeNode('div');
    const ds = createDataset(node);
    assert.throws(() => { ds[bad] = 'v'; }, (e) => e && e.name === 'SyntaxError');
    assert.throws(() => Object.defineProperty(ds, bad, { value: 'v' }), (e) => e && e.name === 'SyntaxError');
    assert.deepEqual(node.attrs, {});
    assert.equal(ds[bad], undefined);
    assert.equal(bad in ds, false);
    assert.deepEqual(Object.keys(ds), []);
  }
});

test('R2 P2-2 + P2-3: external data-* attributes map to exact Chromium 140 Object.keys / in / get truth table', () => {
  const attrNames = [
    'data---a-b', 'data--1', 'data----a', 'data-foo-1', 'data-foo--bar', 'data-', 'data-É',
    'data---a', 'data------a', 'data-foo-', 'data--', 'data-foo-É', 'data-foo-1bar',
    'data-foo--Bar', 'data-a-b', 'data--a', 'data-a--b', 'data-É-a', 'data-foo-bar', 'data-Foo',
  ];

  // Single-attribute truth table (keys measured on Chromium 140).
  const expectedSingleKeys = {
    'data---a-b': ['-AB'],
    'data--1': ['-1'],
    'data----a': ['--A'],
    'data-foo-1': ['foo-1'],
    'data-foo--bar': ['foo-Bar'],
    'data-': [''],
    'data-É': ['É'],
    'data---a': ['-A'],
    'data------a': ['----A'],
    'data-foo-': ['foo-'],
    'data--': ['-'],
    'data-foo-É': ['foo-É'],
    'data-foo-1bar': ['foo-1bar'],
    'data-foo--Bar': ['foo-Bar'],
    'data-a-b': ['aB'],
    'data--a': ['A'],
    'data-a--b': ['a-B'],
    'data-É-a': ['ÉA'],
    'data-foo-bar': ['fooBar'],
    'data-Foo': ['foo'],
  };

  for (const an of attrNames) {
    const node = makeNode('div');
    const ds = createDataset(node);
    setAttributeGuarded(node, an, 'V');
    const expectedKeys = expectedSingleKeys[an];
    assert.deepEqual(Object.keys(ds), expectedKeys, `Object.keys for ${an}`);
    assert.deepEqual(Object.getOwnPropertyNames(ds), expectedKeys, `getOwnPropertyNames for ${an}`);
    for (const k of expectedKeys) {
      assert.equal(k in ds, true, `${JSON.stringify(k)} in ds for ${an}`);
      assert.equal(ds[k], 'V', `ds[${JSON.stringify(k)}] for ${an}`);
      assert.ok(Object.getOwnPropertyDescriptor(ds, k));
    }
  }

  // Spot-check non-exposed spellings from probe propChecks (no accidental key exposure).
  const nSpot = makeNode('div');
  setAttributeGuarded(nSpot, 'data-foo--bar', 'V');
  const dsSpot = createDataset(nSpot);
  assert.equal(dsSpot['foo-Bar'], 'V');
  assert.equal(dsSpot['foo--bar'], undefined, 'suffix --bar already maps to foo-Bar, not foo--bar');
  assert.equal('foo--bar' in dsSpot, false);

  // Combined attribute truth table: exact 19 keys and JSON from Chromium 140 probe.
  const allNode = makeNode('div');
  for (const an of attrNames) setAttributeGuarded(allNode, an, 'v:' + an);
  const allDs = createDataset(allNode);
  const chromeAllKeys = [
    '-AB', '-1', '--A', 'foo-1', 'foo-Bar', '', 'É', '-A', '----A', 'foo-', '-',
    'foo-É', 'foo-1bar', 'aB', 'A', 'a-B', 'ÉA', 'fooBar', 'foo',
  ];
  assert.deepEqual(Object.keys(allDs), chromeAllKeys);
  assert.equal(JSON.stringify(allDs), '{"-AB":"v:data---a-b","-1":"v:data--1","--A":"v:data----a","foo-1":"v:data-foo-1","foo-Bar":"v:data-foo--Bar","":"v:data-","É":"v:data-É","-A":"v:data---a","----A":"v:data------a","foo-":"v:data-foo-","-":"v:data--","foo-É":"v:data-foo-É","foo-1bar":"v:data-foo-1bar","aB":"v:data-a-b","A":"v:data--a","a-B":"v:data-a--b","ÉA":"v:data-É-a","fooBar":"v:data-foo-bar","foo":"v:data-Foo"}');
});

test('R2 P2-3: attribute names lowercase ASCII-only (É stays É), dataset traps symmetric via attrKeyFor, SVG preserves case', () => {
  const node = makeNode('div');
  setAttributeGuarded(node, 'data-É', 'x');
  setAttributeGuarded(node, 'DATA-ABC', 'y');
  setAttributeGuarded(node, 'TITLE-É', 'z');
  assert.equal(node.attrs['data-É'], 'x');
  assert.equal(node.attrs['data-é'], undefined);
  assert.equal(node.attrs['data-abc'], 'y');
  assert.equal(node.attrs['title-É'], 'z');

  assert.equal(attrKeyFor(node, 'data-É'), 'data-É');
  assert.equal(attrKeyFor(node, 'DATA-ABC'), 'data-abc');
  assert.equal(normalizeAttrName(node, 'DATA-É'), 'data-É');

  const ds = createDataset(node);
  assert.equal(ds['É'], 'x');
  assert.equal(ds['é'], undefined, 'ds[é] does not read data-É');
  assert.equal('É' in ds, true);
  assert.equal('é' in ds, false);
  assert.deepEqual(Object.keys(ds), ['É', 'abc']);

  // dataset set('É') then get/has/delete all symmetric on data-É (not data-é).
  const n2 = makeNode('div');
  const ds2 = createDataset(n2);
  ds2['É'] = 'v1';
  assert.deepEqual(Object.keys(n2.attrs), ['data-É']);
  assert.equal(ds2['É'], 'v1');
  assert.equal(ds2['é'], undefined);
  assert.equal('É' in ds2, true);
  assert.equal('é' in ds2, false);
  assert.deepEqual(Object.keys(ds2), ['É']);
  assert.equal(delete ds2['É'], true);
  assert.deepEqual(Object.keys(n2.attrs), []);

  // SVG nodes keep case-preserving attrKeyFor.
  const svg = { tagName: 'svg', namespaceURI: 'http://www.w3.org/2000/svg', attrs: {}, _classes: new Set(), nodeType: 1 };
  assert.equal(attrKeyFor(svg, 'data-É'), 'data-É');
  assert.equal(attrKeyFor(svg, 'DATA-ABC'), 'DATA-ABC');
  const dsSvg = createDataset(svg);
  dsSvg.fooBar = 's1';
  assert.equal(svg.attrs['data-foo-bar'], 's1');
  assert.equal(dsSvg.fooBar, 's1');
});

test('R2 P2-3 (real UINode): setAttribute(data-É) getAttribute/dataset round-trip matches Chromium 140', async (t) => {
  const tree = await loadTreeModule;
  if (!tree) return t.skip('typora-wt-audit baseline not available');
  const { UINode } = tree;
  const el = new UINode('div');
  setAttributeGuarded(el, 'data-É', 'x');
  setAttributeGuarded(el, 'data-Ü', 'u');
  assert.equal(el.getAttribute('data-É'), 'x');
  assert.equal(el.getAttribute('data-é'), undefined, 'typo getAttribute returns undefined for missing attr (Chrome null)');
  assert.equal(el.hasAttribute('data-É'), true);
  const ds = createDataset(el);
  assert.equal(ds['É'], 'x');
  assert.equal(ds['Ü'], 'u');
  assert.equal(ds['é'], undefined);
  assert.deepEqual(Object.keys(ds), ['É', 'Ü']);
  ds['AÜb'] = 'z';
  assert.equal(ds['AÜb'], 'z');
  assert.equal(el.getAttribute('data--aÜb'), 'z');
});

// ===========================================================================
// R2 P2-4: boolean attributes update string value on second different write
// ===========================================================================

test('R2 P2-4: boolean attributes update attrs/outerHTML on different second value and still short-circuit same value', () => {
  const trackingCtx = () => {
    const dirty = [];
    const mutations = [];
    return {
      dirty,
      mutations,
      markDirty(n, kind, detail) { dirty.push({ kind, detail }); },
      recordMutation(n, m) { mutations.push(m); },
    };
  };

  // disabled on button: 'false' -> '' -> 'false' -> 'false' (last one same-value noop)
  const btn = makeNode('button');
  const ctx = trackingCtx();
  assert.equal(setAttributeGuarded(btn, 'disabled', 'false', ctx).changed, true);
  assert.equal(serializeNodeOuter(btn), '<button disabled="false"></button>');

  const r2 = setAttributeGuarded(btn, 'disabled', '', ctx);
  assert.equal(r2.changed, true);
  assert.equal(btn.attrs.disabled, '');
  assert.equal(hasOwnAttr(btn, 'disabled'), true);
  assert.equal(btn.disabled, true, 'IDL disabled boolean reflects presence even for empty string');
  assert.equal(serializeNodeOuter(btn), '<button disabled=""></button>');

  assert.equal(setAttributeGuarded(btn, 'disabled', 'false', ctx).changed, true);
  assert.equal(btn.attrs.disabled, 'false');
  assert.equal(serializeNodeOuter(btn), '<button disabled="false"></button>');

  const dirtyBeforeSame = ctx.dirty.length;
  const moBeforeSame = ctx.mutations.length;
  const rSame = setAttributeGuarded(btn, 'disabled', 'false', ctx);
  assert.equal(rSame.changed, false);
  assert.equal(rSame.dirty, 'none');
  assert.equal(rSame.reason, 'same-value');
  assert.equal(ctx.dirty.length, dirtyBeforeSame, 'D-ATTR-01 same-value boolean write marks no dirty');
  assert.equal(ctx.mutations.length, moBeforeSame, 'D-ATTR-01 same-value boolean write emits no mutation record');

  // Other boolean attributes: hidden, checked, readonly, required, multiple, selected
  const cases = [
    ['hidden', 'false', 'true', 'div'],
    ['checked', 'false', 'checked', 'input'],
    ['readonly', 'false', '', 'input'],
    ['required', 'false', '', 'input'],
    ['multiple', 'false', '', 'select'],
    ['selected', 'false', 'selected', 'option'],
  ];
  for (const [name, v1, v2, tag] of cases) {
    const n = makeNode(tag);
    setAttributeGuarded(n, name, v1);
    assert.equal(n.attrs[name], v1);
    assert.equal(setAttributeGuarded(n, name, v2).changed, true, `${name} ${v1}->${v2} changed`);
    assert.equal(n.attrs[name], v2, `${name} attrs updated to latest string`);
    assert.equal(hasOwnAttr(n, name), true, `${name} presence kept`);
    assert.ok(serializeNodeOuter(n).includes(`${name}="${v2}"`), `outerHTML has ${name}="${v2}"`);
    const again = setAttributeGuarded(n, name, v2);
    assert.equal(again.changed, false, `${name} same-value write still short-circuits`);
    assert.equal(again.dirty, 'none');

    removeAttributeGuarded(n, name);
    assert.equal(hasOwnAttr(n, name), false);
    assert.equal(n.attrs[name], undefined);
  }
});

test('R2 P2-4 (real UINode): boolean attribute second different setAttribute updates getAttribute and keeps presence IDL', async (t) => {
  const tree = await loadTreeModule;
  if (!tree) return t.skip('typora-wt-audit baseline not available');
  const { UINode } = tree;

  const btn = new UINode('button');
  setAttributeGuarded(btn, 'disabled', 'false');
  assert.equal(btn.getAttribute('disabled'), 'false');
  assert.equal(btn.disabled, true);

  setAttributeGuarded(btn, 'disabled', '');
  assert.equal(btn.getAttribute('disabled'), '');
  assert.equal(btn.hasAttribute('disabled'), true);
  assert.equal(btn.disabled, true);

  setAttributeGuarded(btn, 'disabled', 'false');
  assert.equal(btn.getAttribute('disabled'), 'false');
  assert.equal(btn.disabled, true);

  let moCount = 0;
  const ctx = { recordMutation() { moCount += 1; }, markDirty() {} };
  setAttributeGuarded(btn, 'disabled', 'false', ctx);
  assert.equal(moCount, 0, 'same-value boolean write on real UINode records no mutation via ctx');

  const inp = new UINode('input');
  inp.attrs.type = 'checkbox';
  setAttributeGuarded(inp, 'checked', 'false');
  assert.equal(inp.getAttribute('checked'), 'false');
  setAttributeGuarded(inp, 'checked', 'checked');
  assert.equal(inp.getAttribute('checked'), 'checked');
  assert.equal(inp.hasAttribute('checked'), true);
  assert.equal(inp.attrs.checked, 'checked', 'HTML checked attribute string preserved; IDL checked untouched');
});

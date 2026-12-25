import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  setAttributeGuarded,
  removeAttributeGuarded,
  createDataset,
  createGuardedClassList,
} from '../../src/dom-bridge/value-guards.mjs';
import {
  makeInnerHTMLInterceptor,
} from '../../src/dom-bridge/innerhtml-bridge.mjs';
import {
  addEventListenerW3C,
  removeEventListenerW3C,
  dispatchEventW3C,
  createEventTargetNode,
  AT_TARGET,
  CAPTURING_PHASE,
  BUBBLING_PHASE,
} from '../../src/dom-bridge/events.mjs';
import { executePlanOnBackend } from '../../tools/dom-p0-verify/plan-executor.mjs';
import { createBridgeBackend } from '../../tools/dom-p0-verify/bridge-backends.mjs';
import { compareTraces } from '../../tools/dom-p0-verify/normalizer.mjs';
import { parseTemplate } from '../../src/reconcile/skeleton.mjs';
import { planReconcile } from '../../src/reconcile/reconcile.mjs';

const AUDIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const RESULTS_JSON_PATH = path.join(AUDIT_ROOT, 'reports', 'dom-p0', 'dom-p0-results.json');

function makeChain(tags) {
  const nodes = tags.map((t) => createEventTargetNode(t));
  for (let i = 1; i < nodes.length; i += 1) {
    nodes[i - 1]._children.push(nodes[i]);
    nodes[i].parentElement = nodes[i - 1];
    nodes[i].parentNode = nodes[i - 1];
  }
  return { nodes, target: nodes[nodes.length - 1] };
}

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
// Fix 1: D-DS-01 dataset DOMStringMap key validation (SyntaxError on /-[a-z]/)
// ===========================================================================

test('P0-D-DS-01: dataset set/defineProperty reject /-[a-z]/ keys with SyntaxError and never write attrs', () => {
  const node = makeNode('div');
  const ds = createDataset(node);

  for (const badKey of ['foo-bar', 'data-foo', '-foo', '--aB']) {
    assert.throws(() => { ds[badKey] = '1'; }, (err) => err && err.name === 'SyntaxError', `${badKey} set must throw SyntaxError`);
    assert.throws(() => { Object.defineProperty(ds, badKey, { value: '1', configurable: true, enumerable: true, writable: true }); }, (err) => err && err.name === 'SyntaxError', `${badKey} defineProperty must throw SyntaxError`);
  }
  assert.deepEqual(node.attrs, {}, 'no attribute may be written when an invalid key is rejected');
  assert.deepEqual(Object.keys(ds), []);

  // camelCase is still valid and maps to kebab-case data-* attributes.
  ds.fooBar = 'ok';
  ds.cardId = 42;
  assert.equal(node.attrs['data-foo-bar'], 'ok');
  assert.equal(node.attrs['data-card-id'], '42');
  assert.equal(ds.fooBar, 'ok');

  // get / has / delete on /-[a-z]/ keys never create or delete attributes and do not throw.
  assert.equal(ds['data-foo-bar'], undefined);
  assert.equal(ds['foo-bar'], undefined);
  assert.equal('data-foo' in ds, false);
  assert.equal('foo-bar' in ds, false);
  assert.equal(delete ds['foo-bar'], true);
  assert.equal(delete ds['data-foo-bar'], true);
  assert.equal(ds.fooBar, 'ok', 'unrelated camelCase entry untouched');

  // defineProperty on a valid camelCase key still writes its value.
  Object.defineProperty(ds, 'bazQux', { value: 7, configurable: true, enumerable: true, writable: true });
  assert.equal(node.attrs['data-baz-qux'], '7');
  assert.equal(ds.bazQux, '7');
});

test('P0-D-DS-01 (P2-3): dataset allows non-/-[a-z]/ hyphens (foo-1, foo-Bar, foo_-, foo-, -, -1, \'\') matching Chromium 140', () => {
  const node = makeNode('div');
  const ds = createDataset(node);

  const allowed = [
    ['foo-1', 'data-foo-1'],
    ['foo-Bar', 'data-foo--bar'],
    ['foo_-', 'data-foo_-'],
    ['foo-', 'data-foo-'],
    ['-', 'data--'],
    ['-1', 'data--1'],
    ['', 'data-'],
  ];
  for (const [key, attrName] of allowed) {
    ds[key] = 'val:' + key;
    assert.equal(node.attrs[attrName], 'val:' + key, `${key} -> ${attrName}`);
    assert.equal(ds[key], 'val:' + key);
    assert.equal(key in ds, true);
    assert.deepEqual(Object.keys(ds).sort(), Object.keys(node.attrs).filter((a) => a.startsWith('data-')).map((a) => {
      let s = a.slice(5);
      return s.replace(/-([a-z])/g, (_m, ch) => ch.toUpperCase());
    }).sort(), 'ownKeys round-trips all allowed dataset keys');
  }

  // External setAttribute('data-foo-1', ...) is visible through dataset['foo-1'] and ownKeys.
  const n2 = makeNode('div');
  const ds2 = createDataset(n2);
  setAttributeGuarded(n2, 'data-foo-1', 'x');
  setAttributeGuarded(n2, 'data-foo--bar', 'y');
  assert.equal(ds2['foo-1'], 'x');
  assert.equal('foo-1' in ds2, true);
  assert.equal(ds2['foo-Bar'], 'y');
  assert.deepEqual(Object.keys(ds2).sort(), ['foo-1', 'foo-Bar']);

  // Symbols never throw or create data-* attributes.
  assert.equal(ds[Symbol.toStringTag], 'DOMStringMap');
  assert.throws(() => { ds[Symbol('s')] = '1'; }, TypeError, 'assigning symbol key returns false in strict mode -> TypeError (never creates data-* attr)');
});

// ===========================================================================
// Fix 2: D-CL-02 DOMTokenList validation, atomicity, toggle return value
// ===========================================================================

test('P0-D-CL-02: empty string throws SyntaxError and ASCII whitespace throws InvalidCharacterError (NBSP allowed)', () => {
  const node = makeNode('div');
  const cl = createGuardedClassList(node);

  assert.throws(() => cl.add(''), (e) => e && e.name === 'SyntaxError');
  assert.throws(() => cl.remove(''), (e) => e && e.name === 'SyntaxError');
  assert.throws(() => cl.toggle(''), (e) => e && e.name === 'SyntaxError');
  assert.throws(() => cl.replace('', 'a'), (e) => e && e.name === 'SyntaxError');
  assert.throws(() => cl.replace('a', ''), (e) => e && e.name === 'SyntaxError');

  for (const ws of ['\t', '\n', '\f', '\r', ' ']) {
    assert.throws(() => cl.add(ws), (e) => e && e.name === 'InvalidCharacterError', `tab/space char ${JSON.stringify(ws)} -> InvalidCharacterError`);
    assert.throws(() => cl.toggle('a' + ws), (e) => e && e.name === 'InvalidCharacterError');
  }

  // NBSP (\u00A0) is NOT ASCII whitespace and is a valid DOMTokenList token.
  assert.doesNotThrow(() => cl.add('a\u00A0b'));
  assert.equal(cl.contains('a\u00A0b'), true);

  // tokens with internal tabs/newlines rejected on remove/replace too
  assert.throws(() => cl.remove('a\u00A0b\nc'), (e) => e && e.name === 'InvalidCharacterError');
  assert.throws(() => cl.replace('a\u00A0b', 'x y'), (e) => e && e.name === 'InvalidCharacterError');
});

test('P0-D-CL-02: add/remove/replace are all-or-nothing when any argument token is invalid', () => {
  const node = makeNode('div');
  const cl = createGuardedClassList(node);

  assert.throws(() => cl.add('ok1', 'a b', 'ok2'), (e) => e && e.name === 'InvalidCharacterError');
  assert.deepEqual(Array.from(node._classes), [], 'ok1 must not be added when ok2/a b is invalid');
  assert.equal('class' in node.attrs, false);

  cl.add('keep1', 'keep2');
  const beforeClasses = Array.from(node._classes);
  assert.throws(() => cl.add('newGood', ''), (e) => e && e.name === 'SyntaxError');
  assert.deepEqual(Array.from(node._classes), beforeClasses);

  assert.throws(() => cl.remove('keep1', 'bad token'), (e) => e && e.name === 'InvalidCharacterError');
  assert.deepEqual(Array.from(node._classes), beforeClasses, 'remove must not delete keep1 when second token is invalid');

  assert.throws(() => cl.replace('keep1', ''), (e) => e && e.name === 'SyntaxError');
  assert.throws(() => cl.replace('keep1', 'two tokens'), (e) => e && e.name === 'InvalidCharacterError');
  assert.deepEqual(Array.from(node._classes), beforeClasses, 'replace must be atomic');

  assert.throws(() => cl.toggle('keep1 bad', true), (e) => e && e.name === 'InvalidCharacterError');
  assert.throws(() => cl.toggle('', false), (e) => e && e.name === 'SyntaxError');
  assert.deepEqual(Array.from(node._classes), beforeClasses, 'failed toggle never changes classes');
});

test('P0-D-CL-02: toggle returns post-state boolean and replace preserves token position', () => {
  const node = makeNode('div');
  const cl = createGuardedClassList(node);

  assert.equal(cl.toggle('a'), true);
  assert.equal(cl.toggle('a'), false);
  assert.equal(cl.toggle('a', true), true);
  assert.equal(cl.toggle('a', true), true);
  assert.equal(cl.contains('a'), true);
  assert.equal(cl.toggle('a', false), false);
  assert.equal(cl.toggle('a', false), false);
  assert.equal(cl.contains('a'), false);
  assert.equal(cl.toggle('a', 1), true);
  assert.equal(cl.toggle('a', 0), false);

  // Coerces non-string tokens to strings like DOMString conversion.
  assert.equal(cl.toggle(123), true);
  assert.equal(cl.contains('123'), true);

  cl.remove('a', '123');
  cl.add('b', 'a', 'c');
  assert.equal(cl.replace('a', 'z'), true, 'replace in place');
  assert.deepEqual(Array.from(node._classes), ['b', 'z', 'c'], 'replace puts new token at old token position');

  assert.equal(cl.replace('missing', 'other'), false);
  assert.deepEqual(Array.from(node._classes), ['b', 'z', 'c']);

  assert.equal(cl.replace('z', 'c'), true, 'replace with existing token dedups');
  assert.deepEqual(Array.from(node._classes), ['b', 'c']);
});

test('P0-D-CL-02 (P2-2): classList.replace is in-place replace + first-occurrence dedup (Chromium 140 verified)', () => {
  const cases = [
    // [initial tokens, oldToken, newToken, returnValue, expected tokens]
    [['a', 'b', 'c'], 'a', 'c', true, ['c', 'b']],
    [['b', 'a', 'c'], 'a', 'b', true, ['b', 'c']],
    [['a', 'b', 'c'], 'a', 'b', true, ['b', 'c']],
    [['a', 'b'], 'a', 'a', true, ['a', 'b']],
    [['absent'], 'missing', 'x', false, ['absent']],
    [['a', 'b', 'a', 'c'], 'a', 'c', true, ['c', 'b']], // set dedups a upfront; a b c -> c b c -> c b
  ];
  for (const [init, oldTok, newTok, expectedRet, expectedTokens] of cases) {
    const node = makeNode('div');
    const cl = createGuardedClassList(node);
    cl.add(...init);
    const ret = cl.replace(oldTok, newTok);
    assert.equal(ret, expectedRet, `replace(${oldTok}, ${newTok}) on ${init.join(' ')}`);
    assert.deepEqual(Array.from(node._classes), expectedTokens, `tokens after replace(${oldTok}, ${newTok}) on ${init.join(' ')}`);
  }
});

// ===========================================================================
// Fix 3: D-ATTR-02 boolean attribute literal string preservation
// ===========================================================================

test('P0-D-ATTR-02: disabled stores raw string while boolean state uses presence and removeAttribute clears', () => {
  const node = makeNode('div');
  assert.equal(setAttributeGuarded(node, 'disabled', 'false').changed, true);
  assert.equal(node.attrs.disabled, 'false');
  assert.equal(String(node.attrs.disabled), 'false');
  assert.equal(node._disabledAttr, true);

  const cb = makeNode('input');
  cb.attrs.type = 'checkbox';
  setAttributeGuarded(cb, 'disabled', '');
  assert.equal(cb.attrs.disabled, '', 'empty string literal preserved in attrs.disabled');
  assert.equal(cb._disabledAttr, true);

  const btn = makeNode('button');
  setAttributeGuarded(btn, 'disabled', 'false');
  assert.equal(btn.attrs.disabled, 'false');
  assert.equal(btn.disabled, true, 'boolean disabled IDL reflects presence, not truthiness of string');

  removeAttributeGuarded(node, 'disabled');
  assert.equal('disabled' in node.attrs, false);
  assert.equal('_disabledAttr' in node, false);

  removeAttributeGuarded(btn, 'disabled');
  assert.equal('disabled' in btn.attrs, false);
  assert.equal(btn.disabled, false);
});

// ===========================================================================
// Fix 4: D-HTML-01 innerHTML CRLF / CR normalization
// ===========================================================================

test('P0-D-HTML-01: innerHTML reconcile normalizes \\r\\n and \\r to \\n while textOnly fast path is unchanged', () => {
  const templateCache = new Map();
  const parsedInputs = [];
  const templateRegistry = {
    lookup(meta) {
      const fp = String(meta.skeletonFingerprint);
      if (!templateCache.has(fp)) {
        parsedInputs.push(fp);
        try {
          templateCache.set(fp, parseTemplate(fp));
        } catch {
          templateCache.set(fp, { fastEligible: false });
        }
      }
      return templateCache.get(fp);
    },
  };

  const el = {
    tagName: 'DIV',
    nodeType: 1,
    attrs: {},
    _classes: new Set(),
    _children: [],
    parentElement: null,
    parentNode: null,
    _text: '',
    textContent: '',
  };

  const bridge = makeInnerHTMLInterceptor({
    templateRegistry,
    reconcileFn: planReconcile,
    reconcileWorksOnVirtual: true,
    reconcileInputMode: 'virtual',
    adapter: {
      nodeFactory: (spec) => {
        if (spec.nodeType === 3 || spec.type === 'text' || spec.tag === '#text') {
          return {
            tagName: '#TEXT', nodeType: 3, _text: String(spec.text || ''), textContent: String(spec.text || ''),
            attrs: {}, _classes: new Set(), _children: [], parentElement: null, parentNode: null,
          };
        }
        return {
          tagName: String(spec.tag || 'div').toUpperCase(), nodeType: 1, attrs: {}, _id: '', _text: '',
          _classes: new Set(spec.classes || []), style: { _values: Object.create(null) },
          _children: [], parentElement: null, parentNode: null,
        };
      },
    },
  });

  // Mixed text + tags with CRLF and lone CR must reach parseTemplate / reconcile normalized.
  const r = bridge(el, '<p>a\r\nb\rc</p>');
  assert.equal(r.handled, true);
  assert.equal(r.kind, 'reconcile');
  assert.ok(parsedInputs.includes('<p>a\nb\nc</p>'), 'registry lookup key is normalized LF string');
  assert.ok(!parsedInputs.some((s) => s.includes('\r')), 'no parseTemplate key contains CR');
  assert.equal(el._children.length, 1);
  assert.equal(el._children[0].tagName, 'P');
  assert.equal(el._children[0]._children[0]._text, 'a\nb\nc');

  // computeKey also normalizes CR identically so cache keys match between computeKey and write.
  const keyA = bridge.computeKey(el, '<p>a\r\nb\rc</p>');
  const keyB = bridge.computeKey(el, '<p>a\nb\nc</p>');
  assert.equal(keyA.skeletonFingerprint, keyB.skeletonFingerprint);

  // Pure-text path still short-circuits to textOnly with 0 reconcile calls.
  parsedInputs.length = 0;
  const rt = bridge(el, 'plain\r\ntext\rend');
  assert.equal(rt.kind, 'textOnly');
  assert.equal(rt.shortCircuited, true);
  assert.equal(el.textContent, 'plain\ntext\nend');
  assert.equal(parsedInputs.length, 0, 'textOnly fast path does not touch templateRegistry/parseTemplate');
});

// ===========================================================================
// Fix 5: D-EVENT-01/02/03 Chromium 140 event dispatch semantics
// ===========================================================================

test('P0-D-EVENT-01: AT_TARGET runs capture group in registration order then bubble group in registration order', () => {
  const { target } = makeChain(['body', 'div', 'span']);
  const log = [];
  const phases = [];
  addEventListenerW3C(target, 't', (e) => { log.push('b1'); phases.push(e.eventPhase); }, false);
  addEventListenerW3C(target, 't', (e) => { log.push('c1'); phases.push(e.eventPhase); }, true);
  addEventListenerW3C(target, 't', (e) => { log.push('b2'); phases.push(e.eventPhase); }, false);
  addEventListenerW3C(target, 't', (e) => { log.push('c2'); phases.push(e.eventPhase); }, true);

  dispatchEventW3C(target, { type: 't', bubbles: true });
  assert.deepEqual(log, ['c1', 'c2', 'b1', 'b2']);
  assert.deepEqual(phases, [AT_TARGET, AT_TARGET, AT_TARGET, AT_TARGET]);
});

test('P0-D-EVENT-01: ancestor CAPTURING_PHASE runs only capture listeners and BUBBLING_PHASE only bubble listeners', () => {
  const { nodes, target } = makeChain(['body', 'section', 'div', 'span']);
  const [body, section, div] = nodes;
  const log = [];
  for (const [name, n] of [['body', body], ['section', section], ['div', div]]) {
    addEventListenerW3C(n, 't', () => log.push(name + '-cap'), true);
    addEventListenerW3C(n, 't', () => log.push(name + '-bub'), false);
  }
  addEventListenerW3C(target, 't', () => log.push('t-bub'), false);
  addEventListenerW3C(target, 't', () => log.push('t-cap'), true);
  dispatchEventW3C(target, { type: 't', bubbles: true });
  assert.deepEqual(log, [
    'body-cap', 'section-cap', 'div-cap',
    't-cap', 't-bub',
    'div-bub', 'section-bub', 'body-bub',
  ]);
});

test('P0-D-EVENT-02: AT_TARGET capture stopPropagation lets later capture run but blocks bubble sub-stage and ancestors', () => {
  const { nodes, target } = makeChain(['body', 'div', 'span']);
  const [body, div] = nodes;
  const log = [];
  addEventListenerW3C(body, 't', () => log.push('body-bub'), false);
  addEventListenerW3C(div, 't', () => log.push('div-bub'), false);

  addEventListenerW3C(target, 't', (e) => { log.push('cap-1'); e.stopPropagation(); }, true);
  addEventListenerW3C(target, 't', () => log.push('cap-2'), true);
  addEventListenerW3C(target, 't', () => log.push('bub-1'), false);
  addEventListenerW3C(target, 't', () => log.push('bub-2'), false);

  dispatchEventW3C(target, { type: 't', bubbles: true });
  assert.deepEqual(log, ['cap-1', 'cap-2']);

  // Bubble sub-stage stopPropagation stops ancestor bubble but lets same-group listeners run.
  const log2 = [];
  const { target: t2 } = makeChain(['body', 'div', 'span']);
  addEventListenerW3C(t2, 't', () => log2.push('t-cap'), true);
  addEventListenerW3C(t2, 't', (e) => { log2.push('t-bub-1'); e.stopPropagation(); }, false);
  addEventListenerW3C(t2, 't', () => log2.push('t-bub-2'), false);
  addEventListenerW3C(t2.parentElement, 't', () => log2.push('div-bub'), false);
  dispatchEventW3C(t2, { type: 't', bubbles: true });
  assert.deepEqual(log2, ['t-cap', 't-bub-1', 't-bub-2']);
});

test('P0-D-EVENT-02: stopImmediatePropagation halts remaining listeners in same sub-stage and all later nodes', () => {
  const { target } = makeChain(['body', 'span']);
  const log = [];
  addEventListenerW3C(target, 't', (e) => { log.push('c1'); e.stopImmediatePropagation(); }, true);
  addEventListenerW3C(target, 't', () => log.push('c2'), true);
  addEventListenerW3C(target, 't', () => log.push('b1'), false);
  dispatchEventW3C(target, { type: 't', bubbles: true });
  assert.deepEqual(log, ['c1']);
});

test('P0-D-EVENT-03: listeners added to unreached ancestor/target fire, listeners added on current node do not', () => {
  // (1) Ancestor A handler adds listener to ancestor B (unreached in bubble) and to target (already processed).
  const { nodes, target } = makeChain(['body', 'div', 'section', 'span']);
  const [body, div, section] = nodes;
  const log = [];

  addEventListenerW3C(body, 'u', () => log.push('body-bub-existing'), false);
  addEventListenerW3C(section, 'u', (e) => {
    log.push('section-bub-1@' + e.eventPhase);
    addEventListenerW3C(body, 'u', () => log.push('body-bub-added-in-section'), false);
    addEventListenerW3C(target, 'u', () => log.push('target-bub-added-after-target'), false);
  }, false);
  addEventListenerW3C(section, 'u', () => log.push('section-bub-2'), false);
  addEventListenerW3C(target, 'u', () => log.push('target-1'), false);

  dispatchEventW3C(target, { type: 'u', bubbles: true });
  assert.deepEqual(log, [
    'target-1',
    'section-bub-1@' + BUBBLING_PHASE,
    'section-bub-2',
    'body-bub-existing',
    'body-bub-added-in-section',
  ]);

  // (2) Target capture group adds bubble listener to same target -> DOES fire in target bubble sub-stage.
  // Verified on Chromium 140.0.7339.16: ['T:cap', 'T:bub1', 'T:addedInTargetCap'] because Blink runs
  // AT_TARGET capture and bubble listener groups as two separate passes with independent snapshots.
  const t2 = createEventTargetNode('button');
  const log2 = [];
  addEventListenerW3C(t2, 'x', () => {
    log2.push('t-cap');
    addEventListenerW3C(t2, 'x', () => log2.push('added-on-target-in-cap'), false);
  }, true);
  addEventListenerW3C(t2, 'x', () => log2.push('t-bub'), false);
  dispatchEventW3C(t2, { type: 'x', bubbles: true });
  assert.deepEqual(log2, ['t-cap', 't-bub', 'added-on-target-in-cap']);

  // Non-bubbling events also run target capture then target bubble sub-stage with independent snapshots.
  const t2nb = createEventTargetNode('button');
  const log2nb = [];
  addEventListenerW3C(t2nb, 'x', () => {
    log2nb.push('t-cap');
    addEventListenerW3C(t2nb, 'x', () => log2nb.push('added-in-cap'), false);
  }, true);
  addEventListenerW3C(t2nb, 'x', () => log2nb.push('t-bub'), false);
  dispatchEventW3C(t2nb, { type: 'x', bubbles: false });
  assert.deepEqual(log2nb, ['t-cap', 't-bub', 'added-in-cap']);

  // (3) Ancestor capture adds listener on current ancestor A -> not called in A's capture visit;
  // added bubble listener on A DOES fire when A's bubble visit starts (Chrome FireEventListeners per phase).
  const { nodes: nodes3, target: target3 } = makeChain(['body', 'div', 'span']);
  const aNode = nodes3[1];
  const log3 = [];
  let addedOnce = false;
  addEventListenerW3C(aNode, 'y', (e) => {
    log3.push(e.eventPhase === CAPTURING_PHASE ? 'a-cap' : 'a-bub');
    if (!addedOnce) {
      addedOnce = true;
      addEventListenerW3C(aNode, 'y', (ev) => log3.push('late-added@' + ev.eventPhase), true);
      addEventListenerW3C(aNode, 'y', (ev) => log3.push('late-bub@' + ev.eventPhase), false);
    }
  }, true);
  addEventListenerW3C(aNode, 'y', () => log3.push('a-bub'), false);
  dispatchEventW3C(target3, { type: 'y', bubbles: true });
  assert.deepEqual(log3, ['a-cap', 'a-bub', 'late-bub@' + BUBBLING_PHASE]);

  // (4) removeEventListener on subsequent listener still skips it.
  const log4 = [];
  const victim = () => log4.push('victim');
  addEventListenerW3C(target3, 'z', () => {
    log4.push('first');
    removeEventListenerW3C(target3, 'z', victim, false);
  });
  addEventListenerW3C(target3, 'z', victim);
  dispatchEventW3C(target3, { type: 'z' });
  assert.deepEqual(log4, ['first']);
});

test('P0-D-EVENT-01/03 (P2-1): AT_TARGET independent capture/bubble snapshots — adjacent boundaries verified in Chromium 140', () => {
  // Ancestor capture adds bubble listener on target -> fires in target bubble sub-stage.
  {
    const { nodes, target } = makeChain(['body', 'div']);
    const [body] = nodes;
    const log = [];
    addEventListenerW3C(body, 'x', () => {
      addEventListenerW3C(target, 'x', () => log.push('addedBubbleInAncestorCap'), false);
    }, true);
    addEventListenerW3C(target, 'x', () => log.push('t-cap'), true);
    addEventListenerW3C(target, 'x', () => log.push('t-bub'), false);
    dispatchEventW3C(target, { type: 'x', bubbles: true });
    assert.deepEqual(log, ['t-cap', 't-bub', 'addedBubbleInAncestorCap']);
  }

  // Target capture removes a target bubble listener before bubble sub-stage -> removed listener does not fire.
  {
    const { target } = makeChain(['body', 'div']);
    const log = [];
    const victim = () => log.push('t-bub-victim');
    addEventListenerW3C(target, 'x', (e) => {
      log.push('t-cap');
      removeEventListenerW3C(e.currentTarget, 'x', victim, false);
    }, true);
    addEventListenerW3C(target, 'x', victim, false);
    addEventListenerW3C(target, 'x', () => log.push('t-bub2'), false);
    dispatchEventW3C(target, { type: 'x', bubbles: true });
    assert.deepEqual(log, ['t-cap', 't-bub2']);
  }

  // Target capture stopPropagation after adding listener -> capture group finishes, bubble sub-stage blocked.
  {
    const { target } = makeChain(['body', 'div']);
    const log = [];
    addEventListenerW3C(target, 'x', (e) => {
      log.push('t-cap1');
      addEventListenerW3C(e.currentTarget, 'x', () => log.push('t-cap-added'), true);
      addEventListenerW3C(e.currentTarget, 'x', () => log.push('t-bub-added'), false);
      e.stopPropagation();
    }, true);
    addEventListenerW3C(target, 'x', () => log.push('t-cap2'), true);
    addEventListenerW3C(target, 'x', () => log.push('t-bub1'), false);
    addEventListenerW3C(target.parentElement, 'x', () => log.push('p-bub'), false);
    dispatchEventW3C(target, { type: 'x', bubbles: true });
    assert.deepEqual(log, ['t-cap1', 't-cap2']);
  }

  // Adding bubble listener during target bubble sub-stage -> does NOT fire in current bubble sub-stage.
  {
    const { target } = makeChain(['body', 'div']);
    const log = [];
    addEventListenerW3C(target, 'x', (e) => {
      log.push('t-bub1');
      addEventListenerW3C(e.currentTarget, 'x', () => log.push('addedInBubble'), false);
    }, false);
    addEventListenerW3C(target, 'x', () => log.push('t-bub2'), false);
    dispatchEventW3C(target, { type: 'x', bubbles: true });
    assert.deepEqual(log, ['t-bub1', 't-bub2']);
  }

  // Target capture stopImmediatePropagation -> halts everything including bubble sub-stage.
  {
    const { target } = makeChain(['body', 'div']);
    const log = [];
    addEventListenerW3C(target, 'x', (e) => {
      log.push('t-cap1');
      addEventListenerW3C(e.currentTarget, 'x', () => log.push('t-bub-added'), false);
      e.stopImmediatePropagation();
    }, true);
    addEventListenerW3C(target, 'x', () => log.push('t-cap2'), true);
    addEventListenerW3C(target, 'x', () => log.push('t-bub1'), false);
    dispatchEventW3C(target, { type: 'x', bubbles: true });
    assert.deepEqual(log, ['t-cap1']);
  }
});

// ===========================================================================
// Explicit non-goals (performance choices that MUST NOT change)
// ===========================================================================

test('P0 non-goals preserved: same-value setAttribute stays short-circuited and textOnly same value keeps Text identity', () => {
  const n = makeNode('div');
  let dirtyCalls = 0;
  const ctx = { markDirty() { dirtyCalls += 1; } };
  setAttributeGuarded(n, 'custom-attr', 'same', ctx);
  assert.equal(dirtyCalls, 1);
  const r = setAttributeGuarded(n, 'custom-attr', 'same', ctx);
  assert.equal(r.changed, false);
  assert.equal(dirtyCalls, 1, 'same-value setAttribute must not push dirty notifications (docs/05 §6.3.2)');

  const cl = createGuardedClassList(n, ctx);
  cl.add('a', 'b');
  const dirtyBefore = dirtyCalls;
  cl.add('a', 'b');
  assert.equal(dirtyCalls, dirtyBefore, 'same-set classList.add stays short-circuited');

  // D-HTML-03: innerHTML textOnly same-value noop preserves Text node identity.
  const host = { tagName: 'DIV', nodeType: 1, _children: [], attrs: {}, _classes: new Set(), _text: '', textContent: '' };
  let created = 0;
  const bridge = makeInnerHTMLInterceptor({
    reconcileFn: () => ({ ops: [] }),
    adapter: {
      createTextNode: (t) => { created += 1; return { nodeType: 3, tagName: '#TEXT', _text: String(t), textContent: String(t), attrs: {}, _classes: new Set(), _children: [] }; },
    },
  });
  bridge(host, 'same text');
  assert.equal(created, 1);
  const firstTextNode = host._children[0];
  assert.ok(firstTextNode);
  const r2 = bridge(host, 'same text');
  assert.equal(r2.kind, 'textOnly');
  assert.equal(r2.noop, true);
  assert.equal(host._children[0], firstTextNode, 'D-HTML-03 (docs/05 §8.3) same text keeps Text node identity');
});

// ===========================================================================
// End-to-end replay of M102 P0 plans against the committed Chromium 140 traces
// (pure Node, no browser, read-only import of tools/dom-p0-verify + reports/dom-p0)
// ===========================================================================

test('M102 Chromium 140 oracle replay: all 11 target caseIds match and pure-js pass count rises from 117 to >= 130 with 0 regressions', async () => {
  const raw = JSON.parse(fs.readFileSync(RESULTS_JSON_PATH, 'utf8').replace(/\r\n?/g, '\n'));
  assert.equal(raw.caseResults.length, 146);

  const targetIds = [
    'ds-011',
    'cl-009', 'cl-010', 'cl-011',
    'attr-012', 'act-008',
    'html-013',
    'ev-002', 'ev-004', 'ev-024', 'ev-025',
  ];

  let passCount = 0;
  let regressions = 0;
  const targetResults = new Map();
  const byCategory = {};

  for (const r of raw.caseResults) {
    const trace = await executePlanOnBackend({ id: r.caseId, steps: r.plan }, createBridgeBackend('pure-js-bridge-core'));
    const cmp = compareTraces(r.traces.chrome, trace, {
      caseId: r.caseId,
      category: r.category,
      armMode: 'pure-js-bridge-core',
      compareMo: r.compareMo,
    });
    if (cmp.matched) passCount += 1;
    const wasPass = r['pure-js-bridge-core'].matched === true;
    if (wasPass && !cmp.matched) regressions += 1;
    if (targetIds.includes(r.caseId)) targetResults.set(r.caseId, cmp.matched);

    if (!byCategory[r.category]) byCategory[r.category] = { total: 0, pass: 0 };
    byCategory[r.category].total += 1;
    if (cmp.matched) byCategory[r.category].pass += 1;
  }

  for (const id of targetIds) {
    assert.equal(targetResults.get(id), true, `M102 ${id} must match Chromium 140 trace`);
  }
  assert.equal(regressions, 0, 'no previously passing M102 pure-js case may regress');
  assert.ok(passCount >= 130, `pure-js pass count must be >= 130 (was 117), got ${passCount}`);
  assert.deepEqual(byCategory.events, { total: 32, pass: 32 }, 'all 32 event P0 cases match Chromium 140');
});

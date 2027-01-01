import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VEvent,
  CustomEvent,
  dispatchTo,
  addListener,
  removeListener,
  setEventHandler,
  getEventHandler,
  getListenerMap,
  EVENT_PHASE_NONE,
  EVENT_PHASE_CAPTURING,
  EVENT_PHASE_AT_TARGET,
  EVENT_PHASE_BUBBLING,
} from '../../src/air-vnode/events.mjs';

function makeNode(tag = 'div', parent = null) {
  const node = {
    tagName: tag,
    nodeType: 1,
    parentNode: parent,
    ownerDocument: null,
    childNodes: [],
    style: {},
  };
  if (parent) parent.childNodes.push(node);
  return node;
}

function makeTree() {
  const doc = { nodeType: 9, parentNode: null, ownerDocument: null, childNodes: [] };
  const root = makeNode('root', doc);
  doc.documentElement = root;
  const parent = makeNode('parent', root);
  const target = makeNode('target', parent);
  doc.ownerDocument = doc;
  root.ownerDocument = doc;
  parent.ownerDocument = doc;
  target.ownerDocument = doc;
  return { doc, root, parent, target };
}

test('capture/bubble order and phases are preserved', () => {
  const { doc, root, parent, target } = makeTree();
  const log = [];
  const rec = (name) => (e) => log.push(`${name}:${e.eventPhase}:${e.currentTarget === doc ? 'doc' : e.currentTarget.tagName}`);
  addListener(doc, 'x', rec('doc-cap'), true);
  addListener(root, 'x', rec('root-cap'), true);
  addListener(parent, 'x', rec('parent-cap'), true);
  addListener(target, 'x', rec('target-bubble'), false);
  addListener(target, 'x', rec('target-capture'), true);
  addListener(parent, 'x', rec('parent-bubble'), false);
  addListener(root, 'x', rec('root-bubble'), false);
  addListener(doc, 'x', rec('doc-bubble'), false);
  const ev = new VEvent('x', { bubbles: true });
  assert.equal(dispatchTo(target, ev), true);
  assert.deepEqual(log, [
    `doc-cap:${EVENT_PHASE_CAPTURING}:doc`,
    `root-cap:${EVENT_PHASE_CAPTURING}:root`,
    `parent-cap:${EVENT_PHASE_CAPTURING}:parent`,
    `target-bubble:${EVENT_PHASE_AT_TARGET}:target`,
    `target-capture:${EVENT_PHASE_AT_TARGET}:target`,
    `parent-bubble:${EVENT_PHASE_BUBBLING}:parent`,
    `root-bubble:${EVENT_PHASE_BUBBLING}:root`,
    `doc-bubble:${EVENT_PHASE_BUBBLING}:doc`,
  ]);
  assert.equal(ev.eventPhase, EVENT_PHASE_NONE);
  assert.equal(ev.currentTarget, null);
});

test('non-bubbling event skips bubble phase but runs capture and target', () => {
  const { doc, root, parent, target } = makeTree();
  const log = [];
  addListener(doc, 'x', () => log.push('doc-cap'), true);
  addListener(target, 'x', () => log.push('target'));
  addListener(parent, 'x', () => log.push('parent-bubble'), false);
  dispatchTo(target, new VEvent('x', { bubbles: false }));
  assert.deepEqual(log, ['doc-cap', 'target']);
});

test('stopPropagation halts remaining nodes but not stopImmediate siblings', () => {
  const { doc, root, parent, target } = makeTree();
  const log = [];
  addListener(doc, 'x', () => log.push('doc-cap'), true);
  addListener(parent, 'x', (e) => { log.push('parent-cap'); e.stopPropagation(); }, true);
  addListener(root, 'x', () => log.push('root-cap2'), true);
  addListener(target, 'x', () => log.push('target'));
  addListener(parent, 'x', () => log.push('parent-bubble'), false);
  addListener(doc, 'x', () => log.push('doc-bubble'), false);
  dispatchTo(target, new VEvent('x', { bubbles: true }));
  assert.deepEqual(log, ['doc-cap', 'root-cap2', 'parent-cap']);
});

test('stopImmediatePropagation skips later listeners on the same node', () => {
  const { target, parent } = makeTree();
  const log = [];
  addListener(target, 'x', (e) => { log.push('a'); e.stopImmediatePropagation(); });
  addListener(target, 'x', () => log.push('b'));
  addListener(parent, 'x', () => log.push('bubble'));
  dispatchTo(target, new VEvent('x', { bubbles: true }));
  assert.deepEqual(log, ['a']);
});

test('listener removed during dispatch is skipped; listener added during dispatch waits for next dispatch', () => {
  const { target } = makeTree();
  const log = [];
  const late = () => log.push('late');
  const victim = () => log.push('victim');
  addListener(target, 'x', () => {
    log.push('first');
    removeListener(target, 'x', victim);
    addListener(target, 'x', late);
  });
  addListener(target, 'x', victim);
  dispatchTo(target, new VEvent('x'));
  assert.deepEqual(log, ['first']);
  log.length = 0;
  dispatchTo(target, new VEvent('x'));
  assert.deepEqual(log, ['first', 'late']);
});

test('once listener runs once and is not re-entered by sync re-dispatch', () => {
  const { target } = makeTree();
  let count = 0;
  addListener(target, 'x', () => {
    count++;
    if (count === 1) dispatchTo(target, new VEvent('x'));
  }, { once: true });
  dispatchTo(target, new VEvent('x'));
  dispatchTo(target, new VEvent('x'));
  assert.equal(count, 1);
  const list = getListenerMap(target, false).get('x');
  assert.equal(list ? list.length : 0, 0);
});

test('listener list is compacted after dispatch (once/removed entries dropped)', () => {
  const { target } = makeTree();
  const a = () => {};
  const b = () => {};
  addListener(target, 'x', a, { once: true });
  addListener(target, 'x', b);
  addListener(target, 'x', () => {}, { once: true });
  dispatchTo(target, new VEvent('x'));
  const list = getListenerMap(target, false).get('x');
  assert.equal(list.length, 1);
  assert.equal(list[0].listener, b);
  assert.equal(list._dispatchDepth, 0);
});

test('passive listener cannot preventDefault; cancelable non-passive does', () => {
  const { target } = makeTree();
  addListener(target, 'x', (e) => e.preventDefault(), { passive: true });
  const ev1 = new VEvent('x', { cancelable: true });
  assert.equal(dispatchTo(target, ev1), true);
  assert.equal(ev1.defaultPrevented, false);
  addListener(target, 'x', (e) => e.preventDefault());
  const ev2 = new VEvent('x', { cancelable: true });
  assert.equal(dispatchTo(target, ev2), false);
  assert.equal(ev2.defaultPrevented, true);
});

test('listener exceptions are routed to error handler and remaining listeners still run', () => {
  const { doc, target } = makeTree();
  const log = [];
  const errors = [];
  doc._eventErrorHandler = (err, event) => errors.push(`${err.message}:${event.type}`);
  addListener(target, 'x', () => { throw new Error('boom'); });
  addListener(target, 'x', () => log.push('after'));
  dispatchTo(target, new VEvent('x'));
  assert.deepEqual(log, ['after']);
  assert.deepEqual(errors, ['boom:x']);
});

test('event handler property is invoked in registration order with listeners', () => {
  const { target } = makeTree();
  const log = [];
  addListener(target, 'click', () => log.push('listener-1'));
  setEventHandler(target, 'click', function () { log.push('prop'); });
  addListener(target, 'click', () => log.push('listener-2'));
  assert.equal(typeof getEventHandler(target, 'click'), 'function');
  dispatchTo(target, new VEvent('click'));
  assert.deepEqual(log, ['listener-1', 'prop', 'listener-2']);
});

test('same-type listener dedupe and capture/bubble channels stay distinct', () => {
  const { target, parent } = makeTree();
  const log = [];
  const fn = () => log.push('fn');
  addListener(target, 'x', fn, false);
  addListener(target, 'x', fn, false);
  addListener(target, 'x', fn, true);
  addListener(parent, 'x', () => log.push('parent'));
  dispatchTo(target, new VEvent('x', { bubbles: true }));
  assert.deepEqual(log, ['fn', 'fn', 'parent']);
});

test('dispatch bounds: parent chain captured, composedPath empty after dispatch', () => {
  const { target, parent } = makeTree();
  let seenPath = null;
  addListener(parent, 'x', (e) => { seenPath = e.composedPath(); }, true);
  addListener(parent, 'x', () => {}, true);
  const ev = new VEvent('x');
  dispatchTo(target, ev);
  assert.deepEqual(seenPath, [target, parent, parent.parentNode, parent.parentNode.parentNode]);
  assert.deepEqual(ev.composedPath(), []);
});

test('dispatchTo rejects invalid event and re-entrant dispatch', () => {
  const { target } = makeTree();
  assert.throws(() => dispatchTo(target, null), TypeError);
  const ev = new VEvent('x');
  ev._inDispatch = true;
  assert.throws(() => dispatchTo(target, ev), TypeError);
});

test('deep listener list compaction keeps relative order', () => {
  const { target } = makeTree();
  const order = [];
  const fns = [];
  for (let i = 0; i < 20; i++) {
    const fn = () => order.push(i);
    fns.push(fn);
    addListener(target, 'x', fn, { once: i % 2 === 0 });
    if (i % 3 === 0) removeListener(target, 'x', fn);
  }
  dispatchTo(target, new VEvent('x'));
  const expectedFirst = [];
  for (let i = 0; i < 20; i++) if (i % 3 !== 0) expectedFirst.push(i);
  assert.deepEqual(order, expectedFirst);
  const list = getListenerMap(target, false).get('x');
  const remaining = list.map((r) => r.listener);
  assert.deepEqual(remaining, fns.filter((_, i) => i % 3 !== 0 && i % 2 !== 0));
  dispatchTo(target, new VEvent('x'));
  assert.deepEqual(remaining.length, 7);
});

test('CustomEvent detail and stop flags reset at dispatch entry', () => {
  const { target } = makeTree();
  const ev = new CustomEvent('x', { detail: 42, bubbles: true });
  assert.equal(ev.detail, 42);
  addListener(target, 'x', (e) => e.stopPropagation());
  dispatchTo(target, ev);
  assert.equal(ev._stop, true);
  dispatchTo(target, ev);
  assert.equal(ev._stop, true);
});

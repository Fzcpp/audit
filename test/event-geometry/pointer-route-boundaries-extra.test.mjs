import test from 'node:test';
import assert from 'node:assert/strict';

import { createPointerRouter, POINTER_INPUT_TYPES } from '../../src/event-geometry/pointer-routing.mjs';

function makeEl(tag, id) {
  const listeners = new Map();
  return {
    tagName: tag,
    nodeType: 1,
    id,
    style: {},
    attrs: {},
    parentElement: null,
    isConnected: true,
    get _listeners() { return listeners; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ handler: fn, removed: false });
    },
    hasAttribute(n) { return Object.prototype.hasOwnProperty.call(this.attrs, n); },
    getAttribute(n) { return this.hasAttribute(n) ? this.attrs[n] : null; },
    contains(other) {
      let c = other;
      while (c) {
        if (c === this) return true;
        c = c.parentElement;
      }
      return false;
    },
  };
}

function link(p, c) {
  c.parentElement = p;
  return c;
}

function makeDispatch() {
  return function dispatchDomEvent(target, evt) {
    const chain = [];
    let cur = target;
    while (cur) { chain.push(cur); cur = cur.parentElement || null; }
    const order = evt.bubbles === false ? [target] : chain;
    for (const node of order) {
      evt.currentTarget = node;
      const recs = (node._listeners && node._listeners.get(evt.type)) || [];
      for (const r of recs.slice()) {
        if (!r.removed) r.handler.call(node, evt);
        if (evt.immediatePropagationStopped) break;
      }
      if (!evt.bubbles || evt.propagationStopped || evt.cancelBubble || evt.immediatePropagationStopped) break;
    }
    evt.currentTarget = null;
    return !evt.defaultPrevented;
  };
}

function buildTree() {
  const root = makeEl('DIV', 'root');
  const a = link(root, makeEl('DIV', 'A'));
  const a1 = link(a, makeEl('SPAN', 'A1'));
  const a2 = link(a, makeEl('SPAN', 'A2'));
  const b = link(root, makeEl('DIV', 'B'));
  const b1 = link(b, makeEl('SPAN', 'B1'));
  return { root, a, a1, a2, b, b1 };
}

function byPoint(tree) {
  const map = new Map([
    ['10,10', tree.a],
    ['11,11', tree.a1],
    ['12,12', tree.a2],
    ['20,20', tree.b],
    ['21,21', tree.b1],
  ]);
  return (x, y) => map.get(`${x},${y}`) || null;
}

function recordBoundaries(nodes) {
  const seq = [];
  for (const n of nodes) {
    for (const t of ['pointerover', 'pointerout', 'pointerenter', 'pointerleave']) {
      n.addEventListener(t, (e) => {
        seq.push(`${t}@${n.id}<-${e.target.id} rel=${e.relatedTarget ? e.relatedTarget.id : 'null'} bubbles=${e.bubbles}`);
      });
    }
  }
  return seq;
}

test('M1064 sibling branches A1 -> A2 and A -> B1 fire enter/leave only on entered/left subtrees, shared ancestors only receive bubbled out/over', () => {
  const tree = buildTree();
  const router = createPointerRouter({ hitTest: byPoint(tree), dispatchDomEvent: makeDispatch() });
  const seq = recordBoundaries([tree.root, tree.a, tree.a1, tree.a2, tree.b, tree.b1]);

  router.handleEvent({ type: 'pointermove', pointerId: 1, pointerType: 'mouse', clientX: 11, clientY: 11 });
  assert.deepEqual(seq, [
    'pointerover@A1<-A1 rel=null bubbles=true',
    'pointerover@A<-A1 rel=null bubbles=true',
    'pointerover@root<-A1 rel=null bubbles=true',
    'pointerenter@root<-root rel=null bubbles=false',
    'pointerenter@A<-A rel=null bubbles=false',
    'pointerenter@A1<-A1 rel=null bubbles=false',
  ]);
  seq.length = 0;

  router.handleEvent({ type: 'pointermove', pointerId: 1, pointerType: 'mouse', clientX: 12, clientY: 12 });
  assert.deepEqual(seq, [
    'pointerout@A1<-A1 rel=A2 bubbles=true',
    'pointerout@A<-A1 rel=A2 bubbles=true',
    'pointerout@root<-A1 rel=A2 bubbles=true',
    'pointerleave@A1<-A1 rel=A2 bubbles=false',
    'pointerover@A2<-A2 rel=A1 bubbles=true',
    'pointerover@A<-A2 rel=A1 bubbles=true',
    'pointerover@root<-A2 rel=A1 bubbles=true',
    'pointerenter@A2<-A2 rel=A1 bubbles=false',
  ], 'A1 -> A2 sibling: A, root never receive enter/leave or pointerout targeted at them; single pointerout on A1 bubbles up');
  seq.length = 0;

  router.handleEvent({ type: 'pointermove', pointerId: 1, pointerType: 'mouse', clientX: 21, clientY: 21 });
  assert.deepEqual(seq, [
    'pointerout@A2<-A2 rel=B1 bubbles=true',
    'pointerout@A<-A2 rel=B1 bubbles=true',
    'pointerout@root<-A2 rel=B1 bubbles=true',
    'pointerleave@A2<-A2 rel=B1 bubbles=false',
    'pointerleave@A<-A rel=B1 bubbles=false',
    'pointerover@B1<-B1 rel=A2 bubbles=true',
    'pointerover@B<-B1 rel=A2 bubbles=true',
    'pointerover@root<-B1 rel=A2 bubbles=true',
    'pointerenter@B<-B rel=A2 bubbles=false',
    'pointerenter@B1<-B1 rel=A2 bubbles=false',
  ], 'A2 -> B1 cross-branch: out on A2 bubbles through A and root, leaves A2 and A bottom-up, over on B1 then enters B and B1 top-down, root gets NO enter/leave');
});

test('M1064 moving off all targets to blank space clears hover and fires out/leave with relatedTarget=null; subsequent move to target re-enters with relatedTarget=null', () => {
  const tree = buildTree();
  const router = createPointerRouter({ hitTest: byPoint(tree), dispatchDomEvent: makeDispatch() });
  const seq = recordBoundaries([tree.root, tree.a, tree.a1]);

  router.handleEvent({ type: 'pointermove', pointerId: 3, pointerType: 'mouse', clientX: 11, clientY: 11 });
  seq.length = 0;

  const miss = router.handleEvent({ type: 'pointermove', pointerId: 3, pointerType: 'mouse', clientX: 999, clientY: 999 });
  assert.equal(miss.dispatched, false);
  assert.equal(miss.blockedReason, 'no-hit');
  assert.equal(router.getHoverTarget(3, 'mouse'), null, 'hover chain cleared on blank-space miss');
  assert.deepEqual(seq, [
    'pointerout@A1<-A1 rel=null bubbles=true',
    'pointerout@A<-A1 rel=null bubbles=true',
    'pointerout@root<-A1 rel=null bubbles=true',
    'pointerleave@A1<-A1 rel=null bubbles=false',
    'pointerleave@A<-A rel=null bubbles=false',
    'pointerleave@root<-root rel=null bubbles=false',
  ]);
  seq.length = 0;

  router.handleEvent({ type: 'pointermove', pointerId: 3, pointerType: 'mouse', clientX: 11, clientY: 11 });
  assert.deepEqual(seq.map((s) => s.split(' rel=')[0]), [
    'pointerover@A1<-A1', 'pointerover@A<-A1', 'pointerover@root<-A1',
    'pointerenter@root<-root', 'pointerenter@A<-A', 'pointerenter@A1<-A1',
  ]);
  assert.ok(seq.every((s) => s.includes('rel=null')));

  seq.length = 0;
  router.handleEvent({ type: 'pointermove', pointerId: 3, pointerType: 'mouse', clientX: 11, clientY: 11 });
  assert.equal(seq.length, 0, 'repeating pointermove on the same target never re-fires enter/over/leave/out');
});

test('M1064 hover follows pointer capture target for mouse and emits boundaries on capture change, not raw coordinates underneath', () => {
  const tree = buildTree();
  const router = createPointerRouter({ hitTest: byPoint(tree), dispatchDomEvent: makeDispatch() });
  const seq = recordBoundaries([tree.a1, tree.b1]);

  router.handleEvent({ type: 'pointerdown', pointerId: 9, pointerType: 'mouse', clientX: 11, clientY: 11 });
  assert.equal(router.getHoverTarget(9, 'mouse'), tree.a1);
  router.setPointerCapture(tree.b1, 9);
  seq.length = 0;

  router.handleEvent({ type: 'pointermove', pointerId: 9, pointerType: 'mouse', clientX: 11, clientY: 11 });
  assert.equal(router.getHoverTarget(9, 'mouse'), tree.b1, 'captured mouse hover tracks capture target');
  assert.ok(seq.some((s) => s.startsWith('pointerleave@A1')), 'leaves A1 when capture moves hover to B1');
  assert.ok(seq.some((s) => s.startsWith('pointerenter@B1')), 'enters B1 while captured');
  assert.equal(seq.some((s) => s.startsWith('pointerout@A1') && s.includes('rel=A1')), false, 'no self-relatedTarget out');

  seq.length = 0;
  router.handleEvent({ type: 'pointermove', pointerId: 9, pointerType: 'mouse', clientX: 12, clientY: 12 });
  assert.equal(seq.length, 0, 'hover stays on capture target B1 even while pointer coordinates cross A2');
});

test('M1064 multi-touch hover clear on pointercancel is per-pointerId and never leaks across pointerIds', () => {
  const tree = buildTree();
  const router = createPointerRouter({ hitTest: byPoint(tree), dispatchDomEvent: makeDispatch() });

  router.handleEvent({ type: 'pointerdown', pointerId: 101, pointerType: 'touch', clientX: 11, clientY: 11 });
  router.handleEvent({ type: 'pointerdown', pointerId: 202, pointerType: 'touch', clientX: 21, clientY: 21 });
  assert.equal(router.getHoverTarget(101, 'touch'), tree.a1);
  assert.equal(router.getHoverTarget(202, 'touch'), tree.b1);

  router.handleEvent({ type: 'pointercancel', pointerId: 202, pointerType: 'touch', clientX: 21, clientY: 21 });
  assert.equal(router.getHoverTarget(202, 'touch'), null, 'cancelled finger 202 hover cleared');
  assert.equal(router.getActivePointer(202), null);
  assert.equal(router.getHoverTarget(101, 'touch'), tree.a1, 'uncancelled finger 101 hover untouched');
  assert.notEqual(router.getActivePointer(101), null);

  router.handleEvent({ type: 'pointermove', pointerId: 101, pointerType: 'touch', clientX: 12, clientY: 12 });
  assert.equal(router.getHoverTarget(101, 'touch'), tree.a1,
    'touch hover stays on contact/capture target rather than drifting without contact');
});

test('M1064 boundary types in POINTER_INPUT_TYPES and router return shapes preserved', () => {
  for (const t of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'click', 'pointerover', 'pointerout', 'pointerenter', 'pointerleave']) {
    assert.ok(POINTER_INPUT_TYPES.includes(t), `${t} supported`);
  }
  const tree = buildTree();
  const router = createPointerRouter({ hitTest: byPoint(tree), dispatchDomEvent: makeDispatch() });
  const r = router.handleEvent({ type: 'pointerenter', pointerId: 1, pointerType: 'mouse', clientX: 11, clientY: 11, targetShell: tree.a1 });
  for (const key of ['type', 'pointerId', 'pointerType', 'isPrimary', 'dispatched', 'target', 'defaultPrevented', 'propagationStopped', 'event']) {
    assert.ok(key in r, `return object contains '${key}'`);
  }
  assert.equal(r.type, 'pointerenter');
  assert.equal(r.pointerId, 1);
  assert.equal(r.target, tree.a1);
  assert.equal(r.event.relatedTarget, null);
});

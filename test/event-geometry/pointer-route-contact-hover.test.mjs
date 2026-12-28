import test from 'node:test';
import assert from 'node:assert/strict';

import { createPointerRouter } from '../../src/event-geometry/pointer-routing.mjs';

function makeNode(tagName = 'DIV', id = '') {
  const listeners = new Map();
  return {
    tagName,
    nodeType: 1,
    id,
    attrs: {},
    style: {},
    parentElement: null,
    children: [],
    isConnected: true,
    get _listeners() { return listeners; },
    addEventListener(type, handler, options = {}) {
      const capture = options === true || Boolean(options && options.capture);
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ handler, capture, once: false, removed: false });
    },
    removeEventListener(type, handler) {
      for (const rec of listeners.get(type) || []) {
        if (rec.handler === handler) rec.removed = true;
      }
    },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name); },
    getAttribute(name) { return this.hasAttribute(name) ? this.attrs[name] : null; },
    contains(other) {
      let cur = other || null;
      const seen = new Set();
      while (cur && !seen.has(cur)) {
        if (cur === this) return true;
        seen.add(cur);
        cur = cur.parentElement || null;
      }
      return false;
    },
  };
}

function connect(parent, child) {
  child.parentElement = parent;
  parent.children.push(child);
  return child;
}

function makeDomDispatcher() {
  function invoke(node, evt, phase) {
    if (!node || !node._listeners) return;
    evt.currentTarget = node;
    evt.eventPhase = phase;
    for (const rec of (node._listeners.get(evt.type) || []).slice()) {
      if (rec.removed) continue;
      if (phase === 1 && !rec.capture) continue;
      if (phase === 3 && rec.capture) continue;
      rec.handler.call(node, evt);
      if (evt.immediatePropagationStopped || evt.__immStop) break;
    }
    if (!(evt.immediatePropagationStopped || evt.__immStop)) {
      const onFn = node[`on${evt.type}`];
      if (typeof onFn === 'function') onFn.call(node, evt);
    }
  }
  return function dispatchDomEvent(target, evt) {
    const ancestors = [];
    let p = target.parentElement || null;
    while (p) { ancestors.push(p); p = p.parentElement || null; }
    for (let i = ancestors.length - 1; i >= 0; i -= 1) {
      if (evt.propagationStopped || evt.immediatePropagationStopped) break;
      invoke(ancestors[i], evt, 1);
    }
    if (!evt.immediatePropagationStopped && !evt.__immStop) invoke(target, evt, 2);
    if (evt.bubbles !== false) {
      for (let i = 0; i < ancestors.length; i += 1) {
        if (evt.propagationStopped || evt.immediatePropagationStopped) break;
        invoke(ancestors[i], evt, 3);
      }
    }
    evt.eventPhase = 0;
    evt.currentTarget = null;
    return !evt.defaultPrevented;
  };
}

function setupScene(extraDeps = {}) {
  const root = makeNode('DIV', 'root');
  const parent = connect(root, makeNode('DIV', 'parent'));
  const child = connect(parent, makeNode('BUTTON', 'child'));
  const sibling = connect(parent, makeNode('BUTTON', 'sibling'));
  const outside = connect(root, makeNode('DIV', 'outside'));

  const regions = new Map([
    ['20,20', parent],
    ['50,50', child],
    ['90,50', sibling],
    ['200,200', outside],
  ]);
  const hitTest = (x, y) => regions.get(`${x},${y}`) || null;
  const router = createPointerRouter({ hitTest, dispatchDomEvent: makeDomDispatcher(), ...extraDeps });
  return { root, parent, child, sibling, outside, router, hitTest };
}

const BOUNDARY_TYPES = ['pointerover', 'pointerout', 'pointerenter', 'pointerleave'];

function watchBoundaries(nodes, extraLog = []) {
  const log = [];
  for (const node of nodes) {
    for (const type of BOUNDARY_TYPES) {
      node.addEventListener(type, (e) => {
        log.push({
          type: e.type,
          node: node.id,
          target: e.target ? e.target.id : null,
          relatedTarget: e.relatedTarget ? e.relatedTarget.id : null,
          bubbles: e.bubbles,
          currentTarget: e.currentTarget ? e.currentTarget.id : null,
          pointerId: e.pointerId,
          pointerType: e.pointerType,
        });
      });
    }
  }
  return { log, all: () => log.concat(extraLog) };
}

function simplify(log) {
  return log.map((e) => `${e.node}:${e.type}(t=${e.target},r=${e.relatedTarget},b=${e.bubbles})`);
}

test('M1064 active pointer set tracks by pointerId: mouse hover move without prior down dispatches and updates position, touch move before down ignored', () => {
  const { parent, child, router } = setupScene();
  const moves = [];
  child.addEventListener('pointermove', (e) => moves.push([e.pointerId, e.pointerType, e.clientX, e.clientY, e.isPrimary]));
  parent.addEventListener('pointermove', (e) => moves.push([`bubbled-${e.pointerId}`, e.pointerType, e.clientX, e.clientY]));

  const mouseMove = router.handleEvent({ type: 'pointermove', pointerId: 1, pointerType: 'mouse', clientX: 50, clientY: 50 });
  assert.equal(mouseMove.dispatched, true, 'mouse hover pointermove without pointerdown dispatches');
  assert.equal(mouseMove.target, child);
  assert.equal(router.getActivePointers().length, 0, 'hover move does not create an active press contact');
  assert.equal(router.getActivePointer(1), null);
  assert.deepEqual(router.getHoverPosition(1, 'mouse'), { clientX: 50, clientY: 50, target: child });
  assert.equal(router.getHoverTarget(1, 'mouse'), child);

  const touchMoveBeforeDown = router.handleEvent({ type: 'pointermove', pointerId: 77, pointerType: 'touch', clientX: 50, clientY: 50 });
  assert.equal(touchMoveBeforeDown.dispatched, false, 'touch move before pointerdown is ignored');
  assert.equal(touchMoveBeforeDown.blockedReason, 'inactive-pointer');
  assert.equal(router.getHoverTarget(77, 'touch'), null);

  assert.deepEqual(moves, [
    [1, 'mouse', 50, 50, true],
    ['bubbled-1', 'mouse', 50, 50],
  ]);

  const penMoves = [];
  child.addEventListener('pointermove', (e) => { if (e.pointerType === 'pen') penMoves.push([e.pointerId, e.clientX, e.clientY]); });
  const penMoveBeforeDown = router.handleEvent({ type: 'pointermove', pointerId: 88, pointerType: 'pen', clientX: 50, clientY: 50 });
  assert.equal(penMoveBeforeDown.dispatched, true, 'pen hover pointermove before pointerdown dispatches like mouse hover');
  assert.equal(penMoveBeforeDown.target, child);
  assert.deepEqual(penMoves, [[88, 50, 50]]);
  assert.equal(router.getHoverTarget(88, 'pen'), child);
  assert.equal(router.getActivePointer(88), null, 'pen hover move does not create an active press contact');

  const touchDown = router.handleEvent({ type: 'pointerdown', pointerId: 77, pointerType: 'touch', clientX: 20, clientY: 20 });
  assert.equal(touchDown.dispatched, true);
  assert.equal(touchDown.target, parent);
  assert.equal(router.getActivePointers().length, 1, 'touch down now tracks an active contact');
  assert.equal(router.getActivePointer(77).pointerId, 77);

  const touchMoveAfterDown = router.handleEvent({ type: 'pointermove', pointerId: 77, pointerType: 'touch', clientX: 30, clientY: 22 });
  assert.equal(touchMoveAfterDown.dispatched, true, 'touch move after pointerdown dispatches to implicit capture target');
  assert.equal(touchMoveAfterDown.target, parent);
  assert.equal(router.getActivePointer(77).lastX, 30);
  assert.equal(router.getActivePointer(77).lastY, 22);
});

test('M1064 multi-touch two pointerIds independently tracked with sticky isPrimary and touch hover cleared on pointerup', () => {
  const { parent, child, sibling, outside, router } = setupScene();
  const events = [];
  for (const node of [parent, child, sibling, outside]) {
    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel']) {
      node.addEventListener(type, (e) => {
        if (e.currentTarget === node && e.target === node) {
          events.push({ type: e.type, node: node.id, pointerId: e.pointerId, isPrimary: e.isPrimary, pointerType: e.pointerType });
        }
      });
    }
  }

  router.handleEvent({ type: 'pointermove', pointerId: 5, pointerType: 'mouse', clientX: 50, clientY: 50 });
  assert.equal(router.getHoverTarget(5, 'mouse'), child, 'mouse hover tracked while touches are down');

  const d1 = router.handleEvent({ type: 'pointerdown', pointerId: 11, pointerType: 'touch', clientX: 50, clientY: 50 });
  const d2 = router.handleEvent({ type: 'pointerdown', pointerId: 22, pointerType: 'touch', clientX: 90, clientY: 50 });
  assert.equal(d1.event.isPrimary, true, 'first active touch is primary');
  assert.equal(d2.event.isPrimary, false, 'second concurrent touch is NOT primary');
  assert.equal(router.getActivePointers().length, 2);

  const m2 = router.handleEvent({ type: 'pointermove', pointerId: 22, pointerType: 'touch', clientX: 91, clientY: 51 });
  assert.equal(m2.event.isPrimary, false, 'second touch keeps isPrimary=false on move while primary finger is down');
  assert.equal(router.getActivePointer(11).isPrimary, true);
  assert.equal(router.getActivePointer(22).isPrimary, false);

  const u2 = router.handleEvent({ type: 'pointerup', pointerId: 22, pointerType: 'touch', clientX: 91, clientY: 51 });
  assert.equal(u2.event.isPrimary, false, 'second touch keeps isPrimary=false on its own pointerup');
  assert.equal(router.getActivePointer(22), null);
  assert.equal(router.getActivePointers().length, 1);
  assert.equal(router.getActivePointer(11).pointerId, 11);

  assert.equal(router.getHoverTarget(22, 'touch'), null, 'touch pointerup clears that touch hover target');
  assert.equal(router.getHoverPosition(22, 'touch'), null, 'touch pointerup clears touch hover position');
  assert.equal(router.getHoverTarget(11, 'touch'), child, 'other finger contact state remains intact');
  assert.equal(router.getHoverTarget(5, 'mouse'), child, 'mouse hover survives touch up');

  const m2AfterUp = router.handleEvent({ type: 'pointermove', pointerId: 22, pointerType: 'touch', clientX: 93, clientY: 53 });
  assert.equal(m2AfterUp.dispatched, false, 'touch move after pointerup (no new down) is ignored');
  assert.equal(events.filter((e) => e.pointerId === 22 && e.type === 'pointermove').length, 1);

  const d3 = router.handleEvent({ type: 'pointerdown', pointerId: 33, pointerType: 'touch', clientX: 90, clientY: 50 });
  assert.equal(d3.event.isPrimary, false, 'new finger pressed while finger 11 is still down is non-primary');

  const u1 = router.handleEvent({ type: 'pointerup', pointerId: 11, pointerType: 'touch', clientX: 50, clientY: 50 });
  assert.equal(u1.event.isPrimary, true, 'primary touch remains isPrimary=true on its pointerup');
  assert.equal(router.getHoverTarget(11, 'touch'), null);
  assert.equal(router.getActivePointer(11), null);
  assert.equal(router.getActivePointers().length, 1);

  const m3WhileOnlyNonPrimaryLeft = router.handleEvent({ type: 'pointermove', pointerId: 33, pointerType: 'touch', clientX: 92, clientY: 52 });
  assert.equal(m3WhileOnlyNonPrimaryLeft.event.isPrimary, false,
    'remaining touch keeps its pointerdown isPrimary=false rather than recomputing true mid-contact');

  router.handleEvent({ type: 'pointerup', pointerId: 33, pointerType: 'touch', clientX: 92, clientY: 52 });
  assert.equal(router.getActivePointers().length, 0);

  const mouseDown = router.handleEvent({ type: 'pointerdown', pointerId: 1, pointerType: 'mouse', clientX: 200, clientY: 200, isPrimary: false });
  assert.equal(mouseDown.event.isPrimary, true, 'mouse is always primary even if raw input says false');
  const mouseMove = router.handleEvent({ type: 'pointermove', pointerId: 1, pointerType: 'mouse', clientX: 200, clientY: 200, isPrimary: false });
  assert.equal(mouseMove.event.isPrimary, true);
  router.handleEvent({ type: 'pointerup', pointerId: 1, pointerType: 'mouse', clientX: 200, clientY: 200 });
  assert.equal(router.getHoverTarget(1, 'mouse'), outside, 'mouse stays hovered after pointerup');
});

test('M1064 pointercancel clears only cancelled contact, capture and hover state, and late moves/ups do not resurrect it', () => {
  const { parent, child, sibling, outside, router } = setupScene();
  const log = [];
  for (const node of [parent, child, sibling, outside]) {
    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'gotpointercapture', 'lostpointercapture']) {
      node.addEventListener(type, (e) => {
        if (e.currentTarget === node && e.target === node) log.push(`${node.id}:${type}:${e.pointerId}:${e.isPrimary}`);
      });
    }
  }

  router.handleEvent({ type: 'pointerdown', pointerId: 1, pointerType: 'touch', clientX: 50, clientY: 50 });
  router.handleEvent({ type: 'pointerdown', pointerId: 2, pointerType: 'touch', clientX: 90, clientY: 50 });
  assert.equal(router.getActivePointers().length, 2);
  assert.equal(router.hasPointerCapture(1), true, 'touch 1 holds implicit capture');
  assert.equal(router.hasPointerCapture(2), true, 'touch 2 holds implicit capture');
  assert.equal(router.getHoverTarget(1, 'touch'), child);
  assert.equal(router.getHoverTarget(2, 'touch'), sibling);

  const c1 = router.handleEvent({ type: 'pointercancel', pointerId: 1, pointerType: 'touch', clientX: 52, clientY: 52 });
  assert.equal(c1.dispatched, true);
  assert.equal(c1.event.cancelable, false);
  assert.equal(c1.event.isPrimary, true);
  assert.equal(router.getActivePointer(1), null);
  assert.equal(router.getActivePointers().length, 1);
  assert.equal(router.getActivePointer(2).pointerId, 2);
  assert.equal(router.hasPointerCapture(1), false, 'pointercancel releases implicit capture');
  assert.equal(router.hasPointerCapture(2), true, 'other finger capture unaffected');
  assert.equal(router.getHoverTarget(1, 'touch'), null, 'pointercancel clears cancelled touch hover');
  assert.equal(router.getHoverTarget(2, 'touch'), sibling, 'other finger hover unaffected');

  const lateMove = router.handleEvent({ type: 'pointermove', pointerId: 1, pointerType: 'touch', clientX: 55, clientY: 55 });
  assert.equal(lateMove.dispatched, false);
  assert.equal(lateMove.blockedReason, 'inactive-pointer');

  const lateUp = router.handleEvent({ type: 'pointerup', pointerId: 1, pointerType: 'touch', clientX: 55, clientY: 55 });
  assert.equal(lateUp.dispatched, false);
  assert.equal(lateUp.blockedReason, 'already-ended');
  assert.equal(lateUp.endedAs, 'cancel');

  const c2 = router.handleEvent({ type: 'pointercancel', pointerId: 2, pointerType: 'touch', clientX: 90, clientY: 50 });
  assert.equal(c2.dispatched, true);
  assert.equal(c2.event.isPrimary, false);
  assert.equal(router.getActivePointers().length, 0);
  assert.equal(router.getHoverTarget(2, 'touch'), null);

  assert.deepEqual(log, [
    'child:pointerdown:1:true',
    'child:gotpointercapture:1:true',
    'sibling:pointerdown:2:false',
    'sibling:gotpointercapture:2:false',
    'child:pointercancel:1:true',
    'child:lostpointercapture:1:true',
    'sibling:pointercancel:2:false',
    'sibling:lostpointercapture:2:false',
  ]);
});

test('M1064 mouse hover survives pointerup and keeps firing enter/leave boundaries after release', () => {
  const { child, outside, router } = setupScene();
  const { log } = watchBoundaries([child, outside]);

  router.handleEvent({ type: 'pointermove', pointerId: 1, pointerType: 'mouse', clientX: 50, clientY: 50 });
  router.handleEvent({ type: 'pointerdown', pointerId: 1, pointerType: 'mouse', clientX: 50, clientY: 50 });
  router.handleEvent({ type: 'pointerup', pointerId: 1, pointerType: 'mouse', clientX: 50, clientY: 50 });
  assert.equal(router.getHoverTarget(1, 'mouse'), child, 'mouse remains hovered on the release target after pointerup');

  router.handleEvent({ type: 'pointermove', pointerId: 1, pointerType: 'mouse', clientX: 200, clientY: 200 });
  assert.equal(router.getHoverTarget(1, 'mouse'), outside);

  assert.deepEqual(simplify(log), [
    'child:pointerover(t=child,r=null,b=true)',
    'child:pointerenter(t=child,r=null,b=false)',
    'child:pointerout(t=child,r=outside,b=true)',
    'child:pointerleave(t=child,r=outside,b=false)',
    'outside:pointerover(t=outside,r=child,b=true)',
    'outside:pointerenter(t=outside,r=child,b=false)',
  ]);
});

test('M1064 parent->child and child->parent moves: shared ancestors get neither out/leave nor enter, over/out only on non-ancestor endpoints', () => {
  const { root, parent, child, sibling, router } = setupScene();
  const { log } = watchBoundaries([root, parent, child, sibling]);

  router.handleEvent({ type: 'pointermove', pointerId: 1, pointerType: 'mouse', clientX: 20, clientY: 20 });
  assert.equal(router.getHoverTarget(1, 'mouse'), parent);
  assert.deepEqual(simplify(log), [
    'parent:pointerover(t=parent,r=null,b=true)',
    'root:pointerover(t=parent,r=null,b=true)',
    'root:pointerenter(t=root,r=null,b=false)',
    'parent:pointerenter(t=parent,r=null,b=false)',
  ], 'first entry from outside fires over on parent bubbling to root, then enter top-down on root then parent');

  log.length = 0;
  router.handleEvent({ type: 'pointermove', pointerId: 1, pointerType: 'mouse', clientX: 50, clientY: 50 });
  assert.equal(router.getHoverTarget(1, 'mouse'), child);
  assert.deepEqual(simplify(log), [
    'child:pointerover(t=child,r=parent,b=true)',
    'parent:pointerover(t=child,r=parent,b=true)',
    'root:pointerover(t=child,r=parent,b=true)',
    'child:pointerenter(t=child,r=parent,b=false)',
  ], 'parent -> descendant: NO pointerout/pointerleave on parent (or root), pointerover bubbles from child then pointerenter on child with relatedTarget=parent');
  assert.equal(log.some((e) => e.node === 'parent' && (e.type === 'pointerout' || e.type === 'pointerleave' || e.type === 'pointerenter')), false);

  log.length = 0;
  router.handleEvent({ type: 'pointermove', pointerId: 1, pointerType: 'mouse', clientX: 20, clientY: 20 });
  assert.equal(router.getHoverTarget(1, 'mouse'), parent);
  assert.deepEqual(simplify(log), [
    'child:pointerout(t=child,r=parent,b=true)',
    'parent:pointerout(t=child,r=parent,b=true)',
    'root:pointerout(t=child,r=parent,b=true)',
    'child:pointerleave(t=child,r=parent,b=false)',
  ], 'child -> parent: single pointerout dispatched on child (bubbles through parent/root with target=child), pointerleave only on child (non-bubbling), NO pointerenter on parent, NO duplicate pointerover');
  assert.equal(log.some((e) => e.target === 'parent'), false, 'no event targeted at parent itself when moving child -> parent');

  log.length = 0;
  router.handleEvent({ type: 'pointermove', pointerId: 1, pointerType: 'mouse', clientX: 50, clientY: 50 });
  log.length = 0;
  router.handleEvent({ type: 'pointermove', pointerId: 1, pointerType: 'mouse', clientX: 90, clientY: 50 });
  assert.deepEqual(simplify(log).filter((s) => s.includes('parent:')), [
    'parent:pointerout(t=child,r=sibling,b=true)',
    'parent:pointerover(t=sibling,r=child,b=true)',
  ], 'sibling -> sibling: parent gets bubbled pointerout/pointerover only, NEVER pointerenter/pointerleave');
  assert.equal(log.some((e) => e.node === 'parent' && (e.type === 'pointerenter' || e.type === 'pointerleave')), false);

  log.length = 0;
  router.handleEvent({ type: 'pointermove', pointerId: 1, pointerType: 'mouse', clientX: 50, clientY: 50 });
  assert.deepEqual(simplify(log), [
    'sibling:pointerout(t=sibling,r=child,b=true)',
    'parent:pointerout(t=sibling,r=child,b=true)',
    'root:pointerout(t=sibling,r=child,b=true)',
    'sibling:pointerleave(t=sibling,r=child,b=false)',
    'child:pointerover(t=child,r=sibling,b=true)',
    'parent:pointerover(t=child,r=sibling,b=true)',
    'root:pointerover(t=child,r=sibling,b=true)',
    'child:pointerenter(t=child,r=sibling,b=false)',
  ]);
});

test('M1064 direct pointerover/pointerout/pointerenter/pointerleave routing preserves bubbles, relatedTarget and return shape', () => {
  const { parent, child, router } = setupScene();
  const seen = [];
  child.addEventListener('pointerenter', (e) => seen.push(['child-enter', e.bubbles, e.cancelable, e.relatedTarget, e.target]));
  parent.addEventListener('pointerenter', (e) => seen.push(['parent-enter-bubble-check', e.bubbles]));
  child.addEventListener('pointerover', (e) => seen.push(['child-over', e.bubbles, e.relatedTarget]));

  const rEnter = router.handleEvent({
    type: 'pointerenter', pointerId: 1, pointerType: 'mouse', clientX: 50, clientY: 50,
    targetShell: child, relatedTarget: parent,
  });
  assert.equal(rEnter.dispatched, true);
  assert.equal(rEnter.target, child);
  assert.equal(rEnter.event.type, 'pointerenter');
  assert.equal(rEnter.event.bubbles, false);
  assert.equal(rEnter.event.cancelable, false);
  assert.equal(rEnter.event.relatedTarget, parent);

  const rOver = router.handleEvent({
    type: 'pointerover', pointerId: 1, pointerType: 'mouse', clientX: 50, clientY: 50,
    targetShell: child, relatedTarget: parent,
  });
  assert.equal(rOver.dispatched, true);
  assert.equal(rOver.event.bubbles, true);
  assert.equal(rOver.event.relatedTarget, parent);

  assert.deepEqual(seen, [
    ['child-enter', false, false, parent, child],
    ['child-over', true, parent],
  ]);

  const rOut = router.handleEvent({
    type: 'pointerout', pointerId: 1, pointerType: 'mouse', clientX: 20, clientY: 20,
    targetShell: child, relatedTarget: parent,
  });
  assert.equal(rOut.dispatched, true);
  assert.equal(rOut.target, child);
  assert.equal(rOut.event.relatedTarget, parent);
  assert.equal(rOut.event.bubbles, true);
});

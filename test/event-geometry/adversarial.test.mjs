import test from 'node:test';
import assert from 'node:assert/strict';

import { createPointerRouter } from '../../src/event-geometry/pointer-routing.mjs';
import { createSyncReadGuard } from '../../src/event-geometry/sync-read-guard.mjs';
import { createLayoutScheduler } from '../../src/layout-scheduler/scheduler.mjs';

// ---------------------------------------------------------------------------
// Self-contained UINode harness (mirrors pointer-routing.test.mjs conventions)
// ---------------------------------------------------------------------------

function makeNode(tagName = 'DIV', opts = {}) {
  const listeners = new Map();
  const node = {
    tagName,
    nodeType: 1,
    attrs: {},
    style: {},
    parentElement: opts.parentElement || null,
    children: [],
    isConnected: true,
    get _listeners() { return listeners; },
    addEventListener(type, handler, options = {}) {
      const capture = options === true || Boolean(options && options.capture);
      const once = Boolean(options && typeof options === 'object' && options.once);
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ handler, capture, once, removed: false });
    },
    setAttribute(name, value = '') { this.attrs[name] = String(value); },
    removeAttribute(name) { delete this.attrs[name]; },
    hasAttribute(name) { return name in this.attrs; },
    getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; },
    contains(other) {
      let cur = other || null;
      const seen = new Set();
      while (cur && !seen.has(cur)) {
        if (cur === this) return true;
        seen.add(cur);
        cur = cur.parentElement || cur.parentNode || null;
      }
      return false;
    },
    ...opts.extra,
  };
  return node;
}

function connect(parent, child) {
  child.parentElement = parent;
  parent.children.push(child);
  return child;
}

function makeDispatcher() {
  function invoke(node, evt, phase) {
    if (!node || !node._listeners) return;
    evt.currentTarget = node;
    evt.eventPhase = phase;
    for (const rec of (node._listeners.get(evt.type) || []).slice()) {
      if (rec.removed) continue;
      if (phase === 1 && !rec.capture) continue;
      if (phase === 3 && rec.capture) continue;
      if (rec.once) rec.removed = true;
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
    let p = target.parentElement || target.parentNode || null;
    while (p) { ancestors.push(p); p = p.parentElement || p.parentNode || null; }
    for (let i = ancestors.length - 1; i >= 0; i -= 1) {
      if (evt.propagationStopped || evt.immediatePropagationStopped) break;
      invoke(ancestors[i], evt, 1);
    }
    if (!evt.immediatePropagationStopped) invoke(target, evt, 2);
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

function makeSession(state, onDelta) {
  const calls = { delta: 0, full: 0 };
  return {
    calls,
    sendDelta(ops) {
      calls.delta += 1;
      if (onDelta) onDelta(ops, state);
      return { status: 0, boxesSoA: Float32Array.of(state.x, state.y, state.width, state.height) };
    },
    sendFull() {
      calls.full += 1;
      return { status: 0, boxesSoA: Float32Array.of(state.x, state.y, state.width, state.height) };
    },
  };
}

// ---------------------------------------------------------------------------
// ① Hit-test boundary semantics
// ---------------------------------------------------------------------------

test('M122 display:none / hidden ancestor hides descendants; visibility:visible child of hidden ancestor stays hittable', () => {
  const dispatchDomEvent = makeDispatcher();
  const root = makeNode('DIV');
  const hiddenWrap = connect(root, makeNode('DIV'));
  hiddenWrap.style.display = 'none';
  const childOfHidden = connect(hiddenWrap, makeNode('BUTTON'));
  const bg = connect(root, makeNode('BUTTON'));

  const hiddenAttrWrap = connect(root, makeNode('DIV'));
  hiddenAttrWrap.attrs.hidden = '';
  const childOfHiddenAttr = connect(hiddenAttrWrap, makeNode('BUTTON'));

  const visHiddenWrap = connect(root, makeNode('DIV'));
  visHiddenWrap.style.visibility = 'hidden';
  const plainVisChild = connect(visHiddenWrap, makeNode('BUTTON'));
  const visibleVisChild = connect(visHiddenWrap, makeNode('BUTTON'));
  visibleVisChild.style.visibility = 'visible';

  const clicks = [];
  for (const [name, node] of [
    ['childOfHidden', childOfHidden], ['bg', bg], ['childOfHiddenAttr', childOfHiddenAttr],
    ['plainVisChild', plainVisChild], ['visibleVisChild', visibleVisChild],
  ]) node.addEventListener('click', () => clicks.push(name));

  const hits = new Map();
  const router = createPointerRouter({
    hitTest: (x, y) => hits.get(`${x},${y}`) ?? null,
    dispatchDomEvent,
  });

  // display:none ancestor: descendant candidate is filtered, background wins.
  hits.set('1,1', [{ shell: bg }, { shell: childOfHidden }]);
  const r1 = router.handleEvent({ type: 'click', pointerId: 1, clientX: 1, clientY: 1 });
  assert.equal(r1.dispatched, true);
  assert.equal(r1.target, bg, 'display:none 子孙不命中，落到背景按钮');

  // Only the hidden descendant is offered: nothing is dispatched.
  hits.set('2,2', { shell: childOfHidden });
  const r2 = router.handleEvent({ type: 'click', pointerId: 1, clientX: 2, clientY: 2 });
  assert.equal(r2.dispatched, false, 'display:none 祖先下唯一候选不可命中');

  // [hidden] ancestor behaves the same.
  hits.set('3,3', { shell: childOfHiddenAttr });
  const r3 = router.handleEvent({ type: 'click', pointerId: 1, clientX: 3, clientY: 3 });
  assert.equal(r3.dispatched, false, '[hidden] 祖先下子孙不可命中');

  // visibility inherits: child without override is hidden...
  hits.set('4,4', { shell: plainVisChild });
  const r4 = router.handleEvent({ type: 'click', pointerId: 1, clientX: 4, clientY: 4 });
  assert.equal(r4.dispatched, false, '继承 visibility:hidden 的子节点不可命中');

  // ...but an explicit visibility:visible child overrides the ancestor.
  hits.set('5,5', { shell: visibleVisChild });
  const r5 = router.handleEvent({ type: 'click', pointerId: 1, clientX: 5, clientY: 5 });
  assert.equal(r5.dispatched, true, '显式 visibility:visible 子节点覆盖祖先 hidden');

  // elementFromPoint agrees with the same visibility rules.
  hits.set('6,6', { shell: childOfHidden });
  assert.equal(router.elementFromPoint(6, 6), null);
  hits.set('7,7', { shell: visibleVisChild });
  assert.equal(router.elementFromPoint(7, 7), visibleVisChild);
});

test('M122 multi-level visibility inheritance: nearest explicit value wins on both routes', () => {
  const dispatchDomEvent = makeDispatcher();
  const root = makeNode('DIV');

  // hidden > visible > plain leaf: the intermediate `visible` covers the
  // hidden grandparent, so the plain leaf is hittable (CSS inheritance).
  const hiddenGp = connect(root, makeNode('DIV'));
  hiddenGp.style.visibility = 'hidden';
  const visibleMid = connect(hiddenGp, makeNode('DIV'));
  visibleMid.style.visibility = 'visible';
  const plainLeaf = connect(visibleMid, makeNode('BUTTON'));

  // visible > hidden > plain leaf: nearest explicit `hidden` blocks it.
  const visibleGp = connect(root, makeNode('DIV'));
  visibleGp.style.visibility = 'visible';
  const hiddenMid = connect(visibleGp, makeNode('DIV'));
  hiddenMid.style.visibility = 'hidden';
  const plainLeaf2 = connect(hiddenMid, makeNode('BUTTON'));

  // hidden > inherit > plain leaf: `inherit` is not an explicit override.
  const hiddenGpI = connect(root, makeNode('DIV'));
  hiddenGpI.style.visibility = 'hidden';
  const inheritMid = connect(hiddenGpI, makeNode('DIV'));
  inheritMid.style.visibility = 'inherit';
  const plainLeaf3 = connect(inheritMid, makeNode('BUTTON'));

  // display:none grandparent > visibility:visible mid > plain leaf: the
  // display check still spans the whole chain and blocks the leaf.
  const displayGp = connect(root, makeNode('DIV'));
  displayGp.style.display = 'none';
  const visibleMidD = connect(displayGp, makeNode('DIV'));
  visibleMidD.style.visibility = 'visible';
  const plainLeaf4 = connect(visibleMidD, makeNode('BUTTON'));

  const hits = new Map();
  const router = createPointerRouter({
    hitTest: (x, y) => hits.get(`${x},${y}`) ?? null,
    dispatchDomEvent,
  });

  hits.set('1,1', [{ shell: plainLeaf }]);
  assert.equal(router.elementFromPoint(1, 1), plainLeaf, 'hidden>visible>plain 经 elementFromPoint 可命中');
  const r1 = router.handleEvent({ type: 'click', pointerId: 1, clientX: 1, clientY: 1 });
  assert.equal(r1.dispatched, true, 'hidden>visible>plain 经 handleEvent 可命中');
  assert.equal(r1.target, plainLeaf);

  hits.set('2,2', [{ shell: plainLeaf2 }]);
  assert.equal(router.elementFromPoint(2, 2), null, 'visible>hidden>plain 不可命中 (elementFromPoint)');
  assert.equal(
    router.handleEvent({ type: 'click', pointerId: 1, clientX: 2, clientY: 2 }).dispatched,
    false,
    'visible>hidden>plain 不可命中 (handleEvent)',
  );

  hits.set('3,3', [{ shell: plainLeaf3 }]);
  assert.equal(router.elementFromPoint(3, 3), null, 'hidden>inherit>plain 不可命中');

  hits.set('4,4', [{ shell: plainLeaf4 }]);
  assert.equal(router.elementFromPoint(4, 4), null, 'display:none 祖先全链拦截，visibility:visible 中间层不放行');
  assert.equal(
    router.handleEvent({ type: 'click', pointerId: 1, clientX: 4, clientY: 4 }).dispatched,
    false,
    'display:none 祖先下子孙不可命中 (handleEvent)',
  );
});

test('M122 {shell} wrapper candidates: child paints above parent regardless of z and list order', () => {
  const dispatchDomEvent = makeDispatcher();
  const root = makeNode('DIV');
  const parent = connect(root, makeNode('DIV'));
  parent.zIndex = 100;
  const child = connect(parent, makeNode('BUTTON'));
  child.zIndex = 1;

  const clicks = [];
  parent.addEventListener('click', () => clicks.push('parent'));
  child.addEventListener('click', () => clicks.push('child'));

  const hits = new Map();
  const router = createPointerRouter({
    hitTest: (x, y) => hits.get(`${x},${y}`) ?? null,
    dispatchDomEvent,
  });

  const orders = [
    ['1,1', () => [{ shell: parent }, { shell: child }]],
    ['2,2', () => [{ shell: child }, { shell: parent }]],
    ['3,3', () => [{ shell: child, zIndex: 1 }, { shell: parent, zIndex: 100 }]],
    ['4,4', () => [{ shell: parent, zIndex: 100 }, { shell: child, zIndex: 1 }]],
    ['5,5', () => [{ shell: parent }, { shell: { shell: child } }]],
  ];

  for (const [coord, build] of orders) {
    hits.set(coord, build());
    const [cx, cy] = coord.split(',').map(Number);
    assert.equal(router.elementFromPoint(cx, cy), child, `子压父：${coord} elementFromPoint 选子节点`);
    const res = router.handleEvent({ type: 'click', pointerId: 1, clientX: cx, clientY: cy });
    assert.equal(res.dispatched, true, `子压父：${coord} handleEvent 派发`);
    assert.equal(res.target, child, `子压父：${coord} handleEvent 选子节点（父 z=100 不压子）`);
  }
  // Each dispatched click targets the child first (then bubbles to the
  // parent), so the child handler leads every pair.
  assert.deepEqual(clicks, ['child', 'parent', 'child', 'parent', 'child', 'parent', 'child', 'parent', 'child', 'parent'], '点击先落在子节点再冒泡到父');

  // Direct (no wrapper) form must agree with the wrapper form.
  hits.set('6,6', [parent, child]);
  assert.equal(router.elementFromPoint(6, 6), child, '直传真实节点形态与 {shell} 包装形态结果一致');
});

test('M122 zero-area / negative-size candidates are skipped and fall through to the next candidate', () => {
  const dispatchDomEvent = makeDispatcher();
  const root = makeNode('DIV');
  const bg = connect(root, makeNode('BUTTON'));
  const zeroLogical = { shell: bg, width: 0, height: 0 };
  const negLogical = { shell: bg, width: -10, height: 20 };
  const zeroHeight = { shell: bg, width: 30, height: 0 };

  const clicks = [];
  bg.addEventListener('click', () => clicks.push('bg'));

  // Only degenerate candidates offered: no dispatch.
  const onlyZero = createPointerRouter({
    hitTest: () => [zeroLogical],
    dispatchDomEvent,
  });
  assert.equal(
    onlyZero.handleEvent({ type: 'click', pointerId: 1, clientX: 5, clientY: 5 }).dispatched,
    false,
    '零宽高逻辑节点不可命中',
  );

  // Degenerate top candidate must not shadow the real button beneath it.
  const withBg = createPointerRouter({
    hitTest: (x) => (x < 10 ? [zeroLogical, { shell: bg }] : [negLogical, { shell: bg }]),
    dispatchDomEvent,
  });
  const r1 = withBg.handleEvent({ type: 'click', pointerId: 1, clientX: 5, clientY: 5 });
  assert.equal(r1.dispatched, true);
  assert.equal(r1.target, bg);
  const r2 = withBg.handleEvent({ type: 'click', pointerId: 1, clientX: 15, clientY: 5 });
  assert.equal(r2.target, bg, '负宽候选同样穿透到下层');

  const zeroH = createPointerRouter({
    hitTest: () => [{ shell: bg, ...zeroHeight, width: 30, height: 0 }, { shell: bg }],
    dispatchDomEvent,
  });
  const r3 = zeroH.handleEvent({ type: 'click', pointerId: 1, clientX: 5, clientY: 5 });
  assert.equal(r3.dispatched, true, '零高候选不挡下层，正常按钮仍命中');
  assert.equal(clicks.length, 3);
});

test('M122 overlapping unrelated nodes: explicit z-index beats list order; equal z uses paint order', () => {
  const dispatchDomEvent = makeDispatcher();
  const root = makeNode('DIV');
  const low = connect(root, makeNode('BUTTON'));
  const high = connect(root, makeNode('BUTTON'));
  low.zIndex = 1;
  high.zIndex = 10;

  const clicks = [];
  low.addEventListener('click', () => clicks.push('low'));
  high.addEventListener('click', () => clicks.push('high'));

  // Low-z node listed last (would win on naive last-wins); high z must win.
  const zRouter = createPointerRouter({
    hitTest: () => [{ shell: high }, { shell: low }],
    dispatchDomEvent,
  });
  const r1 = zRouter.handleEvent({ type: 'click', pointerId: 1, clientX: 5, clientY: 5 });
  assert.equal(r1.target, high, '显式高 z 压过列表顺序，应命中顶层节点');

  // Reverse list order: same winner.
  const zRouter2 = createPointerRouter({
    hitTest: () => [{ shell: low }, { shell: high }],
    dispatchDomEvent,
  });
  assert.equal(zRouter2.handleEvent({ type: 'click', pointerId: 1, clientX: 5, clientY: 5 }).target, high);

  // Equal z: later in paint order (last) wins — matches runtime/geometry.mjs oracle.
  low.zIndex = 5;
  high.zIndex = 5;
  const eqRouter = createPointerRouter({
    hitTest: () => [{ shell: low }, { shell: high }],
    dispatchDomEvent,
  });
  assert.equal(eqRouter.handleEvent({ type: 'click', pointerId: 1, clientX: 5, clientY: 5 }).target, high,
    '同 z 时取绘制顺序靠后的节点');

  // Negative z drops below auto (0).
  low.zIndex = -2;
  delete high.zIndex;
  const negRouter = createPointerRouter({
    hitTest: () => [{ shell: low }, { shell: high }],
    dispatchDomEvent,
  });
  assert.equal(negRouter.handleEvent({ type: 'click', pointerId: 1, clientX: 5, clientY: 5 }).target, high);

  // Style-carried z-index without a model field.
  const styledLow = connect(root, makeNode('BUTTON'));
  styledLow.style['z-index'] = '3';
  const styledHigh = connect(root, makeNode('BUTTON'));
  styledHigh.style['z-index'] = '9';
  const styledRouter = createPointerRouter({
    hitTest: () => [{ shell: styledHigh }, { shell: styledLow }],
    dispatchDomEvent,
  });
  assert.equal(
    styledRouter.handleEvent({ type: 'click', pointerId: 1, clientX: 5, clientY: 5 }).target,
    styledHigh,
    'inline style 的 z-index 同样决定顶层',
  );

  // Sibling check with a shared styled container: children of the same
  // parent are unrelated to each other, so z still decides between them.
  const sibParent = connect(root, makeNode('DIV'));
  const sibLow = connect(sibParent, makeNode('BUTTON'));
  const sibHigh = connect(sibParent, makeNode('BUTTON'));
  sibLow.zIndex = 1;
  sibHigh.zIndex = 7;
  const sibRouter = createPointerRouter({
    hitTest: () => [{ shell: sibHigh }, { shell: sibLow }],
    dispatchDomEvent,
  });
  assert.equal(sibRouter.handleEvent({ type: 'click', pointerId: 1, clientX: 5, clientY: 5 }).target, sibHigh,
    '同父兄弟节点之间仍由 z 决定顶层');
});

test('M122 pointer-events:none parent passes through while auto child re-enables', () => {
  const dispatchDomEvent = makeDispatcher();
  const root = makeNode('DIV');
  const wrap = connect(root, makeNode('DIV'));
  wrap.style.pointerEvents = 'none';
  const passthrough = connect(wrap, makeNode('BUTTON'));
  const enabled = connect(wrap, makeNode('BUTTON'));
  enabled.style.pointerEvents = 'auto';
  const under = connect(root, makeNode('BUTTON'));

  const hits = new Map();
  const router = createPointerRouter({
    hitTest: (x, y) => hits.get(`${x},${y}`) ?? null,
    dispatchDomEvent,
  });

  hits.set('1,1', [{ shell: under }, { shell: passthrough }]);
  const r1 = router.handleEvent({ type: 'click', pointerId: 1, clientX: 1, clientY: 1 });
  assert.equal(r1.target, under, 'none 父下未覆盖的子节点穿透到下层');

  hits.set('2,2', [{ shell: under }, { shell: enabled }]);
  const r2 = router.handleEvent({ type: 'click', pointerId: 1, clientX: 2, clientY: 2 });
  assert.equal(r2.target, enabled, '子节点显式 auto 重新可命中');
});

// ---------------------------------------------------------------------------
// ② Coordinate transform / rounding / DPR
// ---------------------------------------------------------------------------

test('M122 nested scroll + translate: client coordinates map to local rounded values, DPR never multiplies CSS geometry', () => {
  // Client -> local for nested scrollers with translation. The router is
  // coordinate-passthrough (hitTest owns the transform); what must hold is:
  //  * the .5 tie rounds exactly like Math.round (the guard's existing
  //    integer-prop oracle in sync-read-guard.mjs uses Math.round), and
  //  * guard geometry reads return CSS px untouched by DPR.
  function clientToLocal(clientX, clientY, chain) {
    let x = clientX;
    let y = clientY;
    for (const step of chain) {
      x = Math.round((x - step.translateX + step.scrollLeft) * step.scale);
      y = Math.round((y - step.translateY + step.scrollTop) * step.scale);
    }
    return [x, y];
  }
  const chain = [
    { translateX: 10, translateY: 20, scrollLeft: 100, scrollTop: 50, scale: 1 },
    { translateX: 5, translateY: 5, scrollLeft: 0, scrollTop: 200, scale: 1 },
  ];
  // (115.5, 275.5) -> step1: round(205.5)=206, round(305.5)=306
  //                 -> step2: round(206-5)=201, round(306-5+200)=501
  assert.deepEqual(clientToLocal(115.5, 275.5, chain), [201, 501]);
  // Negative .5 ties follow Math.round (toward +Infinity), matching the guard oracle.
  assert.equal(Math.round(-2.5), -2);
  assert.equal(Math.round(2.5), 3);
  assert.deepEqual(clientToLocal(-12.5, -5, [{ translateX: 0, translateY: 0, scrollLeft: 0, scrollTop: 0, scale: 1 }]), [-12, -5]);

  // DPR: scheduler viewport carries dpr=2; guard reads must stay in CSS px.
  // The scheduler default boxCoordSpace is component-relative: session boxes
  // are stored as relative rects and the origin is added by _writeAbsoluteInto.
  // The mock session therefore returns the relative box (0,0,100,40); with
  // origin (10,20) the committed absolute box is (10,20,100,40) in CSS px.
  const state = { x: 0, y: 0, width: 100, height: 40 };
  const session = makeSession(state);
  const scheduler = createLayoutScheduler({ session });
  scheduler.registerInstance({
    instanceId: 'dpr-inst',
    relativeRects: [0, 0, 100, 40],
    originX: 10,
    originY: 20,
  });
  if (typeof scheduler.setViewport === 'function') {
    scheduler.setViewport({ width: 800, height: 600, dpr: 2, deferInvalidation: true });
  }
  const guard = createSyncReadGuard({ scheduler });
  const rect = guard.getBoundingClientRect('dpr-inst');
  assert.equal(rect.width, 100, 'getBoundingClientRect 返回 CSS px，不乘 DPR');
  assert.equal(rect.height, 40);
  assert.equal(rect.left, 10);
  assert.equal(guard.offsetWidth('dpr-inst'), 100);
  assert.equal(guard.offsetHeight('dpr-inst'), 40);
});

// ---------------------------------------------------------------------------
// ③ Sync-read guard flush semantics
// ---------------------------------------------------------------------------

test('M122 continuous sync reads flush exactly once; clean reads never flush', () => {
  const state = { x: 0, y: 0, width: 100, height: 40 };
  const session = makeSession(state, (ops) => {
    const last = ops[ops.length - 1];
    state.width = last.styleId;
  });
  const scheduler = createLayoutScheduler({ session });
  scheduler.registerInstance({ instanceId: 'once-inst', relativeRects: [0, 0, 100, 40] });
  const guard = createSyncReadGuard({ scheduler });

  // Clean reads: zero flushes.
  assert.equal(guard.offsetWidth('once-inst'), 100);
  assert.equal(guard.offsetHeight('once-inst'), 40);
  assert.equal(guard.syncFlushCount, 0, '无脏时同步读不触发空 flush');
  assert.equal(session.calls.delta, 0);
  assert.equal(guard.cleanReadHits, 2);

  // One dirty write, then many reads: exactly one flush, all reads fresh.
  scheduler.markStyleChange('once-inst', { kind: 'layout', ops: [{ op: 0x05, nodeId: 1, styleId: 180 }] });
  assert.equal(guard.offsetWidth('once-inst'), 180);
  assert.equal(guard.offsetWidth('once-inst'), 180, '第二次读到已更新几何');
  assert.equal(guard.getBoundingClientRect('once-inst').width, 180);
  assert.equal(guard.offsetHeight('once-inst'), 40);
  assert.equal(guard.getClientRects('once-inst')[0].width, 180);
  assert.equal(guard.syncFlushCount, 1, '连续多次同步读只 flush 一次');
  assert.equal(session.calls.delta, 1);
  assert.equal(guard.reason, 'geometry-read');

  // A second write re-dirties; the next read flushes exactly once more.
  scheduler.markStyleChange('once-inst', { kind: 'layout', ops: [{ op: 0x05, nodeId: 1, styleId: 260 }] });
  assert.equal(guard.offsetWidth('once-inst'), 260);
  assert.equal(guard.offsetWidth('once-inst'), 260);
  assert.equal(guard.syncFlushCount, 2);
  assert.equal(session.calls.delta, 2);

  // ensureFresh on a clean instance reports clean without flushing.
  const fresh = guard.ensureFresh('once-inst', { api: 'offsetWidth' });
  assert.equal(fresh.flushed, false);
  assert.equal(fresh.clean, true);
  assert.equal(guard.syncFlushCount, 2, '干净 ensureFresh 0 次 flush');
});

test('M122 flush failure throws SyncReadFlushError instead of returning stale geometry', () => {
  const state = { x: 0, y: 0, width: 100, height: 40 };
  const session = {
    sendDelta() { throw new Error('kernel exploded'); },
    sendFull() { throw new Error('kernel exploded'); },
  };
  const scheduler = createLayoutScheduler({ session });
  scheduler.registerInstance({ instanceId: 'boom-inst', relativeRects: [0, 0, 100, 40] });
  const guard = createSyncReadGuard({ scheduler });

  scheduler.markStyleChange('boom-inst', { kind: 'layout', ops: [{ op: 0x05, nodeId: 1, styleId: 999 }] });

  let thrown = null;
  try {
    guard.offsetWidth('boom-inst');
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown, 'flush 失败时同步读必须抛错，不能返回旧几何冒充新鲜值');
  assert.equal(thrown.name, 'SyncReadFlushError');
  assert.equal(thrown.reason, 'geometry-read');
  assert.equal(thrown.instanceId, 'boom-inst');
  assert.match(thrown.message, /SyncReadGuard\.offsetWidth/);
  assert.match(thrown.message, /kernel exploded/);
});

test('M122 flush summary reporting failed instances also throws', () => {
  const state = { x: 0, y: 0, width: 100, height: 40 };
  const baseSession = makeSession(state);
  const scheduler = createLayoutScheduler({ session: baseSession });
  scheduler.registerInstance({ instanceId: 'sum-inst', relativeRects: [0, 0, 100, 40] });
  const guard = createSyncReadGuard({ scheduler });

  // Wrap flush so it reports a failure for this instance without throwing.
  const realFlush = scheduler.flush.bind(scheduler);
  scheduler.flush = (reason) => {
    const summary = realFlush(reason);
    return Object.assign({}, summary, { failedInstanceIds: ['sum-inst'] });
  };

  scheduler.markStyleChange('sum-inst', { kind: 'layout', ops: [{ op: 0x05, nodeId: 1, styleId: 120 }] });
  assert.throws(
    () => guard.offsetWidth('sum-inst'),
    (err) => err.name === 'SyncReadFlushError' && err.instanceId === 'sum-inst',
    'flush 汇总报告失败实例时同步读抛明确错误',
  );
});

// ---------------------------------------------------------------------------
// Fuzz: random points vs independent naive reference
// ---------------------------------------------------------------------------

test('M122 fuzz: 2000+ random points match independent naive hit reference', () => {
  const dispatchDomEvent = makeDispatcher();
  const root = makeNode('DIV');

  // Deterministic PRNG (mulberry32) so failures reproduce.
  function mulberry32(seed) {
    return function rand() {
      seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const rand = mulberry32(0x122abc);

  // Build a paint-ordered list of boxes: back-to-front, later = on top.
  // Each box is a BUTTON shell with an explicit rect + optional z/display/pe flags.
  const boxes = [];
  for (let i = 0; i < 40; i += 1) {
    const w = 10 + Math.floor(rand() * 180);
    const h = 10 + Math.floor(rand() * 120);
    const x = Math.floor(rand() * 400);
    const y = Math.floor(rand() * 300);
    const shell = connect(root, makeNode('BUTTON'));
    shell.id = `box-${i}`;
    const box = {
      id: i,
      shell,
      x, y, w, h,
      z: rand() < 0.5 ? Math.floor(rand() * 5) - 2 : null,
      displayNone: rand() < 0.08,
      peNone: rand() < 0.12,
      peAutoOverride: false,
    };
    if (box.z !== null) shell.zIndex = box.z;
    if (box.displayNone) shell.style.display = 'none';
    if (box.peNone) shell.style.pointerEvents = 'none';
    boxes.push(box);
  }
  // A couple of zero-area distractors on top of the stack.
  for (const [x, y] of [[50, 50], [200, 150]]) {
    const shell = connect(root, makeNode('BUTTON'));
    boxes.push({ id: boxes.length, shell, x, y, w: 0, h: 30, z: 99, displayNone: false, peNone: false, peAutoOverride: false });
    shell.zIndex = 99;
  }

  // Independent naive reference: iterate back-to-front, keep the last
  // eligible box whose containment (inclusive, matching runtime oracle)
  // holds. Deliberately written without the router's candidate sorting.
  function naiveHit(px, py) {
    let winner = null;
    for (const box of boxes) {
      if (box.displayNone) continue;
      if (box.peNone && !box.peAutoOverride) continue;
      if (box.w <= 0 || box.h <= 0) continue;
      if (px < box.x || px > box.x + box.w) continue;
      if (py < box.y || py > box.y + box.h) continue;
      const z = box.z ?? 0;
      if (winner === null) { winner = { box, z }; continue; }
      // z-aware: higher z wins regardless of order; equal z: later wins.
      if (z > winner.z || z === winner.z) winner = { box, z };
    }
    return winner ? winner.box.shell : null;
  }

  const hitTest = (gx, gy) => {
    const list = [];
    for (const box of boxes) {
      if (gx >= box.x && gx <= box.x + box.w && gy >= box.y && gy <= box.y + box.h) {
        list.push(Object.assign({ shell: box.shell }, box.z !== null ? { zIndex: box.z } : {}));
      }
    }
    return list.length ? list : null;
  };

  const router = createPointerRouter({ hitTest, dispatchDomEvent });

  let checked = 0;
  let mismatches = 0;
  const mismatchesLog = [];
  for (let i = 0; i < 2600; i += 1) {
    const px = Math.floor(rand() * 620) - 10;
    const py = Math.floor(rand() * 440) - 10;
    const expected = naiveHit(px, py);
    const got = router.elementFromPoint(px, py);
    checked += 1;
    if (got !== expected) {
      mismatches += 1;
      if (mismatchesLog.length < 5) mismatchesLog.push(`(${px},${py}) expected=${expected?.tagName ?? expected} got=${got?.tagName ?? got}`);
    }
  }
  assert.ok(checked >= 2000, `fuzz 至少 2000 点，实际 ${checked}`);
  assert.equal(mismatches, 0, `随机点命中与朴素参考逐点一致；不匹配示例: ${mismatchesLog.join('; ')}`);

  // Boundary pixels: exact edges are inclusive on all four sides (oracle).
  // Pick a clean visible box and probe its four corners + just-outside points.
  const probe = boxes.find((b) => !b.displayNone && !b.peNone && b.w > 0 && b.h > 0);
  assert.ok(probe);
  for (const [px, py, inside] of [
    [probe.x, probe.y, true],
    [probe.x + probe.w, probe.y + probe.h, true],
    [probe.x - 1, probe.y, false],
    [probe.x, probe.y - 1, false],
  ]) {
    const expected = naiveHit(px, py);
    const got = router.elementFromPoint(px, py);
    assert.equal(got, expected, `边界点 (${px},${py}) 与参考一致`);
    if (inside && expected !== probe.shell) {
      // Another box may legitimately paint above; just record consistency.
    }
  }
});

// ---------------------------------------------------------------------------
// M158 二次对抗复核回归：display 归一、pointer-events initial、faulted 读
// ---------------------------------------------------------------------------

test('M158 display values normalize case and whitespace on the node and ancestors', () => {
  const dispatchDomEvent = makeDispatcher();
  const root = makeNode('DIV');
  const upperNone = connect(root, makeNode('DIV'));
  upperNone.style.display = 'NONE';
  const underUpper = connect(upperNone, makeNode('BUTTON'));
  const spacedNone = connect(root, makeNode('DIV'));
  spacedNone.style.display = ' none ';
  const underSpaced = connect(spacedNone, makeNode('BUTTON'));
  const fieldNone = connect(root, makeNode('DIV'));
  fieldNone.display = 'None';
  const underField = connect(fieldNone, makeNode('BUTTON'));
  const shown = connect(root, makeNode('DIV'));
  shown.style.display = ' block ';
  const underShown = connect(shown, makeNode('BUTTON'));

  const hits = new Map();
  const router = createPointerRouter({
    hitTest: (x, y) => hits.get(`${x},${y}`) ?? null,
    dispatchDomEvent,
  });

  hits.set('1,1', [{ shell: underUpper }]);
  assert.equal(router.elementFromPoint(1, 1), null, 'display:"NONE" 祖先拦截子孙');
  assert.equal(
    router.handleEvent({ type: 'click', pointerId: 1, clientX: 1, clientY: 1 }).dispatched,
    false,
    'display:"NONE" 子孙不可命中 (handleEvent)',
  );

  hits.set('2,2', [{ shell: underSpaced }]);
  assert.equal(router.elementFromPoint(2, 2), null, 'display:" none " 祖先拦截子孙');

  hits.set('3,3', [{ shell: underField }]);
  assert.equal(router.elementFromPoint(3, 3), null, 'display 字段 "None" 祖先拦截子孙');

  hits.set('4,4', [{ shell: underShown }]);
  assert.equal(router.elementFromPoint(4, 4), underShown, 'display:" block " 不拦截子孙');
});

test('M158 pointer-events initial resolves to auto instead of inheriting ancestor none', () => {
  const dispatchDomEvent = makeDispatcher();
  const root = makeNode('DIV');
  const wrap = connect(root, makeNode('DIV'));
  wrap.style.pointerEvents = 'none';
  const initialLeaf = connect(wrap, makeNode('BUTTON'));
  initialLeaf.style.pointerEvents = 'initial';
  const under = connect(root, makeNode('BUTTON'));

  const hits = new Map();
  const router = createPointerRouter({
    hitTest: (x, y) => hits.get(`${x},${y}`) ?? null,
    dispatchDomEvent,
  });

  hits.set('1,1', [{ shell: under }, { shell: initialLeaf }]);
  const res = router.handleEvent({ type: 'click', pointerId: 1, clientX: 1, clientY: 1 });
  assert.equal(res.dispatched, true);
  assert.equal(res.target, initialLeaf, 'pointer-events:initial 子节点按初始值 auto 命中，不穿透到下层');
  assert.equal(router.elementFromPoint(1, 1), initialLeaf);
});

test('M158 flush failure is loud once; faulted isolation is scheduler baseline, recovery via a new write re-flushes fresh', () => {
  const state = { width: 100 };
  let failFlush = true;
  const session = {
    sendDelta() {
      if (failFlush) throw new Error('kernel down');
      return { status: 0, boxesSoA: Float32Array.of(0, 0, state.width, 40) };
    },
    sendFull() {
      if (failFlush) throw new Error('kernel down');
      return { status: 0, boxesSoA: Float32Array.of(0, 0, state.width, 40) };
    },
  };
  const scheduler = createLayoutScheduler({ session });
  scheduler.registerInstance({ instanceId: 'f-inst', relativeRects: [0, 0, 100, 40] });
  const guard = createSyncReadGuard({ scheduler });

  scheduler.markStyleChange('f-inst', { kind: 'layout', ops: [{ op: 0x05, nodeId: 1, styleId: 1 }] });
  assert.throws(
    () => guard.offsetWidth('f-inst'),
    (err) => err.name === 'SyncReadFlushError' && err.instanceId === 'f-inst',
    '首次 flush 失败响亮抛 SyncReadFlushError，不返回旧几何冒充新鲜值',
  );
  const record = scheduler.records.get('f-inst');
  assert.equal(record.faulted, true, '失败后记录隔离为 faulted（scheduler 基线语义）');

  // Baseline (recorded by the M122 review): while faulted, ordinary flushes
  // skip the record and reads serve the last committed box. The guard must
  // not change scheduler dirty semantics to force a retry here.
  assert.equal(guard.offsetWidth('f-inst'), 100, 'faulted 隔离期间读返回最后提交盒（基线 evaluateNeed 语义）');

  // Recovery path: a new layout write clears faulted; the next read flushes
  // exactly once and serves the refreshed geometry.
  failFlush = false;
  state.width = 176;
  scheduler.markStyleChange('f-inst', { kind: 'layout', ops: [{ op: 0x05, nodeId: 1, styleId: 2 }] });
  const flushesBefore = guard.syncFlushCount;
  assert.equal(guard.offsetWidth('f-inst'), 176, '新写清除 faulted 后读经 flush 拿到新几何');
  assert.equal(guard.syncFlushCount, flushesBefore + 1, '恢复读恰好 flush 一次');
  assert.equal(guard.offsetWidth('f-inst'), 176);
  assert.equal(guard.syncFlushCount, flushesBefore + 1, '干净后不再 flush');
});

test('M158 faulted record with only an origin move stays readable and keeps local origin commit working', () => {
  let failFlush = true;
  const session = {
    sendDelta: () => {
      if (failFlush) throw new Error('kernel down');
      return { status: 0, boxesSoA: Float32Array.of(0, 0, 100, 40) };
    },
    sendFull: () => {
      if (failFlush) throw new Error('kernel down');
      return { status: 0, boxesSoA: Float32Array.of(0, 0, 100, 40) };
    },
  };
  const scheduler = createLayoutScheduler({ session });
  scheduler.registerInstance({ instanceId: 'fo-inst', relativeRects: [0, 0, 100, 40], originX: 0, originY: 0 });
  const guard = createSyncReadGuard({ scheduler });

  scheduler.markStyleChange('fo-inst', { kind: 'layout', ops: [{ op: 0x05, nodeId: 1, styleId: 1 }] });
  assert.throws(() => guard.offsetWidth('fo-inst'), (err) => err.name === 'SyncReadFlushError');

  // Pure origin move on the faulted record: the read must reflect the new
  // origin (scheduler commits it locally) instead of erroring or going stale.
  scheduler.setOrigin('fo-inst', 30, 40);
  failFlush = false;
  const rect = guard.getBoundingClientRect('fo-inst');
  assert.equal(rect.left, 30, 'faulted 记录纯 origin 平移后 guard 读反映新原点');
  assert.equal(rect.top, 40);
  assert.equal(rect.width, 100);

  // A clean-armed child under a faulted parent: the child's absolute box
  // depends only on its relative rect plus the origin chain (already
  // committed), so the child read is a legitimate clean hit while the
  // parent stays isolated. This pins the baseline boundary instead of
  // forcing scheduler dirty semantics from the guard side.
  const cleanBefore = guard.cleanReadHits;
  const parent = scheduler.registerInstance({ instanceId: 'fo-parent', relativeRects: [0, 0, 200, 200] });
  scheduler.registerInstance({ instanceId: 'fo-child', parentInstanceId: 'fo-parent', relativeRects: [5, 5, 80, 30], originX: 0, originY: 0 });
  failFlush = true;
  scheduler.markStyleChange('fo-parent', { kind: 'layout', ops: [{ op: 0x05, nodeId: 1, styleId: 1 }] });
  assert.throws(() => guard.offsetWidth('fo-parent'), (err) => err.name === 'SyncReadFlushError');
  failFlush = false;
  const childRect = guard.getBoundingClientRect('fo-child');
  assert.equal(childRect.width, 80);
  assert.equal(childRect.left, 5);
  assert.equal(guard.cleanReadHits, cleanBefore + 1, '子盒只依赖已提交 origin 链，干净命中成立');
  assert.equal(parent.faulted, true, '父 faulted 隔离语义不变（不被子读反复重试）');
});

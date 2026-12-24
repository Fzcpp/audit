import test from 'node:test';
import assert from 'node:assert/strict';

import { createPointerRouter } from '../../src/event-geometry/pointer-routing.mjs';
import { createSyncReadGuard } from '../../src/event-geometry/sync-read-guard.mjs';
import { createLayoutScheduler } from '../../src/layout-scheduler/scheduler.mjs';
import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { hitTest as runtimeHitTest } from '../../src/runtime/geometry.mjs';

function makeUINode(tagName = 'DIV', opts = {}) {
  const listeners = new Map();
  const node = {
    tagName,
    nodeType: 1,
    attrs: {},
    style: {},
    parentElement: opts.parentElement || null,
    children: [],
    isConnected: true,
    inert: false,
    get inertFlag() { return this.inert; },
    addEventListener(type, handler, options = {}) {
      const capture = options === true || Boolean(options && options.capture);
      const once = Boolean(options && typeof options === 'object' && options.once);
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ handler, capture, once, removed: false });
    },
    removeEventListener(type, handler, options = {}) {
      const capture = options === true || Boolean(options && options.capture);
      const list = listeners.get(type) || [];
      for (const rec of list) {
        if (rec.handler === handler && rec.capture === capture) rec.removed = true;
      }
    },
    setAttribute(name, value = '') {
      this.attrs[name] = String(value);
      if (name === 'inert') this.inert = true;
    },
    removeAttribute(name) {
      delete this.attrs[name];
      if (name === 'inert') this.inert = false;
    },
    hasAttribute(name) {
      return name in this.attrs;
    },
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
    getAttribute(name) {
      return name in this.attrs ? this.attrs[name] : null;
    },
    get _listeners() { return listeners; },
    ...opts.extra,
  };
  if (opts.inertAttr !== undefined) node.attrs.inert = opts.inertAttr;
  if (opts.inert !== undefined) node.inert = opts.inert;
  return node;
}

function connect(parent, child) {
  child.parentElement = parent;
  parent.children.push(child);
  return child;
}

// Chrome-aligned 3-phase dispatch mock: captures along ancestors, target in registration order, bubble up.
function makeMockDomDispatcher() {
  const records = [];
  function invokeOnNode(node, evt, phase) {
    if (!node || !node._listeners) return;
    evt.currentTarget = node;
    evt.eventPhase = phase;
    const list = (node._listeners.get(evt.type) || []).slice();
    for (const rec of list) {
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

  function dispatchDomEvent(target, evt) {
    records.push({ target, type: evt.type, pointerId: evt.pointerId, pointerType: evt.pointerType });
    const ancestors = [];
    let p = target.parentElement || target.parentNode || null;
    while (p) {
      ancestors.push(p);
      p = p.parentElement || p.parentNode || null;
    }
    for (let i = ancestors.length - 1; i >= 0; i -= 1) {
      if (evt.propagationStopped || evt.immediatePropagationStopped || evt.__immStop) break;
      invokeOnNode(ancestors[i], evt, 1);
    }
    if (!evt.immediatePropagationStopped && !evt.__immStop) {
      invokeOnNode(target, evt, 2);
    }
    if (evt.bubbles !== false) {
      for (let i = 0; i < ancestors.length; i += 1) {
        if (evt.propagationStopped || evt.immediatePropagationStopped || evt.__immStop) break;
        invokeOnNode(ancestors[i], evt, 3);
      }
    }
    evt.eventPhase = 0;
    evt.currentTarget = null;
    return !evt.defaultPrevented;
  }
  return { dispatchDomEvent, records };
}

test('③ 嵌套卡牌内层逻辑槽 hitTest 映射回宿主卡牌按钮 UINode，点击回调只触发一次', () => {
  const dom = makeMockDomDispatcher();
  const root = makeUINode('DIV');
  const collection = connect(root, makeUINode('DIV'));
  const cardButton = connect(collection, makeUINode('BUTTON'));
  cardButton.instanceId = 'card-btn-inst';
  cardButton.setAttribute('class', 'card-btn');

  let buttonClicks = 0;
  let collectionClicks = 0;
  let lastButtonEvent = null;
  cardButton.addEventListener('click', (e) => {
    buttonClicks += 1;
    lastButtonEvent = e;
  });
  collection.addEventListener('click', () => { collectionClicks += 1; });

  // 逻辑槽树：内层 slot 本身不是 UINode，也没有直接 shell 字段
  const innerArtSlot = { id: 'inner-art', instanceId: 'slot-art-inst', kind: 'image-slot' };
  const hostLogicalNode = { id: 'card-root-logical', shell: cardButton, isHost: true };
  const innerCostSlot = { id: 'inner-cost', instanceId: 'slot-cost-inst', parent: hostLogicalNode };

  const instanceMap = new Map([
    ['card-btn-inst', { instanceId: 'card-btn-inst', shell: cardButton }],
    ['slot-art-inst', { instanceId: 'slot-art-inst', shell: cardButton, host: hostLogicalNode }],
  ]);

  const orderLog = [];
  const guardCalls = [];
  const geometryGuard = {
    ensureFresh(target) {
      orderLog.push('guard');
      guardCalls.push(target);
    },
  };
  const hitCalls = [];
  const hitTest = (x, y) => {
    orderLog.push('hitTest');
    hitCalls.push([x, y]);
    if (x >= 10 && x <= 100 && y >= 10 && y <= 90) return innerArtSlot;
    if (x > 100 && x <= 200) return [hostLogicalNode, innerCostSlot];
    return null;
  };

  const router = createPointerRouter({
    hitTest,
    getInstance: (ref) => (typeof ref === 'string' ? instanceMap.get(ref) : instanceMap.get(ref?.instanceId)),
    dispatchDomEvent: dom.dispatchDomEvent,
    geometryGuard,
  });

  const evt1 = { type: 'click', pointerId: 1, pointerType: 'mouse', clientX: 40, clientY: 40, targetShell: cardButton, timeStamp: 10 };
  const res1 = router.handleEvent(evt1);
  assert.equal(res1.dispatched, true);
  assert.equal(res1.target, cardButton, '映射回宿主卡牌按钮 UINode 外壳');
  assert.equal(res1.hitNode, innerArtSlot, 'hitTest 命中的最深逻辑槽被记录');
  assert.equal(buttonClicks, 1, '按钮上的闭包 click 回调只触发一次');
  assert.equal(collectionClicks, 1, '容器冒泡监听也只走真实冒泡一次，不被重复手动派发');
  assert.equal(lastButtonEvent.target, cardButton);
  assert.equal(lastButtonEvent.pointerId, 1);
  assert.deepEqual(orderLog.slice(0, 2), ['guard', 'hitTest'], 'IR 托管 targetShell 命中前先经 geometryGuard 再 hitTest');
  assert.equal(guardCalls[0], cardButton);

  // 通过逻辑父链 parent 映射到 hostLogicalNode.shell
  const evt2 = { type: 'click', pointerId: 1, pointerType: 'mouse', clientX: 150, clientY: 40, targetShell: collection, timeStamp: 20 };
  router.handleEvent(evt2);
  assert.equal(buttonClicks, 2, '即使 input.targetShell 是外层容器，也按 hitTest 内层槽映射到正确卡牌按钮');
  assert.equal(collectionClicks, 2);

  // 点击空白（hitTest 返回 null）→ 不点按钮也不误派发给容器；显式 fallbackToTargetShell 时才回退 targetShell
  const missBlank = router.handleEvent({ type: 'click', pointerId: 1, clientX: 999, clientY: 999, targetShell: collection, timeStamp: 30 });
  assert.equal(missBlank.dispatched, false);
  assert.equal(buttonClicks, 2);
  assert.equal(collectionClicks, 2);

  const missFallback = router.handleEvent({ type: 'click', pointerId: 1, clientX: 999, clientY: 999, targetShell: collection, fallbackToTargetShell: true, timeStamp: 31 });
  assert.equal(missFallback.dispatched, true);
  assert.equal(missFallback.target, collection);
  assert.equal(buttonClicks, 2);
  assert.equal(collectionClicks, 3);
});

test('④ 多指 pointerId=1,2 交替 down/move/up 不串线，pointerType:"touch" 与 isPrimary 保留，pointerId=0 不被吞', () => {
  const dom = makeMockDomDispatcher();
  const root = makeUINode('DIV');
  const btnA = connect(root, makeUINode('BUTTON'));
  const btnB = connect(root, makeUINode('BUTTON'));
  btnA.instanceId = 'a';
  btnB.instanceId = 'b';

  const logA = [];
  const logB = [];
  for (const [node, log] of [[btnA, logA], [btnB, logB]]) {
    for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel']) {
      node.addEventListener(type, (e) => log.push({ type: e.type, pointerId: e.pointerId, pointerType: e.pointerType, isPrimary: e.isPrimary }));
    }
  }

  const hitTest = (x) => (x < 100 ? { instanceId: 'a', shell: btnA } : { instanceId: 'b', shell: btnB });
  const router = createPointerRouter({
    hitTest,
    dispatchDomEvent: dom.dispatchDomEvent,
  });

  // 指 1 按 A，指 2 按 B
  router.handleEvent({ type: 'pointerdown', pointerId: 1, pointerType: 'touch', clientX: 20, clientY: 20, targetShell: btnA });
  router.handleEvent({ type: 'pointerdown', pointerId: 2, pointerType: 'touch', clientX: 120, clientY: 20, targetShell: btnB });
  assert.equal(router.getActivePointers().length, 2, '两根手指并存于 activePointers，不互相覆盖');

  // 交叉移动：指 1 移到 B 上方、指 2 移到 A 上方（触摸隐式捕获到各自 down 目标，互不串线）
  router.handleEvent({ type: 'pointermove', pointerId: 1, pointerType: 'touch', clientX: 125, clientY: 25, targetShell: btnB });
  router.handleEvent({ type: 'pointermove', pointerId: 2, pointerType: 'touch', clientX: 15, clientY: 25, targetShell: btnA });

  // 先抬指 2：只结束指 2，指 1 仍保持按下并可继续移动
  router.handleEvent({ type: 'pointerup', pointerId: 2, pointerType: 'touch', clientX: 15, clientY: 25, targetShell: btnA });
  router.handleEvent({ type: 'pointermove', pointerId: 1, pointerType: 'touch', clientX: 30, clientY: 30 });
  router.handleEvent({ type: 'pointerup', pointerId: 1, pointerType: 'touch', clientX: 35, clientY: 35 });

  assert.deepEqual(logA.map((e) => [e.type, e.pointerId]), [
    ['pointerdown', 1], ['pointermove', 1], ['pointermove', 1], ['pointerup', 1],
  ]);
  assert.deepEqual(logB.map((e) => [e.type, e.pointerId]), [
    ['pointerdown', 2], ['pointermove', 2], ['pointerup', 2],
  ]);
  assert.ok(logA.every((e) => e.pointerType === 'touch'), 'A 上所有事件 pointerType 保持 touch');
  assert.ok(logB.every((e) => e.pointerType === 'touch'), 'B 上所有事件 pointerType 保持 touch');
  assert.equal(logA[0].isPrimary, true);
  assert.equal(logB[0].isPrimary, false, '第二根手指 isPrimary=false');
  assert.equal(router.getActivePointers().length, 0);

  // pointerId=0 合法值保留
  const zeroEvents = [];
  btnA.addEventListener('pointerdown', (e) => zeroEvents.push(e.pointerId));
  router.handleEvent({ type: 'pointerdown', pointerId: 0, pointerType: 'pen', clientX: 20, clientY: 20, targetShell: btnA });
  assert.deepEqual(zeroEvents, [0], 'pointerId=0 不被 || 1 变成 1');
  router.handleEvent({ type: 'pointerup', pointerId: 0, clientX: 20, clientY: 20, targetShell: btnA });
  assert.equal(router.getActivePointers().length, 0);
});

test('⑤ setPointerCapture 后 move 移出元素仍发给捕获目标，up 后释放并触发 lostpointercapture', () => {
  const dom = makeMockDomDispatcher();
  const root = makeUINode('DIV');
  const captureBtn = connect(root, makeUINode('BUTTON'));
  const otherBox = connect(root, makeUINode('DIV'));
  captureBtn.instanceId = 'cap';
  otherBox.instanceId = 'other';

  const events = [];
  for (const type of ['pointerdown', 'gotpointercapture', 'pointermove', 'pointerup', 'lostpointercapture']) {
    captureBtn.addEventListener(type, (e) => {
      events.push(e.type);
      if (e.type === 'pointerdown') {
        e.target.setPointerCapture(e.pointerId);
      }
    });
  }
  otherBox.addEventListener('pointermove', (e) => events.push(`other:${e.type}`));

  const hitTest = (x, y) => {
    if (x >= 0 && x <= 50 && y >= 0 && y <= 50) return { shell: captureBtn };
    return { shell: otherBox };
  };
  const router = createPointerRouter({
    hitTest,
    dispatchDomEvent: dom.dispatchDomEvent,
  });

  router.handleEvent({ type: 'pointerdown', pointerId: 7, pointerType: 'mouse', clientX: 10, clientY: 10, targetShell: captureBtn });
  assert.equal(captureBtn.hasPointerCapture(7), true, 'UINode 上的 hasPointerCapture 方法生效');
  assert.equal(router.hasPointerCapture(captureBtn, 7), true);
  assert.equal(router.hasPointerCapture(7), true);
  assert.equal(router.getPointerCaptureTarget(7), captureBtn);

  // 坐标移到 (400, 400) 远离捕获元素：仍定向给捕获目标
  router.handleEvent({ type: 'pointermove', pointerId: 7, pointerType: 'mouse', clientX: 400, clientY: 400, targetShell: otherBox });
  assert.deepEqual(events, ['pointerdown', 'gotpointercapture', 'pointermove'], 'gotpointercapture 在 pointermove 前触发，移出坐标未发给 otherBox');

  router.handleEvent({ type: 'pointerup', pointerId: 7, pointerType: 'mouse', clientX: 400, clientY: 400, targetShell: otherBox });
  assert.equal(captureBtn.hasPointerCapture(7), false, 'pointerup 后自动释放捕获');
  assert.equal(router.hasPointerCapture(7), false);
  assert.deepEqual(events, [
    'pointerdown', 'gotpointercapture', 'pointermove', 'pointerup', 'lostpointercapture',
  ]);

  // 捕获释放后新 move 按坐标命中 otherBox
  router.handleEvent({ type: 'pointermove', pointerId: 7, pointerType: 'mouse', clientX: 400, clientY: 400, targetShell: otherBox });
  assert.equal(events[events.length - 1], 'other:pointermove');

  // 手动 releasePointerCapture 幂等不抛错
  router.setPointerCapture(otherBox, 9);
  assert.equal(router.hasPointerCapture(9), true);
  assert.equal(router.releasePointerCapture(otherBox, 9), true);
  assert.equal(router.hasPointerCapture(9), false);
  assert.equal(router.releasePointerCapture(otherBox, 9), false);

  // strictPointerCapture 校验非活动 pointerId 抛 NotFoundError
  const strictRouter = createPointerRouter({ strictPointerCapture: true });
  assert.throws(() => strictRouter.setPointerCapture(otherBox, 99), /NotFoundError/);
});

test('pointercancel 清理捕获并派发取消与 lostpointercapture，后续迟到 pointerup 不重复结束', () => {
  const dom = makeMockDomDispatcher();
  const root = makeUINode('DIV');
  const pad = connect(root, makeUINode('DIV'));
  pad.instanceId = 'pad';

  const seq = [];
  for (const type of ['pointerdown', 'gotpointercapture', 'pointercancel', 'pointerup', 'lostpointercapture']) {
    pad.addEventListener(type, (e) => {
      seq.push(e.type);
      if (e.type === 'pointerdown') e.target.setPointerCapture(e.pointerId);
    });
  }
  const router = createPointerRouter({
    hitTest: () => ({ shell: pad }),
    dispatchDomEvent: dom.dispatchDomEvent,
  });

  router.handleEvent({ type: 'pointerdown', pointerId: 5, pointerType: 'touch', clientX: 10, clientY: 10, targetShell: pad });
  router.handleEvent({ type: 'pointercancel', pointerId: 5, pointerType: 'touch', clientX: 12, clientY: 12, targetShell: pad });
  assert.equal(pad.hasPointerCapture(5), false);
  assert.equal(router.getActivePointers().length, 0);
  assert.deepEqual(seq, ['pointerdown', 'gotpointercapture', 'pointercancel', 'lostpointercapture']);

  const lateUp = router.handleEvent({ type: 'pointerup', pointerId: 5, pointerType: 'touch', clientX: 12, clientY: 12, targetShell: pad });
  assert.equal(lateUp.dispatched, false, 'cancel 后同 pointerId 的迟到 up 被忽略（恰一次终态）');
  assert.deepEqual(seq, ['pointerdown', 'gotpointercapture', 'pointercancel', 'lostpointercapture']);

  const secondCancel = router.handleEvent({ type: 'pointercancel', pointerId: 5, pointerType: 'touch', clientX: 12, clientY: 12, targetShell: pad });
  assert.equal(secondCancel.dispatched, false, 'cancel 后重复 cancel 也不重复派发');
  assert.deepEqual(seq, ['pointerdown', 'gotpointercapture', 'pointercancel', 'lostpointercapture']);
});

test('⑥ inert 与 pointer-events:none 屏蔽点击（含祖先 inert、布尔空串 inert 属性、pointer-events 继承与穿透）', () => {
  const dom = makeMockDomDispatcher();
  const root = makeUINode('DIV');
  const menu = connect(root, makeUINode('DIV'));
  const inertBtn = connect(menu, makeUINode('BUTTON'));
  const noneBtn = connect(root, makeUINode('BUTTON'));
  const peNoneWrap = connect(root, makeUINode('DIV'));
  const insidePeWrap = connect(peNoneWrap, makeUINode('BUTTON'));
  const peOverrideBtn = connect(insidePeWrap, makeUINode('BUTTON'));
  const bgBtn = connect(root, makeUINode('BUTTON'));

  menu.setAttribute('inert', '');
  noneBtn.style.pointerEvents = 'none';
  peNoneWrap.style.pointerEvents = 'none';
  peOverrideBtn.style.pointerEvents = 'auto';

  const clicks = [];
  for (const [name, node] of [
    ['inert', inertBtn], ['none', noneBtn], ['peWrapChild', insidePeWrap],
    ['peOverride', peOverrideBtn], ['bg', bgBtn],
  ]) {
    node.addEventListener('click', () => clicks.push(name));
  }

  const hitMap = new Map();
  const router = createPointerRouter({
    hitTest: (x, y) => hitMap.get(`${x},${y}`) ?? null,
    dispatchDomEvent: dom.dispatchDomEvent,
  });

  // a) 仅命中 inert 内按钮：click 被屏蔽，不派发、不回调
  hitMap.set('10,10', { shell: inertBtn });
  const r1 = router.handleEvent({ type: 'click', pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10, targetShell: inertBtn });
  assert.equal(r1.dispatched, false);
  assert.equal(r1.blockedReason, 'inert');
  assert.deepEqual(clicks, []);

  // inert 内元素 focus() 等价焦点检查也不被触发（router 不派发 click/focus）
  assert.equal(router.isInert(inertBtn), true, '子孙沿 parentElement 继承祖先 inert');

  // b) hitTest 候选列表同时给出 inert 按钮与其下方的非 inert 背景按钮：跳过 inert 命中下方
  hitMap.set('20,20', [{ shell: bgBtn }, { shell: inertBtn }]);
  const r2 = router.handleEvent({ type: 'click', pointerId: 1, pointerType: 'mouse', clientX: 20, clientY: 20, targetShell: menu });
  assert.equal(r2.dispatched, true);
  assert.equal(r2.target, bgBtn);
  assert.deepEqual(clicks, ['bg']);

  // c) 移除 inert 后菜单按钮恢复可点（attrs.inert = '' 空串也识别为存在属性）
  menu.removeAttribute('inert');
  assert.equal(router.isInert(inertBtn), false);
  hitMap.set('10,10', inertBtn && { shell: inertBtn });
  router.handleEvent({ type: 'click', pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10, targetShell: inertBtn });
  assert.deepEqual(clicks, ['bg', 'inert']);
  // attrs 直接写空串（不经 setAttribute）也屏蔽
  menu.attrs.inert = '';
  menu.inert = false;
  router.handleEvent({ type: 'click', pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10, targetShell: inertBtn });
  assert.deepEqual(clicks, ['bg', 'inert']);
  menu.removeAttribute('inert');

  // d) pointer-events: none 自身屏蔽
  hitMap.set('30,30', { shell: noneBtn });
  const rNone = router.handleEvent({ type: 'click', pointerId: 1, clientX: 30, clientY: 30, targetShell: noneBtn });
  assert.equal(rNone.dispatched, false);
  assert.equal(rNone.blockedReason, 'pointer-events-none');

  // e) 祖先 pointer-events:none 下未显式覆盖的子节点同样屏蔽；显式 pointer-events:auto 子节点可点
  hitMap.set('40,40', { shell: insidePeWrap });
  const rWrapChild = router.handleEvent({ type: 'click', pointerId: 1, clientX: 40, clientY: 40, targetShell: insidePeWrap });
  assert.equal(rWrapChild.dispatched, false, '继承祖先 pointer-events:none 的子节点点击被屏蔽');

  hitMap.set('50,50', { shell: peOverrideBtn });
  const rOverride = router.handleEvent({ type: 'click', pointerId: 1, clientX: 50, clientY: 50, targetShell: peOverrideBtn });
  assert.equal(rOverride.dispatched, true, '显式 pointer-events:auto 覆盖祖先 none 后可命中');

  // f) disabled 按钮点击屏蔽
  inertBtn.disabled = true;
  hitMap.set('60,60', { shell: inertBtn });
  const rDisabled = router.handleEvent({ type: 'click', pointerId: 1, clientX: 60, clientY: 60, targetShell: inertBtn });
  assert.equal(rDisabled.dispatched, false);
  inertBtn.disabled = false;

  // 注入 isInert 函数版本同样生效
  const customInertSet = new Set([menu]);
  const routerWithFn = createPointerRouter({
    hitTest: () => ({ shell: inertBtn }),
    dispatchDomEvent: dom.dispatchDomEvent,
    isInert: (n) => customInertSet.has(n),
  });
  const rCustom = routerWithFn.handleEvent({ type: 'click', pointerId: 1, clientX: 5, clientY: 5, targetShell: inertBtn });
  assert.equal(rCustom.dispatched, false);
  assert.equal(rCustom.blockedReason, 'inert');

  // 所有被屏蔽的点击回调次数核对：末尾 'peWrapChild' 来自 peOverrideBtn 的正常冒泡（Chrome 中 pointer-events:none 不阻断冒泡）
  assert.deepEqual(clicks, ['bg', 'inert', 'peOverride', 'peWrapChild']);
});

test('stopPropagation / stopImmediatePropagation / preventDefault 语义透传给注入的 DOM 派发函数', () => {
  const dom = makeMockDomDispatcher();
  const root = makeUINode('DIV');
  const outer = connect(root, makeUINode('DIV'));
  const inner = connect(outer, makeUINode('BUTTON'));

  const order = [];
  inner.addEventListener('click', (e) => {
    order.push('inner-1');
    e.stopPropagation();
  });
  inner.addEventListener('click', () => { order.push('inner-2'); });
  outer.addEventListener('click', () => { order.push('outer-bubble'); });
  outer.addEventListener('click', () => { order.push('outer-capture'); }, { capture: true });

  const router = createPointerRouter({
    hitTest: () => ({ shell: inner }),
    dispatchDomEvent: dom.dispatchDomEvent,
  });

  const inputEvt = { type: 'click', pointerId: 1, pointerType: 'mouse', clientX: 5, clientY: 5, targetShell: inner };
  const res = router.handleEvent(inputEvt);
  assert.deepEqual(order, ['outer-capture', 'inner-1', 'inner-2'], 'stopPropagation 只阻止向祖先传播，不阻止同节点后续监听');
  assert.equal(res.propagationStopped, true);
  assert.equal(inputEvt.propagationStopped, true);

  // preventDefault
  inner.addEventListener('click', (e) => e.preventDefault());
  order.length = 0;
  const resPrev = router.handleEvent({ type: 'click', pointerId: 1, clientX: 5, clientY: 5, targetShell: inner });
  assert.equal(resPrev.defaultPrevented, true);
  assert.equal(resPrev.event.defaultPrevented, true);

  // stopImmediatePropagation
  order.length = 0;
  const inner2 = connect(outer, makeUINode('BUTTON'));
  const order2 = [];
  inner2.addEventListener('click', (e) => { order2.push('a'); e.stopImmediatePropagation(); });
  inner2.addEventListener('click', () => { order2.push('b'); });
  const router2 = createPointerRouter({ hitTest: () => ({ shell: inner2 }), dispatchDomEvent: dom.dispatchDomEvent });
  router2.handleEvent({ type: 'click', pointerId: 1, clientX: 5, clientY: 5, targetShell: inner2 });
  assert.deepEqual(order2, ['a']);

  // cancelable:false 事件（pointercancel）preventDefault 不置 defaultPrevented（Chrome 语义）
  let cancelDefaultPrevented = null;
  inner2.addEventListener('pointercancel', (e) => {
    e.preventDefault();
    cancelDefaultPrevented = e.defaultPrevented;
  });
  router2.handleEvent({ type: 'pointercancel', pointerId: 1, pointerType: 'touch', clientX: 5, clientY: 5, targetShell: inner2 });
  assert.equal(cancelDefaultPrevented, false);

  // 游戏 handler 里自带空 stub 的 preventDefault 不能破坏内部事件对象状态
  const inner3 = connect(outer, makeUINode('BUTTON'));
  inner3.addEventListener('click', (e) => e.preventDefault());
  const router3 = createPointerRouter({ hitTest: () => ({ shell: inner3 }), dispatchDomEvent: dom.dispatchDomEvent });
  const rawEvt = {
    type: 'click',
    pointerId: 1,
    clientX: 5,
    clientY: 5,
    targetShell: inner3,
    preventDefault() {}, // 空 stub
  };
  const rRaw = router3.handleEvent(rawEvt);
  assert.equal(rRaw.dispatched, true);
  assert.equal(rRaw.event.defaultPrevented, true, '派发器内部事件视图记录真实 defaultPrevented');
});

test('P1-3 反假绿集成：无 instanceId 的 plainShell + hitTest 直读已提交盒缓存，no-op guard 落空而真实 guard sendDelta==1', () => {
  function runScenario(guardFactory, passTargetShell = true) {
    let nextX = 0;
    const session = {
      deltas: 0,
      sendDelta() {
        this.deltas += 1;
        return { status: 0, boxesSoA: Float32Array.of(nextX, 0, 100, 50) };
      },
      sendFull() {
        return { status: 0, boxesSoA: Float32Array.of(nextX, 0, 100, 50) };
      },
    };
    const scheduler = createLayoutScheduler({ session });
    const record = scheduler.registerInstance({
      instanceId: 'card-inst',
      relativeRects: [0, 0, 100, 50],
      originX: 0,
      originY: 0,
    });
    const guard = guardFactory(scheduler);
    const dom = makeMockDomDispatcher();
    const plainShell = { tagName: 'BUTTON', attrs: {}, style: {} };

    let hits = 0;
    const router = createPointerRouter({
      geometryGuard: guard,
      hitTest(x) {
        // 直接读 scheduler 已提交盒缓存 record.absoluteRects（绝不在 hitTest 内调 scheduler.getRect 自 flush）
        const x0 = record.absoluteRects[0];
        const w = record.absoluteRects[2];
        const y0 = record.absoluteRects[1];
        const h = record.absoluteRects[3];
        if (x >= x0 && x <= x0 + w && 20 >= y0 && 20 <= y0 + h) {
          hits += 1;
          return { shell: plainShell, instanceId: 'card-inst' };
        }
        return null;
      },
      dispatchDomEvent: dom.dispatchDomEvent,
    });

    nextX = 200;
    scheduler.markStyleChange('card-inst', { kind: 'layout', ops: [{ op: 0x05, nodeId: 1, styleId: 1 }] });

    const clickInput = { type: 'click', pointerId: 1, pointerType: 'mouse', clientX: 220, clientY: 20 };
    if (passTargetShell) clickInput.targetShell = plainShell;
    const res = router.handleEvent(clickInput);
    return { res, session, hits, guard, scheduler, plainShell };
  }

  // no-op 空守卫：必须先判失败（证明测试确实依赖 router→guard 刷新，而非假绿）
  const noopRun = runScenario(() => ({ ensureFresh() {} }), true);
  assert.equal(noopRun.res.dispatched, false, 'no-op guard 时 hitTest 读到旧缓存 x=0，点击 x=220 必须落空（反假绿）');
  assert.equal(noopRun.session.deltas, 0);

  // 无 geometryGuard 同样落空
  const noGuardRun = runScenario(() => undefined, true);
  assert.equal(noGuardRun.res.dispatched, false);

  // 真实 guard：即使 plainShell 不带 instanceId，也通过 ctx.instanceId / 全局 pending 兜底在 hitTest 前完成 flush
  const realRun = runScenario((scheduler) => createSyncReadGuard({ scheduler }), true);
  assert.equal(realRun.res.dispatched, true);
  assert.equal(realRun.res.target, realRun.plainShell);
  assert.equal(realRun.hits, 1);
  assert.equal(realRun.session.deltas, 1, 'guard 在 hitTest 前真实完成恰好 1 次 sendDelta');
  assert.equal(realRun.guard.syncFlushCount, 1);

  // 省略 targetShell、不注入 instanceId（纯靠调度器全局 pending 兜底）同样命中
  const bareRun = runScenario((scheduler) => createSyncReadGuard({ scheduler }), false);
  assert.equal(bareRun.res.dispatched, true, '省略 targetShell 时 guard 的全局 pending 兜底仍刷新脏盒');
  assert.equal(bareRun.session.deltas, 1);

  // 干净状态下第二次点击旧位置未命中且 0 额外 sendDelta
  const resOld = realRun.res;
  assert.equal(resOld.dispatched, true);
  const realRouterRes = (() => {
    const { scheduler, guard, plainShell } = realRun;
    const router2 = createPointerRouter({
      geometryGuard: guard,
      hitTest(x) {
        const r = scheduler.records.get('card-inst').absoluteRects;
        return x >= r[0] && x <= r[0] + r[2] ? { shell: plainShell } : null;
      },
      dispatchDomEvent: makeMockDomDispatcher().dispatchDomEvent,
    });
    return router2.handleEvent({ type: 'click', pointerId: 1, clientX: 50, clientY: 20, targetShell: plainShell });
  })();
  assert.equal(realRouterRes.dispatched, false);
  assert.equal(realRun.session.deltas, 1);

  // 注入 resolveInstanceId 显式映射普通 plainShell → instanceId
  const resolveRun = (() => {
    let nextX = 0;
    const session = {
      deltas: 0,
      sendDelta() {
        this.deltas += 1;
        return { status: 0, boxesSoA: Float32Array.of(nextX, 0, 100, 50) };
      },
      sendFull() { return { status: 0, boxesSoA: Float32Array.of(0, 0, 100, 50) }; },
    };
    const scheduler = createLayoutScheduler({ session });
    const record = scheduler.registerInstance({ instanceId: 'card-x', relativeRects: [0, 0, 100, 50] });
    const guard = createSyncReadGuard({ scheduler });
    const plainShell = { tagName: 'BUTTON' };
    const router = createPointerRouter({
      geometryGuard: guard,
      resolveInstanceId: (shell) => (shell === plainShell ? 'card-x' : null),
      hitTest(x) {
        const x0 = record.absoluteRects[0];
        return x >= x0 && x <= x0 + 100 ? { shell: plainShell } : null;
      },
      dispatchDomEvent: makeMockDomDispatcher().dispatchDomEvent,
    });
    nextX = 300;
    scheduler.markStyleChange('card-x', { kind: 'layout', ops: [{ op: 0x05, nodeId: 1, styleId: 1 }] });
    return router.handleEvent({ type: 'click', pointerId: 1, clientX: 320, clientY: 10, targetShell: plainShell });
  })();
  assert.equal(resolveRun.dispatched, true, '注入 resolveInstanceId 后也能精准命中对应实例');
});

test('对接已合入 src/runtime/geometry.mjs 的 hitTest(instances, x, y)：句柄经 getInstance 映射回 UINode 外壳', () => {
  const runtime = createRuntime({
    templates: [{
      templateId: 'card.slot',
      componentShapeKey: 'shape:card-slot',
      skeletonElementCount: 0,
      fields: [],
      slots: [],
    }],
  });
  const dom = makeMockDomDispatcher();
  const cardButton = makeUINode('BUTTON');
  const h1 = runtime.mountInstance('card.slot', { 'rect.x0': 0, 'rect.y0': 0, 'rect.x1': 100, 'rect.y1': 60 });
  const h2 = runtime.mountInstance('card.slot', { 'rect.x0': 120, 'rect.y0': 0, 'rect.x1': 220, 'rect.y1': 60 });
  const handles = [h1, h2];

  let clicks = 0;
  cardButton.addEventListener('click', () => { clicks += 1; });

  const handleToShell = new Map([[h1, cardButton], [h2, cardButton]]);
  const router = createPointerRouter({
    hitTest: (x, y) => runtimeHitTest(handles, x, y),
    getInstance: (ref) => (ref && ref.store ? { shell: handleToShell.get(ref) } : null),
    dispatchDomEvent: dom.dispatchDomEvent,
  });

  const res = router.handleEvent({ type: 'click', pointerId: 1, pointerType: 'touch', clientX: 150, clientY: 30 });
  assert.equal(res.dispatched, true);
  assert.equal(res.target, cardButton);
  assert.equal(clicks, 1);
  assert.equal(res.event.pointerType, 'touch');

  // 未命中任何实例 → null
  const miss = router.handleEvent({ type: 'click', pointerId: 1, pointerType: 'touch', clientX: 500, clientY: 30 });
  assert.equal(miss.dispatched, false);
  assert.equal(clicks, 1);
});

test('synthesizeClick: true 时 pointerup 合成一次 click，且尾随平台 click 不重复触发；默认关闭', () => {
  const dom = makeMockDomDispatcher();
  const btn = makeUINode('BUTTON');
  let clicks = 0;
  btn.addEventListener('click', () => { clicks += 1; });
  const hitTest = () => ({ shell: btn });

  const defaultRouter = createPointerRouter({ hitTest, dispatchDomEvent: dom.dispatchDomEvent });
  defaultRouter.handleEvent({ type: 'pointerdown', pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10, targetShell: btn });
  defaultRouter.handleEvent({ type: 'pointerup', pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10, targetShell: btn });
  assert.equal(clicks, 0, '默认不自动合成 click（pointer 序列纯净）');
  defaultRouter.handleEvent({ type: 'click', pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10, targetShell: btn });
  assert.equal(clicks, 1);

  const synthRouter = createPointerRouter({ hitTest, dispatchDomEvent: dom.dispatchDomEvent, synthesizeClick: true });
  synthRouter.handleEvent({ type: 'pointerdown', pointerId: 2, pointerType: 'touch', clientX: 10, clientY: 10, targetShell: btn });
  synthRouter.handleEvent({ type: 'pointerup', pointerId: 2, pointerType: 'touch', clientX: 11, clientY: 10, targetShell: btn });
  assert.equal(clicks, 2, '开启合成后 pointerup 立即触发一次 click');
  synthRouter.handleEvent({ type: 'click', pointerId: 2, pointerType: 'touch', clientX: 11, clientY: 10, targetShell: btn });
  assert.equal(clicks, 2, '随后平台补发的同位置 click 被去重，不会双击');
});

test('捕获目标变 inert 或 display:none 时按规则释放捕获并回退命中路由', () => {
  const dom = makeMockDomDispatcher();
  const a = makeUINode('DIV');
  const b = makeUINode('DIV');
  let bMoves = 0;
  b.addEventListener('pointermove', () => { bMoves += 1; });
  const router = createPointerRouter({
    hitTest: () => ({ shell: b }),
    dispatchDomEvent: dom.dispatchDomEvent,
  });
  router.setPointerCapture(a, 3);
  a.style.display = 'none';
  router.handleEvent({ type: 'pointermove', pointerId: 3, pointerType: 'mouse', clientX: 999, clientY: 999, targetShell: b });
  assert.equal(router.hasPointerCapture(a, 3), false, 'display:none 的捕获目标自动释放');
  assert.equal(bMoves, 1, '事件转回 hitTest 路由目标');
});

test('P1-1 真实 contains() 树正/反序候选都选最深节点：内层映射宿主 cardButton 且回调恰一次；pointer-events:none 内层不挡祖先', () => {
  const dom = makeMockDomDispatcher();
  const root = makeUINode('DIV');
  const cardButton = connect(root, makeUINode('BUTTON'));
  const innerSlot = connect(cardButton, makeUINode('SPAN'));
  const noneInner = connect(cardButton, makeUINode('SPAN'));
  noneInner.style.pointerEvents = 'none';
  // 带抛错 contains 的非标准对象：回退 ancestorsOf 父链遍历仍能判断层级
  const throwingNode = {
    style: {},
    parentElement: innerSlot,
    contains() { throw new Error('non-standard contains'); },
  };

  let btnClicks = 0;
  cardButton.addEventListener('click', () => { btnClicks += 1; });

  // 原生 root(DIV) → cardButton(BUTTON) → innerSlot(SPAN) 真实 contains 树（不贴任何 IR 标记）

  for (const candidates of [
    [innerSlot, cardButton, root],
    [root, cardButton, innerSlot],
    [cardButton, root, innerSlot],
  ]) {
    btnClicks = 0;
    const router = createPointerRouter({
      hitTest: () => candidates,
      dispatchDomEvent: dom.dispatchDomEvent,
    });
    const res = router.handleEvent({ type: 'click', pointerId: 1, pointerType: 'mouse', clientX: 20, clientY: 20 });
    assert.equal(res.dispatched, true);
    assert.equal(res.target, cardButton, '候选正/反/乱序都映射并派发到宿主 UINode cardButton');
    assert.equal(btnClicks, 1, 'cardButton 点击回调恰好 1 次');
  }

  // 非 DOM 纯逻辑槽 innerSlot2（无 tagName，parent 指向 cardButton）同样映射回 cardButton
  const pureSlot = { id: 'pure-slot', parent: cardButton, parentElement: cardButton };
  cardButton.contains = function (target) {
    let c = target;
    while (c) {
      if (c === this) return true;
      c = c.parentElement;
    }
    return false;
  };
  for (const candidates of [[pureSlot, cardButton, root], [root, cardButton, pureSlot]]) {
    btnClicks = 0;
    const router = createPointerRouter({ hitTest: () => candidates, dispatchDomEvent: dom.dispatchDomEvent });
    const res = router.handleEvent({ type: 'click', pointerId: 1, clientX: 20, clientY: 20 });
    assert.equal(res.target, cardButton, '纯逻辑槽经 contains 祖先判定后也映射到 cardButton');
    assert.equal(btnClicks, 1);
  }

  // contains 抛错回退父链：deepestCandidate 仍正确识别 throwingNode 为最深
  const fallbackRouter = createPointerRouter({
    hitTest: () => [cardButton, throwingNode, innerSlot],
    dispatchDomEvent: dom.dispatchDomEvent,
  });
  btnClicks = 0;
  const fbRes = fallbackRouter.handleEvent({ type: 'click', pointerId: 1, clientX: 20, clientY: 20 });
  assert.equal(fbRes.hitNode, throwingNode, 'contains 抛错时回退 ancestorsOf 仍选中真正的最深节点');
  assert.equal(btnClicks, 1);

  // pointer-events:none 的内层候选被过滤，pointer-events:auto 的祖先按钮仍可选中并点击
  for (const order of [[noneInner, cardButton], [cardButton, noneInner]]) {
    btnClicks = 0;
    const r = createPointerRouter({
      hitTest: () => order,
      dispatchDomEvent: dom.dispatchDomEvent,
    });
    const res = r.handleEvent({ type: 'click', pointerId: 1, pointerType: 'mouse', clientX: 20, clientY: 20 });
    assert.equal(res.dispatched, true, 'pointer-events:none 内层不挡祖先按钮');
    assert.equal(res.target, cardButton);
    assert.equal(btnClicks, 1);
  }
});

test('P1-2 pointercancel 闭合捕获序列：down 后立即 cancel 发 got→cancel→lost；切换捕获后 cancel 无错配', () => {
  // ① down 监听器里 setPointerCapture，不发 move 直接 pointercancel
  const dom = makeMockDomDispatcher();
  const btn = makeUINode('BUTTON');
  const seq = [];
  for (const type of ['pointerdown', 'gotpointercapture', 'pointercancel', 'lostpointercapture']) {
    btn.addEventListener(type, (e) => {
      seq.push(e.type);
      if (e.type === 'pointerdown') e.target.setPointerCapture(e.pointerId);
    });
  }
  const router = createPointerRouter({
    hitTest: () => ({ shell: btn }),
    dispatchDomEvent: dom.dispatchDomEvent,
  });
  router.handleEvent({ type: 'pointerdown', pointerId: 11, pointerType: 'mouse', clientX: 5, clientY: 5, targetShell: btn });
  router.handleEvent({ type: 'pointercancel', pointerId: 11, pointerType: 'mouse', clientX: 5, clientY: 5, targetShell: btn });
  assert.deepEqual(seq, ['pointerdown', 'gotpointercapture', 'pointercancel', 'lostpointercapture']);
  assert.equal(btn.hasPointerCapture(11), false);

  // ② 已捕获在 A（已公告），切到 B 后立刻 pointercancel → A 收 lost，B 收 got → cancel → lost
  const logA = [];
  const logB = [];
  const A = makeUINode('DIV');
  const B = makeUINode('DIV');
  for (const [node, log] of [[A, logA], [B, logB]]) {
    for (const type of ['pointerdown', 'gotpointercapture', 'pointermove', 'pointercancel', 'lostpointercapture']) {
      node.addEventListener(type, (e) => log.push(e.type));
    }
  }
  const router2 = createPointerRouter({
    hitTest: () => ({ shell: A }),
    dispatchDomEvent: dom.dispatchDomEvent,
  });
  router2.handleEvent({ type: 'pointerdown', pointerId: 12, pointerType: 'mouse', clientX: 5, clientY: 5, targetShell: A });
  A.setPointerCapture(12);
  router2.handleEvent({ type: 'pointermove', pointerId: 12, pointerType: 'mouse', clientX: 6, clientY: 5, targetShell: A });
  assert.deepEqual(logA, ['pointerdown', 'gotpointercapture', 'pointermove']);

  // 直接 setPointerCapture 到 B（不在监听器中），再立刻 pointercancel
  router2.setPointerCapture(B, 12);
  router2.handleEvent({ type: 'pointercancel', pointerId: 12, pointerType: 'mouse', clientX: 7, clientY: 5, targetShell: B });

  assert.ok(!logB.includes('lostpointercapture') || logB.indexOf('gotpointercapture') < logB.indexOf('lostpointercapture'));
  assert.ok(logB.includes('gotpointercapture'), 'B 必须收到 gotpointercapture');
  assert.equal(logB.includes('pointercancel'), true);
  const bGot = logB.indexOf('gotpointercapture');
  const bCancel = logB.indexOf('pointercancel');
  assert.ok(bGot < bCancel, `B 的 got 必须在 cancel 之前，实际 ${JSON.stringify(logB)}`);
  assert.ok(logA.includes('lostpointercapture'), 'A 在切到 B 后收到 lostpointercapture');
  assert.equal(B.hasPointerCapture(12), false, 'cancel 后 B 捕获也已释放');

  // ③ 在 pointerdown 监听器内直接切到 B 后立刻由输入触发 pointercancel（切换 pending 从未公告过 got）
  const logA3 = [];
  const logB3 = [];
  const A3 = makeUINode('DIV');
  const B3 = makeUINode('DIV');
  for (const [node, log] of [[A3, logA3], [B3, logB3]]) {
    for (const type of ['pointerdown', 'gotpointercapture', 'pointercancel', 'lostpointercapture']) {
      node.addEventListener(type, (e) => {
        log.push(e.type);
        if (node === A3 && e.type === 'pointerdown') {
          A3.setPointerCapture(e.pointerId);
          B3.setPointerCapture(e.pointerId);
        }
      });
    }
  }
  const router3 = createPointerRouter({
    hitTest: () => ({ shell: A3 }),
    dispatchDomEvent: dom.dispatchDomEvent,
  });
  router3.installCaptureApi(B3);
  router3.handleEvent({ type: 'pointerdown', pointerId: 13, clientX: 5, clientY: 5, targetShell: A3 });
  router3.handleEvent({ type: 'pointercancel', pointerId: 13, clientX: 5, clientY: 5, targetShell: A3 });
  assert.deepEqual(logB3, ['gotpointercapture', 'pointercancel', 'lostpointercapture']);
  assert.deepEqual(logA3, ['pointerdown'], '未公告过 got 的 A3 不会收到孤立的 lost');
});

test('次要项：连续两次 pointerup 无新 pointerdown 只派发一次；新 down 后可再次 up', () => {
  const dom = makeMockDomDispatcher();
  const btn = makeUINode('BUTTON');
  let ups = 0;
  btn.addEventListener('pointerup', () => { ups += 1; });
  const router = createPointerRouter({
    hitTest: () => ({ shell: btn }),
    dispatchDomEvent: dom.dispatchDomEvent,
  });

  router.handleEvent({ type: 'pointerdown', pointerId: 21, pointerType: 'mouse', clientX: 10, clientY: 10, targetShell: btn });
  const r1 = router.handleEvent({ type: 'pointerup', pointerId: 21, pointerType: 'mouse', clientX: 10, clientY: 10, targetShell: btn });
  const r2 = router.handleEvent({ type: 'pointerup', pointerId: 21, pointerType: 'mouse', clientX: 10, clientY: 10, targetShell: btn });
  assert.equal(r1.dispatched, true);
  assert.equal(r2.dispatched, false, '连续第二次 pointerup 不重复派发');
  assert.equal(ups, 1);

  // up 之后再 cancel 也不派发
  const r3 = router.handleEvent({ type: 'pointercancel', pointerId: 21, pointerType: 'mouse', clientX: 10, clientY: 10, targetShell: btn });
  assert.equal(r3.dispatched, false);

  // 新 pointerdown 清除 ended 记录，可再次正常结束
  router.handleEvent({ type: 'pointerdown', pointerId: 21, pointerType: 'mouse', clientX: 10, clientY: 10, targetShell: btn });
  router.handleEvent({ type: 'pointerup', pointerId: 21, pointerType: 'mouse', clientX: 10, clientY: 10, targetShell: btn });
  assert.equal(ups, 2);
});

test('次要项：监听器内 set+release 不穿插嵌套派发，捕获顺序自洽；touch 隐式捕获 got/lost 成对闭合', () => {
  const dom = makeMockDomDispatcher();
  const btn = makeUINode('BUTTON');
  const seq = [];
  btn.addEventListener('pointerdown', (e) => {
    seq.push('down:start');
    e.target.setPointerCapture(e.pointerId);
    assert.equal(e.target.hasPointerCapture(e.pointerId), true);
    e.target.releasePointerCapture(e.pointerId);
    assert.equal(e.target.hasPointerCapture(e.pointerId), false, 'release 后 hasPointerCapture 立即为 false');
    seq.push('down:end');
  });
  for (const type of ['gotpointercapture', 'lostpointercapture', 'pointerup']) {
    btn.addEventListener(type, (e) => seq.push(e.type));
  }
  const router = createPointerRouter({
    hitTest: () => ({ shell: btn }),
    dispatchDomEvent: dom.dispatchDomEvent,
  });
  router.handleEvent({ type: 'pointerdown', pointerId: 31, pointerType: 'mouse', clientX: 5, clientY: 5, targetShell: btn });
  assert.equal(seq.includes('lostpointercapture') && seq.indexOf('lostpointercapture') < seq.indexOf('down:end'), false,
    'releasePointerCapture 不在 down 监听器中间重入派发 lost');
  assert.deepEqual(seq, ['down:start', 'down:end'], '监听期内 set+release 净捕获为空，监听结束后无多余嵌套事件');
  router.handleEvent({ type: 'pointerup', pointerId: 31, pointerType: 'mouse', clientX: 5, clientY: 5, targetShell: btn });
  assert.deepEqual(seq, ['down:start', 'down:end', 'pointerup']);

  // 监听器内先 set 到 A、直接再 release 时：派发结束后 A 不产生未闭合的孤立 lost，后续 move 不再被捕获
  // 触摸隐式捕获 got/lost 成对
  const touchBtn = makeUINode('BUTTON');
  const tSeq = [];
  for (const type of ['pointerdown', 'gotpointercapture', 'pointermove', 'pointerup', 'lostpointercapture']) {
    touchBtn.addEventListener(type, (e) => tSeq.push(e.type));
  }
  const tRouter = createPointerRouter({
    hitTest: () => ({ shell: touchBtn }),
    dispatchDomEvent: dom.dispatchDomEvent,
  });
  tRouter.handleEvent({ type: 'pointerdown', pointerId: 41, pointerType: 'touch', clientX: 5, clientY: 5, targetShell: touchBtn });
  tRouter.handleEvent({ type: 'pointermove', pointerId: 41, pointerType: 'touch', clientX: 6, clientY: 6, targetShell: touchBtn });
  tRouter.handleEvent({ type: 'pointerup', pointerId: 41, pointerType: 'touch', clientX: 6, clientY: 6, targetShell: touchBtn });
  assert.deepEqual(tSeq, [
    'pointerdown', 'gotpointercapture', 'pointermove', 'pointerup', 'lostpointercapture',
  ], '隐式 touch 捕获 got/lost 严格成对且顺序闭合');

  // touch 隐式捕获后直接 pointercancel 同样成对
  const tSeq2 = [];
  touchBtn._listeners.clear();
  for (const type of ['pointerdown', 'gotpointercapture', 'pointercancel', 'lostpointercapture']) {
    touchBtn.addEventListener(type, (e) => tSeq2.push(e.type));
  }
  tRouter.handleEvent({ type: 'pointerdown', pointerId: 42, pointerType: 'touch', clientX: 5, clientY: 5, targetShell: touchBtn });
  tRouter.handleEvent({ type: 'pointercancel', pointerId: 42, pointerType: 'touch', clientX: 5, clientY: 5, targetShell: touchBtn });
  assert.deepEqual(tSeq2, ['pointerdown', 'gotpointercapture', 'pointercancel', 'lostpointercapture']);
});

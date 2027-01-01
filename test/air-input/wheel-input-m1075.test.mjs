import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import {
  createAirInputBridge as createAirInputBridgeCore,
  BRIDGE_INPUT_TYPES,
} from '../../src/air-input/bridge.mjs';
import { makeHarness, addEl, rect } from './helpers.mjs';
import { getHitCore } from './helpers.mjs';
const createAirInputBridge = (options = {}) => createAirInputBridgeCore({ core: getHitCore(), ...options });

const inlineCoreExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
).exports;
const inlineCoreAdapter = createInlineCoreAdapter({ exports: inlineCoreExports, memory: inlineCoreExports.memory });
const priorInlineCoreProvider = getInlineCoreAdapterProvider();

setInlineCoreAdapterProvider(() => inlineCoreAdapter);

test.after(() => {
  setInlineCoreAdapterProvider(priorInlineCoreProvider);
});

function wheelInput(x, y, extra = {}) {
  return { type: 'wheel', x, y, deltaX: 0, deltaY: 0, deltaMode: 0, timeStamp: 1000, ...extra };
}

function setScrollSize(el, { scrollHeight, scrollWidth }) {
  if (scrollHeight !== undefined) {
    Object.defineProperty(el, 'scrollHeight', { value: scrollHeight, configurable: true });
  }
  if (scrollWidth !== undefined) {
    Object.defineProperty(el, 'scrollWidth', { value: scrollWidth, configurable: true });
  }
}

function makeNestedDeckScene(extraBridge = {}) {
  const h = makeHarness({ bridge: { viewport: { width: 800, height: 600, dpr: 1 }, ...extraBridge } });
  const outer = addEl(h.doc, h.doc.body, 'div', { id: 'outer', style: { overflow: 'auto' } });
  const inner = addEl(h.doc, outer, 'div', { id: 'inner', style: { overflow: 'auto' } });
  const card = addEl(h.doc, inner, 'div', { id: 'card' });
  const label = addEl(h.doc, card, 'span', { id: 'label' });
  h.setRect(outer, rect(0, 0, 300, 200));
  h.setRect(inner, rect(20, 20, 240, 100));
  h.setRect(card, rect(20, 20, 200, 360));
  h.setRect(label, rect(25, 25, 100, 20));
  h.setRect(h.doc.body, rect(0, 0, 800, 2400));
  h.setRect(h.doc.documentElement, rect(0, 0, 800, 2400));
  setScrollSize(inner, { scrollHeight: 400 });
  setScrollSize(outer, { scrollHeight: 900 });
  setScrollSize(h.doc.documentElement, { scrollHeight: 2400 });
  return { ...h, outer, inner, card, label };
}

test('M1075 wheel synthesis: deltaX/deltaY/deltaMode, bubbles/cancelable, target -> document -> window propagation order', () => {
  const { doc, view, bridge, label, card, inner } = makeNestedDeckScene();
  const order = [];
  const seen = [];
  const record = (where) => (ev) => {
    order.push(where);
    seen.push({
      where,
      type: ev.type,
      target: ev.target,
      currentTarget: ev.currentTarget,
      deltaX: ev.deltaX,
      deltaY: ev.deltaY,
      deltaMode: ev.deltaMode,
      bubbles: ev.bubbles,
      cancelable: ev.cancelable,
      defaultPrevented: ev.defaultPrevented,
      ctrlKey: ev.ctrlKey,
      shiftKey: ev.shiftKey,
      altKey: ev.altKey,
      metaKey: ev.metaKey,
      clientX: ev.clientX,
      clientY: ev.clientY,
    });
  };
  label.addEventListener('wheel', record('label'));
  card.addEventListener('wheel', record('card'));
  inner.addEventListener('wheel', record('inner'));
  doc.addEventListener('wheel', record('document'));
  view.addEventListener('wheel', record('window'));

  const ok = bridge.handleInput(wheelInput(30, 30, {
    deltaX: -12.5, deltaY: 87.5, deltaMode: 1, ctrlKey: true, shiftKey: true, altKey: true, metaKey: true, timeStamp: 4321,
  }));
  assert.equal(ok, true);
  assert.deepEqual(order, ['label', 'card', 'inner', 'document', 'window'], '按目标 → 祖先 → document → window 冒泡');
  for (const s of seen) {
    assert.equal(s.type, 'wheel');
    assert.equal(s.target, label, `${s.where}: event.target 为命中元素`);
    assert.equal(s.deltaX, -12.5, `${s.where}: 原始 deltaX 原样透传`);
    assert.equal(s.deltaY, 87.5, `${s.where}: 原始 deltaY 原样透传`);
    assert.equal(s.deltaMode, 1);
    assert.equal(s.bubbles, true);
    assert.equal(s.cancelable, true);
    assert.equal(s.defaultPrevented, false);
    assert.equal(s.ctrlKey, true);
    assert.equal(s.shiftKey, true);
    assert.equal(s.altKey, true);
    assert.equal(s.metaKey, true);
    assert.equal(s.clientX, 30);
    assert.equal(s.clientY, 30);
  }
  assert.equal(seen[0].currentTarget, label);
  assert.equal(seen[3].currentTarget, doc);
  assert.equal(view.log.length, 1, '宿主 defaultView 收到一次包装派发');
  assert.equal(view.log[0].type, 'wheel');
  assert.equal(view.log[0].target, label);
  assert.equal(view.log[0].event.deltaY, 87.5);
  assert.equal(view.log[0].event.deltaX, -12.5);
  assert.equal(view.log[0].event.deltaMode, 1);
  bridge.dispose();
});

test('M1075 wheel preventDefault contract: defaultPrevented=true, handleInput=false; passive ignored; onwheel return false honored', () => {
  const { bridge, card } = makeNestedDeckScene();
  let captured = null;
  let afterCallInListener = null;
  card.addEventListener('wheel', (ev) => {
    captured = ev;
    assert.equal(ev.defaultPrevented, false, '调用前未阻止');
    ev.preventDefault();
    afterCallInListener = ev.defaultPrevented;
  }, { once: true });

  assert.equal(bridge.handleInput(wheelInput(30, 30, { deltaY: 40 })), false);
  assert.equal(afterCallInListener, true);
  assert.equal(captured.defaultPrevented, true);

  // once 移除后第二次不被阻止 → 返回 true
  assert.equal(bridge.handleInput(wheelInput(30, 30, { deltaY: 40 })), true);

  // onwheel 返回 false（非箭头函数，核对 this 绑定）
  let thisOk = false;
  card.onwheel = function (ev) {
    thisOk = this === card && ev.type === 'wheel' && ev.cancelable === true;
    return false;
  };
  assert.equal(bridge.handleInput(wheelInput(30, 30, { deltaY: 40 })), false);
  assert.equal(thisOk, true);
  card.onwheel = null;

  // passive 监听器 preventDefault 不生效
  let passiveSawPrevented = null;
  card.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    passiveSawPrevented = ev.defaultPrevented;
  }, { passive: true, once: true });
  assert.equal(bridge.handleInput(wheelInput(30, 30, { deltaY: 40 })), true, 'passive 内 preventDefault 无效 → 未阻止');
  assert.equal(passiveSawPrevented, false);
  bridge.dispose();
});

test('M1075 nested scrollable divs: default scroll consumes inner first then propagates leftover, fires non-bubbling scroll', () => {
  const { bridge, outer, inner, label } = makeNestedDeckScene();
  // inner scrollHeight 400 - client 100 = max 300；outer max = 900 - 200 = 700
  const scrollLog = [];
  inner.addEventListener('scroll', (ev) => scrollLog.push(['inner', inner.scrollTop, ev.bubbles, ev.cancelable]));
  outer.addEventListener('scroll', (ev) => scrollLog.push(['outer', outer.scrollTop, ev.bubbles, ev.cancelable]));
  label.addEventListener('scroll', () => scrollLog.push(['label-should-not-receive']));

  assert.equal(bridge.handleInput(wheelInput(30, 30, { deltaY: 120, deltaX: 25 })), true);
  assert.equal(inner.scrollTop, 120, '内层先消费 120');
  assert.equal(outer.scrollTop, 0, '内层未耗尽余量时不外传');

  assert.equal(bridge.handleInput(wheelInput(30, 30, { deltaY: 250 })), true);
  assert.equal(inner.scrollTop, 300, '内层吃满剩余 180 到上限 300');
  assert.equal(outer.scrollTop, 70, '溢出余量 70 传播到外层');
  assert.deepEqual(scrollLog, [
    ['inner', 120, false, false],
    ['inner', 300, false, false],
    ['outer', 70, false, false],
  ]);
  assert.equal(bridge.getState().stats.wheelScrolled, 2);
  assert.equal(bridge.getState().stats.wheel, 2);
  bridge.dispose();
});

test('M1075 wheel deltaMode lines/pages: listener receives raw deltas, default scroll normalizes (x16 / viewport page)', () => {
  const { bridge, inner } = makeNestedDeckScene();
  const seen = [];
  inner.addEventListener('wheel', (ev) => seen.push([ev.deltaY, ev.deltaMode]));

  assert.equal(bridge.handleInput(wheelInput(30, 30, { deltaY: 3, deltaMode: 1 })), true);
  assert.equal(inner.scrollTop, 48, '3 行 × 16px = 48');

  assert.equal(bridge.handleInput(wheelInput(30, 30, { deltaY: 1, deltaMode: 2 })), true);
  assert.equal(inner.scrollTop, 48 + 252, '剩余容量 252 先消费（1 页 ×600=600，钳到 inner max 300 → 300-48=252）');
  assert.deepEqual(seen, [[3, 1], [1, 2]], '监听器看到的仍是未归一化的原始增量');
  bridge.dispose();
});

test('M1075 wheel target resolution: hit-test by coordinates vs explicit passed target (including target-only without coords)', () => {
  const h = makeHarness({ bridge: { viewport: { width: 800, height: 600, dpr: 1 } } });
  const left = addEl(h.doc, h.doc.body, 'div', { id: 'left', style: { overflow: 'auto' } });
  const leftItem = addEl(h.doc, left, 'div', { id: 'left-item' });
  const right = addEl(h.doc, h.doc.body, 'div', { id: 'right', style: { overflow: 'auto' } });
  const rightItem = addEl(h.doc, right, 'div', { id: 'right-item' });
  h.setRect(left, rect(0, 0, 200, 200));
  h.setRect(leftItem, rect(0, 0, 180, 300));
  h.setRect(right, rect(300, 0, 200, 200));
  h.setRect(rightItem, rect(300, 0, 180, 300));
  setScrollSize(leftItem, { scrollHeight: 300 });
  setScrollSize(rightItem, { scrollHeight: 300 });

  const hits = [];
  leftItem.addEventListener('wheel', () => hits.push('left'));
  rightItem.addEventListener('wheel', (ev) => hits.push(['right', ev.target === rightItem, ev.deltaY]));

  // 1. 坐标命中右侧面板
  assert.equal(h.bridge.handleInput(wheelInput(350, 50, { deltaY: 40 })), true);
  assert.deepEqual(hits, [['right', true, 40]]);
  assert.equal(right.scrollTop, 40);
  assert.equal(left.scrollTop, 0);

  // 2. 显式 target 优先于坐标：坐标在左侧 (10,10)，但 target 指定 rightItem
  assert.equal(h.bridge.handleInput(wheelInput(10, 10, { target: rightItem, deltaY: 30 })), true);
  assert.deepEqual(hits[1], ['right', true, 30]);
  assert.equal(right.scrollTop, 70);

  // 3. 仅传 target 不传坐标（坐标默认 (0,0) 落在 left 内，但不得误派给 left）
  assert.equal(h.bridge.handleInput({ type: 'wheel', target: rightItem, deltaY: 15 }), true);
  assert.deepEqual(hits[2], ['right', true, 15]);
  assert.equal(right.scrollTop, 85);
  assert.equal(left.scrollTop, 0, 'left 从未收到 wheel 也未滚动');

  // 4. 脱离文档的 target 安全回退到坐标命中
  const detached = h.doc.createElement('div');
  let detachedGot = 0;
  detached.addEventListener('wheel', () => { detachedGot += 1; });
  assert.equal(h.bridge.handleInput(wheelInput(350, 50, { target: detached, deltaY: 5 })), true);
  assert.equal(detachedGot, 0);
  assert.equal(right.scrollTop, 90, '回退到 (350,50) 命中的 rightItem');

  // 5. 无命中坐标回退根元素且仍能冒泡到 document
  let docSawTarget = null;
  h.doc.addEventListener('wheel', (ev) => { docSawTarget = ev.target; }, { once: true });
  assert.equal(h.bridge.handleInput(wheelInput(-500, -500, { deltaY: 0 })), true);
  assert.equal(docSawTarget, h.doc.documentElement);
  h.bridge.dispose();
});

test('M1075 non-scrollable overlay: hit-test hits overlay, bubbles to document/window, preventDefault cancels background scroll', () => {
  const h = makeHarness({ bridge: { viewport: { width: 800, height: 600, dpr: 1 } } });
  const overlay = addEl(h.doc, h.doc.body, 'div', { id: 'overlay', style: { position: 'fixed', zIndex: '10' } });
  h.setRect(h.doc.body, rect(0, 0, 800, 2400));
  h.setRect(h.doc.documentElement, rect(0, 0, 800, 600));
  setScrollSize(h.doc.documentElement, { scrollHeight: 2400 });
  h.setRect(overlay, rect(0, 0, 400, 120));
  const page = h.doc.documentElement;

  const events = [];
  overlay.addEventListener('wheel', (ev) => events.push(['overlay', ev.target === overlay, ev.deltaY]));
  h.doc.addEventListener('wheel', (ev) => events.push(['doc', ev.target === overlay, ev.deltaY, ev.defaultPrevented]));
  h.view.addEventListener('wheel', (ev) => events.push(['window', ev.target === overlay, ev.deltaY, ev.defaultPrevented]));

  // A. 遮罩层不 preventDefault：滚动链穿过非滚动遮罩层滚动到底下的背景页面根节点
  assert.equal(h.bridge.handleInput(wheelInput(50, 50, { deltaX: 8, deltaY: 60 })), true);
  assert.equal(overlay.scrollTop, 0, '非滚动遮罩自身不滚动');
  assert.equal(page.scrollTop, 60, '背景页面根节点消费增量');
  assert.equal(events.length, 3);
  assert.deepEqual(events[0], ['overlay', true, 60]);
  assert.deepEqual(events[1], ['doc', true, 60, false]);
  assert.deepEqual(events[2], ['window', true, 60, false]);

  // B. 遮罩层 preventDefault：defaultPrevented=true、handleInput=false、背景页面不再滚动
  events.length = 0;
  const stopBg = (ev) => ev.preventDefault();
  overlay.addEventListener('wheel', stopBg);
  assert.equal(h.bridge.handleInput(wheelInput(50, 50, { deltaY: 80 })), false);
  assert.equal(page.scrollTop, 60, '背景页面滚动被阻止');
  assert.deepEqual(events[0], ['overlay', true, 80]);
  assert.deepEqual(events[1], ['doc', true, 80, true], '冒泡到 document 时 defaultPrevented 已为 true');
  assert.deepEqual(events[2], ['window', true, 80, true], '冒泡到 window 时 defaultPrevented 已为 true');
  overlay.removeEventListener('wheel', stopBg);

  // C. 仅 stopPropagation（不 preventDefault）：阻断冒泡但不取消默认滚动动作
  events.length = 0;
  const stopPropOnly = (ev) => ev.stopPropagation();
  overlay.addEventListener('wheel', stopPropOnly);
  assert.equal(h.bridge.handleInput(wheelInput(50, 50, { deltaY: 20 })), true);
  assert.equal(page.scrollTop, 80, 'stopPropagation 不阻止默认滚动');
  assert.deepEqual(events, [['overlay', true, 20]], '冒泡被 stopPropagation 截断，未到达 document/window');

  // D. 在 document 上 preventDefault（遮罩未阻止）同样阻止背景滚动
  overlay.removeEventListener('wheel', stopPropOnly);
  const stopAtDoc = (ev) => ev.preventDefault();
  h.doc.addEventListener('wheel', stopAtDoc);
  assert.equal(h.bridge.handleInput(wheelInput(50, 50, { deltaY: 40 })), false);
  assert.equal(page.scrollTop, 80);
  h.doc.removeEventListener('wheel', stopAtDoc);

  // E. 非滚动遮罩内嵌套可滚动面板：指针落在非滚动标题栏（遮罩内、面板外）时不误滚面板，
  //    指针移入面板内可滚动内容时由面板消费
  const modal = addEl(h.doc, h.doc.body, 'div', { id: 'modal', style: { position: 'fixed', zIndex: '20' } });
  const panel = addEl(h.doc, modal, 'div', { id: 'panel', style: { overflow: 'auto' } });
  const content = addEl(h.doc, panel, 'div', { id: 'content' });
  h.setRect(modal, rect(400, 0, 300, 300));
  h.setRect(panel, rect(420, 50, 260, 150));
  h.setRect(content, rect(420, 50, 240, 500));
  setScrollSize(panel, { scrollHeight: 500 });
  assert.equal(h.bridge.handleInput(wheelInput(410, 20, { deltaY: 50 })), true);
  assert.equal(panel.scrollTop, 0, '指针在非滚动标题栏（面板外）时不滚面板');
  assert.equal(page.scrollTop, 130, '余量沿 modal/body 链滚到背景页面');
  assert.equal(h.bridge.handleInput(wheelInput(450, 80, { deltaY: 50 })), true);
  assert.equal(panel.scrollTop, 50, '指针在面板内容上方时滚面板');
  assert.equal(page.scrollTop, 130, '面板未耗尽余量不外传给背景页面');

  h.bridge.dispose();
});

test('M1075 preventDefault at every propagation level (target, ancestor, document, window) suppresses default scroll and scroll hook', () => {
  for (const level of ['target', 'ancestor', 'document', 'window']) {
    let hookCalls = 0;
    const h = makeNestedDeckScene({
      onDefaultScroll(ev, target, deltas) {
        hookCalls += 1;
        assert.equal(ev.type, 'wheel');
        assert.equal(ev.defaultPrevented, false);
        assert.equal(target, h.label);
        assert.deepEqual(deltas, { deltaX: 0, deltaY: 90, deltaMode: 0 });
      },
    });
    const fn = (ev) => ev.preventDefault();
    if (level === 'target') h.label.addEventListener('wheel', fn);
    else if (level === 'ancestor') h.inner.addEventListener('wheel', fn);
    else if (level === 'document') h.doc.addEventListener('wheel', fn);
    else h.view.addEventListener('wheel', fn);

    assert.equal(h.bridge.handleInput(wheelInput(30, 30, { deltaY: 90 })), false, `${level} 阻止返回 false`);
    assert.equal(hookCalls, 0, `${level} 阻止后默认滚动钩子不得执行`);
    assert.equal(h.inner.scrollTop, 0, `${level} 阻止后内建滚动链也不执行`);
    assert.equal(h.outer.scrollTop, 0);
    assert.equal(h.bridge.getState().stats.wheelScrolled, 0);
    h.bridge.dispose();

    // 对照组：不挂 preventDefault 时钩子确实被调用一次，且替代内建滚动链
    let positiveCalls = 0;
    const pos = makeNestedDeckScene({
      onDefaultScroll(ev, target, deltas) {
        positiveCalls += 1;
        assert.equal(ev.defaultPrevented, false);
        assert.equal(target, pos.label);
        assert.equal(deltas.deltaY, 90);
      },
    });
    assert.equal(pos.bridge.handleInput(wheelInput(30, 30, { deltaY: 90 })), true);
    assert.equal(positiveCalls, 1);
    assert.equal(pos.inner.scrollTop, 0, '自定义钩子接管默认动作，内建链不再重复滚动');
    assert.equal(pos.bridge.getState().stats.wheelScrolled, 1);
    pos.bridge.dispose();
  }
});

test('M1075 scroll hook options (defaultScroll function / defaultScrollHook): hook preventDefault & defaultScroll=false gating', () => {
  // 1. defaultScroll 直接传函数作为钩子
  const calls = [];
  const h1 = makeHarness({
    bridge: {
      defaultScroll(ev, target, deltas) {
        calls.push([target.id, deltas.deltaX, deltas.deltaY, deltas.deltaMode]);
      },
    },
  });
  const box = addEl(h1.doc, h1.doc.body, 'div', { id: 'box', style: { overflow: 'auto' } });
  h1.setRect(box, rect(0, 0, 100, 100));
  setScrollSize(box, { scrollHeight: 500 });
  assert.equal(h1.bridge.handleInput(wheelInput(10, 10, { deltaX: 3, deltaY: 33, deltaMode: 1 })), true);
  assert.deepEqual(calls, [['box', 3, 33, 1]]);
  assert.equal(box.scrollTop, 0, '走自定义钩子而非内建链');
  h1.bridge.dispose();

  // 2. defaultScrollHook 别名 + 钩子内 ev.preventDefault() 使 handleInput 返回 false
  let hook2Calls = 0;
  let seenEv = null;
  const h2 = makeHarness({
    bridge: {
      defaultScrollHook(ev) {
        hook2Calls += 1;
        seenEv = ev;
        ev.preventDefault();
      },
    },
  });
  assert.equal(h2.bridge.handleInput(wheelInput(10, 10, { deltaY: 25 })), false, '钩子内 preventDefault 后返回 false');
  assert.equal(hook2Calls, 1);
  assert.equal(seenEv.defaultPrevented, true);
  h2.bridge.dispose();

  // 3. defaultScroll: false 关闭默认滚动（含钩子），但事件仍派发、preventDefault 仍生效
  let hook3Calls = 0;
  const h3 = makeHarness({ bridge: { defaultScroll: false, onDefaultScroll: () => { hook3Calls += 1; } } });
  const box3 = addEl(h3.doc, h3.doc.body, 'div', { id: 'box3', style: { overflow: 'auto' } });
  h3.setRect(box3, rect(0, 0, 100, 100));
  setScrollSize(box3, { scrollHeight: 500 });
  let got = 0;
  box3.addEventListener('wheel', (ev) => { got += 1; assert.equal(ev.deltaY, 40); });
  assert.equal(h3.bridge.handleInput(wheelInput(10, 10, { deltaY: 40 })), true);
  assert.equal(got, 1);
  assert.equal(hook3Calls, 0);
  assert.equal(box3.scrollTop, 0);
  box3.addEventListener('wheel', (ev) => ev.preventDefault());
  assert.equal(h3.bridge.handleInput(wheelInput(10, 10, { deltaY: 40 })), false);
  h3.bridge.dispose();
});

test('M1075 mousewheel input type & legacy wheelDelta fields normalized to wheel with inverted sign', () => {
  assert.ok(BRIDGE_INPUT_TYPES.includes('wheel'));
  assert.ok(BRIDGE_INPUT_TYPES.includes('mousewheel'));
  const { bridge, inner, label } = makeNestedDeckScene();
  const seen = [];
  label.addEventListener('wheel', (ev) => {
    seen.push({
      type: ev.type, dx: ev.deltaX, dy: ev.deltaY, mode: ev.deltaMode,
      bubbles: ev.bubbles, cancelable: ev.cancelable, defaultPrevented: ev.defaultPrevented,
    });
  });
  label.addEventListener('mousewheel', () => seen.push({ unexpectedMousewheelEvent: true }));

  // 1. mousewheel + wheelDelta（向上滚 wheelDelta 正 → deltaY 负）
  assert.equal(bridge.handleInput({ type: 'mousewheel', x: 30, y: 30, wheelDelta: 120, deltaMode: 0 }), true);
  assert.deepEqual(seen[0], { type: 'wheel', dx: 0, dy: -120, mode: 0, bubbles: true, cancelable: true, defaultPrevented: false });

  // 2. mousewheel + wheelDeltaX/wheelDeltaY
  assert.equal(bridge.handleInput({ type: 'mousewheel', x: 30, y: 30, wheelDeltaX: -40, wheelDeltaY: -80 }), true);
  assert.equal(seen[1].dx, 40);
  assert.equal(seen[1].dy, 80);

  // 3. 显式 deltaY 优先于 wheelDeltaY；wheel 输入同样兼容 wheelDelta 回退
  assert.equal(bridge.handleInput({ type: 'wheel', x: 30, y: 30, deltaY: 15, wheelDeltaY: -99 }), true);
  assert.equal(seen[2].dy, 15);
  assert.equal(bridge.handleInput({ type: 'wheel', x: 30, y: 30, wheelDelta: -60 }), true);
  assert.equal(seen[3].dy, 60);

  // 4. mousewheel 的 preventDefault 同样抑制默认滚动并返回 false
  label.addEventListener('wheel', (ev) => ev.preventDefault(), { once: true });
  const beforeTop = inner.scrollTop;
  assert.equal(bridge.handleInput({ type: 'mousewheel', x: 30, y: 30, wheelDelta: -100 }), false);
  assert.equal(inner.scrollTop, beforeTop);
  assert.equal(seen.length, 5);
  assert.equal(bridge.getState().stats.wheel, 5);
  bridge.dispose();
});

test('M1075 wheel preserves M1017/M909 click/pointer/focus/hover contracts and M862 lazy capture API', () => {
  const h = makeHarness({ bridge: { viewport: { width: 800, height: 600, dpr: 1 } } });
  const sc = addEl(h.doc, h.doc.body, 'div', { id: 'sc', style: { overflow: 'auto' } });
  const btn = addEl(h.doc, sc, 'button', { id: 'btn', text: 'ok' });
  h.setRect(sc, rect(0, 0, 200, 100));
  h.setRect(btn, rect(10, 10, 100, 40));
  setScrollSize(sc, { scrollHeight: 400 });
  const fired = [];
  for (const t of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'mousemove', 'click', 'auxclick', 'contextmenu', 'pointerover']) {
    btn.addEventListener(t, () => fired.push(t));
  }
  const beforeActive = h.doc.activeElement;
  assert.equal(h.bridge.handleInput(wheelInput(30, 30, { deltaY: 50 })), true);
  assert.deepEqual(fired, [], 'wheel 不合成 click/mouse*/pointer* 边界事件');
  assert.equal(h.doc.activeElement, beforeActive, 'wheel 不改变焦点');
  assert.equal(h.bridge.getState().hovered, null, 'wheel 不改变 hover 链');
  assert.equal(h.bridge.getState().stats.clicks, 0);
  assert.equal(sc.scrollTop, 50);
  assert.equal(typeof btn.setPointerCapture, 'function', 'M862: wheel 目标惰性安装捕获 API');
  h.bridge.dispose();

  assert.equal(h.bridge.handleInput(wheelInput(30, 30, { deltaY: 10 })), false, 'dispose 后返回 false');
  const plainDoc = createVirtualDocument();
  const b2 = createAirInputBridge({ doc: plainDoc });
  b2.dispose();
  assert.equal(b2.handleInput({ type: 'mousewheel', deltaY: 10 }), false);
});

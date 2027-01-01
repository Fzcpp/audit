import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { createAirInputBridge as createAirInputBridgeCore } from '../../src/air-input/bridge.mjs';
import { parseTouchAction, parseOverscrollBehavior, normalizeWheelDeltas } from '../../src/air-input/geometry.mjs'
  ;
import { getHitCore } from './helpers.mjs';

import { readFileSync } from 'node:fs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
);
const coreAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });
const previousInlineProvider = getInlineCoreAdapterProvider();

before(() => {
  setInlineCoreAdapterProvider(coreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});
const createAirInputBridge = (options = {}) => createAirInputBridgeCore({ core: getHitCore(), ...options });
/**
 * M887：wheel 默认滚动链（overscroll 传播边界）与 touch-action 手势门控。
 * - wheel 未被阻止时逐轴消费到可滚动祖先：overflow visible/clip 不消费、
 *   hidden（编程可滚）不吃手势、auto/scroll 吃手势；内容溢出量按后代布局
 *   矩形估算并钳制，剩余向外传播；overscroll-behavior contain/none 在可滚动
 *   容器处截断剩余（传播边界）；落盘后向消费容器派发无冒泡 scroll。
 * - touch 指针按压位移选主导轴后，若 touch-action 在「目标到该轴首个手势
 *   滚动容器」链段上允许该轴 → 先 pointercancel 再结束序列（旧按压/捕获
 *   清理，残留 move/up 吞掉）；链段内禁轴（none、pan-x-only 的 y 向、段内
 *   祖先收紧）按普通 pointermove 走页面拖拽；段外（滚动容器之上）祖先的
 *   touch-action 不参与交集；manipulation 等价两轴皆开。鼠标/笔与显式
 *   mouse 通道不受门控；touchScroll=false / defaultScroll=false 恢复旧行为。
 */

function scene(html, extra = {}) {
  const d = createVirtualDocument();
  d.body.innerHTML = html;
  const layout = new Map();
  const bridge = createAirInputBridge({
    doc: d,
    getLayoutOf: (n) => layout.get(n) || null,
    viewport: { width: extra.width ?? 1000, height: extra.height ?? 700, dpr: 1 },
    ...(extra.bridge || {}),
  });
  return { d, bridge, layout };
}

function rect(x, y, w, h) {
  return { x, y, width: w, height: h };
}

function wheelEv(x, y, extra = {}) {
  return { type: 'wheel', x, y, button: 0, buttons: 0, deltaX: 0, deltaY: 0, deltaMode: 0, timeStamp: 1000, ...extra };
}

function pointers(b, type, x, y, extra = {}) {
  return { type, x, y, button: 0, buttons: 1, ...extra };
}

// --- 纯函数口径 ---

test('M887 parseTouchAction: auto/manipulation/none/pan axes/directionals/invalid', () => {
  assert.deepEqual(parseTouchAction(undefined), { panX: true, panY: true, pinchZoom: true });
  assert.deepEqual(parseTouchAction(''), { panX: true, panY: true, pinchZoom: true });
  assert.deepEqual(parseTouchAction('auto'), { panX: true, panY: true, pinchZoom: true });
  assert.deepEqual(parseTouchAction('none'), { panX: false, panY: false, pinchZoom: false });
  assert.deepEqual(parseTouchAction('manipulation'), { panX: true, panY: true, pinchZoom: true }, 'manipulation = pan-x pan-y pinch-zoom（三轴皆开，仅关双击缩放等非标准手势）');
  assert.deepEqual(parseTouchAction('pan-x'), { panX: true, panY: false, pinchZoom: false });
  assert.deepEqual(parseTouchAction('pan-y'), { panX: false, panY: true, pinchZoom: false });
  assert.deepEqual(parseTouchAction('pan-left'), { panX: true, panY: false, pinchZoom: false });
  assert.deepEqual(parseTouchAction('pan-down'), { panX: false, panY: true, pinchZoom: false });
  assert.deepEqual(parseTouchAction('pan-x pan-y'), { panX: true, panY: true, pinchZoom: false });
  assert.deepEqual(parseTouchAction('pinch-zoom'), { panX: false, panY: false, pinchZoom: true });
  assert.deepEqual(parseTouchAction('pan-y pinch-zoom'), { panX: false, panY: true, pinchZoom: true });
  assert.deepEqual(parseTouchAction('bogus-token'), { panX: true, panY: true, pinchZoom: true }, '非法值回退初始值 auto');
  assert.deepEqual(parseTouchAction('PAN-X'), { panX: true, panY: false, pinchZoom: false }, '大小写不敏感');
  assert.deepEqual(parseTouchAction(null), { panX: true, panY: true, pinchZoom: true });
  // 既有归一化器不变（行×16 / 页×视口）
  assert.deepEqual(normalizeWheelDeltas(1, 2, 1, { width: 800, height: 600 }), { x: 16, y: 32 });
  assert.deepEqual(normalizeWheelDeltas(0, 1, 2, { width: 800, height: 600 }), { x: 0, y: 600 });
});

test('M887 parseOverscrollBehavior: single/both-axes/invalid', () => {
  assert.deepEqual(parseOverscrollBehavior(undefined), { x: 'auto', y: 'auto' });
  assert.deepEqual(parseOverscrollBehavior('contain'), { x: 'contain', y: 'contain' });
  assert.deepEqual(parseOverscrollBehavior('contain auto'), { x: 'contain', y: 'auto' });
  assert.deepEqual(parseOverscrollBehavior('auto none'), { x: 'auto', y: 'none' });
  assert.deepEqual(parseOverscrollBehavior('bogus'), { x: 'auto', y: 'auto' });
});

// --- wheel 滚动链 ---

test('M887 wheel: nested scrollers consume inner first, propagate leftover to outer', () => {
  const html = '<div id="outer" style="overflow:auto"><div id="inner" style="overflow:auto"><div id="item">x</div></div></div>';
  const { d, bridge, layout } = scene(html);
  const outer = d.getElementById('outer');
  const inner = d.getElementById('inner');
  const item = d.getElementById('item');
  layout.set(outer, rect(0, 0, 200, 100));
  layout.set(inner, rect(10, 10, 150, 80));
  layout.set(item, rect(20, 20, 50, 300)); // content bottom 320 → inner max 230 (320-80-… 见下：extent 含 item 320，外层 innerRect.y=10 不计)
  const scrollLog = [];
  inner.addEventListener('scroll', () => scrollLog.push(['inner', inner.scrollTop]));
  outer.addEventListener('scroll', () => scrollLog.push(['outer', outer.scrollTop]));
  assert.equal(bridge.handleInput(wheelEv(30, 30, { deltaY: 100, timeStamp: 1 })), true);
  assert.equal(inner.scrollTop, 100, 'inner 吃下 100');
  assert.equal(outer.scrollTop, 0, '未溢出不外传');
  assert.equal(bridge.handleInput(wheelEv(30, 30, { deltaY: 200, timeStamp: 2 })), true);
  assert.equal(inner.scrollTop, 230, 'inner 钳到上限（contentBottom 320 - inner 高 80 -内层偏移校正，与 scrollIntoView 同口径实测）');
  assert.equal(outer.scrollTop, 70, '剩余 70 外传到 outer');
  assert.deepEqual(scrollLog.map((e) => e[0]), ['inner', 'inner', 'outer']);
  assert.equal(bridge.getState().stats.wheelScrolled, 2);
  assert.equal(bridge.getState().stats.scrollEvents, 3);
  bridge.dispose();
});

test('M887 wheel: overscroll-behavior contain/none stops propagation at scroller', () => {
  for (const behavior of ['contain', 'none']) {
    const html = `<div id="outer" style="overflow:auto"><div id="inner" style="overflow:auto;overscroll-behavior:${behavior}"><div id="item">x</div></div></div>`;
    const { d, bridge, layout } = scene(html);
    const outer = d.getElementById('outer');
    const inner = d.getElementById('inner');
    const item = d.getElementById('item');
    layout.set(outer, rect(0, 0, 200, 100));
    layout.set(inner, rect(10, 10, 150, 80));
    layout.set(item, rect(20, 20, 50, 300));
    bridge.handleInput(wheelEv(30, 30, { deltaY: 500, timeStamp: 1 }));
    assert.equal(inner.scrollTop, 230, behavior);
    assert.equal(outer.scrollTop, 0, `${behavior} 截断传播`);
    bridge.dispose();
  }
  // 单轴 contain：y 截断、x 仍外传
  const html = '<div id="outer" style="overflow:auto"><div id="inner" style="overflow:auto;overscroll-behavior-y:contain"><div id="item">x</div></div></div>';
  const { d, bridge, layout } = scene(html);
  const outer = d.getElementById('outer');
  const inner = d.getElementById('inner');
  const item = d.getElementById('item');
  layout.set(outer, rect(0, 0, 200, 100));
  layout.set(inner, rect(10, 10, 150, 80));
  layout.set(item, rect(20, 20, 50, 300));
  bridge.handleInput(wheelEv(30, 30, { deltaY: 500, deltaX: 30, timeStamp: 1 }));
  assert.equal(inner.scrollTop, 230);
  assert.equal(outer.scrollTop, 0, 'overscroll-behavior-y:contain 不外传 y');
  assert.equal(outer.scrollLeft, 0, 'inner x 轴未声明滚动容器时 x 不在此例证（内层无横向内容）');
  bridge.dispose();
});

test('M887 wheel: visible/hidden/clip axes do not consume; auto/scroll do', () => {
  const cases = [
    ['overflow:visible', 0],
    ['overflow:hidden', 0],
    ['overflow:clip', 0],
    ['overflow:auto', 100],
    ['overflow:scroll', 100],
    ['overflow-y:auto', 100],
    ['overflow-x:auto;overflow-y:hidden', 0],
  ];
  for (const [style, expected] of cases) {
    const html = `<div id="sc" style="${style}"><div id="item">x</div></div>`;
    const { d, bridge, layout } = scene(html);
    const sc = d.getElementById('sc');
    const item = d.getElementById('item');
    layout.set(sc, rect(0, 0, 200, 100));
    layout.set(item, rect(10, 10, 50, 300));
    bridge.handleInput(wheelEv(20, 20, { deltaY: 100, timeStamp: 1 }));
    assert.equal(sc.scrollTop, expected, style);
    bridge.dispose();
  }
});

test('M887 wheel: deltaMode lines/pages normalized; preventDefault blocks chain; defaultScroll=false disables', () => {
  const html = '<div id="sc" style="overflow:auto"><div id="item">x</div></div>';
  const { d, bridge, layout } = scene(html);
  const sc = d.getElementById('sc');
  const item = d.getElementById('item');
  layout.set(sc, rect(0, 0, 200, 100));
  layout.set(item, rect(10, 10, 50, 3000));
  bridge.handleInput(wheelEv(20, 20, { deltaY: 2, deltaMode: 1, timeStamp: 1 }));
  assert.equal(sc.scrollTop, 32, '2 行 ×16');
  bridge.handleInput(wheelEv(20, 20, { deltaY: 1, deltaMode: 2, timeStamp: 2 }));
  assert.equal(sc.scrollTop, 32 + 700, '1 页 ×视口高 700');
  const before = sc.scrollTop;
  item.addEventListener('wheel', (e) => e.preventDefault(), { once: true });
  assert.equal(bridge.handleInput(wheelEv(20, 20, { deltaY: 50, timeStamp: 3 })), false);
  assert.equal(sc.scrollTop, before, 'preventDefault 阻断整条滚动链');
  bridge.dispose();
  // defaultScroll=false：旧行为（仅派发 wheel、不滚动）
  const h2 = scene(html, { bridge: { defaultScroll: false } });
  const sc2 = h2.d.getElementById('sc');
  const item2 = h2.d.getElementById('item');
  h2.layout.set(sc2, rect(0, 0, 200, 100));
  h2.layout.set(item2, rect(10, 10, 50, 300));
  assert.equal(h2.bridge.handleInput(wheelEv(20, 20, { deltaY: 100, timeStamp: 1 })), true);
  assert.equal(sc2.scrollTop, 0);
  assert.equal(h2.bridge.getState().stats.wheelScrolled, 0);
  h2.bridge.dispose();
});

test('M887 wheel: horizontal delta routes to overflow-x scroller; bubbles still reach target listeners', () => {
  const html = '<div id="sc" style="overflow-x:auto;overflow-y:hidden"><div id="item">x</div></div>';
  const { d, bridge, layout } = scene(html);
  const sc = d.getElementById('sc');
  const item = d.getElementById('item');
  layout.set(sc, rect(0, 0, 100, 200));
  layout.set(item, rect(10, 10, 400, 50));
  const seen = [];
  item.addEventListener('wheel', (e) => seen.push([e.deltaX, e.deltaY]));
  bridge.handleInput(wheelEv(20, 20, { deltaX: 40, deltaY: 90, timeStamp: 1 }));
  assert.deepEqual(seen, [[40, 90]], '原始 delta 透传');
  assert.equal(sc.scrollLeft, 40);
  assert.equal(sc.scrollTop, 0, 'y 轴 hidden 不消费');
  bridge.dispose();
});

// --- touch-action 门控 ---

function touchScene(innerStyle, outerStyle, extraBridge) {
  const html = `<div id="outer" style="${outerStyle}"><div id="sc" style="${innerStyle}"><div id="item">x</div></div></div>`;
  const s = scene(html, { bridge: extraBridge || {} });
  const outer = s.d.getElementById('outer');
  const sc = s.d.getElementById('sc');
  const item = s.d.getElementById('item');
  s.layout.set(outer, rect(0, 0, 300, 200));
  s.layout.set(sc, rect(10, 10, 200, 100));
  s.layout.set(item, rect(20, 20, 50, 400));
  return { ...s, outer, sc, item };
}

test('M887 touch: vertical pan on y-scroller fires pointercancel and ends sequence (no up/click)', () => {
  const { bridge, item } = touchScene('overflow-y:auto', 'overflow:visible');
  const log = [];
  for (const t of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'click']) {
    item.addEventListener(t, (e) => log.push([t, e.pointerType, e.x, e.y]));
  }
  bridge.handleInput(pointers(bridge, 'touchstart', 30, 30, { identifier: 9, timeStamp: 1 }));
  assert.equal(bridge.handleInput(pointers(bridge, 'touchmove', 30, 70, { identifier: 9, timeStamp: 2 })), false, '手势接管返回 false');
  bridge.handleInput(pointers(bridge, 'touchmove', 30, 120, { identifier: 9, timeStamp: 3 }));
  bridge.handleInput(pointers(bridge, 'touchend', 30, 120, { identifier: 9, buttons: 0, timeStamp: 4 }));
  assert.deepEqual(log.map((e) => e[0]), ['pointerdown', 'pointercancel'], 'move/up 不再投递、无 click');
  assert.equal(log[1][1], 'touch');
  const st = bridge.getState();
  assert.equal(st.stats.touchScrollCancels, 1);
  assert.equal(st.stats.pointerup, 1, '残留 up 计入口径但不派发');
  assert.equal(st.pointers.length, 0, '按压已清理');
  bridge.dispose();
});

test('M887 touch: touch-action manipulation takes over the y gesture; none / pan-x-only block it (page drag continues)', () => {
  // manipulation = pan-x pan-y pinch-zoom：y 向手势由滚动容器接管（pointercancel）
  {
    const { bridge, item } = touchScene('overflow-y:auto;touch-action:manipulation', 'overflow:visible');
    const log = [];
    for (const t of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'click']) {
      item.addEventListener(t, (e) => log.push(e.type));
    }
    bridge.handleInput(pointers(bridge, 'touchstart', 30, 30, { identifier: 9, timeStamp: 1 }));
    assert.equal(bridge.handleInput(pointers(bridge, 'touchmove', 30, 70, { identifier: 9, timeStamp: 2 })), false, 'manipulation 接管 y 手势');
    bridge.handleInput(pointers(bridge, 'touchend', 30, 95, { identifier: 9, buttons: 0, timeStamp: 3 }));
    assert.deepEqual(log, ['pointerdown', 'pointercancel'], 'manipulation');
    assert.equal(bridge.getState().stats.touchScrollCancels, 1, 'manipulation');
    bridge.dispose();
  }
  for (const ta of ['none', 'pan-x']) {
    const { bridge, item } = touchScene(`overflow-y:auto;touch-action:${ta}`, 'overflow:visible');
    const log = [];
    for (const t of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'click']) {
      item.addEventListener(t, (e) => log.push(e.type));
    }
    bridge.handleInput(pointers(bridge, 'touchstart', 30, 30, { identifier: 9, timeStamp: 1 }));
    assert.equal(bridge.handleInput(pointers(bridge, 'touchmove', 30, 70, { identifier: 9, timeStamp: 2 })), true, ta);
    bridge.handleInput(pointers(bridge, 'touchend', 30, 95, { identifier: 9, buttons: 0, timeStamp: 3 }));
    assert.deepEqual(log, ['pointerdown', 'pointermove', 'pointerup'], ta);
    assert.equal(bridge.getState().stats.touchScrollCancels, 0, ta);
    bridge.dispose();
  }
});

test('M887 touch: touch-action:none above the gesture scroller does not block takeover (intersection stops at scroller)', () => {
  // 滚动容器之上的祖先 none 不在交集内：内层 y-scroller 仍接管 y 手势
  {
    const { bridge, item } = touchScene('overflow-y:auto', 'overflow:visible;touch-action:none');
    const log = [];
    for (const t of ['pointerdown', 'pointermove', 'pointercancel']) item.addEventListener(t, (e) => log.push(e.type));
    bridge.handleInput(pointers(bridge, 'touchstart', 30, 30, { identifier: 9, timeStamp: 1 }));
    assert.equal(bridge.handleInput(pointers(bridge, 'touchmove', 30, 70, { identifier: 9, timeStamp: 2 })), false, '段外 none 不收紧');
    assert.deepEqual(log, ['pointerdown', 'pointercancel']);
    assert.equal(bridge.getState().stats.touchScrollCancels, 1);
    bridge.dispose();
  }
  // 链段内祖先 none（目标与 scroller 之间）仍收紧：不接管、走页面拖拽
  {
    const { d, bridge, layout } = scene('<div id="outer" style="overflow:visible"><div id="sc" style="overflow-y:auto"><div id="mid" style="touch-action:none"><div id="item">x</div></div></div></div>');
    const outer = d.getElementById('outer');
    const sc = d.getElementById('sc');
    const mid = d.getElementById('mid');
    const item = d.getElementById('item');
    layout.set(outer, rect(0, 0, 300, 200));
    layout.set(sc, rect(10, 10, 200, 100));
    layout.set(mid, rect(15, 15, 150, 300));
    layout.set(item, rect(20, 20, 50, 400));
    const log = [];
    for (const t of ['pointerdown', 'pointermove', 'pointercancel']) item.addEventListener(t, (e) => log.push(e.type));
    bridge.handleInput(pointers(bridge, 'touchstart', 30, 30, { identifier: 9, timeStamp: 1 }));
    assert.equal(bridge.handleInput(pointers(bridge, 'touchmove', 30, 70, { identifier: 9, timeStamp: 2 })), true, '段内 none 收紧');
    assert.deepEqual(log, ['pointerdown', 'pointermove']);
    assert.equal(bridge.getState().stats.touchScrollCancels, 0);
    bridge.dispose();
  }
});

test('M887 touch: touch-action on the gesture scroller itself tightens intersection; pan-x gesture on x-scroller cancels', () => {
  // scroller 自身 pan-x 只允许 x 轴：y 手势不接管、走页面拖拽
  // （收紧元素在链段内——即 scroller 本身；段外祖先收紧见上方 none 用例）
  {
    const { bridge, item } = touchScene('overflow-y:auto;touch-action:pan-x', 'overflow:visible');
    const log = [];
    for (const t of ['pointerdown', 'pointermove', 'pointercancel']) item.addEventListener(t, (e) => log.push(e.type));
    bridge.handleInput(pointers(bridge, 'touchstart', 30, 30, { identifier: 9, timeStamp: 1 }));
    bridge.handleInput(pointers(bridge, 'touchmove', 30, 70, { identifier: 9, timeStamp: 2 }));
    assert.deepEqual(log, ['pointerdown', 'pointermove'], '滚动容器自身 touch-action 收紧 y 轴');
    bridge.dispose();
  }
  // x 向手势 + pan-x + 横向可滚容器 → pointercancel
  {
    const { bridge, item } = touchScene('overflow-x:auto;touch-action:pan-x', 'overflow:visible');
    const log = [];
    for (const t of ['pointerdown', 'pointermove', 'pointercancel']) item.addEventListener(t, (e) => log.push(e.type));
    bridge.handleInput(pointers(bridge, 'touchstart', 30, 30, { identifier: 9, timeStamp: 1 }));
    assert.equal(bridge.handleInput(pointers(bridge, 'touchmove', 70, 32, { identifier: 9, timeStamp: 2 })), false);
    assert.deepEqual(log, ['pointerdown', 'pointercancel']);
    bridge.dispose();
  }
});

test('M887 touch: pointerType=touch pointermove gates too; mouse/pen and mousemove unaffected; touchScroll=false disables', () => {
  // pointermove(touch) 同口径
  {
    const { bridge, item } = touchScene('overflow-y:auto', 'overflow:visible');
    const log = [];
    for (const t of ['pointerdown', 'pointermove', 'pointercancel']) item.addEventListener(t, (e) => log.push(e.type));
    bridge.handleInput(pointers(bridge, 'pointerdown', 30, 30, { pointerId: 9, pointerType: 'touch', timeStamp: 1 }));
    bridge.handleInput(pointers(bridge, 'pointermove', 30, 70, { pointerId: 9, pointerType: 'touch', timeStamp: 2 }));
    assert.deepEqual(log, ['pointerdown', 'pointercancel']);
    bridge.dispose();
  }
  // mouse 指针不门控
  {
    const { bridge, item } = touchScene('overflow-y:auto', 'overflow:visible');
    const log = [];
    for (const t of ['pointerdown', 'pointermove', 'pointercancel']) item.addEventListener(t, (e) => log.push(e.type));
    bridge.handleInput(pointers(bridge, 'pointerdown', 30, 30, { pointerId: 1, pointerType: 'mouse', timeStamp: 1 }));
    bridge.handleInput(pointers(bridge, 'pointermove', 30, 70, { pointerId: 1, pointerType: 'mouse', timeStamp: 2 }));
    assert.deepEqual(log, ['pointerdown', 'pointermove']);
    bridge.dispose();
  }
  // touchScroll=false 恢复旧行为
  {
    const { bridge, item } = touchScene('overflow-y:auto', 'overflow:visible', { touchScroll: false });
    const log = [];
    for (const t of ['pointerdown', 'pointermove', 'pointercancel']) item.addEventListener(t, (e) => log.push(e.type));
    bridge.handleInput(pointers(bridge, 'touchstart', 30, 30, { identifier: 9, timeStamp: 1 }));
    bridge.handleInput(pointers(bridge, 'touchmove', 30, 70, { identifier: 9, timeStamp: 2 }));
    assert.deepEqual(log, ['pointerdown', 'pointermove']);
    bridge.dispose();
  }
});

test('M887 touch: no gesture scroller in chain → move passes through even with touch-action auto', () => {
  const { bridge, item } = touchScene('overflow:visible', 'overflow:visible');
  const log = [];
  for (const t of ['pointerdown', 'pointermove', 'pointercancel']) item.addEventListener(t, (e) => log.push(e.type));
  bridge.handleInput(pointers(bridge, 'touchstart', 30, 30, { identifier: 9, timeStamp: 1 }));
  assert.equal(bridge.handleInput(pointers(bridge, 'touchmove', 30, 90, { identifier: 9, timeStamp: 2 })), true);
  assert.deepEqual(log, ['pointerdown', 'pointermove']);
  bridge.dispose();
});

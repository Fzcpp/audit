import test from 'node:test';
import assert from 'node:assert/strict';

import { focusSequenceEvents, isFocusableElement, moveFocus } from '../../src/air-input/focus.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';

const TYPES = ['blur', 'focusout', 'focus', 'focusin'];

function fixture(html = '<button id="a">a</button><button id="b">b</button><button id="c">c</button>') {
  const doc = createVirtualDocument();
  doc.body.innerHTML = html;
  return doc;
}

function idOf(node) {
  if (!node) return null;
  return node.id || node.tagName || null;
}

// 在指定节点上登记四种焦点事件监听（目标阶段），记录 [targetId, type, bubbles, relatedTargetId]
// 以及派发时 doc.activeElement 的 id（哨兵 body 记为其 tagName/自身引用判定）。
function observe(doc, el, log) {
  for (const type of TYPES) {
    el.addEventListener(type, (e) => {
      const active = doc.activeElement;
      log.push({
        tuple: [idOf(e.target), e.type, e.bubbles, idOf(e.relatedTarget)],
        activeId: active === doc.body ? '(body)' : idOf(active),
        activeIsTarget: active === e.target,
      });
    });
  }
}

function tuples(log) {
  return log.map((entry) => entry.tuple);
}

test('M977 focusSequenceEvents: A->B ordered blur/focusout/focus/focusin with relatedTarget', () => {
  const doc = fixture();
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  const seq = focusSequenceEvents(a, b, doc);
  assert.deepEqual(seq.map((s) => [s.target.id, s.type, s.bubbles, s.relatedTarget && s.relatedTarget.id]), [
    ['a', 'blur', false, 'b'],
    ['a', 'focusout', true, 'b'],
    ['b', 'focus', false, 'a'],
    ['b', 'focusin', true, 'a'],
  ]);
  // 同元素与双向哨兵：空列表 / 只有一侧。
  assert.deepEqual(focusSequenceEvents(a, a, doc), []);
  assert.deepEqual(focusSequenceEvents(null, b, doc).map((s) => s.type), ['focus', 'focusin']);
  assert.deepEqual(focusSequenceEvents(null, b, doc).map((s) => s.relatedTarget), [null, null]);
  assert.deepEqual(focusSequenceEvents(a, null, doc).map((s) => s.type), ['blur', 'focusout']);
  assert.deepEqual(focusSequenceEvents(a, null, doc).map((s) => s.relatedTarget), [null, null]);
  assert.deepEqual(focusSequenceEvents(doc.body, b, doc).map((s) => s.type), ['focus', 'focusin']);
  assert.deepEqual(focusSequenceEvents(null, null, doc), []);
});

test('M977 moveFocus: initial focus emits focus/focusin with relatedTarget null, activeElement already target in handlers', () => {
  const doc = fixture();
  const a = doc.getElementById('a');
  assert.equal(doc.activeElement, doc.body);
  const log = [];
  observe(doc, a, log);
  assert.equal(moveFocus(doc, a), true);
  assert.deepEqual(tuples(log), [
    ['a', 'focus', false, null],
    ['a', 'focusin', true, null],
  ]);
  assert.equal(doc.activeElement, a);
  assert.equal(log.every((entry) => entry.activeIsTarget), true);
});

test('M977 moveFocus: A->B exact ordered log, activeElement is body during blur/focusout and B during focus/focusin', () => {
  const doc = fixture();
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  const log = [];
  observe(doc, a, log);
  observe(doc, b, log);
  assert.equal(moveFocus(doc, a), true);
  log.length = 0;
  assert.equal(moveFocus(doc, b), true);
  assert.deepEqual(tuples(log), [
    ['a', 'blur', false, 'b'],
    ['a', 'focusout', true, 'b'],
    ['b', 'focus', false, 'a'],
    ['b', 'focusin', true, 'a'],
  ]);
  assert.deepEqual(log.map((entry) => entry.activeId), ['(body)', '(body)', 'b', 'b']);
  assert.equal(doc.activeElement, b);
});

test('M977 moveFocus: repeated focus on current element emits no events (idempotent)', () => {
  const doc = fixture();
  const b = doc.getElementById('b');
  const log = [];
  observe(doc, b, log);
  assert.equal(moveFocus(doc, b), true);
  log.length = 0;
  assert.equal(moveFocus(doc, b), false);
  assert.deepEqual(log, []);
  assert.equal(doc.activeElement, b);
});

test('M977 moveFocus: A->B->A round trip and blur to null resets activeElement to body', () => {
  const doc = fixture();
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  const log = [];
  observe(doc, a, log);
  observe(doc, b, log);
  assert.equal(moveFocus(doc, a), true);
  log.length = 0;
  assert.equal(moveFocus(doc, b), true);
  assert.equal(moveFocus(doc, a), true);
  assert.deepEqual(tuples(log), [
    ['a', 'blur', false, 'b'],
    ['a', 'focusout', true, 'b'],
    ['b', 'focus', false, 'a'],
    ['b', 'focusin', true, 'a'],
    ['b', 'blur', false, 'a'],
    ['b', 'focusout', true, 'a'],
    ['a', 'focus', false, 'b'],
    ['a', 'focusin', true, 'b'],
  ]);
  log.length = 0;
  assert.equal(moveFocus(doc, null), true);
  assert.deepEqual(tuples(log), [
    ['a', 'blur', false, null],
    ['a', 'focusout', true, null],
  ]);
  assert.equal(doc.activeElement, doc.body);
  assert.deepEqual(log.map((entry) => entry.activeId), ['(body)', '(body)']);
  // 再次失焦（已无焦点）无事件。
  log.length = 0;
  assert.equal(moveFocus(doc, null), false);
  assert.deepEqual(log, []);
});

test('M977 moveFocus: focusout/focusin bubble to ancestors while blur/focus do not', () => {
  const doc = fixture('<div id="wrap"><button id="a">a</button><button id="b">b</button></div>');
  const wrap = doc.getElementById('wrap');
  const seen = [];
  for (const type of TYPES) {
    wrap.addEventListener(type, (e) => {
      seen.push([type, idOf(e.target), e.currentTarget === wrap]);
    });
  }
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  assert.equal(moveFocus(doc, a), true);
  seen.length = 0;
  assert.equal(moveFocus(doc, b), true);
  // 祖先只收到冒泡的 focusout/focusin，blur/focus 不冒泡到 wrap。
  assert.deepEqual(seen, [
    ['focusout', 'a', true],
    ['focusin', 'b', true],
  ]);
});

test('M977 moveFocus: capture listeners on ancestors run before target listeners for bubbling pair', () => {
  const doc = fixture('<div id="wrap"><button id="a">a</button><button id="b">b</button></div>');
  const wrap = doc.getElementById('wrap');
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  const order = [];
  wrap.addEventListener('focusin', () => order.push('wrap-capture-focusin'), true);
  wrap.addEventListener('focusin', () => order.push('wrap-bubble-focusin'));
  b.addEventListener('focusin', () => order.push('b-target-focusin'));
  assert.equal(moveFocus(doc, a), true);
  order.length = 0;
  assert.equal(moveFocus(doc, b), true);
  assert.deepEqual(order, ['wrap-capture-focusin', 'b-target-focusin', 'wrap-bubble-focusin']);
});

test('M977 moveFocus: non-focusable, detached and hostile targets never throw and emit nothing', () => {
  const doc = fixture('<button id="a">a</button><div id="plain">p</div><button id="dis" disabled>d</button>');
  const a = doc.getElementById('a');
  const plain = doc.getElementById('plain');
  const dis = doc.getElementById('dis');
  const detached = doc.createElement('button');
  const log = [];
  observe(doc, a, log);
  assert.equal(moveFocus(doc, a), true);
  log.length = 0;
  assert.equal(isFocusableElement(plain), false);
  assert.equal(moveFocus(doc, plain), false);
  assert.equal(moveFocus(doc, dis), false);
  assert.equal(moveFocus(doc, detached), false);
  assert.equal(moveFocus(doc, null), true); // 失焦 a 本身合法
  log.length = 0;
  const hostile = new Proxy({}, {
    get() { throw new Error('hostile getter'); },
  });
  assert.equal(moveFocus(doc, hostile), false);
  assert.equal(moveFocus(doc, undefined), false);
  assert.equal(moveFocus(doc, 42), false);
  assert.equal(moveFocus(null, a), false);
  assert.equal(moveFocus(doc, plain), false);
  assert.deepEqual(log, []);
});

test('M977 moveFocus: throwing focus listener does not abort the sequence (host dispatcher convention)', () => {
  const doc = fixture();
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  const log = [];
  a.addEventListener('blur', () => { throw new Error('listener boom'); });
  observe(doc, a, log);
  observe(doc, b, log);
  assert.equal(moveFocus(doc, a), true);
  log.length = 0;
  // blur 监听器抛错后，同事件其余监听器与后续 focus/focusin 照常到达（不穿透）。
  assert.equal(moveFocus(doc, b), true);
  assert.deepEqual(tuples(log), [
    ['a', 'blur', false, 'b'],
    ['a', 'focusout', true, 'b'],
    ['b', 'focus', false, 'a'],
    ['b', 'focusin', true, 'a'],
  ]);
  assert.equal(doc.activeElement, b);
});

test('M977 moveFocus: hostile activeElement getter/setter and throwing dispatchEvent stay contained', () => {
  const doc = fixture();
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  const original = Object.getOwnPropertyDescriptor(doc, 'activeElement');
  let stored = doc.body;
  let setCount = 0;
  Object.defineProperty(doc, 'activeElement', {
    configurable: true,
    get() {
      if (setCount > 1000) throw new Error('getter boom');
      return stored;
    },
    set(v) {
      setCount += 1;
      if (setCount === 2) throw new Error('setter boom');
      stored = v;
    },
  });
  try {
    const log = [];
    observe(doc, a, log);
    observe(doc, b, log);
    assert.equal(moveFocus(doc, a), true);
    assert.equal(moveFocus(doc, b), true);
    assert.deepEqual(tuples(log), [
      ['a', 'focus', false, null],
      ['a', 'focusin', true, null],
      ['a', 'blur', false, 'b'],
      ['a', 'focusout', true, 'b'],
      ['b', 'focus', false, 'a'],
      ['b', 'focusin', true, 'a'],
    ]);
  } finally {
    if (original) Object.defineProperty(doc, 'activeElement', original);
    else delete doc.activeElement;
  }
  // dispatchEvent 自身抛错（宿主分发异常）的元素：序列收敛且不穿透。
  const doc2 = fixture();
  const x = doc2.getElementById('a');
  const y = doc2.getElementById('b');
  const yLog = [];
  y.addEventListener('focus', (e) => yLog.push(e.type));
  y.addEventListener('focusin', (e) => yLog.push(e.type));
  const origDispatch = y.dispatchEvent;
  y.dispatchEvent = () => { throw new Error('dispatch boom'); };
  try {
    assert.equal(moveFocus(doc2, x), true);
    assert.equal(moveFocus(doc2, y), true);
    assert.equal(doc2.activeElement, y);
  } finally {
    y.dispatchEvent = origDispatch;
  }
  assert.deepEqual(yLog, []);
});

test('M977 moveFocus: hostile doc.documentElement/body getter on doc does not throw (P2-1)', () => {
  const doc = fixture();
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  const bodyEl = doc.body;
  const log = [];
  observe(doc, a, log);
  observe(doc, b, log);
  // doc.documentElement 抛错 getter：isConnectedToDocRoot 须经安全助手预读
  // 收敛（修复前直接读 doc.documentElement 抛错穿透 moveFocus）。收敛后
  // body 链仍可达，聚焦照常成功——契约是「不抛错」，不是拒绝。
  const origDesc = Object.getOwnPropertyDescriptor(doc, 'documentElement');
  Object.defineProperty(doc, 'documentElement', {
    configurable: true,
    get() { throw new Error('docElement boom'); },
  });
  try {
    assert.equal(moveFocus(doc, b), true);
    assert.deepEqual(tuples(log), [
      ['b', 'focus', false, null],
      ['b', 'focusin', true, null],
    ]);
    assert.equal(doc.activeElement, b);
    assert.equal(bodyEl, doc.body);
  } finally {
    if (origDesc) Object.defineProperty(doc, 'documentElement', origDesc);
    else delete doc.documentElement;
  }
  // doc.body 同理：安全助手收敛后经 documentElement 链仍可达、序列完成。
  // 专用监听只记类型（observe 回调会读 doc.body，在 hostile getter 下抛错）。
  const aTypes = [];
  a.addEventListener('focus', (e) => aTypes.push(e.type));
  a.addEventListener('focusin', (e) => aTypes.push(e.type));
  const origBodyDesc = Object.getOwnPropertyDescriptor(doc, 'body');
  Object.defineProperty(doc, 'body', {
    configurable: true,
    get() { throw new Error('body boom'); },
  });
  try {
    assert.equal(moveFocus(doc, a), true);
    assert.deepEqual(aTypes, ['focus', 'focusin']);
    assert.equal(doc.activeElement, a);
  } finally {
    if (origBodyDesc) Object.defineProperty(doc, 'body', origBodyDesc);
    else delete doc.body;
  }
  // doc 已恢复：聚焦仍可用（无残留状态）。
  assert.equal(moveFocus(doc, b), true);
  assert.equal(doc.activeElement, b);
});

test('M977 moveFocus: hostile parentNode getter on target chain does not throw (P2-1 explicit path)', () => {
  const doc = fixture();
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  const log = [];
  observe(doc, a, log);
  observe(doc, b, log);
  // 在 b 上定义抛错 parentNode getter：isConnectedToDocRoot 的上溯读取须收敛。
  const origDesc = Object.getOwnPropertyDescriptor(b, 'parentNode');
  Object.defineProperty(b, 'parentNode', {
    configurable: true,
    get() { throw new Error('parent boom'); },
  });
  try {
    assert.equal(moveFocus(doc, b), false);
    assert.deepEqual(log, []);
    assert.equal(doc.activeElement, doc.body);
  } finally {
    if (origDesc) Object.defineProperty(b, 'parentNode', origDesc);
    else delete b.parentNode;
  }
  assert.equal(moveFocus(doc, b), true);
  assert.equal(doc.activeElement, b);
});

test('M977 moveFocus: re-entrant activeElement change inside blur handler is not clobbered (P2-2a)', () => {
  const doc = fixture();
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  const c = doc.getElementById('c');
  const log = [];
  observe(doc, a, log);
  observe(doc, b, log);
  observe(doc, c, log);
  assert.equal(moveFocus(doc, a), true);
  log.length = 0;
  // blur 处理器内直接把 activeElement 改到 c（重入改焦）：计划内 focusout/
  // focus/focusin 不应再写入 b，最终焦点留在 c，且不发针对 b 的过期事件。
  a.addEventListener('blur', () => { doc.activeElement = c; });
  assert.equal(moveFocus(doc, b), true);
  assert.deepEqual(tuples(log), [
    ['a', 'blur', false, 'b'],
  ]);
  assert.equal(doc.activeElement, c);
});

test('M977 moveFocus: re-entrant activeElement change inside focus handler suppresses stale focusin (P2-2b)', () => {
  const doc = fixture();
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  const c = doc.getElementById('c');
  const log = [];
  observe(doc, a, log);
  observe(doc, b, log);
  observe(doc, c, log);
  assert.equal(moveFocus(doc, a), true);
  log.length = 0;
  // focus 处理器内把焦点改到 c：focusin(b) 应被抑制，最终焦点为 c，
  // 不出现针对 b 的过期 focusin、对 c 的任何事件。
  b.addEventListener('focus', () => { doc.activeElement = c; });
  assert.equal(moveFocus(doc, b), true);
  assert.deepEqual(tuples(log), [
    ['a', 'blur', false, 'b'],
    ['a', 'focusout', true, 'b'],
    ['b', 'focus', false, 'a'],
  ]);
  assert.equal(doc.activeElement, c);
});

test('M977 moveFocus: handler resetting to body during blur does not derail the sequence', () => {
  const doc = fixture();
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  const log = [];
  observe(doc, a, log);
  observe(doc, b, log);
  assert.equal(moveFocus(doc, a), true);
  log.length = 0;
  // blur 处理器仅把 activeElement 写回 body（哨兵，非第三方元素接管）：
  // 与 bridge 口径一致（active≠a 时仍补发 focusout），完整四事件序列照常
  // 派发并落定 b——哨兵回落不抑制成对事件、不中断序列。
  a.addEventListener('blur', () => { doc.activeElement = doc.body; });
  assert.equal(moveFocus(doc, b), true);
  assert.deepEqual(tuples(log), [
    ['a', 'blur', false, 'b'],
    ['a', 'focusout', true, 'b'],
    ['b', 'focus', false, 'a'],
    ['b', 'focusin', true, 'a'],
  ]);
  assert.equal(doc.activeElement, b);
});

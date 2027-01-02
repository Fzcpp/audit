import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  blurActiveProgrammatic,
  collectTabOrder,
  focusElementProgrammatic,
  isFocusableElement,
  moveFocus,
  nextTabTarget,
  normalizeFocusOptions,
  tabIndexOf,
} from '../../src/air-input/focus.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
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
const previousProvider = getInlineCoreAdapterProvider();

before(() => {
  setInlineCoreAdapterProvider(coreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousProvider);
});

function fixture(html) {
  const doc = createVirtualDocument();
  doc.body.innerHTML = html;
  return doc;
}

function idsOf(list) {
  return list.map((n) => n.id);
}

const MIXED_HTML = [
  '<div id="p2" tabindex="2">p2</div>',
  '<button id="b0">b0</button>',
  '<div id="p1a" tabindex="1">p1a</div>',
  '<div id="neg" tabindex="-1">neg</div>',
  '<div id="neg2" tabindex="-2">neg2</div>',
  '<button id="dis" disabled>dis</button>',
  '<input id="disin" type="text" disabled>',
  '<div id="p1b" tabindex="1">p1b</div>',
  '<input id="inh" type="hidden" tabindex="1">',
  '<a id="link" href="#x">link</a>',
  '<a id="nolink">nolink</a>',
  '<div id="zh" tabindex="0" hidden>zh</div>',
  '<div id="hidwrap" hidden><button id="hidkid">hk</button></div>',
  '<div id="z0" tabindex="0">z0</div>',
  '<input id="tin">',
].join('');

test('M1052 collectTabOrder: positive ascending (ties tree order) then zero/natural tree order; negatives/disabled/hidden excluded', () => {
  const doc = fixture(MIXED_HTML);
  // p1a/p1b (tabindex=1, tree order) -> p2 (tabindex=2) -> zeros/naturals in tree order:
  // b0, link, z0, tin. neg(-1)/neg2(-2)/dis/disin/inh/zh/hidkid/nolink 全部不在顺序内。
  assert.deepEqual(idsOf(collectTabOrder(doc.documentElement)), [
    'p1a', 'p1b', 'p2', 'b0', 'link', 'z0', 'tin',
  ]);
});

test('M1052 nextTabTarget: exact sequential cycle over mixed tabindex order, wraps both ways', () => {
  const doc = fixture(MIXED_HTML);
  const byId = (id) => doc.getElementById(id);
  // 正向完整一圈（从 body 出发）必须精确等于 collectTabOrder 顺序的循环。
  const forward = [];
  let cur = doc.body;
  for (let i = 0; i < 7; i += 1) {
    cur = nextTabTarget(doc, cur, 1);
    assert.ok(cur, `step ${i} must land on an element`);
    forward.push(cur.id);
  }
  assert.deepEqual(forward, ['p1a', 'p1b', 'p2', 'b0', 'link', 'z0', 'tin']);
  assert.equal(nextTabTarget(doc, byId('tin'), 1).id, 'p1a', 'forward wraps last -> first');
  // 反向完整一圈。
  const backward = [];
  cur = byId('p1a');
  for (let i = 0; i < 7; i += 1) {
    cur = nextTabTarget(doc, cur, -1);
    assert.ok(cur, `backward step ${i} must land on an element`);
    backward.push(cur.id);
  }
  assert.deepEqual(backward, ['tin', 'z0', 'link', 'b0', 'p2', 'p1b', 'p1a']);
});

test('M1052 tabindex<0: programmatically focusable via moveFocus/focusElementProgrammatic, never a tab stop', () => {
  const doc = fixture(MIXED_HTML);
  const neg = doc.getElementById('neg');
  const neg2 = doc.getElementById('neg2');
  assert.equal(tabIndexOf(neg), -1);
  assert.equal(tabIndexOf(neg2), -2);
  assert.equal(isFocusableElement(neg), true);
  assert.equal(isFocusableElement(neg2), true);
  assert.equal(idsOf(collectTabOrder(doc.documentElement)).includes('neg'), false);
  assert.equal(idsOf(collectTabOrder(doc.documentElement)).includes('neg2'), false);
  // 编程聚焦成功（含 -2），且不改变 Tab 顺序本身。
  assert.equal(focusElementProgrammatic(doc, neg), true);
  assert.equal(doc.activeElement, neg);
  assert.equal(focusElementProgrammatic(doc, neg2, { preventScroll: true }), true);
  assert.equal(doc.activeElement, neg2);
  // 从列表外焦点出发的相邻停靠仍服从 collectTabOrder 的顺序边界。
  assert.equal(nextTabTarget(doc, neg, 1).id, 'link');
  assert.equal(nextTabTarget(doc, neg, -1).id, 'b0');
  assert.equal(nextTabTarget(doc, neg2, 1).id, 'link');
  assert.equal(nextTabTarget(doc, neg2, -1).id, 'b0');
});

test('M1052 disabled/hidden/display:none programmatic focus is a no-op (moveFocus + focusElementProgrammatic)', () => {
  const doc = fixture([
    '<button id="ok">ok</button>',
    '<button id="dis" disabled>dis</button>',
    '<input id="disin" disabled>',
    '<button id="hid" hidden>hid</button>',
    '<div id="hidwrap" hidden><button id="hidkid">hk</button></div>',
    '<div id="dn" style="display:none"><button id="dnb">dnb</button></div>',
    '<div id="viswrap" style="visibility:hidden"><button id="visb" style="visibility:visible">visb</button><button id="invb">invb</button></div>',
  ].join(''));
  const ok = doc.getElementById('ok');
  assert.equal(focusElementProgrammatic(doc, ok), true);
  assert.equal(doc.activeElement, ok);
  const styleExcluded = (n) => {
    let c = n;
    while (c && c.nodeType === 1) {
      const s = c.style || {};
      if (s.display === 'none') return true;
      if (s.visibility === 'visible') return false;
      if (s.visibility === 'hidden') return true;
      c = c.parentNode;
    }
    return false;
  };
  for (const id of ['dis', 'disin', 'hid', 'hidkid']) {
    const el = doc.getElementById(id);
    assert.equal(isFocusableElement(el), false, `${id} must be unfocusable`);
    assert.equal(focusElementProgrammatic(doc, el), false, `${id} programmatic focus must no-op`);
    assert.equal(doc.activeElement, ok, `${id} attempt must not move focus`);
    assert.equal(moveFocus(doc, el), false, `${id} moveFocus must no-op`);
    assert.equal(doc.activeElement, ok);
  }
  const dnb = doc.getElementById('dnb');
  const invb = doc.getElementById('invb');
  const visb = doc.getElementById('visb');
  assert.equal(isFocusableElement(dnb, { isExcluded: styleExcluded }), false, 'display:none ancestor excludes');
  assert.equal(isFocusableElement(invb, { isExcluded: styleExcluded }), false, 'visibility:hidden ancestor excludes');
  assert.equal(isFocusableElement(visb, { isExcluded: styleExcluded }), true, 'visibility:visible re-shows');
  assert.equal(focusElementProgrammatic(doc, dnb, { isExcluded: styleExcluded }), false);
  assert.equal(focusElementProgrammatic(doc, invb, { isExcluded: styleExcluded }), false);
  assert.equal(doc.activeElement, ok);
  assert.equal(focusElementProgrammatic(doc, visb, { isExcluded: styleExcluded }), true);
  assert.equal(doc.activeElement, visb);
  // Tab 收集同口径：仅 ok 与 visb（display:none 子树剪枝、visibility 逐节点排除）。
  assert.deepEqual(
    idsOf(collectTabOrder(doc.documentElement, {
      isHidden: (n) => !!(n.style && n.style.display === 'none'),
      isExcluded: styleExcluded,
    })),
    ['ok', 'visb'],
  );
});

test('M1052 normalizeFocusOptions: undefined/null/non-object safe, unknown keys ignored, preventScroll only === true', () => {
  assert.deepEqual(normalizeFocusOptions(undefined), { preventScroll: false });
  assert.deepEqual(normalizeFocusOptions(null), { preventScroll: false });
  assert.deepEqual(normalizeFocusOptions(), { preventScroll: false });
  assert.deepEqual(normalizeFocusOptions('yes'), { preventScroll: false });
  assert.deepEqual(normalizeFocusOptions(42), { preventScroll: false });
  assert.deepEqual(normalizeFocusOptions(true), { preventScroll: false });
  assert.deepEqual(normalizeFocusOptions({}), { preventScroll: false });
  assert.deepEqual(normalizeFocusOptions({ preventScroll: true }), { preventScroll: true });
  assert.deepEqual(normalizeFocusOptions({ preventScroll: false }), { preventScroll: false });
  assert.deepEqual(normalizeFocusOptions({ preventScroll: 1 }), { preventScroll: false });
  assert.deepEqual(normalizeFocusOptions({ preventScroll: 'true' }), { preventScroll: false });
  assert.deepEqual(normalizeFocusOptions({ unknownKey: 1, preventScroll: true, focusVisible: true }), { preventScroll: true });
  const hostile = {};
  Object.defineProperty(hostile, 'preventScroll', { get() { throw new Error('boom'); } });
  assert.throws(() => normalizeFocusOptions(hostile), (err) => err && err.message === 'boom');
});

test('M1052 focusElementProgrammatic: options never throw; preventScroll gates scrollIntoView', () => {
  const doc = fixture('<button id="a">a</button><button id="b">b</button><div id="neg" tabindex="-1">n</div>');
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  const neg = doc.getElementById('neg');
  const callsFor = (el) => {
    const calls = [];
    el.scrollIntoView = (arg) => calls.push(arg);
    return calls;
  };
  const aCalls = callsFor(a);
  const bCalls = callsFor(b);
  const negCalls = callsFor(neg);
  // 缺省 / null / 未知键：不抛错，正常聚焦并按缺省滚动。
  assert.equal(focusElementProgrammatic(doc, a), true);
  assert.equal(doc.activeElement, a);
  assert.equal(aCalls.length, 1);
  assert.deepEqual(aCalls[0], { block: 'nearest', inline: 'nearest' });
  assert.doesNotThrow(() => focusElementProgrammatic(doc, neg, null));
  assert.equal(doc.activeElement, neg);
  assert.equal(negCalls.length, 1);
  assert.doesNotThrow(() => focusElementProgrammatic(doc, b, { totallyUnknown: 1 }));
  assert.equal(doc.activeElement, b);
  assert.equal(bCalls.length, 1);
  assert.doesNotThrow(() => focusElementProgrammatic(doc, a, 'preventScroll-ish'));
  assert.equal(doc.activeElement, a);
  assert.equal(aCalls.length, 2, 'non-object options degrade to default (scroll allowed)');
  // preventScroll=true：聚焦成功但不调用 scrollIntoView。
  assert.equal(focusElementProgrammatic(doc, b, { preventScroll: true }), true);
  assert.equal(doc.activeElement, b);
  assert.equal(bCalls.length, 1, 'preventScroll must skip scrollIntoView');
  // 已是当前焦点：幂等无事件路径不滚动、不重复切焦。
  assert.equal(focusElementProgrammatic(doc, b, { preventScroll: true }), false);
  assert.equal(bCalls.length, 1);
  // ADR-037 fail-closed：scrollIntoView 钩子抛错不再吞掉，向上传播。
  const boom = doc.getElementById('neg');
  const scrollBoom = new Error('scroll boom');
  boom.scrollIntoView = () => { throw scrollBoom; };
  assert.throws(() => focusElementProgrammatic(doc, boom), (err) => err === scrollBoom);
});

test('M1052 blurActiveProgrammatic: blur/focusout order, activeElement back to body, idempotent when unfocused', () => {
  const doc = fixture('<button id="a">a</button><button id="b">b</button>');
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  const log = [];
  for (const el of [a, b]) {
    for (const type of ['blur', 'focusout', 'focus', 'focusin']) {
      el.addEventListener(type, (e) => log.push([e.target.id, e.type, e.bubbles, e.relatedTarget ? e.relatedTarget.id : null]));
    }
  }
  assert.equal(blurActiveProgrammatic(doc), false, 'no focus yet: no-op');
  assert.deepEqual(log, []);
  assert.equal(focusElementProgrammatic(doc, a), true);
  assert.equal(doc.activeElement, a);
  log.length = 0;
  assert.equal(blurActiveProgrammatic(doc), true);
  assert.deepEqual(log, [
    ['a', 'blur', false, null],
    ['a', 'focusout', true, null],
  ]);
  assert.equal(doc.activeElement, doc.body);
  assert.equal(blurActiveProgrammatic(doc), false, 'already at body sentinel: no events');
  assert.equal(log.length, 2);
  // 切到 b 后再失焦，顺序同样为 blur -> focusout 且 relatedTarget=null。
  assert.equal(focusElementProgrammatic(doc, b), true);
  log.length = 0;
  assert.equal(blurActiveProgrammatic(doc), true);
  assert.deepEqual(log, [
    ['b', 'blur', false, null],
    ['b', 'focusout', true, null],
  ]);
  assert.equal(doc.activeElement, doc.body);
});

test('M1052 blur after removal: activeElement never stays on a disconnected element', () => {
  const doc = fixture('<button id="a">a</button><button id="b">b</button>');
  const a = doc.getElementById('a');
  const b = doc.getElementById('b');
  assert.equal(focusElementProgrammatic(doc, a), true);
  assert.equal(doc.activeElement, a);
  a.remove();
  assert.equal(doc.activeElement, a, 'removal alone does not move focus in this host (documented state)');
  assert.equal(blurActiveProgrammatic(doc), true, 'blur still completes for the detached element');
  assert.equal(doc.activeElement, doc.body);
  assert.notEqual(doc.activeElement, a);
  // 脱离元素不可再被程序化聚焦（moveFocus 连接性门）。
  assert.equal(focusElementProgrammatic(doc, a), false);
  assert.equal(doc.activeElement, doc.body);
  assert.equal(focusElementProgrammatic(doc, b), true);
  assert.equal(doc.activeElement, b);
});

test('M1052 node.focus()/blur() host contract (air-vnode): existing sentinels preserved', () => {
  // vnode 层 focus()/blur() 本体不在本 mission scope（nodes.mjs），此处仅确认
  // focus.mjs 原语与既有宿主契约不冲突：focus() 后 activeElement 为节点本体，
  // blur() 回 body（documentElement 兜底由 moveFocus 的哨兵逻辑覆盖，见上）。
  const doc = fixture('<button id="a">a</button>');
  const a = doc.getElementById('a');
  a.focus();
  assert.equal(doc.activeElement, a);
  a.blur();
  assert.equal(doc.activeElement, doc.body);
  assert.equal(blurActiveProgrammatic(doc), false, 'already blurred via node.blur(): primitive no-ops');
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  AuditOverlay,
  isFloaterMutationTarget,
} from '../../tools/browser-adapter/runtime/overlay.mjs';

const RUNTIME_SRC = fs.readFileSync(
  fileURLToPath(new URL('../../tools/browser-adapter/runtime/overlay.mjs', import.meta.url)),
  'utf8',
);

function makeStubEl({ position = 'static', inlinePosition = '', id = '' } = {}) {
  const attrs = new Map();
  const styles = { position: inlinePosition };
  let styleWrites = 0;
  let setAttrWrites = 0;
  const style = {
    getPropertyValue(prop) { return styles[prop] || ''; },
    removeProperty(prop) { if (styles[prop]) styleWrites += 1; delete styles[prop]; },
  };
  Object.defineProperty(style, 'position', {
    get() { return styles.position || ''; },
    set(v) { styleWrites += 1; styles.position = v; },
  });
  const el = {
    nodeType: 1,
    id,
    isConnected: true,
    style,
    classList: { contains: (c) => c === 'floater' && el._floater === true },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    setAttribute(name, value) { setAttrWrites += 1; attrs.set(name, String(value)); },
    removeAttribute(name) { if (attrs.has(name)) attrs.delete(name); },
    closest(sel) {
      if (sel === '.floater' && el._floater) return el;
      return null;
    },
  };
  return {
    el,
    counts: () => ({ styleWrites, setAttrWrites }),
  };
}

test('M492 r4：data-au-top 层级在 canvas 与 data-au-modal 之间且不触发 MutationObserver', () => {
  assert.equal(RUNTIME_SRC.includes('[${MARK_TOP}="1"]{z-index:2147483001!important}'), true);
  assert.equal(RUNTIME_SRC.includes('[${MARK_MODAL}="1"]{z-index:2147483002!important}'), true);
  assert.equal(RUNTIME_SRC.includes("const MARK_TOP = 'data-au-top';"), true);
  assert.equal(RUNTIME_SRC.includes('if (el.getAttribute(MARK_TOP) !== \'1\') el.setAttribute(MARK_TOP, \'1\');'), true);
  const filterMatch = RUNTIME_SRC.match(/attributeFilter:\s*\[([^\]]*)\]/);
  assert.ok(filterMatch, 'MutationObserver 应有 attributeFilter');
  assert.equal(filterMatch[1].includes('data-au'), false, 'attributeFilter 不得包含 data-au-*');

  const fake = {
    isOwnNode: () => false,
    isOwnMutation: AuditOverlay.prototype.isOwnMutation,
  };
  const { el } = makeStubEl();
  el.setAttribute('data-au-top', '1');
  assert.equal(fake.isOwnMutation({ type: 'attributes', attributeName: 'data-au-top', target: el }), true);
});

test('M492 r4：syncTopPromotion 幂等不重复写 style、避让 modal 并在离开集合时恢复', () => {
  const a = makeStubEl({ position: 'static' });
  const b = makeStubEl({ position: 'absolute', inlinePosition: 'absolute' });
  const modalEl = makeStubEl({ position: 'static' });
  const fake = {
    view: { getComputedStyle: (el) => ({ position: el.style.position || 'static' }) },
    promotedTop: new Map(),
    restorePromotedTop: AuditOverlay.prototype.restorePromotedTop,
  };

  AuditOverlay.prototype.syncTopPromotion.call(fake, [a.el, b.el, modalEl.el], [modalEl.el]);
  assert.equal(fake.promotedTop.has(modalEl.el), false, 'modal 元素不得同时进入 promotedTop');
  assert.equal(a.el.getAttribute('data-au-top'), '1');
  assert.equal(a.el.style.position, 'relative');
  assert.equal(b.el.style.position, 'absolute');
  const afterFirst = { a: a.counts(), b: b.counts() };
  assert.equal(afterFirst.a.styleWrites, 1);
  assert.equal(afterFirst.b.styleWrites, 0);

  AuditOverlay.prototype.syncTopPromotion.call(fake, [a.el, b.el], [modalEl.el]);
  assert.deepEqual(a.counts(), afterFirst.a, '持续在 topSet 的元素不得重复写 style');
  assert.deepEqual(b.counts(), afterFirst.b);
  assert.deepEqual(modalEl.counts(), { styleWrites: 0, setAttrWrites: 0 });

  AuditOverlay.prototype.syncTopPromotion.call(fake, [b.el], []);
  assert.equal(fake.promotedTop.has(a.el), false);
  assert.equal(a.el.getAttribute('data-au-top'), null);
  assert.equal(a.el.style.position, '');
});

test('M492 r4：isFloaterMutationTarget 精确区分飘字子树与普通 UI 节点', () => {
  const floater = makeStubEl();
  floater.el._floater = true;
  const child = { nodeType: 1, id: '', classList: { contains: () => false }, closest: (s) => (s === '.floater' ? floater.el : null), parentElement: floater.el };
  const textNode = { nodeType: 3, parentElement: child };
  const floatersBox = makeStubEl({ id: 'floaters' }).el;
  const button = makeStubEl({ id: 'start-btn' }).el;
  const panel = makeStubEl({ id: 'menu' }).el;

  assert.equal(isFloaterMutationTarget(floater.el), true);
  assert.equal(isFloaterMutationTarget(child), true);
  assert.equal(isFloaterMutationTarget(textNode), true);
  assert.equal(isFloaterMutationTarget(floatersBox), true, '#floaters 容器自身 childList 增删飘字也应跳过');
  assert.equal(isFloaterMutationTarget(button), false);
  assert.equal(isFloaterMutationTarget(panel), false);
  assert.equal(isFloaterMutationTarget(null), false);

  assert.equal(RUNTIME_SRC.includes('if (isFloaterMutationTarget(rec.target)) continue;'), true);
});

test('M492 r4：移除父子文字矩形相交排除与 isUnderModalCover 强制 native 分支', () => {
  assert.equal(RUNTIME_SRC.includes('hitsProtectedNative'), false, '不得再因 nativeVisuals 矩形相交跳过 WebGL box');
  assert.equal(RUNTIME_SRC.includes('isUnderModalCover(el) ? { kind: \'nativeBg\' }'), false);
  assert.equal(RUNTIME_SRC.includes('isInNativeModal(parent) || isUnderModalCover(parent)'), false);
  assert.equal(RUNTIME_SRC.includes('const verdict = classifyBox(el, styles, rect, view, pseudoCache);'), true);
  assert.equal(RUNTIME_SRC.includes('const markTop = Array.from(topSet);'), true);
});

test('M492 r4：单 canvas #audit-ui-canvas 层级满足原生文字保护与模态毛玻璃模糊', () => {
  // 无模态时 canvas z=2147483000 位于 data-au-top(2147483001) 之下，原生保留文字不被 WebGL 背景盒遮挡
  assert.equal(RUNTIME_SRC.includes("const targetZ = hasScrimModal ? '2147482999' : '2147483000';"), true);
  // 毛玻璃模态下 canvas z=2147482999 < 2147483000，进入模态 backdrop-filter 背景根被自然模糊
  assert.ok(2147482999 < 2147483000 && 2147483000 < 2147483001 && 2147483001 < 2147483002);
  assert.equal(RUNTIME_SRC.includes('canvas.id = CANVAS_ID;'), true, '唯一覆盖 canvas 的 id 必须保持 audit-ui-canvas 以被官方门豁免隐藏');
  assert.equal(RUNTIME_SRC.includes("canvas.id = 'audit-ui-box-canvas'"), false);
  assert.equal(RUNTIME_SRC.includes('lineBoxTop'), true, '单行文字基线须按 CSS line-height 还原 line-box 顶');
});

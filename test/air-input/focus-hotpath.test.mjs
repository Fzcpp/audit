import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { collectTabOrder, nextTabTarget } from '../../src/air-input/focus.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';

function fixture(html) {
  const doc = createVirtualDocument();
  doc.body.innerHTML = html;
  return doc;
}

function idsOf(list) {
  return list.map((n) => n.id);
}

test('HOT14 collectTabOrder: mixed tabindex deterministic across repeated calls', () => {
  const doc = fixture([
    '<div id="p2" tabindex="2">p2</div>',
    '<button id="b0">b0</button>',
    '<div id="p1a" tabindex="1">p1a</div>',
    '<span id="plain">plain</span>',
    '<a id="link" href="#x">link</a>',
    '<button id="dis" disabled>dis</button>',
    '<div id="p1b" tabindex="1">p1b</div>',
    '<input id="tin">',
    '<div id="z0" tabindex="0">z0</div>',
    '<div id="neg" tabindex="-1">neg</div>',
  ].join(''));

  const expected = ['p1a', 'p1b', 'p2', 'b0', 'link', 'tin', 'z0'];
  const first = collectTabOrder(doc.documentElement);
  assert.deepEqual(idsOf(first), expected);
  for (let i = 0; i < 5; i += 1) {
    assert.deepEqual(idsOf(collectTabOrder(doc.documentElement)), expected, `call ${i + 2} must match`);
  }

  // 变异返回值不得影响后续调用的结果与顺序。
  first.reverse();
  first.push({ node: 'poison' });
  first.length = 0;
  assert.deepEqual(idsOf(collectTabOrder(doc.documentElement)), expected);

  // zeros 段按 domIndex 天然递增，重复调用排序不变。
  const el = doc.getElementById('p1a');
  assert.equal(nextTabTarget(doc, el, 1).id, 'p1b');
  assert.equal(nextTabTarget(doc, el, -1).id, 'z0');
});

function fakeEl(tag, id, attrs = {}, style = {}) {
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    nodeName: tag.toUpperCase(),
    id,
    style,
    childNodes: [],
    parentNode: null,
    _attrs: { ...attrs },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this._attrs, name) ? this._attrs[name] : null;
    },
  };
  return el;
}

function appendChild(parent, child) {
  child.parentNode = parent;
  parent.childNodes.push(child);
  return child;
}

test('HOT14 collectTabOrder: isHidden/isExcluded callbacks and subtree pruning semantics', () => {
  const root = fakeEl('div', 'root');
  const hide = appendChild(root, fakeEl('div', 'hide', {}, { display: 'none' }));
  appendChild(hide, fakeEl('button', 'hidekid'));
  const vis = appendChild(root, fakeEl('div', 'vis', {}, { visibility: 'hidden' }));
  appendChild(vis, fakeEl('button', 'visk', {}, { visibility: 'visible' }));
  appendChild(vis, fakeEl('button', 'inv'));
  appendChild(root, fakeEl('button', 'after'));

  const isHidden = (n) => (n.style && n.style.display) === 'none';
  const isExcluded = (n) => {
    let c = n;
    while (c && c.nodeType === 1) {
      const s = c.style || {};
      if (s.visibility === 'visible') return false;
      if (s.visibility === 'hidden') return true;
      c = c.parentNode;
    }
    return false;
  };
  assert.deepEqual(idsOf(collectTabOrder(root, { isHidden, isExcluded })), ['visk', 'after']);
  // 重复调用结果稳定。
  assert.deepEqual(idsOf(collectTabOrder(root, { isHidden, isExcluded })), ['visk', 'after']);

  // isHidden 抛错按 false 处理，不影响其它节点收集。
  const throwing = collectTabOrder(root, {
    isHidden: () => { throw new Error('boom'); },
  });
  assert.deepEqual(idsOf(throwing), ['hidekid', 'visk', 'inv', 'after']);

  // 缺省 childNodes（非数组）安全跳过。
  assert.deepEqual(collectTabOrder({ nodeType: 9 }), []);
});

test('HOT14 collectTabOrder: radio group keeps one tab stop (checked wins, else first), repeats are stable', () => {
  const doc = fixture([
    '<input id="r1" type="radio" name="g" value="a" checked>',
    '<input id="r2" type="radio" name="g" value="b">',
    '<input id="r3" type="radio" name="g" value="c" checked>',
    '<input id="r4" type="radio" name="h" value="d">',
    '<button id="btn">btn</button>',
    '<form id="f1"><input id="fr1" type="radio" name="shared" value="x"></form>',
    '<form id="f2"><input id="fr2" type="radio" name="shared" value="y" checked></form>',
    '<form id="f3"><input id="g1" type="radio" name="shared" value="z"><input id="g2" type="radio" name="shared" value="w" checked></form>',
  ].join(''));

  // g 组：r1 为首个 checked，r2/r3 移除；h 组仅 r4；跨表单同 name 分属各自表单组，各保留一个停靠点；
  // f3 组内 g2 checked 胜出、g1 移除。
  const expected = ['r1', 'r4', 'btn', 'fr1', 'fr2', 'g2'];
  const first = collectTabOrder(doc.documentElement);
  assert.deepEqual(idsOf(first), expected);
  for (let i = 0; i < 4; i += 1) {
    assert.deepEqual(idsOf(collectTabOrder(doc.documentElement)), expected, `radio call ${i + 2} must match`);
  }

  // 正值 tabindex 的 radio 与零值段合并后同组仅保留一个停靠点。
  const docPos = fixture([
    '<input id="q1" type="radio" name="k" tabindex="1">',
    '<button id="mid">mid</button>',
    '<input id="q2" type="radio" name="k" checked>',
  ].join(''));
  const posExpected = ['mid', 'q2'];
  assert.deepEqual(idsOf(collectTabOrder(docPos.documentElement)), posExpected);
  assert.deepEqual(idsOf(collectTabOrder(docPos.documentElement)), posExpected);
});

test('HOT14 focus.mjs stays browser-safe (no node: imports, no TextEncoder/TextDecoder, LF only)', () => {
  const src = readFileSync(new URL('../../src/air-input/focus.mjs', import.meta.url));
  assert.equal(src.includes(13), false, 'must not contain CR bytes (LF only)');
  const text = new TextDecoder().decode(src);
  assert.equal(/from\s+['"]node:/.test(text), false, 'no node: imports in src');
  assert.equal(/\bTextEncoder\b|\bTextDecoder\b/.test(text), false, 'no TextEncoder/TextDecoder');
});

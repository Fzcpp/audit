import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildEventPath,
  hitTest,
  intersectRects,
  normalizeRect,
  rectContainsPoint,
} from '../../src/air-platform/hit-test.mjs';

function node(tag, children = [], extra = {}) {
  return { tagName: tag, childNodes: children, ...extra };
}

function styleMap(entries = new Map()) {
  return (n) => entries.get(n) || null;
}

/** 抛错 getter 对象：任一属性读取都会抛。 */
function hostile() {
  return new Proxy({}, {
    get() { throw new Error('boom'); },
  });
}

/** 字段每次读取都返回不同值的对象（TOCTOU 探针）。 */
function flipping(fields) {
  const counts = {};
  const out = {};
  for (const key of Object.keys(fields)) {
    Object.defineProperty(out, key, {
      enumerable: true,
      get() {
        counts[key] = (counts[key] || 0) + 1;
        const seq = fields[key];
        return seq[Math.min(counts[key] - 1, seq.length - 1)];
      },
    });
  }
  return out;
}

// ---- normalizeRect ----

test('normalizeRect rejects hostile inputs without throwing', () => {
  assert.equal(normalizeRect(hostile()), null);
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  assert.equal(normalizeRect(proxy), null);
  const revokedArr = Proxy.revocable([], {});
  revokedArr.revoke();
  assert.equal(normalizeRect(revokedArr.proxy), null);
  const throwingArray = new Proxy([], {
    get(t, p) {
      if (p === 'length') throw new Error('boom');
      return Reflect.get(t, p);
    },
  });
  assert.equal(normalizeRect(throwingArray), null);
  // 单字段抛错 getter：其余字段合法也不能穿透
  const badW = { x: 0, y: 0, height: 5 };
  Object.defineProperty(badW, 'width', { get() { throw new Error('boom'); } });
  assert.equal(normalizeRect(badW), null);
  const badElem = [0, 0, 10, 10];
  Object.defineProperty(badElem, '2', { get() { throw new Error('boom'); } });
  assert.equal(normalizeRect(badElem), null);
});

test('normalizeRect rejects negative size, non-finite edges and non-number coercions', () => {
  assert.equal(normalizeRect({ x: 0, y: 0, width: -1, height: 5 }), null);
  assert.equal(normalizeRect({ x: 0, y: 0, width: 5, height: -0.5 }), null);
  // -1e308 + MAX_VALUE = 7.97e307 仍有限，应被接受（边缘溢出拒绝只针对非有限边缘）
  assert.deepEqual(normalizeRect([-1e308, 0, Number.MAX_VALUE, 10]), { x: -1e308, y: 0, width: Number.MAX_VALUE, height: 10 });
  assert.equal(normalizeRect({ x: 1e308, y: 0, width: 1e308, height: 5 }), null);
  assert.equal(normalizeRect({ x: '1', y: 0, width: 5, height: 5 }), null);
  assert.equal(normalizeRect({ x: 1n, y: 0, width: 5, height: 5 }), null);
  assert.equal(normalizeRect({ x: Symbol('x'), y: 0, width: 5, height: 5 }), null);
  assert.equal(normalizeRect({ x: Infinity, y: 0, width: 5, height: 5 }), null);
  assert.equal(normalizeRect({ x: 0, y: 0, width: NaN, height: 5 }), null);
  assert.equal(normalizeRect(['1', 0, 5, 5]), null);
  assert.equal(normalizeRect([1, 0, 10n, 5]), null);
  // -Infinity 宽高：原实现把 -Inf 宽高当普通负数漏入交集路径，这里必须拒绝
  assert.equal(normalizeRect({ x: 0, y: 0, width: -Infinity, height: 5 }), null);
});

test('normalizeRect canonicalizes -0 and snapshot-reads fields exactly once', () => {
  const out = normalizeRect({ x: -0, y: -0, width: -0, height: 5 });
  assert.deepEqual(out, { x: 0, y: 0, width: 0, height: 5 });
  assert.equal(Object.is(out.x, -0), false);
  // 读取缺失的 width 字段：getter 计数证明只读一次（多读会拿到序列第二值）
  const r = flipping({ x: [3], y: [4], width: [null, 50], height: [5] });
  assert.equal(normalizeRect(r), null);
});

// ---- rectContainsPoint ----

test('rectContainsPoint validates rect components and never coerces', () => {
  const rect = { x: 0, y: 0, width: 10, height: 10 };
  assert.equal(rectContainsPoint(rect, '5', 5), false);
  assert.equal(rectContainsPoint(rect, 5n, 5), false);
  assert.equal(rectContainsPoint(rect, Symbol('p'), 5), false);
  assert.equal(rectContainsPoint({ x: 0, y: 0, width: -10, height: 10 }, -5, 5), false);
  // -1e308 + MAX_VALUE 仍有限（约 8e307）：0 在范围内，几何上如实为 true
  assert.equal(rectContainsPoint({ x: -1e308, y: 0, width: Number.MAX_VALUE, height: 10 }, 0, 5), true);
  assert.equal(rectContainsPoint({ x: 1e308, y: 0, width: 1e308, height: 10 }, 1.5e308, 5), false);
  assert.equal(rectContainsPoint({ x: '0', y: 0, width: 10, height: 10 }, 5, 5), false);
  assert.equal(rectContainsPoint(hostile(), 5, 5), false);
  assert.equal(rectContainsPoint(null, 5, 5), false);
  assert.equal(rectContainsPoint(undefined, 5, 5), false);
  assert.equal(rectContainsPoint('rect', 5, 5), false);
  assert.equal(rectContainsPoint(42, 5, 5), false);
});

test('rectContainsPoint reads each rect field once (TOCTOU-safe)', () => {
  // width 序列 [10, 999]：多读一次会让点 15 落入 999 宽矩形
  const rect = flipping({ x: [0], y: [0], width: [10, 999], height: [10] });
  assert.equal(rectContainsPoint(rect, 15, 5), false);
  assert.equal(rectContainsPoint(rect, 5, 5), true);
});

// ---- intersectRects ----

test('intersectRects validates shapes and rejects hostile / non-finite rects', () => {
  const a = { x: 0, y: 0, width: 100, height: 100 };
  assert.equal(intersectRects(a, { x: '50', y: 0, width: 100, height: 100 }), null);
  assert.equal(intersectRects(a, { x: 0, y: 0, width: -5, height: 10 }), null);
  assert.equal(intersectRects({ x: 1e308, y: 0, width: 1e308, height: 5 }, a), null);
  assert.equal(intersectRects(hostile(), a), null);
  assert.equal(intersectRects(a, hostile()), null);
  assert.equal(intersectRects(null, { x: 'bad', y: 0, width: 5, height: 5 }), null);
  assert.equal(intersectRects(null, hostile()), null);
  assert.equal(intersectRects(undefined, null), null);
  assert.equal(intersectRects(NaN, a), null);
});

test('intersectRects null identity preserved for valid rects; touching edges are empty', () => {
  const a = { x: 0, y: 0, width: 100, height: 100 };
  assert.equal(intersectRects(a, null), a);
  assert.equal(intersectRects(null, a), a);
  assert.equal(intersectRects(a, { x: 100, y: 0, width: 10, height: 10 }), null);
  assert.deepEqual(intersectRects(a, [50, 50, 100, 100]), { x: 50, y: 50, width: 50, height: 50 });
});

// ---- hitTest 入口与回调隔离 ----

test('hitTest rejects hostile input objects and never throws', () => {
  assert.equal(hitTest(hostile()), null);
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  assert.equal(hitTest(proxy), null);
  const root = node('#DOCUMENT', []);
  assert.equal(hitTest({ root, layout: new Map(), x: '5', y: 5 }), null);
  assert.equal(hitTest({ root, layout: new Map(), x: 5n, y: 5 }), null);
  assert.equal(hitTest({ root, layout: new Map(), x: Symbol('x'), y: 5 }), null);
  assert.equal(hitTest({ root: 'not-an-object', layout: new Map(), x: 5, y: 5 }), null);
  assert.equal(hitTest({ root, layout: new Map(), x: Infinity, y: 5 }), null);
  assert.equal(hitTest({ root, layout: new Map(), x: 5, y: -Infinity }), null);
  // 根节点字段是抛错 getter：整棵树当作不存在
  const badRoot = {};
  Object.defineProperty(badRoot, 'root', { get() { throw new Error('boom'); } });
  assert.equal(hitTest({ ...badRoot, layout: new Map(), x: 1, y: 1 }), null);
});

test('hitTest isolates throwing styleOf and layout.get; defaults still hit', () => {
  const leaf = node('DIV');
  const root = node('#DOCUMENT', [leaf]);
  const layout = new Map([[leaf, { x: 0, y: 0, width: 10, height: 10 }]]);
  const throwingStyle = () => { throw new Error('boom'); };
  assert.equal(hitTest({ root, layout, styleOf: throwingStyle, x: 5, y: 5 }).target, leaf);

  const throwingLayout = new Map();
  throwingLayout.get = () => { throw new Error('boom'); };
  assert.equal(hitTest({ root, layout: throwingLayout, x: 5, y: 5 }), null);
  // layout 不是 Map（无 get）：按无布局处理，不抛错
  assert.equal(hitTest({ root, layout: {}, x: 5, y: 5 }), null);
  assert.equal(hitTest({ root, layout: 'map?', x: 5, y: 5 }), null);
});

test('hitTest treats throwing style getters as absent style (no display:none leak)', () => {
  const leaf = node('DIV');
  const root = node('#DOCUMENT', [leaf]);
  const layout = new Map([[leaf, { x: 0, y: 0, width: 10, height: 10 }]]);
  const styleOf = () => hostile();
  assert.equal(hitTest({ root, layout, styleOf, x: 5, y: 5 }).target, leaf);
});

// ---- hitTest 结构病态：环、快照、深度/步数上限 ----

test('hitTest prunes childNodes cycles along the ancestor chain', () => {
  const a = node('DIV');
  const b = node('DIV', [a]);
  a.childNodes = [b]; // a -> b -> a 环
  const root = node('#DOCUMENT', [a]);
  const layout = new Map([
    [a, { x: 0, y: 0, width: 100, height: 100 }],
    [b, { x: 0, y: 0, width: 100, height: 100 }],
  ]);
  const hit = hitTest({ root, layout, x: 50, y: 50 });
  assert.equal(hit.target, b);
  assert.deepEqual(hit.path, [root, a, b]);
});

test('hitTest terminates on self-referential nodes and rootless cycles', () => {
  const self = node('DIV');
  self.childNodes = [self];
  const layout = new Map([[self, { x: 0, y: 0, width: 100, height: 100 }]]);
  const hit = hitTest({ root: self, layout, x: 50, y: 50 });
  assert.equal(hit.target, self);
  assert.deepEqual(hit.path, [self]);
  // 无布局盒的纯环：搜索必须终止并返回 null
  const c1 = node('DIV');
  const c2 = node('DIV', [c1]);
  c1.childNodes = [c2];
  assert.equal(hitTest({ root: c1, layout: new Map(), x: 50, y: 50 }), null);
});

test('hitTest snapshots childNodes: callback mutation does not change this search', () => {
  const under = node('DIV');
  const mid = node('DIV');
  const front = node('DIV');
  const root = node('#DOCUMENT', [under, mid, front]);
  const layout = new Map([
    [under, { x: 0, y: 0, width: 100, height: 100 }],
    [mid, { x: 0, y: 0, width: 100, height: 100 }],
    [front, { x: 0, y: 0, width: 100, height: 100 }],
  ]);
  // styleOf 在访问 front 时把 live childNodes 清空——快照语义要求 mid/under 仍被遍历到
  const styleOf = (n) => {
    if (n === front) root.childNodes.length = 0;
    return null;
  };
  const hit = hitTest({ root, layout, styleOf, x: 50, y: 50 });
  assert.equal(hit.target, front);
  // 再来一个用例：新节点在 styleOf(front) 时挂到 root.childNodes 末尾（更上层）——
  // root 快照已在访问 root 时取妥，新节点不应出现在本次搜索（live 遍历则会被当作最上层子节点）
  const injected = node('SPAN');
  layout.set(injected, { x: 0, y: 0, width: 100, height: 100 });
  const styleOf2 = (n) => {
    if (n === front) root.childNodes.push(injected);
    return null;
  };
  root.childNodes = [under, mid, front];
  front.childNodes = [];
  const hit2 = hitTest({ root, layout, styleOf: styleOf2, x: 50, y: 50 });
  assert.equal(hit2.target, front);
  assert.equal(hit2.path.includes(injected), false);
});

test('hitTest depth cap: very deep chain terminates; shallow in-limit boxes still hit', () => {
  // 深度 5000 链：无上限时栈溢出/无限下潜；有上限则在上限处剪枝后逐层回退判定
  let cur = node('SPAN');
  const leaf = cur;
  for (let i = 0; i < 5000; i += 1) {
    const parent = node('DIV', [cur]);
    cur.parentNode = parent;
    cur = parent;
  }
  const root = cur;
  const layout = new Map([[leaf, { x: 0, y: 0, width: 100, height: 100 }]]);
  const deep = hitTest({ root, layout, x: 50, y: 50 });
  assert.equal(deep, null);
  // 深度 500 以内的正常链不受影响
  let shallow = node('SPAN');
  const shallowLeaf = shallow;
  for (let i = 0; i < 500; i += 1) {
    shallow = node('DIV', [shallow]);
  }
  const shallowLayout = new Map([[shallowLeaf, { x: 0, y: 0, width: 100, height: 100 }]]);
  const hit = hitTest({ root: shallow, layout: shallowLayout, x: 50, y: 50 });
  assert.equal(hit.target, shallowLeaf);
  assert.equal(hit.path.length, 501);
});

test('hitTest step budget: huge sibling fan-out terminates with a bounded result', () => {
  const children = [];
  const layout = new Map();
  for (let i = 0; i < 300000; i += 1) {
    const child = node('DIV');
    children.push(child);
    layout.set(child, { x: 0, y: 0, width: 10, height: 10 });
  }
  const root = node('#DOCUMENT', children);
  // 逆序快照只保留最上层一段：最末子节点应在预算内命中
  const hit = hitTest({ root, layout, x: 5, y: 5 });
  assert.equal(hit.target, children[children.length - 1]);
  assert.deepEqual(hit.path, [root, children[children.length - 1]]);
  // 点在所有盒之外：步数耗尽时整次按未命中收尾，不抛错不挂死
  assert.equal(hitTest({ root, layout, x: 500, y: 500 }), null);
});

test('hitTest tolerates hostile childNodes shapes (proxy array, throwing length, revoked)', () => {
  const leaf = node('DIV');
  const weird = node('DIV');
  Object.defineProperty(weird, 'childNodes', {
    get() {
      return new Proxy([leaf], {
        get(t, p) {
          if (p === 'length') throw new Error('boom');
          return t[p];
        },
      });
    },
  });
  const root = node('#DOCUMENT', [weird]);
  const layout = new Map([[leaf, { x: 0, y: 0, width: 100, height: 100 }]]);
  assert.equal(hitTest({ root, layout, x: 50, y: 50 }), null);
  // revoked 数组型 childNodes
  const revoked = Proxy.revocable([], {});
  revoked.revoke();
  const weird2 = node('DIV');
  weird2.childNodes = revoked.proxy;
  assert.equal(hitTest({ root: node('#DOCUMENT', [weird2]), layout, x: 50, y: 50 }), null);
});

// ---- hitTest 矩形/裁剪病态 ----

test('hitTest never hits boxes with negative size or overflowing edges', () => {
  const neg = node('DIV');
  const overflow = node('DIV');
  const root = node('#DOCUMENT', [neg, overflow]);
  const layout = new Map([
    [neg, { x: -100, y: 0, width: -200, height: 100 }],
    [overflow, { x: 1e308, y: 0, width: 1e308, height: 100 }],
  ]);
  assert.equal(hitTest({ root, layout, x: -150, y: 50 }), null);
  assert.equal(hitTest({ root, layout, x: 1.5e308, y: 50 }), null);
});

test('hitTest invalid clipRect prunes the subtree instead of disabling clipping', () => {
  const leaf = node('SPAN');
  const parent = node('DIV', [leaf]);
  const root = node('#DOCUMENT', [parent]);
  const layout = new Map([
    [parent, { x: 0, y: 0, width: 200, height: 200, clipRect: { x: '0', y: 0, width: 10, height: 10 } }],
    [leaf, { x: 0, y: 0, width: 200, height: 200 }],
  ]);
  assert.equal(hitTest({ root, layout, x: 50, y: 50 }), null);
  const layout2 = new Map(layout);
  layout2.set(parent, { x: 0, y: 0, width: 200, height: 200, clipRect: hostile() });
  assert.equal(hitTest({ root, layout: layout2, x: 50, y: 50 }), null);
});

test('hitTest invalid descendant clipRect under valid ancestor clip leaks no hit (review repro)', () => {
  const leaf = node('SPAN');
  const inner = node('DIV', [leaf]);
  const outer = node('DIV', [inner]);
  const root = node('#DOCUMENT', [outer]);
  // 祖先已有合法裁剪 {0,0,100,100}，点 (50,50) 在祖先裁剪内；
  // outer 自身盒只有 0..10 不含该点，故合法的内层裁剪被剪后整棵子树无命中应为 null，
  // 内层非法裁剪携带字符串 x 时不得退化为「只剩祖先裁剪」放行叶子。
  const layout = new Map([
    [outer, { x: 0, y: 0, width: 10, height: 10, clipRect: { x: 0, y: 0, width: 100, height: 100 } }],
    [inner, { x: 0, y: 0, width: 200, height: 200, clipRect: { x: '0', y: 0, width: 10, height: 10 } }],
    [leaf, { x: 0, y: 0, width: 200, height: 200 }],
  ]);
  assert.equal(hitTest({ root, layout, x: 50, y: 50 }), null);
  // 配对的合法内层裁剪必须能命中叶子，证明结构本身可达（剪枝不误伤合法输入）
  const okLayout = new Map(layout);
  okLayout.set(inner, { x: 0, y: 0, width: 200, height: 200, clipRect: { x: 0, y: 0, width: 100, height: 100 } });
  assert.equal(hitTest({ root, layout: okLayout, x: 50, y: 50 }).target, leaf);
});

test('hitTest nested invalid clipRect variants prune under valid ancestor clip', () => {
  const throwingWidth = { x: 0, y: 0, height: 10 };
  Object.defineProperty(throwingWidth, 'width', { get() { throw new Error('boom'); } });
  const variants = [
    { x: '0', y: 0, width: 10, height: 10 },
    { x: NaN, y: 0, width: 10, height: 10 },
    { x: 0, y: 0, width: -5, height: 10 },
    { x: 0, y: 0, width: 10n, height: 10 },
    { x: 1e308, y: 0, width: 1e308, height: 10 },
    ['0', 0, 10, 10],
    '',
    hostile(),
    throwingWidth,
  ];
  for (const clipRect of variants) {
    const leaf = node('SPAN');
    const inner = node('DIV', [leaf]);
    const outer = node('DIV', [inner]);
    const root = node('#DOCUMENT', [outer]);
    const layout = new Map([
      [outer, { x: 0, y: 0, width: 200, height: 200, clipRect: { x: 0, y: 0, width: 100, height: 100 } }],
      [inner, { x: 0, y: 0, width: 200, height: 200, clipRect }],
      [leaf, { x: 0, y: 0, width: 200, height: 200 }],
    ]);
    const hit = hitTest({ root, layout, x: 50, y: 50 });
    // 子树被剪后回落祖先自身（与合法内层裁剪排除点时的既有语义一致），叶子/内层不得命中
    assert.equal(hit && hit.target, outer);
    assert.equal(hit.path.includes(leaf), false);
    assert.equal(hit.path.includes(inner), false);
  }
});

test('hitTest invalid clipRect on front subtree falls through to underlying sibling', () => {
  const under = node('DIV');
  const frontLeaf = node('SPAN');
  const front = node('DIV', [frontLeaf]);
  const outer = node('DIV', [under, front]);
  const root = node('#DOCUMENT', [outer]);
  const layout = new Map([
    [outer, { x: 0, y: 0, width: 200, height: 200, clipRect: { x: 0, y: 0, width: 100, height: 100 } }],
    [under, { x: 0, y: 0, width: 200, height: 200 }],
    [front, { x: 0, y: 0, width: 200, height: 200, clipRect: { x: '0', y: 0, width: 10, height: 10 } }],
    [frontLeaf, { x: 0, y: 0, width: 200, height: 200 }],
  ]);
  const hit = hitTest({ root, layout, x: 50, y: 50 });
  assert.equal(hit.target, under);
  assert.deepEqual(hit.path, [root, outer, under]);
});

test('hitTest valid nested clipRects still intersect and hit leaf', () => {
  const leaf = node('SPAN');
  const inner = node('DIV', [leaf]);
  const outer = node('DIV', [inner]);
  const root = node('#DOCUMENT', [outer]);
  const layout = new Map([
    [outer, { x: 0, y: 0, width: 200, height: 200, clipRect: { x: 0, y: 0, width: 100, height: 100 } }],
    [inner, { x: 0, y: 0, width: 200, height: 200, clipRect: { x: 0, y: 0, width: 10, height: 10 } }],
    [leaf, { x: 0, y: 0, width: 200, height: 200 }],
  ]);
  assert.equal(hitTest({ root, layout, x: 5, y: 5 }).target, leaf);
  // 点在祖先裁剪内、内层合法裁剪外：叶子被排除，回落祖先自身
  assert.equal(hitTest({ root, layout, x: 50, y: 50 }).target, outer);
  // 点在祖先裁剪外：整棵子树不命中
  assert.equal(hitTest({ root, layout, x: 150, y: 150 }), null);
});

// ---- buildEventPath ----

test('buildEventPath rejects primitive targets and parents', () => {
  assert.deepEqual(buildEventPath('text'), []);
  assert.deepEqual(buildEventPath(42), []);
  assert.deepEqual(buildEventPath(true), []);
  assert.deepEqual(buildEventPath(Symbol('t')), []);
  const child = node('SPAN', [], { parentNode: 'not-an-object' });
  assert.deepEqual(buildEventPath(child), [child]);
  const child2 = node('SPAN', [], { parentNode: 42 });
  assert.deepEqual(buildEventPath(child2), [child2]);
});

test('buildEventPath drops primitive rootDocument but keeps object one', () => {
  const leaf = node('SPAN');
  const doc = node('#DOCUMENT', []);
  assert.deepEqual(buildEventPath(leaf, 'doc'), [leaf]);
  assert.deepEqual(buildEventPath(leaf, 42), [leaf]);
  assert.deepEqual(buildEventPath(leaf, doc), [leaf, doc]);
});

test('buildEventPath stops at throwing parentNode getters and revoked proxies', () => {
  const parent = node('DIV');
  const child = node('SPAN');
  Object.defineProperty(child, 'parentNode', { get() { return parent; } });
  Object.defineProperty(parent, 'parentNode', { get() { throw new Error('boom'); } });
  assert.deepEqual(buildEventPath(child), [child, parent]);
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  // revoked proxy 本身无法被 typeof 判定为非对象：函数将其原样放入路径，
  // 但不对其读取 parentNode（读取即抛 TypeError）——这里只断言不抛错且长度为 1
  assert.doesNotThrow(() => buildEventPath(proxy));
  assert.equal(buildEventPath(proxy).length, 1);
  assert.equal(buildEventPath(proxy)[0], proxy);
  const mid = node('DIV', [], { parentNode: proxy });
  const midPath = buildEventPath(mid);
  assert.equal(midPath.length, 2);
  assert.equal(midPath[0], mid);
});

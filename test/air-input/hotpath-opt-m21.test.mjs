import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

import { hitTestDocument, readStyleInfo } from '../../src/air-input/hit-test.mjs';
import {
  collectTabOrder, documentToLocalPoint, intersectRects, inverseTransformPoint,
  isActivatableElement, isFocusableElement, localToDocumentPoint, localToScreenPoint,
  multiplyTransforms, normalizeRect, offsetPointOf, screenToLocalPoint,
} from '../../src/air-input/index.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import { DISPLAY } from '../../src/air-contracts/style-contract.mjs';

import { readFileSync } from 'node:fs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)))),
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

function makeScene() {
  const d = createVirtualDocument();
  const layout = new Map();
  return {
    d,
    layout,
    set(node, x, y, width, height, extra = {}) {
      layout.set(node, { x, y, width, height, ...extra });
      return node;
    },
    hit(x, y, extra = {}) {
      return hitTestDocument({
        doc: d,
        x,
        y,
        getLayoutOf: (n) => layout.get(n) || null,
        ...extra,
      });
    },
  };
}

function assertPointClose(actual, expected, eps = 1e-9) {
  assert.ok(actual, 'point must exist');
  assert.ok(Math.abs(actual.x - expected.x) <= eps, `x: ${actual.x} vs ${expected.x}`);
  assert.ok(Math.abs(actual.y - expected.y) <= eps, `y: ${actual.y} vs ${expected.y}`);
}

// --- readStyleInfo: overflow 双轴一次读取的取值矩阵与原口径一致 ---

test('M21 readStyleInfo overflow clips: shorthand/longhand/kebab/double-value matrix', () => {
  const clips = (style) => {
    const info = readStyleInfo(style);
    return [info.overflowClipX, info.overflowClipY];
  };
  assert.deepEqual(clips({}), [false, false]);
  assert.deepEqual(clips({ overflow: 'hidden' }), [true, true]);
  assert.deepEqual(clips({ overflow: 'visible' }), [false, false]);
  assert.deepEqual(clips({ overflow: 'hidden visible' }), [true, true], 'shorthand token scan (legacy per-axis fallback)');
  assert.deepEqual(clips({ overflowX: 'hidden' }), [true, false]);
  assert.deepEqual(clips({ overflowY: 'scroll' }), [false, true]);
  assert.deepEqual(clips({ overflowX: 'visible', overflow: 'hidden' }), [false, true], 'explicit longhand wins its axis');
  assert.deepEqual(clips({ overflowX: '', overflow: 'auto' }), [true, true], 'empty longhand falls back to shorthand');
  assert.deepEqual(clips({ 'overflow-x': 'clip' }), [true, false]);
  assert.deepEqual(clips({ overflowX: 'HIDDEN ' }), [true, false]);
  assert.deepEqual(clips({ overflowX: 'bogus' }), [false, false]);
  assert.deepEqual(clips({ overflow: 1 }), [true, true], 'numeric enum overflow slot');
});

test('M21 readStyleInfo overflow reads shorthand once when both axes undeclared', () => {
  let overflowReads = 0;
  const style = {
    overflowX: '',
    overflowY: '',
    get overflow() { overflowReads += 1; return 'hidden'; },
  };
  const info = readStyleInfo(style);
  assert.equal(info.overflowClipX, true);
  assert.equal(info.overflowClipY, true);
  assert.equal(overflowReads, 1, 'shorthand getter read once for both axes');
});

test('M21 readStyleInfo display/zIndex fast paths keep legacy semantics', () => {
  assert.equal(readStyleInfo({ display: ' NONE ' }).displayNone, true);
  assert.equal(readStyleInfo({ display: 'nonex' }).displayNone, false);
  assert.equal(readStyleInfo({ display: 'non' }).displayNone, false);
  // flex keyword display still applies zIndex on statically positioned items.
  assert.equal(readStyleInfo({ display: 'flex', position: 'static', zIndex: 5 }).effectiveZ, 5);
  assert.equal(readStyleInfo({ display: 'block', position: 'static', zIndex: 5 }).effectiveZ, 0);
  assert.equal(readStyleInfo({ position: 'static', zIndex: 5 }).effectiveZ, 0);
  assert.equal(readStyleInfo({ zIndex: 5 }).effectiveZ, 5, 'missing position field keeps legacy behaviour');
  // transform 恒等不形成层叠上下文，非恒等形成（字符串与数组两路）。
  assert.equal(readStyleInfo({ transform: 'matrix(1, 0, 0, 1, 0, 0)' }).stackingContext, false);
  assert.equal(readStyleInfo({ transform: 'scale(2)' }).stackingContext, true);
  assert.equal(readStyleInfo({ transform: [1, 0, 0, 1, 0, 0] }).stackingContext, false);
  assert.equal(readStyleInfo({ transform: [2, 0, 0, 2, 0, 0] }).stackingContext, true);
  assert.equal(readStyleInfo({ transform: 'none' }).stackingContext, false);
  assert.equal(readStyleInfo({ transform: ' NONE ' }).stackingContext, false);
});

// P2-1 回归（review-m21-input r1）：plain-object 样式携带数值 DISPLAY 枚举时，
// 基线口径从不把数值枚举算作 flex/grid 项（`lowerString(数值)===null`），故
// static+zIndex 的 effectiveZ 必须为 0；仅字符串关键字与 isFlexItem/isGridItem
// 标志才豁免。数值 DISPLAY.NONE 仍按旧口径判 displayNone（对照，勿误伤）。
test('M21 readStyleInfo numeric DISPLAY enum does not count as flex/grid item (base parity)', () => {
  for (const display of [DISPLAY.FLEX, DISPLAY.INLINE_FLEX, DISPLAY.GRID, DISPLAY.INLINE_GRID]) {
    const info = readStyleInfo({ display, position: 'static', zIndex: 5 });
    assert.equal(info.effectiveZ, 0, `numeric display ${display} with static must ignore zIndex`);
    assert.equal(info.stackingContext, false, `numeric display ${display} must not form stacking context via zIndex`);
  }
  // String keyword keeps applying zIndex (fast path unchanged).
  assert.equal(readStyleInfo({ display: 'flex', position: 'static', zIndex: 5 }).effectiveZ, 5);
  assert.equal(readStyleInfo({ display: ' FLEX ', position: 'static', zIndex: 5 }).effectiveZ, 5);
  assert.equal(readStyleInfo({ isFlexItem: true, display: 'block', position: 'static', zIndex: 5 }).effectiveZ, 5);
  // Numeric enum neighbours keep legacy behaviour on this path.
  assert.equal(readStyleInfo({ display: DISPLAY.NONE }).displayNone, true, 'numeric DISPLAY.NONE still honoured');
  assert.equal(readStyleInfo({ display: DISPLAY.BLOCK, position: 'static', zIndex: 5 }).effectiveZ, 0);
  assert.equal(readStyleInfo({ display: DISPLAY.FLEX, zIndex: 5 }).effectiveZ, 5, 'missing position field keeps legacy behaviour');
});

// --- hit-test: overflow 裁剪 + 定位祖先矩形只变换一次的等价场景 ---

test('M21 positioned overflow clipper with localMatrix still clips descendants', () => {
  const s = makeScene();
  s.d.body.innerHTML = '<div id="clipper"></div><div id="kid"></div>';
  const clipper = s.d.getElementById('clipper');
  const kid = s.d.getElementById('kid');
  clipper.style.position = 'relative';
  clipper.style.overflow = 'hidden';
  // clipper 局部矩阵平移 +100x：视觉盒 [100,0,100,100]；kid 布局盒在视觉区外但
  // 文档坐标部分重叠，验证 ancRect 变换后裁剪仍生效（定位 + overflow 双路共用）。
  s.set(clipper, 0, 0, 100, 100, { localMatrix: [1, 0, 0, 1, 100, 0] });
  s.set(kid, 150, 50, 100, 100);
  assert.equal(s.hit(160, 60)?.target, kid, 'inside transformed clip region hits kid');
  assert.equal(s.hit(60, 60), null, 'outside transformed clip region misses (kid box starts at 150)');
});

// --- transform 助手: 内联矩阵路径与原口径逐值一致 ---

test('M21 multiplyTransforms fast path matches direct composition incl. -0 cleaning', () => {
  const cases = [
    [[1, 0, 0, 1, 0, 0], [1, 0, 0, 1, 5, 7]],
    [[0, 1, -1, 0, 3, 4], [2, 0, 0, 2, -1, 2]],
    [[-0, 0, 0, -0, 0, 0], [1, 0, 0, 1, 0, 0]],
    [[1.5, 0.25, -0.5, 2, 10, -3], [0.5, -1, 1, 0.25, 2, 8]],
  ];
  for (const [a, b] of cases) {
    const got = multiplyTransforms(a, b);
    assert.ok(got, 'product exists');
    const manual = [
      a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
      a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
      a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5],
    ].map((v) => (v === 0 ? 0 : v));
    assert.deepEqual(got, manual);
    for (const v of got) assert.ok(!Object.is(v, -0), 'no -0 in product');
  }
  assert.equal(multiplyTransforms([1, 0, 0, 1, 0, 0], 'bogus('), null);
  assert.equal(multiplyTransforms(null, [1, 0, 0, 1, 0, 0]), null);
});

test('M21 point conversions inline inverse match round-trips and singular handling', () => {
  const box = { x: 10, y: 20, width: 100, height: 50 };
  const m = [2, 0, 0, 2, 5, 5];
  // documentToLocalPoint ∘ localToDocumentPoint = identity on sample points.
  for (const p of [{ x: 0, y: 0 }, { x: 25, y: 10 }, { x: 99, y: 49 }]) {
    const doc = localToDocumentPoint(box, m, p.x, p.y);
    assert.ok(doc);
    assertPointClose(documentToLocalPoint(box, m, doc.x, doc.y), p);
  }
  // inverseTransformPoint inverts transformPoint.
  const inv = inverseTransformPoint(m, 45, 65);
  assertPointClose(inv, { x: 20, y: 30 });
  assert.equal(inverseTransformPoint([0, 0, 0, 0, 0, 0], 1, 2), null, 'singular returns null');
  assert.equal(inverseTransformPoint('scale(0)', 1, 2), null);
  assert.equal(localToDocumentPoint(box, [0, 0, 0, 0, 3, 3], 1, 1)?.x !== undefined, true);
  // screen/local round trip with scroll.
  const local = { x: 10, y: 10 };
  const screen = localToScreenPoint(box, m, local.x, local.y, { scroll: { scrollX: 4, scrollY: 6 } });
  assert.ok(screen);
  assertPointClose(screenToLocalPoint(box, m, screen, { scroll: { scrollX: 4, scrollY: 6 } }), local);
  assertPointClose(offsetPointOf(box, m, { clientX: screen.x, clientY: screen.y }, { scroll: { scrollX: 4, scrollY: 6 } }), local);
  // identity / none transforms reduce to box-origin translation.
  assertPointClose(localToDocumentPoint(box, null, 1, 2), { x: 11, y: 22 });
  assertPointClose(documentToLocalPoint(box, 'none', 11, 22), { x: 1, y: 2 });
});

// --- geometry: normalizeRect 快路径与 intersectRects 快路径等价 ---

test('M21 normalizeRect common shapes and edge-only shapes agree', () => {
  assert.deepEqual(normalizeRect({ x: 1, y: 2, width: 3, height: 4 }), { x: 1, y: 2, width: 3, height: 4 });
  assert.deepEqual(normalizeRect({ x: 1, y: 2, w: 3, h: 4 }), { x: 1, y: 2, width: 3, height: 4 });
  assert.deepEqual(normalizeRect({ left: 1, top: 2, right: 11, bottom: 12 }), { x: 1, y: 2, width: 10, height: 10 });
  assert.deepEqual(normalizeRect({ x: 5, y: 6, width: 3, height: 4, left: 1, top: 2 }), { x: 1, y: 2, width: 3, height: 4 }, 'left/top win over x/y');
  assert.equal(normalizeRect({ x: 1, y: 2, width: -3, height: 4 }), null);
  assert.equal(normalizeRect({ x: 1, y: 2 }), null);
  assert.equal(normalizeRect({ x: Number.MAX_VALUE, y: 0, width: Number.MAX_VALUE, height: 1 }), null, 'edge overflow rejected');
  const negZero = normalizeRect({ x: -0, y: -0, width: -0, height: 4 });
  assert.ok(Object.is(negZero.x, 0) && !Object.is(negZero.x, -0), '-0 canonicalised');
});

test('M21 intersectRects fast path agrees on overlapping/disjoint/array inputs', () => {
  assert.deepEqual(
    intersectRects({ x: 0, y: 0, width: 100, height: 100 }, { x: 50, y: 50, width: 100, height: 100 }),
    { x: 50, y: 50, width: 50, height: 50 },
  );
  assert.equal(intersectRects({ x: 0, y: 0, width: 10, height: 10 }, { x: 20, y: 20, width: 5, height: 5 }), null);
  assert.deepEqual(
    intersectRects([0, 0, 100, 100], { x: 50, y: 0, width: 100, height: 100 }),
    { x: 50, y: 0, width: 50, height: 100 },
    'array form falls back to generic path',
  );
  const single = { x: 1, y: 2, width: 3, height: 4 };
  assert.equal(intersectRects(null, single), single, 'single-sided passthrough keeps identity');
  assert.equal(intersectRects({ x: 0, y: 0, width: -1, height: 5 }, single), null);
});

// --- focus: 合并祖先上溯与 collectTabOrder 候选判定等价 ---

test('M21 focus ancestor bars: inert/hidden/disabled-fieldset merged walk agrees', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = [
    '<div inert><button id="inertBtn">x</button></div>',
    '<div hidden><button id="hiddenBtn">x</button></div>',
    '<fieldset disabled><button id="fsBtn">x</button></fieldset>',
    '<fieldset disabled><legend><button id="legendBtn">x</button></legend></fieldset>',
    '<div><button id="plainBtn">x</button></div>',
    '<div disabled tabindex="0" id="divDis">x</div>',
  ].join('');
  assert.equal(isFocusableElement(d.getElementById('inertBtn')), false, 'inert ancestor blocks');
  assert.equal(isFocusableElement(d.getElementById('hiddenBtn')), false, 'hidden ancestor blocks');
  assert.equal(isFocusableElement(d.getElementById('fsBtn')), false, 'disabled fieldset blocks');
  assert.equal(isFocusableElement(d.getElementById('legendBtn')), true, 'first-legend exception');
  assert.equal(isFocusableElement(d.getElementById('plainBtn')), true);
  assert.equal(isFocusableElement(d.getElementById('divDis')), true, 'disabled attr on non-disableable div is inert');
  assert.equal(isActivatableElement(d.getElementById('inertBtn')), false);
  assert.equal(isActivatableElement(d.getElementById('legendBtn')), true);
  assert.equal(isActivatableElement(d.getElementById('plainBtn')), true);
  const order = collectTabOrder(d.documentElement).map((n) => n.id);
  assert.deepEqual(order, ['legendBtn', 'plainBtn', 'divDis']);
});

test('M21 collectTabOrder natural candidates with and without tabindex agree', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = [
    '<button id="b1">b</button>',
    '<button id="b2" tabindex="2">b</button>',
    '<input id="i1" type="text">',
    '<input id="i2" type="hidden" tabindex="0">',
    '<a id="a1" href="#x">a</a>',
    '<a id="a2">a</a>',
    '<div id="e1" contenteditable="true">e</div>',
    '<div id="e2" contenteditable="false">e</div>',
    '<div id="t0" tabindex="0">t</div>',
    '<div id="tn" tabindex="-1">t</div>',
    '<select id="s1"></select>',
    '<textarea id="ta1"></textarea>',
  ].join('');
  const order = collectTabOrder(d.documentElement).map((n) => n.id);
  assert.deepEqual(order, ['b2', 'b1', 'i1', 'a1', 'e1', 't0', 's1', 'ta1']);
});

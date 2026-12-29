import test from 'node:test';
import assert from 'node:assert/strict';

import { hitTestDocument, readStyleInfo } from '../../src/air-input/hit-test.mjs';
import {
  collectTabOrder, createAirInputBridge, isActivatableElement, isFocusableElement,
} from '../../src/air-input/index.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';

// M56 round2: parity tests for the VStyleDeclaration entries fast path,
// the settled style-info cache, settled transform/radius skips, bridge
// memoization (pointerTypes / hover-chain / active-chain no-ops / wheel
// target reuse), and focus tag reuse. Expectations below were pinned
// against the pre-change legacy property-read path (recorded values).

function infoTuple(info) {
  return [
    info.displayNone, info.visibilityHidden, info.pointerEventsNone,
    info.visibilityState, info.pointerState,
    info.overflowClipX, info.overflowClipY,
    info.positionStr, info.zIndex, info.effectiveZ, info.stackingContext,
  ];
}

function vnodeStyle(props) {
  const d = createVirtualDocument();
  const e = d.createElement('div');
  d.body.appendChild(e);
  for (const k in props) e.style[k] = props[k];
  return e.style;
}

// --- settled entries: genuine VStyleDeclaration values match legacy ---

test('M56 entries fast path: vnode style matrix matches legacy reads', () => {
  const cases = [
    ['empty', {}, [false, false, false, null, null, false, false, null, 0, 0, false]],
    ['overflow hidden', { overflow: 'hidden' }, [false, false, false, null, null, true, true, null, 0, 0, false]],
    ['overflowX only', { overflowX: 'hidden' }, [false, false, false, null, null, true, false, null, 0, 0, false]],
    ['overflowY scroll only', { overflowY: 'scroll' }, [false, false, false, null, null, false, true, null, 0, 0, false]],
    ['overflow 2-value', { overflow: 'hidden visible' }, [false, false, false, null, null, true, false, null, 0, 0, false]],
    ['flex static z5', { display: 'flex', position: 'static', zIndex: '5' }, [false, false, false, null, null, false, false, 'static', 5, 5, true]],
    ['block static z5', { display: 'block', position: 'static', zIndex: '5' }, [false, false, false, null, null, false, false, 'static', 5, 0, false]],
    ['transform scale2', { transform: 'scale(2)' }, [false, false, false, null, null, false, false, null, 0, 0, true]],
    ['transform none', { transform: 'none' }, [false, false, false, null, null, false, false, null, 0, 0, false]],
    ['pointerEvents none', { pointerEvents: 'none' }, [false, false, true, null, 'none', false, false, null, 0, 0, false]],
    ['visibility hidden', { visibility: 'hidden' }, [false, true, false, 'hidden', null, false, false, null, 0, 0, false]],
    ['opacity 0.5', { opacity: '0.5' }, [false, false, false, null, null, false, false, null, 0, 0, true]],
    ['isolation isolate', { isolation: 'isolate' }, [false, false, false, null, null, false, false, null, 0, 0, true]],
    ['display none', { display: 'none' }, [true, false, false, null, null, false, false, null, 0, 0, false]],
  ];
  for (const [name, props, expected] of cases) {
    assert.deepEqual(infoTuple(readStyleInfo(vnodeStyle(props))), expected, name);
  }
});

test('M56 entries fast path: genuine !important entries keep legacy values', () => {
  const d = createVirtualDocument();
  const e = d.createElement('div');
  d.body.appendChild(e);
  e.style.setProperty('overflow', 'hidden', 'important');
  const info = readStyleInfo(e.style);
  assert.deepEqual([info.overflowClipX, info.overflowClipY], [true, true]);
  const e2 = d.createElement('div');
  d.body.appendChild(e2);
  e2.style.setProperty('pointer-events', 'none', 'important');
  assert.equal(readStyleInfo(e2.style).pointerEventsNone, true);
});

test('M56 settled cache: API mutations invalidate (setProperty/remove/cssText)', () => {
  const d = createVirtualDocument();
  const e = d.createElement('div');
  d.body.appendChild(e);
  const s = e.style;
  assert.deepEqual(infoTuple(readStyleInfo(s)), [false, false, false, null, null, false, false, null, 0, 0, false]);
  s.setProperty('overflow', 'hidden');
  assert.deepEqual([readStyleInfo(s).overflowClipX, readStyleInfo(s).overflowClipY], [true, true]);
  s.setProperty('display', 'none');
  assert.equal(readStyleInfo(s).displayNone, true);
  s.removeProperty('display');
  assert.equal(readStyleInfo(s).displayNone, false);
  s.cssText = 'visibility: hidden';
  const after = readStyleInfo(s);
  assert.deepEqual([after.visibilityState, after.visibilityHidden], ['hidden', true]);
  // Repeated reads stay consistent (settled hit path).
  assert.equal(readStyleInfo(s).visibilityHidden, true);
  assert.equal(readStyleInfo(s).visibilityHidden, true);
});

test('M56 entries admission: forged/plain _entries never take the fast path', () => {
  // Plain objects have no VStyleDeclaration prototype: legacy path only.
  assert.equal(readStyleInfo({ _entries: [['display', 'none', '']] }).displayNone, false);
  assert.equal(readStyleInfo({ _entries: [['overflowX', 'hidden', '']] }).overflowClipX, false);
  // Genuine declaration with a duplicated entry (direct array push):
  // legacy proxy get returns the FIRST match ('block'); the fast path
  // must reject duplicates and defer to the legacy read.
  const d = createVirtualDocument();
  const e = d.createElement('div');
  d.body.appendChild(e);
  e.style.setProperty('display', 'block');
  e.style._entries.push(['display', 'none', '']);
  assert.equal(e.style.display, 'block', 'proxy first-match baseline');
  assert.equal(readStyleInfo(e.style).displayNone, false, 'duplicate entries rejected to legacy');
});

test('M56 settled transform skip: declared transform still transforms; undeclared stays null', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="t"></div><div id="u"></div>';
  const t = d.getElementById('t');
  const u = d.getElementById('u');
  t.style.transform = 'translateX(100px)';
  const layout = new Map();
  layout.set(t, { x: 0, y: 0, width: 50, height: 50 });
  layout.set(u, { x: 200, y: 0, width: 10, height: 10 });
  const hit = (x, y) => hitTestDocument({ doc: d, x, y, getLayoutOf: (n) => layout.get(n) || null });
  // Transformed box occupies [100,150) x [0,50): original spot misses.
  assert.equal(hit(25, 25), null, 'transformed-away spot misses');
  assert.equal(hit(125, 25)?.target, t, 'translated spot hits');
  assert.equal(hit(205, 5)?.target, u, 'undeclared sibling unaffected');
});

test('M56 settled radius skip: declared radius still clips corners', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="r"></div><div id="u"></div>';
  const r = d.getElementById('r');
  const u = d.getElementById('u');
  r.style.borderRadius = '20px';
  const layout = new Map();
  layout.set(r, { x: 0, y: 0, width: 100, height: 100 });
  layout.set(u, { x: 200, y: 0, width: 10, height: 10 });
  const hit = (x, y) => hitTestDocument({ doc: d, x, y, getLayoutOf: (n) => layout.get(n) || null });
  assert.equal(hit(2, 2), null, 'rounded corner excluded');
  assert.equal(hit(50, 50)?.target, r, 'center hits');
  assert.equal(hit(205, 5)?.target, u, 'undeclared sibling unaffected');
});

test('M56 settled flex display: static flex item zIndex applies in overlap', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="flex"><div id="kid"></div></div><div id="plain"></div>';
  const flex = d.getElementById('flex');
  const kid = d.getElementById('kid');
  const plain = d.getElementById('plain');
  flex.style.display = 'flex';
  kid.style.position = 'static';
  kid.style.zIndex = '5';
  const layout = new Map();
  layout.set(flex, { x: 0, y: 0, width: 100, height: 100 });
  layout.set(kid, { x: 10, y: 10, width: 50, height: 50 });
  layout.set(plain, { x: 10, y: 10, width: 50, height: 50 });
  const hit = hitTestDocument({ doc: d, x: 30, y: 30, getLayoutOf: (n) => layout.get(n) || null });
  assert.equal(hit?.target, kid, 'static flex item with zIndex wins overlap');
});

test('M56 plain-object styles keep exact legacy semantics (kebab + numeric enums)', () => {
  assert.deepEqual(
    infoTuple(readStyleInfo({ 'pointer-events': 'none', 'z-index': '-3', visibility: 'collapse', display: 'block' })),
    [false, true, true, 'hidden', 'none', false, false, null, -3, -3, true],
  );
  // Overflow shorthand read-once contract (M21) unchanged on legacy path.
  let overflowReads = 0;
  const style = {
    overflowX: '',
    overflowY: '',
    get overflow() { overflowReads += 1; return 'hidden'; },
  };
  const info = readStyleInfo(style);
  assert.deepEqual([info.overflowClipX, info.overflowClipY], [true, true]);
  assert.equal(overflowReads, 1);
});

// --- bridge: wheel target reuse + hostile getter single-read ---

function bridgeScene(html) {
  const d = createVirtualDocument();
  d.body.innerHTML = html;
  const layout = new Map();
  const bridge = createAirInputBridge({
    doc: d,
    getLayoutOf: (n) => layout.get(n) || null,
    viewport: { width: 800, height: 600, dpr: 1 },
    now: () => 1000,
  });
  return { d, layout, bridge };
}

test('M56 wheel: explicit connected target wins without coordinates; disconnected falls back to hit', () => {
  const { d, layout, bridge } = bridgeScene('<div id="a"></div><div id="b"></div>');
  const a = d.getElementById('a');
  const b = d.getElementById('b');
  layout.set(a, { x: 0, y: 0, width: 100, height: 100 });
  layout.set(b, { x: 200, y: 0, width: 100, height: 100 });
  const seen = [];
  a.addEventListener('wheel', () => seen.push('a'));
  b.addEventListener('wheel', () => seen.push('b'));
  // Target-only (no coords): explicit target receives the wheel.
  assert.equal(bridge.handleInput({ type: 'wheel', target: b, deltaY: 5, timeStamp: 1000 }), true);
  assert.deepEqual(seen, ['b']);
  // Disconnected explicit target: hit-test by coordinates wins.
  const stray = d.createElement('div');
  assert.equal(bridge.handleInput({ type: 'wheel', target: stray, x: 50, y: 50, deltaY: 5, timeStamp: 1000 }), true);
  assert.deepEqual(seen, ['b', 'a']);
  bridge.dispose();
});

test('M56 readNormalized: hostile key/code getters fire once and never throw', () => {
  const { bridge } = bridgeScene('<div id="a"></div>');
  let keyReads = 0;
  let codeReads = 0;
  const hostile = {
    type: 'keydown',
    timeStamp: 1000,
    get key() { keyReads += 1; throw new Error('hostile key'); },
    get code() { codeReads += 1; throw new Error('hostile code'); },
  };
  assert.doesNotThrow(() => bridge.handleInput(hostile));
  assert.equal(keyReads, 1, 'key getter read exactly once');
  assert.equal(codeReads, 1, 'code getter read exactly once');
  bridge.dispose();
});

// --- focus: tag reuse keeps predicates identical ---

test('M56 focus predicates: tag reuse preserves focusability matrix', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = [
    '<div inert><button id="inertBtn">x</button></div>',
    '<div hidden><button id="hiddenBtn">x</button></div>',
    '<fieldset disabled><button id="fsBtn">x</button></fieldset>',
    '<fieldset disabled><legend><button id="legendBtn">x</button></legend></fieldset>',
    '<div><button id="plainBtn">x</button></div>',
    '<details><summary id="s1">1</summary><summary id="s2">2</summary></details>',
    '<input id="hiddenInput" type="hidden">',
    '<input id="textInput" type="text">',
    '<div id="disDiv" disabled tabindex="0">x</div>',
  ].join('');
  assert.equal(isFocusableElement(d.getElementById('inertBtn')), false);
  assert.equal(isFocusableElement(d.getElementById('hiddenBtn')), false);
  assert.equal(isFocusableElement(d.getElementById('fsBtn')), false);
  assert.equal(isFocusableElement(d.getElementById('legendBtn')), true);
  assert.equal(isFocusableElement(d.getElementById('plainBtn')), true);
  assert.equal(isFocusableElement(d.getElementById('s1')), true, 'first summary focusable');
  assert.equal(isFocusableElement(d.getElementById('s2')), false, 'second summary barred');
  assert.equal(isFocusableElement(d.getElementById('hiddenInput')), false);
  assert.equal(isFocusableElement(d.getElementById('textInput')), true);
  assert.equal(isFocusableElement(d.getElementById('disDiv')), true, 'disabled on div is inert (M662)');
  assert.equal(isActivatableElement(d.getElementById('plainBtn')), true);
  assert.equal(isActivatableElement(d.getElementById('textInput')), false);
  const order = collectTabOrder(d.documentElement).map((n) => n.id);
  assert.deepEqual(order, ['legendBtn', 'plainBtn', 's1', 'textInput', 'disDiv']);
});

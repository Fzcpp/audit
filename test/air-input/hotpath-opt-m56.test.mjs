import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

import { readStyleInfo } from '../../src/air-input/hit-test.mjs';
import {
  collectTabOrder, createAirInputBridge as createAirInputBridgeCore, isActivatableElement, isFocusableElement } from '../../src/air-input/index.mjs';
import { hitTestDocument } from '../../src/air-input/hit-test.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import { VStyleDeclaration } from '../../src/air-vnode/style.mjs';
import { getHitCore } from './helpers.mjs';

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
const createAirInputBridge = (options = {}) => createAirInputBridgeCore({ core: getHitCore(), ...options });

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

// --- M56 round2 rework: P1-1 full-snapshot settled cache validation ---

test('M56 P1-1: settled cache follows in-place API longhand updates at late indices', () => {
  const d = createVirtualDocument();
  const e1 = d.createElement('div');
  const e2 = d.createElement('div');
  d.body.appendChild(e1);
  d.body.appendChild(e2);
  const s1 = e1.style;
  s1.color = 'red';
  s1.backgroundColor = 'blue';
  s1.marginTop = '1px';
  s1.paddingTop = '2px';
  s1.fontSize = '16px';
  s1.display = 'none';
  assert.deepEqual(
    s1._entries.map((x) => x[0]),
    ['color', 'backgroundColor', 'marginTop', 'paddingTop', 'fontSize', 'display'],
  );
  assert.equal(readStyleInfo(s1).displayNone, true, 'primed displayNone');
  s1.display = 'block';
  assert.equal(s1.display, 'block', 'proxy follows API write');
  assert.equal(s1._entries[5][0], 'display', 'longhand replaced in place at index 5');
  assert.equal(readStyleInfo(s1).displayNone, false, 'cached info invalidated by late-index in-place write');
  s1.setProperty('display', 'flex');
  assert.equal(readStyleInfo(s1).displayNone, false);
  s1.setProperty('display', 'none');
  assert.equal(readStyleInfo(s1).displayNone, true);

  const s2 = e2.style;
  s2.color = 'red';
  s2.backgroundColor = 'blue';
  s2.marginTop = '1px';
  s2.paddingTop = '2px';
  s2.overflowX = 'hidden';
  assert.deepEqual(
    s2._entries.map((x) => x[0]),
    ['color', 'backgroundColor', 'marginTop', 'paddingTop', 'overflowX'],
  );
  assert.deepEqual([readStyleInfo(s2).overflowClipX, readStyleInfo(s2).overflowClipY], [true, false]);
  s2.overflowX = 'visible';
  assert.equal(s2.overflowX, 'visible');
  assert.equal(s2._entries[4][0], 'overflowX', 'overflowX replaced in place at index 4');
  assert.deepEqual([readStyleInfo(s2).overflowClipX, readStyleInfo(s2).overflowClipY], [false, false]);
  s2.setProperty('overflowX', 'scroll');
  assert.deepEqual([readStyleInfo(s2).overflowClipX, readStyleInfo(s2).overflowClipY], [true, false]);
});

test('M56 P1-1: hit test follows late-index display and overflowX API updates', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="t"></div><div id="u"></div><div id="p"><div id="k"></div></div>';
  const t = d.getElementById('t');
  const u = d.getElementById('u');
  const p = d.getElementById('p');
  const k = d.getElementById('k');
  const layout = new Map();
  layout.set(t, { x: 0, y: 0, width: 50, height: 50 });
  layout.set(u, { x: 100, y: 0, width: 10, height: 10 });
  layout.set(p, { x: 0, y: 100, width: 50, height: 50 });
  layout.set(k, { x: 40, y: 110, width: 40, height: 40 });
  const hit = (px, py) => hitTestDocument({ doc: d, x: px, y: py, getLayoutOf: (n) => layout.get(n) || null });
  const fillers = [
    ['color', 'red'], ['backgroundColor', 'blue'], ['marginTop', '1px'],
    ['paddingTop', '2px'], ['fontSize', '16px'],
  ];
  for (const [prop, value] of fillers) {
    t.style[prop] = value;
    p.style[prop] = value;
  }
  t.style.display = 'none';
  p.style.overflowX = 'hidden';
  assert.equal(t.style._entries.length, 6);
  assert.equal(t.style._entries[5][0], 'display');
  assert.equal(p.style._entries[5][0], 'overflowX');
  assert.equal(hit(25, 25), null, 'display:none@5 prunes t');
  t.style.display = 'block';
  assert.equal(hit(25, 25)?.target, t, 'display:block picked up after late-index API write');
  assert.equal(hit(70, 120), null, 'overflowX:hidden@5 clips overflowing child k');
  p.style.overflowX = 'visible';
  assert.equal(hit(70, 120)?.target, k, 'overflowX:visible picked up after late-index API write');
  assert.equal(hit(105, 5)?.target, u, 'unrelated sibling unaffected');
});

test('M56 P1-1: inner-entry mutation invalidates settled info, radius and transform skips', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="m"></div><div id="r"></div><div id="x"></div>';
  const m = d.getElementById('m');
  const r = d.getElementById('r');
  const x = d.getElementById('x');
  const layout = new Map();
  layout.set(m, { x: 0, y: 0, width: 100, height: 100 });
  layout.set(r, { x: 200, y: 0, width: 100, height: 100 });
  layout.set(x, { x: 400, y: 0, width: 50, height: 50 });
  const hit = (px, py) => hitTestDocument({ doc: d, x: px, y: py, getLayoutOf: (n) => layout.get(n) || null });
  const fillers = [
    ['color', 'red'], ['backgroundColor', 'blue'], ['marginTop', '1px'],
    ['paddingTop', '2px'], ['fontSize', '16px'],
  ];
  for (const [prop, value] of fillers) {
    m.style[prop] = value;
    r.style[prop] = value;
    x.style[prop] = value;
  }
  m.style.display = 'block';
  r.style.paddingLeft = '3px';
  x.style.paddingLeft = '3px';
  // info path: inner-entry value write at index 5.
  assert.equal(hit(50, 50)?.target, m);
  assert.equal(readStyleInfo(m.style).displayNone, false);
  m.style._entries[5][1] = 'none';
  assert.equal(m.style.display, 'none', 'proxy observes inner-entry write');
  assert.equal(readStyleInfo(m.style).displayNone, true, 'settled info invalidated by inner-entry write');
  assert.equal(hit(50, 50), null, 'hit test prunes after inner-entry write');
  m.style._entries[5][1] = 'block';
  assert.equal(hit(50, 50)?.target, m, 'hit test restored after inner-entry write back');
  // radius skip: late entry renamed to a radius longhand in place.
  assert.equal(readStyleInfo(r.style).displayNone, false);
  assert.equal(hit(202, 2)?.target, r, 'square corner hits before inner rename');
  r.style._entries[5][0] = 'borderTopLeftRadius';
  r.style._entries[5][1] = '20px';
  assert.equal(r.style.borderTopLeftRadius, '20px', 'proxy observes renamed inner entry');
  assert.equal(hit(202, 2), null, 'rounded corner excluded after inner rename');
  assert.equal(hit(250, 50)?.target, r, 'center still hits after radius appears');
  // transform skip: late entry renamed to transform in place.
  assert.equal(hit(425, 25)?.target, x, 'untransformed spot hits before inner rename');
  x.style._entries[5][0] = 'transform';
  x.style._entries[5][1] = 'translateX(100px)';
  assert.equal(x.style.transform, 'translateX(100px)', 'proxy observes renamed transform entry');
  assert.equal(hit(425, 25), null, 'original spot misses after transform appears');
  assert.equal(hit(525, 25)?.target, x, 'translated spot hits after transform appears');
});

// --- M56 round2 rework: P1-2 genuine-class brand + proxy-shape admission ---

test('M56 P1-2: forged same-named VStyleDeclaration classes fail closed to legacy reads', () => {
  // A plain class named VStyleDeclaration whose own fields disagree with
  // _entries must read like the legacy object, not like the entries path.
  class VStyleDeclaration {
    constructor() {
      this._entries = [['display', 'none', ''], ['visibility', 'hidden', ''], ['overflowX', 'hidden', '']];
      this.display = 'block';
      this.visibility = 'visible';
      this.overflowX = 'visible';
    }
  }
  const fake = new VStyleDeclaration();
  assert.deepEqual(
    infoTuple(readStyleInfo(fake)),
    infoTuple(readStyleInfo({ display: 'block', visibility: 'visible', overflowX: 'visible' })),
  );
  assert.equal(readStyleInfo(fake).displayNone, false);
  assert.equal(readStyleInfo(fake).visibilityState, 'visible');
  assert.equal(readStyleInfo(fake).overflowClipX, false);

  // Same-named class with only _entries: legacy reads see no own fields.
  const FakeEntriesOnly = class VStyleDeclaration {
    constructor() { this._entries = [['display', 'none', '']]; }
  };
  const entriesOnly = new FakeEntriesOnly();
  assert.equal(entriesOnly.display, undefined);
  assert.deepEqual(infoTuple(readStyleInfo(entriesOnly)), infoTuple(readStyleInfo({})));
  assert.equal(readStyleInfo(entriesOnly).displayNone, false, 'legacy reads undefined display, not entries');

  // Prototype chain merely carrying a VStyleDeclaration constructor name.
  const protoSpoof = Object.create({ constructor: function VStyleDeclaration() {} });
  protoSpoof._entries = [['display', 'none', '']];
  protoSpoof.display = 'block';
  assert.equal(readStyleInfo(protoSpoof).displayNone, false);

  // Genuine prototype chain without the proxy trap: instanceof passes and
  // the prototype length/cssText getters still mirror _entries, so the
  // proxy-shape sentinel/display cross-check must reject it to legacy.
  const genuine = vnodeStyle({ display: 'block' });
  const VStyle = Object.getPrototypeOf(genuine).constructor;
  const protoInherited = Object.create(VStyle.prototype);
  protoInherited._entries = [['display', 'none', '']];
  protoInherited.display = 'block';
  assert.equal(protoInherited instanceof VStyle, true);
  assert.equal(protoInherited.length, 1, 'prototype length getter mirrors _entries');
  assert.equal(protoInherited.cssText, 'display: none', 'prototype cssText getter serializes');
  assert.deepEqual(infoTuple(readStyleInfo(protoInherited)), infoTuple(readStyleInfo({ display: 'block' })));
  const protoNoField = Object.create(VStyle.prototype);
  protoNoField._entries = [['display', 'none', '']];
  assert.equal(protoNoField instanceof VStyle, true);
  assert.equal(readStyleInfo(protoNoField).displayNone, false, 'prototype spoof without own field still legacy');
});

// M56 round2 P2 (review-m56-input-r2 P2-1): the reviewer's tailored
// defineProperty prototype spoof — length/cssText/sentinel/display forged
// to match _entries while a consumed field (visibility) diverges — must
// fail closed to legacy reads. Admission now verifies EVERY consumed
// read against the entries map, so any single diverging own field
// (visibility, display, overflow, borderRadius, kebab spellings, ...)
// rejects. Only a behaviorally equivalent object (every consumed read
// agreeing with _entries) is admitted, and its entries results then
// equal its legacy results by construction.

function definePropertySpoof(fields) {
  const genuine = vnodeStyle({ display: 'block' });
  const VStyle = Object.getPrototypeOf(genuine).constructor;
  const spoof = Object.create(VStyle.prototype);
  for (const [name, value] of Object.entries(fields)) {
    Object.defineProperty(spoof, name, {
      value, writable: true, enumerable: true, configurable: true,
    });
  }
  return { spoof, VStyle };
}

// Entries-derived expectation for every consumed read, mirrored from the
// genuine proxy behavior admission assumes.
function consumedExpectations(entriesObj) {
  const g = entriesObj;
  const tl = g.borderTopLeftRadius;
  const tr = g.borderTopRightRadius;
  const br = g.borderBottomRightRadius;
  const bl = g.borderBottomLeftRadius;
  const radius = (tl !== undefined && tr !== undefined && br !== undefined && bl !== undefined)
    ? g.borderRadius : '';
  return {
    display: g.display ?? '',
    visibility: g.visibility ?? '',
    pointerEvents: g.pointerEvents ?? '',
    'pointer-events': g['pointer-events'] ?? '',
    zIndex: g.zIndex ?? '',
    'z-index': g['z-index'] ?? '',
    position: g.position ?? '',
    opacity: g.opacity ?? '',
    isolation: g.isolation ?? '',
    overflowX: g.overflowX ?? '',
    'overflow-x': g['overflow-x'] ?? '',
    overflowY: g.overflowY ?? '',
    'overflow-y': g['overflow-y'] ?? '',
    overflow: g.overflow ?? '',
    transform: g.transform ?? '',
    transformRef: g.transformRef ?? '',
    transformOrigin: g.transformOrigin ?? '',
    'transform-origin': g['transform-origin'] ?? '',
    borderRadius: radius,
    'border-radius': radius,
    radius: g.radius ?? '',
    borderTopLeftRadius: tl ?? '',
    'border-top-left-radius': g['border-top-left-radius'] ?? '',
    borderTopRightRadius: tr ?? '',
    'border-top-right-radius': g['border-top-right-radius'] ?? '',
    borderBottomRightRadius: br ?? '',
    'border-bottom-right-radius': g['border-bottom-right-radius'] ?? '',
    borderBottomLeftRadius: bl ?? '',
    'border-bottom-left-radius': g['border-bottom-left-radius'] ?? '',
    isFlexItem: g.isFlexItem ?? '',
    isGridItem: g.isGridItem ?? '',
    fontSize: g.fontSize ?? '',
  };
}

test('M56 P2-1: defineProperty proto spoof with a diverging consumed field fails closed to legacy', () => {
  const entries = [
    ['display', 'none', ''], ['visibility', 'hidden', ''], ['overflowX', 'hidden', ''],
  ];
  const expect = consumedExpectations({
    display: 'none', visibility: 'hidden', overflowX: 'hidden',
  });
  // The reviewer's exact probe: display/length/cssText/sentinel forged to
  // match _entries, visibility forged to diverge. Legacy own-field reads
  // give display:none + visibility:visible; entries semantics would give
  // visibility:hidden. Admission must reject on the visibility mismatch.
  const { spoof } = definePropertySpoof({
    _entries: entries,
    length: 3,
    cssText: 'display: none; visibility: hidden; overflow-x: hidden',
    m56AdmitSentinel: '',
    display: 'none',
    visibility: 'visible',
    overflowX: 'hidden',
  });
  const legacy = {
    display: spoof.display, visibility: spoof.visibility, overflowX: spoof.overflowX,
    // defineProperty own fields for every other consumed name, read back
    // verbatim ('' where entries declare nothing) — the legacy path must
    // see the same values the spoof exposes, never entries semantics.
    pointerEvents: spoof.pointerEvents, zIndex: spoof.zIndex, position: spoof.position,
    opacity: spoof.opacity, overflowY: spoof.overflowY, overflow: spoof.overflow,
    transform: spoof.transform, isolation: spoof.isolation,
    isFlexItem: spoof.isFlexItem, isGridItem: spoof.isGridItem,
    'pointer-events': spoof['pointer-events'], 'z-index': spoof['z-index'],
  };
  assert.deepEqual(
    infoTuple(readStyleInfo(spoof)),
    infoTuple(readStyleInfo(legacy)),
    'diverging visibility spoof reads legacy own fields',
  );
  assert.equal(readStyleInfo(spoof).visibilityState, 'visible');
  assert.equal(readStyleInfo(spoof).displayNone, true, 'own display:none still honored by legacy path');

  // Every single consumed-read divergence rejects: forge one field at a
  // time (all others matching entries) and confirm legacy semantics.
  const divergences = [
    ['display', 'block'],
    ['visibility', 'visible'],
    ['overflowX', 'visible'],
    ['overflow', 'visible'],
    ['borderRadius', '9px'],
    ['radius', '9px'],
    ['pointerEvents', 'auto'],
    ['pointer-events', 'auto'],
    ['zIndex', '7'],
    ['z-index', '7'],
    ['position', 'absolute'],
    ['opacity', '0.5'],
    ['transform', 'scale(2)'],
    ['transformRef', '3'],
    ['transformOrigin', '0 0'],
    ['transform-origin', '0 0'],
    ['borderTopLeftRadius', '9px'],
    ['border-top-left-radius', '9px'],
    ['isFlexItem', true],
    ['isGridItem', true],
    ['fontSize', '100px'],
  ];
  for (const [field, forged] of divergences) {
    const fields = { _entries: entries, length: 3, cssText: 'x', m56AdmitSentinel: '', ...expect };
    fields[field] = forged;
    const { spoof: s2 } = definePropertySpoof(fields);
    assert.deepEqual(
      infoTuple(readStyleInfo(s2)),
      infoTuple(readStyleInfo({
        display: s2.display, visibility: s2.visibility, pointerEvents: s2.pointerEvents,
        zIndex: s2.zIndex, position: s2.position, opacity: s2.opacity,
        overflowX: s2.overflowX, overflowY: s2.overflowY, overflow: s2.overflow,
        transform: s2.transform, isolation: s2.isolation,
        isFlexItem: s2.isFlexItem, isGridItem: s2.isGridItem,
        'pointer-events': s2['pointer-events'], 'z-index': s2['z-index'],
      })),
      `diverging ${field} must fail closed to legacy`,
    );
  }
});

test('M56 P2-1: behaviorally equivalent defineProperty spoof admits and equals legacy (residue pinned)', () => {
  const entries = [
    ['display', 'none', ''], ['visibility', 'hidden', ''], ['overflowX', 'hidden', ''],
    ['borderTopLeftRadius', '2px', ''], ['borderTopRightRadius', '2px', ''],
    ['borderBottomRightRadius', '2px', ''], ['borderBottomLeftRadius', '2px', ''],
  ];
  const src = vnodeStyle({
    display: 'none', visibility: 'hidden', overflowX: 'hidden',
    borderTopLeftRadius: '2px', borderTopRightRadius: '2px',
    borderBottomRightRadius: '2px', borderBottomLeftRadius: '2px',
  });
  const expect = consumedExpectations(src);
  const { spoof } = definePropertySpoof({
    _entries: entries,
    length: entries.length,
    cssText: src.cssText,
    m56AdmitSentinel: '',
    ...expect,
  });
  const legacyFields = {
    display: spoof.display, visibility: spoof.visibility, pointerEvents: spoof.pointerEvents,
    zIndex: spoof.zIndex, position: spoof.position, opacity: spoof.opacity,
    overflowX: spoof.overflowX, overflowY: spoof.overflowY, overflow: spoof.overflow,
    transform: spoof.transform, isFlexItem: spoof.isFlexItem, isGridItem: spoof.isGridItem,
  };
  assert.deepEqual(infoTuple(readStyleInfo(spoof)), infoTuple(readStyleInfo(legacyFields)),
    'fully-equivalent spoof: entries results equal legacy results');
  assert.equal(readStyleInfo(spoof).displayNone, true);
  assert.equal(readStyleInfo(spoof).visibilityState, 'hidden');
});

test('M56 P1-2: objects inheriting a genuine declaration stay exact on the entries path', () => {
  const genuine = vnodeStyle({ display: 'none', overflowX: 'hidden' });
  const VStyle = Object.getPrototypeOf(genuine).constructor;
  const wrapper = Object.create(genuine);
  assert.equal(wrapper instanceof VStyle, true);
  assert.equal(wrapper.display, 'none');
  const info = readStyleInfo(wrapper);
  assert.equal(info.displayNone, true);
  assert.equal(info.overflowClipX, true);
  assert.deepEqual(infoTuple(info), infoTuple(readStyleInfo(genuine)));
});

// --- M56 round2 rework round 3: review-m56-input-r3 P2-1 residual reads ---
// The settled style's consumers perform two reads the round-2 admission
// did not verify: `fontSize` (borderRadiiOf resolves em/rem radius
// tokens against it) and the nested `style.boxExtras.transformOrigin`
// (readCssTransformOriginField, reached when a transform entry exists).
// A defineProperty spoof diverging only there must fail closed to legacy
// so hit geometry follows its own fields, never the forged nested read.

function spoofScene(styleObj, box) {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="t"></div>';
  const t = d.getElementById('t');
  Object.defineProperty(t, 'style', {
    value: styleObj, writable: true, enumerable: true, configurable: true,
  });
  const layout = new Map([[t, box]]);
  const hits = (pts) => pts.map(([x, y]) => hitTestDocument({
    doc: d, x, y, getLayoutOf: (n) => layout.get(n) || null,
  })?.target === t);
  return { d, t, hits };
}

function forgedProtoStyle(fields) {
  const s = Object.create(VStyleDeclaration.prototype);
  for (const [name, value] of Object.entries(fields)) {
    Object.defineProperty(s, name, {
      value, writable: true, enumerable: true, configurable: true,
    });
  }
  return s;
}

function emptyConsumedFields() {
  return {
    display: '', visibility: '', pointerEvents: '', 'pointer-events': '',
    zIndex: '', 'z-index': '', position: '', opacity: '', isolation: '',
    overflowX: '', 'overflow-x': '', overflowY: '', 'overflow-y': '', overflow: '',
    transform: '', transformRef: '', transformOrigin: '', 'transform-origin': '',
    borderRadius: '', 'border-radius': '', radius: '',
    borderTopLeftRadius: '', 'border-top-left-radius': '',
    borderTopRightRadius: '', 'border-top-right-radius': '',
    borderBottomRightRadius: '', 'border-bottom-right-radius': '',
    borderBottomLeftRadius: '', 'border-bottom-left-radius': '',
    isFlexItem: '', isGridItem: '', fontSize: '',
  };
}

test('M56 P2-1 r3: forged fontSize on a defineProperty spoof fails closed to legacy radius geometry', () => {
  const box = { x: 0, y: 0, width: 100, height: 100 };
  const pts = [[10, 10], [50, 50]];
  const entries = [['borderTopLeftRadius', '1em', '']];
  const base = {
    _entries: entries, length: 1, cssText: 'x', m56AdmitSentinel: '',
    ...emptyConsumedFields(),
    borderTopLeftRadius: '1em', 'border-top-left-radius': '1em',
  };
  // Entries say no fontSize (legacy '' -> parseFloat NaN -> 16px em base):
  // the 1em top-left corner admits (10,10).
  const absent = spoofScene(forgedProtoStyle({ ...base }), box);
  assert.deepEqual(absent.hits(pts), [true, true], 'absent fontSize spoof hits corner');
  // Forged fontSize='100px' only: admission must reject, and the legacy
  // own-field read (100px em base) must clip the corner — matching the
  // plain-object legacy twin exactly.
  const forged = spoofScene(forgedProtoStyle({ ...base, fontSize: '100px' }), box);
  const twin = spoofScene({ borderTopLeftRadius: '1em', fontSize: '100px' }, box);
  assert.deepEqual(forged.hits(pts), [false, true], 'forged fontSize clips corner via legacy read');
  assert.deepEqual(forged.hits(pts), twin.hits(pts), 'forged fontSize equals plain legacy twin');
  // Genuine control: an authored fontSize entry admits and clips too.
  const genuine = spoofScene((() => {
    const d = createVirtualDocument();
    const e = d.createElement('div');
    d.body.appendChild(e);
    e.style.borderTopLeftRadius = '1em';
    e.style.fontSize = '100px';
    return e.style;
  })(), box);
  assert.deepEqual(genuine.hits(pts), [false, true], 'genuine fontSize entry clips corner');
});

test('M56 P2-1 r3: forged nested boxExtras.transformOrigin fails closed to legacy transform geometry', () => {
  const box = { x: 0, y: 0, width: 100, height: 50 };
  const pts = [[50, 25], [75, 25], [90, 25], [-10, 25], [-25, 50], [25, -10], [50, 60], [10, 10]];
  const entries = [['transform', 'rotate(90deg)', '']];
  const base = {
    _entries: entries, length: 1, cssText: 'x', m56AdmitSentinel: '',
    ...emptyConsumedFields(),
    transform: 'rotate(90deg)',
  };
  // No nested extras: default (center) origin geometry.
  const absent = spoofScene(forgedProtoStyle({ ...base }), box);
  assert.deepEqual(
    absent.hits(pts),
    [true, true, false, false, false, false, true, false],
    'absent boxExtras spoof uses default origin',
  );
  // Forged nested object only: admission must reject, and the legacy
  // nested read ('0 0') must govern — matching the plain legacy twin.
  const forged = spoofScene(forgedProtoStyle({
    ...base, boxExtras: { transformOrigin: '0 0' },
  }), box);
  const twin = spoofScene({ transform: 'rotate(90deg)', boxExtras: { transformOrigin: '0 0' } }, box);
  assert.deepEqual(
    forged.hits(pts),
    [false, false, false, true, true, false, false, false],
    'forged boxExtras origin governs via legacy read',
  );
  assert.deepEqual(forged.hits(pts), twin.hits(pts), 'forged boxExtras equals plain legacy twin');
  // Genuine control: authored transformOrigin entry gives the same hits.
  const genuine = spoofScene((() => {
    const d = createVirtualDocument();
    const e = d.createElement('div');
    d.body.appendChild(e);
    e.style.transform = 'rotate(90deg)';
    e.style.transformOrigin = '0 0';
    return e.style;
  })(), box);
  assert.deepEqual(
    genuine.hits(pts),
    [false, false, false, true, true, false, false, false],
    'genuine transformOrigin entry control',
  );
  // A genuine declaration whose boxExtras entry is a stored string
  // ('[object Object]') must still admit: the nested read is unusable.
  const withStringExtras = spoofScene((() => {
    const d = createVirtualDocument();
    const e = d.createElement('div');
    d.body.appendChild(e);
    e.style.transform = 'rotate(90deg)';
    e.style.boxExtras = { transformOrigin: '0 0' };
    return e.style;
  })(), box);
  assert.equal(withStringExtras.t.style.boxExtras, '[object Object]', 'genuine boxExtras stores string');
  assert.deepEqual(
    withStringExtras.hits(pts),
    [true, true, false, false, false, false, true, false],
    'genuine string boxExtras stays unusable (default origin)',
  );
});

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { collectTabOrder, isActivatableElement, isFocusableElement } from '../../src/air-input/focus.mjs';
import { createAirInputBridge as createAirInputBridgeCore } from '../../src/air-input/bridge.mjs';
import { createHitCoreAdapter } from '../../src/air-input/hit-core-adapter.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { VStyleDeclaration } from '../../src/air-vnode/style.mjs';
import { getHitCore } from './helpers.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const CORE = loadCoreWasm({
  bytes: readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
  abi: 5,
});
const hitCoreAdapter = createHitCoreAdapter({ core: CORE });
const inlineCoreAdapter = createInlineCoreAdapter({
  exports: CORE.exports,
  memory: CORE.memory,
});
const previousInlineProvider = getInlineCoreAdapterProvider();

before(() => {
  setInlineCoreAdapterProvider(inlineCoreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
  hitCoreAdapter.dispose();
});
const createAirInputBridge = (options = {}) => createAirInputBridgeCore({ core: getHitCore(), ...options });

// M56 round2: hit-level parity tests for the settled transform/radius skips,
// flex z-index overlap, late-index API style updates, inner-entry mutations
// and forged defineProperty style objects, all driving the production
// hit1-pack + ABI 5 Rust hit kernel through hit-core-adapter. Expectations
// below were pinned against the pre-change legacy property-read path.

function vnodeStyle(props) {
  const d = createVirtualDocument();
  const e = d.createElement('div');
  d.body.appendChild(e);
  for (const k in props) e.style[k] = props[k];
  return e.style;
}

// --- settled transform / radius / flex hit paths ---

test('M56 settled transform skip: declared transform still transforms; undeclared stays null', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="t"></div><div id="u"></div>';
  const t = d.getElementById('t');
  const u = d.getElementById('u');
  t.style.transform = 'translateX(100px)';
  const layout = new Map();
  layout.set(t, { x: 0, y: 0, width: 50, height: 50 });
  layout.set(u, { x: 200, y: 0, width: 10, height: 10 });
  const hit = (x, y) => hitCoreAdapter.hitTestDocument({ doc: d, x, y, getLayoutOf: (n) => layout.get(n) || null });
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
  const hit = (x, y) => hitCoreAdapter.hitTestDocument({ doc: d, x, y, getLayoutOf: (n) => layout.get(n) || null });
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
  const hit = hitCoreAdapter.hitTestDocument({ doc: d, x: 30, y: 30, getLayoutOf: (n) => layout.get(n) || null });
  assert.equal(hit?.target, kid, 'static flex item with zIndex wins overlap');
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

test('M56 readNormalized: ADR-037 hostile key getter fails closed after single read (code untouched)', () => {
  const { bridge } = bridgeScene('<div id="a"></div>');
  let keyReads = 0;
  let codeReads = 0;
  const hostile = {
    type: 'keydown',
    timeStamp: 1000,
    get key() { keyReads += 1; throw new Error('hostile key'); },
    get code() { codeReads += 1; throw new Error('hostile code'); },
  };
  assert.throws(() => bridge.handleInput(hostile), (err) => {
    assert.equal(err.name, 'AirInputBridgeError');
    assert.equal(err.code, 'AIR_INPUT_EVENT_FIELD_READ_FAILED');
    assert.equal(err.cause.message, 'hostile key');
    return true;
  });
  assert.equal(keyReads, 1, 'key getter read exactly once');
  assert.equal(codeReads, 0, 'fail-closed aborts before reading code');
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

// --- M56 round2 rework: P1-1 hit path follows in-place API updates ---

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
  const hit = (px, py) => hitCoreAdapter.hitTestDocument({ doc: d, x: px, y: py, getLayoutOf: (n) => layout.get(n) || null });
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

test('M56 P1-1: inner-entry mutation changes hit geometry (display, radius, transform)', () => {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="m"></div><div id="r"></div><div id="x"></div>';
  const m = d.getElementById('m');
  const r = d.getElementById('r');
  const x = d.getElementById('x');
  const layout = new Map();
  layout.set(m, { x: 0, y: 0, width: 100, height: 100 });
  layout.set(r, { x: 200, y: 0, width: 100, height: 100 });
  layout.set(x, { x: 400, y: 0, width: 50, height: 50 });
  const hit = (px, py) => hitCoreAdapter.hitTestDocument({ doc: d, x: px, y: py, getLayoutOf: (n) => layout.get(n) || null });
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
  m.style._entries[5][1] = 'none';
  assert.equal(m.style.display, 'none', 'proxy observes inner-entry write');
  assert.equal(hit(50, 50), null, 'hit test prunes after inner-entry write');
  m.style._entries[5][1] = 'block';
  assert.equal(hit(50, 50)?.target, m, 'hit test restored after inner-entry write back');
  // radius skip: late entry renamed to a radius longhand in place.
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

// --- M56 round2 rework: P1-2 forged style objects hit like their own fields ---

test('M56 P1-2: forged same-named VStyleDeclaration classes hit by own fields, never _entries', () => {
  // A plain class named VStyleDeclaration whose own fields disagree with
  // _entries must hit like the plain object, not like the entries path.
  class VStyleDeclaration {
    constructor() {
      this._entries = [['display', 'none', ''], ['visibility', 'hidden', ''], ['overflowX', 'hidden', '']];
      this.display = 'block';
      this.visibility = 'visible';
      this.overflowX = 'visible';
    }
  }
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="under"></div><div id="t"></div>';
  const under = d.getElementById('under');
  const t = d.getElementById('t');
  Object.defineProperty(t, 'style', {
    value: new VStyleDeclaration(), writable: true, enumerable: true, configurable: true,
  });
  const layout = new Map([
    [under, { x: 0, y: 0, width: 400, height: 400 }],
    [t, { x: 10, y: 10, width: 100, height: 100 }],
  ]);
  const hit = (x, y) => hitCoreAdapter.hitTestDocument({ doc: d, x, y, getLayoutOf: (n) => layout.get(n) || null });
  assert.equal(hit(50, 50)?.target, t, 'own display:block wins over _entries display:none');
  assert.equal(hit(200, 200)?.target, under, 'underlay outside box unaffected');

  // Same-named class with only _entries: own fields are empty, so the
  // element stays hittable (entries never read).
  const FakeEntriesOnly = class VStyleDeclaration {
    constructor() { this._entries = [['display', 'none', '']]; }
  };
  const entriesOnly = new FakeEntriesOnly();
  assert.equal(entriesOnly.display, undefined);
  Object.defineProperty(t, 'style', {
    value: entriesOnly, writable: true, enumerable: true, configurable: true,
  });
  assert.equal(hit(50, 50)?.target, t, 'entries-only spoof stays visible (legacy reads undefined display)');

  // Prototype chain merely carrying a VStyleDeclaration constructor name.
  const protoSpoof = Object.create({ constructor: function VStyleDeclaration() {} });
  protoSpoof._entries = [['display', 'none', '']];
  protoSpoof.display = 'block';
  Object.defineProperty(t, 'style', {
    value: protoSpoof, writable: true, enumerable: true, configurable: true,
  });
  assert.equal(hit(50, 50)?.target, t, 'proto spoof with display:block hits');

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
  Object.defineProperty(t, 'style', {
    value: protoInherited, writable: true, enumerable: true, configurable: true,
  });
  assert.equal(hit(50, 50)?.target, t, 'proto-inherited spoof hits via own display:block');
  const protoNoField = Object.create(VStyle.prototype);
  protoNoField._entries = [['display', 'none', '']];
  assert.equal(protoNoField instanceof VStyle, true);
  Object.defineProperty(t, 'style', {
    value: protoNoField, writable: true, enumerable: true, configurable: true,
  });
  assert.equal(hit(50, 50)?.target, t, 'prototype spoof without own field stays hittable');
});

// M56 round2 P2 (review-m56-input-r2 P2-1) style-admission tests are removed
// per ADR-033: the settled VStyleDeclaration entries fast path and its
// admission/consumed-read verification were private helpers of the retired JS
// hit-test oracle. The live production kernel reads plain style fields
// directly; only the hit-geometry contracts below remain observable.

// --- M56 round2 rework round 3: residual style reads drive hit geometry ---
// The two residual reads the admission checks guarded: `fontSize` (em/rem
// radius tokens resolve against it) and the nested
// `style.boxExtras.transformOrigin` (reached when a transform exists).

function spoofScene(styleObj, box) {
  const d = createVirtualDocument();
  d.body.innerHTML = '<div id="t"></div>';
  const t = d.getElementById('t');
  Object.defineProperty(t, 'style', {
    value: styleObj, writable: true, enumerable: true, configurable: true,
  });
  const layout = new Map([[t, box]]);
  const hits = (pts) => pts.map(([x, y]) => hitCoreAdapter.hitTestDocument({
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

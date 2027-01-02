import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BRIDGE_INPUT_TYPES,
  createAirInputBridge as createAirInputBridgeCore,
} from '../../src/air-input/bridge.mjs';
import { createHitCoreAdapter } from '../../src/air-input/hit-core-adapter.mjs';
import { readStyleTransform } from '../../src/air-input/transform.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { ev, makeHarness, rect } from './helpers.mjs';
import { getHitCore } from './helpers.mjs';
const createAirInputBridge = (options = {}) => createAirInputBridgeCore({ core: getHitCore(), ...options });
const hitAdapter = createHitCoreAdapter({ core: getHitCore() });
test.after(() => {
  hitAdapter.dispose();
});

function hitScene() {
  const d = createVirtualDocument();
  const layout = new Map();
  const styles = new Map();
  return {
    d,
    layout,
    styles,
    set(node, x, y, width, height, extra = {}) {
      layout.set(node, { x, y, width, height, ...extra });
      return node;
    },
    style(node, value) {
      styles.set(node, value);
      return node;
    },
    hit(x, y, extra = {}) {
      return hitAdapter.hitTestDocument({
        doc: d,
        x,
        y,
        getLayoutOf: (n) => layout.get(n) || null,
        styleOf: (n) => styles.get(n) || n.styleRecord || null,
        ...extra,
      });
    },
  };
}

test('M618 G6: multi-rect arrays hit any fragment through getLayoutOf', () => {
  const s = hitScene();
  s.d.body.innerHTML = '<div id="m"></div>';
  const m = s.d.getElementById('m');
  const frags = [
    { x: 0, y: 0, width: 20, height: 20 },
    { x: 100, y: 0, width: 20, height: 20 },
  ];
  const extra = { getLayoutOf: (n) => (n === m ? frags : null) };
  assert.equal(s.hit(5, 5, extra).target, m, 'first fragment hits');
  assert.equal(s.hit(105, 5, extra).target, m, 'second fragment hits');
  assert.equal(s.hit(50, 5, extra), null, 'gap between fragments misses');
  assert.equal(s.hit(120, 5, extra), null, 'half-open right edge of last fragment misses');
});

test('M618 G6: multi-rect hits through default doc provider getClientRects and bridge', () => {
  const s = hitScene();
  s.d.body.innerHTML = '<div id="m"></div>';
  const m = s.d.getElementById('m');
  s.d._layoutProvider = {
    getClientRects: () => [
      { x: 0, y: 0, width: 20, height: 20 },
      { x: 100, y: 0, width: 20, height: 20 },
    ],
  };
  assert.equal(hitAdapter.hitTestDocument({ doc: s.d, x: 105, y: 5 }).target, m, 'default path consumes _layoutRects list');
  assert.equal(hitAdapter.hitTestDocument({ doc: s.d, x: 5, y: 5 }).target, m);
  assert.equal(hitAdapter.hitTestDocument({ doc: s.d, x: 50, y: 5 }), null);

  const h = makeHarness({ useDocProvider: true });
  h.d.body.innerHTML = '<div id="m"></div>';
  const node = h.d.getElementById('m');
  h.d._layoutProvider = {
    getClientRects: () => [
      { x: 0, y: 0, width: 20, height: 20 },
      { x: 100, y: 0, width: 20, height: 20 },
    ],
  };
  h.bridge.handleInput(ev('pointermove', 105, 5, { pointerId: 1, timeStamp: 1000 }));
  assert.equal(h.bridge.getState().hovered, node, 'bridge hover follows second fragment');
  h.bridge.handleInput(ev('pointermove', 50, 5, { pointerId: 1, timeStamp: 1004 }));
  assert.equal(h.bridge.getState().hovered, null, 'gap clears hover');
  h.bridge.dispose();
});

test('M618 G6: multi-rect edge cases - empty, invalid entries, DOMRectList-like, clipRect gate', () => {
  const s = hitScene();
  s.d.body.innerHTML = '<div id="m"></div>';
  const m = s.d.getElementById('m');
  assert.equal(s.hit(5, 5, { getLayoutOf: () => [] }), null, 'empty list never hits');
  assert.equal(s.hit(5, 5, { getLayoutOf: () => [null, {}, { x: 0, y: 0, width: 20, height: 20 }] }).target, m, 'invalid entries skipped');
  const listLike = {
    length: 2,
    0: { x: 0, y: 0, width: 20, height: 20 },
    1: { x: 100, y: 0, width: 20, height: 20 },
    item(i) { return this[i]; },
  };
  assert.equal(s.hit(105, 5, { getLayoutOf: () => listLike }).target, m, 'DOMRectList-like hits');
  const clipped = [
    { x: 100, y: 0, width: 20, height: 20, clipRect: { x: 0, y: 0, width: 50, height: 50 } },
    { x: 0, y: 0, width: 20, height: 20 },
  ];
  assert.equal(s.hit(105, 5, { getLayoutOf: () => clipped }), null, 'first-rect clipRect still gates the node');
  assert.equal(s.hit(5, 5, { getLayoutOf: () => clipped }).target, m, 'point inside clip hits via second fragment');
  assert.throws(
    () => s.hit(5, 5, { getLayoutOf: () => { throw new Error('layout'); } }),
    (err) => err instanceof Error && err.message === 'layout',
    'throwing layout provider propagates instead of being isolated to a miss',
  );
});

test('M618 G6: perf guard - 1200 nodes x 3 fragments stay near-linear', () => {
  const s = hitScene();
  const parts = [];
  for (let i = 0; i < 1200; i += 1) parts.push(`<div id="n${i}"></div>`);
  s.d.body.innerHTML = parts.join('');
  const frags = new Map();
  for (let i = 0; i < 1200; i += 1) {
    const x = i * 30;
    frags.set(s.d.getElementById(`n${i}`), [
      { x, y: 0, width: 10, height: 10 },
      { x: x + 10, y: 0, width: 10, height: 10 },
      { x: x + 20, y: 0, width: 10, height: 10 },
    ]);
  }
  // Steady-state kernel guard: one scene pack, then 1200 point queries. Production
  // bridge.mjs hitTestDocument repacks the live tree per call (~44ms at 1200 nodes), so
  // per-event packing cost is tracked as a follow-up rather than measured under this
  // 5000ms ceiling (ADR-032).
  const adapter = createHitCoreAdapter({ core: getHitCore() });
  try {
    adapter.setScene(s.d, { getLayoutOf: (n) => frags.get(n) || null });
    const started = Date.now();
    let last = null;
    for (let i = 0; i < 1200; i += 1) {
      last = adapter.testAt(i * 30 + 25, 5);
    }
    const elapsed = Date.now() - started;
    assert.equal(last.target.id, 'n1199', 'last third-fragment hit resolves');
    assert.ok(elapsed < 5000, `1200x3 hit tests took ${elapsed}ms (quadratic suspected)`);
  } finally {
    adapter.dispose();
  }
});

test('M618 G3: nested boxExtras.transformOrigin is honored by hit testing', () => {
  const s = hitScene();
  s.d.body.innerHTML = '<div id="b"></div>';
  const b = s.d.getElementById('b');
  s.set(b, 0, 0, 40, 40);
  s.style(b, { transform: 'rotate(90deg)', boxExtras: { transformOrigin: { x: 0, y: 0 } } });
  assert.equal(s.hit(-20, 20).target, b, 'rotate about (0,0) moves box to negative x');
  assert.equal(s.hit(20, 20), null, 'original center no longer hits');
  const info = readStyleTransform(s.styles.get(b), null, { boxWidth: 40, boxHeight: 40 });
  assert.deepEqual(info.origin, { x: 0, y: 0 }, 'readStyleTransform surfaces nested origin');
});

test('M618 G3: boxExtrasOf callback supplies origin; inline origin wins; throwing provider propagates', () => {
  const s = hitScene();
  s.d.body.innerHTML = '<div id="b"></div>';
  const b = s.d.getElementById('b');
  s.set(b, 0, 0, 40, 40);
  s.style(b, { transform: 'rotate(90deg)' });
  const extras = { boxExtrasOf: () => ({ transformOrigin: { x: 0, y: 0 } }) };
  assert.equal(s.hit(-20, 20, extras).target, b, 'callback origin rotates about corner');
  assert.equal(s.hit(20, 20, extras), null);
  s.style(b, { transform: 'rotate(90deg)', transformOrigin: '50% 50%' });
  assert.equal(s.hit(20, 20, extras).target, b, 'inline origin beats callback origin');
  assert.equal(s.hit(-20, 20, extras), null, 'callback origin must not leak past inline origin');
  s.style(b, { transform: 'rotate(90deg)' });
  assert.throws(
    () => s.hit(20, 20, { boxExtrasOf: () => { throw new Error('extras'); } }),
    (err) => err instanceof Error && err.message === 'extras',
    'throwing extras provider propagates instead of falling back to center origin',
  );
  assert.throws(
    () => s.hit(-20, 20, { boxExtrasOf: () => { throw new Error('extras'); } }),
    (err) => err instanceof Error && err.message === 'extras',
    'throwing extras provider propagates on reverse side too',
  );
  const styles = new Map();
  const h = makeHarness({
    bridge: {
      getStyleOf: (n) => styles.get(n) || null,
      boxExtrasOf: () => ({ transformOrigin: { x: 0, y: 0 } }),
    },
  });
  h.d.body.innerHTML = '<div id="b"></div>';
  const node = h.d.getElementById('b');
  h.setRect(node, rect(0, 0, 40, 40));
  styles.set(node, { transform: 'rotate(90deg)' });
  h.bridge.handleInput(ev('pointermove', -20, 20, { pointerId: 1, timeStamp: 1000 }));
  assert.equal(h.bridge.getState().hovered, node, 'bridge forwards boxExtrasOf into hit tests');
  h.bridge.dispose();
});

test('M618 G5: right pointerdown synthesizes pointerdown -> mousedown -> contextmenu', () => {
  const h = makeHarness();
  h.d.body.innerHTML = '<div id="a"></div>';
  const a = h.d.getElementById('a');
  h.setRect(a, rect(0, 0, 100, 100));
  const log = [];
  for (const type of ['pointerdown', 'mousedown', 'contextmenu', 'pointerup', 'mouseup', 'click']) {
    a.addEventListener(type, (e) => log.push([type, e.target, e.button, e.buttons, e.bubbles, e.cancelable]));
  }
  const ok = h.bridge.handleInput(ev('pointerdown', 10, 10, {
    pointerId: 1, buttons: 2, button: 2, timeStamp: 1000,
  }));
  assert.equal(ok, true);
  assert.deepEqual(log.map((r) => r[0]), ['pointerdown', 'mousedown', 'contextmenu']);
  assert.equal(log[2][1], a);
  assert.equal(log[2][2], 2, 'contextmenu button is 2');
  assert.equal(log[2][3], 2, 'contextmenu buttons mask is 2');
  assert.equal(log[2][4], true);
  assert.equal(log[2][5], true);
  assert.equal(h.bridge.getState().stats.contextmenu, 1);
  assert.equal(h.bridge.getState().stats.pointerdown, 1);
  assert.ok(BRIDGE_INPUT_TYPES.includes('contextmenu'));
  h.bridge.handleInput(ev('pointerup', 10, 10, { pointerId: 1, buttons: 0, button: 2, timeStamp: 1005 }));
  assert.deepEqual(log.map((r) => r[0]), ['pointerdown', 'mousedown', 'contextmenu', 'pointerup', 'mouseup'], 'right release does not click');
  h.bridge.dispose();
});

test('M618 G5: right mousedown synthesizes contextmenu; left/touch do not; prevented down suppresses', () => {
  const h = makeHarness();
  h.d.body.innerHTML = '<div id="a"></div>';
  const a = h.d.getElementById('a');
  h.setRect(a, rect(0, 0, 100, 100));
  const log = [];
  for (const type of ['pointerdown', 'mousedown', 'contextmenu']) {
    a.addEventListener(type, (e) => log.push(type));
  }
  h.bridge.handleInput(ev('mousedown', 10, 10, { button: 2, buttons: 2, timeStamp: 2000 }));
  assert.deepEqual(log, ['mousedown', 'contextmenu'], 'explicit right mousedown synthesizes contextmenu');
  assert.equal(h.bridge.getState().stats.contextmenu, 1);
  log.length = 0;
  h.bridge.handleInput(ev('pointerdown', 10, 10, {
    pointerId: 2, pointerType: 'touch', buttons: 1, button: 0, timeStamp: 2010,
  }));
  assert.deepEqual(log, ['pointerdown'], 'touch pointerdown never synthesizes contextmenu');
  assert.equal(h.bridge.getState().stats.contextmenu, 1);
  log.length = 0;
  h.bridge.handleInput(ev('pointerdown', 10, 10, {
    pointerId: 1, buttons: 1, button: 0, timeStamp: 2020,
  }));
  assert.deepEqual(log, ['pointerdown', 'mousedown'], 'left button never synthesizes contextmenu');
  h.bridge.dispose();

  const h2 = makeHarness();
  h2.d.body.innerHTML = '<div id="a"></div>';
  const a2 = h2.d.getElementById('a');
  h2.setRect(a2, rect(0, 0, 100, 100));
  const log2 = [];
  a2.addEventListener('contextmenu', (e) => log2.push(e.type));
  a2.addEventListener('pointerdown', (e) => e.preventDefault());
  const ok = h2.bridge.handleInput(ev('pointerdown', 10, 10, {
    pointerId: 1, buttons: 2, button: 2, timeStamp: 3000,
  }));
  assert.equal(ok, false, 'prevented pointerdown returns false');
  assert.deepEqual(log2, [], 'prevented right down suppresses contextmenu');
  assert.equal(h2.bridge.getState().stats.contextmenu, 0);
  h2.bridge.dispose();
});

test('M618 G5: direct contextmenu input dispatches new type; unknown types stay ignored', () => {
  const h = makeHarness();
  h.d.body.innerHTML = '<div id="a"></div>';
  const a = h.d.getElementById('a');
  h.setRect(a, rect(0, 0, 100, 100));
  const seen = [];
  a.addEventListener('contextmenu', (e) => seen.push([e.target, e.button, e.bubbles, e.cancelable]));
  assert.equal(h.bridge.handleInput(ev('contextmenu', 10, 10, { button: 2, timeStamp: 4000 })), true);
  assert.deepEqual(seen, [[a, 2, true, true]]);
  assert.equal(h.bridge.getState().stats.contextmenu, 1);
  assert.equal(h.bridge.getState().stats.handled >= 1, true);
  assert.equal(h.bridge.handleInput(ev('dblclick', 10, 10, { timeStamp: 4004 })), false, 'still-unknown types stay ignored');
  h.bridge.dispose();
});

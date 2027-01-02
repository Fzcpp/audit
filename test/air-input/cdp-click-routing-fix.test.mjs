/**
 * M929: native canvas click -> VirtualDocument button routing (pure Node).
 *
 * Root-cause evidence (M920 smoke summary `out/stress-smoke-m920/summary.json`,
 * audit arm s6-mutation-burst): `clicksBeforeWindow=0`, `clicksAfterWindow=7`,
 * `renderedClickCount=4`, `clickLag=0` — the CDP mouse clicks DO reach the audit
 * arm's VirtualDocument `#stress-btn` through BrowserHost.onInput -> air-input
 * bridge. So "the virtual input bridge never receives the CDP click" is not the
 * failure: each latency attempt sees `before` already incremented by that same
 * attempt's click (before=5/6/7 while the window probe read 4), i.e. the runner
 * `Runtime.evaluate` reading `before` lands *after* the CDP mouse events on the
 * busy main thread, so `C:before+1` can never appear (cross-CDP race in
 * tools/air-stress-core/run-stress.mjs `runInputLatencySamples`).
 *
 * These tests pin the bridge side of the contract with the exact production
 * route (real canvas pointer events -> normalizePointerLike(canvasRect) ->
 * bridge) plus the bridge's built-in raw-client coordinate correction:
 *  - BrowserHost-style canvas pointerdown/pointerup (what Chrome emits for a
 *    mouse pressed/released) route to the virtual button and synthesize click;
 *  - raw clientX/clientY into handleInput subtract canvas rect origin, divide
 *    by CSS scale (letterbox / scaled hosts), never multiply by DPR;
 *  - explicit mousedown+mouseup also synthesizes click on the virtual button;
 *  - blank-area clicks hit the background node and never the button.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { createAirInputBridge as createAirInputBridgeCore } from '../../src/air-input/bridge.mjs';
import { normalizePointerLike } from '../../src/air-platform/input-transform.mjs';
import { getHitCore } from './helpers.mjs';
const createAirInputBridge = (options = {}) => createAirInputBridgeCore({ core: getHitCore(), ...options });

const BUTTON_CENTER = Object.freeze({ x: 72, y: 114 });

function makeScene(options = {}) {
  const doc = createVirtualDocument(null);
  const layout = new Map();
  const viewport = options.viewport || { width: 1000, height: 900, dpr: 2 };
  const styles = new Map();
  const getStyleOf = (node) => styles.get(node) || null;
  const bridge = createAirInputBridge({
    doc,
    getLayoutOf: (node) => layout.get(node) || null,
    getStyleOf,
    viewport,
    ...(options.bridge || {}),
  });
  // Mirror the stress fixture: fixed-position #stress-btn (12,96 120x36, z 9999)
  // above a #grid background (12,150 1250x560). The 1280x720 stress viewport
  // clips at the right, but the button sits fully inside it.
  doc.body.innerHTML = '<div id="grid"></div><button id="stress-btn">STRESS</button>';
  const grid = doc.getElementById('grid');
  const btn = doc.getElementById('stress-btn');
  styles.set(grid, { zIndex: '1' });
  styles.set(btn, { zIndex: '9999' });
  layout.set(grid, { x: 12, y: 150, width: 1250, height: 560 });
  layout.set(btn, { x: 12, y: 96, width: 120, height: 36 });

  const log = [];
  const clicks = [];
  btn.addEventListener('pointerdown', (e) => log.push(['btn', 'pointerdown', e.x, e.y]));
  btn.addEventListener('mousedown', (e) => log.push(['btn', 'mousedown', e.x, e.y]));
  btn.addEventListener('pointerup', (e) => log.push(['btn', 'pointerup', e.x, e.y]));
  btn.addEventListener('mouseup', (e) => log.push(['btn', 'mouseup', e.x, e.y]));
  btn.addEventListener('click', (e) => {
    clicks.push(e);
    log.push(['btn', 'click', e.x, e.y]);
  });
  const gridClicks = [];
  grid.addEventListener('click', (e) => {
    gridClicks.push(e);
    log.push(['grid', 'click', e.x, e.y]);
  });
  return { doc, bridge, layout, grid, btn, log, clicks, gridClicks, getStyleOf };
}

/** BrowserHost.onInput look-alike: canvas pointer* listeners -> normalizePointerLike -> platform.onInput. */
function makeHostCanvas(rect, onNormalized) {
  const map = new Map();
  const host = {
    getBoundingClientRect: () => ({ ...rect }),
    addEventListener(type, fn) {
      if (!map.has(type)) map.set(type, []);
      map.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = map.get(type);
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    // BrowserHost subscribes exactly these canvas events (browser-host.mjs CANVAS_INPUT_EVENTS).
    dispatch(type, rawEv) {
      const event = { type, ...rawEv };
      const normalized = normalizePointerLike(event, {
        canvasRect: host.getBoundingClientRect(),
        now: () => 1000,
      });
      if (normalized) onNormalized(normalized);
      return normalized;
    },
    listeners(type) {
      return (map.get(type) || []).length;
    },
  };
  return host;
}

function pointerRaw(type, clientX, clientY, extra = {}) {
  return {
    clientX, clientY, pageX: clientX, pageY: clientY,
    pointerId: 1, pointerType: 'mouse', isPrimary: true,
    button: 0, buttons: type === 'pointerdown' ? 1 : 0,
    timeStamp: type === 'pointerdown' ? 1000 : 1050,
    ...extra,
  };
}

test('M929: BrowserHost-style canvas pointer events with non-zero canvas offset reach virtual #stress-btn and synthesize click (DPR=2)', () => {
  // Host canvas displayed at (30,45) 1000x900 CSS px (the DPR=2 backing store only
  // affects drawing, client coordinates stay CSS px).
  const canvasRect = { left: 30, top: 45, width: 1000, height: 900 };
  const h = makeScene({ viewport: { width: 1000, height: 900, dpr: 2 } });
  const platform = {
    callbacks: [],
    onInput(cb) { this.callbacks.push(cb); return () => {}; },
    getViewport() { return { width: 1000, height: 900, dpr: 2 }; },
  };
  const bridge = createAirInputBridge({
    doc: h.doc,
    platform,
    getLayoutOf: (node) => h.layout.get(node) || null,
    getStyleOf: h.getStyleOf,
    viewport: { width: 1000, height: 900, dpr: 2 },
  });
  assert.equal(bridge.connect(), true);
  const host = makeHostCanvas(canvasRect, (normalized) => {
    for (const cb of platform.callbacks) cb(normalized);
  });
  // BrowserHost.onInput listens on pointer*/wheel only (never mousedown/click).
  for (const t of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'wheel']) host.addEventListener(t, () => {});
  assert.equal(host.listeners('pointerdown'), 1);
  assert.equal(host.listeners('mousedown'), 0);

  const down = host.dispatch('pointerdown', pointerRaw('pointerdown', canvasRect.left + BUTTON_CENTER.x, canvasRect.top + BUTTON_CENTER.y));
  const up = host.dispatch('pointerup', pointerRaw('pointerup', canvasRect.left + BUTTON_CENTER.x, canvasRect.top + BUTTON_CENTER.y));
  assert.equal(down.x, 72);
  assert.equal(down.y, 114);
  assert.equal(up.x, 72);
  assert.equal(up.y, 114);

  assert.deepEqual(h.log.map((l) => `${l[0]}:${l[1]}`), [
    'btn:pointerdown', 'btn:mousedown', 'btn:pointerup', 'btn:mouseup', 'btn:click',
  ]);
  assert.equal(h.clicks.length, 1, 'virtual button receives exactly one synthesized click');
  assert.equal(h.clicks[0].target, h.btn);
  assert.equal(h.clicks[0].x, 72);
  assert.equal(h.clicks[0].y, 114);
  assert.equal(h.gridClicks.length, 0);
  assert.equal(bridge.getState().lastHit.target, h.btn);
  assert.equal(bridge.getState().stats.clicks, 1);
  assert.equal(bridge.getState().stats.suppressedDuplicates, 0);
});

test('M929: BrowserHost canvas offset that would mis-hit without rect correction lands on the button only when offset is applied', () => {
  // Counter-check: with canvas at (30,45), the raw client point (102,159)
  // is inside the button only after subtracting the canvas origin. Treating
  // raw client coords as document coords would be (102,159) -> also inside here,
  // so use a canvas placed so the raw point sits outside the button instead.
  const canvasRect = { left: 200, top: 300, width: 1000, height: 900 };
  const h = makeScene({ viewport: { width: 1000, height: 900, dpr: 2 } });
  const host = makeHostCanvas(canvasRect, (normalized) => h.bridge.handleInput(normalized));
  host.dispatch('pointerdown', pointerRaw('pointerdown', 200 + 72, 300 + 114));
  host.dispatch('pointerup', pointerRaw('pointerup', 200 + 72, 300 + 114));
  assert.equal(h.clicks.length, 1);
  assert.equal(h.clicks[0].target, h.btn);
  assert.equal(h.clicks[0].x, 72);
  assert.equal(h.clicks[0].y, 114);
});

test('M929: explicit mousedown+mouseup with raw clientX/clientY (canvas rect offset + CSS scale) synthesizes click on virtual button', () => {
  // Host canvas drawn at half CSS size (500x450 CSS px) for a 1000x900 logical
  // viewport: 2 logical units per CSS px. DPR 2 must not enter the mapping.
  const canvas = {
    getBoundingClientRect: () => ({ left: 30, top: 45, width: 500, height: 450 }),
  };
  const h = makeScene({
    viewport: { width: 1000, height: 900, dpr: 2 },
    bridge: { canvas },
  });
  // Document point (100,100) inside button (12..132, 96..132):
  // client = origin + doc / scale = (30 + 50, 45 + 50).
  const okDown = h.bridge.handleInput({
    type: 'mousedown', clientX: 80, clientY: 95, button: 0, buttons: 1, timeStamp: 1000,
  });
  const okUp = h.bridge.handleInput({
    type: 'mouseup', clientX: 80, clientY: 95, button: 0, buttons: 0, timeStamp: 1050,
  });
  assert.equal(okDown, true);
  assert.equal(okUp, true);
  assert.deepEqual(h.log.map((l) => `${l[0]}:${l[1]}`), ['btn:mousedown', 'btn:mouseup', 'btn:click']);
  assert.equal(h.clicks.length, 1);
  assert.equal(h.clicks[0].x, 100);
  assert.equal(h.clicks[0].y, 100);
  assert.equal(h.bridge.getState().stats.clicks, 1);
});

test('M929: letterboxed display (viewport 1000x750 inside a 1000x900 CSS rect) scales clientY so the click hits the button', () => {
  // scaleY = 750/900; doc y=114 -> CSS offset 114 / (750/900) = 136.8.
  const canvas = {
    getBoundingClientRect: () => ({ left: 30, top: 45, width: 1000, height: 900 }),
  };
  const h = makeScene({
    viewport: { width: 1000, height: 750, dpr: 1 },
    bridge: { canvas },
  });
  const clientX = 30 + 72;
  const clientY = 45 + (114 * 900) / 750;
  h.bridge.handleInput({ type: 'mousedown', clientX, clientY, button: 0, buttons: 1, timeStamp: 1000 });
  h.bridge.handleInput({ type: 'mouseup', clientX, clientY, button: 0, buttons: 0, timeStamp: 1050 });
  assert.equal(h.clicks.length, 1);
  assert.equal(h.clicks[0].target, h.btn);
  assert.ok(Math.abs(h.clicks[0].x - 72) < 1e-9);
  assert.ok(Math.abs(h.clicks[0].y - 114) < 1e-9);

  // Same raw point without letterbox scaling would land at (72, 136.8) -> still
  // inside the 96..132 button range, so probe a point that crosses the boundary:
  // doc y=130 -> CSS offset 156; unscaled would be y=156 (below the button), scaled -> 130 (inside).
  const h2 = makeScene({
    viewport: { width: 1000, height: 750, dpr: 1 },
    bridge: { canvas },
  });
  const clientY2 = 45 + (130 * 900) / 750;
  h2.bridge.handleInput({ type: 'mousedown', clientX, clientY: clientY2, button: 0, buttons: 1, timeStamp: 1000 });
  h2.bridge.handleInput({ type: 'mouseup', clientX, clientY: clientY2, button: 0, buttons: 0, timeStamp: 1050 });
  assert.equal(h2.clicks.length, 1, 'letterbox scale keeps y=130 inside the button');
  assert.ok(Math.abs(h2.clicks[0].y - 130) < 1e-9);
});

test('M929: blank-area click hits the background node, not the button', () => {
  const canvas = {
    getBoundingClientRect: () => ({ left: 30, top: 45, width: 500, height: 450 }),
  };
  const h = makeScene({
    viewport: { width: 1000, height: 900, dpr: 2 },
    bridge: { canvas },
  });
  // Document point (300,300): inside #grid (12..1262, 150..710), outside #stress-btn.
  const cx = 30 + 150;
  const cy = 45 + 150;
  h.bridge.handleInput({ type: 'mousedown', clientX: cx, clientY: cy, button: 0, buttons: 1, timeStamp: 1000 });
  assert.equal(h.bridge.getState().lastHit.target, h.grid);
  h.bridge.handleInput({ type: 'mouseup', clientX: cx, clientY: cy, button: 0, buttons: 0, timeStamp: 1050 });
  assert.equal(h.clicks.length, 0, 'button must not receive clicks from a blank-area click');
  assert.equal(h.gridClicks.length, 1);
  assert.equal(h.gridClicks[0].target, h.grid);
  assert.equal(h.bridge.getState().stats.clicks, 1);
});

test('M929: a bare forwarded native click input type is not a bridge input; click is synthesized from down/up only', () => {
  const h = makeScene();
  const handled = h.bridge.handleInput({
    type: 'click', clientX: 102, clientY: 159, button: 0, buttons: 0, timeStamp: 1000,
  });
  assert.equal(handled, false);
  assert.equal(h.clicks.length, 0);
  const state = h.bridge.getState();
  assert.equal(state.stats.clicks, 0);
  assert.equal(state.stats.invalid, 0, 'unknown-but-shaped type is ignored, not counted invalid');
});

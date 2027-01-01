/**
 * M1280: air-input bridge pointer coordinates in embedded/scaled hosts.
 *
 * Conventions (verified against existing callers):
 * - Bridge layout rects are document coordinates. HostInputEvent x/y are
 *   already offset-subtracted logical CSS px (air-platform/input-transform).
 * - A raw browser-like event arriving at handleInput with only
 *   clientX/clientY (no x/y) is in the host VIEWPORT (client) space: the
 *   default viewport -> document mapping subtracts the host canvas/container
 *   rect (getBoundingClientRect: left/top) and divides by CSS-to-device
 *   scale. pageX/pageY must never be preferred over clientX/clientY.
 * - Explicit HostInputEvent x/y are already in document space and must NOT
 *   be offset-subtracted again (see pointer.test.mjs: normalized fields).
 * - DPR must not double-scale CSS px: with dpr 2, a clientX of 130 is still
 *   130 CSS px; scaling by the host CSS scale (rect.width / backing width)
 *   is the only permitted division, and only in the client-coordinate path.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { createAirInputBridge as createAirInputBridgeCore } from '../../src/air-input/bridge.mjs';
import { normalizePointerLike } from '../../src/air-platform/input-transform.mjs';
import { getHitCore } from './helpers.mjs';
const createAirInputBridge = (options = {}) => createAirInputBridgeCore({ core: getHitCore(), ...options });

function makeScene(bridgeOptions = {}) {
  const doc = createVirtualDocument(null);
  const layout = new Map();
  const bridge = createAirInputBridge({
    doc,
    getLayoutOf: (node) => layout.get(node) || null,
    viewport: { width: 1000, height: 900, dpr: 2 },
    ...bridgeOptions,
  });
  doc.body.innerHTML = '<div id="btn">Go</div><div id="other">Other</div>';
  const btn = doc.getElementById('btn');
  const other = doc.getElementById('other');
  layout.set(btn, { x: 90, y: 90, width: 40, height: 40 });
  layout.set(other, { x: 300, y: 90, width: 40, height: 40 });
  const seen = [];
  const record = (label) => (e) => seen.push({
    label,
    type: e.type,
    targetId: e.target && e.target.id,
    x: e.x,
    y: e.y,
    clientX: e.clientX,
    clientY: e.clientY,
    pointerId: e.pointerId,
  });
  btn.addEventListener('pointerdown', record('btn'));
  other.addEventListener('pointerdown', record('other'));
  doc.documentElement.addEventListener('pointerdown', record('root'));
  return { doc, bridge, layout, btn, other, seen };
}

function hostRect(overrides = {}) {
  return {
    getBoundingClientRect() {
      return { left: 30, top: 45, width: 1000, height: 900, ...overrides };
    },
  };
}

test('clientX/clientY subtract mock host rect offset: (130,145) - (30,45) hits (100,100)', () => {
  const host = hostRect();
  const { bridge, btn, seen } = makeScene({ canvasRectOf: () => host.getBoundingClientRect() });
  assert.equal(bridge.handleInput({
    type: 'pointerdown',
    clientX: 130,
    clientY: 145,
    pageX: 130,
    pageY: 145,
    pointerId: 1,
    pointerType: 'mouse',
    button: 0,
    buttons: 1,
    timeStamp: 1000,
  }), true);
  const hit = bridge.getState().lastHit;
  assert.equal(hit && hit.target, btn);
  assert.equal(hit.x, 100);
  assert.equal(hit.y, 100);
  const first = seen.find((s) => s.label === 'btn' && s.type === 'pointerdown');
  assert.ok(first, 'btn pointerdown observed');
  assert.equal(first.x, 100);
  assert.equal(first.y, 100);
  assert.equal(first.clientX, 100);
  assert.equal(first.clientY, 100);
  assert.equal(bridge.getState().pointers[0].target, btn);
});

test('pageX/pageY are never preferred over clientX/clientY when both are present', () => {
  const host = hostRect();
  const { bridge, btn, seen } = makeScene({ canvasRectOf: () => host.getBoundingClientRect() });
  // pageX/pageY carry page scroll (e.g. +500 scroll): trusting them would
  // land the same physical click far outside the button. clientX wins.
  bridge.handleInput({
    type: 'pointerdown',
    clientX: 130,
    clientY: 145,
    pageX: 630,
    pageY: 645,
    pointerId: 1,
    pointerType: 'mouse',
    button: 0,
    buttons: 1,
    timeStamp: 1000,
  });
  assert.equal(bridge.getState().lastHit && bridge.getState().lastHit.target, btn);
  assert.equal(seen[0].x, 100);
  assert.equal(seen[0].y, 100);
});

test('dpr does not double-scale CSS client coordinates', () => {
  const host = hostRect();
  const { bridge, btn, seen } = makeScene({ canvasRectOf: () => host.getBoundingClientRect() });
  // viewport dpr is 2 in makeScene. CSS client (130,145) must map to the
  // same (100,100) as dpr 1: DPR only affects backing resolution, and
  // getBoundingClientRect already reports CSS px.
  bridge.handleInput({
    type: 'pointerdown',
    clientX: 130,
    clientY: 145,
    pointerId: 1,
    pointerType: 'mouse',
    button: 0,
    buttons: 1,
    timeStamp: 1000,
  });
  assert.equal(bridge.getState().viewport.dpr, 2);
  assert.equal(bridge.getState().lastHit && bridge.getState().lastHit.target, btn);
  assert.equal(seen[0].x, 100);
  assert.equal(seen[0].y, 100);
});

test('explicit HostInputEvent x/y are document coords and are not offset-subtracted again', () => {
  const host = hostRect();
  const { bridge, btn, seen } = makeScene({ canvasRectOf: () => host.getBoundingClientRect() });
  bridge.handleInput({
    type: 'pointerdown',
    x: 100,
    y: 100,
    clientX: 130,
    clientY: 145,
    pointerId: 1,
    pointerType: 'mouse',
    button: 0,
    buttons: 1,
    timeStamp: 1000,
  });
  assert.equal(bridge.getState().lastHit && bridge.getState().lastHit.target, btn);
  assert.equal(seen[0].x, 100);
  assert.equal(seen[0].y, 100);
});

test('CSS-to-device scale divides client delta when host rect is scaled (client path only)', () => {
  // Host displayed at half size: rect 500x450 CSS px backed by a 1000x900
  // logical viewport, i.e. 2 logical units per CSS px. A click 50 CSS px
  // past the rect origin is 100 logical units in.
  const host = {
    getBoundingClientRect() {
      return { left: 30, top: 45, width: 500, height: 450 };
    },
  };
  const { bridge, btn, seen } = makeScene({
    canvasRectOf: () => host.getBoundingClientRect(),
    viewport: { width: 1000, height: 900, dpr: 2 },
  });
  bridge.handleInput({
    type: 'pointerdown',
    clientX: 80,
    clientY: 95,
    pointerId: 1,
    pointerType: 'mouse',
    button: 0,
    buttons: 1,
    timeStamp: 1000,
  });
  assert.equal(bridge.getState().lastHit && bridge.getState().lastHit.target, btn);
  assert.equal(seen[0].x, 100);
  assert.equal(seen[0].y, 100);
});

test('pageX/pageY-only fallback is treated as document coords when clientX/clientY absent', () => {
  const { bridge, btn, seen } = makeScene();
  bridge.handleInput({
    type: 'pointerdown',
    pageX: 100,
    pageY: 100,
    pointerId: 1,
    pointerType: 'mouse',
    button: 0,
    buttons: 1,
    timeStamp: 1000,
  });
  assert.equal(bridge.getState().lastHit && bridge.getState().lastHit.target, btn);
  assert.equal(seen[0].x, 100);
  assert.equal(seen[0].y, 100);
});

test('touch changedTouches clientX path subtracts host rect offset', () => {
  const host = hostRect();
  const { bridge, btn, seen } = makeScene({ canvasRectOf: () => host.getBoundingClientRect() });
  bridge.handleInput({
    type: 'touchstart',
    changedTouches: [{ identifier: 5, clientX: 130, clientY: 145 }],
    timeStamp: 1000,
  });
  assert.equal(bridge.getState().lastHit && bridge.getState().lastHit.target, btn);
  assert.equal(seen[0].x, 100);
  assert.equal(seen[0].y, 100);
});

// P2 (rev round 1): rect correction must be per-axis. An explicit x/y axis is a
// document coordinate and passes through unchanged even when the other axis
// came from clientX/clientY; whole-pair correction corrupted it (rect
// {left:30, top:45}): {x:100, clientY:145} dispatched (70,100) and
// {clientX:130, y:100} dispatched (100,55) instead of (100,100) both.
test('mixed-axis event keeps explicit x while correcting clientY', () => {
  const host = hostRect();
  const { bridge, btn, seen } = makeScene({ canvasRectOf: () => host.getBoundingClientRect() });
  bridge.handleInput({
    type: 'pointerdown',
    x: 100,
    clientY: 145,
    pointerId: 1,
    pointerType: 'mouse',
    button: 0,
    buttons: 1,
    timeStamp: 1000,
  });
  assert.equal(bridge.getState().lastHit && bridge.getState().lastHit.target, btn);
  assert.equal(seen[0].x, 100);
  assert.equal(seen[0].y, 100);
});

test('mixed-axis event keeps explicit y while correcting clientX', () => {
  const host = hostRect();
  const { bridge, btn, seen } = makeScene({ canvasRectOf: () => host.getBoundingClientRect() });
  bridge.handleInput({
    type: 'pointerdown',
    clientX: 130,
    y: 100,
    pointerId: 1,
    pointerType: 'mouse',
    button: 0,
    buttons: 1,
    timeStamp: 1000,
  });
  assert.equal(bridge.getState().lastHit && bridge.getState().lastHit.target, btn);
  assert.equal(seen[0].x, 100);
  assert.equal(seen[0].y, 100);
});

// P2 context: air-platform mapTouchItem emits {clientX: cx, x: cx-left} on
// every touch item, i.e. already offset-subtracted x/y alongside raw client
// coords. Routed through the bridge with a rect source, the normalized x/y
// must win (no second subtraction). Normalize with the real platform mapper
// so this locks the shape the bridge actually receives.
test('platform-normalized touch (x/y + raw clientX) is not re-offset by the bridge', () => {
  const host = hostRect();
  const { bridge, btn, seen } = makeScene({ canvasRectOf: () => host.getBoundingClientRect() });
  const normalized = normalizePointerLike({
    type: 'touchstart',
    changedTouches: [{ identifier: 5, clientX: 130, clientY: 145 }],
    timeStamp: 1000,
  }, { canvasRect: { left: 30, top: 45, width: 1000, height: 900 } });
  assert.ok(normalized, 'platform normalized the raw touch');
  assert.equal(normalized.x, 100);
  assert.equal(normalized.y, 100);
  assert.equal(normalized.changedTouches[0].x, 100);
  assert.equal(normalized.changedTouches[0].clientX, 130);
  bridge.handleInput(normalized);
  assert.equal(bridge.getState().lastHit && bridge.getState().lastHit.target, btn);
  assert.equal(seen[0].x, 100);
  assert.equal(seen[0].y, 100);
});

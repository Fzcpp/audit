// M1 public-interaction harness (pure Node, no browser).
// Evidence layering 【代码实证】:
// - Slot/style/state/scroll geometry go through the real mountIR prototype
//   MountDrawPlan (prototypes/mountir/draw-plan.mjs) + src/runtime slots.
// - Scrolling goes through the real ScrollCoordinator (src/scroll-controller).
//   The coordinator is the single G0 writer (applyToTargets via model target
//   handles, viewport at screen origin 0). The harness then re-projects the
//   applied origin into the draw plan through translateComponent (the same
//   public path mountIR.mjs scroll uses), so getLogicalBoxes is the proof.
//   Invariant: the coordinator target base must equal the mountIR origin
//   (viewportRect 0,0 + local == mount x/y), and nobody may pre-write the
//   handle's G0 offset before registration — that trips the coordinator's
//   drift-repair on every commit.
// - Pointer routing goes through the real createPointerRouter
//   (src/event-geometry/pointer-routing.mjs) with a DOM-shell tree built here.
// - Focus/keyboard: mountIR has no focus model (checked in mountIR.mjs /
//   draw-plan.mjs), so this layer is an explicit host-side controller over the
//   same shells. It is labeled host-harness, never claimed as mountIR core.

import { createRuntime } from '../../src/runtime/slots-update.mjs';
import { normalizeBundle } from '../../prototypes/mountir/template-compiler.mjs';
import { MountDrawPlan } from '../../prototypes/mountir/draw-plan.mjs';
import { createFallbackGlyphMetrics } from '../../prototypes/mountir/text-atlas.mjs';
import { createPointerRouter } from '../../src/event-geometry/pointer-routing.mjs';
import { createScrollCoordinator } from '../../src/scroll-controller/controller.mjs';
import {
  buildInteractionBundle,
  buildInteractionInstances,
  CARD_W,
  CARD_H,
  ROW_PITCH,
  COLS,
} from './fixtures.mjs';

export const INTERACTION_VIEWPORT = Object.freeze({ x: 0, y: 0, w: 390, h: 844 });
export const INTERACTION_CONTENT = Object.freeze({ w: 390, h: 1600 });

function makeShell(tagName, id, opts = {}) {
  const listeners = new Map();
  const node = {
    tagName,
    nodeType: 1,
    id,
    attrs: {},
    style: opts.style ? { ...opts.style } : {},
    parentElement: null,
    children: [],
    isConnected: true,
    inert: Boolean(opts.inert),
    disabled: Boolean(opts.disabled),
    tabIndex: opts.tabIndex !== undefined ? opts.tabIndex : -1,
    setAttribute(name, value = '') {
      this.attrs[name] = String(value);
      if (name === 'inert') this.inert = true;
      if (name === 'disabled') this.disabled = true;
    },
    removeAttribute(name) {
      delete this.attrs[name];
      if (name === 'inert') this.inert = false;
      if (name === 'disabled') this.disabled = false;
    },
    hasAttribute(name) {
      return name in this.attrs;
    },
    getAttribute(name) {
      return name in this.attrs ? this.attrs[name] : null;
    },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push({ handler, capture: false, once: false, removed: false });
    },
    removeEventListener(type, handler) {
      const list = listeners.get(type) || [];
      for (const rec of list) if (rec.handler === handler) rec.removed = true;
    },
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement || cur.logicalParent || null;
      }
      return false;
    },
    get _listeners() { return listeners; },
    ...opts.extra,
  };
  return node;
}

function connect(parent, child) {
  child.parentElement = parent;
  parent.children.push(child);
  return child;
}

function dispatchDomEvent(target, eventObj) {
  const chain = [];
  let cur = target;
  while (cur) { chain.push(cur); cur = cur.parentElement || cur.logicalParent || null; }
  const bubble = eventObj.bubbles !== false;
  const order = bubble ? chain : [target];
  for (const node of order) {
    eventObj.currentTarget = node;
    const listeners = node._listeners ? (node._listeners.get(eventObj.type) || []).slice() : [];
    for (const rec of listeners) {
      if (rec.removed || typeof rec.handler !== 'function') continue;
      rec.handler.call(node, eventObj);
      if (eventObj.immediatePropagationStopped) break;
    }
    const onHandler = node[`on${eventObj.type}`];
    if (typeof onHandler === 'function' && !eventObj.immediatePropagationStopped) {
      onHandler.call(node, eventObj);
    }
    if (!bubble || eventObj.propagationStopped || eventObj.cancelBubble || eventObj.immediatePropagationStopped) break;
  }
  eventObj.currentTarget = null;
  return !eventObj.defaultPrevented;
}

// Host-side focus/keyboard controller (see header layering note).
// Focusable = interactive-tag shell or tabIndex >= 0, visible, not disabled,
// not inert, pointer-events not none. Tab / Shift+Tab cycle in document
// order with wrap-around. Enter/Space on the focused shell synthesizes a
// click through the router; Escape blurs.
export function createFocusController({ shells, router, onActivate }) {
  const order = shells.slice();
  let focused = null;
  const log = [];

  function isFocusable(node) {
    if (!node) return false;
    if (node.disabled === true || node.inert === true) return false;
    if (node.style && node.style.pointerEvents === 'none') return false;
    if (node.attrs && 'hidden' in node.attrs) return false;
    const interactive = ['BUTTON', 'A', 'INPUT', 'SELECT', 'TEXTAREA'].includes(node.tagName);
    return interactive || (typeof node.tabIndex === 'number' && node.tabIndex >= 0);
  }

  function focusables() {
    return order.filter(isFocusable);
  }

  function focus(node) {
    if (!isFocusable(node)) return false;
    const prev = focused;
    focused = node;
    log.push({ type: 'focus', id: node.id, prevId: prev ? prev.id : null });
    return true;
  }

  function blur() {
    if (!focused) return false;
    log.push({ type: 'blur', id: focused.id });
    focused = null;
    return true;
  }

  function move(delta) {
    const list = focusables();
    if (list.length === 0) return null;
    let idx = focused ? list.indexOf(focused) : -1;
    if (idx === -1) idx = delta > 0 ? -1 : 0;
    const next = list[(idx + delta + list.length) % list.length];
    focus(next);
    return next;
  }

  function keyDown(key, opts = {}) {
    if (key === 'Tab') {
      const next = move(opts.shiftKey ? -1 : 1);
      return { handled: Boolean(next), focusedId: next ? next.id : null };
    }
    if ((key === 'Enter' || key === ' ') && focused) {
      const res = router.handleEvent({
        type: 'click',
        pointerId: 1,
        pointerType: 'mouse',
        clientX: opts.clientX || 0,
        clientY: opts.clientY || 0,
        targetShell: focused,
        timeStamp: opts.timeStamp || 0,
        needsHitTest: false,
      });
      if (typeof onActivate === 'function') onActivate(focused, res);
      log.push({ type: 'activate', id: focused.id, key, dispatched: res.dispatched });
      return { handled: res.dispatched, focusedId: focused.id, click: res };
    }
    if (key === 'Escape') {
      const had = Boolean(focused);
      blur();
      return { handled: had, focusedId: null };
    }
    return { handled: false, focusedId: focused ? focused.id : null };
  }

  return {
    focus,
    blur,
    move,
    keyDown,
    focusables,
    isFocusable,
    get focused() { return focused; },
    get focusedId() { return focused ? focused.id : null; },
    log,
  };
}

export function buildHarnessShells() {
  const root = makeShell('DIV', 'interaction-root');
  const viewport = connect(root, makeShell('DIV', 'deck-viewport'));
  const shellEl = connect(root, makeShell('BUTTON', 'shell', { tabIndex: 0 }));
  const cardShells = [];
  for (let i = 0; i < 22; i += 1) {
    const btn = connect(viewport, makeShell('BUTTON', `card-${i}`, {
      tabIndex: 0,
      extra: { instanceId: `card-${i}` },
    }));
    const art = connect(btn, makeShell('DIV', `card-${i}-art`, {
      extra: { instanceId: `card-${i}-art`, logicalParent: btn },
    }));
    cardShells.push({ button: btn, art });
  }
  const handShells = [];
  for (let i = 0; i < 5; i += 1) {
    const btn = connect(root, makeShell('BUTTON', `hand-${i}`, {
      tabIndex: 0,
      extra: { instanceId: `hand-${i}` },
    }));
    handShells.push(btn);
  }
  const inertBtn = connect(root, makeShell('BUTTON', 'inert-btn', { inert: true, tabIndex: 0 }));
  const disabledBtn = connect(root, makeShell('BUTTON', 'disabled-btn', { disabled: true, tabIndex: 0 }));
  const peNoneBtn = connect(root, makeShell('BUTTON', 'pe-none-btn', {
    tabIndex: 0,
    style: { pointerEvents: 'none' },
  }));
  const plainDiv = connect(root, makeShell('DIV', 'plain-div', { tabIndex: -1 }));

  const documentOrder = [
    shellEl,
    inertBtn,
    disabledBtn,
    peNoneBtn,
    plainDiv,
    ...cardShells.map((c) => c.button),
    ...handShells,
  ];

  return { root, viewport, shellEl, cardShells, handShells, inertBtn, disabledBtn, peNoneBtn, plainDiv, documentOrder };
}

export function createInteractionHarness() {
  const glyphMetrics = createFallbackGlyphMetrics();
  const bundle = normalizeBundle(buildInteractionBundle());
  const runtime = createRuntime({
    advanceProvider: (text, ctx) => ctx.view.f32[ctx.slot.fieldIndex],
  });
  const plan = new MountDrawPlan({ bundle, runtime, glyphMetrics, capacity: 8192 });

  const instances = buildInteractionInstances();
  const byKey = new Map(instances.map((it) => [it.key, it]));
  plan.mount(instances);
  plan.flushUploads();

  const shells = buildHarnessShells();
  const clickLog = [];
  const activationLog = [];
  for (const shell of shells.documentOrder) {
    shell.addEventListener('click', (e) => {
      clickLog.push({ id: shell.id, targetId: e.target && e.target.id, type: e.type });
    });
  }

  const guard = {
    metricsRev: runtime.g0Defaults.metricsRev,
    rootPx: runtime.g0Defaults.rootPx,
    widthChanged: false,
    advancesChanged: false,
  };

  const shifts = [];
  const scrollEvents = [];
  const coordinator = createScrollCoordinator({
    containerId: 'm1-interactions-deck',
    viewportRect: { ...INTERACTION_VIEWPORT },
    contentSize: { ...INTERACTION_CONTENT },
    onOriginShift: (payload) => {
      shifts.push(payload);
      // Re-project absolute G0 origins into the draw plan (mountIR scroll path).
      // Coordinator already wrote the same absolute offset to the handle; the
      // draw plan's own translation table is what getLogicalBoxes reads.
      for (const item of payload.items) {
        const key = item.key;
        if (!plan.handlesByKey.has(key)) continue;
        const g0 = runtime.store.getG0State(plan.handlesByKey.get(key).handle);
        plan.translateComponent(key, g0.offsetX, g0.offsetY, guard);
      }
    },
    onScrollEvent: (event) => {
      scrollEvents.push({ scrollTop: event.scrollTop, scrollLeft: event.scrollLeft });
    },
  });

  for (let i = 0; i < 22; i += 1) {
    const key = `card-${i}`;
    const inst = byKey.get(key);
    const handle = plan.handlesByKey.get(key).handle;
    coordinator.registerChild(key, {
      localX: inst.x,
      localY: inst.y,
      width: CARD_W,
      height: CARD_H,
      depth: i,
      handle,
      guard,
    });
  }
  coordinator.registerChild('shell', { localX: 0, localY: 0, width: 390, height: 86, depth: -1, fixedInScroll: true });

  // Hit test over current logical boxes: topmost = last painted box covering
  // the point. Boxes come from the real draw plan, so scrolling changes hits.
  function hitTest(x, y) {
    const boxes = plan.getLogicalBoxes();
    let best = null;
    for (const box of boxes) {
      const [x0, y0, x1, y1] = box.rect;
      if (x >= x0 && x <= x1 && y >= y0 && y <= y1) best = box;
    }
    if (!best) return null;
    if (best.componentKey.startsWith('card-')) {
      const entry = shells.cardShells[Number(best.componentKey.slice(5))];
      return entry ? entry.art : null;
    }
    if (best.componentKey === 'shell') return shells.shellEl;
    if (best.componentKey.startsWith('hand-')) {
      return shells.handShells[Number(best.componentKey.slice(5))] || null;
    }
    if (best.componentKey === 'shell') return shells.shellEl;
    return null;
  }

  const router = createPointerRouter({
    hitTest,
    getInstance: (ref) => {
      if (typeof ref === 'string') {
        const entry = shells.cardShells.find((c) => c.button.id === ref || c.art.id === ref)
          || shells.handShells.find((s) => s.id === ref);
        if (entry) return { instanceId: ref, shell: entry.button || entry };
        if (ref === 'shell') return { instanceId: 'shell', shell: shells.shellEl };
        return null;
      }
      if (ref && typeof ref === 'object') {
        if (ref.id === 'shell') return { instanceId: 'shell', shell: shells.shellEl };
        const entry = shells.cardShells.find((c) => c.button === ref || c.art === ref);
        if (entry) return { instanceId: entry.button.id, shell: entry.button };
        const hand = shells.handShells.find((s) => s === ref);
        if (hand) return { instanceId: hand.id, shell: hand };
      }
      return null;
    },
    dispatchDomEvent,
  });

  const focusController = createFocusController({
    shells: shells.documentOrder,
    router,
    onActivate: (node, res) => activationLog.push({ id: node.id, dispatched: res.dispatched }),
  });

  let stamp = 1000;
  function nextStamp() { stamp += 16; return stamp; }

  function setScrollTop(value) {
    coordinator.scrollTop = value;
    return coordinator.model.scrollTop;
  }

  function commitScroll() {
    const before = shifts.length;
    const summary = coordinator.commit();
    coordinator.flushFrame();
    return {
      summary,
      shiftCount: shifts.length - before,
      lastShift: shifts.length > 0 ? shifts[shifts.length - 1] : null,
      scrollEvents: scrollEvents.slice(),
    };
  }

  function cardBodyRect(key) {
    const boxes = plan.getLogicalBoxes(key);
    const body = boxes.find((b) => b.primMode === 2);
    if (!body) throw new Error(`cardBodyRect: no gradient body box for ${key}`);
    return body.rect.slice();
  }

  function clickAt(x, y, opts = {}) {
    return router.handleEvent({
      type: 'click',
      pointerId: opts.pointerId !== undefined ? opts.pointerId : 1,
      pointerType: opts.pointerType || 'mouse',
      clientX: x,
      clientY: y,
      targetShell: opts.targetShell || shells.viewport,
      timeStamp: opts.timeStamp !== undefined ? opts.timeStamp : nextStamp(),
    });
  }

  function pointerSequence(x1, y1, x2, y2, opts = {}) {
    const base = opts.timeStamp !== undefined ? opts.timeStamp : nextStamp();
    const down = router.handleEvent({
      type: 'pointerdown', pointerId: 1, pointerType: opts.pointerType || 'mouse',
      clientX: x1, clientY: y1, targetShell: shells.viewport, timeStamp: base,
    });
    const move = router.handleEvent({
      type: 'pointermove', pointerId: 1, pointerType: opts.pointerType || 'mouse',
      clientX: x2, clientY: y2, targetShell: shells.viewport, timeStamp: base + 8,
    });
    const up = router.handleEvent({
      type: 'pointerup', pointerId: 1, pointerType: opts.pointerType || 'mouse',
      clientX: x2, clientY: y2, targetShell: shells.viewport, timeStamp: base + 16,
    });
    return { down, move, up };
  }

  function dispose() {
    coordinator.destroy();
  }

  return {
    plan,
    runtime,
    bundle,
    glyphMetrics,
    coordinator,
    router,
    focusController,
    shells,
    shifts,
    scrollEvents,
    clickLog,
    activationLog,
    instancesByKey: byKey,
    guard,
    setScrollTop,
    commitScroll,
    cardBodyRect,
    clickAt,
    pointerSequence,
    hitTest,
    nextStamp,
    dispose,
    COLS,
    ROW_PITCH,
  };
}

export function rectsIntersect(rect, viewport) {
  const [x0, y0, x1, y1] = rect;
  const vx = viewport.x;
  const vy = viewport.y;
  const vw = viewport.w !== undefined ? viewport.w : viewport.width;
  const vh = viewport.h !== undefined ? viewport.h : viewport.height;
  return x0 < vx + vw && x1 > vx && y0 < vy + vh && y1 > vy;
}

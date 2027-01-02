// M864 WHEELANCHOR: bridge wheel/scrollIntoView content extent math must anchor
// M831-translated descendant rects back into the unscrolled content coordinate
// system (unscrolled bottom = (rect.y - container.y) + rect.height + scrollTop),
// so repeated wheel ticks accumulate monotonically to the true max scroll and a
// fixed subtree or a sticky element never inflates the range.
import test from 'node:test';
import assert from 'node:assert/strict';
import '../air-layout/wasm-default.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { createAirInputBridge as createAirInputBridgeCore } from '../../src/air-input/bridge.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { createLayoutFeedback } from '../../src/air-web-boot/layout.mjs';
import { encodeStyleRecordV2, STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { getHitCore } from './helpers.mjs';
import { readFileSync } from 'node:fs';
import {
  createInlineCoreAdapter,
  setInlineCoreAdapterProvider,
  getInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const createAirInputBridge = (options = {}) => createAirInputBridgeCore({ core: getHitCore(), ...options });

const INLINE_ADAPTER = createInlineCoreAdapter((() => {
  const bytes = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  return { exports: instance.exports, memory: instance.exports.memory };
})());
let priorInlineProvider = null;
test.before(() => {
  priorInlineProvider = getInlineCoreAdapterProvider();
  setInlineCoreAdapterProvider(INLINE_ADAPTER);
});
test.after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
});

// M831 simulation: writing scrollTop/scrollLeft on an overflow-clipping element
// shifts every non-fixed descendant layout rect by -scrollTop/-scrollLeft (the
// scroller's own border box stays put), exactly like rust-layout.mjs step 15b.
// Fixed subtrees are never shifted; sticky top:0 elements are clamped to the
// scroller top while their flow siblings keep moving.
function createM831Layout() {
  const staticRects = new Map();
  const rects = (node) => staticRects.get(node) || null;
  const isFixed = (node) => {
    const words = node && node.styleRecordV2 ? new Uint32Array(node.styleRecordV2) : null;
    return !!words && (words[STYLE_V2_WORD.POSITION] >>> 0) === 4;
  };
  const isSticky = (node) => {
    const words = node && node.styleRecordV2 ? new Uint32Array(node.styleRecordV2) : null;
    return !!words && (words[STYLE_V2_WORD.POSITION] >>> 0) === 5;
  };
  const clips = (node) => {
    const words = node && node.styleRecordV2 ? new Uint32Array(node.styleRecordV2) : null;
    if (!words) return false;
    const ox = words[STYLE_V2_WORD.OVERFLOW_X] >>> 0;
    const oy = words[STYLE_V2_WORD.OVERFLOW_Y] >>> 0;
    const ov = words[STYLE_V2_WORD.OVERFLOW] >>> 0;
    const x = ox || ov;
    const y = oy || ov;
    return (x !== 0 && x !== 1) || (y !== 0 && y !== 1);
  };
  const scrollOf = (node, axis) => {
    try {
      const v = Number(axis === 'x' ? node.scrollLeft : node.scrollTop);
      return Number.isFinite(v) ? v : 0;
    } catch { return 0; }
  };
  return {
    staticRects,
    set(node, r) { staticRects.set(node, r); return node; },
    layoutOf(node) {
      const base = rects(node);
      if (!base) return null;
      if (isFixed(node)) return { ...base };
      // Fixed ancestors freeze their whole subtree (rust-layout fixedFlags).
      for (let cur = node.parentNode; cur && typeof cur === 'object'; cur = cur.parentNode) {
        if (cur.nodeType !== 1) break;
        if (isFixed(cur)) return { ...base };
      }
      let sx = 0;
      let sy = 0;
      let stickyDy = 0;
      for (let cur = node.parentNode; cur && typeof cur === 'object'; cur = cur.parentNode) {
        if (cur.nodeType !== 1) break;
        if (clips(cur)) {
          sx += scrollOf(cur, 'x');
          sy += scrollOf(cur, 'y');
          if (isSticky(node)) {
            const c = rects(cur);
            const words = new Uint32Array(node.styleRecordV2);
            const topUnit = words[STYLE_V2_WORD.TOP_UNIT] >>> 0;
            const topVal = words[STYLE_V2_WORD.TOP_VALUE] >>> 0;
            const hasTopPx = topUnit === 1; // STYLE_V2_UNIT.px
            if (hasTopPx && c) {
              const inset = new Float32Array(new Uint32Array([topVal]).buffer)[0];
              const stickY = c.y + inset;
              const flowY = base.y - sy;
              if (flowY < stickY) stickyDy = stickY - flowY;
            }
          }
          if (isSticky(node)) break;
        }
      }
      return {
        x: base.x - sx,
        y: base.y - sy + stickyDy,
        width: base.width,
        height: base.height,
      };
    },
  };
}

function style(node, fields) {
  node.styleRecordV2 = encodeStyleRecordV2(fields);
  return node;
}

function wheel(target, extra = {}) {
  return { type: 'wheel', target, deltaX: 0, deltaY: 0, deltaMode: 0, timeStamp: 1000, ...extra };
}

function scrollScene({ scrollerStyle, children }) {
  const doc = createVirtualDocument();
  const root = doc.documentElement || doc.body;
  const scroller = doc.createElement('div');
  style(scroller, { display: 'block', width: 200, height: 100, overflowX: 'auto', overflowY: 'auto', ...scrollerStyle });
  root.appendChild(scroller);
  const layout = createM831Layout();
  layout.set(root, { x: 0, y: 0, width: 800, height: 600 });
  layout.set(scroller, { x: 0, y: 0, width: 200, height: 100 });
  const items = [];
  for (const spec of children) {
    const el = doc.createElement('div');
    style(el, { display: 'block', width: 300, height: 50, ...(spec.style || {}) });
    scroller.appendChild(el);
    layout.set(el, spec.rect);
    items.push(el);
  }
  const bridge = createAirInputBridge({
    doc,
    getLayoutOf: (n) => layout.layoutOf(n),
    viewport: { width: 800, height: 600, dpr: 1 },
  });
  return { doc, scroller, items, layout, bridge };
}

function listChildren(count, height = 50) {
  const out = [];
  for (let i = 0; i < count; i += 1) out.push({ rect: { x: 0, y: i * height, width: 300, height } });
  return out;
}

test('M864 wheel: repeated deltaY=100 from 0 reaches true max monotonically and stays (no oscillation)', () => {
  // 10 items x 50 = 500 content, 100 client -> true max scrollTop 400.
  const { scroller, bridge } = scrollScene({ children: listChildren(10) });
  try {
    const seen = [];
    for (let i = 0; i < 8; i += 1) {
      assert.equal(bridge.handleInput(wheel(scroller, { deltaY: 100, timeStamp: 10 + i })), true);
      seen.push(scroller.scrollTop);
    }
    assert.deepEqual(seen, [100, 200, 300, 400, 400, 400, 400, 400],
      `monotonic to true max 400 then clamped (got ${seen.join(',')})`);
    for (let i = 1; i < seen.length; i += 1) assert.ok(seen[i] >= seen[i - 1], 'never scrolls back while wheeling down');

    // Reverse wheels return exactly to 0 and stay.
    const back = [];
    for (let i = 0; i < 8; i += 1) {
      assert.equal(bridge.handleInput(wheel(scroller, { deltaY: -100, timeStamp: 100 + i })), true);
      back.push(scroller.scrollTop);
    }
    assert.deepEqual(back, [300, 200, 100, 0, 0, 0, 0, 0], `reverse wheel returns exactly to 0 (got ${back.join(',')})`);
  } finally {
    bridge.dispose();
  }
});

test('M864 wheel: arbitrary deltas accumulate to the same true max without shrinking (37px steps)', () => {
  const { scroller, bridge } = scrollScene({ children: listChildren(10) });
  try {
    const seen = [];
    for (let i = 0; i < 14; i += 1) {
      bridge.handleInput(wheel(scroller, { deltaY: 37, timeStamp: 10 + i }));
      seen.push(scroller.scrollTop);
    }
    assert.deepEqual(seen, [37, 74, 111, 148, 185, 222, 259, 296, 333, 370, 400, 400, 400, 400]);
    for (let i = 1; i < seen.length; i += 1) assert.ok(seen[i] >= seen[i - 1], 'monotonic non-decreasing max');
  } finally {
    bridge.dispose();
  }
});

test('M864 wheel: horizontal scrollLeft uses the same unscrolled extent anchor', () => {
  const { scroller, bridge } = scrollScene({
    scrollerStyle: { overflowX: 'auto', overflowY: 'hidden' },
    children: [{ rect: { x: 0, y: 0, width: 500, height: 50 } }],
  });
  try {
    // content width 500, client 200 -> true max scrollLeft 300.
    const seen = [];
    for (let i = 0; i < 5; i += 1) {
      assert.equal(bridge.handleInput(wheel(scroller, { deltaX: 100, timeStamp: 10 + i })), true);
      seen.push(scroller.scrollLeft);
    }
    assert.deepEqual(seen, [100, 200, 300, 300, 300]);
    for (let i = 0; i < 4; i += 1) {
      bridge.handleInput(wheel(scroller, { deltaX: -100, timeStamp: 50 + i }));
    }
    assert.equal(scroller.scrollLeft, 0, 'returns to exact left edge');
  } finally {
    bridge.dispose();
  }
});

test('M864 wheel: nested scrollers consume inner to true max then propagate leftover monotonically', () => {
  const doc = createVirtualDocument();
  const root = doc.documentElement || doc.body;
  const layout = createM831Layout();
  const outer = doc.createElement('div');
  style(outer, { display: 'block', width: 200, height: 100, overflowX: 'auto', overflowY: 'auto' });
  root.appendChild(outer);
  const inner = doc.createElement('div');
  style(inner, { display: 'block', width: 150, height: 80, overflowX: 'auto', overflowY: 'auto' });
  outer.appendChild(inner);
  const item = doc.createElement('div');
  style(item, { display: 'block', width: 50, height: 300 });
  inner.appendChild(item);
  layout.set(root, { x: 0, y: 0, width: 800, height: 600 });
  layout.set(outer, { x: 0, y: 0, width: 200, height: 100 });
  layout.set(inner, { x: 10, y: 10, width: 150, height: 80 });
  layout.set(item, { x: 20, y: 20, width: 50, height: 300 });
  const bridge = createAirInputBridge({
    doc,
    getLayoutOf: (n) => layout.layoutOf(n),
    viewport: { width: 800, height: 600, dpr: 1 },
  });
  try {
    // inner: content bottom 320 relative inner.y 10 -> extent 310, client 80 -> max 230.
    // outer: descendant static bottom 320, client 100 -> max 220.
    const trace = [];
    for (let i = 0; i < 10; i += 1) {
      bridge.handleInput(wheel(item, { deltaY: 100, timeStamp: 10 + i }));
      trace.push([inner.scrollTop, outer.scrollTop]);
    }
    assert.deepEqual(trace, [
      [100, 0], [200, 0], [230, 70], [230, 170], [230, 220],
      [230, 220], [230, 220], [230, 220], [230, 220], [230, 220],
    ]);
    for (let i = 1; i < trace.length; i += 1) {
      assert.ok(trace[i][0] >= trace[i - 1][0] && trace[i][1] >= trace[i - 1][1], 'both scrollers monotonic non-decreasing');
    }
  } finally {
    bridge.dispose();
  }
});

test('M864 overflow semantics: auto/scroll wheel-scroll; hidden is programmatic only; visible/clip never scroll', () => {
  const wheelExpected = {
    'overflow:auto': 100,
    'overflow:scroll': 100,
    'overflow-y:auto': 100,
    'overflow:hidden': 0,
    'overflow:visible': 0,
    'overflow:clip': 0,
  };
  for (const [label, expected] of Object.entries(wheelExpected)) {
    const fields = {};
    if (label === 'overflow:auto' || label === 'overflow:scroll') { fields.overflowX = label.split(':')[1]; fields.overflowY = label.split(':')[1]; }
    else if (label === 'overflow-y:auto') { fields.overflowY = 'auto'; }
    else { fields.overflowX = label.split(':')[1]; fields.overflowY = label.split(':')[1]; }
    const { scroller, bridge } = scrollScene({ scrollerStyle: fields, children: listChildren(6) });
    try {
      bridge.handleInput(wheel(scroller, { deltaY: 100, timeStamp: 1 }));
      assert.equal(scroller.scrollTop, expected, label);
    } finally {
      bridge.dispose();
    }
  }
});

test('M864 scrollIntoView: Tab focus with M831-translated rects uses the same anchored math', () => {
  const doc = createVirtualDocument();
  const root = doc.documentElement || doc.body;
  const layout = createM831Layout();
  const sc = doc.createElement('div');
  style(sc, { display: 'block', width: 200, height: 100, overflowX: 'auto', overflowY: 'auto' });
  root.appendChild(sc);
  layout.set(root, { x: 0, y: 0, width: 800, height: 600 });
  layout.set(sc, { x: 0, y: 0, width: 200, height: 100 });
  const specs = [
    ['a', 10, 10], ['b', 150, 150], ['c', 300, 300], ['dd', 450, 450],
  ];
  const buttons = {};
  for (const [id, x, y] of specs) {
    const b = doc.createElement('button');
    b.id = id;
    b.textContent = id;
    style(b, { display: 'inline-block', width: 50, height: 30 });
    sc.appendChild(b);
    layout.set(b, { x, y, width: 50, height: 30 });
    buttons[id] = b;
  }
  const bridge = createAirInputBridge({
    doc,
    getLayoutOf: (n) => layout.layoutOf(n),
    viewport: { width: 800, height: 600, dpr: 1 },
  });
  try {
    const tab = (shiftKey, t) => bridge.handleInput({ type: 'keydown', key: 'Tab', shiftKey, timeStamp: t });
    tab(false, 1000);
    assert.equal(doc.activeElement, buttons.a);
    assert.equal(sc.scrollTop, 0, 'a already visible');
    tab(false, 1010);
    assert.equal(doc.activeElement, buttons.b);
    assert.equal(sc.scrollTop, 80, 'b bottom 180 - 100');
    tab(false, 1020);
    assert.equal(doc.activeElement, buttons.c);
    assert.equal(sc.scrollTop, 230, 'c bottom 330 - 100');
    tab(false, 1030);
    assert.equal(doc.activeElement, buttons.dd);
    assert.equal(sc.scrollTop, 380, 'dd bottom 480 - 100');
    // Reverse Tab keeps the same anchored content coordinates (max never shrinks).
    tab(true, 1040);
    assert.equal(doc.activeElement, buttons.c);
    assert.equal(sc.scrollTop, 300, 'c contentTop 300 aligns to window start');
    tab(true, 1050);
    assert.equal(doc.activeElement, buttons.b);
    assert.equal(sc.scrollTop, 150, 'b contentTop 150 becomes the offset');
    tab(true, 1060);
    assert.equal(doc.activeElement, buttons.a);
    assert.equal(sc.scrollTop, 10, 'a contentTop 10');
  } finally {
    bridge.dispose();
  }
});

test('M864 scrollIntoView: overflow hidden/auto/scroll scroll programmatically; visible/clip do not', () => {
  for (const [label, expected] of [['overflow:hidden', 80], ['overflow:auto', 80], ['overflow:scroll', 80], ['overflow:visible', 0], ['overflow:clip', 0]]) {
    const doc = createVirtualDocument();
    const root = doc.documentElement || doc.body;
    const layout = createM831Layout();
    const sc = doc.createElement('div');
    const val = label.split(':')[1];
    style(sc, { display: 'block', width: 200, height: 100, overflowX: val, overflowY: val });
    root.appendChild(sc);
    layout.set(root, { x: 0, y: 0, width: 800, height: 600 });
    layout.set(sc, { x: 0, y: 0, width: 200, height: 100 });
    const a = doc.createElement('button');
    a.textContent = 'a';
    const b = doc.createElement('button');
    b.textContent = 'b';
    style(a, { display: 'inline-block', width: 50, height: 30 });
    style(b, { display: 'inline-block', width: 50, height: 30 });
    sc.appendChild(a);
    sc.appendChild(b);
    layout.set(a, { x: 10, y: 10, width: 50, height: 30 });
    layout.set(b, { x: 10, y: 150, width: 50, height: 30 });
    const bridge = createAirInputBridge({ doc, getLayoutOf: (n) => layout.layoutOf(n), viewport: { width: 800, height: 600, dpr: 1 } });
    try {
      bridge.handleInput({ type: 'keydown', key: 'Tab', timeStamp: 1000 });
      bridge.handleInput({ type: 'keydown', key: 'Tab', timeStamp: 1010 });
      assert.equal(doc.activeElement, b, label);
      assert.equal(sc.scrollTop, expected, label);
    } finally {
      bridge.dispose();
    }
  }
});

test('M864 extent: position:fixed subtree does not inflate max; sticky in-flow does not inflate max either', () => {
  const children = listChildren(10);
  // Fixed overlay inside the scroller: M831 never shifts it, and it must not
  // expand the scrollable extent even though its box extends far below.
  children.push({ rect: { x: 0, y: 50, width: 300, height: 2000 }, style: { position: 'fixed' } });
  // Sticky top:0 header in normal flow (static box at the top).
  children.unshift({ rect: { x: 0, y: 0, width: 300, height: 40 }, style: { position: 'sticky', top: { value: 0, unit: 'px' } } });
  // Shift the normal flow items down by the 40px sticky header.
  for (let i = 1; i < children.length - 1; i += 1) children[i].rect = { ...children[i].rect, y: 40 + (i - 1) * 50 };
  // Normal content bottom: 40 + 10*50 = 540 -> true max 440.
  const { scroller, bridge } = scrollScene({ children });
  try {
    const seen = [];
    for (let i = 0; i < 10; i += 1) {
      bridge.handleInput(wheel(scroller, { deltaY: 100, timeStamp: 10 + i }));
      seen.push(scroller.scrollTop);
    }
    assert.deepEqual(seen, [100, 200, 300, 400, 440, 440, 440, 440, 440, 440],
      `true max 440 (fixed 2000px overlay and sticky header excluded from inflation): got ${seen.join(',')}`);
    // Scroll back up returns to 0 cleanly.
    for (let i = 0; i < 8; i += 1) bridge.handleInput(wheel(scroller, { deltaY: -100, timeStamp: 100 + i }));
    assert.equal(scroller.scrollTop, 0);
  } finally {
    bridge.dispose();
  }
});

test('M864 real M831 engine end-to-end: wheel ticks hit the true rust-layout max without oscillation', () => {
  const doc = createVirtualDocument();
  const root = doc.documentElement || doc.body;
  root.styleRecordV2 = encodeStyleRecordV2({ display: 'block', width: 400, height: 600 });
  const scroller = doc.createElement('div');
  style(scroller, { display: 'block', width: 200, height: 100, overflowX: 'auto', overflowY: 'auto' });
  root.appendChild(scroller);
  for (let i = 0; i < 12; i += 1) {
    const c = doc.createElement('div');
    const f = { display: 'block', width: 300, height: 20 };
    if (i === 0 || i === 4) { f.position = 'sticky'; f.top = { value: 0, unit: 'px' }; }
    style(c, f);
    scroller.appendChild(c);
  }
  const engine = createLayoutEngine({ measureTextRun: (inp) => ({ width: (inp.text || '').length * 10, height: 16 }) });
  const VP = { width: 800, height: 600, scrollX: 0, scrollY: 0 };
  let feedback = null;
  const runPass = () => {
    doc.flushDirtyBatch({ notify: false });
    const res = engine.layoutTree(root, {
      viewport: VP,
      getStyleRecord: (n) => n.styleRecordV2 || null,
      getStyleRecordV2: (n) => n.styleRecordV2 || null,
    });
    feedback.captureLayoutResult(res, VP);
    return res;
  };
  feedback = createLayoutFeedback({ doc, getViewport: () => ({ ...VP }), flushGeometry: () => { runPass(); return true; } });
  feedback.attach();
  runPass();
  const bridge = createAirInputBridge({
    doc,
    getLayoutOf: (n) => feedback.getRect(n),
    getStyleOf: (n) => (n && n.styleRecordV2) || null,
    viewport: { width: 800, height: 600, dpr: 1 },
  });
  try {
    // 12 items x 20 = 240 content, client 100 -> true max 140 (sticky headers are in-flow).
    const down = [];
    for (let i = 0; i < 8; i += 1) {
      bridge.handleInput(wheel(scroller, { deltaY: 100, timeStamp: 10 + i }));
      down.push(scroller.scrollTop);
    }
    assert.deepEqual(down, [100, 140, 140, 140, 140, 140, 140, 140],
      `real engine reaches true max 140 monotonically (got ${down.join(',')})`);
    for (let i = 1; i < down.length; i += 1) assert.ok(down[i] >= down[i - 1], 'no oscillation / drop-back');
    const up = [];
    for (let i = 0; i < 4; i += 1) {
      bridge.handleInput(wheel(scroller, { deltaY: -100, timeStamp: 100 + i }));
      up.push(scroller.scrollTop);
    }
    assert.deepEqual(up, [40, 0, 0, 0], 'reverse wheel returns exactly to 0');
  } finally {
    bridge.dispose();
    feedback.detach();
    engine.dispose();
  }
});

test('M864 r2 Case A: sticky bottom:0 footer after 400px block — static bottom 700, max 600, leftover does not leak to outer', () => {
  const doc = createVirtualDocument();
  const root = doc.documentElement || doc.body;
  const outer = doc.createElement('div');
  style(outer, { display: 'block', width: 400, height: 600, overflowX: 'auto', overflowY: 'auto' });
  root.appendChild(outer);
  const sc = doc.createElement('div');
  style(sc, { display: 'block', width: 200, height: 100, overflowX: 'auto', overflowY: 'auto' });
  outer.appendChild(sc);
  const block = doc.createElement('div');
  style(block, { display: 'block', width: 200, height: 400 });
  sc.appendChild(block);
  const footer = doc.createElement('div');
  style(footer, { display: 'block', width: 200, height: 300, position: 'sticky', bottom: { value: 0, unit: 'px' } });
  sc.appendChild(footer);
  const outerKid = doc.createElement('div');
  style(outerKid, { display: 'block', width: 300, height: 2000 });
  outer.appendChild(outerKid);
  const layout = {
    layoutOf(n) {
      if (n === root) return { x: 0, y: 0, width: 800, height: 600 };
      if (n === outer) return { x: 0, y: 0, width: 400, height: 600 };
      if (n === outerKid) return { x: 0, y: -outer.scrollTop, width: 300, height: 2000 };
      if (n === sc) return { x: 10, y: 10, width: 200, height: 100 };
      if (n === block) return { x: 10, y: 10 - sc.scrollTop, width: 200, height: 400 };
      if (n === footer) {
        const flowY = 10 + 400 - sc.scrollTop;
        const stuckY = 10 + 100 - 300;
        return { x: 10, y: Math.max(flowY, stuckY), width: 200, height: 300 };
      }
      return null;
    },
  };
  const bridge = createAirInputBridge({
    doc,
    getLayoutOf: (n) => layout.layoutOf(n),
    getStyleOf: (n) => (n && n.styleRecordV2) || null,
    viewport: { width: 800, height: 600, dpr: 1 },
  });
  try {
    const down = [];
    const outerAt = [];
    for (let i = 0; i < 8; i += 1) {
      bridge.handleInput(wheel(sc, { deltaY: 100, timeStamp: 10 + i }));
      down.push(sc.scrollTop);
      outerAt.push(outer.scrollTop);
    }
    assert.deepEqual(down, [100, 200, 300, 400, 500, 600, 600, 600],
      `sticky bottom footer reachable to 600 at every step (got ${down.join(',')})`);
    assert.deepEqual(outerAt, [0, 0, 0, 0, 0, 0, 100, 200],
      `leftover only chains after the scroller truly reaches max 600 (got ${outerAt.join(',')})`);
    outer.scrollTop = 0;
    for (let i = 0; i < 8; i += 1) bridge.handleInput(wheel(sc, { deltaY: -100, timeStamp: 100 + i }));
    assert.equal(sc.scrollTop, 0, 'reverse returns exactly to 0');
  } finally {
    bridge.dispose();
  }
});

test('M864 r2 Case B: sticky top:0 wrapper (600px) containing 10 flow blocks (60px each) — max 500, wheel reaches bottom', () => {
  const doc = createVirtualDocument();
  const root = doc.documentElement || doc.body;
  const sc = doc.createElement('div');
  style(sc, { display: 'block', width: 200, height: 100, overflowX: 'auto', overflowY: 'auto' });
  root.appendChild(sc);
  const wrapper = doc.createElement('div');
  style(wrapper, { display: 'block', width: 200, height: 600, position: 'sticky', top: { value: 0, unit: 'px' } });
  sc.appendChild(wrapper);
  const blocks = [];
  for (let i = 0; i < 10; i += 1) {
    const b = doc.createElement('div');
    style(b, { display: 'block', width: 200, height: 60 });
    wrapper.appendChild(b);
    blocks.push(b);
  }
  const layout = {
    layoutOf(n) {
      if (n === root) return { x: 0, y: 0, width: 800, height: 600 };
      if (n === sc) return { x: 0, y: 0, width: 200, height: 100 };
      const sy = sc.scrollTop;
      if (n === wrapper) return { x: 0, y: Math.max(0, -sy), width: 200, height: 600 };
      const idx = blocks.indexOf(n);
      if (idx >= 0) {
        const wy = Math.max(0, -sy);
        return { x: 0, y: wy + idx * 60, width: 200, height: 60 };
      }
      return null;
    },
  };
  const bridge = createAirInputBridge({
    doc,
    getLayoutOf: (n) => layout.layoutOf(n),
    getStyleOf: (n) => (n && n.styleRecordV2) || null,
    viewport: { width: 800, height: 600, dpr: 1 },
  });
  try {
    const down = [];
    for (let i = 0; i < 8; i += 1) {
      bridge.handleInput(wheel(sc, { deltaY: 100, timeStamp: 10 + i }));
      down.push(sc.scrollTop);
    }
    assert.deepEqual(down, [100, 200, 300, 400, 500, 500, 500, 500],
      `sticky wrapper descendants scroll to max 500 (got ${down.join(',')})`);
    for (let i = 0; i < 6; i += 1) bridge.handleInput(wheel(sc, { deltaY: -100, timeStamp: 100 + i }));
    assert.equal(sc.scrollTop, 0, 'reverse returns to 0');
  } finally {
    bridge.dispose();
  }
});

function realEngineScene(build) {
  const doc = createVirtualDocument();
  const root = doc.documentElement || doc.body;
  root.styleRecordV2 = encodeStyleRecordV2({ display: 'block', width: 400, height: 600 });
  const scroller = doc.createElement('div');
  style(scroller, { display: 'block', width: 200, height: 100, overflowX: 'auto', overflowY: 'auto' });
  root.appendChild(scroller);
  build(doc, scroller);
  const engine = createLayoutEngine({ measureTextRun: (inp) => ({ width: (inp.text || '').length * 10, height: 16 }) });
  const VP = { width: 800, height: 600, scrollX: 0, scrollY: 0 };
  let feedback = null;
  const runPass = () => {
    doc.flushDirtyBatch({ notify: false });
    const res = engine.layoutTree(root, {
      viewport: VP,
      getStyleRecord: (n) => n.styleRecordV2 || null,
      getStyleRecordV2: (n) => n.styleRecordV2 || null,
    });
    feedback.captureLayoutResult(res, VP);
    return res;
  };
  feedback = createLayoutFeedback({ doc, getViewport: () => ({ ...VP }), flushGeometry: () => { runPass(); return true; } });
  feedback.attach();
  runPass();
  const bridge = createAirInputBridge({
    doc,
    getLayoutOf: (n) => feedback.getRect(n),
    getStyleOf: (n) => (n && n.styleRecordV2) || null,
    viewport: { width: 800, height: 600, dpr: 1 },
  });
  return { doc, root, scroller, bridge, runPass, cleanup: () => { bridge.dispose(); feedback.detach(); engine.dispose(); } };
}

test('M864 r2 real rust-layout Case A: sticky bottom:0 footer reaches true max 600 without oscillation', () => {
  const s = realEngineScene((doc, scroller) => {
    const block = doc.createElement('div');
    style(block, { display: 'block', width: 200, height: 400 });
    scroller.appendChild(block);
    const footer = doc.createElement('div');
    style(footer, { display: 'block', width: 200, height: 300, position: 'sticky', bottom: { value: 0, unit: 'px' } });
    scroller.appendChild(footer);
  });
  try {
    const down = [];
    for (let i = 0; i < 8; i += 1) {
      s.bridge.handleInput(wheel(s.scroller, { deltaY: 100, timeStamp: 10 + i }));
      down.push(s.scroller.scrollTop);
    }
    assert.deepEqual(down, [100, 200, 300, 400, 500, 600, 600, 600],
      `real engine sticky bottom footer max 600 (got ${down.join(',')})`);
    const up = [];
    for (let i = 0; i < 7; i += 1) {
      s.bridge.handleInput(wheel(s.scroller, { deltaY: -100, timeStamp: 100 + i }));
      up.push(s.scroller.scrollTop);
    }
    assert.deepEqual(up, [500, 400, 300, 200, 100, 0, 0], `reverse back to 0 (got ${up.join(',')})`);
  } finally {
    s.cleanup();
  }
});

test('M864 r2 real rust-layout Case B: sticky top:0 wrapper with 10 flow blocks reaches true max 500', () => {
  const s = realEngineScene((doc, scroller) => {
    const wrapper = doc.createElement('div');
    style(wrapper, { display: 'block', width: 200, height: 600, position: 'sticky', top: { value: 0, unit: 'px' } });
    scroller.appendChild(wrapper);
    for (let i = 0; i < 10; i += 1) {
      const b = doc.createElement('div');
      style(b, { display: 'block', width: 200, height: 60 });
      wrapper.appendChild(b);
    }
  });
  try {
    const down = [];
    for (let i = 0; i < 8; i += 1) {
      s.bridge.handleInput(wheel(s.scroller, { deltaY: 100, timeStamp: 10 + i }));
      down.push(s.scroller.scrollTop);
    }
    assert.deepEqual(down, [100, 200, 300, 400, 500, 500, 500, 500],
      `real engine sticky wrapper children max 500 (got ${down.join(',')})`);
    for (let i = 0; i < 6; i += 1) s.bridge.handleInput(wheel(s.scroller, { deltaY: -100, timeStamp: 100 + i }));
    assert.equal(s.scroller.scrollTop, 0);
  } finally {
    s.cleanup();
  }
});

test('M864 r2 stuck displacement does not inflate max beyond static content bottom', () => {
  const s = realEngineScene((doc, scroller) => {
    for (let i = 0; i < 20; i += 1) {
      const c = doc.createElement('div');
      const f = { display: 'block', width: 200, height: 20 };
      if (i === 0 || i === 10) { f.position = 'sticky'; f.top = { value: 0, unit: 'px' }; }
      style(c, f);
      scroller.appendChild(c);
    }
  });
  try {
    const down = [];
    for (let i = 0; i < 10; i += 1) {
      s.bridge.handleInput(wheel(s.scroller, { deltaY: 100, timeStamp: 10 + i }));
      down.push(s.scroller.scrollTop);
    }
    assert.deepEqual(down, [100, 200, 300, 300, 300, 300, 300, 300, 300, 300],
      `stuck top headers never inflate max past static 300 (got ${down.join(',')})`);
    for (let i = 0; i < 5; i += 1) s.bridge.handleInput(wheel(s.scroller, { deltaY: -100, timeStamp: 100 + i }));
    assert.equal(s.scroller.scrollTop, 0);
  } finally {
    s.cleanup();
  }
});

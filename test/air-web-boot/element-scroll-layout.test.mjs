// M831 SCROLLELFIX: programmatic element scrollTop/scrollLeft assignment must
// dirty the VirtualDocument, miss the layout result cache, and shift descendant
// layout boxes + DOM rects (getBoundingClientRect via the boot layout feedback
// provider) and sticky children consistently with wheel scrolling, while the
// scroller's own border box and its overflow clipRect stay fixed.
import '../air-layout/wasm-default.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { createLayoutFeedback } from '../../src/air-web-boot/layout.mjs';
import { createAirInputBridge } from '../../src/air-input/bridge.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { getHitCore } from '../air-input/helpers.mjs';

const CORE_V5_INSTANCE = new WebAssembly.Instance(
  new WebAssembly.Module(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))),
  {},
);
const INLINE_CORE_ADAPTER = createInlineCoreAdapter({
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
});
const ORIGINAL_INLINE_PROVIDER = getInlineCoreAdapterProvider();

test.before(() => {
  setInlineCoreAdapterProvider(() => INLINE_CORE_ADAPTER);
});

test.after(() => {
  setInlineCoreAdapterProvider(ORIGINAL_INLINE_PROVIDER);
});

const VP = { width: 800, height: 600, scrollX: 0, scrollY: 0 };
const measureTextRun = (input) => ({ width: Array.from(input.text || '').length * 10, height: 16 });

function recordOf(fields) {
  return encodeStyleRecordV2(fields);
}

function buildScrollerTree({ scrollXOverflow = 'auto', scrollYOverflow = 'auto', stickyHead = false } = {}) {
  const doc = createVirtualDocument();
  const root = doc.documentElement || doc.body;
  root.styleRecordV2 = recordOf({ display: 'block', width: 400, height: 600 });

  const scroller = doc.createElement('div');
  scroller.className = 'scroller';
  scroller.styleRecordV2 = recordOf({
    display: 'block', width: 200, height: 100, overflowX: scrollXOverflow, overflowY: scrollYOverflow,
  });
  root.appendChild(scroller);

  const children = [];
  for (let i = 0; i < 12; i += 1) {
    const child = doc.createElement('div');
    child.className = `item-${i}`;
    const fields = { display: 'block', width: 300, height: 20 };
    if (stickyHead && i % 4 === 0) {
      fields.position = 'sticky';
      fields.top = { value: 0, unit: 'px' };
    }
    child.styleRecordV2 = recordOf(fields);
    scroller.appendChild(child);
    children.push(child);
  }
  doc.flushDirtyBatch({ notify: false });
  return { doc, root, scroller, children };
}

function engineAndFeedback(doc, root) {
  const engine = createLayoutEngine({ measureTextRun });
  let feedback = null;
  const runPass = () => {
    const res = engine.layoutTree(root, {
      viewport: VP,
      getStyleRecord: (n) => n.styleRecordV2 || null,
      getStyleRecordV2: (n) => n.styleRecordV2 || null,
    });
    feedback.captureLayoutResult(res, VP);
    return res;
  };
  feedback = createLayoutFeedback({
    doc,
    getViewport: () => ({ ...VP }),
    flushGeometry: () => {
      doc.flushDirtyBatch({ notify: false });
      runPass();
      return true;
    },
  });
  feedback.attach();
  const first = runPass();
  return {
    engine,
    feedback,
    runPass,
    layout: (opts) => engine.layoutTree(root, {
      viewport: VP,
      getStyleRecord: (n) => n.styleRecordV2 || null,
      getStyleRecordV2: (n) => n.styleRecordV2 || null,
      ...opts,
    }),
    first,
  };
}

const rectY = (engineRes, node) => engineRes.nodes.get(node).y;

test('M831 (a) scrollTop=40 shifts descendant boxes, leaves container box and clipRect unchanged, restores to 0', () => {
  const { doc, root, scroller, children } = buildScrollerTree();
  const h = engineAndFeedback(doc, root);
  try {
    const r0 = h.first;
    const baseY = children.map((c) => rectY(r0, c));
    const containerY = r0.nodes.get(scroller).y;
    const containerX = r0.nodes.get(scroller).x;
    assert.equal(containerY, 0, 'initial scroller y');
    for (let i = 0; i < children.length; i += 1) {
      assert.equal(baseY[i], i * 20, `initial item ${i} y`);
      assert.equal(children[i].getBoundingClientRect().y, i * 20, `initial DOM rect item ${i}`);
    }

    scroller.scrollTop = 40;
    assert.equal(scroller._scrollTop, 40);
    assert.equal(doc.hasPendingDirty(), true, 'programmatic scrollTop dirties the document');

    // Next layoutTree call (no manual cache invalidation) must observe scroll.
    const r40 = h.layout();
    assert.notEqual(r40, r0, 'scroll change misses layout cache (new result object)');
    assert.equal(r40.nodes.get(scroller).y, containerY, 'scroller own border box y unchanged');
    assert.equal(r40.nodes.get(scroller).x, containerX, 'scroller own border box x unchanged');
    for (let i = 0; i < children.length; i += 1) {
      assert.ok(Math.abs(rectY(r40, children[i]) - (baseY[i] - 40)) < 1e-6, `item ${i} shifted by 40: got ${rectY(r40, children[i])}`);
      const clip = r40.nodes.get(children[i]).clipRect;
      assert.deepEqual(clip, [0, 0, 200, 100], `item ${i} clipRect stays scroller padding box`);
    }

    // DOM getBoundingClientRect goes through feedback flushGeometry -> fresh boxes.
    assert.ok(Math.abs(children[0].getBoundingClientRect().y - (baseY[0] - 40)) < 1e-6, 'DOM rect item 0 moved up 40');
    assert.ok(Math.abs(children[3].getBoundingClientRect().y - (baseY[3] - 40)) < 1e-6, 'DOM rect item 3 moved up 40');
    assert.equal(scroller.getBoundingClientRect().y, containerY, 'DOM scroller rect unchanged');

    // Non-additive on repeated layout passes at same scroll offset.
    const r40b = h.layout();
    assert.equal(r40b, r40, 'identical scroll offset reuses cached result');
    assert.equal(rectY(r40b, children[2]), baseY[2] - 40, 'no cumulative drift across passes');

    // Back to 0 restores initial positions.
    scroller.scrollTop = 0;
    const rBack = h.layout();
    for (let i = 0; i < children.length; i += 1) {
      assert.ok(Math.abs(rectY(rBack, children[i]) - baseY[i]) < 1e-6, `item ${i} restored after scrollTop=0`);
    }
    assert.equal(children[1].getBoundingClientRect().y, baseY[1], 'DOM rect restored');
  } finally {
    h.feedback.detach();
    h.engine.dispose();
  }
});

test('M831 (b) scrollLeft shifts descendant x by -scrollLeft and preserves y', () => {
  const { doc, root, scroller, children } = buildScrollerTree();
  const h = engineAndFeedback(doc, root);
  try {
    const r0 = h.first;
    const baseX = children.map((c) => r0.nodes.get(c).x);
    const baseY = children.map((c) => rectY(r0, c));
    scroller.scrollLeft = 30;
    const r30 = h.layout();
    assert.equal(r30.nodes.get(scroller).x, r0.nodes.get(scroller).x, 'scroller own x unchanged');
    for (let i = 0; i < children.length; i += 1) {
      assert.ok(Math.abs(r30.nodes.get(children[i]).x - (baseX[i] - 30)) < 1e-6, `item ${i} x shifted by 30`);
      assert.ok(Math.abs(rectY(r30, children[i]) - baseY[i]) < 1e-6, `item ${i} y unchanged`);
    }
    assert.ok(Math.abs(children[0].getBoundingClientRect().x - (baseX[0] - 30)) < 1e-6, 'DOM rect x shifted by 30');
    scroller.scrollLeft = 0;
    assert.equal(h.layout().nodes.get(children[2]).x, baseX[2]);
  } finally {
    h.feedback.detach();
    h.engine.dispose();
  }
});

test('M831 (c) sticky top:0 header sticks to scroller top under element scroll and matches sticky solver math', () => {
  const { doc, root, scroller, children } = buildScrollerTree({ stickyHead: true });
  const h = engineAndFeedback(doc, root);
  try {
    const head = children[0]; // static y = 0, sticky top:0
    const secondHead = children[4]; // static y = 80, sticky top:0
    assert.equal(rectY(h.first, head), 0);

    scroller.scrollTop = 30;
    const r30 = h.layout();
    assert.ok(Math.abs(rectY(r30, head) - 0) < 1e-4, `head sticks at scroller top, got ${rectY(r30, head)}`);
    assert.ok(Math.abs(rectY(r30, children[1]) - (20 - 30)) < 1e-4, 'non-sticky sibling still moves by -scroll');
    assert.ok(Math.abs(children[1].getBoundingClientRect().y - (20 - 30)) < 1e-4, 'DOM rect of sibling shifted');
    assert.equal(rectY(r30, scroller), 0, 'scroller box did not move');
    // Head is inside scroller clip.
    assert.deepEqual(r30.nodes.get(head).clipRect, [0, 0, 200, 100]);

    // Second header (static flow y=80) reaches sticky line at scrollTop = 80; before that it is flow-shifted.
    scroller.scrollTop = 50;
    const r50 = h.layout();
    assert.ok(Math.abs(rectY(r50, secondHead) - (80 - 50)) < 1e-4, 'second header not yet stuck');
    scroller.scrollTop = 120;
    const r120 = h.layout();
    assert.ok(Math.abs(rectY(r120, secondHead) - 0) < 1e-4, `second header stuck at scroller top, got ${rectY(r120, secondHead)}`);
    // First header clamped within its parent CB: same CB as second, so head is at flow pos - 120.
    assert.ok(Number.isFinite(rectY(r120, head)), 'first head finite');
  } finally {
    h.feedback.detach();
    h.engine.dispose();
  }
});

test('M831 (d) cache correctness: same scrollTop hits cache, same-value setter produces no new dirty batch', () => {
  const { doc, scroller, children } = buildScrollerTree();
  const root = doc.documentElement;
  const h = engineAndFeedback(doc, root);
  try {
    h.engine.invalidateCache();
    h.engine.resetStats();
    const a = h.layout();
    assert.equal(h.engine.getStats().cacheHits, 0, 'first pass misses');
    const b = h.layout();
    assert.equal(b, a, 'second identical call returns cached result');
    assert.equal(h.engine.getStats().cacheHits, 1, 'cacheHits incremented');

    doc.flushDirtyBatch({ notify: false });
    assert.equal(doc.hasPendingDirty(), false, 'document clean after flush');
    scroller.scrollTop = 40;
    assert.equal(doc.hasPendingDirty(), true, 'changing scrollTop marks dirty');
    scroller.scrollTop = 40;
    scroller.scrollTop = '40';
    assert.equal(doc.dirtyPendingCount, 1, 'same-value re-assignment adds no extra dirty entries');

    const r40 = h.layout();
    assert.notEqual(r40, a, 'changed scrollTop misses cache');
    assert.notEqual(rectY(r40, children[0]), rectY(a, children[0]), 'fresh boxes not stale cache');
    h.engine.resetStats();
    assert.equal(h.layout(), r40, 'same scrollTop after miss hits cache');
    assert.equal(h.engine.getStats().cacheHits, 1);
  } finally {
    h.feedback.detach();
    h.engine.dispose();
  }
});

test('M831 (e) programmatic scrollTop and wheel scroll produce identical layout positions and DOM rects', () => {
  const make = () => buildScrollerTree();
  const prog = make();
  const hp = engineAndFeedback(prog.doc, prog.root);
  prog.scroller.scrollTop = 50;
  hp.runPass();

  const wheel = make();
  const hw = engineAndFeedback(wheel.doc, wheel.root);
  try {
    // Pre-populated layout map (like bridge tests) using current engine boxes;
    // bridge wheel writes container.scrollTop and dispatches scroll event.
    const layoutMap = hw.first.nodes;
    const bridge = createAirInputBridge({
      doc: wheel.doc,
      core: getHitCore(),
      getLayoutOf: (n) => layoutMap.get(n) || null,
      getStyleOf: (n) => (n && n.styleRecordV2) || null,
      viewport: { width: 800, height: 600, dpr: 1 },
      defaultScroll: true,
    });
    let scrollEvents = 0;
    wheel.scroller.addEventListener('scroll', () => { scrollEvents += 1; });
    const ok = bridge.handleInput({ type: 'wheel', x: 50, y: 50, deltaX: 0, deltaY: 50, deltaMode: 0, timeStamp: 30 });
    assert.equal(ok, true, 'wheel event dispatched');
    assert.equal(wheel.scroller.scrollTop, 50, 'wheel wrote scrollTop=50');
    assert.ok(scrollEvents >= 1, 'wheel dispatched scroll notation event');
    hw.runPass();

    for (let i = 0; i < prog.children.length; i += 1) {
      assert.ok(Math.abs(wheel.children[i].getBoundingClientRect().y - prog.children[i].getBoundingClientRect().y) < 1e-6,
        `wheel vs programmatic item ${i} y`);
      assert.ok(Math.abs(wheel.children[i].getBoundingClientRect().x - prog.children[i].getBoundingClientRect().x) < 1e-6,
        `wheel vs programmatic item ${i} x`);
    }
    bridge.dispose();
  } finally {
    hp.feedback.detach();
    hp.engine.dispose();
    hw.feedback.detach();
    hw.engine.dispose();
  }
});

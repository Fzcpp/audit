// M1271: air-web-boot/layout.mjs bridges AIR1 runtime layout boxes into
// DOM geometry (getBoundingClientRect / render boxes via doc._layoutProvider).
// Engine boxes are document coordinates at scroll 0; DOMRect space is
// viewport coordinates. The bridge must map:
//   - position:fixed (incl. inset:0) -> viewport coords, scroll-independent
//   - in-flow / absolute boxes       -> doc coords minus window scroll
//   - position:sticky               -> flow coords minus scroll, plus the
//                                      stuck displacement (M845 side band x
//                                      M846 math, same formulas as the paint
//                                      path in air-runtime/runtime.mjs)
//   - fixed subtrees                -> never shifted by scroll or by a
//                                      scrolled overflow ancestor
// Scroll comes from the viewport object ({ scrollX, scrollY } or
// { scrollLeft, scrollTop }); position comes from the style record
// (StyleRecord v2 position word or a plain { position: 'fixed' } object).
// Pure Node, self-contained helpers.
import '../air-layout/wasm-default.mjs';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createLayoutFeedback } from '../../src/air-web-boot/layout.mjs';
import { layoutTree } from '../air-layout/helpers.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createStyleKernelResolverView } from '../../src/air-style/kernel-resolver.mjs';
import { computeStickyDisplacement, normalizeStickyMeta } from '../../src/air-runtime/runtime.mjs';
import {
  STYLE_V2_WORD,
  STYLE_V2_ENUM,
  encodeStyleRecordV2,
} from '../../src/air-contracts/style-record-v2.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const VP = { width: 800, height: 600 };

const priorInlineProvider = getInlineCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const inlineAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(inlineAdapter);
});
after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
});

function decls(selector, pairs, order = 0) {
  return { selector, declarations: pairs.map(([prop, value]) => ({ prop, value })), media: null, order };
}

function findByClass(node, cls) {
  if (!node || typeof node !== 'object') return null;
  try {
    if ((node.getAttribute?.('class') || '').split(/\s+/).includes(cls)) return node;
  } catch { /* fall through */ }
  for (const child of node.childNodes || []) {
    const found = findByClass(child, cls);
    if (found) return found;
  }
  return null;
}

// Boot-path harness: style record from the real resolver, engine boxes
// captured through the feedback wrapper, rects read back via the provider.
// The layout context viewport carries scroll (as the runtime's normalized
// {width,height,scrollX,scrollY,dpr} viewport does), so the capture pins
// the scroll for rect queries; getViewport mirrors it for hosts that read
// scroll live between captures.
function bootHarness(html, rules, viewport) {
  const bootDoc = buildDocumentFromHtml('<html><body></body></html>');
  const asmDoc = buildDocumentFromHtml(html);
  const resolver = createKernelTestHarness(rules);
  resolver.resolveTree(asmDoc.documentElement, { viewport: VP });
  // The kernel resolver does not stamp `styleRecordV2` on document nodes (the
  // retired JS resolver did); the boot layout feedback classifies fixed/sticky
  // position from that node field, so mirror the resolver's v2 row onto each
  // element exactly as the single-tree resolver used to stamp it.
  const stampV2 = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.nodeType === 1) {
      const row = resolver.getStyleRecordV2(node);
      if (row) node.styleRecordV2 = row;
    }
    for (const child of node.childNodes || []) stampV2(child);
  };
  stampV2(asmDoc.documentElement);
  const engine = createLayoutEngine({
    measureTextRun: (input) => ({ width: Array.from(input.text).length * 10, height: 20 }),
  });
  let vp = viewport;
  const feedback = createLayoutFeedback({
    doc: bootDoc,
    getViewport: () => ({ ...VP, ...vp, dpr: 1 }),
  });
  feedback.attach();
  feedback.attachAssembly({
    doc: asmDoc,
    layoutEngine: engine,
    styleResolver: createStyleKernelResolverView(resolver.kernel),
  });
  const res = engine.layoutTree(asmDoc.documentElement, {
    viewport: { ...VP, scrollX: vp.scrollX || 0, scrollY: vp.scrollY || 0 },
    getStyleRecord: (node) => resolver.resolveNode(node, { viewport: VP }),
  });
  return {
    res,
    asmDoc,
    feedback,
    setViewport(next) { vp = next; },
    rectOf(cls) {
      const node = findByClass(asmDoc.documentElement, cls);
      assert.ok(node, `node .${cls} exists`);
      return { node, rect: feedback.getRect(node) };
    },
    dispose() { feedback.detach(); },
  };
}

function assertRect(rect, expected, label) {
  assert.ok(rect, `${label}: rect present`);
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(rect[key], value, `${label}: ${key} === ${value} (got ${rect[key]})`);
  }
}

// --- Plain-node harness: hand-fed boxes + hand-fed style records. ---------
// Mirrors how queryRuntimeBox/captureLayoutResult feed the provider in
// production (runtime getLayoutBox / captured engine result), but with the
// position channel supplied as a plain object or a StyleRecord v2 row.
// Scroll pinning: the module never reads getViewport() during capture or
// rect queries (boot's readLiveViewport re-reads the host size and would
// collapse explicit boot viewports mid-frame); the layout context
// viewport passed to captureLayoutResult(result, ctxViewport) — exactly
// what the wrapped layoutTree forwards — pins scroll offsets.

function plainNode(tag = 'div') {
  return { tag, tagName: tag.toUpperCase(), nodeType: 1, childNodes: [], parentNode: null };
}

function plainBody(children) {
  const body = plainNode('body');
  body.childNodes = children;
  for (const child of children) child.parentNode = body;
  return body;
}

function feedbackWithBoxes(doc, map, viewport, extra = {}) {
  const feedback = createLayoutFeedback({
    doc,
    getViewport: () => ({ ...viewport, dpr: 1 }),
    ...extra,
  });
  feedback.attach();
  feedback.captureLayoutResult({ nodes: map }, { ...viewport, dpr: 1 });
  return feedback;
}

// --- 1. position:fixed; inset:0 maps to the viewport rect ----------------

test('M1271 fixed inset:0 full-viewport rect is scroll-independent (plain node, string position)', () => {
  const doc = buildDocumentFromHtml('<html><body></body></html>');
  const screen = plainNode('div');
  screen.style = { position: 'fixed' };
  const body = plainBody([screen]);
  doc.body = body;
  const map = new Map([[screen, { x: 0, y: 0, w: 800, h: 600 }]]);
  const fb = feedbackWithBoxes(doc, map, { width: 800, height: 600, scrollY: 500, scrollX: 120 });
  try {
    assertRect(fb.getRect(screen), {
      x: 0, y: 0, width: 800, height: 600, left: 0, top: 0, right: 800, bottom: 600,
    }, 'fixed inset:0 with scroll 120/500');
  } finally { fb.detach(); }
});

test('M1271 fixed inset:0 via real engine + resolver (style record position enum)', () => {
  const h = bootHarness(
    '<html><body><div class="screen"></div></body></html>',
    [decls('.screen', [['position', 'fixed'], ['inset', '0']])],
    { width: 800, height: 600, scrollY: 500 },
  );
  try {
    const { rect } = h.rectOf('screen');
    assertRect(rect, { x: 0, y: 0, width: 800, height: 600 }, 'engine fixed inset:0');
    // Engine already places fixed boxes against the viewport; the bridge
    // must hand them through unshifted even under window scroll.
    h.setViewport({ width: 800, height: 600, scrollY: 0 });
    assertRect(h.feedback.getRect(h.rectOf('screen').node), { x: 0, y: 0 }, 'same at scroll 0');
  } finally { h.dispose(); }
});

test('M1271 fixed bottom bar: y = viewportH - height, not documentHeight - height', () => {
  const h = bootHarness(
    '<html><body><div class="tall"></div><div class="bar"></div></body></html>',
    [
      decls('.tall', [['height', '2000px']]),
      decls('.bar', [['position', 'fixed'], ['left', '0'], ['right', '0'], ['bottom', '0'], ['height', '48px']]),
    ],
    { width: 800, height: 600, scrollY: 500 },
  );
  try {
    const { rect } = h.rectOf('bar');
    // Document height is 2000; a document-flow mis-map would put the bar at
    // y = 2000 - 48 = 1952. Viewport mapping: 600 - 48 = 552.
    assertRect(rect, { x: 0, y: 552, width: 800, height: 48 }, 'fixed bottom bar');
    const tall = h.rectOf('tall').rect;
    assert.equal(tall.y, -500, 'tall in-flow box shifts up by scrollY');
    assert.equal(tall.height, 2000);
  } finally { h.dispose(); }
});

// --- 2. In-flow and absolute boxes shift by window scroll ----------------

test('M1271 in-flow boxes map document coords minus window scroll', () => {
  const doc = buildDocumentFromHtml('<html><body></body></html>');
  const flow = plainNode('div');
  flow.style = { position: 'static' };
  const body = plainBody([flow]);
  doc.body = body;
  const map = new Map([[flow, { x: 20, y: 700, w: 300, h: 100 }]]);
  const fb = feedbackWithBoxes(doc, map, { width: 800, height: 600, scrollX: 20, scrollY: 500 });
  try {
    assertRect(fb.getRect(flow), { x: 0, y: 200, width: 300, height: 100 }, 'flow minus scroll');
  } finally { fb.detach(); }
});

test('M1271 scroll aliases: scrollLeft/scrollTop viewport fields work', () => {
  const doc = buildDocumentFromHtml('<html><body></body></html>');
  const flow = plainNode('div');
  const body = plainBody([flow]);
  doc.body = body;
  const map = new Map([[flow, { x: 20, y: 700, w: 300, h: 100 }]]);
  const fb = feedbackWithBoxes(doc, map, { width: 800, height: 600, scrollLeft: 20, scrollTop: 500 });
  try {
    assertRect(fb.getRect(flow), { x: 0, y: 200 }, 'scrollLeft/scrollTop aliases');
  } finally { fb.detach(); }
});

test('M1271 absolute child stays relative to its offsetParent and shifts with scroll', () => {
  const h = bootHarness(
    '<html><body><div class="anchor"><div class="kid"></div></div></body></html>',
    [
      decls('.anchor', [['position', 'relative'], ['margin-top', '900px'], ['width', '400px'], ['height', '300px']]),
      decls('.kid', [['position', 'absolute'], ['left', '10px'], ['top', '20px'], ['width', '50px'], ['height', '30px']]),
    ],
    { width: 800, height: 600, scrollY: 500 },
  );
  try {
    // Engine: anchor at (0,900) document; kid at anchor padding box + (10,20).
    assertRect(h.rectOf('anchor').rect, { x: 0, y: 400, width: 400, height: 300 }, 'anchor minus scroll');
    assertRect(h.rectOf('kid').rect, { x: 10, y: 420, width: 50, height: 30 }, 'absolute child relative to offsetParent');
  } finally { h.dispose(); }
});

test('M1271 absolute under a fixed ancestor is not scroll-shifted', () => {
  const h = bootHarness(
    '<html><body><div class="screen"><div class="kid"></div></div></body></html>',
    [
      decls('.screen', [['position', 'fixed'], ['inset', '0']]),
      decls('.kid', [['position', 'absolute'], ['left', '10px'], ['top', '20px'], ['width', '50px'], ['height', '30px']]),
    ],
    { width: 800, height: 600, scrollY: 500 },
  );
  try {
    assertRect(h.rectOf('kid').rect, { x: 10, y: 20 }, 'absolute child of fixed inset:0 screen');
  } finally { h.dispose(); }
});

// --- 3. Fixed boxes never move with scroll, in every feed shape ----------

test('M1271 fixed pass-through under scroll for runtime-style {x,y,w,h} boxes', () => {
  const doc = buildDocumentFromHtml('<html><body></body></html>');
  const bar = plainNode('div');
  bar.style = { position: 'fixed' };
  const body = plainBody([bar]);
  doc.body = body;
  const map = new Map([[bar, { x: 0, y: 552, w: 800, h: 48 }]]);
  const fb = feedbackWithBoxes(doc, map, { width: 800, height: 600, scrollY: 500 });
  try {
    assertRect(fb.getRect(bar), { y: 552, height: 48 }, 'fixed runtime box unchanged by scroll');
  } finally { fb.detach(); }
});

test('M1271 fixed descendant of a transformed/scrolled ancestor still ignores window scroll', () => {
  const doc = buildDocumentFromHtml('<html><body></body></html>');
  const wrap = plainNode('div');
  wrap.style = { position: 'static' };
  const inner = plainNode('div');
  inner.style = { position: 'fixed' };
  wrap.childNodes = [inner];
  inner.parentNode = wrap;
  const body = plainBody([wrap]);
  doc.body = body;
  const map = new Map([
    [wrap, { x: 0, y: 1000, w: 800, h: 2000 }],
    [inner, { x: 0, y: 552, w: 800, h: 48 }],
  ]);
  const fb = feedbackWithBoxes(doc, map, { width: 800, height: 600, scrollY: 500 });
  try {
    assertRect(fb.getRect(wrap), { y: 500 }, 'static wrapper shifts');
    assertRect(fb.getRect(inner), { y: 552 }, 'fixed descendant does not');
  } finally { fb.detach(); }
});

test('M1271 position from a StyleRecord v2 row (position word) classifies fixed', () => {
  const doc = buildDocumentFromHtml('<html><body></body></html>');
  const rec = encodeStyleRecordV2({ position: 'fixed' });
  const bar = plainNode('div');
  bar.styleRecordV2 = rec;
  const body = plainBody([bar]);
  doc.body = body;
  const map = new Map([[bar, { x: 0, y: 552, w: 800, h: 48 }]]);
  const fb = feedbackWithBoxes(doc, map, { width: 800, height: 600, scrollY: 500 });
  try {
    assertRect(fb.getRect(bar), { y: 552 }, 'style-record-v2 fixed');
    assert.equal(rec[STYLE_V2_WORD.POSITION], STYLE_V2_ENUM.position.fixed);
  } finally { fb.detach(); }
});

// --- 4. position:sticky displacement (M845 side band x M846 math) --------

function stickyScene({ scrollY = 0, viewportHeight = 600 } = {}) {
  // Document: spacer 100, sticky (top:0, h:40), tail. Parent content box is
  // the full document column; the frame viewport sizes the stick line.
  const inner = plainNode('div');
  const st = plainNode('div');
  st.style = { position: 'sticky' };
  const tail = plainNode('div');
  const parent = plainNode('div');
  parent.childNodes = [inner, st, tail];
  for (const c of parent.childNodes) c.parentNode = parent;
  const body = plainBody([parent]);
  const doc = buildDocumentFromHtml('<html><body></body></html>');
  doc.body = body;
  const map = new Map([
    [inner, { x: 0, y: 0, w: 400, h: 100 }],
    [st, { x: 0, y: 100, w: 400, h: 40 }],
    [tail, { x: 0, y: 140, w: 400, h: 860 }],
    [parent, { x: 0, y: 0, w: 400, h: 1000 }],
  ]);
  const meta = {
    node: st,
    parentNode: parent,
    box: { x: 0, y: 100, w: 400, h: 40 },
    marginBox: { x: 0, y: 100, w: 400, h: 40 },
    margins: { top: 0, right: 0, bottom: 0, left: 0 },
    insets: { top: 0, right: null, bottom: null, left: null },
    cbContentBox: { x: 0, y: 0, w: 400, h: 1000 },
    insetCbBox: { x: 0, y: 0, w: 400, h: 1000 },
  };
  const viewport = { width: 800, height: viewportHeight, scrollY };
  const runtime = { layoutBoxes: () => map };
  const fb = createLayoutFeedback({
    doc,
    getViewport: () => ({ ...viewport, dpr: 1 }),
  });
  fb.attach();
  fb.attachAssembly({ doc: plainDocOf(body), runtime, sticky: new Map([[st, meta]]) });
  // Pin scroll via a capture (as an engine pass would). The result
  // carries no `sticky` side band, so this also verifies the
  // assembly-level sticky adoption survives a direct capture: re-adopt
  // afterwards as the wrapped layoutTree path would (its capture result
  // carries the side band).
  fb.captureLayoutResult({ nodes: map }, { ...viewport, dpr: 1 });
  fb.attachAssembly({ doc: plainDocOf(body), runtime, sticky: new Map([[st, meta]]) });
  return { doc, fb, st, tail, inner, meta, viewport };
}

function plainDocOf(body) {
  const docNode = { nodeType: 9, childNodes: [], documentElement: null };
  const html = plainNode('html');
  html.childNodes = [body];
  body.parentNode = html;
  docNode.documentElement = html;
  docNode.body = body;
  return docNode;
}

test('M1271 sticky at scroll 0 returns its flow viewport rect', () => {
  const s = stickyScene({ scrollY: 0 });
  try {
    assertRect(s.fb.getRect(s.st), { x: 0, y: 100, height: 40 }, 'sticky unscrolled');
  } finally { s.fb.detach(); }
});

test('M1271 sticky sticks to top:0 under window scroll (displacement applied once)', () => {
  const s = stickyScene({ scrollY: 500 });
  try {
    // Flow position in viewport space would be 100 - 500 = -400; stuck to
    // top:0 inside its parent CB -> viewport y = 0.
    assertRect(s.fb.getRect(s.st), { x: 0, y: 0, height: 40 }, 'sticky stuck at top');
    // Non-sticky siblings still get the plain scroll shift.
    assertRect(s.fb.getRect(s.tail), { y: -360 }, 'tail shifts');
    assertRect(s.fb.getRect(s.inner), { y: -500 }, 'inner shifts');
    // Cross-check against the runtime paint math on the same meta.
    const expected = computeStickyDisplacement(normalizeStickyMeta(s.meta), { scrollY: 500 }, { w: 800, h: 600 });
    assert.equal(100 - 500 + expected.dy, 0, 'runtime math agrees (dy applied on viewport space)');
    assert.equal(s.fb.getStats().hits, 3, 'all three reads are provider hits');
  } finally { s.fb.detach(); }
});

test('M1271 sticky clamps at the end of its containing block', () => {
  const s = stickyScene({ scrollY: 970 });
  try {
    // Parent CB ends at document y=1000; sticky h=40 clamps so its bottom
    // stays inside: stuck document y = 960 -> viewport y = 960 - 970 = -10.
    assertRect(s.fb.getRect(s.st), { y: -10 }, 'sticky clamped by CB end');
  } finally { s.fb.detach(); }
});

test('M1271 sticky via captured engine result.sticky side band (real engine meta)', () => {
  const h = bootHarness(
    '<html><body><div class="wrap"><div class="spacer"></div><div class="st"></div><div class="tail"></div></div></body></html>',
    [
      decls('.wrap', [['width', '400px'], ['height', '1000px']]),
      decls('.spacer', [['height', '100px']]),
      decls('.st', [['position', 'sticky'], ['top', '0'], ['height', '40px']]),
      decls('.tail', [['height', '860px']]),
    ],
    { width: 800, height: 600, scrollY: 500 },
  );
  try {
    const stNode = findByClass(h.asmDoc.documentElement, 'st');
    assert.ok(h.res.sticky && h.res.sticky.get(stNode), 'engine emitted sticky side band');
    assertRect(h.rectOf('st').rect, { y: 0, height: 40 }, 'engine sticky stuck at top under scroll');
    assertRect(h.rectOf('tail').rect, { y: -360 }, 'tail shifts by scroll');
  } finally { h.dispose(); }
});

// --- 5. No-scroll regression pin + root fallback --------------------------

test('M1271 scroll 0 leaves every rect byte-identical to the captured box', () => {
  const doc = buildDocumentFromHtml('<html><body></body></html>');
  const fixed = plainNode('div');
  fixed.style = { position: 'fixed' };
  const flow = plainNode('div');
  const sticky = plainNode('div');
  sticky.style = { position: 'sticky' };
  const body = plainBody([fixed, flow, sticky]);
  doc.body = body;
  const map = new Map([
    [fixed, { x: 3, y: 552, w: 800, h: 48 }],
    [flow, { x: 20, y: 700, w: 300, h: 100 }],
    [sticky, { x: 0, y: 100, w: 400, h: 40 }],
  ]);
  const fb = feedbackWithBoxes(doc, map, { width: 800, height: 600, scrollX: 0, scrollY: 0 });
  try {
    assertRect(fb.getRect(fixed), { x: 3, y: 552, width: 800, height: 48 }, 'fixed at scroll 0');
    assertRect(fb.getRect(flow), { x: 20, y: 700, width: 300, height: 100 }, 'flow at scroll 0');
    assertRect(fb.getRect(sticky), { x: 0, y: 100, width: 400, height: 40 }, 'sticky at scroll 0');
  } finally { fb.detach(); }
});

test('M1271 root fallback stays the viewport rect under scroll', () => {
  const doc = buildDocumentFromHtml('<html><body></body></html>');
  const fb = createLayoutFeedback({
    doc,
    getViewport: () => ({ width: 800, height: 600, scrollY: 500, dpr: 1 }),
  });
  fb.attach();
  // Pin the viewport via a capture context (root fallback reads the pinned
  // viewport; the module never re-reads getViewport()).
  fb.captureLayoutResult({ nodes: new Map() }, { width: 800, height: 600, scrollY: 500, dpr: 1 });
  try {
    assertRect(fb.getRect(doc.documentElement), { x: 0, y: 0, width: 800, height: 600 }, 'documentElement fallback');
    assertRect(fb.getRect(doc.body), { x: 0, y: 0, width: 800, height: 600 }, 'body fallback');
  } finally { fb.detach(); }
});

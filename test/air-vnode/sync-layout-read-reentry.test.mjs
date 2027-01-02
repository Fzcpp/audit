// M1479: VirtualDocument sync layout read convergence + reentrancy guard.
// Pure Node only: real air-vnode VirtualDocument with recording layout providers
// (mock dirty-aware provider and the real air-web-boot layout feedback provider).

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createLayoutFeedback } from '../../src/air-web-boot/layout.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';

const previousInlineProvider = getInlineCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)))),
  {},
);
const coreAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(coreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

const STYLE_DIRTY_MASK = DIRTY.STYLE | DIRTY.CLASS | DIRTY.ATTR | DIRTY.TEXT
  | DIRTY.CHILD_LIST | DIRTY.REMOVE | DIRTY.SUBTREE | DIRTY.PSEUDO_CLASS;

function collectElements(root) {
  const out = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.nodeType === 1) out.push(node);
    for (const child of node.childNodes || []) walk(child);
  };
  walk(root);
  return out;
}

function parsePx(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = parseFloat(String(raw));
  return Number.isFinite(n) ? n : null;
}

function measureNode(node) {
  const style = node.style;
  const inlineW = style ? parsePx(style.width) : null;
  const inlineH = style ? parsePx(style.height) : null;
  const left = style ? parsePx(style.left) ?? 0 : 0;
  const top = style ? parsePx(style.top) ?? 0 : 0;
  let width = inlineW;
  if (width === null && node.classList && node.classList.contains('wide')) width = 300;
  if (width === null) {
    const text = node.textContent || '';
    width = text ? text.length * 10 : 100;
  }
  const height = inlineH === null ? 20 : inlineH;
  return { x: left, y: top, left, top, width, height, right: left + width, bottom: top + height };
}

/** Recording provider rig that models the host contract: dirty reads flush the doc,
 *  resolve styles for dirty-capable masks, run one layout pass and publish a full box map. */
function createDirtyLayoutRig() {
  const doc = createVirtualDocument();
  const published = new Map();
  const events = [];
  const state = {
    flushCalls: 0,
    layoutPasses: 0,
    providerCalls: 0,
    resolveCalls: 0,
    resolvedNodes: [],
    flushMasks: [],
    providerSawPending: [],
    inLayout: false,
    duringLayout: null,
    beforeCommit: null,
    published,
  };
  state.resetCounters = () => {
    state.flushCalls = 0;
    state.layoutPasses = 0;
    state.providerCalls = 0;
    state.resolveCalls = 0;
    state.resolvedNodes = [];
    state.flushMasks = [];
    state.providerSawPending = [];
    events.length = 0;
  };
  state.aggregateMask = (node) => state.flushMasks
    .filter((rec) => rec.node === node)
    .reduce((acc, rec) => acc | rec.mask, 0);

  function provider(node) {
    state.providerCalls += 1;
    state.providerSawPending.push(doc.hasPendingDirty());
    if (state.inLayout) {
      events.push('reentrant-read');
      const publishedBox = published.get(node);
      return publishedBox ? { ...publishedBox } : null;
    }
    if (doc.hasPendingDirty()) {
      state.flushCalls += 1;
      events.push('flush');
      const batch = doc.flushDirtyBatch({ notify: false });
      for (const rec of batch) {
        state.flushMasks.push({ node: rec.node, mask: rec.mask });
        if (rec.mask & STYLE_DIRTY_MASK) {
          state.resolveCalls += 1;
          state.resolvedNodes.push(rec.node);
          events.push('resolve');
        }
      }
      state.layoutPasses += 1;
      events.push('layout');
      state.inLayout = true;
      try {
        const draft = new Map();
        for (const el of collectElements(doc)) draft.set(el, measureNode(el));
        if (typeof state.duringLayout === 'function') state.duringLayout(draft);
        if (typeof state.beforeCommit === 'function') state.beforeCommit(draft);
        published.clear();
        for (const [el, box] of draft) published.set(el, box);
        state.published = published;
      } finally {
        state.inLayout = false;
      }
    }
    const box = published.get(node);
    return box ? { ...box } : null;
  }

  doc._layoutProvider = provider;
  return { doc, provider, state, events, published };
}

// ---------------------------------------------------------------------------
// 1. Sync convergence on dirty reads
// ---------------------------------------------------------------------------

test('dirty text mutation: immediate getBoundingClientRect/clientWidth/scrollWidth return the new box after one sync flush', () => {
  const rig = createDirtyLayoutRig();
  const { doc, state } = rig;
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  assert.equal(el.getBoundingClientRect().width, 100, 'initial layout established');
  state.resetCounters();

  el.textContent = 'x'.repeat(15);
  assert.equal(doc.hasPendingDirty(), true, 'text mutation marked the document dirty');
  const rect = el.getBoundingClientRect();
  assert.equal(rect.width, 150, 'dirty read returned the new layout box');
  assert.equal(rect.height, 20);
  assert.equal(doc.hasPendingDirty(), false, 'sync flush cleared the dirty records');
  assert.equal(state.flushCalls, 1);
  assert.equal(state.layoutPasses, 1);
  assert.deepEqual(state.providerSawPending, [true]);
  assert.ok(state.resolveCalls >= 1, 'style resolution ran for the dirty text record');

  assert.equal(el.clientWidth, 150);
  assert.equal(el.scrollWidth, 150);
  assert.equal(state.flushCalls, 1, 'subsequent reads in the same batch did not re-flush');
  assert.equal(state.layoutPasses, 1);
});

test('dirty class mutation: offsetWidth/offsetHeight converge synchronously before any rAF', () => {
  const rig = createDirtyLayoutRig();
  const { doc, state } = rig;
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  el.getBoundingClientRect();
  state.resetCounters();

  el.className = 'wide';
  assert.equal(doc.hasPendingDirty(), true);
  assert.equal(el.offsetWidth, 300);
  assert.equal(el.offsetHeight, 20);
  assert.equal(doc.hasPendingDirty(), false);
  assert.equal(state.flushCalls, 1);
  assert.equal(state.layoutPasses, 1);
  assert.notEqual(state.aggregateMask(el) & DIRTY.CLASS, 0, 'flush batch carried the CLASS dirty bit');
});

test('style-only dirty mutation resolves styles before layout on a sync read', () => {
  const rig = createDirtyLayoutRig();
  const { doc, state, events } = rig;
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  el.getBoundingClientRect();
  state.resetCounters();
  events.length = 0;

  el.style.width = '250px';
  assert.equal(doc.hasPendingDirty(), true);
  assert.equal(el.clientWidth, 250, 'style-dependent width applied before returning');
  assert.equal(doc.hasPendingDirty(), false);
  assert.notEqual(state.aggregateMask(el) & DIRTY.STYLE, 0, 'flush batch carried the STYLE dirty bit');
  assert.ok(state.resolveCalls >= 1, 'resolveDirty ran for the style-dirty record');
  assert.ok(state.resolvedNodes.includes(el));
  const resolveIndex = events.indexOf('resolve');
  const layoutIndex = events.indexOf('layout');
  assert.ok(resolveIndex >= 0 && layoutIndex > resolveIndex, `style resolution must precede layout: ${events.join(',')}`);
});

test('dirty subtree read converges parent and child boxes with one coalesced flush', () => {
  const rig = createDirtyLayoutRig();
  const { doc, state } = rig;
  const parent = doc.createElement('div');
  const child = doc.createElement('div');
  parent.appendChild(child);
  doc.body.appendChild(parent);
  parent.getBoundingClientRect();
  child.getBoundingClientRect();
  state.resetCounters();

  child.style.width = '180px';
  const parentRect = parent.getBoundingClientRect();
  assert.equal(parentRect.width, 100);
  assert.equal(state.flushCalls, 1, 'parent read flushed the dirty subtree');
  assert.equal(child.clientWidth, 180, 'child read observed the flushed box');
  assert.equal(state.flushCalls, 1, 'child read reused the same dirty generation');
  assert.equal(state.layoutPasses, 1);

  child.removeAttribute('style');
  child.textContent = 'x'.repeat(9);
  assert.equal(child.getBoundingClientRect().width, 90, 'inline width removed with text-driven layout');
  assert.equal(state.flushCalls, 2);
  assert.equal(state.layoutPasses, 2);
});

test('scrollWidth/scrollHeight/offsetLeft/offsetTop derive from the synchronously flushed box', () => {
  const rig = createDirtyLayoutRig();
  const { doc, state } = rig;
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  el.getBoundingClientRect();
  state.resetCounters();

  el.style.left = '15px';
  el.style.top = '25px';
  el.style.width = '210px';
  el.style.height = '45px';
  assert.equal(el.offsetLeft, 15);
  assert.equal(el.offsetTop, 25);
  assert.equal(el.offsetWidth, 210);
  assert.equal(el.offsetHeight, 45);
  assert.equal(el.clientWidth, 210);
  assert.equal(el.clientHeight, 45);
  assert.equal(el.scrollWidth, 210);
  assert.equal(el.scrollHeight, 45);
  assert.equal(state.flushCalls, 1);
  assert.equal(state.layoutPasses, 1);
});

test('getClientRects on a dirty element with an array-returning function provider returns the updated list', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  let pendingFlush = 0;
  let width = 100;
  doc._layoutProvider = (node) => {
    if (doc.hasPendingDirty()) {
      pendingFlush += 1;
      doc.flushDirtyBatch({ notify: false });
      width = parsePx(node.style.width) ?? width;
    }
    return node === el ? [{ x: 1, y: 2, w: width, h: 12 }] : null;
  };

  el.getClientRects();
  el.style.width = '190px';
  const list = el.getClientRects();
  assert.equal(list.length, 1);
  assert.equal(list[0].width, 190);
  assert.equal(list[0].height, 12);
  assert.equal(pendingFlush, 2, 'initial read + dirty read each flushed once');
  assert.equal(el.getBoundingClientRect().width, 190);
});

test('repeated alternating mutation/read interleavings stay deterministic', () => {
  const rig = createDirtyLayoutRig();
  const { doc, state } = rig;
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  el.getBoundingClientRect();
  state.resetCounters();

  for (let i = 0; i < 12; i += 1) {
    const phase = i % 3;
    let expected;
    if (phase === 0) {
      el.textContent = '';
      el.className = '';
      const width = 120 + i;
      el.style.width = `${width}px`;
      expected = width;
    } else if (phase === 1) {
      el.removeAttribute('style');
      el.className = '';
      el.textContent = 'x'.repeat(10 + i);
      expected = (10 + i) * 10;
    } else {
      el.removeAttribute('style');
      el.textContent = '';
      const wide = i % 2 === 1;
      el.className = wide ? 'wide' : '';
      expected = wide ? 300 : 100;
    }
    assert.equal(doc.hasPendingDirty(), true, `iteration ${i} marked dirty`);
    assert.equal(el.getBoundingClientRect().width, expected, `iteration ${i} rect width`);
    assert.equal(el.clientWidth, expected, `iteration ${i} clientWidth`);
    assert.equal(el.scrollWidth, expected, `iteration ${i} scrollWidth`);
    assert.equal(doc.hasPendingDirty(), false);
    assert.equal(state.flushCalls, i + 1);
    assert.equal(state.layoutPasses, i + 1);
    assert.equal(el.getBoundingClientRect().width, expected, `iteration ${i} clean reread`);
    assert.equal(state.flushCalls, i + 1, `iteration ${i} clean reread did not re-flush`);
  }
});

test('clean read fast path does not flush, resolve or run layout', () => {
  const rig = createDirtyLayoutRig();
  const { doc, state } = rig;
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  el.getBoundingClientRect();
  state.resetCounters();

  for (let i = 0; i < 5; i += 1) assert.equal(el.getBoundingClientRect().width, 100);
  assert.equal(el.clientWidth, 100);
  assert.equal(el.offsetWidth, 100);
  assert.equal(el.scrollWidth, 100);
  assert.equal(state.flushCalls, 0);
  assert.equal(state.layoutPasses, 0);
  assert.equal(state.resolveCalls, 0);
  assert.ok(state.providerCalls >= 8, 'reads still went straight through the provider');
  assert.equal(state.providerSawPending.every((v) => v === false), true);
});

// ---------------------------------------------------------------------------
// 2. Reentrancy during layout: last published box, one layout pass
// ---------------------------------------------------------------------------

test('layout pass reentrantly reading the same and another node triggers one layout pass and inner reads return last published boxes', () => {
  const rig = createDirtyLayoutRig();
  const { doc, state } = rig;
  const a = doc.createElement('div');
  const b = doc.createElement('div');
  a.style.width = '10px';
  b.style.width = '20px';
  doc.body.append(a, b);
  assert.equal(a.getBoundingClientRect().width, 10);
  assert.equal(b.getBoundingClientRect().width, 20);
  state.resetCounters();

  const inner = {};
  state.duringLayout = () => {
    inner.aRect = a.getBoundingClientRect();
    inner.bRect = b.getBoundingClientRect();
    inner.aClient = a.clientWidth;
    inner.bOffset = b.offsetWidth;
  };
  a.style.width = '100px';
  b.style.width = '200px';
  const outer = a.getBoundingClientRect();
  assert.equal(state.layoutPasses, 1, 'reentrant reads did not recurse into layout');
  assert.equal(state.flushCalls, 1);
  assert.equal(state.inLayout, false);
  assert.equal(inner.aRect.width, 10, 'inner same-node read returned the last published box');
  assert.equal(inner.bRect.width, 20, 'inner other-node read returned the last published box');
  assert.equal(inner.aClient, 10);
  assert.equal(inner.bOffset, 20);
  assert.equal(outer.width, 100, 'outer read returned the committed new box');
  assert.equal(b.getBoundingClientRect().width, 200);
  assert.equal(state.layoutPasses, 1, 'post-layout reads reused the committed boxes');
});

test('reentrant clientWidth/scrollWidth/offsetWidth reads inside a layout callback return published boxes without recursive layout', () => {
  const rig = createDirtyLayoutRig();
  const { doc, state } = rig;
  const a = doc.createElement('div');
  const b = doc.createElement('div');
  a.style.width = '10px';
  b.style.width = '20px';
  doc.body.append(a, b);
  a.getBoundingClientRect();
  state.resetCounters();

  const inner = {};
  state.duringLayout = () => {
    inner.bClient = b.clientWidth;
    inner.bScroll = b.scrollWidth;
    inner.bOffset = b.offsetWidth;
    inner.bHeight = b.clientHeight;
  };
  b.style.width = '260px';
  b.style.height = '35px';
  const outer = b.getBoundingClientRect();
  assert.equal(state.layoutPasses, 1);
  assert.equal(inner.bClient, 20);
  assert.equal(inner.bScroll, 20);
  assert.equal(inner.bOffset, 20);
  assert.equal(inner.bHeight, 20);
  assert.equal(outer.width, 260);
  assert.equal(outer.height, 35);
  assert.equal(b.clientWidth, 260);
});

test('first-ever layout reentrant read returns a finite zero rect (no draft or NaN) before boxes are published', () => {
  const rig = createDirtyLayoutRig();
  const { doc, state } = rig;
  const el = doc.createElement('div');
  el.textContent = 'x'.repeat(14);
  doc.body.appendChild(el);
  const inner = {};
  state.duringLayout = () => {
    inner.rect = el.getBoundingClientRect();
    inner.client = el.clientWidth;
    inner.scroll = el.scrollWidth;
  };

  const outer = el.getBoundingClientRect();
  assert.equal(state.layoutPasses, 1);
  assert.equal(state.flushCalls, 1);
  assert.deepEqual(inner.rect, { x: 0, y: 0, width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 });
  for (const value of Object.values(inner.rect)) assert.equal(Number.isFinite(value), true);
  assert.equal(inner.client, 0);
  assert.equal(inner.scroll, 0);
  assert.equal(outer.width, 140);
  assert.equal(el.getBoundingClientRect().width, 140, 'subsequent read sees the published box');
  assert.equal(state.layoutPasses, 1);
});

test('callback-driven mutation during layout (rAF-during-layout analog) reads published boxes without recursive flush and lands next pass', () => {
  const rig = createDirtyLayoutRig();
  const { doc, state } = rig;
  const a = doc.createElement('div');
  const b = doc.createElement('div');
  a.style.width = '20px';
  b.style.width = '20px';
  doc.body.append(a, b);
  a.getBoundingClientRect();
  state.resetCounters();

  const inner = {};
  state.duringLayout = () => {
    b.style.width = '77px';
    inner.pendingInside = doc.hasPendingDirty();
    inner.bRect = b.getBoundingClientRect();
    inner.bClient = b.clientWidth;
  };
  a.style.width = '50px';
  const outerA = a.getBoundingClientRect();
  assert.equal(outerA.width, 50);
  assert.equal(state.layoutPasses, 1, 'nested callback read did not start a second layout inside the pass');
  assert.equal(state.flushCalls, 1);
  assert.equal(inner.pendingInside, true, 'callback mutation queued a new dirty generation');
  assert.equal(inner.bRect.width, 20, 'callback read got the last published box, not the draft');
  assert.equal(inner.bClient, 20);
  assert.equal(doc.hasPendingDirty(), true, 'callback mutation remains pending after the outer pass');

  const nextB = b.getBoundingClientRect();
  assert.equal(nextB.width, 77, 'next read converges the pending mutation');
  assert.equal(state.layoutPasses, 2);
  assert.equal(state.flushCalls, 2);
  assert.equal(doc.hasPendingDirty(), false);
});

// ---------------------------------------------------------------------------
// 3. Bounded fail-fast guard, lock cleanup and input sanitization
// ---------------------------------------------------------------------------

test('pathological recursive layoutProvider throws bounded LayoutReadReentryError instead of a stack overflow', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  let calls = 0;
  doc._layoutProvider = () => {
    calls += 1;
    return el.getBoundingClientRect();
  };
  let caught = null;
  try {
    el.getBoundingClientRect();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error, 'bounded error was thrown');
  assert.notEqual(caught.name, 'RangeError', 'must not degrade into a V8 stack overflow');
  assert.equal(caught.name, 'LayoutReadReentryError');
  assert.equal(caught.code, 'ERR_LAYOUT_READ_DEPTH_EXCEEDED');
  assert.match(caught.message, /reentry depth/i);
  assert.equal(calls, 32, 'provider invocations stopped at MAX_LAYOUT_READ_DEPTH');
});

test('after catching the reentry depth error, later reads work again (guard depth unwound)', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  let recursive = true;
  let calls = 0;
  let width = 55;
  doc._layoutProvider = () => {
    calls += 1;
    if (recursive) return el.getBoundingClientRect();
    return { x: 0, y: 0, width, height: 12 };
  };
  assert.throws(() => el.getBoundingClientRect(), (err) => err.code === 'ERR_LAYOUT_READ_DEPTH_EXCEEDED');
  const callsAfterOverflow = calls;
  recursive = false;
  const rect = el.getBoundingClientRect();
  assert.equal(rect.width, 55);
  assert.equal(calls, callsAfterOverflow + 1, 'one provider call served the recovered read');
  assert.equal(el.clientWidth, 55);
  width = 70;
  assert.equal(el.offsetWidth, 70, 'recovered document keeps reading fresh provider boxes');
  assert.equal(calls, callsAfterOverflow + 3);
});

test('throwing layoutProvider leaves the reentrancy guard unstuck for the next read', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  let mode = 'throw';
  let calls = 0;
  doc._layoutProvider = () => {
    calls += 1;
    if (mode === 'throw') throw new Error('provider exploded');
    return { x: 0, y: 0, width: 42, height: 12 };
  };
  assert.throws(() => el.getBoundingClientRect(), /provider exploded/);
  assert.equal(calls, 1);
  mode = 'ok';
  assert.equal(el.getBoundingClientRect().width, 42);
  assert.equal(calls, 2);
  assert.equal(el.clientWidth, 42);
  assert.equal(calls, 3);
  mode = 'throw';
  assert.throws(() => el.offsetWidth, /provider exploded/);
  mode = 'ok';
  assert.equal(el.scrollWidth, 42, 'guard reset again after a second throw');
});

test('exception thrown after a nested reentrant read unwinds depth and the next layout pass runs normally', () => {
  const rig = createDirtyLayoutRig();
  const { doc, state } = rig;
  const a = doc.createElement('div');
  const b = doc.createElement('div');
  a.style.width = '10px';
  b.style.width = '20px';
  doc.body.append(a, b);
  a.getBoundingClientRect();
  state.resetCounters();

  const inner = {};
  let throwOnce = true;
  state.duringLayout = () => {
    inner.b = b.getBoundingClientRect();
  };
  state.beforeCommit = () => {
    if (throwOnce) {
      throwOnce = false;
      throw new Error('layout commit failed');
    }
  };
  a.style.width = '120px';
  assert.throws(() => a.getBoundingClientRect(), /layout commit failed/);
  assert.equal(inner.b.width, 20, 'nested read returned the last published box before the throw');
  assert.equal(state.layoutPasses, 1);
  assert.equal(state.inLayout, false, 'provider layout flag unwound');
  assert.equal(doc.hasPendingDirty(), false, 'the failed pass had already taken the dirty batch');

  a.style.width = '130px';
  const recovered = a.getBoundingClientRect();
  assert.equal(recovered.width, 130, 'next layout pass ran normally and returned the new box');
  assert.equal(state.layoutPasses, 2);
  assert.equal(state.flushCalls, 2);
  assert.equal(doc.hasPendingDirty(), false);
});

test('reentrancy depth guard is tracked per document', () => {
  const docA = createVirtualDocument();
  const elA = docA.createElement('div');
  docA.body.appendChild(elA);
  docA._layoutProvider = () => elA.getBoundingClientRect();
  assert.throws(() => elA.getBoundingClientRect(), (err) => err.code === 'ERR_LAYOUT_READ_DEPTH_EXCEEDED');

  const docB = createVirtualDocument();
  const elB = docB.createElement('div');
  docB.body.appendChild(elB);
  docB._layoutProvider = () => ({ x: 0, y: 0, width: 33, height: 11 });
  assert.equal(elB.getBoundingClientRect().width, 33, 'other document unaffected by docA depth error');

  docA._layoutProvider = () => ({ x: 0, y: 0, width: 44, height: 11 });
  assert.equal(elA.getBoundingClientRect().width, 44, 'docA recovered after provider replacement');
});

test('malformed provider rects sanitize NaN/Infinity/undefined into finite values', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  let first = true;
  doc._layoutProvider = () => {
    if (first) {
      first = false;
      return { left: NaN, top: undefined, width: Infinity, height: null, right: 'oops', bottom: {}, x: 4, y: 6 };
    }
    return { x: 0, y: 0, width: NaN, height: 12 };
  };
  const rect = el.getBoundingClientRect();
  for (const value of Object.values(rect)) assert.equal(Number.isFinite(value), true, `finite field in ${JSON.stringify(rect)}`);
  assert.equal(rect.width, 0);
  assert.equal(rect.height, 0);
  assert.equal(rect.x, 4);
  assert.equal(rect.y, 6);
  assert.equal(rect.left, 4);
  assert.equal(rect.top, 6);

  const partial = el.getBoundingClientRect();
  for (const value of Object.values(partial)) assert.equal(Number.isFinite(value), true);
  assert.equal(partial.width, 0);
  assert.equal(partial.height, 12);
  assert.equal(el.clientWidth, 0);
  assert.equal(el.clientHeight, 12);
});

test('malformed draft box read during reentry stays finite and never leaks NaN', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  let inLayout = false;
  const inner = {};
  doc._layoutProvider = (node) => {
    if (inLayout) return { x: NaN, y: undefined, width: NaN, height: 10, left: 'bad' };
    inLayout = true;
    try {
      inner.rect = node.getBoundingClientRect();
      inner.client = node.clientWidth;
    } finally {
      inLayout = false;
    }
    return { x: 0, y: 0, width: 130, height: 10 };
  };
  const outer = el.getBoundingClientRect();
  for (const value of Object.values(inner.rect)) assert.equal(Number.isFinite(value), true);
  assert.equal(inner.rect.width, 0);
  assert.equal(inner.rect.height, 10);
  assert.equal(inner.client, 0);
  assert.equal(outer.width, 130);
});

test('object provider list recursion through getClientRects is depth-bounded and recovers', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  let calls = 0;
  doc._layoutProvider = {
    getClientRects(node) {
      calls += 1;
      return node.getClientRects();
    },
  };
  let caught = null;
  try {
    el.getClientRects();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error);
  assert.equal(caught.name, 'LayoutReadReentryError');
  assert.equal(caught.code, 'ERR_LAYOUT_READ_DEPTH_EXCEEDED');
  assert.equal(calls, 32);

  doc._layoutProvider = {
    getClientRects: () => [{ x: 0, y: 0, width: 8, height: 4 }],
  };
  const rects = el.getClientRects();
  assert.equal(rects.length, 1);
  assert.equal(rects[0].width, 8);
  assert.equal(rects[0].height, 4);
});

test('throwing object provider list method resets the guard for getBoundingClientRect and later list reads', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  let throwOnce = true;
  doc._layoutProvider = {
    getRect: () => ({ x: 1, y: 2, width: 30, height: 10 }),
    getClientRects: () => {
      if (throwOnce) {
        throwOnce = false;
        throw new Error('rect list boom');
      }
      return [{ x: 1, y: 2, width: 30, height: 10 }];
    },
  };
  assert.throws(() => el.getClientRects(), /rect list boom/);
  assert.equal(el.getBoundingClientRect().width, 30, 'getRect path still works after list throw');
  const rects = el.getClientRects();
  assert.equal(rects.length, 1);
  assert.equal(rects[0].width, 30);
  assert.equal(el.offsetHeight, 10);
});

test('object provider boxes table and getRect paths keep existing read semantics under the guard', () => {
  const doc = createVirtualDocument();
  const el = doc.createElement('div');
  doc.body.appendChild(el);
  doc._layoutProvider = { boxes: new Map([[el, { left: 10, top: 20, width: 300, height: 150 }]]) };
  assert.equal(el.clientWidth, 300);
  assert.equal(el.clientHeight, 150);
  assert.deepEqual(el.getBoundingClientRect(), { x: 10, y: 20, width: 300, height: 150, left: 10, top: 20, right: 310, bottom: 170 });
  doc._layoutProvider = { getRect: (node) => (node === el ? { left: 5, top: 6, right: 25, bottom: 16 } : null) };
  assert.equal(el.offsetWidth, 20);
  assert.equal(el.offsetHeight, 10);
  assert.equal(el.getBoundingClientRect().right, 25);
  doc._layoutProvider = null;
  assert.deepEqual(el.getBoundingClientRect(), { x: 0, y: 0, width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 });
});

// ---------------------------------------------------------------------------
// 4. Real host provider (air-web-boot layout feedback) integration
// ---------------------------------------------------------------------------

function createFeedbackRig() {
  const live = buildDocumentFromHtml('<html><body><div id="box"></div><div id="other"></div></body></html>');
  live.flushDirtyBatch({ notify: false });
  const box = live.getElementById('box');
  const other = live.getElementById('other');
  let flushCalls = 0;
  const rig = {
    live,
    box,
    other,
    feedback: null,
    get flushCalls() { return flushCalls; },
    onFlush: null,
  };
  const flushGeometry = (node) => {
    flushCalls += 1;
    if (typeof rig.onFlush === 'function') return rig.onFlush(node, rig.feedback);
    live.flushDirtyBatch({ notify: false });
    const width = parsePx(box.style.width) ?? 10;
    rig.feedback.captureLayoutResult({ nodes: new Map([[box, { x: 0, y: 0, w: width, h: 8 }]]) }, { width: 400, height: 300 });
    return true;
  };
  rig.feedback = createLayoutFeedback({
    doc: live,
    getViewport: () => ({ width: 400, height: 300, dpr: 1 }),
    flushGeometry,
  });
  rig.feedback.attach();
  rig.feedback.attachAssembly({ doc: live, layoutEngine: { layoutTree() { return { nodes: new Map() }; } } });
  rig.feedback.captureLayoutResult({ nodes: new Map([[box, { x: 0, y: 0, w: 10, h: 8 }]]) }, { width: 400, height: 300 });
  return rig;
}

test('layout feedback provider: dirty node read synchronously flushes, coalesces repeated reads and starts a new generation on mutation', () => {
  const rig = createFeedbackRig();
  const { live, box, feedback } = rig;
  assert.equal(box.getBoundingClientRect().width, 10);
  assert.equal(rig.flushCalls, 0);

  box.style.width = '44px';
  assert.equal(live.hasPendingDirty(), true);
  const rect = box.getBoundingClientRect();
  assert.equal(rect.width, 44, 'dirty read flushed style+layout synchronously');
  assert.equal(rig.flushCalls, 1);
  assert.equal(live.hasPendingDirty(), false);
  assert.equal(box.clientWidth, 44);
  assert.equal(box.scrollWidth, 44);
  for (let i = 0; i < 8; i += 1) box.getBoundingClientRect();
  assert.equal(rig.flushCalls, 1, 'repeated reads in one dirty generation are coalesced');
  assert.equal(feedback.getStats().geometryFlushes, 1);

  box.style.width = '77px';
  assert.equal(box.clientWidth, 77);
  assert.equal(rig.flushCalls, 2, 'a fresh mutation triggers exactly one more flush');
  assert.equal(feedback.getStats().geometryFlushes, 2);
});

test('layout feedback provider: reentrant node read during flush returns last published box; throwing flush leaves lock unstuck', () => {
  const rig = createFeedbackRig();
  const { live, box } = rig;
  assert.equal(box.getBoundingClientRect().width, 10);
  const nested = [];
  rig.onFlush = () => {
    live.flushDirtyBatch({ notify: false });
    nested.push(box.getBoundingClientRect().width);
    nested.push(box.clientWidth);
    rig.feedback.captureLayoutResult({ nodes: new Map([[box, { x: 4, y: 5, w: 30, h: 20 }]]) }, { width: 400, height: 300 });
    return true;
  };
  box.style.width = '30px';
  const outer = box.getBoundingClientRect();
  assert.equal(rig.flushCalls, 1);
  assert.deepEqual(nested, [10, 10], 'reentrant read returned the last published box, no recursive flush');
  assert.equal(outer.width, 30);
  assert.equal(live.hasPendingDirty(), false);

  // A throwing flushGeometry must reset layout.mjs flushing and let a later read flush again.
  rig.onFlush = () => {
    throw new Error('flush boom');
  };
  live.markDirty(box, DIRTY.STYLE);
  assert.throws(
    () => box.getBoundingClientRect(),
    (err) => err.code === 'AIR_WEB_BOOT_LAYOUT_FLUSH_FAILED'
      && err.cause instanceof Error
      && err.cause.message === 'flush boom',
  );
  assert.equal(rig.flushCalls, 2, 'throwing flush was attempted');
  assert.equal(live.hasPendingDirty(), true, 'unflushed dirty records remain pending');

  rig.onFlush = () => {
    live.flushDirtyBatch({ notify: false });
    rig.feedback.captureLayoutResult({ nodes: new Map([[box, { x: 4, y: 5, w: 66, h: 20 }]]) }, { width: 400, height: 300 });
    return true;
  };
  const recovered = box.getBoundingClientRect();
  assert.equal(rig.flushCalls, 3, 'throwing flush left the flush lock unstuck');
  assert.equal(recovered.width, 66);
  assert.equal(live.hasPendingDirty(), false);
});

test('layout feedback provider: invalidateBoxes triggers one bounded flush per node read and serves fresh boxes', () => {
  const rig = createFeedbackRig();
  const { live, box, feedback } = rig;
  assert.equal(box.getBoundingClientRect().width, 10);
  feedback.invalidateBoxes();
  let nextWidth = 90;
  rig.onFlush = () => {
    live.flushDirtyBatch({ notify: false });
    feedback.captureLayoutResult({ nodes: new Map([[box, { x: 0, y: 0, w: nextWidth, h: 8 }]]) }, { width: 400, height: 300 });
    return true;
  };
  const fresh = box.getBoundingClientRect();
  assert.equal(fresh.width, 90, 'post-invalidate read flushed instead of serving stale boxes');
  assert.equal(rig.flushCalls, 1);
  for (let i = 0; i < 5; i += 1) box.getBoundingClientRect();
  assert.equal(rig.flushCalls, 1, 'repeated reads after the flush are coalesced');

  nextWidth = 123;
  feedback.invalidateBoxes();
  assert.equal(box.clientWidth, 123);
  assert.equal(rig.flushCalls, 2);
});

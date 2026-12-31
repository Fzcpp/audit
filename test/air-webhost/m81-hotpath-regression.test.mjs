/**
 * M81 hot-path regressions (round 3 for the virtual window shim).
 *
 * Each test pins one optimization from this batch mutation-sensitively:
 * - computed-style.mjs: snapshots built from the full known key set
 *   (including the derived border-width shorthand) adopt the template
 *   shape (values arrive as strings, ownKeys in insertion order, the
 *   outline-color/border-width extras read through the camel map), while
 *   sparse/extra-key/non-string/non-plain inputs fall through to the
 *   per-entry build with identical observable behavior. Object.prototype
 *   members resolve through the Reflect fallthrough, the legacy wordWrap
 *   name stays an unknown proxy property (only getPropertyValue resolves
 *   it via normalizePropName), and cssFloat/float stay unknown names.
 *   Custom properties are read exactly once on both paths; the dirty
 *   probe fires once on a clean poll and re-probes after a flush so the
 *   invalidate gate always judges post-flush state.
 * - timers.mjs: the platform queue maintains its pending count and
 *   earliest deadline incrementally, so adding N pending timeouts no
 *   longer scans the queue per add; cancelling the earliest record,
 *   interval re-arm, platform-frame records (never counted pending),
 *   and disposing all keep the pump schedule and pendingCount exact.
 * - url.mjs: VURLSearchParams.toString() memoizes the serialized query
 *   against the entries identity+version in a WeakMap (no own cache
 *   fields, frozen params keep working); every mutator (append/set/
 *   delete/sort) and every entries-swap path (VURL search/href setters,
 *   _replaceParts) invalidates it, and entry pairs are frozen so in-place
 *   mutation cannot desync the memo from get(), so href stays in sync.
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  createComputedStyleService,
  ComputedStyleSnapshot,
  COMPUTED_STYLE_PROPERTIES,
  COMPUTED_STYLE_INITIAL_VALUES,
} from '../../src/air-webhost/index.mjs';
import { getSnapshotFastPathAdoptions } from '../../src/air-webhost/computed-style.mjs';
import { createPlatformTimerQueue } from '../../src/air-webhost/timers.mjs';
import { VURL, VURLSearchParams } from '../../src/air-webhost/url.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { compileCssTextsToRules } from '../air-compiler/css-text-test-helper.mjs';

const CORE_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
);
const coreExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_PATH))),
  {},
).exports;
const inlineCoreAdapter = createInlineCoreAdapter({ exports: coreExports, memory: coreExports.memory });
const valueCoreAdapter = createValueCoreAdapter({ exports: coreExports, memory: coreExports.memory });
let priorInlineProvider = null;
let priorValueProvider = null;

before(() => {
  priorInlineProvider = getInlineCoreAdapterProvider();
  priorValueProvider = getValueCoreAdapterProvider();
  setInlineCoreAdapterProvider(inlineCoreAdapter);
  setValueCoreAdapterProvider(valueCoreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
  setValueCoreAdapterProvider(priorValueProvider);
});

function kernelResolver(cssTexts) {
  const compiled = compileCssTextsToRules(Array.isArray(cssTexts) ? cssTexts : [cssTexts]);
  const harness = createKernelTestHarness(compiled.rules);
  const resolveOptionsOf = (options) => ({
    viewport: options && options.viewport && typeof options.viewport === 'object'
      ? options.viewport
      : { width: 800, height: 600 },
    allowNodeErrors: true,
  });
  const rootOf = (node) => {
    let cur = node;
    let top = node;
    const seen = new Set();
    while (cur && typeof cur === 'object' && !seen.has(cur)) {
      seen.add(cur);
      top = cur;
      if (!cur.parentNode) break;
      cur = cur.parentNode;
    }
    return top;
  };
  const view = {
    get styleKernelMode() { return 'kernel'; },
    get kernelFacade() { return harness.kernel; },
    resolveTree: (root, opts) => harness.resolveTree(root, resolveOptionsOf(opts)),
    resolveNode: (node, opts) => {
      harness.resolveTree(rootOf(node), resolveOptionsOf(opts));
      return harness.getStyleRecordV2(node);
    },
    resolvePseudo: (node, pseudo, opts) => {
      harness.resolveTree(rootOf(node), resolveOptionsOf(opts));
      return harness.getStyleRecordV2(node, pseudo);
    },
    getStyleRecordV2: (node, pseudo) => harness.getStyleRecordV2(node, pseudo),
    getStyleRecordV2SideTables: () => harness.getStyleRecordV2SideTables(),
    getComputedBox: (node, pseudo) => harness.getComputedBox(node, pseudo),
    getPseudoContent: (node, pseudo, opts) => harness.getPseudoContent(node, pseudo, resolveOptionsOf(opts)),
    getPseudoRules: (...args) => harness.getPseudoRules(...args),
    getRawCustom: (node, pseudo, opts) => harness.getRawCustom(node, pseudo, opts),
    invalidate: () => 0,
    invalidateAll: () => harness.invalidateAll(),
    dispose: () => harness.dispose(),
  };
  class KernelCustomCache extends Map {
    get(node) {
      const rawCustom = harness.getRawCustom(node);
      return rawCustom instanceof Map ? { rawCustom } : undefined;
    }
  }
  class KernelPseudoCustomCache extends Map {
    get(node) {
      const byPseudo = new Map();
      for (const pseudo of harness.pseudoElementNames) {
        const rawCustom = harness.getRawCustom(node, pseudo);
        if (rawCustom instanceof Map) byPseudo.set(pseudo, { rawCustom });
      }
      return byPseudo;
    }
  }
  Object.defineProperty(view, '_cache', { value: new KernelCustomCache(), enumerable: false });
  Object.defineProperty(view, '_pseudoCache', { value: new KernelPseudoCustomCache(), enumerable: false });
  return view;
}

function fullValues(overrides = {}) {
  const values = {};
  for (const prop of COMPUTED_STYLE_PROPERTIES) {
    values[prop] = Object.prototype.hasOwnProperty.call(COMPUTED_STYLE_INITIAL_VALUES, prop)
      ? COMPUTED_STYLE_INITIAL_VALUES[prop]
      : '';
  }
  for (const key of Object.keys(COMPUTED_STYLE_INITIAL_VALUES)) {
    if (!Object.prototype.hasOwnProperty.call(values, key)) {
      values[key] = COMPUTED_STYLE_INITIAL_VALUES[key];
    }
  }
  values['border-width'] = '0px';
  for (const [key, value] of Object.entries(overrides)) values[key] = value;
  return values;
}

test('M81 computed style: full-key-set snapshots adopt the template without changing reads', () => {
  const before = getSnapshotFastPathAdoptions();
  const snap = new ComputedStyleSnapshot({
    values: fullValues({ color: 'rgb(255, 0, 0)', 'margin-top': '4px' }),
    custom: { '--brand': 'blue' },
  });
  assert.equal(getSnapshotFastPathAdoptions(), before + 1);
  assert.equal(snap.color, 'rgb(255, 0, 0)');
  assert.equal(snap.marginTop, '4px');
  assert.equal(snap['--brand'], 'blue');
  assert.equal(snap.getPropertyValue('color'), 'rgb(255, 0, 0)');
  assert.equal(snap.getPropertyValue('margin-top'), '4px');
  // outline-color rides INITIAL_VALUES but sits outside the indexable list;
  // border-width is the derived shorthand buildSnapshotValues appends.
  assert.equal(snap.outlineColor, 'rgb(0, 0, 0)');
  assert.equal(Object.keys(snap).includes('outlineColor'), true);
  assert.equal(snap.borderWidth, '0px');
  assert.equal(Object.keys(snap).includes('borderWidth'), true);
  assert.equal(snap.length, COMPUTED_STYLE_PROPERTIES.length);
  assert.equal(snap.item(COMPUTED_STYLE_PROPERTIES.length), '');
  // wordWrap is not a proxy property; only getPropertyValue normalizes it.
  assert.equal(snap.wordWrap, undefined);
  assert.equal(Object.keys(snap).includes('wordWrap'), false);
  assert.equal('wordWrap' in snap, false);
  assert.equal(Object.getOwnPropertyDescriptor(snap, 'wordWrap'), undefined);
  assert.equal(snap.getPropertyValue('wordWrap'), 'normal');
  // cssFloat/float carried no values key before and still read undefined.
  assert.equal(snap.cssFloat, undefined);
  assert.equal(snap.float, undefined);
  assert.equal(snap.getPropertyValue('float'), '');
  const keys = Object.keys(snap);
  assert.equal(keys.includes('color'), true);
  assert.equal(keys.includes('--brand'), true);
  assert.equal(keys.includes('marginTop'), true);
  // Mutating a returned keys array must not corrupt the next enumeration.
  keys.push('bogus');
  assert.equal(Object.keys(snap).includes('bogus'), false);
  for (let i = 0; i < 2000; i += 1) {
    const s = new ComputedStyleSnapshot({
      values: fullValues({ color: 'rgb(255, 0, 0)' }),
      custom: { '--brand': 'blue' },
    });
    assert.equal(s.color, 'rgb(255, 0, 0)');
    assert.equal(s['--brand'], 'blue');
  }
});

test('M81 computed style: sparse, extra-key and non-string inputs keep the slow-path semantics', () => {
  const sparse = new ComputedStyleSnapshot({ values: { color: 'red', zzz: '1' }, custom: {} });
  assert.equal(sparse.color, 'red');
  assert.equal(sparse.zzz, '1');
  assert.deepEqual(Object.keys(sparse), ['color', 'zzz']);
  assert.equal(sparse['--missing'], undefined);
  const beforeExtra = getSnapshotFastPathAdoptions();
  const extra = new ComputedStyleSnapshot({
    values: { ...fullValues({ color: 'rgb(0, 128, 0)' }), bogus: 'x' },
    custom: {},
  });
  assert.equal(getSnapshotFastPathAdoptions(), beforeExtra);
  assert.equal(extra.color, 'rgb(0, 128, 0)');
  assert.equal(extra.bogus, 'x');
  assert.equal(Object.keys(extra).includes('bogus'), true);
  const numeric = new ComputedStyleSnapshot({
    values: { ...fullValues({ color: 'rgb(1, 2, 3)', width: 42 }), },
    custom: { '--n': 7 },
  });
  assert.equal(numeric.width, '42');
  assert.equal(numeric['--n'], '7');
  const nullish = new ComputedStyleSnapshot({
    values: { color: null, 'margin-top': undefined },
    custom: { '--x': null },
  });
  assert.equal(nullish.color, '');
  assert.equal(nullish['--x'], '');
  const inherited = Object.create({ color: 'rgb(9, 9, 9)' });
  inherited['margin-top'] = '1px';
  const fromInherited = new ComputedStyleSnapshot({ values: inherited, custom: Object.create(null) });
  assert.equal(fromInherited.marginTop, '1px');
  assert.equal(Object.keys(fromInherited).includes('color'), false);
});

test('M81 computed style: Object.prototype members and wordWrap keep the per-entry trap semantics', () => {
  const shapes = [
    { values: fullValues({ color: 'rgb(255, 0, 0)' }), custom: { '--brand': 'blue' } },
    { values: { color: 'red', zzz: '1' }, custom: {} },
  ];
  for (const data of shapes) {
    const snap = new ComputedStyleSnapshot(data);
    assert.equal(typeof snap.toString, 'function');
    assert.equal(String(snap), '[object Object]');
    assert.equal('toString' in snap, true);
    assert.equal(Object.getOwnPropertyDescriptor(snap, 'toString'), undefined);
    assert.equal(snap.constructor, ComputedStyleSnapshot);
    assert.equal('constructor' in snap, true);
    assert.equal(typeof snap.hasOwnProperty, 'function');
    assert.equal(typeof snap.valueOf, 'function');
    assert.equal(typeof snap.toLocaleString, 'function');
    assert.equal(snap.__proto__, Object.getPrototypeOf(snap));
    assert.equal('__proto__' in snap, true);
    assert.equal(Object.getOwnPropertyDescriptor(snap, '__proto__'), undefined);
    // wordWrap stays unknown to the proxy traps; only getPropertyValue
    // resolves it through normalizePropName.
    assert.equal(snap.wordWrap, undefined);
    assert.equal('wordWrap' in snap, false);
    assert.equal(Object.getOwnPropertyDescriptor(snap, 'wordWrap'), undefined);
    assert.equal(Object.keys(snap).includes('wordWrap'), false);
  }
  assert.equal(new ComputedStyleSnapshot(shapes[0]).getPropertyValue('wordWrap'), 'normal');
  assert.equal(new ComputedStyleSnapshot(shapes[1]).getPropertyValue('wordWrap'), '');
});

test('M81 computed style: custom-property values are read once and coerced like the slow path', () => {
  let calls = 0;
  const custom = {};
  Object.defineProperty(custom, '--once', {
    enumerable: true,
    configurable: true,
    get() { calls += 1; return calls === 1 ? '7' : 7; },
  });
  const before = getSnapshotFastPathAdoptions();
  const snap = new ComputedStyleSnapshot({ values: fullValues(), custom });
  assert.equal(getSnapshotFastPathAdoptions(), before + 1);
  assert.equal(calls, 1);
  assert.equal(snap['--once'], '7');
  assert.equal(typeof snap['--once'], 'string');
  assert.equal(snap.getPropertyValue('--once'), '7');

  let calls2 = 0;
  const custom2 = {};
  Object.defineProperty(custom2, '--num', {
    enumerable: true,
    configurable: true,
    get() { calls2 += 1; return calls2 === 1 ? 7 : '7'; },
  });
  const snap2 = new ComputedStyleSnapshot({ values: fullValues(), custom: custom2 });
  assert.equal(calls2, 1);
  assert.equal(snap2['--num'], '7');
  assert.equal(typeof snap2['--num'], 'string');

  let calls3 = 0;
  const custom3 = {};
  Object.defineProperty(custom3, '--nil', {
    enumerable: true,
    configurable: true,
    get() { calls3 += 1; return calls3 === 1 ? undefined : 'late'; },
  });
  const snap3 = new ComputedStyleSnapshot({ values: fullValues(), custom: custom3 });
  assert.equal(calls3, 1);
  assert.equal(snap3['--nil'], '');
});

test('M81 computed style: dirty-probe memo keeps first-poll and clean-poll counts exact', () => {
  const doc = createVirtualDocument();
  const resolver = kernelResolver(['div { color: red; }']);
  let probes = 0;
  let invalidations = 0;
  const originalProbe = doc.hasPendingDirty.bind(doc);
  doc.hasPendingDirty = () => {
    probes += 1;
    return originalProbe();
  };
  const originalInvalidate = resolver.invalidate.bind(resolver);
  resolver.invalidate = (node) => {
    invalidations += 1;
    return originalInvalidate(node);
  };
  const service = createComputedStyleService({ doc, resolver });
  const el = doc.createElement('div');
  doc.documentElement.appendChild(el);
  // Document setup leaves a pending dirty record: first poll flushes and
  // re-probes for the gate so the now-clean document does not invalidate.
  let style = service.getComputedStyle(el);
  assert.equal(style.color, 'rgb(255, 0, 0)');
  assert.equal(probes, 2);
  assert.equal(invalidations, 0);
  // Truly clean poll saves one probe and never invalidates.
  probes = 0;
  invalidations = 0;
  style = service.getComputedStyle(el);
  assert.equal(style.color, 'rgb(255, 0, 0)');
  assert.equal(probes, 1);
  assert.equal(invalidations, 0);
  // Inline mutation: flush runs, the post-flush re-probe sees the now-clean
  // document. The kernel resolver re-resolves every poll, so the fresh value
  // lands without any invalidate() call (kernel invalidate is a no-op).
  probes = 0;
  invalidations = 0;
  el.style.setProperty('color', 'rgb(0, 128, 0)');
  style = service.getComputedStyle(el);
  assert.equal(style.color, 'rgb(0, 128, 0)');
  assert.equal(probes, 2);
  assert.equal(invalidations, 0, 'kernel polls refresh without invalidate');
  probes = 0;
  invalidations = 0;
  style = service.getComputedStyle(el);
  assert.equal(style.color, 'rgb(0, 128, 0)');
  assert.equal(probes, 1);
  assert.equal(invalidations, 0);
});

test('M81 computed style: service polls stay exact across the template path', () => {
  const doc = createVirtualDocument();
  const resolver = kernelResolver(['div { color: red; --brand: blue; margin-top: 4px; } span { display: inline; }']);
  const service = createComputedStyleService({ doc, resolver });
  const el = doc.createElement('div');
  doc.documentElement.appendChild(el);
  const beforeAdopt = getSnapshotFastPathAdoptions();
  let style = service.getComputedStyle(el);
  assert.equal(getSnapshotFastPathAdoptions(), beforeAdopt + 1, 'service snapshot must adopt the template fast path');
  assert.equal(style.color, 'rgb(255, 0, 0)');
  assert.equal(style['--brand'], 'blue');
  assert.equal(style.marginTop, '4px');
  assert.equal(style.wordWrap, undefined);
  assert.equal('wordWrap' in style, false);
  assert.equal(style.getPropertyValue('wordWrap'), 'normal');
  // The service-built snapshot carries every template key (including the
  // derived border-width shorthand) plus the custom property.
  const templateKebab = new Set([
    ...COMPUTED_STYLE_PROPERTIES,
    ...Object.keys(COMPUTED_STYLE_INITIAL_VALUES),
    'border-width',
  ]);
  const toCamel = (kebab) => kebab.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
  const serviceKeys = Object.keys(style);
  assert.equal(serviceKeys.length, templateKebab.size + 1);
  assert.equal(serviceKeys.includes('borderWidth'), true);
  assert.equal(style.borderWidth, style.getPropertyValue('border-width'));
  for (const kebab of templateKebab) {
    assert.equal(serviceKeys.includes(toCamel(kebab)), true, `service snapshot missing ${toCamel(kebab)}`);
  }
  const pollAdoptStart = getSnapshotFastPathAdoptions();
  for (let i = 0; i < 200; i += 1) {
    style = service.getComputedStyle(el);
    assert.equal(style.color, 'rgb(255, 0, 0)');
    assert.equal(style['--brand'], 'blue');
  }
  assert.equal(getSnapshotFastPathAdoptions(), pollAdoptStart + 200);
  el.style.setProperty('color', 'rgb(0, 128, 0)');
  assert.equal(service.getComputedStyle(el).color, 'rgb(0, 128, 0)');
  el.style.setProperty('--brand', 'green');
  assert.equal(service.getComputedStyle(el)['--brand'], 'green');
  const span = doc.createElement('span');
  doc.documentElement.appendChild(span);
  assert.equal(service.getComputedStyle(span).display, 'inline');
});

test('M81 timers: pump queue keeps pendingCount and earliest deadline exact under churn', () => {
  const scheduled = [];
  let now = 1000;
  const queue = createPlatformTimerQueue({
    now: () => now,
    hostSetTimeout: (cb, delay) => {
      const handle = { cb, delay };
      scheduled.push(handle);
      return handle;
    },
    hostClearTimeout: () => {},
  });
  const fired = [];
  const ids = [];
  for (let i = 0; i < 50; i += 1) {
    ids.push(queue.setTimeout(() => fired.push(i), 100 + i));
  }
  assert.equal(queue.pendingCount(), 50);
  // Cancelling a middle id and the earliest id keeps the rest scheduled.
  queue.clearTimeout(ids[25]);
  queue.clearTimeout(ids[0]);
  assert.equal(queue.pendingCount(), 48);
  // Re-adding after cancels still tracks the earliest live deadline.
  const late = queue.setTimeout(() => fired.push('late'), 10);
  assert.equal(queue.pendingCount(), 49);
  queue.clearTimeout(late);
  assert.equal(queue.pendingCount(), 48);
  // Drain through the pump: the earliest remaining timer fires first.
  now = 1200;
  const handle = [...scheduled].reverse()[0];
  assert.ok(handle, 'pump must have scheduled a host timeout');
  handle.cb();
  assert.ok(fired.length >= 1, 'pump drain must fire due timers');
  assert.equal(fired[0], 1);
  queue.dispose();
  assert.equal(queue.pendingCount(), 0);
});

test('M81 timers: intervals re-arm keeping the earliest deadline exact', () => {
  // Manual pump: host handles are captured, then fired by hand at the
  // virtual instants under test (a synchronously-firing host timeout
  // would spin the 50ms interval against a frozen clock).
  let now = 0;
  const handles = [];
  const queue = createPlatformTimerQueue({
    now: () => now,
    hostSetTimeout: (cb) => { const h = { cb }; handles.push(h); return h; },
    hostClearTimeout: () => {},
  });
  let ticks = 0;
  const intervalId = queue.setInterval(() => { ticks += 1; }, 50);
  const timeoutId = queue.setTimeout(() => {}, 5000);
  assert.equal(queue.pendingCount(), 2);
  const fireLatest = () => { handles[handles.length - 1].cb(); };
  now = 50;
  fireLatest();
  assert.equal(ticks, 1);
  assert.equal(queue.pendingCount(), 2);
  queue.clearInterval(intervalId);
  assert.equal(queue.pendingCount(), 1);
  let ran = false;
  queue.setTimeout(() => { ran = true; }, 0);
  assert.equal(queue.pendingCount(), 2);
  fireLatest();
  assert.equal(ran, true);
  assert.equal(queue.pendingCount(), 1);
  queue.clearTimeout(timeoutId);
  assert.equal(queue.pendingCount(), 0);
  queue.dispose();
});

test('M81 timers: platform frame records never count as pending queue records', () => {
  const frames = [];
  const queue = createPlatformTimerQueue({
    now: () => 0,
    platform: {
      now: () => 0,
      requestFrame: (cb) => { frames.push(cb); return frames.length; },
      cancelFrame: () => {},
    },
  });
  let ran = 0;
  const frameId = queue.requestFrame(() => { ran += 1; });
  assert.equal(queue.pendingCount(), 1);
  queue.cancelFrame(frameId);
  assert.equal(queue.pendingCount(), 0);
  const frameId2 = queue.requestFrame(() => { ran += 10; });
  assert.equal(queue.pendingCount(), 1);
  assert.equal(frames.length, 2);
  frames[frames.length - 1](0);
  assert.equal(ran, 10);
  assert.equal(queue.pendingCount(), 0);
  queue.dispose();
});

test('M81 url: searchParams serialization memo tracks every mutation', () => {
  const u = new VURL('https://ex.com/p?a=1&b=2');
  assert.equal(u.searchParams.toString(), 'a=1&b=2');
  assert.equal(u.searchParams.toString(), 'a=1&b=2');
  u.searchParams.set('a', '9');
  assert.equal(u.searchParams.toString(), 'a=9&b=2');
  assert.equal(u.href, 'https://ex.com/p?a=9&b=2');
  u.searchParams.append('c', '3');
  assert.equal(u.href, 'https://ex.com/p?a=9&b=2&c=3');
  u.searchParams.delete('b');
  assert.equal(u.href, 'https://ex.com/p?a=9&c=3');
  u.searchParams.sort();
  assert.equal(u.searchParams.toString(), 'a=9&c=3');
  assert.equal(u.href, 'https://ex.com/p?a=9&c=3');
  u.search = '?z=26';
  assert.equal(u.searchParams.toString(), 'z=26');
  assert.equal(u.searchParams.get('z'), '26');
  u.searchParams.append('y', '25');
  assert.equal(u.href, 'https://ex.com/p?z=26&y=25');
  u.href = 'https://ex.com/q?k=v';
  assert.equal(u.searchParams.toString(), 'k=v');
  assert.equal(u.searchParams.get('k'), 'v');
  u.searchParams.set('k2', 'v2');
  assert.equal(u.href, 'https://ex.com/q?k=v&k2=v2');
  for (let i = 0; i < 2000; i += 1) {
    assert.equal(u.searchParams.toString(), 'k=v&k2=v2');
    assert.equal(u.searchParams.get('k'), 'v');
  }
});

test('M81 url: frozen params stay readable and frozen pairs keep the memo in sync', () => {
  const fresh = new VURLSearchParams('a=1&b=2');
  Object.freeze(fresh);
  assert.equal(fresh.toString(), 'a=1&b=2');
  assert.equal(fresh.toString(), 'a=1&b=2');
  // The memo never adds own fields to the params instance.
  assert.deepEqual(Object.keys(fresh), ['_entries']);

  const u = new VURL('https://ex.com/p?x=1&y=2');
  Object.freeze(u.searchParams);
  assert.equal(u.searchParams.toString(), 'x=1&y=2');
  assert.equal(u.href, 'https://ex.com/p?x=1&y=2');
  assert.deepEqual(Object.keys(u.searchParams), ['_entries', '_onChange']);

  // Shallow-frozen params still allow array-backed mutations like before.
  const u2 = new VURL('https://ex.com/p?m=1');
  Object.freeze(u2.searchParams);
  u2.searchParams.append('n', '2');
  assert.equal(u2.href, 'https://ex.com/p?m=1&n=2');
  assert.equal(u2.searchParams.toString(), 'm=1&n=2');

  // Entry pairs are frozen, so private in-place mutation cannot desync the
  // memo from get().
  const p = new VURLSearchParams('c=3');
  assert.equal(p.toString(), 'c=3');
  assert.throws(() => { p._entries[0][1] = '9'; }, TypeError);
  assert.equal(p.get('c'), '3');
  assert.equal(p.toString(), 'c=3');
});

test('M81 url: sort stays stable by name at volume', () => {
  const u = new VURL('https://ex.com/p?b=1&a=1&b=2&a=2&b=3');
  u.searchParams.sort();
  assert.equal(u.searchParams.toString(), 'a=1&a=2&b=1&b=2&b=3');
  assert.equal(u.href, 'https://ex.com/p?a=1&a=2&b=1&b=2&b=3');
  const params = u.searchParams;
  for (let i = 0; i < 500; i += 1) params.append('k' + (i % 7), String(i));
  params.sort();
  const names = [...params.keys()];
  assert.deepEqual(names, [...names].sort());
  assert.equal(params.getAll('k3').length, 71);
});

/**
 * M81 hot-path regressions (round 3 for the virtual window shim).
 *
 * Each test pins one optimization from this batch mutation-sensitively:
 * - computed-style.mjs: snapshots built from the full known key set adopt
 *   the template shape (values arrive as strings, ownKeys in insertion
 *   order, the outline-color extra reads through the camel map), while
 *   sparse/extra-key/non-string/non-plain inputs fall through to the
 *   per-entry build with identical observable behavior. The legacy
 *   wordWrap alias answers overflow-wrap without becoming an own key,
 *   and cssFloat/float stay unknown names as before.
 * - timers.mjs: the platform queue maintains its pending count and
 *   earliest deadline incrementally, so adding N pending timeouts no
 *   longer scans the queue per add; cancelling the earliest record,
 *   interval re-arm, platform-frame records (never counted pending),
 *   and disposing all keep the pump schedule and pendingCount exact.
 * - url.mjs: VURLSearchParams.toString() memoizes the serialized query
 *   against the entries identity+version; every mutator (append/set/
 *   delete/sort) and every entries-swap path (VURL search/href setters,
 *   _replaceParts) invalidates it, so href stays in sync exactly.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createComputedStyleService,
  ComputedStyleSnapshot,
  COMPUTED_STYLE_PROPERTIES,
  COMPUTED_STYLE_INITIAL_VALUES,
} from '../../src/air-webhost/index.mjs';
import { createPlatformTimerQueue } from '../../src/air-webhost/timers.mjs';
import { VURL } from '../../src/air-webhost/url.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { compileCssTextsToRules } from '../../src/air-assembly/css-text.mjs';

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
  for (const [key, value] of Object.entries(overrides)) values[key] = value;
  return values;
}

test('M81 computed style: full-key-set snapshots adopt the template without changing reads', () => {
  const snap = new ComputedStyleSnapshot({
    values: fullValues({ color: 'rgb(255, 0, 0)', 'margin-top': '4px' }),
    custom: { '--brand': 'blue' },
  });
  assert.equal(snap.color, 'rgb(255, 0, 0)');
  assert.equal(snap.marginTop, '4px');
  assert.equal(snap['--brand'], 'blue');
  assert.equal(snap.getPropertyValue('color'), 'rgb(255, 0, 0)');
  assert.equal(snap.getPropertyValue('margin-top'), '4px');
  // outline-color rides INITIAL_VALUES but sits outside the indexable list.
  assert.equal(snap.outlineColor, 'rgb(0, 0, 0)');
  assert.equal(Object.keys(snap).includes('outlineColor'), true);
  assert.equal(snap.length, COMPUTED_STYLE_PROPERTIES.length);
  assert.equal(snap.item(COMPUTED_STYLE_PROPERTIES.length), '');
  // Legacy alias answers without becoming an enumerable own key.
  assert.equal(snap.wordWrap, 'normal');
  assert.equal(Object.keys(snap).includes('wordWrap'), false);
  assert.equal('wordWrap' in snap, true);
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
  const extra = new ComputedStyleSnapshot({
    values: { ...fullValues({ color: 'rgb(0, 128, 0)' }), bogus: 'x' },
    custom: {},
  });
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

test('M81 computed style: service polls stay exact across the template path', () => {
  const doc = createVirtualDocument();
  const compiled = compileCssTextsToRules(['div { color: red; --brand: blue; margin-top: 4px; } span { display: inline; }']);
  const resolver = new StyleResolver();
  resolver.setRules(compiled.rules);
  resolver.setKeyframes(compiled.keyframes || []);
  const service = createComputedStyleService({ doc, resolver });
  const el = doc.createElement('div');
  doc.documentElement.appendChild(el);
  let style = service.getComputedStyle(el);
  assert.equal(style.color, 'rgb(255, 0, 0)');
  assert.equal(style['--brand'], 'blue');
  assert.equal(style.marginTop, '4px');
  assert.equal(style.wordWrap, 'normal');
  for (let i = 0; i < 200; i += 1) {
    style = service.getComputedStyle(el);
    assert.equal(style.color, 'rgb(255, 0, 0)');
    assert.equal(style['--brand'], 'blue');
  }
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

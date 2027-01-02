import test from 'node:test';
import assert from 'node:assert/strict';

import { createBrowserHost, MEDIA_QUERY_FEATURES } from '../../src/air-platform/browser-host.mjs';
import { matchesMedia } from '../../src/air-style/media-query.mjs';
import { createFakeEnv } from './helpers.mjs';

function makeFakeWindowMatchMedia(initial) {
  let state = { pointer: initial?.pointer ?? 'fine', hover: initial?.hover ?? 'hover' };
  const listeners = new Set();
  function mqlFor(media) {
    const mql = {
      media,
      get matches() { return evaluate(media, state); },
      addEventListener(type, cb) { if (type === 'change') listeners.add({ mql: this, cb, kind: 'el' }); },
      removeEventListener(type, cb) { for (const e of [...listeners]) if (e.cb === cb) listeners.delete(e); },
      addListener(cb) { listeners.add({ mql: this, cb, kind: 'legacy' }); },
      removeListener(cb) { for (const e of [...listeners]) if (e.cb === cb) listeners.delete(e); },
    };
    // onchange slot mirrors DOM; keep a plain property.
    mql.onchange = null;
    return mql;
  }
  function evaluate(media, s) {
    const m = /^\(\s*([a-z-]+)\s*:\s*([a-z]+)\s*\)$/.exec(String(media).trim().toLowerCase());
    if (!m) return false;
    if (m[1] === 'pointer') return s.pointer === m[2];
    if (m[1] === 'hover') return s.hover === m[2];
    return false;
  }
  const cache = new Map();
  return {
    matchMedia(media) {
      if (!cache.has(media)) cache.set(media, mqlFor(media));
      return cache.get(media);
    },
    setPointerHover(pointer, hover) {
      const prev = state;
      state = { pointer, hover };
      for (const entry of [...listeners]) {
        const was = evaluate(entry.mql.media, prev);
        const is = evaluate(entry.mql.media, state);
        if (was !== is) entry.cb({ type: 'change', media: entry.mql.media, matches: is });
      }
    },
    get state() { return state; },
  };
}

test('M889 getMediaState defaults to fine/hover without window.matchMedia and stays duck-typed', () => {
  const host = createBrowserHost(createFakeEnv());
  const state = host.getMediaState();
  assert.equal(state.pointer, 'fine');
  assert.equal(state.pointerCoarse, false);
  assert.equal(state['pointer-coarse'], false);
  assert.equal(state.hover, 'hover');
  assert.equal(state.anyPointer, 'fine');
  assert.equal(state.anyHover, 'hover');
  assert.equal(state.aspectRatio, 800 / 600);
  assert.equal(state['aspect-ratio'], 800 / 600);
  assert.equal(state.orientation, 'landscape');
  // getViewport contract shape is unchanged (three fields only).
  assert.deepEqual(Object.keys(host.getViewport()).sort(), ['dpr', 'height', 'width']);
  // air-style matchesMedia (M848) consumes the state verbatim.
  assert.equal(matchesMedia('(pointer: fine)', state), true);
  assert.equal(matchesMedia('(pointer: coarse)', state), false);
  assert.equal(matchesMedia('(hover: hover)', state), true);
  assert.equal(matchesMedia('(min-aspect-ratio: 1.2)', state), true);
  assert.equal(matchesMedia('(max-aspect-ratio: 1.2)', state), false);
});

test('M889 getMediaState derives pointer/hover from real window.matchMedia', () => {
  const env = createFakeEnv();
  const fake = makeFakeWindowMatchMedia({ pointer: 'coarse', hover: 'none' });
  // Probe order in ensureNativeMediaSubscriptions is coarse before fine, so
  // the initial pointer/hover must come from its own queries alone.
  env.window.matchMedia = (q) => fake.matchMedia(q);
  const host = createBrowserHost(env);
  const state = host.getMediaState();
  assert.equal(state.pointer, 'coarse');
  assert.equal(state.pointerCoarse, true);
  assert.equal(state.hover, 'none');
  assert.equal(matchesMedia('(pointer: coarse)', state), true);
  assert.equal(matchesMedia('(hover: none)', state), true);
});

test('M889 onMediaChange notifies on native matchMedia flips and matchMedia queries flip too', () => {
  const env = createFakeEnv();
  const fake = makeFakeWindowMatchMedia({ pointer: 'fine', hover: 'hover' });
  env.window.matchMedia = (q) => fake.matchMedia(q);
  const host = createBrowserHost(env);
  host.getMediaState();

  const seen = [];
  const off = host.onMediaChange((next, prev) => seen.push({ next, prev }));

  const coarseMql = host.matchMedia('(pointer: coarse)');
  const fineMql = host.matchMedia('(pointer: fine)');
  assert.equal(coarseMql.matches, false);
  assert.equal(fineMql.matches, true);

  const changes = [];
  coarseMql.addEventListener('change', (ev) => changes.push(ev));
  let onchangeSeen = null;
  fineMql.onchange = (ev) => { onchangeSeen = ev; };

  fake.setPointerHover('coarse', 'hover');

  assert.equal(seen.length, 1);
  assert.equal(seen[0].next.pointer, 'coarse');
  assert.equal(seen[0].prev.pointer, 'fine');
  assert.equal(coarseMql.matches, true);
  assert.equal(fineMql.matches, false);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].matches, true);
  assert.equal(changes[0].media, '(pointer: coarse)');
  assert.ok(onchangeSeen);
  assert.equal(onchangeSeen.matches, false);

  // Add/removeListener legacy aliases flip the same way.
  const legacy = [];
  const hoverMql = host.matchMedia('(hover: none)');
  hoverMql.addListener((ev) => legacy.push(ev.matches));
  fake.setPointerHover('coarse', 'none');
  assert.deepEqual(legacy, [true]);
  hoverMql.removeListener(() => {});
  assert.equal(host.getMediaState().hover, 'none');

  off();
  fake.setPointerHover('fine', 'hover');
  assert.equal(seen.length, 2, 'no notification after unsubscribe');
});

test('M889 onMediaChange fires on viewport size flips (aspect/orientation) without native matchMedia', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env);
  const seen = [];
  host.onMediaChange((next) => seen.push(next));
  // Simulate a resize by changing window dims and asking for fresh state.
  env.window.innerWidth = 600;
  env.window.innerHeight = 800;
  const state = host.getMediaState();
  assert.equal(state.orientation, 'portrait');
  assert.equal(state.aspectRatio, 600 / 800);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].orientation, 'portrait');
  assert.equal(host.matchMedia('(orientation: portrait)').matches, true);
  assert.equal(host.matchMedia('(orientation: landscape)').matches, false);
});

test('M889 matchMedia answers the in-scope feature vocabulary and fails closed elsewhere', () => {
  const host = createBrowserHost(createFakeEnv());
  assert.ok(MEDIA_QUERY_FEATURES.includes('pointer'));
  assert.ok(MEDIA_QUERY_FEATURES.includes('hover'));
  assert.ok(MEDIA_QUERY_FEATURES.includes('aspect-ratio'));
  assert.equal(host.matchMedia('(pointer: fine)').matches, true);
  assert.equal(host.matchMedia('(pointer: coarse)').matches, false);
  assert.equal(host.matchMedia('(pointer)').matches, true);
  assert.equal(host.matchMedia('(hover)').matches, true);
  assert.equal(host.matchMedia('(any-pointer: fine)').matches, true);
  assert.equal(host.matchMedia('(any-hover: hover)').matches, true);
  assert.equal(host.matchMedia('(aspect-ratio: 4/3)').matches, true);
  assert.equal(host.matchMedia('(min-aspect-ratio: 1)').matches, true);
  assert.equal(host.matchMedia('(max-aspect-ratio: 1)').matches, false);
  assert.equal(host.matchMedia('(min-width: 700px)').matches, true);
  assert.equal(host.matchMedia('(max-width: 700px)').matches, false);
  assert.equal(host.matchMedia('(width: 800px)').matches, true);
  // Unknown / malformed queries fail closed rather than throwing.
  assert.equal(host.matchMedia('(prefers-color-scheme: dark)').matches, false);
  assert.equal(host.matchMedia('banana').matches, false);
  assert.equal(host.matchMedia('').matches, false);
  assert.equal(host.matchMedia('(pointer: banana)').matches, false);
});

test('M889 wx host without matchMedia gets sensible defaults and resize-driven aspect flips', () => {
  const seen = [];
  let wxResizeHandler = null;
  const wx = {
    getWindowInfo: () => ({ windowWidth: 390, windowHeight: 844, pixelRatio: 3 }),
    onWindowResize(fn) { wxResizeHandler = fn; },
  };
  const host = createBrowserHost({ wx });
  const state = host.getMediaState();
  assert.equal(state.pointer, 'fine');
  assert.equal(state.hover, 'hover');
  assert.equal(state.aspectRatio, 390 / 844);
  assert.equal(state.orientation, 'portrait');
  assert.equal(matchesMedia('(pointer: fine)', state), true);

  host.onMediaChange((next) => seen.push(next));
  host.onResize(() => {});
  // wx resize payloads are forwarded to onResize subscribers verbatim; the
  // host re-derives media state from the live getViewport() source (wx info),
  // so without an info change there is nothing to notify yet (M931: the
  // payload itself now drives the media sync against the payload dims, and
  // the next getMediaState() re-derives from wx info again).
  wxResizeHandler({ windowWidth: 844, windowHeight: 390, pixelRatio: 3 });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].orientation, 'landscape');
  assert.equal(seen[0].aspectRatio, 844 / 390);
  assert.equal(host.getMediaState().orientation, 'portrait');
});

test('M889 dispose drops native subscriptions and media subscribers', () => {
  const env = createFakeEnv();
  const fake = makeFakeWindowMatchMedia({ pointer: 'fine', hover: 'hover' });
  env.window.matchMedia = (q) => fake.matchMedia(q);
  const host = createBrowserHost(env);
  host.getMediaState();
  const seen = [];
  host.onMediaChange((next) => seen.push(next));
  host.dispose();
  fake.setPointerHover('coarse', 'none');
  assert.equal(seen.length, 0);
  assert.throws(() => host.onMediaChange(() => {}), /disposed/);
  assert.throws(() => host.matchMedia('(pointer: fine)'), /disposed/);
});

test('M889 hostile throws from listeners and onchange propagate instead of being swallowed', () => {
  const env = createFakeEnv();
  const fake = makeFakeWindowMatchMedia({ pointer: 'fine', hover: 'hover' });
  env.window.matchMedia = (q) => fake.matchMedia(q);
  const host = createBrowserHost(env);
  host.getMediaState();
  let subscriberCalls = 0;
  host.onMediaChange(() => { subscriberCalls += 1; });
  const mql = host.matchMedia('(pointer: coarse)');
  let onchangeCalls = 0;
  mql.addEventListener('change', () => { throw new Error('boom listener'); });
  mql.onchange = () => { onchangeCalls += 1; throw new Error('boom onchange'); };
  assert.throws(
    () => fake.setPointerHover('coarse', 'hover'),
    (err) => err instanceof Error && err.message === 'boom listener',
  );
  assert.equal(mql.matches, true);
  assert.equal(onchangeCalls, 0, 'later onchange slot does not run after listener throws');
  assert.equal(subscriberCalls, 0, 'media subscribers do not run after listener throws');

  const cleanMql = host.matchMedia('(hover: hover)');
  const hoverCause = new Error('boom onchange');
  let hoverOnchangeCalls = 0;
  cleanMql.onchange = () => { hoverOnchangeCalls += 1; throw hoverCause; };
  assert.throws(
    () => fake.setPointerHover('coarse', 'none'),
    (err) => err === hoverCause,
  );
  assert.equal(cleanMql.matches, false);
  assert.equal(hoverOnchangeCalls, 1);

  const subCause = new Error('boom subscriber');
  host.onMediaChange(() => { throw subCause; });
  env.window.innerWidth = 960;
  assert.throws(
    () => host.getMediaState(),
    (err) => err === subCause,
  );
});

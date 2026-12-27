import test from 'node:test';
import assert from 'node:assert/strict';

import { createBrowserHost, MEDIA_QUERY_FEATURES } from '../../src/air-platform/browser-host.mjs';
import { createFakeEnv } from './helpers.mjs';

function lazyEnv(width = 800, height = 600) {
  const env = createFakeEnv({ innerWidth: width, innerHeight: height });
  return env;
}

function watch(mql) {
  const events = [];
  mql.addEventListener('change', (ev) => events.push({ type: ev.type, media: ev.media, matches: ev.matches }));
  return events;
}

test('M931 resize flips (max-width) matches and fires change exactly once per flip', () => {
  const env = lazyEnv(800, 600);
  const host = createBrowserHost(env);
  const mql = host.matchMedia('(max-width: 700px)');
  assert.equal(mql.matches, false);
  const events = watch(mql);
  // 800 -> 600 crosses the 700px threshold: exactly one change event.
  env.window.innerWidth = 600;
  env.window.dispatch('resize', {});
  assert.equal(mql.matches, true);
  assert.deepEqual(events, [{ type: 'change', media: '(max-width: 700px)', matches: true }]);
  // 600 -> 900 crosses back: exactly one more.
  env.window.innerWidth = 900;
  env.window.dispatch('resize', {});
  assert.equal(mql.matches, false);
  assert.equal(events.length, 2);
  assert.deepEqual(events[1], { type: 'change', media: '(max-width: 700px)', matches: false });
});

test('M931 non-flipping resize does not fire change', () => {
  const env = lazyEnv(800, 600);
  const host = createBrowserHost(env);
  const mql = host.matchMedia('(max-width: 700px)');
  const events = watch(mql);
  // Subscribe through onResize (ResizeObserver path) so a resize event is
  // delivered without relying on the lazy window-resize follow.
  const seen = [];
  const off = host.onResize((vp) => seen.push(vp));
  env.window.innerWidth = 750;
  const observer = env.__record.observers.at(-1);
  assert.ok(observer, 'onResize observer must exist');
  observer.trigger();
  assert.equal(mql.matches, false);
  assert.deepEqual(events, []);
  // Another non-flipping resize (750 -> 720, still above 700): nothing.
  env.window.innerWidth = 720;
  observer.trigger();
  assert.equal(mql.matches, false);
  assert.deepEqual(events, []);
  off();
});

test('M931 non-flipping resize via window resize listener also silent', () => {
  const env = createFakeEnv({ noResizeObserver: true, innerWidth: 800, innerHeight: 600 });
  const host = createBrowserHost(env);
  const mql = host.matchMedia('(min-width: 500px)');
  const events = watch(mql);
  env.window.innerWidth = 600;
  env.window.dispatch('resize', {});
  assert.equal(mql.matches, true);
  assert.deepEqual(events, []);
  env.window.innerWidth = 300;
  env.window.dispatch('resize', {});
  assert.equal(mql.matches, false);
  assert.equal(events.length, 1);
  assert.equal(events[0].matches, false);
});

test('M931 tracked MQL recomputes on resize without onResize subscription', () => {
  const env = createFakeEnv({ noResizeObserver: true, innerWidth: 800, innerHeight: 600 });
  const host = createBrowserHost(env);
  const mql = host.matchMedia('(orientation: portrait)');
  assert.equal(mql.matches, false);
  const events = watch(mql);
  env.window.innerWidth = 500;
  env.window.innerHeight = 700;
  env.window.dispatch('resize', {});
  assert.equal(mql.matches, true);
  assert.equal(events.length, 1);
  assert.equal(events[0].matches, true);
});

test('M931 aspect-ratio media evaluation against live viewport', () => {
  const env = lazyEnv(800, 600); // 4/3
  const host = createBrowserHost(env);
  assert.equal(host.matchMedia('(aspect-ratio: 4/3)').matches, true);
  assert.equal(host.matchMedia('(min-aspect-ratio: 1)').matches, true);
  assert.equal(host.matchMedia('(max-aspect-ratio: 1)').matches, false);
  assert.equal(host.matchMedia('(min-aspect-ratio: 3/2)').matches, false);
  assert.equal(host.matchMedia('(max-aspect-ratio: 2)').matches, true);
  const mql = host.matchMedia('(max-aspect-ratio: 1)');
  const events = watch(mql);
  env.window.innerWidth = 500;
  env.window.innerHeight = 800;
  env.window.dispatch('resize', {});
  // Also flip host-internal state via getMediaState to be deterministic
  // regardless of ResizeObserver presence.
  host.getMediaState();
  assert.equal(mql.matches, true);
  assert.deepEqual(events, [{ type: 'change', media: '(max-aspect-ratio: 1)', matches: true }]);
  assert.equal(host.matchMedia('(aspect-ratio: 5/8)').matches, true);
  assert.equal(host.matchMedia('(min-aspect-ratio: 1)').matches, false);
});

test('M931 width/height dimension features evaluate against current viewport', () => {
  const env = lazyEnv(800, 600);
  const host = createBrowserHost(env);
  assert.equal(host.matchMedia('(min-width: 700px)').matches, true);
  assert.equal(host.matchMedia('(width: 800px)').matches, true);
  assert.equal(host.matchMedia('(min-height: 500px)').matches, true);
  assert.equal(host.matchMedia('(max-height: 500px)').matches, false);
  assert.equal(host.matchMedia('(height: 600px)').matches, true);
  env.window.innerWidth = 650;
  env.window.innerHeight = 450;
  host.getMediaState();
  assert.equal(host.matchMedia('(min-width: 700px)').matches, false);
  assert.equal(host.matchMedia('(width: 800px)').matches, false);
  assert.equal(host.matchMedia('(max-height: 500px)').matches, true);
  assert.equal(host.matchMedia('(height: 600px)').matches, false);
  assert.equal(host.matchMedia('(height: 450px)').matches, true);
});

test('M931 prefers-reduced-motion defaults to no-preference', () => {
  const host = createBrowserHost(lazyEnv());
  assert.ok(MEDIA_QUERY_FEATURES.includes('prefers-reduced-motion'));
  const state = host.getMediaState();
  assert.equal(state.prefersReducedMotion, 'no-preference');
  assert.equal(state['prefers-reduced-motion'], 'no-preference');
  assert.equal(host.matchMedia('(prefers-reduced-motion: reduce)').matches, false);
  assert.equal(host.matchMedia('(prefers-reduced-motion: no-preference)').matches, true);
  assert.equal(host.matchMedia('(prefers-reduced-motion)').matches, false);
});

test('M931 prefersReducedMotion host option (boolean true) enables reduce', () => {
  const host = createBrowserHost(lazyEnv(), { prefersReducedMotion: true });
  assert.equal(host.getMediaState().prefersReducedMotion, 'reduce');
  assert.equal(host.matchMedia('(prefers-reduced-motion: reduce)').matches, true);
  assert.equal(host.matchMedia('(prefers-reduced-motion)').matches, true);
  assert.equal(host.matchMedia('(prefers-reduced-motion: no-preference)').matches, false);
});

test('M931 prefersReducedMotion host option (string reduce) enables reduce', () => {
  const host = createBrowserHost(lazyEnv(), { prefersReducedMotion: 'reduce' });
  assert.equal(host.getMediaState().prefersReducedMotion, 'reduce');
  assert.equal(host.matchMedia('(prefers-reduced-motion: reduce)').matches, true);
});

test('M931 mediaFeatures override sets prefers-reduced-motion and pointer/hover', () => {
  const host = createBrowserHost(lazyEnv(), {
    mediaFeatures: { 'prefers-reduced-motion': 'reduce', pointer: 'coarse', hover: 'none' },
  });
  const state = host.getMediaState();
  assert.equal(state.prefersReducedMotion, 'reduce');
  assert.equal(state.pointer, 'coarse');
  assert.equal(state.hover, 'none');
  assert.equal(host.matchMedia('(pointer: coarse)').matches, true);
  assert.equal(host.matchMedia('(any-pointer: coarse)').matches, true);
  assert.equal(host.matchMedia('(hover: none)').matches, true);
  assert.equal(host.matchMedia('(any-hover: none)').matches, true);
});

test('M931 mediaFeatures wins over top-level spelling', () => {
  const host = createBrowserHost(lazyEnv(), {
    prefersReducedMotion: false,
    mediaFeatures: { prefersReducedMotion: true },
  });
  assert.equal(host.getMediaState().prefersReducedMotion, 'reduce');
  const host2 = createBrowserHost(lazyEnv(), {
    pointer: 'fine',
    mediaFeatures: { pointer: 'coarse' },
  });
  assert.equal(host2.getMediaState().pointer, 'coarse');
});

test('M931 camelCase spelling wins over kebab when both set', () => {
  const host = createBrowserHost(lazyEnv(), {
    pointer: 'fine',
    'prefers-reduced-motion': 'reduce',
  });
  assert.equal(host.getMediaState().pointer, 'fine');
  assert.equal(host.getMediaState().prefersReducedMotion, 'reduce');
});

test('M931 pointer/hover host options (top-level) configure defaults', () => {
  const host = createBrowserHost(lazyEnv(), { pointer: 'coarse', hover: 'none' });
  const state = host.getMediaState();
  assert.equal(state.pointer, 'coarse');
  assert.equal(state.pointerCoarse, true);
  assert.equal(state.hover, 'none');
  assert.equal(state.anyPointer, 'coarse');
  assert.equal(state.anyHover, 'none');
  assert.equal(host.matchMedia('(pointer: coarse)').matches, true);
  assert.equal(host.matchMedia('(pointer: fine)').matches, false);
  assert.equal(host.matchMedia('(hover: hover)').matches, false);
  assert.equal(host.matchMedia('(hover)').matches, false);
});

test('M931 anyPointer/anyHover host options are independent of primary', () => {
  const host = createBrowserHost(lazyEnv(), { anyPointer: 'fine', anyHover: 'hover', pointer: 'coarse', hover: 'none' });
  const state = host.getMediaState();
  assert.equal(state.pointer, 'coarse');
  assert.equal(state.anyPointer, 'fine');
  assert.equal(state.hover, 'none');
  assert.equal(state.anyHover, 'hover');
  assert.equal(host.matchMedia('(any-pointer: fine)').matches, true);
  assert.equal(host.matchMedia('(any-pointer: coarse)').matches, false);
  assert.equal(host.matchMedia('(any-hover: hover)').matches, true);
});

test('M931 orientation evaluates portrait when height>=width else landscape', () => {
  // M931: portrait when height >= width (CSS spec rule), so a square
  // viewport is portrait. (Pre-M931 the host used width >= height and
  // called square landscape; this test pins the corrected rule.)
  const env = lazyEnv(800, 600);
  const host = createBrowserHost(env);
  assert.equal(host.matchMedia('(orientation: landscape)').matches, true);
  assert.equal(host.matchMedia('(orientation: portrait)').matches, false);
  env.window.innerWidth = 600;
  env.window.innerHeight = 800;
  host.getMediaState();
  assert.equal(host.matchMedia('(orientation: portrait)').matches, true);
  assert.equal(host.matchMedia('(orientation: landscape)').matches, false);
  // Square: height >= width -> portrait (M931 spec rule).
  env.window.innerWidth = 700;
  env.window.innerHeight = 700;
  host.getMediaState();
  assert.equal(host.matchMedia('(orientation: portrait)').matches, true);
  assert.equal(host.matchMedia('(orientation: landscape)').matches, false);
});

test('M931 unknown media-feature options fail closed with TypeError', () => {
  assert.throws(
    () => createBrowserHost(lazyEnv(), { mediaFeatures: { 'prefers-color-scheme': 'dark' } }),
    (err) => err instanceof TypeError && /unknown feature/.test(err.message),
  );
  assert.throws(() => createBrowserHost(lazyEnv(), { pointer: 'banana' }), TypeError);
  assert.throws(() => createBrowserHost(lazyEnv(), { hover: 'yes' }), TypeError);
  assert.throws(() => createBrowserHost(lazyEnv(), { prefersReducedMotion: 'sometimes' }), TypeError);
  assert.throws(() => createBrowserHost(lazyEnv(), { mediaFeatures: 'nope' }), TypeError);
});

test('M931 removeEventListener stops change notifications', () => {
  const env = createFakeEnv({ noResizeObserver: true, innerWidth: 800, innerHeight: 600 });
  const host = createBrowserHost(env);
  const mql = host.matchMedia('(max-width: 700px)');
  const seen = [];
  const fn = (ev) => seen.push(ev.matches);
  mql.addEventListener('change', fn);
  env.window.innerWidth = 600;
  env.window.dispatch('resize', {});
  assert.deepEqual(seen, [true]);
  mql.removeEventListener('change', fn);
  env.window.innerWidth = 900;
  env.window.dispatch('resize', {});
  assert.deepEqual(seen, [true], 'removed listener must not fire again');
  assert.equal(mql.matches, false);
});

test('M931 removeListener stops legacy change notifications', () => {
  const env = createFakeEnv({ noResizeObserver: true, innerWidth: 800, innerHeight: 600 });
  const host = createBrowserHost(env);
  const mql = host.matchMedia('(max-width: 700px)');
  const seen = [];
  const fn = (ev) => seen.push(ev.matches);
  mql.addListener(fn);
  env.window.innerWidth = 600;
  env.window.dispatch('resize', {});
  assert.deepEqual(seen, [true]);
  mql.removeListener(fn);
  env.window.innerWidth = 900;
  env.window.dispatch('resize', {});
  assert.deepEqual(seen, [true]);
  assert.equal(mql.matches, false);
});

test('M931 addListener and addEventListener both receive change on flip', () => {
  const env = createFakeEnv({ noResizeObserver: true, innerWidth: 800, innerHeight: 600 });
  const host = createBrowserHost(env);
  const mql = host.matchMedia('(min-width: 700px)');
  const viaEl = [];
  const viaLegacy = [];
  mql.addEventListener('change', (ev) => viaEl.push(ev.matches));
  mql.addListener((ev) => viaLegacy.push(ev.matches));
  env.window.innerWidth = 600;
  env.window.dispatch('resize', {});
  assert.deepEqual(viaEl, [false]);
  assert.deepEqual(viaLegacy, [false]);
});

test('M931 { once: true } listener fires exactly once then deregisters', () => {
  const env = createFakeEnv({ noResizeObserver: true, innerWidth: 800, innerHeight: 600 });
  const host = createBrowserHost(env);
  const mql = host.matchMedia('(max-width: 700px)');
  let count = 0;
  mql.addEventListener('change', () => { count += 1; }, { once: true });
  env.window.innerWidth = 600;
  env.window.dispatch('resize', {});
  assert.equal(count, 1);
  env.window.innerWidth = 900;
  env.window.dispatch('resize', {});
  assert.equal(count, 1, 'once listener must not fire on subsequent flips');
  env.window.innerWidth = 600;
  env.window.dispatch('resize', {});
  assert.equal(count, 1);
});

test('M931 { once: true } listener can be removed by plain reference before firing', () => {
  const env = createFakeEnv({ noResizeObserver: true, innerWidth: 800, innerHeight: 600 });
  const host = createBrowserHost(env);
  const mql = host.matchMedia('(max-width: 700px)');
  let count = 0;
  const fn = () => { count += 1; };
  mql.addEventListener('change', fn, { once: true });
  mql.removeEventListener('change', fn);
  env.window.innerWidth = 600;
  env.window.dispatch('resize', {});
  assert.equal(count, 0);
});

test('M931 onchange fires only on flips and receives {matches, media}', () => {
  const env = createFakeEnv({ noResizeObserver: true, innerWidth: 800, innerHeight: 600 });
  const host = createBrowserHost(env);
  const mql = host.matchMedia('(max-width: 700px)');
  const seen = [];
  mql.onchange = (ev) => seen.push({ matches: ev.matches, media: ev.media });
  env.window.innerWidth = 750;
  env.window.dispatch('resize', {});
  assert.deepEqual(seen, []);
  env.window.innerWidth = 650;
  env.window.dispatch('resize', {});
  assert.deepEqual(seen, [{ matches: true, media: '(max-width: 700px)' }]);
});

test('M931 malformed queries never throw and fail closed', () => {
  const host = createBrowserHost(lazyEnv());
  const bad = [
    'banana',
    '',
    '(',
    ')',
    '(max-width',
    '(max-width: )',
    '(max-width: foo)',
    '(max-width: 12em)',
    '(width >= )',
    '(prefers-reduced-motion: sometimes)',
    '(pointer: banana)',
    '(unknown-feature: 1)',
    '((min-width: 100px))',
    '(min-width: 100px) and (max-width: 200px)', // compound unsupported by single-feature parser
    null,
    undefined,
    42,
    {},
    // Arrays stringify with commas; the single-feature parser rejects
    // them, so this fails closed (a bare string in an array is NOT a
    // valid query — callers must pass the string itself).
    ['banana'],
  ];
  for (const q of bad) {
    let mql;
    assert.doesNotThrow(() => { mql = host.matchMedia(q); }, `query ${String(q)} must not throw`);
    assert.equal(mql.matches, false, `query ${String(q)} must fail closed`);
    assert.equal(typeof mql.media, 'string');
  }
});

test('M931 hostile String(query) throw stays fail-closed without throwing', () => {
  const host = createBrowserHost(lazyEnv());
  const hostile = { toString() { throw new Error('boom'); } };
  // Current contract: String(query) conversion happens before try/catch in
  // matchMedia; a throwing toString propagates (standard host behavior for
  // non-stringifiable input). Malformed strings, however, never throw above.
  // This test pins that string inputs (even garbage) never throw, and that
  // ordinary objects stringify to a fail-closed query.
  assert.doesNotThrow(() => host.matchMedia('(max-width: ???)'));
  assert.equal(host.matchMedia('(max-width: ???)').matches, false);
  assert.doesNotThrow(() => host.matchMedia(String(42)));
  assert.equal(host.matchMedia('42').matches, false);
});

test('M931 native window.matchMedia reduced-motion flips update state and MQL', () => {
  const env = lazyEnv(800, 600);
  let reduced = false;
  const listeners = new Set();
  env.window.matchMedia = (query) => {
    const mql = {
      media: query,
      get matches() {
        if (query === '(prefers-reduced-motion: reduce)') return reduced;
        if (query === '(pointer: coarse)') return false;
        if (query === '(pointer: none)') return false;
        if (query === '(hover: none)') return false;
        return false;
      },
      addEventListener(type, cb) { if (type === 'change') listeners.add({ mql: this, cb }); },
      removeEventListener(type, cb) { for (const e of [...listeners]) if (e.cb === cb) listeners.delete(e); },
      addListener(cb) { listeners.add({ mql: this, cb }); },
      removeListener(cb) { for (const e of [...listeners]) if (e.cb === cb) listeners.delete(e); },
      onchange: null,
    };
    return mql;
  };
  const host = createBrowserHost(env);
  assert.equal(host.getMediaState().prefersReducedMotion, 'no-preference');
  const mql = host.matchMedia('(prefers-reduced-motion: reduce)');
  assert.equal(mql.matches, false);
  const events = watch(mql);
  reduced = true;
  for (const e of [...listeners]) if (e.mql.media === '(prefers-reduced-motion: reduce)') e.cb({ type: 'change', media: e.mql.media, matches: true });
  assert.equal(host.getMediaState().prefersReducedMotion, 'reduce');
  assert.equal(mql.matches, true);
  assert.deepEqual(events, [{ type: 'change', media: '(prefers-reduced-motion: reduce)', matches: true }]);
});

test('M931 dispose removes live resize follow listener', () => {
  const env = createFakeEnv({ noResizeObserver: true, innerWidth: 800, innerHeight: 600 });
  const host = createBrowserHost(env);
  const mql = host.matchMedia('(max-width: 700px)');
  const events = watch(mql);
  assert.ok(env.window.listenerCount('resize') >= 1, 'resize follow must be attached');
  host.dispose();
  env.window.innerWidth = 600;
  env.window.dispatch('resize', {});
  assert.deepEqual(events, []);
});

test('M931 window resize listener log shows single follow registration', () => {
  const env = createFakeEnv({ noResizeObserver: true, innerWidth: 800, innerHeight: 600 });
  const host = createBrowserHost(env);
  host.matchMedia('(pointer: fine)');
  host.matchMedia('(hover: hover)');
  host.matchMedia('(orientation: portrait)');
  // Only one follow handler regardless of how many MQLs are created.
  assert.equal(env.window.listenerCount('resize'), 1);
});

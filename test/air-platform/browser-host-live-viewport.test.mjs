// M1297 live-viewport regression: browser-host must read LIVE window
// innerWidth/innerHeight/devicePixelRatio on every getViewport(), fire
// onResize with fresh values on window resize dispatch, and remove the
// resize listeners on dispose. Pure Node, self-contained mutable mock
// window (no Chrome/browser launch).
import test from 'node:test';
import assert from 'node:assert/strict';

import { createBrowserHost } from '../../src/air-platform/browser-host.mjs';

// --- Self-contained mutable mock window / env ----------------------------
// No helpers.mjs import: this file owns its mock so a shared-helper
// edit elsewhere can never silently change what these tests pin.

function createListenerTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      const key = String(type);
      if (!listeners.has(key)) listeners.set(key, []);
      listeners.get(key).push(fn);
    },
    removeEventListener(type, fn) {
      const key = String(type);
      const arr = listeners.get(key);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
      if (arr.length === 0) listeners.delete(key);
    },
    dispatch(type, ev = {}) {
      const arr = (listeners.get(String(type)) || []).slice();
      for (const fn of arr) fn(ev);
      return arr.length;
    },
    listenerTypes() {
      return [...listeners.keys()].sort();
    },
    listenerCount(type) {
      if (type !== undefined) return (listeners.get(String(type)) || []).length;
      let n = 0;
      for (const arr of listeners.values()) n += arr.length;
      return n;
    },
  };
}

function createMockCanvas() {
  const lt = createListenerTarget();
  return {
    id: '',
    width: 300,
    height: 150,
    parentNode: null,
    addEventListener: lt.addEventListener,
    removeEventListener: lt.removeEventListener,
    dispatch: lt.dispatch,
    listenerTypes: lt.listenerTypes,
    listenerCount: lt.listenerCount,
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 300, height: 150 };
    },
    getContext(type) {
      if (type === 'webgl2') return { canvas: this, isContextLost: () => false };
      return null;
    },
  };
}

function fakeMediaQueryList(media, matches) {
  const lt = createListenerTarget();
  return {
    media,
    matches,
    addEventListener: lt.addEventListener,
    removeEventListener: lt.removeEventListener,
    addListener: lt.addEventListener,
    removeListener: lt.removeEventListener,
    listenerCount: lt.listenerCount,
  };
}

// Mutable mock window in the exact shape browser-host.mjs wraps:
// { innerWidth: 1000, innerHeight: 900, devicePixelRatio: 1,
//   addEventListener/removeEventListener, matchMedia, ... }
function createLiveEnv({ noResizeObserver = true } = {}) {
  const winTarget = createListenerTarget();
  const win = {
    innerWidth: 1000,
    innerHeight: 900,
    devicePixelRatio: 1,
    addEventListener: winTarget.addEventListener,
    removeEventListener: winTarget.removeEventListener,
    dispatch: winTarget.dispatch,
    listenerTypes: winTarget.listenerTypes,
    listenerCount: winTarget.listenerCount,
    matchMedia(query) {
      return fakeMediaQueryList(String(query), false);
    },
  };
  const doc = {
    body: {
      children: [],
      appendChild(node) {
        this.children.push(node);
        node.parentNode = this;
        return node;
      },
    },
    createElement(tag) {
      if (tag === 'canvas') return createMockCanvas();
      throw new Error(`unexpected createElement(${tag})`);
    },
  };
  const env = {
    window: win,
    document: doc,
    realDocument: doc,
    globalThis: {},
    performance: { now: () => 0 },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  };
  if (!noResizeObserver) {
    throw new Error('createLiveEnv: ResizeObserver path not used in this suite');
  }
  return env;
}

// --- Live getViewport / dpr (no cached-at-boot values) -------------------

test('M1297 getViewport returns live innerWidth/innerHeight after mutation, never stale boot values', () => {
  const env = createLiveEnv();
  const host = createBrowserHost(env);
  assert.deepEqual(host.getViewport(), { width: 1000, height: 900, dpr: 1 });

  env.window.innerWidth = 800;
  env.window.innerHeight = 600;
  // No resize event fired: a live read must already report 800x600.
  assert.deepEqual(
    host.getViewport(),
    { width: 800, height: 600, dpr: 1 },
    'mutating innerWidth/innerHeight must be visible without a resize event (not stale 1000x900)',
  );

  env.window.innerWidth = 1440;
  env.window.innerHeight = 810;
  assert.deepEqual(host.getViewport(), { width: 1440, height: 810, dpr: 1 });
});

test('M1297 getViewport dpr follows live devicePixelRatio changes and falls back to 1 when invalid', () => {
  const env = createLiveEnv();
  const host = createBrowserHost(env);
  assert.equal(host.getViewport().dpr, 1);

  env.window.devicePixelRatio = 2;
  assert.equal(host.getViewport().dpr, 2, 'host dpr must reflect the new devicePixelRatio, not a cached 1');

  env.window.devicePixelRatio = 1.5;
  assert.equal(host.getViewport().dpr, 1.5);

  env.window.devicePixelRatio = 3;
  assert.equal(host.getViewport().dpr, 3);

  delete env.window.devicePixelRatio;
  assert.equal(host.getViewport().dpr, 1, 'missing devicePixelRatio falls back to 1');

  env.window.devicePixelRatio = 0;
  assert.equal(host.getViewport().dpr, 1, 'zero devicePixelRatio falls back to 1');

  env.window.devicePixelRatio = -2;
  assert.equal(host.getViewport().dpr, 1, 'negative devicePixelRatio falls back to 1');

  env.window.devicePixelRatio = Number.NaN;
  assert.equal(host.getViewport().dpr, 1, 'NaN devicePixelRatio falls back to 1');

  env.window.devicePixelRatio = 2;
  assert.deepEqual(host.getViewport(), { width: 1000, height: 900, dpr: 2 });
});

test('M1297 getViewport re-reads on every call (no boot-time snapshot object identity)', () => {
  const env = createLiveEnv();
  const host = createBrowserHost(env);
  const first = host.getViewport();
  const second = host.getViewport();
  assert.notEqual(first, second, 'each call returns a fresh live snapshot');

  // Tampering with a previously returned snapshot must not poison later reads.
  first.width = 1;
  first.height = 1;
  first.dpr = 99;
  assert.deepEqual(host.getViewport(), { width: 1000, height: 900, dpr: 1 });

  env.window.innerWidth = 640;
  assert.deepEqual(host.getViewport(), { width: 640, height: 900, dpr: 1 });
});

test('M1297 env-level innerWidth/innerHeight/devicePixelRatio fallbacks stay live', () => {
  const env = createLiveEnv();
  delete env.window.innerWidth;
  delete env.window.innerHeight;
  delete env.window.devicePixelRatio;
  env.innerWidth = 500;
  env.innerHeight = 400;
  env.devicePixelRatio = 2;
  const host = createBrowserHost(env);
  assert.deepEqual(host.getViewport(), { width: 500, height: 400, dpr: 2 });

  env.innerWidth = 700;
  env.innerHeight = 300;
  env.devicePixelRatio = 3;
  assert.deepEqual(host.getViewport(), { width: 700, height: 300, dpr: 3 });

  // Window values win over env values once present and live.
  env.window.innerWidth = 1024;
  env.window.innerHeight = 768;
  env.window.devicePixelRatio = 1.25;
  assert.deepEqual(host.getViewport(), { width: 1024, height: 768, dpr: 1.25 });
});

// --- onResize through the window-resize fallback -------------------------

test('M1297 onResize callback fires on window resize dispatch with the LIVE viewport', () => {
  const env = createLiveEnv();
  const host = createBrowserHost(env);
  const seen = [];
  const off = host.onResize((vp) => seen.push(vp));

  assert.equal(env.window.listenerCount('resize'), 1);

  env.window.innerWidth = 800;
  env.window.innerHeight = 600;
  env.window.devicePixelRatio = 2;
  env.window.dispatch('resize', {});
  assert.deepEqual(seen, [{ width: 800, height: 600, dpr: 2 }]);

  env.window.innerWidth = 1280;
  env.window.innerHeight = 720;
  env.window.devicePixelRatio = 1;
  env.window.dispatch('resize', {});
  assert.deepEqual(seen, [
    { width: 800, height: 600, dpr: 2 },
    { width: 1280, height: 720, dpr: 1 },
  ]);

  off();
});

test('M1297 onResize unsubscribe removes the window resize listener (dispatch no longer calls back)', () => {
  const env = createLiveEnv();
  const host = createBrowserHost(env);
  const seen = [];
  const off = host.onResize((vp) => seen.push(vp));
  assert.equal(env.window.listenerCount('resize'), 1);

  env.window.innerWidth = 800;
  env.window.innerHeight = 600;
  env.window.dispatch('resize', {});
  assert.equal(seen.length, 1);

  off();
  assert.equal(env.window.listenerCount('resize'), 0, 'unsubscribe must call removeEventListener');
  assert.deepEqual(env.window.listenerTypes(), []);

  env.window.innerWidth = 320;
  env.window.innerHeight = 240;
  env.window.dispatch('resize', {});
  assert.equal(seen.length, 1, 'no callback after unsubscribe');

  // Double unsubscribe is a no-op (no throw, no double-remove error).
  off();
  assert.equal(env.window.listenerCount('resize'), 0);
});

test('M1297 multiple onResize subscribers each fire live and remove independently', () => {
  const env = createLiveEnv();
  const host = createBrowserHost(env);
  const a = [];
  const b = [];
  const offA = host.onResize((vp) => a.push(vp));
  const offB = host.onResize((vp) => b.push(vp));
  assert.equal(env.window.listenerCount('resize'), 2);

  env.window.innerWidth = 800;
  env.window.innerHeight = 600;
  env.window.dispatch('resize', {});
  assert.deepEqual(a, [{ width: 800, height: 600, dpr: 1 }]);
  assert.deepEqual(b, [{ width: 800, height: 600, dpr: 1 }]);

  offA();
  assert.equal(env.window.listenerCount('resize'), 1);

  env.window.innerWidth = 400;
  env.window.innerHeight = 300;
  env.window.devicePixelRatio = 2;
  env.window.dispatch('resize', {});
  assert.equal(a.length, 1, 'removed subscriber must not fire again');
  assert.deepEqual(b, [
    { width: 800, height: 600, dpr: 1 },
    { width: 400, height: 300, dpr: 2 },
  ]);

  offB();
  assert.equal(env.window.listenerCount('resize'), 0);
});

test('M1297 dispose() removes registered resize listeners so post-dispose dispatch is inert', () => {
  const env = createLiveEnv();
  const host = createBrowserHost(env);
  const seen = [];
  host.onResize((vp) => seen.push(vp));
  assert.equal(env.window.listenerCount('resize'), 1);

  env.window.innerWidth = 800;
  env.window.innerHeight = 600;
  env.window.dispatch('resize', {});
  assert.equal(seen.length, 1);

  host.dispose();
  assert.equal(
    env.window.listenerCount('resize'),
    0,
    'dispose must remove the onResize window resize listener',
  );

  env.window.innerWidth = 200;
  env.window.innerHeight = 100;
  env.window.dispatch('resize', {});
  assert.equal(seen.length, 1, 'no callback after dispose');

  // getViewport stays live even after dispose (pure read, no caching introduced).
  assert.deepEqual(host.getViewport(), { width: 200, height: 100, dpr: 1 });
  assert.throws(() => host.onResize(() => {}), /disposed/);
});

test('M1297 resize dispatch with unchanged dimensions still reports current live values', () => {
  const env = createLiveEnv();
  const host = createBrowserHost(env);
  const seen = [];
  const off = host.onResize((vp) => seen.push(vp));

  env.window.dispatch('resize', {});
  assert.deepEqual(seen, [{ width: 1000, height: 900, dpr: 1 }]);

  // DPR-only change (e.g. moving across monitors) must surface on resize.
  env.window.devicePixelRatio = 2;
  env.window.dispatch('resize', {});
  assert.deepEqual(seen, [
    { width: 1000, height: 900, dpr: 1 },
    { width: 1000, height: 900, dpr: 2 },
  ]);

  off();
});

// --- Media-state follow on resize (live viewport re-sync) ----------------

test('M1297 getMediaState width/height/dpr follow live window mutations', () => {
  const env = createLiveEnv();
  const host = createBrowserHost(env);

  const s0 = host.getMediaState();
  assert.equal(s0.width, 1000);
  assert.equal(s0.height, 900);
  assert.equal(s0.dpr, 1);

  env.window.innerWidth = 800;
  env.window.innerHeight = 600;
  env.window.devicePixelRatio = 2;
  const s1 = host.getMediaState();
  assert.equal(s1.width, 800, 'media width must not stay stale at 1000');
  assert.equal(s1.height, 600, 'media height must not stay stale at 900');
  assert.equal(s1.dpr, 2, 'media dpr must follow live devicePixelRatio');
  assert.equal(s1.aspectRatio, 800 / 600);
  assert.equal(s1.orientation, 'landscape');
});

test('M1297 matchMedia MQL flips on window resize dispatch without getMediaState()', () => {
  const env = createLiveEnv();
  const host = createBrowserHost(env);
  const mql = host.matchMedia('(min-width: 900px)');
  assert.equal(mql.matches, true, '1000 >= 900 at boot');

  const changes = [];
  mql.addEventListener('change', (ev) => changes.push(ev));

  // Ensure the lazy resize-follow is attached before mutating.
  assert.ok(env.window.listenerCount('resize') >= 1, 'resize follow must be attached');

  env.window.innerWidth = 700;
  env.window.dispatch('resize', {});
  assert.equal(mql.matches, false, 'MQL must recompute live on resize dispatch');
  assert.deepEqual(changes, [{ type: 'change', media: '(min-width: 900px)', matches: false }]);

  env.window.innerWidth = 1200;
  env.window.dispatch('resize', {});
  assert.equal(mql.matches, true);
  assert.equal(changes.length, 2);
  assert.equal(changes[1].matches, true);

  host.dispose();
  assert.equal(env.window.listenerCount('resize'), 0, 'dispose removes the media resize-follow listener too');
});

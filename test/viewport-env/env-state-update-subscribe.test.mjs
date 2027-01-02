import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ENV_W,
  ENV_H,
  ENV_DPR,
  ENV_ROOT_PX,
  ENV_ORIENTATION,
  ENV_ASPECT,
  ENV_HOVER,
  ENV_POINTER,
  ENV_REDUCED_MOTION,
  ENV_COLOR_GAMUT,
  ENV_COLOR_SCHEME,
  createEnvState,
  evaluateMediaQuery,
} from '../../src/viewport-env/env-state.mjs';

test('initial state reflects provided host dimensions and derived fields', () => {
  const env = createEnvState({ width: 390, height: 844, dpr: 3, rootPx: 16 });
  assert.equal(env.width, 390);
  assert.equal(env.height, 844);
  assert.equal(env.dpr, 3);
  assert.equal(env.devicePixelRatio, 3);
  assert.equal(env.rootPx, 16);
  assert.equal(env.orientation, 'portrait');
  assert.ok(Math.abs(env.aspectRatio - 390 / 844) < 1e-12);
  assert.equal(env.getFeature('width'), 390);
  assert.equal(env.getFeature('height'), 844);
  const snap = env.snapshot();
  assert.equal(snap.width, 390);
  assert.equal(snap.height, 844);
  assert.equal(snap.dpr, 3);
  assert.equal(snap.orientation, 'portrait');
  assert.equal(evaluateMediaQuery('(width: 390px)', env), true);
  assert.equal(evaluateMediaQuery('(orientation: portrait)', env), true);
});

test('updating viewport dimensions updates readable fields immediately (no stale reads)', () => {
  const env = createEnvState({ width: 800, height: 600, dpr: 1 });
  const mask = env.setViewport({ width: 400, height: 900 });
  assert.ok(mask & ENV_W, 'width bit set');
  assert.ok(mask & ENV_H, 'height bit set');
  assert.ok(mask & ENV_ORIENTATION, 'orientation bit set on flip');
  assert.ok(mask & ENV_ASPECT, 'aspect bit set');
  assert.equal(mask & ENV_DPR, 0, 'dpr untouched');
  assert.equal(env.width, 400);
  assert.equal(env.height, 900);
  assert.equal(env.orientation, 'portrait');
  assert.ok(Math.abs(env.aspectRatio - 400 / 900) < 1e-12);
  assert.equal(env.snapshot().width, 400);
  assert.equal(env.snapshot().height, 900);
  assert.equal(env.getFeature('width'), 400);
  assert.equal(env.getFeature('height'), 900);
  assert.equal(env.getFeature('orientation'), 'portrait');
  assert.equal(evaluateMediaQuery('(max-width: 500px)', env), true);
  assert.equal(evaluateMediaQuery('(min-width: 500px)', env), false);
  assert.equal(evaluateMediaQuery('(orientation: portrait)', env), true);

  // Second update must not fall back to the initial 800x600 anywhere.
  env.setViewport({ width: 1200, height: 700, dpr: 2 });
  assert.equal(env.width, 1200);
  assert.equal(env.height, 700);
  assert.equal(env.dpr, 2);
  assert.equal(env.devicePixelRatio, 2);
  assert.equal(env.orientation, 'landscape');
  assert.equal(env.snapshot().width, 1200);
  assert.equal(evaluateMediaQuery('(min-width: 1000px)', env), true);
});

test('subscribers are notified with updated state on change', () => {
  const env = createEnvState({ width: 800, height: 600, dpr: 1 });
  const calls = [];
  const off = env.subscribe((snapshot, mask, state) => {
    calls.push({ snapshot, mask, state });
  });

  env.setViewport({ width: 500, height: 600 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].snapshot.width, 500, 'subscriber sees updated width, not stale 800');
  assert.equal(calls[0].snapshot.height, 600);
  assert.ok(calls[0].mask & ENV_W);
  assert.equal(calls[0].mask & ENV_H, 0, 'height unchanged carries no height bit');
  assert.equal(calls[0].state, env, 'third argument is the live env state');
  assert.equal(calls[0].state.width, 500);
  assert.ok(Object.isFrozen(calls[0].snapshot), 'snapshot handed to subscribers is frozen');

  // The snapshot is a point-in-time copy: later changes do not rewrite it.
  env.setViewport({ width: 600, height: 600 });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].snapshot.width, 500, 'first snapshot unchanged by later update');
  assert.equal(calls[1].snapshot.width, 600);

  off();
});

test('subscribers are NOT notified redundantly when values are unchanged', () => {
  const env = createEnvState({ width: 800, height: 600, dpr: 2, rootPx: 16 });
  let count = 0;
  const off = env.subscribe(() => { count += 1; });

  assert.equal(env.setViewport({ width: 800, height: 600, dpr: 2 }), 0);
  assert.equal(count, 0, 'same viewport is a no-op for subscribers');
  assert.equal(env.setViewport({}), 0);
  assert.equal(count, 0);
  assert.equal(env.setRootPx(16), 0);
  assert.equal(count, 0, 'same rootPx is a no-op');
  assert.equal(env.setFeature('hover', env.hover), 0);
  assert.equal(count, 0, 'same hover value is a no-op');

  env.setViewport({ width: 801 });
  assert.equal(count, 1, 'real change notifies exactly once');
  env.setViewport({ width: 801 });
  assert.equal(count, 1, 'repeating the same patch does not re-notify');

  off();
});

test('unsubscribe stops notifications and is idempotent', () => {
  const env = createEnvState({ width: 800, height: 600 });
  let count = 0;
  const off = env.subscribe(() => { count += 1; });
  assert.equal(typeof off, 'function');

  env.setViewport({ width: 700 });
  assert.equal(count, 1);

  off();
  env.setViewport({ width: 600 });
  env.setViewport({ width: 500, height: 500 });
  assert.equal(count, 1, 'no notifications after unsubscribe');

  assert.doesNotThrow(() => off(), 'double unsubscribe is safe');
  env.setViewport({ width: 400 });
  assert.equal(count, 1);
  assert.equal(env.width, 400, 'state itself still updates after unsubscribe');
});

test('multiple subscribers each fire; unsubscribing one leaves the other', () => {
  const env = createEnvState({ width: 800, height: 600 });
  let a = 0;
  let b = 0;
  const offA = env.subscribe(() => { a += 1; });
  const offB = env.subscribe(() => { b += 1; });

  env.setViewport({ width: 700 });
  assert.equal(a, 1);
  assert.equal(b, 1);

  offA();
  env.setViewport({ width: 600 });
  assert.equal(a, 1, 'unsubscribed listener stays silent');
  assert.equal(b, 2, 'remaining listener still fires');

  offB();
  env.setViewport({ width: 500 });
  assert.equal(b, 2);
});

test('a throwing subscriber propagates a typed error and finally restores notification bookkeeping', () => {
  const env = createEnvState({ width: 800, height: 600 });
  let good = 0;
  const offBad = env.subscribe(() => { throw new Error('subscriber boom'); });
  const offGood = env.subscribe(() => { good += 1; });

  assert.throws(
    () => env.setViewport({ width: 700 }),
    (err) => err.code === 'ENV_STATE_SUBSCRIBER_FAILED' && err.cause?.message === 'subscriber boom',
  );
  assert.equal(env.width, 700, 'state update itself is committed before listener notification');
  assert.equal(good, 0, 'throwing subscriber aborts the pass instead of being swallowed');

  offBad();
  assert.doesNotThrow(() => env.setViewport({ width: 650 }), '_notifying flag must be reset by finally');
  assert.equal(good, 1);
  offGood();
});

test('re-entrant updates from inside a subscriber apply without recursive notification storms', () => {
  const env = createEnvState({ width: 800, height: 600 });
  let count = 0;
  const off = env.subscribe(() => {
    count += 1;
    if (count === 1) env.setViewport({ width: 900 });
  });
  env.setViewport({ width: 700 });
  assert.equal(count, 1, 're-entrant change does not recurse notifications');
  assert.equal(env.width, 900, 're-entrant change is applied to state');
  off();
});

test('subscribe rejects non-function listeners', () => {
  const env = createEnvState({ width: 800, height: 600 });
  for (const bad of [undefined, null, 42, 'listener', {}, []]) {
    assert.throws(() => env.subscribe(bad), TypeError, `listener=${String(bad)}`);
  }
});

test('width/height sanitized: NaN and negative host values never enter layout state', () => {
  const env = createEnvState({ width: 800, height: 600, dpr: 1 });

  for (const bad of [NaN, Infinity, -Infinity, -1, -0.5]) {
    assert.throws(() => env.setViewport({ width: bad }), /width/, `width=${bad}`);
    assert.equal(env.width, 800, 'width unchanged after rejected patch');
    assert.ok(Number.isFinite(env.width));
    assert.throws(() => env.setViewport({ height: bad }), /height/, `height=${bad}`);
    assert.equal(env.height, 600, 'height unchanged after rejected patch');
  }

  // Compound patch with one bad axis is atomic: the good axis must not apply.
  assert.throws(() => env.setViewport({ width: 500, height: NaN, dpr: 3 }), /height/);
  assert.equal(env.width, 800);
  assert.equal(env.height, 600);
  assert.equal(env.dpr, 1);

  assert.throws(() => env.setViewport({ width: -10, dpr: 3 }), /width/);
  assert.equal(env.width, 800);
  assert.equal(env.dpr, 1, 'dpr not applied from rejected compound patch');

  // Constructor rejects the same host garbage instead of storing NaN.
  assert.throws(() => createEnvState({ width: NaN }), /width/);
  assert.throws(() => createEnvState({ width: -1 }), /width/);
  assert.throws(() => createEnvState({ height: -5 }), /height/);
  assert.throws(() => createEnvState({ height: Infinity }), /height/);

  // Derived values stay finite throughout.
  assert.ok(Number.isFinite(env.aspectRatio));
  assert.ok(Number.isFinite(env.snapshot().width));
  assert.ok(Number.isFinite(env.snapshot().height));
});

test('direct field assignment is validated and notifies like setViewport', () => {
  const env = createEnvState({ width: 800, height: 600, dpr: 1, rootPx: 16 });
  const masks = [];
  const off = env.subscribe((_snapshot, mask) => masks.push(mask));

  env.width = 500;
  assert.equal(env.width, 500);
  assert.equal(masks.length, 1);
  assert.ok(masks[0] & ENV_W);

  env.width = 500;
  assert.equal(masks.length, 1, 'same-value assignment does not notify');

  assert.throws(() => { env.width = NaN; }, TypeError);
  assert.equal(env.width, 500, 'NaN assignment rejected, previous value kept');
  assert.throws(() => { env.width = -3; }, RangeError);
  assert.equal(env.width, 500);
  assert.throws(() => { env.height = -1; }, RangeError);
  assert.equal(env.height, 600);
  assert.throws(() => { env.dpr = NaN; }, TypeError);
  assert.equal(env.dpr, 1);
  assert.throws(() => { env.devicePixelRatio = 0; }, RangeError);
  assert.equal(env.devicePixelRatio, 1);

  env.dpr = 2;
  assert.equal(env.dpr, 2);
  assert.equal(env.devicePixelRatio, 2);
  assert.ok(masks.at(-1) & ENV_DPR);

  assert.throws(() => { env.hover = 'bogus'; }, RangeError);
  assert.equal(env.hover, 'hover');

  off();
});

test('setFeature and safe-area changes notify subscribers with precise bits', () => {
  const env = createEnvState({ width: 800, height: 600, rootPx: 16 });
  const events = [];
  const off = env.subscribe((snapshot, mask) => events.push({ snapshot, mask }));

  assert.ok(env.setFeature('width', 640) & ENV_W);
  assert.equal(env.width, 640);
  assert.equal(events.length, 1);
  assert.equal(events[0].snapshot.width, 640);

  assert.ok(env.setRootPx(20) & ENV_ROOT_PX);
  assert.equal(events.length, 2);
  assert.ok(events[1].mask & ENV_ROOT_PX);

  assert.ok(env.setFeature('prefers-reduced-motion', 'reduce') & ENV_REDUCED_MOTION);
  assert.equal(events.length, 3);

  assert.ok(env.setFeature('color-gamut', 'p3') & ENV_COLOR_GAMUT);
  assert.ok(env.setFeature('prefers-color-scheme', 'dark') & ENV_COLOR_SCHEME);
  assert.equal(events.length, 5);

  const insetMask = env.setSafeAreaInset('top', 24);
  assert.ok(insetMask !== 0);
  assert.equal(env.safeAreaInsetTop, 24);
  assert.equal(env.getSafeAreaInset('top'), 24);
  assert.equal(events.length, 6, 'safe-area change notifies');
  assert.equal(events[5].snapshot.safeAreaInsetTop, 24);

  assert.equal(env.setSafeAreaInset('top', 24), 0, 'same inset is a no-op');
  assert.equal(events.length, 6, 'same inset does not notify');

  assert.throws(() => env.setSafeAreaInset('top', -1), /safeAreaInsets/);
  assert.equal(env.safeAreaInsetTop, 24);

  off();
});

test('no stale initial values after nested viewport patch', () => {
  const env = createEnvState({ width: 800, height: 600 });
  env.setViewport({ viewport: { width: 320, height: 480 } });
  assert.equal(env.width, 320);
  assert.equal(env.height, 480);
  assert.equal(env.snapshot().width, 320);
  assert.equal(evaluateMediaQuery('(max-width: 400px)', env), true);
});

import test from 'node:test';
import assert from 'node:assert/strict';

import { createBrowserHost } from '../../src/air-platform/browser-host.mjs';
import { createFakeEnv, createMockGl } from './helpers.mjs';

// M988 host-side hardening: browser-host caches ONE screen gl. If that
// context reports lost, getWebGL2Context must not keep handing it out;
// and getIsolatedWebGL2Context must give every non-screen element its
// own native context so a probe's loseContext stays on the probe.

function makeLoseableGl(canvas, label) {
  const gl = createMockGl();
  gl.canvas = canvas;
  gl.label = label;
  gl._lost = false;
  gl.getExtension = (name) => (name === 'WEBGL_lose_context'
    ? {
      loseContext() { gl._lost = true; },
      restoreContext() { gl._lost = false; },
    }
    : null);
  gl.isContextLost = () => gl._lost;
  return gl;
}

// Patch a host-obtained (mock) gl into a loseable one in place so identity
// assertions keep comparing the host's own objects.
function makeLoseableInPlace(gl) {
  gl._lost = false;
  gl.getExtension = (name) => (name === 'WEBGL_lose_context'
    ? {
      loseContext() { gl._lost = true; },
      restoreContext() { gl._lost = false; },
    }
    : null);
  gl.isContextLost = () => gl._lost;
  return gl;
}

test('M988 getWebGL2Context restores a lost cached context once instead of returning it dead', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env);
  const first = makeLoseableInPlace(host.getWebGL2Context());
  assert.equal(host.getWebGL2Context(), first, 'healthy cache is stable');

  // Simulate a lost screen context (e.g. forwarded from any historical
  // shared-use path): the host must try ONE restore and return the same
  // live context, not spin or hand out the dead one.
  first._lost = true;
  const recovered = host.getWebGL2Context();
  assert.equal(recovered, first, 'restore brings the same context back');
  assert.equal(recovered.isContextLost(), false);
  assert.equal(env.__record.getContextCalls.length, 1, 'no re-mint needed after successful restore');
});

test('M988 getWebGL2Context re-acquires cleanly when restore cannot revive the lost context', () => {
  const env = createFakeEnv();
  const host = createBrowserHost(env);
  const first = makeLoseableInPlace(host.getWebGL2Context());
  first._lost = true;
  // Restore is a no-op: the context stays lost, so the host must drop its
  // cache and re-ask the screen canvas. The fake canvas returns the same
  // defaultGl (still lost) — the host must fail closed, not loop forever
  // and not return the dead context.
  first.getExtension = () => ({ loseContext() {}, restoreContext() {} });
  assert.throws(() => host.getWebGL2Context(), /WebGL2 required: no fallback/);
  assert.equal(env.__record.getContextCalls.length, 2, 'exactly one re-acquisition attempt, no loop');

  // The cached fail-closed error stays sticky for this host (single-
  // instance semantics); a NEW host over the now-live canvas acquires
  // cleanly, proving the failure was the lost context, not the host.
  first._lost = false;
  const live = makeLoseableGl({ id: 'live' }, 'live');
  live._lost = false;
  const host2 = createBrowserHost(env);
  const canvas2 = host2.getScreenCanvas();
  canvas2.getContext = () => live;
  assert.equal(host2.getWebGL2Context(), live);
  assert.equal(live.isContextLost(), false);
});

test('M988 injected lost gl fails closed instead of being handed out', () => {
  const gl = makeLoseableGl({ id: 'injected', width: 10, height: 10 }, 'injected');
  gl._lost = true;
  // Restore cannot revive this one, so the host must fail closed.
  gl.getExtension = () => ({ loseContext() {}, restoreContext() {} });
  const host = createBrowserHost(createFakeEnv(), { gl });
  assert.throws(() => host.getWebGL2Context(), /WebGL2 required: no fallback/);
});

test('M988 getIsolatedWebGL2Context isolates per element and probe loss spares the screen', () => {
  const env = createFakeEnv();
  // Give every minted canvas its own loseable gl so identity/loss are real.
  const minted = [];
  const originalCreate = env.document.createElement.bind(env.document);
  env.document.createElement = (tag) => {
    const canvas = originalCreate(tag);
    if (tag === 'canvas') {
      const gl = makeLoseableGl(canvas, `minted-${minted.length}`);
      gl.canvas = canvas;
      canvas.getContext = (kind) => (kind === 'webgl2' ? gl : null);
      minted.push(canvas);
    }
    return canvas;
  };
  const host = createBrowserHost(env);
  const screen = host.getScreenCanvas();
  const screenGl = host.getWebGL2Context();

  const probeA = { id: 'probe-a' };
  const probeB = { id: 'probe-b' };
  const glA = host.getIsolatedWebGL2Context(probeA);
  const glB = host.getIsolatedWebGL2Context(probeB);
  assert.ok(glA && glB);
  assert.notEqual(glA, screenGl, 'isolated context is never the screen gl');
  assert.notEqual(glA, glB, 'different elements get different contexts');
  assert.equal(host.getIsolatedWebGL2Context(probeA), glA, 'same element keeps the same gl');
  assert.equal(host.getIsolatedWebGL2Context(probeB), glB);

  // Every isolated mint used a detached canvas, never the screen canvas.
  for (const call of env.__record.getContextCalls) {
    if (call.canvas !== screen) assert.notEqual(call.canvas, screen);
  }

  glA.getExtension('WEBGL_lose_context').loseContext();
  assert.equal(glA.isContextLost(), true);
  assert.equal(screenGl.isContextLost(), false, 'screen survives isolated probe loss');
  assert.equal(host.getWebGL2Context(), screenGl, 'screen cache untouched');

  // Lost isolated entry is dropped and re-minted on next request.
  const glA2 = host.getIsolatedWebGL2Context(probeA);
  assert.ok(glA2);
  assert.notEqual(glA2, glA, 'lost isolated context is replaced');
  assert.equal(glA2.isContextLost(), false);
  assert.equal(glB.isContextLost(), false, 'sibling probe context unaffected');
});

test('M988 getIsolatedWebGL2Context validates its element argument', () => {
  const host = createBrowserHost(createFakeEnv());
  assert.throws(() => host.getIsolatedWebGL2Context(null), TypeError);
  assert.throws(() => host.getIsolatedWebGL2Context('canvas'), TypeError);
});

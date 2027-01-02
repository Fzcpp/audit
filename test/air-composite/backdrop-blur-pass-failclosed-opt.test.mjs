import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMockGL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import * as passModule from '../../src/air-composite/backdrop-blur-pass.mjs';

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';
const { createBackdropBlurPass, BACKDROP_BLUR_ERROR_CODES } = passModule;
const source = readFileSync(new URL(srcModuleUrl('backdrop-blur-pass.mjs')), 'utf8');
const VIEWPORT = { width: 320, height: 240 };

function makeItem(extra = {}) {
  return {
    kind: 8,
    role: 'backdrop-blur',
    nodeId: 11,
    bounds: [20, 30, 100, 80],
    rect: [20, 30, 100, 80],
    radius: 8,
    blur: 6,
    opacity: 1,
    ...extra,
  };
}

function makeCountingPool() {
  let nextId = 1;
  const live = new Set();
  const released = [];
  return {
    live,
    released,
    acquire(opts) {
      const handle = {
        id: nextId++,
        width: Math.ceil(opts.width),
        height: Math.ceil(opts.height),
        framebuffer: { id: nextId },
        texture: { id: nextId },
      };
      live.add(handle);
      return handle;
    },
    release(handle) {
      assert.ok(live.has(handle), 'pool handle released at most once');
      live.delete(handle);
      released.push(handle);
    },
  };
}

test('ADR-037 static hygiene: single typed throw path, no return-mode swallows, exact BASE_SHA pin', () => {
  assert.equal(typeof BASE_SHA, 'string');
  assert.equal(BASE_SHA.length, 40);
  assert.equal(source.includes('\r'), false, 'LF only');
  assert.equal(source.includes("errorMode === 'return'"), false, 'errorMode return leg removed');
  assert.equal(source.includes('if (throwOnError)'), false, 'throwOnError conditional return removed');
  assert.equal(/catch\s*\{/.test(source), false, 'no bare catch blocks');
  assert.equal(source.includes('Promise.resolve(blurResult).catch'), false, 'no unhandled-rejection swallow');
  for (const exported of ['createBackdropBlurPass', 'createBackdropBlurPassError', 'clampSourceTextureToEdge']) {
    assert.equal(typeof passModule[exported], 'function');
  }
  assert.equal(createBackdropBlurPass.length, 0);
  assert.equal(passModule.clampSourceTextureToEdge.length, 2);
});

test('ADR-037 mutation negative: throwing GL createProgram fails closed with cause, zero fallback calls, GL state restored', () => {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  const gl = env.gl;
  gl.viewport(0, 0, VIEWPORT.width, VIEWPORT.height);
  const hostFb = env.createFramebuffer();
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, hostFb);
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const injected = new Error('M1191 injected shader/program failure');
  gl.createProgram = () => {
    throw injected;
  };
  const pass = createBackdropBlurPass({ gl, fboPool: pool });
  assert.throws(
    () => pass.apply([makeItem()], { throwOnError: false }),
    (err) => {
      assert.equal(err.name, 'BackdropBlurPassError');
      assert.equal(typeof err.code, 'string');
      assert.ok(err.cause instanceof Error, 'typed error carries cause chain');
      return true;
    },
  );
  assert.equal(env.state.copyHistory.length, 0, 'no unblurred copy/composite substitute ran');
  assert.equal(env.state.drawHistory.length, 0, 'zero fallback draw calls on program failure');
  assert.equal(pool.getStats().inUse, 0, 'all pooled FBO handles released after GL failure');
  assert.equal(env.state.framebuffers.draw, hostFb, 'caller framebuffer restored after failure');
});

test('ADR-037 mutation negative: throwing blur executor ignores throwOnError:false/errorMode:return and never skips silently', () => {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  env.gl.viewport(0, 0, VIEWPORT.width, VIEWPORT.height);
  const pool = makeCountingPool();
  const injected = new Error('kernel blur chain exploded');
  const calls = [];
  const failingBlur = (opts) => {
    calls.push(opts);
    throw injected;
  };
  let fallbackPathCalls = 0;
  const fallbackPath = () => {
    fallbackPathCalls += 1;
    return { ok: false };
  };
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool, blur: failingBlur, errorMode: 'return', throwOnError: false });
  assert.throws(
    () => pass.composite({ plan: { items: [makeItem()], viewport: VIEWPORT }, fallback: fallbackPath }),
    (err) => {
      assert.equal(err.name, 'BackdropBlurPassError');
      assert.equal(err.code, BACKDROP_BLUR_ERROR_CODES.PASS_FAILED);
      assert.equal(err.cause, injected);
      return true;
    },
  );
  assert.equal(calls.length, 1);
  assert.equal(fallbackPathCalls, 0, 'fallback callback never invoked on blur failure');
});

test('ADR-037 mutation negative: clampSourceTextureToEdge propagates texParameteri failure and restores texture unit state', () => {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  const gl = env.gl;
  const tex = gl.createTexture();
  const prev = gl.createTexture();
  const injected = new Error('texParameteri driver fault');
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, prev);
  const beforeUnit0 = env.state.texturesByUnit.get(gl.TEXTURE0) ?? null;
  const origTexParameteri = gl.texParameteri.bind(gl);
  gl.texParameteri = (target, pname, value) => {
    if (pname === gl.TEXTURE_WRAP_S) throw injected;
    return origTexParameteri(target, pname, value);
  };
  assert.throws(
    () => passModule.clampSourceTextureToEdge(gl, tex),
    (err) => err === injected,
    'clamp failure propagates instead of returning false fallback',
  );
  assert.equal(env.state.texturesByUnit.get(gl.TEXTURE0) ?? null, beforeUnit0, 'unit-0 binding restored after failed clamp');
});

test('ADR-037 mutation negative: snapshot copy failure releases FBO and snapshot release errors propagate', () => {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  const gl = env.gl;
  gl.viewport(0, 0, VIEWPORT.width, VIEWPORT.height);
  const pool = makeCountingPool();
  const injected = new Error('copyTexSubImage2D failed');
  const origCopy = gl.copyTexSubImage2D.bind(gl);
  gl.copyTexSubImage2D = () => {
    throw injected;
  };
  const pass = createBackdropBlurPass({ gl, fboPool: pool });
  assert.throws(
    () => pass.snapshot({ items: [makeItem()], viewport: VIEWPORT }),
    (err) => err === injected || err.cause === injected,
  );
  assert.equal(pool.live.size, 0, 'snapshot FBO handle released after failed copy');
  assert.equal(pool.released.length, 1);
  gl.copyTexSubImage2D = origCopy;

  const releaseFailure = new Error('host pool.release failed');
  const throwingReleasePool = {
    acquire: (opts) => pool.acquire(opts),
    release: () => {
      throw releaseFailure;
    },
  };
  const passRelease = createBackdropBlurPass({ gl, fboPool: throwingReleasePool });
  const snap = passRelease.snapshot({ items: [makeItem()], viewport: VIEWPORT });
  assert.throws(() => snap.release(), (err) => err === releaseFailure, 'release error is never swallowed');
  pool.live.clear();
});

test('ADR-037 contract vs fallback: CSS blur(0) and empty backdrop list keep normal spec behavior without error catches', () => {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  env.gl.viewport(0, 0, VIEWPORT.width, VIEWPORT.height);
  const pool = makeCountingPool();
  const seen = [];
  const executor = (opts) => {
    seen.push(opts.blurPx);
    return { passCount: 0, drawCalls: 1 };
  };
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool, blur: executor });
  const zero = pass.apply([makeItem({ blur: 0 })], { viewport: VIEWPORT });
  assert.equal(zero.ok, true);
  assert.deepEqual(seen, [0], 'blur(0) still reaches executor for identity composite per CSS contract');
  const empty = pass.apply({ items: [] }, { viewport: VIEWPORT });
  assert.equal(empty.ok, true);
  assert.equal(empty.appliedCount, 0);
});

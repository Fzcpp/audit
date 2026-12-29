import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { createBackdropBlurPass } from '../../src/air-composite/backdrop-blur-pass.mjs';
import { createCompositePrograms } from '../../src/air-composite/blur.mjs';
import {
  readTrackedPixelStorei,
  snapshotTrackedGLState,
} from '../../src/air-composite/gl-state-tracker.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';

// M55 (composite-hotpath round 2, after M36): the remaining per-frame GL
// queries on the backdrop/blur hot path were the six UNPACK_* getParameter
// polls in blur.mjs pinMaskUnpackState (run once per polygon-mask upload)
// and the three uncached getUniformLocation calls in
// seedPremultiplyDefaults. Pixel-store state is now tracked in the shared
// per-context cache (seeded once, kept current through wrapped pixelStorei),
// and the seed sites resolve locations through the existing per-program
// uniformLoc cache. Steady-state mask uploads must issue zero getParameter
// calls, restore the caller's UNPACK tuple exactly (including host-side
// changes between frames), and leave clearColor / blend / caps / program /
// viewport / VAO parity untouched.

const UNPACK = Object.freeze({
  FLIP_Y: 0x9240,
  PREMULTIPLY_ALPHA: 0x9241,
  ROW_LENGTH: 0x0cf2,
  SKIP_ROWS: 0x0cf6,
  SKIP_PIXELS: 0x0cf4,
  ALIGNMENT: 0x0cf5,
});
const UNPACK_NAMES = Object.freeze([
  UNPACK.FLIP_Y,
  UNPACK.PREMULTIPLY_ALPHA,
  UNPACK.ROW_LENGTH,
  UNPACK.SKIP_ROWS,
  UNPACK.SKIP_PIXELS,
  UNPACK.ALIGNMENT,
]);

// Layer a small UNPACK store onto helpers.createMockGL, which has no
// pixelStorei/getParameter UNPACK channel: the store Map is the backing
// truth getParameter reads and pixelStorei writes, mirroring the recording
// env in mask-polygon-no64cap.test.mjs.
function installUnpackStore(env, initial = {}) {
  const gl = env.gl;
  const store = new Map([
    [UNPACK.FLIP_Y, false],
    [UNPACK.PREMULTIPLY_ALPHA, false],
    [UNPACK.ROW_LENGTH, 0],
    [UNPACK.SKIP_ROWS, 0],
    [UNPACK.SKIP_PIXELS, 0],
    [UNPACK.ALIGNMENT, 4],
    ...Object.entries(initial).map(([k, v]) => [Number(k), v]),
  ]);
  gl.UNPACK_FLIP_Y_WEBGL = UNPACK.FLIP_Y;
  gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL = UNPACK.PREMULTIPLY_ALPHA;
  gl.UNPACK_ROW_LENGTH = UNPACK.ROW_LENGTH;
  gl.UNPACK_SKIP_ROWS = UNPACK.SKIP_ROWS;
  gl.UNPACK_SKIP_PIXELS = UNPACK.SKIP_PIXELS;
  gl.UNPACK_ALIGNMENT = UNPACK.ALIGNMENT;
  const origGetParameter = gl.getParameter;
  gl.getParameter = function unpackAwareGetParameter(pname) {
    if (store.has(pname)) return store.get(pname);
    return origGetParameter.apply(this, arguments);
  };
  gl.pixelStorei = function recordingPixelStorei(pname, value) {
    env.calls.push({ method: 'pixelStorei', args: [pname, value] });
    store.set(pname, value);
  };
  return { store, origGetParameter };
}

function instrumentGetParameter(env) {
  const gl = env.gl;
  const original = gl.getParameter;
  const counts = new Map();
  let total = 0;
  gl.getParameter = function countedGetParameter(pname) {
    total += 1;
    counts.set(pname, (counts.get(pname) || 0) + 1);
    return original.apply(this, arguments);
  };
  return {
    total: () => total,
    forPname: (pname) => counts.get(pname) || 0,
    unpackTotal: () => UNPACK_NAMES.reduce((sum, p) => sum + (counts.get(p) || 0), 0),
    reset() {
      total = 0;
      counts.clear();
    },
    restore() {
      gl.getParameter = original;
    },
  };
}

function makePolygonItem(shift = 0) {
  return {
    kind: RENDER_KIND.BACKDROP_BLUR,
    role: 'backdrop-blur',
    nodeId: 1,
    bounds: [40, 50, 80, 60],
    rect: [40, 50, 80, 60],
    radius: [8, 8, 8, 8],
    blur: 4,
    opacity: 1,
    clipRect: null,
    resolvedClipPath: {
      type: 'polygon',
      fillRule: 'nonzero',
      points: [
        { x: 40 + shift, y: 50 },
        { x: 120 + shift, y: 50 },
        { x: 120 + shift, y: 110 },
      ],
    },
  };
}

test('m55 tracker: pixelStorei seeded once, host writes tracked, snapshots stay query-free for UNPACK', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const { store } = installUnpackStore(env, { [UNPACK.FLIP_Y]: true, [UNPACK.ALIGNMENT]: 1 });
  const gl = env.gl;
  const queries = instrumentGetParameter(env);

  const seeded = snapshotTrackedGLState(gl);
  assert.equal(seeded.hasStateQuery, true);
  assert.equal(readTrackedPixelStorei(gl, UNPACK.FLIP_Y), true, 'seed reads the live flip flag');
  assert.equal(readTrackedPixelStorei(gl, UNPACK.ALIGNMENT), 1);
  for (const pname of UNPACK_NAMES) {
    assert.equal(queries.forPname(pname), 1, `seed polls 0x${pname.toString(16)} exactly once`);
  }

  // Host-side change between frames, through the same pixelStorei the app uses.
  gl.pixelStorei(UNPACK.FLIP_Y, false);
  gl.pixelStorei(UNPACK.ROW_LENGTH, 7);
  queries.reset();
  assert.equal(readTrackedPixelStorei(gl, UNPACK.FLIP_Y), false, 'host write is tracked');
  assert.equal(readTrackedPixelStorei(gl, UNPACK.ROW_LENGTH), 7);
  assert.equal(readTrackedPixelStorei(gl, UNPACK.SKIP_PIXELS), store.get(UNPACK.SKIP_PIXELS));
  assert.equal(queries.unpackTotal(), 0, 'tracked reads issue no UNPACK getParameter polls');
  assert.equal(queries.total(), 0, 'steady tracked reads issue no getParameter at all');
  assert.equal(readTrackedPixelStorei(gl, 0xdead), undefined, 'unknown pname stays unreadable');
  queries.restore();
});

test('m55 mask pin: steady polygon uploads issue zero UNPACK getParameter polls and restore the caller tuple exactly', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  const { store } = installUnpackStore(env, {
    [UNPACK.FLIP_Y]: true,
    [UNPACK.PREMULTIPLY_ALPHA]: true,
    [UNPACK.ROW_LENGTH]: 3,
    [UNPACK.SKIP_ROWS]: 2,
    [UNPACK.SKIP_PIXELS]: 5,
    [UNPACK.ALIGNMENT]: 1,
  });
  const gl = env.gl;
  gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl, fboPool: pool });
  const queries = instrumentGetParameter(env);

  const callerTuple = () => new Map(UNPACK_NAMES.map((p) => [p, store.get(p)]));

  // Warm-up frame: seeds the tracker (including UNPACK) and uploads once.
  const warmTuple = callerTuple();
  const warm = pass.apply({ items: [makePolygonItem()] });
  assert.equal(warm.ok, true, JSON.stringify(warm.error || warm.code || ''));
  assert.equal(warm.appliedCount, 1);
  assert.deepEqual(callerTuple(), warmTuple, 'warm frame restores the caller UNPACK tuple');
  for (const pname of UNPACK_NAMES) {
    assert.equal(queries.forPname(pname), 1, `seed polls 0x${pname.toString(16)} exactly once`);
  }

  // Host flips the tuple between frames; the tracker must follow through
  // wrapped pixelStorei and the steady upload must poll nothing.
  gl.pixelStorei(UNPACK.FLIP_Y, false);
  gl.pixelStorei(UNPACK.ALIGNMENT, 8);
  const steadyTuple = callerTuple();
  queries.reset();
  const res = pass.apply({ items: [makePolygonItem()] });
  assert.equal(res.ok, true, JSON.stringify(res.error || res.code || ''));
  assert.equal(res.appliedCount, 1);
  assert.equal(queries.unpackTotal(), 0, 'steady mask upload polls no UNPACK getParameter');
  assert.equal(queries.total(), 0, 'steady mask frame issues no getParameter at all');
  assert.deepEqual(callerTuple(), steadyTuple, 'steady frame restores the updated caller tuple exactly');
  assert.equal(store.get(UNPACK.FLIP_Y), false);
  assert.equal(store.get(UNPACK.ALIGNMENT), 8);
  assert.deepEqual(env.errors, []);
  queries.restore();
});

test('m55 mask pin: post-seed pixelStorei replacement is detected, reseeded and re-tracked (no silent caller-state revert)', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  const { store } = installUnpackStore(env, {
    [UNPACK.FLIP_Y]: true,
    [UNPACK.PREMULTIPLY_ALPHA]: true,
    [UNPACK.ROW_LENGTH]: 3,
    [UNPACK.SKIP_ROWS]: 2,
    [UNPACK.SKIP_PIXELS]: 5,
    [UNPACK.ALIGNMENT]: 1,
  });
  const gl = env.gl;
  gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl, fboPool: pool });
  const queries = instrumentGetParameter(env);
  const callerTuple = () => new Map(UNPACK_NAMES.map((p) => [p, store.get(p)]));

  // Warm-up frame seeds the tracker: pixelStorei is wrapped, cache = [true,…,1].
  const warm = pass.apply({ items: [makePolygonItem()] });
  assert.equal(warm.ok, true, JSON.stringify(warm.error || warm.code || ''));
  assert.deepEqual(callerTuple(), new Map([
    [UNPACK.FLIP_Y, true],
    [UNPACK.PREMULTIPLY_ALPHA, true],
    [UNPACK.ROW_LENGTH, 3],
    [UNPACK.SKIP_ROWS, 2],
    [UNPACK.SKIP_PIXELS, 5],
    [UNPACK.ALIGNMENT, 1],
  ]));

  // The host REPLACES gl.pixelStorei after the seed with a bare store-writing
  // function (the review probe scenario): wrapper bypassed, so the cache no
  // longer sees the FLIP_Y=false / ALIGNMENT=8 writes that follow.
  const hostReplacement = function hostReplacementPixelStorei(pname, value) {
    env.calls.push({ method: 'pixelStorei', args: [pname, value] });
    store.set(pname, value);
  };
  gl.pixelStorei = hostReplacement;
  gl.pixelStorei(UNPACK.FLIP_Y, false);
  gl.pixelStorei(UNPACK.ALIGNMENT, 8);
  const bypassTuple = callerTuple();
  assert.deepEqual(bypassTuple, new Map([
    [UNPACK.FLIP_Y, false],
    [UNPACK.PREMULTIPLY_ALPHA, true],
    [UNPACK.ROW_LENGTH, 3],
    [UNPACK.SKIP_ROWS, 2],
    [UNPACK.SKIP_PIXELS, 5],
    [UNPACK.ALIGNMENT, 8],
  ]), 'probe setup: live store is [false,…,8] while the stale cache is [true,…,1]');

  // The next polygon frame uploads (shifted points), so the pin runs. The
  // stale cache [true,…,1] must NOT be what gets restored: detection on the
  // pin's first tracked read reseeds from GL and re-applies [false,…,8].
  const reconciled = pass.apply({ items: [makePolygonItem(1)] });
  assert.equal(reconciled.ok, true, JSON.stringify(reconciled.error || reconciled.code || ''));
  assert.equal(reconciled.appliedCount, 1);
  assert.deepEqual(callerTuple(), bypassTuple, 'post-replacement frame restores the live caller tuple, not the stale seed');
  assert.equal(store.get(UNPACK.FLIP_Y), false, 'FLIP_Y not reverted to the stale true');
  assert.equal(store.get(UNPACK.ALIGNMENT), 8, 'ALIGNMENT not reverted to the stale 1');

  // The replacement was re-wrapped: writes through gl.pixelStorei are
  // tracked again and the steady path is query-free once more.
  assert.notEqual(gl.pixelStorei, hostReplacement, 'replacement re-wrapped for tracking');
  gl.pixelStorei(UNPACK.ROW_LENGTH, 9);
  queries.reset();
  const steady = pass.apply({ items: [makePolygonItem(2)] });
  assert.equal(steady.ok, true, JSON.stringify(steady.error || steady.code || ''));
  assert.equal(steady.appliedCount, 1);
  assert.equal(queries.total(), 0, 're-tracked steady frame issues no getParameter at all');
  assert.equal(store.get(UNPACK.ROW_LENGTH), 9, 'write through the re-wrapped replacement is tracked and restored');
  assert.equal(store.get(UNPACK.FLIP_Y), false);
  assert.equal(store.get(UNPACK.ALIGNMENT), 8);
  assert.deepEqual(env.errors, []);
  queries.restore();
});

test('m55 tracker: unwrappable pixelStorei replacement falls back to a live per-read reseed', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const { store } = installUnpackStore(env, { [UNPACK.FLIP_Y]: true, [UNPACK.ALIGNMENT]: 1 });
  const gl = env.gl;
  const queries = instrumentGetParameter(env);

  const seeded = snapshotTrackedGLState(gl);
  assert.equal(seeded.hasStateQuery, true);
  assert.equal(readTrackedPixelStorei(gl, UNPACK.FLIP_Y), true);

  // Install a replacement whose identity can never stick (accessor-backed
  // setter swallows writes): the tracker must keep reading live values
  // instead of trusting the cache.
  const hostile = function hostileReplacementPixelStorei(pname, value) {
    store.set(pname, value);
  };
  Object.defineProperty(gl, 'pixelStorei', {
    configurable: true,
    get: () => hostile,
    set: () => {},
  });
  gl.pixelStorei(UNPACK.FLIP_Y, false);
  gl.pixelStorei(UNPACK.ALIGNMENT, 8);

  queries.reset();
  assert.equal(readTrackedPixelStorei(gl, UNPACK.FLIP_Y), false, 'live value wins over the stale cache');
  assert.equal(readTrackedPixelStorei(gl, UNPACK.ALIGNMENT), 8, 'live alignment wins over the stale cache');
  assert.equal(queries.unpackTotal(), 12, 'each live read reseeds all six UNPACK flags');
  // A second bypassed write through the replacement is still seen live.
  gl.pixelStorei(UNPACK.FLIP_Y, true);
  assert.equal(readTrackedPixelStorei(gl, UNPACK.FLIP_Y), true);
  queries.restore();
});

test('m55 mask pin: unreadable UNPACK values are skipped (no restore entry) while the pin still lands', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  const { store } = installUnpackStore(env);
  const gl = env.gl;
  // Hostile wrapper: one flag reads back garbage, which the legacy pin
  // skipped for restore (typeof guard) — the tracked seed must mirror it.
  store.set(UNPACK.FLIP_Y, 'yes');
  gl.viewport(0, 0, 400, 300);
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl, fboPool: pool });

  const res = pass.apply({ items: [makePolygonItem()] });
  assert.equal(res.ok, true, JSON.stringify(res.error || res.code || ''));
  assert.equal(res.appliedCount, 1);
  const pinCalls = env.callsTo('pixelStorei').filter((c) => c.args[0] === UNPACK.FLIP_Y);
  assert.ok(pinCalls.length >= 1, 'flip flag was still pinned for the upload');
  assert.equal(pinCalls[0].args[1], false, 'pin value is the tight false');
  assert.equal(store.get(UNPACK.FLIP_Y), false, 'no restore entry re-applied the garbage value');
  assert.deepEqual(env.errors, []);
});

test('m55 seed locations: createCompositePrograms resolves premultiply seeds through the location cache (one query per seed uniform)', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const gl = env.gl;
  const original = gl.getUniformLocation;
  const seen = [];
  gl.getUniformLocation = function countedGetUniformLocation(program, name) {
    seen.push(name);
    return original.apply(this, arguments);
  };

  const programs = createCompositePrograms(gl);
  assert.ok(programs, 'programs created');
  const seedNames = ['u_premultiply', 'u_premultiplyBg', 'u_maskPointsTex'];
  for (const name of seedNames) {
    assert.equal(
      seen.filter((n) => n === name).length,
      1,
      `${name} resolved once at seed time (cached for every later uniformLoc)`,
    );
  }
  // Parity: the seeds still landed on their programs.
  assert.equal(programs.copy.uniformValues.get('u_premultiply'), 1);
  assert.equal(programs.composite.uniformValues.get('u_premultiplyBg'), 1);
  assert.equal(programs.composite.uniformValues.get('u_maskPointsTex'), 1);
  const cached = createCompositePrograms(gl);
  assert.equal(cached, programs, 'cached programs returned without re-seeding');
  gl.getUniformLocation = original;
});

test('m55 parity: polygon mask frame preserves clearColor/blend/caps/program/viewport/VAO exactly', () => {
  const env = createMockGL({ defaultViewportWidth: 400, defaultViewportHeight: 300 });
  installUnpackStore(env, { [UNPACK.FLIP_Y]: true });
  const gl = env.gl;
  gl.viewport(3, 4, 390, 290);
  gl.clearColor(0.25, 0.5, 0.75, 1);
  gl.enable(GL.BLEND);
  gl.blendFuncSeparate(GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ZERO);
  gl.blendEquationSeparate(GL.FUNC_ADD, GL.FUNC_ADD);
  const pool = createFboPool({ gl, maxWidth: 1024, maxHeight: 1024 });
  const pass = createBackdropBlurPass({ gl, fboPool: pool });

  const res = pass.apply({ items: [makePolygonItem()] });
  assert.equal(res.ok, true, JSON.stringify(res.error || res.code || ''));
  assert.equal(res.appliedCount, 1);
  assert.deepEqual(env.state.clearColor, [0.25, 0.5, 0.75, 1], 'clearColor parity');
  assert.deepEqual(env.state.blendFunc, [GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ZERO], 'blendFunc parity');
  assert.equal(env.state.enabled.has(GL.BLEND), true, 'BLEND cap parity');
  assert.deepEqual(env.state.viewport, [3, 4, 390, 290], 'viewport parity');
  assert.equal(env.state.currentProgram, null, 'caller program (none) restored');
  assert.deepEqual(env.errors, []);
});

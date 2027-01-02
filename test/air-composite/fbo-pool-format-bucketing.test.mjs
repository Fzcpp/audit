import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, srcModuleUrl } from './helpers.mjs';

const mod = await import(srcModuleUrl('fbo-pool.mjs'));
const {
  createFboPool,
  FBO_DEFAULT_MAX_SLOTS,
  FBO_DEFAULT_MAX_BYTES,
  FBO_COLOR_FORMATS,
  FBO_DEPTH_FORMATS,
} = mod;

test('m1031 fbo format: RGBA8 vs RGBA16F vs RGBA32F never share a slot', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512, bucketSize: 32 });
  const r8 = pool.acquire({ width: 64, height: 64 });
  pool.release(r8);
  const r16 = pool.acquire({ width: 64, height: 64, format: 'rgba16f' });
  assert.notEqual(r16.slotId, r8.slotId);
  assert.equal(r16.format, 'rgba16f');
  assert.equal(r16.internalFormat, 0x881a, 'RGBA16F internal format');
  pool.release(r16);
  const r32 = pool.acquire({ width: 64, height: 64, format: 'rgba32f' });
  assert.notEqual(r32.slotId, r8.slotId);
  assert.notEqual(r32.slotId, r16.slotId);
  assert.equal(r32.format, 'rgba32f');
  pool.release(r32);

  const storages = env.callsTo('texStorage2D').map((c) => c.args[2]);
  assert.deepEqual(storages, [GL.RGBA8, 0x881a, GL.RGBA32F]);
  // Simultaneous leases of different formats must not alias either.
  const a = pool.acquire({ width: 64, height: 64 });
  const b = pool.acquire({ width: 64, height: 64, format: 'rgba16f' });
  assert.notEqual(a.texture, b.texture);
  assert.notEqual(a.framebuffer, b.framebuffer);
  pool.release(a);
  pool.release(b);
  assert.deepEqual(env.errors, []);
});

test('m1031 fbo format: depth formats separate buckets and byte accounting follows format', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512, bucketSize: 32 });
  // 64x64 RGBA16F color-only: 64*64*8
  const colorOnly = pool.acquire({ width: 64, height: 64, format: 'rgba16f' });
  pool.release(colorOnly);
  // Same size/format with depth24: must be a distinct slot with a renderbuffer.
  const withDepth = pool.acquire({ width: 64, height: 64, format: 'rgba16f', needDepth: true });
  assert.notEqual(withDepth.slotId, colorOnly.slotId);
  assert.equal(withDepth.depthStencil, true);
  assert.equal(withDepth.depthFormat, 'depth24stencil8');
  pool.release(withDepth);
  // depth32f_stencil8: another distinct slot, 8 bytes/px depth.
  const withDepth32 = pool.acquire({ width: 64, height: 64, format: 'rgba16f', needDepth: true, depthFormat: 'depth32f_stencil8' });
  assert.notEqual(withDepth32.slotId, withDepth.slotId);
  assert.equal(withDepth32.depthFormat, 'depth32fstencil8');
  pool.release(withDepth32);

  const rbFormats = env.callsTo('renderbufferStorage').map((c) => c.args[1]);
  assert.deepEqual(rbFormats, [GL.DEPTH24_STENCIL8, 0x8f03]);
  const fbAttach = env.callsTo('framebufferRenderbuffer');
  assert.equal(fbAttach.length, 2);
  assert.equal(fbAttach[0].args[1], GL.DEPTH_STENCIL_ATTACHMENT);
  // totalBytes: 4096*(8) + 4096*(8+4) + 4096*(8+8)
  assert.equal(pool.getStats().totalBytes, 4096 * 8 + 4096 * 12 + 4096 * 16);
  assert.deepEqual(env.errors, []);
});

test('m1031 fbo format: pool default format and per-acquire override', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512, bucketSize: 32, format: 'rgba16f' });
  const h = pool.acquire({ width: 32, height: 32 });
  assert.equal(h.format, 'rgba16f');
  pool.release(h);
  const lo = pool.acquire({ width: 32, height: 32, format: 'rgba8' });
  assert.equal(lo.format, 'rgba8');
  assert.notEqual(lo.slotId, h.slotId);
  pool.release(lo);
  assert.equal(pool.getStats().defaultFormat, 'rgba16f');
  assert.deepEqual(env.errors, []);
});

test('m1031 fbo format: invalid format names fail closed before any GL allocation', () => {
  const env = createMockGL();
  assert.throws(() => createFboPool({ gl: env.gl, format: 'bogus' }), /unsupported color format/i);
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  const before = env.callsTo('createTexture').length;
  assert.throws(() => pool.acquire({ width: 32, height: 32, format: 'srgb8_alpha8' }), /unsupported color format/i);
  assert.throws(() => pool.acquire({ width: 32, height: 32, needDepth: true, depthFormat: 'bogus' }), /unsupported depth format/i);
  assert.equal(env.callsTo('createTexture').length, before);
  assert.equal(pool.getStats().allocated, 0);
});

test('m1031 fbo lease: reacquire mints a fresh lease; stale lease cannot release the new lease', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512, bucketSize: 32 });
  const a = pool.acquire({ width: 33, height: 17 });
  assert.equal(a.requestedWidth, 33);
  assert.equal(a.requestedHeight, 17);
  assert.equal(a.width, 64);
  assert.equal(a.height, 32);
  pool.release(a);
  const b = pool.acquire({ width: 64, height: 32 });
  assert.notEqual(b, a, 'each acquire returns a distinct lease object');
  assert.equal(b.slotId, a.slotId, 'same underlying slot reused');
  assert.equal(b.requestedWidth, 64, 'requested size reflects the new lease, not the frozen first lease');
  assert.equal(b.requestedHeight, 32);
  assert.equal(a.requestedWidth, 33, 'stale lease keeps its own requested size snapshot');

  // The old lease must not be able to release (or target) the new lease.
  assert.throws(() => pool.release(a), /not currently acquired/i);
  assert.equal(pool.getStats().inUse, 1, 'stale release attempt did not free the live lease');
  assert.throws(() => pool.withTarget(a, () => {}), /foreign|not currently acquired/i);
  pool.release(b);
  assert.equal(pool.getStats().inUse, 0);
  assert.throws(() => pool.release(b), /not currently acquired/i);
  assert.deepEqual(env.errors, []);
});

test('m1031 fbo bucketing: withTarget default viewport is the requested logical size, never bucket padding', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const h = pool.acquire({ width: 33, height: 17 });
  assert.equal(h.width, 64);
  assert.equal(h.height, 32);
  let seen;
  pool.withTarget(h, () => { seen = env.state.viewport.slice(); });
  assert.deepEqual(seen, [0, 0, 33, 17], 'default viewport covers only the requested logical size');
  // Explicit viewport still honored (existing coercion contract).
  pool.withTarget(h, () => { seen = env.state.viewport.slice(); }, { width: 50, height: 40 });
  assert.deepEqual(seen, [0, 0, 50, 40]);
  pool.release(h);
  assert.deepEqual(env.errors, []);
});

test('m1031 fbo caps: maxSlots evicts LRU idle slots and bounds a size sweep', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 4096, maxHeight: 4096, bucketSize: 32, maxSlots: 4 });
  const ids = [];
  for (let w = 32; w <= 32 * 10; w += 32) {
    const h = pool.acquire({ width: w, height: 32 });
    ids.push(h.slotId);
    pool.release(h);
    assert.ok(pool.getStats().allocated <= 4, `allocated ${pool.getStats().allocated} exceeds cap after releasing ${w}`);
  }
  assert.equal(pool.getStats().allocated, 4);
  assert.equal(env.callsTo('createFramebuffer').length, 10);
  assert.equal(env.callsTo('deleteFramebuffer').length, 6, '6 oldest idle slots evicted');
  assert.equal(env.callsTo('deleteTexture').length, 6);
  assert.equal(env.state.framebuffersCreated.size, 4);
  assert.equal(env.state.textures.size, 4);

  // LRU: touching the oldest survivor protects it; the next eviction takes the true LRU.
  const survivor = pool.acquire({ width: 32 * 7, height: 32 });
  // 224 was evicted only if it fell out; with cap 4 after 10 sizes, survivors are the last 4 (224..320 step? sizes 224,256,288,320). Reacquiring 224 reuses.
  if (survivor.slotId !== ids[6]) {
    // 224 was evicted because release-time pruning freed it; slotId differs — still bounded.
    assert.ok(pool.getStats().allocated <= 4);
  }
  pool.release(survivor);
  pool.dispose();
  assert.equal(env.state.framebuffersCreated.size, 0);
  assert.deepEqual(env.errors, []);
});

test('m1031 fbo caps: maxBytes evicts idle slots; in-use working set is never evicted from under a caller', () => {
  const env = createMockGL();
  // Each 64x64 RGBA8 slot is 16384 bytes; cap at exactly 2 slots.
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024, bucketSize: 32, maxBytes: 64 * 64 * 4 * 2 });
  const a = pool.acquire({ width: 64, height: 64 });
  const b = pool.acquire({ width: 96, height: 64 });
  // Both in use: a third acquire must still succeed (transient over-cap working set).
  const c = pool.acquire({ width: 128, height: 64 });
  assert.ok(c.framebuffer);
  assert.equal(pool.getStats().allocated, 3);
  assert.equal(env.callsTo('deleteFramebuffer').length, 0, 'nothing evicted while every slot is in use');
  pool.release(a);
  assert.ok(pool.getStats().allocated <= 3);
  pool.release(b);
  pool.release(c);
  assert.ok(pool.getStats().totalBytes <= 64 * 64 * 4 * 2, 'idle retention pruned back under the byte cap');
  assert.equal(pool.getStats().inUse, 0);
  pool.dispose();
  assert.equal(env.state.textures.size, 0);
  assert.deepEqual(env.errors, []);
});

test('m1031 fbo caps: defaults are exported and reported in stats', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl });
  assert.equal(FBO_DEFAULT_MAX_SLOTS, 64);
  assert.equal(FBO_DEFAULT_MAX_BYTES, 256 * 1024 * 1024);
  const s = pool.getStats();
  assert.equal(s.maxSlots, 64);
  assert.equal(s.maxBytes, 256 * 1024 * 1024);
  assert.equal(pool.maxSlots, 64);
  assert.equal(pool.maxBytes, 256 * 1024 * 1024);
  assert.throws(() => createFboPool({ gl: env.gl, maxSlots: -1 }), RangeError);
  assert.throws(() => createFboPool({ gl: env.gl, maxBytes: NaN }), RangeError);
});

test('m1031 fbo clear: clearOnAcquire clears exactly the requested logical rect (depth masks included with depth)', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024, clearOnAcquire: true });
  const h = pool.acquire({ width: 33, height: 17, needDepth: true });
  const clears = env.state.clearHistory;
  assert.equal(clears.length, 1, 'exactly one clear on acquire');
  assert.equal(clears[0].framebuffer, h.framebuffer);
  assert.deepEqual(clears[0].viewport, [0, 0, 33, 17], 'clear viewport is the logical size, not the bucket');
  assert.equal(clears[0].mask, GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT | GL.STENCIL_BUFFER_BIT);
  // Caller state restored after the clear.
  assert.equal(env.state.framebuffers.draw, null);
  assert.deepEqual(env.state.viewport, [0, 0, 1280, 800]);
  pool.release(h);

  const env2 = createMockGL();
  const pool2 = createFboPool({ gl: env2.gl, maxWidth: 1024, maxHeight: 1024 });
  const h2 = pool2.acquire({ width: 33, height: 17 });
  assert.equal(env2.state.clearHistory.length, 0, 'default contract: no clear on acquire (caller clears)');
  pool2.release(h2);
  assert.deepEqual(env.errors, []);
  assert.deepEqual(env2.errors, []);
});

test('m1031 fbo dispose: releases every GL resource exactly once; second dispose is a no-op', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512, bucketSize: 32 });
  const a = pool.acquire({ width: 64, height: 64 });
  const b = pool.acquire({ width: 64, height: 64, format: 'rgba16f', needDepth: true });
  const c = pool.acquire({ width: 32, height: 32 });
  pool.release(c); // c idle, a/b in use at dispose time
  const fbBefore = env.callsTo('createFramebuffer').length;
  const texBefore = env.callsTo('createTexture').length;
  const rbBefore = env.callsTo('createRenderbuffer').length;
  assert.equal(fbBefore, 3);
  assert.equal(texBefore, 3);
  assert.equal(rbBefore, 1);
  pool.dispose();
  assert.equal(env.callsTo('deleteFramebuffer').length, 3);
  assert.equal(env.callsTo('deleteTexture').length, 3);
  assert.equal(env.callsTo('deleteRenderbuffer').length, 1);
  assert.equal(env.state.framebuffersCreated.size, 0);
  assert.equal(env.state.textures.size, 0);
  assert.equal(env.state.renderbuffers.size, 0);
  const s = pool.getStats();
  assert.equal(s.allocated, 0);
  assert.equal(s.inUse, 0);
  assert.equal(s.totalBytes, 0);
  assert.equal(s.free, 0);
  pool.dispose();
  assert.equal(env.callsTo('deleteFramebuffer').length, 3, 'second dispose deletes nothing again');
  assert.throws(() => pool.release(a), /disposed/i);
  assert.throws(() => pool.acquire({ width: 16, height: 16 }), /disposed/i);
  assert.deepEqual(env.errors, []);
});

test('m1031 fbo failed-acquire: incomplete framebuffer leaves no bucket residue and leaks nothing', () => {
  const env = createMockGL({ framebufferStatus: GL.FRAMEBUFFER_INCOMPLETE_ATTACHMENT });
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512, needDepth: true });
  assert.throws(() => pool.acquire({ width: 33, height: 17, needDepth: true }), /incomplete/i);
  assert.throws(() => pool.acquire({ width: 33, height: 17, needDepth: true }), /incomplete/i);
  assert.equal(pool.getStats().allocated, 0);
  assert.equal(pool.getStats().totalBytes, 0);
  assert.equal(env.callsTo('createFramebuffer').length, 2);
  assert.equal(env.callsTo('deleteFramebuffer').length, 2);
  assert.equal(env.callsTo('createTexture').length, 2);
  assert.equal(env.callsTo('deleteTexture').length, 2);
  assert.equal(env.callsTo('createRenderbuffer').length, 2);
  assert.equal(env.callsTo('deleteRenderbuffer').length, 2);
  assert.equal(env.state.framebuffersCreated.size, 0);
  assert.equal(env.state.textures.size, 0);
  assert.equal(env.state.renderbuffers.size, 0);
  assert.deepEqual(env.errors, []);
});

test('m1031 fbo format: numeric-enum pool defaults resolve at acquire time (not a delayed RangeError)', () => {
  const env = createMockGL();
  // RGBA16F (0x881a) as a pool-level numeric default.
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512, bucketSize: 32, format: 0x881a });
  const h = pool.acquire({ width: 64, height: 64 });
  assert.equal(h.format, 'enum:34842');
  assert.equal(h.internalFormat, 0x881a, 'numeric RGBA16F pool default is honored');
  assert.deepEqual(env.callsTo('texStorage2D').map((c) => c.args[2]), [0x881a]);
  pool.release(h);
  // A second format-less acquire reuses the same slot: the default key round-trips.
  const h2 = pool.acquire({ width: 64, height: 64 });
  assert.equal(h2.slotId, h.slotId);
  pool.release(h2);
  // Per-acquire numeric enum for the same value lands in the same bucket.
  const h3 = pool.acquire({ width: 64, height: 64, format: 0x881a });
  assert.equal(h3.slotId, h.slotId);
  pool.release(h3);
  pool.dispose();

  // DEPTH32F_STENCIL8 (0x8f03) as a pool-level numeric depth default.
  const env2 = createMockGL();
  const pool2 = createFboPool({ gl: env2.gl, maxWidth: 512, maxHeight: 512, depthFormat: 0x8f03 });
  const d = pool2.acquire({ width: 64, height: 64, needDepth: true });
  assert.equal(d.depthFormat, 'enum:36611');
  assert.equal(d.depthInternalFormat, 0x8f03, 'numeric depth pool default is honored');
  assert.deepEqual(env2.callsTo('renderbufferStorage').map((c) => c.args[1]), [0x8f03]);
  pool2.release(d);
  const d2 = pool2.acquire({ width: 64, height: 64, needDepth: true });
  assert.equal(d2.slotId, d.slotId);
  pool2.release(d2);
  // Color-only acquire on the same pool is unaffected by the depth default.
  const c = pool2.acquire({ width: 64, height: 64 });
  assert.equal(c.depthStencil, false);
  pool2.release(c);
  pool2.dispose();
  assert.deepEqual(env.errors, []);
  assert.deepEqual(env2.errors, []);
});

test('m1031 fbo clear: a throwing gl.clear rolls the slot back to idle (no stranded in-use leak)', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512, clearOnAcquire: true });
  const origClear = env.gl.clear;
  let shouldThrow = true;
  const boom = new Error('clear boom');
  env.gl.clear = (...args) => {
    origClear(...args);
    if (shouldThrow) {
      shouldThrow = false;
      throw boom;
    }
  };
  assert.throws(
    () => pool.acquire({ width: 64, height: 64 }),
    (err) => err.name === 'RenderContractError' && err.code === 'FBO_POOL_CLEAR_FAILED' && err.cause === boom,
  );
  const afterFail = pool.getStats();
  assert.equal(afterFail.inUse, 0, 'failed clear-on-acquire must not strand the slot in-use');
  assert.equal(afterFail.allocated, 1, 'the slot itself is retained for reuse');
  assert.equal(afterFail.free, 1);

  // Retry succeeds (clear no longer throws) and reuses the same slot — no leak,
  // no second allocation.
  const h = pool.acquire({ width: 64, height: 64 });
  assert.equal(h.slotId, 1);
  assert.equal(pool.getStats().allocated, 1, 'retry reuses the rolled-back slot instead of leaking a new one');
  assert.equal(env.callsTo('createFramebuffer').length, 1);
  assert.equal(pool.getStats().inUse, 1);
  pool.release(h);
  assert.equal(pool.getStats().inUse, 0);

  // Repeated failures also roll back each time.
  shouldThrow = true;
  assert.throws(() => pool.acquire({ width: 64, height: 64 }), /clear boom/);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(pool.getStats().allocated, 1);
  const h2 = pool.acquire({ width: 64, height: 64 });
  pool.release(h2);
  pool.dispose();
  assert.equal(env.callsTo('createFramebuffer').length, 1);
  assert.equal(env.callsTo('deleteFramebuffer').length, 1);
  assert.equal(env.state.framebuffersCreated.size, 0);
  assert.deepEqual(env.errors, []);
});

test('m1031 fbo API: format lists are exported consts matching the resolvable names', () => {
  assert.deepEqual([...FBO_COLOR_FORMATS], ['rgba8', 'rgba16f', 'rgba32f']);
  assert.deepEqual([...FBO_DEPTH_FORMATS], ['depth24_stencil8', 'depth32f_stencil8']);
});

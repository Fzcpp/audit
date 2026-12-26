import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, srcModuleUrl } from './helpers.mjs';

const { createFboPool, FBO_COLOR_BYTES_PER_PIXEL, FBO_DEPTH_STENCIL_BYTES_PER_PIXEL } = await import(
  srcModuleUrl('fbo-pool.mjs')
);
const makePool = createFboPool;

test('fbo-pool: acquire allocates RGBA8 texStorage2D texture attached via framebufferTexture2D', () => {
  const env = createMockGL();
  const pool = makePool({ gl: env.gl, maxWidth: 512, maxHeight: 512, bucketSize: 1 });
  const h = pool.acquire({ width: 64, height: 48 });
  assert.ok(h.framebuffer);
  assert.ok(h.texture);
  assert.equal(h.width, 64);
  assert.equal(h.height, 48);
  assert.equal(typeof h.slotId, 'number');

  const storage = env.callsTo('texStorage2D');
  assert.equal(storage.length, 1);
  assert.deepEqual(storage[0].args.slice(1), [1, GL.RGBA8, 64, 48]);
  const attach = env.callsTo('framebufferTexture2D');
  assert.equal(attach.length, 1);
  assert.equal(attach[0].args[0], GL.DRAW_FRAMEBUFFER);
  assert.equal(attach[0].args[1], GL.COLOR_ATTACHMENT0);
  assert.equal(attach[0].args[2], GL.TEXTURE_2D);
  assert.equal(attach[0].args[3], h.texture);
  assert.equal(env.callsTo('checkFramebufferStatus').length, 1);
  assert.deepEqual(env.errors, []);
  pool.release(h);
});

test('fbo-pool: default 32px bucket rounds sizes up and reuses free slots by slotId', () => {
  const env = createMockGL();
  const pool = makePool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024 });
  const a = pool.acquire({ width: 33, height: 17 });
  assert.equal(a.width, 64);
  assert.equal(a.height, 32);
  const b = pool.acquire({ width: 40, height: 30 });
  assert.equal(b.width, 64);
  assert.equal(b.height, 32);
  assert.notEqual(a.slotId, b.slotId, 'simultaneously in-use slots must not alias');

  let stats = pool.getStats();
  assert.equal(stats.allocated, 2);
  assert.equal(stats.inUse, 2);
  assert.equal(stats.allocationCount, 2);
  assert.equal(stats.reuseCount, 0);

  pool.release(a);
  pool.release(b);
  stats = pool.getStats();
  assert.equal(stats.inUse, 0);
  assert.equal(stats.allocated, 2, 'released slots stay cached for reuse');

  const c = pool.acquire({ width: 35, height: 18 });
  assert.equal(c.slotId, a.slotId);
  assert.equal(env.callsTo('texStorage2D').length, 2, 'no new texture storage allocated on cache hit');
  stats = pool.getStats();
  assert.equal(stats.reuseCount, 1);
  assert.equal(stats.allocationCount, 2);
  pool.release(c);
  assert.deepEqual(env.errors, []);
});

test('fbo-pool: needDepth separates buckets and attaches DEPTH24_STENCIL8 renderbuffer', () => {
  const env = createMockGL();
  const pool = makePool({ gl: env.gl, maxWidth: 512, maxHeight: 512, bucketSize: 16 });
  const colorOnly = pool.acquire({ width: 30, height: 30, needDepth: false });
  pool.release(colorOnly);
  const withDepth = pool.acquire({ width: 30, height: 30, needDepth: true });
  assert.notEqual(withDepth.slotId, colorOnly.slotId);
  assert.equal(env.callsTo('renderbufferStorage').length, 1);
  const rs = env.callsTo('renderbufferStorage')[0].args;
  assert.equal(rs[0], GL.RENDERBUFFER);
  assert.equal(rs[1], GL.DEPTH24_STENCIL8);
  assert.deepEqual(rs.slice(2), [32, 32]);
  assert.equal(pool.getStats().totalBytes, 32 * 32 * 8 + colorOnly.width * colorOnly.height * 4);
  pool.release(withDepth);

  pool.acquire({ width: 30, height: 30, needDepth: true });
  assert.equal(pool.getStats().allocated, 2);
  assert.equal(pool.getStats().totalBytes, 32 * 32 * 4 + 32 * 32 * 8);
  assert.deepEqual(env.errors, []);
});

test('fbo-pool: totalBytes accounts RGBA8 (+ depth/stencil) and byte constants are 4 bytes/px', () => {
  assert.equal(FBO_COLOR_BYTES_PER_PIXEL, 4);
  assert.equal(FBO_DEPTH_STENCIL_BYTES_PER_PIXEL, 4);
  const env = createMockGL();
  const pool = makePool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024, bucketSize: 1 });
  const a = pool.acquire({ width: 100, height: 50 });
  const b = pool.acquire({ width: 20, height: 20, needDepth: true });
  assert.equal(pool.getStats().totalBytes, 100 * 50 * 4 + 20 * 20 * 8);
  pool.release(a);
  pool.release(b);
  assert.equal(pool.getStats().totalBytes, 100 * 50 * 4 + 20 * 20 * 8, 'cached free slots still occupy bytes');
});

test('fbo-pool: release rejects foreign, non-object and double releases without corrupting inUse', () => {
  const env = createMockGL();
  const pool = makePool({ gl: env.gl, maxWidth: 512, maxHeight: 512 });
  const h = pool.acquire({ width: 64, height: 64 });
  assert.throws(() => pool.release(null), /handle/i);
  assert.throws(() => pool.release({ slotId: h.slotId }), /foreign|unknown/i);
  pool.release(h);
  assert.equal(pool.getStats().inUse, 0);
  assert.throws(() => pool.release(h), /not currently acquired/i);
  assert.equal(pool.getStats().inUse, 0);
});

test('fbo-pool: withTarget binds DRAW framebuffer & viewport and restores separate READ/DRAW bindings even on throw', () => {
  const env = createMockGL();
  const sentinelDraw = env.createFramebuffer();
  const sentinelRead = env.createFramebuffer();
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, sentinelDraw);
  env.gl.bindFramebuffer(env.gl.READ_FRAMEBUFFER, sentinelRead);
  env.gl.viewport(3, 4, 500, 600);
  env.clearCalls();

  const pool = makePool({ gl: env.gl, maxWidth: 512, maxHeight: 512, bucketSize: 1 });
  const h = pool.acquire({ width: 120, height: 80 });
  const beforeViewport = env.state.viewport.slice();

  const ret = pool.withTarget(h, (handle) => {
    assert.equal(handle, h);
    assert.equal(env.state.framebuffers.draw, h.framebuffer);
    assert.equal(env.state.framebuffers.read, sentinelRead, 'withTarget must not clobber READ_FRAMEBUFFER');
    assert.deepEqual(env.state.viewport, [0, 0, 120, 80]);
    return 42;
  });
  assert.equal(ret, 42);
  assert.equal(env.state.framebuffers.draw, sentinelDraw);
  assert.equal(env.state.framebuffers.read, sentinelRead);
  assert.deepEqual(env.state.viewport, beforeViewport);

  assert.throws(() => pool.withTarget(h, () => { throw new Error('boom'); }), /boom/);
  assert.equal(env.state.framebuffers.draw, sentinelDraw);
  assert.equal(env.state.framebuffers.read, sentinelRead);
  assert.deepEqual(env.state.viewport, beforeViewport);

  pool.withTarget(h, () => {
    assert.deepEqual(env.state.viewport, [10, 20, 50, 40]);
  }, { x: 10, y: 20, width: 50, height: 40 });
  assert.deepEqual(env.state.viewport, beforeViewport);
  assert.deepEqual(env.errors, []);
  pool.release(h);
});

test('fbo-pool: acquire restores caller RENDERBUFFER binding and separate READ/DRAW framebuffer bindings', () => {
  const env = createMockGL();
  const callerDraw = env.createFramebuffer();
  const callerRead = env.createFramebuffer();
  const callerRb = env.gl.createRenderbuffer();
  const callerTex = env.createTexture();
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, callerDraw);
  env.gl.bindFramebuffer(env.gl.READ_FRAMEBUFFER, callerRead);
  env.gl.bindRenderbuffer(env.gl.RENDERBUFFER, callerRb);
  env.gl.activeTexture(env.gl.TEXTURE5);
  env.gl.bindTexture(env.gl.TEXTURE_2D, callerTex);

  const pool = makePool({ gl: env.gl, maxWidth: 512, maxHeight: 512, bucketSize: 16 });
  const h = pool.acquire({ width: 40, height: 40, needDepth: true });
  assert.equal(env.state.renderbuffer, callerRb, 'caller RENDERBUFFER_BINDING restored after needDepth acquire');
  assert.equal(env.state.framebuffers.draw, callerDraw, 'caller DRAW_FRAMEBUFFER binding restored');
  assert.equal(env.state.framebuffers.read, callerRead, 'caller READ_FRAMEBUFFER binding preserved');
  assert.equal(env.gl.getParameter(env.gl.ACTIVE_TEXTURE), env.gl.TEXTURE5);
  assert.equal(env.gl.getParameter(env.gl.TEXTURE_BINDING_2D), callerTex);
  assert.deepEqual(env.errors, []);
  pool.release(h);
});

test('fbo-pool: failed acquire (incomplete framebuffer) restores renderbuffer, textures and both framebuffer bindings', () => {
  const env = createMockGL({ framebufferStatus: GL.FRAMEBUFFER_INCOMPLETE_ATTACHMENT });
  const callerDraw = env.createFramebuffer();
  const callerRead = env.createFramebuffer();
  const callerRb = env.gl.createRenderbuffer();
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, callerDraw);
  env.gl.bindFramebuffer(env.gl.READ_FRAMEBUFFER, callerRead);
  env.gl.bindRenderbuffer(env.gl.RENDERBUFFER, callerRb);
  const pool = makePool({ gl: env.gl, maxWidth: 256, maxHeight: 256 });
  assert.throws(() => pool.acquire({ width: 32, height: 32, needDepth: true }), /incomplete/i);
  assert.equal(pool.getStats().allocated, 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(env.callsTo('deleteFramebuffer').length, 1);
  assert.equal(env.callsTo('deleteTexture').length, 1);
  assert.equal(env.callsTo('deleteRenderbuffer').length, 1);
  assert.equal(env.state.renderbuffer, callerRb, 'renderbuffer binding restored in catch path');
  assert.equal(env.state.framebuffers.draw, callerDraw);
  assert.equal(env.state.framebuffers.read, callerRead);
  assert.deepEqual(env.errors, []);
});

test('fbo-pool: resize destroys idle oversized targets immediately and retires in-use oversized on release', () => {
  const env = createMockGL();
  const pool = makePool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024, bucketSize: 1 });
  const bigIdle = pool.acquire({ width: 500, height: 400 });
  const smallIdle = pool.acquire({ width: 100, height: 100 });
  const bigInUse = pool.acquire({ width: 600, height: 300 });
  pool.release(bigIdle);
  pool.release(smallIdle);
  assert.equal(pool.getStats().allocated, 3);

  pool.resize(256, 256);
  let s = pool.getStats();
  assert.equal(s.maxWidth, 256);
  assert.equal(s.maxHeight, 256);
  assert.equal(s.allocated, 2, 'bigIdle destroyed, smallIdle kept, bigInUse retired but alive');
  assert.equal(s.inUse, 1);
  assert.ok(env.callsTo('deleteFramebuffer').length >= 1);
  assert.ok(env.callsTo('deleteTexture').length >= 1);

  pool.release(bigInUse);
  s = pool.getStats();
  assert.equal(s.allocated, 1, 'retired in-use slot destroyed on release');
  assert.equal(s.inUse, 0);
  assert.equal(s.totalBytes, 100 * 100 * 4);
  assert.throws(() => pool.acquire({ width: 300, height: 100 }), /exceeds pool max/i);
  pool.resize(1024, 1024);
  const h = pool.acquire({ width: 300, height: 100 });
  pool.release(h);
});

test('fbo-pool: deleteFramebuffer/deleteTexture clear destroyed bindings in the strict mock', () => {
  const env = createMockGL();
  const pool = makePool({ gl: env.gl, maxWidth: 512, maxHeight: 512, bucketSize: 1 });
  const a = pool.acquire({ width: 32, height: 32 });
  pool.release(a);
  pool.dispose();
  assert.equal(env.state.textures.size, 0);
  assert.equal(env.state.framebuffersCreated.size, 0);
  assert.deepEqual(env.errors, []);
});

test('fbo-pool: acquire validates positive dimensions and pool max bounds', () => {
  const env = createMockGL();
  const pool = makePool({ gl: env.gl, maxWidth: 256, maxHeight: 256 });
  assert.throws(() => pool.acquire({ width: 0, height: 10 }), RangeError);
  assert.throws(() => pool.acquire({ width: 10, height: -1 }), RangeError);
  assert.throws(() => pool.acquire({ width: NaN, height: 10 }), RangeError);
  assert.throws(() => pool.acquire({ width: 257, height: 10 }), RangeError);
  assert.throws(() => createFboPool({ gl: env.gl, maxWidth: 0, maxHeight: 256 }), RangeError);
  assert.throws(() => createFboPool({}), TypeError);
});

test('fbo-pool: framebuffer incompleteness throws and deletes partial GL resources', () => {
  const env = createMockGL({ framebufferStatus: GL.FRAMEBUFFER_INCOMPLETE_ATTACHMENT });
  const pool = makePool({ gl: env.gl, maxWidth: 256, maxHeight: 256 });
  assert.throws(() => pool.acquire({ width: 32, height: 32 }), /incomplete/i);
  assert.equal(pool.getStats().allocated, 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(env.callsTo('deleteFramebuffer').length, 1);
  assert.equal(env.callsTo('deleteTexture').length, 1);
  assert.equal(env.state.framebuffers.draw, null);
  assert.equal(env.state.framebuffers.read, null);
});

test('fbo-pool: clearIdle and dispose free cached slots and dispose refuses later acquire/resize', () => {
  const env = createMockGL();
  const pool = makePool({ gl: env.gl, maxWidth: 512, maxHeight: 512, bucketSize: 1 });
  const a = pool.acquire({ width: 32, height: 32 });
  const b = pool.acquire({ width: 64, height: 64 });
  pool.release(a);
  pool.clearIdle();
  assert.equal(pool.getStats().allocated, 1);
  assert.equal(pool.getStats().inUse, 1);
  pool.dispose();
  const s = pool.getStats();
  assert.equal(s.allocated, 0);
  assert.equal(s.inUse, 0);
  assert.equal(s.totalBytes, 0);
  assert.equal(s.disposed, true);
  assert.equal(pool.disposed, true);
  assert.throws(() => pool.acquire({ width: 16, height: 16 }), /disposed/i);
  assert.throws(() => pool.resize(256, 256), /disposed/i);
  void b;
});

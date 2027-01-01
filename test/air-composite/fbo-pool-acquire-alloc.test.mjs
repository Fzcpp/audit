import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, srcModuleUrl } from './helpers.mjs';

const { createFboPool } = await import(srcModuleUrl('fbo-pool.mjs'));

// M789 regression: the hot-path fast paths (memoized bucket keys, fixed-arity
// call dispatch, numeric/standard format short-circuits and 4-component viewport
// tracking) must be behaviorally identical to the reference semantics.

function referenceBucketPool(options) {
  const {
    maxWidth = 4096,
    maxHeight = 4096,
    bucketSize = 32,
    maxSlots = 64,
    maxBytes = 256 * 1024 * 1024,
  } = options;
  return {
    maxWidth,
    maxHeight,
    bucketSize,
    maxSlots,
    maxBytes,
    bucket(width, height) {
      const bw = Math.max(1, Math.min(maxWidth, Math.ceil(Math.ceil(width) / bucketSize) * bucketSize));
      const bh = Math.max(1, Math.min(maxHeight, Math.ceil(Math.ceil(height) / bucketSize) * bucketSize));
      return { width: bw, height: bh };
    },
  };
}

test('m789: bucket memo key cache preserves exact bucket identity across interleaved sizes/formats', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 1024, maxHeight: 1024, bucketSize: 32, maxSlots: 0 });
  const ref = referenceBucketPool({ maxWidth: 1024, maxHeight: 1024, bucketSize: 32, maxSlots: 0 });
  const sizes = [[1, 1], [31, 1], [32, 32], [33, 17], [64, 64], [100, 30], [30, 100], [127, 255], [256, 256], [300, 64], [64, 300], [512, 1], [1, 512]];
  const variants = [
    { needDepth: false },
    { needDepth: true },
    { needDepth: false, format: 'rgba16f' },
    { needDepth: true, format: 'rgba32f', depthFormat: 'depth32f_stencil8' },
  ];
  // Interleave so direct-mapped slots collide repeatedly (>16 distinct keys).
  for (let round = 0; round < 3; round += 1) {
    for (const [w, h] of sizes) {
      for (const v of variants) {
        const hnd = pool.acquire({ width: w, height: h, ...v });
        const expected = ref.bucket(w, h);
        assert.equal(hnd.width, expected.width, `bucket width ${w}x${h}`);
        assert.equal(hnd.height, expected.height, `bucket height ${w}x${h}`);
        assert.equal(hnd.requestedWidth, Math.ceil(w));
        assert.equal(hnd.requestedHeight, Math.ceil(h));
        assert.equal(hnd.depthStencil, Boolean(v.needDepth));
        assert.equal(hnd.format, v.format || 'rgba8');
        assert.equal(hnd.depthFormat, v.needDepth ? (v.depthFormat ? v.depthFormat.replace(/[_-]/g, '') : 'depth24stencil8') : null);
        pool.release(hnd);
      }
    }
  }
  assert.deepEqual(env.errors, []);
  assert.equal(pool.computeBucket(33, 17).width, 64);
  assert.equal(pool.computeBucket(33, 17).height, 32);
  pool.dispose();
});

test('m789: bucket cache keeps format-key separation (rgba8/rgba16f/rgba32f, depth vs none) with no aliasing', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512, bucketSize: 16 });
  const a = pool.acquire({ width: 32, height: 32, format: 'rgba8' });
  const b = pool.acquire({ width: 32, height: 32, format: 'rgba16f' });
  const c = pool.acquire({ width: 32, height: 32, format: 'rgba32f' });
  const d = pool.acquire({ width: 32, height: 32, format: 'rgba8', needDepth: true });
  const ids = new Set([a.slotId, b.slotId, c.slotId, d.slotId]);
  assert.equal(ids.size, 4, 'distinct formats must never alias a slot');
  assert.equal(a.format, 'rgba8');
  assert.equal(b.format, 'rgba16f');
  assert.equal(c.format, 'rgba32f');
  assert.equal(d.depthFormat, 'depth24stencil8');
  assert.equal(d.depthInternalFormat, GL.DEPTH24_STENCIL8);
  pool.release(a); pool.release(b); pool.release(c); pool.release(d);

  // Interleaved reacquire must hit the same slot per bucket and never reuse cross-format.
  const a2 = pool.acquire({ width: 32, height: 32, format: 'rgba8' });
  assert.equal(a2.slotId, a.slotId);
  assert.equal(a2.format, 'rgba8');
  const d2 = pool.acquire({ width: 32, height: 32, format: 'rgba8', needDepth: true });
  assert.equal(d2.slotId, d.slotId);
  assert.equal(pool.getStats().reuseCount, 2);
  assert.equal(pool.getStats().allocationCount, 4);
  pool.release(a2); pool.release(d2);
  assert.deepEqual(env.errors, []);
});

test('m789: callIf fast paths preserve exact GL call sequences/args for viewport, bindFramebuffer, clear, drawBuffers', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 256, maxHeight: 256, bucketSize: 1, clearOnAcquire: true });
  const sentinelDraw = env.createFramebuffer();
  const sentinelRead = env.createFramebuffer();
  env.gl.bindFramebuffer(env.gl.DRAW_FRAMEBUFFER, sentinelDraw);
  env.gl.bindFramebuffer(env.gl.READ_FRAMEBUFFER, sentinelRead);
  env.gl.viewport(7, 8, 90, 100);
  env.clearCalls();

  const h = pool.acquire({ width: 20, height: 10 });
  const drawCalls = env.callsTo('bindFramebuffer').map((c) => c.args);
  assert.ok(drawCalls.some((a) => a[0] === GL.DRAW_FRAMEBUFFER && a[1] === h.framebuffer));
  assert.ok(drawCalls.some((a) => a[0] === GL.READ_FRAMEBUFFER && a[1] === sentinelRead), 'READ binding restored');
  const vp = env.callsTo('viewport').map((c) => c.args);
  assert.ok(vp.some((a) => a[0] === 0 && a[1] === 0 && a[2] === 20 && a[3] === 10), 'clear uses requested slot viewport');
  assert.deepEqual(vp[vp.length - 1], [7, 8, 90, 100], 'caller viewport restored untouched');
  assert.deepEqual(env.callsTo('clear').map((c) => c.args), [[GL.COLOR_BUFFER_BIT]], 'color-only clear mask when slot has no depth');
  assert.deepEqual(env.callsTo('drawBuffers').map((c) => c.args), [[[GL.COLOR_ATTACHMENT0]]]);

  env.clearCalls();
  let seenHandle = null;
  const ret = pool.withTarget(h, (lease) => { seenHandle = lease; return 42; }, [1, 2, 20, 10]);
  assert.equal(ret, 42);
  assert.equal(seenHandle, h);
  const vp2 = env.callsTo('viewport').map((c) => c.args);
  assert.deepEqual(vp2[0], [1, 2, 20, 10]);
  assert.deepEqual(vp2[1], [7, 8, 90, 100]);
  const binds = env.callsTo('bindFramebuffer').map((c) => c.args);
  assert.deepEqual(binds[binds.length - 1], [GL.READ_FRAMEBUFFER, sentinelRead], 'READ binding restored last');
  assert.ok(binds.some((a) => a[0] === GL.DRAW_FRAMEBUFFER && a[1] === sentinelDraw), 'DRAW binding restored');
  pool.release(h);
  assert.deepEqual(env.errors, []);
});

test('m789: viewport object/array/typed-array forms share identity semantics and reject invalid values', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 256, maxHeight: 256, bucketSize: 32 });
  const h = pool.acquire({ width: 40, height: 40, needDepth: true });
  env.clearCalls();
  const typed = new Float32Array([2, 3, 12, 14]);
  assert.equal(pool.withTarget(h, () => 'ok', typed), 'ok');
  assert.deepEqual(env.callsTo('viewport')[0].args, [2, 3, 12, 14]);
  assert.deepEqual(env.callsTo('viewport')[1].args, [0, 0, 1280, 800], 'tracker viewport restored to pre-acquire caller viewport');
  env.clearCalls();
  env.gl.viewport(0, 0, 33, 44);
  env.clearCalls();
  const obj = pool.withTarget(h, () => 1, { x: 5, y: 6, width: 7, height: 8 });
  assert.equal(obj, 1);
  assert.deepEqual(env.callsTo('viewport')[0].args, [5, 6, 7, 8]);
  assert.deepEqual(env.callsTo('viewport')[1].args, [0, 0, 33, 44], 'tracker viewport restored exactly');
  assert.throws(() => pool.withTarget(h, () => 1, [1, 2, 3]), /viewport/i);
  assert.throws(() => pool.withTarget(h, () => 1, [0, 0, NaN, 4]), /finite|viewport/i);
  assert.throws(() => pool.withTarget(h, () => 1, [0, 0, -1, 4]), /finite|viewport/i);
  assert.throws(() => pool.withTarget(h, () => 1, 'bad'), /viewport/i);
  pool.release(h);
  assert.deepEqual(env.errors, []);
});

test('m789: numeric RGBA8/DEPTH24_STENCIL8 enum formats and standard names resolve identically', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 256, maxHeight: 256, bucketSize: 32 });
  const byNum = pool.acquire({ width: 16, height: 16, format: GL.RGBA8 });
  assert.equal(byNum.format, 'rgba8');
  assert.equal(byNum.internalFormat, GL.RGBA8);
  const byName = pool.acquire({ width: 16, height: 16, format: 'RGBA_8 ' });
  assert.equal(byName.format, 'rgba8');
  const byDepthNum = pool.acquire({ width: 16, height: 16, needDepth: true, depthFormat: GL.DEPTH24_STENCIL8 });
  assert.equal(byDepthNum.depthFormat, 'depth24stencil8');
  const byDepthName = pool.acquire({ width: 16, height: 16, needDepth: true, depthFormat: 'depth32f-stencil8' });
  assert.equal(byDepthName.depthFormat, 'depth32fstencil8');
  assert.throws(() => pool.acquire({ width: 16, height: 16, format: 'bogus' }), /unsupported color format/i);
  assert.throws(() => pool.acquire({ width: 16, height: 16, needDepth: true, depthFormat: 'bogus' }), /unsupported depth format/i);
  pool.release(byNum); pool.release(byName); pool.release(byDepthNum); pool.release(byDepthName);

  // Numeric RGBA8 and named rgba8 share a bucket and reuse the identical slot.
  const a = pool.acquire({ width: 16, height: 16, format: GL.RGBA8 });
  pool.release(a);
  const b = pool.acquire({ width: 16, height: 16, format: 'rgba8' });
  assert.equal(b.slotId, a.slotId);
  assert.equal(pool.getStats().reuseCount, 2, 'both rgba8 acquire paths reuse the same cached slot');
  assert.equal(pool.getStats().allocationCount, 4);
  pool.release(b);
  assert.deepEqual(env.errors, []);
});

test('m789: per-frame group acquire/release keeps exact FBO identity reuse, resize retire and free semantics', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512, bucketSize: 64, maxSlots: 8 });
  const groups = [
    { width: 100, height: 100 },
    { width: 70, height: 50, needDepth: true },
    { width: 200, height: 120, format: 'rgba16f' },
  ];
  const firstFloor = [];
  for (let frame = 0; frame < 5; frame += 1) {
    const frameHandles = [];
    for (let g = 0; g < groups.length; g += 1) {
      const hnd = pool.acquire(groups[g]);
      if (frame === 0) firstFloor.push({ fb: hnd.framebuffer, tex: hnd.texture, slotId: hnd.slotId });
      else {
        assert.equal(hnd.slotId, firstFloor[g].slotId, `frame ${frame} group ${g} same slot`);
        assert.equal(hnd.framebuffer, firstFloor[g].fb, `frame ${frame} group ${g} exact FBO identity`);
        assert.equal(hnd.texture, firstFloor[g].tex);
      }
      frameHandles.push(hnd);
    }
    for (const hnd of frameHandles.reverse()) pool.release(hnd);
  }
  const stats = pool.getStats();
  assert.equal(stats.allocationCount, 3, 'no reallocation across frames');
  assert.equal(stats.reuseCount, 12);
  assert.equal(stats.allocated, 3);
  assert.equal(stats.inUse, 0);

  // Resize shrinking below idle buckets frees them; shrinking below an in-use slot retires it on release.
  const inUse = pool.acquire({ width: 200, height: 120, format: 'rgba16f' });
  assert.equal(inUse.slotId, firstFloor[2].slotId, 'rgba16f bucket still reused after frames');
  assert.equal(pool.getStats().allocated, 3);
  pool.resize(64, 64);
  const afterResize = pool.getStats();
  assert.equal(afterResize.allocated, 1, 'in-use oversized slot stays allocated until released');
  assert.equal(afterResize.inUse, 1, 'in-use slot remains valid until released');
  assert.equal(env.callsTo('deleteFramebuffer').length, 2, 'two oversized idle slots freed immediately');
  pool.release(inUse);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(pool.getStats().allocated, 0, 'retired in-use slot freed on release');
  assert.equal(pool.getStats().totalBytes, 0);

  // Free semantics: clearIdle empties cached slots; out-of-range/zero and disposed acquires throw.
  const h = pool.acquire({ width: 40, height: 40 });
  assert.equal(h.width, 64, 'post-resize buckets clamp to new max');
  pool.release(h);
  assert.equal(pool.getStats().allocated, 1);
  pool.clearIdle();
  assert.equal(pool.getStats().allocated, 0);
  assert.equal(pool.getStats().totalBytes, 0);
  assert.throws(() => pool.acquire({ width: 0, height: 10 }), /positive finite/i);
  assert.throws(() => pool.acquire({ width: 1000, height: 10 }), /exceeds pool max/i);
  pool.dispose();
  assert.throws(() => pool.acquire({ width: 10, height: 10 }), /disposed/i);
  assert.deepEqual(env.errors, []);
});

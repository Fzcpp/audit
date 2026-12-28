import test from 'node:test';
import assert from 'node:assert/strict';
import { createGLStateCache } from '../../src/gpu-uploader/state-cache.mjs';
import { createMockGL } from './helpers.mjs';

test('invariant: resetStats clears skipped/applied/invalidations and resumes counting', () => {
  const gl = createMockGL();
  const cache = createGLStateCache(gl);
  cache.useProgram('p');
  cache.useProgram('p');
  cache.invalidateAll();

  const before = cache.snapshot();
  assert.equal(before.skippedRedundantCalls, 1);
  assert.equal(before.appliedCalls, 1);
  assert.equal(before.invalidations, 1);

  cache.resetStats();
  const cleared = cache.snapshot();
  assert.equal(cleared.skippedRedundantCalls, 0);
  assert.equal(cleared.appliedCalls, 0);
  assert.equal(cleared.invalidations, 0);
  assert.equal(cache.skippedRedundantCalls, 0);

  cache.useProgram('p');
  cache.useProgram('p');
  const after = cache.snapshot();
  assert.equal(after.appliedCalls, 1);
  assert.equal(after.skippedRedundantCalls, 1);
  assert.equal(after.invalidations, 0);
});

test('invariant: UNKNOWN activeTexture never dedupes bindTexture or pollutes real unit buckets', () => {
  const gl = createMockGL();
  const c = createGLStateCache(gl);
  const t1 = { tex: 1 };
  const t2 = { tex: 2 };

  // Fresh cache: activeTextureUnit is UNKNOWN. Identical binds must still issue.
  c.bindTexture(gl.TEXTURE_2D, t1);
  c.bindTexture(gl.TEXTURE_2D, t1);
  assert.equal(gl.callsTo('bindTexture').length, 2, 'UNKNOWN unit never skips bindTexture');

  // Establish a real unit-0 binding, then go UNKNOWN via invalidateAll
  // (raw GL still has t1 on unit 0) and bind a different texture.
  c.activeTexture(gl.TEXTURE0);
  c.bindTexture(gl.TEXTURE_2D, t1);
  c.invalidateAll();
  gl.resetCalls();

  const probe = { tex: 'probe' };
  c.bindTexture(gl.TEXTURE_2D, probe);
  c.bindTexture(gl.TEXTURE_2D, probe);
  assert.equal(gl.callsTo('bindTexture').length, 2, 'UNKNOWN unit issues every bindTexture');

  // Snapshot reports the UNKNOWN bucket under 'default', never as unit 0.
  const snap = c.snapshot();
  assert.equal(snap.activeTexture, null);
  assert.deepEqual(Object.keys(snap.bindTexture), ['default']);
  assert.equal(snap.bindTexture.default[String(gl.TEXTURE_2D)], probe);

  // Switching to unit 0 must not skip: unit 0 still holds t1 on the raw GL,
  // and the UNKNOWN-period probe must not have polluted unit 0's bucket.
  c.activeTexture(gl.TEXTURE0);
  gl.resetCalls();
  c.bindTexture(gl.TEXTURE_2D, probe);
  assert.equal(gl.callsTo('bindTexture').length, 1, 'unit 0 binding must be re-issued, not skipped from UNKNOWN writes');
  c.bindTexture(gl.TEXTURE_2D, t1);
  assert.equal(gl.callsTo('bindTexture').length, 2);

  // After a real unit-0 bind is established, dedupe resumes on that unit.
  c.bindTexture(gl.TEXTURE_2D, t1);
  assert.equal(gl.callsTo('bindTexture').length, 2);

  // invalidateAll clears the UNKNOWN bucket too: a repeat UNKNOWN bind still issues.
  c.invalidateAll();
  gl.resetCalls();
  c.bindTexture(gl.TEXTURE_2D, t2);
  c.bindTexture(gl.TEXTURE_2D, t2);
  assert.equal(gl.callsTo('bindTexture').length, 2);
  assert.deepEqual(Object.keys(c.snapshot().bindTexture), ['default']);
});

test('invariant: snapshot degrades hostile targets/units safely and keeps __proto__ own', () => {
  const gl = createMockGL();
  // The recording mock keys its CPU-side buffer slots by String(target), so
  // a hostile target would throw inside the mock itself. Use a minimal
  // recording double whose setters only log calls.
  const calls = [];
  for (const name of ['useProgram', 'bindBuffer', 'activeTexture', 'bindTexture', 'bindFramebuffer', 'enable', 'disable', 'blendFunc', 'blendEquation', 'stencilFunc', 'stencilOp', 'stencilMask', 'colorMask', 'viewport', 'scissor', 'bindVertexArray', 'vertexAttribPointer', 'enableVertexAttribArray', 'disableVertexAttribArray']) {
    gl[name] = (...args) => { calls.push({ method: name, args }); };
  }
  const c = createGLStateCache(gl);
  const hostile = {
    toString() { throw new Error('toString boom'); },
    valueOf() { throw new Error('valueOf boom'); },
  };
  const nullProto = Object.create(null);
  const buf = { buf: 1 };
  const tex = { tex: 1 };

  c.bindBuffer(hostile, buf);
  c.bindBuffer(nullProto, buf);
  c.activeTexture(hostile);
  c.bindTexture(hostile, tex);

  let snap;
  assert.doesNotThrow(() => { snap = c.snapshot(); });
  assert.equal(snap.bindBuffer['[unprintable]'], buf);
  assert.equal(snap.bindTexture['[unprintable]']['[unprintable]'], tex);

  // '__proto__' as a target/unit string must stay an own enumerable data
  // property on the fresh snapshot dictionaries, never retarget their
  // prototype or pollute Object.prototype.
  const c2 = createGLStateCache(createMockGL());
  c2.bindBuffer('__proto__', buf);
  c2.activeTexture('__proto__');
  c2.bindTexture('__proto__', tex);
  const snap2 = c2.snapshot();
  assert.equal(Object.prototype.hasOwnProperty.call(snap2.bindBuffer, '__proto__'), true);
  assert.equal(snap2.bindBuffer['__proto__'], buf);
  assert.equal(Object.getPrototypeOf(snap2.bindBuffer), Object.prototype);
  assert.equal(Object.prototype.hasOwnProperty.call(snap2.bindTexture, '__proto__'), true);
  assert.equal(snap2.bindTexture['__proto__']['__proto__'], tex);
  assert.equal(Object.getPrototypeOf(snap2.bindTexture['__proto__']), Object.prototype);
  assert.equal({}.polluted, undefined);
});

test('invariant: snapshot canonicalizes -0 to +0 in numeric state', () => {
  const gl = createMockGL();
  const c = createGLStateCache(gl);
  c.viewport(-0, -0, -0, -0);
  c.scissor(-0, 0, -0, 4);
  c.blendFunc(-0, 1);
  c.colorMask(true, false, true, false);
  c.stencilFunc(0, -0, 0xff);
  c.stencilMask(-0);
  c.blendEquation(-0);
  c.activeTexture(-0);

  const snap = c.snapshot();
  for (const value of [...snap.viewport, ...snap.scissor]) {
    assert.equal(Object.is(value, -0), false);
  }
  assert.deepEqual(snap.viewport, [0, 0, 0, 0]);
  assert.deepEqual(snap.scissor, [0, 0, 0, 4]);
  assert.equal(Object.is(snap.blendFunc[0], -0), false);
  assert.equal(Object.is(snap.stencilFunc[1], -0), false);
  assert.equal(Object.is(snap.stencilMask, -0), false);
  assert.equal(Object.is(snap.blendEquation, -0), false);
  assert.equal(Object.is(snap.activeTexture, -0), false);
});

test('invariant: throwing gl method/constant getters surface TypeError or degrade, never leak', () => {
  // Throwing method getter -> the cache's own TypeError, not the getter error.
  const gl1 = createMockGL();
  Object.defineProperty(gl1, 'useProgram', {
    configurable: true,
    get() { throw new Error('useProgram getter boom'); },
  });
  const c1 = createGLStateCache(gl1);
  assert.throws(() => c1.useProgram('p'), (error) => {
    assert.equal(error.constructor, TypeError);
    assert.match(error.message, /underlying gl\.useProgram is not a function/);
    return true;
  });

  // A missing method keeps the same TypeError contract.
  const gl2 = createMockGL();
  delete gl2.blendEquation;
  const c2 = createGLStateCache(gl2);
  assert.throws(() => c2.blendEquation(1), TypeError);

  // Throwing ELEMENT_ARRAY_BUFFER constant: bindBuffer falls through to the
  // generic (non-VAO) tracking path and still forwards to raw gl.
  const gl3 = createMockGL();
  Object.defineProperty(gl3, 'ELEMENT_ARRAY_BUFFER', {
    configurable: true,
    get() { throw new Error('element constant boom'); },
  });
  const c3 = createGLStateCache(gl3);
  c3.bindVertexArray(null);
  const elemBuf = { elem: 1 };
  assert.doesNotThrow(() => c3.bindBuffer(0x8893, elemBuf));
  assert.equal(gl3.callsTo('bindBuffer').length, 1);
  assert.doesNotThrow(() => c3.snapshot());

  // Throwing ARRAY_BUFFER constant: vertexAttribPointer with an unknown VAO
  // still forwards; with a known VAO the binding reads as UNKNOWN.
  const gl4 = createMockGL();
  const c4 = createGLStateCache(gl4);
  c4.bindVertexArray(null);
  Object.defineProperty(gl4, 'ARRAY_BUFFER', {
    configurable: true,
    get() { throw new Error('array constant boom'); },
  });
  const buf = { buf: 9 };
  assert.doesNotThrow(() => c4.vertexAttribPointer(0, 4, gl4.FLOAT, false, 64, 0));
  assert.equal(gl4.callsTo('vertexAttribPointer').length, 1);
  assert.doesNotThrow(() => c4.bindBuffer(0x8892, buf));
  assert.doesNotThrow(() => c4.snapshot());

  // Throwing FRAMEBUFFER constant: the 'framebuffer' classifier branch must
  // degrade to absent (like DRAW/READ) without leaking the getter error,
  // and the bind must still forward to raw gl.
  const gl5 = createMockGL();
  const c5 = createGLStateCache(gl5);
  Object.defineProperty(gl5, 'FRAMEBUFFER', {
    configurable: true,
    get() { throw new Error('fb boom'); },
  });
  const fb = { fb: 1 };
  assert.doesNotThrow(() => c5.bindFramebuffer(0x8D40, fb));
  assert.equal(gl5.callsTo('bindFramebuffer').length, 1);
  assert.doesNotThrow(() => c5.snapshot());

  // Throwing DRAW/READ_FRAMEBUFFER constants degrade the same way.
  const gl6 = createMockGL();
  const c6 = createGLStateCache(gl6);
  Object.defineProperty(gl6, 'DRAW_FRAMEBUFFER', {
    configurable: true,
    get() { throw new Error('draw fb boom'); },
  });
  Object.defineProperty(gl6, 'READ_FRAMEBUFFER', {
    configurable: true,
    get() { throw new Error('read fb boom'); },
  });
  assert.doesNotThrow(() => c6.bindFramebuffer(0x8CA9, fb));
  assert.equal(gl6.callsTo('bindFramebuffer').length, 1);
  assert.doesNotThrow(() => c6.bindFramebuffer(0x8CA8, fb));
  assert.equal(gl6.callsTo('bindFramebuffer').length, 2);
});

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

test('invariant: snapshot fails closed on non-coercible targets/units and keeps __proto__ own', () => {
  const gl = createMockGL();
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

  assert.throws(() => c.snapshot(), TypeError);

  // Plain object keys without own coercion hooks still stringify to [object Object].
  const plainKey = {};
  const cPlain = createGLStateCache(gl);
  cPlain.bindBuffer(plainKey, buf);
  assert.equal(cPlain.snapshot().bindBuffer['[object Object]'], buf);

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

test('invariant: throwing gl method/constant getters fail closed with TypeError and cause, never leak raw error', () => {
  // Throwing method getter -> the cache's own TypeError with original error on cause.
  const gl1 = createMockGL();
  const methodBoom = new Error('useProgram getter boom');
  Object.defineProperty(gl1, 'useProgram', {
    configurable: true,
    get() { throw methodBoom; },
  });
  const c1 = createGLStateCache(gl1);
  assert.throws(() => c1.useProgram('p'), (error) => {
    assert.equal(error.constructor, TypeError);
    assert.match(error.message, /underlying gl\.useProgram is not a function/);
    assert.equal(error.cause, methodBoom);
    return true;
  });

  // A missing method keeps the same TypeError contract.
  const gl2 = createMockGL();
  delete gl2.blendEquation;
  const c2 = createGLStateCache(gl2);
  assert.throws(() => c2.blendEquation(1), TypeError);

  const isConstantTypeError = (expectedCause) => (error) => (
    error instanceof TypeError && error.cause === expectedCause
  );

  // Throwing ELEMENT_ARRAY_BUFFER constant fails closed on classifier read.
  const gl3 = createMockGL();
  const elemBoom = new Error('element constant boom');
  Object.defineProperty(gl3, 'ELEMENT_ARRAY_BUFFER', {
    configurable: true,
    get() { throw elemBoom; },
  });
  const c3 = createGLStateCache(gl3);
  c3.bindVertexArray(null);
  assert.throws(() => c3.bindBuffer(0x8893, { elem: 1 }), isConstantTypeError(elemBoom));
  assert.throws(() => c3.snapshot(), isConstantTypeError(elemBoom));

  // Throwing ARRAY_BUFFER constant fails closed on vertexAttribPointer and snapshot paths.
  const gl4 = createMockGL();
  const c4 = createGLStateCache(gl4);
  c4.bindVertexArray(null);
  const arrayBoom = new Error('array constant boom');
  Object.defineProperty(gl4, 'ARRAY_BUFFER', {
    configurable: true,
    get() { throw arrayBoom; },
  });
  assert.throws(() => c4.vertexAttribPointer(0, 4, gl4.FLOAT, false, 64, 0), isConstantTypeError(arrayBoom));
  assert.doesNotThrow(() => c4.bindBuffer(0x8892, { buf: 9 }));
  assert.doesNotThrow(() => c4.snapshot());

  // Throwing FRAMEBUFFER constant fails closed on framebuffer classifier read.
  const gl5 = createMockGL();
  const c5 = createGLStateCache(gl5);
  const fbBoom = new Error('fb boom');
  Object.defineProperty(gl5, 'FRAMEBUFFER', {
    configurable: true,
    get() { throw fbBoom; },
  });
  assert.throws(() => c5.bindFramebuffer(0x8D40, { fb: 1 }), isConstantTypeError(fbBoom));

  // Throwing DRAW/READ_FRAMEBUFFER constants fail closed the same way.
  const gl6 = createMockGL();
  const c6 = createGLStateCache(gl6);
  const drawBoom = new Error('draw fb boom');
  const readBoom = new Error('read fb boom');
  Object.defineProperty(gl6, 'DRAW_FRAMEBUFFER', {
    configurable: true,
    get() { throw drawBoom; },
  });
  assert.throws(() => c6.bindFramebuffer(0x8CA9, { fb: 1 }), isConstantTypeError(drawBoom));

  const gl7 = createMockGL();
  const c7 = createGLStateCache(gl7);
  Object.defineProperty(gl7, 'READ_FRAMEBUFFER', {
    configurable: true,
    get() { throw readBoom; },
  });
  assert.throws(() => c7.bindFramebuffer(0x8CA8, { fb: 1 }), isConstantTypeError(readBoom));
});

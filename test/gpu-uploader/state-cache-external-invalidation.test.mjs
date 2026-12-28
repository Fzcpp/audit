import test from 'node:test';
import assert from 'node:assert/strict';
import { createGLStateCache, stateCacheBindEpoch } from '../../src/gpu-uploader/state-cache.mjs';

// Self-contained recording GL double (no shared helpers): records every
// underlying gl call and mirrors the raw draw/read framebuffer bindings.
function createRecordingGL() {
  const calls = [];
  const boundFramebuffers = { draw: null, read: null };
  const gl = {
    ARRAY_BUFFER: 0x8892,
    ELEMENT_ARRAY_BUFFER: 0x8893,
    FRAMEBUFFER: 0x8D40,
    DRAW_FRAMEBUFFER: 0x8CA9,
    READ_FRAMEBUFFER: 0x8CA8,
    TEXTURE0: 0x84C0,
    TEXTURE1: 0x84C1,
    TEXTURE2: 0x84C2,
    TEXTURE_2D: 0x0DE1,
    TEXTURE_2D_ARRAY: 0x8C1A,
    BLEND: 0x0BE2,
    DEPTH_TEST: 0x0B71,
    STENCIL_TEST: 0x0B90,
    CULL_FACE: 0x0B44,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    ONE: 1,
    FUNC_ADD: 0x8006,
    EQUAL: 0x0202,
    ALWAYS: 0x0207,
    KEEP: 0x1E00,
    REPLACE: 0x1E01,
    FLOAT: 0x1406,
    calls,
    boundFramebuffers,
    callsTo(method) {
      return calls.filter((call) => call.method === method);
    },
    resetCalls() {
      calls.length = 0;
    },
  };
  const methods = [
    'useProgram', 'enable', 'disable', 'blendFunc', 'blendEquation', 'stencilFunc', 'stencilOp',
    'stencilMask', 'colorMask', 'viewport', 'scissor', 'bindBuffer', 'bindVertexArray',
    'vertexAttribPointer', 'enableVertexAttribArray', 'disableVertexAttribArray',
    'activeTexture', 'bindTexture',
  ];
  for (const method of methods) {
    gl[method] = (...args) => {
      calls.push({ method, args });
    };
  }
  gl.bindFramebuffer = (target, framebuffer) => {
    calls.push({ method: 'bindFramebuffer', args: [target, framebuffer] });
    if (target === gl.FRAMEBUFFER) {
      boundFramebuffers.draw = framebuffer;
      boundFramebuffers.read = framebuffer;
    } else if (target === gl.DRAW_FRAMEBUFFER) {
      boundFramebuffers.draw = framebuffer;
    } else if (target === gl.READ_FRAMEBUFFER) {
      boundFramebuffers.read = framebuffer;
    }
  };
  return gl;
}

function createState() {
  return {
    program: { program: 1 },
    otherProgram: { program: 2 },
    fbMain: { fbo: 'main' },
    fbOther: { fbo: 'other' },
    vao: { vao: 1 },
    otherVao: { vao: 2 },
    arrayBuffer: { buf: 'array' },
    otherArrayBuffer: { buf: 'array-2' },
    elementBuffer: { buf: 'element' },
    otherElementBuffer: { buf: 'element-2' },
    texA: { tex: 'a' },
    texB: { tex: 'b' },
    otherTex: { tex: 'c' },
  };
}

const SETTER_CALLS = 21;

// Applies every tracked state setter once with fixed values, ending in the
// same state it starts in so repeating it must issue zero gl calls.
function applyAll(cache, gl, s) {
  cache.useProgram(s.program);
  cache.bindFramebuffer(gl.FRAMEBUFFER, s.fbMain);
  cache.enable(gl.BLEND);
  cache.disable(gl.DEPTH_TEST);
  cache.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  cache.blendEquation(gl.FUNC_ADD);
  cache.stencilFunc(gl.EQUAL, 2, 0xff);
  cache.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
  cache.stencilMask(0x0f);
  cache.colorMask(true, false, true, true);
  cache.viewport(0, 0, 640, 480);
  cache.scissor(2, 3, 100, 50);
  cache.bindVertexArray(s.vao);
  cache.bindBuffer(gl.ARRAY_BUFFER, s.arrayBuffer);
  cache.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, s.elementBuffer);
  cache.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0);
  cache.enableVertexAttribArray(1);
  cache.disableVertexAttribArray(2);
  cache.activeTexture(gl.TEXTURE0);
  cache.bindTexture(gl.TEXTURE_2D, s.texA);
  cache.bindTexture(gl.TEXTURE_2D_ARRAY, s.texB);
}

function assertAllUnknown(cache) {
  const snap = cache.snapshot();
  assert.equal(snap.program, null);
  assert.equal(snap.programKnown, false);
  assert.equal(snap.drawFramebuffer, null);
  assert.equal(snap.readFramebuffer, null);
  assert.equal(snap.framebufferKnown, false);
  assert.deepEqual(snap.enabledCaps, []);
  assert.deepEqual(snap.disabledCaps, []);
  assert.equal(snap.blendFunc, null);
  assert.equal(snap.blendEquation, null);
  assert.equal(snap.stencilFunc, null);
  assert.equal(snap.stencilOp, null);
  assert.equal(snap.stencilMask, null);
  assert.equal(snap.colorMask, null);
  assert.equal(snap.viewport, null);
  assert.equal(snap.scissor, null);
  assert.deepEqual(snap.bindBuffer, {});
  assert.equal(snap.bindVertexArray, null);
  assert.equal(snap.bindVertexArrayKnown, false);
  assert.equal(snap.activeTexture, null);
  assert.deepEqual(snap.bindTexture, {});
}

test('state-cache: repeated identical setters skip redundant gl calls; invalidateAll clears every state group', () => {
  const gl = createRecordingGL();
  const cache = createGLStateCache(gl);
  const s = createState();

  applyAll(cache, gl, s);
  assert.equal(gl.calls.length, SETTER_CALLS);
  assert.equal(cache.snapshot().appliedCalls, SETTER_CALLS);
  assert.equal(cache.snapshot().skippedRedundantCalls, 0);

  applyAll(cache, gl, s);
  assert.equal(gl.calls.length, SETTER_CALLS, 'identical repeat must issue zero gl calls');
  assert.equal(cache.snapshot().skippedRedundantCalls, SETTER_CALLS);

  const populated = cache.snapshot();
  assert.equal(populated.programKnown, true);
  assert.equal(populated.framebufferKnown, true);
  assert.equal(populated.bindVertexArrayKnown, true);
  assert.equal(populated.activeTexture, gl.TEXTURE0);
  assert.equal(populated.bindBuffer[String(gl.ARRAY_BUFFER)], s.arrayBuffer);
  assert.equal(populated.bindBuffer[String(gl.ELEMENT_ARRAY_BUFFER)], s.elementBuffer);
  assert.equal(populated.bindTexture[String(gl.TEXTURE0)][String(gl.TEXTURE_2D)], s.texA);
  assert.equal(populated.bindTexture[String(gl.TEXTURE0)][String(gl.TEXTURE_2D_ARRAY)], s.texB);

  cache.invalidateAll();
  assertAllUnknown(cache);
  assert.equal(cache.snapshot().invalidations, 1);

  gl.resetCalls();
  applyAll(cache, gl, s);
  assert.equal(gl.calls.length, SETTER_CALLS, 'every setter must re-issue a real gl call after invalidateAll');

  gl.resetCalls();
  applyAll(cache, gl, s);
  assert.equal(gl.calls.length, 0, 'dedupe resumes after repopulation');
});

test('state-cache: setContext clears all cached state and routes every setter to the new context', () => {
  const gl1 = createRecordingGL();
  const gl2 = createRecordingGL();
  const cache = createGLStateCache(gl1);
  const s = createState();
  applyAll(cache, gl1, s);
  applyAll(cache, gl1, s);
  const epochBefore = stateCacheBindEpoch(cache);

  cache.setContext(gl2);
  assert.equal(cache.gl, gl2);
  assertAllUnknown(cache);
  assert.equal(cache.snapshot().invalidations, 1);
  assert.ok(stateCacheBindEpoch(cache) > epochBefore, 'context reset must bump the shared bind epoch');

  gl1.resetCalls();
  gl2.resetCalls();
  applyAll(cache, gl2, s);
  assert.equal(gl1.calls.length, 0, 'no gl calls may reach the previous context');
  assert.equal(gl2.calls.length, SETTER_CALLS, 'all setters issue on the new context');

  gl2.resetCalls();
  applyAll(cache, gl2, s);
  assert.equal(gl2.calls.length, 0, 'dedupe works on the new context');

  assert.throws(() => cache.setContext(null), TypeError);
  assert.equal(cache.gl, gl2, 'rejected setContext must keep the previous context');
});

test('state-cache: direct external GL mutation + invalidate() makes the next setters issue real gl calls', () => {
  const gl = createRecordingGL();
  const cache = createGLStateCache(gl);
  const s = createState();
  applyAll(cache, gl, s);
  applyAll(cache, gl, s);
  assert.equal(gl.calls.length, SETTER_CALLS);

  // Three.js-style direct mutation behind the cache's back.
  gl.useProgram(s.otherProgram);
  gl.bindFramebuffer(gl.FRAMEBUFFER, s.fbOther);
  gl.disable(gl.BLEND);
  gl.enable(gl.DEPTH_TEST);
  gl.blendFunc(gl.ONE, gl.ONE);
  gl.blendEquation(0x800a);
  gl.stencilFunc(gl.ALWAYS, 0, 0x00);
  gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
  gl.stencilMask(0x00);
  gl.colorMask(false, false, false, false);
  gl.viewport(9, 9, 9, 9);
  gl.scissor(9, 9, 9, 9);
  gl.bindVertexArray(s.otherVao);
  gl.bindBuffer(gl.ARRAY_BUFFER, s.otherArrayBuffer);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, s.otherElementBuffer);
  gl.vertexAttribPointer(0, 1, gl.FLOAT, true, 4, 0);
  gl.enableVertexAttribArray(7);
  gl.disableVertexAttribArray(1);
  gl.activeTexture(gl.TEXTURE2);
  gl.bindTexture(gl.TEXTURE_2D, s.otherTex);

  // Without invalidation the stale cache would skip and keep the external state.
  gl.resetCalls();
  cache.useProgram(s.program);
  assert.equal(gl.calls.length, 0, 'stale cache skips before invalidation');

  cache.invalidate();
  assertAllUnknown(cache);
  assert.equal(cache.snapshot().invalidations, 1);

  gl.resetCalls();
  applyAll(cache, gl, s);
  assert.equal(gl.calls.length, SETTER_CALLS, 'after invalidate() every setter issues a real gl call');
  assert.equal(gl.boundFramebuffers.draw, s.fbMain);
  assert.equal(gl.boundFramebuffers.read, s.fbMain);
  assert.equal(gl.callsTo('useProgram')[0].args[0], s.program);
  assert.equal(gl.callsTo('activeTexture')[0].args[0], gl.TEXTURE0);

  gl.resetCalls();
  applyAll(cache, gl, s);
  assert.equal(gl.calls.length, 0, 'cache is valid again after invalidation and rebuild');
});

test('state-cache: partial invalidate(scope) clears only its own state group', () => {
  const gl = createRecordingGL();
  const cache = createGLStateCache(gl);
  const s = createState();
  applyAll(cache, gl, s);
  applyAll(cache, gl, s);
  assert.equal(gl.calls.length, SETTER_CALLS);

  let expectedInvalidations = 0;
  function expectScope(scope, expectedMethods) {
    cache.invalidate(scope);
    expectedInvalidations += 1;
    assert.equal(cache.snapshot().invalidations, expectedInvalidations);
    gl.resetCalls();
    applyAll(cache, gl, s);
    assert.deepEqual(
      gl.calls.map((call) => call.method),
      expectedMethods,
      `scope ${JSON.stringify(scope)} must re-issue only its own setters`,
    );
    gl.resetCalls();
    applyAll(cache, gl, s);
    assert.equal(gl.calls.length, 0, `dedupe resumes after ${JSON.stringify(scope)}`);
  }

  expectScope('program', ['useProgram']);
  expectScope('framebuffers', ['bindFramebuffer']);
  expectScope('fbo', ['bindFramebuffer']);
  expectScope('buffers', ['bindBuffer', 'bindBuffer']);
  expectScope('vao', [
    'bindVertexArray', 'bindBuffer', 'vertexAttribPointer',
    'enableVertexAttribArray', 'disableVertexAttribArray',
  ]);
  expectScope('attribs', ['vertexAttribPointer', 'enableVertexAttribArray', 'disableVertexAttribArray']);
  expectScope('textures', ['activeTexture', 'bindTexture', 'bindTexture']);
  expectScope('activeTexture', ['activeTexture']);
  expectScope('caps', ['enable', 'disable']);
  expectScope('blend', ['blendFunc', 'blendEquation']);
  expectScope('stencil', ['stencilFunc', 'stencilOp', 'stencilMask']);
  expectScope('colorMask', ['colorMask']);
  expectScope('viewport', ['viewport']);
  expectScope('scissor', ['scissor']);
  expectScope('fixed', [
    'blendFunc', 'blendEquation', 'stencilFunc', 'stencilOp', 'stencilMask',
    'colorMask', 'viewport', 'scissor',
  ]);
  expectScope(['program', 'textures'], ['useProgram', 'activeTexture', 'bindTexture', 'bindTexture']);

  const epochBefore = stateCacheBindEpoch(cache);
  cache.invalidate(['program', 'caps']);
  assert.equal(stateCacheBindEpoch(cache), epochBefore + 1, 'scoped invalidation bumps the bind epoch once');
  expectedInvalidations += 1;
  assert.equal(cache.snapshot().programKnown, false);
  assert.deepEqual(cache.snapshot().enabledCaps, []);
  gl.resetCalls();
  applyAll(cache, gl, s);
  assert.equal(gl.calls.length, 3);
  gl.resetCalls();
  applyAll(cache, gl, s);
  assert.equal(gl.calls.length, 0);

  cache.invalidate('all');
  assertAllUnknown(cache);
  expectedInvalidations += 1;
  assert.equal(cache.snapshot().invalidations, expectedInvalidations);
  gl.resetCalls();
  applyAll(cache, gl, s);
  assert.equal(gl.calls.length, SETTER_CALLS);

  // Validation is fail-closed and atomic: rejected scopes clear nothing.
  const invalidationsBeforeRejects = cache.snapshot().invalidations;
  assert.throws(() => cache.invalidate('not-a-scope'), RangeError);
  assert.throws(() => cache.invalidate('__proto__'), RangeError);
  assert.throws(() => cache.invalidate(42), TypeError);
  assert.throws(() => cache.invalidate({ scope: 'program' }), TypeError);
  assert.throws(() => cache.invalidate(['program', 'bogus']), RangeError);
  assert.throws(() => cache.invalidate(['program', 7]), TypeError);
  cache.invalidate([]);
  assert.equal(cache.snapshot().invalidations, invalidationsBeforeRejects);
  gl.resetCalls();
  applyAll(cache, gl, s);
  assert.equal(gl.calls.length, 0, 'rejected or empty invalidations must not clear cached state');
});

test('state-cache: external mutation + scoped invalidate() re-issues only the affected group', () => {
  const gl = createRecordingGL();
  const cache = createGLStateCache(gl);
  const s = createState();
  applyAll(cache, gl, s);

  // External mutation of program + texture unit only.
  gl.useProgram(s.otherProgram);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, s.otherTex);

  cache.invalidate(['program', 'textures']);
  gl.resetCalls();
  cache.useProgram(s.program);
  cache.activeTexture(gl.TEXTURE0);
  cache.bindTexture(gl.TEXTURE_2D, s.texA);
  assert.deepEqual(gl.calls.map((call) => call.method), ['useProgram', 'activeTexture', 'bindTexture']);
  assert.equal(gl.callsTo('useProgram')[0].args[0], s.program);

  // Untouched groups stay cached and skip.
  cache.bindFramebuffer(gl.FRAMEBUFFER, s.fbMain);
  cache.bindVertexArray(s.vao);
  cache.bindBuffer(gl.ARRAY_BUFFER, s.arrayBuffer);
  cache.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, s.elementBuffer);
  cache.enable(gl.BLEND);
  cache.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0);
  assert.equal(gl.calls.length, 3);

  // External framebuffer binding change + scoped invalidate('framebuffers').
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, s.fbOther);
  cache.invalidate('framebuffers');
  gl.resetCalls();
  cache.bindFramebuffer(gl.FRAMEBUFFER, s.fbMain);
  assert.equal(gl.callsTo('bindFramebuffer').length, 1);
  assert.equal(gl.boundFramebuffers.draw, s.fbMain);
  assert.equal(gl.boundFramebuffers.read, s.fbMain);
  cache.bindFramebuffer(gl.FRAMEBUFFER, s.fbMain);
  assert.equal(gl.callsTo('bindFramebuffer').length, 1);
});

test('state-cache: vertexAttribPointer never skips while the bound ARRAY_BUFFER is UNKNOWN', () => {
  const gl = createRecordingGL();
  const cache = createGLStateCache(gl);
  const b1 = { buf: 'b1' };
  cache.bindVertexArray(null);
  assert.equal(gl.callsTo('bindVertexArray').length, 1);

  const arrayBufferDescriptor = Object.getOwnPropertyDescriptor(gl, 'ARRAY_BUFFER');
  Object.defineProperty(gl, 'ARRAY_BUFFER', {
    configurable: true,
    get() { throw new Error('ARRAY_BUFFER getter boom'); },
  });
  gl.resetCalls();
  cache.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0);
  cache.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0);
  assert.equal(gl.callsTo('vertexAttribPointer').length, 2, 'unreadable ARRAY_BUFFER must never dedupe vertexAttribPointer');

  Object.defineProperty(gl, 'ARRAY_BUFFER', arrayBufferDescriptor);
  gl.resetCalls();
  // The constant is readable again, but ARRAY_BUFFER was never bound through
  // the cache, so the source buffer identity is still UNKNOWN: still no skip.
  cache.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0);
  cache.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0);
  assert.equal(gl.callsTo('vertexAttribPointer').length, 2, 'unbound ARRAY_BUFFER remains UNKNOWN until bindBuffer');

  cache.bindBuffer(gl.ARRAY_BUFFER, b1);
  gl.resetCalls();
  cache.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0);
  cache.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0);
  assert.equal(gl.callsTo('vertexAttribPointer').length, 1, 'dedupe resumes once ARRAY_BUFFER binding is known and unchanged');
});
